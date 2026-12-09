"use strict";
/* Move to desktop (#522, slice 4 of #517): one file out of the hosted site,
   into an empty desktop copy. One way only: the desktop never contacts the
   hosted site; the person carries the file.

   What goes in (paths are data-dir relative, so the same reader can serve a
   later backup of the whole data folder, #546):
     users.json             the accounts, with no password, 2FA or recovery
                            code (USER_FIELDS), and no invites
     orgs.json, stores.json the organization and every store of it, archived too
     users/<id>/**, stores/<id>/**
                            every JSON file of each account and store: the
                            collection (cards, locations, receipts, pick
                            history, customers, settings, costs, decks,
                            trades...), its activity log, prefs.json without
                            the Mana Pool and shipping connections, Mana
                            Pool activity, order-entry listings. Not rev/:
                            the 30+10 earlier versions are each a whole copy
                            of the collection, and stay on the hosted site
     orders/<id>.json, notifications/<id>.json
                            each account's Mana Pool orders and its bell
     friends.json, tradeProposals.json
                            only between two accounts in the file
     kiosk-accounts.json    the kiosk's limits, not its PIN
   Market prices and their history are not in it: the data feed (#520)
   brings those to every desktop copy.

   Who exports what (the route checks): a personal account exports itself;
   an organization's owner exports the organization, every store and every
   member's account. A manager or staff member can't: the store isn't
   theirs to take, and their own account goes with the owner's file.

   No credential is ever in the file. They are left out on the way (users by
   an allow-list, prefs and kiosk records by a deny-list), and then every
   entry is checked again for any credential-named field or sealed or hashed
   value (credentialIn): one found stops the export with nothing sent. The
   import runs the same check, so a hand-edited file can't plant a password.

   The file: gzip of one JSON object per line. A header (kind, format), one
   { path, data } line per file, then { end, entries, counts }, so a cut-off
   download is caught. */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { once } = require("events");
const store = require("./store");

const KIND = "grimoire-move";
const FORMAT = 1;
const EXT = ".grimoire";

const err = (status, message) => Object.assign(new Error(message), { status });

/* ------------------------------ what never goes in ------------------------------ */
/* Every credential this app keeps, by field name: passwords and their
   hashes, two-factor secrets and recovery codes, the desktop recovery code,
   the kiosk PIN, Mana Pool's and the shipping account's keys and tokens,
   and the instance's own email/GitHub/Mana Pool app secrets. */
const CREDENTIAL_KEYS = new Set([
  "pwd", "password", "passwordHash", "pinHash", "totp", "totpPending", "totpRecovery", "desktopRecovery",
  "accessToken", "refreshToken", "apiKey", "apiSecret", "clientSecret"
]);
// store.sealSecret()'s mark, and auth.hashPassword()'s.
const SEALED_VALUE = /^(gcm1:|scrypt\$)/;

/* The first credential found in a value, as "where.key", or null. */
function credentialIn(value, where) {
  const stack = [[value, where || ""]];
  while (stack.length) {
    const [v, at] = stack.pop();
    if (typeof v === "string") { if (SEALED_VALUE.test(v)) return at || "(value)"; continue; }
    if (!v || typeof v !== "object") continue;
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) stack.push([v[i], at + "[" + i + "]"]); continue; }
    for (const k of Object.keys(v)) {
      const here = at ? at + "." + k : k;
      if (CREDENTIAL_KEYS.has(k) && v[k] != null && v[k] !== "") return here;
      stack.push([v[k], here]);
    }
  }
  return null;
}

/* An account as it travels: who it is and its place in the organization. */
const USER_FIELDS = ["id", "username", "displayName", "email", "role", "createdAt", "disabled",
  "orgId", "orgRole", "storeIds", "inviteAllowance"];
