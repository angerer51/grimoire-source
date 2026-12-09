"use strict";
/* Local backups (#546, part of #545): desktop Grimoire only. A backup is one
   file in a folder the owner picks (a USB drive, or their own OneDrive /
   Google Drive / Dropbox folder), made on a schedule or with Back up now,
   keeping the newest `keep` of them. Restore puts one back, all or nothing.

   The file: move.js's shape (#522), so the same reader and path rules serve
   both. gzip of one JSON object per line:
     { kind: "grimoire-backup", format, createdAt, appVersion, accounts,
       stores, includesPrices }              the manifest, always line one
     { path, data }                          a JSON file of the data folder
     { path, blob: true } { c } ... { done, size, sha256 }
                                             any other file (secret.key, the
                                             price database), base64 chunks
     { end: true, entries, counts, bytes }   so a cut-off file is caught
   It is self-contained: the paid backup (#548/#549) encrypts this same file
   and uploads it, and readManifest() reads line one for its listing.

   Unlike a move file it is the whole data folder, credentials included
   (passwords' hashes, two-factor secrets, the key that seals the Mana Pool
   connection): it's the owner's own copy of their own machine. Left out:
   what comes back by itself (card data, the data feed's files), what's only
   true for this run (sessions, restart and job bookkeeping, tmp/, the log),
   this PC's backup settings, and every collection's earlier versions (rev/:
   each a whole copy of the collection; the backups are the versions now).
   The price history (prices.db) only when `prices` is ticked: it grows to
   about a gigabyte at the 400 days a copy keeps, and the data feed brings
   back only its last 90 days (Selling fast's sales: 30) by itself.

   Consistency while the app runs: every JSON file is written whole by a
   rename (store.writeFileAtomic), so each is read whole, never torn. The
   price database is copied with SQLite's own online backup (or VACUUM INTO
   on a Node without it), never as a file.

   Restore: the file is read and checked in full into tmp/restore-<id>/
   (format first: a newer one is refused before anything else), and a
   marker is left for the graceful restart. The next boot, before anything
   opens a file, moves what's there now into restore-undo/ and the staged
   files into place; any failure puts everything back. A crash part way
   leaves the marker in "swapping", and the boot after that puts it back. */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { once } = require("events");
const store = require("./store");
const move = require("./move");

const KIND = "grimoire-backup";
const FORMAT = 1;
const EXT = ".grimoire-backup";
const NAME = /^Grimoire-backup-\d{4}-\d{2}-\d{2}-\d{6}\.grimoire-backup$/;
const SETTINGS_FILE = "backup.json";
const PENDING_FILE = "restore-pending.json";
const UNDO_DIR = "restore-undo";
const PRICES_DB = "prices/prices.db";
const SCHEDULES = ["daily", "weekly", "off"];
const DEFAULT_KEEP = 14;
const KEEP_MAX = 365;
const CHUNK = 512 * 1024;
const DAY_MS = 86400000;
const RETRY_MS = 3600000;          // a failed scheduled backup tries again an hour later
const WARN_DAYS = { daily: 3, weekly: 10 };

const err = (status, message) => Object.assign(new Error(message), { status });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const exists = f => fsp.access(f).then(() => true, () => false);
/* Until a stream wants more (or has ended or failed), with no listener left behind. */
function drained(...streams) {
  return new Promise(resolve => {
    const evs = ["drain", "error", "close"];
    const done = () => { for (const s of streams) for (const ev of evs) s.off(ev, done); resolve(); };
    for (const s of streams) for (const ev of evs) s.on(ev, done);
  });
}

/* ------------------------------ what goes in ------------------------------ */
/* Top-level names in the data folder that a backup leaves out, and a restore
   leaves as they are. */
const LEFT_OUT = new Set([
  "cards", "feed", "feed-local", "tmp", "prices",
  "sessions.json", "kiosk-sessions.json", "password-resets.json",
  "restart.json", "digest-request.json", "jobs.json",
  SETTINGS_FILE, PENDING_FILE, UNDO_DIR
]);
// Files set aside as corrupt, half-written ones, the server's log, and the
// data kept from before earlier restores.
const LEFT_OUT_NAME = /(\.corrupt\.\d+|\.tmp|\.partial)$|^server\.log|^restore-undo-/;
// Which feed days are already in prices.db (feed.js readApplied): it goes
// with the database, or a restored older one would never get those days back.
const FEED_APPLIED = "feed-local/applied.json";
const REV_DIR = /^(users|stores)\/[^/]+\/rev$/;

/* A top-level name a backup covers. */
const coveredTop = name => move.SEG.test(name) && !LEFT_OUT.has(name) && !LEFT_OUT_NAME.test(name);

/* May a backup hold this data-dir relative path? Never "..", never a
   dotfile (move.SEG), never anything left out above. */
