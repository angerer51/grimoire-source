"use strict";
/* Generating a Manapool order's pick ticket marks the order Processing on
   Manapool (#570): integrations.js's request (PUT /seller/orders/{id}/fulfillment
   with status processing), and server/lib/orderShip.js pushProcessing reading
   the order fresh so only an unfulfilled one moves. Real store against a
   scratch dataDir (never the live one); fetch is a local fake, so nothing
   reaches Manapool. */
const { test, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = n => require(path.join(__dirname, "..", "server", "lib", n));
const store = lib("store");
const auth = lib("auth");
const integrations = lib("integrations");
const orderShip = lib("orderShip");
const mpActivity = lib("mpActivity");

// "order" (the single-order read) comes from config.json, as on every install.
const MP_CFG = { manapool: { enabled: true, baseUrl: "https://mp.test/api/v1/", paths: { order: "seller/orders/{id}" } } };
const tmpDirs = [];
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
});
integrations.init(MP_CFG, { log: () => {} });

const OID = n => "f4b3b9c5-250e-4c3a-815d-6e41577f28e" + n;
const CREDS = who => ({ email: who + "@example.com", accessToken: "token-" + who });

/* The fake Manapool: `live` is each order's status there; a GET reads it, a
   PUT sets it unless `putAnswer` says otherwise. Every request is kept. */
let sent = [], live = {}, putAnswer = null, getAnswer = null;
beforeEach(() => {
  sent = []; live = {}; putAnswer = null; getAnswer = null;
  globalThis.fetch = async (url, init) => {
    const req = { url: String(url), method: init.method || "GET", headers: init.headers, body: init.body ? JSON.parse(init.body) : null };
    sent.push(req);
    const id = /seller\/orders\/([^/]+)/.exec(req.url)[1];
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (req.method === "GET") {
      if (getAnswer) return reply(getAnswer.status, getAnswer.body);
      return reply(200, { order: { id, label: "L-" + id.slice(-1), latest_fulfillment_status: live[id] == null ? null : live[id] } });
    }
    if (putAnswer) return reply(putAnswer.status, putAnswer.body);
    live[id] = req.body.status;
    return reply(200, { fulfillment: { status: req.body.status } });
  };
});
const puts = () => sent.filter(r => r.method === "PUT");

async function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-orderproc-test-"));
  tmpDirs.push(dir);
  store.init({ dataDir: dir });
  const mk = n => auth.createUser({ username: n, password: "correct-horse-1" });
  const [alice, owen, sam] = [await mk("alice"), await mk("owen"), await mk("sam")];
  await store.writeStoreList({ stores: [{ id: "s1", orgId: "org1", name: "One", archived: false }] });
  const db = await store.readUsers();
  const set = (u, f) => Object.assign(db.users.find(x => x.id === u.id), f);
  set(owen, { orgId: "org1", orgRole: "owner", storeIds: [] });
  set(sam, { orgId: "org1", orgRole: "staff", storeIds: ["s1"] });
  await store.writeUsers(db);
  const users = (await store.readUsers()).users;
  const u = x => users.find(y => y.id === x.id);
  await store.writePrefs(alice.id, { manapool: CREDS("alice") });
  await store.writePrefs(sam.id, { manapool: CREDS("sam") });
  await store.writeOrders(alice.id, { orders: [
    { id: OID(1), status: "unfulfilled" }, { id: OID(2), status: "unfulfilled" }, { id: OID(6), status: "replaced" }] });
  await store.writeOrders(sam.id, { orders: [{ id: OID(3), status: "unfulfilled" }] });
  return { alice: u(alice), owen: u(owen), sam: u(sam) };
}
const cached = async (user, id) => (await store.readOrders(user.id)).orders.find(o => o.id === id);

test("manapoolMarkProcessing: one PUT, status processing and nothing else; 409 is released, not an error", async () => {
  const out = await integrations.manapoolMarkProcessing(CREDS("ann"), OID(1));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "PUT");
  assert.equal(sent[0].url, "https://mp.test/api/v1/seller/orders/" + OID(1) + "/fulfillment");
  assert.deepEqual(sent[0].body, { status: "processing" }, "no tracking fields");
  assert.equal(out.ok, true);
  assert.equal(out.released, false);
  putAnswer = { status: 409, body: { error: "order_released", message: "This order was refunded, replaced, or cancelled" } };
  const rel = await integrations.manapoolMarkProcessing(CREDS("ann"), OID(1));
  assert.equal(rel.ok, true);
  assert.equal(rel.released, true);
  putAnswer = { status: 400, body: { status: 400, message: "Invalid request" } };
  const e = await integrations.manapoolMarkProcessing(CREDS("ann"), OID(1)).then(() => null, x => x);
  assert.ok(e, "any other refusal throws");
  assert.equal(integrations.mpShipFailure(e), "Manapool refused it: Invalid request");
});

test("orderIsUnfulfilled: null, blank and unfulfilled only", () => {
  for (const s of [null, undefined, "", "unfulfilled", " Unfulfilled "]) assert.equal(integrations.orderIsUnfulfilled(s), true, String(s));
  for (const s of ["processing", "shipped", "delivered", "refunded", "replaced", "cancelled", "error"]) {
    assert.equal(integrations.orderIsUnfulfilled(s), false, s);
  }
  assert.equal(integrations.normalizeOrder({ id: "x", latest_fulfillment_status: null }).status, "unfulfilled",
    "Manapool's null reads as unfulfilled");
});

