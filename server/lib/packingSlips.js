"use strict";
/* Packing slips printed by themselves (#567): desktop Grimoire only.

   At each batch time the account picked (Settings -> Integrations, default
   8 am), every Mana Pool order placed since the switch went on that hasn't
   had a slip yet prints one, oldest first, on the PC's printer. The flow is
   drawn in docs/flows/packing-slips.dot.

   - The slip is "design 3, window envelope" with a QR code (the owner's
     pick): one US Letter sheet folded in thirds for a #10 window envelope.
     The buyer's address sits at left 0.95 in, top 2.15 in, at most 4 in
     wide, so the window shows it whether the sheet rides high or low; nothing
     else goes left of 5.625 in between 2.0 and 3.3 in. A long order carries
     on to more sheets; the first sheet's top third never moves.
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

const path = require("path");
const { pathToFileURL } = require("url");
const qrcode = require("../../public/js/vendor/qrcode.js");
const { orderIsFinal } = require("./integrations");

/* The same words as core.js (test/packingSlips.test.js checks they match). */
const CONDITION_NAMES = { NM: "Near Mint", LP: "Lightly Played", MP: "Moderately Played", HP: "Heavily Played", DMG: "Damaged" };
const FINISH_NAMES = { nonfoil: "Non-foil", foil: "Foil", etched: "Etched foil" };
const LANG_NAMES = {
  en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese",
  ja: "Japanese", ko: "Korean", ru: "Russian", zhs: "Chinese (S)", zht: "Chinese (T)",
  he: "Hebrew", la: "Latin", grc: "Ancient Greek", ar: "Arabic", sa: "Sanskrit", ph: "Phyrexian",
  dw: "Dwarvish"
};

const MAX_TIMES = 3;
const RETRY_MS = 30 * 60 * 1000;     // a batch that couldn't print or fetch tries again this much later
const UNFINISHED_MS = 15 * 60 * 1000; // a batch started this long ago and never finished was cut off
const FETCH_BELL_AFTER = 2;           // failed fetches in a row before the bell rings
const MAX_PER_BATCH = 40;            // the rest print on the next tick
const STORE_MAX = 60;
const ADDRESS_LINES = 4;
const DEFAULTS = { on: false, printer: "", hours: [8], storeName: "", returnAddress: "", onSince: null };

/* The buyer's view of this seller's part of their purchase. The seller
   order id (GET /seller/orders/{id}) is Mana Pool's order_seller_details_id
   (its API's /orders/resolve names both "the seller order"). */
const buyerUrl = id => "https://manapool.com/settings/orders/suborder/" + encodeURIComponent(String(id || ""));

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

const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = n => n == null || n === "" || isNaN(n) ? "—" : "$" + Number(n).toFixed(2);
const isSealed = l => l.kind === "sealed";
const setOf = l => String((isSealed(l) ? l.setCode || l.set : l.set) || "").toUpperCase();
const condOf = l => isSealed(l) ? "Sealed" : CONDITION_NAMES[l.condition] || l.condition || "—";
const extrasOf = l => isSealed(l) ? [] : [
  l.finish && l.finish !== "nonfoil" ? FINISH_NAMES[l.finish] || l.finish : "",
  l.lang && l.lang !== "en" ? LANG_NAMES[l.lang] || l.lang : ""
].filter(Boolean);

function qrSvg(text, px) {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += "M" + c + " " + r + "h1v1h-1z";
  return '<svg viewBox="-2 -2 ' + (n + 4) + " " + (n + 4) + '" width="' + px + '" height="' + px +
    '" shape-rendering="crispEdges"><path d="' + d + '" fill="#000"></path></svg>';
}

const FONT_FACES = [["IBM Plex Sans", 400, "plex-sans-400"], ["IBM Plex Sans", 600, "plex-sans-600"],
  ["IBM Plex Sans", 700, "plex-sans-700"], ["IBM Plex Mono", 400, "plex-mono-400"], ["IBM Plex Mono", 500, "plex-mono-500"]];
// fontUrl: a web address for the fonts (the website's print window, #569);
// otherwise the files on disk, for headless Edge.
function fontCss(fontDir, fontUrl) {
  const base = fontUrl ? String(fontUrl).replace(/\/?$/, "/")
    : pathToFileURL(fontDir || path.join(__dirname, "..", "..", "public", "fonts")).href.replace(/\/?$/, "/");
  return FONT_FACES.map(([f, w, file]) => "@font-face{font-family:'" + f + "';font-weight:" + w + ";src:url('" + base + file + ".woff2') format('woff2')}").join("");
}