function backupPath(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 400) return false;
  if (rel === PRICES_DB) return true;
  const bits = rel.split("/");
  if (bits.some(b => !move.SEG.test(b) || b.includes(".."))) return false;
  if (!coveredTop(bits[0]) || LEFT_OUT_NAME.test(bits[bits.length - 1])) return false;
  if (bits.length >= 3 && REV_DIR.test(bits.slice(0, 3).join("/"))) return false;
  return true;
}

/* Every file a backup takes, sorted, and what it had to skip (a name it
   can't carry). */
async function filesToBackUp() {
  const out = [], skipped = [];
  async function walk(dir, rel) {
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    for (const d of ents) {
      const r = rel ? rel + "/" + d.name : d.name;
      if (!rel && (LEFT_OUT.has(d.name) || LEFT_OUT_NAME.test(d.name))) continue;   // restore-undo-* too
      if (d.isDirectory()) { if (!REV_DIR.test(r)) await walk(path.join(dir, d.name), r); }
      else if (d.isFile()) {
        if (backupPath(r)) out.push(r);
        else if (!LEFT_OUT_NAME.test(d.name)) skipped.push(r);
      }
    }
  }
  await walk(store.dir(), "");
  return { files: out.sort(), skipped };
}

/* Windows can hold a file for a moment (Defender, the indexer). */
async function readRetry(file) {
  for (let i = 0; ; i++) {
    try { return await fsp.readFile(file); }
    catch (e) {
      if (e.code === "ENOENT") return null;
      if (!["EBUSY", "EPERM", "EACCES"].includes(e.code) || i >= 6) throw e;
      await sleep(40 * 2 ** i);
    }
  }
}

/* ------------------------------ writing ------------------------------ */
/* gzip JSON lines into destFile. An error on the way (a drive pulled out)
   is kept and thrown by the next line(), never left unhandled. */
function gzLines(destFile) {
  const gz = require("zlib").createGzip({ level: 6 });
  const out = fs.createWriteStream(destFile);
  let failed = null;
  const closed = new Promise(r => out.on("close", r));
  gz.on("error", e => { failed = failed || e; });
  out.on("error", e => { failed = failed || e; });
  gz.pipe(out);
  return {
    async line(obj) {
      if (failed) throw failed;
      if (!gz.write(JSON.stringify(obj) + "\n")) {
        await drained(gz, out);
        if (failed) throw failed;
      }
    },
    async finish() { gz.end(); await closed; if (failed) throw failed; },
    destroy() { gz.destroy(); out.destroy(); return closed; }
  };
}

async function blobLines(w, rel, source, job) {
  const hash = crypto.createHash("sha256");
  let size = 0;
  await w.line({ path: rel, blob: true });
  const put = async buf => { hash.update(buf); size += buf.length; await w.line({ c: buf.toString("base64") }); };
  if (Buffer.isBuffer(source)) {
    for (let i = 0; i < source.length; i += CHUNK) await put(source.subarray(i, i + CHUNK));
  } else {
    const rs = fs.createReadStream(source, { highWaterMark: CHUNK });
    try {
      for await (const buf of rs) { if (job && job.aborted) throw stopped(); await put(buf); }
    } finally { rs.destroy(); }
  }
  await w.line({ done: rel, size, sha256: hash.digest("hex") });
  return size;
}
const stopped = () => err(503, "The backup stopped because Grimoire is restarting or closing. It runs again later.");

/* A consistent copy of the price database at dest, taken while the app
   keeps using it. db: the open DatabaseSync (prices.dbHandle()). */
async function snapshotDb(db, dest) {
  if (!db) throw err(500, "The price history isn't open, so it can't be backed up right now.");
  const sqlite = require("node:sqlite");
  // The online backup runs in steps off the main thread (Node 22.16+), and
  // copies the writes this connection makes meanwhile.
  if (typeof sqlite.backup === "function") { await sqlite.backup(db, dest); return; }
  db.prepare("VACUUM INTO ?").run(dest);
}

/* "2026-12-09-140512", local time: the file name sorts by when it was made. */
function stampOf(d) {
  const z = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + "-" + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
}

/* Writes one backup into folder, then reads it back in full. Returns
   { file, name, size, bytes, entries, counts, skipped, ms }. opts:
   { folder, prices, version, db (the open price database), job }. */
