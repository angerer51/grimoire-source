"use strict";
/* #460: the two-factor sign-in reminder, a "What's new" entry with remind: 30.
   Through the real ui.js and core.js with the page-shim's stand-in DOM (not a
   browser). The owner's rules (2026-12-30, on the issue):
   - everyone signed in without 2FA on gets it, new accounts too; anyone with
     2FA on never does; never on desktop Grimoire;
   - it comes back 30 days after it last showed, until 2FA is on, and
     "Don't remind me" stops it for good, per person;
   - suggested only: nothing is blocked (it closes like any other card).
   The other tutorials are all marked finished here, so only this one plays. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadPage, settle } = require("../test-lib/page-shim");
const orgs = require(path.join(__dirname, "..", "server", "lib", "orgs"));

const TF = "two-factor";
const UI_SRC = fs.readFileSync(path.join(__dirname, "..", "public", "js", "ui.js"), "utf8");
const OTHERS = Array.from(UI_SRC.matchAll(/\{ id: "([a-z0-9-]+)", released:/g), m => m[1]).filter(id => id !== TF);
const OLD = "2026-01-01T00:00:00Z";
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

async function open(o) {
  const opts = o || {};
  const org = opts.org !== false;
  const user = { id: "u1", username: "u", createdAt: opts.createdAt || OLD, twoFactor: !!opts.twoFactor,
    orgId: org ? "o1" : null, orgRole: org ? "staff" : null };
  const prefs = Object.assign({}, opts.prefs || {});
  prefs.whatsNewDone = [].concat(prefs.whatsNewDone || [], OTHERS.filter(id => !(opts.due || []).includes(id)));
  const page = loadPage(null, {
    realUI: true,
    routes: async url => {
      if (url === "/api/meta") return { version: "test", restart: null };
      if (url === "/api/auth/me") return { user, desktop: !!opts.desktop, personalPrefs: org ? prefs : null };
      if (url === "/api/collection") {
        return { rev: 1, savedAt: null, owner: org ? "store:st1" : "u1",
          state: { cards: [], pickLists: [], settings: Object.assign({ tutorialSeen: true }, org ? {} : prefs) } };
      }
      if (url === "/api/integrations") return { manapool: { featureOn: true, hasToken: true } };
      return {};
    }
  });
  page.sandbox.location.pathname = opts.path || "/index.html";
  page.sandbox.location.replace = () => {};
  await page.boot();
  await settle(10);
  const modal = page.$("whatsNewModal");
  return { page, modal, shown: !!page.$("wnTitle").textContent && !modal.hidden };
}
const next = page => page.$("wnNext").onclick();
const saved = (page, key) => page.net.filter(r => r.url === "/api/prefs/personal" && r.body && r.body[key]).map(r => r.body[key]);

test("#460: someone without 2FA gets it; the first showing has no X, but Don't remind me on every card", async () => {
  const { page, shown, modal } = await open();
  assert.ok(shown);
  assert.equal(page.$("wnTitle").textContent, "Turn on two-factor sign-in");
  assert.equal(page.$("wnEyebrow").textContent, "Account security");
  assert.equal(page.$("wnClose").hidden, true, "no X the first time (#455)");
  page.dispatch("keydown", { key: "Escape" });
  assert.equal(modal.hidden, false, "Esc doesn't close a first showing");
  for (let i = 0; i < 3; i++) {
    assert.equal(page.$("wnNever").hidden, false, "Don't remind me on card " + (i + 1));
    if (i < 2) next(page);
  }
  await settle(5);
  assert.deepEqual(saved(page, "whatsNewLater").map(x => Object.assign({}, x)), [{ [TF]: today() }],
    "the day it showed is saved as it shows, as the person's own pref");
  assert.equal(page.G.state.settings.whatsNewLater, undefined, "never into the Store's document");
});

test("#460: never with 2FA on, never on desktop Grimoire, not during the welcome tour; new accounts get it", async () => {
  assert.equal((await open({ twoFactor: true })).shown, false, "2FA on: never");
  const desk = await open({ desktop: true });
  assert.equal(desk.shown, false, "desktop Grimoire: never");
  assert.ok(!desk.page.sandbox.UI.whatsNew.list().some(t => t.id === TF), "nor in desktop Help's list");
  assert.equal((await open({ path: "/tutorial.html" })).shown, false);
  const fresh = await open({ createdAt: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(fresh.shown, true, "a reminder ignores the released day: an account made after it gets it too");
  assert.equal((await open({ org: false })).shown, true, "a personal account too");
});

test("#460: it comes back 30 days after it last showed, and then X and Esc close it", async () => {
  assert.equal((await open({ prefs: { whatsNewLater: { [TF]: today() } } })).shown, false, "shown today: not again");
  assert.equal((await open({ prefs: { whatsNewLater: { [TF]: daysAgo(29) } } })).shown, false, "29 days: not yet");
  const back = await open({ prefs: { whatsNewLater: { [TF]: daysAgo(31) } } });
  assert.equal(back.shown, true, "31 days: back");
  assert.equal(back.page.$("wnClose").hidden, false, "an X on a repeat showing");
  assert.equal(back.modal.hasAttribute("data-must-finish"), false);
  back.page.dispatch("keydown", { key: "Escape" });
  await settle(5);
  assert.equal(back.modal.hidden, true, "Esc closes a repeat showing");
  assert.equal(saved(back.page, "whatsNewLater")[0][TF], today(), "and the 30 days start again from today");
});

test("#460: Don't remind me stops it for good, from any card", async () => {
  const { page, modal } = await open();
  next(page);
  page.$("wnNever").onclick();
  await settle(5);
  assert.equal(modal.hidden, true);
  assert.ok(saved(page, "whatsNewDone").some(list => Array.from(list).includes(TF)), "kept as finished, for good");
  const after = await open({ prefs: { whatsNewDone: [TF], whatsNewLater: { [TF]: daysAgo(400) } } });
  assert.equal(after.shown, false, "never again, however long");
  const solo = await open({ org: false });
  solo.page.$("wnNever").onclick();
  await settle(5);
  assert.ok(Array.from(solo.page.G.state.settings.whatsNewDone).includes(TF), "a personal account keeps it in its own document");
  assert.equal(solo.page.G.state.settings.whatsNewLater[TF], today());
});

test("#460: the last card goes straight to Settings, Account tab, in this tab", async () => {
  const { page, modal } = await open();
  assert.equal(page.$("wnAction").hidden, true, "no link on the first cards");
  next(page); next(page);
  assert.equal(page.$("wnAction").hidden, false);
  assert.match(page.$("wnAction").innerHTML, /^Open Settings → Account/);
  assert.equal(page.$("wnAction").href, "/settings.html#tab=account");
  assert.equal(page.$("wnAction").getAttribute("target"), undefined, "not a new tab");
  page.$("wnAction").onclick();
  assert.equal(modal.hidden, true, "the cards close as it goes");
  assert.match(page.$("wnText").textContent, /10 recovery codes/);
  assert.equal(page.$("wnNext").innerHTML, "Done");
});

test("#460: news plays first and must be finished; the reminder follows on its own", async () => {
  const { page, modal } = await open({ due: ["pick-home"], org: true });
  // pick-home's audience is full mode: a staff account in a store with no Simple mode gets it.
  assert.equal(page.$("wnTitle").textContent, "Picked cards wait in PICK until the order ships");
  assert.equal(page.$("wnNever").hidden, true, "no Don't remind me on news");
  next(page); next(page); next(page);
  await settle(5);
  assert.equal(modal.hidden, false);
  assert.equal(page.$("wnTitle").textContent, "Turn on two-factor sign-in");
  assert.equal(page.$("wnCount").textContent, "1 of 3");
  assert.doesNotMatch(page.$("wnEyebrow").textContent, /of/, "played on its own, not as 2 of 2");
});

test("#460: a replay from Help changes nothing", async () => {
  const { page } = await open({ twoFactor: true });
  const W = page.sandbox.UI.whatsNew;
  assert.ok(W.list().some(t => t.id === TF), "Help lists it, 2FA on or off");
  const closed = W.replay(TF);
  assert.equal(page.$("wnNever").hidden, true);
  next(page); next(page); next(page);
  await closed;
  await settle(5);
  assert.deepEqual(saved(page, "whatsNewDone"), [], "Done on a replay isn't Don't remind me");
  assert.deepEqual(saved(page, "whatsNewLater"), []);
});

test("#460: due() rules for a reminder", async () => {
  const { page } = await open({ twoFactor: true });
  const W = page.sandbox.UI.whatsNew;
  const r = [{ id: "r", released: "2026-12-01", remind: 30 }];
  const now = Date.parse("2027-02-01T12:00:00Z");
  const ids = (done, later, made) => Array.from(W.due(r, done, made || "2027-01-15T00:00:00Z", later, now), t => t.id);
  assert.deepEqual(ids([], {}), ["r"], "never shown: due, even for an account made after it");
  assert.deepEqual(ids([], { r: "2027-01-02" }), ["r"], "30 days on");
  assert.deepEqual(ids([], { r: "2027-01-03" }), [], "29 days on");
  assert.deepEqual(ids(["r"], {}), [], "Don't remind me");
  assert.deepEqual(ids([], { r: "junk" }), ["r"], "a bad day counts as never shown");
  assert.deepEqual(Object.assign({}, W.laterClean({ r: "2027-01-01", Bad: "2027-01-01", x: 5, y: "soon" })), { r: "2027-01-01" });
});

test("#460: the server keeps whatsNewLater clean, small and only moving forward", () => {
  assert.deepEqual(orgs.personalPrefsFrom({ whatsNewLater: { [TF]: "2026-12-30", "<b>": "2026-12-30", x: "tomorrow", y: 3 } }),
    { whatsNewLater: { [TF]: "2026-12-30" } });
  assert.deepEqual(orgs.personalPrefsFrom({ whatsNewLater: ["two-factor"] }), {}, "a list: dropped");
  const many = {};
  for (let i = 0; i < 30; i++) many["t" + i] = "2026-12-30";
  assert.equal(Object.keys(orgs.personalPrefsFrom({ whatsNewLater: many }).whatsNewLater).length, 20);
  const full = {};
  for (let i = 0; i < 20; i++) full["x".repeat(30) + String(i).padStart(2, "0")] = "2026-12-30";
  assert.ok(JSON.stringify({ whatsNewLater: full }).length < 4096, "a full set fits the route's 4 KB body");
  assert.deepEqual(orgs.whatsNewLaterMerge({ [TF]: "2027-01-05", a: "2026-01-01" }, { [TF]: "2026-12-30", b: "2026-12-30" }),
    { [TF]: "2027-01-05", a: "2026-01-01", b: "2026-12-30" }, "an older day from a stale tab doesn't bring it back sooner");
  assert.deepEqual(orgs.whatsNewLaterMerge({ [TF]: "2026-12-01" }, { [TF]: "2027-01-01" }), { [TF]: "2027-01-01" });
  assert.ok(orgs.lockedSettingKeys({ orgRole: "staff" }, "store:s1").includes("whatsNewLater"), "never written into a Store's document");
});

test("#460: every step's picture is in public/img", () => {
  for (const n of [1, 2, 3]) assert.ok(fs.existsSync(path.join(__dirname, "..", "public", "img", "whats-new-2fa-" + n + ".webp")));
});
