"use strict";
/* Update checks (#523, slice 5 of #517). Desktop mode only: the hosted site
   never runs any of this.

   Each time it starts (#594), then once a day while it runs (hourly when the
   data feed says it needs a newer copy, feed.js needsUpdate), a desktop copy
   asks GitHub for the public repo's
   latest release (#516): one plain, unauthenticated GET with a fixed
   User-Agent, no cookie, no query, no ID and nothing about the shop. A
   release named like a newer version is offered under Admin -> System and
   (#594) on every desk page: notice() is what any signed-in desktop user may
   read. When Grimoire opens (a fresh desk window on this PC itself) with a
   newer version out, the page starts the update itself (ui.js updOnLoad,
   POST /api/desktop/update/install, any signed-in user on this PC: only ever
   the verified latest release, nothing from the page). One found while it's open gets the
   bar until the next open.
   Updating, on the Windows app (#521) only: download the release's setup and
   its .sha256, check the setup against it (and its size against the
   release's), then start the setup on this install's folder. The setup asks
   the running Grimoire to save and stop (Grimoire.exe --quit), replaces the
   program files and leaves the data folder alone. A copy run some other way
   (Node by hand, Mac, Linux) gets a link to the release page instead.

   One switch (desktop.json "updates") turns all of it off; desktop.guardFetch
   then refuses even the check. Flow: docs/flows/desktop-update.dot. */

const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { once } = require("events");
const { spawn } = require("child_process");
const desktop = require("./desktop");
const store = require("./store");

const UA = "Grimoire";          // the same for every copy, like the data feed's (feed.UA)
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const VERSION_RE = /^\d{4}\.\d{2}\.\d{2}-\d{2}$/;
const MAX_SETUP_BYTES = 300 * 1024 * 1024;
const MAX_SUMS_BYTES = 4096;
const STATE_FILE = "update.json";
const setupName = v => "Grimoire-Setup-" + v + ".exe";

let cfg = {};
let log = () => {};
let current = "";
let needsUpdate = () => false;
let enabled = true;
let state = { checkedAt: null, latest: null, error: null };   // update.json
let checking = null;
let install = null;              // { phase, version, got, total, error, at }; phase: downloading,
                                 // checking, starting, started (setup open), closed (setup ended, no update), failed
let timers = [];
let boot = "";                   // #594: one id per start, so a page's Not now lasts until the app restarts
let startChecked = false;        // the check made at start has answered (or none goes out: switched off)

const urls = () => desktop.updateUrls(cfg);
const newer = latest => !!(current && latest && VERSION_RE.test(latest.version) && latest.version > current);

/* The Windows app's install folder (#521), when this server runs from one:
   Grimoire.exe and install.ini beside app\ (this file is app\server\lib). */
function installDir() {
  if (process.platform !== "win32") return null;
  const dir = path.resolve(__dirname, "..", "..", "..");
  return fs.existsSync(path.join(dir, "Grimoire.exe")) && fs.existsSync(path.join(dir, "install.ini")) ? dir : null;
}

/* Every request this module makes. Nothing but the address and these two
   headers; redirects are followed by hand so each hop goes through
   desktop.guardFetch (and updateUrlAllowed) again. */
function get(url, accept) {
  return fetch(url, { method: "GET", headers: { "User-Agent": UA, Accept: accept }, redirect: "manual", credentials: "omit" });
}

/* GitHub's release JSON, cut down to what an update needs. Throws on
   anything that doesn't look like one of ours. */
function parseRelease(rel, u) {
  if (!rel || typeof rel !== "object" || Array.isArray(rel)) throw new Error("GitHub sent something that isn't a release");
  const version = String(rel.tag_name || "");
  if (!VERSION_RE.test(version)) throw new Error("the latest release isn't named like a Grimoire version");
  if (rel.draft || rel.prerelease) throw new Error("the latest release is a draft or a pre-release");
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const pick = (name, max) => {
    const a = assets.find(x => x && x.name === name);
    if (!a) return null;
    const url = String(a.url || "");
    if (!url.startsWith(u.assets) || !/^\d+$/.test(url.slice(u.assets.length))) throw new Error("the release names a download somewhere else");
    const size = Number(a.size);
    if (!(Number.isInteger(size) && size > 0 && size <= max)) throw new Error("the release's " + name + " has an unlikely size");
    return { name, url, size };
  };
  const setup = pick(setupName(version), MAX_SETUP_BYTES);
  const sums = pick(setupName(version) + ".sha256", MAX_SUMS_BYTES);
  return {
    version,
    publishedAt: typeof rel.published_at === "string" ? rel.published_at.slice(0, 40) : null,
    page: u.page + "/tag/" + encodeURIComponent(version),
    setup: setup && sums ? setup : null,
    sums: setup && sums ? sums : null
  };
}

