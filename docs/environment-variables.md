# Environment Variables (Current Runtime Reference)

This reference is derived from current code paths in:

- `packages/coding-agent/src/**`
- `packages/ai/src/**` (provider/auth resolution used by coding-agent)
- `packages/utils/src/**` and `packages/tui/src/**` where those vars directly affect coding-agent runtime

It documents only active behavior.

## Resolution model and precedence

Most runtime lookups use `$env` from `@oh-my-pi/pi-utils` (`packages/utils/src/env.ts`).

`$env` loading order:

1. Existing process environment (`Bun.env`)
2. Project `.env` from the launch working directory for keys whose current value is empty/unset
3. Active agent `.env` (normally `~/.omp/agent/.env`) for keys whose current value is empty/unset
4. Active config-root `.env` (normally `~/.omp/.env`) for keys whose current value is empty/unset
5. Home `.env` (`~/.env`) for keys whose current value is empty/unset

`OTEL_*` entries in the agent, config-root and home `.env` files are not part of `$env`: omp's telemetry reads them privately (see [OpenTelemetry export](#11-opentelemetry-export)). Their precedence among themselves, and below a shell export or project `.env`, is unchanged.

The agent/root locations respect profiles, `PI_CONFIG_DIR`, and—only for the default profile—`PI_CODING_AGENT_DIR`. Whole dotenv files are parsed with Bun's `node:util.parseEnv`, including quoted multiline values, escaped newlines, and inline comments. Names must be shell identifiers (`[A-Za-z_][A-Za-z0-9_]*`); unsafe names/values are discarded. Variable references remain literal in this parser; only Bun's launch-directory dotenv autoload performs variable expansion before this module runs. Child-shell filtering uses the same parser to identify project dotenv values across `.env`, `.env.<NODE_ENV>` (default `development`), `.env.local`, and `.env.<NODE_ENV>.local`. It removes project-dotenv credentials from shell subprocesses while preserving launcher-owned variables; Linux's original exec environment provides the authoritative launch snapshot, with best-effort value matching elsewhere.

Additional rule inside each `.env` file: every `OMP_*` key is mirrored to its `PI_*` alias, and that mirrored value replaces a same-file `PI_*` value. This mirroring applies to parsed dotenv files, not arbitrary variables inherited from the parent process.

