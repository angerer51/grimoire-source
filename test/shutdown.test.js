"use strict";
/* Closing the hosted site (#551): server/lib/shutdown.js (the switch and its
   phases) and server/lib/shutdownNotice.js (the one email). The email runs
   against a scratch dataDir via store.init(), never the live one, with a
   stub mailer that records what it would send: nothing is mailed. The HTTP
   side is test/shutdown.routes.test.js. */
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = n => require(path.join(__dirname, "..", "server", "lib", n));
const shutdown = lib("shutdown");
const notice = lib("shutdownNotice");
const meta = lib("meta");
const store = lib("store");
const auth = lib("auth");

const tmpDirs = [];
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} } });

const ymd = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const inDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
const NOW = new Date(2026, 11, 11, 15, 30); // Dec 11 2026, mid-afternoon local
const cfgFor = date => ({ hostedShutdown: { date }, baseUrl: "https://grimoire.example", contactEmail: "help@grimoire.example" });

test("no setting, or desktop mode: off, and nothing changes", () => {
  for (const cfg of [{}, { hostedShutdown: null }, { mode: "desktop", hostedShutdown: { date: "2026-12-01" } }]) {
    assert.equal(shutdown.phase(cfg, NOW), "off");
    assert.equal(shutdown.isClosed(cfg, NOW), false);
    assert.equal(shutdown.info(cfg, NOW), null);
    assert.equal(shutdown.dateOf(cfg), null);
  }
  assert.equal(shutdown.problem({}), null);
  assert.match(shutdown.problem({ mode: "desktop", hostedShutdown: { date: "2026-12-01" } }), /ignored in desktop mode/);
});

test("a date that isn't a real YYYY-MM-DD day is ignored, and says so", () => {
  for (const date of ["2027-02-30", "15/01/2027", "", "soon", 20270115]) {
    const cfg = { hostedShutdown: { date } };
    assert.equal(shutdown.phase(cfg, NOW), "off", String(date));
    assert.match(shutdown.problem(cfg), /YYYY-MM-DD/);
  }
  assert.match(shutdown.problem({ hostedShutdown: "2027-01-15" }), /YYYY-MM-DD/);
});

test("notice until the day, closed from its midnight; days left count down", () => {
  const cfg = cfgFor("2027-01-15");
  assert.equal(shutdown.phase(cfg, NOW), "notice");
  assert.equal(shutdown.daysLeft(cfg, NOW), 35);
  assert.equal(shutdown.daysLeft(cfg, new Date(2027, 0, 14, 23, 59)), 1);   // the last open day
  assert.equal(shutdown.phase(cfg, new Date(2027, 0, 14, 23, 59)), "notice");
  assert.equal(shutdown.phase(cfg, new Date(2027, 0, 15, 0, 0)), "closed");
  assert.equal(shutdown.phase(cfg, new Date(2027, 3, 1)), "closed");
  assert.deepEqual(shutdown.info(cfg, NOW), { date: "2027-01-15", label: "Friday, January 15, 2027", daysLeft: 35, phase: "notice" });
  assert.equal(shutdown.info(cfg, new Date(2027, 1, 1)).daysLeft, 0);
  // Across the spring DST change: still whole days.
  assert.equal(shutdown.daysLeft(cfgFor("2027-03-20"), new Date(2027, 2, 1, 12)), 19);
});

test("closed: only GET /api/meta is answered; the message is plain and names the contact", () => {
  assert.equal(shutdown.openWhenClosed("GET", "/api/meta"), true);
  for (const [m, p] of [["POST", "/api/meta"], ["POST", "/api/auth/login"], ["GET", "/api/auth/me"], ["GET", "/api/collection"]]) {
    assert.equal(shutdown.openWhenClosed(m, p), false, m + " " + p);
  }
  const msg = shutdown.closedMessage(cfgFor("2027-01-15"));
  assert.match(msg, /closed on Friday, January 15, 2027/);
  assert.match(msg, /help@grimoire\.example/);
  assert.doesNotMatch(shutdown.closedMessage({ hostedShutdown: { date: "2027-01-15" } }), /Write to/);
});

test("closed: the site's pages lose noindex; nothing else in them changes", () => {
  const html = '<head>\n<meta name="description" content="x">\n<meta name="robots" content="noindex">\n<link rel="icon" href="y">\n</head>';
  assert.equal(shutdown.dropNoindex(html), '<head>\n<meta name="description" content="x">\n<link rel="icon" href="y">\n</head>');
  const real = fs.readFileSync(path.join(__dirname, "..", "public", "site", "index.html"), "utf8");
  assert.match(real, /noindex/, "the site still has #550's noindex while the app runs");
  assert.doesNotMatch(shutdown.dropNoindex(real), /noindex/);
});

test("/api/meta: hostedShutdown reaches signed-out visitors too", () => {
  const full = { app: "Grimoire", version: "v", registration: "closed", hostedShutdown: { date: "2027-01-15", daysLeft: 3, phase: "notice" }, uptimeSeconds: 5 };
  assert.deepEqual(meta.forViewer(full, false).hostedShutdown, full.hostedShutdown);
  assert.equal(meta.forViewer(Object.assign({}, full, { hostedShutdown: null }), false).hostedShutdown, null);
});