/* 96 px = 1 in. Fold ticks at 3.667 in and 7.333 in. */
const CSS = "@page{size:letter;margin:0}html,body{margin:0;background:#fff}" +
  ".pg{box-sizing:border-box;width:816px;height:1056px;position:relative;overflow:hidden;font-family:'IBM Plex Sans',Arial,sans-serif;color:#000;background:#fff;font-size:14px;line-height:1.4}" +
  ".pg *{box-sizing:border-box}.mono{font-family:'IBM Plex Mono',Consolas,monospace}.r{text-align:right}.mut{color:#444}" +
  ".tick{position:absolute;width:28px;border-top:1px solid #666}" +
  ".ret{position:absolute;left:60px;top:44px;font-size:13px;line-height:1.35;max-width:380px}.ret b{font-size:17px;font-weight:700}" +
  ".doc{position:absolute;right:60px;top:44px;text-align:right}.doc .k{font-size:13px;font-weight:600}.doc .ord{font-size:24px;font-weight:600;white-space:nowrap}" +
  // The window block: left 0.95 in, top 2.15 in, at most 4 in wide.
  ".to{position:absolute;left:91px;top:206px;width:384px;font:500 16px/1.35 'IBM Plex Mono',Consolas,monospace;overflow-wrap:anywhere}" +
  // Right of x=540 so no shift of the sheet in the envelope shows it through the window.
  ".meta{position:absolute;right:60px;top:190px;width:216px;display:flex;gap:12px;align-items:flex-start;font-size:12px;line-height:1.4;text-align:right}" +
  ".meta>div{flex:1}.meta svg{flex:none;display:block}.meta b{color:#000}" +
  ".low{position:absolute;left:60px;right:60px;bottom:48px;display:flex;flex-direction:column;gap:14px}" +
  "h2{font-size:17px;font-weight:600;margin:0}" +
  ".t{width:100%;border-collapse:separate;border-spacing:0}.t th{font-weight:600;text-align:left;font-size:12px;color:#333;border-bottom:2px solid #000;padding:5px 6px}" +
  ".t td{vertical-align:top;border-bottom:1px solid #999;padding:7px 6px}.t td.mono,.t tfoot td{white-space:nowrap}" +
  ".t tfoot td{border-bottom:0;padding:3px 6px}.t tfoot tr:first-child td{padding-top:10px}.t tfoot .tot td{font-weight:700}" +
  ".thanks{margin-top:auto;border-top:1px solid #000;padding-top:12px;font-size:13px}.more{margin-top:auto;font-size:13px;text-align:right}";

/* Page room for the table body, in px (worked out from the CSS above, with
   some slack): the first sheet's lower two thirds (top 388px), and a
   following sheet below its short header (top 150px); each with or without
   the totals and thank-you that end the order. */
const ROOM = { first: { top: 388, end: 370, more: 490 }, next: { top: 150, end: 650, more: 760 } };
const ROW_PX = 35;
const LINE_PX = 20;
const ITEM_CHARS = 36;   // roughly what fits on one line of the Item column
/* A row's height: one line, plus one for each further line its item text
   wraps to (the longest condition, Moderately Played, fits on one). */
function rowPx(l) {
  const text = String(l.name || "") + (extrasOf(l).length ? " · " + extrasOf(l).join(" · ") : "");
  const lines = Math.max(Math.ceil(text.length / ITEM_CHARS), 1);
  return ROW_PX + LINE_PX * (lines - 1);
}

/* Lines into sheets: [[line...], ...]. The last sheet has room for the
   totals; every sheet has at least one line. */
function paginate(lines) {
  const heights = lines.map(rowPx);
  const pages = [];
  let i = 0;
  while (i < lines.length || !pages.length) {
    const room = pages.length ? ROOM.next : ROOM.first;
    const rest = heights.slice(i).reduce((a, b) => a + b, 0);
    if (rest <= room.end) { pages.push(lines.slice(i)); break; }
    let used = 0;
    let j = i;
    while (j < lines.length && (j === i || used + heights[j] <= room.more)) used += heights[j++];
    // Everything left fits without the totals but not with them: leave the
    // last line for the next sheet, so the totals never sit alone.
    if (j >= lines.length && j - i > 1) j--;
    pages.push(lines.slice(i, j));
    i = j;
  }
  return pages;
}

function shipLines(s) {
  s = s || {};
  return [s.name, s.company, [s.line1, s.line2].filter(Boolean).join(" "), [s.city, s.state, s.postal].filter(Boolean).join(" "),
    s.country && String(s.country).toUpperCase() !== "US" ? s.country : ""].filter(Boolean).map(x => String(x).toUpperCase());
}

/* One order's slip: the HTML of each sheet (816 x 1056 px). opts:
   { storeName, returnAddress }. */
