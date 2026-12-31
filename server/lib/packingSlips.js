"use strict";
/* Packing slips printed by themselves (#567): desktop Grimoire only.

   At each batch time the account picked (Settings -> Integrations, default
   8 am), every Mana Pool order placed since the switch went on that hasn't
   had a slip yet prints one, oldest first, on the PC's printer. The flow is
   drawn in docs/flows/packing-slips.dot.

   - What the slip looks like is slipDesigns.js (#577): each account picks a
     paper size and one of nine designs in Settings, Window envelope (#567)
     unless it chose another, and every print path below uses it. #578:
     Half sheet prints two orders to a job, paired on Letter sheets (jobsOf,
     sheetsOf; an odd one out alone, its bottom half blank); a 4 x 6 label
     prints on the printer's own 4 x 6 paper (slipPrinter.pickPaper).
   - Settings live in the account's prefs (slipPrint), the last batch in
     prefs.slipPrintRun. A batch is due when the most recent batch time is
     later than the last batch's start (or the switch going on): a PC that
     was off at 8 prints the missed batch when Grimoire next starts, and a
     restart never starts a second batch for the same time, because the
     start is written before anything prints. A batch that couldn't print or
     couldn't fetch from Mana Pool first tries again every 30 minutes (the
     bell rings, once a day per problem); one cut off part way (no doneAt)
     carries on at the next start.
   - An order prints by itself once: its slipPrintedAt is stamped on the
     cached order (orders/<user>.json) the moment its print job is handed to
     Windows, so re-fetches, restarts and other devices never reprint it.
     Print slip / Reprint slip on the order prints it again on request.
   - Print packing slips on the pick queue's ticked tickets (#569) prints
     several at once (printMany): straight to the printer on desktop, in the
     browser's print window on the website (printDocument, the same sheets).
   - Printing is slipPrinter.js (headless Edge -> PNG -> .NET, one-sided).
     It's passed in, so the tests never reach a printer.
   - No buyer detail is logged: log lines carry order labels and counts. */

const { orderIsFinal } = require("./integrations");
const designs = require("./slipDesigns");
const { CONDITION_NAMES, FINISH_NAMES, LANG_NAMES, buyerUrl, slipPages, paginate, rowPx } = designs;

const MAX_TIMES = 3;
const RETRY_MS = 30 * 60 * 1000;     // a batch that couldn't print or fetch tries again this much later
const UNFINISHED_MS = 15 * 60 * 1000; // a batch started this long ago and never finished was cut off
const FETCH_BELL_AFTER = 2;           // failed fetches in a row before the bell rings
const MAX_PER_BATCH = 40;            // the rest print on the next tick
const STORE_MAX = 60;
const ADDRESS_LINES = 4;
const DEFAULTS = { on: false, printer: "", hours: [8], storeName: "", returnAddress: "", onSince: null,
  // #577: the paper size, then the design on it, and the "Packed with Grimoire" line (on to start with).
  size: designs.DEFAULT_SIZE, design: designs.DEFAULT_DESIGN, grimoireLine: true };

/* ------------------------------ Settings ------------------------------ */

function cleanHours(v) {
  const list = (Array.isArray(v) ? v : [v]).map(Number).filter(h => Number.isInteger(h) && h >= 0 && h <= 23);
  return [...new Set(list)].sort((a, b) => a - b).slice(0, MAX_TIMES);
}

/* The account's settings, filled in from the defaults. */
function settingsOf(prefs) {
  const s = Object.assign({}, DEFAULTS, (prefs && prefs.slipPrint) || {});
  s.hours = cleanHours(s.hours);
  if (!s.hours.length) s.hours = DEFAULTS.hours.slice();
  // A size or design this copy doesn't know (an older copy, a removed one): the defaults.
  if (!designs.sizeOf(s.size)) s.size = DEFAULTS.size;
  const d = designs.designOf(s.design);
  if (!d || !d.sizes.includes(s.size)) s.design = DEFAULTS.design;
  s.grimoireLine = s.grimoireLine !== false;
  return s;
}