async function writeBackup(opts) {
  const job = opts.job || { aborted: false };
  const started = Date.now();
  let name = "Grimoire-backup-" + stampOf(new Date(started)) + EXT;
  // Two in the same second (Back up now pressed right after the schedule).
  for (let i = 1; await exists(path.join(opts.folder, name)); i++) {
    name = "Grimoire-backup-" + stampOf(new Date(started + i * 1000)) + EXT;
  }
  const final = path.join(opts.folder, name);
  const partial = final + ".partial";
  const { files, skipped } = await filesToBackUp();
  job.total = files.length + (opts.prices ? 1 : 0);
  job.done = 0;
  const users = (await store.readJson(store.p("users.json"), {}).catch(() => ({}))).users || [];
  const storeList = (await store.readJson(store.p("stores.json"), {}).catch(() => ({}))).stores || [];
  const counts = move.emptyCounts();
  let entries = 0, bytes = 0, dbTmp = null;
  const w = gzLines(partial);
  try {
    await w.line({
      kind: KIND, format: FORMAT, createdAt: new Date(started).toISOString(), appVersion: opts.version || "",
      accounts: users.map(u => u && u.username).filter(Boolean),
      stores: storeList.filter(s => s && !s.archived).map(s => s.name || "Store"),
      includesPrices: !!opts.prices,
      reason: opts.reason || ""
    });
    for (const rel of files) {
      if (job.aborted) throw stopped();
      const buf = await readRetry(store.p(...rel.split("/")));
      if (buf == null) continue;   // gone since the listing
      let data, json = false;
      if (rel.endsWith(".json")) { try { data = JSON.parse(buf.toString("utf8")); json = true; } catch (e) { /* carried as it is */ } }
      if (json) {
        move.countInto(counts, rel, data);
        if (rel === "users.json") counts.accounts = Array.isArray(data && data.users) ? data.users.length : 0;
        if (rel === "stores.json") counts.stores = Array.isArray(data && data.stores) ? data.stores.length : 0;
        await w.line({ path: rel, data });
      } else await blobLines(w, rel, buf, job);
      bytes += buf.length;
      entries++;
      job.done++;
    }
    if (opts.prices) {
      job.phase = "prices";
      dbTmp = store.p("tmp", "backup-prices-" + crypto.randomBytes(6).toString("hex") + ".tmp");
      await snapshotDb(opts.db, dbTmp);
      job.phase = "";
      if (job.aborted) throw stopped();
      bytes += await blobLines(w, PRICES_DB, dbTmp, job);
      entries++;
      job.done++;
    }
    await w.line({ end: true, entries, counts, bytes });
    await w.finish();
    await renameHard(partial, final);
  } catch (e) {
    await w.destroy();
    await fsp.unlink(partial).catch(() => {});
    throw e;
  } finally {
    job.phase = "";
    if (dbTmp) await fsp.rm(dbTmp, { force: true }).catch(() => {});
  }
  // A backup nobody can read back is no backup.
  job.phase = "checking";
  try { await readBackup(final, null, { job }); }
  catch (e) {
    await fsp.unlink(final).catch(() => {});
    if (job.aborted) throw stopped();
    throw err(500, "The backup was written but didn't read back right (" + e.message + "). The folder or drive may be failing.");
  } finally { job.phase = ""; }
  const size = (await fsp.stat(final)).size;
  return { file: final, name, size, bytes, entries, counts, skipped, ms: Date.now() - started };
}

/* Deletes the oldest backups in folder past `keep`. Only files named like
   ours: nothing else in the folder is ever touched. */
async function prune(folder, keep, justMade) {
  const all = await fsp.readdir(folder).catch(() => []);
  const names = all.filter(n => NAME.test(n)).sort();
  const gone = [];
  // Our own half-written files, left by a quit or a crash mid-backup. A day
  // old, so never the one being written now.
  for (const n of all.filter(x => x.endsWith(".partial") && NAME.test(x.slice(0, -8)))) {
    const f = path.join(folder, n);
    const st = await fsp.stat(f).catch(() => null);
    if (st && st.isFile() && Date.now() - st.mtimeMs > DAY_MS && await fsp.unlink(f).then(() => true, () => false)) gone.push(n);
  }
  for (const n of names.slice(0, Math.max(0, names.length - keep))) {
    if (n === justMade) continue;
    if (await fsp.unlink(path.join(folder, n)).then(() => true, () => false)) gone.push(n);
  }
  return gone;
}

/* ------------------------------ reading ------------------------------ */
const NOT_A_BACKUP = "That isn't a Grimoire backup. Pick a file whose name ends in " + EXT + ".";
const DAMAGED = "That backup is incomplete or damaged. Pick another one.";
const NEWER = "This backup was made by a newer Grimoire than this copy. Update this copy of Grimoire, then try again.";
const WORDS = { notOurs: NOT_A_BACKUP, cutOff: DAMAGED };

/* Line one, checked: the format comes before anything else in the file. */
function checkHeader(obj) {
  if (obj && obj.kind === move.KIND) throw err(400, "That's a move file from the hosted site, not a backup. Bring it in under Settings → Data → Move in from the hosted site.");
  if (!obj || obj.kind !== KIND || !Number.isInteger(obj.format) || obj.format < 1) throw err(400, NOT_A_BACKUP);
  if (obj.format > FORMAT) throw err(400, NEWER);
  return obj;
}

/* The manifest (line one) only: what the list of backups shows. */
async function readManifest(file) {
  for await (const text of move.linesOf(file, WORDS)) {
    if (!text.trim()) continue;
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw err(400, NOT_A_BACKUP); }
    return checkHeader(obj);
  }
  throw err(400, NOT_A_BACKUP);
}

