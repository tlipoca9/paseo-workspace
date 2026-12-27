# paseo-workspace

Local Paseo plugins live under `plugins/` and local services under `services/`.
Upstream reference checkout is at `.local/github.com/getpaseo/paseo`; personal fork checkout is at `~/code/github.com/tlipoca9/paseo` (`personal` branch).

Read the `context-paseo-workspace` skill before comparing upstream vs fork behavior, verifying plugins against the daemon, or building/signing `Paseo.app`.
Read `docs/plugin-ui-standards.md` before designing, editing, or reviewing plugin client UI or CSS (3-tier surface hierarchy, hover polarity, `<Markdown>` scroll safety, non-stretching controls, disclosure motion, and visual review checklist).
Run `node scripts/check-all.mjs` to typecheck, test, and verify prompt-budget contracts across all plugins.
