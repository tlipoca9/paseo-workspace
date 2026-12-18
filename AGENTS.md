## Paseo source and development policy

This workspace uses the `personal` branch of the self-maintained
[`tlipoca9/paseo`](https://github.com/tlipoca9/paseo) fork. Its working checkout is
`~/code/github.com/tlipoca9/paseo`.

When checking Paseo features, configuration, or plugin APIs, inspect both:

- The latest upstream version of [`getpaseo/paseo`](https://github.com/getpaseo/paseo),
  using the reference checkout at `.local/github.com/getpaseo/paseo`.
- The local fork's `personal` branch, including relevant uncommitted changes.

Confirm each source's revision and compare the relevant implementation before
concluding whether a feature is supported. Report upstream and local support
separately. `paseo --version` alone does not identify fork changes; verify the
running client and daemon build when making claims about installed behavior.
This comparison also applies when following `paseo-plugin` or `paseo-workspace`.

Choose the implementation path from that comparison:

- If upstream lacks the feature, prefer implementing it in the fork's `personal`
  branch.
- If upstream supports the feature but the fork lacks it, update the fork by
  tracking the latest upstream version while preserving `personal` customizations.
- If the fork already supports the feature, use its existing implementation.

Inspect the local fork in place and preserve its branch and working-tree changes.
Treat it as a development checkout, not a disposable reference clone.

### Local macOS desktop build and signing

Build the unpacked macOS app bundle from `~/code/github.com/tlipoca9/paseo` without
running DMG packaging or Apple notarization, then sign it with the persistent local
`Paseo Local Dev` code-signing certificate in the user's `login` keychain:

```bash
cd ~/code/github.com/tlipoca9/paseo && \
CSC_IDENTITY_AUTO_DISCOVERY=false npm run build:desktop -- --dir && \
APP=packages/desktop/release/mac-arm64/Paseo.app && \
codesign --force --deep --sign "Paseo Local Dev" "$APP" && \
codesign --verify --deep --strict "$APP"
```

Always sign with `"Paseo Local Dev"` rather than ad-hoc (`--sign -`) so the bundle's
Designated Requirement stays anchored to the certificate leaf instead of a per-build
`cdhash`. Verify with `codesign -d -r - "$APP"` (`identifier "sh.paseo.desktop" and
certificate leaf = ...`) so macOS TCC permissions (folder access, AppleEvents,
Accessibility, Screen Recording) persist across replacements.

Do not quit `/Applications/Paseo.app`, stop the Paseo daemon, or overwrite
`/Applications/Paseo.app` from inside an active Paseo session. Leave the signed build
at `~/code/github.com/tlipoca9/paseo/packages/desktop/release/mac-arm64/Paseo.app` and
provide the external-terminal swap command when handing off:

```bash
osascript -e 'quit app "Paseo"' && sleep 2 && rm -rf /Applications/Paseo.app && cp -R ~/code/github.com/tlipoca9/paseo/packages/desktop/release/mac-arm64/Paseo.app /Applications/Paseo.app && open -a Paseo
```

## Agent skills

### Issue tracker

Issues and specs live as local Markdown files under `.scratch/<feature-slug>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage state uses the five default role strings in each issue's `Status:` line. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.
