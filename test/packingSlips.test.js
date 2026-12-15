"use strict";
/* Packing slips printed by themselves (#567, server/lib/packingSlips.js).
   The schedule (a missed batch prints on the next start, a restart never
   starts the same batch twice, a failed one retries), which orders print,
   that an order prints by itself once, sheets for a long order, and the
   slip's content. The printer is a stand-in: nothing here reaches a real
   printer, Edge or PowerShell (slipPrinter.js was tried by hand; see the PR). */
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const slips = require(path.join(__dirname, "..", "server", "lib", "packingSlips"));

beforeEach(() => slips._reset());

const at = (d, h, m) => new Date(2026, 11, d, h, m || 0).getTime();
const iso = ms => new Date(ms).toISOString();

test("the slip's words match core.js", () => {
  const core = fs.readFileSync(path.join(__dirname, "..", "public", "js", "core.js"), "utf8");
  const obj = name => {
    const m = core.match(new RegExp("const " + name + " = (\\{[\\s\\S]*?\\});"));
    assert.ok(m, name + " is in core.js");
    return Function("return " + m[1])();
  };
  assert.deepEqual(slips.CONDITION_NAMES, obj("CONDITION_NAMES"));
  assert.deepEqual(slips.FINISH_NAMES, obj("FINISH_NAMES"));
  assert.deepEqual(slips.LANG_NAMES, obj("LANG_NAMES"));
});

test("settings: off by default at 8 am; switching on stamps when, and needs a printer", () => {
  const d = slips.settingsOf({});
  assert.equal(d.on, false);
  assert.deepEqual(d.hours, [8]);
  assert.throws(() => slips.applySettings({}, { on: true }, at(13, 10), "a"), /printer/);
  const on = slips.applySettings({}, { on: true, printer: "Brother", hours: [14, "8", 99, 8], storeName: "  angerer  " }, at(13, 10), "a");
  assert.equal(on.onSince, iso(at(13, 10)));
  assert.deepEqual(on.hours, [8, 14]);
  assert.equal(on.storeName, "angerer");
  // Saving again while on keeps the first switch-on time.
  const again = slips.applySettings(on, { storeName: "x" }, at(14, 9), "a");
  assert.equal(again.onSince, on.onSince);
  const off = slips.applySettings(again, { on: false }, at(15, 9), "a");
  assert.equal(off.onSince, null);
  assert.throws(() => slips.applySettings(on, { hours: [] }, at(15, 9), "a"), /time/);
  const ret = slips.applySettings(on, { returnAddress: "PO Box 1\r\n\r\nTown  IN\nx\ny\nz" }, at(15, 9), "a");
  assert.equal(ret.returnAddress, "PO Box 1\nTown IN\nx\ny");
});