/* The latest release, or null when the repo has none yet. */
async function fetchLatest(u) {
  const r = await get(u.latest, "application/vnd.github+json");
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(r.status === 403 || r.status === 429 ? "GitHub asked to wait (too many checks from this internet address)" : "GitHub answered HTTP " + r.status);
  const text = await r.text();
  if (text.length > 2 * 1024 * 1024) throw new Error("GitHub's answer was far too big");
  let rel;
  try { rel = JSON.parse(text); } catch (e) { throw new Error("GitHub's answer isn't readable"); }
  return parseRelease(rel, u);
}

const plainError = e => {
  const m = (e && e.message) || String(e);
  return /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network/i.test(m) ? "couldn't reach GitHub (no internet connection?)" : m;
};

async function load() {
  const s = await store.readJson(store.p(STATE_FILE), {}).catch(() => ({}));
  state = {
    checkedAt: s && typeof s.checkedAt === "string" ? s.checkedAt : null,
    latest: s && s.latest && typeof s.latest === "object" && VERSION_RE.test(String(s.latest.version || "")) ? s.latest : null,
    error: s && typeof s.error === "string" ? s.error : null
  };
}
const save = () => store.writeJson(store.p(STATE_FILE), state).catch(e => log("couldn't save " + STATE_FILE + ": " + e.message));

/* Ask GitHub now. Never throws for a failed check: the error is kept and shown. */
async function check() {
  if (!desktop.on()) throw Object.assign(new Error("Only the desktop version checks for updates."), { status: 404 });
  if (!enabled) throw Object.assign(new Error("Update checks are off. Turn them on first."), { status: 409 });
  if (checking) { await checking; return status(); }
  checking = (async () => {
    const at = new Date().toISOString();
    try {
      const latest = await fetchLatest(urls());
      state = { checkedAt: at, latest, error: null };
      log("checked: " + (latest ? "latest release " + latest.version + (newer(latest) ? ", newer than " + current : ", this copy is current") : "no release yet"));
    } catch (e) {
      state = { checkedAt: at, latest: state.latest, error: plainError(e) };
      log("check failed: " + state.error);
    }
    await save();
  })();
  try { await checking; } finally { checking = null; }
  return status();
}

/* Due: a day since the last check, or an hour when the data feed needs a
   newer copy and none is known yet. */
function tick() {
  if (!desktop.on() || !enabled || checking) return;
  const age = Date.now() - (state.checkedAt ? Date.parse(state.checkedAt) || 0 : 0);
  const forced = needsUpdate() && !newer(state.latest);
  if (age >= DAY || (forced && age >= HOUR)) check().catch(e => log("check failed: " + e.message));
}

/* ------------------------------ download, check, run ------------------------------ */
/* An asset's response, following GitHub's redirect to its download host by
   hand (at most three hops, each one an address desktop.updateUrlAllowed
   accepts). */
async function fetchAsset(asset) {
  let url = asset.url;
  for (let hop = 0; hop < 4; hop++) {
    const r = await get(url, "application/octet-stream");
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      if (!loc || hop === 3) throw new Error("the download was redirected too often");
      const next = new URL(loc, url).href;
      if (!desktop.updateUrlAllowed(cfg, next)) throw new Error("the download was sent somewhere unexpected (" + desktop.hostOf(next) + "), so it was stopped");
      url = next;
      continue;
    }
    if (!r.ok) throw new Error("the download answered HTTP " + r.status);
    return r;
  }
  throw new Error("the download was redirected too often");
}

