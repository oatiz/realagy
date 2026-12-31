# Configuration

User settings live in `~/.pi/agent/realagy/config.json` (under Pi's agent directory) and are managed interactively with `/realagy settings` or by editing the JSON file directly. Process discovery, data directories, proxy forwarding, and diagnostics are controlled by environment variables.

- [Overview](#overview)
- [`/realagy settings` and `config.json`](#realagy-settings-and-configjson)
- [Model token limits and overrides](#model-token-limits-and-overrides)
- [Environment variables](#environment-variables)
- [Files on disk](#files-on-disk)

## Overview

| Source | Holds | Takes effect |
| --- | --- | --- |
| `~/.pi/agent/realagy/config.json` | Process settings, token limits, and file-only `inactivityMin`, `idleShutdownMin`, `toolCatalog`, and `instructions` | On save in `/realagy settings` for metadata, on the next backend start for process settings. Reload Pi after manual edits. |
| Environment variables | `agy` binary path (`AGY_BIN`), data directory (`GEMINI_HOME`), usage trace log (`REALAGY_TRACE_USAGE`), upstream proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) | When Pi starts (or `/realagy setup` for `AGY_BIN` / `GEMINI_HOME`) |
| `~/.gemini/antigravity-cli/settings.json` | Antigravity CLI's own settings (`queuedMessages`, native tool permissions) | When `agy acp` starts |

## `/realagy settings` and `config.json`

Run `/realagy settings` (or `/realagy` → **Settings**) to open the settings dialog. In TUI mode it renders an interactive `SettingsList` with presets and custom inputs; in non-TUI interactive hosts (such as RPC) it opens a menu selector; in non-interactive hosts it prints the active configuration summary.

Every change in `/realagy settings` is normalized and written atomically to `~/.pi/agent/realagy/config.json` with mode `0600` (parent directory `0700`):

- Model metadata (`antigravity/*`) re-registers in Pi immediately.
- When the Parent changes `noAutoCompaction`, `fullMcpOutput`, or `agentProfile`, the Broker stops the idle backend. If sessions are active, it sets `pendingRestart` and waits for them to finish. The next backend start uses the new settings.

```json
{
  "noAutoCompaction": true,
  "fullMcpOutput": true,
  "agentProfile": true,
  "contextWindow": 512000,
  "maxOutputTokens": 32768,
  "contextWindowOverrides": {
    "gemini-3-8-flash": 1048576,
    "claude-sonnet-5-5": 200000
  },
  "maxOutputTokensOverrides": {
    "gemini-3-8-flash": 65536
  }
}
```

| Key | Type | Default | Effect |
| --- | --- | --- | --- |
| `noAutoCompaction` | `boolean` | `true` | Start the loopback Cloud Code catalog proxy, disable `CASCADE_USE_EXPERIMENT_CHECKPOINTER*` in `fetchAvailableModels`, derive the context-unlocked `agy` binary (removing the 256K checkpoint ceiling and 64K-token / 192 KB `USER_INPUT` clamps), and raise the fresh `<pi_history>` replay budget from 160 KB to 2.2 MB so Pi owns compaction |
| `fullMcpOutput` | `boolean` | `true` | Apply the MCP output-preview truncation patch to realagy's private derived `agy` binary so individual and `parallel` MCP tool results reach the model in full (Windows x64, Linux x64, macOS arm64) |
| `agentProfile` | `boolean` | `true` | Launch `agy acp` with realagy's hidden custom agent profile (`--agent realagy-<hash>`), replacing Antigravity's system prompt and native tools with Pi's prompt and eager `pi-bridge` tools, with native `read_file` instructed to view only user-supplied local images or images offloaded from successful Pi tool results. `false` keeps Antigravity's default agent and appends a tool-policy prompt instead |
| `contextWindow` | `number` | *(model default)* | Optional positive integer overriding the global fallback context window (in tokens) reported to Pi |
| `contextWindowOverrides` | `Record<string, number>` | *(none)* | Optional map of exact Pi model IDs to positive integer context windows; takes precedence over `contextWindow` |
| `maxOutputTokens` | `number` | *(model default)* | Optional positive integer overriding the global fallback max output token limit reported to Pi |
| `maxOutputTokensOverrides` | `Record<string, number>` | *(none)* | Optional map of exact Pi model IDs to positive integer max output limits; takes precedence over `maxOutputTokens` |
| `toolCatalog` | `"balanced"` \| `"active"` \| `"registered"` | `"balanced"` | Select the Parent's direct tools at backend startup. `balanced` includes inactive extension tools but excludes inactive core builtins. `active` includes only active tools. `registered` includes all model-facing tools. Clients use `pi_call_tool` for additional active tools without restarting `agy`. File-only. |
| `instructions` | `string` | *(none)* | Append preferences for Antigravity models to the tool policy as `<user-instructions>` with or without the custom profile. File-only. |
| `inactivityMin` | `number` | `0` | Inactivity guard in minutes, disabled by default (`0`). With a positive value, if `agy` streams no output for this long (and no tool call is running), the turn fails with "Antigravity produced no output…". Keep it off or high for models that generate very large single tool payloads silently. File-only: not shown in the `/realagy settings` menu, but preserved when the menu saves |
| `idleShutdownMin` | `number` | `0` | Stop the shared `agy` process after this many idle minutes. The Broker stays available and starts `agy` on demand. `0` disables idle shutdown. File-only. |

### Validation and fallback rules

- If `config.json` does not exist, cannot be read, or contains invalid JSON, realagy uses `{ noAutoCompaction: true, fullMcpOutput: true, agentProfile: true }`.
- Non-boolean values for `noAutoCompaction`, `fullMcpOutput`, or `agentProfile` fall back to `true`.
- Token limits must be positive safe integers (or numeric strings with optional commas, underscores, or spaces, such as `"1,048,576"`). Zero, negative, non-integer, or empty values are ignored and omitted when saving.
- `inactivityMin` and `idleShutdownMin` accept positive safe integers or equivalent numeric strings. The number `0` disables the corresponding timer. Realagy ignores invalid values.
- `toolCatalog` must be one of `balanced`, `active`, or `registered`; other values fall back to `balanced`.
- `instructions` must be a string; line endings are normalized and surrounding whitespace is trimmed. An empty string is dropped.
- `/realagy settings` preserves file-only keys (`inactivityMin`, `idleShutdownMin`, `toolCatalog`, `instructions`). Edit them in the file and run `/reload`.
- Unknown keys in `config.json` are ignored and stripped the next time `/realagy settings` saves the file.
- With `noAutoCompaction: true`, Realagy stops before sending an incomplete history replay. Compact the history in Pi or start a new session. If the requested context mode differs from the running backend, let the parent Pi finish its active turns and restart the backend. After upgrading the extension, restart the parent and its workers together.
- On each backend start, Realagy checks the installed `agy` first. It records a stable build only after the requested patches and the ACP v1 handshake succeed. An existing backend keeps running until it would normally restart. This check does not send a prompt or verify account access.
- If a different build fails a layout check or ACP initialization, Realagy can start the recorded build once. It verifies the cached executable against both the stable record and its checksum. The installation path, platform, architecture, patch revision, `noAutoCompaction`, and `fullMcpOutput` must match. There is no fallback on first use or after changing to an untested combination. A previous cache entry alone does not count as a successful handshake.
- A fallback warning identifies the failed check and the build in use. With `REALAGY_TRACE_USAGE` enabled, look for `agy-patch-report`, `agy-promoted`, or `agy-fallback`. Sign-in, publisher verification, signing, and file errors do not select an older build. To test a specific CLI without using your normal fallback, set `AGY_BIN` to a separate installation path.
- Realagy recognizes the tested macOS arm64 builds of agy 1.6.4 and 1.6.5. Other `applyTruncation` builds must match the supported layout and pass macOS publisher verification. Both checks apply even when both options are off. If verification fails, set `AGY_BIN` to an original, supported executable.
- The Pi model limits describe the model to Pi. They do not enforce a per-request spending or generation cap in agy.

### Patch report

Run `/realagy patches` in the parent Pi to see which build Realagy checked and which one started. The report describes the last startup in this parent, not a live process check. It does not start `agy`, send a prompt, or require tracing. After a reload the report stays empty until the next check.

Realagy uses the version reported by the backend that started. If the installed build could not start, Realagy can identify it from a known build hash, a previous handshake for the same file, or a release string in recent macOS arm64 builds. It does not run an unverified CLI to get its version. If the version is unknown or two builds share a version, compare the first 12 characters of their SHA-256 hashes.

The report lists `customization-budget`, `context-unlock`, `output-decorator`, and `mcp-serialization`. The last two checks both depend on `fullMcpOutput`.

| Status | Meaning |
|---|---|
| `verified` | The module passed its layout check on this build. |
| `cached` | Realagy verified the cached executable's hash. It did not repeat the layout check. |
| `disabled` | The current patch selection excluded this module. |
| `failed` | The module rejected the layout. The report names the failed check when available. |
| `not checked` | An earlier failure stopped the checks, or the result was not available. |

The module results apply to the installed build only. If a fallback starts, you can continue with the same patch settings. Realagy retries the installed CLI at the next backend start and notifies you when it works again. If neither build starts, the message explains what blocked the fallback. A successful patch check alone does not confirm ACP initialization, sign-in, or model access.

## Model token limits and overrides

Pi uses each model's `contextWindow` and `maxTokens` for its footer context bar, `ctx.getContextUsage()`, and automatic compaction triggers. realagy resolves those limits in priority order:

1. **Per-model override** (`contextWindowOverrides[modelId]` or `maxOutputTokensOverrides[modelId]`)
2. **Global override** (`contextWindow` or `maxOutputTokens`)
3. **Live Cloud Code catalog limit** captured from `fetchAvailableModels` (`maxTokens` / `maxOutputTokens`) before checkpointer rewriting
4. **Verified family default**:
   - **Gemini** (`gemini-4-argon`, `gemini-3-1-pro`, `gemini-3-8-flash`): `1,048,576` context / `65,536` max output tokens
   - **Claude** (`claude-opus-5-5`, `claude-sonnet-5-5`): `1,000,000` context / `128,000` max output tokens
   - **GPT-OSS** (`gpt-oss-120b`): `131,072` context / `32,768` max output tokens

In `contextWindowOverrides` and `maxOutputTokensOverrides`, keys are the exact, case-sensitive Pi model IDs shown after `antigravity/` in `/model` (for example `gemini-3-8-flash`, `claude-sonnet-5-5`, `gpt-oss-120b`). Because effort variants (`-low`, `-medium`, `-high`, `-xhigh`, `-max`) collapse into one Pi model with thinking levels, a single model ID entry applies to all thinking levels of that model.

In `/realagy settings`:

- **Pi context window** offers `model default`, `131,072`, `256,000`, `512,000`, `1,000,000`, `1,048,576`, and `Custom…`.
- **Pi max output tokens** offers `model default`, `16,384`, `32,768`, `65,536`, `128,000`, and `Custom…`.
- **Per-model context windows** and **Per-model output tokens** list every discovered model (plus any model IDs already present in `config.json`) with `inherit global` as the first preset; choosing `inherit global` or submitting an empty custom input removes that model's override.

Token limit overrides only change the metadata reported to Pi. They do not increase Google's server-side model limits; if a prompt exceeds the upstream limit without Pi compaction, the request fails upstream rather than triggering Antigravity's local summary.

## Environment variables

| Variable | Default | Effect |
| --- | --- | --- |
| `AGY_BIN` | *(unset)* | Explicit path to the `agy` executable (`~/` is expanded). Checked before `PATH` and `~/.local/bin/agy` (`agy.exe` on Windows). If `AGY_BIN` is set to a missing or non-executable file, setup fails explicitly instead of falling back to `PATH` |
| `REALAGY_BROKER_FILE` | *(unset)* | Absolute path to a Broker descriptor. Takes precedence over Herald discovery. |
| `PI_HERALD_CHILD`, `PI_HERALD_OWNER_PID` | *(unset)* | With `PI_HERALD_CHILD=1`, a Managed Worker uses the owner PID to find the Parent's descriptor. It does not start its own `agy` if discovery fails. |
| `GEMINI_HOME` | `~/.gemini` | Base directory for Antigravity CLI state: `<GEMINI_HOME>/antigravity-cli` (conversations, brain, logs, `settings.json`) and `<GEMINI_HOME>/config/agents` (hidden agent profiles) |
| `REALAGY_TRACE_USAGE` | *(unset)* | Set to `1` (or any non-empty value other than `0` or `false`) to append JSONL diagnostic events to `~/.pi/agent/realagy/usage-trace.jsonl`, or set to an absolute path to write to that file. Includes `context-sample` measurements, turn plans, token counts, binary derivation, catalog proxy rewrites, and session retention actions. `/realagy context` works without tracing. |
| `HTTPS_PROXY`, `https_proxy`, `HTTP_PROXY`, `http_proxy` | *(unset)* | Upstream HTTP(S) proxy URL used by the loopback Cloud Code catalog proxy when forwarding to `https://daily-cloudcode-pa.googleapis.com` (`HTTPS_PROXY` takes precedence over `HTTP_PROXY` for HTTPS targets) |
| `NO_PROXY`, `no_proxy` | *(unset)* | Comma-separated hostnames, `.domain` suffixes, or `*` that bypass the upstream proxy in the loopback catalog proxy |

## Files on disk

| Path | Purpose |
| --- | --- |
| `~/.pi/agent/realagy/config.json` | User configuration written by `/realagy settings` (`0600`) |
| `~/.pi/agent/realagy/brokers/pid-<pid>.json` | Parent Broker descriptor (`0600`) with the local endpoint and a 256-bit authentication token. Keep this file private. |
| `~/.pi/agent/realagy/derived-bin/<slot>/agy-<sha256>-<revision>-<patches>[.exe]` | Private executables and `.sha256` sidecars. Upgrades can retain multiple large files so another Pi process can finish starting. To reclaim the entire cache, close all Pi instances first. Removing `derived-bin` also removes your fallback until another build initializes successfully. |
| `~/.pi/agent/realagy/derived-bin/<slot>/stable.json` | Last initialized build for this installation and patch profile. Contains hashes, format, patch revision, slot ID, and the server version if available. |
| `~/.pi/agent/realagy/usage-trace.jsonl` | Default diagnostic log file when `REALAGY_TRACE_USAGE=1` |
| `~/.gemini/config/agents/realagy-<hash>.md` | Hidden custom agent profile written when `agentProfile: true` (`GEMINI_HOME` respected). Keyed by bridged tool set hash so concurrent Pi instances with different tool loadouts do not collide; refreshed on each turn and deleted after 7 days without use |
| `~/.gemini/antigravity-cli/settings.json` | Antigravity CLI settings (`GEMINI_HOME` respected). On startup, if `queuedMessages` is unset or empty, realagy sets `"queuedMessages": "send-immediately"` (following symlinks and leaving existing values or malformed JSON untouched) so mid-turn Pi steering interrupts immediately |
| `~/.gemini/antigravity-cli/.realagy-session-ownership-v2.sqlite` | Private ownership and process-lease ledger used to retire and remove superseded realagy-created `<sessionId>.db` conversation databases in `~/.gemini/antigravity-cli/conversations/` after 7 days (see [architecture.md](architecture.md#owned-session-database-retention)) |
