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
  assert.match(html, /body>\*\{break-after:page/);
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
    print: async job => {
      assert.equal(job.length, 1, "Letter: one order to a print job");
      const { order: o, settings: s } = job[0];
      if (o.id === "B") throw new Error("The printer is offline.");
      printedOn.push(o.id + "@" + s.storeName);
    },
    detail: async (holderId, id) => {
      if (id === "E") throw new Error("Mana Pool is down");
      if (id === "F") return Object.assign({}, caches.me.find(x => x.id === id), { status: "cancelled" });
      return Object.assign({}, caches.me.find(x => x.id === id), { lines: [] });
    }
  });
  const out = await slips.printMany(deps);
  assert.deepEqual(printedOn, ["A@Store of me"]);
  assert.deepEqual(out.printed.map(p => p.id), ["A"]);
  // Orders are gathered first, then printed (#578), so print failures come last.
  assert.deepEqual(out.failed.map(f => f.id), ["C", "E", "B"]);
  assert.match(out.failed[0].error, /no items or address/);
  assert.match(out.failed[1].error, /Mana Pool is down/);
  assert.match(out.failed[2].error, /offline/);
  assert.deepEqual(out.skipped, [{ id: "F", label: "100-F", why: "cancelled" }], "cancelled since: found out on the fresh fetch");
  assert.deepEqual(out.entries, [], "the desktop prints, it gathers nothing");
  assert.deepEqual(stamped, ["me:A"]);
});

/* ------------------------------ #577: sizes and designs ------------------------------ */

test("#577 settings: Letter + Window envelope + the Grimoire line until changed; a size or design it doesn't know is refused, a stored one falls back", () => {
  const d = slips.settingsOf({});
  assert.equal(d.size, "letter");
  assert.equal(d.design, "window");
  assert.equal(d.grimoireLine, true);
  // An account saved before #577: the same, nothing else moves.
  const old = slips.settingsOf({ slipPrint: { on: true, printer: "P", hours: [9], storeName: "x" } });
  assert.deepEqual([old.size, old.design, old.grimoireLine, old.printer, old.storeName], ["letter", "window", true, "P", "x"]);
  const s = slips.applySettings({}, { design: "bybin", grimoireLine: false }, at(13, 10), "a");
  assert.deepEqual([s.size, s.design, s.grimoireLine], ["letter", "bybin", false]);
  assert.equal(slips.settingsOf({ slipPrint: s }).design, "bybin", "saved and loaded");
  assert.equal(slips.applySettings(s, { storeName: "y" }, at(13, 11), "a").design, "bybin", "a save that doesn't name it keeps it");
  assert.throws(() => slips.applySettings({}, { design: "fancy" }, at(13, 10), "a"), /Pick a design/);
  assert.throws(() => slips.applySettings({}, { size: "a4" }, at(13, 10), "a"), /Pick a paper size/);
  assert.equal(slips.settingsOf({ slipPrint: { design: "gone", size: "a4" } }).design, "window");
  assert.equal(slips.settingsOf({ slipPrint: { design: "gone", size: "a4" } }).size, "letter");
  // Nine designs, every one on Letter; the window envelope first (the default).
  assert.equal(slips.DESIGNS.length, 9);
  assert.equal(slips.DESIGNS[0].id, "window");
  assert.ok(slips.DESIGNS.every(x => x.sizes.includes("letter")));
});

const PRICE = /\$\d|Subtotal|Total paid|TOTAL|You paid|Price|Each/;
const binsFor = o => ({ ticket: "PICK-2026-0007", bins: o.lines.map((l, i) => [{ name: "BIN-" + (i % 2), seq: i % 2, qty: l.qty }]) });

