"use strict";
/* The one email about the hosted site closing (#551). server/lib/shutdown.js
   has the switch; this only ever runs in its notice phase.
   -----------------------------------------------------------------------
   Who: every account that isn't disabled and has an email address. Unlike
   the digest and the #456 note, a turned-off digest doesn't stop it: this
   is about the account itself, not news.

   When: from runDueJobs (server/index.js), on the first tick with the
   switch set (a restart after setting it), and again on later ticks only
   for sends the provider refused. Nothing is sent, and nothing is marked,
   while the switch is absent, once the site has closed, when this server
   has no email set up (a scratch server never does), or with
   config.announcements off (tools/scratch-server.js turns it off too).

   Never twice: each account is claimed in migrations.json
   (hostedShutdownNoticeSent: { userId: { state, at, date } }) BEFORE its
   email goes, then marked "sent", as in mpShipAnnounce.js: a crash can at
   worst skip someone, never email them twice. A refused send is unclaimed
   and tried again on a later pass, up to MAX_TRIES passes an hour or more
   apart; a timeout (it may have gone) is kept as "unsure", not retried.
   The done marker (hostedShutdownNotice) ends it. Moving the date later
   doesn't send a second email: tell people some other way. */

const store = require("./store");
const shutdown = require("./shutdown");

const MARKER = "hostedShutdownNotice";
const SENT = "hostedShutdownNoticeSent";
const MAX_TRIES = 5;
const RETRY_GAP_MS = 3600 * 1000;
const GAP_MS = 600; // Resend's default rate limit is a couple of requests a second (digest.js)

async function recipients() {
  const db = await store.readUsers();
  return (db.users || []).filter(u => !u.disabled && String(u.email || "").includes("@"));
}

const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const subject = cfg => "Grimoire's website closes " + shutdown.closesPhrase(shutdown.dateOf(cfg));

