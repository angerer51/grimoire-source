"use strict";
/* Where picked cards go (#397), the server's side: the one-time carry-over of
   pulls made before it into PICK, and the server's free-stock counts (Mana Pool
   listing, the kiosk) leaving picked copies out without counting them twice.
   Against a scratch dataDir, never the live one. */
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = n => require(path.join(__dirname, "..", "server", "lib", n));
const store = lib("store");
const carry = lib("pickHomeCarryOver");
const priceRules = lib("priceRules");
const kiosk = lib("kiosk");
const orgs = lib("orgs");
const auth = lib("auth");

const tmpDirs = [];
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} } });

const card = (id, locationId, quantity, extra) => Object.assign({ id, set: "tst", collector: "1", name: "Sol Ring", lang: "en", finish: "nonfoil", condition: "NM",
  locationId, quantity, listedQty: quantity, costQty: quantity, costTotal: quantity * 2, avgCost: 2, price: 5, scryfallId: "sf-1" }, extra);
const KEY = "tst|1|en|nonfoil|NM";
const ticket = (id, qty, extra) => Object.assign({ id, source: "manapool", orderId: "o-" + id, status: "open",
  lines: [{ kind: "card", set: "tst", collector: "1", lang: "en", finish: "nonfoil", condition: "NM", name: "Sol Ring", qty }] }, extra);
const doc = () => ({
  locations: [{ id: "a", name: "A-1", type: "Box", sellFrom: true }, { id: "b", name: "B-2", type: "Box", sellFrom: true }],
  cards: [card("c1", "a", 5), card("c2", "b", 1)],
  sealed: [],
  pickLists: [
    ticket("P1", 3, { rfPulls: [{ key: KEY, recordId: "c1", locationId: "a", name: "Sol Ring", qty: 2, by: "sam" },
      { key: KEY, recordId: "c2", locationId: "b", name: "Sol Ring", qty: 1, by: "sam" }] }),
    ticket("P2", 1)]
});
const total = s => s.cards.reduce((n, r) => n + r.quantity, 0);

test("carry-over: an open ticket's pulls move off their bins into PICK, cost and all, and the book doesn't change", () => {
  const s = doc();
  const out = carry.carryOverPulls(s);
  assert.deepEqual(out, { tickets: 1, copies: 3 });
  assert.equal(total(s), 6, "no book change");
  const pick = s.locations.find(l => l.container === "pick" && l.virtual);
  assert.equal(pick.id, "loc-pick", "the id the page uses");
  assert.equal(pick.name, "PICK");
  assert.equal(s.cards.find(r => r.id === "c1").quantity, 3);
  assert.equal(s.cards.find(r => r.id === "c1").listedQty, 3, "listed never above what's there");
  assert.equal(s.cards.find(r => r.id === "c1").costTotal, 6);
  assert.equal(s.cards.some(r => r.id === "c2"), false, "an emptied stack goes");
  const inPick = s.cards.filter(r => r.locationId === pick.id);
  assert.equal(inPick.length, 1, "both pulls join one stack");
  assert.deepEqual([inPick[0].quantity, inPick[0].pickedFor, inPick[0].pickedKey, inPick[0].costQty, inPick[0].costTotal], [3, "P1", KEY, 3, 6]);
  assert.ok(s.pickLists[0].rfPulls.every(h => h.toId === pick.id), "each pull knows where it went");
  assert.deepEqual(carry.carryOverPulls(s), { tickets: 0, copies: 0 }, "a second run changes nothing");
});

test("carry-over: lent copies stay, a pull of a stack that's gone stays on record, and finished tickets are left alone", () => {
  const s = doc();
  s.cards[0].loans = [{ id: "l1", qty: 4, to: "Pat" }];
  s.pickLists[0].rfPulls[1].recordId = "gone";
  s.pickLists.push(ticket("P3", 1, { status: "picked", rfPulls: [{ key: KEY, recordId: "c1", locationId: "a", qty: 1 }] }));
  const out = carry.carryOverPulls(s);
  assert.equal(out.copies, 1, "only the 1 not lent");
  assert.equal(s.cards.find(r => r.id === "c1").quantity, 4);
  assert.equal(s.pickLists[0].rfPulls[1].toId, undefined);
  assert.equal(s.pickLists[2].rfPulls[0].toId, undefined);
});

test("carry-over runs once per data directory, through every collection", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-397-"));
  tmpDirs.push(dir);
  store.init({ dataDir: dir });
  const sam = await auth.createUser({ username: "sam397", password: "correct-horse-1" });
  await store.writeCollection(sam.id, doc(), null);
  const first = await carry.carryOverOnce({});
  assert.equal(first.copies, 3);
  assert.equal(first.owners, 1);
  const s = (await store.readCollection(sam.id)).state;
  assert.equal(total(s), 6);
  assert.equal(s.cards.filter(r => r.pickedFor === "P1").reduce((n, r) => n + r.quantity, 0), 3);
  assert.equal(await carry.carryOverOnce({}), null, "marked done");
});

test("Mana Pool's free-to-list count: picked copies aren't free, and their line doesn't hold a bin's copies as well", () => {
  const s = doc();
  carry.carryOverPulls(s);
  // P1 wants 3, has 3 in PICK: nothing reserved for it. P2 wants 1 from a bin.
  const reserved = priceRules.manapoolReservations(s);
  assert.equal([...reserved.values()].reduce((n, q) => n + q, 0), 1);
  assert.equal(priceRules.availableQty(s.cards.find(r => r.pickedFor)), 0);
  assert.equal(priceRules.availableQty({ quantity: 2, putAway: true }), 0, "a cancel's cards wait for put-away");
});

test("the kiosk's free stock: the same", () => {
  const s = doc();
  carry.carryOverPulls(s);
  const free = kiosk.freeStock(s, []);
  assert.equal(free.get("c1"), 2, "A-1's 3, less P2's 1");
  assert.equal(kiosk.availableQty(s.cards.find(r => r.pickedFor)), 0);
  assert.ok(!free.get(s.cards.find(r => r.pickedFor).id), "PICK has none to sell");
});

test("where picked cards go and the Stage step are store settings a Manager sets", () => {
  assert.ok(orgs.STORE_DEFAULT_KEYS.includes("pickHome"));
  assert.ok(orgs.STORE_DEFAULT_KEYS.includes("stageOn"));
});

test("carry-over: a Manapool ticket's pulls lower the bin's listed count once, as a pick does; not when Manapool's number already has the sale", () => {
  const s = doc();
  carry.carryOverPulls(s);
  const c1 = s.cards.find(r => r.id === "c1");
  assert.equal(c1.quantity, 3);
  assert.equal(c1.listedQty, 3, "5 listed, 2 sold on Manapool and picked");
  const p = s.pickLists.find(x => x.id === "P1");
  assert.deepEqual(p.rfPulls.map(h => h.lowered || 0), [2, 1], "remembered for a Reverse");
  assert.equal(carry.carryOverPulls(s).copies, 0, "once");
  assert.equal(s.cards.find(r => r.id === "c1").listedQty, 3);
  const settled = doc();
  settled.pickLists[0].listedSettled = true;
  carry.carryOverPulls(settled);
  assert.equal(settled.cards.find(r => r.id === "c1").listedQty, 3, "only capped to what's left");
  assert.ok(settled.pickLists[0].rfPulls.every(h => !h.lowered));
  const manual = doc();
  manual.pickLists[0].source = "manual";
  manual.cards[0].listedQty = 1;
  carry.carryOverPulls(manual);
  assert.equal(manual.cards.find(r => r.id === "c1").listedQty, 1, "a manual order isn't on Manapool");
});
