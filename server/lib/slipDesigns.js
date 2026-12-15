"use strict";
/* What a packing slip looks like (#567, #577). packingSlips.js decides when
   and where one prints; this file draws it.

   Each account picks a paper size, then a design, once in Settings (prefs
   slipPrint.size / .design / .grimoireLine), and every slip it prints uses
   them: the batch, Print slip on an order, Print packing slips on the Orders
   tab (desktop printer or the website's print window). SIZES lists the
   paper sizes, DESIGNS the designs; a design names the sizes it draws.
   Letter is the only size for now (#578 adds half sheet and 4x6 label).

   Every design takes the same input, slipPages(order, opts), and answers the
   HTML of each sheet. opts: the account's settings (storeName,
   returnAddress, design, grimoireLine) plus what the server looked up for
   this order:
     - bins: per order line (same index as order.lines), the bins its copies
       are picked from, [{ name, seq, qty }], from the order's pick ticket
       (slipBins.js). Left out: the order isn't on a ticket yet, so a design
       that shows bins shows none. Never invented.
     - ticket: that pick ticket's number.
     - setName(code): a set's full name from the card index (Mana Pool leaves
       setName empty on order lines); the code when it isn't known.
     - site: the hosted website's address for the "Packed with Grimoire" line.
   A long order carries on to more sheets in every design, each repeating the
   order label; the first sheet's top part never moves. Designs without
   prices (Packer's checklist, Pick by bin, Sorted by set, Short thank-you)
   never show a price, total or cost.

   Window envelope (the default, #567): one US Letter sheet folded in thirds
   for a #10 window envelope. The buyer's address sits at left 0.95 in, top
   2.15 in, at most 4 in wide, so the window shows it whether the sheet rides
   high or low; nothing else goes left of 5.625 in between 2.0 and 3.3 in. */

const path = require("path");
const { pathToFileURL } = require("url");
const qrcode = require("../../public/js/vendor/qrcode.js");

/* The same words as core.js (test/packingSlips.test.js checks they match). */
const CONDITION_NAMES = { NM: "Near Mint", LP: "Lightly Played", MP: "Moderately Played", HP: "Heavily Played", DMG: "Damaged" };
const FINISH_NAMES = { nonfoil: "Non-foil", foil: "Foil", etched: "Etched foil" };
const LANG_NAMES = {
  en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese",
  ja: "Japanese", ko: "Korean", ru: "Russian", zhs: "Chinese (S)", zht: "Chinese (T)",
  he: "Hebrew", la: "Latin", grc: "Ancient Greek", ar: "Arabic", sa: "Sanskrit", ph: "Phyrexian",
  dw: "Dwarvish"
};
/* Mana Pool's minimum shipping method (integrations.normalizeOrder). */
const METHOD_NAMES = { ground_advantage: "USPS Ground Advantage", first_class: "USPS First Class" };
/* Thank-you note's "How we grade": only the conditions on the order. */
const GRADE_WORDS = {
  NM: "Looks fresh from the pack. At most a tiny nick on an edge.",
  LP: "Light edge or corner wear, small scuffs. No creases.",
  MP: "Clear wear, scuffing or a light crease. Fine in a sleeve.",
  HP: "Heavy wear: whitening, creases or marks, but whole.",
  DMG: "A tear, water damage or a hard crease. Priced for it."
};
/* The hosted website, when the server didn't say (tests). */
const DEFAULT_SITE = "grimoire-tracker.com";

/* The buyer's view of this seller's part of their purchase. The seller
   order id (GET /seller/orders/{id}) is Mana Pool's order_seller_details_id
   (its API's /orders/resolve names both "the seller order"). */
const buyerUrl = id => "https://manapool.com/settings/orders/suborder/" + encodeURIComponent(String(id || ""));
/* The seller's own page for the order: the QR on designs the packer keeps. */
const sellerUrl = id => "https://manapool.com/seller/orders/" + encodeURIComponent(String(id || ""));

/* ------------------------------ Helpers ------------------------------ */

const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = n => n == null || n === "" || isNaN(n) ? "—" : "$" + Number(n).toFixed(2);
const lineTotal = l => l.unitPrice == null || l.unitPrice === "" ? null : Number(l.unitPrice) * (Number(l.qty) || 0);
const isSealed = l => l.kind === "sealed";
const setOf = l => String((isSealed(l) ? l.setCode || l.set : l.set) || "").toUpperCase();
const numOf = l => isSealed(l) ? "" : String(l.collector || "");
const condOf = l => isSealed(l) ? "Sealed" : CONDITION_NAMES[l.condition] || l.condition || "—";
const condShort = l => isSealed(l) ? "Sealed" : l.condition || "—";
const extrasOf = l => isSealed(l) ? [] : [
  l.finish && l.finish !== "nonfoil" ? FINISH_NAMES[l.finish] || l.finish : "",
  l.lang && l.lang !== "en" ? LANG_NAMES[l.lang] || l.lang : ""
].filter(Boolean);
/* FOIL / ETCHED / JA as small boxed tags (the cloud designs). */
const shortTags = l => isSealed(l) ? [] : [
  l.finish && l.finish !== "nonfoil" ? (l.finish === "etched" ? "ETCHED" : "FOIL") : "",
  l.lang && l.lang !== "en" ? String(l.lang).toUpperCase() : ""
].filter(Boolean);
const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
const byName = (a, b) => natural(a.name, b.name);
const wraps = (text, chars) => Math.max(1, Math.ceil(String(text || "").length / chars));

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
  ["IBM Plex Sans", 700, "plex-sans-700"], ["IBM Plex Mono", 400, "plex-mono-400"], ["IBM Plex Mono", 500, "plex-mono-500"],
  ["IBM Plex Mono", 600, "plex-mono-600"]];
// fontUrl: a web address for the fonts (the website's print window, #569);
// otherwise the files on disk, for headless Edge.
function fontCss(fontDir, fontUrl) {
  const base = fontUrl ? String(fontUrl).replace(/\/?$/, "/")
    : pathToFileURL(fontDir || path.join(__dirname, "..", "..", "public", "fonts")).href.replace(/\/?$/, "/");
  return FONT_FACES.map(([f, w, file]) => "@font-face{font-family:'" + f + "';font-weight:" + w + ";src:url('" + base + file + ".woff2') format('woff2')}").join("");
}

function shipLines(s) {
  s = s || {};
  return [s.name, s.company, [s.line1, s.line2].filter(Boolean).join(" "), [s.city, s.state, s.postal].filter(Boolean).join(" "),
    s.country && String(s.country).toUpperCase() !== "US" ? s.country : ""].filter(Boolean).map(x => String(x).toUpperCase());
}
/* The address as written, not shouted (the buyer-facing designs). */
function addressLines(s) {
  s = s || {};
  return [s.name, s.company, [s.line1, s.line2].filter(Boolean).join(" "),
    [s.city, [s.state, s.postal].filter(Boolean).join(" ")].filter(Boolean).join(", "),
    s.country && String(s.country).toUpperCase() !== "US" ? s.country : ""].filter(Boolean);
}
const cityLine = s => { s = s || {}; return [s.city, [s.state, s.postal].filter(Boolean).join(" ")].filter(Boolean).join(", "); };

/* Lines into sheets: [[item...], ...]. room: { first: { end, more }, next:
   { end, more } }, px a sheet's rows can take with (end) and without
   (more) whatever ends the order. The last sheet has room for that end;
   every sheet has at least one item. */
