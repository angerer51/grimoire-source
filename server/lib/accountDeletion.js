"use strict";
/* Delete my account (#585): a person deletes their own website account,
   from Settings -> Account. Hosted site only (desktop.HOSTED_ONLY): a
   desktop copy's data is on the person's own computer.

   What goes (the owner's answers on #585):
   - a personal account ("account"): the account and its own collection;
   - an organization's owner ("organization"): the organization, every store
     in it (archived ones too) with all their data, and every staff and
     manager login in it. An owner with another active owner beside them
     takes only their own login, since the business goes on: their Mana
     Pool orders move to the other owner, and while their connection is the
     only one the stores sell through, the request is refused;
   - a staff member or manager ("login"): their own login and personal
     settings only. The store's stock, orders and customers stay with the
     owner, and their name stays on the activity-log entries they made.

   When (one of three, picked in the confirm and kept on the request as a due
   date, so the sweep just compares dates):
   - "now": no wait. The same erase() the sweep runs, at once.
   - "7" (the default) or "90" days: every account it takes is locked at
     once (disabled, every session ended), so it is hidden everywhere a
     disabled account is. The requester signing back in before the date
     cancels it and puts every account back as it was (wasDisabled); so does
     a password reset that signs them in (auth.canReset lets the requester,
     only, have a link while waiting), and an administrator's "Cancel
     deletion" on Admin -> Accounts. Anyone else it locked who signs in is
     told who asked and when it goes.
     sweep() (server/index.js, every minute) erases what's due.

   On a user record while it waits:
     deletion: { requestedAt, at, by, kind, when, wasDisabled }
   `by` is the requester's id; the requester's own record has by === id.

   erase() removes everything privacy.html section 1 lists for the accounts
   and stores it takes, and does the account records themselves LAST: a
   restart or crash partway leaves the request in place, and the next sweep
   runs it again (every step is safe to repeat). It holds no file handle
   between steps, so a restart never waits on it. The steps, in order:
     Mana Pool revoked at Mana Pool, then its tokens erased (mpAuth.disconnect),
     and its activity flushed so nothing writes into a deleted folder;
     sessions; password-reset links; friendships, friend requests and the
     former friends' sharing entries for the name; trade offers to or from
     them (or from a store that goes); support tickets they opened; kiosk
     sign-ins and kiosk settings; users/<id>/ (collection, saved copies,
     activity log, prefs with the Pitney Bowes key and Mana Pool tokens,
     Mana Pool activity, order-entry listings), stores/<id>/ (the same for a
     store), orders/<id>.json (Mana Pool orders and labels),
     notifications/<id>.json; then in users.json the accounts and the
     invites they made (or for the organization), orgs.json's organization
     and stores.json's stores.
   Not here: the server log, which keeps 90 days for everyone (trimLog in
   server/index.js); a bug report already copied into the private GitHub
   tracker; invite requests and shop enquiries, which belong to no account. */

const fsp = require("fs/promises");
const crypto = require("crypto");
const store = require("./store");
const auth = require("./auth");
const sharing = require("./sharing");

const DAY_MS = 86400000;
const WHEN_DAYS = { now: 0, "7": 7, "90": 90 };
const DEFAULT_WHEN = "7";

let log = () => {};
function init(opts) { if (opts && typeof opts.log === "function") log = opts.log; }

const err = (status, message) => Object.assign(new Error(message), { status });
const nameOf = u => (u && (u.displayName || u.username)) || "someone";
const dayText = iso => {
  const d = new Date(iso);
  return isNaN(d) ? String(iso || "") : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
};

/* Which accounts and stores a request by `me` takes. db: users.json. */
function scopeIn(db, orgsDoc, storesDoc, me) {
  if (!me.orgId) return { kind: "account", users: [me], org: null, stores: [] };
  const org = ((orgsDoc && orgsDoc.orgs) || []).find(o => o.id === me.orgId) || { id: me.orgId, name: "" };
  const others = db.users.filter(u => u.id !== me.id && u.orgId === me.orgId);
  const otherOwner = others.some(u => u.orgRole === "owner" && !u.disabled && !u.deletion);
  if (me.orgRole === "owner" && !otherOwner) {
    return { kind: "organization", users: [me].concat(others), org,
      stores: ((storesDoc && storesDoc.stores) || []).filter(s => s.orgId === me.orgId) };
  }
  return { kind: "login", users: [me], org, stores: [] };
}

/* Why this request can't go ahead, or null. The server's last active
   administrator can't delete itself (nobody would be left to run it). */
