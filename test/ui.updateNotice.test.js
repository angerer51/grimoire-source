"use strict";
/* public/js/ui.js - desktop Grimoire updates itself on open, never mid-work
   (#594, owner's "force updates on open"). An open is a new desk window (empty
   sessionStorage: reopening the window from the tray, where the server keeps
   running) or a new server start (a new boot id); a page change in the same
   window isn't. On open with a newer version: the "Updating Grimoire" screen
   and the install, for every role. Otherwise, or when it can't run: the bar,
   saying why. The real ui.js and core.js run through the page shim; "GitHub"
   is faked by the route's answer. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, settle } = require("../test-lib/page-shim");

const NEW = "2099.01.01-01";
const BOOT = "aaaa0000aaaa0000";
const notice = over => Object.assign({
  on: true, boot: BOOT, checked: true, current: "2026.12.23-02", available: true, needed: false,
  latest: { version: NEW, page: "https://github.com/angerer51/grimoire-source/releases/tag/" + NEW, setup: true },
  canInstall: true, install: null, local: true
}, over || {});
const downloading = over => notice(Object.assign({ install: { phase: "downloading", got: 1048576, total: 4 * 1048576, error: null } }, over || {}));

function memStorage(map) {
  const m = map || {};
  return { getItem: k => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: k => { delete m[k]; }, map: m };
}

/* One desk page load in a window. o.session: that window's sessionStorage (a
   new window gets a fresh one). o.answers: the first notices
   /api/desktop/update gives (then srv.now). o.install(srv): the forced
   install's answer ({ __status, error } to refuse); default: it starts. */
async function open(o) {
  const srv = { now: null, posts: 0, adminPosts: 0 };
  const first = (o.answers || [notice()]).slice();
  srv.now = first[first.length - 1];
  const page = loadPage(null, {
    realUI: true,
    routes: async (url, init) => {
      const method = (init && init.method) || "GET";
      if (url === "/api/meta") return { version: "test", desktop: o.desktop !== false };
      if (url === "/api/auth/me") {
        return { user: { id: "u1", username: "u", role: o.role || "admin", createdAt: "2999-01-01T00:00:00Z" }, desktop: o.desktop !== false, personalPrefs: null };
      }
      if (url === "/api/collection" && method === "GET") return { rev: 1, savedAt: null, state: { settings: { tutorialSeen: true } } };
      if (url === "/api/cards/status") return { ready: true };
      if (url === "/api/desktop/update" && method === "GET") { srv.gets = (srv.gets || 0) + 1; return first.length > 1 ? first.shift() : srv.now; }
      if (url === "/api/desktop/update/install" && method === "POST") {
        srv.posts++;
        const a = o.install ? o.install(srv) : null;
        if (a) return a;
        srv.now = downloading();
        return srv.now;
      }
      if (url === "/api/admin/desktop/updates/install" && method === "POST") { srv.adminPosts++; srv.now = downloading(); return { ok: true }; }
      return {};
    }
  });
  page.sandbox.localStorage = memStorage();
  page.sandbox.sessionStorage = o.session || memStorage();
  page.$("updWindow").hidden = true;     // the shim's elements exist before they're made
  page.$("updBar").hidden = true;
  await page.boot();
  await settle(o.wait || 50);
  return { page, srv, screen: () => !page.$("updWindow").hidden, bar: () => !page.$("updBar").hidden, text: () => page.$("updBarText").textContent };
}

test("opening with a newer version out: it updates itself, as soon as the start's check answers", async () => {
  // The check made at start hasn't answered yet: the page waits for it.
  const w = await open({ answers: [notice({ checked: false, available: false, latest: null }), notice()], wait: 1300 });
  assert.ok(w.srv.gets >= 2, "asked again until the check answered");
  assert.equal(w.screen(), true, "the Updating Grimoire screen");
  assert.equal(w.srv.posts, 1, "the install started at once, with nothing to press");
  assert.equal(w.page.$("updWinTitle").textContent, "Updating Grimoire");
  assert.match(w.page.$("updWinVersions").innerHTML, new RegExp("to version <b>" + NEW + "</b>…<br>You have 2026\\.12\\.23-02\\."));
  assert.equal(w.page.$("updWinStep").textContent, "Downloading: 1.0 of 4.0 MB…");
  assert.match(w.page.$("updWinText").textContent, /nothing to press/);
  assert.equal(w.page.$("updWindow")["attr:data-must-finish"], "", "no Esc, no way out");
  assert.equal(w.page.$("updBarTitle").textContent, "UPDATING");
  assert.equal(w.page.$("updBarGo").hidden, true, "no Update button while it's on its way");
  const post = w.page.net.find(r => r.url === "/api/desktop/update/install");
  assert.deepEqual(post.body, {}, "nothing from the page: the server installs only its verified latest release");
});