test("#577 every design draws the sample order: its label, the store, the Grimoire line with the site; no prices where it has none", () => {
  const o = order("sample", at(11, 9), {
    shippingMethod: "ground_advantage",
    lines: [line("Bolt", { qty: 2, unitPrice: 1.5, set: "m11" }), line("Elves", { finish: "foil", lang: "ja", condition: "MP", set: "dom" }),
      { kind: "sealed", name: "Booster Box", setCode: "dsk", qty: 1, unitPrice: 100 }]
  });
  for (const d of slips.DESIGNS) {
    const base = { design: d.id, storeName: "Angerer Cards", site: "https://shop.example/" };
    const sheets = slips.slipPages(o, base);
    assert.equal(sheets.length, 1, d.id + ": a short order is one sheet");
    const html = sheets[0];
    assert.match(html, /100-sample/, d.id + ": the order label");
    assert.match(html, /Angerer Cards/, d.id + ": the store");
    assert.match(html, /Packed with Grimoire: free inventory &amp; order software for card sellers · <span style="white-space:nowrap">shop\.example</, d.id + ": the Grimoire line, the site without https");
    assert.doesNotMatch(html, /invite/i, d.id + ": no invite code");
    for (const n of ["Bolt", "Elves", "Booster Box"]) assert.ok(html.includes(n), d.id + ": " + n);
    if (!d.prices) assert.doesNotMatch(html.replace(/<svg[\s\S]*?<\/svg>/g, ""), PRICE, d.id + ": no price, total or cost");
    else assert.match(html, /\$\d/, d.id + ": shows what was paid");
    assert.doesNotMatch(slips.slipPages(o, Object.assign({}, base, { grimoireLine: false }))[0], /Packed with Grimoire/, d.id + ": the line can be switched off");
    assert.match(slips.slipPages(order("x", at(11, 9), { lines: [line("<script>")] }), base)[0], /&lt;script&gt;/, d.id + ": names are text");
  }
  // From desktop Grimoire with no site given: the hosted website, never localhost.
  assert.match(slips.slipPages(o, { design: "classic" })[0], /grimoire-tracker\.com/);
});

