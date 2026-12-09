# Model and Provider Configuration (`models.yml` / `models.yaml`)

This document describes how the coding-agent currently loads models, applies overrides, resolves credentials, and chooses models at runtime.

## What controls model behavior

Primary implementation files:

- `packages/coding-agent/src/config/model-registry.ts` — loads built-in + custom models, provider overrides, runtime discovery, auth integration
- `packages/coding-agent/src/config/model-resolver.ts` — parses model patterns and selects initial/smol/slow models
- `packages/coding-agent/src/config/model-settings.ts` — model selection settings (`modelRoles`, `enabledModels`, `disabledProviders`, `modelProviderOrder`, `cycleOrder`)
- `packages/coding-agent/src/session/settings.ts` — provider transport preferences (`providers.*`)
- `packages/coding-agent/src/config/models-config.ts` and `models-config-schema-bundle.ts` — custom provider/model validation
- `packages/coding-agent/src/session/auth-storage.ts` — re-exports `AuthStorage` from `@oh-my-pi/pi-ai`; credential precedence is implemented in `packages/ai/src/auth/cascade.ts`
- `packages/catalog/src/compat/resolve.ts` and `compat/rules/` — compatibility and model policy resolution
- `packages/catalog/src/models.ts` and `packages/catalog/src/types.ts` — built-in providers/models and public model types

## Config file location and legacy behavior

Default-profile config paths, in precedence order:

- `~/.omp/agent/models.yml`
- `~/.omp/agent/models.yaml`

These are relative to the active agent directory returned by `getAgentDir()`. Named profiles use
`~/.omp/profiles/<name>/agent/`; `PI_CONFIG_DIR` changes the config-root directory name, and
`PI_CODING_AGENT_DIR` can override the default-profile agent directory. A programmatic
`ModelRegistry` path overrides the directory-derived location.

Legacy behavior still present:

- If both YAML files are missing and `models.json` exists at the same location, it is migrated to `models.yml`.
- Explicit `.json` / `.jsonc` config paths are still supported when passed programmatically to `ModelRegistry`.

## `models.yml` / `models.yaml` shape

```yaml
providers:
   <provider-id>:
      # provider-level config
```

`provider-id` is the canonical provider key used across selection and auth lookup.

`providers` configures model behavior. `fallbackImageCountBudget` sets the image limit for unbudgeted hosts and `providerIcons` sets picker marks (both below). Unknown root keys are not rejected by the current schema.

### Image budget for unbudgeted hosts (`fallbackImageCountBudget`)

```yaml
fallbackImageCountBudget: 50 # or: off
```

How many images one request may carry when no catalog rule names the host and the model entry sets no `imageCountBudget`, which covers newly discovered models too. Default 5. Above the limit, OMP drops the oldest images. `off` sends every image and leaves the endpoint to reject an oversized request; byte limits still apply. An `imageCountBudget` on a model entry, or a catalog rule for the host, takes precedence.

An entry that fails validation is skipped alone and the rest of the file loads: one declared model, one model override, a provider's declared models when the provider gives them no `baseUrl` or key, or the provider itself when its own fields are invalid. A provider whose own `baseUrl`, key and headers are valid keeps them; a skipped model no longer scopes the provider `baseUrl`, so the entries that remain decide its scope (below). The error names each skipped entry (`omp models` prints it under `Warning: models.yml validation failed`). A file that fails to parse or fails the schema still loads nothing.

### Provider icons (`providerIcons`)

```yaml
providerIcons:
   my-provider: provider-icons/my-provider-1a2b3c4d.png
   other-gateway: provider:github-copilot
```

Each entry sets a provider's mark in Tern's pickers (and, with `composer.providerIcon`, its composer model chip): an icon name (`cpu`), another provider's logo (`provider:github-copilot`), or a picture file (`.png`, `.jpg`, `.gif`, `.webp`, `.bmp`, `.ico`, …; relative to `models.yml`'s directory, `~` expands), scaled to a 64×64 square. The `/model` hub's `Set icon` (F7) writes it. The map lives outside `providers` so builds that predate it, which reject a provider entry holding nothing they know, still load the file.

## Provider-level fields

```yaml
providers:
   my-provider:
      baseUrl: https://api.example.com/v1
      apiKey: MY_PROVIDER_API_KEY
      api: openai-completions
      headers:
         X-Team: platform
      authHeader: true
      auth: apiKey
      disableStrictTools: false # set true for Anthropic-compatible endpoints that reject the strict field
      discovery:
         type: openai-models-list
         timeoutMs: 10000 # optional per-provider HTTP probe timeout in milliseconds
      modelOverrides:
         some-model-id:
            name: Renamed model
      models:
         - id: some-model-id
           name: Some Model
           api: openai-completions
           reasoning: false
           input: [text]
           imageInputDecoder: stb # local STB decoder; OMP converts WebP before dispatch
           cost:
              input: 0
              output: 0
              cacheRead: 0
              cacheWrite: 0
           contextWindow: 128000
           maxContextWindow: 256000 # optional extended-context window
           maxTokens: 16384
           headers:
              X-Model: value
           compat:
              supportsStore: true
              supportsDeveloperRole: true
              supportsReasoningEffort: true
              maxTokensField: max_completion_tokens
              openRouterRouting:
                 only: [anthropic]
              vercelGatewayRouting:
                 order: [anthropic, openai]
              extraBody:
                 gateway: m1-01
                 controller: mlx
```

`maxContextWindow` is available on both `models` entries and `modelOverrides`.
Set `contextWindow` to the normal prompt window and `maxContextWindow` to the
larger prompt window accepted by the provider. `/extended-context on` selects
the larger window; `off` restores the normal one. An override specifying only
`contextWindow` remains fixed in both modes, as before. This changes OMP's
local context budget, not the provider's server-side limit; verify the endpoint
accepts requests of the configured size.
Configured maxima do not replace provider-advertised capacity. Models governed
by a catalog override ceiling still clamp to that ceiling.
Per-model overrides, including retired variant aliases, are resolved before
selecting the extended window.

Custom `models` entries can set their own `baseUrl`; otherwise they inherit the provider URL.
For built-in models, a provider `baseUrl` override is scoped to the effective APIs of custom models
that inherit it, or to the provider's `api` for an override-only configuration. Without either
scope it applies provider-wide. `transport: pi-native` always applies the gateway URL provider-wide.

`omitMaxOutputTokens` omits the model-derived output cap.

Speech (`openai-speech`) models take `voice`, sent when `omp say` or the vocalizer names none (some OpenAI-compatible gateways answer a voiceless speech request with 400 `voice is required`), and `speechFormats`, the only containers the endpoint returns (`mp3`, `wav`, `pcm`, `opus`, `aac`, `flac`; absent means any). A WAV-only model asked for MP3 is asked for WAV instead and the `tts` tool writes the sibling `.wav`:

```yaml
providers:
  my-gateway:
    baseUrl: https://gateway.example.com/v1
    api: openai-completions
    apiKey: GATEWAY_API_KEY
    models:
      - id: gemini/gemini-2.5-flash-preview-tts
        api: openai-speech
        voice: kore
        speechFormats: [wav]
```

### Probed thinking controls

A reasoning model whose thinking request format nothing establishes learns it from the server. That is a model of a custom `api: openai-completions` provider, not a built-in catalog provider, at a `baseUrl` that is not a known host (local and LAN servers included), and without `compat.thinkingFormat` or `compat.reasoningDisableMode`. The catalog may still know the model's levels (DeepSeek V4.1 Flash: `low`, `high`, `max`), but not which request fields the engine behind the URL honors.

Probes are small real completions of a fixed arithmetic question, sent apart from your conversation, tools and session:

- **Off.** The first request with thinking off sends one probe per off encoding, all at once, each capped at 128 output tokens: the generic default (`reasoning_effort` at the lowest level), `reasoning_effort: "none"`, `chat_template_kwargs: { thinking: false, enable_thinking: false }`, top-level `enable_thinking: false`, and `reasoning: { enabled: false }`. That is 5 requests. The first in this order that the server accepts and answers without reasoning becomes the off request. If none stops reasoning, the generic off request stays.
- **On.** The first request with a thinking level tries the format the catalog resolved first, with one probe per level of the model plus one plain request (4 for DeepSeek V4.1 Flash). The other formats are tried only if that one is rejected.

