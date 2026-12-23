"use strict";
/* One-time carry-over of copies already pulled in Warehouse Mode (#397).
   ---------------------------------------------------------------------
   Before #397 a picker's pulls lived only on the ticket (p.rfPulls): the copies
   stayed on their bin's stack, on the book, until Finish. Since #397 a pick moves
   them off the bin into the ticket's container (core.js pickInto), as stacks of
   their own marked pickedFor / pickedKey, and a pull records where they went
   (toId). Tickets mid-pick when the release lands would otherwise be told to
   put their pulls back. This run moves each such pull's copies, once, from its
   bin's stack into the virtual PICK location (made if missing), the same way
   core.js moveCopies does: the cost goes with them in proportion, the bin keeps
   its loans, the listed count stays within what's left. The book's total doesn't
   change; nothing is lost from a pull. A pull whose stack is gone is left as it
   was, and the walk asks the picker to put it back, as it always has.

   Each collection goes through store.updateCollection (read, changed and written
   under its lock with a new rev, so an open tab's next save merges with it). Done
   marker in migrations.json; a collection that couldn't be saved leaves the run
   not done, and a later boot tries again, up to MAX_TRIES boots. */

const crypto = require("crypto");
const { manapoolIdentityKey } = require("../../public/js/priceRuleEngine.js");
// Loaded when the run needs them: tools/rf-walk uses carryOverPulls on a scratch document alone.
const store = () => require("./store");

const MARKER = "pickHomeCarryOver";
const MAX_TRIES = 3;
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const lent = r => (Array.isArray(r.loans) ? r.loans.reduce((s, l) => s + (Number(l && l.qty) || 0), 0) : 0);
const newId = () => "c" + Date.now().toString(36) + crypto.randomBytes(4).toString("hex").slice(0, 5);
const sameStack = (a, b, sealed) => a.locationId === b.locationId && a.pickedFor === b.pickedFor && a.pickedKey === b.pickedKey &&
  (sealed ? String(a.tcgplayerProductId) === String(b.tcgplayerProductId)
    : a.set === b.set && String(a.collector) === String(b.collector) && (a.lang || "en") === (b.lang || "en") &&
      (a.finish || "nonfoil") === (b.finish || "nonfoil") && (a.condition || "NM") === (b.condition || "NM"));

function pickLocation(state) {
  state.locations = Array.isArray(state.locations) ? state.locations : [];
  let loc = state.locations.find(l => l && l.container === "pick" && l.virtual);
  if (!loc) {
    // The same id core.js virtualHome uses, so two writers never make two PICKs.
    loc = { id: "loc-pick", name: "PICK", type: "Pick area", container: "pick", virtual: true, cartId: "",
      maxCards: null, maxPerName: null, priority: 0, pickPriority: 0, staging: false, sellFrom: false, notes: "",
      createdAt: new Date().toISOString() };
    state.locations.push(loc);
  }
  return loc;
}

