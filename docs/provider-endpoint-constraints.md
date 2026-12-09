# Provider endpoint constraints

Provider integrations are not interchangeable just because they speak an
OpenAI-shaped HTTP protocol. A request is shaped by four layers at once:

1. endpoint family: `openai-completions`, `openai-responses`, or
   `anthropic-messages`
2. gateway/auth surface: GitHub Copilot, or a gateway host such as OpenRouter or
   Vercel AI Gateway reached through a custom provider
3. model metadata and `compat` overrides
4. request context: tools, images, reasoning mode, stateful session, service tier

Use this page when adding a provider, adding a compat flag, or moving logic out
of a provider-specific branch. The goal is to encode endpoint constraints once,
at the narrowest layer that actually owns the behavior.

Related references:

- [Providers](./providers.md) — provider availability, credentials, custom providers
- [Model and Provider Configuration](./models.md) — `models.yml`, routing, and compat fields
- [Provider streaming internals](./provider-streaming-internals.md) — stream event normalization
- [Provider compat reference](./provider-compat-reference.md) — every compat flag, reasoning levels, tool handling per provider
- [Provider quirks](./provider-quirks.md) — per-provider special casings, stream behavior, auth/usage, catalog handling
- [Adding a provider](./adding-a-provider.md) — catalog/auth wiring for a new provider

## Baseline rules

- Prefer compat metadata over provider-name branches when behavior is model or
  endpoint configurable. Built-in policy is authored in
  `packages/catalog/src/compat/rules/`; `resolveModelPolicy` in
  `packages/catalog/src/compat/resolve.ts` layers API defaults, endpoint
  detection, the KDL cascade, then sparse model overrides/fixups. Thinking
  metadata resolves afterward.
- Keep transport mechanics transport-local. Responses websocket state, Responses
  item routing, and Chat Completions SSE decoding are protocol behavior, not
  generic compat flags.
- Scope fallbacks to the failing capability. A strict-tool failure should not
  disable unrelated features. A stale Responses chain should reset chain state,
  not disable Responses entirely.
- Do not emit defaults that alter gateway routing. OpenRouter is the known case
  for default `max_tokens`, but any gateway can treat optional fields as routing
  hints.
- Stop retrying after visible side effects. Once text or a tool call is visible
  to the user/session, retry policy must avoid duplicate output and duplicate
  tool execution.

## 1. Choose the endpoint family first

### OpenAI Chat Completions compatible

Preserve these differences instead of treating every host as stock OpenAI:

- `stream_options.include_usage` is only safe when compat says streaming usage
  is supported.
- `store: false` is accepted only by some hosts.
- max-output caps use either `max_tokens` or `max_completion_tokens`.
- stop sequences and frequency penalty live on this path among the current
  OpenAI-like endpoint set.
- OpenRouter-style reasoning and routing fields are not portable to other
  OpenAI-compatible hosts unless compat says so.

### OpenAI Responses compatible

Responses request shape is its own dialect:

- uses `input`, `instructions`, `store`, `prompt_cache_key`, optional
  `previous_response_id`, and `max_output_tokens`
- can default official OpenAI requests to stateful chaining with
  `previous_response_id` plus `store: true`
- third-party Responses proxies may reject native reasoning history, encrypted
  reasoning replay, or `previous_response_id`
- stream completion requires a recognized terminal event: `response.completed`,
  `response.incomplete`, or the compatible `response.done` envelope; a close
  before one of these fails instead of surfacing partial output as success
- transient stream failures can retry before replay-unsafe output; once such
  output is observed, the partial attempt is committed

## 2. Apply gateway and auth overlays

These constraints sit above the endpoint family. They affect auth, headers,
routing, model ids, or usage accounting. Gateway handling such as OpenRouter's
and Vercel AI Gateway's is selected by endpoint detection, so it applies when a
custom provider's `baseUrl` points at that host.

### GitHub Copilot

- The API key is parsed into an access token.
- Dynamic Copilot headers depend on messages/images.
- `premiumRequests` must survive usage population and replacement.
- Base URL may be resolved from the raw key.

### OpenRouter

- Adds attribution/cache headers.
- Supports routing suffixes such as `:nitro` and `:floor`.
- Appends a routing suffix only when the model id has no explicit suffix after
  the last provider path segment.