test("schedule: the batch time, a missed batch, no second batch after a restart, retry after a failure", () => {
  const s = { on: true, printer: "P", hours: [8], onSince: iso(at(10, 12)) };
  assert.equal(slips.lastSlot([8], at(13, 7)).getTime(), at(12, 8));
  assert.equal(slips.lastSlot([8, 14], at(13, 15)).getTime(), at(13, 14));
  // Switched on after today's 8 am (Dec 10, noon): nothing until the next 8 am.
  assert.equal(slips.due(s, null, at(10, 13)), false);
  assert.equal(slips.due(s, null, at(11, 7, 59)), false);
  assert.equal(slips.due(s, null, at(11, 8)), true);
  // Ran at 8:00 on the 11th: a restart at 9:00 doesn't run it again.
  const ran = { at: iso(at(11, 8)), printed: 2, left: 0, doneAt: iso(at(11, 8, 1)) };
  assert.equal(slips.due(s, ran, at(11, 9)), false);
  // The PC was off on the 12th at 8; started at 7 am on the 13th: the missed batch prints now.
  assert.equal(slips.due(s, ran, at(13, 7)), true);
  // A batch that couldn't print retries half an hour later, not at once.
  const failed = { at: iso(at(11, 8)), printed: 0, left: 3, error: "offline", doneAt: iso(at(11, 8, 1)) };
  assert.equal(slips.due(s, failed, at(11, 8, 10)), false);
  assert.equal(slips.due(s, failed, at(11, 8, 31)), true);
  // More than one batch's worth: the rest go on the next tick.
  assert.equal(slips.due(s, { at: iso(at(11, 8)), left: 5, doneAt: iso(at(11, 8, 2)) }, at(11, 8, 10)), true);
  // A failed fetch from Mana Pool first: tried again half an hour later, not tomorrow.
  const noFetch = { at: iso(at(13, 9, 30)), printed: 0, left: 0, fetchError: "no network", doneAt: iso(at(13, 9, 30)) };
  assert.equal(slips.due(s, noFetch, at(13, 9, 50)), false);
  assert.equal(slips.due(s, noFetch, at(13, 10)), true);
  // Cut off part way (no doneAt: Windows shut down mid-batch): the rest goes at
  // the next start, once it can't still be running.
  const cut = { at: iso(at(13, 9, 30)), printed: 1, left: 0 };
  assert.equal(slips.due(s, cut, at(13, 9, 35)), false);
  assert.equal(slips.due(s, cut, at(13, 9, 46)), true);
  // Off, or no printer: never.
  assert.equal(slips.due(Object.assign({}, s, { on: false }), null, at(13, 9)), false);
  assert.equal(slips.due(Object.assign({}, s, { printer: "" }), null, at(13, 9)), false);
});

const ship = { name: "Pat Buyer", line1: "1 Main St", city: "Town", state: "IN", postal: "46032-1234", country: "US" };
const line = (name, extra) => Object.assign({ kind: "card", name, set: "mh2", collector: "1", condition: "NM", finish: "nonfoil", lang: "en", qty: 1, unitPrice: 1 }, extra);
const order = (id, placed, extra) => Object.assign({ id, label: "100-" + id, placedAt: iso(placed), status: "unfulfilled", ship, lines: [line("Bolt")],
  payment: { subtotal: 1, shipping: 1, total: 2 } }, extra);

test("which orders print: since the switch, not printed, not finished, oldest first", () => {
  const s = { onSince: iso(at(10, 12)) };
  const list = [
    order("new2", at(12, 9)),
    order("before", at(10, 11)),
    order("new1", at(11, 9)),
    order("done", at(11, 10), { slipPrintedAt: iso(at(11, 11)) }),
    order("shipped", at(11, 10), { status: "shipped" }),
    order("cancelled", at(11, 10), { status: "cancelled" }),
    order("refunded", at(11, 10), { status: "refunded" }),
    order("processing", at(11, 12), { status: "processing" })
  ];
  assert.deepEqual(slips.toPrint(list, s).map(o => o.id), ["new1", "processing", "new2"]);
  assert.deepEqual(slips.toPrint(list, {}), [], "never switched on: nothing");
});

test("a long order carries on to more sheets; the totals never sit alone", () => {
  for (const n of [1, 5, 10, 11, 12, 25, 40, 80]) {
    const lines = Array.from({ length: n }, (_, i) => line("Card " + i));
    const pages = slips.paginate(lines);
    assert.deepEqual(pages.flat(), lines, n + " lines, all there, in order");
    assert.ok(pages.every(p => p.length > 0), n + " lines: no empty sheet");
    if (n <= 10) assert.equal(pages.length, 1, n + " lines fit one sheet");
  }
  assert.ok(slips.paginate(Array.from({ length: 30 }, (_, i) => line("Card " + i))).length >= 2);
  // A wrapped name counts as a taller row.
  assert.ok(slips.rowPx(line("x".repeat(90))) > slips.rowPx(line("Bolt")));
});

