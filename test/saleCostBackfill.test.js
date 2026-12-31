"use strict";
/* The one-time fix of past sales whose copies left with no cost (#604,
   server/lib/saleCostBackfill.js): only what the activity log proves, never a
   cost made up, and a second run changes nothing. Against a scratch dataDir. */
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = n => require(path.join(__dirname, "..", "server", "lib", n));
const store = lib("store");
const audit = lib("audit");
const auth = lib("auth");
const fix = lib("saleCostBackfill");

const tmpDirs = [];
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} } });

const line = (collector, qty, cogs, extra) => Object.assign({ kind: "card", name: "Card " + collector, set: "a25", collector, finish: "nonfoil",
  lang: "en", condition: "NM", qty, unitPrice: 5, pickedResult: { pulls: [{ locationId: "loc1", qty }], shortfall: 0, value: 0, cogs } }, extra);
const sale = (id, lines, cogs, extra) => Object.assign({ id, source: "manapool", orderId: "o-" + id, status: "shipped",
  pickedAt: "2026-12-01T12:00:00.000Z", revenue: 10, cogs, lines }, extra);
let n = 0;
const take = (note, collector, qty, cost, extra) => Object.assign({ id: "a" + (++n), ts: "2026-12-01T12:00:00.000Z", action: "pick",
  name: "Card " + collector, set: "a25", collector, lang: "en", finish: "nonfoil", condition: "NM", qty: -qty, note, cost }, extra);

async function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-salecost-test-"));
  tmpDirs.push(dir);
  store.init({ dataDir: dir });
  audit.init({});
  const alice = await auth.createUser({ username: "alice", password: "correct-horse-1" });
  await store.writeCollection(alice.id, { cards: [], locations: [], pickLists: [
    sale("PICK-1", [line("1", 2, 0)], 0),                                   // no cost: proved by the log
    sale("PICK-2", [line("1", 2, 0)], 0),                                   // a $0 typed on purpose
    sale("PICK-3", [line("1", 1, 3), line("2", 2, 0)], 3),                  // one line costed, one not
    sale("PICK-4", [line("1", 2, 0)], 0),                                   // the log only has one of its two copies
    sale("PICK-5", [line("1", 1, 0)], 0),                                   // the log's cost isn't the ticket's
    sale("PICK-6", [line("1", 1, null, { pickedResult: { pulls: [{ qty: 1 }], cogs: null, cogsUnknown: 1 } })], null, { cogsUnknown: 1 }),   // booked since #604
    sale("PICK-7", [line("1", 2, 0)], 0, { status: "picked" }),             // picked, then a chase
    sale("PICK-8", [{ kind: "sealed", name: "Play Booster Box", qty: 1, pickedResult: { pulls: [{ qty: 1 }], cogs: 0 } }], 0),
    sale("PICK-9", [line("1", 3, 4)], 4),                                   // part-costed pull: the log has only a number
    sale("PICK-10", [line("1", 1, 0)], 0, { status: "open", cogs: undefined })]
  });
  await audit.append(alice.id, [
    take("Shipped PICK-1", "1", 2, null),
    take("Picked for PICK-1 — Moved 2 of 2", "1", 2, null, { action: "move", qty: 2 }),   // the move into PICK isn't a take
    take("Chase pick - not actually there, corrected on the spot", "1", 1, null, { action: "chase-pick" }),
    take("Shipped PICK-2", "1", 2, 0),
    take("Picked for PICK-3", "1", 1, -3),
    take("Picked for PICK-3", "2", 2, null),
    take("Shipped PICK-4", "1", 1, null),
    take("Shipped PICK-5", "1", 1, -2),
    take("Shipped PICK-6", "1", 1, null),
    take("Picked for PICK-7", "1", 1, null),
    take("Chase of a short on PICK-7: taken from another bin", "1", 1, null, { action: "chase-pick" }),
    { id: "s1", ts: "2026-12-01T12:00:00.000Z", action: "sealed-edit", name: "Play Booster Box", qty: -1, note: "Picked for PICK-8", cost: null },
    take("Shipped PICK-9", "1", 3, -4)
  ]);
  return alice;
}
const lists = async key => (await store.readCollection(key)).state.pickLists;
const byId = (arr, id) => arr.find(p => p.id === id);

