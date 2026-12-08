"use strict";
/* The one-way data feed (#520, slice 2 of #517).
   ------------------------------------------------
   Desktop copies of Grimoire get their card data, price history and Selling
   fast's sales counts from the owner's server, which can build what a single
   PC can't (an all-vendor price history, Mana Pool's daily sales). Data goes
   one way only: the server publishes public files, a desktop downloads them.
   This keeps working after the hosted app shuts down (#545): it needs no
   account, no session and nothing else of the hosted site.

   PUBLISH (hosted mode, `feed.publish`, on by default). publishDue() runs at
   the end of every job tick and rebuilds only what changed since the last
   build, in the data dir's feed/ folder:
     manifest.json                         what's there: schemaVersion, and per file
                                           its size and sha256
     cards-NN.<hash>.ndjson.gz  (16)       the printings Scryfall's default_cards holds
                                           (cards.isFeedPrinting), trim()'s fields minus
                                           the daily-moving ones, split by set
     prices.<hash>.ndjson.gz               [id, usd, usdFoil, usdEtched, edhrecRank]
     sets.<hash>.json.gz                   the set list
     history-YYYY-MM-DD.<hash>.ndjson.gz   one day of the price archive, every vendor
                                           (feed.historyDays, default 90)
     sales-YYYY-MM-DD.<hash>.ndjson.gz     one day of Selling fast's sales counts
                                           (feed.salesDays, default 30)
   A data file's name carries its own hash, so it never changes once written
   and is served as immutable; only manifest.json changes, and a copy that has
   it already gets 304 Not Modified. A day where only prices moved changes the
   prices file and a history day, not the card files. Files the manifest no
   longer names are deleted a day later (a desktop mid-download keeps them).
   Scale (CLAUDE.md "Card index"): the card files are written straight off
   the live all_cards index, one shard at a time through gzip with back-
   pressure, holding only references to the live records (never a copy), and
   never while the index rebuilds (it stops if one starts). The price and
   sales days are read a page at a time.

   SERVE: GET/HEAD /feed/<file>, before anything reads a cookie or a session.
   ETag + If-None-Match, a per-address rate limit (kept in memory, never
   logged), no Set-Cookie, nothing logged per request.

   PULL (desktop mode, feed on; one switch in Admin turns it off). pull() runs
   once a day: fetch the manifest (If-None-Match: an unchanged feed costs one
   304), refuse a newer schemaVersion than this copy reads, download only the
   files it doesn't have (each checked for size and sha256), rebuild the card
   index from them through cards.refreshBulk() (setBulkSource below), and file
   the new price and sales days. The requests carry nothing but the download:
   a fixed User-Agent, no cookie, no query string, no account or install ID.
   docs/flows/data-feed.dot draws it. */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const readline = require("readline");
