"use strict";
/* Mana Pool activity + disconnect and erase (#515): server/lib/mpActivity.js
   with integrations.js and mpAuth.js against a scratch dataDir (never the
   live one) and a fake Mana Pool in fetch.
   - every request that reaches the fake with someone's access is one call in
     that account's list, with the right action, trigger and result;
   - a source scan fails when a new call path goes around mpJson() or
     tokenRequest() (the two places that record);
   - repeats fold, the list stays bounded, nothing secret is written;
   - disconnect and erase leaves no token in prefs.json. */
const { test, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const lib = n => require(path.join(ROOT, "server", "lib", n));
const store = lib("store");
const mpAuth = lib("mpAuth");
const integrations = lib("integrations");
const mpActivity = lib("mpActivity");

const dirs = [];
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
});

const CFG = { baseUrl: "https://grimoire.test", manapool: { enabled: true, baseUrl: "https://mp.test/api/v1/",
  paths: JSON.parse(fs.readFileSync(path.join(ROOT, "config.example.json"), "utf8")).manapool.paths,
  oauth: { authBase: "https://auth.mp.test" } } };
integrations.init(CFG, { log: () => {} });

let sent, n, onApi;
beforeEach(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-mpactivity-test-"));
  dirs.push(dir);
  store.init({ dataDir: dir });
  sent = []; n = 0;
  onApi = () => ({ status: 200, body: { inventory: [], orders: [], skipped: [] } });
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    sent.push({ url: u, method: init.method || "GET", body: init.body });
    let a;
    if (u.host === "auth.mp.test" && u.pathname === "/oauth2/token") {
      n++;
      a = { status: 200, body: { access_token: "at-" + n, refresh_token: "rt-" + n, expires_in: 3600,
        scope: "offline_access inventory:read inventory:write orders:read orders:write buyer_orders:read" } };
    } else if (u.host === "auth.mp.test") a = { status: 200, body: {} };
    else a = onApi(u, init);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
  };
  mpAuth.init(CFG, { log: () => {}, fetch: (...a) => globalThis.fetch(...a) });
  await mpAuth.saveApp({ clientId: "grimoire-client", clientSecret: "s3cret" });
});

async function connect(userId) {
  const url = new URL(await mpAuth.startUrl(userId));
  return mpAuth.finish(userId, new URLSearchParams({ state: url.searchParams.get("state"), code: "code-1" }));
}
const page = p => ({ headers: { host: "grimoire.test", referer: "https://grimoire.test" + p } });
const calls = () => mpActivity.list("u1", "sam");

test("every call made with an account's access is one call in its list: action, trigger, result", async () => {
  await mpActivity.runAs(mpActivity.fromRequest(page("/settings.html"), { username: "sam" }), () => connect("u1"));
  const creds = await mpAuth.credsFor("u1");
  await mpActivity.runAs(mpActivity.fromRequest(page("/lists.html"), { username: "sam" }), async () => {
    await integrations.manapoolOrders(creds, {});
    await integrations.manapoolOrder(creds, "ord-1");
  });
  await mpActivity.runAs(mpActivity.fromRequest(page("/listings.html"), { username: "kim" }), () =>
    integrations.manapoolListBulk(creds, [
      { card: { scryfallId: "s1", condition: "NM", finish: "nonfoil", lang: "en" }, quantity: 1, price: 1 },
      { card: { scryfallId: "s2", condition: "NM", finish: "nonfoil", lang: "en" }, quantity: 2, price: 3 }]).catch(() => {}));
  await mpActivity.asJob("Price changes", () => integrations.manapoolInventory(creds, {}));
  onApi = () => ({ status: 404, body: { error: "not found" } });
  await mpActivity.runAs(mpActivity.fromRequest(page("/receive.html"), { username: "sam" }), () =>
    integrations.manapoolMarkReceived(creds, "so-9").catch(() => {}));
  await integrations.manapoolBuyerOrders(creds, {}).catch(() => {});   // no trigger set
  await mpActivity.flushAll();

  const rows = await calls();
  const mpCalls = sent.filter(r => r.url.host === "mp.test" || r.url.host === "auth.mp.test");
  assert.equal(rows.reduce((s, r) => s + r.count, 0), mpCalls.length, "every outbound call is in the list");
  const find = a => rows.find(r => r.action === a);
  assert.equal(find("Connected your account").trigger, "You, on Settings");
  assert.equal(find("Read your orders").trigger, "You, on Order Fulfillment");
  assert.equal(find("Read an order").result, "ok");
  const changed = rows.find(r => /^Changed \d+ listings?$/.test(r.action));
  assert.ok(changed, "a listing push says how many: " + rows.map(r => r.action).join(" / "));
  assert.equal(changed.trigger, "kim, on Listings", "a teammate using this connection is named");
  assert.equal(find("Read your listings").trigger, "Scheduled job: Price changes");
  assert.deepEqual([find("Marked a purchase received").result, find("Marked a purchase received").trigger], ["404", "You, on Receive"]);
  assert.equal(find("Read your purchases").trigger, "Grimoire, in the background");

  const raw = fs.readFileSync(path.join(store.dir(), "users", "u1", "mp-activity.json"), "utf8");
  assert.doesNotMatch(raw, /at-\d|rt-\d|s3cret|code-1|ord-1|so-9|scryfall|not found/, "no token, id or body at rest");
});

