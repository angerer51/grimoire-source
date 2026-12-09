"use strict";
/* Desktop mode (#519): server/lib/desktop.js's defaults, the hosted-only
   routes, the outbound allowlist and its fetch guard, the phones switch's
   addresses, and Mana Pool by pasted token for good (mpAuth.js), against a
   scratch dataDir. Nothing here reaches the network. The whole server's
   outbound requests are checked end to end in desktop.outbound.test.js. */
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = n => require(path.join(__dirname, "..", "server", "lib", n));
const desktop = lib("desktop");
const store = lib("store");
const mpAuth = lib("mpAuth");
const mailer = lib("mailer");
const github = lib("github");

const dirs = [];
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
});
const scratch = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-desktop-test-")); dirs.push(d); return d; };

test("the config switch: only mode desktop turns it on", () => {
  assert.equal(desktop.isDesktopConfig({ mode: "desktop" }), true);
  assert.equal(desktop.isDesktopConfig({ mode: "Desktop" }), true);
  for (const raw of [{}, null, { mode: "hosted" }, { mode: "" }]) assert.equal(desktop.isDesktopConfig(raw), false);
});

test("desktop defaults: this PC only, invite sign-up, default_cards, Mana Pool on without a sign-in server", () => {
  const d = desktop.defaults();
  assert.equal(d.mode, "desktop");
  assert.equal(d.host, "127.0.0.1");
  assert.equal(d.registration, "invite");
  assert.equal(d.dataDir, "", "store.defaultDataDir(): the user's profile");
  assert.equal(d.cards.bulkType, "default_cards");
  assert.equal(d.github.syncMinutes, null);
  assert.equal(d.digest.hourLocal, null);
  assert.equal(d.prices.mpSalesHourLocal, null, "Mana Pool's public catalog on Google storage is off");
  assert.equal(d.manapool.enabled, true);
  assert.equal(d.manapool.oauth, undefined);
  assert.equal(d.manapool.paths.orders, "seller/orders", "config.example.json's Mana Pool paths");
});

test("hosted-only routes: tickets, email, GitHub and Mana Pool's sign-in; Disconnect stays", () => {
  for (const p of ["/api/tickets", "/api/tickets/abc/reply", "/api/admin/tickets", "/api/admin/tickets/1/github",
    "/api/admin/email", "/api/admin/email/test", "/api/admin/github", "/api/admin/github/test",
    "/api/admin/manapool-app", "/api/manapool/oauth/start", "/api/manapool/oauth/callback",
    "/api/admin/mtgjson/backfill", "/api/admin/mtgjson/status", "/api/move/export"]) {
    assert.equal(desktop.hostedOnly(p), true, p);
  }
  for (const p of ["/api/manapool/oauth/disconnect", "/api/manapool/status", "/api/integrations", "/api/integrations/manapool",
    "/api/admin/users", "/api/admin/emailer", "/api/ticketsx", "/api/meta", "/api/move/import"]) {
    assert.equal(desktop.hostedOnly(p), false, p);
  }
});

test("a fresh desktop config may reach exactly: this PC, its own Mana Pool, the data feed and Scryfall", () => {
  const hosts = [...desktop.allowedHosts(desktop.defaults())].sort();
  // #520: the owner's data feed replaced MTGJSON; Scryfall stays (single printings, tags, the feed switched off).
  assert.deepEqual(hosts, ["127.0.0.1", "::1", "[::1]", "api.scryfall.com", "data.scryfall.io", "localhost", "manapool.com", "grimoire-tracker.com"].sort());
  assert.equal(desktop.defaults().feed.url, desktop.FEED_URL);
  // Never the hosted site's own accounts, nor MTGJSON.
  for (const h of ["api.github.com", "api.resend.com", "auth.manapool.com", "storage.googleapis.com", "api.stripe.com", "mtgjson.com"]) {
    assert.equal(hosts.includes(h), false, h);
  }
  // Pitney Bowes and the feed only once switched on / set.
  const more = desktop.allowedHosts(Object.assign(desktop.defaults(), {
    pitneyBowes: { enabled: true, baseUrl: "https://api.pitneybowes.com" }, feed: { url: "https://feed.example.com/v1/" } }));
  assert.ok(more.has("api.pitneybowes.com") && more.has("feed.example.com"));
  assert.equal(desktop.allowedHosts(Object.assign(desktop.defaults(), { pitneyBowes: { enabled: false, baseUrl: "https://api.pitneybowes.com" } })).has("api.pitneybowes.com"), false);
});

