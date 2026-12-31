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
     - shorts: per order line, how many copies that ticket was short
       (slipBins.js). With what was reported short on Mana Pool (the raw
       line's quantity_reported / quantity_sold_out), the larger of the two
       is left out of the package (#600): the line's Qty is what was sent,
       a note under its name says how many of how many weren't, and the
       designs with prices add a "Not shipped" line under the totals. An
       order with no short line prints as it always did.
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

/* #600: how many of a line aren't in the package: the larger of what its
   pick ticket was short (opts.shorts, slipBins.js) and what the seller
   reported short on Mana Pool (the raw line's quantity_reported /
   quantity_sold_out), never the two added; at most the line's quantity. */
function shortOf(l, ticketShort) {
  const raw = (l && l.raw) || {};
  const n = Math.floor(Math.max(Number(ticketShort) || 0, Number(raw.quantity_reported) || 0, Number(raw.quantity_sold_out) || 0));
  return Math.max(0, Math.min(Number(l && l.qty) || 0, n));
}
/* A short line's note under its name: "2 of 3 out of stock, not in this package". */
const shortNote = l => l.short + " of " + l.ordered + " out of stock, not in this package";
const noteHtml = l => l.short ? '<span class="sn">' + esc(shortNote(l)) + "</span>" : "";
/* The note's height, at about `chars` characters a line of the name (#600). */
const NOTE_PX = { letter: 18, half: 17, label4x6: 15 };
const noteH = (c, l, chars) => l.short ? (NOTE_PX[c.size] || NOTE_PX.letter) * wraps(shortNote(l), Math.max(10, Math.round(chars * 1.1))) : 0;
/* The refund line under the totals (designs with prices): "Not shipped (2 cards)", "−$0.50". */
const refundLabel = c => "Not shipped (" + c.refund.cards + " card" + (c.refund.cards === 1 ? "" : "s") + ")";
const refundAmt = c => c.refund.value == null ? "—" : "−" + money(c.refund.value);

/* Everything a design draws from, worked out once. */
function context(o, opts) {
  opts = opts || {};
  const setNameOf = typeof opts.setName === "function" ? opts.setName : () => "";
  const bins = Array.isArray(opts.bins) ? opts.bins : null;
  const shorts = Array.isArray(opts.shorts) ? opts.shorts : [];
  // A short line's qty is what's in the package (#600); ordered is what was bought.
  const lines = (o.lines || []).map((l, i) => {
    const short = shortOf(l, shorts[i]);
    const sent = (Number(l.qty) || 0) - short;
    let pulls = bins ? (Array.isArray(bins[i]) ? bins[i] : []).map(p => ({ name: String(p.name || ""), seq: Number.isFinite(p.seq) ? p.seq : Infinity, qty: Number(p.qty) || 0 })) : null;
    if (short && pulls) {
      // Only the copies in the package are pulled.
      let left = sent;
      pulls = pulls.map(p => { const q = Math.min(p.qty, left); left -= q; return Object.assign({}, p, { qty: q }); }).filter(p => p.qty > 0);
    }
    return Object.assign({}, l, short ? { qty: sent } : {}, {
      ordered: Number(l.qty) || 0,
      short,
      pulls,
      setFull: isSealed(l) ? "" : String(l.setName || setNameOf(l.set) || "").trim()
    });
  });
  const shortCards = lines.reduce((s, l) => s + l.short, 0);
  const shortLines = lines.filter(l => l.short);
  const ship = o.ship || {};
  const placedMs = Date.parse(o.placedAt || "");
  const method = String(o.shippingMethod || "").trim().toLowerCase();
  const pay = o.payment || {};
  const site = String(opts.site || DEFAULT_SITE).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const glText = "Packed with Grimoire: free inventory &amp; order software for card sellers · " + '<span style="white-space:nowrap">' + esc(site) + "</span>";
  return {
    size: sizeOf(opts.size) ? opts.size : DEFAULT_SIZE,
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
    // #600: what wasn't sent, for the refund line; its value unknown when a short line has no price.
    refund: shortCards ? { cards: shortCards, value: shortLines.some(l => lineTotal(l) == null) ? null
      : Math.round(shortLines.reduce((s, l) => s + Number(l.unitPrice) * l.short, 0) * 100) / 100 } : null,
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
/* A sheet's class names: the design's, plus its paper size's (#578). */
const pgClass = (c, cls) => "pg " + cls + (c.size === DEFAULT_SIZE ? "" : " sz-" + c.size);
/* The room table for this paper size. */
const roomFor = (c, rooms) => rooms[c.size] || rooms[DEFAULT_SIZE];
/* Lines some texts take at about `chars` characters a line, each text
   starting a line of its own. */
const linesIn = (texts, chars) => [].concat(texts).filter(Boolean).reduce((n, t) => n + wraps(t, chars), 0);
/* A room table less what a sheet's top (first: sheet one; next: the
   others) or the order's end takes beyond what the table was worked out
   for (#578): the tables assume a one-line store name, a two-line return
   address and a three-line ship-to address, so a longer one shrinks the
   room instead of pushing rows off the sheet. tools/slip-check.js checks
   the results over awkward orders. */
function lessRoom(room, less) {
  const f = Math.max(0, less.first || 0), x = Math.max(0, less.next || 0), e = Math.max(0, less.end || 0);
  return { first: { end: room.first.end - f - e, more: room.first.more - f }, next: { end: room.next.end - x - e, more: room.next.more - x } };
}
/* What contHead takes beyond one line for a long store name. */
const contLess = c => c.size === "label4x6" ? (wraps(c.store, 40) - 1) * 17 : c.store.length > 24 ? 22 : 0;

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
  // #600: a short line's note under its name, every design.
  ".sn{display:block;font-size:.86em;font-weight:600;line-height:1.3;color:#000;white-space:normal}" +
  // Shared by every design: the Grimoire line at the foot of the last sheet.
  ".gl{position:absolute;left:60px;right:60px;bottom:20px;text-align:center;font-size:11.5px;line-height:1.3;color:#444}";

/* The smaller paper sizes (#578). Half sheet: 8.5 x 5.5 in, two to a
   Letter sheet one above the other (pairHalves), same width as Letter so
   the designs keep their columns, only shorter. 4x6 label: 4 x 6 in, one
   column, nothing under 9.5px (7pt). The Grimoire line flows at the end of
   a label instead of sitting on its foot. */
const SIZE_CSS = "@page label4x6{size:4in 6in;margin:0}.pg.sz-label4x6{page:label4x6}.pg.sz-half{height:528px}.sz-half .gl{bottom:10px;font-size:11px}" +
  ".pg.sz-label4x6{width:384px;height:576px;font-size:12px;line-height:1.3}" +
  ".sz-label4x6 .gl{position:static;margin-top:6px;font-size:9.5px;line-height:1.25}" +
  ".sz-label4x6 .ch{font-size:10px;gap:8px;padding-bottom:4px;flex-wrap:wrap}.sz-label4x6 .ch .o{font-size:14px}.sz-label4x6 .ch b{font-size:13px}" +
  ".sz-label4x6 .sn{font-size:10.5px}.sz-label4x6 .mo{font-size:10px}.sz-label4x6 .sub{font-size:10px}.sz-label4x6 .tb th{font-size:10px}" +
  ".sz-label4x6 .qb{font-size:12px;padding:0 4px}.sz-label4x6 .q1{font-size:12px;padding:0 5px}.sz-label4x6 .ck{width:14px;height:14px}" +
  ".sz-label4x6 .tg{font-size:9.5px;padding:0 3px;margin-right:3px}" +
  ".sz-label4x6 .sg{gap:6px 12px}.sz-label4x6 .sg div{height:30px;font-size:10px}" +
  // Two half sheets on one Letter sheet, with a cut line between.
  ".sheet2{width:816px;height:1056px;position:relative;overflow:hidden;background:#fff}" +
  ".sheet2 .cut2{position:absolute;left:24px;right:24px;top:527px;border-top:1.5px dashed #000}" +
  ".sheet2 .sc2{position:absolute;left:40px;top:518px;background:#fff;padding:0 6px;line-height:0}";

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
  ".cl .ch{margin-bottom:.8em}" +
  ".pg.cl.sz-half{padding:26px 58px 34px}.pg.cl.sz-label4x6{font-size:12px;line-height:1.25;padding:14px 16px}.cl.sz-label4x6 .ch{margin-bottom:.5em}";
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
  const lines = c.lines.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const placed = c.placed;
  const pay = o.payment || {};
  // #600: a short line's note, and the refund line under the totals.
  const sheets = c.refund ? paginateBy(lines, l => rowPx(l) + noteH(c, l, ITEM_CHARS), lessRoom(ROOM, { end: 26 })) : paginate(lines);
  const n = sheets.length;
  const tick = (top, side) => '<div class="tick" style="top:' + top + "px;" + side + ':0"></div>';
  const ticks = tick(352, "left") + tick(352, "right") + tick(704, "left") + tick(704, "right");
  const head = '<thead><tr><th style="width:8%">Qty</th><th style="width:50%">Item</th><th style="width:12%">Set · #</th>' +
    '<th style="width:20%">Condition</th><th class="r" style="width:10%">Price</th></tr></thead>';
  const row = l => '<tr><td class="mono">' + esc(l.qty) + "</td><td><b>" + esc(l.name) + "</b>" +
    (extrasOf(l).length ? ' <span class="mut">· ' + esc(extrasOf(l).join(" · ")) + "</span>" : "") + noteHtml(l) + "</td>" +
    '<td class="mono">' + esc(setOf(l)) + (!isSealed(l) && l.collector ? " " + esc(l.collector) : "") + "</td><td>" + esc(condOf(l)) + "</td>" +
    '<td class="mono r">' + money(lineTotal(l)) + "</td></tr>";
  const foot = "<tfoot>" + [["Subtotal", pay.subtotal], ["Shipping", pay.shipping], ["Total paid", pay.total != null ? pay.total : o.total]]
    .map(([k, v], i) => '<tr class="' + (i === 2 ? "tot" : "") + '"><td></td><td></td><td></td><td class="r">' + k + '</td><td class="mono r">' + money(v) + "</td></tr>").join("") +
    (c.refund ? '<tr><td></td><td></td><td class="r" colspan="2">' + refundLabel(c) + '</td><td class="mono r">' + refundAmt(c) + "</td></tr>" : "") + "</tfoot>";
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
const CLASSIC_ROOM = {
  letter: { first: { end: 380, more: 500 }, next: { end: 620, more: 760 } },
  half: { first: { end: 190, more: 285 }, next: { end: 255, more: 350 } },
  label4x6: { first: { end: 215, more: 345 }, next: { end: 300, more: 420 } }
};
function classic(o, opts) {
  const c = context(o, opts);
  const lab = c.size === "label4x6";
  const half = c.size === "half";
  // A 4x6 label has room for three columns: the set and condition go under the name.
  const labSub = l => [classicSub(l), condOf(l)].join(" · ");
  const head = lab ? cols(["Qty", "Item", "Total"], [12, 66, 22], [2])
    : cols(["Qty", "Item", "Set", "Condition", "Each", "Total"], [8, 46, 12, 16, 9, 9], [4, 5]);
  const row = lab
    ? l => '<tr><td class="mono">' + esc(l.qty) + "</td><td><b>" + esc(l.name) + '</b><span class="sub">' + esc(labSub(l)) + "</span>" + noteHtml(l) + "</td>" +
      '<td class="mono r">' + money(lineTotal(l)) + "</td></tr>"
    : l => '<tr><td class="mono">' + esc(l.qty) + "</td><td><b>" + esc(l.name) + '</b><span class="sub">' + esc(classicSub(l)) + "</span>" + noteHtml(l) + "</td>" +
      '<td class="mono">' + esc(setOf(l)) + "</td><td>" + esc(condOf(l)) + '</td><td class="mono r">' + money(l.unitPrice) +
      '</td><td class="mono r">' + money(lineTotal(l)) + "</td></tr>";
  const blanks = lab ? 1 : 4;
  const foot = "<tfoot>" + [["Subtotal", c.pay.subtotal], ["Shipping", c.pay.shipping], ["Total paid", c.pay.total]]
    .map(([k, v], i) => '<tr class="' + (i === 2 ? "tot" : "") + '">' + "<td></td>".repeat(blanks) + '<td class="r">' + k +
      '</td><td class="mono r">' + money(v) + "</td></tr>").join("") +
    (c.refund ? "<tr>" + "<td></td>".repeat(lab ? blanks : blanks - 2) + '<td class="r"' + (lab ? "" : ' colspan="3"') + ">" + refundLabel(c) +
      '</td><td class="mono r">' + refundAmt(c) + "</td></tr>" : "") + "</tfoot>";
  const height0 = lab ? l => 8 + 16 * wraps(l.name, 34) + 13 * wraps(labSub(l), 52)
    : half ? l => 10 + 18 * wraps(l.name, 40) + 16 * wraps(classicSub(l), 52)
    : l => 14 + 20 * wraps(l.name, 40) + 17 * wraps(classicSub(l), 52);
  const height = l => height0(l) + noteH(c, l, lab ? 34 : 40);
  const refundPx = c.refund ? (lab ? 18 : half ? 22 : 28) : 0;
  const addr = addressLines(c.ship);
  // Sheet one's top: half sheet, three columns side by side (the order's own is 110px);
  // label, the store over the ship-to and order columns (115px as the table assumes).
  const top = half ? Math.max(24 * wraps(c.store, 21) + 17 * linesIn(c.ret, 34), 18 + 18 * linesIn(addr, 28), 110) - 110
    : lab ? Math.max(20 * wraps(c.store, 22) + 12.5 * linesIn(c.ret, 38), 31) + Math.max(13 + 14.3 * linesIn(addr, 25), 70) - 115 : 0;
  const pages = paginateBy(c.byName, height, c.size === DEFAULT_SIZE ? lessRoom(CLASSIC_ROOM.letter, { end: refundPx })
    : lessRoom(roomFor(c, CLASSIC_ROOM), { first: top, next: contLess(c), end: refundPx }));
  const n = pages.length;
  const itemsLine = c.items + " item" + (c.items === 1 ? "" : "s") + " on " + c.lines.length + " line" + (c.lines.length === 1 ? "" : "s");
  const firstTop = i => lab
    ? '<div class="hd"><div><div class="store">' + esc(c.store) + '</div><div class="addr">' + c.ret.map(esc).join("<br>") + "</div></div>" +
      '<div class="dc"><div class="k">Packing slip</div><div class="ord mono">#' + esc(c.label) + "</div></div></div>" +
      '<div class="two"><div><h3>Ship to</h3>' + addressLines(c.ship).map(esc).join("<br>") + "</div>" +
      "<div><h3>Order</h3>" + [c.placed ? "Placed " + esc(c.placed) : "", esc(c.method), itemsLine, pageOf(i, n)].filter(Boolean).join("<br>") + "</div></div>"
    : half
    ? '<div class="hd"><div><div class="store">' + esc(c.store) + '</div><div class="addr">' + c.ret.map(esc).join("<br>") + "</div></div>" +
      "<div><h3>Ship to</h3>" + addressLines(c.ship).map(esc).join("<br>") + "</div>" +
      '<div class="dc"><div class="k">Packing slip</div><div class="ord mono">#' + esc(c.label) + '</div><div class="mut">' +
      [c.placed ? "Placed " + esc(c.placed) : "", c.method ? esc(c.method) + (c.tracked ? ", tracked" : "") : "", itemsLine, pageOf(i, n)].filter(Boolean).join("<br>") +
      "</div></div></div>"
    : null;
  return pages.map((rows, i) => {
    const last = i === n - 1;
    const top = i === 0 && (lab || half) ? firstTop(i) : i === 0
      ? '<div class="hd"><div><div class="store">' + esc(c.store) + '</div><div class="addr">' + c.ret.map(esc).join("<br>") + "</div></div>" +
        '<div class="dc"><div class="k">Packing slip</div><div class="ord mono">#' + esc(c.label) + '</div><div class="mut">' +
        (c.placed ? "Placed " + esc(c.placed) + "<br>" : "") + "Sold on Mana Pool" + (n > 1 ? "<br>" + pageOf(i, n) : "") + "</div></div></div>" +
        '<div class="three"><div><h3>Ship to</h3>' + addressLines(c.ship).map(esc).join("<br>") + "</div>" +
        "<div><h3>Shipping</h3>" + (c.method ? esc(c.method) + "<br>" + (c.tracked ? "Tracking number included" : "Letter mail, no tracking") : "—") + "</div>" +
        "<div><h3>In this package</h3>" + c.items + " item" + (c.items === 1 ? "" : "s") + " on " + c.lines.length + " line" + (c.lines.length === 1 ? "" : "s") +
        "<br>Order " + esc(c.label) + "</div></div>"
      : contHead(c, i, n);
    const end = !last ? more(i, n) : lab
      ? '<div class="ty"><b>Thank you for your order.</b> Every card was checked against its listed condition. Questions? Message us through Mana Pool, order ' +
        esc(c.label) + ".</div>" + c.gl
      : '<div class="ty"><div><b>Thank you for your order.</b> Every card was checked against its listed condition before it was packed.</div>' +
        '<div class="r">Questions? Message us through<br>Mana Pool, order ' + esc(c.label) + ".</div></div>" + c.gl;
    return '<div class="' + pgClass(c, "fx dz-classic") + '">' + top + '<table class="tb">' + head + "<tbody>" + rows.map(row).join("") + "</tbody>" +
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
  ".dz-classic .ty .r{flex:none}" +
  ".dz-classic.sz-half{padding:28px 48px 34px;gap:12px}" +
  ".dz-classic.sz-half .hd{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr) minmax(0,1fr);gap:24px;border-bottom:3px solid #000;padding-bottom:10px;font-size:13px}" +
  ".dz-classic.sz-half .store{font-size:20px}.dz-classic.sz-half .addr{margin-top:2px;font-size:12px}.dz-classic.sz-half .dc .ord{font-size:20px}" +
  ".dz-classic.sz-half h3{font-size:12px;font-weight:600;color:#333;margin-bottom:2px}" +
  ".dz-classic.sz-half .tb th{padding:4px 8px}.dz-classic.sz-half .tb td{padding:4px 8px;font-size:13px}.dz-classic.sz-half .tb tfoot td{padding:2px 8px}" +
  ".dz-classic.sz-half .tb tfoot tr:first-child td{padding-top:6px}.dz-classic.sz-half .tb tfoot .tot td{font-size:14px}" +
  ".dz-classic.sz-half .ty{padding-top:8px;font-size:12px}" +
  ".dz-classic.sz-label4x6{padding:14px 16px;gap:8px}" +
  ".dz-classic.sz-label4x6 .hd{padding-bottom:6px;border-bottom-width:2px;gap:8px}" +
  ".dz-classic.sz-label4x6 .store{font-size:15px}.dz-classic.sz-label4x6 .addr{margin-top:1px;font-size:10px;line-height:1.25}" +
  ".dz-classic.sz-label4x6 .dc .k{font-size:10px}.dz-classic.sz-label4x6 .dc .ord{font-size:14px}" +
  ".dz-classic.sz-label4x6 .two{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:10px;font-size:11px;line-height:1.3}" +
  ".dz-classic.sz-label4x6 h3{font-size:10px;font-weight:600;color:#333;border-bottom:1px solid #000;margin-bottom:2px}" +
  ".dz-classic.sz-label4x6 .tb th{padding:2px 4px;border-bottom-width:1.5px}.dz-classic.sz-label4x6 .tb td{padding:3px 4px;font-size:11.5px;line-height:1.3}" +
  ".dz-classic.sz-label4x6 .tb tfoot td{padding:1px 4px;font-size:11px}.dz-classic.sz-label4x6 .tb tfoot tr:first-child td{padding-top:4px}" +
  ".dz-classic.sz-label4x6 .tb tfoot .tot td{font-size:12.5px}.dz-classic.sz-label4x6 .tb tfoot .tot td:nth-child(n+2){border-top:2px solid #000;padding-top:3px}" +
  ".dz-classic.sz-label4x6 .ty{display:block;padding-top:6px;font-size:10.5px;line-height:1.3}";

/* ------------------------------ Packer's checklist ------------------------------ */

function checklist(o, opts) {
  const c = context(o, opts);
  const lines = c.onTicket ? c.lines.slice().sort(walkOrder) : c.byName;
  const lab = c.size === "label4x6";
  const half = c.size === "half";
  // A 4x6 label: set, condition, finish and language go under the card's name.
  const head = lab ? cols(["Got", "Qty", "Card", "Pull from"], [10, 13, 52, 25])
    : cols(["Got", "Qty", "Card", "Set · #", "Cond", "Finish · lang", "Pull from"], [6, 8, 33, 12, 9, 13, 19]);
  const row = lab
    ? l => "<tr><td>" + box + "</td><td>" + qtyBadge(l.qty) + "</td><td><b>" + esc(l.name) + '</b><span class="sub mono">' +
      esc(setOf(l)) + (numOf(l) ? " " + esc(numOf(l)) : "") + " · <b>" + esc(condShort(l)) + "</b> " + shortTags(l).map(tag).join("") +
      "</span>" + noteHtml(l) + '</td><td class="mono">' + esc(pullText(l)) + "</td></tr>"
    : l => "<tr><td>" + box + "</td><td>" + qtyBadge(l.qty) + "</td><td><b>" + esc(l.name) + "</b>" + noteHtml(l) + "</td>" +
      '<td class="mono">' + esc(setOf(l)) + (numOf(l) ? " " + esc(numOf(l)) : "") + '</td><td class="mono"><b>' + esc(condShort(l)) + "</b></td>" +
      "<td>" + (extrasOf(l).map(tag).join("") || '<span class="mut">—</span>') + '</td><td class="mono">' + esc(pullText(l)) + "</td></tr>";
  // A row's lines: the tallest cell. A set number over 8 characters wraps in
  // its column, and each finish or language tag sits on a line of its own
  // (one over 9 characters, "Etched foil", takes two).
  const rowLines = l => Math.max(wraps(l.name, 26), wraps(pullText(l), 13), wraps(setOf(l) + (numOf(l) ? " " + numOf(l) : ""), 8),
    extrasOf(l).reduce((n, x) => n + (x.length > 9 ? 2 : 1), 0));
  const labSub = l => setOf(l) + " " + numOf(l) + " · " + condShort(l) + " " + shortTags(l).join("  ");
  // #600: a short line's note sits under the card's name.
  const height = lab ? l => 9 + Math.max(16 * wraps(l.name, 22) + 13 * wraps(labSub(l), 28) + noteH(c, l, 22), 16 * wraps(pullText(l), 11))
    : half ? l => 12 + Math.max(19.6 * rowLines(l), 19.6 * wraps(l.name, 26) + noteH(c, l, 26))
    : l => 19 + Math.max(21 * rowLines(l), 21 * wraps(l.name, 26) + noteH(c, l, 26));
  const room = roomFor(c, {
    letter: { first: { end: 500, more: 590 }, next: { end: 700, more: 790 } },
    half: { first: { end: 200, more: 265 }, next: { end: 290, more: 370 } },
    label4x6: { first: { end: 215, more: 330 }, next: { end: 320, more: 440 } }
  });
  // Label: the mut line (when, ticket, store) wraps under the order number.
  const mut = [c.placed ? "Placed " + c.placed : "", c.onTicket ? "ticket " + c.ticket : "not on a ticket yet", c.store, "Page 1 of 2"].join(" · ");
  const pages = paginateBy(lines, height, lessRoom(room, {
    first: lab ? (wraps(mut, 44) - 2) * 13 + (wraps(c.ship.name || "", 22) - 1) * 15 + (wraps(cityLine(c.ship), 28) - 1) * 14
      : half ? 0 : (wraps(c.ship.name || "", 32) - 1) * 21 + (wraps(mut, 72) - 1) * 20,
    next: contLess(c)
  }));
  const n = pages.length;
  const stops = new Set(c.lines.flatMap(l => (l.pulls || []).map(p => p.name))).size;
  const band = '<div class="band"><div><span class="k">Ships</span><br><b>' + (esc(c.method) || "—") + "</b><br>" +
    (c.method ? (c.tracked ? "Needs a tracking number" : "Stamp, no tracking") : "") + "</div>" +
    '<div><span class="k">Ship to</span><br><b>' + esc(c.ship.name || "") + "</b><br>" + esc(cityLine(c.ship)) + "</div></div>";
  return pages.map((rows, i) => {
    const last = i === n - 1;
    const who = '<div><div class="k">Mana Pool order to pack</div><div class="big mono">' + esc(c.label) + "</div>" +
      '<div class="mut">' + [c.placed ? "Placed " + esc(c.placed) : "", c.onTicket ? "ticket " + esc(c.ticket) : "not on a ticket yet", esc(c.store), pageOf(i, n)]
        .filter(Boolean).join(" · ") + "</div></div>";
    const top = i > 0 ? contHead(c, i, n)
      : half ? '<div class="hd">' + who + band + '<div class="qr">' + qrSvg(sellerUrl(c.id), 84) + "Open on Mana Pool</div></div>"
      : '<div class="hd">' + who + '<div class="qr">' + qrSvg(sellerUrl(c.id), lab ? 68 : 112) + (lab ? "Mana Pool" : "Scan to open on Mana Pool") + "</div></div>" + band;
    const end = last
      ? '<div class="count"><span><b>' + c.items + "</b>item" + (c.items === 1 ? "" : "s") + "</span><span><b>" + c.lines.length + "</b>line" +
        (c.lines.length === 1 ? "" : "s") + "</span>" + (c.onTicket ? "<span><b>" + stops + "</b>stop" + (stops === 1 ? "" : "s") + ", in walk order</span>" : "") + "</div>" +
        '<div class="sg"><div>Picked by</div><div>Packed by</div><div>Weight (oz)</div><div>Tracking number</div></div>' + c.gl
      : more(i, n);
    return '<div class="' + pgClass(c, "fx dz-checklist") + '">' + top + '<table class="tb">' + head + "<tbody>" + rows.map(row).join("") + "</tbody></table>" + end + "</div>";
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
  ".dz-checklist .sg{grid-template-columns:repeat(4,minmax(0,1fr))}" +
  ".dz-checklist.sz-half{padding:26px 48px 34px;gap:12px}.dz-checklist.sz-half .hd{gap:18px;align-items:stretch}" +
  ".dz-checklist.sz-half .hd>div:first-child{flex:none;max-width:300px}.dz-checklist.sz-half .big{font-size:34px;margin:2px 0 4px}" +
  ".dz-checklist.sz-half .mut{font-size:12.5px}.dz-checklist.sz-half .band{flex:1;align-self:flex-start}.dz-checklist.sz-half .band>div{padding:6px 10px;font-size:13px}" +
  ".dz-checklist.sz-half .band b{font-size:15px}.dz-checklist.sz-half .qr{font-size:11px}" +
  ".dz-checklist.sz-half .tb th{padding:4px 6px}.dz-checklist.sz-half .tb td{padding:5px 6px;font-size:14px}.dz-checklist.sz-half .ck{width:16px;height:16px}" +
  ".dz-checklist.sz-half .count{font-size:13px;gap:24px}.dz-checklist.sz-half .count b{font-size:18px}.dz-checklist.sz-half .sg div{height:30px}" +
  ".dz-checklist.sz-label4x6{padding:14px 16px;gap:7px}.dz-checklist.sz-label4x6 .hd{gap:10px}" +
  ".dz-checklist.sz-label4x6 .k{font-size:10px}.dz-checklist.sz-label4x6 .big{font-size:25px;margin:2px 0 3px}.dz-checklist.sz-label4x6 .mut{font-size:10px;line-height:1.3}" +
  ".dz-checklist.sz-label4x6 .qr{font-size:9.5px}.dz-checklist.sz-label4x6 .band{border-width:2px}" +
  ".dz-checklist.sz-label4x6 .band>div{padding:3px 7px;font-size:10.5px;line-height:1.3}.dz-checklist.sz-label4x6 .band>div+div{border-left-width:2px}" +
  ".dz-checklist.sz-label4x6 .band b{font-size:12px}" +
  ".dz-checklist.sz-label4x6 .tb th{padding:2px 3px;border-bottom-width:1.5px}.dz-checklist.sz-label4x6 .tb td{padding:3px 3px;font-size:12px;line-height:1.3}" +
  ".dz-checklist.sz-label4x6 .tb td .sub{font-size:10px;color:#000;margin-top:1px}" +
  ".dz-checklist.sz-label4x6 .count{font-size:11px;gap:14px}.dz-checklist.sz-label4x6 .count b{font-size:14px;margin-right:3px}" +
  ".dz-checklist.sz-label4x6 .sg{grid-template-columns:repeat(2,minmax(0,1fr))}";

/* ------------------------------ Thank-you note ------------------------------ */

const thanksSub = l => (isSealed(l) ? ["Sealed · " + setOf(l)] : [setOf(l) + (l.collector ? " #" + l.collector : "") + " · " + condOf(l)]).concat(extrasOf(l)).join(" · ");
function thankYou(o, opts) {
  const c = context(o, opts);
  const item = l => '<li><span class="qn mono">' + esc(l.qty) + "×</span><span><b>" + esc(l.name) + '</b><span class="sub">' + esc(thanksSub(l)) + "</span>" + noteHtml(l) + "</span></li>";
  const lab = c.size === "label4x6";
  const grades = Object.keys(GRADE_WORDS).filter(k => c.lines.some(l => !isSealed(l) && l.condition === k));
  // A 4x6 label stacks the grades, so its last label's room shrinks with each one.
  const gradePx = grades.length ? 18 + 22 * grades.length : 0;
  const room = roomFor(c, {
    letter: { first: { end: 360, more: 600 }, next: { end: 540, more: 760 } },
    half: { first: { end: 195, more: 300 }, next: { end: 240, more: 335 } },
    label4x6: { first: { end: 250 - gradePx, more: 370 }, next: { end: 370 - gradePx, more: 480 } }
  });
  // Half sheet: the side column (ship-to address) stands beside the list,
  // and the end grows with a long store name or narrow grade boxes.
  const gradeLines = grades.length ? Math.max(...grades.map(k => wraps(GRADE_WORDS[k], Math.floor((704 / grades.length - 20) / 6.2)))) : 2;
  const less = c.size !== "half" ? { next: lab ? contLess(c) : 0 } : {
    first: (linesIn(addressLines(c.ship), 36) - 3) * 17.5 + (wraps(c.store + " Mana Pool order 000000-0000000 · Dec 12, 2026", 90) - 1) * 18,
    next: contLess(c),
    end: (wraps(c.store + ". Find more of our cards on Mana Pool. Something not right? Message us through Mana Pool, order 000000-0000000, and we'll make it right.", 100) - 2) * 18 +
      Math.max(0, gradeLines - 2) * 14.3
  };
  // #600: on a label the refund line ends the order with what they paid; on a
  // half sheet, whose side column is full, it ends the list on the last sheet.
  if ((lab || c.size === "half") && c.refund) less.end = (less.end || 0) + (lab ? 17 : 22);
  const pages = paginateBy(c.byName, lab ? l => 7 + 16 * wraps(l.name, 34) + 13 * wraps(thanksSub(l), 52) + noteH(c, l, 34)
    : c.size === "half" ? l => 6 + 17 * wraps(l.name, 46) + 14 * wraps(thanksSub(l), 60) + noteH(c, l, 46)
    : l => 13 + 21 * wraps(l.name, 40) + 17 * wraps(thanksSub(l), 55) + noteH(c, l, 40), lessRoom(room, less));
  const refundRow = c.refund ? '<div class="rf"><span>' + refundLabel(c) + '</span><span class="mono">' + refundAmt(c) + "</span></div>" : "";
  const n = pages.length;
  const gradeBox = !grades.length ? "" : lab
    ? '<div><h3>How we grade</h3><div class="grades">' + grades.map(k => "<div><b>" + CONDITION_NAMES[k] + "</b> " + GRADE_WORDS[k] + "</div>").join("") + "</div></div>"
    : '<div><h3>How we grade</h3><div class="grades" style="grid-template-columns:repeat(' + grades.length + ',minmax(0,1fr))">' +
      grades.map(k => "<div><b>" + CONDITION_NAMES[k] + "</b>" + GRADE_WORDS[k] + "</div>").join("") + "</div></div>";
  const hello = "<div><h1>Thanks for your order" + (c.first ? ", " + esc(c.first) : "") + '.</h1><p class="lede">Everything below was checked against its listed condition before it went in the box.</p></div>';
  const topLine = '<div class="top"><b>' + esc(c.store) + '</b><span class="mono">Mana Pool order ' + esc(c.label) + (c.placed ? " · " + esc(c.placed) : "") + "</span></div>";
  if (lab) {
    // One column: the list, then (last label) what they paid, the grades and the sign-off.
    return pages.map((rows, i) => {
      const last = i === n - 1;
      const list = "<ul>" + rows.map(item).join("") + "</ul>";
      const body = i === 0
        ? topLine + hello + '<div class="sent">Shipping to <b>' + esc(c.ship.name || "") + "</b>, " + esc(cityLine(c.ship)) +
          (c.method ? ", by " + esc(c.method) + (c.tracked ? " with tracking" : "") : "") + (n > 1 ? ". " + pageOf(i, n) : "") + "</div>" + list
        : contHead(c, i, n) + list;
      const end = last
        ? '<div class="pay"><span>Cards <span class="mono">' + money(c.pay.subtotal) + "</span></span><span>Shipping <span class=\"mono\">" + money(c.pay.shipping) +
          '</span></span><span class="tot">You paid <span class="mono">' + money(c.pay.total) + "</span></span></div>" + refundRow + gradeBox +
          '<div class="end"><b>' + esc(c.store) + "</b>. Something not right? Message us through Mana Pool, order " + esc(c.label) + ", and we'll make it right.</div>" + c.gl
        : more(i, n);
      return '<div class="' + pgClass(c, "fx dz-thanks") + '">' + body + end + "</div>";
    });
  }
  // Half sheet: how it's sent goes under the address, and the sign-off is one paragraph.
  const half = c.size === "half";
  const sent = c.method ? esc(c.method) + (c.tracked ? ", with tracking" : "") : "";
  return pages.map((rows, i) => {
    const last = i === n - 1;
    const ul = "<ul>" + rows.map(item).join("") + "</ul>";
    const list = half && last && refundRow ? "<div>" + ul + refundRow + "</div>" : ul;
    const body = i === 0
      ? topLine + hello +
        '<div class="cols">' + list + '<div class="side">' +
        "<div><h3>Shipping to</h3>" + addressLines(c.ship).map(esc).join("<br>") + (half && sent ? '<br><span class="mut">By ' + sent + "</span>" : "") + "</div>" +
        (!half && sent ? "<div><h3>Sent by</h3>" + sent + "</div>" : "") +
        '<div class="pay"><h3>You paid</h3><div><span>Cards and sealed</span><span class="mono">' + money(c.pay.subtotal) + "</span></div>" +
        '<div><span>Shipping</span><span class="mono">' + money(c.pay.shipping) + "</span></div>" +
        '<div class="tot"><span>Total</span><span class="mono">' + money(c.pay.total) + "</span></div>" + (half ? "" : refundRow) + "</div></div></div>"
      : contHead(c, i, n) + list;
    const end = !last ? more(i, n) : half
      ? gradeBox + '<div class="end"><div><b>' + esc(c.store) + "</b>. Find more of our cards on Mana Pool. Something not right? Message us through Mana Pool, order " +
        esc(c.label) + ", and we'll make it right.</div></div>" + c.gl
      : gradeBox + '<div class="end"><div><b>' + esc(c.store) + "</b><br>Find more of our cards on Mana Pool.</div>" +
        '<div class="r">Something not right? Message us through<br>Mana Pool, order ' + esc(c.label) + ", and we'll make it right.</div></div>" + c.gl;
    return '<div class="' + pgClass(c, "fx dz-thanks") + '">' + body + end + "</div>";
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
  ".dz-thanks .end{margin-top:auto;display:flex;justify-content:space-between;align-items:flex-end;gap:24px;font-size:13px}.dz-thanks .end b{font-size:22px}" +
  ".dz-thanks.sz-half{padding:26px 56px 34px;gap:12px}.dz-thanks.sz-half .top{padding-bottom:6px}" +
  ".dz-thanks.sz-half h1{font-size:28px;max-width:none}.dz-thanks.sz-half .lede{font-size:13.5px;max-width:none;margin-top:3px}" +
  ".dz-thanks.sz-half .cols{gap:32px}.dz-thanks.sz-half li{padding:4px 0;font-size:13.5px}.dz-thanks.sz-half .sub{font-size:11.5px}" +
  ".dz-thanks.sz-half .side{font-size:13px;line-height:1.35}.dz-thanks.sz-half .side>div+div{margin-top:10px}.dz-thanks.sz-half h3{font-size:12px;margin-bottom:2px}" +
  ".dz-thanks.sz-half .grades div{padding:5px 10px;font-size:11px;line-height:1.3}.dz-thanks.sz-half .grades b{font-size:12.5px}" +
  ".dz-thanks.sz-half .end{font-size:12px}.dz-thanks.sz-half .end b{font-size:16px}" +
  ".dz-thanks.sz-label4x6{padding:14px 16px;gap:7px}.dz-thanks.sz-label4x6 .top{flex-wrap:wrap;gap:0 8px;padding-bottom:4px;font-size:10px}" +
  ".dz-thanks.sz-label4x6 .top b{font-size:13px}.dz-thanks.sz-label4x6 h1{font-size:21px;max-width:none}" +
  ".dz-thanks.sz-label4x6 .lede{font-size:11px;max-width:none;margin-top:3px;line-height:1.3}.dz-thanks.sz-label4x6 .sent{font-size:11px;line-height:1.3}" +
  ".dz-thanks.sz-label4x6 li{gap:6px;padding:3px 0;font-size:12px;line-height:1.3}.dz-thanks.sz-label4x6 .qn{width:22px}" +
  ".dz-thanks.sz-label4x6 .pay{display:flex;justify-content:space-between;gap:8px;border-top:2px solid #000;padding-top:3px;font-size:11px}" +
  ".dz-thanks.sz-label4x6 .pay .tot{font-weight:700;font-size:12.5px;border:0;margin:0;padding:0}" +
  ".dz-thanks.sz-label4x6 h3{font-size:10.5px;margin-bottom:2px}" +
  ".dz-thanks.sz-label4x6 .grades div{padding:3px 6px;font-size:10px;line-height:1.3}.dz-thanks.sz-label4x6 .grades div+div{border-left:0;border-top:1.5px solid #000}" +
  ".dz-thanks.sz-label4x6 .grades b{display:inline;font-size:10.5px}.dz-thanks.sz-label4x6 .grades{border-width:1.5px}" +
  ".dz-thanks.sz-label4x6 .end{display:block;font-size:10.5px;line-height:1.3}.dz-thanks.sz-label4x6 .end b{font-size:12px}" +
  ".dz-thanks.sz-half .rf{display:flex;justify-content:space-between;gap:8px;font-size:13px;padding-top:4px}" +
  ".dz-thanks.sz-label4x6 .rf{display:flex;justify-content:space-between;gap:8px;font-size:11px;margin-top:-4px}";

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
  // The buyer's half lists by name, the seller's in walk order, and both
  // halves of a sheet hold the same number of lines: a sheet ends where
  // either half runs out of room (#578: one sum over both let the seller's
  // half spill).
  const hA = l => 31 + 18 * (wraps(topText(l), 44) - 1) + noteH(c, l, 44);
  const hB = l => 31 + 18 * (Math.max(wraps(l.name + " " + shortTags(l).join(" "), 30) + noteH(c, l, 30) / 18, wraps(pullText(l), 18)) - 1);
  // #600: the refund line takes a row of the buyer's half's end.
  const room = { end: c.refund ? 214 : 240, more: 280 };
  const counts = [];
  for (let i = 0; i < c.byName.length || !counts.length;) {
    const fits = (j, px) => { let a = 0, b = 0; for (let k = i; k < j; k++) { a += hA(c.byName[k]); b += hB(walk[k]); } return a <= px && b <= px; };
    if (fits(c.byName.length, room.end)) { counts.push(c.byName.length - i); break; }
    let j = i + 1;
    while (j < c.byName.length && fits(j + 1, room.more)) j++;
    if (j >= c.byName.length && j - i > 1) j--;   // never leave the end alone on a sheet
    counts.push(j - i);
    i = j;
  }
  const n = counts.length;
  const chunk = (list, i) => list.slice(counts.slice(0, i).reduce((a, b) => a + b, 0), counts.slice(0, i + 1).reduce((a, b) => a + b, 0));
  const headA = cols(["Qty", "Item", "Set · #", "Condition", "Price"], [8, 48, 14, 20, 10], [4]);
  const rowA = l => '<tr><td class="mono">' + esc(l.qty) + "</td><td><b>" + esc(l.name) + "</b>" +
    (extrasOf(l).length ? ' <span class="mut">· ' + esc(extrasOf(l).join(" · ")) + "</span>" : "") + noteHtml(l) + "</td>" +
    '<td class="mono">' + esc(setOf(l)) + (numOf(l) ? " " + esc(numOf(l)) : "") + "</td><td>" + esc(condOf(l)) + '</td><td class="mono r">' + money(lineTotal(l)) + "</td></tr>";
  const headB = cols(["Got", "Qty", "Card", "Set · #", "Cond", "Pull from"], [7, 9, 40, 14, 9, 21]);
  const rowB = l => "<tr><td>" + box + "</td><td>" + qtyBadge(l.qty) + "</td><td><b>" + esc(l.name) + "</b> " + extrasOf(l).map(tag).join("") + noteHtml(l) + "</td>" +
    '<td class="mono">' + esc(setOf(l)) + (numOf(l) ? " " + esc(numOf(l)) : "") + '</td><td class="mono"><b>' + esc(condShort(l)) + '</b></td><td class="mono">' + esc(pullText(l)) + "</td></tr>";
  return counts.map((_, i) => {
    const last = i === n - 1;
    const pg = n > 1 ? " · " + pageOf(i, n) : "";
    const a = '<div class="half a"><div class="hd"><div><div class="store">' + esc(c.store) + '</div><div class="mut">' + (i ? "Packing list, continued" : "Packing list") +
      ' · Mana Pool order <span class="mono">' + esc(c.label) + "</span>" + (c.placed && !i ? " · placed " + esc(c.placed) : "") + pg + "</div></div>" +
      (i ? "" : '<div class="r"><span class="k">Ship to</span><br>' + esc(c.ship.name || "") + "<br>" + esc(cityLine(c.ship)) + "</div>") + "</div>" +
      '<table class="tb">' + headA + "<tbody>" + chunk(c.byName, i).map(rowA).join("") + "</tbody>" +
      (last ? "<tfoot><tr><td></td><td>" + c.items + " item" + (c.items === 1 ? "" : "s") + " · shipping " + money(c.pay.shipping) +
        '</td><td></td><td class="r">Total paid</td><td class="mono r">' + money(c.pay.total) + "</td></tr>" +
        (c.refund ? '<tr><td></td><td></td><td class="r" colspan="2">' + refundLabel(c) + '</td><td class="mono r">' + refundAmt(c) + "</td></tr>" : "") + "</tfoot>" : "") + "</table>" +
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
const OUT_OF_STOCK = "Out of stock, not in this package";
function pickByBin(o, opts) {
  const c = context(o, opts);
  // One row per bin a line is picked from; what the ticket found nowhere, or
  // every line when there's no ticket, goes under "No bin yet".
  // #600: a line with none of its copies in the package goes under "Out of
  // stock", last; a short line's note shows on its first row only.
  const groups = new Map();
  const add = (name, seq, l, qty, out) => {
    const k = out ? "\u0000out" : name || "";
    if (!groups.has(k)) groups.set(k, { head: out ? OUT_OF_STOCK : name || NO_BIN, seq: name && !out ? seq : Infinity, none: out ? 2 : name ? 0 : 1, rows: [] });
    const g = groups.get(k);
    g.rows.push({ l, qty, note: !!l.short && !noted.has(l) });
    noted.add(l);
  };
  const noted = new Set();
  for (const l of c.byName) {
    if (l.short && !(Number(l.qty) > 0)) { add("", Infinity, l, 0, true); continue; }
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
  const small = c.size !== DEFAULT_SIZE;
  const pages = groupPages(paginateBy(items, it => it.head ? (c.size === "label4x6" ? 22 : 26)
    : (it.row.note ? noteH(c, it.row.l, c.size === "label4x6" ? 30 : 75) : 0) + (c.size === "label4x6" ? 34 + 15 * (wraps(it.row.l.name + " " + shortTags(it.row.l).join(" "), 30) - 1)
    : 39 + 17 * (wraps(it.row.l.name + " " + shortTags(it.row.l).join(" "), 75) - 1)), lessRoom(roomFor(c, {
    letter: { first: { end: 700, more: 750 }, next: { end: 790, more: 840 } },
    half: { first: { end: 285, more: 310 }, next: { end: 365, more: 390 } },
    label4x6: { first: { end: 360, more: 400 }, next: { end: 425, more: 460 } }
  }), { next: small ? contLess(c) : 0 })));
  const n = pages.length;
  const cards = c.items;
  const place = esc([c.ship.city, c.ship.state].filter(Boolean).join(", "));
  const ticket = c.onTicket ? "Ticket " + esc(c.ticket) : "Not on a ticket yet";
  return pages.map((its, i) => {
    const last = i === n - 1;
    const rows = its.map(it => it.head
      ? "<tr class='bin'><td colspan='3'>" + esc(it.head) + (it.cont ? " (continued)" : "") + "</td></tr>"
      : "<tr><td class='c'><span class='bx'></span></td><td class='q'>" + cqty(it.row.qty) + "</td><td><div class='nm'>" + esc(it.row.l.name) +
        shortTags(it.row.l).map(ctag).join("") + "</div>" + (it.row.note ? noteHtml(it.row.l) : "") + "<div class='det'>" + esc(det(it.row.l)) + "</div></td></tr>").join("");
    // Half sheet and label: the same facts on three lines, beside a smaller QR.
    const who = small
      ? "<b>" + esc(c.ship.name || "") + "</b><br>" + [place, esc(c.method)].filter(Boolean).join(" · ") + "<br>" +
        [c.placed ? "Placed " + esc(c.placed) : "", ticket].filter(Boolean).join(" · ")
      : "<b>" + esc(c.ship.name || "") + "</b><br>" + place + (c.method ? "<br>" + esc(c.method) : "") +
        (c.placed ? "<br>Placed " + esc(c.placed) : "") + "<br>" + ticket;
    const top = i === 0
      ? "<div class='band'><div><div class='k'>" + esc(c.store) + " · Mana Pool order</div><div class='ord'>" + esc(c.label) + "</div></div>" +
        "<div class='cnt'>" + cards + " CARD" + (cards === 1 ? "" : "S") + "<br>" + c.lines.length + " LINE" + (c.lines.length === 1 ? "" : "S") + "</div></div>" +
        "<div class='hd'><div class='qr'>" + qrSvg(sellerUrl(c.id), small ? 54 : 67) + "</div><div class='who'>" + who + "</div></div>"
      : contHead(c, i, n);
    const end = last ? "<div class='sign'><span>Packed by</span><span>Checked by</span></div>" + c.gl : more(i, n);
    return '<div class="' + pgClass(c, "fx cl dz-bybin") + '">' + top + "<table>" + rows + "</table>" + end + "</div>";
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
  ".dz-bybin .sign{display:flex;gap:1em;margin-top:.9em;font-size:.85em}.dz-bybin .sign span{flex:1;border-top:1px solid #000;padding-top:.15em}" +
  ".dz-bybin.sz-half .band{margin-bottom:.6em}.dz-bybin.sz-label4x6 .band{margin-bottom:.5em}.dz-bybin.sz-label4x6 .band .k{font-size:.8em;letter-spacing:.04em}" +
  ".dz-bybin.sz-label4x6 .band .ord{font-size:1.75em}.dz-bybin.sz-label4x6 .hd{margin-bottom:.4em;gap:.6em}.dz-bybin.sz-label4x6 .hd .who{line-height:1.3}" +
  ".dz-bybin.sz-label4x6 td.q{width:2.2em}";

/* ------------------------------ Store receipt ------------------------------ */

function receipt(o, opts) {
  const c = context(o, opts);
  const det = l => [setOf(l) + (numOf(l) ? " " + numOf(l) : ""), condShort(l)].concat(shortTags(l).map(t => t === "ETCHED" ? "ETCH" : t)).join(" ");
  const item = l => "<div class='item'><div class='n'>" + (Number(l.qty) > 1 || l.short ? esc(l.qty) + " × " : "") + esc(l.name) + "</div>" + noteHtml(l) +
    "<div class='row'><span>" + esc(det(l)) + "</span><span>" + money(lineTotal(l)) + "</span></div></div>";
  // Half sheet: the receipt runs down two columns side by side (one long
  // column of twice the height, less a row lost at the break).
  const nm = l => (Number(l.qty) > 1 || l.short ? l.qty + " × " : "") + l.name;
  const pages = paginateBy(c.byName, c.size === "label4x6" ? l => 35 + 15 * (wraps(nm(l), 46) - 1) + noteH(c, l, 46)
    : c.size === "half" ? l => 39 + 16 * (wraps(nm(l), 40) - 1) + noteH(c, l, 40)
    : l => 42 + 18 * (wraps(nm(l), 46) - 1) + noteH(c, l, 46), lessRoom(roomFor(c, {
    letter: { first: { end: 470, more: 680 }, next: { end: 600, more: 800 } },
    half: { first: { end: 450, more: 660 }, next: { end: 560, more: 780 } },
    label4x6: { first: { end: 150, more: 345 }, next: { end: 265, more: 470 } }
  }), c.size !== "label4x6" ? { end: c.refund ? 20 : 0 } : {
    // Label: the centred store name, the ship-to lines and the thanks line wrap.
    first: (wraps(c.store, 32) - 1) * 21 + (linesIn(addressLines(c.ship), 46) - 3) * 15,
    next: (wraps(c.store, 32) - 1) * 21,
    end: (wraps("Thanks for buying from " + c.store + ".", 46) - 1) * 15 + (c.refund ? 17 : 0)
  }));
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
        (c.refund ? "<div class='row'><span>" + refundLabel(c) + "</span><span>" + refundAmt(c) + "</span></div>" : "") +
        "<div class='row'><span>Cards</span><span>" + c.items + "</span></div><div class='rule'></div>" +
        "<div class='ctr'>Thanks for buying from " + esc(c.store) + ".</div>" +
        "<div class='qr'>" + qrSvg(buyerUrl(c.id), 62) + "</div><div class='ctr sm'>Your order on Mana Pool</div>"
      : "<div class='rule'></div><div class='ctr'>Continued on the next page.</div>";
    // The top and the end each stay whole in one column (half sheet).
    return '<div class="' + pgClass(c, "cl dz-receipt") + '"><div class="col"><div class="keep">' + top + "</div>" + rows.map(item).join("") +
      '<div class="keep">' + end + "</div></div>" + (last ? c.gl : "") + "</div>";
  });
}
const RECEIPT_CSS = ".dz-receipt .col{width:403px;margin:0 auto;font:14px/1.25 'IBM Plex Mono',Consolas,monospace}" +
  ".dz-receipt .ctr{text-align:center}.dz-receipt .store{font:700 1.45em 'IBM Plex Sans',Arial;letter-spacing:.01em}" +
  ".dz-receipt .rule{border-top:1.5px dashed #000;margin:.5em 0}.dz-receipt .rule.solid{border-top:2px solid #000}" +
  ".dz-receipt .row{display:flex;justify-content:space-between;gap:.6em}.dz-receipt .row span:last-child{white-space:nowrap}" +
  ".dz-receipt .item{margin:.25em 0}.dz-receipt .item .n{font-weight:600}.dz-receipt .big{font-size:1.25em;font-weight:600}" +
  ".dz-receipt .qr{width:62px;height:62px;margin:.35em auto 0}.dz-receipt .qr svg{display:block}.dz-receipt .sm{font-size:.85em;margin-top:.3em}" +
  ".dz-receipt.sz-half .col{width:auto;height:468px;font-size:13px;column-count:2;column-gap:48px;column-fill:auto;column-rule:1.5px dashed #000}" +
  ".dz-receipt.sz-half .item,.dz-receipt.sz-half .row,.dz-receipt.sz-half .keep{break-inside:avoid}" +
  ".dz-receipt.sz-label4x6 .col{width:auto;font-size:12px}.dz-receipt.sz-label4x6 .store{font-size:1.4em}.dz-receipt.sz-label4x6 .rule{margin:.4em 0}" +
  ".dz-receipt.sz-label4x6 .item{margin:.2em 0}.dz-receipt.sz-label4x6 .qr{width:56px;height:56px;margin-top:.25em}.dz-receipt.sz-label4x6 .qr svg{width:56px;height:56px}";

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
  const lab = c.size === "label4x6";
  const pages = groupPages(paginateBy(items, it => it.head ? (lab ? 26 : 31)
    : (Number(it.row.qty) > 1 ? 6 : 0) + noteH(c, it.row, lab ? 32 : 62) + (lab ? 22 + 15 * (wraps(it.row.name + " " + shortTags(it.row).join(" "), 32) - 1)
    : 24 + 17 * (wraps(it.row.name + " " + shortTags(it.row).join(" "), 62) - 1)), lessRoom(roomFor(c, {   // a ×N badge makes a row taller
    letter: { first: { end: 640, more: 700 }, next: { end: 770, more: 830 } },
    half: { first: { end: 270, more: 330 }, next: { end: 325, more: 385 } },
    label4x6: { first: { end: 240, more: 345 }, next: { end: 370, more: 470 } }
  }), c.size !== "half" ? { next: lab ? contLess(c) : 0 } : {
    // Half sheet: the header (store over the order box) beside the ship-to box, 83px as assumed.
    first: Math.max(19 * wraps(c.store, 34) + 48, 31 + 17.5 * linesIn(addressLines(c.ship), 38)) - 83,
    next: contLess(c)
  })));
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
        html += "<tr><td class='no'>" + (numOf(l) ? "#" + esc(numOf(l)) : "") + "</td><td>" + esc(l.name) + shortTags(l).map(ctag).join("") + noteHtml(l) + "</td>" +
          "<td class='cd'>" + esc(condShort(l)) + "</td><td class='q'>" + cqty(l.qty) + "</td></tr>";
      }
    }
    if (open) html += "</table>";
    const hdr = "<div class='hdr'><div class='store'>" + esc(c.store) + "<small>PACKING SLIP · MANA POOL" + (c.placed ? " · " + esc(c.placed.toUpperCase()) : "") +
      (n > 1 ? " · " + pageOf(i, n).toUpperCase() : "") + "</small></div><div class='ordbox'>" + esc(c.label) + "</div></div>";
    const shipto = "<div class='shipto'><div class='k'>SHIP TO</div><div class='addr'>" + addressLines(c.ship).map(esc).join("<br>") + "</div></div>";
    // Half sheet: the ship-to box sits beside the header instead of under it.
    const top = i > 0 ? contHead(c, i, n) : c.size === "half" ? "<div class='tops'>" + hdr + shipto + "</div>" : hdr + shipto;
    const end = last
      ? "<div class='sum'><span>" + c.lines.length + " LINE" + (c.lines.length === 1 ? "" : "S") + "</span><span>" + c.items + " CARD" + (c.items === 1 ? "" : "S") + "</span></div>" +
        "<div class='foot'>Thanks for buying from " + esc(c.store) + ". Anything not right? Message us through Mana Pool, order " + esc(c.label) + ".</div>" + c.gl
      : more(i, n);
    return '<div class="' + pgClass(c, "fx cl dz-byset") + '">' + top + html + end + "</div>";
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
  ".dz-byset .sum{display:flex;justify-content:space-between;margin-top:.6em;font:600 .95em 'IBM Plex Mono',monospace;border-top:3px solid #000;padding-top:.3em}" +
  ".dz-byset.sz-half .tops{display:flex;gap:1.5em;align-items:stretch;margin-bottom:.3em}" +
  ".dz-byset.sz-half .tops .hdr{flex:0 0 46%;flex-direction:column;align-items:flex-start;justify-content:space-between;margin:0}" +
  ".dz-byset.sz-half .tops .shipto{flex:1;margin:0}.dz-byset.sz-half .shipto .addr{font-size:1.05em}" +
  ".dz-byset.sz-label4x6 .hdr{flex-wrap:wrap;margin-bottom:.45em}.dz-byset.sz-label4x6 .store small{font-size:.8em;letter-spacing:0}" +
  ".dz-byset.sz-label4x6 .ordbox{font-size:1.2em;border-width:2px}.dz-byset.sz-label4x6 .shipto{border-width:2px;padding:.35em .5em;margin-bottom:.4em}" +
  ".dz-byset.sz-label4x6 .shipto .k{font-size:.8em}.dz-byset.sz-label4x6 .shipto .addr{font-size:1.08em}" +
  ".dz-byset.sz-label4x6 .foot{margin-top:.6em;padding-top:.4em;font-size:.88em;line-height:1.3}";

/* ------------------------------ Short thank-you ------------------------------ */

function shortThanks(o, opts) {
  const c = context(o, opts);
  const item = l => "<li><span class='bx'></span><span class='tx'>" + (Number(l.qty) > 1 || l.short ? "<b>" + esc(l.qty) + " ×</b> " : "") + esc(l.name) +
    shortTags(l).map(ctag).join("") + noteHtml(l) + (l.short ? "" : "<br>") + "<small>" + esc(setOf(l) + (numOf(l) ? " #" + numOf(l) : "") + " · " + condOf(l)) + "</small></span></li>";
  const pages = paginateBy(c.byName, c.size === "label4x6" ? l => 34 + 15 * (wraps(l.name + " " + shortTags(l).join(" "), 34) - 1) + noteH(c, l, 34)
    : l => 38 + 17 * (wraps(l.name + " " + shortTags(l).join(" "), 80) - 1) + noteH(c, l, 80), lessRoom(roomFor(c, {
    letter: { first: { end: 720, more: 770 }, next: { end: 770, more: 820 } },
    half: { first: { end: 325, more: 345 }, next: { end: 360, more: 380 } },
    label4x6: { first: { end: 315, more: 405 }, next: { end: 355, more: 440 } }
  }), { next: c.size === DEFAULT_SIZE ? 0 : contLess(c) }));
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
    return '<div class="' + pgClass(c, "fx cl dz-short") + '">' + top + head + "<ul>" + rows.map(item).join("") + "</ul>" + end + "</div>";
  });
}
const SHORT_CSS = ".dz-short .hi{font:700 2em 'IBM Plex Sans',Arial;line-height:1.05;margin:.1em 0 .35em}" +
  ".dz-short .from{font:600 .78em 'IBM Plex Mono',monospace;letter-spacing:.08em;text-transform:uppercase}" +
  ".dz-short .msg{font-size:1.02em;margin-bottom:.8em}" +
  ".dz-short .k{font:600 .75em 'IBM Plex Mono',monospace;letter-spacing:.08em;text-transform:uppercase;border-bottom:2px solid #000;padding-bottom:.15em;margin-bottom:.15em;display:flex;justify-content:space-between}" +
  ".dz-short ul{list-style:none;margin:0;padding:0}.dz-short li{display:flex;gap:.5em;padding:.22em 0;border-bottom:1px dotted #000}" +
  ".dz-short li .tx{flex:1}.dz-short li .tx small{font:.85em 'IBM Plex Mono',monospace}" +
  ".dz-short .help{margin-top:.8em;border:1.5px solid #000;padding:.45em .55em;font-size:.92em}" +
  ".dz-short.sz-half .hi{font-size:1.6em;margin:.05em 0 .2em}.dz-short.sz-half .msg{margin-bottom:.5em}" +
  ".dz-short.sz-label4x6 .from{font-size:.8em;letter-spacing:0}.dz-short.sz-label4x6 .hi{font-size:1.75em;margin:.1em 0 .25em}" +
  ".dz-short.sz-label4x6 .msg{font-size:.95em;line-height:1.3;margin-bottom:.6em}.dz-short.sz-label4x6 .k{font-size:.8em;letter-spacing:.04em}" +
  ".dz-short.sz-label4x6 .help{font-size:.9em;line-height:1.3;padding:.35em .5em}";

/* ------------------------------ The registry ------------------------------ */

/* Paper sizes, in the order Settings lists them. width/height in px at 96 per inch. */
const SIZES = [
  { id: "letter", name: "Letter sheet", width: 816, height: 1056 },
  // Drawn 8.5 x 5.5 in; prints two to a Letter sheet (pairHalves).
  { id: "half", name: "Half sheet", width: 816, height: 528 },
  { id: "label4x6", name: "4 × 6 label", width: 384, height: 576 }
];
/* Designs, in the order Settings lists them. prices: shows what the buyer
   paid; bins: shows where lines are picked from. sizes: the paper sizes it
   draws (#578 drafts, until the owner picks). Window envelope is Letter only
   (it folds for a #10 window envelope), and Half and half too (it already is
   one order split over a Letter sheet's two halves). */
const ALL = ["letter", "half", "label4x6"];
const DESIGNS = [
  { id: "window", name: "Window envelope", sizes: ["letter"], prices: true, bins: false, build: windowEnvelope, css: "" },
  { id: "classic", name: "Classic invoice", sizes: ALL, prices: true, bins: false, build: classic, css: CLASSIC_CSS },
  { id: "checklist", name: "Packer's checklist", sizes: ALL, prices: false, bins: true, build: checklist, css: CHECKLIST_CSS },
  { id: "thanks", name: "Thank-you note", sizes: ALL, prices: true, bins: false, build: thankYou, css: THANKS_CSS },
  { id: "halves", name: "Half and half", sizes: ["letter"], prices: true, bins: true, build: halves, css: HALVES_CSS },
  { id: "bybin", name: "Pick by bin", sizes: ALL, prices: false, bins: true, build: pickByBin, css: BYBIN_CSS, cloud: true },
  { id: "receipt", name: "Store receipt", sizes: ALL, prices: true, bins: false, build: receipt, css: RECEIPT_CSS, cloud: true },
  { id: "byset", name: "Sorted by set", sizes: ALL, prices: false, bins: false, build: bySet, css: BYSET_CSS, cloud: true },
  { id: "short", name: "Short thank-you", sizes: ALL, prices: false, bins: false, build: shortThanks, css: SHORT_CSS, cloud: true }
];
const DEFAULT_SIZE = "letter";
const DEFAULT_DESIGN = "window";
const sizeOf = id => SIZES.find(s => s.id === id) || null;
const designOf = id => DESIGNS.find(d => d.id === id) || null;

/* One order's slip in the account's size and design: the HTML of each sheet
   (each half sheet on its own; pairHalves puts them two to a Letter sheet).
   A design that doesn't come in the size gives way to that size's first. */
function slipPages(o, opts) {
  opts = opts || {};
  const size = sizeOf(opts.size) ? opts.size : DEFAULT_SIZE;
  let d = designOf(opts.design) || designOf(DEFAULT_DESIGN);
  if (!d.sizes.includes(size)) d = DESIGNS.find(x => x.sizes.includes(size));
  return d.build(o, Object.assign({}, opts, { size }));
}

/* Half sheets, in order, two to a Letter sheet with a cut line between.
   An odd one out leaves the lower half blank. */
function pairHalves(halves) {
  const out = [];
  for (let i = 0; i < halves.length; i += 2) {
    out.push('<div class="sheet2"><div style="position:absolute;left:0;top:0">' + halves[i] + "</div>" +
      (halves[i + 1] ? '<div style="position:absolute;left:0;top:528px">' + halves[i + 1] + "</div>" : "") +
      '<div class="cut2"></div><div class="sc2">' + SCISSORS + "</div></div>");
  }
  return out;
}

/* The styles for sheets of these designs (Window envelope's always come),
   at a paper size (Letter when left out). */
function slipCss(designIds, size) {
  const used = DESIGNS.filter(d => d.css && (designIds || []).includes(d.id));
  const page = size === "label4x6" ? "@page{size:4in 6in;margin:0}" : "";
  if (!used.length) return CSS + SIZE_CSS + page;
  return CSS + KIT + (used.some(d => d.cloud) ? CLOUD : "") + SIZE_CSS + used.map(d => d.css).join("") + page;
}

module.exports = {
  CONDITION_NAMES, FINISH_NAMES, LANG_NAMES, SIZES, DESIGNS, DEFAULT_SIZE, DEFAULT_DESIGN,
  sizeOf, designOf, buyerUrl, sellerUrl, fontCss, slipCss, slipPages, pairHalves, paginate, paginateBy, rowPx, pullText
};
