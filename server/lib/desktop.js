"use strict";
/* Desktop mode (#519, slice 1 of #517): the same server, run by one person or
   store on their own PC, so nobody has to trust the hosted site with their
   logins. One config switch, `"mode": "desktop"` in config.json, sets the
   defaults below. Hosted mode (no `mode`, or anything else) is unchanged.

   What desktop mode does:
     - No phone-home. GitHub ticket sync, outgoing email (the hosted site's
       Resend account), support tickets and Mana Pool's sign-in (it needs an
       app registration per install) are off and their routes answer 404.
       guardFetch() also wraps the process's fetch so a request to any host
       outside allowedHosts() is refused and logged, whatever asked for it.
     - Mana Pool by pasted email + access token, for good (no grace week).
     - This PC only: it listens on 127.0.0.1 unless the owner turns on "Let
       phones on this Wi-Fi connect" (desktop.json in the data dir), which
       listens on every address after a restart. Logins are needed either way.
     - Registration is by invite: the first account made is the owner. */

const fs = require("fs");
const os = require("os");
const path = require("path");

let mode = "hosted";
const on = () => mode === "desktop";
/* The owner's server, which keeps serving the data feed (#520) whatever
   becomes of the hosted app (#545). */
/* The hosted website (#577: the "Packed with Grimoire" line on packing slips
   printed here names it, never this PC). */
const HOSTED_SITE = "https://grimoire-tracker.com";
const FEED_URL = HOSTED_SITE + "/feed/";
/* Where a desktop copy looks for a newer version (#523): the public copy of
   the code (#516), whose releases carry the Windows setup. */
const UPDATE_API = "https://api.github.com";
const UPDATE_REPO = "angerer51/grimoire-source";
/* config.mode as loaded: "desktop", else hosted. */
const isDesktopConfig = raw => !!(raw && String(raw.mode || "").toLowerCase() === "desktop");

/* Mana Pool's API paths as config.example.json has them, so a desktop
   install works without anyone copying them over. */
function exampleManapool() {
  try {
    const ex = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "config.example.json"), "utf8")).manapool || {};
    const out = Object.assign({}, ex);
    delete out.oauth;   // no sign-in server in desktop mode
    return out;
  } catch (e) { return {}; }
}

/* Laid over the hosted DEFAULTS, under the file's own values. The jobs that
   fetch from somewhere off the allowlist are switched off here; the allowlist
   (guardFetch) refuses them even if a config file turns one back on. */
function defaults() {
  return {
    mode: "desktop",
    host: "127.0.0.1",
    baseUrl: "",
    dataDir: "",                     // store.defaultDataDir(): %LOCALAPPDATA%\Grimoire\data on Windows
    registration: "invite",          // no public sign-up; the first account is the owner
    secureCookie: false,
    trustProxy: false,
    cards: { bulkType: "default_cards" },
    // Card data, price history and Selling fast's sales counts come from the
    // owner's one-way data feed (#520, server/lib/feed.js), once a day from
    // pullHourLocal. With the feed switched off in Admin, card data comes
    // from Scryfall's default_cards and the price history is a snapshot of
    // its prices at mtgjsonHourLocal (the slot's old name). Selling fast's
    // own daily pull is Mana Pool's public catalog on Google's storage
    // (~222 MB a day), not the seller's own account: off either way.
    prices: { mtgjsonHourLocal: 9, mtgjsonMinuteLocal: 30, mpSalesHourLocal: null, mpSalesTopupHours: null },
    feed: { publish: false, url: FEED_URL, pullHourLocal: 11 },
    // Update checks (#523): the public repo's latest release, once a day.
    updates: { api: UPDATE_API, repo: UPDATE_REPO },
    digest: { hourLocal: null },
    announcements: { enabled: false },
    github: { syncMinutes: null },
    manapool: Object.assign(exampleManapool(), { enabled: true })
  };
}

function init(cfg) {
  mode = isDesktopConfig(cfg) ? "desktop" : "hosted";
  return on();
}

/* The API routes that only make sense on the hosted site: support tickets
   (they go to the site's owner) and the set-up of its email, GitHub and Mana
   Pool sign-in. index.js answers them 404 in desktop mode, as if they didn't
   exist. Mana Pool's Disconnect stays: it also forgets a pasted token.
   MTGJSON's identifier map and backfill too (#520: the data feed carries the
   price history, and MTGJSON is off the allowlist). The move file's
   download too (#522): it moves an account off the hosted site. Delete my
   account too (#585): a desktop copy's data is on the person's own PC. */