function paginateBy(items, heightOf, room) {
  const heights = items.map(heightOf);
  const pages = [];
  let i = 0;
  while (i < items.length || !pages.length) {
    const r = pages.length ? room.next : room.first;
    const rest = heights.slice(i).reduce((a, b) => a + b, 0);
    if (rest <= r.end) { pages.push(items.slice(i)); break; }
    let used = 0;
    let j = i;
    while (j < items.length && (j === i || used + heights[j] <= r.more)) used += heights[j++];
    // Everything left fits without the end but not with it: leave the last
    // item for the next sheet, so the end never sits alone.
    if (j >= items.length && j - i > 1) j--;
    pages.push(items.slice(i, j));
    i = j;
  }
  return pages;
}

/* Grouped designs (Pick by bin, Sorted by set): items are group heads
   ({ head }) and rows ({ row, g: its head }). A head never ends a sheet,
   and a sheet that starts mid-group repeats the head, marked continued. */
function groupPages(pages) {
  for (let p = 0; p < pages.length - 1; p++) {
    while (pages[p].length > 1 && pages[p][pages[p].length - 1].head) pages[p + 1].unshift(pages[p].pop());
  }
  return pages.map((pg, p) => p > 0 && pg.length && pg[0].row ? [Object.assign({}, pg[0].g, { cont: true })].concat(pg) : pg);
}

/* Where a line is picked from: "A-01", "A-01 (2), B-03 (1)"; "—" when its
   ticket found none; "" when the order isn't on a ticket. */
function pullText(l) {
  if (!l.pulls) return "";
  if (!l.pulls.length) return "—";
  return l.pulls.length === 1 ? l.pulls[0].name : l.pulls.map(p => p.name + " (" + p.qty + ")").join(", ");
}
/* The pick path: by the first bin's walk order, then its name; unbinned last. */
function walkOrder(a, b) {
  const pa = a.pulls && a.pulls[0], pb = b.pulls && b.pulls[0];
  if (!pa || !pb) return (pa ? -1 : pb ? 1 : 0) || byName(a, b);
  return (pa.seq - pb.seq) || natural(pa.name, pb.name) || byName(a, b);
}

/* Everything a design draws from, worked out once. */
function context(o, opts) {
  opts = opts || {};
  const setNameOf = typeof opts.setName === "function" ? opts.setName : () => "";
  const bins = Array.isArray(opts.bins) ? opts.bins : null;
  const lines = (o.lines || []).map((l, i) => Object.assign({}, l, {
    pulls: bins ? (Array.isArray(bins[i]) ? bins[i] : []).map(p => ({ name: String(p.name || ""), seq: Number.isFinite(p.seq) ? p.seq : Infinity, qty: Number(p.qty) || 0 })) : null,
    setFull: isSealed(l) ? "" : String(l.setName || setNameOf(l.set) || "").trim()
  }));
  const ship = o.ship || {};
  const placedMs = Date.parse(o.placedAt || "");
  const method = String(o.shippingMethod || "").trim().toLowerCase();
  const pay = o.payment || {};
  const site = String(opts.site || DEFAULT_SITE).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const glText = "Packed with Grimoire: free inventory &amp; order software for card sellers · " + esc(site);
  return {
    store: String(opts.storeName || "").trim() || "Your Mana Pool seller",
    ret: String(opts.returnAddress || "").split("\n").map(x => x.trim()).filter(Boolean),
    label: String(o.label || o.id || ""),
    id: o.id,
    placed: Number.isFinite(placedMs) ? new Date(placedMs).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "",
    pay: { subtotal: pay.subtotal, shipping: pay.shipping, total: pay.total != null ? pay.total : o.total },
    ship,
    first: String(ship.name || o.buyer || "").trim().split(/\s+/)[0] || "",
    method: METHOD_NAMES[method] || "",
    tracked: method === "ground_advantage",
    lines,
    byName: lines.slice().sort(byName),
    items: lines.reduce((s, l) => s + (Number(l.qty) || 0), 0),
    onTicket: !!bins,
    ticket: bins ? String(opts.ticket || "") : "",
    glText: opts.grimoireLine === false ? "" : glText,
    gl: opts.grimoireLine === false ? "" : '<div class="gl">' + glText + "</div>"
  };
}

const qtyBadge = n => Number(n) > 1 ? '<span class="qb">×' + esc(n) + "</span>" : '<span class="q1">' + esc(n) + "</span>";
const box = '<span class="ck"></span>';
const tag = t => '<span class="tg">' + esc(t) + "</span>";
const cols = (names, widths, right) => "<thead><tr>" + names.map((n, i) => '<th' + ((right || []).includes(i) ? ' class="r"' : "") +
  ' style="width:' + widths[i] + '%">' + n + "</th>").join("") + "</tr></thead>";
const pageOf = (i, n) => n > 1 ? "Page " + (i + 1) + " of " + n : "";
/* A following sheet's header, every design but Window envelope's own. */
const contHead = (c, i, n) => '<div class="ch"><b>' + esc(c.store) + '</b><span><span class="mut">Packing slip, continued · ' + pageOf(i, n) +
  '</span> <span class="o mono">#' + esc(c.label) + "</span></span></div>";
const more = (i, n) => '<div class="mo">' + pageOf(i, n) + ". Continued on the next page.</div>";

/* ------------------------------ The styles ------------------------------ */

/* 96 px = 1 in. Window envelope's own rules, unscoped (as #567 made them);
   the other designs use other class names under their own .dz-<id>. */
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
  ".thanks{margin-top:auto;border-top:1px solid #000;padding-top:12px;font-size:13px}.more{margin-top:auto;font-size:13px;text-align:right}" +
  // Shared by every design: the Grimoire line at the foot of the last sheet.
  ".gl{position:absolute;left:60px;right:60px;bottom:20px;text-align:center;font-size:11.5px;line-height:1.3;color:#444}";

/* The parts the other designs share (set 1's look). */
const KIT = ".pg h1,.pg h3,.pg h4,.pg p{margin:0}.fx{display:flex;flex-direction:column}" +
  ".tb{width:100%;border-collapse:separate;border-spacing:0}.tb th{font-weight:600;text-align:left;font-size:12px;color:#333;vertical-align:top}" +
  ".tb th.r{text-align:right}.tb td{vertical-align:top}.tb td.mono,.tb tfoot td{white-space:nowrap}.sub{display:block;font-size:12px;color:#444}" +
  ".qb{display:inline-block;border:2px solid #000;background:#000;color:#fff;border-radius:2px;padding:0 6px;font:600 14px/1.3 'IBM Plex Mono',Consolas,monospace;-webkit-print-color-adjust:exact;print-color-adjust:exact}" +
  ".q1{font:500 14px/1.3 'IBM Plex Mono',Consolas,monospace;padding:0 8px}" +
  ".ck{display:inline-block;width:18px;height:18px;border:2px solid #000;border-radius:2px;vertical-align:middle}" +
  ".tg{display:inline-block;border:1.5px solid #000;border-radius:2px;padding:0 5px;font:600 11px/1.5 'IBM Plex Mono',Consolas,monospace;margin-right:4px}" +
  ".ch{display:flex;justify-content:space-between;align-items:baseline;gap:16px;border-bottom:2px solid #000;padding-bottom:8px;font-size:13px}" +
  ".ch .o{font-size:20px;font-weight:600}.ch b{font-size:16px}" +
  ".mo{margin-top:auto;font-size:13px;text-align:right}" +
  ".sg{display:grid;gap:20px}.sg div{border-bottom:1.5px solid #000;height:46px;font-size:12px;color:#333}";