function problemIn(db, sc) {
  const ids = new Set(sc.users.map(u => u.id));
  const goingAdmin = sc.users.some(u => u.role === "admin");
  const leftAdmins = db.users.filter(u => u.role === "admin" && !u.disabled && !u.deletion && !ids.has(u.id)).length;
  if (goingAdmin && !leftAdmins) {
    return "This is the server's last administrator account" + (sc.users.length > 1 ? " (or it goes with yours)" : "") +
      ", so it can't be deleted. Make another account an administrator first.";
  }
  return null;
}

const readAll = async () => ({
  db: await store.readUsers(), orgsDoc: await store.readOrgs(), storesDoc: await store.readStoreList()
});

/* What Settings shows in the confirm. Never another person's email. */
async function describe(userId, now) {
  const { db, orgsDoc, storesDoc } = await readAll();
  const me = db.users.find(u => u.id === userId);
  if (!me) throw err(404, "No such account.");
  const sc = scopeIn(db, orgsDoc, storesDoc, me);
  const t = Number(now) || Date.now();
  return {
    kind: sc.kind,
    org: sc.org ? sc.org.name || "" : null,
    stores: sc.stores.map(s => s.name || ""),
    // The other logins that go with it (an owner's staff and managers).
    members: sc.users.filter(u => u.id !== me.id)
      .map(u => ({ username: u.username, displayName: nameOf(u), orgRole: u.orgRole || null })),
    twoFactor: auth.hasTwoFactor(me),
    canDownload: sc.kind !== "login",
    dates: { "7": new Date(t + 7 * DAY_MS).toISOString(), "90": new Date(t + 90 * DAY_MS).toISOString() },
    problem: problemIn(db, sc) || await mpHolderProblem(db, sc, me),
    pending: me.deletion ? me.deletion.at : null
  };
}

/* An activity-log line in each log the request touches: the account's own
   (personal) or each of the organization's open stores. Never throws. */
async function noteAudit(kind, user, storeIds, note, accountId) {
  const audit = require("./audit");
  const who = nameOf(user);
  const entry = () => ({
    id: "srv-" + crypto.randomBytes(8).toString("hex"), ts: new Date().toISOString(),
    action: "account", name: "", set: "", collector: "", lang: "", finish: "", condition: "",
    qty: 0, oldQty: null, newQty: null, from: "", to: "", note, cost: null, receiptId: "",
    by: who, byUserId: user.id
  });
  // accountId: whose personal log, when that isn't `user` (an admin cancelling).
  const keys = kind === "account" ? [accountId || user.id] : storeIds.map(id => "store:" + id);
  for (const k of keys) {
    await audit.append(k, [entry()]).catch(e => log("could not log the account deletion in " + k + ": " + e.message));
  }
}
async function openStoreIds(orgId) {
  if (!orgId) return [];
  return (await store.readStoreList()).stores.filter(s => s.orgId === orgId && !s.archived).map(s => s.id);
}
const whenWords = (when, at) => when === "now" ? "right away" : "on " + dayText(at) + " (" + when + " days)";
const kindWords = kind => kind === "organization" ? "the organization, every store in it and every login in it"
  : kind === "login" ? "their own login only" : "the account and its collection";

/* Locks the account (and, for an organization, every login in it) and sets
   the date it goes. when: "now" | "7" | "90". Returns
   { kind, at, when, users: [username] }. A "now" request is then erased by
   the caller straight away (eraseNow). */
async function request(userId, when, now) {
  const w = String(when == null ? DEFAULT_WHEN : when);
  if (!(w in WHEN_DAYS)) throw err(400, "Pick when to delete it: right away, in 7 days or in 90 days.");
  const t = Number(now) || Date.now();
  const at = new Date(t + WHEN_DAYS[w] * DAY_MS).toISOString();
  const { orgsDoc, storesDoc } = await readAll();
  const out = await store.withLock("users", async () => {
    const db = await store.readUsers();
    const me = db.users.find(u => u.id === userId);
    if (!me) throw err(404, "No such account.");
    if (me.deletion) throw err(409, "This account is already being deleted.");
    const sc = scopeIn(db, orgsDoc, storesDoc, me);
    const problem = problemIn(db, sc) || await mpHolderProblem(db, sc, me);
    if (problem) throw err(400, problem);
    const rec = { requestedAt: new Date(t).toISOString(), at, by: me.id, kind: sc.kind, when: w };
    const locked = [];
    for (const u of sc.users) {
      // Someone already waiting on their own request keeps it; the
      // organization's erase takes them anyway.
      if (u.id !== me.id && u.deletion) continue;
      u.deletion = Object.assign({}, rec, { wasDisabled: !!u.disabled });
      u.disabled = true;
      locked.push(u);
    }
    await store.writeJson(store.p("users.json"), db);
    return { kind: sc.kind, at, when: w, me: Object.assign({}, me), orgId: me.orgId || null, users: locked.map(u => ({ id: u.id, username: u.username })) };
  });
  for (const u of out.users) await auth.destroyAllSessions(u.id);
  log("account deletion asked for: " + out.me.username + ", " + kindWords(out.kind) + " (" + out.users.length +
    " login(s)), " + whenWords(w, at));
  if (w !== "now") {
    await noteAudit(out.kind, out.me, await openStoreIds(out.orgId),
      nameOf(out.me) + " asked to delete " + (out.kind === "organization" ? "this organization, every store in it and every login in it"
        : out.kind === "login" ? "their own login" : "this account") + ". It goes " + whenWords(w, at) +
      " unless they sign in before then.");
  }
  return { kind: out.kind, at, when: w, users: out.users.map(u => u.username) };
}

