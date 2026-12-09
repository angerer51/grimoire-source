"use strict";
/* Move to desktop (#522, server/lib/move.js): the hosted site's file and an
   empty desktop copy's import. A personal account and an organization
   round-trip whole (collection, activity, prefs, orders, bell, stores,
   members and their roles); no credential is ever in the file, and a file
   carrying one can't be produced or imported; a damaged, cut-off, newer or
   hand-edited file is refused with nothing changed; a copy that isn't empty
   is refused; a failure halfway leaves nothing behind. Against scratch data
   dirs via store.init(), never the live one. The routes were exercised over
   HTTP on two scratch servers; see the PR. */
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const lib = n => require(path.join(__dirname, "..", "server", "lib", n));
const store = lib("store");
const auth = lib("auth");
const audit = lib("audit");
const move = lib("move");

const tmpDirs = [];
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} } });
const mkdir = tag => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-move-test-" + tag + "-")); tmpDirs.push(d); return d; };
const PW = "correct-horse-1";
const DESK_PW = "desktop-horse-2";
const MP_TOKEN = "mp-live-token-SECRET-123";
const PB_SECRET = "pb-api-secret-XYZ";

function stateWith(n) {
  return {
    locations: [{ id: "L1", name: "Bin 1" }, { id: "L2", name: "Bin 2" }],
    cards: Array.from({ length: n }, (_, i) => ({ id: "c" + i, name: "Card " + i, quantity: 2, locationId: "L1", cost: 1.5 })),
    receipts: [{ id: "R1", total: 10 }], customers: [{ id: "C1", name: "Pat", email: "pat@example.com" }],
    pickLists: [{ id: "P1", lines: [] }], history: [{ at: "2026-11-01", kind: "sale" }], audit: [],
    settings: { costMethod: "avg" }
  };
}

async function hostedAccount(dir, username) {
  store.init({ dataDir: dir });
  audit.init({ audit: { keepDays: 90 } });
  const u = await auth.createUser({ username, password: PW, email: username + "@example.com" });
  await store.writeCollection(u.id, stateWith(5), -1);
  await store.writeCollection(u.id, stateWith(6), -1, { forceRevision: true });   // leaves a revision behind
  await store.writePrefs(u.id, {
    friends: [{ username: "someone", share: "off" }], notify: { off: ["x"] }, uiPrefs: { chime: true },
    manapool: { email: "me@example.com", accessToken: MP_TOKEN },
    pitneyBowes: { shipperId: "S1", apiKey: "pb-key", apiSecret: PB_SECRET }
  });
  await audit.append(u.id, [{ id: "a1", ts: new Date().toISOString(), action: "add", by: username }]);
  await store.writeOrders(u.id, { orders: [{ id: "O1", buyer: { name: "Buyer", address: "1 Main St" } }] });
  await store.writeJson(store.p("notifications", u.id + ".json"), { items: [{ id: "n1", kind: "hello" }] });
  await store.writeJson(store.p("kiosk-accounts.json"), { ["user:" + u.id]: { pinHash: auth.hashPassword("1234"), maxCards: 9 } });
  // The account's 2FA and recovery code, as auth.js keeps them.
  await store.withLock("users", async () => {
    const db = await store.readUsers();
    const me = db.users.find(x => x.id === u.id);
    me.totp = { secret: store.sealSecret("JBSWY3DPEHPK3PXP"), enabledAt: "x", lastStep: 1 };
    me.totpRecovery = ["hash1"]; me.desktopRecovery = { hash: "abc", at: "x" };
    await store.writeJson(store.p("users.json"), db);
  });
  return auth.findUserById(u.id);
}

async function exportOf(user, tag) {
  const file = path.join(mkdir("file-" + tag), "out.grimoire");
  const out = await move.writeExport(user, file, { version: "test" });
  return { file, out, lines: zlib.gunzipSync(fs.readFileSync(file)).toString("utf8").trim().split("\n").map(l => JSON.parse(l)) };
}

async function freshDesktop(tag) {
  const dir = mkdir("desk-" + tag);
  store.init({ dataDir: dir });
  const me = await auth.createUser({ username: "deskowner", password: DESK_PW });
  return { dir, me: await auth.findUserById(me.id) };
}