/* The cloud set's look (Pick by bin, Store receipt, Sorted by set, Short
   thank-you): pure black on white, heavy rules, sizes in em off 10pt. */
const CLOUD = ".pg.cl{font-size:13.33px;line-height:1.25;padding:48px 58px}" +
  ".cl table{border-collapse:collapse;width:100%}.cl tr{break-inside:avoid}" +
  ".cl .qx{display:inline-block;border:2px solid #000;background:#000;color:#fff;font:600 1.15em 'IBM Plex Mono',monospace;padding:0 .3em;border-radius:2px;line-height:1.25;-webkit-print-color-adjust:exact;print-color-adjust:exact}" +
  ".cl .bx{display:inline-block;width:1.05em;height:1.05em;border:1.5px solid #000;vertical-align:-.15em}" +
  ".cl .tag{display:inline-block;border:1px solid #000;padding:0 .25em;font:600 .82em 'IBM Plex Mono',monospace;border-radius:2px;margin-left:.3em;vertical-align:.05em}" +
  ".cl .foot{margin-top:1.1em;padding-top:.6em;border-top:1px solid #000;font-size:.82em;text-align:center;line-height:1.4}" +
  ".cl .ch{margin-bottom:.8em}";
const ctag = t => "<span class='tag'>" + esc(t) + "</span>";
const cqty = n => Number(n) > 1 ? "<span class='qx'>×" + esc(n) + "</span>" : esc(n);

/* ------------------------------ Window envelope (#567) ------------------------------ */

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
const paginate = lines => paginateBy(lines, rowPx, ROOM);

function windowEnvelope(o, opts) {
  opts = opts || {};
  const c = context(o, opts);
  const store = c.store;
  const ret = c.ret;
  const label = c.label;
  const lines = [...(o.lines || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const placed = c.placed;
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
    '<td class="mono r">' + money(lineTotal(l)) + "</td></tr>";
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
    const gl = last ? c.gl : "";
    if (i === 0) {
      return '<div class="pg">' + ticks +
        '<div class="ret"><b>' + esc(store) + "</b>" + ret.map(x => "<br>" + esc(x)).join("") + "</div>" +
        '<div class="doc"><div class="k">Packing slip</div><div class="ord mono">#' + esc(label) + "</div>" +
        (placed ? '<div class="mut">Placed ' + esc(placed) + "</div>" : "") + pageNo(i) + "</div>" +
        '<div class="to">' + shipLines(o.ship).map(esc).join("<br>") + "</div>" +
        '<div class="meta"><div class="mut"><b>Your order on Mana Pool</b><br>Scan to track it or message us<br>Order <span style="white-space:nowrap">' +
        esc(label) + "</span></div>" + qrSvg(buyerUrl(o.id), 104) + "</div>" +
        '<div class="low" style="top:' + ROOM.first.top + 'px"><h2>In this envelope</h2>' + table + end + "</div>" + gl + "</div>";
    }
    return '<div class="pg">' + ticks +
      '<div class="ret"><b>' + esc(store) + "</b></div>" +
      '<div class="doc"><div class="k">Packing slip, continued</div><div class="ord mono">#' + esc(label) + "</div>" + pageNo(i) + "</div>" +
      '<div class="low" style="top:' + ROOM.next.top + 'px">' + table + end + "</div>" + gl + "</div>";
  });
}

/* ------------------------------ Classic invoice ------------------------------ */

const classicSub = l => [isSealed(l) ? "Sealed product" : (l.setFull || setOf(l)) + (l.collector ? " #" + l.collector : "")].concat(extrasOf(l)).join(" · ");
function classic(o, opts) {
  const c = context(o, opts);
  const head = cols(["Qty", "Item", "Set", "Condition", "Each", "Total"], [8, 46, 12, 16, 9, 9], [4, 5]);
  const row = l => '<tr><td class="mono">' + esc(l.qty) + "</td><td><b>" + esc(l.name) + '</b><span class="sub">' + esc(classicSub(l)) + "</span></td>" +
    '<td class="mono">' + esc(setOf(l)) + "</td><td>" + esc(condOf(l)) + '</td><td class="mono r">' + money(l.unitPrice) +
    '</td><td class="mono r">' + money(lineTotal(l)) + "</td></tr>";
  const foot = "<tfoot>" + [["Subtotal", c.pay.subtotal], ["Shipping", c.pay.shipping], ["Total paid", c.pay.total]]
    .map(([k, v], i) => '<tr class="' + (i === 2 ? "tot" : "") + '"><td></td><td></td><td></td><td></td><td class="r">' + k +
      '</td><td class="mono r">' + money(v) + "</td></tr>").join("") + "</tfoot>";
  const pages = paginateBy(c.byName, l => 14 + 20 * wraps(l.name, 40) + 17 * wraps(classicSub(l), 52),
    { first: { end: 380, more: 500 }, next: { end: 620, more: 760 } });
  const n = pages.length;
  return pages.map((rows, i) => {
    const last = i === n - 1;
    const top = i === 0
      ? '<div class="hd"><div><div class="store">' + esc(c.store) + '</div><div class="addr">' + c.ret.map(esc).join("<br>") + "</div></div>" +
        '<div class="dc"><div class="k">Packing slip</div><div class="ord mono">#' + esc(c.label) + '</div><div class="mut">' +
        (c.placed ? "Placed " + esc(c.placed) + "<br>" : "") + "Sold on Mana Pool" + (n > 1 ? "<br>" + pageOf(i, n) : "") + "</div></div></div>" +
        '<div class="three"><div><h3>Ship to</h3>' + addressLines(c.ship).map(esc).join("<br>") + "</div>" +
        "<div><h3>Shipping</h3>" + (c.method ? esc(c.method) + "<br>" + (c.tracked ? "Tracking number included" : "Letter mail, no tracking") : "—") + "</div>" +
        "<div><h3>In this package</h3>" + c.items + " item" + (c.items === 1 ? "" : "s") + " on " + c.lines.length + " line" + (c.lines.length === 1 ? "" : "s") +
        "<br>Order " + esc(c.label) + "</div></div>"
      : contHead(c, i, n);
    const end = last
      ? '<div class="ty"><div><b>Thank you for your order.</b> Every card was checked against its listed condition before it was packed.</div>' +
        '<div class="r">Questions? Message us through<br>Mana Pool, order ' + esc(c.label) + ".</div></div>" + c.gl
      : more(i, n);
    return '<div class="pg fx dz-classic">' + top + '<table class="tb">' + head + "<tbody>" + rows.map(row).join("") + "</tbody>" +
      (last ? foot : "") + "</table>" + end + "</div>";
  });
}
const CLASSIC_CSS = ".dz-classic{padding:56px 64px;gap:26px}" +
  ".dz-classic .hd{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #000;padding-bottom:18px}" +
  ".dz-classic .store{font-size:28px;font-weight:700;line-height:1.1}.dz-classic .addr{margin-top:6px;color:#333}" +
  ".dz-classic .dc{text-align:right}.dz-classic .dc .k{font-size:13px;font-weight:600}.dz-classic .dc .ord{font-size:26px;font-weight:600;line-height:1.15}" +
  ".dz-classic .three{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:28px}" +
  ".dz-classic .three h3{font-size:12px;font-weight:600;color:#333;border-bottom:1px solid #000;padding-bottom:4px;margin-bottom:6px}" +
  ".dz-classic .tb th{border-bottom:2px solid #000;padding:6px 8px}.dz-classic .tb td{border-bottom:1px solid #999;padding:7px 8px}" +
  ".dz-classic .tb tfoot td{border-bottom:0;padding:4px 8px}.dz-classic .tb tfoot tr:first-child td{padding-top:12px}" +
  ".dz-classic .tb tfoot .tot td{font-weight:700;font-size:16px}.dz-classic .tb tfoot .tot td:nth-child(n+5){border-top:2px solid #000;padding-top:8px}" +
  ".dz-classic .ty{margin-top:auto;border-top:1px solid #000;padding-top:14px;display:flex;justify-content:space-between;gap:24px;font-size:13px}" +
  ".dz-classic .ty .r{flex:none}";