/* Reads and checks the whole file. With stageDir, every file is written
   under it in the data folder's own layout; nothing else is touched.
   Returns { header, counts, entries, paths, includesPrices }. Throws
   status 400 with a plain message. */
async function readBackup(file, stageDir, opts) {
  const job = opts && opts.job;
  let header = null, end = null, n = 0, cur = null;
  const seen = new Set(), paths = [];
  const counts = move.emptyCounts();
  const closeBlob = async () => {
    const b = cur;
    cur = null;
    if (!b.out) return;
    b.out.end();
    await b.closed;
    if (b.failed) throw b.failed;
  };
  try {
    for await (const text of move.linesOf(file, WORDS)) {
      if (job && job.aborted) throw stopped();
      if (!text.trim()) continue;
      let obj;
      try { obj = JSON.parse(text); } catch (e) { throw err(400, header ? DAMAGED : NOT_A_BACKUP); }
      if (!header) { header = checkHeader(obj); continue; }
      if (end) throw err(400, DAMAGED);
      if (cur) {
        if (obj && typeof obj.c === "string") {
          const buf = Buffer.from(obj.c, "base64");
          cur.hash.update(buf);
          cur.size += buf.length;
          if (cur.out && !cur.out.write(buf)) await drained(cur.out);
          if (cur.failed) throw cur.failed;
          continue;
        }
        if (obj && obj.done === cur.rel && obj.size === cur.size && obj.sha256 === cur.hash.digest("hex")) { await closeBlob(); continue; }
        throw err(400, DAMAGED);
      }
      if (obj && obj.end === true) { end = obj; continue; }
      const rel = obj && obj.path;
      if (!backupPath(rel)) throw err(400, "The backup holds something a backup can't (" + String(rel).slice(0, 80) + "). Pick another one.");
      if (seen.has(rel)) throw err(400, DAMAGED);
      seen.add(rel);
      paths.push(rel);
      n++;
      const dest = stageDir ? path.join(stageDir, ...rel.split("/")) : null;
      if (dest) await fsp.mkdir(path.dirname(dest), { recursive: true });
      if (obj.blob === true) {
        cur = { rel, hash: crypto.createHash("sha256"), size: 0, out: null, failed: null, closed: null };
        if (dest) {
          const b = cur;
          b.out = fs.createWriteStream(dest);
          b.out.on("error", e => { b.failed = b.failed || e; });
          b.closed = new Promise(r => b.out.on("close", r));
        }
        continue;
      }
      if (!("data" in obj)) throw err(400, DAMAGED);
      move.countInto(counts, rel, obj.data);
      if (rel === "users.json") counts.accounts = Array.isArray(obj.data && obj.data.users) ? obj.data.users.length : 0;
      if (rel === "stores.json") counts.stores = Array.isArray(obj.data && obj.data.stores) ? obj.data.stores.length : 0;
      if (dest) await fsp.writeFile(dest, JSON.stringify(obj.data), "utf8");
    }
  } finally {
    if (cur && cur.out) cur.out.destroy();
  }
  if (!header) throw err(400, NOT_A_BACKUP);
  if (cur || !end || end.entries !== n) throw err(400, DAMAGED);
  if (!seen.has("users.json")) throw err(400, "That backup has no accounts in it. Pick another one.");
  return { header, counts, entries: n, paths, includesPrices: seen.has(PRICES_DB) };
}

/* What the restore's confirm shows. */
function summary(read, name, size) {
  const h = read.header;
  return {
    name: name || "", size: size || 0, createdAt: h.createdAt || null, appVersion: h.appVersion || "",
    accounts: Array.isArray(h.accounts) ? h.accounts : [], stores: Array.isArray(h.stores) ? h.stores : [],
    includesPrices: read.includesPrices, counts: read.counts
  };
}

/* The newest backups in folder, newest first, from their manifests. */
async function listBackups(folder, max) {
  if (!folder) return [];
  const names = (await fsp.readdir(folder).catch(() => [])).filter(n => NAME.test(n)).sort().reverse().slice(0, max || 60);
  const out = [];
  for (const name of names) {
    const file = path.join(folder, name);
    const st = await fsp.stat(file).catch(() => null);
    if (!st || !st.isFile()) continue;
    const row = { name, size: st.size, createdAt: null, appVersion: "", accounts: [], includesPrices: false, problem: null };
    try {
      const h = await readManifest(file);
      Object.assign(row, { createdAt: h.createdAt || null, appVersion: h.appVersion || "",
        accounts: Array.isArray(h.accounts) ? h.accounts : [], includesPrices: !!h.includesPrices, reason: h.reason || "" });
    } catch (e) { row.problem = e.message; row.createdAt = st.mtime.toISOString(); }
    out.push(row);
  }
  return out;
}

/* A file in the backup folder by name only (the page lists them): never a
   path, so a request can't read anything else on the PC. */
function backupFileIn(folder, name) {
  if (!folder || typeof name !== "string" || !NAME.test(name)) return null;
  return path.join(folder, name);
}