/* The requester signed in (or reset their password and was signed in):
   every account their request locked is put back as it was. null when
   there was nothing of theirs to cancel. opts.admin (Admin -> Accounts,
   "Cancel deletion"): userId may be any account the request locked, and the
   whole request it belongs to is cancelled, exactly as the requester's
   sign-in would. */
async function cancel(userId, opts) {
  const admin = opts && opts.admin;
  const out = await store.withLock("users", async () => {
    const db = await store.readUsers();
    const target = db.users.find(u => u.id === userId);
    if (!target || !target.deletion) return null;
    if (!admin && target.deletion.by !== target.id) return null;
    const reqId = target.deletion.by;
    const me = db.users.find(u => u.id === reqId) || target;
    const was = (me.deletion && me.deletion.by === reqId) ? me.deletion : target.deletion;
    let n = 0;
    for (const u of db.users) {
      if (!u.deletion || u.deletion.by !== reqId) continue;
      u.disabled = !!u.deletion.wasDisabled;
      delete u.deletion;
      n++;
    }
    await store.writeJson(store.p("users.json"), db);
    return { was, n, me: Object.assign({}, me) };
  });
  if (!out) return null;
  const how = admin ? "cancelled by the administrator " + admin.username : out.me.username + " signed in";
  log("account deletion cancelled: " + out.me.username + "'s request, " + how + " (" + out.n + " login(s) back; it was due " +
    dayText(out.was.at) + ", " + out.was.when + " days)");
  await noteAudit(out.was.kind, admin || out.me, await openStoreIds(out.me.orgId), admin
    ? "An administrator (" + nameOf(admin) + ") cancelled the deletion " + nameOf(out.me) + " asked for (due " + dayText(out.was.at) + "). Everything stays."
    : nameOf(out.me) + " signed in, so the deletion they asked for (due " + dayText(out.was.at) + ") is cancelled. Everything stays.",
    out.me.id);
  return { kind: out.was.kind, at: out.was.at, users: out.n, requester: out.me.username };
}

/* At sign-in, after the password (and 2FA) is right: null (nothing waiting),
   { cancel: true } for the requester, or { refuse } for anyone else it locked. */
async function signInState(user) {
  const d = user && user.deletion;
  if (!d) return null;
  if (d.by === user.id) return { cancel: true };
  const by = await auth.findUserById(d.by);
  const who = by ? nameOf(by) : "the owner";
  return {
    refuse: (d.kind === "organization" ? "This store is being deleted" : "This account is being deleted") +
      ": " + who + " asked for it on " + dayText(d.requestedAt) + ", and it goes on " + dayText(d.at) +
      ". Ask " + who + " if that's a mistake. Only they can stop it, by signing in before then."
  };
}

/* ------------------------------ a co-owner and Mana Pool ------------------------------ */
const usableMp = async (mpAuth, id) => mpAuth.usable(mpAuth.credsFromPrefs(id, await store.readPrefs(id).catch(() => ({}))));
const otherOwners = (db, me) => db.users.filter(u => u.id !== me.id && u.orgId === me.orgId && u.orgRole === "owner" && !u.disabled && !u.deletion);

/* A store sells through the first owner with Mana Pool connected
   (orderEntryListing.ownerManapoolAccount). A co-owner whose connection is
   the only one can't go: the stores would stop syncing, at once (a locked
   owner is skipped). null when there's no such problem. */