/* A save from Settings: what's kept, checked. Switching on stamps onSince
   (orders placed before it never print by themselves); switching off
   clears it, so switching on again later starts from then. */
function applySettings(cur, body, now, by) {
  const s = settingsOf({ slipPrint: cur });
  const out = Object.assign({}, s);
  if (body.on !== undefined) out.on = body.on === true;
  if (body.printer !== undefined) out.printer = String(body.printer || "").trim().slice(0, 200);
  if (body.hours !== undefined) {
    const h = cleanHours(body.hours);
    if (!h.length) throw Object.assign(new Error("Pick at least one time to print."), { status: 400 });
    out.hours = h;
  }
  if (body.storeName !== undefined) out.storeName = String(body.storeName || "").replace(/\s+/g, " ").trim().slice(0, STORE_MAX);
  if (body.returnAddress !== undefined) {
    out.returnAddress = String(body.returnAddress || "").split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim().slice(0, STORE_MAX))
      .filter(Boolean).slice(0, ADDRESS_LINES).join("\n");
  }
  if (body.size !== undefined) {
    if (!designs.sizeOf(body.size)) throw Object.assign(new Error("Pick a paper size."), { status: 400 });
    out.size = body.size;
  }
  if (body.design !== undefined) {
    const d = designs.designOf(body.design);
    if (!d) throw Object.assign(new Error("Pick a design."), { status: 400 });
    out.design = d.id;
  }
  if (!designs.designOf(out.design).sizes.includes(out.size)) {
    throw Object.assign(new Error(designs.designOf(out.design).name + " doesn't come in that paper size. Pick another design."), { status: 400 });
  }
  if (body.grimoireLine !== undefined) out.grimoireLine = body.grimoireLine !== false;
  if (out.on && !out.printer) throw Object.assign(new Error("Pick a printer first."), { status: 400 });
  if (out.on && !s.on) out.onSince = new Date(now).toISOString();
  if (!out.on) out.onSince = null;
  out.changedBy = by || null;
  out.changedAt = new Date(now).toISOString();
  return out;
}

/* ------------------------------ Schedule ------------------------------ */

/* The most recent batch time at or before `now` (today's, else yesterday's
   last), as a Date. */
function lastSlot(hours, now) {
  const t = new Date(now);
  const hs = cleanHours(hours);
  if (!hs.length) return null;
  const todays = hs.filter(h => h <= t.getHours());
  if (todays.length) return new Date(t.getFullYear(), t.getMonth(), t.getDate(), todays[todays.length - 1]);
  return new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1, hs[hs.length - 1]);
}

/* Is a batch due for this account? run = prefs.slipPrintRun. */
function due(settings, run, now) {
  if (!settings || !settings.on || !settings.printer) return false;
  const slot = lastSlot(settings.hours, now);
  const started = Math.max(Date.parse((run && run.at) || "") || 0, Date.parse(settings.onSince || "") || 0);
  if (slot && started < slot.getTime()) return true;
  if (!run) return false;
  const last = Date.parse(run.at || "") || 0;
  // Started and never finished (Windows shut down, or the app was closed,
  // mid-batch): the rest goes now. What printed is stamped, so it won't again.
  if (!run.doneAt) return now - last >= UNFINISHED_MS;
  // It couldn't print, or couldn't fetch the newest orders from Mana Pool
  // first: try again half an hour later, until it works or the next batch time.
  if (run.error || run.fetchError) return now - last >= RETRY_MS;
  // More than one batch's worth, or a stop before a restart: the rest now.
  return run.left > 0;
}

/* The orders a batch prints: placed since the switch went on, never
   printed, not finished (shipped, cancelled, refunded...), oldest first. */