test("the slip: window address, QR to the buyer's suborder page, sealed lines, the store's name; sheet 2 repeats the label", () => {
  const o = order("abc-123", at(11, 9), {
    lines: [line("Bolt", { finish: "foil", lang: "ja", qty: 2, unitPrice: 1.5 }), { kind: "sealed", name: "Booster Box", setCode: "dsk", qty: 1, unitPrice: 100 }]
  });
  const [p1, ...more] = slips.slipPages(o, { storeName: "angerer", returnAddress: "PO Box 1\nTown IN" });
  assert.equal(more.length, 0);
  assert.match(p1, /PAT BUYER<br>1 MAIN ST<br>TOWN IN 46032-1234/);
  assert.match(p1, /class="to"/);
  assert.match(p1, /<b>angerer<\/b><br>PO Box 1<br>Town IN/);
  assert.match(p1, /#100-abc-123/);
  assert.match(p1, /<svg viewBox/);
  assert.match(p1, /Foil · Japanese/);
  assert.match(p1, /DSK<\/td><td>Sealed<\/td>/);
  assert.match(p1, /\$3\.00/, "a line's price is its total");
  assert.match(p1, /Total paid/);
  assert.equal(slips.buyerUrl("abc-123"), "https://manapool.com/settings/orders/suborder/abc-123");
  // Long: sheet 2 has the label and page number, never the address.
  const long = order("L", at(11, 9), { lines: Array.from({ length: 40 }, (_, i) => line("Card " + i)) });
  const sheets = slips.slipPages(long, { storeName: "angerer" });
  assert.ok(sheets.length >= 2);
  assert.match(sheets[0], /Page 1 of /);
  assert.match(sheets[0], /Continued on the next page/);
  assert.doesNotMatch(sheets[0], /Total paid/);
  assert.match(sheets[1], /Packing slip, continued/);
  assert.match(sheets[1], /#100-L/);
  assert.doesNotMatch(sheets[1], /PAT BUYER/);
  assert.match(sheets[sheets.length - 1], /Total paid/);
  // HTML in a name is text, not markup.
  assert.match(slips.slipPages(order("x", at(11, 9), { lines: [line("<script>")] }), {})[0], /&lt;script&gt;/);
});

/* A stand-in for the rest of the server: an order cache, prefs, a printer. */
function fakeServer(orders, opts) {
  opts = opts || {};
  const cache = { orders: orders.map(o => Object.assign({}, o)) };
  const printed = [];
  const runs = [];
  const notes = [];
  return {
    cache, printed, runs, notes,
    deps: {
      log: () => {},
      printer: { printSheets: async (printer, sheets, name) => {
        if (opts.failAfter != null && printed.length >= opts.failAfter) throw new Error("Windows says the printer is off or offline.");
        printed.push({ printer, name, sheets: sheets.length });
      } },
      refresh: async () => { if (opts.refreshFails) throw new Error("no network"); return cache.orders; },
      cached: async () => cache.orders,
      detail: async (u, id) => Object.assign(cache.orders.find(o => o.id === id), opts.detail || {}),
      stamp: async (u, id, f) => Object.assign(cache.orders.find(o => o.id === id), f),
      saveRun: async (u, run) => { runs.push(JSON.parse(JSON.stringify(run))); },
      notifyFailed: async (u, text) => { notes.push(text); }
    }
  };
}

test("a batch prints each order once, oldest first, and stamps it", async () => {
  const settings = { on: true, printer: "Brother", hours: [8], storeName: "angerer", onSince: iso(at(10, 12)) };
  const srv = fakeServer([order("b", at(12, 9)), order("a", at(11, 9)), order("old", at(9, 9))]);
  const run = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 8) }, srv.deps));
  assert.equal(run.printed, 2);
  assert.equal(run.left, 0);
  assert.deepEqual(srv.printed.map(p => p.name), ["Packing slip 100-a", "Packing slip 100-b"]);
  assert.ok(srv.printed.every(p => p.printer === "Brother"));
  assert.ok(srv.cache.orders.find(o => o.id === "a").slipPrintedAt);
  assert.equal(srv.cache.orders.find(o => o.id === "old").slipPrintedAt, undefined);
  // The start is saved before anything prints (a restart mid-batch can't start it again).
  assert.equal(srv.runs[0].at, iso(at(13, 8)));
  assert.equal(srv.runs[0].printed, 0);
  // Run again (a restart, a re-fetch): nothing prints twice.
  await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 9) }, srv.deps));
  assert.equal(srv.printed.length, 2);
});