/* ------------------------------ settings ------------------------------ */
const clampKeep = v => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(KEEP_MAX, n) : DEFAULT_KEEP;
};

async function readSettings() {
  const s = await store.readJson(store.p(SETTINGS_FILE), {}).catch(() => ({})) || {};
  return {
    folder: typeof s.folder === "string" ? s.folder : "",
    schedule: SCHEDULES.includes(s.schedule) ? s.schedule : "daily",
    keep: clampKeep(s.keep),
    prices: s.prices === true,
    setUpAt: s.setUpAt || null, changedAt: s.changedAt || null, changedBy: s.changedBy || null,
    lastOkAt: s.lastOkAt || null, lastTryAt: s.lastTryAt || null,
    last: s.last && typeof s.last === "object" ? s.last : null,
    restore: s.restore && typeof s.restore === "object" ? s.restore : null
  };
}
const updateSettings = fn => store.withLock("backup-settings", async () => {
  const cur = await readSettings();
  const next = fn(cur) || cur;
  await store.writeJson(store.p(SETTINGS_FILE), next);
  return next;
});

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
};

/* Why a folder can't hold backups, or null. It must already exist, and
   Grimoire must be able to write in it. */
async function folderProblem(folder) {
  const f = String(folder || "").trim();
  if (!f) return "Type the folder to keep backups in.";
  if (!path.isAbsolute(f) || (process.platform === "win32" && /^[\\/](?![\\/])/.test(f))) {
    return "Type the folder's whole path, starting with its drive (like E:\\Grimoire backups).";
  }
  const dir = path.resolve(f);
  if (inside(dir, path.resolve(store.dir()))) return "That folder is inside Grimoire's own data folder. Pick one outside it, ideally on another drive.";
  const st = await fsp.stat(dir).catch(() => null);
  if (!st) return "There's no folder at " + f + ". Make the folder first (or plug in the drive), then try again.";
  if (!st.isDirectory()) return f + " is a file, not a folder.";
  const probe = path.join(dir, ".grimoire-write-test-" + crypto.randomBytes(4).toString("hex"));
  try { await fsp.writeFile(probe, "test"); }
  catch (e) { return "Grimoire can't save files in " + f + " (" + (e.code || e.message) + "). Pick a folder you can save to."; }
  finally { await fsp.unlink(probe).catch(() => {}); }
  return null;
}

/* The same drive as the data, and not a cloud-synced folder: one dead drive
   would take both. Only a hint on the page. */
const CLOUD = /onedrive|google ?drive|dropbox|icloud|box sync/i;
function sameDrive(folder) {
  if (!folder || CLOUD.test(folder)) return false;
  const root = p => path.parse(path.resolve(p)).root.toLowerCase();
  return root(folder) === root(store.dir());
}

async function saveSettings(patch, by) {
  const next = {};
  if (patch.folder !== undefined) {
    const f = String(patch.folder || "").trim();
    const problem = await folderProblem(f);
    if (problem) throw err(400, problem);
    next.folder = path.resolve(f);
  }
  if (patch.schedule !== undefined) {
    if (!SCHEDULES.includes(patch.schedule)) throw err(400, "Pick how often to back up.");
    next.schedule = patch.schedule;
  }
  if (patch.keep !== undefined) {
    const n = Number(patch.keep);
    if (!Number.isInteger(n) || n < 1 || n > KEEP_MAX) throw err(400, "Keep between 1 and " + KEEP_MAX + " backups.");
    next.keep = n;
  }
  if (patch.prices !== undefined) next.prices = patch.prices === true;
  return updateSettings(cur => {
    const moved = next.folder !== undefined && next.folder !== cur.folder;
    const out = Object.assign(cur, next, { changedAt: new Date().toISOString(), changedBy: by || null });
    // The warning's clock starts when backups were set up (in this folder).
    if (out.folder && (moved || !out.setUpAt)) out.setUpAt = out.changedAt;
    return out;
  });
}

/* ------------------------------ schedule and warning ------------------------------ */
const localDay = ms => { const d = new Date(ms); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS; };

/* Is a scheduled backup due? Daily: once a calendar day; weekly: 7 days on.
   Whatever the hour: a PC that's off at night backs up once it's on. A
   failed one tries again an hour later. */
function due(s, now) {
  if (!s || !s.folder || s.schedule === "off") return false;
  const lastOk = Date.parse(s.lastOkAt || "") || 0;
  const lastTry = Date.parse(s.lastTryAt || "") || 0;
  if (now - lastTry < RETRY_MS) return false;
  if (!lastOk) return true;
  return localDay(now) - localDay(lastOk) >= (s.schedule === "weekly" ? 7 : 1);
}

/* The page's warning, or null: backups are off, or nothing has worked for
   3 days (10 for weekly). */