function toPrint(orders, settings) {
  const since = Date.parse((settings && settings.onSince) || "");
  if (!Number.isFinite(since)) return [];
  return (orders || []).filter(o => o && o.id && !o.slipPrintedAt && !orderIsFinal(o.status) &&
    (Date.parse(o.placedAt || "") || 0) >= since)
    .sort((a, b) => String(a.placedAt).localeCompare(String(b.placedAt)));
}

/* Can this order's slip be printed (it has its lines and an address)? */
function printable(o) {
  return !!o && Array.isArray(o.lines) && o.lines.length > 0 && !!(o.ship && (o.ship.line1 || o.ship.name));
}

/* ------------------------------ The slip ------------------------------ */

/* The paper size settings print on (#578): its id, Letter when unknown. */
const sizeIdOf = s => designs.sizeOf(s && s.size) ? s.size : designs.DEFAULT_SIZE;

/* Orders into print jobs (#578), in the order given: two half-sheet orders
   share a job, their halves two to a Letter sheet one above the other; an
   order at any other size is a job of its own. An odd half-sheet order out
   is a job alone, its last sheet's lower half blank. entries: [{ order,
   settings, ... }]; answers [[entry, entry?], ...]. */
function jobsOf(entries) {
  const jobs = [];
  let half = null;
  for (const e of entries || []) {
    if (sizeIdOf(e.settings) !== "half") { jobs.push([e]); continue; }
    if (half) { half.push(e); half = null; } else { half = [e]; jobs.push(half); }
  }
  return jobs;
}

/* One job's sheets as HTML: each order's sheets in turn; half sheets paired
   onto Letter sheets. */
function sheetsOf(job) {
  const pages = job.flatMap(e => slipPages(e.order, e.settings));
  return sizeIdOf(job[0] && job[0].settings) === "half" ? designs.pairHalves(pages) : pages;
}

/* A whole HTML document holding one sheet (what headless Edge photographs).
   opts: { fontDir, designs: [design ids], size }. */
function pageDocument(sheetHtml, opts) {
  opts = opts || {};
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Packing slip</title><style>' +
    designs.fontCss(opts.fontDir) + designs.slipCss(opts.designs || [opts.design], opts.size) + "</style></head><body>" + sheetHtml + "</body></html>";
}

/* Several orders' slips as one document for the browser's print window
   (#569, the website): every sheet of every order, each on its own page,
   from the same jobs, slipPages() and CSS the PC's printer gets, so the two
   can't drift. entries: [{ order, settings }] (the store name, return
   address, size, design and the rest each prints with). A Letter or half
   sheet goes on a Letter page, a 4x6 label on a 4x6 page (a named @page, so
   one document can hold both). A sheet is a pixel short on paper so a
   rounding browser never spills a blank page between slips. */
function printDocument(entries, opts) {
  const sheets = jobsOf(entries).flatMap(sheetsOf);
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Packing slips</title><style>' +
    designs.fontCss(null, (opts && opts.fontUrl) || "/fonts/") + designs.slipCss((entries || []).map(e => e.settings && e.settings.design)) +
    "body>*{break-after:page;page-break-after:always}body>:last-child{break-after:auto;page-break-after:auto}" +
    "@media print{body>.pg,body>.sheet2{height:1055px}body>.pg.sz-label4x6{height:575px}}" +
    "@media screen{html,body{background:#ccc}body>*{margin:16px auto}}" +
    "</style></head><body>" + sheets.join("") + "</body></html>";
}

/* Settings' preview (#577): the first sheet of the sample order in a size
   and design (a half sheet on its own), with the styles it needs, for the
   page to draw in a box of its own. Fonts are the page's own. */
function preview(settings) {
  const s = Object.assign({}, settings, sampleExtras());
  const z = designs.sizeOf(sizeIdOf(s));
  return { css: designs.slipCss([s.design]), html: slipPages(sampleOrder(), s)[0], size: z.id, width: z.width, height: z.height };
}