test("a renewal and a 401 retry: the renewal is its own row, the API call counts once", async () => {
  await connect("u1");
  let first = true;
  onApi = () => first ? (first = false, { status: 401, body: {} }) : { status: 200, body: { orders: [] } };
  await integrations.manapoolOrders(await mpAuth.credsFor("u1"), {});
  await mpActivity.flushAll();
  const rows = await calls();
  assert.equal(rows.find(r => r.action === "Read your orders").count, 1);
  assert.equal(rows.find(r => r.action === "Read your orders").result, "ok");
  assert.equal(rows.find(r => r.action === "Renewed the connection").count, 1);
});

test("the old pasted token (desktop mode) records under its own account too", async () => {
  await store.writePrefs("u2", { manapool: { email: "me@x.test", accessToken: "pasted-tok" } });
  // Before the grace week can start (the app saved), the pasted token works.
  const creds = mpAuth.credsFromPrefs("u2", { manapool: { email: "me@x.test", accessToken: "pasted-tok" } });
  await integrations.manapoolOrders(creds, {});
  await mpActivity.flushAll();
  const rows = await mpActivity.list("u2", "me");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "Read your orders");
});

test("an ordinary answer (not listed, already shipped) is a neutral word, not an error", async () => {
  await connect("u1");
  const creds = await mpAuth.credsFor("u1");
  onApi = (u, init) => /\/fulfillment$/.test(u.pathname) ? { status: 409, body: { message: "already released" } }
    : { status: 404, body: { message: "not found" } };
  const adj = await integrations.manapoolAdjustListings(creds, [{ card: { scryfallId: "s1", condition: "NM", finish: "nonfoil", lang: "en" }, delta: -1 }]);
  assert.equal(adj[0].ok, true, "the caller treats it as not listed");
  const shipped = await integrations.manapoolMarkShipped(creds, "ord-1", { carrier: "USPS", number: "" });
  assert.equal(shipped.alreadyDone, true, "the caller treats it as done");
  onApi = () => ({ status: 500, body: {} });
  await integrations.manapoolAdjustListings(creds, [{ card: { scryfallId: "s2", condition: "NM", finish: "nonfoil", lang: "en" }, delta: -1 }]);
  await mpActivity.flushAll();
  const rows = await calls();
  const byResult = r => rows.find(x => x.result === r);
  assert.deepEqual([byResult("404").action, byResult("404").quiet], ["Checked a listing", "Not listed"]);
  assert.deepEqual([byResult("409").action, byResult("409").quiet], ["Marked an order shipped", "Already done"]);
  assert.equal(byResult("500").quiet, "", "a real failure stays a failure");
  assert.equal(mpActivity.quietWord("orderReports:GET", "410"), "Nothing reported");
  for (const k of Object.keys(mpActivity.QUIET)) assert.ok(mpActivity.ACTIONS[k], k + " has words");
});

