"use strict";
/* The one-way data feed (#520, server/lib/feed.js), end to end on a small
   index: this process is the owner's server (hosted mode) and publishes;
   a child process is a desktop copy (desktop mode) that pulls through a real
   HTTP server recording every request. Checks:
     - the feed holds default_cards' printings (English, else the one
       language Scryfall picks), prices, price days and sales days;
     - the desktop's index matches the feed's printings, names, sets and
       prices, and its price history and Selling fast match the owner's;
     - an unchanged feed costs one 304 and nothing else;
     - a desktop request carries no identifying header, cookie or query;
     - the rate limit, file-name checks and a newer schemaVersion.
   Nothing here reaches the network. */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const LIB = path.join(__dirname, "..", "server", "lib");
const lib = n => require(path.join(LIB, n));
const store = lib("store");
const cards = lib("cards");
const prices = lib("prices");
const mpSales = lib("mpSales");
const desktop = lib("desktop");
const feed = lib("feed");

const dirs = [];
const scratch = tag => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-feed-test-" + tag + "-")); dirs.push(d); return d; };
const realFetch = globalThis.fetch;

/* A trimmed record as cards.ndjson holds it. */
function rec(id, set, num, lang, name, usd, extra) {
  return Object.assign(cards.trim({
    object: "card", id, oracle_id: "o-" + name, name, lang, set, set_name: set.toUpperCase() + " Set", collector_number: num,
    rarity: "rare", type_line: "Creature", released_at: "2020-01-01", games: ["paper"], finishes: ["nonfoil", "foil"],
    prices: { usd: usd == null ? null : String(usd), usd_foil: usd == null ? null : String(usd * 2) }, edhrec_rank: 100
  }), extra || {});
}
const CARDS = [
  rec("id-en-1", "tst", "1", "en", "Alpha", 1.5),
  rec("id-ja-2", "tst", "2", "ja", "Beta", 3),          // Japanese only: in default_cards
  rec("id-en-3", "tst", "3", "en", "Gamma", 0.25),
  rec("id-ja-3", "tst", "3", "ja", "Gamma", 9),         // has an English sibling: not
  rec("id-fr-4", "fbb", "4", "fr", "Delta", 2),         // no English: es wins over fr and it
  rec("id-es-4", "fbb", "4", "es", "Delta", 2.5),
  rec("id-it-4", "fbb", "4", "it", "Delta", 2.75),
  rec("id-de-5", "fbb", "5", "de", "Epsilon", 4),       // de and fr: fr wins
  rec("id-fr-5", "fbb", "5", "fr", "Epsilon", 4.5),
  rec("id-en-6", "abc", "6", "en", "Zeta", null)
];
const FEED_IDS = ["id-en-1", "id-ja-2", "id-en-3", "id-es-4", "id-fr-5", "id-en-6"].sort();

let hostDir, desktopDir, srv, port, requests = [];
const CFG = () => ({ dataDir: hostDir, cards: { liveFallback: false }, prices: { keepDays: 400 }, feed: { publish: true, historyDays: 90, salesDays: 30, ratePerHour: 600 } });