/* ------------------------------ Packer's checklist ------------------------------ */

function checklist(o, opts) {
  const c = context(o, opts);
  const lines = c.onTicket ? c.lines.slice().sort(walkOrder) : c.byName;
  const head = cols(["Got", "Qty", "Card", "Set · #", "Cond", "Finish · lang", "Pull from"], [6, 8, 33, 12, 9, 13, 19]);
  const row = l => "<tr><td>" + box + "</td><td>" + qtyBadge(l.qty) + "</td><td><b>" + esc(l.name) + "</b></td>" +
    '<td class="mono">' + esc(setOf(l)) + (numOf(l) ? " " + esc(numOf(l)) : "") + '</td><td class="mono"><b>' + esc(condShort(l)) + "</b></td>" +
    "<td>" + (extrasOf(l).map(tag).join("") || '<span class="mut">—</span>') + '</td><td class="mono">' + esc(pullText(l)) + "</td></tr>";
  const pages = paginateBy(lines, l => 40 + 21 * (Math.max(wraps(l.name, 26), wraps(pullText(l), 13), extrasOf(l).length > 1 ? 2 : 1) - 1),
    { first: { end: 500, more: 590 }, next: { end: 700, more: 790 } });
  const n = pages.length;
  const stops = new Set(c.lines.flatMap(l => (l.pulls || []).map(p => p.name))).size;
  return pages.map((rows, i) => {
    const last = i === n - 1;
    const top = i === 0
      ? '<div class="hd"><div><div class="k">Mana Pool order to pack</div><div class="big mono">' + esc(c.label) + "</div>" +
        '<div class="mut">' + [c.placed ? "Placed " + esc(c.placed) : "", c.onTicket ? "ticket " + esc(c.ticket) : "not on a ticket yet", esc(c.store), pageOf(i, n)]
          .filter(Boolean).join(" · ") + "</div></div>" +
        '<div class="qr">' + qrSvg(sellerUrl(c.id), 112) + "Scan to open on Mana Pool</div></div>" +
        '<div class="band"><div><span class="k">Ships</span><br><b>' + (esc(c.method) || "—") + "</b><br>" +
        (c.method ? (c.tracked ? "Needs a tracking number" : "Stamp, no tracking") : "") + "</div>" +
        '<div><span class="k">Ship to</span><br><b>' + esc(c.ship.name || "") + "</b><br>" + esc(cityLine(c.ship)) + "</div></div>"
      : contHead(c, i, n);
    const end = last
      ? '<div class="count"><span><b>' + c.items + "</b>item" + (c.items === 1 ? "" : "s") + "</span><span><b>" + c.lines.length + "</b>line" +
        (c.lines.length === 1 ? "" : "s") + "</span>" + (c.onTicket ? "<span><b>" + stops + "</b>stop" + (stops === 1 ? "" : "s") + ", in walk order</span>" : "") + "</div>" +
        '<div class="sg"><div>Picked by</div><div>Packed by</div><div>Weight (oz)</div><div>Tracking number</div></div>' + c.gl
      : more(i, n);
    return '<div class="pg fx dz-checklist">' + top + '<table class="tb">' + head + "<tbody>" + rows.map(row).join("") + "</tbody></table>" + end + "</div>";
  });
}
const CHECKLIST_CSS = ".dz-checklist{padding:48px 56px;gap:20px}" +
  ".dz-checklist .hd{display:flex;justify-content:space-between;gap:24px;align-items:flex-start}" +
  ".dz-checklist .k{font-size:13px;font-weight:600}.dz-checklist .big{font-size:52px;font-weight:600;line-height:1;margin:4px 0 8px}" +
  ".dz-checklist .qr{text-align:center;font-size:12px;color:#333;flex:none}.dz-checklist .qr svg{display:block;margin:0 auto 2px}" +
  ".dz-checklist .band{border:3px solid #000;border-radius:2px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}" +
  ".dz-checklist .band>div{padding:10px 14px}.dz-checklist .band>div+div{border-left:3px solid #000}.dz-checklist .band b{font-size:17px}" +
  ".dz-checklist .tb th{border-bottom:2px solid #000;padding:6px 6px}.dz-checklist .tb td{border-bottom:1px solid #999;padding:9px 6px;font-size:15px}" +
  ".dz-checklist .tb td.mono:last-child{white-space:normal}" +
  ".dz-checklist .count{margin-top:auto;display:flex;gap:32px;font-size:15px}.dz-checklist .count b{font:600 22px 'IBM Plex Mono',Consolas,monospace;margin-right:6px}" +
  ".dz-checklist .sg{grid-template-columns:repeat(4,minmax(0,1fr))}";

/* ------------------------------ Thank-you note ------------------------------ */

