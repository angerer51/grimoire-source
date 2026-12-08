"use strict";
/* #540: a Manapool order refunded or replaced after it shipped is booked on
   its shipped ticket (bookManapoolRefunds) and taken off that sale's profit
   in Accounting (saleRefund, the P&L, the Dashboard's profit tile and the
   drill-in). Stock is never touched. On the real core.js and
   accounting.page.js. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { freshCore } = require("../test-lib/core-shim");
const { loadPage, settle } = require("../test-lib/page-shim");

const YESTERDAY = () => new Date(Date.now() - 864e5).toISOString();
// The real case: Gandalf of the Secret Fire, $18.88 order, $17.41 profit before the refund.
const gandalf = extra => Object.assign({ id: "PICK-2026-0142", source: "manapool", orderId: "o-763420", orderLabel: "763420-2680799",
  status: "shipped", pickedAt: YESTERDAY(), revenue: 18.88, cogs: 0.47, fees: 1, earnings: 17.88,
  lines: [{ kind: "card", name: "Gandalf of the Secret Fire", set: "ltc", collector: "551", finish: "foil", qty: 1, unitPrice: 18.88 }] }, extra);
const refunded = (amount, extra) => Object.assign({ id: "o-763420", status: "refunded", refundCheckedAt: "2026-12-07T12:00:00.000Z",
  mpRefund: { kind: "refunded", amount, basis: "charged", at: "2026-12-06T15:30:00.000Z" } }, extra);

test("bookManapoolRefunds puts the refund on the shipped ticket once, and no stock moves", () => {
  const G = freshCore();
  const p = gandalf();
  G.pickLists().push(p);
  const cards = JSON.stringify(G.state.cards);
  assert.equal(G.bookManapoolRefunds([refunded(18.88)]), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(p.mpRefund)), { kind: "refunded", amount: 18.88, at: "2026-12-06T15:30:00.000Z", basis: "charged" });
  assert.equal(G.bookManapoolRefunds([refunded(18.88)]), 0, "same answer again: nothing to save");
  assert.equal(JSON.stringify(G.state.cards), cards, "never restocked");
  // A bigger charge later updates it; an order not re-checked this time leaves it alone.
  assert.equal(G.bookManapoolRefunds([refunded(20)]), 1);
  assert.equal(p.mpRefund.amount, 20);
  assert.equal(G.bookManapoolRefunds([{ id: "o-763420", status: "refunded" }]), 0);
  assert.equal(p.mpRefund.amount, 20);
  // Manapool no longer shows one (a rescinded report): taken back off.
  assert.equal(G.bookManapoolRefunds([{ id: "o-763420", status: "delivered", refundCheckedAt: "x", mpRefund: null }]), 1);
  assert.equal(p.mpRefund, undefined);
});

test("only a shipped Manapool ticket is booked: an open or picked one is #489's cancel flow", () => {
  const G = freshCore();
  const open = gandalf({ status: "open" }), picked = gandalf({ id: "PICK-2", status: "picked" });
  G.pickLists().push(open, picked);
  assert.equal(G.bookManapoolRefunds([refunded(18.88)]), 0);
  assert.equal(open.mpRefund, undefined);
  assert.equal(picked.mpRefund, undefined);
});

test("the maths: a full refund takes the sale from $17.41 profit to -$1.47; shipping cost stays a cost", () => {
  const G = freshCore();
  const p = gandalf();
  G.pickLists().push(p);
  const month = () => G.profitBetween(G.monthStartMs(Date.now()) - 40 * 864e5, Date.now() + 1000);
  assert.equal(month().net, 17.41);
  G.bookManapoolRefunds([refunded(18.88)]);
  const t = month();
  assert.equal(t.revenue, 18.88, "revenue stays what was sold");
  assert.equal(t.refunds, 18.88);
  assert.equal(t.net, -1.47);
  // With a frozen packing + postage cost, it stays charged after the refund.
  p.shipCost = { total: 1.25, ruleName: "PWE" };
  assert.equal(month().net, -2.72);
});

test("a partial refund takes off only what Manapool charged; a replacement at $0 changes no figure", () => {
  const G = freshCore();
  const p = gandalf();
  G.pickLists().push(p);
  const net = () => G.profitBetween(0, Date.now() + 1000).net;
  G.bookManapoolRefunds([refunded(4.5, { status: "delivered", mpRefund: { kind: "partial", amount: 4.5, basis: "charged", at: "2026-12-06T00:00:00Z" } })]);
  assert.equal(net(), 12.91);
  G.bookManapoolRefunds([refunded(0, { status: "replaced", mpRefund: { kind: "replaced", amount: 0, basis: "charged", at: "2026-12-06T00:00:00Z" } })]);
  assert.equal(p.mpRefund.kind, "replaced");
  assert.equal(G.saleRefund(p), null);
  assert.equal(net(), 17.41);
});

test("a Return that already refunds the same order counts instead, never both", () => {
  const G = freshCore();
  const p = gandalf();
  G.pickLists().push(p);
  G.bookManapoolRefunds([refunded(18.88)]);
  assert.equal(G.saleRefund(p), 18.88);
  G.state.returns.push({ id: "r1", ts: YESTERDAY(), orderLabel: "763420-2680799", refundTotal: 18.88, lines: [] });
  assert.equal(G.saleRefund(p), null);
  assert.equal(G.profitBetween(0, Date.now() + 1000).net, -1.47, "the Return's refund, counted once");
});

test("the note says what happened and when", () => {
  const G = freshCore();
  const at = "2026-12-06T15:30:00.000Z";
  const day = new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  assert.equal(G.mpRefundNote({ kind: "refunded", amount: 18.88, at, basis: "charged" }), "Refunded $18.88 on " + day);
  assert.equal(G.mpRefundNote({ kind: "partial", amount: 4.5, at, basis: "charged" }), "Refunded $4.50 on " + day + " (part of the order)");
  assert.match(G.mpRefundNote({ kind: "refunded", amount: 18.88, at, basis: "total" }), /the order total/);
  assert.equal(G.mpRefundNote({ kind: "replaced", amount: 0, at }), "Replaced on Manapool on " + day);
  assert.equal(G.mpRefundNote(null), "");
});

test("Accounting: a Refund row on the refund's date (Refunds tile), and its drill-in line", async () => {
  const at = new Date(Date.now() - 3600e3).toISOString();
  const p = gandalf({ mpRefund: { kind: "refunded", amount: 18.88, basis: "charged", at } });
  const pg = loadPage("accounting.page.js", { routes: () => ({}) });
  pg.G.state.pickLists.push(p);
  await pg.boot();
  await settle(10);
  assert.match(pg.$("acctTiles").innerHTML, /\$18\.88<\/span><span class="lbl">Refunds/);
  const html = pg.$("acctBody").innerHTML;
  assert.match(html, /data-key="PICK-2026-0142:refund"/);
  assert.match(html, />Refund</);
  // The sale itself carries no refund: it's on the Refund row only.
  const sale = pg.G.txnDetail({ type: "Sale", src: p, revenue: 18.88, cogs: 0.47, fees: 1, earnings: 17.88, refund: null }, null);
  assert.equal(sale.extras.some(e => e.kind === "Refund"), false);
  const d = pg.G.txnDetail({ type: "Refund", src: p, refund: 18.88 }, null);
  assert.equal(d.lines.length, 0);
  assert.equal(d.extras.length, 1);
  assert.ok(/^Refunded \$18\.88 on /.test(d.extras[0].label), "the drill-in names the refund and its date");
  assert.equal(d.extras[0].value, 18.88);
});

test("the refund counts in the month it was refunded, not the sale's month, so a closed month doesn't change", () => {
  const G = freshCore();
  const soldNov = new Date(2026, 10, 20, 12).toISOString(), refundedDec = new Date(2026, 11, 3, 12).toISOString();
  const p = gandalf({ pickedAt: soldNov, mpRefund: { kind: "refunded", amount: 18.88, basis: "charged", at: refundedDec } });
  G.pickLists().push(p);
  const nov = G.profitBetween(new Date(2026, 10, 1).getTime(), new Date(2026, 11, 1).getTime() - 1);
  const dec = G.profitBetween(new Date(2026, 11, 1).getTime(), new Date(2027, 0, 1).getTime() - 1);
  assert.equal(nov.net, 17.41);
  assert.equal(nov.refunds, 0);
  assert.equal(dec.refunds, 18.88);
  assert.equal(dec.net, -18.88);
  assert.equal(G.saleRefundDate(p), refundedDec);
});
