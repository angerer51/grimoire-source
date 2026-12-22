"use strict";
/* #514: the public Privacy Policy and Terms of Service pages. Plain HTML,
   no script. Checked here: both pages are public and dated, carry no
   draft leftovers, prices, paid services, email address or shutdown talk,
   point at GitHub issues for contact, say plainly what the owner can see
   and what the encryption doesn't protect against, and are linked from the
   front page, sign-up, Help and Settings -> Integrations. The Mana Pool
   access the Privacy Policy describes is pinned to mpAuth's DEFAULT_SCOPES,
   so a scope change can't quietly make the page untrue. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PUB = path.join(ROOT, "public");
const read = f => fs.readFileSync(path.join(PUB, f), "utf8");
const PAGES = { privacy: read("privacy.html"), terms: read("terms.html") };
const textOf = html => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("both pages are public, dated, script-free and point at GitHub for contact", () => {
  const server = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  const line = server.split("\n").find(l => l.includes("const PUBLIC_PAGES"));
  for (const p of ["/privacy.html", "/terms.html"]) assert.ok(line.includes('"' + p + '"'), p);
  for (const [name, html] of Object.entries(PAGES)) {
    assert.match(html, /class="legal-date">Last updated [A-Z][a-z]{2} \d{1,2}, \d{4}</, name);
    assert.doesNotMatch(html, /<script/i, name);
    assert.match(html, /href="https:\/\/github.com\/angerer51\/grimoire-source"/, name);
    assert.match(html, /href="https:\/\/github.com\/angerer51\/grimoire-source\/issues"/, name + ": contact is GitHub issues");
  }
});

test("no draft leftovers, email address, prices, paid services, shutdown or GDPR claims", () => {
  for (const [name, html] of Object.entries(PAGES)) {
    const text = textOf(html);
    assert.doesNotMatch(text, /\[[^\]]*\]/, name + ": bracketed placeholder");
    assert.doesNotMatch(text, /open item|attorney|lawyer|draft/i, name);
    assert.doesNotMatch(html, /mailto:|[\w.+-]+@[\w-]+\.[a-z]{2,}/i, name + ": no email address (owner, 2026-12-11)");
    assert.doesNotMatch(text, /\$\s?\d|per month|\/mo\b|subscription|paid plan|stripe|billing|tier\b|managed cloud/i, name + ": pricing");
    assert.doesNotMatch(text, /online backup|backup service|encrypted backup/i, name + ": no paid backup (#548/#549 on hold)");
    assert.doesNotMatch(text, /shut(ting)? down|shutdown|end date|for as long as it runs/i, name + ": the website stays open (owner, 2026-12-14)");
    assert.doesNotMatch(text, /GDPR|CCPA/, name);
    assert.doesNotMatch(text, /cannot read your credentials/i, name + ": the old overstatement");
  }
});

test("the privacy page lists what the website stores and says the owner can see it", () => {
  const text = textOf(PAGES.privacy);
  assert.match(text, /the owner can see all of it/);
  assert.match(text, /not sold/);
  for (const kind of [/password is kept only as a scrambled one-way hash/, /Two-factor sign-in/, /Sign-ins/,
    /Your collection/, /Activity log/, /Customers/, /buyer's name and shipping address/, /Pitney Bowes/,
    /Packing slips/, /Friends and sharing/, /Notifications/, /Organizations and stores/, /Support tickets/,
    /Invite requests and shop enquiries/, /Server logs ?: each sign-in with the username and the IP address/]) {
    assert.match(text, kind);
  }
  for (const who of ["Hostinger", "Cloudflare", "Resend"]) assert.ok(text.includes(who), who);
  assert.match(text, /your data stays on your computer/);
  assert.match(text, /price and card data feed/);
  assert.match(text, /update check/);
});

test("the privacy page says plainly what the encryption does not protect against", () => {
  const p = PAGES.privacy;
  assert.match(p, /AES-256-GCM/);
  assert.match(p, /key that unlocks them is kept on the same\s+server/);
  assert.match(p, /that includes the owner/);
  assert.match(p, /never sees your\s+Mana Pool password/);
  assert.match(p, /no access to your Mana Pool seller settings or your payouts/);
  assert.match(p, /id="credentials"/);
});

test("the Mana Pool access the policy lists is exactly what Grimoire asks for", () => {
  const mpAuth = require(path.join(ROOT, "server", "lib", "mpAuth"));
  // Update privacy.html section 3 together with this list.
  assert.deepEqual([...mpAuth.DEFAULT_SCOPES].sort(),
    ["buyer_orders:read", "inventory:read", "inventory:write", "offline_access", "orders:read", "orders:write"]);
});

test("linked from the front page, sign-up, Help and Settings -> Integrations", () => {
  assert.ok(read("site/index.html").includes('href="/privacy.html"'), "the front page links the Privacy Policy");
  for (const f of ["login.html", "help.html"]) {
    const html = read(f);
    assert.ok(html.includes('href="/privacy.html'), f + " links the Privacy Policy");
    assert.ok(html.includes('href="/terms.html'), f + " links the Terms");
  }
  const settings = read("settings.html");
  const integ = settings.slice(settings.indexOf('id="paneIntegrations"'), settings.indexOf('id="paneData"'));
  assert.ok(integ.includes('href="/privacy.html#credentials"'), "Settings -> Integrations");
  // Sign-up's agreement line shows only while creating an account, and not on
  // a desktop copy: the Terms cover the website (#519).
  assert.match(read("login.page.js"), /\$\("agreeRow"\)\.hidden = !reg \|\| !!meta\.desktop;/);
});