test("the fetch guard refuses a host off the allowlist, logs it once, and passes the rest through", async () => {
  const seen = [], logged = [];
  globalThis.fetch = async url => { seen.push(String(url)); return new Response("{}", { status: 200 }); };
  desktop.guardFetch(desktop.defaults(), m => logged.push(m));
  const r = await fetch("https://manapool.com/api/v1/seller/orders");
  assert.equal(r.status, 200);
  await fetch(new URL("https://api.scryfall.com/bulk-data"));
  for (const u of ["https://api.github.com/repos/x/y", "https://api.resend.com/emails", new Request("https://auth.manapool.com/oauth2/token")]) {
    await assert.rejects(fetch(u), e => e.status === 501 && !!e.blockedHost);
  }
  await assert.rejects(fetch("https://api.github.com/again"), e => e.status === 501);
  assert.deepEqual(seen, ["https://manapool.com/api/v1/seller/orders", "https://api.scryfall.com/bulk-data"]);
  // #520: the data feed switch, off, refuses the feed's host at once; on again, it passes.
  desktop.setFeedEnabled(false);
  await assert.rejects(fetch("https://grimoire-tracker.com/feed/manifest.json"), e => e.status === 501);
  desktop.setFeedEnabled(true);
  await fetch("https://grimoire-tracker.com/feed/manifest.json");
  assert.equal(seen[seen.length - 1], "https://grimoire-tracker.com/feed/manifest.json");
  seen.pop();
  assert.equal(logged.filter(m => /api\.github\.com/.test(m)).length, 1, "one line per host");
  // Installing twice doesn't stack a second guard.
  const g = globalThis.fetch;
  desktop.guardFetch(desktop.defaults(), () => {});
  assert.equal(globalThis.fetch, g);
  globalThis.fetch = realFetch;
});

test("the phones switch: saved in the data dir, off by default; addresses are private IPv4 only", async () => {
  store.init({ dataDir: scratch() });
  assert.deepEqual((await desktop.readSettings(store)).lan, false);
  assert.equal((await desktop.readSettings(store)).feed, true, "the data feed (#520) is on by default");
  assert.equal(desktop.listenHost(await desktop.readSettings(store)), "127.0.0.1");
  await desktop.writeSettings(store, { lan: true, changedBy: "owner" });
  const s = await desktop.readSettings(store);
  assert.equal(s.lan, true);
  assert.equal(s.changedBy, "owner");
  assert.equal(desktop.listenHost(s), "0.0.0.0");
  const ifaces = {
    lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
    vpn: [{ family: "IPv4", address: "100.64.1.2", internal: false }],
    wifi: [{ family: "IPv4", address: "192.168.1.20", internal: false }, { family: "IPv6", address: "fe80::1", internal: false }],
    wan: [{ family: "IPv4", address: "50.90.1.2", internal: false }],
    auto: [{ family: 4, address: "169.254.3.4", internal: false }],
    office: [{ family: 4, address: "10.0.0.7", internal: false }, { family: "IPv4", address: "172.20.1.1", internal: false }]
  };
  assert.deepEqual(desktop.lanAddresses(ifaces), ["192.168.1.20", "10.0.0.7", "172.20.1.1"]);
});

