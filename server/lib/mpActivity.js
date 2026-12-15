"use strict";
/* Mana Pool activity (#515): what Grimoire did with each account's Mana Pool
   access, so a seller can see it on Settings -> Integrations.

   - record() is called from the two places a request with someone's Mana
     Pool access leaves Grimoire: integrations.js mpJson() (the API) and
     mpAuth.js tokenRequest() (connect, renew, revoke at the sign-in server).
     test/mpActivity.test.js fails if a new call path goes around them.
   - A row says when, a plain action (an action key, worded by ACTIONS), what
     set it off and the result ("ok", an HTTP status, "timeout", "network").
     Never a request or answer body, a token, or anything about a buyer.
   - What set it off comes from AsyncLocalStorage: every route runs inside
     runAs(fromRequest(...)) (server/index.js handle()), and a scheduled job
     inside asJob(name). Nothing set: "Grimoire, in the background".
   - Repeats fold into one row: the same action, trigger and result within
     MERGE_MS of the row's first call add to its count ("x24 between 09:00 and
     11:00"). Kept per account: MAX_AGE_MS or MAX_ROWS, whichever is smaller,
     in mp-activity.json next to that account's prefs.json.
   - Calls are queued in memory and written every FLUSH_MS (one write per
     account per flush, not one per call); flushAll() runs before a restart
     or shutdown. A crash loses at most that many seconds of rows. */

const { AsyncLocalStorage } = require("async_hooks");
const path = require("path");
const store = require("./store");

const MAX_ROWS = 5000;
const MAX_AGE_MS = 90 * 86400000;
const MERGE_MS = 2 * 3600000;
const FLUSH_MS = 15000;
const MAX_PENDING = 5000;   // per account, if writes keep failing

/* One entry per action key: the words for a row, given how many items it
   changed in all (null when the call carries no list). The API keys are
   "<config.manapool.paths key>:<METHOD>"; every path a Mana Pool call can
   use needs one here (the test checks), or its rows read "other". */
const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
const ACTIONS = {
  "inventory:GET": () => "Read your listings",
  "inventory:POST": n => n ? "Changed " + plural(n, "listing", "listings") : "Changed listings",
  "createListing:POST": n => n ? "Changed " + plural(n, "listing", "listings") : "Changed listings",
  "createSealedListing:POST": n => n ? "Changed " + plural(n, "sealed listing", "sealed listings") : "Changed sealed listings",
  "listing:GET": () => "Checked a listing",
  "orders:GET": () => "Read your orders",
  "order:GET": () => "Read an order",
  "orderFulfillment:PUT": () => "Marked an order shipped",
  "orderFulfillment:PUT:processing": () => "Marked an order processing",
  "buyerOrders:GET": () => "Read your purchases",
  "buyerOrder:GET": () => "Read a purchase",
  "buyerReceived:POST": () => "Marked a purchase received",
  "productsSingles:GET": () => "Looked up Mana Pool prices",
  "orderReports:GET": () => "Checked an order for refunds",
  "auth:connect": () => "Connected your account",
  "auth:renew": () => "Renewed the connection",
  "auth:revoke": () => "Disconnected your account",
  "other:GET": () => "Read from Mana Pool",
  "other:SEND": () => "Sent a change to Mana Pool"
};
/* The public price feeds: fetched without anyone's access, so not anyone's activity. */
const PUBLIC_PATHS = new Set(["pricesSingles", "pricesSealed"]);
/* Answers that are an ordinary outcome for that action, not a failure: the
   caller carries on (a card with no listing, an order Mana Pool already has
   as shipped, an order with no reports). Shown as a neutral word, not red. */
const QUIET = {
  "listing:GET": { 404: "not-listed" },
  "orderFulfillment:PUT": { 409: "already" },
  "orderReports:GET": { 404: "none", 410: "none" }
};
const QUIET_WORDS = { "not-listed": "Not listed", already: "Already done", none: "Nothing reported" };
/* The neutral word for this action's result, or "" when it's OK or a real failure. */
function quietWord(action, result) {
  const q = QUIET[action] && QUIET[action][result];
  return q ? QUIET_WORDS[q] : "";
}