test("a printer problem stops the batch, says so, and leaves the rest for the retry", async () => {
  const settings = { on: true, printer: "Brother", hours: [8], onSince: iso(at(10, 12)) };
  const srv = fakeServer([order("a", at(11, 9)), order("b", at(11, 10)), order("c", at(11, 11))], { failAfter: 1 });
  const run = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 8) }, srv.deps));
  assert.equal(run.printed, 1);
  assert.equal(run.left, 2);
  assert.match(run.error, /offline/);
  assert.equal(srv.notes.length, 1);
  assert.match(srv.notes[0], /2 orders will print/);
  assert.ok(srv.cache.orders.find(o => o.id === "a").slipPrintedAt);
  assert.equal(srv.cache.orders.find(o => o.id === "b").slipPrintedAt, undefined);
  assert.equal(slips.due(settings, run, at(13, 8, 40)), true);
});

test("Mana Pool down: prints what's already here; an order without its items is fetched, else passed over", async () => {
  const settings = { on: true, printer: "P", hours: [8], onSince: iso(at(10, 12)) };
  const srv = fakeServer([order("a", at(11, 9)), order("bare", at(11, 10), { lines: [] })], { refreshFails: true });
  const run = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 8) }, srv.deps));
  assert.equal(run.fetchError, "no network");
  assert.equal(run.printed, 1);
  assert.deepEqual(run.skipped, ["100-bare"]);
  assert.equal(run.left, 0, "a skipped order doesn't keep the batch retrying");
  const srv2 = fakeServer([order("bare", at(11, 10), { lines: [] })], { detail: { lines: [line("Bolt")] } });
  assert.equal((await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 8) }, srv2.deps))).printed, 1);
});

test("runDue: only accounts that are on and due; never two at once; stop() waits for the slip printing now", async () => {
  const now = at(13, 9);
  const on = { slipPrint: { on: true, printer: "P", hours: [8], onSince: iso(at(10, 12)) } };
  const srv = fakeServer([order("a", at(11, 9))]);
  let release, entered;
  const gate = new Promise(r => { release = r; });
  const printing = new Promise(r => { entered = r; });
  const slow = Object.assign({}, srv.deps.printer, { printSheets: async (...a) => { entered(); await gate; return srv.deps.printer.printSheets(...a); } });
  const p = slips.runDue(Object.assign({}, srv.deps, { now, printer: slow, accounts: async () => [
    { id: "u1", prefs: on },
    { id: "u2", prefs: { slipPrint: { on: false } } },
    { id: "u3", prefs: Object.assign({ slipPrintRun: { at: iso(at(13, 8, 30)), left: 0, doneAt: iso(at(13, 8, 31)) } }, on) }
  ] }));
  assert.equal(await slips.runDue(Object.assign({}, srv.deps, { accounts: async () => [] })), null, "already running");
  await printing;
  const stopped = slips.stop(5000);
  setTimeout(release, 20);
  await stopped;
  const out = await p;
  assert.equal(out.length, 1, "only u1 ran");
  assert.equal(srv.printed.length, 1, "the slip being printed finished");
  assert.ok(srv.cache.orders[0].slipPrintedAt, "and was stamped before the restart");
});