function plainUser(u) {
  const out = {};
  for (const k of USER_FIELDS) if (u && u[k] !== undefined) out[k] = u[k];
  return out;
}
// prefs.json keys that are connections to somewhere else, made again on the desktop.
const PREF_CONNECTIONS = ["manapool", "manapoolAuth", "pitneyBowes"];
function plainPrefs(p) {
  const out = Object.assign({}, p);
  for (const k of PREF_CONNECTIONS) delete out[k];
  return out;
}
function plainKiosk(rec) {
  const out = Object.assign({}, rec);
  delete out.pinHash; delete out.setAt; delete out.setBy;
  return out;
}

/* ------------------------------ paths ------------------------------ */
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/* Ids are random base64url (http.randomId), so a segment can start with
   "-" (1 id in 64) or "_": never with ".", so no dotfile and no "..". */
const SEG = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}$/;
const SHARED = ["users.json", "orgs.json", "stores.json", "friends.json", "tradeProposals.json", "kiosk-accounts.json"];

/* A path the file may hold: { top, id } (top = "users" | "stores" | "orders"
   | "notifications" | the shared file's name), or null. Never "..", never a
   revision (rev/), always .json. */
function checkPath(rel) {
  if (typeof rel !== "string" || rel.length > 400) return null;
  if (SHARED.includes(rel)) return { top: rel, id: null };
  const bits = rel.split("/");
  if (bits.some(b => !SEG.test(b) || b.includes(".."))) return null;
  if (!rel.endsWith(".json")) return null;
  if ((bits[0] === "orders" || bits[0] === "notifications") && bits.length === 2) {
    const id = bits[1].slice(0, -5);
    return ID.test(id) ? { top: bits[0], id } : null;
  }
  if ((bits[0] === "users" || bits[0] === "stores") && bits.length >= 3 && ID.test(bits[1]) && bits[2] !== "rev") {
    return { top: bits[0], id: bits[1] };
  }
  return null;
}

/* Every .json file under an account's or store's folder, relative to the
   data dir, except its revisions. Left-aside corrupt copies (.corrupt.<n>)
   and anything else not ending .json stay behind. */