Each direction is probed once per provider, API, endpoint and wire model ID, and saved in `models.db` without overwriting the other direction. A found switch is kept for 30 days. A result with no working switch is kept for 1 day. A result where a preferred probe failed or timed out is kept for 30 minutes. Internal requests that force thinking off (scratchpad turns, compaction summaries) never probe; they use only what earlier requests learned. A learned off switch also sets the request format used with thinking on, as a configured `compat.reasoningDisableMode` does. For example, `chat-template-thinking-false` sends the level as `chat_template_kwargs.reasoning_effort`.

To skip probing, set `compat.thinkingFormat` or `compat.reasoningDisableMode` on the provider or model. Discovery does not copy whether another provider's bundled row for the same model takes `reasoning_effort`, so the provider's own settings and defaults decide it when probing is skipped.

### Compaction options

- `compactionModel` (per model, including `modelOverrides`) — preferred compaction model, tried before the active model, chat-role candidates, and a largest-context fallback. It does not switch the active conversation model.
- `remoteCompaction` (provider level or per model) — opts eligible models into provider-native compaction. Supported keys: `enabled`, `api`, `endpoint`, `model`, `v2StreamingEnabled`, `v2Endpoint`, `streamingEndpoint`. Provider-level settings are the baseline; per-model keys override them.

### Allowed provider/model `api` values

- `openai-completions`
- `openai-responses`
- `anthropic-messages`

Image generation (`openai-images`) merges `compat.extraBody` into its generation and JSON edit bodies, so provider-specific parameters (for example `watermark: false`) can be configured per model; multipart edit uploads receive scalar entries as form fields.

A model or `modelOverrides` entry may also use a runner API, which serves one model `kind`; `RUNNER_API_KINDS` in `packages/catalog/src/types.ts` lists them (for example `openai-images` serves `image`, `openai-embeddings` serves `embedding`, `openai-speech` serves `tts`). `web-search` is built in and cannot be named here, so neither can `kind: search`. `kind` defaults to the api's kind (`chat` for chat transports), and an explicit `kind` must be one its api serves. Chat transports serve `chat` and `tiny` (small models for the `tiny`, `memory`, and `judge` roles); `openai-responses` also serves `image`: on `openai-responses`, the image is generated through the Responses `image_generation` tool, carried by a GPT-5+ chat model on the same provider, instead of `/images/generations`. This moves discovered gateway models to the image role:

```yaml
providers:
   my-gateway:
      api: openai-responses
      discovery:
         type: openai-models-list
      modelOverrides:
         gpt-image-2:
            api: openai-images # kind: image, generated via /images/generations
         gpt-image-1.5:
            kind: image # stays on openai-responses, generated via the hosted image tool
```

A configured `kind`, explicit or implied by a runner API, outranks the bundled catalog's classification of the same id and survives `modelOverrides` and refreshes.

Loading models.yml checks a `modelOverrides` `kind` only against an api the file names: the override's own `api`, or that of a `models` entry with the same id. A built-in or discovered model gets its api later, so its override `kind` is checked against that api when the override applies; a kind the api does not serve is ignored and logged. An `api` override without `kind` takes a runner API's kind, keeps a kind the new api still serves, and otherwise makes the model `chat`. A `models` entry that redefines a built-in id on a different api follows the same rule, so redefining an image row on `openai-completions` makes it `chat`.

### Allowed auth/discovery values

- `auth`: `apiKey` (default), `none`, or `oauth`. `none` and `oauth` waive the custom-provider `apiKey` requirement, but `oauth` does not create credentials or register a login flow. It forces OAuth-style request shaping; a usable credential must come from stored auth, environment, or a configured key. Custom `anthropic-messages` models also use OAuth-style shaping when `auth` is omitted; set `auth: apiKey` for plain API-key shaping.
- `discovery.type`: `openai-models-list` or `proxy`.
- `discovery.injectV1`: optional boolean, default `true`, for `openai-models-list`. Set `false` to fetch the model list from `{baseUrl}/models` without injecting `/v1` — for gateways that root their OpenAI-compatible surface at a versioned path (e.g. `https://api.opper.ai/v3/compat`) where the forced `/v1/models` returns a different, smaller model list. Query strings in `baseUrl` are ignored, matching the default mode.
- `discovery.advertisedReasoning`: optional boolean, default `true`, for `openai-models-list` and `proxy`. Discovery reads what a `/v1/models` row states about its own reasoning surface (`supported_reasoning_levels` / `default_reasoning_level`, or the OpenRouter-style `reasoning: { supported_efforts, default_effort, mandatory }` object, plus a boolean `reasoning`, top-level or under `metadata`; a row sending both ladder shapes keeps the flat ladder and its default) and lets it outrank the bundled-reference guess, so a gateway that dispatches with its own catalog offers exactly the tiers its route accepts. A row that lists `none` gets `reasoningDisableMode: none-effort`, so a thinking-off request sends the off-switch instead of being clamped to the lowest tier. An advertised ladder also pins `defaultLevel` inside itself, so catalog policy cannot inject a tier the row omits. A row reporting `reasoning: false` overrides a reasoning-enabled reference for that id. Set the flag to `false` when an endpoint advertises levels its route rejects: discovery then builds each model's thinking surface from the bundled reference alone. A row that says nothing about reasoning is unaffected either way. Explicit `modelOverrides.<id>.thinking` and `compat.supportsReasoningEffort` still win over both.
- `transport`: `pi-native` only. When set, every model under that provider is sent to an `omp auth-gateway` compatible `baseUrl` via `POST /v1/pi/stream`; `apiKey` is the gateway bearer. The provider's model list is the gateway's: omp reads it from `GET /v1/pi/models`, so models the gateway discovered at runtime are selectable and models it cannot route disappear. A gateway without that route leaves the provider on the bundled list.
- `imageInputDecoder`: `stb` only. Set this on a custom model or `modelOverrides` entry when the serving backend uses an STB-compatible image decoder that cannot accept WebP; OMP converts attached and historical WebP images before provider dispatch.
- `imageCountBudget`: positive integer. Set this on a custom model or `modelOverrides` entry to state how many images one request to its host may carry. It replaces the catalog budget, which is `fallbackImageCountBudget` (default 5) for a provider no catalog rule names. A gateway in front of a vendor with a higher limit needs it: once a session holds more images than the budget, OMP drops the oldest ones, which changes the cached prompt prefix.
- `snapcompactShape`: `{ variant, frameSize? }`. Set this on a custom model or `modelOverrides` entry to choose the snapcompact frame shape its archive pages use, in place of the shape OMP picks for the model line. `variant` is a `snapcompact.shape` value other than `auto` (for example `11on16-bw`); `frameSize` is the frame edge in px, an integer from 64 to 2576, and defaults to the variant's own. The `snapcompact.shape` setting, when not `auto`, still wins, the frame is still shrunk to the host's `image-max-edge`, and billing estimates still follow the model.
- `tokenizer`: opt into a specific embedded local tokenizer when a proxy's model id is ambiguous or noncanonical. Allowed values: `claude-v3`, `claude-v47`, `claude-v5`, `claude-v5-sonnet`, `qwen3`, `deepseek-v3`, `kimi-k2`, `glm5`, `qwen2` (Qwen 2–3.0 and Xiaomi MiMo), `minimax` (MiniMax M1–M3.x), `llama4` (Llama 4 and Meta Muse), `cl100k` (OpenAI GPT-3.5 and GPT-4) and `o200k` (OpenAI GPT-5 and later). Omit it to use catalog identity policy; models without one count in o200k.

## Validation rules (current)

### Full custom provider (`models` is non-empty)

Required:

- `baseUrl`
- `apiKey` unless `auth: none` or `auth: oauth`
- `api` at provider level or each model

### Override-only provider (`models` missing or empty)

Must define at least one of:

- `baseUrl`
- `apiKey`
- `auth: none`
- `headers`
- `compat`
- `disableStrictTools: true`
- non-empty `modelOverrides`
- `discovery`
- `remoteCompaction`

### Discovery