/* The words, once, for both the plain-text and HTML parts. */
function content(user, cfg) {
  const base = String(cfg.baseUrl || "").replace(/\/+$/, "");
  const when = shutdown.closesPhrase(shutdown.dateOf(cfg));
  const contact = String(cfg.contactEmail || "").trim();
  return {
    hi: "Hi " + (user.displayName || user.username) + ",",
    intro: "The Grimoire website" + (base ? " (" + base.replace(/^https?:\/\//, "") + ")" : "") + " closes " + when + ". " +
      "Grimoire carries on as a free app on your own computer, and everything in your account can move there with you.",
    howTitle: "Before then:",
    steps: [
      "Download Grimoire for your computer and install it.",
      "On the website, open Settings → Data and press Download everything under Move to desktop Grimoire. If you own a store, that one file holds the whole store, staff accounts included.",
      "In Grimoire on your computer, answer \"Yes, I'm moving from the website\" in the setup, then choose that file and press Move in."
    ],
    after: "From then on you can't sign in to the website. What's left there is kept, untouched, for 90 days and then deleted." +
      (contact ? " If you miss the move, write to " + contact + " within those 90 days." : ""),
    links: [
      { label: "Download Grimoire", href: base + "/site/install.html" },
      { label: "How to move", href: base + "/site/moving.html" }
    ],
    footer: "This is a one-time email, sent because you have a Grimoire account (" + user.username + ")."
  };
}

function renderText(user, cfg) {
  const c = content(user, cfg);
  return [c.hi, "", c.intro, "", c.howTitle, ...c.steps.map((s, i) => (i + 1) + ". " + s), "", c.after, "",
    ...c.links.map(l => l.label + ": " + l.href), "", c.footer].join("\n");
}

function renderHtml(user, cfg) {
  const c = content(user, cfg);
  const C = { ink: "#151617", text: "#26272b", muted: "#6b6a64", line: "#e3e1da", orange: "#f26b1d", bg: "#f4f3ef" };
  const mono = "font-family:'IBM Plex Mono',Consolas,'Courier New',monospace;";
  const sans = "font-family:'IBM Plex Sans','Segoe UI',Arial,sans-serif;";
  const row = html => '<tr><td style="padding:6px 28px;' + sans + 'font-size:14px;line-height:1.55;color:' + C.text + ';">' + html + "</td></tr>";
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>' +
    '<body style="margin:0;padding:0;background:' + C.bg + ';">' +
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:' + C.bg + ';"><tr><td align="center" style="padding:24px 12px;">' +
    '<table role="presentation" cellpadding="0" cellspacing="0" width="600" style="max-width:600px;width:100%;background:#ffffff;border:1px solid ' + C.line + ';">' +
    '<tr><td style="background:' + C.ink + ';border-bottom:3px solid ' + C.orange + ';padding:16px 28px;' + mono +
    'font-size:14px;font-weight:600;letter-spacing:.14em;color:#e6e5e0;">GRIMOIRE</td></tr>' +
    '<tr><td style="height:16px;"></td></tr>' +
    row('<p style="margin:0;">' + esc(c.hi) + "</p>") +
    row('<p style="margin:0;">' + esc(c.intro) + "</p>") +
    row('<p style="margin:8px 0 0;font-weight:600;">' + esc(c.howTitle) + "</p>" +
      '<ol style="margin:4px 0 0;padding-left:20px;">' + c.steps.map(s => '<li style="margin:4px 0;">' + esc(s) + "</li>").join("") + "</ol>") +
    row('<p style="margin:0;">' + esc(c.after) + "</p>") +
    row('<p style="margin:8px 0 4px;">' + c.links.map((l, i) => '<a href="' + esc(l.href) + '" style="display:inline-block;margin:0 8px 6px 0;' +
      (i === 0 ? "background:" + C.orange + ";color:#ffffff;" : "border:1px solid " + C.line + ";color:" + C.text + ";") +
      'text-decoration:none;padding:9px 16px;font-weight:600;">' + esc(l.label) + "</a>").join("") + "</p>") +
    '<tr><td style="padding:22px 28px;' + sans + 'font-size:12px;line-height:1.6;color:' + C.muted + ';border-top:1px solid ' + C.line + ';">' +
    esc(c.footer) + "</td></tr></table></td></tr></table></body></html>";
}

/* ---------- sending ---------- */

function claim(userId, date) {
  return store.updateMigrations(doc => {
    const sent = doc[SENT] = doc[SENT] || {};
    if (sent[userId]) return false;
    sent[userId] = { state: "sending", at: new Date().toISOString(), date };
    return true;
  });
}
function settle(userId, state, date) {
  return store.updateMigrations(doc => {
    const sent = doc[SENT] = doc[SENT] || {};
    if (state) sent[userId] = { state, at: new Date().toISOString(), date };
    else delete sent[userId];
  });
}

/* One pass over every recipient not yet claimed. */
async function announce(opts) {
  const { mailer, cfg } = opts;
  const log = opts.log || (() => {});
  const gap = opts.gapMs == null ? GAP_MS : opts.gapMs;
  const date = shutdown.dateOf(cfg);
  const out = { recipients: 0, sent: 0, already: 0, failed: 0, unsure: 0 };
  const list = await recipients();
  out.recipients = list.length;
  for (const u of list) {
    // The site may close mid-pass (midnight): the rest aren't told after the fact.
    if (shutdown.phase(cfg) !== "notice") break;
    if (!(await claim(u.id, date))) { out.already++; continue; }
    let sent = false;
    try {
      await mailer.send(store, { to: u.email, subject: subject(cfg), html: renderHtml(u, cfg), text: renderText(u, cfg) });
      sent = true;
    } catch (e) {
      const unsure = e && e.status === 504;
      if (unsure) out.unsure++; else out.failed++;
      log("closing-notice email to " + u.username + " " + (unsure ? "may not have gone (not retried)" : "failed (tried again later)") + ": " + (e.message || e));
      await settle(u.id, unsure ? "unsure" : null, date).catch(() => {});
    }
    if (sent) {
      out.sent++;
      await settle(u.id, "sent", date).catch(e => log("closing-notice email to " + u.username + " went, but recording it failed (kept as sending, not re-sent): " + (e.message || e)));
    }
    if (gap) await new Promise(r => setTimeout(r, gap));
  }
  return out;
}

/* Runs announce() until everyone is told (see the header). Returns null
   when there is nothing to do (switch off, done, or a retry not due yet),
   { skipped } when it can't run on this server (nothing marked, so a later
   pass looks again). opts: mailer, cfg, enabled, log, gapMs, now. */
async function announceOnce(opts) {
  if (shutdown.phase(opts.cfg, opts.now) !== "notice") return null;
  const done = await store.readMigrations();
  if (done[MARKER]) return null;
  if (opts.enabled === false) return { skipped: "announcements are off in config.json" };
  if (!(await opts.mailer.configured(store))) return { skipped: "email isn't configured" };
  const last = Date.parse(done[MARKER + "At"] || "") || 0;
  if (last && (opts.now ? +new Date(opts.now) : Date.now()) - last < RETRY_GAP_MS) return null;
  const out = await announce(opts);
  const tries = (Number(done[MARKER + "Tries"]) || 0) + 1;
  out.tries = tries;
  if (!out.failed || tries >= MAX_TRIES) await store.markMigrationDone(MARKER);
  else {
    await store.noteMigrationTry(MARKER + "Tries", tries);
    await store.updateMigrations(doc => { doc[MARKER + "At"] = new Date().toISOString(); });
  }
  return out;
}

module.exports = { MARKER, SENT, MAX_TRIES, subject, recipients, renderText, renderHtml, announce, announceOnce };