function warningOf(s, now) {
  if (!s.folder) return { kind: "nofolder" };
  if (s.schedule === "off") return { kind: "off", lastOkAt: s.lastOkAt };
  const since = Date.parse(s.lastOkAt || "") || Date.parse(s.setUpAt || "") || 0;
  if (now - since < WARN_DAYS[s.schedule] * DAY_MS) return null;
  return { kind: "failing", lastOkAt: s.lastOkAt, error: s.last && !s.last.ok ? s.last.error || "" : "" };
}

/* ------------------------------ running one ------------------------------ */
let job = null;   // the backup in progress: { startedAt, manual, done, total, phase, aborted, promise }

function progress() {
  return job ? { startedAt: new Date(job.startedAt).toISOString(), manual: job.manual, done: job.done || 0,
    total: job.total || 0, phase: job.phase || "" } : null;
}

/* Starts a backup (one at a time) and returns at once; the page polls
   status. opts: { manual, by, version, db, log }. */
async function start(opts) {
  await begin(opts);
  return progress();
}

/* Begins one backup; the job, its promise settling with the result. */
async function begin(opts) {
  opts = opts || {};
  if (job) throw err(409, "A backup is already running.");
  if (restoring && opts.reason !== "before-restore") throw err(409, "A restore is being got ready. Back up after it.");
  const s = await readSettings();
  if (!s.folder) throw err(409, "Choose a folder for backups first.");
  if (await pendingRestore()) throw err(409, "A restore is waiting for Grimoire to restart. Back up after it.");
  const log = (opts && opts.log) || (() => {});
  const mine = { startedAt: Date.now(), manual: !!opts.manual, done: 0, total: 0, phase: "", aborted: false };
  job = mine;
  mine.promise = (async () => {
    const at = () => new Date().toISOString();
    try {
      await updateSettings(c => Object.assign(c, { lastTryAt: at() }));
      const problem = await folderProblem(s.folder);
      if (problem) throw err(409, problem);
      const db = typeof opts.db === "function" ? opts.db() : opts.db;
      const out = await writeBackup({ folder: s.folder, prices: s.prices, version: opts.version, db, job: mine, reason: opts.reason });
      // Not the one made before a restore: pruning then could delete the very
      // backup about to be restored. The next ordinary backup prunes.
      const pruned = opts.reason === "before-restore" ? [] : await prune(s.folder, s.keep, out.name);
      const when = at();
      await updateSettings(c => Object.assign(c, { lastOkAt: when, last: {
        at: when, ok: true, manual: mine.manual, by: opts.by || null, name: out.name, size: out.size, ms: out.ms,
        counts: out.counts, includesPrices: s.prices, skipped: out.skipped.length, reason: opts.reason || "" } }));
      log("backup " + out.name + " made" + (opts.by ? " by " + opts.by : "") + ": " + out.entries + " file(s), " +
        out.size + " bytes in " + out.ms + "ms" + (pruned.length ? "; removed " + pruned.length + " older backup(s)" : "") +
        (out.skipped.length ? "; skipped " + out.skipped.length + " file(s) with names it can't carry: " + out.skipped.slice(0, 5).join(", ") : ""));
      return out;
    } catch (e) {
      const msg = e.code ? "couldn't save to the backup folder (" + e.code + ")" : e.message;
      await updateSettings(c => Object.assign(c, { last: { at: at(), ok: false, manual: mine.manual, by: opts.by || null, error: msg } })).catch(() => {});
      log("backup failed: " + (e.message || e));
      throw e;
    } finally {
      if (job === mine) job = null;
    }
  })();
  mine.promise.catch(() => {});
  return mine;
}

/* Before a restore replaces everything: a normal backup of what's here now
   into the backup folder, listed and restorable like any other (it prunes
   nothing; the next ordinary backup does, and it's the newest then). null when no folder is set: then the boot
   keeps the earlier restore-undo/ instead of deleting it. A failure stops
   the restore with nothing changed. */
async function backupBeforeRestore(opts) {
  const s = await readSettings();
  if (!s.folder) return null;
  try {
    return await (await begin(Object.assign({}, opts, { manual: true, reason: "before-restore" }))).promise;
  } catch (e) {
    throw err(409, "Grimoire backs up what's here before a restore, and that didn't work: " +
      (e.code ? "it couldn't save to the backup folder (" + e.code + ")." : e.message) + " Nothing was changed.");
  }
}

/* A restore being got ready (prepareRestore): no other backup starts, so
   nothing prunes the file being read. */
let restoring = false;

/* The restore route's whole preparation: the backup of what's here, then
   the file read into the stage. Returns { read, before }. */
async function prepareRestore(file, meta, opts) {
  if (restoring) throw err(409, "A restore is already being got ready.");
  if (job) throw err(409, "A backup is running. Restore once it has finished.");
  restoring = true;
  try {
    const before = await backupBeforeRestore(opts || {});
    const read = await stageRestore(file, Object.assign({}, meta, { before: before ? before.name : null }));
    return { read, before };
  } finally {
    restoring = false;
  }
}

/* The daily job tick (desktop mode only): starts a scheduled backup if one
   is due. Never waits for it. */