/* The test slip: a made-up order, never a real buyer. Mana Pool's own
   sample order id, so the QR code opens a real (sample) page. */
function sampleOrder(now) {
  return {
    id: "00000000-0000-4000-8000-000000000001", label: "000000-0000000", placedAt: new Date(now || Date.now()).toISOString(),
    shippingMethod: "ground_advantage",
    ship: { name: "Test Slip", line1: "123 Sample Street", city: "Anytown", state: "OH", postal: "45000", country: "US" },
    payment: { subtotal: 7.25, shipping: 1.5, total: 8.75 },
    lines: [
      { kind: "card", name: "Lightning Bolt", set: "m11", collector: "149", condition: "NM", finish: "nonfoil", lang: "en", qty: 2, unitPrice: 1.5 },
      { kind: "card", name: "Counterspell", set: "mh2", collector: "267", condition: "LP", finish: "foil", lang: "en", qty: 1, unitPrice: 2.75 },
      { kind: "card", name: "Llanowar Elves", set: "dom", collector: "168", condition: "MP", finish: "nonfoil", lang: "ja", qty: 1, unitPrice: 1.5 }
    ]
  };
}

/* The sample order's own made-up pick ticket, so the test slip and Settings'
   preview show what a design does with bins, and with a line the ticket
   was short (#600: one of the two Lightning Bolts). Real slips only ever
   show an order's real ticket (slipBins.js). */
function sampleExtras() {
  return { ticket: "PICK-0000-0000", bins: [[{ name: "A-01", seq: 1, qty: 2 }], [{ name: "A-02", seq: 2, qty: 1 }], [{ name: "B-01", seq: 3, qty: 1 }]],
    shorts: [1, 0, 0] };
}

/* ------------------------------ Running ------------------------------ */

let busy = false;
let stopping = false;
let current = null;   // the batch running now, a promise

/* Print one job (jobsOf: one order, or two on half sheets) through
   printer.printSheets() as one print job, on the first order's printer and
   at its paper size. Throws with a plain message when it couldn't. */
async function printJob(job, printer, opts) {
  const size = sizeIdOf(job[0].settings);
  const sheets = sheetsOf(job).map(h => pageDocument(h, Object.assign({}, opts, { designs: job.map(e => e.settings.design), size })));
  await printer.printSheets(job[0].settings.printer, sheets, "Packing slip " + job.map(e => e.order.label || e.order.id).join(" + "), { size });
  return sheets.length;
}
/* Print one order on its own (the test slip, Print slip on an order). */
function printOrder(order, settings, printer, opts) {
  return printJob([{ order, settings }], printer, opts);
}

/* Slips for orders picked by hand (#569: the tickets ticked on Order
   Fulfillment's pick queue), in the order given. deps: { ids, find(id) ->
   { holderId, order } | null (the orders cache that has it), settingsFor(
   holderId), detail(holderId, id) -> the order fresh from Mana Pool,
   cancelled(status), print(job) (desktop: one print job to the printer,
   job being jobsOf's [{ order, settings }, ...]; left out: the slips are
   gathered for the browser's print window), stamp(
   holderId, id, at) -> the order's stamps, slipInfo() -> (order -> what
   the server looked up for it: bins, ticket, setName, site; #577) }. One
   order failing never stops the rest. Resolves { printed: [{ id, label, ...stamps }], skipped: [{ id,
   label, why: "notFetched" | "cancelled" }], failed: [{ id, label, error }],
   entries: [{ order, settings }] for printDocument() }. */
