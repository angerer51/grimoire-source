"use strict";
/* Delete my account (#585): the three choices (right away, 7 days, 90
   days), what each kind of account takes (a personal account, an
   organization's owner, a staff member), the lock while it waits, the
   requester's sign-in cancelling it, everyone else being told, the last
   administrator refused, and the erase removing everything privacy.html
   lists for the account. Plus the daily server.log trim to 90 days. Against
   a scratch dataDir via store.init(), never the live one. The routes and
   the Settings flow were exercised on a scratch server; see the PR. */
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = n => require(path.join(__dirname, "..", "server", "lib", n));
const store = lib("store");
const auth = lib("auth");
const orgs = lib("orgs");
const audit = lib("audit");
const friends = lib("friends");
const notifications = lib("notifications");
const notifyEvents = lib("notifyEvents");
const del = lib("accountDeletion");
const logTrim = lib("logTrim");

const DAY = 86400000;
const PW = "correct-horse-1";
const tmpDirs = [];
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} } });
const exists = p => fs.existsSync(p);

async function seed(names) {
  await notifyEvents.idle();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-acctdel-test-"));
  tmpDirs.push(dir);
  store.init({ dataDir: dir });
  notifications._resetCache();
  const ids = {};
  // The first account is the server's administrator: "boss" stays put.
  for (const n of ["boss"].concat(names)) ids[n] = (await auth.createUser({ username: n, password: PW, displayName: n[0].toUpperCase() + n.slice(1) })).id;
  return { dir, ids, u: n => auth.findUserById(ids[n]) };
}

/* Something of each kind privacy.html lists, for account `id`. */
async function fill(id, otherId) {
  await store.writeCollection(id, { cards: [{ id: "c1", name: "Island", quantity: 1 }] }, -1);
  await store.updatePrefs(id, p => { p.manapool = { email: "x@example.com" }; p.pitneyBowes = { apiKey: "k" }; });
  await store.writeOrders(id, { orders: [{ id: "o1" }] });
  fs.mkdirSync(path.dirname(notifications._fileOf(id)), { recursive: true });
  await store.writeJson(notifications._fileOf(id), { items: [{ id: "n1" }] });
  await auth.createSession(id, {}, null);
  await auth.createPasswordResetToken(id);
  await store.updateTickets(db => { db.tickets.push({ id: "t-" + id, createdBy: id }); });
  if (otherId) {
    await store.updateTradeProposals(db => { db.proposals.push({ id: "p-" + id, fromUserId: id, toUserId: otherId }); });
    await friends._update(doc => { friends._link(doc, id, otherId); });
  }
}
const sessionsOf = async id => Object.values(await store.readSessions()).filter(s => s.userId === id).length;

test("7 days (the default): locked at once, every session ended, due in a week; signing in cancels it", async () => {
  const { ids, u } = await seed(["pat"]);
  await auth.createSession(ids.pat, {}, null);
  const t = Date.parse("2026-12-21T12:00:00Z");
  const out = await del.request(ids.pat, "7", t);
  assert.equal(out.kind, "account");
  assert.equal(out.at, new Date(t + 7 * DAY).toISOString());
  const pat = await u("pat");
  assert.equal(pat.disabled, true);
  assert.equal(pat.deletion.when, "7");
  assert.equal(pat.deletion.by, ids.pat);
  assert.equal(await sessionsOf(ids.pat), 0);
  await assert.rejects(del.request(ids.pat, "7"), e => e.status === 409);
  // An administrator can't quietly switch it back on; only the sign-in calls it off.
  await assert.rejects(auth.setDisabled(ids.pat, false), /being deleted/);

  assert.deepEqual(await del.signInState(pat), { cancel: true });
  const c = await del.cancel(ids.pat);
  assert.equal(c.users, 1);
  const back = await u("pat");
  assert.equal(back.disabled, false);
  assert.equal(back.deletion, undefined);
  assert.equal(await del.signInState(back), null);
  // The request and the cancel are in the account's own activity log.
  const notes = (await audit.query(ids.pat, {})).entries.map(e => e.note).join("\n");
  assert.match(notes, /asked to delete this account\. It goes on .* \(7 days\)/);
  assert.match(notes, /signed in, so the deletion .* is cancelled/);
});

