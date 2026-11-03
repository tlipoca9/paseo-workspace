---
name: paseo-plugins-develop
description: Develop and verify Paseo plugins (paseo-plugin.json, index.client.tsx, index.server.ts, hooks, providers). Use when building, debugging, or validating a Paseo plugin, or answering how the Paseo plugin API behaves.
---

Every claim about the plugin API comes from two **primary sources**: the official docs and the Paseo source. Memory and this file are starting points, not authority.

## Sources

**Official docs.** Append `.md` to any page for raw Markdown (e.g. `https://paseo.sh/docs/plugins/reference.md`).

| Page | Covers |
| --- | --- |
| `https://paseo.sh/docs/plugins/reference` | Manifest, runtime entries, every client/server contribution, SDK, CLI, load failures |
| `https://paseo.sh/docs/plugins/hooks` | Hook names, payloads, ordering, returned values |
| `https://paseo.sh/docs/plugins/providers` | Provider plugins (direct `ProviderRegistration` or `runAcpProvider()`) |

**Source code.** Whenever an answer depends on actual behavior (types, validation, load order, error messages, an example to copy), follow the `git-repos` sub-skill of `git-skills` to get `getpaseo/paseo` into `./.local/github.com/getpaseo/paseo`, checked out at the tag matching the target daemon's `paseo --version`. Starting points inside the clone:

- `docs/plugins.md`: maintainer-facing plugin notes
- `plugin-examples/`: runnable examples (`lifecycle-logger`, `lifecycle-actions`, `provider-direct`, `provider-acp-transformer`, `inline-thinking`, ...)
- `plugins/` and `packages/server/src/server/plugins/builtin/index.ts`: built-in plugins and their registry
- the `@getpaseo/plugin` package: locate with `rg -l '"name": "@getpaseo/plugin"' --glob package.json`; its exported types are the real contract

When docs and source disagree, the source at the matching tag wins; say so in the answer.

## CLI

Use `paseo` from PATH; on macOS with only the desktop app installed it is `/Applications/Paseo.app/Contents/Resources/bin/paseo`. `paseo plugin --help` lists subcommands.

## Develop

1. Scaffold outside `.local/`: `paseo plugin init <abs-dir>`, then `npm install` in it. `init` writes files only and pins `requirements.paseo` to `>=` the CLI version.
2. Copy the closest `plugin-examples/` entry's patterns instead of inventing API shapes.
3. Respect the layout rules the compiler enforces:
   - `index.client.tsx` (runs in every connected app) and/or `index.server.ts` (runs in a daemon subprocess); at least one.
   - Every other module lives in `client/`, `server/`, or `shared/`; a module at the root fails to compile.
   - Each entry default-exports `contribute(ctx)` and returns a cleanup that releases timers, watchers, sockets, and processes.
   - IDs (plugin, screen, panel, command, ...) are lowercase letters, digits, and hyphens, starting with a letter.
4. Hooks: register with `server.addHook("<name>", asyncHandler)`. Never await a hook observer inside an agent mutation path; a handler that prompts or answers a permission through its own session deadlocks it.

## Verify

Work through this checklist; a plugin is verified only when every item passes against the target daemon.

```text
- [ ] npm run typecheck passes
- [ ] ~/.paseo/config.json has "pluginsEnabled": true (then `paseo reload`); installed plugins stay inert without it
- [ ] paseo plugin install <abs-dir> succeeds (version requirement and manifest validated here)
- [ ] paseo plugin ls shows it enabled
- [ ] paseo plugin logs <id> shows no load failure; for server code, the expected output appears
- [ ] Each contribution is exercised for real: hook fires on the triggering action, UI appears in the app (Settings -> Plugins shows client compatibility), RPC returns the expected schema
- [ ] After editing: paseo plugin reload <id>, then re-check logs
```

Manual edits to a plugin's source entry in `config.json` do not reload; use the `paseo plugin` subcommands. On a load failure, look up the message in the reference's "Load failures" section, then in the source.

## Trust

Plugins are unsandboxed: server code runs with the daemon user's access to files, processes, credentials, and network. Install only plugins whose code you have read or that the user explicitly trusts.
