"use strict";
/* One-time fix of past sales whose copies left with no cost (#604).
   ------------------------------------------------------------------
   Until #604 a sale counted a copy with no cost on record as $0 cost: the
   ticket's `cogs` (and each line's pickedResult.cogs) read 0, the same as a
   cost typed as $0 on purpose. Since #604 core.js stores "none" (null) and
   counts the copies with none (`cogsUnknown`); profit still counts them at $0,
   so no total moves. Owner's answer on #604: "Past sales: corrected too, where
   the activity log shows which copies left with no cost."

   The log is the only proof. Each copy a sale took off stock logged a "pick"
   ("sealed-edit" for sealed, "chase-pick" for a chased short) entry, qty < 0,
   noted "Picked for <ticket>", "Shipped <ticket>" or one of the two chase
   takes, with `cost` null when those copies had none and a number (0 for a
   typed $0) when they had one. A ticket is rewritten only when its entries
   account for exactly the copies each of its lines pulled and add up to the
   cost it stored; anything else (log entries pruned past audit.keepDays, a
   stack gone mid-ship, a card the line can't be matched to) leaves the ticket
   as it is. It never invents a cost: it only turns a stored $0 into none and
   counts the copies with none. A copy that left part-costed (more copies than
   the stack had a cost for) logged a number, so it can't be told apart and
   keeps its figure without a mark.

   What it rewrites, on a sale (status picked or shipped, a numeric `cogs`, no
   `cogsUnknown` yet) the log proves had copies with no cost:
   - the ticket: `cogsUnknown` = those copies; `cogs` null when no copy had one;
   - each line whose copies all had none: pickedResult.cogs null and its
     `cogsUnknown`; a line with some of each: its `cogsUnknown` only.
   A ticket with `cogsUnknown` set, or `cogs` already null, is never looked at
   again, so a second run changes nothing. Done marker in migrations.json; a
   collection that couldn't be read or saved leaves the run not done, and a
   later boot tries again, up to MAX_TRIES boots. Each collection is written
   through store.updateCollection (under its lock with a new rev, so an open
   tab's next save merges with it). No network. */

const store = require("./store");
const audit = require("./audit");
const { ownerKeys } = require("./orderLabels");

const MARKER = "saleCostBackfill";
const MAX_TRIES = 3;
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const lower = s => String(s == null ? "" : s).trim().toLowerCase();
const normNum = n => lower(n).replace(/^0+(?=.)/, "");   // core.js normNum
const finishOf = e => lower(e.finish) || (e.foil ? "foil" : "nonfoil");

// The notes a copy leaving stock in a sale is logged with (core.js completePickList, shipPickedStock, chaseShortLine).
const TAKE_NOTE = /^(?:Picked for |Shipped )(.+)$/;
const CHASE_NOTE = /^Chase of a short on (.+?): (?:taken from another bin|found in the bin, put back on the book and taken off)$/;
const TAKE_ACTIONS = new Set(["pick", "sealed-edit", "chase-pick"]);

const lineKey = it => it && it.kind === "sealed" ? "s|" + lower(it.name)
  : "c|" + lower(it && it.set) + "|" + normNum(it && it.collector) + "|" + (lower(it && it.finish) || "nonfoil");
const entryKey = e => e.action === "sealed-edit" ? "s|" + lower(e.name) : "c|" + lower(e.set) + "|" + normNum(e.collector) + "|" + finishOf(e);
const pulledOf = it => ((it && it.pickedResult && Array.isArray(it.pickedResult.pulls)) ? it.pickedResult.pulls : [])
  .reduce((n, x) => n + (Number(x && x.qty) || 0), 0);

// A sale the run may look at: booked, with a stored number for its cost and no count of uncosted copies yet.
const isCandidate = p => !!p && p.id != null && (p.status === "picked" || p.status === "shipped") &&
  typeof p.cogs === "number" && p.cogsUnknown === undefined && Array.isArray(p.lines) && p.lines.some(it => pulledOf(it) > 0);

// The ticket a logged take belongs to, or null.
function takeTicket(e) {
  if (!e || !TAKE_ACTIONS.has(e.action) || !(Number(e.qty) < 0)) return null;
  const m = TAKE_NOTE.exec(String(e.note || "")) || CHASE_NOTE.exec(String(e.note || ""));
  return m ? m[1] : null;
}

/* The log's takes for the candidate tickets of one collection: Map(ticket id ->
   [{ key, copies, cost }]), cost null for copies that had none. */
