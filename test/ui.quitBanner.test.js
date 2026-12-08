"use strict";
/* public/js/ui.js - the desktop app's Quit (#521) is a stop on the restart
   countdown (`--stop-in`, meta.restart.stop). The page must say it's closing,
   not restarting, and save an unsaved edit at once, before the server goes.
   The real ui.js and core.js run through the page shim; the test waits for
   one real meta poll (5 s), so it has its own file. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, settle, holdCoreTimers } = require("../test-lib/page-shim");

test("#521: a stop: 'closing' banner, the unsaved edit saves at once, then 'has closed'", async () => {
  let restart = null, up = true;
  const page = loadPage(null, {
    realUI: true,
    routes: async (url, init) => {
      const method = (init && init.method) || "GET";
      if (url === "/api/meta") { if (!up) throw new TypeError("Failed to fetch"); return { version: "test", restart }; }
      if (url === "/api/auth/me") return { user: { id: "u1", username: "u" }, personalPrefs: null };
      if (url === "/api/collection" && method === "GET") return { rev: 1, savedAt: null, state: { settings: { tutorialSeen: true } } };
      if (url === "/api/collection" && method === "PUT") return { rev: 2, savedAt: "2026-12-08T00:00:00Z" };
      if (url === "/api/cards/status") return { ready: true };
      return {};
    }
  });
  await page.boot();
  await settle(5);
  holdCoreTimers(page, 1500);          // the autosave debounce never fires by itself
  page.G.state.settings.someNote = "unsaved";
  page.G.persist("edit");
  assert.equal(page.G.hasUnsaved(), true);
  const puts = () => page.net.filter(r => r.url === "/api/collection" && r.method === "PUT").length;
  assert.equal(puts(), 0);

  restart = { at: Date.now() + 8000, stop: true };
  await settle(5400);                  // the next meta poll
  const banner = () => page.$("restartBannerMsg").textContent;
  assert.match(banner(), /Grimoire is closing in 0:0\d/);
  assert.doesNotMatch(banner(), /restart/i);
  assert.equal(puts(), 1, "saved the moment the stop was seen");
  assert.equal(page.G.hasUnsaved(), false);

  up = false;                          // the server has stopped
  await settle(5400);
  assert.match(banner(), /Grimoire has closed/);
});
