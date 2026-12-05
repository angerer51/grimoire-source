"use strict";
/* Warehouse Mode's "Where in the bin" (#536) on the real core.js: the view says
   Exact spot or Range in the desk's words, only for a bin with a sort method,
   and carries no money (a price-sorted bin's section label is left out). */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { freshCore } = require("../test-lib/core-shim");
const { moneyLeaks } = require("../test-lib/no-money");

const INFO = (name, id) => ({ name, collector: "1", setName: "Set", rarity: "common", tcgplayerId: "1", scryfallId: id, price: 7.25, priceNote: "", note: "", meta: {} });
const MONEY = { words: /price|cost|revenue|cogs|fee|earning|payment|margin|profit|value|net\b|\$/i, numbers: [9.99, 7.25, 1.5] };
function setup(sortMethod) {
  const G = freshCore({ fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ entries: [], total: 0 }) }) });
  G.state.locations.push(G.newLocation({ id: "s", name: "Sorted", type: "Box", sellFrom: true, sortMethod }));
  G.state.locations.push(G.newLocation({ id: "u", name: "Plain", type: "Box", sellFrom: true }));
  G.state.locations.push(G.newLocation({ id: "t", name: "Tray", type: "Box", staging: true }));
  return G;
}
function stock(G, locationId, qty, c) {
  G.addCopies({ set: c.set || "tst", num: c.num, lang: "en", finish: "nonfoil", condition: "NM", locationId, qty,
    info: Object.assign(INFO(c.name, c.id || "id-" + c.num), { collector: c.num }), unitCost: 1.5, action: "receipt", receiptId: "T1", note: "" });
}
const stackOf = (G, name) => G.state.cards.find(r => r.name === name);

test("set + collector: a stack's spot is exact, and the view names the card and the neighbours", () => {
  const G = setup([{ field: "set", dir: "asc" }, { field: "collector", dir: "asc" }]);
  stock(G, "s", 2, { name: "Alpha", num: "1" });
  stock(G, "s", 1, { name: "Beta", num: "2" });
  const v = G.rfSpot("here", stackOf(G, "Beta").id);
  assert.equal(v.exact, true);
  assert.equal(v.spot, "Exactly card #3");
  assert.equal(v.name, "Beta");
  assert.equal(v.reason, "");
  assert.match(v.around, /^At the end, after Alpha/);
  assert.deepEqual(moneyLeaks(v, MONEY), []);
});

test("color only: the same view says Range, with the reason, still no money", () => {
  const G = setup([{ field: "color", dir: "asc" }]);
  stock(G, "s", 1, { name: "Alpha", num: "1" });
  stock(G, "s", 1, { name: "Beta", num: "2" });
  const v = G.rfSpot("here", stackOf(G, "Alpha").id);
  assert.equal(v.exact, false);
  assert.match(v.spot, /^Somewhere in cards #1–#2$/);
  assert.ok(v.reason.length > 10);
  assert.deepEqual(moneyLeaks(v, MONEY), []);
});

test("put: where copies would go in the sorted bin, from a tray", () => {
  const G = setup([{ field: "set", dir: "asc" }, { field: "collector", dir: "asc" }]);
  stock(G, "s", 1, { name: "Alpha", num: "1" });
  stock(G, "t", 2, { name: "Beta", num: "2" });
  const v = G.rfSpot("put", stackOf(G, "Beta").id, "s", 2);
  assert.equal(v.mode, "put");
  assert.equal(v.exact, true);
  assert.equal(v.spot, "Exactly cards #2–#3");
});

test("a bin sorted by price keeps its money section label out of the view", () => {
  const G = setup([{ field: "price", dir: "asc" }]);
  stock(G, "s", 1, { name: "Alpha", num: "1" });
  const a = stackOf(G, "Alpha");
  a.price = 7.25;
  const v = G.rfSpot("here", a.id);
  assert.equal(v.section, "");
  assert.deepEqual(moneyLeaks(v, MONEY), []);
});

test("no sort method: no view, and the stack views say the bin isn't sorted", () => {
  const G = setup([{ field: "set", dir: "asc" }]);
  stock(G, "u", 1, { name: "Alpha", num: "1" });
  stock(G, "s", 1, { name: "Beta", num: "2" });
  assert.equal(G.rfSpot("here", stackOf(G, "Alpha").id), null);
  assert.equal(G.rfCardWhere(G.rfFindCards("alpha").printings[0].printing).stacks[0].sorted, false);
  assert.equal(G.rfCardWhere(G.rfFindCards("beta").printings[0].printing).stacks[0].sorted, true);
});
