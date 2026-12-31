"use strict";
/* The daily digest in the desktop app (#591). The desktop app sends no email,
   so the digest (server/lib/digest.js appView: the email's own words, as
   data) is drawn here instead: the Dashboard's Yesterday section (short
   version, two columns) and the whole digest in a window, which Settings →
   Account also opens for the last one. Nothing in it leaves the PC.

   GDigest.card(view) -> the section body's html; GDigest.open(view) shows
   the whole digest. Needs core.js (G) and ui.js (UI). */
(function () {
  const esc = s => G.esc(s);
  const money = n => G.money(n);
  const signed = n => n == null ? "—" : (n > 0 ? "+" : "") + money(n);
  const num = n => Number(n || 0).toLocaleString("en-US");
  const plural = (n, one, many) => num(n) + " " + (n === 1 ? one : many);
  const ymd = iso => String(iso).split("-").map(Number);
  const fmt = (iso, o) => { const [y, m, d] = ymd(iso); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", Object.assign({ timeZone: "UTC" }, o)); };
  const shortDay = iso => fmt(iso, { weekday: "short", month: "short", day: "numeric" });   // "Wed, Dec 23"
  const yesterday = () => { const d = new Date(); d.setDate(d.getDate() - 1); return G.localDay(d.getTime()); };
  const isYesterday = v => v.date === yesterday();

  const h = t => '<div class="dg-h">' + esc(t) + "</div>";
  const p = (html, cls) => '<p class="dg-p' + (cls ? " " + cls : "") + '">' + html + "</p>";
  const link = (href, text) => '<a href="' + esc(href) + '">' + esc(text) + "</a>";
  // Gain or loss: the sign and an arrow say it as well as the colour.
  const moveCls = n => n > 0 ? "pos" : n < 0 ? "neg" : "";
  const arrow = n => n > 0 ? "▲ " : n < 0 ? "▼ " : "";

  function stats(c) {
    const st = (l, v, cls) => '<div class="dg-stat"><span class="l">' + esc(l) + '</span><span class="v' + (cls ? " " + cls : "") + '">' + v + "</span></div>";
    const dv = c.valueDelta;
    return '<div class="dg-stats">' + st("Cards", esc(num(c.cards))) + st("Market value", esc(money(c.value))) +
      st("Since last snapshot", dv == null ? '<span class="faint">—</span>' : esc(arrow(dv) + signed(dv)), moveCls(dv)) + "</div>";
  }
  const movers = c => c.movers.map(m => '<div class="dg-mv"><span>' + UI.cardLink(m) + ' <span class="muted">×' + esc(m.qty) + "</span></span>" +
    '<span class="m ' + moveCls(m.move) + '">' + esc(arrow(m.move) + signed(m.move)) + "</span></div>").join("");

  function shipped(v, full) {
    const s = v.shipped;
    const title = "Orders that went out " + (isYesterday(v) ? "yesterday" : "on " + fmt(v.date, { month: "short", day: "numeric" }));
    let out = h(title);
    if (s.orders.length) {
      out += p("<b>" + esc(s.summary) + "</b>") +
        '<div class="list-wrap"><table class="list dg-orders"><thead><tr><th>Order</th><th class="num">Cards</th><th class="num">Total</th>' +
        '<th class="num hide-sm">Shipped</th></tr></thead><tbody>' +
        s.orders.map(o => '<tr><td><a class="mono" href="/lists.html?order=' + encodeURIComponent(o.orderId) + '">' + esc(o.number) + "</a>" +
          (o.store ? ' <span class="muted">' + esc(o.store) + "</span>" : "") + '</td><td class="num">' + esc(num(o.cards)) + "</td>" +
          '<td class="num">' + (o.total == null ? '<span class="faint">—</span>' : esc(money(o.total))) + "</td>" +
          '<td class="num hide-sm">' + esc(o.shipped) + "</td></tr>").join("") + "</tbody></table></div>";
    }
    // The card keeps it short: the "shown as shipped on Mana Pool" line only when it's all there is.
    if (s.toConfirm && (full || !s.orders.length)) out += p(esc(s.toConfirm), "muted dg-gap");
    return out + p(link("/lists.html#tab=pick", "Open the Pick list"), "dg-gap");
  }

  const hits = v => !v.hits.length ? "" : h("Watch list targets hit") +
    p(v.hits.map(x => "<b>" + UI.cardLink(x) + "</b> is " + esc(money(x.now)) + " — your target was " + (x.dir === "above" ? "≥ " : "≤ ") +
      esc(money(x.target))).join("<br>")) + p(link("/buy-list.html", "Open the Buy List"));

  function did(v, full) {
    const a = v.activity;
    let out = h("What you did");
    if (!a.total) return out + p("Nothing logged on your account that day.", "muted");
    out += p(a.groups.map(g => "<b>" + esc(g.label) + "</b> " + (g.cards ? esc(plural(g.cards, "card", "cards")) + " · " : "") +
      esc(plural(g.entries, "entry", "entries"))).join("<br>"));
    if (full) {
      // A line names its card once; that name is the card's link (CLAUDE.md, UI.cardLink).
      const line = e => {
        const i = e.card ? e.text.indexOf(e.card.name) : -1;
        return i < 0 ? esc(e.text) : esc(e.text.slice(0, i)) + UI.cardLink(e.card) + esc(e.text.slice(i + e.card.name.length));
      };
      out += '<div class="dg-mono">' + a.recent.map(line).join("<br>") + (a.more ? "<br>…and " + esc(num(a.more)) + " more" : "") + "</div>";
    }
    return out + p(link("/audit-log.html", "Full audit log"));
  }

  // Change-log items come from help.html with only bare <b> kept (digest.js cleanInline).
  function news(v, full) {
    if (!v.changes.length) return "";
    if (full) {
      return h("New in Grimoire") + v.changes.map(ch => '<div class="dg-ver">' + esc(ch.version) + "</div>" +
        '<ul class="dg-news">' + ch.items.map(i => "<li>" + i + "</li>").join("") + "</ul>").join("") +
        p(link("/help.html#tab=changelog", "Change log"));
    }
    const ch = v.changes[0];
    const count = v.changes.reduce((n, c) => n + c.items.length, 0);
    // One line's worth (two at most, clamped); the rest is a click away.
    return h("New in Grimoire") + p("Version " + esc(ch.version) + ": " + (ch.items[0] || ""), "dg-clamp") +
      p(link("/help.html#tab=changelog", "What's new") +
        (count > 1 ? ' <span class="muted">(' + esc(plural(count, "change", "changes")) + ")</span>" : ""));
  }

  function collection(v, full) {
    const c = v.collection;
    return c ? h(c.title) + stats(c) + (full ? movers(c) : "") : "";
  }

  /* The Dashboard's short version: collection and orders on the left;
     targets hit, what you did and what's new on the right. */
  function card(v) {
    return '<div class="dg-col">' + collection(v, false) + (v.shipped ? shipped(v, false) : "") + "</div>" +
      '<div class="dg-col">' + hits(v) + did(v, false) + news(v, false) + "</div>";
  }
  const title = v => "Yesterday · " + shortDay(v.date);

  /* The whole digest, everything the email has, in a window. Got it closes it. */
  function open(v) {
    const id = "digestModal";
    const el = UI.ensureModal(id, "dg-modal", "");
    const box = el.querySelector(".modal");
    box.setAttribute("aria-labelledby", "dgFullTitle");
    box.innerHTML = '<span class="eyebrow">Daily digest · only on this PC</span>' +
      '<h2 id="dgFullTitle" tabindex="-1">Your ' + esc(fmt(v.date, { weekday: "long", month: "long", day: "numeric" })) + "</h2>" +
      '<p class="hint">' + (isYesterday(v) ? "Yesterday" : "That day") + " in Grimoire. Nothing here was emailed or sent anywhere.</p>" +
      collection(v, true) + (v.shipped ? shipped(v, true) : "") + hits(v) + did(v, true) + news(v, true) +
      '<div class="modal-actions"><a class="hint" href="/settings.html#tab=account">Turn off in Settings → Account</a><span class="spacer"></span>' +
      '<button type="button" class="primary" data-dg-done>Got it</button></div>';
    box.querySelector("[data-dg-done]").onclick = () => UI.hideModal(id);
    // Focus the title, not the first link: the window opens at its top.
    UI.showModal(id, "dgFullTitle");
  }

  window.GDigest = { card, title, open };
})();