const { Transform, Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { once } = require("events");
const store = require("./store");
const cards = require("./cards");
const prices = require("./prices");
const mpSales = require("./mpSales");
const desktop = require("./desktop");

/* A desktop refuses a manifest newer than this. Bump it only for a change an
   older copy would misread (a renamed field, a new row layout); adding a
   field it can ignore isn't one. */
const SCHEMA_VERSION = 1;
const SHARDS = 16;
const UA = "Grimoire";          // the same for every copy: nothing that tells one copy from another
const DAY_MS = 86400000;
const NAME = /^(manifest\.json|[a-z0-9-]{1,40}\.[0-9a-f]{16}\.(ndjson|json)\.gz)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

let cfg = {};
let logger = m => console.log("[feed] " + m);
const log = m => logger(m);
const fcfg = () => (cfg && cfg.feed) || {};
const feedDir = () => store.p("feed");
const localDir = () => store.p("feed-local");

/* ============================== Publish ============================== */
const publishing = () => !desktop.on() && fcfg().publish !== false;

let manifestCache = null;        // { bytes: Buffer, etag }
let publishRun = null;
const pubState = { lastBuildAt: null, lastBuild: null, error: null };

function shardOf(set) {
  let h = 0;
  for (const ch of String(set || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % SHARDS;
}
const sha256 = buf => crypto.createHash("sha256").update(buf).digest("hex");
const etagOf = sha => '"' + sha.slice(0, 32) + '"';
const yieldNow = () => new Promise(r => setImmediate(r));

async function readManifest(file) {
  try { return JSON.parse(await fsp.readFile(file, "utf8")); } catch (e) { return null; }
}

/* Writes one gzip file, hashing what lands on disk, under its content name
   `prefix.<hash16><ext>`. produce(write) awaits write(line) for back-pressure. */
async function writeGz(prefix, ext, produce) {
  const dir = feedDir();
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, ".tmp-" + prefix + "-" + process.pid + "-" + crypto.randomBytes(4).toString("hex"));
  const gz = zlib.createGzip({ level: 6 });
  const hash = crypto.createHash("sha256");
  let bytes = 0, count = 0;
  const tap = new Transform({ transform(ch, enc, cb) { hash.update(ch); bytes += ch.length; cb(null, ch); } });
  const done = pipeline(gz, tap, fs.createWriteStream(tmp));
  const write = async line => {
    count++;
    if (!gz.write(line)) await once(gz, "drain");
  };
  try {
    await produce(write);
    gz.end();
    await done;
  } catch (e) {
    gz.destroy(e);
    await done.catch(() => {});
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
  const sha = hash.digest("hex");
  const file = prefix + "." + sha.slice(0, 16) + ext;
  await store.renameWithRetry(tmp, path.join(dir, file));
  return { file, bytes, sha256: sha, count };
}

const exists = async file => !!(await fsp.stat(path.join(feedDir(), file)).catch(() => null));

class Abort extends Error {}
const stopIfRebuilding = () => {
  if (cards.status().building) throw new Abort("the card index started rebuilding - the feed waits for the next tick");
};

/* The card files, straight off the live index. Only references to live
   records are held (about 120k of them), sorted per shard so the same data
   always gives the same bytes. */
async function buildCards() {
  const shards = Array.from({ length: SHARDS }, () => []);
  let i = 0;
  for (const card of cards.all()) {
    if (cards.isFeedPrinting(card)) shards[shardOf(card.set)].push(card);
    if (++i % 20000 === 0) { await yieldNow(); stopIfRebuilding(); }
  }
  const keyOf = c => cards.printKey(c.set, c.collector, c.lang) + "|" + c.id;
  const fields = cards.feedFields();
  const out = { shards: [], count: 0 };
  for (let n = 0; n < SHARDS; n++) {
    const list = shards[n].map(c => [keyOf(c), c]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(x => x[1]);
    shards[n] = list;
    out.shards.push(await writeGz("cards-" + String(n).padStart(2, "0"), ".ndjson.gz", async write => {
      for (let j = 0; j < list.length; j++) {
        await write(JSON.stringify(list[j], fields) + "\n");
        if (j % 5000 === 4999) stopIfRebuilding();
      }
    }));
    out.count += list.length;
  }
  out.prices = await writeGz("prices", ".ndjson.gz", async write => {
    for (const list of shards) for (const c of list) await write(JSON.stringify(cards.feedPrices(c)) + "\n");
  });
  shards.length = 0;
  out.sets = await writeGz("sets", ".json.gz", async write => { await write(JSON.stringify({ sets: cards.sets() })); });
  const st = cards.status();
  out.source = { bulkType: st.bulkType, updatedAt: st.updatedAt };
  out.fields = fields;
  // Content id: a desktop rebuilds its index only when this moves.
  out.id = sha256(out.shards.map(s => s.sha256).concat(out.prices.sha256, out.sets.sha256).join("|")).slice(0, 32);
  return out;
}

/* A price-archive key the feed carries: an English printing, or one that is
   itself the printing default_cards would hold. */
function feedKey(key) {
  const lang = String(key).split("|")[2] || "en";
  if (lang === "en") return true;
  return cards.isFeedPrinting(cards.byKey(key));
}

async function buildHistory(prev) {
  const keep = Math.max(1, Number(fcfg().historyDays) || 90);
  const dates = (await prices.availableDates()).slice(-keep);
  const cols = prices.PRICE_COLS.slice();
  const sameCols = prev && Array.isArray(prev.cols) && prev.cols.join() === cols.join();
  const old = new Map(sameCols ? (prev.days || []).map(d => [d.date, d]) : []);
  const days = [];
  let changed = !sameCols || !prev || (prev.days || []).length !== dates.length;
  for (const date of dates) {
    const info = prices.snapshotInfo(date) || {};
    const stamp = (info.builtAt || "") + "|" + (info.count || 0);
    const had = old.get(date);
    if (had && had.stamp === stamp && await exists(had.file)) { days.push(had); continue; }
    const f = await writeGz("history-" + date, ".ndjson.gz", async write => {
      for (let after = ""; ;) {
        const rows = prices.dayPage(date, after, 5000);
        if (!rows.length) break;
        for (const r of rows) {
          if (!feedKey(r.key)) continue;
          const line = [r.key, r.rank == null ? null : r.rank];
          for (const c of cols) line.push(r[c] == null ? null : r[c]);
          while (line.length > 2 && line[line.length - 1] === null) line.pop();
          await write(JSON.stringify(line) + "\n");
        }
        after = rows[rows.length - 1].key;
        await yieldNow();
      }
    });
    days.push(Object.assign({ date, stamp }, f));
    changed = true;
  }
  return { changed, value: { cols, days } };
}

async function buildSales(prev) {
  const meta = mpSales.feedMeta();
  if (!meta) return { changed: !!prev, value: null };
  const stamp = String(meta.lastIngestMs);
  if (prev && prev.stamp === stamp) {
    let all = true;
    for (const d of prev.days || []) if (!(await exists(d.file))) { all = false; break; }
    if (all) return { changed: false, value: prev };
  }
  const keep = Math.max(1, Number(fcfg().salesDays) || 30);
  const days = [];
  for (let k = keep - 1; k >= 0; k--) {
    const day = prices.shiftDate(meta.dataDay, -k);
    if (meta.historySince && day < meta.historySince) continue;
    const f = await writeGz("sales-" + day, ".ndjson.gz", async write => {
      for (let after = 0; ;) {
        const page = mpSales.feedDayPage(day, after, 5000);
        if (!page.rows.length) break;
        for (const r of page.rows) await write(JSON.stringify(r) + "\n");
        after = page.last;
        await yieldNow();
      }
    });
    days.push(Object.assign({ date: day }, f));
  }
  return {
    changed: true,
    value: {
      stamp, historySince: meta.historySince, lastCatalogAt: new Date(meta.lastCatalogMs).toISOString(),
      dataThrough: meta.dataDay, days
    }
  };
}

async function writeManifest(m) {
  const bytes = Buffer.from(JSON.stringify(m), "utf8");
  await store.writeFileAtomic(path.join(feedDir(), "manifest.json"), bytes.toString("utf8"));
  manifestCache = { bytes, etag: etagOf(sha256(bytes)) };
}

/* Every file the manifest names, plus manifest.json itself, stays. A file it
   stops naming stays a day after that moment (not after it was written: a
   desktop that read the previous manifest may still be downloading it), the
   moment kept in .dropped.json (never served: the name pattern refuses it).
   A stray temp file goes after an hour. */
const DROPPED = ".dropped.json";
async function collectGarbage(m) {
  const keep = new Set(["manifest.json", DROPPED]);
  const c = m.cards;
  if (c) for (const f of c.shards.concat(c.prices, c.sets)) keep.add(f.file);
  for (const d of (m.history && m.history.days) || []) keep.add(d.file);
  for (const d of (m.sales && m.sales.days) || []) keep.add(d.file);
  const droppedFile = path.join(feedDir(), DROPPED);
  const before = (await readManifest(droppedFile)) || {};
  const dropped = {};
  const now = Date.now();
  let removed = 0;
  for (const name of await fsp.readdir(feedDir()).catch(() => [])) {
    if (keep.has(name)) continue;
    const f = path.join(feedDir(), name);
    const st = await fsp.stat(f).catch(() => null);
    if (!st || !st.isFile()) continue;
    if (name.startsWith(".tmp-")) {
      if (now - st.mtimeMs > 3600000) { await fsp.unlink(f).catch(() => {}); removed++; }
      continue;
    }
    const since = Number(before[name]) || now;
    if (now - since > DAY_MS) { await fsp.unlink(f).catch(() => {}); removed++; }
    else dropped[name] = since;
  }
  if (JSON.stringify(dropped) !== JSON.stringify(before)) await store.writeFileAtomic(droppedFile, JSON.stringify(dropped));
  return removed;
}

/* Rebuilds whatever changed since the last build. Never alongside a card
   index rebuild or Selling fast's pull (memory), never two at once. */
async function publishDue() {
  if (!publishing()) return { skipped: "not publishing" };
  if (publishRun) return { skipped: "already building" };
  if (!cards.ready) return { skipped: "card index not loaded" };
  if (cards.status().building || mpSales.busy()) return { skipped: "another data job is running" };
  publishRun = (async () => {
    const t0 = Date.now();
    const rss0 = process.memoryUsage().rss;
    let peak = rss0;
    const sampler = setInterval(() => { const r = process.memoryUsage().rss; if (r > peak) peak = r; }, 250);
    sampler.unref();
    try {
      const prev = await readManifest(path.join(feedDir(), "manifest.json")) || {};
      const next = {
        schemaVersion: SCHEMA_VERSION, builtAt: prev.builtAt || null,
        cards: prev.cards || null, history: prev.history || null, sales: prev.sales || null
      };
      const did = [];
      const st = cards.status();
      const cardStamp = [st.bulkType, st.updatedAt, st.builtAt, st.count].join("|");
      let cardsOk = next.cards && next.cards.stamp === cardStamp;
      if (cardsOk) for (const f of next.cards.shards.concat(next.cards.prices, next.cards.sets)) if (!(await exists(f.file))) { cardsOk = false; break; }
      if (!cardsOk) { next.cards = Object.assign({ stamp: cardStamp }, await buildCards()); did.push("cards"); }
      const h = await buildHistory(next.history);
      if (h.changed) { next.history = h.value; did.push("history"); }
      const s = await buildSales(next.sales);
      if (s.changed) { next.sales = s.value; did.push("sales"); }
      if (did.length || prev.schemaVersion !== SCHEMA_VERSION) {
        next.builtAt = new Date().toISOString();
        await writeManifest(next);
      }
      const removed = await collectGarbage(next);
      const result = {
        built: did, ms: Date.now() - t0, removed,
        rssMb: Math.round(rss0 / 1048576), peakRssMb: Math.round(peak / 1048576),
        cards: next.cards ? next.cards.count : 0,
        historyDays: next.history ? next.history.days.length : 0, salesDays: next.sales ? next.sales.days.length : 0
      };
      if (did.length) {
        log("built " + did.join(" + ") + " in " + Math.round(result.ms / 1000) + "s (" + result.cards.toLocaleString() + " printings, " +
          result.historyDays + " price days, " + result.salesDays + " sales days; memory " + result.rssMb + " MB -> peak " + result.peakRssMb + " MB)");
      }
      pubState.lastBuildAt = new Date().toISOString();
      pubState.lastBuild = result;
      pubState.error = null;
      return result;
    } catch (e) {
      if (e instanceof Abort) { log(e.message); return { skipped: e.message }; }
      pubState.error = e.message || String(e);
      throw e;
    } finally {
      clearInterval(sampler);
    }
  })();
  try { return await publishRun; } finally { publishRun = null; }
}

/* ------------------------------ serving ------------------------------ */
/* Per-address token bucket: a full first download is ~140 requests. Kept in
   memory for the rate limit only, bounded, never written anywhere. */
const buckets = new Map();
const MAX_BUCKETS = 20000;
function rateWait(ip) {
  const cap = Math.max(10, Number(fcfg().ratePerHour) || 600);
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b) {
    if (buckets.size >= MAX_BUCKETS) {
      for (const [k, v] of buckets) if (v.tokens + (now - v.at) * cap / 3600000 >= cap) buckets.delete(k);
      if (buckets.size >= MAX_BUCKETS) buckets.clear();
    }
    b = { tokens: cap, at: now };
    buckets.set(ip, b);
  }
  b.tokens = Math.min(cap, b.tokens + (now - b.at) * cap / 3600000);
  b.at = now;
  if (b.tokens < 1) return Math.max(1, Math.ceil((1 - b.tokens) * 3600 / cap));
  b.tokens -= 1;
  return 0;
}

function plain(res, status, text, extra) {
  res.writeHead(status, Object.assign({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }, extra || {}));
  res.end(text);
}
const matches = (inm, etag) => !!inm && String(inm).split(",").map(s => s.trim().replace(/^W\//, "")).includes(etag);

/* GET/HEAD /feed/<file>. Answers every /feed/ request itself; true when it did. */
async function serve(req, res, pathname, ip) {
  if (!pathname.startsWith("/feed/")) return false;
  if (!publishing()) { plain(res, 404, "Not found"); return true; }
  const method = (req.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") { plain(res, 405, "Method not allowed", { Allow: "GET, HEAD" }); return true; }
  const name = pathname.slice("/feed/".length);
  if (!NAME.test(name)) { plain(res, 404, "Not found"); return true; }
  const wait = rateWait(String(ip || ""));
  if (wait) { plain(res, 429, "Too many requests. Try again later.", { "Retry-After": String(wait) }); return true; }
  const head = method === "HEAD";
  const common = { "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*" };
  if (name === "manifest.json") {
    if (!manifestCache) {
      const buf = await fsp.readFile(path.join(feedDir(), "manifest.json")).catch(() => null);
      if (!buf) { plain(res, 404, "The feed hasn't been built yet."); return true; }
      manifestCache = { bytes: buf, etag: etagOf(sha256(buf)) };
    }
    const m = manifestCache;
    const h = Object.assign({ ETag: m.etag, "Cache-Control": "no-cache" }, common);
    if (matches(req.headers["if-none-match"], m.etag)) { res.writeHead(304, h); res.end(); return true; }
    res.writeHead(200, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Content-Length": m.bytes.length }, h));
    res.end(head ? undefined : m.bytes);
    return true;
  }
  const file = path.join(feedDir(), name);
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) { plain(res, 404, "Not found"); return true; }
  const etag = '"' + name.split(".")[1] + '"';
  const h = Object.assign({ ETag: etag, "Cache-Control": "public, max-age=31536000, immutable" }, common);
  if (matches(req.headers["if-none-match"], etag)) { res.writeHead(304, h); res.end(); return true; }
  res.writeHead(200, Object.assign({ "Content-Type": "application/gzip", "Content-Length": st.size }, h));
  if (head) { res.end(); return true; }
  await pipeline(fs.createReadStream(file), res).catch(() => {});
  return true;
}

/* ============================== Pull (desktop) ============================== */
let enabled = true;              // the Admin switch (desktop.json "feed")
const pulling = () => desktop.on() && enabled && !!fcfg().url;
const baseUrl = () => { const u = String(fcfg().url || ""); return u.endsWith("/") ? u : u + "/"; };

let pullRun = null;
let current = null;              // { manifest, at } for this pull
const pullState = { lastPullAt: null, lastChangeAt: null, lastResult: null, error: null, needsUpdate: false, running: false };

/* The one place a desktop copy talks to the feed. Nothing but the download:
   a fixed User-Agent, the cached ETag, no cookie or credentials, no query. */
function feedGet(file, etag) {
  const headers = { "User-Agent": UA, Accept: "*/*" };
  if (etag) headers["If-None-Match"] = etag;
  return fetch(baseUrl() + file, { headers, redirect: "error", credentials: "omit" });
}

function checkManifest(m) {
  if (!m || typeof m !== "object") throw new Error("the data feed sent something that isn't a feed manifest");
  if (Number(m.schemaVersion) > SCHEMA_VERSION) {
    pullState.needsUpdate = true;
    throw Object.assign(new Error("The data feed has moved to a newer format. Update Grimoire to keep getting card data and prices."), { needsUpdate: true });
  }
  pullState.needsUpdate = false;
  const files = [];
  if (m.cards) files.push(...(m.cards.shards || []), m.cards.prices, m.cards.sets);
  for (const d of (m.history && m.history.days) || []) { if (!DATE.test(d.date)) throw new Error("bad date in the feed"); files.push(d); }
  for (const d of (m.sales && m.sales.days) || []) { if (!DATE.test(d.date)) throw new Error("bad date in the feed"); files.push(d); }
  for (const f of files) {
    if (!f || !NAME.test(String(f.file)) || f.file === "manifest.json" || !/^[0-9a-f]{64}$/.test(String(f.sha256)) || !(Number(f.bytes) >= 0)) {
      throw new Error("the data feed's manifest names a file it shouldn't");
    }
  }
  return m;
}

/* The feed's manifest, fetched at most once per pull. 304: the copy on disk
   is current. */
async function manifestNow(fresh) {
  if (!fresh && current && Date.now() - current.at < 10 * 60000) return current.manifest;
  const mfile = path.join(localDir(), "manifest.json");
  const saved = await readManifest(mfile);
  const etag = saved && saved.__etag ? saved.__etag : null;
  const r = await feedGet("manifest.json", saved ? etag : null);
  let m;
  if (r.status === 304 && saved) {
    m = saved;
  } else {
    if (!r.ok) throw new Error("the data feed answered HTTP " + r.status);
    const text = await r.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { throw new Error("the data feed's manifest isn't readable"); }
    m = checkManifest(parsed);
    m.__etag = r.headers.get("etag") || null;
    await store.writeFileAtomic(mfile, JSON.stringify(m));
    pullState.lastChangeAt = new Date().toISOString();
  }
  checkManifest(m);
  current = { manifest: m, at: Date.now() };
  return m;
}

const localFile = f => path.join(localDir(), "files", f.file);

/* A data file on disk, downloaded if this copy doesn't have it yet, checked
   for size and sha256 before it's used. */
async function ensureFile(f) {
  const dest = localFile(f);
  const have = await fsp.stat(dest).catch(() => null);
  if (have && have.size === Number(f.bytes)) return dest;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const r = await feedGet(f.file, null);
  if (!r.ok || !r.body) throw new Error("the data feed answered HTTP " + r.status + " for " + f.file);
  const tmp = dest + ".part";
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  const limit = Number(f.bytes);
  const tap = new Transform({
    transform(ch, enc, cb) {
      bytes += ch.length;
      if (bytes > limit) return cb(new Error(f.file + " is bigger than the manifest says"));
      hash.update(ch); cb(null, ch);
    }
  });
  try {
    await pipeline(Readable.fromWeb(r.body), tap, fs.createWriteStream(tmp));
    const sha = hash.digest("hex");
    if (bytes !== limit || sha !== f.sha256) throw new Error(f.file + " arrived damaged (size or checksum doesn't match) - it's fetched again next time");
    await store.renameWithRetry(tmp, dest);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
  return dest;
}

/* Each line of a gzip NDJSON file, parsed. */
async function eachLine(file, fn) {
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let n = 0;
  for await (const line of rl) {
    if (!line) continue;
    let v;
    try { v = JSON.parse(line); } catch (e) { continue; }
    await fn(v);
    n++;
  }
  return n;
}
async function* lines(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    try { yield JSON.parse(line); } catch (e) { /* skip one bad line */ }
  }
}

/* The card index's source while the feed is on (cards.setBulkSource). */
const bulkSource = {
  enabled: () => pulling(),
  async info() {
    const m = await manifestNow(false);
    const c = m.cards;
    if (!c || !Array.isArray(c.shards) || !c.shards.length) throw new Error("the data feed has no card data yet");
    for (const f of c.shards.concat(c.prices, c.sets)) await ensureFile(f);
    return { type: "feed", updatedAt: (c.source && c.source.updatedAt) || m.builtAt, id: c.id || null, count: c.count };
  },
  async stream(accept) {
    const c = current.manifest.cards;
    const px = new Map();
    await eachLine(localFile(c.prices), row => { if (Array.isArray(row) && row[0]) px.set(row[0], row); });
    let n = 0;
    for (const s of c.shards) {
      await eachLine(localFile(s), rec => { if (rec && rec.id) { accept(cards.fromFeed(rec, px.get(rec.id))); n++; } });
    }
    return n;
  },
  async sets() {
    const c = current.manifest.cards;
    const text = zlib.gunzipSync(await fsp.readFile(localFile(c.sets))).toString("utf8");
    return (JSON.parse(text) || {}).sets || [];
  }
};

async function readApplied() {
  const a = await store.readJson(path.join(localDir(), "applied.json"), null).catch(() => null);
  return { history: (a && a.history) || {}, sales: (a && a.sales) || {} };
}
const writeApplied = a => store.writeJson(path.join(localDir(), "applied.json"), a);

async function applyHistory(m, applied) {
  const h = m.history;
  if (!h || !Array.isArray(h.days)) return 0;
  const keepFrom = prices.daysAgo(Math.max(30, Number((cfg.prices || {}).keepDays) || 400));
  let n = 0;
  for (const d of h.days) {
    if (applied.history[d.date] === d.sha256 || d.date < keepFrom) continue;
    const file = await ensureFile(d);
    await prices.importDay(d.date, h.cols, lines(file));
    applied.history[d.date] = d.sha256;
    await writeApplied(applied);
    await fsp.unlink(file).catch(() => {});
    n++;
  }
  if (n) await prices.afterImport();
  for (const date of Object.keys(applied.history)) if (date < keepFrom) delete applied.history[date];
  return n;
}

async function applySales(m, applied) {
  const s = m.sales;
  if (!s || !Array.isArray(s.days)) return 0;
  let n = 0;
  for (const d of s.days) {
    if (applied.sales[d.date] === d.sha256) continue;
    const file = await ensureFile(d);
    const rows = [];
    for await (const r of lines(file)) rows.push(r);
    mpSales.importFeedDay(d.date, rows);
    applied.sales[d.date] = d.sha256;
    await writeApplied(applied);
    await fsp.unlink(file).catch(() => {});
    n++;
  }
  if (n) {
    // History on this copy starts where the owner's does, or at the first day
    // it got from the feed, whichever is later; an earlier start stays.
    const firstDay = s.days.length ? s.days[0].date : null;
    const theirs = s.historySince && firstDay && s.historySince > firstDay ? s.historySince : (firstDay || s.historySince);
    const mine = (mpSales.readMeta() || {}).historySince || null;
    mpSales.setFeedMeta({
      historySince: mine && mine < theirs ? mine : theirs,
      lastCatalogMs: s.lastCatalogAt ? Date.parse(s.lastCatalogAt) : null
    });
  }
  const cutoff = prices.shiftDate(prices.today(), -100);
  for (const day of Object.keys(applied.sales)) if (day < cutoff) delete applied.sales[day];
  return n;
}

/* Card files the current manifest no longer names, and leftovers. */
async function tidyLocal(m) {
  const keep = new Set();
  if (m.cards) for (const f of m.cards.shards.concat(m.cards.prices, m.cards.sets)) keep.add(f.file);
  const dir = path.join(localDir(), "files");
  for (const name of await fsp.readdir(dir).catch(() => [])) {
    if (!keep.has(name)) await fsp.unlink(path.join(dir, name)).catch(() => {});
  }
}

/* The daily pull: card index, then the new price days, then the sales days. */
async function pull(opts) {
  const o = opts || {};
  if (!pulling()) return { skipped: "the data feed is off" };
  if (pullRun) return { skipped: "already updating" };
  pullState.running = true;
  pullRun = (async () => {
    const t0 = Date.now();
    try {
      await manifestNow(true);
      const m = current.manifest;
      const c = await cards.refreshBulk({ force: !!o.force });
      const applied = await readApplied();
      const history = await applyHistory(m, applied);
      const sales = await applySales(m, applied);
      await writeApplied(applied);
      await tidyLocal(m);
      const result = {
        cards: c && c.skipped ? c.skipped : "rebuilt", historyDays: history, salesDays: sales,
        feedBuiltAt: m.builtAt || null, ms: Date.now() - t0
      };
      pullState.lastPullAt = new Date().toISOString();
      pullState.lastResult = result;
      pullState.error = null;
      log("pulled: cards " + result.cards + ", " + history + " new price day(s), " + sales + " new sales day(s) in " + Math.round(result.ms / 1000) + "s");
      return result;
    } catch (e) {
      pullState.error = e.message || String(e);
      log("pull failed: " + pullState.error);
      throw e;
    }
  })();
  try { return await pullRun; } finally { pullRun = null; pullState.running = false; }
}

function setEnabled(on) {
  enabled = !!on;
  desktop.setFeedEnabled(enabled);
}

function status() {
  if (desktop.on()) {
    const m = current && current.manifest;
    return Object.assign({ role: "pull", on: enabled, host: desktop.hostOf(fcfg().url || ""), manifestBuiltAt: m ? m.builtAt : null,
      pricesThrough: m && m.history && m.history.days.length ? m.history.days[m.history.days.length - 1].date : null }, pullState);
  }
  return Object.assign({ role: "publish", on: publishing() }, pubState);
}

async function init(config, opts) {
  cfg = config || {};
  if (opts && opts.log) logger = opts.log;
  if (desktop.on()) {
    const ds = await desktop.readSettings(store).catch(() => ({ feed: true }));
    setEnabled(ds.feed !== false);
    cards.setBulkSource(bulkSource);
  }
}

module.exports = {
  init, publishing, publishDue, serve, pulling, pull, setEnabled, status,
  SCHEMA_VERSION, UA,
  // for tests
  _: { shardOf, rateWait, buckets, checkManifest, feedGet, collectGarbage, NAME }
};
