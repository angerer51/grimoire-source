"use strict";
/* Closing the hosted site (#551, part of Grimoire 2.0, #545).
   ---------------------------------------------------------
   One setting drives all of it, set by hand on the VPS when the owner picks
   the day (README §7 "Operating the VPS"):

     "hostedShutdown": { "date": "2027-01-15" }     in config.json, then restart

   `date` is the day the website closes (server local time, from midnight).
   Without the block, or in desktop mode, nothing here does anything and the
   hosted app behaves as it always has.

     off     no block (or desktop mode, or a date that isn't YYYY-MM-DD)
     notice  before the date: a banner on every desk page counts the days
             down (/api/meta `hostedShutdown`), sign-ups and invite requests
             are closed, and every account gets one email
             (server/lib/shutdownNotice.js)
     closed  from the date: the server answers only the resource site
             (public/site/, at / as well), the data feed (/feed/) and
             GET /api/meta. Every other page goes to /, every other API,
             signing in included, gets CLOSED_STATUS with closedMessage().
             No user data is read for a request, and the jobs that write to
             accounts or email people stop. Nothing is deleted.

   The phase is worked out per call from the clock, so the switch from
   notice to closed needs no restart. Flow: docs/flows/hosted-shutdown.dot. */

const desktop = require("./desktop");

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 3600 * 1000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// 410 Gone: the app isn't coming back here. Not a 5xx, which Cloudflare
// may swap for its own error page.
const CLOSED_STATUS = 410;

/* Local midnight of a YYYY-MM-DD day, or null when it isn't a real date. */
function parseDay(s) {
  const m = DATE_RE.exec(String(s == null ? "" : s).trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? d : null;
}

const block = cfg => (cfg && cfg.hostedShutdown && typeof cfg.hostedShutdown === "object") ? cfg.hostedShutdown : null;

/* The closing day as "YYYY-MM-DD", or null when the switch isn't set (or
   this is a desktop copy, which never closes). */
function dateOf(cfg) {
  const b = block(cfg);
  if (!b || desktop.isDesktopConfig(cfg) || !parseDay(b.date)) return null;
  return String(b.date).trim();
}

/* What's wrong with a hostedShutdown block that is there but can't be used
   (for the boot log), or null. */
function problem(cfg) {
  if (!cfg || cfg.hostedShutdown == null) return null;
  if (desktop.isDesktopConfig(cfg)) return "hostedShutdown is ignored in desktop mode";
  const b = block(cfg);
  if (!b || !parseDay(b.date)) return "hostedShutdown.date must be a real day written YYYY-MM-DD (it is " + JSON.stringify(b ? b.date : cfg.hostedShutdown) + "): ignored, the site runs as normal";
  return null;
}

/* Whole days from today (local) to the closing day: 1 on the last day the
   site is open, 0 or less once it has closed. */
function daysLeft(cfg, now) {
  const d = parseDay(dateOf(cfg));
  if (!d) return null;
  const t = now ? new Date(now) : new Date();
  const today = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  return Math.round((d - today) / DAY_MS);
}

function phase(cfg, now) {
  const n = daysLeft(cfg, now);
  if (n == null) return "off";
  return n > 0 ? "notice" : "closed";
}

const isClosed = (cfg, now) => phase(cfg, now) === "closed";

/* "Friday, January 15, 2027", the same on every server whatever its locale. */
function longDate(day) {
  const d = parseDay(day);
  if (!d) return "";
  const wd = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][d.getDay()];
  return wd + ", " + MONTHS[d.getMonth()] + " " + d.getDate() + ", " + d.getFullYear();
}

/* When it closes, in words for people in any time zone: the switch runs on
   the VPS clock (TZ=America/New_York), so a Pacific user is locked out at
   9 pm the evening before. The email and the banner (ui.js) say it this way. */
const CLOSES_AT = "at midnight Eastern time (US)";
const closesPhrase = day => CLOSES_AT + " as " + longDate(day) + " begins";

/* GET /api/meta's `hostedShutdown`: null when off. Public: it's the same
   for everyone and the sign-in page may show it. */
function info(cfg, now) {
  const date = dateOf(cfg);
  if (!date) return null;
  return { date, label: longDate(date), daysLeft: Math.max(0, daysLeft(cfg, now)), phase: phase(cfg, now) };
}

/* The plain answer to everything refused once closed. */
function closedMessage(cfg) {
  const contact = cfg && String(cfg.contactEmail || "").trim();
  return "Grimoire's website closed on " + longDate(dateOf(cfg)) + ", and signing in here no longer works. " +
    "Grimoire now runs on your own computer: see " + ((cfg && cfg.baseUrl) || "") + "/ to download it." +
    (contact ? " Missed the move? Write to " + contact + "." : "");
}

/* Once closed: the only API still answered. */
const openWhenClosed = (method, pathname) => (method === "GET" || method === "HEAD") && pathname === "/api/meta";

/* Once closed, a site page loses #550's noindex: the site is the front
   page now and should be found. Kept while the app still runs. */
const dropNoindex = html => html.replace(/[ \t]*<meta name="robots" content="noindex">\r?\n?/g, "");

module.exports = { CLOSED_STATUS, CLOSES_AT, closesPhrase, parseDay, dateOf, problem, daysLeft, phase, isClosed, longDate, info, closedMessage, openWhenClosed, dropNoindex };