test("90 days: nothing goes until the 90th day; then the account and everything listed for it are erased", async () => {
  const { dir, ids, u } = await seed(["pat", "friend"]);
  await fill(ids.pat, ids.friend);
  await store.updatePrefs(ids.friend, p => { p.friends = [{ username: "pat", share: "full" }, { username: "zed", share: "summary" }]; });
  const t = Date.now();
  const out = await del.request(ids.pat, "90", t);
  assert.equal(out.at, new Date(t + 90 * DAY).toISOString());
  assert.equal(await del.sweep(t + 89 * DAY), 0);
  assert.ok(await u("pat"));
  assert.equal(await del.sweep(t + 90 * DAY + 1000), 1);

  assert.equal(await u("pat"), null);
  assert.ok(await u("friend"), "nobody else goes");
  assert.ok(!exists(path.join(dir, "users", ids.pat)), "collection, saved copies, log, prefs with both connections");
  assert.ok(!exists(path.join(dir, "orders", ids.pat + ".json")));
  assert.ok(!exists(notifications._fileOf(ids.pat)));
  assert.equal(await sessionsOf(ids.pat), 0);
  const resets = await store.readJson(path.join(dir, "password-resets.json"), {});
  assert.ok(!Object.values(resets).some(r => r.userId === ids.pat));
  assert.ok(!(await store.readTickets()).tickets.some(x => x.createdBy === ids.pat));
  assert.equal((await store.readTradeProposals()).proposals.length, 0);
  const fr = await friends.read();
  assert.equal(fr.friendships.length, 0);
  // The friend's sharing entry for the name is gone; their others stay.
  assert.deepEqual((await store.readPrefs(ids.friend)).friends.map(f => f.username), ["zed"]);
  assert.equal(await del.sweep(Date.now() + 365 * DAY), 0, "nothing left to do");
});

test("right away: the same erase, at once", async () => {
  const { dir, ids, u } = await seed(["pat"]);
  await fill(ids.pat);
  const out = await del.request(ids.pat, "now");
  assert.ok(Date.parse(out.at) <= Date.now());
  const done = await del.eraseNow(ids.pat);
  assert.deepEqual(done.users, ["pat"]);
  assert.equal(await u("pat"), null);
  assert.ok(!exists(path.join(dir, "users", ids.pat)));
  assert.ok(!exists(path.join(dir, "orders", ids.pat + ".json")));
});

test("an owner takes the organization: every store, archived too, and every staff and manager login", async () => {
  const { dir, ids, u } = await seed(["owner", "sam", "lee", "gone"]);
  const { org, store: s1 } = await orgs.createOrg(await u("owner"), "Demo Shop");
  const s2 = await orgs.addStore(org.id, "Back room");
  await orgs.archiveStore(s2.id, ids.owner).catch(() => {});
  await auth.setOrgMembership(ids.sam, { orgId: org.id, orgRole: "staff", storeIds: [s1.id] }, { by: ids.owner });
  await auth.setOrgMembership(ids.lee, { orgId: org.id, orgRole: "manager" }, { by: ids.owner });
  await auth.setOrgMembership(ids.gone, { orgId: org.id, orgRole: "staff", storeIds: [s1.id] }, { by: ids.owner });
  await auth.setDisabled(ids.gone, true);   // switched off by an admin before
  await notifyEvents.idle();
  await store.writeCollection("store:" + s1.id, { cards: [{ id: "c1", name: "Island", quantity: 4 }] }, -1);
  await store.writeJson(path.join(dir, "kiosk-accounts.json"), { ["org:" + org.id]: { maxWaiting: 5 }, ["user:" + ids.boss]: { maxWaiting: 9 } });
  await auth.createSession(ids.sam, {}, null);

  const d = await del.describe(ids.owner);
  assert.equal(d.kind, "organization");
  assert.equal(d.org, "Demo Shop");
  assert.deepEqual(d.members.map(m => m.username).sort(), ["gone", "lee", "sam"]);
  assert.equal(d.canDownload, true);
  assert.equal(d.problem, null);

  await del.request(ids.owner, "7");
  for (const n of ["owner", "sam", "lee", "gone"]) assert.equal((await u(n)).disabled, true, n);
  assert.equal(await sessionsOf(ids.sam), 0);
  // Staff signing in are told who asked and when it goes; only the owner cancels.
  const st = await del.signInState(await u("sam"));
  assert.match(st.refuse, /^This store is being deleted: Owner asked for it on .*, and it goes on .*\. Ask Owner/);
  assert.equal(await del.cancel(ids.sam), null);
  // The store's log says so.
  assert.match((await audit.query("store:" + s1.id, {})).entries[0].note, /asked to delete this organization/);

  // Cancel puts each back as it was: the one an admin had switched off stays off.
  await del.cancel(ids.owner);
  for (const n of ["owner", "sam", "lee"]) assert.equal((await u(n)).disabled, false, n);
  assert.equal((await u("gone")).disabled, true);

  await del.request(ids.owner, "now");
  const done = await del.eraseNow(ids.owner);
  assert.equal(done.kind, "organization");
  assert.equal(done.stores, 2);
  for (const n of ["owner", "sam", "lee", "gone"]) assert.equal(await u(n), null, n);
  assert.ok(await u("boss"));
  assert.equal((await store.readOrgs()).orgs.length, 0);
  assert.equal((await store.readStoreList()).stores.length, 0);
  assert.ok(!exists(path.join(dir, "stores", s1.id)));
  assert.ok(!exists(path.join(dir, "stores", s2.id)));
  const ka = await store.readJson(path.join(dir, "kiosk-accounts.json"), {});
  assert.deepEqual(Object.keys(ka), ["user:" + ids.boss]);
});