async function takesFor(ownerKey, ids) {
  const out = new Map();
  await audit.eachEntry(ownerKey, e => {
    const id = takeTicket(e);
    if (id == null || !ids.has(id)) return;
    if (!out.has(id)) out.set(id, []);
    out.get(id).push({ key: entryKey(e), copies: -Number(e.qty), cost: e.cost == null ? null : -Number(e.cost) });
  });
  return out;
}

/* Rewrites one ticket from its logged takes, if they prove it (see the top).
   -> copies found with no cost (0: nothing changed). */
function fixSale(p, takes) {
  if (!isCandidate(p) || !Array.isArray(takes) || !takes.length) return 0;
  const groups = new Map();   // key -> { lines, pulled, none, costed, cost }
  for (const it of p.lines) {
    const n = pulledOf(it);
    if (!(n > 0)) continue;
    const k = lineKey(it);
    const g = groups.get(k) || { lines: [], pulled: 0, none: 0, costed: 0, cost: 0 };
    g.lines.push(it); g.pulled += n;
    groups.set(k, g);
  }
  for (const t of takes) {
    const g = groups.get(t.key);
    if (!g || !(t.copies > 0)) return 0;   // a take the ticket's lines can't account for
    if (t.cost == null) g.none += t.copies;
    else { g.costed += t.copies; g.cost = round2(g.cost + t.cost); }
  }
  let none = 0, costed = 0, cost = 0;
  for (const g of groups.values()) {
    if (g.none + g.costed !== g.pulled) return 0;   // the log doesn't cover every copy (or covers more)
    // Lines that stored their own cost (#410) must agree with the log too.
    const stored = g.lines.filter(it => typeof it.pickedResult.cogs === "number");
    if (stored.length === g.lines.length && Math.abs(round2(stored.reduce((s, it) => s + it.pickedResult.cogs, 0)) - g.cost) >= 0.005) return 0;
    none += g.none; costed += g.costed; cost = round2(cost + g.cost);
  }
  if (Math.abs(round2(p.cogs) - cost) >= 0.005) return 0;   // the ticket's own figure isn't the log's
  if (!none) return 0;
  for (const g of groups.values()) {
    if (!g.none) continue;
    if (!g.costed) {
      for (const it of g.lines) {
        if (it.pickedResult.cogs === undefined) continue;   // predates per-line cost: the ticket's mark covers it
        it.pickedResult.cogs = null;
        it.pickedResult.cogsUnknown = pulledOf(it);
      }
    } else if (g.lines.length === 1 && g.lines[0].pickedResult.cogs !== undefined) {
      g.lines[0].pickedResult.cogsUnknown = g.none;
    }
  }
  p.cogsUnknown = none;
  if (!costed) p.cogs = null;
  return none;
}

// Every sale in one collection's state the log proves. -> { tickets, copies }.
function fillSaleCosts(state, takesById) {
  let tickets = 0, copies = 0;
  for (const p of state && Array.isArray(state.pickLists) ? state.pickLists : []) {
    const n = fixSale(p, takesById.get(p && p.id));
    if (n) { tickets++; copies += n; }
  }
  return { tickets, copies };
}

async function backfillSaleCosts(opts) {
  const log = (opts && opts.log) || (() => {});
  const out = { owners: 0, tickets: 0, copies: 0, skipped: 0 };
  for (const key of await ownerKeys()) {
    try {
      const doc = await store.readCollection(key);
      const ids = new Set(((doc && doc.state && doc.state.pickLists) || []).filter(isCandidate).map(p => p.id));
      if (!ids.size) continue;
      const takes = await takesFor(key, ids);
      if (!takes.size) continue;
      const r = await store.updateCollection(key, draft => {
        const f = fillSaleCosts(draft, takes);
        return { write: f.tickets > 0, result: f };
      });
      if (r && r.result && r.result.tickets) { out.owners++; out.tickets += r.result.tickets; out.copies += r.result.copies; }
    } catch (e) {
      out.skipped++;
      log("sale cost fix: couldn't update " + key + " - " + e.message);
    }
  }
  return out;
}

/* Runs backfillSaleCosts() until it's done once per data directory.
   Returns null when already done. */
async function backfillSaleCostsOnce(opts) {
  const done = await store.readMigrations();
  if (done[MARKER]) return null;
  const tries = (Number(done[MARKER + "Tries"]) || 0) + 1;
  const out = await backfillSaleCosts(opts);
  out.tries = tries;
  if (!out.skipped || tries >= MAX_TRIES) await store.markMigrationDone(MARKER);
  else await store.noteMigrationTry(MARKER + "Tries", tries);
  return out;
}

module.exports = { MARKER, MAX_TRIES, takeTicket, fixSale, fillSaleCosts, backfillSaleCosts, backfillSaleCostsOnce };
