"use strict";
/* #538: the rule builder's new conditions (Can be your commander, Can
   partner / Background, Format legality, Number of identity / card colors),
   whole-rule presets, and Copy / Paste rule. The conditions are matched by
   public/js/priceRuleEngine.js, which the browser (core.js) and the
   server's nightly price schedule (server/lib/priceRules.js) both run, so
   each case is checked on both paths. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const RuleEngine = require(path.join(__dirname, "..", "public", "js", "priceRuleEngine"));
const priceRules = require(path.join(__dirname, "..", "server", "lib", "priceRules"));
const { freshCore, freshCoreSandbox } = require("../test-lib/core-shim");

// A legality code in LEGAL_FORMATS order: standard pioneer modern premodern
// legacy vintage pauper commander paupercommander oathbreaker.
const code = over => RuleEngine.LEGAL_FORMATS.map(f => (over && over[f]) || "n").join("");

const CARDS = {
  atraxa: { name: "Atraxa, Praetors' Voice", typeLine: "Legendary Creature — Phyrexian Angel Horror",
    oracle: "Flying, vigilance, deathtouch, lifelink", keywords: ["Flying", "Vigilance", "Deathtouch", "Lifelink"],
    colors: ["W", "U", "B", "G"], colorIdentity: ["W", "U", "B", "G"], legal: code({ legacy: "l", vintage: "l", commander: "l" }) },
  teferi: { name: "Teferi, Temporal Archmage", typeLine: "Legendary Planeswalker — Teferi",
    oracle: "+1: Look at the top two cards...\nTeferi, Temporal Archmage can be your commander.", keywords: [],
    colors: ["U"], colorIdentity: ["U"], legal: code({ commander: "l" }) },
  bears: { name: "Grizzly Bears", typeLine: "Creature — Bear", oracle: "", keywords: [],
    colors: ["G"], colorIdentity: ["G"], legal: code({ pauper: "l", commander: "l", legacy: "l", vintage: "l" }) },
  sol: { name: "Sol Ring", typeLine: "Artifact", oracle: "{T}: Add {C}{C}.", keywords: [], colors: [], colorIdentity: [],
    legal: code({ vintage: "r", commander: "l" }) },
  legendLand: { name: "Urza's Saga", typeLine: "Enchantment Land — Urza's Saga", oracle: "", keywords: [],
    colors: [], colorIdentity: [], legal: code() },
  legendArtifact: { name: "The One Ring", typeLine: "Legendary Artifact", oracle: "Indestructible", keywords: ["Indestructible"],
    colors: [], colorIdentity: [], legal: code({ commander: "l" }) },
  thrasios: { name: "Thrasios, Triton Hero", typeLine: "Legendary Creature — Merfolk Wizard", oracle: "Partner",
    keywords: ["Partner"], colors: ["G", "U"], colorIdentity: ["G", "U"], legal: code({ commander: "l" }) },
  background: { name: "Candlekeep Sage", typeLine: "Legendary Enchantment — Background", oracle: "Commander creatures you own have ...",
    keywords: [], colors: ["U"], colorIdentity: ["U"], legal: code({ commander: "l" }) },
  dfc: { name: "Esika, God of the Tree // The Prismatic Bridge", typeLine: "Legendary Creature — God // Legendary Enchantment",
    oracle: "", keywords: [], colors: ["G"], colorIdentity: ["W", "U", "B", "R", "G"], legal: code({ commander: "l" }) },
  backFaceOnly: { name: "Front // Back", typeLine: "Sorcery // Legendary Creature — Spirit", oracle: "", keywords: [],
    colors: [], colorIdentity: [], legal: code() },
  banned: { name: "Dockside Extortionist", typeLine: "Creature — Goblin Pirate", oracle: "", keywords: [], colors: ["R"],
    colorIdentity: ["R"], legal: code({ commander: "b", legacy: "l", vintage: "l" }) },
  unknown: { name: "Old Stack", typeLine: "Creature — Bear", oracle: "", keywords: [], colors: ["G"], colorIdentity: ["G"] }
};
const one = (field, op, value) => ({ combinator: "ALL", not: false, groups: [],
  conditions: [{ id: "c1", on: true, field, op, value: value == null ? "" : value }] });

// The browser's matcher (core.js, a fresh sandbox) and the server's (priceRules).
const G = freshCore();
const browser = (card, box) => G.matchesCriteria(card, box);
const server = (card, box) => priceRules.matchesPriceRule(card, { criteria: box }, () => "");
function both(card, box) {
  const b = browser(card, box), s = server(card, box);
  assert.equal(b, s, "browser and server must agree for " + card.name);
  return b;
}

test("Can be your commander: legendary creatures and 'can be your commander' cards only (browser and server)", () => {
  const rule = one("commander", "isTrue");
  assert.equal(both(CARDS.atraxa, rule), true, "a legendary creature");
  assert.equal(both(CARDS.teferi, rule), true, "a planeswalker that says it can be your commander");
  assert.equal(both(CARDS.dfc, rule), true, "a legendary creature on the front face");
  assert.equal(both(CARDS.bears, rule), false, "a non-legendary creature");
  assert.equal(both(CARDS.legendArtifact, rule), false, "a legendary non-creature without the text");
  assert.equal(both(CARDS.backFaceOnly, rule), false, "a legendary creature only on the back face");
  assert.equal(both(CARDS.atraxa, one("commander", "isFalse")), false);
  assert.equal(both(CARDS.legendArtifact, one("commander", "isFalse")), true);
});

test("Can partner / Background: partner keywords and Backgrounds (browser and server)", () => {
  const rule = one("partner", "isTrue");
  assert.equal(both(CARDS.thrasios, rule), true);
  assert.equal(both(CARDS.background, rule), true);
  assert.equal(both(CARDS.atraxa, rule), false);
});

test("Format legality: legal / banned / not legal in a format; restricted counts as legal; unknown never matches", () => {
  assert.equal(both(CARDS.atraxa, one("legal", "legal", "commander")), true);
  assert.equal(both(CARDS.banned, one("legal", "legal", "commander")), false);
  assert.equal(both(CARDS.banned, one("legal", "banned", "commander")), true);
  assert.equal(both(CARDS.banned, one("legal", "notLegal", "commander")), true, "banned is not legal");
  assert.equal(both(CARDS.atraxa, one("legal", "notLegal", "pauper")), true);
  assert.equal(both(CARDS.bears, one("legal", "legal", "pauper")), true);
  assert.equal(both(CARDS.sol, one("legal", "legal", "vintage")), true, "restricted is legal (one copy)");
  for (const op of ["legal", "banned", "notLegal"]) {
    assert.equal(both(CARDS.unknown, one("legal", op, "commander")), false, op + ": no code, no match");
    assert.equal(both(Object.assign({}, CARDS.bears, { legal: "??????????" }), one("legal", op, "commander")), false, op + ": '?' is unknown");
  }
  assert.equal(both(CARDS.atraxa, one("legal", "legal", "")), true, "no format picked is not a filter");
});

test("Number of identity / card colors: colorless is 0; at least / at most / equals / between", () => {
  assert.equal(both(CARDS.sol, one("identityCount", "eq", "0")), true);
  assert.equal(both(CARDS.bears, one("identityCount", "eq", "1")), true);
  assert.equal(both(CARDS.atraxa, one("identityCount", "gte", "2")), true);
  assert.equal(both(CARDS.atraxa, one("identityCount", "between", "3, 4")), true);
  assert.equal(both(CARDS.dfc, one("identityCount", "lte", "4")), false);
  assert.equal(both(CARDS.dfc, one("colorCount", "eq", "1")), true, "card colors read colors, not identity");
  assert.equal(both(CARDS.legendLand, one("colorCount", "eq", "0")), true);
});

test("Deck List's commander check is the same test (cards.js deckRules reuses the engine)", () => {
  assert.equal(RuleEngine.canBeCommander(CARDS.teferi.typeLine, CARDS.teferi.oracle), true);
  assert.equal(RuleEngine.canBeCommander(CARDS.legendArtifact.typeLine, CARDS.legendArtifact.oracle), false);
  assert.equal(RuleEngine.canPartner(CARDS.background.typeLine, []), true);
  assert.deepEqual(require(path.join(__dirname, "..", "server", "lib", "cards")).legality([]).formats, RuleEngine.LEGAL_FORMATS);
});

test("a stack keeps the card's legality code from its lookup, and matches on it", () => {
  const Gc = freshCore();
  Gc.state.locations.push(Gc.newLocation({ id: "loc1", name: "Bin", type: "bin" }));
  const rec = Gc.addCopies({ set: "cmm", num: "1", lang: "en", finish: "nonfoil", condition: "NM", locationId: "loc1", qty: 1,
    info: { name: CARDS.atraxa.name, collector: "1", meta: Gc.pickMeta(Object.assign({ lang: "en" }, CARDS.atraxa)) } });
  assert.equal(rec.legal, CARDS.atraxa.legal);
  assert.equal(Gc.matchesCriteria(rec, one("legal", "legal", "commander")), true);
  const bare = Gc.addCopies({ set: "m10", num: "2", lang: "en", finish: "nonfoil", condition: "NM", locationId: "loc1", qty: 1,
    info: { name: "Old", collector: "2", meta: {} } });
  assert.equal("legal" in bare, false, "no code is left off, not stored empty");
});

test("rule text reads plainly for the new conditions", () => {
  assert.equal(G.ruleText(G.normalizeRule({ field: "legal", op: "banned", value: "commander" })), "Banned in Commander");
  assert.equal(G.ruleText(G.normalizeRule({ field: "legal", op: "notLegal", value: "paupercommander" })), "Not legal in Pauper Commander");
  assert.equal(G.ruleText(G.normalizeRule({ field: "commander", op: "isTrue" })), "Can be your commander is true");
  assert.equal(G.normalizeRule({ field: "legal", op: "legal", value: "" }).value, "commander", "a format is always picked");
});

test("presets: every one normalizes to real rows, pricing-only ones only where pricing fields are offered", () => {
  const all = G.rulePresets({ pricing: true }), plain = G.rulePresets();
  assert.ok(all.some(p => p.id === "unprofitable"));
  assert.ok(!plain.some(p => p.id === "unprofitable"), "Putaway / Move by rule don't offer Profit vs cost");
  for (const p of all) {
    const box = G.normalizeCriteriaBox(p.box());
    assert.ok(box.conditions.length, p.id);
    assert.deepEqual(box.conditions.map(c => c.field + " " + c.op), p.box().conditions.map(c => c.field + " " + c.op), p.id + ": no field or op fell back to a default");
  }
  const card = (id, over) => Object.assign({}, CARDS[id], over);
  const preset = id => all.find(p => p.id === id).box();
  assert.equal(both(card("atraxa"), preset("commander")), true);
  assert.equal(both(card("bears"), preset("commander")), false);
  assert.equal(both(card("bears"), preset("not-commander")), true);
  assert.equal(both(card("bears", { rarity: "common", price: 0.1 }), preset("bulk")), true);
  assert.equal(both(card("bears", { rarity: "common", price: 0.25 }), preset("bulk")), false);
  assert.equal(both(card("atraxa", { rarity: "mythic", price: 5 }), preset("rares-5")), true);
  assert.equal(both({ name: "Snow-Covered Forest", typeLine: "Basic Snow Land — Forest" }, preset("basic-lands")), true);
  assert.equal(both({ name: "Urza's Saga", typeLine: "Enchantment Land — Urza's Saga" }, preset("nonbasic-lands")), true);
  assert.equal(both({ name: "Goblin", typeLine: "Token Creature — Goblin", setType: "token" }, preset("tokens")), true);
  assert.equal(both({ name: "Elspeth emblem", typeLine: "Emblem — Elspeth" }, preset("tokens")), true);
  assert.equal(both(card("thrasios"), preset("multicolor")), true);
  assert.equal(both(card("sol"), preset("colorless")), true);
  assert.equal(both(card("bears", { finish: "etched" }), preset("foils")), true);
  assert.equal(both(card("bears", { lang: "ja" }), preset("non-english")), true);
  assert.equal(both(card("bears", { lang: "en" }), preset("non-english")), false);
});

function memoryStorage() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}

test("copy / paste: survives a page change, replaces or adds as a group, fresh ids every time", () => {
  const storage = memoryStorage();
  // "Page one": copy a Putaway rule with a group inside a group.
  const one1 = freshCoreSandbox();
  one1.sandbox.localStorage = storage;
  const src = one1.G.normalizeCriteriaBox({ combinator: "ANY", not: false,
    conditions: [{ on: true, field: "commander", op: "isTrue" }],
    groups: [{ combinator: "ALL", not: true, conditions: [{ on: true, field: "rarity", op: "is", value: "common" }],
      groups: [{ combinator: "ANY", conditions: [{ on: true, field: "set", op: "is", value: "neo" }] }] }] });
  assert.equal(one1.G.copyCriteria(src, "rule"), true);

  // "Page two": a fresh core, same browser storage.
  const two = freshCoreSandbox();
  two.sandbox.localStorage = storage;
  const clip = two.G.readCriteriaClipboard();
  assert.equal(clip.what, "rule");
  assert.equal(two.G.criteriaExpressionText(clip.box), one1.G.criteriaExpressionText(src));

  const target = two.G.normalizeCriteriaBox({ combinator: "ALL", conditions: [{ on: true, field: "price", op: "gte", value: "1" }] });
  two.G.placeCriteria(target, clip.box, "group");
  assert.equal(target.conditions.length, 1, "add as a group keeps what was there");
  assert.equal(target.groups.length, 1);
  assert.equal(target.groups[0].groups[0].groups.length, 1, "the nested group came along");
  const ids = two.G.criteriaConditions(target).map(c => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const c of one1.G.criteriaConditions(src)) assert.ok(!ids.includes(c.id), "pasted rows get fresh ids");

  two.G.placeCriteria(target, clip.box, "replace");
  assert.equal(target.combinator, "ANY");
  assert.equal(two.G.criteriaExpressionText(target), one1.G.criteriaExpressionText(src));

  // A pricing-only condition pastes into a non-pricing builder as a kept row.
  one1.G.copyCriteria(one1.G.normalizeCriteriaBox({ conditions: [{ on: true, field: "profit", op: "unprofitable" }] }), "group");
  const pasted = two.G.readCriteriaClipboard();
  assert.equal(pasted.what, "group");
  assert.equal(pasted.box.conditions[0].field, "profit");

  // No storage (blocked or private mode): copy says no, paste has nothing.
  const blocked = freshCoreSandbox();
  blocked.sandbox.localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  assert.equal(blocked.G.copyCriteria(src, "rule"), false);
  assert.equal(blocked.G.readCriteriaClipboard(), null);
});

test("a group saved inside a group survives normalizing (it used to be dropped)", () => {
  const box = G.normalizeCriteriaBox({ conditions: [], groups: [{ combinator: "ANY", conditions: [],
    groups: [{ combinator: "ALL", conditions: [{ on: true, field: "rarity", op: "is", value: "rare" }] }] }] });
  assert.equal(box.groups[0].groups[0].conditions[0].value, "rare");
  assert.equal(G.criteriaConditions(box).length, 1, "counted for N of M active");
  assert.equal(G.matchesCriteria({ rarity: "common" }, box), false);
  assert.equal(G.matchesCriteria({ rarity: "rare" }, box), true);
});

test("the server's daily row refresh gives every stack the card's current legality code", async () => {
  const fs = require("fs"), os = require("os");
  const store = require(path.join(__dirname, "..", "server", "lib", "store"));
  const cards = require(path.join(__dirname, "..", "server", "lib", "cards"));
  const real = { priceFor: cards.priceFor, cardByKey: cards.cardByKey };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grimoire-538-"));
  try {
    store.init({ dataDir: dir });
    await store.writeCollection("u1", { cards: [
      { id: "a", set: "cmm", collector: "1", lang: "en", finish: "nonfoil", price: 1 },                       // no code yet
      { id: "b", set: "mh2", collector: "2", lang: "en", finish: "nonfoil", price: 2, legal: code() },         // since banned
      { id: "c", set: "zzz", collector: "9", lang: "en", finish: "nonfoil", price: 3, legal: code({ pauper: "l" }) } // not in the index
    ], locations: [] }, null);
    const index = { "cmm|1": CARDS.atraxa.legal, "mh2|2": code({ commander: "b" }) };
    cards.priceFor = () => null;
    cards.cardByKey = (set, num) => (index[set + "|" + num] ? { legal: index[set + "|" + num] } : null);
    const out = await priceRules.refreshRowPrices("u1");
    assert.equal(out.changed, 2);
    const after = (await store.readCollection("u1")).state.cards;
    assert.equal(after[0].legal, CARDS.atraxa.legal);
    assert.equal(after[1].legal, code({ commander: "b" }));
    assert.equal(after[2].legal, code({ pauper: "l" }), "a card the index doesn't know keeps its code");
    assert.equal(server(after[1], one("legal", "banned", "commander")), true);
  } finally {
    cards.priceFor = real.priceFor; cards.cardByKey = real.cardByKey;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});