test("every role: a staff login's open updates it too, no administrator needed", async () => {
  const w = await open({ role: "user" });
  assert.equal(w.screen(), true);
  assert.equal(w.srv.posts, 1);
  assert.equal(w.srv.adminPosts, 0);
});

test("never mid-work: a page change in the same window is not an open; the bar instead", async () => {
  const session = memStorage();
  const first = await open({ session, install: () => ({ __status: 409, error: "There's no newer version to update to." }) });
  assert.equal(first.srv.posts, 1);
  assert.equal(session.map["grimoire.updateOpenedOn"], BOOT);

  for (const role of ["admin", "user"]) {
    const next = await open({ session, role });
    assert.equal(next.srv.posts, 0, role + ": no update on a page change");
    assert.equal(next.screen(), false);
    assert.equal(next.bar(), true, "the bar, with no close");
    assert.equal(next.page.$("updBarTitle").textContent, "UPDATE AVAILABLE");
    assert.match(next.text(), /Version 2099\.01\.01-01 is out\. You have 2026\.12\.23-02\./);
    if (role === "admin") {
      assert.equal(next.page.$("updBarGo").hidden, false, "administrators can update now");
      assert.match(next.text(), /updates itself the next time it opens, or now/);
    } else {
      assert.equal(next.page.$("updBarGo").hidden, true);
      assert.match(next.text(), /Grimoire updates itself the next time it opens\.$/);
    }
  }
});

test("reopening the window from the tray (same server, same start) is an open", async () => {
  const monday = memStorage();
  const a = await open({ session: monday, install: () => ({ __status: 503, error: "x" }) });
  assert.equal(a.srv.posts, 1);
  assert.equal((await open({ session: monday })).srv.posts, 0, "a page change: no");
  // The window closed with X (the server stays in the tray), then opened again: a fresh window.
  const tuesday = await open({ session: memStorage(), answers: [notice({ boot: BOOT })] });
  assert.equal(tuesday.srv.posts, 1, "same boot id, new window: it updates");
  assert.equal(tuesday.screen(), true);
});

test("a window reloading after a restart (phones switch, restore, crash) is not an open: the bar only", async () => {
  const session = memStorage({ "grimoire.updateOpenedOn": BOOT });
  assert.equal((await open({ session })).srv.posts, 0);
  const restarted = await open({ session, answers: [notice({ boot: "bbbb1111bbbb1111" })] });
  assert.equal(restarted.srv.posts, 0, "it was open and in use: never mid-work");
  assert.equal(restarted.screen(), false);
  assert.equal(restarted.bar(), true);
  assert.match(restarted.text(), /Grimoire updates itself the next time it opens, or now\./);
  assert.equal(session.map["grimoire.updateOpenedOn"], "bbbb1111bbbb1111", "this start is remembered for the window");
  // A fresh window on the PC after that restart is an open again.
  assert.equal((await open({ answers: [notice({ boot: "bbbb1111bbbb1111" })] })).srv.posts, 1);
});

test("another device on the shop's Wi-Fi (a laptop, a tablet): never an update, the bar only", async () => {
  for (const role of ["admin", "user"]) {
    const w = await open({ role, answers: [notice({ local: false })] });
    assert.equal(w.srv.posts, 0, role + ": a fresh tab on another device doesn't stop Grimoire for the PC");
    assert.equal(w.screen(), false);
    assert.equal(w.bar(), true);
    assert.match(w.text(), /Grimoire updates itself the next time it opens on the computer it runs on/);
    assert.equal(w.page.$("updBarGo").hidden, role !== "admin", "an administrator can still choose Update now (with its confirm)");
  }
  // A failed try, seen from another device.
  const failed = await open({ role: "user", answers: [notice({ local: false, install: { phase: "failed", got: 0, total: 0, error: "couldn't reach GitHub (no internet connection?)" } })] });
  assert.match(failed.text(), /It tries again the next time Grimoire opens on the computer it runs on\./);
});

