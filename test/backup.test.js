"use strict";
/* Local backups (#546, server/lib/backup.js). Backup -> wipe -> restore gives
   back the same accounts (logins too), collections, activity, orders,
   settings, sealed connections and price history; a backup taken while the
   app writes restores cleanly; a newer, damaged or tampered file is refused
   with nothing changed; a restore that fails or is cut off part way puts
   everything back; the schedule, the warning, pruning and the folder check.
   Against scratch data dirs via store.init(), never the live one. The routes
   and the restart were exercised over HTTP on a scratch server; see the PR. */
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { DatabaseSync } = require("node:sqlite");
const lib = n => require(path.join(__dirname, "..", "server", "lib", n));
const store = lib("store");
const auth = lib("auth");
const audit = lib("audit");
const backup = lib("backup");

const tmpDirs = [];
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} } });
const mkdir = tag => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-backup-test-" + tag + "-")); tmpDirs.push(d); return d; };
const PW = "correct-horse-1";
const MP_TOKEN = "mp-live-token-SECRET-123";

function stateWith(n, tag) {
  return {
    locations: [{ id: "L1", name: "Bin 1" }, { id: "L2", name: "Bin 2" }],
    cards: Array.from({ length: n }, (_, i) => ({ id: "c" + i, name: "Card " + i + (tag || ""), quantity: 2, locationId: i % 2 ? "L2" : "L1", cost: 1.5 })),
    receipts: [{ id: "R1", total: 10 }], customers: [{ id: "C1", name: "Pat" }],
    pickLists: [], history: [{ at: "2026-11-01", kind: "sale", total: 12.5 }], audit: [],
    settings: { costMethod: "avg" }
  };
}

/* A desktop copy with one owner account and everything a real one has. */
async function seed(dir) {
  store.init({ dataDir: dir });
  audit.init({ audit: { keepDays: 90 } });
  const u = await auth.createUser({ username: "owner", password: PW });
  const s = await auth.createUser({ username: "clerk", password: PW + "x" });
  await store.writeCollection(u.id, stateWith(40), -1);
  await store.writeCollection(u.id, stateWith(41), -1, { forceRevision: true });   // leaves a revision
  await store.writeCollection(s.id, stateWith(3), -1);
  await store.writePrefs(u.id, { uiPrefs: { chime: true }, manapool: { email: "me@example.com", accessToken: MP_TOKEN } });
  await audit.append(u.id, [{ id: "a1", ts: new Date().toISOString(), action: "add", by: "owner" }]);
  await store.writeOrders(u.id, { orders: [{ id: "O1", buyer: { name: "Buyer" } }] });
  await store.writeJson(store.p("desktop.json"), { lan: true, feed: true });
  await store.writeJson(store.p("sessions.json"), { sessions: [{ sid: "keep-me" }] });
  await store.writeJson(store.p("jobs.json"), { cardsDay: "2026-12-01", feedDay: "2026-12-09" });
  // The feed's record of the days already in prices.db (feed.js).
  await store.writeJson(store.p("feed-local", "applied.json"), { history: { "2026-12-08": "aa" }, sales: { "2026-12-08": "bb" } });
  fs.mkdirSync(store.p("cards"), { recursive: true });
  fs.writeFileSync(store.p("cards", "cards.ndjson"), "{}\n");
  fs.writeFileSync(store.p("server.log"), "log line\n");
  fs.writeFileSync(store.p("users.json.corrupt.123"), "{oops");
  // The price history, open the way prices.js keeps it (WAL).
  fs.mkdirSync(store.p("prices"), { recursive: true });
  const db = new DatabaseSync(store.p("prices", "prices.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE price_days (key TEXT, date TEXT, usd REAL, PRIMARY KEY (key, date)) WITHOUT ROWID");
  const ins = db.prepare("INSERT INTO price_days VALUES (?, ?, ?)");
  for (let i = 0; i < 2000; i++) ins.run("k" + i, "2026-12-0" + (1 + (i % 9)), i / 7);
  return { u, s, db };
}

/* Every file under dir (data-dir relative) -> parsed JSON or raw bytes. */
function snapshotOf(dir, filter) {
  const out = {};
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (!filter || filter(r)) {
        const buf = fs.readFileSync(path.join(d, e.name));
        try { out[r] = r.endsWith(".json") ? JSON.parse(buf.toString("utf8")) : buf.toString("base64"); } catch (x) { out[r] = buf.toString("base64"); }
      }
    }
  };
  walk(dir, "");
  return out;
}
const rowsOf = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT key, date, usd FROM price_days ORDER BY key, date").all(); } finally { db.close(); }
};
const covered = r => backup.backupPath(r) && r !== backup.PRICES_DB;