async function runDue(opts) {
  if (job || restoring) return false;
  const s = await readSettings();
  if (!due(s, Date.now())) return false;
  if (await pendingRestore()) return false;
  await start(Object.assign({}, opts, { manual: false }));
  return true;
}

/* Before a restart or a stop (checkRestartRequest, bye): stop a backup in
   progress so it holds no file open. The price database's own copy can't be
   cut short, so that part is waited out. */
async function stop(maxMs) {
  const j = job;
  if (!j) return;
  j.aborted = true;
  const limit = Date.now() + (maxMs || 15000);
  while (job === j && (j.phase === "prices" || Date.now() < limit)) await sleep(50);
}

/* ------------------------------ restore ------------------------------ */
const STAGE = /^tmp\/restore-[0-9a-f]{12}$/;
const pendingRestore = () => store.readJson(store.p(PENDING_FILE), null).catch(() => null);

/* What the restore swaps: each top-level name, and the price database on
   its own (the rest of prices/ isn't a backup's). */
const itemsOf = paths => [...new Set(paths.map(p => (p === PRICES_DB ? PRICES_DB : p.split("/")[0])))].sort();
const validItem = it => typeof it === "string" && (it === PRICES_DB || it === PRICES_DB + "-wal" || it === PRICES_DB + "-shm" ||
  it === FEED_APPLIED || coveredTop(it));

/* Reads file in full into a fresh stage and leaves the marker the next
   boot acts on. The caller then asks for the graceful restart. */
async function stageRestore(file, meta) {
  if (job) throw err(409, "A backup is running. Restore once it has finished.");
  if (await pendingRestore()) throw err(409, "A restore is already waiting for Grimoire to restart.");
  const stage = "tmp/restore-" + crypto.randomBytes(6).toString("hex");
  const dir = store.p(...stage.split("/"));
  await fsp.mkdir(dir, { recursive: true });
  try {
    const read = await readBackup(file, dir);
    await store.writeJson(store.p(PENDING_FILE), {
      phase: "ready", stage, items: itemsOf(read.paths), at: new Date().toISOString(),
      by: (meta && meta.by) || null, name: (meta && meta.name) || "", createdAt: read.header.createdAt || null,
      before: (meta && meta.before) || null
    });
    return read;
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/* A staged restore not yet begun is dropped (its restart was cancelled). */
async function cancelPendingRestore() {
  const pend = await pendingRestore();
  if (!pend || pend.phase !== "ready") return false;
  if (typeof pend.stage === "string" && STAGE.test(pend.stage)) {
    await fsp.rm(store.p(...pend.stage.split("/")), { recursive: true, force: true }).catch(() => {});
  }
  await fsp.rm(store.p(PENDING_FILE), { force: true });
  return true;
}

/* A rename that waits out Windows' brief locks and never deletes anything
   (store.renameWithRetry drops its source on a final failure, which here
   would be someone's data). */
async function renameHard(from, to) {
  const delays = [20, 50, 100, 200, 400, 800, 1200, 2000, 3000];
  for (let i = 0; ; i++) {
    try { return await fsp.rename(from, to); }
    catch (e) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(e.code) || i >= delays.length) throw e;
      await sleep(delays[i]);
    }
  }
}

const at = (root, rel) => path.join(root, ...rel.split("/"));

/* Everything there now that the restore replaces. */
async function coveredNow(items) {
  const out = [];
  for (const name of await fsp.readdir(store.dir()).catch(() => [])) if (coveredTop(name)) out.push(name);
  if (items.includes(PRICES_DB)) {
    for (const f of [PRICES_DB, PRICES_DB + "-wal", PRICES_DB + "-shm", FEED_APPLIED]) if (await exists(store.p(...f.split("/")))) out.push(f);
  }
  return out.sort();
}

/* Puts back what a failed or interrupted swap moved. Throws if it can't:
   then the marker stays, and the next start tries again. */
async function rollback(stage, items, aside) {
  const data = store.dir(), undo = store.p(UNDO_DIR);
  for (const rel of items) {
    if (await exists(at(data, rel)) && !(await exists(at(stage, rel)))) {
      await fsp.mkdir(path.dirname(at(stage, rel)), { recursive: true });
      await renameHard(at(data, rel), at(stage, rel));
    }
  }
  for (const rel of aside) {
    if (await exists(at(undo, rel)) && !(await exists(at(data, rel)))) await renameHard(at(undo, rel), at(data, rel));
  }
}

/* At boot, before anything opens a file (index.js main(), desktop mode,
   never a one-shot command): carries out a staged restore, all or nothing.
   Returns null (none waiting) or { ok, error }. */