- Uses nested `reasoning` request fields.
- Routes providers through the OpenRouter `provider` object.
- Has special cache-write usage accounting.
- Has strict-tool fallback for Anthropic grammar-size failures.
- Omits catalog-default output caps unless the caller explicitly set one, except
  models with `alwaysSendMaxTokens`. This applies to both `max_tokens` and
  Responses `max_output_tokens`, so upstream routing is not biased.
- Streamed `usage.cost`, when present, overrides the catalog-based cost estimate.

### Vercel AI Gateway

- Routing preferences go under `providerOptions.gateway.only` and
  `providerOptions.gateway.order`.
- Chat Completions automatic caching uses `providerOptions.gateway.caching`.
- Responses uses top-level `caching: "auto"`, optional `cache_anchor_items`,
  and `cache_ttl`; a `1h` TTL requires long cache retention.
- Do not reuse OpenRouter's `provider` object.

## 3. Serialize request parameters by dialect

Check these before adding or forwarding a field:

- **Model id.** Some models resolve a wire id from reasoning effort.
  OpenRouter suffix handling is path-segment aware.
- **Max output tokens.** Kimi-family models may require a max-token field even
  when the caller did not set one. OpenRouter should omit catalog defaults unless
  explicit, except when `alwaysSendMaxTokens` requires a cap. Responses uses `max_output_tokens`; Chat Completions uses `max_tokens`
  or `max_completion_tokens`. `omitMaxOutputTokens` suppresses caps for proxies
  with unknown upstream limits; otherwise model and provider clamps apply.
- **Service tier.** Completions and Responses handle service tiers, but
  allowed values and pricing differ. Use resolved `model.serviceTierCost`
  metadata rather than a model-name pricing branch. OpenAI Responses falls back
  to 0.5× Flex/2× Priority.
- **Prompt cache/session.** OpenAI Responses uses `prompt_cache_key`.
  OpenRouter Responses uses `session_id`. Anthropic-style cache control requires `cache_control` on a
  text part.
- **Stateful chaining.** Official OpenAI Responses may chain by default.
  Third-party endpoints generally should not.

## 4. Map reasoning and thinking explicitly

Reasoning fields are not interchangeable.

### OpenAI-style `reasoning_effort`

- Effort values come from compat/model metadata.
- If reasoning is disabled but the host has no real off switch, map to the
  lowest supported effort rather than inventing an unsupported value.

### Responses `reasoning`

- Uses `reasoning: { effort, summary }`.
- Can include `reasoning.encrypted_content` for replay.
- xAI Grok models may require omitting `reasoning.effort`.
- When `forceReasoningOff` is set on a model with
  `requiresReasoningOffJuiceInstruction` (the GPT-5.6+ class policy), a trailing
  developer item `# Juice: <N> !important` is appended, with `N` mapped from
  the requested effort (`none`→0, `minimal`→2, `low`→4, `medium`→8, `high`→48,
  `xhigh`→112, `max`→960; default 8) — see `getJuiceValue` in
  `packages/ai/src/providers/openai-shared.ts` and the `forceReasoningOff`
  path in `packages/ai/src/providers/openai-responses.ts`.

### Conversation-stable effort

For models with `supportsConfigurationUpdate` (currently GPT-6 Astra),
Responses retains the conversation's request-level effort and encode
later changes as `configuration_update` input items. This needs session identity
and provider session state; standalone requests send their own effort directly.

### OpenRouter `reasoning`

- Uses nested `reasoning: { effort }`.
- Disabling reasoning must send `reasoning: { enabled: false }`; OpenRouter can
  otherwise default reasoning models into thinking.

### Z.AI / GLM

- Uses `thinking: { type: "enabled" }` or
  `thinking: { type: "disabled" }`.
- GLM 5.2 reasoning-effort models may also receive `reasoning_effort`.
- Chat Completions emits `tool_stream: true` only when tools are present and the
  resolved compat enables the Z.AI reasoning-effort dialect.

### Qwen

- One dialect uses top-level `enable_thinking`.
- Another uses `chat_template_kwargs.enable_thinking`; do not leak the
  top-level field onto strict NIM/vLLM/SGLang request schemas.