- `discovery.timeoutMs` overrides that provider's runtime HTTP probe timeout in milliseconds. It must be a positive finite number.
- Without an override, model-list and proxy probes default to 10 s.
- `discovery` requires provider-level `api`, except `discovery.type: proxy` (per-model wire auto-detected).

### Remote compaction

`remoteCompaction` is independently sufficient for an override-only provider.
It supports `enabled`, `api`, `endpoint`, `model`, `v2StreamingEnabled`,
`v2Endpoint`, and `streamingEndpoint`.

See [compaction](./compaction.md).

### Model value checks

- `id` is required and non-empty; optional `name`, model `baseUrl`, `contextPromotionTarget`, and `compactionModel` must also be non-empty
- custom `models` entries require positive `contextWindow` and `maxTokens` when provided; the current auxiliary positivity check does not cover `modelOverrides`
- on both custom models and overrides, `maxContextWindow` must be a positive safe integer no smaller than `contextWindow` when both are set

### Unknown compatibility keys

Unknown keys in provider, model, and `modelOverrides` `compat` blocks produce non-fatal warnings: a notification at interactive startup, and a stderr line in print and RPC modes and when listing models (including JSON output; stdout is unchanged). Each warning names the config file and the dotted key path; model array entries use zero-based indices, as schema errors do. The configuration still loads and unknown keys are preserved for forward compatibility. A registry reports each unknown key path only once, even after forced refreshes or re-reading an unchanged file.

Known record-level keys, at the top level of `compat` and inside its `whenThinking` override, come from both the models.yml compatibility schemas and the runtime compatibility vocabulary (wire axes). The schemas validate only a curated subset, so a runtime-recognized key such as `streamFirstEventTimeoutMs` does not warn merely because the file schema omits it. A nested `whenThinking.whenThinking` still warns: a thinking override cannot contain another thinking override. Thinking and catalog axes belong outside `compat` and are not included. Other nested checking follows only schema-declared fixed-field objects, including routing blocks and `reasoningEffortMap`; open maps such as `extraBody` accept arbitrary keys and nested payloads. Runtime extension provider registrations are not checked against the file schema: they can register custom APIs with their own compatibility fields.

The runtime vocabulary is not filtered by the provider's `api`: a wire key that only another API family reads (for example an Anthropic-only key in an `openai-completions` provider) does not warn, even though it has no effect there.

### Command-resolved secrets

Provider `apiKey` values and provider/model `headers` values may start with `!` to read a secret from command stdout. Commands run asynchronously with a 10 s timeout; stdout is trimmed, and empty/failing commands are omitted. Loading or inspecting the catalog does not execute them: credentials resolve when a request or online credential probe needs them.

```yaml
providers:
   my-gateway:
      apiKey: "!op read op://dev/my-gateway/api-key"
      headers:
         X-Team-Key: "!bw get password omp-team-key"
```