const thanksSub = l => (isSealed(l) ? ["Sealed · " + setOf(l)] : [setOf(l) + (l.collector ? " #" + l.collector : "") + " · " + condOf(l)]).concat(extrasOf(l)).join(" · ");
function thankYou(o, opts) {
  const c = context(o, opts);
  const item = l => '<li><span class="qn mono">' + esc(l.qty) + "×</span><span><b>" + esc(l.name) + '</b><span class="sub">' + esc(thanksSub(l)) + "</span></span></li>";
  const pages = paginateBy(c.byName, l => 13 + 21 * wraps(l.name, 40) + 17 * wraps(thanksSub(l), 55),
    { first: { end: 360, more: 600 }, next: { end: 540, more: 760 } });
  const n = pages.length;
  const grades = Object.keys(GRADE_WORDS).filter(k => c.lines.some(l => !isSealed(l) && l.condition === k));
  const gradeBox = grades.length ? '<div><h3>How we grade</h3><div class="grades" style="grid-template-columns:repeat(' + grades.length + ',minmax(0,1fr))">' +
    grades.map(k => "<div><b>" + CONDITION_NAMES[k] + "</b>" + GRADE_WORDS[k] + "</div>").join("") + "</div></div>" : "";
  return pages.map((rows, i) => {
    const last = i === n - 1;
    const list = "<ul>" + rows.map(item).join("") + "</ul>";
    const body = i === 0
      ? '<div class="top"><b>' + esc(c.store) + '</b><span class="mono">Mana Pool order ' + esc(c.label) + (c.placed ? " · " + esc(c.placed) : "") + "</span></div>" +
        "<div><h1>Thanks for your order" + (c.first ? ", " + esc(c.first) : "") + '.</h1><p class="lede">Everything below was checked against its listed condition before it went in the box.</p></div>' +
        '<div class="cols">' + list + '<div class="side">' +
        "<div><h3>Shipping to</h3>" + addressLines(c.ship).map(esc).join("<br>") + "</div>" +
        (c.method ? "<div><h3>Sent by</h3>" + esc(c.method) + (c.tracked ? ", with tracking" : "") + "</div>" : "") +
        '<div class="pay"><h3>You paid</h3><div><span>Cards and sealed</span><span class="mono">' + money(c.pay.subtotal) + "</span></div>" +
        '<div><span>Shipping</span><span class="mono">' + money(c.pay.shipping) + "</span></div>" +
        '<div class="tot"><span>Total</span><span class="mono">' + money(c.pay.total) + "</span></div></div></div></div>"
      : contHead(c, i, n) + list;
    const end = last
      ? gradeBox + '<div class="end"><div><b>' + esc(c.store) + "</b><br>Find more of our cards on Mana Pool.</div>" +
        '<div class="r">Something not right? Message us through<br>Mana Pool, order ' + esc(c.label) + ", and we'll make it right.</div></div>" + c.gl
      : more(i, n);
    return '<div class="pg fx dz-thanks">' + body + end + "</div>";
  });
}
const THANKS_CSS = ".dz-thanks{padding:64px 72px;gap:30px}" +
  ".dz-thanks .top{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid #000;padding-bottom:12px;font-size:13px}" +
  ".dz-thanks .top b{font-size:16px}.dz-thanks h1{font-size:44px;line-height:1.05;font-weight:700;max-width:560px}" +
  ".dz-thanks .lede{font-size:16px;max-width:560px;margin-top:12px}" +
  ".dz-thanks .cols{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:40px}" +
  ".dz-thanks ul{list-style:none;margin:0;padding:0}.dz-thanks li{display:flex;gap:10px;padding:6px 0;border-bottom:1px solid #bbb;font-size:15px}" +
  ".dz-thanks .qn{width:30px;flex:none;font-weight:600}.dz-thanks h3{font-size:13px;font-weight:600;margin-bottom:6px}" +
  ".dz-thanks .side>div+div{margin-top:22px}.dz-thanks .pay div{display:flex;justify-content:space-between}" +
  ".dz-thanks .pay .tot{font-weight:700;border-top:2px solid #000;margin-top:4px;padding-top:4px}" +
  ".dz-thanks .grades{display:grid;border:2px solid #000;border-radius:2px}" +
  ".dz-thanks .grades div{padding:10px 14px;font-size:12.5px}.dz-thanks .grades div+div{border-left:2px solid #000}.dz-thanks .grades b{display:block;font-size:14px}" +
  ".dz-thanks .end{margin-top:auto;display:flex;justify-content:space-between;align-items:flex-end;gap:24px;font-size:13px}.dz-thanks .end b{font-size:22px}";

/* ------------------------------ Half and half ------------------------------ */

const SCISSORS = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#000" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">' +
  '<circle cx="6" cy="6" r="3"></circle><path d="M8.12 8.12 12 12"></path><path d="M20 4 8.12 15.88"></path>' +
  '<circle cx="6" cy="18" r="3"></circle><path d="M14.8 14.8 20 20"></path></svg>';
/* Top half: the buyer's packing list with prices, cut off and packed. Bottom
   half: the seller's copy with ticks and bins. A long order carries on to
   more sheets, both halves together, so the buyer's half of sheet one is
   always the start of their list. */
function halves(o, opts) {
  const c = context(o, opts);
  const walk = c.onTicket ? c.lines.slice().sort(walkOrder) : c.byName;
  const topText = l => String(l.name || "") + (extrasOf(l).length ? " · " + extrasOf(l).join(" · ") : "");
  const hgt = l => 31 + 18 * (Math.max(wraps(topText(l), 44), wraps(l.name + " " + shortTags(l).join(" "), 30), wraps(pullText(l), 18)) - 1);
  const room = { end: 240, more: 280 };
  const counts = paginateBy(c.byName, hgt, { first: room, next: room }).map(p => p.length);
  const n = counts.length;
  const chunk = (list, i) => list.slice(counts.slice(0, i).reduce((a, b) => a + b, 0), counts.slice(0, i + 1).reduce((a, b) => a + b, 0));
  const headA = cols(["Qty", "Item", "Set · #", "Condition", "Price"], [8, 48, 14, 20, 10], [4]);
  const rowA = l => '<tr><td class="mono">' + esc(l.qty) + "</td><td><b>" + esc(l.name) + "</b>" +
    (extrasOf(l).length ? ' <span class="mut">· ' + esc(extrasOf(l).join(" · ")) + "</span>" : "") + "</td>" +
    '<td class="mono">' + esc(setOf(l)) + (numOf(l) ? " " + esc(numOf(l)) : "") + "</td><td>" + esc(condOf(l)) + '</td><td class="mono r">' + money(lineTotal(l)) + "</td></tr>";
  const headB = cols(["Got", "Qty", "Card", "Set · #", "Cond", "Pull from"], [7, 9, 40, 14, 9, 21]);
  const rowB = l => "<tr><td>" + box + "</td><td>" + qtyBadge(l.qty) + "</td><td><b>" + esc(l.name) + "</b> " + extrasOf(l).map(tag).join("") + "</td>" +
    '<td class="mono">' + esc(setOf(l)) + (numOf(l) ? " " + esc(numOf(l)) : "") + '</td><td class="mono"><b>' + esc(condShort(l)) + '</b></td><td class="mono">' + esc(pullText(l)) + "</td></tr>";
  return counts.map((_, i) => {
    const last = i === n - 1;
    const pg = n > 1 ? " · " + pageOf(i, n) : "";
    const a = '<div class="half a"><div class="hd"><div><div class="store">' + esc(c.store) + '</div><div class="mut">' + (i ? "Packing list, continued" : "Packing list") +
      ' · Mana Pool order <span class="mono">' + esc(c.label) + "</span>" + (c.placed && !i ? " · placed " + esc(c.placed) : "") + pg + "</div></div>" +
      (i ? "" : '<div class="r"><span class="k">Ship to</span><br>' + esc(c.ship.name || "") + "<br>" + esc(cityLine(c.ship)) + "</div>") + "</div>" +
      '<table class="tb">' + headA + "<tbody>" + chunk(c.byName, i).map(rowA).join("") + "</tbody>" +
      (last ? "<tfoot><tr><td></td><td>" + c.items + " item" + (c.items === 1 ? "" : "s") + " · shipping " + money(c.pay.shipping) +
        '</td><td></td><td class="r">Total paid</td><td class="mono r">' + money(c.pay.total) + "</td></tr></tfoot>" : "") + "</table>" +
      '<div class="foot">' + (last ? "<span>Thank you! Questions? Message us through Mana Pool, order " + esc(c.label) + ".</span>" +
        (c.glText ? '<span class="gli">' + c.glText + "</span>" : "") : "<span>Continued on the next sheet.</span>") + "</div></div>";
    const b = '<div class="half b"><div class="hd"><div><div class="k">' + (i ? "Seller copy, continued" : "Seller copy · keep at the desk") + pg + '</div><div class="ord mono">' + esc(c.label) + "</div>" +
      '<div class="mut">' + [c.onTicket ? esc(c.ticket) : "not on a ticket yet", esc(c.method), c.method && c.tracked ? "needs tracking" : "", esc(c.ship.name || "")]
        .filter(Boolean).join(" · ") + "</div></div>" + (i ? "" : qrSvg(sellerUrl(c.id), 84)) + "</div>" +
      '<table class="tb">' + headB + "<tbody>" + chunk(walk, i).map(rowB).join("") + "</tbody></table>" +
      (last ? '<div class="sg"><div>Packed by</div><div>Weight (oz)</div><div>Tracking number</div></div>' : '<div class="mo">Continued on the next sheet.</div>') + "</div>";
    return '<div class="pg dz-halves">' + a + '<div class="cut"></div><div class="sc">' + SCISSORS + "</div>" + b + "</div>";
  });
}
const HALVES_CSS = ".dz-halves{font-size:13px}.dz-halves .half{position:absolute;left:0;right:0;height:528px;padding:40px 56px;display:flex;flex-direction:column;gap:12px}" +
  ".dz-halves .a{top:0}.dz-halves .b{top:528px}" +
  ".dz-halves .cut{position:absolute;left:24px;right:24px;top:527px;border-top:1.5px dashed #000}" +
  ".dz-halves .sc{position:absolute;left:40px;top:518px;background:#fff;padding:0 6px;line-height:0}" +
  ".dz-halves .hd{display:flex;justify-content:space-between;align-items:flex-start;gap:20px}.dz-halves .hd svg{flex:none}" +
  ".dz-halves .k{font-size:12px;font-weight:600}.dz-halves .ord{font-size:22px;font-weight:600;line-height:1.15}.dz-halves .store{font-size:20px;font-weight:700}" +
  ".dz-halves .tb th{border-bottom:2px solid #000;padding:4px 6px}.dz-halves .tb td{border-bottom:1px solid #999;padding:5px 6px;font-size:13px}" +
  ".dz-halves .tb tfoot td{border-bottom:0;font-weight:700;padding-top:8px}" +
  ".dz-halves .b .ck{width:16px;height:16px}.dz-halves .b .tb td{padding:4px 6px}.dz-halves .b .tb td.mono:last-child{white-space:normal}" +
  ".dz-halves .foot{margin-top:auto;display:flex;flex-direction:column;gap:2px;font-size:12px}.dz-halves .gli{font-size:11.5px;color:#444}" +
  ".dz-halves .sg{grid-template-columns:repeat(3,minmax(0,1fr));margin-top:auto}.dz-halves .sg div{height:34px}";