test("a failed fetch: prints what's here, retries in 30 min, rings the bell once it has failed twice in a row, never reprints", async () => {
  const settings = { on: true, printer: "P", hours: [8], onSince: iso(at(10, 12)) };
  const srv = fakeServer([order("a", at(11, 9))], { refreshFails: true });
  const first = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 9, 30) }, srv.deps));
  assert.equal(first.printed, 1);
  assert.equal(first.fetchError, "no network");
  assert.equal(first.fetchFails, 1);
  assert.ok(first.doneAt);
  assert.equal(srv.notes.length, 0, "a network slow to come up: no bell yet");
  assert.equal(slips.due(settings, first, at(13, 10, 1)), true, "retried half an hour later");
  // Still failing: the bell rings (keyed "fetch", so the server keeps it to one a day).
  const second = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 10, 1), prevRun: first }, srv.deps));
  assert.equal(second.fetchFails, 2);
  assert.equal(srv.notes.length, 1);
  assert.ok(srv.notes[0].includes("couldn't get your newest orders from Mana Pool (no network)"));
  assert.equal(srv.printed.length, 1, "the order printed the first time isn't printed again");
  // Mana Pool answers again: a new order prints, the count starts over, no bell.
  srv.cache.orders.push(order("b", at(13, 10, 5)));
  srv.deps.refresh = async () => srv.cache.orders;
  const third = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 10, 32), prevRun: second }, srv.deps));
  assert.equal(third.fetchError, null);
  assert.equal(third.fetchFails, 0);
  assert.deepEqual(srv.printed.map(p => p.name), ["Packing slip 100-a", "Packing slip 100-b"]);
  assert.equal(srv.notes.length, 1);
  assert.equal(slips.due(settings, third, at(13, 11)), false, "done until the next batch time");
});

test("cut off mid-batch: the start is saved unfinished, and the next run prints only what's left", async () => {
  const settings = { on: true, printer: "P", hours: [8], onSince: iso(at(10, 12)) };
  const srv = fakeServer([order("a", at(11, 9)), order("b", at(11, 10))]);
  // The process dies while printing b: a's stamped, the run never finishes.
  let n = 0;
  const dying = { printSheets: async (...a) => { if (n++ === 1) throw Object.assign(new Error("killed"), { die: true }); return srv.deps.printer.printSheets(...a); } };
  const saveRun = srv.deps.saveRun;
  let saved = null;
  const deps = Object.assign({}, srv.deps, { printer: dying, saveRun: async (u, r) => { if (!r.doneAt) saved = JSON.parse(JSON.stringify(r)); await saveRun(u, r); } });
  await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 8) }, deps));
  assert.ok(saved && !saved.doneAt, "the start was saved unfinished");
  assert.equal(slips.due(settings, saved, at(13, 8, 20)), true, "an unfinished run is picked up at the next start");
  const again = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 8, 20) }, srv.deps));
  assert.equal(again.printed, 1);
  assert.deepEqual(srv.printed.map(p => p.name), ["Packing slip 100-a", "Packing slip 100-b"]);
});