test("on the PC itself: a loopback socket AND a loopback Host, never a forwarded header", () => {
  const req = (addr, host, extra) => ({ socket: { remoteAddress: addr }, headers: Object.assign({ host }, extra || {}) });
  assert.equal(desktop.isLocalRequest(req("127.0.0.1", "127.0.0.1:8080")), true);
  assert.equal(desktop.isLocalRequest(req("::1", "localhost:8080")), true);
  assert.equal(desktop.isLocalRequest(req("::ffff:127.0.0.1", "[::1]:8080")), true);
  assert.equal(desktop.isLocalRequest(req("127.0.0.1", "evil.test:8080")), false, "a page that rebinds its domain to this PC");
  assert.equal(desktop.isLocalRequest(req("192.168.1.30", "127.0.0.1:8080")), false, "a phone on the Wi-Fi");
  assert.equal(desktop.isLocalRequest(req("192.168.1.30", "192.168.1.20:8080", { "x-forwarded-for": "127.0.0.1" })), false);
  assert.equal(desktop.isLocalRequest(req("127.0.0.1", "")), false);
  assert.equal(desktop.isLocalRequest({}), false);
});

test("desktop mode: no email, no GitHub", async () => {
  store.init({ dataDir: scratch() });
  desktop.init({ mode: "desktop" });
  try {
    assert.equal(await mailer.configured(store), false);
    await assert.rejects(mailer.send(store, { to: "a@b.c", subject: "x", html: "x" }), e => e.status === 503);
    assert.equal(github.configured({ token: "t", repo: "owner/name" }), false);
  } finally { desktop.init({}); }
  assert.equal(github.configured({ token: "t", repo: "owner/name" }), true, "hosted: unchanged");
});

test("desktop mode: a pasted Mana Pool token is the connection, with no grace week and no sweep", async () => {
  store.init({ dataDir: scratch() });
  const cfg = { mode: "desktop", manapool: { enabled: true, baseUrl: "https://manapool.com/api/v1/" } };
  // An app record whose grace week ended long ago (as a copied hosted data dir could have).
  await store.updateManapoolApp(cur => {
    cur.clientId = "c"; cur.clientSecret = "s"; cur.graceStartAt = new Date(Date.now() - 30 * 86400000).toISOString();
  });
  desktop.init(cfg);
  mpAuth.init(cfg, { log: () => {} });
  await mpAuth.load();
  try {
    const prefs = { manapool: mpAuth.pastedRecord({ email: " me@shop.test ", accessToken: " tok " }) };
    assert.deepEqual(prefs.manapool, { email: "me@shop.test", accessToken: "tok" });
    assert.deepEqual(mpAuth.pastedRecord({ email: "new@shop.test" }, prefs.manapool), { email: "new@shop.test", accessToken: "tok" },
      "a blank token keeps the saved one");
    const c = mpAuth.credsFromPrefs("u1", prefs);
    assert.equal(c.legacy, true);
    assert.equal(c.accessToken, "tok");
    assert.equal(mpAuth.usable(c), true);
    assert.equal(mpAuth.legacyCutOff(Date.now() + 365 * 86400000), false, "still working a year on");
    const st = mpAuth.status(prefs);
    assert.equal(st.paste, true);
    assert.equal(st.appReady, false, "no sign-in in desktop mode");
    assert.equal(st.cutoffAt, null);
    assert.equal(st.hasToken, true);
    assert.equal(mpAuth.banner(prefs), null);
    await assert.rejects(mpAuth.startUrl("u1"), e => e.status === 501 && /paste/i.test(e.message));
    await store.writePrefs("u1", prefs);
    const swept = await mpAuth.sweepLegacy(async () => [{ id: "u1" }]);
    assert.equal(swept.skipped, true);
    assert.equal((await store.readPrefs("u1")).manapool.accessToken, "tok", "the sweep never deletes it");
  } finally { desktop.init({}); }
  // Hosted, the same record is past its grace week.
  await mpAuth.load();
  assert.equal(mpAuth.legacyCutOff(), true);
  assert.equal(mpAuth.status({ manapool: { email: "a", accessToken: "b" } }).paste, false);
});