before(async () => {
  // No network: anything not on this PC fails at once.
  globalThis.fetch = async u => { throw new TypeError("fetch failed (test: no network) " + u); };
  hostDir = scratch("host");
  desktopDir = scratch("desktop");
  const cfg = CFG();
  store.init(cfg);
  fs.writeFileSync(store.p("cards", "cards.ndjson"), CARDS.map(c => JSON.stringify(c)).join("\n") + "\n");
  fs.writeFileSync(store.p("cards", "meta.json"), JSON.stringify({ bulkType: "all_cards", updatedAt: "2026-12-08T10:25:16Z", builtAt: "2026-12-08T11:00:00Z", count: CARDS.length }));
  fs.writeFileSync(store.p("cards", "sets.json"), JSON.stringify({ sets: [{ code: "tst", name: "Test Set", type: "expansion", released: "2020-01-01" }, { code: "fbb", name: "Foreign Black Border", type: "core", released: "1994-01-01" }] }));
  prices.init(cfg, { log: () => {} });
  mpSales.init(cfg, { log: () => {} });
  desktop.init(cfg);
  await feed.init(cfg, { log: () => {} });
  await cards.init(cfg, { log: () => {} });
  assert.equal(cards.ready, true);

  // Two price days: today's from the index, and an older one with two vendors.
  await prices.importDay("2026-12-01", ["tcg_u", "tcg_f", "ck_u"], (async function* () {
    yield ["tst|1|en", 50, 1.1, 2.2, 1.3];
    yield ["tst|3|ja", 60, 8];                           // not a feed printing: left out
    yield ["fbb|4|es", 70, 2.4];
  })());
  await prices.snapshot({ source: "index", date: "2026-12-02" });
  // Two days of sales.
  mpSales.importFeedDay("2026-12-01", [["id-en-1", "Alpha", "tst", "1", 3, 2, 0, 10], ["id-es-4", "Delta", "fbb", "4", 1, 1, 0, null]]);
  mpSales.importFeedDay("2026-12-02", [["id-en-1", "Alpha", "tst", "1", 5, 4, 1, 8]]);
  mpSales.setFeedMeta({ historySince: "2026-11-20", lastCatalogMs: Date.parse("2026-12-02T21:00:00Z") });

  srv = http.createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, headers: Object.assign({}, req.headers) });
    const u = new URL(req.url, "http://x");
    const done = await feed.serve(req, res, u.pathname, req.socket.remoteAddress);
    if (!done) { res.writeHead(404); res.end(); }
  });
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  port = srv.address().port;
  globalThis.fetch = realFetch;
});

after(() => {
  globalThis.fetch = realFetch;
  if (srv) srv.close();
  try { prices.closeDb(); } catch (e) {}
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
});

test("default_cards' printings, from the live index alone", () => {
  const picked = [...cards.all()].filter(c => cards.isFeedPrinting(c)).map(c => c.id).sort();
  assert.deepEqual(picked, FEED_IDS);
});

let manifest;
test("publish: cards, prices, sets, price days and sales days, content-named", async () => {
  const r = await feed.publishDue();
  assert.deepEqual(r.built, ["cards", "history", "sales"]);
  manifest = JSON.parse(fs.readFileSync(store.p("feed", "manifest.json"), "utf8"));
  assert.equal(manifest.schemaVersion, feed.SCHEMA_VERSION);
  assert.equal(manifest.cards.count, FEED_IDS.length);
  assert.equal(manifest.cards.shards.length, 16);
  assert.deepEqual(manifest.history.days.map(d => d.date), ["2026-12-01", "2026-12-02"]);
  assert.deepEqual(manifest.sales.days.map(d => d.date).slice(-2), ["2026-12-01", "2026-12-02"]);
  for (const f of manifest.cards.shards.concat(manifest.cards.prices, manifest.cards.sets, manifest.history.days, manifest.sales.days)) {
    assert.match(f.file, feed._.NAME);
    assert.equal(fs.statSync(store.p("feed", f.file)).size, f.bytes);
  }
  // Nothing changed: nothing rebuilt, same manifest.
  const again = await feed.publishDue();
  assert.deepEqual(again.built, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.p("feed", "manifest.json"), "utf8")), manifest);
});

test("serve: ETag and 304, immutable data files, bad names refused", async () => {
  const base = "http://127.0.0.1:" + port + "/feed/";
  const r1 = await fetch(base + "manifest.json");
  assert.equal(r1.status, 200);
  const etag = r1.headers.get("etag");
  assert.ok(etag);
  assert.equal(r1.headers.get("set-cookie"), null);
  await r1.text();
  const r2 = await fetch(base + "manifest.json", { headers: { "If-None-Match": etag } });
  assert.equal(r2.status, 304);
  assert.equal((await r2.arrayBuffer()).byteLength, 0);
  const f = manifest.cards.prices;
  const r3 = await fetch(base + f.file);
  assert.equal(r3.status, 200);
  assert.match(r3.headers.get("cache-control"), /immutable/);
  assert.equal((await r3.arrayBuffer()).byteLength, f.bytes);
  for (const bad of ["../config.json", "%2e%2e%2fconfig.json", "users.json", "cards-01.zz.ndjson.gz", ""]) {
    const r = await fetch(base + bad);
    assert.equal(r.status, 404, bad);
    await r.arrayBuffer();
  }
  const post = await fetch(base + "manifest.json", { method: "POST", body: "x" });
  assert.equal(post.status, 405);
  await post.arrayBuffer();
});