async function jsonFilesUnder(top, id) {
  const root = store.p(top, id);
  const out = [];
  async function walk(dir, rel) {
    let names;
    try { names = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    for (const d of names) {
      const r = rel ? rel + "/" + d.name : d.name;
      if (d.isDirectory()) { if (!(rel === "" && d.name === "rev")) await walk(path.join(dir, d.name), r); }
      else if (d.isFile() && d.name.endsWith(".json") && checkPath(top + "/" + id + "/" + r)) out.push(top + "/" + id + "/" + r);
    }
  }
  await walk(root, "");
  return out.sort();
}

/* ------------------------------ counts ------------------------------ */
function countInto(counts, rel, data) {
  const st = /^(users|stores)\/[^/]+\/current\.json$/.test(rel) && data && data.state;
  if (st) {
    const arr = k => (Array.isArray(st[k]) ? st[k] : []);
    counts.stacks += arr("cards").length;
    counts.cards += arr("cards").reduce((n, r) => n + (Number(r && r.quantity) || 0), 0);
    counts.locations += arr("locations").length;
    counts.receipts += arr("receipts").length;
    counts.customers += arr("customers").length;
    counts.sealed += arr("sealed").length;
    counts.pickLists += arr("pickLists").length;
  }
  if (/^orders\//.test(rel) && data && Array.isArray(data.orders)) counts.orders += data.orders.length;
  if (/\/audit\/day\//.test(rel) && Array.isArray(data)) counts.auditEntries += data.length;
}
const emptyCounts = () => ({ accounts: 0, stores: 0, stacks: 0, cards: 0, locations: 0, receipts: 0,
  customers: 0, sealed: 0, pickLists: 0, orders: 0, auditEntries: 0 });

/* ------------------------------ export ------------------------------ */
/* What `user` may take: null, or a refusal (status 403). */
function exportProblem(user) {
  if (!user) return err(401, "Sign in first.");
  if (user.orgId && user.orgRole !== "owner") {
    return err(403, "Your store's owner moves the store, with every account in it, yours too. Ask them to download it.");
  }
  return null;
}

/* The accounts, organization and stores in this user's file. */
async function scopeOf(user) {
  const db = await store.readUsers();
  const me = db.users.find(u => u.id === user.id);
  if (!me) throw err(404, "No such account.");
  if (!me.orgId) return { scope: "account", owner: me, org: null, stores: [], users: [me] };
  const org = (await store.readOrgs()).orgs.find(o => o.id === me.orgId);
  if (!org) throw err(500, "This account's organization is missing.");
  const stores = (await store.readStoreList()).stores.filter(s => s.orgId === org.id);
  const users = db.users.filter(u => u.orgId === org.id);
  return { scope: "organization", owner: me, org, stores, users };
}

/* Writes the whole file for `user` to destFile (a temporary file: the route
   sends it once it's complete, so a failure halfway sends nothing).
   Returns { counts, entries, scope }. */
async function writeExport(user, destFile, meta) {
  const problem = exportProblem(user);
  if (problem) throw problem;
  const sc = await scopeOf(user);
  const ids = new Set(sc.users.map(u => u.id));
  const counts = emptyCounts();
  counts.accounts = sc.users.length;
  counts.stores = sc.stores.length;

  const gz = zlib.createGzip({ level: 6 });
  const out = fs.createWriteStream(destFile);
  gz.pipe(out);
  const done = once(out, "close");
  let failed = null;
  gz.on("error", e => { failed = failed || e; });
  out.on("error", e => { failed = failed || e; });
  const line = async obj => {
    if (failed) throw failed;
    if (!gz.write(JSON.stringify(obj) + "\n")) await once(gz, "drain");
  };
  let entries = 0;
  const entry = async (rel, data) => {
    if (!checkPath(rel)) throw err(500, "Export refused a path it can't carry: " + rel);
    const hit = credentialIn(data, rel);
    // Never reached by the code above: every credential is stripped first.
    // This is the guarantee, should anything new ever be stored in a file.
    if (hit) throw err(500, "Export stopped: " + hit + " looks like a password or key, and a move file never carries one.");
    countInto(counts, rel, data);
    entries++;
    await line({ path: rel, data });
  };

  try {
    await line({
      kind: KIND, format: FORMAT, exportedAt: new Date().toISOString(), fromVersion: (meta && meta.version) || "",
      scope: sc.scope, owner: { id: sc.owner.id, username: sc.owner.username },
      org: sc.org ? { id: sc.org.id, name: sc.org.name } : null
    });
    await entry("users.json", { users: sc.users.map(plainUser), invites: [] });
    await entry("orgs.json", { orgs: sc.org ? [sc.org] : [] });
    await entry("stores.json", { stores: sc.stores });

    const fr = await store.readJson(store.p("friends.json"), {});
    const both = (a, b) => ids.has(a) && ids.has(b);
    await entry("friends.json", {
      friendships: (Array.isArray(fr.friendships) ? fr.friendships : []).filter(f => f && both(f.a, f.b)),
      requests: (Array.isArray(fr.requests) ? fr.requests : []).filter(r => r && both(r.from, r.to))
    });
    const tp = await store.readTradeProposals();
    await entry("tradeProposals.json", {
      proposals: (tp.proposals || []).filter(x => x && both(x.fromUserId, x.toUserId))
    });
    const ka = await store.readJson(store.p("kiosk-accounts.json"), {});
    const kiosk = {};
    const keys = sc.users.map(u => "user:" + u.id).concat(sc.org ? ["org:" + sc.org.id] : []);
    for (const k of keys) if (ka && ka[k] && typeof ka[k] === "object") kiosk[k] = plainKiosk(ka[k]);
    await entry("kiosk-accounts.json", kiosk);

    const folders = sc.stores.map(s => ["stores", s.id]).concat(sc.users.map(u => ["users", u.id]));
    for (const [top, id] of folders) {
      for (const rel of await jsonFilesUnder(top, id)) {
        let data = await store.readJson(store.p(...rel.split("/")), undefined);
        if (data === undefined) continue;   // gone (or set aside as corrupt) since the listing
        if (rel.endsWith("/prefs.json")) data = plainPrefs(data);
        await entry(rel, data);
      }
    }
    for (const u of sc.users) {
      for (const top of ["orders", "notifications"]) {
        const data = await store.readJson(store.p(top, u.id + ".json"), undefined);
        if (data !== undefined) await entry(top + "/" + u.id + ".json", data);
      }
    }
    await line({ end: true, entries, counts });
    gz.end();
    await done;
    if (failed) throw failed;
  } catch (e) {
    gz.destroy(); out.destroy();
    await fsp.unlink(destFile).catch(() => {});
    throw e;
  }
  return { counts, entries, scope: sc.scope, owner: sc.owner.username, org: sc.org ? sc.org.name : null };
}

/* ------------------------------ reading a file ------------------------------ */
const NOT_A_MOVE_FILE = "That isn't a Grimoire move file. Pick the file you downloaded from the hosted site (its name ends in " + EXT + ").";
const CUT_OFF = "The file is incomplete or damaged (the download may have been cut off). Download it again from the hosted site.";

/* Lines of a gzip file, one at a time, whole lines only. Throws on a
   damaged or cut-off file. */
async function* linesOf(file, msgs) {
  // The backup's reader (#546) passes its own words.
  const words = msgs || { notOurs: NOT_A_MOVE_FILE, cutOff: CUT_OFF };
  const fh = await fsp.open(file, "r");
  try {
    const head = Buffer.alloc(2);
    await fh.read(head, 0, 2, 0);
    if (head[0] !== 0x1f || head[1] !== 0x8b) throw err(400, words.notOurs);
  } finally { await fh.close(); }
  // Closed however the reading ends: a caller that stops early (the backup
  // list reads only the first line) or a throw must not leave the file
  // open, or Windows won't let anyone delete it.
  const src = fs.createReadStream(file);
  const gunzip = src.pipe(zlib.createGunzip());
  let parts = [];
  try {
    for await (const chunk of gunzip) {
      let from = 0, nl;
      while ((nl = chunk.indexOf(10, from)) !== -1) {
        parts.push(chunk.subarray(from, nl));
        yield Buffer.concat(parts).toString("utf8");
        parts = [];
        from = nl + 1;
      }
      if (from < chunk.length) parts.push(chunk.subarray(from));
    }
  } catch (e) {
    if (e.status) throw e;
    throw err(400, words.cutOff);
  } finally {
    src.destroy();
    gunzip.destroy();
  }
  if (parts.length && Buffer.concat(parts).toString("utf8").trim()) throw err(400, words.cutOff);
}

/* Reads and checks the whole file. With stageDir, each account's and
   store's files are written under it in the data dir's own layout; the
   shared files come back in `shared`. Nothing outside stageDir is touched.
   Returns { header, counts, shared, tops } (tops: the folders and files
   staged, data-dir relative). Throws status 400 with a plain message. */
async function readMove(file, stageDir) {
  let header = null, end = null, n = 0;
  const shared = {};
  const seen = new Set();
  const tops = new Set();
  const ids = { users: new Set(), stores: new Set(), orders: new Set(), notifications: new Set() };
  const counts = emptyCounts();
  for await (const text of linesOf(file)) {
    if (!text.trim()) continue;
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw err(400, header ? CUT_OFF : NOT_A_MOVE_FILE); }
    if (!header) {
      // The format is checked before anything else in the file is read.
      if (!obj || obj.kind !== KIND || !Number.isInteger(obj.format) || obj.format < 1) throw err(400, NOT_A_MOVE_FILE);
      if (obj.format > FORMAT) throw err(400, "This file was made by a newer Grimoire than this copy. Update this copy of Grimoire, then try again.");
      if (!obj.owner || !ID.test(String(obj.owner.id || "")) || !["account", "organization"].includes(obj.scope)) throw err(400, NOT_A_MOVE_FILE);
      header = obj;
      continue;
    }
    if (end) throw err(400, CUT_OFF);
    if (obj && obj.end === true) { end = obj; continue; }
    const where = obj && checkPath(obj.path);
    if (!where || !("data" in obj)) throw err(400, "The file holds something a move file can't (" + String(obj && obj.path).slice(0, 80) + "). Download it again from the hosted site.");
    if (seen.has(obj.path)) throw err(400, "The file holds " + obj.path + " twice. Download it again from the hosted site.");
    seen.add(obj.path);
    const hit = credentialIn(obj.data, obj.path);
    if (hit) throw err(400, "The file holds a password or key (" + hit + "), which a move file never does. It may have been edited: download it again from the hosted site.");
    n++;
    countInto(counts, obj.path, obj.data);
    if (where.id === null) { shared[obj.path] = obj.data; continue; }
    ids[where.top].add(where.id);
    const top = where.top === "users" || where.top === "stores" ? where.top + "/" + where.id : obj.path;
    tops.add(top);
    if (stageDir) {
      const dest = path.join(stageDir, ...obj.path.split("/"));
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, JSON.stringify(obj.data), "utf8");
    }
  }
  if (!header) throw err(400, NOT_A_MOVE_FILE);
  if (!end || end.entries !== n) throw err(400, CUT_OFF);

  // What the file says must hang together.
  const bad = why => err(400, "The file doesn't hang together (" + why + "). Download it again from the hosted site.");
  for (const f of ["users.json", "orgs.json", "stores.json"]) if (!shared[f]) throw bad("no " + f);
  const users = Array.isArray(shared["users.json"].users) ? shared["users.json"].users.map(plainUser) : [];
  const orgsList = Array.isArray(shared["orgs.json"].orgs) ? shared["orgs.json"].orgs : [];
  const storeList = Array.isArray(shared["stores.json"].stores) ? shared["stores.json"].stores : [];
  const userIds = new Set(), names = new Set();
  for (const u of users) {
    if (!ID.test(String(u.id || "")) || typeof u.username !== "string" || !u.username) throw bad("an account without an id or name");
    if (userIds.has(u.id) || names.has(u.username)) throw bad("an account twice");
    userIds.add(u.id); names.add(u.username);
  }
  if (!userIds.has(header.owner.id)) throw bad("the owner's account is missing");
  const storeIds = new Set();
  for (const s of storeList) {
    if (!s || !ID.test(String(s.id || ""))) throw bad("a store without an id");
    storeIds.add(s.id);
  }
  if (header.scope === "account") {
    if (users.length !== 1 || orgsList.length || storeList.length) throw bad("a single account with more in it");
  } else {
    const org = orgsList[0];
    if (orgsList.length !== 1 || !org || !ID.test(String(org.id || ""))) throw bad("no organization");
    if (users.some(u => u.orgId !== org.id) || storeList.some(s => s.orgId !== org.id)) throw bad("an account or store from another organization");
  }
  for (const top of ["users", "orders", "notifications"]) for (const id of ids[top]) if (!userIds.has(id)) throw bad(top + " of an account not in the file");
  for (const id of ids.stores) if (!storeIds.has(id)) throw bad("a store not in the file");
  shared["users.json"] = { users, invites: [] };
  counts.accounts = users.length;
  counts.stores = storeList.length;
  return { header, counts, shared, tops: [...tops].sort() };
}

/* ------------------------------ importing ------------------------------ */
/* What each of a collection's lists is called on the page, and whether
   Settings -> Erase this collection clears it (settings.page.js #wipe).
   The refusal names what's actually there, so nobody erases and gets the
   same refusal again. */
const STATE_WORDS = {
  cards: ["cards", true], locations: ["locations", true], receipts: ["receipts", true],
  pickList: ["pick lists", false], pickLists: ["pick lists", true], deckList: ["deck list", true],
  history: ["history", true], trades: ["trades", true],
  decks: ["saved decks (Deck List)", false], returns: ["returns (Returns)", false],
  listingRules: ["listing rules (Listings)", false], listingKeepExceptions: ["listing rules (Listings)", false],
  priceRules: ["price rules (Listings)", false], watchList: ["watch list (Buy List)", false],
  sealed: ["sealed products (Sealed)", false], sealedPriceRules: ["sealed price rules (Listings)", false],
  customers: ["customers (Customers)", false], customerWants: ["customer wants (Customers)", false],
  customerAliases: ["customers (Customers)", false], restockMatches: ["customer wants (Customers)", false],
  receiving: ["receipts open on the floor (Receive)", false], receivingLines: ["receipts open on the floor (Receive)", false]
};
/* Not records: the log, and the marks deleted customers leave behind (so
   a sync doesn't bring them back) - nothing anyone could clear. */
const NOT_RECORDS = new Set(["audit", "customerTombstones"]);

/* Why this desktop copy can't take a file, or null. Only an empty copy can:
   the administrator doing it is its only account, and has nothing in it. */
async function importProblem(importer) {
  const use = await inUse(importer);
  if (use) return use;
  const coll = await store.readCollection(importer.id);
  const st = coll.state || {};
  const used = Object.keys(st).filter(k => !NOT_RECORDS.has(k) && Array.isArray(st[k]) && st[k].length);
  const orders = await store.readOrders(importer.id);
  const hasOrders = !!(orders && Array.isArray(orders.orders) && orders.orders.length);
  if (!used.length && !hasOrders) return null;
  const words = list => [...new Set(list)].join(", ");
  const erasable = used.filter(k => STATE_WORDS[k] && STATE_WORDS[k][1]).map(k => STATE_WORDS[k][0]);
  const elsewhere = used.filter(k => !(STATE_WORDS[k] && STATE_WORDS[k][1])).map(k => STATE_WORDS[k] ? STATE_WORDS[k][0] : k);
  let msg = "Your account here already has records in it: " + words(erasable.concat(elsewhere, hasOrders ? ["Mana Pool orders"] : [])) +
    ". Moving in works only into an empty account, so nothing of either gets mixed up.";
  const steps = [];
  if (erasable.length) steps.push("clear the " + words(erasable) + " with Erase this collection (below)");
  if (elsewhere.length) steps.push("delete the " + words(elsewhere) + " on " + (new Set(elsewhere).size > 1 ? "their own pages" : "its own page"));
  if (steps.length) msg += " To move in anyway, " + steps.join(" and ") + ", then choose the file again.";
  if (hasOrders) msg += " Mana Pool orders fetched here can't be cleared, so moving in works only on a fresh copy.";
  return msg;
}

/* Marks a copy that has taken a file: it takes no second one, and the
   page leaves the move out from then on. */
const movedInFile = () => store.p("moved-in.json");

/* Why this copy is plainly in use (it has taken a file already, or has
   more accounts, or a store), or null: then the page doesn't offer the
   move at all. */
async function inUse(importer) {
  const moved = await store.readJson(movedInFile(), null).catch(() => null);
  if (moved && moved.at) {
    return "This copy of Grimoire has already taken a moved file" + (moved.owner ? " (" + moved.owner + ")" : "") +
      ". It takes only one: to move again, start from a fresh copy.";
  }
  const db = await store.readUsers();
  if (db.users.length !== 1 || db.users[0].id !== importer.id) {
    return "This copy of Grimoire already has other accounts. Moving in works only on a fresh copy, where your account is the only one.";
  }
  if ((await store.readOrgs()).orgs.length || (await store.readStoreList()).stores.length) {
    return "This copy of Grimoire already has a store in it. Moving in works only on a fresh copy.";
  }
  return null;
}

const exists = f => fsp.access(f).then(() => true, () => false);

/* Puts a read and staged file in place, all or nothing. The importer's own
   account (made when this copy was set up) becomes the file's owner
   account: the file's id, name and records, with this copy's password,
   two-factor sign-in, recovery code and any Mana Pool or shipping
   connection already made here. Every other account arrives with no
   password: an administrator sets one under Admin -> Accounts.
   Returns { owner, needPassword }. */
async function commit(read, stageDir, importer) {
  const ownerId = read.header.owner.id;
  return store.withLock("move-import", async () => {
    const problem = await importProblem(importer);
    if (problem) throw err(409, problem);
    for (const rel of read.tops) {
      if (await exists(store.p(...rel.split("/")))) throw err(409, "This copy already has " + rel + ". Moving in works only on a fresh copy.");
    }
    // The connections made on this PC before the move stay with the owner.
    const mine = await store.readJson(store.p("users", importer.id, "prefs.json"), {}).catch(() => ({}));
    const carried = {};
    for (const k of PREF_CONNECTIONS) if (mine && mine[k] !== undefined) carried[k] = mine[k];
    if (Object.keys(carried).length) {
      const f = path.join(stageDir, "users", ownerId, "prefs.json");
      const cur = await store.readJson(f, {});
      await fsp.mkdir(path.dirname(f), { recursive: true });
      await fsp.writeFile(f, JSON.stringify(Object.assign({}, cur, carried)), "utf8");
      if (!read.tops.includes("users/" + ownerId)) read.tops.push("users/" + ownerId);
    }

    const moved = [];
    const before = new Map();   // shared file -> its text before, or null
    const keep = async name => { before.set(name, await fsp.readFile(store.p(name), "utf8").catch(() => null)); };
    let usersWritten = false;
    try {
      for (const rel of read.tops) {
        const dest = store.p(...rel.split("/"));
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        // Defender or the indexer can hold a file written moments ago in readMove.
        await store.renameWithRetry(path.join(stageDir, ...rel.split("/")), dest);
        moved.push(rel);
      }
      const sh = read.shared;
      await store.withLock("orgs", async () => {
        await keep("orgs.json");
        if ((await store.readOrgs()).orgs.length) throw err(409, "This copy of Grimoire already has a store in it.");
        await store.writeJson(store.p("orgs.json"), { orgs: sh["orgs.json"].orgs || [] });
      });
      await store.withLock("stores", async () => {
        await keep("stores.json");
        if ((await store.readStoreList()).stores.length) throw err(409, "This copy of Grimoire already has a store in it.");
        await store.writeJson(store.p("stores.json"), { stores: sh["stores.json"].stores || [] });
      });
      const fr = sh["friends.json"] || {};
      await store.withLock("friends", async () => {
        await keep("friends.json");
        const doc = await store.readJson(store.p("friends.json"), {});
        await store.writeJson(store.p("friends.json"), {
          friendships: (doc.friendships || []).concat(Array.isArray(fr.friendships) ? fr.friendships : []),
          requests: (doc.requests || []).concat(Array.isArray(fr.requests) ? fr.requests : [])
        });
      });
      const tp = sh["tradeProposals.json"] || {};
      await store.withLock("tradeProposals", async () => {
        await keep("tradeProposals.json");
        const doc = await store.readTradeProposals();
        doc.proposals = (doc.proposals || []).concat(Array.isArray(tp.proposals) ? tp.proposals : []);
        await store.writeJson(store.p("tradeProposals.json"), doc);
      });
      const ka = sh["kiosk-accounts.json"] || {};
      await store.withLock("kiosk-accounts", async () => {
        await keep("kiosk-accounts.json");
        const doc = await store.readJson(store.p("kiosk-accounts.json"), {});
        const next = Object.assign({}, doc && typeof doc === "object" ? doc : {});
        delete next["user:" + importer.id];
        for (const [k, v] of Object.entries(ka)) if (/^(user|org):[A-Za-z0-9_-]{1,64}$/.test(k) && v && typeof v === "object") next[k] = plainKiosk(v);
        await store.writeJson(store.p("kiosk-accounts.json"), next);
      });
      // users.json last: until it's written, nobody can sign in to anything moved in.
      const result = await store.withLock("users", async () => {
        const db = await store.readUsers();
        if (db.users.length !== 1 || db.users[0].id !== importer.id) throw err(409, "This copy of Grimoire already has other accounts.");
        const me = db.users[0];
        const needPassword = [];
        db.users = sh["users.json"].users.map(u => {
          const x = plainUser(u);
          if (x.id === ownerId) {
            x.role = "admin";
            x.disabled = false;
            for (const k of ["pwd", "totp", "totpRecovery", "desktopRecovery"]) if (me[k] !== undefined) x[k] = me[k];
          } else {
            // The hosted site's own roles (administrator, moderator) were for
            // running that site; here the owner runs it. Store roles stay.
            x.role = "user";
            if (!x.disabled) needPassword.push(x.username);
          }
          return x;
        });
        await store.writeJson(store.p("users.json"), db);
        usersWritten = true;
        return { owner: db.users.find(u => u.id === ownerId), needPassword };
      });
      // Past the point of no return: a failed mark only means the page
      // explains the refusal instead of leaving the move out.
      await store.writeJson(movedInFile(), {
        at: new Date().toISOString(), owner: result.owner.username, scope: read.header.scope || ""
      }).catch(() => {});
      // This copy's first account is gone now; so are its (empty) files.
      if (importer.id !== ownerId) {
        await fsp.rm(store.p("users", importer.id), { recursive: true, force: true }).catch(() => {});
        await fsp.rm(store.p("orders", importer.id + ".json"), { force: true }).catch(() => {});
        await fsp.rm(store.p("notifications", importer.id + ".json"), { force: true }).catch(() => {});
        store.forgetOwner(importer.id);
      }
      return result;
    } catch (e) {
      if (!usersWritten) {
        for (const rel of moved.reverse()) {
          await store.renameWithRetry(store.p(...rel.split("/")), path.join(stageDir, ...rel.split("/"))).catch(() =>
            fsp.rm(store.p(...rel.split("/")), { recursive: true, force: true }).catch(() => {}));
        }
        for (const [name, text] of before) {
          if (text == null) await fsp.rm(store.p(name), { force: true }).catch(() => {});
          else await store.writeFileAtomic(store.p(name), text).catch(() => {});
        }
      }
      throw e;
    }
  });
}

/* A fresh folder under the data dir's tmp/ (the same disk, so the moves
   into place are renames). */
async function stageDirFor() {
  const d = store.p("tmp", "move-" + crypto.randomBytes(6).toString("hex"));
  await fsp.mkdir(d, { recursive: true });
  return d;
}

/* The import's summary for the page: what's in the file, in plain numbers. */
function summary(read) {
  const users = read.shared["users.json"].users;
  const stores = (read.shared["stores.json"].stores || []);
  return {
    scope: read.header.scope, exportedAt: read.header.exportedAt || null, fromVersion: read.header.fromVersion || "",
    owner: read.header.owner.username || "",
    org: read.header.org ? read.header.org.name || "" : "",
    accounts: users.map(u => ({ username: u.username, displayName: u.displayName || u.username, orgRole: u.orgRole || null, disabled: !!u.disabled })),
    stores: stores.map(s => ({ name: s.name || "Store", archived: !!s.archived })),
    counts: read.counts
  };
}

module.exports = {
  KIND, FORMAT, EXT, CREDENTIAL_KEYS, USER_FIELDS, PREF_CONNECTIONS,
  credentialIn, plainUser, plainPrefs, checkPath, exportProblem, writeExport,
  readMove, importProblem, inUse, commit, stageDirFor, summary,
  // For the local backup (#546): the same file shape, path segments and counts.
  linesOf, SEG, countInto, emptyCounts
};