test("repeats fold into one row; a gap starts a new one; the list stays bounded", () => {
  const H = 3600000, t0 = Date.parse("2026-12-01T09:00:00Z");
  const ev = (at, a, extra) => Object.assign({ at, a: a || "inventory:GET", r: "ok", items: 0, kind: "job", who: "", page: "", job: "Sync" }, extra);
  let rows = mpActivity.fold([], [ev(t0), ev(t0 + 0.5 * H), ev(t0 + H), ev(t0 + 1.5 * H, "orders:GET"), ev(t0 + 1.9 * H)], t0 + 2 * H);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].n, rows[0].at, rows[0].last], [4, t0, t0 + 1.9 * H]);
  rows = mpActivity.fold(rows, [ev(t0 + 2.5 * H)], t0 + 3 * H);
  assert.equal(rows.length, 3, "past the window: a new row");
  rows = mpActivity.fold(rows, [ev(t0 + 3 * H, "inventory:GET", { r: "500" })], t0 + 3 * H);
  assert.equal(rows.length, 4, "a different result is its own row");
  rows = mpActivity.fold(rows, [], t0 + 91 * 24 * H);
  assert.equal(rows.length, 0, "older than 90 days: gone");
  const many = [];
  for (let i = 0; i < mpActivity.MAX_ROWS + 300; i++) many.push(ev(t0 + i * 3 * H));
  rows = mpActivity.fold([], many, t0 + (mpActivity.MAX_ROWS + 300) * 3 * H);
  assert.ok(rows.length <= mpActivity.MAX_ROWS, "5,000 rows at most");
});