- Local Qwen replay can also require `preserve_thinking`. Models with
  `qwenTemplateReasoningEffort` map effort into the template kwargs (and the
  top-level field only on the compatible dialect).

### Anthropic-compatible format

- Use the model's thinking mode: budget thinking, adaptive thinking, or
  budget-plus-effort. Do not translate every model to a fixed token budget.
- Adaptive thinking uses Anthropic `thinking` and `output_config.effort`, not
  OpenAI-style `reasoning_effort`.
- Thinking Off is not universally `thinking.type: "disabled"`: models with
  `supportsBetweenToolsThinking` use `"between_tools"`; adaptive-only models
  omit the thinking field and use low effort.

### DeepSeek reasoning history

- DeepSeek-compatible reasoning models may require exact `reasoning_content`
  replay.
- Some variants require replay on every assistant turn, not only tool-call turns.
- Synthetic `"."` placeholders are acceptable for Kimi/OpenRouter-style compat,
  but not DeepSeek V4 exact replay.

### Reasoning plus tool choice

- DeepSeek reasoning models can reject `tool_choice` while thinking is enabled.
- Kimi can reject forced tool choice while thinking is enabled.
- Compat needs both policies: disable reasoning for any tool choice, and disable
  reasoning only for forced tool choice.

### xAI Grok through Responses

Grok models on the first-party host chat over `https://api.x.ai/v1/responses`.
Keep these independent:

- omit `reasoning.effort` unless the model is on the Grok effort-capable allowlist
- omit `reasoning.summary` (the host rejects it; do not fall back to `"auto"`)
- omit presence/frequency penalties (`/v1/responses` rejects them for every Grok model)
- include `reasoning.encrypted_content` on the request
- replay encrypted reasoning items on later turns

Some models reject only one of those fields; do not collapse them into one
"Grok mode" branch.

## 5. Normalize tools and schemas per endpoint

### Strict tools

Strict schemas are not a universal capability:

- some providers support strict tools
- some reject mixed strict/non-strict tools
- some reject strictified schemas
- OpenRouter Anthropic models can fail with “compiled grammar too large”

Retry-without-strict should be a compat recovery policy scoped to the current
session/provider path.

### Responses custom tools

Responses supports freeform custom grammar tools for `apply_patch`.
Custom grammar tools do not force request-level `parallel_tool_calls`. Responses
additionally:

- sanitizes schemas differently
- quarantines invalid enum/const schema contradictions
- repairs orphan tool outputs into assistant notes
- synthesizes placeholder outputs for orphan tool calls

### Tool choice

Before emitting `tool_choice`:

- confirm the endpoint supports it
- downgrade forced choice to `auto` if forced choice is unsupported
- drop `tool_choice: "none"` when no tools are emitted
- drop forced named tool choice if that named tool was filtered out
- when named objects are unsupported but `"required"` is supported, narrow the
  emitted tools to the named function before using `"required"`; otherwise
  another tool could satisfy the forced choice

### Anthropic history through Chat Completions proxies

- If history contains tool calls/results and `context.tools` is undefined, send
  `tools: []` as a sentinel.
- If `context.tools = []`, treat it as explicit opt-out and do not emit the
  sentinel.

### Mistral / Devstral

- Tool-call ids must be exactly 9 alphanumeric characters.
- Some flows need a synthetic assistant bridge after tool results before the next
  user message.

### Custom tool outputs

Responses must remember whether a call was `custom_tool_call`; the paired
output must then be `custom_tool_call_output`, not `function_call_output`.

### Native computer tools

Responses serializes supported native computer tools as
`{ type: "computer" }` and preserves native call/result metadata for replay.
Unsupported models use the offered computer tool as a normal function instead.

### MiniMax-compatible streaming arguments

Tool arguments can stream as objects instead of JSON strings. Deep-merge object
deltas, then emit one final concat-safe JSON delta.

## 6. Convert messages and replay history safely

- **System/developer roles.** Reasoning models may require `developer`. Hosts
  without that role use their supported system-role policy, not an unconditional
  downgrade to `user`. Some reject multiple system messages and need coalescing.
- **Responses system prompts.** Responses usually uses top-level `instructions`.
  Reasoning models that support `developer` put system prompts inline as
  developer messages.