async function importInto(file, me) {
  const stage = await move.stageDirFor();
  try {
    const read = await move.readMove(file, stage);
    return Object.assign(await move.commit(read, stage, me), { read });
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

function writeGz(lines) {
  const f = path.join(mkdir("hand"), "hand.grimoire");
  fs.writeFileSync(f, zlib.gzipSync(lines.map(l => JSON.stringify(l)).join("\n") + "\n"));
  return f;
}

test("credentialIn: every credential field and every sealed or hashed value is caught", () => {
  store.init({ dataDir: mkdir("cred") });
  for (const k of move.CREDENTIAL_KEYS) assert.ok(move.credentialIn({ a: [{ [k]: "x" }] }), k);
  assert.equal(move.credentialIn({ a: { b: store.sealSecret("tok") } }), "a.b");
  assert.equal(move.credentialIn({ users: [{ hash: auth.hashPassword("pw-12345678") }] }), "users[0].hash");
  assert.equal(move.credentialIn({ cards: [{ name: "Black Lotus", token: false }], settings: { apiKey: "" } }), null);
});

test("a personal account round-trips whole, with no credential in the file", async () => {
  const hosted = await hostedAccount(mkdir("hosted-a"), "alice");
  const before = await store.readCollection(hosted.id);
  const { file, out, lines } = await exportOf(hosted, "a");
  assert.equal(out.scope, "account");
  assert.equal(out.counts.stacks, 6);
  assert.equal(lines[0].kind, move.KIND);
  assert.equal(lines[0].format, move.FORMAT);
  assert.equal(lines.at(-1).end, true);
  assert.equal(lines.at(-1).entries, lines.length - 2);
  const text = zlib.gunzipSync(fs.readFileSync(file)).toString("utf8");
  for (const bad of [MP_TOKEN, PB_SECRET, "pb-key", "gcm1:", "scrypt$", "JBSWY3DP", "hash1", "pinHash", "\"pwd\"", "desktopRecovery", "totp"]) {
    assert.ok(!text.includes(bad), "the file must not hold " + bad);
  }
  for (const l of lines) assert.equal(move.credentialIn(l), null);
  assert.ok(!lines.some(l => l.path && l.path.includes("/rev/")), "revisions stay behind");
  assert.ok(lines.some(l => l.path === "users/" + hosted.id + "/audit/day/" + new Date().toISOString().slice(0, 10) + ".json"));

  const { me } = await freshDesktop("a");
  await store.writePrefs(me.id, { manapool: { email: "desk@example.com", accessToken: "desk-token" } });
  const res = await importInto(file, me);
  assert.equal(res.owner.id, hosted.id);
  assert.equal(res.owner.username, "alice");
  assert.deepEqual(res.needPassword, []);
  const db = await store.readUsers();
  assert.equal(db.users.length, 1);
  const owner = db.users[0];
  assert.equal(owner.role, "admin");
  assert.ok(auth.verifyPassword(DESK_PW, owner.pwd), "the desktop password signs in to the moved account");
  assert.ok(!auth.verifyPassword(PW, owner.pwd));
  assert.equal(owner.totp, undefined, "the hosted 2FA secret never travels");
  assert.equal(owner.email, "alice@example.com");
  assert.deepEqual((await store.readCollection(hosted.id)).state, before.state);
  assert.equal((await store.readCollection(hosted.id)).rev, before.rev);
  const prefs = await store.readPrefs(hosted.id);
  assert.deepEqual(prefs.friends, [{ username: "someone", share: "off" }]);
  assert.deepEqual(prefs.uiPrefs, { chime: true });
  assert.equal(prefs.pitneyBowes, undefined);
  assert.equal(prefs.manapool.accessToken, "desk-token", "a connection made on this PC before the move stays");
  assert.equal((await store.readOrders(hosted.id)).orders[0].buyer.address, "1 Main St");
  assert.equal((await store.readJson(store.p("notifications", hosted.id + ".json"), {})).items.length, 1);
  assert.deepEqual(await store.readJson(store.p("kiosk-accounts.json"), {}), { ["user:" + hosted.id]: { maxCards: 9 } });
  assert.ok(!fs.existsSync(store.p("users", me.id)), "the setup account's empty folder is gone");
  // One account and no store, but it has taken a file: the page leaves the
  // move out (no "erase it first" on every visit), and a second file is refused.
  assert.match(await move.inUse(owner), /already taken a moved file \(alice\)/);
  assert.match(await move.importProblem(Object.assign({}, owner)), /already taken a moved file/);
  await assert.rejects(importInto(file, owner), e => e.status === 409 && /already taken a moved file/.test(e.message));
  assert.equal((await store.readUsers()).users.length, 1, "the refused second file changed nothing");
});

test("an organization: the owner exports every store and member; roles kept, members get no password", async () => {
  const dir = mkdir("hosted-org");
  const owner = await hostedAccount(dir, "olivia");
  const orgs = lib("orgs");
  const { org, store: s1 } = await orgs.createOrg(owner, "Olivia's Cards");
  const s2 = await orgs.addStore(org.id, "Second");
  await store.writeCollection("store:" + s2.id, stateWith(3), -1);
  await orgs.archiveStore(s2.id, owner.id);
  const mgr = await auth.createUser({ username: "manny", password: PW });
  const staff = await auth.createUser({ username: "stef", password: PW });
  const outsider = await auth.createUser({ username: "oscar", password: PW });
  await auth.setOrgMembership(mgr.id, { orgId: org.id, orgRole: "manager" });
  await auth.setOrgMembership(staff.id, { orgId: org.id, orgRole: "staff", storeIds: [s1.id] });
  await store.writePrefs(staff.id, { uiPrefs: { simpleMode: true } });
  await store.writeJson(store.p("friends.json"), { friendships: [{ a: mgr.id, b: staff.id, since: "x" }, { a: staff.id, b: outsider.id, since: "y" }], requests: [] });

  const me = await auth.findUserById(owner.id);
  for (const who of [mgr.id, staff.id]) {
    await assert.rejects(exportOf(await auth.findUserById(who), "no"), e => e.status === 403 && /owner/.test(e.message));
  }
  const { file, out } = await exportOf(me, "org");
  assert.equal(out.scope, "organization");
  assert.equal(out.counts.accounts, 3);
  assert.equal(out.counts.stores, 2);
  assert.equal(out.counts.stacks, 9);

  const desk = await freshDesktop("org");
  const res = await importInto(file, desk.me);
  assert.deepEqual(res.needPassword.sort(), ["manny", "stef"]);
  const db = await store.readUsers();
  const by = n => db.users.find(u => u.username === n);
  assert.equal(db.users.length, 3);
  assert.equal(by("olivia").orgRole, "owner");
  assert.equal(by("manny").orgRole, "manager");
  assert.deepEqual(by("stef").storeIds, [s1.id]);
  assert.equal(by("stef").pwd, undefined);
  assert.equal(by("manny").role, "user");
  assert.ok(!by("oscar"));
  assert.equal((await store.readOrgs()).orgs[0].name, "Olivia's Cards");
  const stores = (await store.readStoreList()).stores;
  assert.equal(stores.length, 2);
  assert.equal((await store.readCollection("store:" + s1.id)).state.cards.length, 6);
  assert.equal((await store.readCollection("store:" + s2.id)).state.cards.length, 3);
  assert.deepEqual((await store.readPrefs(staff.id)).uiPrefs, { simpleMode: true });
  const fr = await store.readJson(store.p("friends.json"), {});
  assert.equal(fr.friendships.length, 1, "only friendships inside the file");
});

test("a file with a credential can't be produced: the export stops and leaves no file", async () => {
  const hosted = await hostedAccount(mkdir("hosted-c"), "carl");
  // Something new storing a secret somewhere the strip doesn't know about.
  await store.writeJson(store.p("users", hosted.id, "new-thing.json"), { service: { refreshToken: "rt-123" } });
  const file = path.join(mkdir("file-c"), "out.grimoire");
  await assert.rejects(move.writeExport(hosted, file, {}), e => /refreshToken/.test(e.message));
  assert.ok(!fs.existsSync(file));
  fs.rmSync(store.p("users", hosted.id, "new-thing.json"));
  await store.writeJson(store.p("users", hosted.id, "sealed.json"), { x: store.sealSecret("shh") });
  await assert.rejects(move.writeExport(hosted, file, {}), e => /password or key/.test(e.message));
  assert.ok(!fs.existsSync(file));
});

/* Ids are random base64url: 1 in 64 starts with "-". Such an account, org
   or store must export and move in like any other. */
test("ids starting with - or _ export and move in", async () => {
  const http = lib("http");
  const realId = http.randomId;
  const queue = ["-dashUser0000001", "_underOrg0000001", "-dashStore000001"];
  http.randomId = n => (n === 12 && queue.length ? queue.shift() : realId(n));
  let owner, org, s1;
  try {
    owner = await hostedAccount(mkdir("hosted-dash"), "dash");
    ({ org, store: s1 } = await lib("orgs").createOrg(owner, "Dash's"));
  } finally { http.randomId = realId; }
  assert.deepEqual([owner.id, org.id, s1.id], ["-dashUser0000001", "_underOrg0000001", "-dashStore000001"]);
  for (const p of ["orders/-dashUser0000001.json", "users/-dashUser0000001/current.json", "stores/_x/current.json"]) assert.ok(move.checkPath(p), p);
  for (const p of ["orders/.x.json", "users/../x.json", "users/-a/rev/1.json", "users\\-a\\current.json", "C:/x.json", "/etc/x.json"]) assert.equal(move.checkPath(p), null, p);
  await store.writeCollection("store:" + s1.id, stateWith(2), -1);
  const { file } = await exportOf(await auth.findUserById(owner.id), "dash");
  const { me } = await freshDesktop("dash");
  const res = await importInto(file, me);
  assert.equal(res.owner.id, "-dashUser0000001");
  assert.equal((await store.readOrgs()).orgs[0].id, "_underOrg0000001");
  assert.equal((await store.readOrders(owner.id)).orders[0].id, "O1");
  assert.ok(fs.existsSync(store.p("stores", s1.id, "current.json")));
});

test("a bad file is refused before anything changes", async () => {
  const hosted = await hostedAccount(mkdir("hosted-b"), "bea");
  const { file, lines } = await exportOf(hosted, "b");
  const { me } = await freshDesktop("b");
  const refuse = async (f, rx) => {
    const usersBefore = fs.readFileSync(store.p("users.json"), "utf8");
    await assert.rejects(importInto(f, me), e => e.status === 400 && rx.test(e.message), String(rx));
    assert.equal(fs.readFileSync(store.p("users.json"), "utf8"), usersBefore);
    assert.ok(!fs.existsSync(store.p("users", hosted.id)));
  };
  const plain = path.join(mkdir("plain"), "x.json");
  fs.writeFileSync(plain, "{}");
  await refuse(plain, /isn't a Grimoire move file/);
  await refuse(writeGz([{ kind: "something-else", format: 1 }]), /isn't a Grimoire move file/);
  await refuse(writeGz([Object.assign({}, lines[0], { format: move.FORMAT + 1 }), lines.at(-1)]), /newer Grimoire/);
  const whole = fs.readFileSync(file);
  const cut = path.join(mkdir("cut"), "cut.grimoire");
  fs.writeFileSync(cut, whole.subarray(0, Math.floor(whole.length * 0.6)));
  await refuse(cut, /incomplete or damaged/);
  await refuse(writeGz(lines.slice(0, -1)), /incomplete or damaged/);
  await refuse(writeGz([lines[0], { path: "users/" + hosted.id + "/../../evil.json", data: {} }].concat(lines.slice(1))), /can't/);
  await refuse(writeGz([lines[0], { path: "users/" + hosted.id + "/rev/1.json", data: {} }].concat(lines.slice(1))), /can't/);
  const planted = lines.map(l => l.path === "users.json"
    ? { path: l.path, data: { users: l.data.users.map(u => Object.assign({}, u, { pwd: auth.hashPassword("planted-pw-1") })) } } : l);
  await refuse(writeGz(planted), /password or key/);
  const stranger = lines.slice(0, -1).concat([{ path: "orders/someoneelse.json", data: { orders: [] } },
    Object.assign({}, lines.at(-1), { entries: lines.at(-1).entries + 1 })]);
  await refuse(writeGz(stranger), /hang together/);
});

test("only an empty desktop copy takes a file", async () => {
  const hosted = await hostedAccount(mkdir("hosted-e"), "eve");
  const { file } = await exportOf(hosted, "e");
  const { me } = await freshDesktop("e");
  assert.equal(await move.importProblem(me), null);
  await store.writeCollection(me.id, { cards: [{ id: "x", quantity: 1 }], locations: [], audit: [{ a: 1 }] }, -1);
  assert.match(await move.importProblem(me), /already has records in it: cards./);
  await assert.rejects(importInto(file, me), e => e.status === 409);
  await store.writeCollection(me.id, { cards: [], locations: [], audit: [{ a: 1 }], settings: {} }, -1);
  assert.equal(await move.importProblem(me), null, "an empty collection with its own activity is still empty");
  await auth.createUser({ username: "second", password: PW });
  assert.match(await move.importProblem(me), /other accounts/);
});

test("the refusal names what's in the way, and what Erase doesn't clear", async () => {
  const { me } = await freshDesktop("names");
  await store.writeCollection(me.id, {
    cards: [{ id: "x", quantity: 1 }], watchList: [{ id: "w" }], customers: [{ id: "c" }], customerWants: [{ id: "cw" }],
    customerTombstones: [{ id: "gone" }], audit: [{ a: 1 }]
  }, -1);
  const msg = await move.importProblem(me);
  assert.match(msg, /records in it: cards, watch list \(Buy List\), customers \(Customers\), customer wants \(Customers\)\./);
  assert.match(msg, /clear the cards with Erase this collection \(below\) and delete the watch list \(Buy List\), customers/);
  assert.doesNotMatch(msg, /Mana Pool/);
  // Only what Erase can't clear left: no Erase hint at all.
  await store.writeCollection(me.id, { cards: [], sealed: [{ id: "s" }], customerTombstones: [{ id: "gone" }] }, -1);
  const msg2 = await move.importProblem(me);
  assert.match(msg2, /records in it: sealed products \(Sealed\)\. .*delete the sealed products \(Sealed\) on its own page/);
  assert.doesNotMatch(msg2, /Erase/);
  // A deleted customer's mark alone isn't a record.
  await store.writeCollection(me.id, { cards: [], customerTombstones: [{ id: "gone" }] }, -1);
  assert.equal(await move.importProblem(me), null);
  await store.writeOrders(me.id, { orders: [{ id: "O1" }] });
  assert.match(await move.importProblem(me), /records in it: Mana Pool orders\. .*can't be cleared/);
});

/* Windows: Defender or the indexer holds a file written moments ago, and
   a rename of its folder fails with EPERM/EBUSY for a moment. */
test("a folder held for a moment by Windows doesn't fail the move or strand the rollback", async () => {
  const fsp = require("fs/promises");
  const realRename = fsp.rename, realRm = fsp.rm;
  const hosted = await hostedAccount(mkdir("hosted-w"), "wes");
  const { file } = await exportOf(hosted, "w");

  // The move in: the first folder rename is refused once, then goes through.
  let { me } = await freshDesktop("w1");
  let held = 0;
  fsp.rename = async (a, b) => {
    if (!held && String(a).includes(path.join("users", hosted.id))) { held++; throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }); }
    return realRename(a, b);
  };
  try { assert.equal((await importInto(file, me)).owner.username, "wes"); }
  finally { fsp.rename = realRename; }
  assert.equal(held, 1, "the rename was refused once");
  assert.ok(fs.existsSync(store.p("users", hosted.id, "current.json")));

  // The rollback: a later step fails, and the folder going back is held
  // once while nothing can delete it either.
  ({ me } = await freshDesktop("w2"));
  const realWrite = store.writeJson;
  const dest = store.p("users", hosted.id);
  let back = 0;
  store.writeJson = async (f, obj) => { if (path.basename(f) === "friends.json") throw new Error("disk full"); return realWrite(f, obj); };
  fsp.rename = async (a, b) => {
    if (!back && path.resolve(String(a)) === path.resolve(dest)) { back++; throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }); }
    return realRename(a, b);
  };
  fsp.rm = async (f, o) => { if (path.resolve(String(f)) === path.resolve(dest)) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return realRm(f, o); };
  try { await assert.rejects(importInto(file, me), /disk full/); }
  finally { store.writeJson = realWrite; fsp.rename = realRename; fsp.rm = realRm; }
  assert.equal(back, 1, "the rename back was refused once");
  assert.ok(!fs.existsSync(dest), "the moved folder went back, not left in the data dir");
  assert.equal(await move.importProblem(me), null, "so the next try isn't refused");
  assert.equal((await importInto(file, me)).owner.username, "wes");
});

test("a failure halfway leaves the copy as it was", async () => {
  const dir = mkdir("hosted-f");
  const owner = await hostedAccount(dir, "fay");
  const { org, store: s1 } = await lib("orgs").createOrg(owner, "Fay's");
  const { file } = await exportOf(await auth.findUserById(owner.id), "f");
  const { me } = await freshDesktop("f");
  const real = store.writeJson;
  store.writeJson = async (f, obj) => { if (path.basename(f) === "friends.json") throw new Error("disk full"); return real(f, obj); };
  try { await assert.rejects(importInto(file, me), /disk full/); }
  finally { store.writeJson = real; }
  assert.equal((await store.readOrgs()).orgs.length, 0);
  assert.equal((await store.readStoreList()).stores.length, 0);
  assert.ok(!fs.existsSync(store.p("stores", s1.id)));
  assert.ok(!fs.existsSync(store.p("users", owner.id)));
  const db = await store.readUsers();
  assert.deepEqual(db.users.map(u => u.id), [me.id]);
  assert.ok(org.id);
  // And it goes through once the disk is fine.
  const res = await importInto(file, me);
  assert.equal(res.owner.username, "fay");
});