/* ------------------------------ Pick by bin ------------------------------ */

const NO_BIN = "No bin yet";
function pickByBin(o, opts) {
  const c = context(o, opts);
  // One row per bin a line is picked from; what the ticket found nowhere, or
  // every line when there's no ticket, goes under "No bin yet".
  const groups = new Map();
  const add = (name, seq, l, qty) => {
    const k = name || "";
    if (!groups.has(k)) groups.set(k, { head: name || NO_BIN, seq: name ? seq : Infinity, none: !name, rows: [] });
    groups.get(k).rows.push({ l, qty });
  };
  for (const l of c.byName) {
    let left = Number(l.qty) || 0;
    for (const p of l.pulls || []) { if (p.qty > 0) { add(p.name, p.seq, l, Math.min(p.qty, left) || p.qty); left -= p.qty; } }
    if (left > 0 || !(l.pulls || []).length) add("", Infinity, l, left > 0 ? left : l.qty);
  }
  const ordered = [...groups.values()].sort((a, b) => (a.none - b.none) || (a.seq - b.seq) || natural(a.head, b.head));
  const items = [];
  for (const g of ordered) {
    const head = { head: g.head };
    items.push(head);
    for (const r of g.rows) items.push({ row: r, g: head });
  }
  const det = l => setOf(l) + (numOf(l) ? " #" + numOf(l) : "") + " · " + condOf(l);
  const pages = groupPages(paginateBy(items, it => it.head ? 26 : 39 + 17 * (wraps(it.row.l.name + " " + shortTags(it.row.l).join(" "), 75) - 1),
    { first: { end: 700, more: 750 }, next: { end: 790, more: 840 } }));
  const n = pages.length;
  const cards = c.items;
  return pages.map((its, i) => {
    const last = i === n - 1;
    const rows = its.map(it => it.head
      ? "<tr class='bin'><td colspan='3'>" + esc(it.head) + (it.cont ? " (continued)" : "") + "</td></tr>"
      : "<tr><td class='c'><span class='bx'></span></td><td class='q'>" + cqty(it.row.qty) + "</td><td><div class='nm'>" + esc(it.row.l.name) +
        shortTags(it.row.l).map(ctag).join("") + "</div><div class='det'>" + esc(det(it.row.l)) + "</div></td></tr>").join("");
    const top = i === 0
      ? "<div class='band'><div><div class='k'>" + esc(c.store) + " · Mana Pool order</div><div class='ord'>" + esc(c.label) + "</div></div>" +
        "<div class='cnt'>" + cards + " CARD" + (cards === 1 ? "" : "S") + "<br>" + c.lines.length + " LINE" + (c.lines.length === 1 ? "" : "S") + "</div></div>" +
        "<div class='hd'><div class='qr'>" + qrSvg(sellerUrl(c.id), 67) + "</div><div class='who'><b>" + esc(c.ship.name || "") + "</b><br>" +
        esc([c.ship.city, c.ship.state].filter(Boolean).join(", ")) + (c.method ? "<br>" + esc(c.method) : "") +
        (c.placed ? "<br>Placed " + esc(c.placed) : "") + "<br>" + (c.onTicket ? "Ticket " + esc(c.ticket) : "Not on a ticket yet") + "</div></div>"
      : contHead(c, i, n);
    const end = last ? "<div class='sign'><span>Packed by</span><span>Checked by</span></div>" + c.gl : more(i, n);
    return '<div class="pg fx cl dz-bybin">' + top + "<table>" + rows + "</table>" + end + "</div>";
  });
}
const BYBIN_CSS = ".dz-bybin .band{display:flex;justify-content:space-between;align-items:center;gap:.6em;background:#000;color:#fff;padding:.35em .5em;margin:0 0 .8em;-webkit-print-color-adjust:exact;print-color-adjust:exact}" +
  ".dz-bybin .band .ord{font:600 1.9em 'IBM Plex Mono',monospace;line-height:1.05}" +
  ".dz-bybin .band .k{font:600 .75em 'IBM Plex Mono',monospace;letter-spacing:.08em;text-transform:uppercase}" +
  ".dz-bybin .band .cnt{text-align:right;font:600 1em 'IBM Plex Mono',monospace;line-height:1.2}" +
  ".dz-bybin .hd{display:flex;gap:.8em;align-items:flex-start;margin-bottom:.6em}.dz-bybin .hd .qr{flex:none}.dz-bybin .hd .qr svg{display:block}" +
  ".dz-bybin .hd .who{flex:1;font-size:.95em}.dz-bybin .hd .who b{font-size:1.1em}" +
  ".dz-bybin td{border-top:1px solid #000;padding:.25em .25em;vertical-align:top}" +
  ".dz-bybin tr.bin td{border-top:2px solid #000;font:600 .82em 'IBM Plex Mono',monospace;text-transform:uppercase;letter-spacing:.05em;padding-top:.35em}" +
  ".dz-bybin td.c{width:1.4em}.dz-bybin td.q{width:2.4em;text-align:center}.dz-bybin .nm{font-weight:600}" +
  ".dz-bybin .det{font:.85em 'IBM Plex Mono',monospace}" +
  ".dz-bybin .sign{display:flex;gap:1em;margin-top:.9em;font-size:.85em}.dz-bybin .sign span{flex:1;border-top:1px solid #000;padding-top:.15em}";