- **Assistant content.** Some OpenAI-compatible backends mirror array content
  literally, so assistant content is normalized to a string. Tool-call replay may
  require `content: ""` or `content: "."` instead of `null`.
- **Thinking replay.** Some models want thinking as visible text. Others need a
  provider-specific reasoning field. Some permit synthetic placeholders; others
  need exact replay.
- **Vision.** If the model/provider cannot accept images, convert image input and
  tool-result images to placeholders. Some Qwen/Dashscope-compatible modes are
  text-only even when the high-level model is multimodal.
- **Native Responses history.** Native provider payload replay is model-bound.
  Strip or normalize foreign reasoning signatures. Shared code normalizes
  Responses pipe-separated tool ids, hashes foreign item ids, and can filter
  reasoning history.

## 7. Decode streams by provider behavior, not just schema

- **Generic OpenAI-compatible streams.** Keepalive chunks, role-only deltas, and
  empty `choices: []` are not progress. Idle watchdogs must not sleep forever
  because of them.
- **Mistral Medium 3.5-style content.** `delta.content` can be an array/object of
  text parts, not a string; normalize it to text.
- **DeepSeek via NVIDIA/native/proxies.** Some endpoints leak chat-template
  markers like `<｜...｜>` into visible content. Buffering is required because
  markers can be split across chunks.
- **DeepSeek/template-leak tool calls.** Some providers leak tool-call markup in
  text while also producing structured tool calls. Markup healing belongs in the
  stream decoder policy, not endpoint business logic.
- **MiniMax-M3 cumulative reasoning.** Reasoning deltas may be cumulative
  snapshots. Deduplicate by reasoning field signature.
- **Responses streams.** Route parallel items by `output_index`, `item_id`,
  call-id aliases, and prefixed `fc_` aliases. Tolerate missing
  `content_part.added` or `output_item.added`. Finalize pending tool calls at the
  terminal event.
- **Terminal behavior.** Chat Completions can break after `finish_reason` plus
  usage. Responses breaks on `response.completed`, `response.incomplete`, or
  `response.done`. Tool calls with `stop` promote to `toolUse`; executable
  token-limit-truncated calls can also promote from `length`. If no tool
  promotion applies, Responses `end_turn:false` sets
  `stopDetails: { type: "pause_turn" }` while retaining `stopReason: "stop"`.
  Responses hosted web search with no visible answer also pauses the turn.

## 8. Preserve usage and cost semantics

- OpenRouter `prompt_tokens_details.cache_write_tokens` is billed differently:
  subtract it from input tokens and emit it as cache-write usage.
- DeepSeek native `prompt_cache_miss_tokens` is the billed input portion, not a
  separate cache-write charge. Do not double-count it.
- GitHub Copilot `premiumRequests` must survive when usage is populated or
  replaced.
- OpenRouter `usage.cost` is authoritative when reported; preserve
  it rather than replacing it with catalog estimates.
- Service-tier pricing uses the served tier echoed by the response, falling back
  to the request only when absent.

## 9. Implement recovery at the right boundary

- **Strict tool fallback.** `400`/`422` schema or strict-tool failures should
  disable strict tools for the appropriate session scope and retry non-strict.
- **OpenAI Responses stateful fallback.** Stale, invalid, or unsupported
  `previous_response_id` resets chain state and retries with full context. Zero
  Data Retention disables chaining immediately.
- **Responses transient-stream retry.** Retry incomplete/transient streams only
  before replay-unsafe output has been observed; retain partial output and fail
  once the attempt is committed.

## 10. Checklist for a new constraint

Before adding a branch or compat field, answer these in order:

1. Is this endpoint-family behavior, gateway behavior, model behavior, or request
   context behavior?
2. Can it be represented by existing `compat` metadata?
3. If not, is a new compat field better than a provider-name branch?
4. Does the field need provider-level defaults, model-level overrides, or both?
5. Does it interact with tools, images, reasoning, stateful Responses chains, or
   service tier?
6. Can retry happen before visible text/tool calls only?
7. Does usage accounting still preserve cache reads/writes, billed input, service
   tier multipliers, and provider-specific counters such as Copilot
   `premiumRequests`?
