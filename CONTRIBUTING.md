# Contributing

Thank you for contributing to Visible Terminal Bridge.

## Target branch and protocol

- Target the `dev` branch for active **Protocol 3** development (`bridge/src/protocol.js`).
- Keep broker, viewer, CLI, and MCP adapter changes compatible within protocol 3, and negotiate optional behavior via `capabilities` rather than breaking existing clients.

## Running tests

Run the cross-platform automated test suite from `bridge/`:

```bash
cd bridge
npm run test:all
```

Additional Windows-only checks when running on a Windows machine:

- `npm run test:recovery` — Windows ConPTY survivor/recovery flow.
- `npm run test:windows` — real Windows Terminal window and tab lifecycle checks (run on a free interactive desktop).

## Bilingual documentation rule

- Guides under `doc/bridge/` follow a strict **1:1 `.md` / `.zh-CN.md` pairing** enforced automatically by `npm run test:package`.
- Adding, renaming, or updating an English guide in `doc/` must include the matching Simplified Chinese `.zh-CN.md` update in the same change.