/* ------------------------------ Store receipt ------------------------------ */

function receipt(o, opts) {
  const c = context(o, opts);
  const det = l => [setOf(l) + (numOf(l) ? " " + numOf(l) : ""), condShort(l)].concat(shortTags(l).map(t => t === "ETCHED" ? "ETCH" : t)).join(" ");
  const item = l => "<div class='item'><div class='n'>" + (Number(l.qty) > 1 ? esc(l.qty) + " × " : "") + esc(l.name) + "</div>" +
    "<div class='row'><span>" + esc(det(l)) + "</span><span>" + money(lineTotal(l)) + "</span></div></div>";
  const pages = paginateBy(c.byName, l => 42 + 18 * (wraps((Number(l.qty) > 1 ? l.qty + " × " : "") + l.name, 46) - 1),
    { first: { end: 470, more: 680 }, next: { end: 600, more: 800 } });
  const n = pages.length;
  return pages.map((rows, i) => {
    const last = i === n - 1;
    const top = i === 0
      ? "<div class='ctr'><div class='store'>" + esc(c.store) + "</div>Mana Pool order<div class='big'>#" + esc(c.label) + "</div>" + esc(c.placed) +
        (n > 1 ? "<br>" + pageOf(i, n) : "") + "</div><div class='rule solid'></div>" +
        "<div>SHIP TO</div><div>" + addressLines(c.ship).map(esc).join("<br>") + "</div><div class='rule'></div>"
      : "<div class='ctr'><div class='store'>" + esc(c.store) + "</div>Continued · " + pageOf(i, n) + "<div class='big'>#" + esc(c.label) + "</div></div><div class='rule solid'></div>";
    const end = last
      ? "<div class='rule'></div><div class='row'><span>Subtotal</span><span>" + money(c.pay.subtotal) + "</span></div>" +
        "<div class='row'><span>Shipping</span><span>" + money(c.pay.shipping) + "</span></div>" +
        "<div class='row big'><span>TOTAL</span><span>" + money(c.pay.total) + "</span></div>" +
        "<div class='row'><span>Cards</span><span>" + c.items + "</span></div><div class='rule'></div>" +
        "<div class='ctr'>Thanks for buying from " + esc(c.store) + ".</div>" +
        "<div class='qr'>" + qrSvg(buyerUrl(c.id), 62) + "</div><div class='ctr sm'>Your order on Mana Pool</div>"
      : "<div class='rule'></div><div class='ctr'>Continued on the next page.</div>";
    return '<div class="pg cl dz-receipt"><div class="col">' + top + rows.map(item).join("") + end + "</div>" + (last ? c.gl : "") + "</div>";
  });
}
const RECEIPT_CSS = ".dz-receipt .col{width:403px;margin:0 auto;font:14px/1.25 'IBM Plex Mono',Consolas,monospace}" +
  ".dz-receipt .ctr{text-align:center}.dz-receipt .store{font:700 1.45em 'IBM Plex Sans',Arial;letter-spacing:.01em}" +
  ".dz-receipt .rule{border-top:1.5px dashed #000;margin:.5em 0}.dz-receipt .rule.solid{border-top:2px solid #000}" +
  ".dz-receipt .row{display:flex;justify-content:space-between;gap:.6em}.dz-receipt .row span:last-child{white-space:nowrap}" +
  ".dz-receipt .item{margin:.25em 0}.dz-receipt .item .n{font-weight:600}.dz-receipt .big{font-size:1.25em;font-weight:600}" +
  ".dz-receipt .qr{width:62px;height:62px;margin:.35em auto 0}.dz-receipt .qr svg{display:block}.dz-receipt .sm{font-size:.85em;margin-top:.3em}";

/* ------------------------------ Sorted by set ------------------------------ */

const SEALED_GROUP = "Sealed product";
function bySet(o, opts) {
  const c = context(o, opts);
  const groups = new Map();
  for (const l of c.lines) {
    const k = isSealed(l) ? "" : setOf(l);
    if (!groups.has(k)) groups.set(k, { title: isSealed(l) ? SEALED_GROUP : l.setFull || setOf(l), code: isSealed(l) ? "" : setOf(l), lines: [] });
    groups.get(k).lines.push(l);
  }
  // Sealed first, then the sets by name; inside a set, collector number order.
  const ordered = [...groups.values()].sort((a, b) => (!!a.code - !!b.code) || natural(a.title, b.title));
  const items = [];
  for (const g of ordered) {
    const head = { head: g.title, code: g.code };
    items.push(head);
    for (const l of g.lines.slice().sort((a, b) => natural(a.collector || "", b.collector || "") || byName(a, b))) items.push({ row: l, g: head });
  }
  const pages = groupPages(paginateBy(items, it => it.head ? 31 : 24 + 17 * (wraps(it.row.name + " " + shortTags(it.row).join(" "), 62) - 1),
    { first: { end: 640, more: 700 }, next: { end: 770, more: 830 } }));
  const n = pages.length;
  return pages.map((its, i) => {
    const last = i === n - 1;
    let html = "";
    let open = false;
    for (const it of its) {
      if (it.head) {
        if (open) html += "</table>";
        html += "<div class='set'><span>" + esc(it.head) + (it.cont ? " (continued)" : "") + "</span><span>" + esc(it.code) + "</span></div><table>";
        open = true;
      } else {
        if (!open) { html += "<table>"; open = true; }
        const l = it.row;
        html += "<tr><td class='no'>" + (numOf(l) ? "#" + esc(numOf(l)) : "") + "</td><td>" + esc(l.name) + shortTags(l).map(ctag).join("") + "</td>" +
          "<td class='cd'>" + esc(condShort(l)) + "</td><td class='q'>" + cqty(l.qty) + "</td></tr>";
      }
    }
    if (open) html += "</table>";
    const top = i === 0
      ? "<div class='hdr'><div class='store'>" + esc(c.store) + "<small>PACKING SLIP · MANA POOL" + (c.placed ? " · " + esc(c.placed.toUpperCase()) : "") +
        (n > 1 ? " · " + pageOf(i, n).toUpperCase() : "") + "</small></div><div class='ordbox'>" + esc(c.label) + "</div></div>" +
        "<div class='shipto'><div class='k'>SHIP TO</div><div class='addr'>" + addressLines(c.ship).map(esc).join("<br>") + "</div></div>"
      : contHead(c, i, n);
    const end = last
      ? "<div class='sum'><span>" + c.lines.length + " LINE" + (c.lines.length === 1 ? "" : "S") + "</span><span>" + c.items + " CARD" + (c.items === 1 ? "" : "S") + "</span></div>" +
        "<div class='foot'>Thanks for buying from " + esc(c.store) + ". Anything not right? Message us through Mana Pool, order " + esc(c.label) + ".</div>" + c.gl
      : more(i, n);
    return '<div class="pg fx cl dz-byset">' + top + html + end + "</div>";
  });
}
const BYSET_CSS = ".dz-byset .hdr{display:flex;justify-content:space-between;align-items:flex-end;gap:.6em;margin-bottom:.55em}" +
  ".dz-byset .store{font:700 1.15em 'IBM Plex Sans',Arial;line-height:1.1}" +
  ".dz-byset .store small{display:block;font:600 .68em 'IBM Plex Mono',monospace;letter-spacing:.08em;margin-top:.15em}" +
  ".dz-byset .ordbox{border:2.5px solid #000;padding:.1em .45em;font:600 1.35em 'IBM Plex Mono',monospace;white-space:nowrap}" +
  ".dz-byset .shipto{border:2.5px solid #000;padding:.45em .6em;margin-bottom:.7em}" +
  ".dz-byset .shipto .k{font:600 .72em 'IBM Plex Mono',monospace;letter-spacing:.08em}" +
  ".dz-byset .shipto .addr{font-size:1.18em;font-weight:600;line-height:1.25}" +
  ".dz-byset .set{display:flex;justify-content:space-between;gap:1em;border-bottom:2px solid #000;margin-top:.55em;padding-bottom:.1em;font:600 .82em 'IBM Plex Mono',monospace;text-transform:uppercase;letter-spacing:.04em}" +
  ".dz-byset td{padding:.22em .2em;border-bottom:1px solid #000;vertical-align:top}" +
  ".dz-byset td.no{width:4.3em;font:.9em 'IBM Plex Mono',monospace}.dz-byset td.q{width:2.4em;text-align:right}" +
  ".dz-byset td.cd{width:4.6em;text-align:right;font:600 .85em 'IBM Plex Mono',monospace}" +
  ".dz-byset .sum{display:flex;justify-content:space-between;margin-top:.6em;font:600 .95em 'IBM Plex Mono',monospace;border-top:3px solid #000;padding-top:.3em}";

