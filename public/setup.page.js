"use strict";
/* Desktop Grimoire's first-time setup (#547). The owner lands here after
   creating the first account and writing down the recovery code; any desk
   page sends them back while it's unfinished (UI.boot). Each step is
   skippable and saves through the route its own home in Settings or Admin
   uses, so there is no second copy of any of it:
     move      asked first, on a fresh copy only: moving from the website?
     store     starting fresh only: POST /api/orgs + rename its first store
               (Organization page). An organization stops a move for good.
     feed      POST /api/admin/desktop/feed (Admin -> System)
     manapool  POST /api/integrations/manapool (Settings -> Integrations)
     phones    POST /api/admin/desktop/phones (Admin -> System); restarts
     backup    POST /api/backup/settings (Settings -> Backup)
   None of these adds a record to the account, so none of them stops a move
   (move.commit keeps the connections made here). Finish or "Skip setup"
   ends it for good, for every browser and every administrator (POST
   /api/desktop/setup), then the welcome tour runs; or, when moving, the
   tour is marked seen (its first binder would stop the move) and Settings
   -> Data -> Move in opens instead. The step and the answer are kept in the
   address (#step=...&moving=1) so a reload, or the restart the phones
   switch needs, comes back to them. Never shown in hosted mode, nor
   once finished: the server only reports it pending to a desktop copy's
   administrator. */
