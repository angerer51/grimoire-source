"use strict";
/* Where each line of a Mana Pool order is picked from, for the packing slip
   designs that show bins (#577: Packer's checklist, Half and half, Pick by
   bin). Only the order's own pick ticket says: never a guess.

   - No ticket for the order: null, and the slip says "not on a ticket yet".
   - An open ticket: each line allocated as the desk ticket and Warehouse
     Mode's walk do it (core.js allocatePickLine): sell-from locations only
     for a Mana Pool ticket, the highest pick priority first, then the
     biggest stack; copies in another ticket's tote (rfPulls) are off the
     shelf, except the ticket's own batch's.
   - A picked or shipped ticket: what was actually pulled (line.pickedResult).
   A ticket's lines are the order's lines merged by printing (core.js
   orderPickItems), so each order line takes its share of its ticket line's
   pulls in turn. Sized for a big collection: the stacks are indexed once
   per collection, not scanned per line. */

const kiosk = require("./kiosk");
const { availableQty, normNum } = kiosk;

const printKey = (set, num, lang, finish) => [set, normNum(num), lang || "en", finish || "nonfoil"].join("|");
const lineKey = l => l && l.kind === "sealed" ? "s|" + String(l.tcgplayerProductId || "")
  : printKey(l && l.set, l && l.collector, l && l.lang, l && l.finish) + "|" + kiosk.conditionCode(l && l.condition);

/* The order's ticket: an open one, else the last one picked or shipped. */
function ticketOf(lists, orderId) {
  const mine = lists.filter(p => p && p.orderId && String(p.orderId) === String(orderId));
  return mine.find(p => p.status === "open") || mine.filter(p => p.status !== "open").pop() || null;
}

/* finder(state) -> (order -> { ticket, bins } | {}), bins being per order
   line [{ name, seq, qty }]. */
function finder(state) {
  const lists = Array.isArray(state && state.pickLists) ? state.pickLists : [];
  if (!lists.length) return () => ({});
  const locs = new Map((Array.isArray(state.locations) ? state.locations : []).filter(Boolean).map(l => [l.id, l]));
  const cards = (Array.isArray(state.cards) ? state.cards : []).filter(r => r && r.id);
  const sealed = (Array.isArray(state.sealed) ? state.sealed : []).filter(r => r && r.id);
  let byPrint = null, byName = null;
  const index = () => {
    if (byPrint) return;
    byPrint = new Map(); byName = new Map();
    const push = (m, k, r) => { let a = m.get(k); if (!a) m.set(k, a = []); a.push(r); };
    for (const r of cards) {
      push(byPrint, printKey(r.set, r.collector, r.lang, r.finish), r);
      push(byName, String(r.name || "").toLowerCase(), r);
    }
  };
  const where = id => {
    const l = locs.get(id);
    return { name: l ? String(l.name || "") : "", seq: l && l.walkSeq != null && Number.isFinite(Number(l.walkSeq)) ? Number(l.walkSeq) : Infinity };
  };
  function allocate(p, it) {
    let stacks;
    if (it.kind === "sealed") stacks = sealed.filter(r => r.tcgplayerProductId === it.tcgplayerProductId);
    else {
      index();
      const pool = it.collector ? byPrint.get(printKey(it.set, it.collector, it.lang, it.finish)) : byName.get(String(it.name || "").toLowerCase());
      stacks = (pool || []).filter(r => kiosk.lineMatches(it, r));
    }
    if (p.source === "manapool") stacks = stacks.filter(r => { const l = locs.get(r.locationId); return !!(l && l.sellFrom); });
    // core.js totesByStack: copies in other tickets' totes are off the shelf.
    const holders = new Set(p.batchId ? lists.filter(x => x && x.batchId === p.batchId).map(x => x.id) : [p.id]);
    const totes = new Map();
    for (const x of lists) {
      if (!x || x.status !== "open" || holders.has(x.id)) continue;
      for (const h of Array.isArray(x.rfPulls) ? x.rfPulls : []) totes.set(h.recordId, (totes.get(h.recordId) || 0) + (Number(h.qty) || 0));
    }
    const lent = r => Array.isArray(r.loans) ? r.loans.reduce((s, l) => s + (Number(l && l.qty) || 0), 0) : 0;
    const prio = r => { const l = locs.get(r.locationId); return l ? (Number(l.pickPriority) || 0) : 0; };
    const snap = stacks.map(r => ({ r, free: totes.has(r.id) ? Math.max(0, (Number(r.quantity) || 0) - lent(r) - totes.get(r.id)) : availableQty(r) }))
      .sort((a, b) => (prio(b.r) - prio(a.r)) || ((Number(b.r.quantity) || 0) - (Number(a.r.quantity) || 0)));
    const pulls = [];
    let need = Number(it.qty) || 0;
    for (const s of snap) {
      if (need <= 0) break;
      const take = Math.min(need, s.free);
      if (take > 0) { pulls.push({ locationId: s.r.locationId, qty: take }); need -= take; }
    }
    return pulls;
  }
  return function binsFor(order) {
    const p = order && ticketOf(lists, order.id);
    if (!p) return {};
    const pool = new Map();   // line key -> [{ locationId, qty }] still to hand out
    for (const it of Array.isArray(p.lines) ? p.lines : []) {
      if (!it) continue;
      const pulls = p.status === "open" ? allocate(p, it)
        : ((it.pickedResult && Array.isArray(it.pickedResult.pulls)) ? it.pickedResult.pulls : []).map(x => ({ locationId: x.locationId, qty: Number(x.qty) || 0 }));
      const k = lineKey(it);
      pool.set(k, (pool.get(k) || []).concat(pulls.map(x => Object.assign({}, x))));
    }
    const bins = (order.lines || []).map(l => {
      const left = pool.get(lineKey(l)) || [];
      const out = [];
      let need = Number(l && l.qty) || 0;
      while (need > 0 && left.length) {
        const x = left[0];
        const take = Math.min(need, x.qty);
        if (take > 0) {
          const w = where(x.locationId);
          const same = out.find(o => o.name === w.name);
          if (same) same.qty += take; else if (w.name) out.push({ name: w.name, seq: w.seq, qty: take });
        }
        x.qty -= take;
        need -= take;
        if (x.qty <= 0) left.shift();
      }
      return out;
    });
    return { ticket: String(p.id || ""), bins };
  };
}

module.exports = { finder, ticketOf, lineKey };