/* variant: an optional third part, for one call that does two different
   things (the fulfillment PUT marks an order shipped or processing, #570). */
function actionKey(pathKey, method, variant) {
  const m = String(method || "GET").toUpperCase();
  const k = pathKey + ":" + m;
  if (variant && ACTIONS[k + ":" + variant]) return k + ":" + variant;
  if (ACTIONS[k]) return k;
  return m === "GET" ? "other:GET" : "other:SEND";
}
function actionText(key, items) {
  const f = ACTIONS[key] || ACTIONS["other:GET"];
  return f(items || 0);
}

/* ------------------------------ what set it off ------------------------------ */
const als = new AsyncLocalStorage();
const runAs = (trigger, fn) => als.run(trigger, fn);
const asJob = (name, fn) => als.run({ kind: "job", job: String(name) }, fn);

/* Page names for the trigger ("you, on Listings"). A page not here shows its
   file name, tidied; an unknown referrer shows nothing. */
const PAGES = {
  "/": "Dashboard", "/index.html": "Dashboard", "/receive.html": "Receive", "/receive-sealed.html": "Receive",
  "/putaway.html": "Putaway", "/locations.html": "Locations", "/inventory.html": "Card Inventory", "/sealed.html": "Sealed",
  "/cycle-count.html": "Cycle Count", "/audit-log.html": "Audit Log", "/walk-in.html": "Walk-in Order",
  "/kiosk-setup.html": "Kiosk", "/kiosk.html": "Kiosk", "/listings.html": "Listings", "/lists.html": "Order Fulfillment",
  "/returns.html": "Returns", "/customers.html": "Customers", "/social.html": "Social", "/trades.html": "Trade Proposals",
  "/buy-list.html": "Buy List", "/deck-list.html": "Deck List", "/stats.html": "Statistics", "/accounting.html": "Accounting",
  "/movers.html": "Movers", "/help.html": "Help", "/settings.html": "Settings", "/admin.html": "Admin",
  "/inventory/bulk-price": "Bulk Price", "/bulk-price.html": "Bulk Price", "/rf/": "Warehouse Mode", "/rf/index.html": "Warehouse Mode", "/org.html": "Organization"
};
function pageFrom(req) {
  const ref = req && req.headers && req.headers.referer;
  if (!ref) return "";
  let u;
  try { u = new URL(String(ref)); } catch (e) { return ""; }
  const host = req.headers.host;
  if (host && u.host !== host) return "";
  const p = u.pathname;
  if (PAGES[p]) return PAGES[p];
  const m = /^\/([a-z0-9-]{1,30})\.html$/.exec(p);
  return m ? m[1].replace(/-/g, " ").replace(/^./, c => c.toUpperCase()) : "";
}
/* The trigger for one request: who (a desk user, or the store's kiosk) and on which page. */
function fromRequest(req, user, kiosk) {
  if (!user && kiosk) return { kind: "kiosk", page: pageFrom(req) };
  return { kind: "user", who: user ? String(user.username || "") : "", page: pageFrom(req) };
}
function current() { return als.getStore() || { kind: "background" }; }

/* ------------------------------ recording ------------------------------ */
/* An error's short result code: the HTTP status Mana Pool answered with, or
   what went wrong on the way. Never its message (it can quote the answer). */