test("every Mana Pool path Grimoire can call has plain words (or is a public feed)", () => {
  const src = fs.readFileSync(path.join(ROOT, "server", "lib", "integrations.js"), "utf8");
  const defaults = /const MP_DEFAULT_PATHS = \{([\s\S]*?)\};/.exec(src)[1];
  const keys = new Set([...Object.keys(CFG.manapool.paths), ...[...defaults.matchAll(/(\w+):/g)].map(m => m[1])]);
  const used = [...src.matchAll(/mpUrl\("(\w+)"/g)].map(m => m[1]);
  for (const k of used) keys.add(k);
  for (const k of keys) {
    if (mpActivity.PUBLIC_PATHS.has(k)) continue;
    assert.ok(Object.keys(mpActivity.ACTIONS).some(a => a.startsWith(k + ":")), 'no words for Mana Pool path "' + k + '" in mpActivity ACTIONS');
  }
});

/* The bypass check: the two recording functions are the only places a
   request with someone's Mana Pool access can be sent from. */
test("no Mana Pool call path goes around the activity log", () => {
  const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");
  const fnBody = (src, name) => {
    const i = src.indexOf("async function " + name + "(");
    assert.ok(i >= 0, name + " exists");
    let depth = 0, j = src.indexOf("{", i);
    for (let k = j; k < src.length; k++) {
      if (src[k] === "{") depth++;
      else if (src[k] === "}" && --depth === 0) return src.slice(i, k + 1);
    }
    return "";
  };
  const integ = strip(fs.readFileSync(path.join(ROOT, "server", "lib", "integrations.js"), "utf8"));
  const mpJsonSrc = fnBody(integ, "mpJson");
  assert.match(mpJsonSrc, /mpActivity\.record\(/, "mpJson records");
  // Mana Pool API URLs are only ever sent through mpJson (public price feeds excepted).
  for (const m of integ.matchAll(/(\w+)\(\s*(?:\w+,\s*)?mpUrl\("(\w+)"/g)) {
    if (m[1] === "mpJson") continue;
    assert.ok(m[1] === "jsonRequest" && mpActivity.PUBLIC_PATHS.has(m[2]),
      "a Mana Pool URL (" + m[2] + ") is sent by " + m[1] + "() instead of mpJson()");
  }
  for (const m of integ.matchAll(/mpUrl\(/g)) {
    const before = integ.slice(Math.max(0, m.index - 40), m.index);
    assert.ok(/(mpJson\(\s*\w+,\s*|jsonRequest\(\s*)$/.test(before) || /function\s+$/.test(before),
      "mpUrl() result used somewhere other than mpJson(): ..." + before + "mpUrl(");
  }
  // Mana Pool's sign-in headers are only built for mpJson.
  const headerUses = [...integ.matchAll(/mpHeaders\(/g)].length;
  const inMpJson = [...mpJsonSrc.matchAll(/mpHeaders\(/g)].length;
  assert.equal(headerUses, inMpJson + 1, "mpHeaders() is called only from mpJson()");

  const auth = strip(fs.readFileSync(path.join(ROOT, "server", "lib", "mpAuth.js"), "utf8"));
  assert.match(fnBody(auth, "tokenRequest"), /mpActivity\.record\(/, "tokenRequest records");
  const fetches = [...auth.matchAll(/fetchImpl\(/g)].length;
  assert.equal(fetches, [...fnBody(auth, "tokenCall").matchAll(/fetchImpl\(/g)].length, "fetchImpl() only in tokenCall()");
  assert.equal([...auth.matchAll(/tokenCall\(/g)].length, 2, "tokenCall() only from tokenRequest()");
  for (const m of auth.matchAll(/tokenRequest\(([^)]*\)[^;]*);/g)) {
    if (/^url, form/.test(m[1])) continue;
    assert.match(m[0], /"auth:\w+"\)/, "a sign-in server call names its action: " + m[0]);
  }

  // No other server file talks to Mana Pool's API or sign-in server itself.
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f); else if (f.endsWith(".js")) files.push(f);
  } };
  walk(path.join(ROOT, "server"));
  const own = new Set(["integrations.js", "mpAuth.js", "mpActivity.js", "desktop.js"]);   // desktop.js only names the host
  for (const f of files) {
    if (own.has(path.basename(f))) continue;
    const s = strip(fs.readFileSync(f, "utf8"));
    assert.doesNotMatch(s, /api\.manapool\.com|auth\.manapool\.com|manapool\(\)\.baseUrl|X-ManaPool-Access-Token|manapoolAuth\.accessToken/,
      path.relative(ROOT, f) + " reaches Mana Pool directly; go through integrations.js");
  }
});

test("disconnect and erase: revokes, and prefs.json keeps no token of any kind", async () => {
  await connect("u1");
  await integrations.manapoolOrders(await mpAuth.credsFor("u1"), {});
  const out = await mpAuth.disconnect("u1");
  assert.equal(out.revoked, true);
  assert.equal(out.pasted, false);
  const raw = fs.readFileSync(path.join(store.dir(), "users", "u1", "prefs.json"), "utf8");
  assert.doesNotMatch(raw, /manapool|gcm1:|at-\d|rt-\d/i, "no token left: " + raw);
  await mpActivity.flushAll();
  assert.ok((await calls()).some(r => r.action === "Disconnected your account"), "the disconnect itself is in the list");

  // A pasted token (desktop mode, or the old grace-week one): erased the same way, and said so.
  await store.writePrefs("u3", { manapool: { email: "me@x.test", accessToken: "pasted-tok" }, theme: "dark" });
  const out3 = await mpAuth.disconnect("u3");
  assert.equal(out3.pasted, true);
  const raw3 = fs.readFileSync(path.join(store.dir(), "users", "u3", "prefs.json"), "utf8");
  assert.doesNotMatch(raw3, /manapool|gcm1:|pasted-tok|me@x\.test/i);
  assert.match(raw3, /dark/, "other settings stay");

  // A connection Mana Pool already ended: the marker goes too.
  await store.writePrefs("u4", { manapoolAuth: { dead: { at: "2026-12-01T00:00:00Z", reason: "refused" }, scopes: ["orders:read"] } });
  await mpAuth.disconnect("u4");
  assert.doesNotMatch(fs.readFileSync(path.join(store.dir(), "users", "u4", "prefs.json"), "utf8"), /manapool/i);
});