function slipPages(o, opts) {
  opts = opts || {};
  const store = String(opts.storeName || "").trim() || "Your Mana Pool seller";
  const ret = String(opts.returnAddress || "").split("\n").map(x => x.trim()).filter(Boolean);
  const label = String(o.label || o.id || "");
  const lines = [...(o.lines || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const placedMs = Date.parse(o.placedAt || "");
  const placed = Number.isFinite(placedMs) ? new Date(placedMs).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "";
  const pay = o.payment || {};
  const sheets = paginate(lines);
  const n = sheets.length;
  const tick = (top, side) => '<div class="tick" style="top:' + top + "px;" + side + ':0"></div>';
  const ticks = tick(352, "left") + tick(352, "right") + tick(704, "left") + tick(704, "right");
  const head = '<thead><tr><th style="width:8%">Qty</th><th style="width:50%">Item</th><th style="width:12%">Set · #</th>' +
    '<th style="width:20%">Condition</th><th class="r" style="width:10%">Price</th></tr></thead>';
  const row = l => '<tr><td class="mono">' + esc(l.qty) + "</td><td><b>" + esc(l.name) + "</b>" +
    (extrasOf(l).length ? ' <span class="mut">· ' + esc(extrasOf(l).join(" · ")) + "</span>" : "") + "</td>" +
    '<td class="mono">' + esc(setOf(l)) + (!isSealed(l) && l.collector ? " " + esc(l.collector) : "") + "</td><td>" + esc(condOf(l)) + "</td>" +
    '<td class="mono r">' + money(l.unitPrice == null || l.unitPrice === "" ? null : Number(l.unitPrice) * (Number(l.qty) || 0)) + "</td></tr>";
  const foot = "<tfoot>" + [["Subtotal", pay.subtotal], ["Shipping", pay.shipping], ["Total paid", pay.total != null ? pay.total : o.total]]
    .map(([k, v], i) => '<tr class="' + (i === 2 ? "tot" : "") + '"><td></td><td></td><td></td><td class="r">' + k + '</td><td class="mono r">' + money(v) + "</td></tr>").join("") + "</tfoot>";
  const pageNo = i => n > 1 ? '<div class="mut">Page ' + (i + 1) + " of " + n + "</div>" : "";
  return sheets.map((rows, i) => {
    const last = i === n - 1;
    const end = last
      ? '<div class="thanks"><b>Thanks for buying from ' + esc(store) + ".</b> Anything not right? Message us through Mana Pool, order " +
        esc(label) + ", and we'll fix it.</div>"
      : '<div class="more">Continued on the next page.</div>';
    const table = '<table class="t">' + head + "<tbody>" + rows.map(row).join("") + "</tbody>" + (last ? foot : "") + "</table>";
    if (i === 0) {
      return '<div class="pg">' + ticks +
        '<div class="ret"><b>' + esc(store) + "</b>" + ret.map(x => "<br>" + esc(x)).join("") + "</div>" +
        '<div class="doc"><div class="k">Packing slip</div><div class="ord mono">#' + esc(label) + "</div>" +
        (placed ? '<div class="mut">Placed ' + esc(placed) + "</div>" : "") + pageNo(i) + "</div>" +
        '<div class="to">' + shipLines(o.ship).map(esc).join("<br>") + "</div>" +
        '<div class="meta"><div class="mut"><b>Your order on Mana Pool</b><br>Scan to track it or message us<br>Order <span style="white-space:nowrap">' +
        esc(label) + "</span></div>" + qrSvg(buyerUrl(o.id), 104) + "</div>" +
        '<div class="low" style="top:' + ROOM.first.top + 'px"><h2>In this envelope</h2>' + table + end + "</div></div>";
    }
    return '<div class="pg">' + ticks +
      '<div class="ret"><b>' + esc(store) + "</b></div>" +
      '<div class="doc"><div class="k">Packing slip, continued</div><div class="ord mono">#' + esc(label) + "</div>" + pageNo(i) + "</div>" +
      '<div class="low" style="top:' + ROOM.next.top + 'px">' + table + end + "</div></div>";
  });
}

/* A whole HTML document holding one sheet (what headless Edge photographs). */
function pageDocument(sheetHtml, opts) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Packing slip</title><style>' +
    fontCss(opts && opts.fontDir) + CSS + "</style></head><body>" + sheetHtml + "</body></html>";
}

/* Several orders' slips as one document for the browser's print window
   (#569, the website): every sheet of every order, each on its own Letter
   page, from the same slipPages() and CSS the PC's printer gets, so the two
   can't drift. entries: [{ order, settings }] (the store name and return
   address each prints with). The sheet is a pixel under 11 in on paper so a
   rounding browser never spills a blank page between slips. */
function printDocument(entries, opts) {
  const sheets = [];
  for (const e of entries || []) sheets.push(...slipPages(e.order, e.settings));
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Packing slips</title><style>' +
    fontCss(null, (opts && opts.fontUrl) || "/fonts/") + CSS +
    ".pg{break-after:page;page-break-after:always}.pg:last-child{break-after:auto;page-break-after:auto}" +
    "@media print{.pg{height:1055px}}@media screen{html,body{background:#ccc}.pg{margin:16px auto}}" +
    "</style></head><body>" + sheets.join("") + "</body></html>";
}

/* The test slip: a made-up order, never a real buyer. Mana Pool's own
   sample order id, so the QR code opens a real (sample) page. */
function sampleOrder(now) {
  return {
    id: "00000000-0000-4000-8000-000000000001", label: "000000-0000000", placedAt: new Date(now || Date.now()).toISOString(),
    ship: { name: "Test Slip", line1: "123 Sample Street", city: "Anytown", state: "OH", postal: "45000", country: "US" },
    payment: { subtotal: 7.25, shipping: 1.5, total: 8.75 },
    lines: [
      { kind: "card", name: "Lightning Bolt", set: "m11", collector: "149", condition: "NM", finish: "nonfoil", lang: "en", qty: 2, unitPrice: 1.5 },
      { kind: "card", name: "Counterspell", set: "mh2", collector: "267", condition: "LP", finish: "foil", lang: "en", qty: 1, unitPrice: 2.75 },
      { kind: "card", name: "Llanowar Elves", set: "dom", collector: "168", condition: "MP", finish: "nonfoil", lang: "ja", qty: 1, unitPrice: 1.5 }
    ]
  };
}

/* ------------------------------ Running ------------------------------ */

let busy = false;
let stopping = false;
let current = null;   // the batch running now, a promise

/* Print one order: its sheets through printer.printSheets(). Throws with a
   plain message when it couldn't. */
async function printOrder(order, settings, printer, opts) {
  const sheets = slipPages(order, settings).map(h => pageDocument(h, opts));
  await printer.printSheets(settings.printer, sheets, "Packing slip " + (order.label || order.id));
  return sheets.length;
}

/* Slips for orders picked by hand (#569: the tickets ticked on Order
   Fulfillment's pick queue), in the order given. deps: { ids, find(id) ->
   { holderId, order } | null (the orders cache that has it), settingsFor(
   holderId), detail(holderId, id) -> the order fresh from Mana Pool,
   cancelled(status), print(order, settings) (desktop: to the printer; left
   out: the slips are gathered for the browser's print window), stamp(
   holderId, id, at) -> the order's stamps }. One order failing never stops
   the rest. Resolves { printed: [{ id, label, ...stamps }], skipped: [{ id,
   label, why: "notFetched" | "cancelled" }], failed: [{ id, label, error }],
   entries: [{ order, settings }] for printDocument() }. */
async function printMany(deps) {
  const out = { printed: [], skipped: [], failed: [], entries: [] };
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
    const settings = await deps.settingsFor(hit.holderId);
    if (deps.print) {
      try { await deps.print(order, settings); }
      catch (e) { out.failed.push({ id, label, error: e.message }); continue; }
    } else {
      out.entries.push({ order, settings });
    }
    const stamps = await deps.stamp(hit.holderId, id, new Date().toISOString());
    out.printed.push(Object.assign({ id, label: String(order.label || label) }, stamps));
  }
  return out;
}