async function printMany(deps) {
  const out = { printed: [], skipped: [], failed: [], entries: [] };
  const ready = [];
  let infoFor = null;
  for (const id of deps.ids) {
    const hit = await deps.find(id);
    if (!hit) { out.skipped.push({ id, label: "", why: "notFetched" }); continue; }
    let order = hit.order;
    const label = String(order.label || "");
    if (deps.cancelled(order.status)) { out.skipped.push({ id, label, why: "cancelled" }); continue; }
    if (!printable(order)) {
      try { order = await deps.detail(hit.holderId, id); }
      catch (e) { out.failed.push({ id, label, error: "Couldn't get its items and address from Mana Pool (" + e.message + ")." }); continue; }
      if (order && deps.cancelled(order.status)) { out.skipped.push({ id, label, why: "cancelled" }); continue; }
      if (!printable(order)) { out.failed.push({ id, label, error: "Mana Pool sent no items or address for it, so there's nothing to print." }); continue; }
    }
    if (!infoFor && deps.slipInfo) infoFor = await deps.slipInfo();
    const settings = Object.assign({}, await deps.settingsFor(hit.holderId), infoFor ? infoFor(order) : {});
    ready.push({ id, label: String(order.label || label), holderId: hit.holderId, order, settings });
  }
  // #578: printed in jobs, so two half-sheet orders share a sheet. A job
  // that fails fails each of its orders; the rest carry on.
  for (const job of jobsOf(ready)) {
    if (deps.print) {
      try { await deps.print(job); }
      catch (e) { for (const r of job) out.failed.push({ id: r.id, label: r.label, error: e.message }); continue; }
    } else {
      for (const r of job) out.entries.push({ order: r.order, settings: r.settings });
    }
    for (const r of job) {
      const stamps = await deps.stamp(r.holderId, r.id, new Date().toISOString());
      out.printed.push(Object.assign({ id: r.id, label: r.label }, stamps));
    }
  }
  return out;
}

/* One account's batch. deps: { userId, settings, printer, refresh(userId)
   -> orders (fresh from Mana Pool, may throw), cached(userId) -> orders,
   detail(userId, id) -> order, stamp(userId, id, fields), saveRun(userId,
   run), notifyFailed(userId, text, what), log, now, prevRun (the last
   batch's run, for counting failed fetches in a row), slipInfo(userId) ->
   (order -> its bins, ticket, set names, site; #577) }. The run is saved
   unfinished (no doneAt) before anything prints. */
