"use strict";
/* Desktop Grimoire's first-time setup (#547) through its real script
   (public/setup.page.js) with the page-shim's stand-in DOM. Not a browser.
   The move question comes first, on a copy that can still take a file.
   Starting fresh: every step skipped sends nothing but the end of the setup;
   every step done saves each through its own home's route. Moving: no store
   step (an organization would stop the move), and the end marks the welcome
   tour seen (its first binder would stop the move too) before opening
   Settings -> Data -> Move in. Hosted mode and a finished setup leave at once. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, settle } = require("../test-lib/page-shim");

/* o: { desktop, pending, inUse, mpOk, hash, putFails } */
async function open(o) {
  o = Object.assign({ desktop: true, pending: true, inUse: false, mpOk: true }, o);
  const state = { feed: true, lan: false, folder: "", hasToken: false, email: "", org: null, doc: null };
  const page = loadPage("setup.page.js", {
    routes: (url, init, body) => {
      const method = (init && init.method) || "GET";
      if (url === "/api/auth/me") {
        return { user: { id: "u1", username: "owner", role: "admin", orgId: state.org ? "o1" : null }, desktop: o.desktop,
          setupPending: o.desktop ? o.pending : undefined };
      }
      if (url === "/api/collection" && method === "GET") return { rev: 1, savedAt: null, state: state.doc, owner: "u1" };
      if (url === "/api/collection" && method === "PUT") {
        if (o.putFails) return { __status: 500, error: "disk full" };
        state.doc = body.state;
        return { rev: 2, savedAt: "2026-12-09T00:00:00Z" };
      }
      if (url === "/api/admin/desktop/feed") { if (method === "POST") state.feed = body.on; return { on: state.feed }; }
      if (url === "/api/admin/desktop/phones") {
        if (method === "POST") state.lan = body.on;
        return { lan: state.lan, listening: state.lan, restartAt: null, rfUrl: state.lan ? "http://192.168.1.20:8787/rf/" : null };
      }
      if (url === "/api/integrations/manapool") { state.hasToken = true; state.email = body.email; return { ok: true }; }
      if (url === "/api/integrations") return { manapool: { paste: true, featureOn: true, hasToken: state.hasToken, legacyEmail: state.email } };
      if (url === "/api/manapool/status") return o.mpOk ? { ok: true } : { ok: false, error: "401 Unauthorized" };
      if (url === "/api/backup/settings") { state.folder = body.folder; return { folder: state.folder, schedule: "daily" }; }
      if (url === "/api/backup") return { folder: state.folder, schedule: "daily" };
      if (url === "/api/orgs" && method === "POST") { state.org = body.name; return { org: { id: "o1", name: body.name }, store: { id: "st1", name: "Store 1" } }; }
      if (url === "/api/orgs/mine") return { org: { id: "o1", name: state.org } };
      if (url === "/api/move/import") return { problem: null, inUse: o.inUse || !!state.org };
      if (url === "/api/desktop/setup") return { ok: true, setupPending: false };
      return {};
    }
  });
  page.sandbox.location.hash = o.hash || "";
  page.sandbox.location.replace = u => { page.sandbox.location.href = u; };
  page.state = state;
  page.sandbox.location.href = "/setup.html";
  await settle(20);
  return page;
}
const posts = page => page.net.filter(r => r.method === "POST").map(r => r.url);
const shown = page => ["move", "store", "feed", "manapool", "phones", "backup", "done"].find(s => !page.$("step_" + s).hidden);
async function press(page, id) { await page.$(id).onclick(); await settle(30); }

test("#547: moving from the website is asked first, on a fresh copy", async () => {
  const page = await open();
  assert.equal(shown(page), "move");
  assert.equal(page.$("setupSkip").hidden, true, "answered with its own two choices");
  assert.equal(page.$("setupNext").hidden, true);
});