const HOSTED_ONLY = /^\/api\/(tickets|admin\/(tickets|email|github|manapool-app|mtgjson)|manapool\/oauth\/(start|callback)|move\/export|account\/delete)(\/|$)/;
const hostedOnly = pathname => HOSTED_ONLY.test(String(pathname || ""));

/* ------------------------------ outbound allowlist ------------------------------ */
/* Card data, price history and sales counts come from the owner's one-way
   feed (#520). Scryfall stays for what the feed doesn't carry: a single
   printing outside default_cards (a foreign-language one), the oracle/art
   tag index, and card data altogether when the feed is switched off.
   MTGJSON is gone: the feed carries the price history. */
const SCRYFALL_HOSTS = ["api.scryfall.com", "data.scryfall.io"];
const LOOPBACK = ["127.0.0.1", "localhost", "::1", "[::1]"];

const hostOf = u => { try { return new URL(String(u)).hostname.toLowerCase(); } catch (e) { return ""; } };

/* Every host this server may reach in desktop mode, from its config. The
   user's own Mana Pool (and Pitney Bowes, only when switched on in the
   config), the feed's host, Scryfall, and this PC itself. Images come
   straight from Scryfall's CDN to the browser, never through the server. */
function allowedHosts(cfg) {
  const c = cfg || {};
  const out = new Set(LOOPBACK.concat(SCRYFALL_HOSTS));
  const mp = c.manapool || {};
  if (mp.enabled) out.add(hostOf(mp.baseUrl || "https://api.manapool.com"));
  const pb = c.pitneyBowes || {};
  if (pb.enabled && pb.baseUrl) out.add(hostOf(pb.baseUrl));
  const feed = c.feed || {};
  if (feed.url) out.add(hostOf(feed.url));
  out.delete("");
  return out;
}

const urlOf = input => (typeof input === "string" ? input
  : input instanceof URL ? input.href : (input && input.url) || "");

/* Wraps globalThis.fetch: every server-side request (cards.js, mtgjson.js,
   integrations.js, mpSales.js, mailer.js, github.js and mpAuth.js all call
   it) is checked against the allowlist first. A refused one rejects at once
   with status 501 and is logged once per host. Desktop mode only. */
/* The feed switch (#520): off, the feed's host is refused like any other
   (unless it is this PC, as in a test). */
let feedOff = false;
let feedHost = "";
function setFeedEnabled(enabled) { feedOff = !enabled; }
/* The update switch (#523): off, not even the release check goes out. */
let updatesOff = false;
function setUpdatesEnabled(enabled) { updatesOff = !enabled; }
function guardFetch(cfg, log) {
  const allowed = allowedHosts(cfg);
  feedHost = hostOf(((cfg || {}).feed || {}).url || "");
  const real = globalThis.fetch;
  if (typeof real !== "function" || real.__desktopGuard) return allowed;
  const warned = new Set();
  const guarded = function (input, init) {
    const url = urlOf(input);
    const host = hostOf(url);
    const switchedOff = feedOff && host && host === feedHost && !LOOPBACK.includes(host);
    // GitHub is off the host list: only the update check's own addresses pass.
    const update = !updatesOff && !allowed.has(host) && updateUrlAllowed(cfg, url);
    if ((!allowed.has(host) && !update) || switchedOff) {
      if (!warned.has(host)) { warned.add(host); if (log) log("[outbound] blocked " + (host || "an unreadable address") + " (not on the desktop allowlist)"); }
      return Promise.reject(Object.assign(new Error("Desktop Grimoire doesn't connect to " + (host || "that address") + "."),
        { status: 501, blockedHost: host }));
    }
    return real.call(this, input, init);
  };
  guarded.__desktopGuard = true;
  globalThis.fetch = guarded;
  return allowed;
}

/* ------------------------------ update checks (#523) ------------------------------ */
/* GitHub stays off the host allowlist (ticket sync must never reach it). The
   update check passes by exact address instead: the latest release of the
   public repo, its assets by number (the setup and its checksum), and the
   hosts GitHub sends an asset download on to. Nothing else at api.github.com. */
const UPDATE_DOWNLOAD_HOSTS = ["release-assets.githubusercontent.com", "objects.githubusercontent.com"];
function updateUrls(cfg) {
  const u = (cfg && cfg.updates) || {};
  const api = String(u.api || UPDATE_API).replace(/\/+$/, "");
  const repo = String(u.repo || UPDATE_REPO);
  const base = api + "/repos/" + repo + "/releases/";
  return { latest: base + "latest", assets: base + "assets/", page: "https://github.com/" + repo + "/releases" };
}
function updateUrlAllowed(cfg, url) {
  let u;
  try { u = new URL(String(url)); } catch (e) { return false; }
  const host = u.hostname.toLowerCase();
  if (u.protocol === "https:" && UPDATE_DOWNLOAD_HOSTS.includes(host)) return true;   // a signed, one-off asset address
  const urls = updateUrls(cfg);
  // A stand-in GitHub on this PC (tests): its own redirects stay on this PC.
  if (LOOPBACK.includes(hostOf(urls.latest)) && LOOPBACK.includes(host)) return true;
  if (u.protocol !== "https:" || u.search || u.hash || u.username || u.password) return false;
  const plain = u.origin + u.pathname;
  return plain === urls.latest || (plain.startsWith(urls.assets) && /^\d+$/.test(plain.slice(urls.assets.length)));
}