const MP_HOLDER = "Your Mana Pool connection is the one this organization's stores sell through, and the other owner " +
  "hasn't connected Mana Pool. Ask them to connect it first (Settings → Integrations), then try again.";
async function mpHolderProblem(db, sc, me) {
  if (sc.kind !== "login" || me.orgRole !== "owner") return null;
  const mpAuth = require("./mpAuth");
  if (!(await usableMp(mpAuth, me.id))) return null;
  for (const u of otherOwners(db, me)) if (await usableMp(mpAuth, u.id)) return null;
  return MP_HOLDER;
}

/* The owner who carries on: one with Mana Pool connected (the org's
   ownerId first), else the ownerId, else any other owner. */
async function handOverToOwner(db, me, mpAuth) {
  const org = (await store.readOrgs()).orgs.find(o => o.id === me.orgId);
  const others = otherOwners(db, me).sort((a, b) => (b.id === (org && org.ownerId)) - (a.id === (org && org.ownerId)));
  if (!others.length) return;
  let heir = others[0];
  for (const u of others) if (await usableMp(mpAuth, u.id)) { heir = u; break; }
  const mine = await store.readOrders(me.id).catch(() => ({ orders: [] }));
  const list = Array.isArray(mine.orders) ? mine.orders : [];
  if (list.length) {
    let moved = 0;
    await store.updateOrders(heir.id, doc => {
      if (!Array.isArray(doc.orders)) doc.orders = [];
      const have = new Set(doc.orders.map(o => o && o.id));
      for (const o of list) if (o && !have.has(o.id)) { doc.orders.push(o); moved++; }
    });
    log("account deletion: " + moved + " Mana Pool order(s) of " + me.username + " moved to the other owner, " + heir.username);
  }
  if (org && org.ownerId === me.id) {
    await store.updateOrgs(doc => { const o = doc.orgs.find(x => x.id === me.orgId); if (o) o.ownerId = heir.id; });
  }
}

/* ------------------------------ the erase ------------------------------ */
async function rmQuiet(p) { await fsp.rm(p, { recursive: true, force: true }).catch(e => log("could not delete " + p + ": " + e.message)); }