test("staff and managers take their own login only: the store, its stock and their name on its log stay", async () => {
  const { dir, ids, u } = await seed(["owner", "sam"]);
  const { org, store: s1 } = await orgs.createOrg(await u("owner"), "Demo Shop");
  await auth.setOrgMembership(ids.sam, { orgId: org.id, orgRole: "staff", storeIds: [s1.id] }, { by: ids.owner });
  await notifyEvents.idle();
  await store.writeCollection("store:" + s1.id, { cards: [{ id: "c1", name: "Island", quantity: 4 }] }, -1);
  await audit.append("store:" + s1.id, [{ id: "e1", ts: new Date().toISOString(), action: "add", by: "Sam", byUserId: ids.sam }]);

  const d = await del.describe(ids.sam);
  assert.equal(d.kind, "login");
  assert.deepEqual(d.members, []);
  assert.equal(d.canDownload, false);

  await del.request(ids.sam, "7");
  assert.equal((await u("owner")).disabled, false, "the owner isn't locked");
  assert.equal(await del.sweep(Date.now() + 8 * DAY), 1);
  assert.equal(await u("sam"), null);
  assert.ok(await u("owner"));
  assert.equal((await store.readOrgs()).orgs.length, 1);
  assert.ok(exists(path.join(dir, "stores", s1.id, "current.json")));
  const log = (await audit.query("store:" + s1.id, {})).entries;
  assert.ok(log.some(e => e.id === "e1" && e.by === "Sam"), "their earlier entries keep the name");
  assert.ok(log.some(e => /Sam's login was deleted, as they asked/.test(e.note)));
});

test("an owner with another owner beside them takes only their own login", async () => {
  const { ids, u } = await seed(["owner", "cobb"]);
  const { org } = await orgs.createOrg(await u("owner"), "Two Owners");
  await auth.setOrgMembership(ids.cobb, { orgId: org.id, orgRole: "owner" }, { by: ids.owner });
  await notifyEvents.idle();
  assert.equal((await del.describe(ids.owner)).kind, "login");
});

const connectMp = id => store.updatePrefs(id, p => { p.manapoolAuth = { refreshToken: "r-" + id, scopes: [] }; });

test("a co-owner holding the stores' only Mana Pool connection is refused until the other owner connects", async () => {
  const { ids, u } = await seed(["owner", "cobb"]);
  const { org } = await orgs.createOrg(await u("owner"), "Two Owners");
  await auth.setOrgMembership(ids.cobb, { orgId: org.id, orgRole: "owner" }, { by: ids.owner });
  await notifyEvents.idle();
  await connectMp(ids.owner);
  assert.match((await del.describe(ids.owner)).problem, /other owner hasn't connected Mana Pool.*Settings → Integrations/);
  await assert.rejects(del.request(ids.owner, "7"), e => e.status === 400 && /connect it first/.test(e.message));
  assert.equal((await u("owner")).disabled, false, "nothing locked");
  // Once the other owner connects, it goes ahead.
  await connectMp(ids.cobb);
  assert.equal((await del.describe(ids.owner)).problem, null);
});

test("a co-owner leaving: the stores keep syncing through the other owner, and the order history moves to them", async () => {
  const { dir, ids, u } = await seed(["owner", "cobb"]);
  const { org, store: s1 } = await orgs.createOrg(await u("owner"), "Two Owners");
  await auth.setOrgMembership(ids.cobb, { orgId: org.id, orgRole: "owner" }, { by: ids.owner });
  await notifyEvents.idle();
  await connectMp(ids.cobb);
  await store.writeOrders(ids.owner, { orders: [{ id: "old-1" }, { id: "both" }] });
  await store.writeOrders(ids.cobb, { orders: [{ id: "both" }, { id: "new-1" }] });
  const oel = lib("orderEntryListing");

  await del.request(ids.owner, "7");
  // During the wait the store still sells through Cobb's connection.
  const a = await oel.ownerManapoolAccount("store:" + s1.id);
  assert.equal(a.userId, ids.cobb);
  assert.ok(a.creds);

  assert.equal(await del.sweep(Date.now() + 8 * DAY), 1);
  assert.equal(await u("owner"), null);
  assert.deepEqual((await store.readOrders(ids.cobb)).orders.map(o => o.id).sort(), ["both", "new-1", "old-1"], "no order lost");
  assert.ok(!exists(path.join(dir, "orders", ids.owner + ".json")));
  assert.equal((await store.readOrgs()).orgs[0].ownerId, ids.cobb, "the organization's owner moves to Cobb");
  assert.ok(exists(path.join(dir, "stores", s1.id)));
});

test("Forgot password works for the requester while waiting (and that sign-in cancels it); locked staff get nothing", async () => {
  const { ids, u } = await seed(["owner", "sam"]);
  const { org, store: s1 } = await orgs.createOrg(await u("owner"), "Demo Shop");
  await auth.setOrgMembership(ids.sam, { orgId: org.id, orgRole: "staff", storeIds: [s1.id] }, { by: ids.owner });
  await notifyEvents.idle();
  await del.request(ids.owner, "90");
  assert.equal(auth.canReset(await u("owner")), true);
  assert.equal(auth.canReset(await u("sam")), false);
  const staffTok = await auth.createPasswordResetToken(ids.sam);
  await assert.rejects(auth.consumePasswordResetToken(staffTok, "brand-new-pass-9"), /invalid or has expired/);
  const tok = await auth.createPasswordResetToken(ids.owner);
  const back = await auth.consumePasswordResetToken(tok, "brand-new-pass-9");
  assert.equal(back.id, ids.owner);
  // The reset route then signs them in and cancels, as a sign-in does.
  assert.deepEqual(await del.signInState(back), { cancel: true });
  await del.cancel(ids.owner);
  for (const n of ["owner", "sam"]) assert.equal((await u(n)).disabled, false, n);
});

test("an administrator's Cancel deletion calls off the whole request, logged in the store's activity log", async () => {
  const { ids, u } = await seed(["owner", "sam"]);
  const { org, store: s1 } = await orgs.createOrg(await u("owner"), "Demo Shop");
  await auth.setOrgMembership(ids.sam, { orgId: org.id, orgRole: "staff", storeIds: [s1.id] }, { by: ids.owner });
  await notifyEvents.idle();
  assert.equal(await del.cancel(ids.sam, { admin: await u("boss") }), null, "nothing waiting");
  await del.request(ids.owner, "7");
  // Picked from the staff row: the owner's request is the one cancelled.
  const out = await del.cancel(ids.sam, { admin: await u("boss") });
  assert.equal(out.users, 2);
  assert.equal(out.requester, "owner");
  for (const n of ["owner", "sam"]) { const x = await u(n); assert.equal(x.disabled, false, n); assert.equal(x.deletion, undefined, n); }
  const note = (await audit.query("store:" + s1.id, {})).entries[0];
  assert.match(note.note, /An administrator \(Boss\) cancelled the deletion Owner asked for/);
  assert.equal(note.byUserId, ids.boss);
  assert.equal(await del.sweep(Date.now() + 8 * DAY), 0);
});

test("the server's last administrator can't delete itself; a wrong choice is refused", async () => {
  const { ids } = await seed(["pat"]);
  assert.match((await del.describe(ids.boss)).problem, /last administrator/);
  await assert.rejects(del.request(ids.boss, "7"), e => e.status === 400 && /last administrator/.test(e.message));
  await assert.rejects(del.request(ids.pat, "30"), e => e.status === 400);
});

test("server.log keeps the last 90 days: older lines go, a stack trace goes with its line, an empty old copy is removed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-logtrim-test-"));
  tmpDirs.push(dir);
  const file = path.join(dir, "server.log");
  const now = Date.parse("2026-12-21T12:00:00Z");
  fs.writeFileSync(file + ".1", "2026-01-02 10:00:00  login: pat from 1.2.3.4\n");
  fs.writeFileSync(file, [
    "2026-09-01 10:00:00  login: pat from 1.2.3.4",
    "Error: boom",
    "    at old (x.js:1)",
    "2026-09-23 10:00:00  login: sam from 5.6.7.8",
    "    at new (x.js:2)",
    "2026-12-21 09:00:00  login: lee from 9.9.9.9",
    ""
  ].join("\n"));
  assert.equal(logTrim.trim(file, now), 4);
  assert.ok(!exists(file + ".1"));
  assert.equal(fs.readFileSync(file, "utf8"),
    "2026-09-23 10:00:00  login: sam from 5.6.7.8\n    at new (x.js:2)\n2026-12-21 09:00:00  login: lee from 9.9.9.9\n");
  assert.equal(logTrim.trim(file, now), 0, "nothing more to drop");
});