async function runBatch(deps) {
  const now = deps.now || Date.now();
  const s = deps.settings;
  const prev = deps.prevRun || null;
  const run = { at: new Date(now).toISOString(), printed: 0, left: 0, skipped: [], error: null, fetchError: null, fetchFails: 0 };
  await deps.saveRun(deps.userId, run);
  let orders;
  try { orders = await deps.refresh(deps.userId); }
  catch (e) {
    run.fetchError = e.message;
    run.fetchFails = (prev && prev.fetchError ? Number(prev.fetchFails) || 1 : 0) + 1;
    deps.log("couldn't fetch new orders first (" + e.message + "), printing from what's already here");
    orders = await deps.cached(deps.userId);
  }
  const todo = toPrint(orders, s);
  let infoFor = null;
  if (todo.length && deps.slipInfo) {
    try { infoFor = await deps.slipInfo(deps.userId); }
    catch (e) { deps.log("couldn't look up pick tickets for the slips (" + e.message + "), printing without bins"); }
  }
  let handled = 0;   // printed, or passed over for a reason a retry won't fix
  // #578: orders print in jobs (jobsOf): on half sheets two to a job, so a
  // job waits for its second order; the odd one out prints alone at the end.
  let job = [];
  const flush = async () => {
    const list = job;
    job = [];
    try {
      await printJob(list.map(j => ({ order: j.order, settings: Object.assign({}, s, infoFor ? infoFor(j.order) : {}) })), deps.printer, deps.render);
    } catch (e) {
      run.error = e.message;
      return false;
    }
    for (const j of list) {
      await deps.stamp(deps.userId, j.id, { slipPrintedAt: new Date().toISOString(), slipPrintedBy: "batch" });
      run.printed++;
      handled++;
    }
    return true;
  };
  const perJob = sizeIdOf(s) === "half" ? 2 : 1;
  for (const o of todo.slice(0, MAX_PER_BATCH)) {
    if (stopping) break;
    let order = o;
    if (!printable(order)) {
      try { order = await deps.detail(deps.userId, o.id); } catch (e) { order = null; }
      if (!printable(order)) { run.skipped.push(o.label || o.id); handled++; continue; }
      if (orderIsFinal(order.status)) { handled++; continue; }
    }
    job.push({ id: o.id, order });
    if (job.length >= perJob && !(await flush())) break;
  }
  if (job.length && !stopping && !run.error) await flush();
  run.left = Math.max(0, todo.length - handled);
  run.doneAt = new Date().toISOString();
  await deps.saveRun(deps.userId, run);
  deps.log("batch: " + run.printed + " slip(s) printed" + (run.skipped.length ? ", " + run.skipped.length + " without their items from Mana Pool (" + run.skipped.join(", ") + ")" : "") +
    (run.left ? ", " + run.left + " still to print" : "") + (run.error ? " - " + run.error : ""));
  // The bell: one notice a day for each problem (the caller keys it on the
  // day), not one per retry. A failed fetch rings once it has failed twice
  // in a row, since a network that's slow to come up fixes itself.
  if (run.error && deps.notifyFailed) {
    await deps.notifyFailed(deps.userId, "Packing slips didn't print: " + run.error + " " + run.left + " order" + (run.left === 1 ? "" : "s") +
      " will print when it works again.", "print").catch(() => {});
  }
  if (run.fetchError && run.fetchFails >= FETCH_BELL_AFTER && deps.notifyFailed) {
    await deps.notifyFailed(deps.userId, "Packing slips: Grimoire couldn't get your newest orders from Mana Pool (" + run.fetchError +
      ") Orders it already had were printed; it tries again every half hour.", "fetch").catch(() => {});
  }
  return run;
}

/* Every account with the switch on whose batch is due, one at a time.
   Started from each job tick, not waited for; never two at once. deps:
   { accounts() -> [{ id, prefs }], ...runBatch's deps but userId/settings }. */
function runDue(deps) {
  if (busy || stopping) return Promise.resolve(null);
  busy = true;
  current = (async () => {
    const out = [];
    for (const a of await deps.accounts()) {
      if (stopping) break;
      const s = settingsOf(a.prefs);
      if (!due(s, a.prefs && a.prefs.slipPrintRun, deps.now || Date.now())) continue;
      try { out.push(await runBatch(Object.assign({}, deps, { userId: a.id, settings: s, prevRun: (a.prefs && a.prefs.slipPrintRun) || null }))); }
      catch (e) { deps.log("batch failed: " + e.message); }
    }
    return out;
  })().finally(() => { busy = false; current = null; });
  return current;
}

/* Before a restart: no new slip starts, and the one printing now finishes
   (and is stamped) first, so it can't print twice. Bounded. */
async function stop(ms) {
  stopping = true;
  if (!current) return;
  await Promise.race([current.catch(() => {}), new Promise(r => setTimeout(r, ms || 60000).unref())]);
}

function _reset() { busy = false; stopping = false; current = null; }

module.exports = {
  DEFAULTS, MAX_TIMES, RETRY_MS, UNFINISHED_MS, FETCH_BELL_AFTER, MAX_PER_BATCH, CONDITION_NAMES, FINISH_NAMES, LANG_NAMES,
  settingsOf, applySettings, lastSlot, due, toPrint, printable, buyerUrl, SIZES: designs.SIZES, DESIGNS: designs.DESIGNS,
  paginate, rowPx, slipPages, pageDocument, printDocument, preview, sampleOrder, sampleExtras, jobsOf, sheetsOf, printJob, printOrder, printMany, runBatch, runDue, stop,
  busy: () => busy, _reset
};