/* ------------------------------ Short thank-you ------------------------------ */

function shortThanks(o, opts) {
  const c = context(o, opts);
  const item = l => "<li><span class='bx'></span><span class='tx'>" + (Number(l.qty) > 1 ? "<b>" + esc(l.qty) + " ×</b> " : "") + esc(l.name) +
    shortTags(l).map(ctag).join("") + "<br><small>" + esc(setOf(l) + (numOf(l) ? " #" + numOf(l) : "") + " · " + condOf(l)) + "</small></span></li>";
  const pages = paginateBy(c.byName, l => 38 + 17 * (wraps(l.name + " " + shortTags(l).join(" "), 80) - 1),
    { first: { end: 720, more: 770 }, next: { end: 770, more: 820 } });
  const n = pages.length;
  const head = "<div class='k'><span>In this package</span><span>" + c.items + " card" + (c.items === 1 ? "" : "s") + "</span></div>";
  return pages.map((rows, i) => {
    const last = i === n - 1;
    const top = i === 0
      ? "<div class='from'>" + esc(c.store) + " · Mana Pool #" + esc(c.label) + (n > 1 ? " · " + pageOf(i, n) : "") + "</div>" +
        "<div class='hi'>Thanks" + (c.first ? ", " + esc(c.first) : "") + "!</div>" +
        "<div class='msg'>Every card was checked against its listed condition before it shipped.</div>"
      : contHead(c, i, n);
    const end = last
      ? "<div class='help'><b>Anything not right?</b> Message us through your Mana Pool order <b class='mono'>#" + esc(c.label) + "</b> and we'll sort it out.</div>" + c.gl
      : more(i, n);
    return '<div class="pg fx cl dz-short">' + top + head + "<ul>" + rows.map(item).join("") + "</ul>" + end + "</div>";
  });
}
const SHORT_CSS = ".dz-short .hi{font:700 2em 'IBM Plex Sans',Arial;line-height:1.05;margin:.1em 0 .35em}" +
  ".dz-short .from{font:600 .78em 'IBM Plex Mono',monospace;letter-spacing:.08em;text-transform:uppercase}" +
  ".dz-short .msg{font-size:1.02em;margin-bottom:.8em}" +
  ".dz-short .k{font:600 .75em 'IBM Plex Mono',monospace;letter-spacing:.08em;text-transform:uppercase;border-bottom:2px solid #000;padding-bottom:.15em;margin-bottom:.15em;display:flex;justify-content:space-between}" +
  ".dz-short ul{list-style:none;margin:0;padding:0}.dz-short li{display:flex;gap:.5em;padding:.22em 0;border-bottom:1px dotted #000}" +
  ".dz-short li .tx{flex:1}.dz-short li .tx small{font:.85em 'IBM Plex Mono',monospace}" +
  ".dz-short .help{margin-top:.8em;border:1.5px solid #000;padding:.45em .55em;font-size:.92em}";

/* ------------------------------ The registry ------------------------------ */

/* Paper sizes, in the order Settings lists them. width/height in px at 96 per inch. */
const SIZES = [
  { id: "letter", name: "Letter sheet", width: 816, height: 1056 }
];
/* Designs, in the order Settings lists them. prices: shows what the buyer
   paid; bins: shows where lines are picked from. */
const DESIGNS = [
  { id: "window", name: "Window envelope", sizes: ["letter"], prices: true, bins: false, build: windowEnvelope, css: "" },
  { id: "classic", name: "Classic invoice", sizes: ["letter"], prices: true, bins: false, build: classic, css: CLASSIC_CSS },
  { id: "checklist", name: "Packer's checklist", sizes: ["letter"], prices: false, bins: true, build: checklist, css: CHECKLIST_CSS },
  { id: "thanks", name: "Thank-you note", sizes: ["letter"], prices: true, bins: false, build: thankYou, css: THANKS_CSS },
  { id: "halves", name: "Half and half", sizes: ["letter"], prices: true, bins: true, build: halves, css: HALVES_CSS },
  { id: "bybin", name: "Pick by bin", sizes: ["letter"], prices: false, bins: true, build: pickByBin, css: BYBIN_CSS, cloud: true },
  { id: "receipt", name: "Store receipt", sizes: ["letter"], prices: true, bins: false, build: receipt, css: RECEIPT_CSS, cloud: true },
  { id: "byset", name: "Sorted by set", sizes: ["letter"], prices: false, bins: false, build: bySet, css: BYSET_CSS, cloud: true },
  { id: "short", name: "Short thank-you", sizes: ["letter"], prices: false, bins: false, build: shortThanks, css: SHORT_CSS, cloud: true }
];
const DEFAULT_SIZE = "letter";
const DEFAULT_DESIGN = "window";
const sizeOf = id => SIZES.find(s => s.id === id) || null;
const designOf = id => DESIGNS.find(d => d.id === id) || null;

/* One order's slip in the account's design: the HTML of each sheet. */
function slipPages(o, opts) {
  const d = designOf(opts && opts.design) || designOf(DEFAULT_DESIGN);
  return d.build(o, opts || {});
}

/* The styles for sheets of these designs (Window envelope's always come). */
function slipCss(designIds) {
  const used = DESIGNS.filter(d => d.css && (designIds || []).includes(d.id));
  if (!used.length) return CSS;
  return CSS + KIT + (used.some(d => d.cloud) ? CLOUD : "") + used.map(d => d.css).join("");
}

module.exports = {
  CONDITION_NAMES, FINISH_NAMES, LANG_NAMES, SIZES, DESIGNS, DEFAULT_SIZE, DEFAULT_DESIGN,
  sizeOf, designOf, buyerUrl, sellerUrl, fontCss, slipCss, slipPages, paginate, paginateBy, rowPx, pullText
};