Successful command outputs are cached for the process lifetime, and concurrent requests share an in-flight execution. Failures back off for 30 seconds. Refresh callers that request `refreshCommandCredentials` (including the model hub's explicit refresh) and 401 credential recovery invalidate the relevant cached API keys and headers; an ordinary catalog refresh does not. Runtime API-key overrides, including `--api-key`, take precedence over configured credentials.

## Merge and override order

ModelRegistry composition order:

1. Load `models.yml` / `models.yaml` to establish provider overrides, custom models, model overrides, and discovery configuration.
2. Load built-in models from `@oh-my-pi/pi-catalog` (`getBundledProviders` / `getBundledModels`), applying provider overrides and context policies.
3. Merge cached and runtime-discovered rows. Authoritative provider catalogs can replace their bundled chat roster.
4. Merge configured custom `models`, then extension-registered models:
   - a matching `provider + id` replaces transport metadata and patches defined model fields
   - otherwise append a model, filling omitted metadata from a bundled reference or local defaults
5. Collapse effort-tier variants, apply `modelOverrides`, and select configured extended windows.
6. Apply runtime provider overrides, discovery wire policies, and extension OAuth catalog projections.

Background discovery repeats the merge with custom definitions and model overrides applied after
the discovered rows, so explicit user configuration remains effective.

### Provider-model cache and static fingerprint

Cached per-provider model lists are persisted in `models.db` (schema version 13) as materialized
models. A materialization-policy stamp includes the application version, builder version, and
compiled-rule hash; incompatible rows are invalidated. Request-header values are never persisted
and must be restored from trusted local metadata or configuration.

`static_fingerprint` hashes the current static slice and merge policy. It is recomputed from the
array's current contents, not stored on the array. When a fresh authoritative cache matches and no
headers remain unresolved, `resolveProviderModels` can skip the full merge. Additive shared-catalog
caches still reapply static rows, and returned models pass through variant collapsing.
The model-manager default cache TTL is two hours (individual providers can override it);
non-authoritative snapshots use a five-minute retry interval.

### Catalog refresh

The bundled catalog remains the startup and offline baseline. Startup loads configuration and cached rows, materializing provider slices lazily; a local-only credential-scoped hydration pass precedes selector validation. Background refresh runs each discovery-enabled provider's endpoint discovery and persists the result in the model-cache database. Providers whose descriptors declare endpoint discovery authoritative use that result for their available chat roster.

Fresh cached snapshots avoid a network request. If refresh fails, OMP keeps the last usable cached snapshot and marks it stale; without a cache, it falls back to the bundled catalog. Provider discovery state records `source` (`bundled`, `provider`, or `cache`) and `fetchedAt` so callers can distinguish current remote data from an offline fallback.

## Provider and model identity

The registry retains concrete `provider` + `id` identities. Use an exact
`provider/modelId` selector when the same model id exists under multiple providers. Session state
and transcripts record the concrete provider/model that executed the turn.

Provider defaults vs per-model overrides:

- Provider `headers`, `compat`, and `remoteCompaction` are baselines.
- Model `headers` override provider header keys.
- `modelOverrides` can override model metadata (`name`, `api`, `kind`, `reasoning`, `thinking`, `input`,
  `imageInputDecoder`, `imageCountBudget`, `snapcompactShape`, `tokenizer`, `supportsTools`, `cost`, `promptCache`, `premiumMultiplier`, `voice`, `speechFormats`, `contextWindow`,
  `maxContextWindow`, `maxTokens`, `omitMaxOutputTokens`, `preferWebsockets`, `headers`, `compat`,
  `contextPromotionTarget`, `compactionModel`, and `remoteCompaction`).
- `compat` is deep-merged for nested routing blocks (`openRouterRouting`, `vercelGatewayRouting`,
  `extraBody`, and `whenThinking`).

## Prompt cache lifetimes

`promptCache` states how long the provider keeps a prompt cache entry alive for each retention tier
OMP can request (`short` is normally the default, unless an explicit retention setting or `PI_CACHE_RETENTION` overrides it). Values are seconds and are
estimates: providers publish ranges, so pick the conservative end.

```yaml
providers:
   my-gateway:
      modelOverrides:
         claude-sonnet-5:
            promptCache: { short: 300, long: 3600 }
```

An explicit `promptCache` replaces the model's catalog lifetimes rather than
merging with them: `promptCache: {}` disables warming for that model, and a
`short`-only value does not inherit a catalog `long` lifetime. For a matching
model, `modelOverrides.promptCache` has highest priority. A runtime-registered
model definition replaces the matching YAML `models` definition for lifetime
selection, even when the runtime `promptCache` is omitted: the actual effective
model's catalog defaults apply instead of the YAML lifetime. Without a runtime
replacement, the matching YAML lifetime applies, or catalog defaults if absent.

The ordinary `bun run gen:models` command recomputes bundled prompt-cache
lifetimes from current catalog policy; there is no separate cache-regeneration
command.

Factory Droid's Claude models have 5 min / 1 h lifetimes (`short: 300`, `long: 3600`) and
default to 5 min; `long` writes 1 h entries on upstreams that support it and stays 5 min elsewhere.
A model without a lifetime for the
retention tier actually used is never warmed; custom models and `modelOverrides` can opt in
with `promptCache` once the backing cache behavior is known. See `providers.cacheWarming` in
[Settings](./settings.md).

## Usage costs and time-based pricing

OMP estimates token costs from the selected provider/model's catalog pricing, preferring server-reported monetary costs when available. Completed messages retain their recorded costs: crossing a pricing boundary, switching models, or reopening a session does not reprice accumulated usage.

Some catalog prices change on a date. Gemini 4 Argon and Gemini 4 Carbon on `cursor` are estimated at $2 input / $0.10 cached input / $10 output per million tokens through 2026-11-30, and at Google's $4 / $0.20 / $20 list price from **2026-12-01 08:00 UTC** (midnight US Pacific). The request's timestamp picks the price, so a model loaded before the change prices later requests at the new rate without a catalog update, and the model browser and `omp models --json` show the price in force.

Local estimates use the assistant message's **request-start timestamp** to choose both the rate card and tariff for the whole request. This is OMP's estimation convention; providers do not generally specify how a request spanning a boundary is billed. When importing historical usage without recorded cost, the stats importer leaves scheduled pricing unpriced if no request timestamp can be recovered, rather than choosing a wall-clock tariff.

The status line's `cost` segment appends **↑** for peak or **↓** for off-peak pricing on the **currently active provider/model**, using the current wall clock. It refreshes at tariff boundaries even while idle; the arrow is not a label for the accumulated session total. Models without a peak/off-peak tariff, including dated price changes and explicit flat-price overrides, show no arrow.

An explicit model `cost` in `models.yml`, including `modelOverrides`, is a flat-price override and disables inherited time-based pricing for that model. Omitting `cost` preserves catalog pricing. `models.yml` does **not** configure a `timeBased` schedule; that metadata belongs to the catalog's [KDL pricing rules](../packages/catalog/src/compat/rules/README.md#time-based-pricing).

A new custom model in `models.yml` that omits `cost` inherits its bundled reference row's card,
schedule included. References are matched by model id and prefer larger context/output limits,
then complete cache pricing and first-party OpenAI rows. A same-provider, same-id custom entry
instead preserves the existing model's pricing when `cost` is omitted. Generic proxy and
OpenAI-model-list discovery keeps pricing local-unknown (zero) rather than borrowing upstream
prices.

## Runtime discovery integration

### Generic OpenAI-compatible discovery

`openai-models-list` reads `{baseUrl}/v1/models` by default (without adding a second `/v1`).
`discovery.injectV1: false` treats the configured URL as the complete API root. Reported
`max_model_len` wins over `context_length`. If both are absent, nested
`limits.max_input_tokens` and `limits.max_output_tokens` supply their sum as context only when both
are positive safe integers and the sum is safe. A valid `limits.max_output_tokens` independently sets the
chat output cap, clamped to the resolved context; an incomplete or invalid context pair does not
discard a valid output limit. Without it, a valid top-level `max_output_tokens`, then
`max_completion_tokens`, then `top_provider.max_completion_tokens`, then the generic `max_tokens`
sets the cap, ahead of any bundled-reference limit. Each spelling is validated on its own, so an
unusable value on one never suppresses a usable sibling. Otherwise, context and output follow the
existing native/reference/default fallback.
Silent endpoints can inherit bundled-reference limits, reasoning, and input modalities; unknown models
use 128,000 context and 32,768 output as generic chat defaults. Output caps are bounded by the resolved context;
Anthropic-routed models use an 8,192-token fallback output cap.

When neither configuration, discovery nor the catalog establishes reasoning support, thinking is
**unverified**, not disabled. The first request with a thinking level (including the session default)
runs small, separate capability probes before sending your turn. The requested level is tried first;
all six levels are tested in parallel. If that format fails, alternate effort, toggle or token-budget
formats are tried for the API. Probes contain only a fixed arithmetic question, never your conversation
or tools. They add requests and latency on the first use of an unknown model.

Accepted levels, request format and observed reasoning are saved in `models.db`, scoped to provider,
API, endpoint and wire model ID. Later turns reuse the result and clamp unsupported levels. Positive
results expire after 30 days; results with no reasoning controls expire after one day. Auth failures,
rate limits, outages and timeouts are inconclusive and are not saved as lack of support. Parameter
acceptance counts even if the provider returns no visible reasoning. Explicit capability settings,
including `reasoning: false`, take precedence over probing.

A row advertising only image output becomes an image-generation runner; embedding-only output
becomes an embedding runner. `speech` as the only output becomes a `tts` runner on `openai-speech`,
and `transcription` an `stt` runner on `openai-transcriptions`. Outputs come from the row's
modality arrays or OpenRouter's `architecture.modality` summary
(`text->speech`). Mixed outputs, a bare `audio` output (some gateways list TTS voices and music generators
alike as `text->audio`), and rows that declare no modalities remain chat models. These runners are
visible with `omp models --kind all`, not the default chat listing.

### Proxy discovery (`discovery.type: proxy`)

For Anthropic+OpenAI-compatible proxies (new-api / one-api / similar)
that expose both `/v1/messages` and `/v1/chat/completions` behind the same
host. Discovery hits `GET /v1/models` (10s timeout, OpenAI-style payload) and
derives each model's `api` from the entry's `supported_endpoint_types`:

- contains `"anthropic"` -> `api: anthropic-messages` (routes via `/v1/messages`)
- contains `"openai"` -> `api: openai-completions` (routes via `/v1/chat/completions`)
- otherwise -> falls back to provider-level `api`, or `openai-completions` when it is omitted

Provider-level `api` is **optional** with `discovery.type: proxy` because the
per-model wire is auto-detected. The Anthropic SDK strips a trailing `/v1`
from `baseUrl` before appending `/v1/messages`, so a single discovery `baseUrl`
(ending in `/v1`) round-trips correctly to both wires.

```yaml
providers:
   newapi-reseller:
      baseUrl: https://api.example.com/v1
      apiKey: xxxx
      authHeader: true # injects Authorization: Bearer for openai models
      disableStrictTools: true # most anthropic-fronted proxies reject `strict`
      discovery:
         type: proxy
```

### Extension provider registration

Extensions can register providers at runtime (`pi.registerProvider(...)`), including:

- model replacement/append for a provider
- custom stream handler registration for new API IDs
- custom OAuth provider registration
- `fetchDynamicModels` for a credential-aware live roster (a successful roster is cached for two hours; a failed or partial one is retried after five minutes)
- custom usage reporting and OAuth `modifyModels` projections reapplied after catalog rebuilds

## Auth and API key resolution order

When requesting a key for a provider, effective order is:

1. Runtime override (CLI `--api-key`)
2. Config override (`models.yml` `providers.<name>.apiKey`)
3. Stored OAuth credential (with refresh)
4. Login-sourced stored API key
5. Extension-registered config fallback (`keys.setConfig(..., { fallback: true })`)
6. Environment variable mapping (`COPILOT_GITHUB_TOKEN`, `CURSOR_ACCESS_TOKEN`, etc.)
7. Other stored API key, such as a broker-migrated copy

The fallback tier is for registered providers with their own login flow. Keys explicitly supplied
in `models.yml` belong to tier 2, not this fallback tier.

`models.yml` `apiKey` behavior:

- Value is first treated as an environment variable name.
- If the env var is unset or empty, the literal string is used as the token.

If `authHeader: true` and provider `apiKey` is set, models get:

- `Authorization: Bearer <resolved-key>` header injected.

Resolution does not fail for a missing variable: with `apiKey: MY_PROVIDER_API_KEY`
and `authHeader: true`, an unset or empty `MY_PROVIDER_API_KEY` produces
`Authorization: Bearer MY_PROVIDER_API_KEY`. Launchers using env-backed keys must
check that the variable is set and non-empty before starting OMP.

[Command-resolved secrets](#command-resolved-secrets) do not use this literal
fallback: a failing command or empty trimmed stdout resolves to no value, so it
does not add a derived bearer header.

Keyless providers:

- Providers marked `auth: none` and the internal `local` and `web` providers can be available without credentials.
- `ModelRegistry.getApiKey*` returns `kNoAuth` when a provider is keyless and no real credential source is configured; configured credentials still take precedence.

### Broker mode

When `OMP_AUTH_BROKER_URL` (or `auth.broker.url`) is set, the local SQLite credential store is replaced by `RemoteAuthCredentialStore`. Layers 3, 4, and 7 above (stored OAuth and API-key credentials) are served from a broker-supplied snapshot whose `refresh` tokens are redacted; expiry triggers `POST /v1/credential/:id/refresh` on the broker rather than a local refresh.

`AuthStorage.keys.setConfig` lets a `models.yml` `apiKey` win over a broker-resolved OAuth token without overriding a runtime `--api-key`. See [`auth-broker-gateway.md`](./auth-broker-gateway.md) for the full broker / gateway design and env surface (`OMP_AUTH_BROKER_URL`, `OMP_AUTH_BROKER_TOKEN`, `auth.broker.url`, `auth.broker.token`).

## Model availability vs all models

- `getAll()` returns chat models by default; `getAll("all")` includes every catalog kind.
- `getAvailable()` is also chat-only by default; a kind or `"all"` includes the corresponding runners.
- Availability excludes `disabledProviders` and requires a keyless provider or configured credential source. It does not execute secret commands or refresh OAuth tokens.

A model can exist in the registry without being available, and a configured credential can still
fail when resolved for a request.

## Runtime model resolution

### CLI and pattern parsing

`model-resolver.ts` supports:

- exact `provider/modelId`
- exact model id (provider inferred)
- fuzzy/substring matching for bare ids (`opus`, `gpt-5.2`); a `provider/modelId` selector must match exactly
- glob scope patterns in `--models` (e.g. `github-copilot/*`, `*sonnet*`)
- optional `:thinkingLevel` suffix (`off|minimal|low|medium|high|xhigh|max|auto|inherit`)
- optional `:speed` suffix on `--model`, `/model`, `/switch` and `^` mentions (`fast|ultrafast|slow|std`), before or after the thinking suffix (`opus:high:fast`): sets the model family's service tier to priority, ultrafast, or flex, or clears it with `std`; a speed the model cannot run is refused, and an exact literal model id still wins
- `@upstream` routing suffix on aggregator-gateway selectors (for example, `my-gateway/anthropic/claude-sonnet-5@anthropic:high`); an exact literal model id still wins

`--provider` is legacy; `--model` is preferred. An exact `provider/modelId` is unambiguous; bare ids
and fuzzy patterns are resolved against the available concrete models.

Resolution precedence for exact selectors:

1. exact `provider/modelId` reference
2. exact bare id (case-insensitive); when several providers carry the same id, a preference ranking picks the winner (see below)
3. retired effort-tier variant alias (collapsed catalog entries, e.g. `X`/`X-thinking` twins)
4. substring matching with an alias-vs-dated pick (bare ids only)

A `provider/modelId` selector whose provider is known stops after the exact phases: it never runs a similarly named sibling. A miss fails with `Model "…" not found`, which suggests up to three close ids from that provider. A configured default model that misses produces a warning naming it and the model that runs instead, unless a configured `retry.fallbackChains` entry takes over; a configured dictation model that misses warns the same way.

Glob scope patterns (used by `enabledModels` and CLI `--models`) run separately over concrete models after exact matching.

When a bare id matches models from multiple providers, preference order is:

1. recently used model variants
2. provider priority (`modelProviderOrder` setting, then built-in catalog provider priority)
3. recently used providers
4. registry order

### Initial model selection priority

At startup, the session model is chosen in this order:

1. explicit CLI `--model`
2. when a model scope is active (`--models` or `enabledModels`) and the session is not being resumed:
   - if the scope resolves at startup: the configured `default` role when it resolves within the scope; otherwise the first scoped model, except under `enabledModels` with a configured `default` (see the last case)
   - if a `--models` scope resolves to nothing at startup (its selectors name only models that extension or discovery providers register later): once those providers register, the `--models` selectors are tried in order; the `default` role is not consulted
   - if an `enabledModels` scope is empty at startup, or the configured `default` does not resolve in it yet: once extensions register, the `default` role is retried within `enabledModels`; when it still does not resolve, the choice falls through to the provider defaults below, restricted to `enabledModels`, which need not be the first listed model
3. saved default provider/model
4. known provider defaults among available models; a provider whose discovery marks the account's default model (`isProviderDefault`) uses it in place of its bundled `default-model`
5. first available model

The automatic fallback first restricts the pool to providers with concrete credentials (including
keyless providers) when any exist. Session restoration is handled separately and checks
that the saved model still exists and resolves a usable credential.

### Role aliases and settings

Model roles assign model selectors to workloads. Configure them under `modelRoles` in `config.yml`, not in `models.yml`; `models.yml` defines providers and model metadata.

Built-in roles are grouped in the model picker:

- **Chat roles:** `default`, `smol`, `slow`, `vision`, `plan`, `commit`, `tiny`, `memory`, `task`, `advisor`, and `widget`. The `tiny` and `memory` roles accept both ordinary chat models and `tiny` catalog models.
- **Model-kind roles:** `image`, `web`, `speech`, `dictation`, and `judge`. These select image generation, search/grounded chat, text-to-speech, speech-to-text, and judgment runners respectively. The `judge` role also accepts tiny and chat models.

`vision` and `image` are different workloads: `vision` selects a chat model for image analysis, such as `read screenshot.png?q=...`; `image` selects a model with catalog kind `image`. Assigning a model to `vision` does not give it image-input support: image questions additionally check that the model can send image input to its provider.

The `tiny` role selects lightweight models for background work such as session titles and, when `display.stepSummaries` is on, the one-line step captions built from each step's text and its tool calls and results; when unset, it resolves through `@smol`. The `memory` role resolves through `@tiny` when unset. The `widget` role writes the specs for background jobs' live widgets and resolves through `@smol` when unset. See [model settings](./settings.md#models) for configuration and fallback-chain examples.

Assigning a non-default role in `/models` normally saves its selector without switching the active conversation model. A workload uses the role when invoked; assigning `plan` does not itself enter plan mode, and calling `todo` does not itself select the plan model. While plan mode is active, changing the `plan` role reapplies its model. Assigning `default` normally also switches the active model, unless a higher-priority settings layer overrides the edited assignment. The session-only model picker changes the active model without rewriting role assignments.

Role aliases like `@smol` expand through `settings.modelRoles`; `*` selects `@default`. Quote `@` aliases in YAML values (`plan: "@slow"`). Chat-role values can append a thinking selector such as `:minimal`, `:low`, `:medium`, or `:high`; model-kind roles do not use chat thinking suffixes.

Role values can contain comma-separated selectors; selection uses the first available match,
not a per-request retry chain. Request-failure fallbacks are configured separately under
`retry.fallbackChains` (role, exact model, or provider-wildcard keys; see [Settings](./settings.md)).
Custom role names
can be introduced through `modelRoles`, `modelTags`, or `cycleOrder`; they use chat models.
Unset `smol` and `slow` inherit an explicitly configured `default` before their built-in priority
lists. The advisor uses an explicitly configured `slow`, otherwise its own strong-model priority
chain rather than inheriting the active conversation model.

If a role points at another role, the target model still inherits normally and any explicit suffix on the referring role wins for that role-specific use.

### Model presets

A model preset is a named snapshot of every role assignment plus `defaultThinkingLevel`, so you can swap a whole setup at once:

```text
/modelpreset save cheap      # save the current roles and thinking level
/modelpreset switch deep     # apply a saved preset
/modelpreset                 # pick one from a list (interactive)
/modelpreset list | delete <name>
```

Start a session on a preset without switching scopes with `omp --preset <name>`. The preset's roles and `defaultThinkingLevel` apply as runtime overrides for that run, nothing is written to config, and `--model`, `--smol`, `--slow` and `--plan` still win for the roles they name. An explicit `--thinking` or selector level outranks the preset's `defaultThinkingLevel`; so does the saved model and effort of a resumed session, which `--preset` does not re-apply. On a fresh session the preset's `defaultThinkingLevel` outranks the model's own default, matching `/modelpreset switch`. A preset defined by a project config routes the run but never widens the per-call model grants only the operator can grant. `--preset` is a reserved built-in flag name, so an extension flag of the same name no longer takes effect. A missing or malformed preset stops the launch with an error, and a bare `--preset` is a usage error.

In `/models`, press `s` in the Roles view to save the current setup under a name. Presets live under `modelPresets` in `config.yml`:

```yaml
modelPresets:
   deep:
      modelRoles:
         default: github-copilot/gpt-6.1-sol:high
         smol: github-copilot/claude-haiku-5.5
      defaultThinkingLevel: high
```

Switching writes roles the way the model picker does: into the scope chosen by `modelRoleStorage`, clearing roles the preset leaves out and replacing `--model`/`--smol` session overrides. The preset's `defaultThinkingLevel` is written to the global config. It then switches the active model to the resulting `default` (an automatic provider-default selection when the preset has none) and sets the session's thinking level from the `:level` suffix on that selector, or else the preset's `defaultThinkingLevel`; a `:inherit` suffix leaves the level the model switch set. When a preset's `default` model is unavailable, nothing is changed. Roles that another layer still decides — a `--config` file, a project config in `global` storage, or the global config in `project` storage — are listed in the switch message with the layer that wins, instead of being reported as switched. The same goes for a `defaultThinkingLevel` set by a project config or `--config` file: the session still switches to the preset's level, but the message names that layer, whose level returns on the next start.

When several config layers define a preset of the same name, the highest layer (command line, then `--config` file, then project config, then global config) wins whole: entries are never merged across layers, so a project `deep` that only sets `default` applies without the global `deep`'s other roles. A `null` entry in a `--config` file (or a command-line override) hides the preset from lists and switches; a `null` entry in a project config is ignored, so the global preset of that name still applies. Saving always writes the named entry to the global config and reports when a higher layer still takes precedence for that name.

Saving captures the effective assignments — including any `--model` session override — and the configured `defaultThinkingLevel`, not the session's live thinking level.

Related settings:

- `modelRoles` (record)
- `enabledModels` (scoped pattern list)
- `modelProviderOrder` (provider precedence when equivalent concrete choices share an id)

`modelRoles` stores model selectors such as `provider/modelId`; `enabledModels` and CLI `--models`
accept exact selectors, globs, and fuzzy matches. The resulting scope restricts chat models only
(Ctrl+P cycling, the startup model, chat roles in `/model`); judge, search, image, and speech
models stay available for their roles, so entries naming them are accepted but have no effect.

`enabledModels` and `disabledProviders` entries may also be scoped to a path prefix:

```yaml
enabledModels:
   - claude-sonnet-4-5
   - path: ~/projects/app
     models:
        - github-copilot/gpt-6.1-sol
disabledProviders:
   - factory-droid
   - path: ~/private
     providers:
        - cursor
```

String entries apply everywhere. Scoped entries apply when the current working directory is the configured path or one of its subdirectories. Use `path`, `paths`, `pathPrefix`, or `pathPrefixes`; use `models` for `enabledModels`, `providers` for either provider setting, or `values` for any of them.

## `/model` and `omp models`

Both surfaces keep provider-prefixed concrete models visible and selectable.

- `/model` / `/models` opens the model hub with role assignments and provider catalogs; the session-only picker changes the active model without saving a role assignment.
- `omp models` (default `ls` action) prints provider-grouped tables of available **chat** models; `--kind <kind>` selects another catalog kind and `--kind all` includes every kind.
- `omp models find <substring>` filters by provider, id, or name; `omp models refresh` forces an online catalog re-fetch ignoring the model cache TTL; a provider name doubles as an `ls` filter (e.g. `omp models github-copilot`).
- `ls` and `find` read metadata only: they never run `!command` API keys or headers, so a provider whose key comes from a command is still listed but its catalog is not re-fetched. Only `omp models refresh` runs those commands.
- Other flags: `--json`, `-e <path>` / `--extension <path>` (repeatable), `--no-extensions` (skip ambient discovery; explicit `-e` still loads), and `--config <overlay>` (repeatable).

JSON includes `provider`, `kind`, `id`, `selector`, `name`, limits, reasoning/thinking metadata,
declared `input`, and `cost`; it does not expose the model's transport `api`.

Selecting a provider row stores its explicit `provider/modelId`.

The table's `images` column reports what the transport will actually send, so a model whose images are
stripped (`compat.stripImageInput`, see [Image handling](#compatibility-and-routing-fields)) shows `no`
even when its spec declares `input: [text, image]`; `--json` keeps the declared `input`.

## Context promotion

Context promotion switches to an explicitly configured larger-context model before compaction.
It is attempted on context overflow errors and at pre-prompt or post-turn compaction thresholds.

Context promotion and [retry model fallback](./non-compaction-retry-policy.md) are independent.
Turning off **Auto-Promote Context** (`contextPromotion.enabled`) does not disable
`retry.fallbackChains`: provider errors still switch the active model while `retry.modelFallback`
is on, even when the fallback model happens to have a larger context window. To stop those
switches, set `retry.modelFallback: false`; same-model retries (`retry.enabled`) and automatic
compaction (`compaction.enabled`) are unaffected.

### Trigger and order

When a turn fails with a context overflow error (e.g. `context_length_exceeded`), `AgentSession` attempts promotion **before** falling back to compaction:

1. If `contextPromotion.enabled` is true, resolve a promotion target (see below).
2. If a target is found, switch to it and retry the request — no compaction needed.
3. If no target is available, fall through to auto-compaction on the current model.

### Target selection

Selection is explicit and model-driven:

1. `currentModel.contextPromotionTarget` (if configured)

Only the configured target is considered; context promotion does not automatically choose a larger same-provider/API sibling. The target must be available, differ from the current model, have a strictly larger known context window, and resolve a usable credential (`ModelRegistry.getApiKey(...)`).

### Persistence behavior

Promotion uses temporary switching (`setModelTemporary`):

- recorded as a `model_change` with the ephemeral role `"fallback"` (not a durable user model selection)
- does not rewrite saved role mapping

### Configuring promotion targets

Configure the target directly in model metadata via `contextPromotionTarget`.

`contextPromotionTarget` accepts either:

- `provider/model-id` (explicit)
- `model-id` (resolved within current provider)

Example (`models.yml`) for an explicit promotion target:

```yaml
providers:
   my-gateway:
      modelOverrides:
         small-context-model:
            contextPromotionTarget: my-gateway/large-context-model
```

Do not rely on a model-name-derived chain: configure the target explicitly or use a target supplied
by the provider's discovered metadata.

## Compatibility and routing fields

The `compat` block supplies sparse overrides to `packages/catalog/src/compat/resolve.ts`, after
endpoint detection and the KDL provider/model rules in `packages/catalog/src/compat/rules/`.
The YAML schema is constructed in `packages/coding-agent/src/config/models-config-schema-bundle.ts`.
The resolved shape depends on the model's API: `OpenAICompat` is the sparse OpenAI input type, while
chat-completions and Responses transports consume their corresponding resolved records from
`packages/catalog/src/types.ts`.

Endpoint-specific exceptions that interact with these fields are cataloged in [Provider endpoint constraints](./provider-endpoint-constraints.md).

`models.yml` supports the following keys (all optional; unset uses catalog rules and endpoint defaults).
Fields only affect APIs whose resolved compatibility record declares them:

Request shaping:

- `supportsStore` — emit `store: false` on requests. Default: auto (off for non-standard endpoints).
- `supportsDeveloperRole` — use the `developer` system role for reasoning models instead of `system`. Default: auto.
- `supportsMultipleSystemMessages` — preserve separate leading system/developer messages instead of coalescing them. Default: auto (known OpenAI-compatible hosted APIs preserve; strict-template/local hosts coalesce).
- `supportsUsageInStreaming` — send `stream_options: { include_usage: true }` to receive token usage on streaming responses. Default: auto (normally on, off for Cerebras hosts).
- `maxTokensField` — `"max_completion_tokens"` or `"max_tokens"`. Default: auto.
- `supportsToolChoice` — allow the `tool_choice` parameter. Default: auto. Set `false` for endpoints that 400 on `tool_choice` (e.g. DeepSeek when reasoning is on).
- `supportsForcedToolChoice` — accept a forced `tool_choice` that requires a specific tool. Default: auto. When `false`, a forced selector is downgraded to `auto` so the tool stays available for endpoints that reject forced tool calls (e.g. some thinking-required OpenAI-compatible models).
- `disableReasoningOnForcedToolChoice` — drop `reasoning_effort` / OpenRouter `reasoning` whenever `tool_choice` forces a call. Default: auto (Kimi/Anthropic-fronted endpoints).
- `disableReasoningOnToolChoice` — drop reasoning fields whenever any `tool_choice` is sent. Default: auto (DeepSeek reasoning models).
- `disableReasoningWithTools` — suppress reasoning when tools are present even without forced tool choice. Default: `false` unless catalog policy overrides it.
- `alwaysSendMaxTokens` — always send a max-token field when the caller did not provide one. Default: auto (Kimi-family models derive TPM limits from `max_tokens`).
- `strictResponsesPairing` — Responses-API tool-call/result history must be strictly paired. Default: auto (Azure OpenAI, GitHub Copilot).
- `statefulResponses` — enable or disable stored `previous_response_id` chaining for `openai-responses`. Enabling it sends `store: true` and delta input on later turns; disabling it replays full context with `store: false`. Precedence: call option > `PI_OPENAI_STATEFUL` > `compat.statefulResponses` > `compat.officialEndpoint` (on for official OpenAI, off elsewhere). This key does not enable `officialEndpoint` or official-only fields such as `text.verbosity`.
- `streamIdleTimeoutMs` — stream-watchdog idle-timeout floor in ms for slow reasoning hosts. Default: auto (GLM coding-plan hosts, direct DeepSeek reasoning).
- `streamMarkupHealingPattern` — recover leaked stream control markup with the `kimi`, `dsml`, `qwen`, or `thinking` grammar. Default: endpoint/model policy.
- `cacheControlFormat` — `"anthropic"` to include Anthropic-style prompt-cache markers in chat-completions payloads. Default: auto (OpenRouter `anthropic/*` models).
- `promptCacheSessionHeader` — request header that carries the prompt-cache key, so the host keeps a conversation on the worker holding its cached prefix (e.g. a runner-hint header on a KV-cache-aware host). Not sent when prompt caching is off. Default: unset.
- `sessionHeader` — request header that carries the conversation session id, sent even with prompt caching off. Default: unset. Setting either header stops the generic `x-session-id` that other OpenAI-compatible hosts receive.
- `supportsLongPromptCacheRetention` — host honors `prompt_cache_retention: "24h"` on the Responses API. Default: auto (api.openai.com).
- `supportsImageDetailOriginal` — allow the Responses API's nonstandard `detail: "original"` image
  mode where the endpoint supports it. Default: `true` for OpenAI, Azure OpenAI, and Codex;
  `false` for other hosts, including custom/local endpoints, xAI, and Copilot. Custom hosts receive
  `auto` for snapcompact frames and computer screenshots unless they opt in with
  `compat.supportsImageDetailOriginal: true`. An explicit `false` also overrides the known-host default.
- `supportsConfigurationUpdate` — let the Responses API change `reasoning.effort` mid-session through a `configuration_update` input item while the request-level effort stays pinned for prompt caching (GPT-6 Astra). Default: auto (`true` for `gpt-6-astra` on every host, `false` otherwise). Set `false` for custom `openai-responses` endpoints that reject the item type with HTTP 400; effort changes are then sent as the top-level `reasoning.effort` and no update items are emitted.
- `supportsSteering` — let a WebSocket Responses transport send `response.steer`, so a message typed while the model responds joins that response instead of waiting for the next request. Default: auto (`true` for the GPT-6 family). Set `false` for proxies that reject the event.
- `extraBody` — extra top-level fields merged into every request body (gateway hints, controller selectors, etc.).

Image handling:

- `stripImageInput` — drop image parts before an `openai-completions` request is encoded. The catalog's
  class rules set it for model lines that endpoints commonly serve as text-only (e.g. the DeepSeek class),
  independently of the provider's own `input` declaration, so a model can declare `input: [text, image]`
  and still send no image. Per-model `compat` is deep-merged over those rules and wins: set
  `stripImageInput: false` for an id whose endpoint really accepts `image_url` — a vision-augmenting
  proxy, for example. Default: auto (catalog class and provider rules). The Responses and Anthropic
  encoders ship the modalities the model declares, as does the `pi-native` transport (it forwards the
  original context to the gateway, so the guard never runs client-side and the `images` column reports
  the declared `input`).

Reasoning / thinking:

Custom models and overrides may define `thinking` with required `mode` and `efforts`, plus
`defaultLevel`, `effortMap`, `supportsDisplay`, and `requiresEffort`. Modes are `effort`, `budget`,
`google-level`, `anthropic-adaptive`, and `anthropic-budget-effort`. Efforts are ordered
`minimal|low|medium|high|xhigh|max`. Legacy `levels` or `minLevel`/`maxLevel` shapes are normalized to
`efforts`; explicit `efforts` wins over either.
`requiresEffort` defaults to auto-detection; set it to `false` only when the
configured backend has been verified to accept an explicit reasoning-off
request. This keeps the `:off` selector from being clamped to the lowest effort.

For a custom model with the default `thinkingFormat: openai`, `--thinking off`
has no explicit off payload on `openai-completions`: when `reasoning_effort` is
sent, it requests the first effort listed in `efforts`, even with
`requiresEffort: false` (for example, `efforts: [low, medium, high]` sends
`reasoning_effort: low`), so list efforts lowest-first. Turning reasoning off
requires a request shape the server treats as off: pick the dialect directly; for example,
`thinkingFormat: qwen-chat-template` sends
`chat_template_kwargs: { enable_thinking: false }`.

- `supportsReasoningEffort` — accept `reasoning_effort`. Default: endpoint/model policy; supported dialects can vary within a provider.
- `supportsReasoningParams` — whether request shaping may send reasoning params at all. Default: auto (off for GitHub Copilot chat-completions).
- `supportsReasoningSummary` — allow Responses reasoning summaries. Default: endpoint/model policy; set `false` for endpoints that reject `reasoning.summary`.
- `reasoningEffortMap` — partial map from internal effort levels (`minimal|low|medium|high|xhigh|max`) to provider-specific strings (e.g. Fireworks GLM maps `minimal -> "none"`).
- `thinkingFormat` — request shape for thinking: `"openai"` (`reasoning_effort`), `"openrouter"` (`reasoning: { effort }`), `"zai"` (`thinking: { type: "enabled" }`), `"kimi"` (`thinking: { type: "enabled", effort }`), `"qwen"` (top-level `enable_thinking`), `"qwen-chat-template"` (`chat_template_kwargs.enable_thinking`), or `"chat-template"` (the vLLM/SGLang template dialect: `chat_template_kwargs.thinking` and `chat_template_kwargs.enable_thinking` together, plus `chat_template_kwargs.reasoning_effort` for the selected effort). Default: endpoint/model policy, normally `"openai"`.
- `reasoningDisableMode` — escape hatch for the request `--thinking off` sends, when the one `thinkingFormat` implies does not turn the server's thinking off: `"omit"` or `"lowest-effort"` (no off payload; see above), `"none-effort"` (`reasoning_effort: "none"`), `"openrouter-enabled-false"` / `"cline-enabled-false"` (`reasoning: { enabled: false }`), `"venice-disable-thinking"` (`venice_parameters.disable_thinking`), `"zai-thinking-disabled"` (`thinking: { type: "disabled" }`), `"qwen-enable-thinking-false"` (top-level `enable_thinking: false`), `"qwen-template-false"` (`chat_template_kwargs.enable_thinking: false`), or `"chat-template-thinking-false"` (`chat_template_kwargs: { thinking: false, enable_thinking: false }`). Default: derived from `thinkingFormat`.
- `qwenTemplateReasoningEffort` — route the selected effort onto the Qwen 3.8+ chat template's `reasoning_effort` kwarg (`chat_template_kwargs.reasoning_effort`, plus the top-level field on the `qwen` dialect). Default: catalog policy. Set `false` for strict servers that reject unknown `chat_template_kwargs`; effort selections are then not sent for the Qwen dialects and the template runs at its own default.
- `reasoningContentField` — assistant field carrying chain-of-thought: `"reasoning_content"`, `"reasoning"`, or `"reasoning_text"`. Default: auto.
- `requiresReasoningContentForToolCalls` — assistant tool-call turns must round-trip the reasoning field. Default: endpoint/model policy (including DeepSeek, Kimi, and reasoning-enabled OpenRouter).
- `allowsSyntheticReasoningContentForToolCalls` — allow a placeholder reasoning field when a prior assistant tool-call turn lacks provider reasoning content. Default: endpoint/model policy; set `false` for providers that validate the exact reasoning value.
- `requiresAssistantContentForToolCalls` — assistant tool-call turns must include non-empty text content. Default: endpoint/model policy (including Kimi and direct DeepSeek reasoning).
- `whenThinking` — partial compat overrides applied only when a request actually engages thinking mode (deep-merged over the baseline compat).

Tool / message normalization:

- `requiresToolResultName` — tool-result messages need a `name` field (Mistral). Default: auto.
- `requiresAssistantAfterToolResult` — a user message after a tool result needs an assistant turn in between. Default: auto.
- `requiresThinkingAsText` — convert thinking blocks to text wrapped in `<thinking>` delimiters (Mistral). Default: auto.
- `requiresMistralToolIds` — normalize tool-call ids to exactly 9 alphanumeric chars. Default: auto.
- `supportsStrictMode` — accept the per-tool `strict` field on tool schemas. Default: conservative auto-detect per provider/baseUrl.
- `toolStrictMode` — `"all_strict"` forces strict on every tool, `"none"` forces it off; unset uses endpoint/model policy (normally mixed, all-strict on Cerebras hosts).

Gateway routing (only applied when `baseUrl` matches the gateway):

- `openRouterRouting.only` / `openRouterRouting.order` — provider routing on `openrouter.ai` (see <https://openrouter.ai/docs/provider-routing>).
- `vercelGatewayRouting.only` / `vercelGatewayRouting.order` — provider routing on `ai-gateway.vercel.sh` (see <https://vercel.com/docs/ai-gateway/models-and-providers/provider-options>).

Provider-level `compat` is the baseline; per-model `compat` is deep-merged on top, with
`openRouterRouting`, `vercelGatewayRouting`, `extraBody`, and `whenThinking` merged as nested objects.

### Anthropic compatibility (`anthropic-messages`)

For `anthropic-messages` models the runtime uses a separate `AnthropicCompat` shape
(`packages/catalog/src/types.ts`). The `models.yml` schema exposes the strict-tools opt-out as a
top-level provider field; inside `compat` it honors every shared key that also names an
`AnthropicCompat` field: `supportsContextManagement`, `supportsEagerToolInputStreaming`,
`supportsForcedToolChoice`, `supportsNoneToolChoice` (`false` sends `toolChoice: "none"` by omitting
`tools` and `tool_choice`, for endpoints that ignore `{ type: "none" }`), `allowAnthropicHeaderOverrides`, `requiresToolResultId`,
`replayUnsignedThinking`, `bedrockMessagesApi`, `stripImageInput`, and `streamIdleTimeoutMs`. Other Anthropic-side knobs
are supplied by built-in catalog metadata and are not configurable here — `applyCompatOverrides`
drops override keys the resolved shape does not declare.

`bedrockMessagesApi` shapes requests for Amazon Bedrock's Anthropic Messages API. OMP detects it
from a Bedrock `/anthropic` `baseUrl` (`bedrock-runtime` or `bedrock-mantle` hosts, including FIPS
and PrivateLink variants) under any provider id; set it to `true` for such a route behind a proxy, or
to `false` to opt a Bedrock URL out. These routes reject the tool `strict` field, so OMP drops it.

### Strict tool schemas (`disableStrictTools`)

Anthropic's API supports a `strict` field on tool definitions that forces the model to always follow the provided schema exactly. OMP enables it by default for a small allowlist of high-frequency built-in `anthropic-messages` tools (`python`, `edit`, and `find`) whose schemas fit Anthropic's strict grammar limits; other tools still send normalized schemas but omit `strict`. `bash` is left out: strict decoding fixes property order, so once a call has written `async`, the `timeout` declared before it can no longer be emitted.

Third-party endpoints that front the Anthropic API (cloud-hosted routes, self-hosted proxies) do not always implement this field and will reject requests that include it. Set `disableStrictTools: true` at the provider level to opt out of strict mode for the allowlisted tools:

```yaml
providers:
   anthropic-proxy:
      baseUrl: https://proxy.example.com/anthropic
      apiKey: ANTHROPIC_PROXY_API_KEY
      api: anthropic-messages
      disableStrictTools: true
      models:
         - id: claude-sonnet-4-20250514
           name: Claude Sonnet 4 (Proxy)
           input: [text, image]
           contextWindow: 200000
           maxTokens: 16384
           cost:
              input: 3.00
              output: 15.00
              cacheRead: 0.30
              cacheWrite: 3.75
```

`disableStrictTools` is a provider-level flag that applies to all models in the provider. It disables the Anthropic `strict` marker only for tools that OMP would otherwise mark strict; it does not change runtime tool argument validation. OMP can automatically retry without strict tools after Anthropic reports a strict-grammar-too-large error before the first streamed token, but proxies that reject the `strict` field for other reasons should set this flag explicitly.

Tool schemas going on the wire are normalized by the unified flow in
`packages/ai/src/utils/schema/normalize.ts` (Google/MCP dispatchers
plus the OpenAI strict-mode sanitize+enforce pipeline). See
[`ai-schema-normalize.md`](./ai-schema-normalize.md) for the strict-mode
edge cases (local `$ref` inlining, single-item `allOf` collapse,
`anyOf`-wrapper description hoist, enum/const primitive-type inference)
and the per-provider dispatcher mapping.

## Practical examples

### Local OpenAI-compatible endpoint (no auth)

```yaml
providers:
   local-openai:
      baseUrl: http://127.0.0.1:8000/v1
      auth: none
      api: openai-completions
      models:
         - id: Qwen/Qwen2.5-Coder-32B-Instruct
           name: Qwen 2.5 Coder 32B (local)
```

For a local OpenAI-compatible server with a discoverable `/v1/models` endpoint, prefer discovery instead of listing models by hand. Set `api` to the endpoint family your server actually exposes: `openai-completions` uses `/v1/chat/completions`; servers that expose `/v1/responses` need `openai-responses` instead.

```yaml
providers:
   local-server:
      baseUrl: http://127.0.0.1:8000/v1
      auth: none
      api: openai-completions
      discovery:
         type: openai-models-list
```

For multiple endpoints, use arbitrary provider IDs with the generic OpenAI-compatible discovery path. Set `auth: none` for local no-auth servers or `apiKey` for authenticated ones. Generic discovery reads `max_model_len` first and then `context_length`.

```yaml
providers:
   server-fast:
      baseUrl: http://host-a:8000/v1
      auth: none
      api: openai-completions
      discovery:
         type: openai-models-list
   server-long:
      baseUrl: http://host-b:8000/v1
      auth: none
      api: openai-completions
      discovery:
         type: openai-models-list
```

### Hosted proxy with env-based key

```yaml
providers:
   anthropic-proxy:
      baseUrl: https://proxy.example.com/anthropic
      apiKey: ANTHROPIC_PROXY_API_KEY
      api: anthropic-messages
      auth: apiKey
      authHeader: true
      disableStrictTools: true # if the proxy doesn't support strict tool schemas
      models:
         - id: claude-sonnet-4-20250514
           name: Claude Sonnet 4 (Proxy)
           reasoning: true
           input: [text, image]
```

### Override provider headers + model metadata

```yaml
providers:
   my-gateway:
      headers:
         X-Team: platform
      modelOverrides:
         claude-sonnet-4:
            name: Sonnet 4 (Gateway)
            compat:
               supportsStrictMode: false
```

## Legacy consumer caveat

Most model configuration now flows through `models.yml` / `models.yaml` via `ModelRegistry`.
Explicit `.json` / `.jsonc` paths remain supported when passed programmatically; the active agent
directory's `models.yml` takes precedence over `models.yaml`.

## Failure mode

If `models.yml` / `models.yaml` fails schema or validation checks:

- registry keeps operating with built-in models
- error is exposed via `ModelRegistry.getError()` and surfaced in UI/notifications