test("#546: backup -> wipe -> restore gives back every account, login, collection, setting and the price history", async () => {
  const dir = mkdir("data"), folder = mkdir("folder");
  const { u, db } = await seed(dir);
  const before = snapshotOf(dir, covered);
  const priceRows = db.prepare("SELECT key, date, usd FROM price_days ORDER BY key, date").all();
  assert.ok(before["users.json"] && before["secret.key"] && before["desktop.json"], "the seed has the files the test is about");
  assert.ok(Object.keys(before).some(r => /^users\/[^/]+\/current\.json$/.test(r)));

  const out = await backup.writeBackup({ folder, prices: true, version: "2026.12.09-01", db });
  assert.match(out.name, backup.NAME);
  assert.equal(out.counts.accounts, 2);
  assert.equal(out.counts.stacks, 41 + 3);
  // Left out: revisions, sessions, the card index, the log, jobs, corrupt copies.
  const read = await backup.readBackup(out.file, null);
  assert.ok(read.paths.includes("secret.key") && read.paths.includes("users.json") && read.paths.includes(backup.PRICES_DB));
  for (const p of read.paths) {
    assert.ok(!/\/rev\//.test(p) && !/^(cards|tmp|feed)\//.test(p), p);
    assert.ok(!["sessions.json", "jobs.json", "server.log", "users.json.corrupt.123", "backup.json"].includes(p), p);
  }
  const m = await backup.readManifest(out.file);
  assert.equal(m.kind, "grimoire-backup");
  assert.equal(m.appVersion, "2026.12.09-01");
  assert.deepEqual(m.accounts.sort(), ["clerk", "owner"]);
  assert.equal(m.includesPrices, true);

  // Wipe: the accounts, the collections, the key and the prices change or go.
  fs.rmSync(store.p("users"), { recursive: true, force: true });
  fs.writeFileSync(store.p("users.json"), JSON.stringify({ users: [] }));
  fs.rmSync(store.p("secret.key"));
  fs.writeFileSync(store.p("moved-in.json"), "{}");
  db.exec("DELETE FROM price_days");
  db.close();   // the restart closes it (checkRestartRequest)

  await backup.stageRestore(out.file, { by: "owner", name: out.name });
  assert.ok(await backup.pendingRestore());
  const r = await backup.applyPendingRestore();
  assert.deepEqual(r, { ok: true });
  assert.equal(await backup.pendingRestore(), null);

  const after = snapshotOf(dir, covered);
  assert.deepEqual(after, before);
  assert.deepEqual(rowsOf(store.p("prices", "prices.db")), priceRows);
  // Logins: the owner's password works against the restored accounts.
  const owner = (await store.readUsers()).users.find(x => x.username === "owner");
  assert.ok(auth.verifyPassword(PW, owner.pwd));
  // The sealed Mana Pool token opens with the restored key.
  assert.equal((await store.readPrefs(u.id)).manapool.accessToken, MP_TOKEN);
  // Sessions and jobs are this PC's own: untouched. The wiped state is kept aside.
  assert.deepEqual(JSON.parse(fs.readFileSync(store.p("sessions.json"), "utf8")), { sessions: [{ sid: "keep-me" }] });
  // The older prices.db came back: the feed's record of applied days went
  // aside with the newer one, and the feed pulls again on the first tick.
  assert.ok(!fs.existsSync(store.p("feed-local", "applied.json")), "no record claiming days the restored prices.db lacks");
  assert.ok(fs.existsSync(path.join(dir, backup.UNDO_DIR, "feed-local", "applied.json")));
  assert.deepEqual(JSON.parse(fs.readFileSync(store.p("jobs.json"), "utf8")), { cardsDay: "2026-12-01" });
  assert.ok(fs.existsSync(store.p("cards", "cards.ndjson")));
  assert.ok(fs.existsSync(path.join(dir, backup.UNDO_DIR, "moved-in.json")));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, backup.UNDO_DIR, "users.json"), "utf8")), { users: [] });
  assert.ok(!fs.existsSync(store.p("moved-in.json")), "what the backup didn't have is gone from the data folder");
  assert.equal((await backup.readSettings()).restore.ok, true);
  assert.deepEqual(fs.readdirSync(store.p("tmp")).filter(n => n.startsWith("restore-")), [], "the stage is cleared");
});