function resultOf(err) {
  if (!err) return "ok";
  const s = err.upstream || err.httpStatus;
  if (s) return String(s);
  if (err.status === 504 || err.name === "AbortError" || /timed out|didn't answer in time/i.test(String(err.message || ""))) return "timeout";
  return "network";
}

const pending = new Map();   // account key -> [event]
let timer = null;
const keyOf = userId => String(userId == null ? "" : userId);

/* One call made with `userId`'s Mana Pool access. action: an ACTIONS key;
   items: how many things it changed (a list's length), or 0. Never throws. */
function record(userId, action, result, items) {
  try {
    const k = keyOf(userId);
    if (!k) return;
    const t = current();
    const ev = { at: Date.now(), a: String(action), r: String(result || "ok"), items: Math.max(0, Number(items) || 0),
      kind: t.kind, who: t.who || "", page: t.page || "", job: t.job || "" };
    let list = pending.get(k);
    if (!list) pending.set(k, list = []);
    list.push(ev);
    if (list.length > MAX_PENDING) list.splice(0, list.length - MAX_PENDING);
    if (!timer) {
      timer = setTimeout(() => { timer = null; flushAll().catch(() => {}); }, FLUSH_MS);
      if (timer.unref) timer.unref();
    }
  } catch (e) { /* the log must never be why a Mana Pool call fails */ }
}

const fileOf = userId => path.join(store.ownerDir(userId), "mp-activity.json");
const sameKey = (row, ev) => row.a === ev.a && row.r === ev.r && row.kind === ev.kind &&
  row.who === ev.who && row.page === ev.page && row.job === ev.job;

/* Folds events into rows (oldest first, by first call) and trims to the bounds. */
function fold(rows, events, now) {
  for (const ev of events) {
    let hit = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.at < ev.at - MERGE_MS) break;
      if (sameKey(r, ev) && ev.at >= r.at) { hit = r; break; }
    }
    if (hit) {
      hit.n++; hit.items += ev.items;
      if (ev.at > hit.last) hit.last = ev.at;
    } else {
      rows.push({ at: ev.at, last: ev.at, n: 1, items: ev.items, a: ev.a, r: ev.r, kind: ev.kind, who: ev.who, page: ev.page, job: ev.job });
    }
  }
  const cutoff = (now || Date.now()) - MAX_AGE_MS;
  let drop = 0;
  while (drop < rows.length && rows[drop].last < cutoff) drop++;
  if (rows.length - drop > MAX_ROWS) drop = rows.length - MAX_ROWS;
  return drop ? rows.slice(drop) : rows;
}

async function flushUser(userId) {
  const k = keyOf(userId);
  const events = pending.get(k);
  if (!events || !events.length) return;
  pending.delete(k);
  try {
    await store.withLock("mp-activity:" + k, async () => {
      const doc = await store.readJson(fileOf(k), { rows: [] });
      const rows = fold(Array.isArray(doc.rows) ? doc.rows : [], events);
      await store.writeJsonCompact(fileOf(k), { rows });
    });
  } catch (e) {
    // Put them back for the next flush (bounded by MAX_PENDING).
    const now = pending.get(k) || [];
    pending.set(k, events.concat(now).slice(-MAX_PENDING));
    throw e;
  }
}
async function flushAll() {
  const keys = [...pending.keys()];
  let err = null;
  for (const k of keys) { try { await flushUser(k); } catch (e) { err = e; } }
  if (err) throw err;
}

/* ------------------------------ reading ------------------------------ */
function triggerText(row, viewer) {
  if (row.kind === "job") return "Scheduled job: " + row.job;
  if (row.kind === "kiosk") return "The store's kiosk";
  if (row.kind === "background") return "Grimoire, in the background";
  const who = !row.who || row.who === viewer ? "You" : row.who;
  return row.page ? who + ", on " + row.page : who;
}
/* This account's rows for Settings, newest first, worded. */
async function list(userId, viewer) {
  await flushUser(userId).catch(() => {});
  const doc = await store.readJson(fileOf(keyOf(userId)), { rows: [] });
  const rows = fold(Array.isArray(doc.rows) ? doc.rows : [], []);
  return rows.slice().sort((a, b) => b.last - a.last).map(r => ({
    at: new Date(r.at).toISOString(), last: new Date(r.last).toISOString(), count: r.n,
    action: actionText(r.a, r.items), trigger: triggerText(r, viewer), result: r.r, quiet: quietWord(r.a, r.r)
  }));
}

module.exports = {
  record, runAs, asJob, fromRequest, current, resultOf, actionKey, actionText, flushAll, flushUser, list, fold,
  quietWord, ACTIONS, QUIET, PUBLIC_PATHS, MAX_ROWS, MAX_AGE_MS, MERGE_MS
};
