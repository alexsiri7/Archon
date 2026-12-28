# provider-antigravity

Runs Archon agent sessions on Google Antigravity's `agy` CLI (print mode, `--output-format stream-json`).

**Prerequisites:** `agy` on `PATH` (or `assistants.antigravity.binaryPath`), logged in as the operating-system user that runs Archon. The plugin uses agy's own login under `~/.gemini/antigravity-cli/`; Archon delivers no credential.

**Use:** `provider: antigravity` on a node, with `model:` set to an id that `agy models` lists (default `gemini-3.8-flash-medium`).

**Behaviour:**
- Prompts go in as `--print=<prompt>`. Prompts of 96 KiB or more go through a private temp file, read through `--add-dir`, to stay under Linux's 128 KiB argv limit. System instructions are put at the head of the prompt, because print mode has no system-prompt flag.
- Runs are unattended (`--dangerously-skip-permissions`).
- Failures are classified only from agy's structured signals: the `status` in its `AGY_ERROR:` stderr record, `ENOENT` when it is missing, and exit code 2 for a usage error. `RESOURCE_EXHAUSTED` maps to `rate_limited`; that mapping has not been seen live yet.
- Structured output is best effort: the schema goes at the end of the prompt and the object is read from the end of the reply. The engine checks it and asks again, up to three times, when it is missing or wrong.
- Usage is reported once, from agy's `result` event. `settled` follows only a clean process exit; cancellation kills the process group and does not settle.

**Not supported yet:** session resume, MCP, skills, hooks, tool restrictions, effort control.

**Terms:** Google says that driving `agy` from an AI orchestrator on a consumer login is not supported, and may lead to account enforcement. The supported route is a Gemini API key (`modelProvider: gemini`). The account owner accepted that risk on 2026-11-28.

**Tests:** `bun test src` in `packages/provider-antigravity`, including the contract's conformance suite over recorded agy streams. `bun live-check.ts <dir>` drives the real agy through the plugin process.