test("when it can't run, it opens as usual and the bar says why", async () => {
  const handBuilt = await open({ answers: [notice({ canInstall: false })] });
  assert.equal(handBuilt.srv.posts, 0);
  assert.equal(handBuilt.screen(), false);
  assert.match(handBuilt.text(), /wasn't installed with the Windows setup, so it can't update itself\. Get the new version from its release page\./);
  assert.equal(handBuilt.page.$("updBarPage").hidden, false);
  assert.equal(handBuilt.page.$("updBarPage").href, notice().latest.page);
  const staff = await open({ role: "user", answers: [notice({ canInstall: false })] });
  assert.match(staff.text(), /Ask an administrator to get the new version\./);
  assert.equal(staff.page.$("updBarPage").hidden, true);

  const noSetup = await open({ answers: [notice({ latest: Object.assign({}, notice().latest, { setup: false }) })] });
  assert.equal(noSetup.srv.posts, 0);
  assert.match(noSetup.text(), /Windows setup isn't on the release yet\. Grimoire tries again the next time it opens\./);
});

test("an update that fails (no network, a bad download, the setup closed): carry on with the reason, retry on the next open", async () => {
  const session = memStorage();
  const w = await open({ session });
  assert.equal(w.screen(), true);
  w.srv.now = notice({ install: { phase: "failed", got: 0, total: 0, error: "couldn't reach GitHub (no internet connection?)" } });
  await settle(1200);
  assert.equal(w.screen(), false, "the page carries on");
  assert.ok(w.page.ui.toasts.some(t => /Grimoire couldn't update itself: couldn't reach GitHub \(no internet connection\?\)\. It carries on as it is and tries again the next time it opens\./.test(t)));
  assert.match(w.text(), /The last update didn't go through: couldn't reach GitHub \(no internet connection\?\)\. It tries again the next time Grimoire opens\./);

  const closed = await open({ session, answers: [notice({ install: { phase: "closed", got: 0, total: 0, error: null } })] });
  assert.equal(closed.srv.posts, 0, "not on a page change");
  assert.match(closed.text(), /its setup closed before it finished/);
  const again = await open({ answers: [notice({ install: { phase: "closed", got: 0, total: 0, error: null } })] });
  assert.equal(again.srv.posts, 1, "the next open tries again");
});

test("two windows opening at once: one install, the second follows it", async () => {
  const second = await open({ install: srv => { srv.now = downloading(); return { __status: 409, error: "The update is already on its way." }; } });
  assert.equal(second.srv.posts, 1);
  assert.equal(second.screen(), true, "follows the first window's update");
  assert.equal(second.page.$("updWinStep").textContent, "Downloading: 1.0 of 4.0 MB…");
  // A window opening while it's already on its way doesn't ask again.
  const third = await open({ answers: [downloading()] });
  assert.equal(third.srv.posts, 0);
  assert.equal(third.screen(), true);
  // Refused for any other reason: carry on.
  const refused = await open({ install: () => ({ __status: 409, error: "There's no newer version to update to." }) });
  assert.equal(refused.screen(), false);
  assert.ok(refused.page.ui.toasts.some(t => /no newer version to update to/.test(t)));
});

test("Update now from the bar (an administrator, mid-work): the confirm, the install, then the screen", async () => {
  const session = memStorage({ "grimoire.updateOpenedOn": BOOT });
  const w = await open({ session });
  assert.equal(w.screen(), false);
  const go = w.page.$("updBarGo").fire("click");
  await settle(10);
  const box = w.page.$("confirmModal").querySelector(".modal").innerHTML;
  assert.match(box, /Update to version 2099\.01\.01-01\?/);
  assert.match(box, /opens again on the new version/);
  await w.page.$("confirmOkBtn").fire("click");
  await go;
  await settle(50);
  assert.equal(w.srv.adminPosts, 1);
  assert.equal(w.srv.posts, 0);
  assert.equal(w.screen(), true);
  assert.equal(w.page.$("updBarTitle").textContent, "UPDATING");
});

test("Update needed with nothing released yet: the red bar only", async () => {
  const w = await open({ answers: [notice({ needed: true, available: false, latest: null })] });
  assert.equal(w.srv.posts, 0);
  assert.equal(w.screen(), false);
  assert.equal(w.page.$("updBarTitle").textContent, "UPDATE NEEDED");
  assert.match(w.text(), /No newer version is out yet/);
  assert.equal(w.page.$("updBar").classList.contains("bad"), true);
  // Needed and released: it updates on open; mid-work the bar is red.
  const mid = await open({ session: memStorage({ "grimoire.updateOpenedOn": BOOT }), answers: [notice({ needed: true })] });
  assert.match(mid.text(), /Card data and prices are frozen until Grimoire is updated to version 2099\.01\.01-01\./);
  assert.equal(mid.page.$("updBar").classList.contains("bad"), true);
});

test("updates switched off, or nothing newer: nothing shows and nothing installs", async () => {
  const off = await open({ answers: [{ on: false, boot: "x", checked: true }] });
  assert.equal(off.srv.posts, 0);
  assert.equal(off.screen(), false);
  assert.equal(off.bar(), false);
  const current = await open({ answers: [notice({ available: false, latest: null })] });
  assert.equal(current.srv.posts, 0);
  assert.equal(current.bar(), false);
});

test("the hosted site never asks", async () => {
  const w = await open({ desktop: false });
  assert.equal(w.srv.gets || 0, 0);
  assert.equal(w.srv.posts, 0);
  assert.equal(w.bar(), false);
});