test("a file the manifest drops stays a day from when it was dropped, not from when it was written", async () => {
  const old = store.p("feed", "prices.0123456789abcdef.ndjson.gz");
  fs.writeFileSync(old, "x");
  const twoDaysAgo = new Date(Date.now() - 2 * 86400000);
  fs.utimesSync(old, twoDaysAgo, twoDaysAgo);
  await feed._.collectGarbage(manifest);
  assert.ok(fs.existsSync(old), "just dropped: kept for a day though written two days ago");
  const marks = JSON.parse(fs.readFileSync(store.p("feed", ".dropped.json"), "utf8"));
  assert.ok(marks["prices.0123456789abcdef.ndjson.gz"] > Date.now() - 60000);
  marks["prices.0123456789abcdef.ndjson.gz"] = Date.now() - 86400000 - 1000;
  fs.writeFileSync(store.p("feed", ".dropped.json"), JSON.stringify(marks));
  await feed._.collectGarbage(manifest);
  assert.ok(!fs.existsSync(old), "a day after it was dropped: gone");
  for (const f of manifest.cards.shards) assert.ok(fs.existsSync(store.p("feed", f.file)), "named files stay");
  const r = await fetch("http://127.0.0.1:" + port + "/feed/.dropped.json");
  assert.equal(r.status, 404);
  await r.arrayBuffer();
});

test("rate limit per address, bounded", () => {
  const ip = "203.0.113.9";
  let refused = 0;
  for (let i = 0; i < 700; i++) if (feed._.rateWait(ip)) refused++;
  assert.ok(refused >= 99 && refused <= 101, "600 an hour, then refused: " + refused);
  assert.ok(feed._.buckets.size < 20001);
});

test("manifest checks: newer schema, files outside the feed", () => {
  assert.throws(() => feed._.checkManifest({ schemaVersion: feed.SCHEMA_VERSION + 1 }), e => e.needsUpdate === true);
  const bad = JSON.parse(JSON.stringify(manifest));
  bad.history.days[0].file = "../../users.json";
  assert.throws(() => feed._.checkManifest(bad), /shouldn't/);
  assert.doesNotThrow(() => feed._.checkManifest(JSON.parse(JSON.stringify(manifest))));
});

/* The desktop side, in its own process (desktop mode is process-wide). */
function runDesktop(step) {
  const script = `
    "use strict";
    const path = require("path");
    const lib = n => require(path.join(${JSON.stringify(LIB)}, n));
    const store = lib("store"), cards = lib("cards"), prices = lib("prices"), mpSales = lib("mpSales"), desktop = lib("desktop"), feed = lib("feed");
    (async () => {
      const cfg = { mode: "desktop", dataDir: ${JSON.stringify(desktopDir)}, cards: { liveFallback: false }, prices: { keepDays: 400 },
        feed: { publish: false, url: "http://127.0.0.1:${port}/feed/" } };
      desktop.init(cfg);
      store.init(cfg);
      // Hermetic: only this PC answers; the guard then wraps that.
      const real = globalThis.fetch;
      globalThis.fetch = (u, o) => String(u).startsWith("http://127.0.0.1:") ? real(u, o) : Promise.reject(new TypeError("no network in tests"));
      desktop.guardFetch(cfg, () => {});
      prices.init(cfg, { log: () => {} });
      mpSales.init(cfg, { log: () => {} });
      await feed.init(cfg, { log: () => {} });
      await cards.init(cfg, { log: () => {} });
      for (let i = 0; i < 100 && !cards.ready; i++) await new Promise(r => setTimeout(r, 50));
      const r = await feed.pull({});
      const idx = [...cards.all()].map(c => [c.id, c.name, c.set, c.setName, c.collector, c.lang, c.usd, c.usdFoil, c.edhrecRank, c.legal]).sort();
      const hist = prices.dbHandle().prepare("SELECT key, date, rank, tcg_u, tcg_f, ck_u FROM price_days ORDER BY key, date").all();
      const sales = prices.dbHandle().prepare("SELECT p.sid, d.day, d.copies, d.sales, d.capped, d.avail FROM mp_sale_days d JOIN mp_printings p ON p.pid = d.pid ORDER BY p.sid, d.day").all();
      const cov = mpSales.status().coverage;
      process.stdout.write("\\n@@" + JSON.stringify({ r, idx, hist, sales, since: cov.historySince, through: cov.dataThrough, sets: cards.sets().map(s => s.code).sort(), status: feed.status() }));
      prices.closeDb();
    })().catch(e => { process.stdout.write("\\n@@" + JSON.stringify({ error: e.message })); process.exitCode = 1; });
  `;
  // Not spawnSync: this process's HTTP server must keep answering it.
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", d => (out += d));
    child.stderr.on("data", d => (err += d));
    const timer = setTimeout(() => child.kill(), 60000);
    child.on("close", () => {
      clearTimeout(timer);
      const at = out.lastIndexOf("@@");
      if (at < 0) reject(new Error("desktop step " + step + " printed nothing: " + err));
      else resolve(JSON.parse(out.slice(at + 2)));
    });
  });
}