Variables declared on a setting definition (see [settings precedence](./settings.md#precedence)) outrank every settings file but yield to a runtime override such as a CLI flag. They are parsed by the setting's type unless noted otherwise. Boolean ones (`PI_PY`, `PI_JS`, `PI_INTENT_TRACING`, `PI_AUTO_QA`, …) follow `parseFlag`: an empty value is ignored, so the setting applies; `1`, `y`, `true`, `yes`, and `on` (all-lowercase or all-uppercase) mean true; any other non-empty value means false.

---

## 1) Model/provider authentication

These are consumed via `getEnvApiKey()` (`packages/ai/src/stream.ts`) unless noted otherwise.

Plain provider credential names come from `env` entries in `packages/catalog/src/compat/rules/providers/*.kdl` and `auth/*.kdl`.

### Core provider credentials

| Variable              | Used for                        | Required when                                                     | Notes / precedence                                                                                                                |
| --------------------- | ------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `CURSOR_ACCESS_TOKEN` | Cursor provider auth            | Using Cursor without `/login cursor`                              | Session access token, sent as-is and never renewed; a dashboard user API key is rejected. `CURSOR_API_KEY` is not read at runtime |
| `OPENAI_API_KEY`      | OpenAI Completions/Responses    | An `openai-completions` / `openai-responses` request has no key   | Last-resort fallback when neither the caller nor a stored/configured credential supplies an API key                               |

### GitHub/Copilot tokens

| Variable                 | Used for                                | Notes                                                                                                                                                                                          |
| ------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COPILOT_GITHUB_TOKEN`   | GitHub Copilot provider auth            | Generic GitHub tokens are not used here                                                                                                                                                        |
| `COPILOT_INTEGRATION_ID` | GitHub Copilot client identity override | Default `copilot-chat` (chat surface). Denied requests retry once as the Copilot CLI; set to pin the client id and skip the retry ([#11372](https://github.com/can1357/oh-my-pi/issues/11372)) |
| `GH_TOKEN`               | GitHub API auth in web scraper          | Web scraper fallback after `GITHUB_TOKEN`                                                                                                                                                      |
| `GITHUB_TOKEN`           | GitHub API auth in web scraper          | Web scraper checks this before `GH_TOKEN`                                                                                                                                                      |

### Auth broker / auth gateway (remote credential vault)

When the broker is enabled, the local SQLite credential store is bypassed and all OAuth refresh / access tokens live on the broker host. See [`auth-broker-gateway.md`](./auth-broker-gateway.md) for the full protocol, CLI surface, and 5-min/15-s usage cache layering.

| Variable                            | Used for                                                                                      | Required when                                                                                                             | Notes / precedence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OMP_AUTH_BROKER_URL`               | Base URL of the remote auth-broker (e.g. `https://broker.tailnet:8765`); selects broker mode  | Resolving credentials through a broker; also required by `omp auth-gateway serve` (the gateway is itself a broker client) | Wins over `auth.broker.url` in `config.yml`. When set with no resolvable token, `resolveAuthBrokerConfig()` hard-errors instead of falling back to local SQLite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `OMP_AUTH_BROKER_TOKEN`             | Bearer token sent on every broker endpoint except `/v1/healthz`                               | `OMP_AUTH_BROKER_URL` is set and no token is available from `auth.broker.token` or `<config-dir>/auth-broker.token`       | Resolution: this env → `auth.broker.token` (`$ENV_NAME` indirection supported) → `<config-dir>/auth-broker.token` (mode `0600`). `<config-dir>` is `~/.omp/` (respecting `PI_CONFIG_DIR`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `OMP_AUTH_BROKER_SNAPSHOT_TTL_MS`   | Freshness window for the encrypted local broker snapshot cache                                | Optional in broker mode                                                                                                   | Default `3600000` (1 h). Freshness is based on broker `snapshot.generatedAt`; `0` disables cache reads/writes and forces the old blocking fetch every startup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `OMP_AUTH_BROKER_SNAPSHOT_CACHE`    | Path to the encrypted local broker snapshot cache                                             | Optional in broker mode                                                                                                   | Defaults to `~/.omp/cache/auth-broker-snapshot.enc` (or XDG cache equivalent). Useful for tests, ephemeral hosts, or relocating the `0600` cache file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `OMP_AUTH_BROKER_ACCOUNT_POOL_FILE` | Process-scoped broker credential visibility (OAuth accounts and API keys) for a broker client | Optional in broker mode                                                                                                   | Path to a JSON object mapping provider IDs to rules: an `identityKey` array (`[]` hides that provider's OAuth accounts; API keys stay visible), `true`/`false` (everything/nothing), or `{ "accounts"?: [...], "apiKeys"?: boolean }`. Providers without an entry follow the `"*"` rule, else are unrestricted; `"*": false` makes the file an allow-list. Parsed once at startup and fails closed on invalid input. Not broker authorization: a direct client still holds the broker token. Inside `omp auth-gateway serve` it bounds what the gateway's clients can reach; see [auth-broker-gateway.md](./auth-broker-gateway.md#client-account-pools). |

The gateway has no dedicated env vars — it inherits `OMP_AUTH_BROKER_*`. Its own inbound bearer token lives at `<config-dir>/auth-gateway.token` and is managed via `omp auth-gateway token`.

---

## 2) Provider-specific runtime configuration

### Outbound proxy routing

Provider HTTP fetches resolve proxies in this order after applying `NO_PROXY` / `no_proxy`:

1. `PI_PROXY_<PROVIDER>` (provider ID uppercased, non-alphanumerics replaced with `_`, for example `PI_PROXY_GITHUB_COPILOT`)
2. `PI_PROXY`
3. `HTTPS_PROXY` / `https_proxy` for HTTPS and WebSocket targets, or `HTTP_PROXY` / `http_proxy` for HTTP
4. `ALL_PROXY` / `all_proxy`

Provider proxy lookups are cached for the process lifetime. Localhost targets bypass the provider fetch wrapper.

Scope differs between the two `PI_PROXY` forms:

- `PI_PROXY` is installed on the process-wide `fetch` at CLI startup, so it also
  covers requests made outside the provider fetch wrapper — OAuth token refresh
  and login, usage probes, model discovery. Without that, a region-blocked token
  endpoint returns `403 Request not allowed` on refresh even though the stream
  itself is proxied.
- `PI_PROXY_<PROVIDER>` applies only to that provider's requests, and overrides
  `PI_PROXY` for them. It does not cover the non-provider-scoped calls above; set
  `PI_PROXY` too if the provider blocks your region.

Loopback, link-local, private-range (`10/8`, `172.16/12`, `192.168/16`), and
`NO_PROXY` targets always bypass, so local model servers and MCP hosts stay direct.

### Request body compression

Request bodies of 1 KiB or more are compressed when sent to a provider's own endpoint that decodes them, as declared by the `request-encodings` / `endpoint-hosts` catalog rules: the GitHub Copilot API at `api[.individual|.business|.enterprise].githubcopilot.com` (zstd, falling back to gzip). Proxies, relays, models.yml gateways (even under a built-in provider id), and every other host receive uncompressed JSON. If an endpoint, or a TLS-inspecting proxy in front of it, rejects an encoding and the uncompressed resend succeeds, that encoding stays off for the host for the rest of the process.

| Variable                 | Behavior                                                                          |
| ------------------------ | --------------------------------------------------------------------------------- |
| `PI_REQUEST_COMPRESSION` | `0`/`false`/`no`/`off` sends every request body uncompressed (enabled by default) |

### Anthropic API version

| Variable                   | Behavior                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_ANTHROPIC_API_VERSION` | `anthropic-version` sent to the official Anthropic API (`api.anthropic.com`): `2023-06-01` (default) or `2026-10-21`. Under `2026-10-21`, `temperature`/`top_p`/`top_k` are omitted because that version rejects them. Other hosts (Foundry, Copilot, gateways, Anthropic-compatible providers) stay on `2023-06-01`; unknown values log a warning and use `2023-06-01` |

### Anthropic message threads

| Variable                       | Behavior                                                                                                                                                                                                                                                       |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_ANTHROPIC_MESSAGE_THREADS` | Overrides the message-threads default (`message-threads-2026-08-12`: later turns send only new messages): on by default for Claude 4.5+ against `api.anthropic.com`, off elsewhere. `0` turns it off; `1` also enables it on other endpoints (Foundry, gateways) |

### Anthropic Messages endpoint controls

These apply to `anthropic-messages` models (Copilot Claude routes and custom providers in `models.yml`).

- `ANTHROPIC_BASE_URL` sets the base URL used when the model supplies none. When `CLAUDE_CODE_USE_FOUNDRY` is enabled, `FOUNDRY_BASE_URL` takes precedence over it.
- `ANTHROPIC_CUSTOM_HEADERS` is parsed as comma/newline-separated `key: value`
  pairs and merged into request headers. They are also forwarded when
  `ANTHROPIC_BASE_URL` points to a non-Anthropic host, so gateways requiring
  their own auth headers work without enabling Foundry mode.
- `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` (same contract as Claude Code) makes
  requests omit pre-release body fields and their
  `anthropic-beta` tokens: `context_management`, the beta tool fields
  (`strict`, `defer_loading`, `eager_input_streaming`) and mid-conversation
  tool changes, `output_config.format` and `output_config.task_budget`, plus
  `thinking.block_binding` and Anthropic server compaction. Effort, adaptive
  thinking, interleaved thinking, and extended context stay. Unlike Claude
  Code, the matching betas are also removed from caller-supplied betas and
  `anthropic-beta` headers. Which providers honor
  it is the `honors-claude-code-beta-kill-switch` compat axis
  (`compat.honorsClaudeCodeBetaKillSwitch` in `models.yml`).
- TLS client/server material can be injected from env values:
  `NODE_EXTRA_CA_CERTS`, `CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`.
  Each accepts either:
   - a filesystem path to PEM content, or
   - inline PEM (including escaped `\n` sequences).

   `NODE_EXTRA_CA_CERTS` is honoured for provider fetches and remote MCP HTTP/SSE
   transports. Bun's `fetch` does not consume the env var natively, so the
   bundle is merged into `RequestInit.tls.ca` alongside the system root store,
   including when loaded from the agent `.env` after process startup. The
   `CLAUDE_CODE_*` mTLS material applies only in Foundry mode.

| Variable                                 | Value type                                     | Behavior                                                                                                                                                                       |
| ---------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLAUDE_CODE_USE_FOUNDRY`                | Boolean-like string (`1`, `true`, `yes`, `on`) | Enables Foundry mode (base URL from `FOUNDRY_BASE_URL`, mTLS material)                                                                                                         |
| `FOUNDRY_BASE_URL`                       | URL string                                     | Anthropic endpoint base URL in Foundry mode                                                                                                                                    |
| `ANTHROPIC_BASE_URL`                     | URL string                                     | Anthropic endpoint base URL outside Foundry mode                                                                                                                               |
| `ANTHROPIC_CUSTOM_HEADERS`               | Header list string                             | Extra headers; format `header-a: value, header-b: value` or newline-separated. Also forwarded outside Foundry whenever `ANTHROPIC_BASE_URL` is non-Anthropic.                  |
| `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` | Boolean-like string (`1`, `true`, `yes`, `on`) | Omits pre-release fields (`context_management`, beta tool fields, task budgets, structured-output format, `thinking.block_binding`, server compaction) and their beta headers |
| `NODE_EXTRA_CA_CERTS`                    | PEM path or inline PEM                         | Extra CA chain for server certificate validation                                                                                                                               |
| `CLAUDE_CODE_CLIENT_CERT`                | PEM path or inline PEM                         | mTLS client certificate                                                                                                                                                        |
| `CLAUDE_CODE_CLIENT_KEY`                 | PEM path or inline PEM                         | mTLS client private key (must be paired with cert)                                                                                                                             |

### OpenAI-compatible endpoint controls

| Variable          | Default / behavior                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------- |
| `OPENAI_BASE_URL` | Base URL fallback for OpenAI-compatible requests when the model/provider supplies a default |

### OpenAI Responses and stream timeouts

| Variable                                    | Behavior                                                                                                                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_OPENAI_STATEFUL`                        | Overrides the stateful-chaining default for the platform OpenAI Responses API (`previous_response_id`, forces `store: true`): on by default against api.openai.com, off elsewhere                             |
| `PI_STREAM_FIRST_EVENT_TIMEOUT_MS`          | Generic stream first-event timeout; `0` disables                                                                                                                                                              |
| `PI_STREAM_IDLE_TIMEOUT_MS`                 | Generic stream idle timeout; `0` disables                                                                                                                                                                     |
| `PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS`   | OpenAI-specific first-event timeout override; `0` disables and takes precedence over the generic value. `omp config set providers.streamFirstEventTimeoutSeconds <seconds>` provides the persisted equivalent |
| `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS`          | OpenAI-specific idle timeout override; `0` disables and takes precedence over the generic value. `omp config set providers.streamIdleTimeoutSeconds <seconds>` provides the persisted equivalent              |

### Cursor provider debug

| Variable           | Behavior                                                                 |
| ------------------ | ------------------------------------------------------------------------ |
| `DEBUG_CURSOR`     | Enables provider debug logs; `2`/`verbose` for detailed payload snippets |
| `DEBUG_CURSOR_LOG` | Optional file path for JSONL debug log output                            |

### Prompt cache compatibility switch

| Variable             | Behavior                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_CACHE_RETENTION` | Cache-retention override where supported (`anthropic-messages`, `openai-responses`). Accepts `long`, `short`, or `none`; other values are ignored |

---

## 3) Web search subsystem

### Search credentials

`web_search` runs on the hosted search of the selected chat model and uses that model's provider credentials (for example the GitHub Copilot login). OpenAI Responses search resolves the selected model's non-OAuth credential through the model registry; Anthropic search is described below.

### Anthropic web search authentication

For an Anthropic catalog model, `searchAnthropic()` uses credentials in this order:

1. `ANTHROPIC_SEARCH_API_KEY`
2. The model registry's credential resolver for the selected model/provider, including configured runtime credentials, stored OAuth or API-key login, and that provider's normal environment fallback

`ANTHROPIC_SEARCH_API_KEY` is a search-only auth source: it does not change chat credentials. The selected catalog model supplies the model ID and endpoint, so there are no separate Anthropic search model or base-URL environment overrides.

| Variable                   | Default / behavior                                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_SEARCH_API_KEY` | API key used exclusively for an Anthropic web-search request. It is tried before the selected model's normal credential resolver and does not affect chat completions. |

---

## 4) Python tooling and kernel runtime

| Variable               | Default / behavior                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `PI_PY`                | Boolean flag override for Python; unset or empty defers to `eval.py` (default enabled)              |
| `PI_JS`                | Boolean flag override for JavaScript; unset or empty defers to `eval.js` (default enabled)          |
| `PI_PYTHON_SKIP_CHECK` | Truthy flag skips Python interpreter availability checks (subprocess runner still starts on demand) |
| `PI_PYTHON_IPC_TRACE`  | Truthy flag logs NDJSON frames exchanged with the Python runner subprocess                          |
| `VIRTUAL_ENV`          | Highest-priority venv path for Python runtime resolution                                            |
| `CONDA_PREFIX`         | Python environment fallback after `VIRTUAL_ENV`, before local `.venv` / `venv` directories          |

Python subprocess filtering denies common API keys and allows safe base variables plus `LC_`, `XDG_`, and `PI_` prefixes. Extend the allowlist with the `eval.envPassthrough.names` and `eval.envPassthrough.prefixes` settings; the API-key denylist still wins.

Shell subprocess filtering is separate (`packages/utils/src/env.ts`): it strips project-dotenv values rather than applying Python's key allowlist.

---

## 5) Agent/runtime behavior toggles

| Variable                     | Default / behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_SMOL_MODEL`              | Ephemeral model-role override for `smol` (CLI `--smol` takes precedence)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PI_SLOW_MODEL`              | Ephemeral model-role override for `slow` (CLI `--slow` takes precedence)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PI_PLAN_MODEL`              | Ephemeral model-role override for `plan` (CLI `--plan` takes precedence)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PI_NO_TITLE`                | If set (any non-empty value), disables auto session title generation on first user message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PI_MOTION`                  | `tui.motion` animation preset: `full`, `reduced` or `none`. `--motion` takes precedence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PI_SPINNER_INTERVAL`        | `tui.spinnerInterval`: milliseconds between spinner frames (`0` = static). `--spinner-interval` takes precedence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PI_MAX_FPS`                 | `tui.maxFps`: repaint ceiling in frames per second (`1`–`120`). `--max-fps` takes precedence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `OMP_BUILD_LABEL`            | Free-form name (collapsed to one line, first 80 characters) recorded with the build on every session entry this process writes, so transcripts from a custom or experimental build can be told apart; shown by `/session`                                                                                                                                                                                                                                                                                                                                                                                  |
| `PI_TINY_DEVICE`             | Inference backend for local tiny models; overrides the `providers.tinyModelDevice` setting (default: CPU; ONNX providers `cpu`, `gpu`, `webgpu`, `auto`, `cuda`, `dml`, `coreml`, `wasm`, `webnn`, `webnn-gpu`, `webnn-cpu`, `webnn-npu`, or `mlx`/`metal` to run MLX weights through mlx-lm on Apple silicon)                                                                                                                                                                                                                                                                                             |
| `PI_TINY_DTYPE`              | ONNX quantization/precision for local tiny models; overrides the `providers.tinyModelDtype` setting (default: each model's shipped dtype, currently `q4`; supports `auto`, `fp32`, `fp16`, `q8`, `int8`, `uint8`, `q4`, `bnb4`, `q4f16`, `q2`, `q2f16`, `q1`, `q1f16`)                                                                                                                                                                                                                                                                                                                                     |
| `PI_NO_INTERLEAVED_THINKING` | If `1`, disables Anthropic interleaved thinking budget behavior and uses output-token inflation for older thinking mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PI_NO_THINKING_LOOP_GUARD`  | If `1`, disables the model thinking-loop guard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `NULL_PROMPT`                | If `true`, system prompt builder returns empty string                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `PI_BLOCKED_AGENT`           | Blocks a specific subagent type in task tool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `PI_TASK_MAX_OUTPUT_BYTES`   | Max captured output bytes per subagent (default `500000`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PI_TASK_MAX_OUTPUT_LINES`   | Max captured output lines per subagent (default `5000`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PI_WALK_WORKERS`            | Worker-thread count for `omp-xfs` parallel walks (grep, glob, fuzzy find, AST discovery, shell `rg`/`grep`). Positive `N` = `N` workers (the calling thread is worker 0); unset or `0` = per-filesystem default (4 on macOS, 8 on Linux, 4 elsewhere and for providers), capped by available parallelism. Renamed from `PI_GREP_WORKERS`; the old name is no longer read                                                                                                                                                                                                                                 |
| `PI_TIMING`                  | Any non-empty value prints application wall-time spans to **stderr** before the interactive TUI starts, or after the prompt batch in print mode (one `print:prompt:initial` / `print:prompt:next` span per message). Use `x` to measure session startup and exit without module instrumentation. The total is measured from Bun’s process clock, not shell launch or first visible frame; interactive timing runs skip the speculative composer prepaint. With the dev launcher, `modules` also reports observed source reads and top-level evaluation separately; evaluation includes time spent awaiting, not just CPU time. This instrumentation changes startup cost. `loadCustomTools` breaks down by file: `module` covers module lookup, preparation and import; `factory` covers session binding. `x,modules` adds module observations and exits; `full` lists all observations, including spans shorter than 0.5 ms, and exits. Options can be separated by `,`, `:`, `;`, `+`, or whitespace. |
| `PI_DEBUG_STARTUP`           | If set (any non-empty value), streams one synchronous `[startup] <phase>:start` / `:done` marker line to **stderr** as each startup phase begins/ends — including command-module imports (`cli:load:<name>`) and the native addon extraction/`dlopen` (`native:*`). Unlike `PI_TIMING` (which prints only once startup completes), the markers survive a hard hang: the last line on stderr names the phase the process is stuck in. Combine with `PI_TIMING` freely; markers and the span tree share the same phase names.                                                                                |
| `OMP_JITDUMP`                | `1` makes the dev launcher (`scripts/omp`) start Bun with `BUN_JSC_useJITDump=1` and `BUN_JSC_jitDumpDirectory=~/.omp/jitdump`: JavaScriptCore writes `jit-*-<pid>.dump` with every JIT compilation so native profilers (`sample`, perf) can name JIT frames. Dumps grow by megabytes per second while code compiles. omp unsets the `BUN_JSC_*` dump variables before spawning anything, so children do not dump, and deletes dumps of exited processes at startup. Setting the two `BUN_JSC_*` variables directly works the same for other launches. |
| `OMP_LOG_LEVEL`              | Most verbose level written to the `logs/omp.<date>.<pid>.log` file, and to stdout by services that log there (`omp auth-broker serve`): `error`, `warn`, `info`, or `debug` (default: all levels). File records are written in batches (at most one write per second or per 64 KiB); `warn` and `error` records are written immediately, and exit, signal, and fatal-error paths flush the rest.                                                                                                                                                                                                           |
| `PI_PACKAGE_DIR`             | Overrides package asset base dir resolution (`docs/`, `examples/`, `CHANGELOG.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `OMP_SKIP_SETUP`             | Any non-empty value except `0`, `false`, or `no` skips automatic interactive setup scenes; an explicitly forced setup ignores it                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PI_DISABLE_LSPMUX`          | If `1`, disables lspmux detection/integration and forces direct LSP server spawning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PI_RPC_EMIT_TITLE`          | Boolean-like flag enabling title events in RPC mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PI_EDIT_VARIANT`            | Forces the edit tool variant when valid (`patch`, `replace`, `hashline`, `apply_patch`, `sloppy`); invalid values (including `auto`) are ignored. A matching `edit.modelVariants` entry still wins over it; `magic` makes `edit` take described changes; `none` removes the edit tool and keeps `bash` enabled                                                                                                                                                                                                                                                                                                                                                                                                |
| `PI_EDIT_FUZZY`              | `1`/`true` forces edit fuzzy matching on, `0`/`false` off; `auto` or any other value is ignored and `edit.fuzzyMatch` applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PI_EDIT_FUZZY_THRESHOLD`    | Fuzzy-match similarity threshold in `[0, 1]` overriding `edit.fuzzyThreshold`; `auto`, non-numeric, or out-of-range values are ignored                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `PI_INTENT_TRACING`          | Boolean flag override for tool intent metadata; unset or empty falls back to `tools.intentTracing` (whose unset default is on only in the interactive TUI). `PI_INTENT_TRACING=1` turns it on in print, RPC, and ACP                                                                                                                                                                                                                                                                                                                                                                                       |
| `PI_INTENT_DESC`             | Replaces the tool-schema description of the injected intent field (default `concise intent`); unset or empty keeps the default                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PI_INTENT_PROMPT`           | Replaces the system-prompt guidance line for the intent field (text after ``Most tools take `i`: ``); unset or empty keeps the default                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `PI_STRICT_EDIT_MODE`        | If `1`, disables built-in model-specific edit-mode fallbacks, so the configured/global `edit.mode` is used unless `PI_EDIT_VARIANT` or `edit.modelVariants` overrides it                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PI_FORCE_IMAGE_PROTOCOL`    | Forces supported image protocol (`kitty`, `iterm2`/`iterm`, `sixel`, `none`) where used. Setting `kitty` inside tmux also opts into Kitty Unicode placeholder placement unless `PI_KITTY_PLACEHOLDERS=0` or `PI_NO_KITTY_PLACEHOLDERS=1` disables it                                                                                                                                                                                                                                                                                                                                                       |
| `PI_ALLOW_SIXEL_PASSTHROUGH` | Allows SIXEL passthrough when `PI_FORCE_IMAGE_PROTOCOL=sixel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PI_SSH_MULTIPLEXING`        | Boolean flag override for `ssh.multiplexing` (default on); `0` stops `ssh://` from passing ControlMaster/ControlPath/ControlPersist or starting a master, so ssh_config (or an ssh wrapper) applies unmodified and each call opens its own connection |
| `PI_NO_PTY`                  | If `1`, disables interactive PTY path for bash tool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `OMP_MCP_TIMEOUT_MS`         | Overrides MCP client request timeout (ms) for every MCP server and print-mode readiness wait (default `30000`). `0` disables both deadlines; print mode may wait indefinitely for a server. Invalid (negative or non-numeric) values are ignored with a warning and the per-server config or default is used.                                                                                                                                                                                                                                                                                              |
| `OMP_MCP_STARTUP_TIMEOUT_MS` | Initial MCP discovery window (ms), overriding `mcp.startupTimeoutMs` (default `250`). `0` waits for initial connections to settle; invalid values are logged and ignored. Print mode independently waits for full readiness before its first turn.                                                                                                                                                                                                                                                                                                                                                         |
| `OMP_MCP_REQUIRE_READY`      | Set to `1` to make print mode exit 1 before the first turn if any configured MCP server remains pending or has failed. Without it, unavailable servers produce per-server stderr warnings and the turn proceeds.                                                                                                                                                                                                                                                                                                                                                                                           |
| `PI_DISABLE_UUTILS_BUILTINS` | Non-empty except `0`/`false` disables the bash tool's uutils built-ins; `shell.env.PI_DISABLE_UUTILS_BUILTINS` wins                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PI_DISABLE_WARM_PYTHON`     | Non-empty except `0`/`false` makes the bash tool start every `python` command as a new interpreter instead of handing it to a pre-started one ([warm Python](bash-tool-runtime.md#warm-python-interpreters)); read from the command's environment, so `PI_DISABLE_WARM_PYTHON=1 python3 …` affects one command |
| `OMP_NO_WEBP`                | `1` or `true` (case-insensitive) disables WebP in image-resize format selection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PI_AUTO_QA`                 | Boolean flag with highest precedence for the automatic tool-issue report injection/recording; any non-empty value other than `1`/`y`/`true`/`yes`/`on` disables it; unset or empty consults the `dev.autoqa` setting                                                                                                                                                                                                                                                                                                                                                                                       |
| `PI_AUTO_QA_PUSH`            | `1`/`true` bypasses the consent dialog and forces tool-issue push recording in headless/non-interactive environments                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PI_AUTO_QA_PUSH_URL`        | Endpoint override for auto QA grievance push; wins over the `dev.autoqaPush.endpoint` setting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PI_AUTO_QA_PUSH_TOKEN`      | Bearer-token override for auto QA grievance push; wins over `dev.autoqaPush.token`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PI_SPOTLIGHT_EXPERIMENT`    | Boolean override of `spotlight.experiment.enabled` ([Spotlight experiment](./settings.md#spotlight-experiment))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PI_SPOTLIGHT_HOLDOUT`       | Overrides `spotlight.experiment.holdout`: the share (`0`–`1`) of would-be cuts the Spotlight experiment holds out at random, showing the model the plain output instead; values outside `0`–`1` are ignored ([Spotlight experiment](./settings.md#spotlight-experiment)) |
| `PI_SPOTLIGHT_SCORE_FREE`    | Overrides `spotlight.experiment.scoreFree`: the share (`0`–`1`) of results not held out that the Spotlight experiment shapes by its no-score rules without calling Spotlight; values outside `0`–`1` are ignored ([Spotlight experiment](./settings.md#spotlight-experiment)) |
| `PI_SPOTLIGHT_TOOLS`         | Overrides `spotlight.experiment.tools`: comma-separated names of the tools whose results the Spotlight experiment shapes and journals (`*` for every tool); a value naming none is ignored ([Spotlight experiment](./settings.md#spotlight-experiment)) |
| `STENCIL_SPOTLIGHT_URL`      | Overrides `spotlight.url`, the Spotlight ranking endpoint (default `https://cloud.stencil.so/v1/spotlight`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `OMP_DAEMON_IDLE_GRACE_MS`   | Milliseconds the per-user daemon lingers, once no `omp` client is connected and no unit holds it, before it exits (default `3000`). Every unit that has not stopped holds the daemon, detached ones excepted: a persistent service, and a unit waiting out its own idle timeout after its last client left; text prediction and speech engines stay warm, and keep the daemon running, for up to 15 minutes after their last use. Read by the daemon when an `omp` process launches it, as a JavaScript number (`2.5` reads as `2.5`, `5s` is not a number); zero, negative, and non-numeric values use the default. The daemon starts without the launching project's `.env` values, so set this in the shell environment |

`PI_NO_PTY` is also set internally when CLI `--no-pty` is used.

---

## 6) Storage and config root paths

These affect where coding-agent stores data and which process-local settings overlays it loads.

| Variable                                            | Default / behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OMP_PROFILE`                                       | Canonical named profile selector; wins over `PI_PROFILE` even when explicitly empty                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PI_PROFILE`                                        | Legacy profile selector used only when `OMP_PROFILE` is undefined                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `PI_CONFIG_DIR`                                     | Config root dirname under home (default `.omp`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PI_CODING_AGENT_DIR`                               | Full agent-directory override for the default profile only; named profiles ignore it                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PI_CODING_AGENT_SESSION_DIR`                       | Initial session-directory override consumed by launch argument parsing                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PI_SESSION_ORIGIN`                                 | `chrome` (set by the omp extension's native host for side panel chats) marks the sessions the process starts as the panel's: the terminal's resume picker, recent sessions, `--continue` and ACP session lists skip them, `--resume <id\|path>` still opens one, and the process writes no terminal breadcrumb |
| `PI_NATIVES_DIR`                                    | Native addon extraction/staging root override, before XDG/default paths; the loader appends `<version>`. Trimmed, `~`-expanded, and normalized; empty or relative values are ignored. Also moves downloaded tree-sitter grammars (`grammars/`); does not move sessions, plugins, or other data. Must be writable only by the user(s) running `omp`: an existing addon of the expected size is reused without re-extraction, and its version is checked only after it loads                                                                      |
| `PI_CONFIG_FILES`                                   | Platform path-list of settings overlays (`:` on Unix, `;` on Windows); loaded in order before explicit `--config` overlays                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `OMP_AUTORESEARCH_DB_DIR`                           | Directory override for per-project autoresearch DB and project-artifact roots; see [Autoresearch](./autoresearch.md)                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` | On macOS/Linux, redirect corresponding OMP paths only when the target `omp` root (or named-profile root) already exists                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PWD`                                               | Used when matching canonical current working directory in path helpers                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `OMP_WORKTREE_DIR`                                  | Agent-managed worktrees directory override (default `~/.omp/wt`); must be absolute or `~`-relative, relative paths are ignored; wins over the `worktree.base` setting                                                                                                                                                                                                                                                                                                                                                                           |
| `OMP_GITHUB_CACHE_DB`                               | Overrides the GitHub view cache database path (default `~/.omp/cache/github-cache.db`)                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PI_BUILD_URL`                                      | Origin of the build service standalone binaries come from (default `https://build.stencil.so`; trailing slashes are trimmed). `omp update` on a binary install, the binary takeover of a binary-only release, and a compiled binary's startup update check ask `<origin>/api/products/omp/latest/<target>?channel=stable\|canary`; downloads are verified against the answer's size and SHA-256, from a patch against the installed binary when one is offered. The install scripts (`install.sh`, `install.ps1`) download from the same origin |
| `PI_GRAMMARS_URL`                                   | Base URL for on-demand WebAssembly tree-sitter grammars (default `https://github.com/stencil-hq/wasm-grammars/releases/download`); assets are fetched as `<base>/<release>/<file>.zst` and verified against the addon's pinned SHA-256 before landing in `<natives dir>/grammars` (`~/.omp/natives/grammars`)                                                                                                                                                                                                                                   |

---

## 7) Shell/tool execution environment

(From `packages/utils/src/procmgr.ts` and coding-agent bash tool integration.)

| Variable                   | Behavior                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `PI_BASH_NO_CI`            | Suppresses automatic `CI=true` injection into spawned shell env                                                                      |
| `CLAUDE_BASH_NO_CI`        | Legacy alias fallback for `PI_BASH_NO_CI`                                                                                            |
| `PI_BASH_NO_LOGIN`         | Non-empty value disables POSIX login-shell mode (`-c` instead of `-l -c`) and adds PowerShell `-NoProfile`; cmd.exe always uses `/c` |
| `CLAUDE_BASH_NO_LOGIN`     | Legacy alias fallback for `PI_BASH_NO_LOGIN`                                                                                         |
| `PI_SHELL_PREFIX`          | Optional command prefix wrapper                                                                                                      |
| `CLAUDE_CODE_SHELL_PREFIX` | Legacy alias fallback for `PI_SHELL_PREFIX`                                                                                          |
| `VISUAL`                   | Preferred external editor command                                                                                                    |
| `EDITOR`                   | Fallback external editor command                                                                                                     |

`PI_BASH_NO_CI`, `PI_BASH_NO_LOGIN`, and `PI_SHELL_PREFIX` use their `CLAUDE_*` aliases when the canonical variable is unset or empty. These controls use non-empty string checks, not boolean parsing: even `0` or `false` activates the corresponding no-CI/no-login control.

### Set for session commands

Every command omp runs for a session receives the current session identity: `bash` tool calls (foreground, background, PTY, ACP client terminal, and `name`-launched services), eval `sh()`, user `!` commands, `/loop` conditions, and autoresearch runs. `bash` tool calls also receive the id of the tool call running them:

| Variable          | Value                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `PI_SESSION_ID`   | Current session ID                                                                         |
| `PI_SESSION_FILE` | Absolute path to the current session JSONL file; empty when not persisted (`--no-session`) |
| `PI_TOOL_CALL_ID` | ID of the `bash` tool call running the command (`bash` tool calls only)                    |

Values are read when each command starts, so the next command follows `/fork`, `/new`, and `/resume`, and a command already under way keeps the session it started in. They are always set, so an empty value replaces a stale one inherited from a parent omp process. `ovnfs new`, `fork`, and `run` record `PI_SESSION_ID` on the checkouts they open, and `ovnfs ls` shows it as SESSION.

`PI_TOOL_CALL_ID` matches the `toolCall` entry in `PI_SESSION_FILE` when the agent called `bash` itself (a subagent's call is in the subagent's own transcript). A `bash` call made from an `eval` cell through the tool bridge gets the bridge's generated id (`js-bash-…`), which no transcript entry carries; the transcript records the `eval` call instead.

```bash
echo "$PI_SESSION_ID"
```

### Selective commit hooks

Git hooks run by the `eval` `commit` helper receive the same three variables. `PI_TOOL_CALL_ID` is the tool bridge's generated ID for the `commit` call, not the ID of the enclosing `eval` call.

---

## 8) UI/theme/session detection (auto-detected env)

These are read as runtime signals; they are usually set by the terminal/OS rather than manually configured.

| Variable                                                                           | Used for                                      |
| ---------------------------------------------------------------------------------- | --------------------------------------------- |
| `COLORTERM`, `TERM`, `WT_SESSION`                                                  | Color capability detection (theme color mode) |
| `COLORFGBG`                                                                        | Terminal background light/dark auto-detection |
| `TERM_PROGRAM`, `TERM_PROGRAM_VERSION`, `TERMINAL_EMULATOR`                        | Terminal identity in system prompt/context    |
| `TMUX_PANE`, `CMUX_SURFACE_ID`, `KITTY_WINDOW_ID`, `TERM_SESSION_ID`, `WT_SESSION` | Stable per-terminal session breadcrumb IDs    |
| `SHELL`, `ComSpec`, `TERM_PROGRAM`, `TERM`                                         | System info diagnostics                       |
| `APPDATA`, `XDG_CONFIG_HOME`                                                       | lspmux config path resolution                 |
| `HOME`                                                                             | Path shortening in MCP command UI             |

`JS_DEBUG_DAP_SERVER` selects an existing JavaScript debug-adapter server; `XDG_DATA_HOME` also participates in bundled debugger discovery.

---

## 9) TUI runtime flags (shared package, affects coding-agent UX)

| Variable                       | Behavior                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_NOTIFICATIONS`             | `off` / `0` / `false` suppress desktop notifications (terminal OSC 9/99/BEL, multiplexer CLIs and the D-Bus fallback; `@oh-my-pi/pi-tui/driver/notify`)                                                                                                                                                                                                          |
| `PI_NO_DESKTOP_NOTIFY`         | If `1`, skips the Linux D-Bus toast (`notify-send`/`gdbus`) that accompanies a bell-only terminal notification                                                                                                                                                                                                                                                  |
| `PI_TUI_WRITE_LOG`             | If set, logs TUI writes to file; an OSC 52 clipboard write is logged as its payload length, not its contents                                                                                                                                                                                                                                                    |
| `PI_TUI_RAW_BACKSPACE_IS_CTRL` | If `1`, interprets raw `0x08` as Ctrl+Backspace instead of Backspace; use when SSH/container hops hide a Windows Terminal client                                                                                                                                                                                                                                |
| `PI_HARDWARE_CURSOR`           | If `1`, enables hardware cursor mode                                                                                                                                                                                                                                                                                                                            |
| `PI_NO_SYNC_OUTPUT`            | If set (any non-empty value), disables DEC 2026 synchronized-output wrappers while keeping TUI autowrap guards                                                                                                                                                                                                                                                  |
| `PI_NO_DECCARA`                | If set (truthy), disables Kitty DECCARA rectangular-SGR background fills (forces padded-string rendering)                                                                                                                                                                                                                                                       |
| `PI_NO_GLYPH_PROTOCOL`         | If `1`, skips the Glyph Protocol handshake (APC `25a1`), so nerd-preset icons come only from the terminal's own fonts instead of the outlines omp registers in-band on Rio/Ghostty                                                                                                                                                                              |
| `PI_TUI_NATIVE`                | Tern Surface Protocol probe: `0` never probes (always the ANSI row renderer); `1` probes even inside multiplexers and test runtimes. Unset probes every direct terminal; only a `hello` reply switches to native rendering                                                                                                                                      |
| `PI_TUI_NATIVE_STATS`          | If `1`, logs each native frame's op count and `rows` fallback count at debug level                                                                                                                                                                                                                                                                              |
| `PI_DEBUG_REDRAW`              | If `1`, enables redraw debug logging                                                                                                                                                                                                                                                                                                                            |
| `PI_FORCE_IMAGE_PROTOCOL`      | Forces terminal image protocol detection (`kitty`, `iterm2`/`iterm`, `sixel`, `none`). Setting `kitty` inside a terminal multiplexer also opts into Kitty Unicode placeholder placement unless `PI_KITTY_PLACEHOLDERS=0` or `PI_NO_KITTY_PLACEHOLDERS=1` disables it                                                                                            |
| `PI_KITTY_PLACEHOLDERS`        | `1` forces Kitty Unicode placeholder placement on; `0` forces it off. Under a terminal multiplexer, use `1` only after confirming the outer terminal supports Kitty `U=1` placeholders—otherwise U+10EEEE may render as literal PUA boxes                                                                                                                       |
| `PI_NO_KITTY_PLACEHOLDERS`     | `1` hard-disables Kitty Unicode placeholder placement and takes precedence over `PI_KITTY_PLACEHOLDERS`                                                                                                                                                                                                                                                         |
| `PI_TUI_RESIZE_IN_PLACE`       | `1`/`true` force in-place resize (no alt-screen borrow, no ED3 rewrap); `0`/`false` force the alt-screen fast path. Default-on for Warp, which re-reports its size on alt-screen toggles — except on a ConPTY host (Windows, and WSL through `wslhost`), where conhost owns the grid and repaints its own viewport on resize, so the anchor cannot be recovered. Also default-on for Herdr panes, and for Herdr desktop (herdr-core) terminals outside multiplexers and native Windows ConPTY, whose core keeps the history an ED3 rewrap would erase |
| `PI_LOOP_SAMPLER`            | If `0` or `false`, turns off the JavaScriptCore stack sampler the TUI event-loop watchdog runs (also off under `--cpu-prof`). When on (default), each `ui.loop-blocked` log record adds `cause` (the most sampled innermost source frame of the blocked window, `name (path:line)`), `causeShare` (fraction of window samples containing it) and `top` (up to 4 callers present in at least half the samples, outermost first, `name (path:line) NN%`)                                                                                                                                                     |

### Remote file links

| Variable         | Behavior                                                                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PI_LINK_SCHEME` | Custom file-link scheme, for example `ompfile`, without `:` or `://`. Matched case-insensitively against `^[a-z][a-z0-9+.-]*$` and emitted lowercase. An invalid value logs a warning and keeps ordinary file/VS Code targets.             |
| `PI_LINK_HOST`   | Remote machine name used with `PI_LINK_SCHEME`, optionally with `:port`; defaults to `os.hostname()`. Letters, digits, `.`, `_`, and `-` only; an invalid value logs a warning and keeps ordinary targets. Has no effect without a scheme. |

The interactive TUI reads these variables once at startup. Both OSC 8 links and native TSP file links use the custom scheme, which takes precedence over VS Code targets. SDK hosts can call `applyFileLinkSetting` with an explicit configuration. Native image context-menu open actions keep local `file://` URLs because the action runs locally.

For example, start a remote session with `PI_LINK_SCHEME=ompfile PI_LINK_HOST=beelink omp`. A file link to `/work/a b.ts` at line 42, column 7 targets `ompfile://beelink/work/a%20b.ts?line=42&col=7`. The optional `line` and `col` query parameters preserve the supplied position; absent values are omitted. Plain `file:` links never carry these parameters.

The desktop protocol handler must route the host to the remote machine, percent-decode the pathname, and read the optional position parameters. Windows drive paths use `/C:/...`. UNC paths retain the file server in a double-slash pathname, for example `ompfile://beelink//nas/share/a.ts`. Malformed filesystem paths render without a link. File links the model writes in Markdown keep their own query or fragment (for example `#L10`), so handlers must ignore parameters they do not recognize. The handler itself is registered separately on the desktop.

### cmux controls

| Variable                               | Behavior                                                    |
| -------------------------------------- | ----------------------------------------------------------- |
| `CMUX_WORKSPACE_ID`, `CMUX_SURFACE_ID` | Target cmux workspace/surface when omp opens a split        |

---

## 10) Commit generation controls

| Variable                  | Behavior                                                            |
| ------------------------- | ------------------------------------------------------------------- |
| `PI_COMMIT_TEST_FALLBACK` | If `true` (case-insensitive), force commit fallback generation path |
| `PI_COMMIT_NO_FALLBACK`   | If `true`, disables fallback when agent returns no proposal         |
| `DEBUG`                   | If set, commit agent error stack traces are printed                 |

---

## 11) OpenTelemetry export

OMP initializes OTLP export only when at least one signal has an endpoint. Set `telemetry.otlpExportEnabled: false` (`/settings` → Providers → Privacy) to skip export even when endpoints are configured. `OTEL_SDK_DISABLED=true` also disables initialization.

| Variable group                                                                                                  | Behavior                                                                                        |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                   | Common endpoint fallback                                                                        |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Per-signal endpoint; wins over the common endpoint                                              |
| `OTEL_EXPORTER_OTLP_HEADERS`                                                                                    | Common OTLP request headers, as a `key=value,key2=value2` list with percent-encoded values      |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, `OTEL_EXPORTER_OTLP_LOGS_HEADERS`, `OTEL_EXPORTER_OTLP_METRICS_HEADERS`    | Per-signal request headers; merged per key over the common headers, which they override         |
| `OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER`, `OTEL_METRICS_EXPORTER`                                           | A list containing `none` disables that signal                                                   |
| `OTEL_EXPORTER_OTLP_PROTOCOL` and per-signal `..._PROTOCOL` variants                                            | Only `http/protobuf` is enabled by this runtime; another explicit protocol disables that signal |
| `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`                                                                 | OpenTelemetry resource metadata                                                                 |
| `OTEL_LOG_LEVEL`                                                                                                | Minimum exported OMP log level                                                                  |

`OTEL_*` entries in OMP's own `.env` files (agent dir, config root, home `.env`) configure OMP's exporter only. OMP keeps them in a private map instead of `Bun.env`/`process.env`, so they are absent from the process environment of the programs omp launches (bash and PTY commands, subagent shells, JS eval and tab workers, LSP/DAP/MCP servers, installers) and from `process.env` seen by extensions and hooks. This is isolation from inheritance, not confidentiality: the files remain readable on disk, and in-process code that imports `$otelEnv` from `@oh-my-pi/pi-utils` can read the values. While omp constructs its OpenTelemetry exporters at startup, the values are placed in `process.env` for the duration of that synchronous step only. A variable exported in the launching shell wins over the file and stays visible to children, and the project `.env` is unchanged. One limitation: when omp starts in a directory whose `.env` is itself one of omp's own files (for example `$HOME`), that file is applied to the environment before omp's loader runs (by Bun's dotenv autoload, or by omp's own loader when autoload is off), so its values are treated like project `.env` values and stay visible; start omp from a project directory, or keep `OTEL_*` in the agent-dir file (`~/.omp/agent/.env`), which Bun does not auto-load unless that directory is the working directory. Because these values are not in `process.env`, secret masking, which collects secrets from `process.env`, does not see a credential embedded in such a value, such as the password in `scheme://user:pass@host`. An extension that needs its own OpenTelemetry configuration should get it from the shell environment. A child `omp` process re-reads the same files and exports with its own configuration.

Header values are percent-decoded, so encode spaces and the `,`/`=` delimiters:

```bash
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://localhost:8000/v1/traces"
export OTEL_EXPORTER_OTLP_TRACES_HEADERS="authorization=Bearer%20$LAMINAR_PROJECT_API_KEY"
```

---

## Security-sensitive variables

Treat these as secrets; do not log or commit them:

- Provider/API keys and OAuth/bearer credentials (all `*_API_KEY`, `*_TOKEN`, OAuth access/refresh tokens)
- Cloud credentials (`AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS` path may expose service-account material)
- Search/provider auth vars (Anthropic search keys)
- Foundry mTLS material (`CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`, `NODE_EXTRA_CA_CERTS` when it points to private CA bundles)
- OTLP exporter headers (`OTEL_EXPORTER_OTLP_HEADERS` and the per-signal `..._{TRACES,LOGS,METRICS}_HEADERS` variants) — they carry ingest bearer tokens/project keys

Python runtime also explicitly strips many common key vars before spawning kernel subprocesses (`packages/coding-agent/src/eval/py/runtime.ts`).
