# PR: Human-friendly tmux session names

## Summary

Adds configurable, human-friendly session names to pi-tmux while preserving the zero-config default. Session names can now be overridden per-project (via `.pi/tmux.json`) or per-shell (via `PI_TMUX_SESSION_NAME` env var), making `tmux ls` output readable without breaking deterministic behaviour for unconfigured repos.

## Implementation details

### Three-tier resolution in `sessionName(gitRoot)`

| Priority | Source | Example |
|----------|--------|---------|
| 1 (highest) | `PI_TMUX_SESSION_NAME` env var | `export PI_TMUX_SESSION_NAME=pipe-down` |
| 2 | `<gitRoot>/.pi/tmux.json` → `{ "sessionName": "..." }` | Committed to the repo for team use |
| 3 (default) | `<slug>-<md5hash>` | `pi-tmux-ffbe0126` (unchanged from before) |

### `sanitizeSessionName(raw)` — now exported

Normalises any user-supplied name to a tmux-safe target:

- Lowercased
- Non-alphanumeric (except `._-`) replaced with `-`
- Consecutive dashes collapsed
- Leading/trailing dashes and dots stripped
- Truncated to 48 characters
- Returns `undefined` for empty/garbage input (triggers fallback)

Exported so downstream consumers can validate names before writing them to config.

### Files changed

| File | Change |
|------|--------|
| `tmux-utils.ts` | Added `sanitizeSessionName` (exported), `defaultSessionName`, refactored `sessionName` to three-tier resolution; added `readFileSync`/`join` imports |
| `tmux-utils.test.ts` | **New** — 24 tests covering sanitisation edge cases and all three resolution tiers |
| `package.json` | Added `"test"` script (`npx tsx --test tmux-utils.test.ts`) |
| `README.md` | Documented the feature, added `sanitizeSessionName` to the exports list |
| `package-lock.json` | Peer-dependency lockfile refresh (moved some entries from `peer` to `dev`) |

## Testing performed

```
▶ sanitizeSessionName
  ✔ lowercases and preserves simple names
  ✔ replaces spaces with dashes
  ✔ collapses consecutive dashes
  ✔ strips leading and trailing dashes / dots
  ✔ preserves dots and underscores mid-string
  ✔ returns undefined for empty / whitespace-only input
  ✔ returns undefined for purely-special-character input
  ✔ truncates to 48 characters
  ✔ handles unicode by replacing non-ascii
  ✔ handles mixed separators
✔ sanitizeSessionName (2.02ms)

▶ sessionName
  ✔ returns deterministic slug-hash for a bare directory
  ✔ produces the same result for the same path (deterministic)
  ✔ produces different names for different paths
  ✔ uses .pi/tmux.json sessionName when present
  ✔ sanitizes the config sessionName
  ✔ falls back to default when config sessionName is empty
  ✔ falls back to default when config sessionName is non-string
  ✔ falls back to default when config is malformed JSON
  ✔ falls back to default when .pi/tmux.json does not exist
  ✔ uses PI_TMUX_SESSION_NAME env when set
  ✔ sanitizes the env override value
  ✔ falls through when env is empty
  ✔ env override takes priority over config file
  ✔ config file takes priority over default
✔ sessionName (10.80ms)

ℹ tests 24 | pass 24 | fail 0
```

Tests use only Node built-ins (`node:test`, `node:assert`, `node:fs`, `node:os`, `node:crypto`) plus `tsx` for TypeScript execution — no new runtime dependencies.

## Risks / follow-ups

1. **Dots in session names** — `sanitizeSessionName` allows `.` characters. Dots are used in tmux target syntax (`session:window.pane`), which could theoretically cause ambiguity. In practice this is safe because every `-t` usage in the codebase always includes `:windowIndex`, making the session portion unambiguous. If issues arise, strip dots in a follow-up.

2. **Config file watched vs. read-once** — The config is read on every `sessionName()` call (synchronous `readFileSync`). This is intentional so edits take effect immediately, but means a broken save mid-edit could momentarily change the session name. The `try/catch` fallback prevents crashes.

3. **No schema validation** — The config file uses a minimal `{ sessionName: string }` schema with no formal validation (Zod, Ajv, etc.). Additional keys are silently ignored. This is deliberate to keep the surface small, but could be extended if more settings are added later.

4. **`package-lock.json` churn** — The lockfile diff is large because peer dependencies were resolved to dev dependencies during a local `npm install`. This is cosmetic and does not affect runtime behaviour.