test("#577 bins: only the order's own ticket's, else \"not on a ticket yet\" / \"No bin yet\"; set names from the card index", () => {
  const o = order("b", at(11, 9), { lines: [line("Bolt", { qty: 2, set: "m11" }), line("Elves", { set: "dom" })] });
  const setName = c => ({ m11: "Magic 2011" })[c] || "";
  for (const id of ["checklist", "halves", "bybin"]) {
    const none = slips.slipPages(o, { design: id })[0];
    assert.doesNotMatch(none, /BIN-/, id + ": no ticket, no bins");
    assert.match(none, id === "bybin" ? /Not on a ticket yet[\s\S]*No bin yet/ : /not on a ticket yet/, id + ": says so");
    const on = slips.slipPages(o, Object.assign({ design: id }, binsFor(o)))[0];
    assert.match(on, /PICK-2026-0007/, id + ": the ticket");
    assert.match(on, /BIN-0/, id + ": its bins");
    assert.doesNotMatch(on, /No bin yet/, id + ": every line is on a bin");
  }
  // A line the ticket found nowhere: under No bin yet, never a made-up bin.
  const short = slips.slipPages(o, { design: "bybin", ticket: "T", bins: [[{ name: "A-1", seq: 0, qty: 2 }], []] })[0];
  assert.ok(short.indexOf("A-1") < short.indexOf("No bin yet") && short.indexOf("No bin yet") < short.indexOf("Elves"));
  // Classic and Sorted by set name the set; an unknown code stays the code.
  assert.match(slips.slipPages(o, { design: "classic", setName })[0], /Magic 2011 #1/);
  assert.match(slips.slipPages(o, { design: "classic", setName })[0], /DOM #1/);
  const bySet = slips.slipPages(o, { design: "byset", setName })[0];
  assert.match(bySet, /Magic 2011<\/span><span>M11/);
  assert.match(bySet, /DOM<\/span><span>DOM/);
  // Thank-you note grades only the conditions on the order.
  const ty = slips.slipPages(order("g", at(11, 9), { lines: [line("A"), line("B", { condition: "HP" })] }), { design: "thanks" })[0];
  assert.match(ty, /Near Mint<\/b>/);
  assert.match(ty, /Heavily Played<\/b>/);
  assert.doesNotMatch(ty, /Lightly Played<\/b>/);
});

test("#577 a long order carries on to more sheets in every design, each repeating the label; the first sheet's top part stays put", () => {
  const lines = Array.from({ length: 70 }, (_, i) => line("Card number " + i, { collector: String(i + 1), set: ["m11", "dom"][i % 2], qty: 1 + (i % 2) }));
  const o = order("L", at(11, 9), { lines });
  for (const d of slips.DESIGNS) {
    for (const extra of [{}, binsFor(o)]) {
      const sheets = slips.slipPages(o, Object.assign({ design: d.id, storeName: "S" }, extra));
      assert.ok(sheets.length >= 2, d.id + ": more than one sheet");
      sheets.forEach((h, i) => assert.ok(h.includes("100-L"), d.id + " sheet " + (i + 1) + ": the order label"));
      assert.ok(sheets.every(h => !h.includes("Packed with Grimoire") || h === sheets[sheets.length - 1]), d.id + ": the Grimoire line ends the order");
      assert.match(sheets[sheets.length - 1], /Packed with Grimoire/);
      const all = sheets.join("");
      for (let i = 0; i < 70; i++) assert.ok(all.includes("Card number " + i + "<") || all.includes("Card number " + i + " "), d.id + ": line " + i + " is there");
      // The first sheet starts the same however long the order is.
      const one = slips.slipPages(order("L", at(11, 9), { lines: lines.slice(0, 1) }), Object.assign({ design: d.id, storeName: "S" }, extra))[0];
      // (but for the page number and the counts).
      const head = h => h.slice(0, h.search(/Card number|<div class='set'>/)).replace(/(<br>| · )?Page 1 of \d+/gi, "").replace(/<div class="mut"><\/div>/g, "")
        .replace(/\d+ (items?|cards?|lines?)\b/gi, "N");
      assert.equal(head(sheets[0]), head(one), d.id + ": the first sheet's top is the same as a one-line order's");
    }
  }
  // Half and half: sheet one's top half is the buyer's list from its start.
  const halves = slips.slipPages(o, { design: "halves" });
  assert.match(halves[0], /^<div class="pg dz-halves"><div class="half a">[\s\S]*Packing list · [\s\S]*Card number 0</);
  assert.match(halves[1], /Packing list, continued/);
  assert.match(halves[halves.length - 1], /Total paid/);
  assert.doesNotMatch(halves[0], /Total paid/);
});

test("#577 printDocument: each order in its own account's design, with that design's styles; preview draws the sample", () => {
  const a = order("A", at(11, 9)), b = order("B", at(11, 9));
  const html = slips.printDocument([{ order: a, settings: { design: "window" } }, { order: b, settings: { design: "receipt" } }]);
  assert.match(html, /dz-receipt \.col\{/, "the receipt's styles");
  assert.match(html, /\.cl table\{/, "the cloud designs' shared styles");
  assert.doesNotMatch(html, /dz-classic \{|\.dz-classic\{/, "not a design nobody printed");
  assert.ok(html.indexOf('<div class="pg">') < html.indexOf("dz-receipt\""), "in the order given");
  assert.match(html, /plex-mono-600\.woff2/, "the bold mono the badges use");
  const p = slips.preview({ design: "bybin", storeName: "S" });
  assert.match(p.html, /dz-bybin/);
  assert.match(p.html, /PICK-0000-0000/, "the sample's own made-up ticket");
  assert.match(p.css, /dz-bybin/);
});

test("#577 the batch and printMany print each order with what the server looked up for it", async () => {
  const f = fakeServer([order("A", at(11, 9))]);
  const seen = [];
  f.deps.printer.printSheets = async (printer, sheets) => { seen.push(sheets[0]); };
  const run = await slips.runBatch(Object.assign({}, f.deps, {
    userId: "u", now: at(12, 9),
    settings: Object.assign(slips.settingsOf({}), { on: true, printer: "P", onSince: iso(at(10, 9)), design: "checklist" }),
    slipInfo: async () => o => ({ ticket: "PICK-9", bins: o.lines.map(() => [{ name: "Shelf 3", seq: 1, qty: 1 }]) })
  }));
  assert.equal(run.printed, 1);
  assert.match(seen[0], /dz-checklist/);
  assert.match(seen[0], /Shelf 3/);
  assert.match(seen[0], /PICK-9/);
  const { deps } = manyDeps({ me: [order("M", at(11, 9))] }, { ids: ["M"], settingsFor: async () => ({ design: "bybin" }),
    slipInfo: async () => () => ({ ticket: "PICK-1", bins: [[{ name: "Bin 7", seq: 0, qty: 1 }]] }) });
  const out = await slips.printMany(deps);
  const doc = slips.printDocument(out.entries);
  assert.match(doc, /Bin 7/);
  assert.match(doc, /dz-bybin/);
});

/* ------------------------------ #578: half sheet and 4 x 6 label ------------------------------ */

test("#578 every design but the two Letter-only ones comes in Half sheet and 4 x 6; each draws the sample at its size", () => {
  const o = order("s", at(11, 9), { lines: [line("Bolt", { qty: 2, unitPrice: 1.5 }), line("Elves", { finish: "foil" })] });
  for (const size of ["half", "label4x6"]) {
    const ids = slips.DESIGNS.filter(d => d.sizes.includes(size)).map(d => d.id);
    assert.deepEqual(ids.sort(), ["byset", "bybin", "checklist", "classic", "receipt", "short", "thanks"].sort(), size + ": the seven designs");
    for (const id of ids) {
      const sheets = slips.slipPages(o, { design: id, size, storeName: "Angerer Cards" });
      assert.equal(sheets.length, 1, id + " " + size + ": a short order is one sheet");
      assert.match(sheets[0], new RegExp('class="pg[^"]*sz-' + size), id + " " + size + ": drawn at that size");
      assert.match(sheets[0], /100-s/);
      assert.match(sheets[0], /white-space:nowrap">grimoire-tracker\.com/, id + " " + size + ": the site never breaks mid-word");
    }
  }
  // A design that doesn't come in the size: refused when saved, the size's first design when stored.
  assert.throws(() => slips.applySettings({}, { size: "half", design: "window" }, at(13, 10), "a"), /design/);
  const ok = slips.applySettings({}, { size: "label4x6", design: "receipt" }, at(13, 10), "a");
  assert.deepEqual([ok.size, ok.design], ["label4x6", "receipt"]);
  assert.match(slips.slipPages(o, { size: "half", design: "halves" })[0], /sz-half/);
  // The preview says how big to draw it.
  const p = slips.preview({ size: "label4x6", design: "short" });
  assert.deepEqual([p.size, p.width, p.height], ["label4x6", 384, 576]);
  assert.deepEqual([slips.preview({}).width, slips.preview({}).height], [816, 1056]);
});

test("#578 a long order carries on in every design at both sizes, each sheet labelled, the Grimoire line last", () => {
  const lines = Array.from({ length: 45 }, (_, i) => line("Card number " + i, { collector: String(i + 1), set: ["m11", "dom"][i % 2] }));
  const o = order("L", at(11, 9), { lines });
  for (const size of ["half", "label4x6"]) {
    for (const d of slips.DESIGNS.filter(x => x.sizes.includes(size))) {
      for (const extra of [{}, binsFor(o)]) {
        const sheets = slips.slipPages(o, Object.assign({ design: d.id, size, storeName: "S" }, extra));
        assert.ok(sheets.length >= 2, d.id + " " + size + ": more than one sheet");
        sheets.forEach((h, i) => assert.ok(h.includes("100-L"), d.id + " " + size + " sheet " + (i + 1) + ": the label"));
        assert.ok(sheets.slice(0, -1).every(h => !h.includes("Packed with Grimoire")), d.id + " " + size + ": the line ends the order");
        const all = sheets.join("");
        for (let i = 0; i < 45; i++) assert.ok(all.includes("Card number " + i + "<") || all.includes("Card number " + i + " "), d.id + " " + size + ": line " + i);
      }
    }
  }
});

test("#578 half sheets: two orders to a Letter sheet and one print job; an odd one out prints with the bottom half blank", () => {
  const half = { design: "classic", size: "half" }, letter = { design: "classic" };
  const e = (id, s) => ({ order: order(id, at(11, 9)), settings: s });
  const jobs = slips.jobsOf([e("A", half), e("B", letter), e("C", half), e("D", half), e("F", { design: "short", size: "label4x6" })]);
  assert.deepEqual(jobs.map(j => j.map(x => x.order.id)), [["A", "C"], ["B"], ["D"], ["F"]]);
  const two = slips.sheetsOf(jobs[0]);
  assert.equal(two.length, 1, "two short orders: one sheet");
  assert.match(two[0], /^<div class="sheet2">[\s\S]*100-A[\s\S]*top:528px[\s\S]*100-C[\s\S]*class="cut2"/);
  const one = slips.sheetsOf(jobs[2]);
  assert.equal(one.length, 1);
  assert.doesNotMatch(one[0], /top:528px/, "nothing on the bottom half");
  assert.equal(slips.sheetsOf(jobs[1])[0].indexOf("sheet2"), -1, "Letter isn't paired");
  // The website's print window: Letter sheets for halves, a 4 x 6 page for the label.
  const doc = slips.printDocument([e("A", half), e("C", half), e("F", { design: "short", size: "label4x6" })]);
  assert.equal(doc.split('<div class="sheet2">').length - 1, 1);
  assert.match(doc, /@page label4x6\{size:4in 6in;margin:0\}/);
  assert.match(doc, /\.pg\.sz-label4x6\{page:label4x6\}/);
});

test("#578 the batch: half sheets go two orders to a job, the odd one at the end; a label job says its size", async () => {
  const settings = { on: true, printer: "Brother", hours: [8], onSince: iso(at(10, 12)), design: "classic", size: "half" };
  const srv = fakeServer([order("a", at(11, 9)), order("b", at(11, 10)), order("c", at(11, 11))]);
  const sizes = [];
  const inner = srv.deps.printer.printSheets;
  srv.deps.printer.printSheets = async (printer, sheets, name, opts) => { sizes.push(opts && opts.size); return inner(printer, sheets, name); };
  const run = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 8) }, srv.deps));
  assert.equal(run.printed, 3);
  assert.deepEqual(srv.printed.map(p => [p.name, p.sheets]), [["Packing slip 100-a + 100-b", 1], ["Packing slip 100-c", 1]]);
  assert.deepEqual(sizes, ["half", "half"]);
  assert.ok(["a", "b", "c"].every(id => srv.cache.orders.find(o => o.id === id).slipPrintedAt), "all three stamped");
  // A failed half job leaves both its orders for the retry.
  const bad = fakeServer([order("a", at(11, 9)), order("b", at(11, 10))], { failAfter: 0 });
  const r2 = await slips.runBatch(Object.assign({ userId: "u1", settings, now: at(13, 8) }, bad.deps));
  assert.deepEqual([r2.printed, r2.left], [0, 2]);
  // A 4 x 6 label: one order a job, the size passed on so the printer picks its 4 x 6 paper.
  const lab = fakeServer([order("a", at(11, 9)), order("b", at(11, 10))]);
  const seen = [];
  lab.deps.printer.printSheets = async (printer, sheets, name, opts) => { seen.push(name + "@" + opts.size); };
  await slips.runBatch(Object.assign({ userId: "u1", settings: Object.assign({}, settings, { size: "label4x6", design: "short" }), now: at(13, 8) }, lab.deps));
  assert.deepEqual(seen, ["Packing slip 100-a@label4x6", "Packing slip 100-b@label4x6"]);
});

test("#578 printMany (desktop): half-sheet orders print two to a job; a failed job fails both", async () => {
  const caches = { me: ["A", "B", "C"].map(id => order(id, at(11, 9))) };
  const jobs = [];
  const { deps, stamped } = manyDeps(caches, {
    ids: ["A", "B", "C"], settingsFor: async () => ({ design: "checklist", size: "half" }),
    print: async job => { jobs.push(job.map(x => x.order.id).join("+")); if (job.length === 1) throw new Error("The printer is offline."); }
  });
  const out = await slips.printMany(deps);
  assert.deepEqual(jobs, ["A+B", "C"]);
  assert.deepEqual(out.printed.map(p => p.id), ["A", "B"]);
  assert.deepEqual(out.failed.map(f => f.id), ["C"]);
  assert.deepEqual(stamped, ["me:A", "me:B"]);
});

/* #600: a short line prints what's in the package, says what isn't, and the
   designs with prices add what wasn't shipped under the totals. */
const crypt = extra => line("Tormod's Crypt", Object.assign({ set: "m21", collector: "241", qty: 3, unitPrice: 0.25 }, extra));
const strip = html => html.replace(/<svg[\s\S]*?<\/svg>/g, "");
function eachSlip(o, opts, fn) {
  for (const d of slips.DESIGNS) for (const size of d.sizes) {
    const html = slips.slipPages(o, Object.assign({ design: d.id, size, storeName: "S" }, opts)).join("");
    fn(strip(html), d, size);
  }
}

test("#600 a ticket short: Qty is what was sent, a note says what wasn't, a refund line on the designs with prices", () => {
  const o = order("s", at(11, 9), { lines: [crypt(), line("Bolt", { qty: 2, unitPrice: 1.5 })], payment: { subtotal: 3.75, shipping: 1, total: 4.75 } });
  const opts = { ticket: "PICK-2026-0326", bins: [[{ name: "A-01", seq: 1, qty: 1 }], [{ name: "B-02", seq: 2, qty: 2 }]], shorts: [2, 0] };
  eachSlip(o, opts, (html, d, size) => {
    const who = d.id + " " + size;
    assert.match(html, /2 of 3 out of stock, not in this package/, who + ": the note");
    assert.equal(html.split("out of stock, not in this package").length - 1, d.id === "halves" ? 2 : 1, who + ": on the short line only (both halves of Half and half)");
    if (d.prices) {
      assert.match(html, /Not shipped \(2 cards\)/, who + ": the refund line");
      assert.match(html, /−\$0\.50/, who + ": short qty x unit price");
      assert.match(html, /\$4\.75/, who + ": what they paid stays");
    } else {
      assert.doesNotMatch(html, PRICE, who + ": still no price");
      assert.doesNotMatch(html, /Not shipped/, who + ": no refund line");
    }
  });
  const win = slips.slipPages(o, Object.assign({ design: "window" }, opts))[0];
  assert.match(win, /<td class="mono">1<\/td><td><b>Tormod&#39;s Crypt<\/b>/, "the window envelope's Qty is the 1 sent");
  assert.match(win, /\$0\.25<\/td>/, "and its line total is the copy sent");
  const cl = slips.slipPages(o, Object.assign({ design: "classic" }, opts))[0];
  assert.match(cl, /3 items on 2 lines/, "the count is what's in the package");
  const bb = slips.slipPages(o, Object.assign({ design: "bybin" }, opts))[0];
  assert.doesNotMatch(bb, /No bin yet/, "the sent copy is on its bin; the short ones aren't looked for");
});

test("#600 a short reported only on Mana Pool shows too; a ticket short and a Mana Pool report on one line never add up", () => {
  const mp = order("m", at(11, 9), { lines: [crypt({ raw: { quantity_reported: 2 } })] });
  for (const id of ["window", "checklist", "receipt"]) {
    const html = slips.slipPages(mp, { design: id }).join("");
    assert.match(html, /2 of 3 out of stock/, id + ": not on a ticket, reported on Mana Pool");
  }
  assert.match(slips.slipPages(order("so", at(11, 9), { lines: [crypt({ raw: { quantity_sold_out: 1 } })] }), { design: "classic" })[0], /1 of 3 out of stock[\s\S]*Not shipped \(1 card\)[\s\S]*−\$0\.25/);
  const both = order("b", at(11, 9), { lines: [crypt({ raw: { quantity_reported: 2, quantity_sold_out: 1 } })] });
  const html = slips.slipPages(both, { design: "window", shorts: [2] })[0];
  assert.match(html, /2 of 3 out of stock/, "the larger, not 2 + 2");
  assert.match(html, /Not shipped \(2 cards\)[\s\S]*−\$0\.50/);
  assert.match(slips.slipPages(both, { design: "window", shorts: [1] })[0], /2 of 3 out of stock/, "Mana Pool's when it's the larger");
  // Never more than the line's quantity.
  assert.match(slips.slipPages(order("x", at(11, 9), { lines: [crypt({ raw: { quantity_reported: 9 } })] }), { design: "window" })[0], /3 of 3 out of stock/);
});

test("#600 a line short by its whole quantity still prints, Qty 0, so the buyer sees why it's missing; no shorts prints as before", () => {
  const o = order("f", at(11, 9), { lines: [crypt(), line("Bolt", { unitPrice: 2 })], payment: { subtotal: 2.75, shipping: 1, total: 3.75 } });
  const opts = { ticket: "T", bins: [[], [{ name: "A-01", seq: 1, qty: 1 }]], shorts: [3, 0] };
  eachSlip(o, opts, (html, d, size) => {
    assert.ok(html.includes("Tormod&#39;s Crypt"), d.id + " " + size + ": the line prints");
    assert.match(html, /3 of 3 out of stock, not in this package/, d.id + " " + size);
    if (d.prices) assert.match(html, /Not shipped \(3 cards\)[\s\S]*−\$0\.75/, d.id + " " + size);
  });
  assert.match(slips.slipPages(o, Object.assign({ design: "window" }, opts))[0], /<td class="mono">0<\/td><td><b>Tormod/);
  const bb = slips.slipPages(o, Object.assign({ design: "bybin" }, opts))[0];
  assert.ok(bb.indexOf("A-01") < bb.indexOf("Out of stock, not in this package") && bb.indexOf("Out of stock, not in this package") < bb.indexOf("Tormod"),
    "Pick by bin: under Out of stock, last, not No bin yet");
  assert.doesNotMatch(bb, /No bin yet/);
  // Nothing short: no note, no refund line.
  eachSlip(order("n", at(11, 9), { lines: [crypt()] }), { shorts: [0] }, (html, d) => {
    assert.doesNotMatch(html, /out of stock|Not shipped/, d.id);
  });
  // Settings' preview and the test slip: the sample's one short line.
  const p = slips.preview({ design: "classic", storeName: "S" });
  assert.match(p.html, /1 of 2 out of stock[\s\S]*Not shipped \(1 card\)[\s\S]*−\$1\.50/);
});