test("#547: starting fresh, every step skipped saves nothing but the end of the setup, then the tour", async () => {
  const page = await open();
  await press(page, "moveNo");
  for (const s of ["store", "feed", "manapool", "phones", "backup"]) {
    assert.equal(shown(page), s);
    await press(page, "setupSkip");
  }
  assert.equal(shown(page), "done");
  const done = page.$("doneList").innerHTML;
  assert.match(done, /just you for now/);
  assert.match(done, /from Grimoire's data feed/);
  assert.match(done, /not connected/);
  assert.match(done, /this computer only/);
  assert.match(done, /nothing is backed up yet/);
  assert.match(page.$("doneStaff").innerHTML, /Organization/);
  assert.equal(page.$("setupNext").textContent, "Finish setup →");
  await press(page, "setupNext");
  assert.deepEqual(posts(page), ["/api/desktop/setup"]);
  assert.deepEqual(page.net.find(r => r.url === "/api/desktop/setup").body, { skipped: false });
  assert.equal(page.sandbox.location.href, "/tutorial.html");
});

test("#547: Skip setup ends it at once, marked skipped", async () => {
  const page = await open();
  await press(page, "setupSkipAll");
  assert.deepEqual(posts(page), ["/api/desktop/setup"]);
  assert.deepEqual(page.net[page.net.length - 1].body, { skipped: true });
  assert.equal(page.sandbox.location.href, "/tutorial.html");
});

test("#547: starting fresh, every step done saves each through its own route, and the last screen says so", async () => {
  const page = await open();
  await press(page, "moveNo");
  page.$("storeName").value = "Main Street Games";
  await press(page, "setupNext");
  assert.equal(shown(page), "feed");
  page.$("feedOn").checked = false;
  await press(page, "setupNext");
  page.$("mpEmail").value = "me@shop.test";
  page.$("mpToken").value = "tok-1";
  await press(page, "setupNext");
  assert.equal(page.$("mpToken").value, "", "the token isn't left on screen");
  assert.equal(shown(page), "phones");
  page.$("phonesOn").checked = true;
  await press(page, "setupNext");
  assert.equal(shown(page), "backup");
  page.$("bkFolder").value = "E:\\Grimoire backups";
  await press(page, "setupNext");
  assert.equal(shown(page), "done");
  assert.deepEqual(posts(page), ["/api/orgs", "/api/orgs/stores/st1/rename", "/api/admin/desktop/feed", "/api/integrations/manapool",
    "/api/admin/desktop/phones", "/api/backup/settings"]);
  const sent = url => page.net.find(r => r.url === url && r.method === "POST").body;
  assert.deepEqual(sent("/api/orgs/stores/st1/rename"), { name: "Main Street Games" });
  assert.deepEqual(sent("/api/admin/desktop/feed"), { on: false });
  assert.deepEqual(sent("/api/integrations/manapool"), { email: "me@shop.test", accessToken: "tok-1" });
  assert.deepEqual(sent("/api/admin/desktop/phones"), { on: true });
  assert.deepEqual(sent("/api/backup/settings"), { folder: "E:\\Grimoire backups" });
  const done = page.$("doneList").innerHTML;
  assert.match(done, /Main Street Games/);
  assert.match(done, /straight from Scryfall/);
  assert.match(done, /connected as me@shop\.test/);
  assert.match(done, /phones on this Wi-Fi can connect/);
  assert.match(done, /every day, to E:\\Grimoire backups/);
  assert.match(page.$("doneStaff").innerHTML, /Invite an employee/);
  // With a store made, Back can't reach the move question any more.
  await press(page, "setupBack");
  await press(page, "setupBack");
  await press(page, "setupBack");
  await press(page, "setupBack");
  await press(page, "setupBack");
  assert.equal(shown(page), "store");
  assert.equal(page.$("setupBack").hidden, true);
});

test("#547: moving: no store step, the tour marked seen, then Move in with nothing added", async () => {
  const page = await open();
  await press(page, "moveYes");
  assert.equal(shown(page), "feed", "the file brings the store: no store step");
  page.$("mpEmail").value = "me@shop.test";
  page.$("mpToken").value = "tok-1";
  await press(page, "setupSkip");
  await press(page, "setupNext");
  await press(page, "setupSkip");
  await press(page, "setupSkip");
  assert.equal(shown(page), "done");
  assert.match(page.$("doneList").innerHTML, /comes with your file/);
  assert.match(page.$("doneStaff").innerHTML, /Admin → Accounts/);
  assert.match(page.$("doneNext").textContent, /Move in/);
  assert.equal(page.$("setupNext").textContent, "Finish and move in →");
  await press(page, "setupNext");
  assert.ok(!posts(page).includes("/api/orgs"), "no organization: it would stop the move");
  // The tour is marked seen in the saved document, with nothing else in it, before the setup ends.
  const puts = page.net.filter(r => r.url === "/api/collection" && r.method === "PUT");
  assert.equal(puts.length, 1);
  const doc = puts[0].body.state;
  assert.equal(doc.settings.tutorialSeen, true);
  assert.deepEqual(doc.locations, [], "no first binder");
  assert.deepEqual(doc.cards, []);
  const order = page.net.map(r => r.method + " " + r.url);
  assert.ok(order.indexOf("PUT /api/collection") < order.indexOf("POST /api/desktop/setup"));
  assert.deepEqual(page.net.find(r => r.url === "/api/desktop/setup").body, { skipped: false });
  assert.equal(page.sandbox.location.href, "/settings.html#moveIn");
});

test("#547: moving, then Skip setup, still goes to Move in with the tour out of the way", async () => {
  const page = await open();
  await press(page, "moveYes");
  await press(page, "setupSkipAll");
  assert.equal(page.state.doc.settings.tutorialSeen, true);
  assert.deepEqual(page.net.find(r => r.url === "/api/desktop/setup").body, { skipped: true });
  assert.equal(page.sandbox.location.href, "/settings.html#moveIn");
});

test("#547: moving, a save that fails stays on the page and says so, setup not ended", async () => {
  const page = await open({ putFails: true });
  await press(page, "moveYes");
  await press(page, "setupSkipAll");
  assert.equal(page.sandbox.location.href, "/setup.html");
  assert.ok(!posts(page).includes("/api/desktop/setup"));
  assert.match(page.$("setupMsg").textContent, /Couldn't save that/);
  assert.equal(page.$("setupSkipAll").disabled, false, "it can be tried again");
});

test("#547: a reload mid-way keeps the answer (#step=...&moving=1)", async () => {
  const page = await open({ hash: "#step=phones&moving=1" });
  assert.equal(shown(page), "phones");
  await press(page, "setupBack");
  await press(page, "setupBack");
  await press(page, "setupBack");
  assert.equal(shown(page), "move", "back past feed comes to the question, not a store step");
});

test("#547: a token Mana Pool refuses is saved but holds the step, saying why", async () => {
  const page = await open({ mpOk: false });
  await press(page, "moveNo");
  await press(page, "setupSkip");
  await press(page, "setupSkip");
  page.$("mpEmail").value = "me@shop.test";
  page.$("mpToken").value = "wrong";
  await press(page, "setupNext");
  assert.equal(shown(page), "manapool");
  assert.match(page.$("setupMsg").textContent, /Mana Pool refused it: 401 Unauthorized/);
  await press(page, "setupSkip");
  assert.equal(shown(page), "phones", "skipping moves on with the token kept");
});

test("#547: a copy that can't take a moved file starts at the store and has no move question", async () => {
  const page = await open({ inUse: true });
  assert.equal(shown(page), "store");
  for (let i = 0; i < 5; i++) await press(page, "setupSkip");
  assert.equal(shown(page), "done");
});

test("#547: hosted mode, or a setup already finished, leaves for the Dashboard", async () => {
  for (const o of [{ desktop: false }, { pending: false }]) {
    const page = await open(o);
    assert.equal(page.sandbox.location.href, "/index.html");
    assert.deepEqual(posts(page), []);
  }
});