/* Streams a response to `file`, hashing as it goes. Stops past `max` bytes. */
async function saveTo(r, file, max, onBytes) {
  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(file);
  let got = 0;
  try {
    if (!r.body) throw new Error("the download was empty");
    for await (const chunk of r.body) {
      got += chunk.length;
      if (got > max) throw new Error("the download is bigger than the release says");
      hash.update(chunk);
      if (!out.write(chunk)) await once(out, "drain");
      if (onBytes) onBytes(got);
    }
    await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())));
  } catch (e) {
    // Closed before it's removed: Windows won't delete an open file.
    if (!out.closed) await new Promise(resolve => { out.once("close", resolve); out.destroy(); });
    await fsp.rm(file, { force: true }).catch(() => {});
    throw e;
  }
  return { bytes: got, sha256: hash.digest("hex") };
}

const sha256File = async file => {
  const h = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest("hex");
};

/* The release's setup in `dir`, checked against the release's own .sha256
   and size. Throws (leaving nothing behind) on any mismatch. */
async function downloadVerified(latest, dir, onBytes) {
  if (!latest || !latest.setup || !latest.sums) throw new Error("this release has no Windows setup");
  const sr = await fetchAsset(latest.sums);
  const sumsText = (await sr.text()).slice(0, MAX_SUMS_BYTES);
  const m = sumsText.match(/^\s*([0-9a-fA-F]{64})(?:\s+\*?(\S+))?/);
  if (!m) throw new Error("the release's checksum file isn't readable");
  if (m[2] && m[2] !== latest.setup.name) throw new Error("the release's checksum is for another file");
  const want = m[1].toLowerCase();
  await fsp.mkdir(dir, { recursive: true });
  // Earlier downloads go: only this one is kept.
  for (const f of await fsp.readdir(dir).catch(() => [])) if (/^Grimoire-Setup-.*\.exe(\.part)?$/.test(f)) await fsp.rm(path.join(dir, f), { force: true }).catch(() => {});
  const file = path.join(dir, latest.setup.name);
  const part = file + ".part";
  const got = await saveTo(await fetchAsset(latest.setup), part, latest.setup.size, onBytes);
  if (got.bytes !== latest.setup.size || got.sha256 !== want) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw new Error(got.bytes !== latest.setup.size ? "the download was cut short; try again"
      : "the download doesn't match the release's checksum, so it wasn't run");
  }
  await fsp.rename(part, file);
  return { file, sha256: want };
}

/* Starts the setup on this install's folder, detached so it outlives this
   server (which it stops). /update keeps its window in front of Grimoire's;
   /auto (#594) runs it with no clicks and opens Grimoire again when done (a
   setup from before #594 ignores /auto and waits for Update and Finish).
   onExit(code) runs if the setup ends while this server still runs. An
   update that goes through stops this server first (Grimoire.exe --quit), so
   that means the setup was cancelled or failed (#561). */
function launchSetup(file, dir, spawnFn, onExit) {
  return new Promise((resolve, reject) => {
    const child = (spawnFn || spawn)(file, ["/update", "/auto", "/dir=" + dir], { cwd: path.dirname(file), detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();   // its exit is still reported; it just doesn't keep this server up
      if (onExit) child.once("exit", code => onExit(code));
      resolve();
    });
  });
}

/* The setup closed without updating (#561): Admin offers Update again. */
function setupEnded(job, code) {
  if (install !== job || !["starting", "started"].includes(job.phase)) return;
  job.phase = "closed";
  log("update to " + job.version + ": the setup closed without updating (exit code " + code + "); still on " + current);
}

const downloadDir = () => path.join(os.tmpdir(), "grimoire-update");

/* Admin -> System's Update button. Answers at once; the download runs on
   (status().install says how far). */