/* #569: Print packing slips on the pick queue's ticked tickets. */
test("printDocument: every order's sheets in one document, each on its own page, the same sheets the printer gets", () => {
  const long = order("L", at(11, 9), { lines: Array.from({ length: 40 }, (_, i) => line("Card " + i)) });
  const short = order("S", at(11, 10));
  const opts = { storeName: "Sample Cards", returnAddress: "1 Main St\nAnytown OH" };
  const html = slips.printDocument([{ order: short, settings: opts }, { order: long, settings: opts }]);
  const expected = slips.slipPages(short, opts).concat(slips.slipPages(long, opts));
  assert.ok(expected.length >= 3, "the long order carries on to another sheet");
  assert.ok(html.includes(expected.join("")), "the sheets are slipPages' own, in order");
  assert.equal(html.split('<div class="pg">').length - 1, expected.length);
  assert.match(html, /@page\{size:letter;margin:0\}/);
  assert.match(html, /\.pg\{break-after:page/);
  assert.match(html, /url\('\/fonts\/plex-sans-400\.woff2'\)/, "fonts from the site, not the disk");
  assert.ok(!html.includes("file:"), "no file: addresses in the browser's copy");
  assert.ok(html.indexOf("100-S") < html.indexOf("100-L"), "in the order given");
});

function manyDeps(caches, extra) {
  const stamped = [];
  const deps = Object.assign({
    ids: [],
    find: async id => {
      for (const [holderId, list] of Object.entries(caches)) {
        const o = list.find(x => x.id === id);
        if (o) return { holderId, order: o };
      }
      return null;
    },
    settingsFor: async holderId => ({ storeName: "Store of " + holderId, returnAddress: "" }),
    detail: async (holderId, id) => Object.assign({}, caches[holderId].find(x => x.id === id), { lines: [line("Fetched")], ship }),
    cancelled: s => ["cancelled", "refunded", "replaced"].includes(s),
    stamp: async (holderId, id, at) => {
      stamped.push(holderId + ":" + id);
      return { slipPrintedAt: at, slipPrintedBy: "packer", slipLastPrintedAt: at };
    }
  }, extra);
  return { deps, stamped };
}

test("printMany (website): gathers the printable orders in order, skips unknown and cancelled ones, stamps what's printed", async () => {
  const caches = {
    owner: [order("A", at(11, 9)), order("B", at(11, 9), { status: "refunded" }), order("C", at(11, 9), { lines: [], ship: null })],
    teammate: [order("D", at(11, 9))]
  };
  const { deps, stamped } = manyDeps(caches, { ids: ["D", "A", "X", "B", "C"] });
  const out = await slips.printMany(deps);
  assert.deepEqual(out.printed.map(p => p.id), ["D", "A", "C"]);
  assert.deepEqual(out.entries.map(e => e.order.id), ["D", "A", "C"]);
  assert.equal(out.entries[0].settings.storeName, "Store of teammate", "the order's own account's store name");
  assert.equal(out.entries[2].order.lines[0].name, "Fetched", "no items cached: fetched from Mana Pool first");
  assert.deepEqual(out.skipped, [{ id: "X", label: "", why: "notFetched" }, { id: "B", label: "100-B", why: "cancelled" }]);
  assert.deepEqual(out.failed, []);
  assert.deepEqual(stamped, ["teammate:D", "owner:A", "owner:C"]);
  assert.ok(out.printed[0].slipPrintedAt);
});

test("printMany (desktop): one order failing doesn't stop the rest; a failed fetch or nothing to print is named, not stamped", async () => {
  const caches = { me: [order("A", at(11, 9)), order("B", at(11, 9)), order("C", at(11, 9), { lines: [] }), order("E", at(11, 9), { lines: [] }),
    order("F", at(11, 9), { lines: [] })] };
  const printedOn = [];
  const { deps, stamped } = manyDeps(caches, {
    ids: ["A", "B", "C", "E", "F"],
    print: async (o, s) => { if (o.id === "B") throw new Error("The printer is offline."); printedOn.push(o.id + "@" + s.storeName); },
    detail: async (holderId, id) => {
      if (id === "E") throw new Error("Mana Pool is down");
      if (id === "F") return Object.assign({}, caches.me.find(x => x.id === id), { status: "cancelled" });
      return Object.assign({}, caches.me.find(x => x.id === id), { lines: [] });
    }
  });
  const out = await slips.printMany(deps);
  assert.deepEqual(printedOn, ["A@Store of me"]);
  assert.deepEqual(out.printed.map(p => p.id), ["A"]);
  assert.deepEqual(out.failed.map(f => f.id), ["B", "C", "E"]);
  assert.match(out.failed[0].error, /offline/);
  assert.match(out.failed[1].error, /no items or address/);
  assert.match(out.failed[2].error, /Mana Pool is down/);
  assert.deepEqual(out.skipped, [{ id: "F", label: "100-F", why: "cancelled" }], "cancelled since: found out on the fresh fetch");
  assert.deepEqual(out.entries, [], "the desktop prints, it gathers nothing");
  assert.deepEqual(stamped, ["me:A"]);
});