/* -> { tickets, copies }: what moved in this one collection (state is changed in place). */
function carryOverPulls(state) {
  const out = { tickets: 0, copies: 0 };
  const lists = state && Array.isArray(state.pickLists) ? state.pickLists : [];
  const todo = lists.filter(p => p && p.status === "open" && Array.isArray(p.rfPulls) && p.rfPulls.some(h => h && !h.toId));
  if (!todo.length) return out;
  const pick = pickLocation(state);
  state.cards = Array.isArray(state.cards) ? state.cards : [];
  state.sealed = Array.isArray(state.sealed) ? state.sealed : [];
  for (const p of todo) {
    let moved = 0;
    p.rfPulls = p.rfPulls.map(h => {
      if (!h || h.toId) return h;
      const sealed = String(h.key || "").startsWith("sealed|");
      const rows = sealed ? state.sealed : state.cards;
      const rec = rows.find(r => r && r.id === h.recordId);
      const n = rec ? Math.min(Number(h.qty) || 0, Math.max(0, (Number(rec.quantity) || 0) - lent(rec))) : 0;
      if (!(n > 0)) return h;
      const costCopies = Math.min(n, Number(rec.costQty) || 0);
      const each = costCopies > 0 ? (Number(rec.costTotal) || 0) / (Number(rec.costQty) || 1) : 0;
      const costPart = round2(each * costCopies);
      rec.quantity -= n;
      if (costCopies > 0) {
        rec.costQty -= costCopies;
        rec.costTotal = round2((Number(rec.costTotal) || 0) - costPart);
        rec.avgCost = rec.costQty > 0 ? round2(rec.costTotal / rec.costQty) : null;
      }
      // A Manapool order's copies came off Manapool's listing when it sold: the old Finish
      // lowered the local listed count, a pick does now (core.js lowerOnPick), so a pull
      // carried over does it too, once, and remembers it for a Reverse (#397 review).
      let lowered = 0;
      const settled = new Set(p.listedSettledKeys || []);
      const listingKey = sealed ? "sealed|" + String(rec.tcgplayerProductId || "") : manapoolIdentityKey(rec);
      if (p.source === "manapool" && !p.listedSettled && !settled.has(listingKey)) {
        lowered = Math.min(n, Number(rec.listedQty) || 0);
        if (lowered) rec.listedQty -= lowered;
      }
      if ((Number(rec.listedQty) || 0) > rec.quantity) rec.listedQty = Math.max(0, rec.quantity);
      const like = Object.assign({}, rec, { locationId: pick.id, pickedFor: p.id, pickedKey: String(h.key || "") });
      let dest = rows.find(r => r && r !== rec && sameStack(r, like, sealed));
      if (!dest) {
        dest = Object.assign({}, like, { id: newId(), quantity: 0, listedQty: 0, costQty: 0, costTotal: 0, avgCost: null });
        delete dest.loans; delete dest.held; delete dest.putAway;
        rows.push(dest);
      }
      dest.quantity += n;
      if (costCopies > 0) {
        dest.costQty = (Number(dest.costQty) || 0) + costCopies;
        dest.costTotal = round2((Number(dest.costTotal) || 0) + costPart);
        dest.avgCost = round2(dest.costTotal / dest.costQty);
      }
      moved += n;
      return Object.assign({}, h, { toId: pick.id }, sealed ? null : { cond: rec.condition || "NM" }, lowered ? { lowered } : null);
    });
    if (moved) { out.tickets++; out.copies += moved; }
  }
  // An emptied stack goes, as the page drops one.
  state.cards = state.cards.filter(r => r && Number(r.quantity) > 0);
  state.sealed = state.sealed.filter(r => r && Number(r.quantity) > 0);
  return out;
}

async function carryOver(opts) {
  const log = (opts && opts.log) || (() => {});
  const out = { owners: 0, tickets: 0, copies: 0, skipped: 0 };
  for (const key of await require("./orderLabels").ownerKeys()) {
    try {
      const r = await store().updateCollection(key, draft => {
        const c = carryOverPulls(draft);
        return { write: c.copies > 0, result: c };
      });
      if (r && r.result && r.result.copies) { out.owners++; out.tickets += r.result.tickets; out.copies += r.result.copies; }
    } catch (e) {
      out.skipped++;
      log("pulls carry-over: couldn't update " + key + " - " + e.message);
    }
  }
  return out;
}

/* Runs carryOver() until it's done once per data directory. null when already done. */
async function carryOverOnce(opts) {
  const done = await store().readMigrations();
  if (done[MARKER]) return null;
  const tries = (Number(done[MARKER + "Tries"]) || 0) + 1;
  const out = await carryOver(opts);
  out.tries = tries;
  if (!out.skipped || tries >= MAX_TRIES) await store().markMigrationDone(MARKER);
  else await store().noteMigrationTry(MARKER + "Tries", tries);
  return out;
}

module.exports = { MARKER, MAX_TRIES, carryOverPulls, carryOver, carryOverOnce };