/* One account's batch. deps: { userId, settings, printer, refresh(userId)
   -> orders (fresh from Mana Pool, may throw), cached(userId) -> orders,
   detail(userId, id) -> order, stamp(userId, id, fields), saveRun(userId,
   run), notifyFailed(userId, text, what), log, now, prevRun (the last
   batch's run, for counting failed fetches in a row) }. The run is saved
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
  let handled = 0;   // printed, or passed over for a reason a retry won't fix
  for (const o of todo.slice(0, MAX_PER_BATCH)) {
    if (stopping) break;
    let order = o;
    if (!printable(order)) {
      try { order = await deps.detail(deps.userId, o.id); } catch (e) { order = null; }
      if (!printable(order)) { run.skipped.push(o.label || o.id); handled++; continue; }
      if (orderIsFinal(order.status)) { handled++; continue; }
    }
    try {
      await printOrder(order, s, deps.printer, deps.render);
    } catch (e) {
      run.error = e.message;
      break;
    }
    await deps.stamp(deps.userId, o.id, { slipPrintedAt: new Date().toISOString(), slipPrintedBy: "batch" });
    run.printed++;
    handled++;
  }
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
  settingsOf, applySettings, lastSlot, due, toPrint, printable, buyerUrl,
  paginate, rowPx, slipPages, pageDocument, printDocument, sampleOrder, printOrder, printMany, runBatch, runDue, stop,
  busy: () => busy, _reset
};