test("the banner says when in the same words as the email: midnight Eastern, as the day begins", () => {
  assert.equal(shutdown.closesPhrase("2027-01-15"), "at midnight Eastern time (US) as Friday, January 15, 2027 begins");
  const ui = fs.readFileSync(path.join(__dirname, "..", "public", "js", "ui.js"), "utf8");
  const fn = ui.slice(ui.indexOf("function shutdownBannerText"), ui.indexOf("function shutdownBanner(s)"));
  assert.ok(fn.includes('"' + shutdown.CLOSES_AT + ' as " + day + " begins"'), "ui.js shutdownBannerText uses shutdown.js CLOSES_AT");
});

/* ---------- the email ---------- */

async function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-shutdown-test-"));
  tmpDirs.push(dir);
  store.init({ dataDir: dir });
  const mk = (username, email) => auth.createUser({ username, email, password: "correct-horse-1" });
  const u = {
    alice: await mk("alice", "alice@example.com"),
    bob: await mk("bob", "bob@example.com"),
    carol: await mk("carol", ""),
    dave: await mk("dave", "dave@example.com")
  };
  await auth.setDisabled(u.bob.id, true);
  // A turned-off digest doesn't stop this one: it's about the account itself.
  await store.updatePrefs(u.dave.id, p => { p.digest = { unsubscribed: true }; });
  return u;
}
function stubMailer(sent, opts) {
  opts = opts || {};
  return {
    configured: async () => opts.configured !== false,
    send: async (st, msg) => {
      const err = opts.fail && opts.fail[msg.to];
      if (err) throw err;
      sent.push(msg);
      return { id: "stub" };
    }
  };
}
const run = (cfg, mailer, extra) => notice.announceOnce(Object.assign({ cfg, mailer, enabled: true, gapMs: 0 }, extra));

test("email: never without the setting, once closed, without email set up, or with announcements off", async () => {
  await seed();
  const sent = [];
  assert.equal(await run({}, stubMailer(sent)), null);
  assert.equal(await run(cfgFor(inDays(-1)), stubMailer(sent)), null);
  assert.equal(await run(cfgFor(inDays(0)), stubMailer(sent)), null);
  assert.equal(await run({ mode: "desktop", hostedShutdown: { date: inDays(30) } }, stubMailer(sent)), null);
  assert.deepEqual(await run(cfgFor(inDays(30)), stubMailer(sent, { configured: false })), { skipped: "email isn't configured" });
  assert.deepEqual(await run(cfgFor(inDays(30)), stubMailer(sent), { enabled: false }), { skipped: "announcements are off in config.json" });
  assert.equal(sent.length, 0);
  const m = await store.readMigrations();
  assert.equal(m[notice.MARKER], undefined, "nothing marked done");
  assert.equal(m[notice.SENT], undefined, "nobody claimed");
});

test("email: every enabled account with an address, exactly once, across passes and restarts", async () => {
  const u = await seed();
  const sent = [];
  const cfg = cfgFor(inDays(30));
  const out = await run(cfg, stubMailer(sent));
  assert.equal(out.sent, 2);
  assert.deepEqual(sent.map(s => s.to).sort(), ["alice@example.com", "dave@example.com"]);
  const msg = sent.find(s => s.to === "alice@example.com");
  const day = shutdown.longDate(inDays(30));
  assert.equal(msg.subject, "Grimoire's website closes at midnight Eastern time (US) as " + day + " begins");
  for (const part of [msg.text, msg.html]) {
    assert.ok(part.includes("closes at midnight Eastern time (US) as " + day + " begins"), "names the hour, the zone and the day");
    assert.ok(part.includes("https://grimoire.example/site/install.html"), "links the download");
    assert.ok(part.includes("https://grimoire.example/site/moving.html"), "links the move guide");
    assert.ok(part.includes("90 days"), "says what happens to the data");
    assert.doesNotMatch(part, /backup service|paid|subscription/i, "promises no paid backup");
  }
  assert.match(msg.text, /Settings → Data/);
  const m = await store.readMigrations();
  assert.ok(m[notice.MARKER], "done");
  assert.equal(m[notice.SENT][u.alice.id].state, "sent");
  // Another tick, and a restart (a fresh call on the same data dir): nothing more.
  assert.equal(await run(cfg, stubMailer(sent)), null);
  assert.equal(await run(cfgFor(inDays(45)), stubMailer(sent)), null, "a later date doesn't send again");
  assert.equal(sent.length, 2);
});

test("email: a refused send is tried again an hour later; one claimed mid-send is never re-sent", async () => {
  const u = await seed();
  const sent = [];
  const cfg = cfgFor(inDays(30));
  // dave was claimed by a pass that crashed mid-send.
  await store.updateMigrations(doc => { doc[notice.SENT] = { [u.dave.id]: { state: "sending", at: new Date().toISOString() } }; });
  const refused = Object.assign(new Error("provider said no"), { status: 502 });
  const out = await run(cfg, stubMailer(sent, { fail: { "alice@example.com": refused } }));
  assert.equal(out.failed, 1);
  assert.equal(out.already, 1);
  assert.equal(sent.length, 0);
  assert.equal(await run(cfg, stubMailer(sent)), null, "not again within the hour");
  const later = new Date(Date.now() + 61 * 60 * 1000);
  const again = await run(cfg, stubMailer(sent), { now: later });
  assert.equal(again.sent, 1);
  assert.deepEqual(sent.map(s => s.to), ["alice@example.com"]);
  assert.ok((await store.readMigrations())[notice.MARKER]);
});
