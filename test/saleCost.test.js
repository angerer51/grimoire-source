"use strict";
/* A sold copy with no cost on record has no cost, not $0 (#604). Owner: "with
   cost, null is different than 0" ... "Treat the COGS as none. Profit can
   COALESCE(cost,0)". The sale stores none (null) and counts the copies with none;
   a cost typed as $0 stays a real $0; profit and every total are as before.
   On the real core.js and accounting.page.js. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { freshCoreWithLocation } = require("../test-lib/core-shim");
const { loadPage, settle } = require("../test-lib/page-shim");

const INFO = (name, collector) => ({ name, collector, setName: "Set", rarity: "rare", tcgplayerId: "1", scryfallId: "s-" + collector,
  price: 1, priceNote: "", note: "", meta: {} });
function receive(G, collector, qty, unitCost) {
  G.state.locations.find(l => l.id === "loc1").sellFrom = true;
  G.addCopies({ set: "a25", num: collector, lang: "en", finish: "nonfoil", condition: "NM", locationId: "loc1", qty,
    info: INFO("Card " + collector, collector), unitCost, action: "receipt", receiptId: "T1", note: "" });
}
function sell(G, lines) {
  const p = G.newPickList({ source: "manapool", orderId: "o-1" });
  G.pickLists().push(p);
  for (const [collector, qty, unitPrice] of lines) {
    G.addToPickList(p.id, { kind: "card", set: "a25", collector, lang: "en", finish: "nonfoil", condition: "NM",
      name: "Card " + collector, qty, unitPrice });
  }
  G.completePickList(p.id);
  G.markPickListShipped(p.id);
  return p;
}
const takes = p => p.completion.audit.filter(e => e.action === "pick");

test("a copy with no cost sells with no cost: the sale stores none, not $0, and the log says so", () => {
  const G = freshCoreWithLocation();
  receive(G, "1", 2, null);
  const p = sell(G, [["1", 2, 10]]);
  assert.equal(p.status, "shipped");
  assert.equal(p.revenue, 20);
  assert.equal(p.cogs, null);
  assert.equal(p.cogsUnknown, 2);
  assert.equal(p.lines[0].pickedResult.cogs, null);
  assert.equal(p.lines[0].pickedResult.cogsUnknown, 2);
  assert.equal(takes(p)[0].cost, null);
  // Profit counts the missing cost as $0: the month's gross is the whole $20, as before.
  assert.equal(G.profitBetween(0, Date.now() + 1000).gross, 20);
});

test("a cost typed as $0 stays a real $0", () => {
  const G = freshCoreWithLocation();
  receive(G, "1", 2, 0);
  const p = sell(G, [["1", 2, 10]]);
  assert.equal(p.cogs, 0);
  assert.equal(p.cogsUnknown, undefined);
  assert.equal(p.lines[0].pickedResult.cogs, 0);
  assert.equal(p.lines[0].pickedResult.cogsUnknown, undefined);
  assert.equal(takes(p)[0].cost, 0);
});

test("mixed: one line costed, one not - the ticket keeps the known part and counts the rest", () => {
  const G = freshCoreWithLocation();
  receive(G, "1", 2, 1.5);
  receive(G, "2", 3, null);
  const p = sell(G, [["1", 2, 10], ["2", 3, 4]]);
  assert.equal(p.cogs, 3);
  assert.equal(p.cogsUnknown, 3);
  assert.equal(p.lines[0].pickedResult.cogs, 3);
  assert.equal(p.lines[0].pickedResult.cogsUnknown, undefined);
  assert.equal(p.lines[1].pickedResult.cogs, null);
  assert.equal(p.lines[1].pickedResult.cogsUnknown, 3);
  assert.equal(G.profitBetween(0, Date.now() + 1000).gross, 32 - 3,"profit unchanged: revenue less the known cost");
});

test("a stack only partly costed: the line keeps the cost it knows and counts the copies past it", () => {
  const G = freshCoreWithLocation();
  receive(G, "1", 1, 2);
  receive(G, "1", 2, null);
  const rec = G.state.cards.find(r => r.collector === "1");
  assert.equal(rec.quantity, 3);
  assert.equal(rec.costQty, 1);
  assert.deepEqual({ ...G.saleCostOf(rec, 3) }, { cost: 2, unknown: 2 });
  const p = sell(G, [["1", 3, 5]]);
  assert.equal(p.lines[0].pickedResult.cogs, 2);
  assert.equal(p.lines[0].pickedResult.cogsUnknown, 2);
  assert.equal(p.cogs, 2);
  assert.equal(p.cogsUnknown, 2);
});

test("a counter sale books its cost the same way", () => {
  const G = freshCoreWithLocation();
  receive(G, "1", 1, null);
  const p = G.newPickList({ source: "walkin" });
  G.pickLists().push(p);
  G.addToPickList(p.id, { kind: "card", set: "a25", collector: "1", lang: "en", finish: "nonfoil", condition: "NM", name: "Card 1", qty: 1, unitPrice: 6 });
  G.completePickList(p.id);
  assert.equal(p.revenue, 6);
  assert.equal(p.cogs, null);
  assert.equal(p.cogsUnknown, 1);
});

const sale = (date, revenue, cogs, cogsUnknown) => ({ date, type: "Sale", ref: "PL", order: "", revenue, cogs, cogsUnknown: cogsUnknown || 0,
  fees: 0, earnings: null, spend: null, refund: null });

test("P&L: a month whose sales had no cost shows none; a mixed month the known part; profit and totals don't move", () => {
  const G = freshCoreWithLocation();
  const rows = [sale("2026-09-10T15:00:00Z", 10, null, 1), sale("2026-10-10T15:00:00Z", 10, 4), sale("2026-10-12T15:00:00Z", 6, null, 2)];
  const from = new Date("2026-09-01T00:00:00").getTime(), to = new Date("2026-10-31T23:59:59").getTime();
  const { months, totals } = G.pnlByMonth(rows, from, to);
  assert.equal(months[0].cogs, null, "September: no cost on record");
  assert.equal(months[0].cogsUnknown, 1);
  assert.equal(months[0].gross, 10);
  assert.equal(months[0].net, 10);
  assert.equal(months[1].cogs, 4, "October: the known part");
  assert.equal(months[1].cogsUnknown, 2);
  assert.equal(months[1].gross, 12);
  assert.equal(totals.cogs, 4);
  assert.equal(totals.cogsUnknown, 3);
  // The same rows with $0 for the missing costs give the same profit.
  const zero = G.pnlByMonth(rows.map(r => Object.assign({}, r, { cogs: r.cogs || 0, cogsUnknown: 0 })), from, to).totals;
  assert.equal(totals.gross, zero.gross);
  assert.equal(totals.net, zero.net);
  const quiet = G.pnlByMonth([], from, to).months[0];
  assert.equal(quiet.cogs, 0, "a month with no sales is a real $0");
});

test("txnDetail: a line with no cost shows none, its profit is its revenue, and the export leaves the cost blank", () => {
  const G = freshCoreWithLocation();
  receive(G, "1", 2, 1.5);
  receive(G, "2", 3, null);
  const p = sell(G, [["1", 2, 10], ["2", 3, 4]]);
  const row = { type: "Sale", src: p, revenue: p.revenue, cogs: p.cogs, cogsUnknown: p.cogsUnknown, date: new Date().toISOString(), ref: p.id, order: "" };
  const d = G.txnDetail(row, null);
  assert.equal(d.costSplit, true, "per-line cost is recorded, none is still recorded");
  assert.deepEqual(JSON.parse(JSON.stringify(d.lines.map(l => [l.cost, l.costUnknown, l.profit]))),[[3, 0, 17], [null, 3, 12]]);
  assert.equal(d.totals.cost, 3);
  assert.equal(d.totals.costUnknown, 3);
  assert.equal(d.extras.filter(e => e.field === "cost").length, 0, "lines add up to the row");
  const out = G.txnLineExport([row], null);
  const ci = out.head.indexOf("Line cost"), pi = out.head.indexOf("Line profit"), ni = out.head.indexOf("Note");
  const second = out.rows.find(r => r[out.head.indexOf("Card")] === "Card 2");
  assert.equal(second[ci], "");
  assert.equal(second[pi], 12);
  assert.match(second[ni], /No cost on record/);
  const none = G.txnDetail(Object.assign({}, row, { cogs: null }), null);
  assert.equal(none.totals.cost, null, "a sale with no cost at all has none in total too");
});

test("cogsHtml: none is a dash, a gap is marked, a whole cost is just the amount", () => {
  const G = freshCoreWithLocation();
  assert.match(G.cogsHtml(null, 2), /—/);
  assert.doesNotMatch(G.cogsHtml(null, 2), /\$0/);
  assert.match(G.cogsHtml(3, 2), /^\$3\.00<span class="cost-gap" title="2 copies sold with no cost on record/);
  assert.equal(G.cogsHtml(0, 0), "$0.00");
});

test("Accounting: a sale with no cost shows — in COGS (never $0), the gap is explained, and the CSVs leave it blank", async () => {
  const day = new Date(Date.now() - 86400000).toISOString();
  const base = { source: "manapool", status: "shipped", pickedAt: day, fees: 1, earnings: 9 };
  const pg = loadPage("accounting.page.js", { routes: () => ({}) });
  pg.G.state.pickLists.push(
    Object.assign({ id: "PICK-1", orderId: "o1", orderLabel: "1-1", revenue: 10, cogs: null, cogsUnknown: 1,
      lines: [{ name: "Echo", set: "abc", collector: "1", qty: 1, unitPrice: 10, pickedResult: { pulls: [{ qty: 1 }], cogs: null, cogsUnknown: 1 } }] }, base),
    Object.assign({ id: "PICK-2", orderId: "o2", orderLabel: "2-1", revenue: 8, cogs: 2, cogsUnknown: 1,
      lines: [{ name: "Kilo", set: "abc", collector: "2", qty: 2, unitPrice: 4, pickedResult: { pulls: [{ qty: 2 }], cogs: 2, cogsUnknown: 1 } }] }, base));
  await pg.boot();
  await settle(10);
  const html = pg.$("acctBody").innerHTML;
  const cells = html.split("</tr>").map(r => r.match(/<td class="num"[^>]*>/g) ? r : "");
  assert.match(cells[0], /data-v="-0.001"><span class="muted"[^>]*>—<\/span>/, "PICK-1: none");
  assert.doesNotMatch(cells[0], /\$0\.00/);
  assert.match(cells[0], /\$10\.00<\/td>/, "its gross profit is its whole revenue");
  assert.match(cells[1], /\$2\.00<span class="cost-gap"/, "PICK-2: the known part, marked");
  const tiles = pg.$("acctTiles").innerHTML;
  assert.match(tiles, /\$2\.00<span class="cost-gap"[^>]*>\*<\/span><\/span><span class="lbl">COGS/);
  assert.match(tiles, /\$16\.00<\/span><span class="lbl">Gross profit/, "18 revenue less the $2 known: unchanged");
  assert.equal(pg.$("acctCostNote").hidden, false);
  let csv = "";
  pg.sandbox.Blob = class { constructor(parts) { csv = parts.join(""); } };
  pg.G.downloadBlob = () => {};
  await pg.$("acctCsv").fire("click");
  const [head, r1, r2] = csv.split("\r\n").map(l => l.split(","));
  const at = name => head.indexOf(name);
  assert.equal(r1[at("COGS")], "");
  assert.equal(r1[at("Gross Profit")], "10");
  assert.equal(r1[at("Copies Without Cost")], "1");
  assert.equal(r2[at("COGS")], "2");
  assert.equal(r2[at("Copies Without Cost")], "1");
});

test("Accounting: with every cost on record there's no note and no mark", async () => {
  const pg = loadPage("accounting.page.js", { routes: () => ({}) });
  pg.G.state.pickLists.push({ id: "PICK-1", source: "manapool", orderId: "o1", orderLabel: "1-1", status: "shipped",
    pickedAt: new Date(Date.now() - 86400000).toISOString(), revenue: 10, cogs: 0, fees: 1, earnings: 9, lines: [] });
  await pg.boot();
  await settle(10);
  assert.equal(pg.$("acctCostNote").hidden, true);
  assert.doesNotMatch(pg.$("acctBody").innerHTML + pg.$("acctTiles").innerHTML, /cost-gap/);
  assert.match(pg.$("acctBody").innerHTML, /\$0\.00/, "a typed $0 is a real $0");
});