async function applyPendingRestore(opts) {
  const log = (opts && opts.log) || (() => {});
  const pend = await pendingRestore();
  if (!pend) return null;
  const stageOk = typeof pend.stage === "string" && STAGE.test(pend.stage);
  const stage = stageOk ? store.p(...pend.stage.split("/")) : null;
  const items = Array.isArray(pend.items) ? pend.items.filter(validItem) : [];
  let result;
  if (!stageOk || !items.length || !(await exists(stage))) {
    result = { ok: false, error: "The restore's files were missing, so nothing was changed." };
  } else if (pend.phase === "swapping") {
    // A crash or power cut part way through: everything goes back as it was.
    await rollback(stage, items, Array.isArray(pend.aside) ? pend.aside.filter(validItem) : []);
    result = { ok: false, error: "The restore was interrupted, so everything was put back as it was." };
  } else {
    let aside = [];
    try {
      // The last restore's leftovers: deleted when a backup of what's here was
      // just made (it's in the backup folder); else kept, under a dated name.
      if (pend.before) await fsp.rm(store.p(UNDO_DIR), { recursive: true, force: true });
      else if (await exists(store.p(UNDO_DIR))) {
        const st = await fsp.stat(store.p(UNDO_DIR));
        let keep = UNDO_DIR + "-" + stampOf(st.mtime);
        for (let i = 2; await exists(store.p(keep)); i++) keep = UNDO_DIR + "-" + stampOf(st.mtime) + "-" + i;
        await renameHard(store.p(UNDO_DIR), store.p(keep));
      }
      aside = await coveredNow(items);
      // Written before the first move, so a crash from here on is put back.
      await store.writeJson(store.p(PENDING_FILE), Object.assign({}, pend, { phase: "swapping", aside }));
      const undo = store.p(UNDO_DIR);
      for (const rel of aside) {
        await fsp.mkdir(path.dirname(at(undo, rel)), { recursive: true });
        await renameHard(at(store.dir(), rel), at(undo, rel));
      }
      for (const rel of items) {
        await fsp.mkdir(path.dirname(at(store.dir(), rel)), { recursive: true });
        await renameHard(at(stage, rel), at(store.dir(), rel));
      }
      // store.init's folders, in case the backup had none of one.
      for (const d of ["users", "stores", "orders"]) await fsp.mkdir(store.p(d), { recursive: true });
      result = { ok: true };
      // An older prices.db is in: its feed record went aside with the old one,
      // and the feed pulls again on the first job tick, not tomorrow.
      if (items.includes(PRICES_DB)) {
        // (Boot: nothing else writes jobs.json yet.)
        try {
          const jobs = await store.readJobs();
          if (jobs && jobs.feedDay) { delete jobs.feedDay; await store.writeJobs(jobs); }
        } catch (e) { log("couldn't ask for a fresh data feed pull: " + e.message); }
      }
    } catch (e) {
      log("restore failed part way (" + (e.message || e) + "): putting everything back");
      await rollback(stage, items, aside);
      result = { ok: false, error: "The restore couldn't finish (" + (e.code || e.message) + "), so everything was put back as it was." };
    }
  }
  await updateSettings(c => Object.assign(c, { restore: Object.assign({
    at: new Date().toISOString(), name: pend.name || "", createdAt: pend.createdAt || null, by: pend.by || null, before: pend.before || null
  }, result) })).catch(() => {});
  await fsp.rm(store.p(PENDING_FILE), { force: true }).catch(() => {});
  if (stage) await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
  log(result.ok ? "restored the backup " + (pend.name || "") + " (made " + (pend.createdAt || "?") + "); the data from before it is in " +
    (pend.before ? "the backup " + pend.before + " and " : "") + UNDO_DIR
    : "restore not done: " + result.error);
  return result;
}

/* ------------------------------ the page ------------------------------ */
async function status(now) {
  const s = await readSettings();
  const t = now || Date.now();
  const pend = await pendingRestore();
  const dbBytes = await fsp.stat(store.p(...PRICES_DB.split("/"))).then(st => st.size, () => 0);
  return {
    folder: s.folder, schedule: s.schedule, keep: s.keep, prices: s.prices,
    last: s.last, lastOkAt: s.lastOkAt, running: progress(),
    warning: warningOf(s, t), sameDrive: sameDrive(s.folder),
    restore: s.restore, restorePending: pend ? { at: pend.at || null, name: pend.name || "", createdAt: pend.createdAt || null } : null,
    undoDir: (await exists(store.p(UNDO_DIR))) ? store.p(UNDO_DIR) : null,
    pricesBytes: dbBytes,
    backups: await listBackups(s.folder)
  };
}

module.exports = {
  KIND, FORMAT, EXT, NAME, SETTINGS_FILE, PENDING_FILE, UNDO_DIR, PRICES_DB, DEFAULT_KEEP, LEFT_OUT,
  backupPath, filesToBackUp, writeBackup, readBackup, readManifest, listBackups, backupFileIn, summary, prune,
  readSettings, saveSettings, folderProblem, sameDrive, due, warningOf,
  start, runDue, stop, progress,
  stageRestore, cancelPendingRestore, applyPendingRestore, pendingRestore, backupBeforeRestore, prepareRestore, FEED_APPLIED,
  status
};