test("#546: a backup taken during heavy writes restores cleanly", async () => {
  const dir = mkdir("busy"), folder = mkdir("busy-folder"), fresh = mkdir("busy-fresh");
  const { u, db } = await seed(dir);
  let stop = false, n = 0;
  const written = new Set();
  const writer = (async () => {
    while (!stop) {
      n++;
      const st = stateWith(30 + (n % 20), "-" + n);
      written.add(JSON.stringify(st.cards.map(c => c.name)));
      await store.writeCollection(u.id, st, -1);
      await store.writeJson(store.p("desktop.json"), { lan: n % 2 === 0, feed: true, n });
      await audit.append(u.id, [{ id: "b" + n, ts: new Date().toISOString(), action: "edit", by: "owner" }]);
      db.prepare("INSERT OR REPLACE INTO price_days VALUES (?, ?, ?)").run("busy" + (n % 50), "2026-12-09", n);
      await new Promise(r => setImmediate(r));
    }
  })();
  // Several backups while the writes go on. Before each, wait for the writer
  // to get two more rounds in: left to timing, a fast backup could run all
  // three before the writer had done much (the lane once saw 3 rounds), so
  // the overlap this test is about wasn't guaranteed.
  const rounds = async k => {
    const want = n + k, until = Date.now() + 10000;
    while (n < want && Date.now() < until) await new Promise(r => setTimeout(r, 2));
  };
  const outs = [];
  for (let i = 0; i < 3; i++) {
    await rounds(2);
    outs.push(await backup.writeBackup({ folder, prices: true, version: "t", db }));
  }
  stop = true;
  await writer;
  assert.ok(n > 5, "the writer was busy during the backups (" + n + " rounds)");
  const last = outs[outs.length - 1];

  // Restore into a fresh copy of Grimoire.
  db.close();
  store.init({ dataDir: fresh });
  await auth.createUser({ username: "someone-else", password: PW });
  await backup.stageRestore(last.file, { name: last.name });
  assert.deepEqual(await backup.applyPendingRestore(), { ok: true });
  const coll = await store.readCollection(u.id);
  assert.ok(written.has(JSON.stringify(coll.state.cards.map(c => c.name))), "the collection is one whole version that was written");
  for (const [rel, v] of Object.entries(snapshotOf(fresh, r => r.endsWith(".json") && covered(r)))) {
    assert.notEqual(typeof v, "string", rel + " is whole JSON");
  }
  const check = new DatabaseSync(store.p("prices", "prices.db"), { readOnly: true });
  assert.equal(check.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.ok(check.prepare("SELECT COUNT(*) AS n FROM price_days").get().n >= 2000);
  check.close();
});

/* A gzip JSON-lines file made by hand. */
function fileOf(dir, name, lines) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, zlib.gzipSync(lines.map(l => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n"));
  return f;
}

test("#546: a backup from a newer Grimoire is refused before anything else, with nothing changed", async () => {
  const dir = mkdir("newer"), folder = mkdir("newer-folder");
  await seed(dir).then(x => x.db.close());
  const before = snapshotOf(dir, covered);
  const f = fileOf(folder, "Grimoire-backup-2027-01-01-000000.grimoire-backup", [
    { kind: "grimoire-backup", format: backup.FORMAT + 1, createdAt: "2027-01-01T00:00:00Z", accounts: ["x"] },
    "this line is something only a newer Grimoire understands"
  ]);
  await assert.rejects(backup.readBackup(f, null), /made by a newer Grimoire than this copy\. Update this copy/);
  await assert.rejects(backup.stageRestore(f, {}), /newer Grimoire/);
  assert.equal(await backup.pendingRestore(), null);
  assert.deepEqual(fs.readdirSync(store.p("tmp")).filter(n => n.startsWith("restore-")), []);
  assert.deepEqual(snapshotOf(dir, covered), before);
  await store.writeJson(store.p("backup.json"), { folder });
  const list = (await backup.status()).backups;
  assert.equal(list.length, 1);
  assert.match(list[0].problem, /newer Grimoire/);
});

test("#546: a damaged, cut-off, tampered or hand-made file is refused", async () => {
  const dir = mkdir("bad"), folder = mkdir("bad-folder");
  const { db } = await seed(dir);
  const out = await backup.writeBackup({ folder, prices: true, version: "t", db });
  db.close();
  const gz = fs.readFileSync(out.file);
  const lines = zlib.gunzipSync(gz).toString("utf8").trim().split("\n");

  const cut = path.join(folder, "cut.grimoire-backup");
  fs.writeFileSync(cut, gz.subarray(0, Math.floor(gz.length / 2)));
  await assert.rejects(backup.readBackup(cut, null), /incomplete or damaged/);
  // Whole gzip, but the end line is missing.
  await assert.rejects(backup.readBackup(fileOf(folder, "noend", lines.slice(0, -1)), null), /incomplete or damaged/);
  // A blob chunk changed: its checksum no longer matches.
  const i = lines.findIndex(l => l.startsWith('{"c":'));
  const tampered = lines.slice();
  tampered[i] = JSON.stringify({ c: Buffer.from("not the key").toString("base64") });
  await assert.rejects(backup.readBackup(fileOf(folder, "tampered", tampered), null), /incomplete or damaged/);
  // Paths a backup can never hold: out of the folder, this PC's sessions or settings.
  for (const p of ["../evil.json", "sessions.json", "backup.json", "restore-pending.json", "users/x/rev/1.json", "cards/x.json", ".hidden"]) {
    const bad = [lines[0], JSON.stringify({ path: p, data: {} }), lines[lines.length - 1]];
    await assert.rejects(backup.readBackup(fileOf(folder, "path", bad), null), /holds something a backup can't/, p);
  }
  await assert.rejects(backup.readBackup(fileOf(folder, "junk", ["hello"]), null), /isn't a Grimoire backup/);
  const notGz = path.join(folder, "plain.grimoire-backup");
  fs.writeFileSync(notGz, "{}");
  await assert.rejects(backup.readBackup(notGz, null), /isn't a Grimoire backup/);
  await assert.rejects(backup.readBackup(fileOf(folder, "move", [{ kind: "grimoire-move", format: 1 }]), null), /move file from the hosted site/);
  // None of it left a stage, a marker or an open file (Windows: deletable).
  assert.equal(await backup.pendingRestore(), null);
  for (const n of fs.readdirSync(folder)) fs.rmSync(path.join(folder, n));
});

test("#546: a restore that fails part way, or is cut off by a crash, puts everything back", async () => {
  const dir = mkdir("fail"), folder = mkdir("fail-folder");
  const { db } = await seed(dir);
  const out = await backup.writeBackup({ folder, prices: true, version: "t", db });
  db.prepare("DELETE FROM price_days WHERE key < 'k5'").run();
  db.close();
  await store.writeCollection((await store.readUsers()).users[0].id, stateWith(7, "-changed"), -1);
  const all = r => !r.startsWith("tmp/") && !r.startsWith(backup.UNDO_DIR) && r !== "backup.json" && r !== backup.PENDING_FILE;
  const before = snapshotOf(dir, all);

  // 1. A rename fails half way through (a file held open for good).
  await backup.stageRestore(out.file, { name: out.name });
  const real = fsp.rename;
  let calls = 0;
  fsp.rename = async (a, b) => { if (++calls === 6) throw Object.assign(new Error("held"), { code: "EXDEV" }); return real(a, b); };
  let r;
  try { r = await backup.applyPendingRestore(); } finally { fsp.rename = real; }
  assert.equal(r.ok, false);
  assert.match(r.error, /put back as it was/);
  assert.deepEqual(snapshotOf(dir, all), before);
  assert.equal(await backup.pendingRestore(), null);

  // 2. A power cut part way: the marker says "swapping"; the next boot puts it back.
  await backup.stageRestore(out.file, { name: out.name });
  // What the crash leaves: the marker in "swapping", some of what was there
  // moved out, one staged item moved in, and no rollback run.
  const pending = JSON.parse(fs.readFileSync(store.p(backup.PENDING_FILE), "utf8"));
  const undo = store.p(backup.UNDO_DIR);
  fs.rmSync(undo, { recursive: true, force: true });
  fs.mkdirSync(undo);
  const aside = fs.readdirSync(dir).filter(n => !backup.LEFT_OUT.has(n) && !/corrupt|\.log/.test(n));
  fs.writeFileSync(store.p(backup.PENDING_FILE), JSON.stringify(Object.assign({}, pending, { phase: "swapping", aside })));
  for (const n of aside.slice(0, 3)) fs.renameSync(path.join(dir, n), path.join(undo, n));   // part way out
  const stage = store.p(...pending.stage.split("/"));
  const placed = pending.items.find(n => aside.slice(0, 3).includes(n));
  if (placed) fs.renameSync(path.join(stage, placed), path.join(dir, placed));             // and one in
  r = await backup.applyPendingRestore();
  assert.equal(r.ok, false);
  assert.match(r.error, /interrupted/);
  assert.deepEqual(snapshotOf(dir, all), before);
});

test("#546: the schedule, the warning, pruning and the folder check", async () => {
  const dir = mkdir("sched"), folder = mkdir("sched-folder");
  store.init({ dataDir: dir });
  const day = 86400000, now = Date.parse("2026-12-09T15:00:00");
  const s = { folder, schedule: "daily", lastOkAt: null, lastTryAt: null, setUpAt: new Date(now - day).toISOString() };
  assert.equal(backup.due(s, now), true, "never backed up");
  assert.equal(backup.due(Object.assign({}, s, { lastOkAt: new Date(now - 3600000).toISOString() }), now), false, "done today");
  assert.equal(backup.due(Object.assign({}, s, { lastOkAt: new Date(now - day).toISOString(), lastTryAt: new Date(now - day).toISOString() }), now), true, "yesterday's");
  assert.equal(backup.due(Object.assign({}, s, { lastTryAt: new Date(now - 600000).toISOString() }), now), false, "failed 10 minutes ago: waits an hour");
  assert.equal(backup.due(Object.assign({}, s, { schedule: "weekly", lastOkAt: new Date(now - 3 * day).toISOString() }), now), false);
  assert.equal(backup.due(Object.assign({}, s, { schedule: "weekly", lastOkAt: new Date(now - 7 * day).toISOString() }), now), true);
  assert.equal(backup.due(Object.assign({}, s, { schedule: "off" }), now), false);
  assert.equal(backup.due(Object.assign({}, s, { folder: "" }), now), false);

  assert.deepEqual(backup.warningOf({ folder: "" }, now), { kind: "nofolder" });
  assert.equal(backup.warningOf(Object.assign({}, s, { schedule: "off" }), now).kind, "off");
  assert.equal(backup.warningOf(s, now), null, "set up yesterday: not yet");
  const failing = Object.assign({}, s, { lastOkAt: new Date(now - 3 * day - 1).toISOString(), last: { ok: false, error: "no drive" } });
  assert.deepEqual(backup.warningOf(failing, now), { kind: "failing", lastOkAt: failing.lastOkAt, error: "no drive" });
  assert.equal(backup.warningOf(Object.assign({}, failing, { schedule: "weekly" }), now), null);

  // Pruning keeps the newest `keep` of ours, and never touches anything else.
  const names = ["2026-12-01-090000", "2026-12-02-090000", "2026-12-03-090000", "2026-12-04-090000"].map(t => "Grimoire-backup-" + t + ".grimoire-backup");
  for (const n of names) fs.writeFileSync(path.join(folder, n), "x");
  fs.writeFileSync(path.join(folder, "holiday photo.jpg"), "x");
  const gone = await backup.prune(folder, 2, names[3]);
  assert.deepEqual(gone, names.slice(0, 2));
  assert.deepEqual(fs.readdirSync(folder).sort(), ["holiday photo.jpg"].concat(names.slice(2)).sort());

  // The folder: whole path, exists, writable, not inside the data folder.
  assert.match(await backup.folderProblem(""), /Type the folder/);
  assert.match(await backup.folderProblem("backups"), /whole path/);
  assert.match(await backup.folderProblem(path.join(folder, "missing")), /no folder at/);
  assert.match(await backup.folderProblem(path.join(folder, names[3])), /is a file/);
  assert.match(await backup.folderProblem(store.p("users")), /inside Grimoire's own data folder/);
  assert.equal(await backup.folderProblem(folder), null);
  assert.deepEqual(fs.readdirSync(folder).filter(n => n.startsWith(".")), [], "the write test leaves nothing behind");
  await assert.rejects(backup.saveSettings({ keep: 0 }), /between 1 and/);
  const saved = await backup.saveSettings({ folder, schedule: "weekly", keep: 5, prices: true }, "owner");
  assert.equal(saved.folder, path.resolve(folder));
  assert.equal(saved.keep, 5);
  assert.ok(saved.setUpAt);
  assert.equal(backup.backupFileIn(folder, "../secret.key"), null, "the page names a backup, never a path");
  assert.equal(backup.backupFileIn(folder, names[3]), path.join(folder, names[3]));
});

test("#546: Back up now records its result, and a scheduled one runs when due", async () => {
  const dir = mkdir("run"), folder = mkdir("run-folder");
  const { db } = await seed(dir);
  await assert.rejects(backup.start({ manual: true }), /Choose a folder/);
  await backup.saveSettings({ folder, keep: 2 }, "owner");
  for (let i = 0; i < 3; i++) {
    await backup.start({ manual: true, by: "owner", version: "t", db: () => db });
    while (backup.progress()) await new Promise(r => setTimeout(r, 20));
  }
  const s = await backup.readSettings();
  assert.equal(s.last.ok, true);
  assert.equal(s.last.manual, true);
  assert.ok(s.lastOkAt);
  assert.equal(fs.readdirSync(folder).filter(n => backup.NAME.test(n)).length, 2, "keeps 2");
  assert.equal(await backup.runDue({ version: "t", db }), false, "done today");
  // A folder that went away (USB pulled): the failure is recorded, plainly.
  await backup.saveSettings({ folder }, "owner");
  fs.rmSync(folder, { recursive: true, force: true });
  await backup.start({ manual: true, db });
  while (backup.progress()) await new Promise(r => setTimeout(r, 20));
  const f = await backup.readSettings();
  assert.equal(f.last.ok, false);
  assert.match(f.last.error, /no folder at/);
  db.close();
});

test("#546: a restore is never carried out by a one-shot command (the list in index.js is complete)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server", "index.js"), "utf8");
  const listed = JSON.parse("[" + /const ONE_SHOT_FLAGS = \[([^\]]*)\]/.exec(src)[1] + "]");
  const flags = new Set([...src.matchAll(/hasArg\("([^"]+)"\)/g)].map(m => m[1]));
  // Options of another command, not commands of their own.
  for (const opt of ["--admin", "--only-newsworthy"]) flags.delete(opt);
  assert.deepEqual([...flags].sort(), listed.slice().sort());
});

test("#546: on a Node without SQLite's online backup (before 22.16), the price history is copied with VACUUM INTO", async () => {
  const dir = mkdir("vacuum"), folder = mkdir("vacuum-folder"), fresh = mkdir("vacuum-fresh");
  const { db } = await seed(dir);
  const rows = db.prepare("SELECT key, date, usd FROM price_days ORDER BY key, date").all();
  const sqlite = require("node:sqlite");
  const real = sqlite.backup;
  sqlite.backup = undefined;
  let out;
  try { out = await backup.writeBackup({ folder, prices: true, version: "t", db }); } finally { sqlite.backup = real; }
  db.close();
  store.init({ dataDir: fresh });
  await backup.stageRestore(out.file, { name: out.name });
  assert.deepEqual(await backup.applyPendingRestore(), { ok: true });
  assert.deepEqual(rowsOf(store.p("prices", "prices.db")), rows);
});

test("#546: a restore without the price history leaves prices.db and the feed's record of it as they are", async () => {
  const dir = mkdir("noprices"), folder = mkdir("noprices-folder");
  const { db } = await seed(dir);
  const out = await backup.writeBackup({ folder, prices: false, version: "t", db });
  assert.ok(!(await backup.readBackup(out.file, null)).paths.includes(backup.PRICES_DB));
  db.prepare("INSERT INTO price_days VALUES ('newer', '2026-12-10', 1)").run();
  const rows = db.prepare("SELECT key, date, usd FROM price_days ORDER BY key, date").all();
  db.close();
  const applied = fs.readFileSync(store.p("feed-local", "applied.json"), "utf8");
  await backup.stageRestore(out.file, { name: out.name });
  assert.deepEqual(await backup.applyPendingRestore(), { ok: true });
  assert.deepEqual(rowsOf(store.p("prices", "prices.db")), rows, "this PC's price history stays");
  assert.equal(fs.readFileSync(store.p("feed-local", "applied.json"), "utf8"), applied);
  assert.equal(JSON.parse(fs.readFileSync(store.p("jobs.json"), "utf8")).feedDay, "2026-12-09");
});

test("#546: nothing is lost to a second restore: a backup of what's there first, else the earlier restore-undo is kept", async () => {
  const dir = mkdir("twice"), folder = mkdir("twice-folder");
  const { db } = await seed(dir);
  await backup.saveSettings({ folder }, "owner");
  const monday = await backup.writeBackup({ folder, prices: false, version: "t", db });
  await store.writeJson(store.p("desktop.json"), { lan: false, feed: true, work: "since monday" });

  // With a backup folder: what's here is backed up (listed, marked) before staging.
  const before = await backup.backupBeforeRestore({ version: "t", db });
  assert.match(before.name, backup.NAME);
  const listed = (await backup.status()).backups.find(b => b.name === before.name);
  assert.equal(listed.reason, "before-restore");
  const kept = await backup.readBackup(before.file, null);
  assert.ok(kept.paths.includes("desktop.json"));
  await backup.stageRestore(monday.file, { name: monday.name, before: before.name });
  { const r = await backup.applyPendingRestore(); assert.equal(r.ok, true, JSON.stringify(r)); }
  assert.deepEqual((await backup.readSettings()).restore.before, before.name);
  // The saved copy restores the work done since Monday.
  await backup.stageRestore(before.file, { name: before.name });
  { const r = await backup.applyPendingRestore(); assert.equal(r.ok, true, JSON.stringify(r)); }
  assert.equal(JSON.parse(fs.readFileSync(store.p("desktop.json"), "utf8")).work, "since monday");

  // Without a folder: the earlier restore-undo/ is renamed, never deleted.
  await store.writeJson(store.p("backup.json"), {});
  assert.equal(await backup.backupBeforeRestore({ version: "t", db }), null);
  fs.writeFileSync(path.join(dir, backup.UNDO_DIR, "marker.txt"), "the first restore's leftovers");
  await backup.stageRestore(monday.file, { name: monday.name });
  { const r = await backup.applyPendingRestore(); assert.equal(r.ok, true, JSON.stringify(r)); }
  // (Two by now: restoring the saved copy above had no folder-side copy made for it.)
  const rotated = fs.readdirSync(dir).filter(n => n.startsWith(backup.UNDO_DIR + "-"));
  assert.equal(rotated.length, 2);
  assert.ok(rotated.some(n => fs.existsSync(path.join(dir, n, "marker.txt"))));
  assert.ok(fs.existsSync(path.join(dir, backup.UNDO_DIR, "desktop.json")));
  // ...and it's in no later backup, and no restore moves it.
  const later = await backup.writeBackup({ folder, prices: false, version: "t", db });
  assert.ok(!(await backup.readBackup(later.file, null)).paths.some(p => p.startsWith("restore-undo")));

  // A folder that can't take the copy stops the restore with nothing changed.
  await backup.saveSettings({ folder }, "owner");
  fs.rmSync(folder, { recursive: true, force: true });
  await assert.rejects(backup.backupBeforeRestore({ version: "t", db }), /Nothing was changed/);
  assert.equal(await backup.pendingRestore(), null);
  db.close();
});

test("#546: pruning clears our own half-written backups a day old, nothing else", async () => {
  const folder = mkdir("partial");
  const ours = "Grimoire-backup-2026-12-01-090000.grimoire-backup.partial";
  const fresh = "Grimoire-backup-2026-12-09-090000.grimoire-backup.partial";
  for (const n of [ours, fresh, "notes.partial", "Grimoire-backup-2026-12-02-090000.grimoire-backup"]) fs.writeFileSync(path.join(folder, n), "x");
  const old = (Date.now() - 2 * 86400000) / 1000;
  for (const n of [ours, "notes.partial"]) fs.utimesSync(path.join(folder, n), old, old);
  const gone = await backup.prune(folder, 14, null);
  assert.deepEqual(gone, [ours]);
  assert.deepEqual(fs.readdirSync(folder).sort(), [fresh, "Grimoire-backup-2026-12-02-090000.grimoire-backup", "notes.partial"].sort());
});

test("#546: restoring the oldest of a full folder (keep 3) never deletes it: the backup made first prunes nothing", async () => {
  const dir = mkdir("keep3"), folder = mkdir("keep3-folder");
  const { db } = await seed(dir);
  await backup.saveSettings({ folder, keep: 3 }, "owner");
  const made = [];
  for (let i = 0; i < 3; i++) made.push(await backup.writeBackup({ folder, prices: false, version: "t", db }));
  const oldest = made[0];
  // The step the route takes first, on its own: the oldest must survive it.
  const before = await backup.backupBeforeRestore({ version: "t", db });
  assert.ok(fs.existsSync(oldest.file), "the backup about to be restored is still there");
  assert.equal(fs.readdirSync(folder).filter(n => backup.NAME.test(n)).length, 4, "nothing pruned yet");
  fs.rmSync(before.file);
  // The route's whole preparation: restores the oldest.
  const { read, before: b2 } = await backup.prepareRestore(oldest.file, { name: oldest.name }, { version: "t", db });
  assert.ok(read.paths.includes("users.json"));
  assert.ok(fs.existsSync(oldest.file) && fs.existsSync(b2.file));
  assert.equal((await backup.pendingRestore()).before, b2.name);
  db.close();
  { const r = await backup.applyPendingRestore(); assert.equal(r.ok, true, JSON.stringify(r)); }
  // The next ordinary backup prunes back to 3, the newest ones.
  await backup.start({ manual: true, version: "t" });
  while (backup.progress()) await new Promise(r => setTimeout(r, 20));
  const left = fs.readdirSync(folder).filter(n => backup.NAME.test(n));
  assert.equal(left.length, 3);
  assert.ok(left.includes(b2.name));
});
