# Grimoire: source code

Grimoire is an inventory, warehouse and pricing app for Magic: The Gathering
sellers. It's hosted at [grimoire-tracker.com](https://grimoire-tracker.com),
and you can also run it yourself.

This is a copy of its code, published so you can check how it treats your
data rather than taking anyone's word for it. It's updated with each release.
Development happens in a private repository, so this copy has one commit per
release and no issue history.

## Which code is running

Each commit here is one release, named after its version, for example
`Grimoire 2026.12.09-02 (source 1a2b3c4)`; the part in brackets is the
commit in the private repository it was made from. Every release is also
tagged with its version. In Grimoire, **Settings** shows the version next
to its title, with a **Source code** link to that tag here.

## License

[Elastic License 2.0](LICENSE.md). In short, and the license itself is what
counts:

- you can read, run, copy and change Grimoire, for yourself or your store,
  free of charge;
- you can't offer it to others as a hosted or managed service;
- if you pass a copy on, it has to carry the license, and a changed copy has
  to say it was changed.

Nothing here gives you rights to the Grimoire name or logo.

## Running it yourself

- **Windows**: the easiest way is the installer. See
  [Run Grimoire yourself](https://grimoire-tracker.com/help.html#run-yourself)
  in Grimoire's help.
- **From this code** (any system): Node.js 22.13 or newer, no other
  dependencies. For a copy on your own computer, put `{ "mode": "desktop" }`
  in a `config.json` next to `package.json` (`config.example.json` lists
  every other setting), then run `node server/index.js` and open
  `http://127.0.0.1:8787`. `node --test` runs the test suite.

## Where to look

| Question | Where |
|---|---|
| How are Mana Pool / Pitney Bowes credentials stored? | `server/lib/store.js`, "Secrets at rest" (`sealSecret` / `openSecret`): AES-256-GCM, a random 12-byte IV per value, auth tag checked on every read |
| How does connecting Mana Pool work? | Either an access token you create on Mana Pool and paste in, or Mana Pool's own sign-in (OAuth, `server/lib/mpAuth.js`). Either way Grimoire never sees your Mana Pool password, and you can revoke its access from your Mana Pool account at any time |
| How are Grimoire passwords stored? | `server/lib/auth.js`: scrypt hashes, never plain text |
| Which requests can reach my data? | `server/index.js`: every API route is declared with `route(...)` |

## What the encryption does and doesn't do

The credentials are encrypted on disk, so a leaked file or a stray backup
doesn't expose them. **They are not hidden from the server itself.** Grimoire
has to use your Mana Pool access to list cards and import orders for you, so
the server can decrypt it, and so, in principle, can whoever runs the server.
Any service that acts on your behalf works this way. If that isn't
acceptable to you, don't connect the integration, or run Grimoire yourself.
Grimoire works without it.

## How it's built

Grimoire is written by its author working with Claude Code (Anthropic's AI
coding tool). The author isn't a professional developer. That's part of why
the code is public: so people who are can check it.

## Contributing

Issues are welcome; pull requests from outside aren't accepted. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## Reporting a security problem

Please use **Security → Report a vulnerability** on this repository, which
reaches the author privately, rather than opening a public issue.