test("fix: a past sale the log shows left with no cost reads none; everything the log can't prove is left alone", async () => {
  const alice = await seed();
  const before = await lists(alice.id);
  const out = await fix.backfillSaleCostsOnce();
  assert.deepEqual({ owners: out.owners, tickets: out.tickets, copies: out.copies, skipped: out.skipped }, { owners: 1, tickets: 4, copies: 7, skipped: 0 });
  const a = await lists(alice.id);
  const p1 = byId(a, "PICK-1");
  assert.equal(p1.cogs, null);
  assert.equal(p1.cogsUnknown, 2);
  assert.equal(p1.lines[0].pickedResult.cogs, null);
  assert.equal(p1.lines[0].pickedResult.cogsUnknown, 2);
  assert.equal(p1.revenue, 10, "revenue untouched");

  const p3 = byId(a, "PICK-3");
  assert.equal(p3.cogs, 3, "the known part stays");
  assert.equal(p3.cogsUnknown, 2);
  assert.equal(p3.lines[0].pickedResult.cogs, 3);
  assert.equal(p3.lines[0].pickedResult.cogsUnknown, undefined);
  assert.equal(p3.lines[1].pickedResult.cogs, null);

  const p7 = byId(a, "PICK-7");
  assert.equal(p7.cogs, null, "the chased copy counts too");
  assert.equal(p7.cogsUnknown, 2);
  const p8 = byId(a, "PICK-8");
  assert.equal(p8.cogs, null, "sealed, by name");
  assert.equal(p8.lines[0].pickedResult.cogs, null);

  for (const id of ["PICK-2", "PICK-4", "PICK-5", "PICK-6", "PICK-9", "PICK-10"]) {
    assert.deepEqual(byId(a, id), byId(before, id), id + " is left as it was");
  }
  assert.equal(byId(a, "PICK-2").cogs, 0, "a typed $0 stays a real $0");

  assert.ok((await store.readMigrations())[fix.MARKER], "marked done");
  assert.equal(await fix.backfillSaleCostsOnce(), null, "once per data directory");
  const again = await fix.backfillSaleCosts();
  assert.equal(again.tickets, 0, "a second run changes nothing");
  assert.deepEqual(await lists(alice.id), a);
});

test("fix: a collection that can't be read waits for a later boot", async () => {
  const alice = await seed();
  const orig = store.readCollection;
  store.readCollection = async key => { if (key === alice.id) throw new Error("disk"); return orig(key); };
  try {
    const first = await fix.backfillSaleCostsOnce();
    assert.equal(first.skipped, 1);
    assert.equal((await store.readMigrations())[fix.MARKER], undefined, "not done: tries again next boot");
  } finally { store.readCollection = orig; }
  const second = await fix.backfillSaleCostsOnce();
  assert.equal(second.tickets, 4);
  assert.ok((await store.readMigrations())[fix.MARKER]);
});

test("takeTicket: only a copy leaving in a sale counts", () => {
  assert.equal(fix.takeTicket({ action: "pick", qty: -1, note: "Picked for PICK-1" }), "PICK-1");
  assert.equal(fix.takeTicket({ action: "pick", qty: -1, note: "Shipped PICK-1" }), "PICK-1");
  assert.equal(fix.takeTicket({ action: "chase-pick", qty: -1, note: "Chase of a short on PICK-1: found in the bin, put back on the book and taken off" }), "PICK-1");
  assert.equal(fix.takeTicket({ action: "chase-pick", qty: 1, note: "Chase of a short on PICK-1: found in the bin" }), null, "copies coming onto the book");
  assert.equal(fix.takeTicket({ action: "move", qty: -1, note: "Picked for PICK-1" }), null);
  assert.equal(fix.takeTicket({ action: "pick", qty: -1, note: "Picked for PICK-1 in Warehouse Mode" }), "PICK-1 in Warehouse Mode", "no such ticket, so it matches nothing");
});