test("pull: the desktop's index, price history and Selling fast match the owner's", async () => {
  requests = [];
  const out = await runDesktop(1);
  assert.equal(out.error, undefined, out.error);
  // Index parity: the feed's printings, with Scryfall's names, sets and prices.
  const want = [...cards.all()].filter(c => cards.isFeedPrinting(c))
    .map(c => [c.id, c.name, c.set, c.setName, c.collector, c.lang, c.scryfallUsd, c.scryfallUsdFoil, c.edhrecRank, c.legal]).sort();
  assert.deepEqual(out.idx, JSON.parse(JSON.stringify(want)));
  assert.deepEqual(out.sets, ["fbb", "tst"]);
  // Price history: both days, the non-feed printing left out.
  const keys = [...new Set(out.hist.map(h => h.key))].sort();
  assert.ok(!keys.includes("tst|3|ja"));
  assert.deepEqual(out.hist.filter(h => h.date === "2026-12-01").map(h => [h.key, h.rank, h.tcg_u, h.tcg_f, h.ck_u]),
    [["fbb|4|es", 70, 2.4, null, null], ["tst|1|en", 50, 1.1, 2.2, 1.3]]);
  assert.ok(out.hist.some(h => h.date === "2026-12-02" && h.key === "tst|1|en" && h.tcg_u === 1.5));
  // Selling fast's sales days, and where its history starts and ends.
  assert.deepEqual(out.sales.map(s => [s.sid, s.day, s.copies, s.sales, s.capped, s.avail]),
    [["id-en-1", "2026-12-01", 3, 2, 0, 10], ["id-en-1", "2026-12-02", 5, 4, 1, 8], ["id-es-4", "2026-12-01", 1, 1, 0, null]]);
  assert.equal(out.through, "2026-12-02");
  assert.ok(out.since >= "2026-11-20");
});

test("a desktop sends nothing identifying, and an unchanged feed costs one 304", async () => {
  // Node's own fetch headers (the same on every copy) and the cached ETag;
  // fetch adds pragma/cache-control: no-cache to a conditional request.
  const ALLOWED = new Set(["host", "connection", "user-agent", "accept", "accept-encoding", "accept-language", "sec-fetch-mode",
    "if-none-match", "pragma", "cache-control"]);
  assert.ok(requests.length > 5);
  for (const q of requests) {
    assert.equal(q.method, "GET");
    assert.ok(!q.url.includes("?"), "no query string: " + q.url);
    assert.match(q.url, /^\/feed\/[a-z0-9.-]+$/);
    for (const h of Object.keys(q.headers)) assert.ok(ALLOWED.has(h), "unexpected header " + h + " on " + q.url);
    assert.equal(q.headers["user-agent"], feed.UA);
    if (q.headers["if-none-match"]) assert.equal(q.url, "/feed/manifest.json", "only the manifest is asked conditionally");
  }
  // Second pull, nothing changed: just the manifest, answered 304.
  requests = [];
  const out = await runDesktop(2);
  assert.equal(out.error, undefined, out.error);
  assert.equal(requests.length, 1, JSON.stringify(requests.map(r => r.url)));
  assert.equal(requests[0].url, "/feed/manifest.json");
  assert.ok(requests[0].headers["if-none-match"]);
  assert.equal(out.r.cards, "unchanged");
  assert.equal(out.r.historyDays, 0);
  assert.equal(out.r.salesDays, 0);
});