async function eraseOnce(requesterId) {
  const db = await store.readUsers();
  const me = db.users.find(u => u.id === requesterId);
  if (!me || !me.deletion || me.deletion.by !== me.id) return null;
  const kind = me.deletion.kind;
  const orgId = kind === "organization" ? me.orgId || null : null;
  const users = orgId ? db.users.filter(u => u.id === me.id || u.orgId === orgId) : [me];
  const ids = new Set(users.map(u => u.id));
  const stores = orgId ? (await store.readStoreList()).stores.filter(s => s.orgId === orgId) : [];
  const storeIds = new Set(stores.map(s => s.id));

  // A staff member or manager: a line in the store's log before the login goes.
  if (kind === "login") {
    await noteAudit("login", me, await openStoreIds(me.orgId),
      nameOf(me) + "'s login was deleted, as they asked. Their name stays on what they did here.");
  }

  const mpAuth = require("./mpAuth"), mpActivity = require("./mpActivity");
  // A co-owner leaving (review of #585): the store's order history stays
  // with the store. Their Mana Pool orders cache (orders/<id>.json, where a
  // store's fetched orders live when it sold through them) is merged into the
  // remaining owner's, and the organization's ownerId moves to that owner.
  // request() refused it while they held the only Mana Pool connection.
  if (kind === "login" && me.orgRole === "owner" && me.orgId) {
    await handOverToOwner(db, me, mpAuth);
  }

  // Mana Pool: revoked at Mana Pool, then erased; its activity rows written
  // now, so no later flush recreates the folder deleted below.
  for (const u of users) {
    const prefs = await store.readPrefs(u.id).catch(() => ({}));
    if (prefs && (prefs.manapoolAuth || prefs.manapool)) {
      await mpAuth.disconnect(u.id).catch(e => log("Mana Pool disconnect for a deleted account failed: " + e.message));
    }
    await mpActivity.flushUser(u.id).catch(() => {});
  }

  for (const u of users) await auth.destroyAllSessions(u.id);
  await store.withLock("password-resets", async () => {
    const f = store.p("password-resets.json");
    const data = await store.readJson(f, {});
    let n = 0;
    for (const k of Object.keys(data)) if (data[k] && ids.has(data[k].userId)) { delete data[k]; n++; }
    if (n) await store.writeJson(f, data);
  });

  // Friends: the pairs and requests go; each former friend's sharing entry
  // for the name goes too, so a later account with the same name starts clean.
  const friends = require("./friends");
  const formerFriends = await friends._update(doc => {
    const left = new Set();
    for (const f of doc.friendships) {
      if (ids.has(f.a) && !ids.has(f.b)) left.add(f.b);
      if (ids.has(f.b) && !ids.has(f.a)) left.add(f.a);
    }
    doc.friendships = doc.friendships.filter(f => !ids.has(f.a) && !ids.has(f.b));
    doc.requests = doc.requests.filter(r => !ids.has(r.from) && !ids.has(r.to));
    return Array.from(left);
  });
  const names = users.map(u => u.username);
  for (const fid of formerFriends) {
    await store.updatePrefs(fid, p => {
      if (Array.isArray(p.friends)) for (const n of names) p.friends = sharing.stopSharing(p.friends, n, { forget: true });
    }).catch(e => log("could not tidy a friend's sharing list: " + e.message));
  }

  await store.updateTradeProposals(doc => {
    doc.proposals = (doc.proposals || []).filter(x => x && !ids.has(x.fromUserId) && !ids.has(x.toUserId) &&
      !storeIds.has(x.fromStoreId) && !storeIds.has(x.toStoreId));
  });
  await store.updateTickets(doc => { doc.tickets = (doc.tickets || []).filter(t => t && !ids.has(t.createdBy)); });

  const ownerKeys = new Set(Array.from(ids).concat(Array.from(storeIds).map(id => "store:" + id)));
  await store.withLock("kiosk-sessions", async () => {
    const f = store.p("kiosk-sessions.json");
    const data = await store.readJson(f, {});
    let n = 0;
    for (const k of Object.keys(data || {})) {
      const s = data[k];
      if (s && (ownerKeys.has(String(s.ownerKey)) || ids.has(s.by))) { delete data[k]; n++; }
    }
    if (n) await store.writeJson(f, data);
  });
  await store.withLock("kiosk-accounts", async () => {
    const f = store.p("kiosk-accounts.json");
    const data = await store.readJson(f, {});
    let n = 0;
    for (const k of Array.from(ids).map(id => "user:" + id).concat(orgId ? ["org:" + orgId] : [])) {
      if (data && data[k] !== undefined) { delete data[k]; n++; }
    }
    if (n) await store.writeJson(f, data);
  });

  for (const u of users) {
    await rmQuiet(store.ownerDir(u.id));
    await rmQuiet(store.p("orders", String(u.id) + ".json"));
    await rmQuiet(require("./notifications")._fileOf(u.id));
    store.forgetOwner(u.id);
  }
  for (const s of stores) {
    await rmQuiet(store.ownerDir("store:" + s.id));
    store.forgetOwner("store:" + s.id);
  }

  // Last: the records themselves.
  await store.withLock("users", async () => {
    const cur = await store.readUsers();
    cur.users = cur.users.filter(u => !ids.has(u.id));
    cur.invites = (cur.invites || []).filter(i => i && !ids.has(i.createdBy) && !(orgId && i.orgMeta && i.orgMeta.orgId === orgId));
    await store.writeJson(store.p("users.json"), cur);
  });
  if (orgId) {
    await store.updateOrgs(doc => { doc.orgs = (doc.orgs || []).filter(o => o.id !== orgId); });
    await store.updateStoreList(doc => { doc.stores = (doc.stores || []).filter(s => !storeIds.has(s.id)); });
  }
  log("account deletion done: " + me.username + ", " + kindWords(kind) + " (" + users.length + " login(s), " +
    stores.length + " store(s)), " + (me.deletion.when === "now" ? "asked for right away" : "after a " + me.deletion.when + "-day wait"));
  return { kind, users: users.map(u => u.username), stores: stores.length };
}

// One erase at a time: the sweep and a "right away" request never overlap.
let chain = Promise.resolve();
function eraseNow(requesterId) {
  const run = chain.then(() => eraseOnce(requesterId));
  chain = run.catch(() => {});
  return run;
}

/* Erases every request whose date has come. Returns how many. */
async function sweep(now) {
  const t = Number(now) || Date.now();
  const due = (await store.readUsers()).users
    .filter(u => u.deletion && u.deletion.by === u.id && Date.parse(u.deletion.at) <= t)
    .map(u => u.id);
  let n = 0;
  for (const id of due) {
    try { if (await eraseNow(id)) n++; }
    catch (e) { log("account deletion failed for " + id + " (tried again next time): " + e.message); }
  }
  return n;
}

module.exports = { init, describe, request, cancel, signInState, eraseNow, sweep, WHEN_DAYS, DEFAULT_WHEN };
