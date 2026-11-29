# Changelog

## 0.2.0

Pre-release hardening prompted by an independent audit of the 0.1.0 tree. No behaviour
changes for users whose setup already worked.

### Fixed

- **Symbolic links and Windows junctions were silently skipped.** Discovery only followed
  `Dirent.isDirectory()`, which is `false` for a directory symlink on Windows. Hosts that
  share one skill folder between several agents — a common setup — had those skills
  invisible to `scan`, `import` and `absorb`. Discovery now stats the link target, guards
  against cycles with `realpath`, and records the *link* path so `restore` writes back
  where the host expects it. On the machine this was measured on, the audit went from
  102 to 109 skills found.
- **`absorb` mistook sibling directories for the vault.** The "already inside the vault"
  guard used `String.startsWith`, so `~/.skill-router-backup/skill` was treated as living
  inside `~/.skill-router` and silently skipped. Replaced with a `path.relative` segment
  check (`isInsideVault`). A first absorb into vault A no longer blocks a later absorb of
  the same source into vault B.
- **`restore` was only half a rollback.** It copied the folder back but left the vault copy
  and the `catalog.json` entry in place, so routing kept pointing at a shadow directory and
  the vault never shrank. `restore` now verifies the restored `SKILL.md` against the
  recorded SHA-256, then deletes the vault copy and drops the catalog entry. Verified
  checksum failures keep the vault copy and raise, rather than destroying the only good one.
- **Reported MCP overhead was understated.** The fixed-overhead constant was 160 tokens,
  but the serialised `tools/list` payload for the two tools measures 1,609 characters
  ≈ 380 tokens. `scan`, `stats`, `import` and the help text now report 380.

### Changed

- README rewritten around who the tool is *not* for. The previous "98.7% saving" headline
  described only the catalog line and implied a total-cost saving; the real accounting is
  now stated explicitly.
- The audit output now notes that a matched `SKILL.md` body is still injected on demand.
- Version bumped to 0.2.0; repository, bugs and homepage fields added.

### Tests

- Test suite no longer hardcodes `I:/` paths (it used to fail on every other machine).
  Uses `os.tmpdir()` with a per-run directory.
- Added regression tests for symlink discovery, sibling-vault absorb, and
  restore-leaves-no-residue. 6 tests, no network, no fixtures.

## 0.1.0

Initial implementation: vault (`scan` / `import` / `absorb` / `restore` / `pin`),
bilingual BM25 router with cluster folding and optional LLM rerank, MCP server
(`skill_route`, `skill_read_asset`), `UserPromptSubmit` hook, and telemetry.
