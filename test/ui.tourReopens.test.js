"use strict";
/* #331: a brand-new account that left the welcome tour before choosing goes
   back to it on the next page load; finishing or skipping (tutorialSeen), an
   account with cards, or an organization member is left alone. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, settle } = require("../test-lib/page-shim");

async function open(settings, cards, orgId) {
  const page = loadPage(null, {
    realUI: true,
    routes: async url => {
      if (url === "/api/meta") return { version: "test", restart: null };
      if (url === "/api/auth/me") return { user: { id: "u1", username: "u", orgId: orgId || null }, personalPrefs: null };
      if (url === "/api/collection") return { rev: 1, savedAt: null, state: { cards: cards || [], settings } };
      return {};
    }
  });
  let went = null;
  page.sandbox.location.pathname = "/index.html";
  page.sandbox.location.replace = u => { went = u; };
  await page.boot();
  await settle(5);
  return went;
}

test("#331: an unfinished tour on an empty new account reopens at the tour", async () => {
  assert.equal(await open({}), "/tutorial.html");
});

test("#331: a finished or skipped tour, existing cards, or an organization are not sent back", async () => {
  assert.equal(await open({ tutorialSeen: true }), null);
  assert.equal(await open({}, [{ id: "c1", name: "X", set: "s", collector: "1", qty: 1 }]), null);
  assert.equal(await open({}, [], "o1"), null);
});

/* #547: desktop Grimoire's owner who left the first-time setup unfinished goes
   back to it first (the setup hands off to the tour); finished, it's never
   reported pending, and hosted mode never reports it at all. */
async function openSetup(me) {
  const page = loadPage(null, {
    realUI: true,
    routes: async url => {
      if (url === "/api/meta") return { version: "test", restart: null };
      if (url === "/api/auth/me") return Object.assign({ user: { id: "u1", username: "u", role: "admin" }, personalPrefs: null }, me);
      if (url === "/api/collection") return { rev: 1, savedAt: null, state: { cards: [], settings: { tutorialSeen: true } } };
      return {};
    }
  });
  let went = null;
  page.sandbox.location.pathname = "/index.html";
  page.sandbox.location.replace = u => { went = u; };
  await page.boot();
  await settle(5);
  return went;
}

test("#547: an unfinished first-time setup reopens first, desktop only", async () => {
  assert.equal(await openSetup({ desktop: true, setupPending: true }), "/setup.html");
  assert.equal(await openSetup({ desktop: true, setupPending: false }), null);
  assert.equal(await openSetup({ desktop: false, setupPending: true }), null, "never in hosted mode");
});

/* #547 rework: the setup's "moving from the website" path marks the tour seen
   and opens Settings -> Data -> Move in. That landing must stay there: the
   tour would send the owner off, and its Skip adds a binder that stops the move.
   Without the mark, it is sent to the tour (what the fix is for). */
async function landOnSettings(settings) {
  const page = loadPage(null, {
    realUI: true,
    routes: async url => {
      if (url === "/api/meta") return { version: "test", restart: null };
      if (url === "/api/auth/me") return { user: { id: "u1", username: "u", role: "admin" }, desktop: true, setupPending: false, personalPrefs: null };
      if (url === "/api/collection") return { rev: 2, savedAt: null, state: { cards: [], locations: [], settings } };
      return {};
    }
  });
  let went = null;
  page.sandbox.location.pathname = "/settings.html";
  page.sandbox.location.hash = "#moveIn";
  page.sandbox.location.replace = u => { went = u; };
  await page.boot();
  await settle(5);
  return went;
}

test("#547: the move path lands on Settings -> Move in, not the tour", async () => {
  assert.equal(await landOnSettings({ tutorialSeen: true }), null);
  assert.equal(await landOnSettings({}), "/tutorial.html", "unmarked, the tour would take over");
});