/* ------------------------------ on the PC itself ------------------------------ */
/* Is this request from a browser on the PC Grimoire runs on? The socket's own
   address must be loopback (never a forwarded header, which anyone can send)
   AND the Host header must name this PC as loopback, so neither a phone on the
   Wi-Fi nor a web page that rebinds its own domain to 127.0.0.1 passes. Used
   by the owner's password recovery (#519). */
const LOOPBACK_ADDR = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOST = new Set(["127.0.0.1", "localhost", "[::1]"]);
function isLocalRequest(req) {
  const addr = String((req && req.socket && req.socket.remoteAddress) || "");
  const host = String((req && req.headers && req.headers.host) || "").toLowerCase().replace(/:\d+$/, "");
  return LOOPBACK_ADDR.has(addr) && LOOPBACK_HOST.has(host);
}

/* ------------------------------ this PC only / phones ------------------------------ */
const SETTINGS_FILE = "desktop.json";
async function readSettings(store) {
  const s = await store.readJson(store.p(SETTINGS_FILE), {}).catch(() => ({}));
  return {
    lan: !!(s && s.lan),
    feed: !(s && s.feed === false),          // the data feed (#520): on unless switched off
    updates: !(s && s.updates === false),    // update checks (#523): on unless switched off
    changedAt: (s && s.changedAt) || null, changedBy: (s && s.changedBy) || null,
    setup: (s && s.setup && typeof s.setup === "object") ? s.setup : null   // first-time setup (#547), below
  };
}
async function writeSettings(store, patch) {
  const cur = await readSettings(store);
  const next = Object.assign(cur, patch, { changedAt: new Date().toISOString() });
  await store.writeJson(store.p(SETTINGS_FILE), next);
  return next;
}
/* First-time setup (#547): the owner's guided setup after the first account.
   Pending from the moment the first account is made (the register route)
   until the owner finishes it or skips it, for every browser and every
   administrator, since it lives here in the data dir. A copy set up before
   it existed has no setup entry at all, so it never sees it; nor does the
   hosted site, which never writes this file. Written without touching
   changedAt/changedBy, which say who last moved the switches. */
const setupPending = settings => !!(settings && settings.setup && settings.setup.pending);
async function writeSetup(store, setup) {
  const cur = await readSettings(store);
  cur.setup = setup;
  await store.writeJson(store.p(SETTINGS_FILE), cur);
  return cur;
}
const beginSetup = store => writeSetup(store, { pending: true, since: new Date().toISOString() });
/* Finished (skipped: true when the owner skipped the rest of it). Idempotent. */
async function endSetup(store, by, skipped) {
  const cur = await readSettings(store);
  if (!setupPending(cur)) return cur;
  return writeSetup(store, { pending: false, doneAt: new Date().toISOString(), by: by || null, skipped: !!skipped });
}

/* The phones switch decides where it listens: this PC only, or every address. */
const listenHost = settings => (settings && settings.lan ? "0.0.0.0" : "127.0.0.1");

/* This PC's addresses on the local network, for the phones' QR code: private
   IPv4 ranges only (a Wi-Fi router hands those out). A public address, a VPN's
   or a self-assigned 169.254 one is no address for a phone on the Wi-Fi. */
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
function lanAddresses(ifaces) {
  const all = [];
  for (const list of Object.values(ifaces || os.networkInterfaces())) {
    for (const a of list || []) {
      const v4 = a.family === "IPv4" || a.family === 4;
      if (v4 && !a.internal && PRIVATE.test(a.address || "")) all.push(a.address);
    }
  }
  return [...new Set(all)];
}

module.exports = {
  init, on, isDesktopConfig, defaults, hostedOnly, allowedHosts, guardFetch, hostOf, setFeedEnabled,
  setUpdatesEnabled, updateUrls, updateUrlAllowed, UPDATE_DOWNLOAD_HOSTS,
  readSettings, writeSettings, setupPending, beginSetup, endSetup, listenHost, lanAddresses, isLocalRequest,
  SCRYFALL_HOSTS, FEED_URL, HOSTED_SITE, SETTINGS_FILE
};
