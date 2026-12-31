"use strict";
/* #577: the bins a packing slip shows come from the order's own pick ticket
   (server/lib/slipBins.js), worked out as the desk ticket and Warehouse
   Mode's walk do (core.js allocatePickLine), or what a picked ticket pulled. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const slipBins = require(path.join(__dirname, "..", "server", "lib", "slipBins"));

const loc = (id, name, extra) => Object.assign({ id, name, sellFrom: true, pickPriority: 0 }, extra);
const stack = (id, locationId, quantity, extra) => Object.assign({ id, locationId, quantity, name: "Bolt", set: "m11", collector: "149",
  lang: "en", finish: "nonfoil", condition: "NM" }, extra);
const orderLine = (qty, extra) => Object.assign({ kind: "card", name: "Bolt", set: "m11", collector: "149", lang: "en", finish: "nonfoil",
  condition: "Near Mint", qty, unitPrice: 1 }, extra);
const ticketLine = (qty, extra) => Object.assign({ kind: "card", name: "Bolt", set: "m11", collector: "149", lang: "en", finish: "nonfoil",
  condition: "NM", qty }, extra);

test("no ticket for the order: nothing, so the slip says it isn't on a ticket yet", () => {
  const find = slipBins.finder({ pickLists: [{ id: "PICK-1", orderId: "other", status: "open", source: "manapool", lines: [ticketLine(1)] }],
    cards: [stack("s1", "L1", 3)], locations: [loc("L1", "A-01")] });
  assert.deepEqual(find({ id: "o1", lines: [orderLine(1)] }), {});
  assert.deepEqual(slipBins.finder(null)({ id: "o1", lines: [] }), {});
});

test("an open ticket: sell-from bins only, highest pick priority first, then the biggest stack; another ticket's tote is off the shelf", () => {
  const state = {
    locations: [loc("L1", "A-01", { walkSeq: 2 }), loc("L2", "B-07", { pickPriority: 5, walkSeq: 1 }), loc("L3", "Binder", { sellFrom: false }), loc("L4", "C-02")],
    cards: [stack("s1", "L1", 5), stack("s2", "L2", 1), stack("s3", "L3", 9), stack("s4", "L4", 2),
      stack("e1", "L1", 1, { name: "Elves", set: "dom", collector: "168", condition: "LP" })],
    pickLists: [
      { id: "PICK-2", orderId: "o1", status: "open", source: "manapool", lines: [ticketLine(4), ticketLine(1, { name: "Elves", set: "dom", collector: "168", condition: "LP" })] },
      // Someone else's tote holds 3 of A-01's 5.
      { id: "PICK-3", orderId: "o2", status: "open", source: "manapool", lines: [ticketLine(3)], rfPulls: [{ recordId: "s1", locationId: "L1", qty: 3 }] }
    ]
  };
  const out = slipBins.finder(state)({ id: "o1", lines: [orderLine(4), orderLine(1, { name: "Elves", set: "dom", collector: "168", condition: "LP" })] });
  assert.equal(out.ticket, "PICK-2");
  // B-07 (priority 5) first, then by the book: A-01 (5, but only 2 on the shelf), then C-02; never the binder.
  assert.deepEqual(out.bins[0], [{ name: "B-07", seq: 1, qty: 1 }, { name: "A-01", seq: 2, qty: 2 }, { name: "C-02", seq: Infinity, qty: 1 }]);
  assert.deepEqual(out.bins[1], [{ name: "A-01", seq: 2, qty: 1 }]);
});

test("the ticket's lines merge the order's: each order line takes its share in turn; a line it found nowhere gets none", () => {
  const state = {
    locations: [loc("L1", "A-01")],
    cards: [stack("s1", "L1", 2)],
    pickLists: [{ id: "PICK-4", orderId: "o1", status: "open", source: "manapool", lines: [ticketLine(3), ticketLine(1, { name: "Gone", collector: "999" })] }]
  };
  const out = slipBins.finder(state)({ id: "o1", lines: [orderLine(1), orderLine(2), orderLine(1, { name: "Gone", collector: "999" })] });
  assert.deepEqual(out.bins, [[{ name: "A-01", seq: Infinity, qty: 1 }], [{ name: "A-01", seq: Infinity, qty: 1 }], []]);
});

test("a picked ticket: what was actually pulled, not today's stock", () => {
  const state = {
    locations: [loc("L1", "A-01"), loc("L9", "Old bin")],
    cards: [stack("s1", "L1", 10)],
    pickLists: [{ id: "PICK-5", orderId: "o1", status: "picked", source: "manapool",
      lines: [ticketLine(2, { pickedResult: { pulls: [{ locationId: "L9", qty: 2 }], shortfall: 0 } }),
        { kind: "sealed", tcgplayerProductId: 77, name: "Box", qty: 1, pickedResult: { pulls: [{ locationId: "L1", qty: 1 }] } }] }]
  };
  const out = slipBins.finder(state)({ id: "o1", lines: [orderLine(2), { kind: "sealed", tcgplayerProductId: 77, name: "Box", qty: 1 }] });
  assert.deepEqual(out.bins, [[{ name: "Old bin", seq: Infinity, qty: 2 }], [{ name: "A-01", seq: Infinity, qty: 1 }]]);
});

test("#600 a picked ticket's short: shared over the order's lines in turn, the found copies first; open tickets and lines not on it are never short", () => {
  const state = {
    locations: [loc("L1", "A-01")],
    cards: [],
    pickLists: [{ id: "PICK-6", orderId: "o1", status: "picked", source: "manapool",
      lines: [ticketLine(4, { pickedResult: { pulls: [{ locationId: "L1", qty: 1 }], shortfall: 3 } }),
        ticketLine(1, { name: "Elves", set: "dom", collector: "168", pickedResult: { pulls: [{ locationId: "L1", qty: 1 }], shortfall: 0 } })] }]
  };
  const lines = [orderLine(1), orderLine(3), orderLine(1, { name: "Elves", set: "dom", collector: "168" }), orderLine(2, { name: "Gone", collector: "999" })];
  const out = slipBins.finder(state)({ id: "o1", lines });
  assert.deepEqual(out.shorts, [0, 3, 0, 0]);
  // The real case: one line, 3 ordered, 1 pulled.
  const one = slipBins.finder({ locations: [loc("L1", "A-01")], cards: [], pickLists: [{ id: "PICK-7", orderId: "o2", status: "shipped", source: "manapool",
    lines: [ticketLine(3, { pickedResult: { pulls: [{ locationId: "L1", qty: 1 }], shortfall: 2 } })] }] })({ id: "o2", lines: [orderLine(3)] });
  assert.deepEqual(one.shorts, [2]);
  assert.deepEqual(one.bins, [[{ name: "A-01", seq: Infinity, qty: 1 }]]);
  // An open ticket hasn't been short yet, whatever the shelf holds.
  const open = slipBins.finder({ locations: [loc("L1", "A-01")], cards: [], pickLists: [{ id: "PICK-8", orderId: "o3", status: "open", source: "manapool", lines: [ticketLine(3)] }] });
  assert.deepEqual(open({ id: "o3", lines: [orderLine(3)] }).shorts, [0]);
});