test("the activity row says processing, not shipped", () => {
  assert.equal(mpActivity.actionKey("orderFulfillment", "PUT", "processing"), "orderFulfillment:PUT:processing");
  assert.equal(mpActivity.actionText("orderFulfillment:PUT:processing"), "Marked an order processing");
  assert.equal(mpActivity.actionKey("orderFulfillment", "PUT"), "orderFulfillment:PUT");
  assert.equal(mpActivity.actionKey("orderFulfillment", "PUT", "nonsense"), "orderFulfillment:PUT");
});

test("pushProcessing: an unfulfilled order is read fresh, then marked processing; its cache says so", async () => {
  const { alice } = await seed();
  const rec = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(1) });
  assert.equal(rec.ok, true);
  assert.equal(rec.skipped, undefined);
  assert.equal(rec.status, "processing");
  assert.deepEqual(sent.map(r => r.method), ["GET", "PUT"]);
  assert.deepEqual(puts()[0].body, { status: "processing" });
  assert.equal(puts()[0].headers["X-ManaPool-Email"], "alice@example.com");
  const o = await cached(alice, OID(1));
  assert.equal(o.status, "processing");
  assert.equal(o.grimoire.manapoolProcessingAt, rec.at);
  assert.ok(integrations.ordersToRecheck([o], []).has(OID(1)), "a later Fetch orders still re-checks it");
});

test("pushProcessing: never moves an order backwards, even when the cache is stale", async () => {
  const { alice } = await seed();
  for (const s of ["processing", "shipped", "delivered", "refunded", "replaced", "error"]) {
    sent = [];
    live[OID(2)] = s;
    await store.updateOrders(alice.id, doc => { doc.orders.find(o => o.id === OID(2)).status = "unfulfilled"; });   // stale
    const rec = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(2) });
    assert.equal(rec.ok, true, s);
    assert.equal(rec.skipped, s, s);
    assert.equal(puts().length, 0, s + ": nothing written");
    assert.equal((await cached(alice, OID(2))).status, s, s + ": the cache catches up with Manapool");
  }
});

test("pushProcessing: an order the caches have as replaced isn't even asked about", async () => {
  const { alice } = await seed();
  const rec = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(6) });
  assert.equal(rec.ok, true);
  assert.equal(rec.skipped, "replaced");
  assert.equal(sent.length, 0);
});

test("pushProcessing: released between the read and the write (409) is left alone, not a failure", async () => {
  const { alice } = await seed();
  putAnswer = { status: 409, body: { error: "order_released", message: "released" } };
  const rec = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(1) });
  assert.equal(rec.ok, true);
  assert.equal(rec.skipped, "released");
  assert.equal((await cached(alice, OID(1))).status, "unfulfilled", "the next Fetch orders brings Manapool's word");
});

test("pushProcessing: a refusal or no answer is recorded in plain words, the cache untouched; a retry that works records ok", async () => {
  const { alice } = await seed();
  putAnswer = { status: 500, body: { status: 500, message: "Internal server error" } };
  const rec = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(1) });
  assert.equal(rec.ok, false);
  assert.match(rec.error, /Manapool had a problem \(error 500\)/);
  assert.doesNotMatch(rec.error, /https?:|token-/);
  assert.equal((await cached(alice, OID(1))).status, "unfulfilled");
  getAnswer = { status: 401, body: { status: 401, message: "Unauthorized" } };
  const noRead = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(1) });
  assert.equal(noRead.ok, false);
  assert.match(noRead.error, /Settings → Integrations/);
  putAnswer = null; getAnswer = null; sent = [];
  const again = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(1) });
  assert.equal(again.ok, true);
  assert.equal(puts().length, 1);
  assert.equal((await cached(alice, OID(1))).status, "processing");
});

test("pushProcessing: a store's order goes through the teammate whose cache holds it; an unknown one says Fetch orders", async () => {
  const { owen, sam, alice } = await seed();
  const rec = await orderShip.pushProcessing({ user: owen, docOwner: "store:s1", orderId: OID(3) });
  assert.equal(rec.ok, true);
  assert.equal(puts()[0].headers["X-ManaPool-Email"], "sam@example.com");
  assert.equal((await cached(sam, OID(3))).status, "processing");
  sent = [];
  const nf = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(3) });
  assert.equal(nf.ok, false);
  assert.match(nf.error, /Fetch orders/);
  assert.equal(sent.length, 0);
});

test("processing, then Mark shipped: the ship push still goes out", async () => {
  const { alice } = await seed();
  await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(1) });
  const ship = await orderShip.pushShipped({ user: alice, docOwner: alice.id, orderId: OID(1), tracking: null });
  assert.equal(ship.ok, true);
  assert.deepEqual(puts().map(r => r.body.status), ["processing", "shipped"]);
  assert.equal((await cached(alice, OID(1))).status, "shipped");
});

test("pushProcessing: Manapool turned off on the server sends nothing", async () => {
  const { alice } = await seed();
  integrations.init({ manapool: { enabled: false } }, { log: () => {} });
  try {
    const rec = await orderShip.pushProcessing({ user: alice, docOwner: alice.id, orderId: OID(1) });
    assert.equal(rec.ok, false);
    assert.equal(sent.length, 0);
  } finally {
    integrations.init(MP_CFG, { log: () => {} });
  }
});