(function () {
  const $ = id => document.getElementById(id);
  const ALL = ["move", "store", "feed", "manapool", "phones", "backup", "done"];
  let steps = ALL.slice();
  let cur = 0;
  let busy = false;
  let moving = false;   // "Yes, I'm moving from the website"
  // What each step's home says now: { org, feed, mp, phones, backup, move }.
  const st = {};

  const say = (msg, cls) => UI.setStatus("setupMsg", msg || "", cls || "");
  const stepId = () => steps[cur];

  function renderDots() {
    $("setupDots").innerHTML = steps.map((s, i) => '<span class="tut-dot' + (i === cur ? " on" : "") + '"></span>').join("");
  }

  /* The move question only where the copy can still take a file: one
     account, no store, nothing added yet (the same test Settings -> Data
     uses). Moving, there's no store step: the file brings the store. */
  function fitSteps() {
    const keep = stepId();
    const canMove = !!(st.move && !st.move.inUse && !st.move.problem);
    if (!canMove) moving = false;
    steps = ALL.filter(s => (s !== "move" || canMove) && (s !== "store" || !moving));
    const i = steps.indexOf(keep);
    if (i >= 0) cur = i;
  }

  function drawStore() {
    const name = st.org && st.org.name;
    $("storeNameWrap").hidden = !!name;
    $("storeHave").hidden = !name;
    $("storeHave").textContent = name ? "Your store is " + name + ". Rename it, or add more stores, on the Organization page." : "";
  }
  function drawFeed() { $("feedOn").checked = !(st.feed && st.feed.on === false); }
  function drawManapool() {
    const mp = st.mp || {};
    const have = !!mp.hasToken;
    $("mpHave").hidden = !have;
    $("mpHave").textContent = have ? "Connected as " + (mp.legacyEmail || "your Mana Pool account") + ". Paste a new token only to change it." : "";
    if (!$("mpEmail").value) $("mpEmail").value = mp.legacyEmail || "";
  }
  function drawPhones() {
    const p = st.phones || {};
    $("phonesOn").checked = !!p.lan;
    const where = $("phonesWhere");
    if (p.lan && p.listening && p.rfUrl) {
      where.innerHTML = "On a phone on the same Wi-Fi, open <code>" + G.esc(p.rfUrl) + "</code>, or scan the QR code under <b>Admin → System</b>.";
      where.hidden = false;
    } else where.hidden = true;
  }
  function drawBackup() { if (!$("bkFolder").value) $("bkFolder").value = (st.backup && st.backup.folder) || ""; }

  function drawDone() {
    const line = (what, text, where) => "<li><b>" + what + "</b>: " + text + (where ? ' <span class="muted">(' + where + ")</span>" : "") + "</li>";
    const mp = st.mp || {}, p = st.phones || {}, bk = st.backup || {};
    const orgName = st.org && st.org.name;
    $("doneList").innerHTML = [
      line("Store", moving ? "comes with your file" : orgName ? G.esc(orgName) : "just you for now", "Organization"),
      line("Card data and prices", st.feed && st.feed.on === false ? "straight from Scryfall" : "from Grimoire's data feed, once a day", "Admin → System"),
      line("Mana Pool", mp.hasToken ? "connected as " + G.esc(mp.legacyEmail || "your account") : "not connected", "Settings → Integrations"),
      line("Phones", p.lan ? "phones on this Wi-Fi can connect" : "this computer only", "Admin → System"),
      line("Backups", bk.folder ? "every day, to " + G.esc(bk.folder) : "off, so nothing is backed up yet", "Settings → Backup")
    ].join("");
    $("doneNext").textContent = moving ? "Next, Move in: choose the file you downloaded from the website."
      : "Next, a two-minute tour of how Grimoire works.";
    $("doneStaff").innerHTML = moving
      ? "<b>Staff logins</b>: your file brings everyone who works in your store, with their roles. After the move, give " +
        "each of them a password under <b>Admin → Accounts</b> (<b>Set a new password</b>)."
      : orgName
      ? "<b>Staff logins</b>: give each person who works with you their own login under <b>Organization → Invite an employee</b>. " +
        "Their role (Staff, Manager or Owner) decides what they can do."
      : "<b>Staff logins</b>: when someone else will work in Grimoire, name your store under <b>Organization</b>, then invite " +
        "each person there with their own login and role (Staff, Manager or Owner).";
  }

  const DRAW = { store: drawStore, feed: drawFeed, manapool: drawManapool, phones: drawPhones, backup: drawBackup, done: drawDone };

  function show(i) {
    cur = Math.max(0, Math.min(steps.length - 1, i));
    const id = stepId();
    for (const s of ALL) $("step_" + s).hidden = s !== id;
    if (DRAW[id]) DRAW[id]();
    renderDots();
    say("");
    const done = id === "done";
    $("setupBack").hidden = cur === 0;
    $("setupSkip").hidden = done || id === "move";
    // The move step answers with its own two choices, nothing else.
    $("setupNext").hidden = id === "move";
    $("setupNext").textContent = done ? (moving ? "Finish and move in →" : "Finish setup →") : "Save and continue →";
    $("setupNext").className = done ? "gold" : "primary";
    $("setupNext").disabled = false;
    try { history.replaceState(null, "", location.pathname + "#step=" + id + (moving ? "&moving=1" : "")); } catch (e) { /* the step just isn't kept */ }
  }

  /* ------------------------------ saving a step ------------------------------ */
  async function saveStore() {
    const name = $("storeName").value.trim();
    if (!name || (st.org && st.org.name)) return true;
    say("Setting up your store…", "work");
    const made = await G.api("/api/orgs", { method: "POST", body: { name } });
    // The organization's first store is "Store 1": it takes the same name.
    if (made && made.store && made.store.id) {
      await G.api("/api/orgs/stores/" + encodeURIComponent(made.store.id) + "/rename", { method: "POST", body: { name } });
    }
    st.org = { name };
    // A copy with a store can't take a moved-in file any more.
    st.move = await G.api("/api/move/import").catch(() => null);
    fitSteps();
    return true;
  }

  async function saveFeed() {
    const on = $("feedOn").checked;
    if (st.feed && st.feed.on === on) return true;
    st.feed = await G.api("/api/admin/desktop/feed", { method: "POST", body: { on } });
    return true;
  }

  async function saveManapool() {
    const email = $("mpEmail").value.trim(), accessToken = $("mpToken").value.trim();
    if (!accessToken && (!email || (st.mp && st.mp.hasToken && email === st.mp.legacyEmail))) return true;
    say("Saving and checking with Mana Pool…", "work");
    await G.api("/api/integrations/manapool", { method: "POST", body: { email, accessToken } });
    $("mpToken").value = "";
    st.mp = ((await G.api("/api/integrations").catch(() => null)) || {}).manapool || st.mp;
    drawManapool();
    // Saved either way; a refusal stays on the step so a wrong token is caught now.
    const s = await G.api("/api/manapool/status").catch(e => ({ ok: false, error: e.message }));
    if (!s || !s.ok) {
      say("Saved, but Mana Pool refused it: " + ((s && s.error) || "unknown") + ". Check the token and save again, or skip this step " +
        "and fix it later in Settings → Integrations.", "err");
      return false;
    }
    return true;
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  /* The phones switch takes effect through a restart (10 seconds' notice,
     then a few seconds down). Wait for Grimoire to come back listening the
     new way; the session survives the restart. */
  async function waitForRestart() {
    const until = Date.now() + 90 * 1000;
    while (Date.now() < until) {
      await sleep(2000);
      let p = null;
      try { p = await G.api("/api/admin/desktop/phones"); } catch (e) { continue; }   // down mid-restart
      if (p && !p.restartAt && !!p.listening === !!p.lan) { st.phones = p; return true; }
    }
    return false;
  }
  async function savePhones() {
    const on = $("phonesOn").checked;
    if (st.phones && !!st.phones.lan === on && !st.phones.restartAt) return true;
    st.phones = await G.api("/api/admin/desktop/phones", { method: "POST", body: { on } });
    if (!st.phones.restartAt) return true;
    say(on ? "Grimoire is restarting so phones can connect. This takes a few seconds…" : "Grimoire is restarting for this computer only. This takes a few seconds…", "work");
    if (!(await waitForRestart())) {
      say("Grimoire hasn't come back yet. Wait a moment, then press Save and continue again.", "err");
      return false;
    }
    drawPhones();
    // On: stay a moment so the phones' address can be read; the next press moves on.
    if (on && st.phones.rfUrl) { say("Done. Phones can connect now.", "ok"); return false; }
    return true;
  }

  async function saveBackup() {
    const folder = $("bkFolder").value.trim();
    if (!folder || (st.backup && st.backup.folder === folder)) return true;
    say("Checking the folder…", "work");
    st.backup = await G.api("/api/backup/settings", { method: "POST", body: { folder } });
    return true;
  }

  const SAVE = { store: saveStore, feed: saveFeed, manapool: saveManapool, phones: savePhones, backup: saveBackup };

  function setBusy(on) {
    busy = on;
    for (const id of ["setupNext", "setupSkip", "setupBack", "setupSkipAll", "moveYes", "moveNo"]) $(id).disabled = on;
  }

  async function next() {
    if (busy) return;
    const id = stepId();
    if (id === "done") { if (moving) finishMoving(false); else finish(false, "/tutorial.html"); return; }
    setBusy(true);
    let go = false;
    try { go = SAVE[id] ? await SAVE[id]() : true; }
    catch (e) { say(e.message || String(e), "err"); }
    setBusy(false);
    if (go) show(steps.indexOf(id) + 1);
  }

  /* Ends the setup for good (skipped: the rest of it was skipped), then goes
     on. prep runs first; a failure in either stays here and says so. */
  async function finish(skipped, to, prep) {
    if (busy) return;
    setBusy(true);
    try {
      if (prep) await prep();
      await G.api("/api/desktop/setup", { method: "POST", body: { skipped } });
    } catch (e) {
      say("Couldn't save that (" + (e.message || "connection problem") + "). Check that Grimoire is running and try again.", "err");
      setBusy(false);
      return;
    }
    location.href = to;
  }

  /* Moving: the welcome tour is marked seen first, the way its own Skip
     does but without its first binder. Otherwise the desk page would open
     the tour (UI.boot, #331), and the binder its Skip makes stops the move
     ("already has records"). The moved file brings its own settings. */
  async function markTourSeen() {
    await G.load();
    if (!G.me) throw new Error("signed out");
    if (!G.state.settings.tutorialSeen) {
      G.state.settings.tutorialSeen = true;
      G.persistSettings();
    }
    if (!(await G.saveAll(10000))) throw new Error(G.saveState().error || "still saving");
  }
  const finishMoving = skipped => finish(skipped, "/settings.html#moveIn", markTourSeen);

  function answerMove(yes) {
    if (busy) return;
    moving = yes;
    fitSteps();
    show(steps.indexOf("move") + 1);
  }

  (async function boot() {
    let me;
    try { me = await G.api("/api/auth/me"); }
    catch (e) { say("Could not load your account: " + (e.message || e), "err"); return; }
    if (!me || !me.user) { location.href = "/login.html?next=%2Fsetup.html"; return; }
    // Hosted, not the administrator, or finished already: nothing to set up.
    if (!me.desktop || me.setupPending !== true) { location.replace("/index.html"); return; }

    const get = url => G.api(url).catch(() => null);
    const [org, feed, ints, phones, backup, move] = await Promise.all([
      me.user.orgId ? get("/api/orgs/mine") : null,
      get("/api/admin/desktop/feed"), get("/api/integrations"), get("/api/admin/desktop/phones"),
      get("/api/backup"), get("/api/move/import")
    ]);
    st.org = org && org.org ? { name: org.org.name } : null;
    st.feed = feed;
    st.mp = ints && ints.manapool;
    st.phones = phones;
    st.backup = backup;
    st.move = move;

    $("setupNext").onclick = next;
    $("setupSkip").onclick = () => { if (!busy) show(cur + 1); };
    $("setupBack").onclick = () => { if (!busy) show(cur - 1); };
    $("setupSkipAll").onclick = () => { if (moving) finishMoving(true); else finish(true, "/tutorial.html"); };
    $("moveYes").onclick = () => answerMove(true);
    $("moveNo").onclick = () => answerMove(false);

    moving = /(?:^#|&)moving=1(?:&|$)/.test(location.hash || "");
    fitSteps();
    const m = /(?:^#|&)step=([a-z]+)/.exec(location.hash || "");
    const at = m ? steps.indexOf(m[1]) : -1;
    show(at >= 0 ? at : 0);
  })();
})();