function startInstall(by) {
  if (!desktop.on()) throw Object.assign(new Error("Only the desktop version updates itself."), { status: 404 });
  if (install && ["downloading", "checking", "starting"].includes(install.phase)) throw Object.assign(new Error("The update is already on its way."), { status: 409 });
  if (!enabled) throw Object.assign(new Error("Update checks are off. Turn them on first."), { status: 409 });
  const latest = state.latest;
  if (!newer(latest)) throw Object.assign(new Error("There's no newer version to update to."), { status: 409 });
  const dir = installDir();
  if (!dir) throw Object.assign(new Error("This copy wasn't installed with the Windows setup, so it can't update itself. Download the new version from its release page."), { status: 409 });
  if (!latest.setup) throw Object.assign(new Error("Version " + latest.version + " has no Windows setup yet. Try again later."), { status: 409 });
  const job = install = { phase: "downloading", version: latest.version, got: 0, total: latest.setup.size, error: null, at: new Date().toISOString() };
  log("update to " + latest.version + " started by " + (by || "?") + ": downloading the setup");
  (async () => {
    try {
      const { file, sha256 } = await downloadVerified(latest, downloadDir(), n => { job.got = n; });
      job.phase = "checking";
      if ((await sha256File(file)) !== sha256) throw new Error("the downloaded setup changed after it was checked, so it wasn't run");
      job.phase = "starting";
      log("update to " + latest.version + ": setup checked (sha256 " + sha256 + "), starting it");
      await launchSetup(file, dir, null, code => setupEnded(job, code));
      if (job.phase === "starting") job.phase = "started";
      log("update to " + latest.version + ": the setup is open; it stops Grimoire when the update starts");
    } catch (e) {
      job.phase = "failed";
      job.error = plainError(e);
      log("update to " + latest.version + " failed: " + job.error);
    }
  })();
  return status();
}

function status() {
  const u = urls();
  const latest = state.latest;
  return {
    on: enabled, current, checkedAt: state.checkedAt, error: state.error, checking: !!checking,
    latest: latest ? { version: latest.version, publishedAt: latest.publishedAt, page: latest.page, setup: !!latest.setup } : null,
    available: newer(latest),
    needed: !!needsUpdate(),
    canInstall: !!installDir(),
    page: u.page,
    install: install ? Object.assign({}, install) : null
  };
}

/* The Admin switch. On: check if one is due. */
function setEnabled(on) {
  enabled = !!on;
  desktop.setUpdatesEnabled(enabled);
  if (enabled) tick();
}

/* #594: what any signed-in desktop user may read, for the update on open and
   the bar on every desk page (ui.js): whether a newer version is out, which,
   its release page, whether this copy can install it, and how an update is
   going (or, in plain words, why it didn't go through). Nothing else of
   status() (no check errors or times). Switched off: only that, so nothing
   shows. boot is new each start. The route adds local (the page is on this
   PC itself): only a fresh window there is Grimoire opening (ui.js). */
function notice() {
  if (!enabled) return { on: false, boot, checked: true };
  const latest = state.latest;
  const available = newer(latest);
  const inst = install && latest && install.version === latest.version ? install : null;
  return {
    on: true, boot, checked: startChecked, current,
    available, needed: !!needsUpdate(),
    latest: available ? { version: latest.version, page: latest.page, setup: !!latest.setup } : null,
    canInstall: !!installDir(),
    install: inst ? { phase: inst.phase, got: inst.got, total: inst.total, error: inst.error || null } : null
  };
}

/* opts: { log, version, needsUpdate: () => bool, checkNow: bool (the server starting, #594) } */
async function init(config, opts) {
  cfg = config || {};
  const o = opts || {};
  if (o.log) log = o.log;
  current = String(o.version || "");
  if (o.needsUpdate) needsUpdate = o.needsUpdate;
  timers.forEach(t => clearTimeout(t));
  timers = [];
  boot = crypto.randomBytes(8).toString("hex");
  startChecked = false;
  if (!desktop.on()) return;
  const ds = await desktop.readSettings(store).catch(() => ({ updates: true }));
  enabled = ds.updates !== false;
  desktop.setUpdatesEnabled(enabled);
  await load();
  // #594: ask now, each time Grimoire opens, so the first page can say so
  // within seconds (not awaited: boot goes on meanwhile). Then looked at
  // every quarter hour for the daily (or hourly) re-check.
  // A one-shot command (--stop-in, --add-user...) isn't Grimoire opening: no check.
  if (enabled && o.checkNow) check().catch(e => log("check failed: " + e.message)).finally(() => { startChecked = true; });
  else startChecked = true;
  timers.push(setInterval(tick, 15 * 60 * 1000));
  timers.forEach(t => t.unref && t.unref());
}

module.exports = {
  init, check, tick, status, notice, setEnabled, startInstall, UA,
  // for tests
  _: { parseRelease, fetchLatest, downloadVerified, launchSetup, setupEnded, get,
    setInstall: job => { install = job; }, newer: v => newer(v), setupName, VERSION_RE }
};
