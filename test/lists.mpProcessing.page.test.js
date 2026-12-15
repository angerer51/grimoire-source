"use strict";
/* #570: generating a Manapool order's pick ticket marks the order Processing
   on Manapool. Driven through the real lists.page.js and core.js with the
   stand-in DOM (test-lib/page-shim.js); the server's answer is a fake route,
   so nothing reaches Manapool. The server side (fresh read, never backwards)
   is test/orderProcessing.test.js. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, settle } = require("../test-lib/page-shim");

const PROC = /^\/api\/manapool\/order\/([^/]+)\/processing$/;
const ORDERS = [
  { id: "u-1", label: "100-1", status: "unfulfilled", ship: { name: "Dana Reyes" }, lines: [{ name: "Lightning Bolt", qty: 1 }] },
  { id: "u-2", label: "100-2", status: "unfulfilled", ship: { name: "Marcus Lee" }, lines: [{ name: "Sol Ring", qty: 2 }] },
  { id: "u-3", label: "100-3", status: "unfulfilled", ship: { name: "Ann Buyer" }, lines: [{ name: "Counterspell", qty: 1 }] }
];
const OK = { ok: true, at: "2026-12-14T12:00:00.000Z", status: "processing" };

async function page(opts) {
  const o = opts || {};
  const pushes = [];
  const state = { reply: o.reply || (() => OK) };
  const pg = loadPage("lists.page.js", { routes: url => {
    if (url === "/api/meta") return { manapool: o.manapool !== false };
    if (url === "/api/manapool/orders") return { orders: JSON.parse(JSON.stringify(ORDERS)) };
    const m = PROC.exec(url);
    if (m) { pushes.push(decodeURIComponent(m[1])); return state.reply(decodeURIComponent(m[1])); }
    return {};
  } });
  // The stand-in DOM can't find an order row's checkbox inside its innerHTML;
  // hand each row real stand-ins (as test/lists.search.page.test.js does).
  const doc = pg.sandbox.document, make = doc.createElement;
  doc.createElement = tag => {
    const el = make(tag);
    const q = {};
    el.querySelector = sel => (q[sel] = q[sel] || make("input"));
    el.querySelectorAll = sel => sel === "button" ? [make("button"), make("button"), make("button")] : [];
    return el;
  };
  const G = pg.G;
  // A walk-in sale and a TCGplayer ticket, already there: never sent.
  for (const [id, source] of [["PL-W", "walkin"], ["PL-T", "tcgplayer"]]) {
    const p = G.newPickList({ source });
    p.id = id;
    p.lines.push({ name: "Opt", set: "c21", collector: "1", qty: 1 });
    G.pickLists().push(p);
  }
  await pg.boot();
  await settle(10);
  return { pg, G, pushes, state };
}
const orderRows = pg => pg.$("mpBody").children.filter(tr => tr.className === "click");
function tickAll(pg, labels) {
  for (const tr of orderRows(pg)) {
    if (labels && !labels.some(l => tr.innerHTML.includes(">" + l + "<"))) continue;
    const cb = tr.querySelector(".mppick");
    cb.checked = true;
    cb.onclick({ target: cb, stopPropagation() {} });
  }
}
const ticketFor = (G, orderId) => G.pickLists().find(p => p.orderId === orderId);

test("bulk Generate: each new ticket's order is marked Processing, one request each, one toast; the Orders cache says so", async () => {
  const { pg, G, pushes } = await page();
  tickAll(pg);
  await pg.$("mpBulkPick").fire("click");
  await settle(10);
  assert.deepEqual(pushes.slice().sort(), ["u-1", "u-2", "u-3"]);
  for (const id of ["u-1", "u-2", "u-3"]) {
    const p = ticketFor(G, id);
    assert.ok(p, "the ticket was made");
    assert.equal(p.manapoolProcessing.ok, true);
  }
  assert.match(pg.ui.toasts.at(-1), /^Generated 3 pick lists\..*3 orders marked Processing on Manapool\.$/);
  for (const tr of orderRows(pg)) assert.match(tr.innerHTML, /processing/i, "the Orders table shows it processing");
  // Generating again makes nothing new and sends nothing.
  pushes.length = 0;
  tickAll(pg);
  await pg.$("mpBulkPick").fire("click");
  await settle(10);
  assert.deepEqual(pushes, [], "a ticket that already existed isn't sent again");
});

test("a failure: the tickets are still made, one toast says so, each ticket shows it with Retry; Retry all sends them again", async () => {
  const { pg, G, pushes, state } = await page({ reply: () => ({ ok: false, at: "2026-12-14T12:00:00.000Z", status: "processing",
    error: "Manapool had a problem (error 500)." }) });
  tickAll(pg, ["100-1", "100-2"]);
  await pg.$("mpBulkPick").fire("click");
  await settle(10);
  assert.equal(pushes.length, 2);
  const a = ticketFor(G, "u-1"), b = ticketFor(G, "u-2");
  assert.ok(a && b, "both tickets made");
  assert.equal(G.manapoolProcessingFailed(a), true);
  assert.equal(G.manapoolProcessingFailed(b), true);
  const toast = pg.ui.toasts.at(-1);
  assert.match(toast, /^2 orders weren't marked Processing on Manapool \(Manapool had a problem \(error 500\)\.\)/);
  assert.match(toast, /made anyway/);
  // The queue flags them; the open ticket says why, with Retry and Retry all.
  assert.match(pg.$("pickQueueBody").innerHTML || pg.$("pickQueueBody").children.map(tr => tr.innerHTML).join(""), /not Processing on Manapool/);
  const note = pg.$("pickMpNote").innerHTML;
  assert.match(note, /Not marked Processing on Manapool/);
  assert.match(note, /error 500/);
  assert.match(note, /id="pickMpProcRetry"/);
  assert.match(note, /Retry all 2/);
  // Manapool is back: Retry all sends both again.
  state.reply = () => OK;
  pushes.length = 0;
  await pg.$("pickMpProcRetryAll").fire("click");
  await settle(10);
  assert.deepEqual(pushes.slice().sort(), ["u-1", "u-2"]);
  assert.equal(G.manapoolProcessingFailed(ticketFor(G, "u-1")), false);
  assert.equal(G.manapoolProcessingFailed(ticketFor(G, "u-2")), false);
  assert.match(pg.ui.toasts.at(-1), /2 orders marked Processing on Manapool\./);
  assert.doesNotMatch(pg.$("pickMpNote").innerHTML, /Not marked/);
});

test("an order Manapool already had past unfulfilled: left alone, said plainly, no error", async () => {
  const { pg, G } = await page({ reply: () => ({ ok: true, at: "2026-12-14T12:00:00.000Z", status: "processing", skipped: "shipped" }) });
  tickAll(pg, ["100-3"]);
  await pg.$("mpBulkPick").fire("click");
  await settle(10);
  const p = ticketFor(G, "u-3");
  assert.equal(G.manapoolProcessingFailed(p), false);
  assert.equal(pg.ui.toasts.at(-1), "Generated 1 pick list.");
  assert.match(pg.$("pickMpNote").innerHTML, /already had this order as shipped, so it was left as it was/);
});

test("a counter or TCGplayer ticket: nothing is sent", async () => {
  const { G, pushes } = await page();
  const r = await G.pushProcessingToManapool("PL-W");
  assert.equal(r, null, "a walk-in sale is never a Manapool order");
  assert.equal(await G.pushProcessingToManapool("PL-T"), null, "nor a TCGplayer one");
  assert.equal(pushes.length, 0);
});

test("a server that can't be reached is recorded like any failure; once shipped, the Processing failure no longer shows", async () => {
  const { G } = await page({ reply: () => { throw new Error("offline"); } });
  const p = G.newPickList({ source: "manapool", orderId: "u-9" });
  p.id = "PL-9";
  G.pickLists().push(p);
  const rec = await G.pushProcessingToManapool("PL-9");
  assert.equal(rec.ok, false);
  assert.match(rec.error, /Couldn't reach Grimoire's server/);
  assert.equal(G.manapoolProcessingFailed(p), true);
  p.status = "shipped";
  assert.equal(G.manapoolProcessingFailed(p), false, "Mark shipped tells Manapool more than this would");
});
