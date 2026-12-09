# web_search

> Run one web query through the hosted search of a chat model and return the first usable answer/sources, with optional citations.

## Source

- Entry: `packages/coding-agent/src/web/search/index.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/web-search.md`
- Key collaborators:
   - `packages/coding-agent/src/web/search/provider.ts` — lazy registry of the grounding backends; failure formatting.
   - `packages/coding-agent/src/web/search/types.ts` — unified `SearchResponse` / `SearchProviderError` types.
   - `packages/coding-agent/src/ui/tools/web-search.tsx` / `packages/coding-agent/src/web/search/provider-types.ts` — transcript rendering and shared response/provider types.
   - `packages/coding-agent/src/web/search/providers/base.ts` — provider interface and shared params contract.
   - `packages/coding-agent/src/web/search/providers/utils.ts` — hard timeout, reasoning effort, HTTP error classification.
   - `packages/coding-agent/src/web/search/query.ts` — Google-style query parsing, provider syntax formatting, and lenient result filtering.
   - `packages/coding-agent/src/web/search/providers/anthropic.ts` — Claude `web_search` grounding (Anthropic Messages API, including GitHub Copilot Claude models).
   - `packages/coding-agent/src/web/search/providers/openai.ts` — OpenAI Responses `web_search` grounding (GPT-5+ models on `openai-responses`, including GitHub Copilot).
   - `packages/coding-agent/src/cli/web-search-cli.ts` — `omp q` / `omp web-search`.
   - `packages/coding-agent/src/tools/index.ts` — built-in tool registration and enable flag.

## Inputs

| Field                | Type                                   | Required | Description                                                                                                                                                                                                                                                                                                        |
| -------------------- | -------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `query`              | `string`                               | Yes      | Raw query. The parser recognizes `site:`/`-site:`, `after:`/`before:`, `inurl:`, `intitle:`, `intext:`, `filetype:`, `lang:`/`language:`, quoted phrases, exclusions, `OR`, and directive aliases. Backends map these to native filters or supported syntax; body/language directives are not central source filters. |
| `recency`            | `"day" \| "week" \| "month" \| "year"` | No       | Relative time filter. Both grounding backends ignore it.                                                                                                                                                                                                                                                           |
| `limit`              | `number`                               | No       | Max results to return; a local cap on parsed sources when `num_search_results` is absent.                                                                                                                                                                                                                          |
| `max_tokens`         | `number`                               | No       | Token cap passed through by Anthropic (`max_tokens`) and OpenAI Responses (`max_output_tokens`).                                                                                                                                                                                                                   |
| `temperature`        | `number`                               | No       | Passed through only by Anthropic models that support sampling parameters.                                                                                                                                                                                                                                          |
| `num_search_results` | `number`                               | No       | Local cap on parsed sources/citations, taking precedence over `limit`.                                                                                                                                                                                                                                             |

The schema does not impose integer, positivity, or range constraints on numeric fields; backends apply their own caps. The built-in tool is read-approved, strict-schema, and discoverable.

## Outputs

The tool returns a single text content block plus structured `details`.

- `content`: `[{ type: "text", text: string }]`
- `details`: `SearchResultDetails` from `packages/coding-agent/src/web/search/types.ts`
   - `response: SearchResponse`
   - `error?: string`
   - `failures?: SearchFailureDetail[]`: the candidates that failed, in chain order, on a fallback answer and on the all-failed result; absent when nothing failed. Each entry is `{ provider, label, reason, status? }`: `provider` is the grounding id (the catalog model id when the backend never loaded), `reason` the flattened, 240-character-capped text the fallback note quotes, and `status` the HTTP-style status the error carried.

`text` is produced by `formatForLLM()` in `packages/coding-agent/src/web/search/index.ts`. Notes (fallback, relaxed constraints, synthesized answer) are emitted first:

- If `response.answer` exists, it is emitted first.
- If sources exist, one entry per source follows (the `## Sources` header with a source count is emitted only when an answer was also produced):
   - `[n] <title> (<formatted age or published date>)`
   - `    <url>`
   - optional snippet line truncated to 240 chars.
- If citations exist, a `## Citations` section follows with URL/title plus optional cited text truncated to 240 chars.
- If search queries exist, a `Search queries: <n>` section follows, capped to the first 3 queries and 120 chars each.

Failure output is not thrown at the tool boundary when backends are unavailable or attempts fail. Instead the tool returns:

- `content[0].text = "Error: ..."`
- `details.response.provider = <last attempted provider> | "none"`
- `details.error = ...`
- `details.failures = [...]`, one entry per failed candidate (absent when no model matched, since nothing ran)

Streaming: none. `WebSearchTool.execute()` forwards its `AbortSignal` into `executeSearch()`, which passes it to the backend. If the signal is aborted during fallback handling, `throwIfAborted(signal)` rethrows the cancellation instead of returning an `"Error: ..."` text result.

Each backend transport receives a hard timeout from `providers.webSearchTimeoutSeconds` (default `60`, maximum `300`). When a transport exceeds the ceiling, the chain records the failure and advances to the next candidate. The setting is not a whole-chain deadline.

## Flow

1. `WebSearchTool.execute()` delegates to `executeSearch()`.
2. `executeSearch()` builds the candidate pool with `roleCandidatePool("web", …)`: the `web/hosted` placeholder plus available chat models that declare a `webSearch` grounding (`anthropic` or `openai`). It then orders candidates:
   - if `params.model` is set (not in the model-facing schema; `omp q --model <selector>` sets it), that selector resolves to at most one candidate, marked explicit;
   - otherwise `resolveRoleChain("web", …)` yields the `web` role chain (`modelRoles.web`, then `retry.fallbackChains.web`, else the built-in default `web/hosted`).
3. `web/hosted` expands to the active model's same-provider `webSearchModel` swap when the host exposes it, then the active model itself, retaining only models with a grounding. A failed swap falls through to the active model. An unexpandable placeholder is skipped automatically or fails explicitly (`The session model has no web search grounding.`).
4. Each candidate lazily loads its grounding backend (`anthropic`, `openai`). Explicit candidates use `isExplicitlyAvailable()`, automatic ones `isAvailable()`; unavailable explicit candidates record a failure while automatic ones are skipped.
5. If no candidate was available and none failed, `executeSearch()` returns `Error: No web search model configured.` (or `No web search model matches selector "<model>".`) with `details.response.provider = "none"`.
6. The backend receives the query, the parsed structured query, `limit`, `recency`, `temperature`, `maxOutputTokens`, `numSearchResults`, `timeoutMs`, the system prompt from `packages/coding-agent/src/prompts/system/web-search.md`, and the candidate's thinking level (OpenAI sends it as `reasoning.effort`, clamped to the model's levels).
7. Responses without sources or citations are rejected with status `204` (a host that drops the hosted search tool still answers from the model's weights). `applyQueryConstraints()` then post-filters sources: scope directives (`site:`, `inurl:`, exclusions) always hold and also filter citations; other dimensions relax with a leading `Note: no results matched ...` when they would remove every result. A synthesized answer is labelled as such.
8. If a backend throws, `executeSearch()` records the error and tries the next candidate sequentially. A candidate that answered HTTP `429` is skipped by the automatic chain for 5 minutes.
9. After all candidates fail, `formatSearchProviderFailure()` normalizes each error (Anthropic `404` → `Anthropic web search returned 404 (model or endpoint not found).`; `401`/`403` → `<Provider> authorization failed ...`). With more than one failure the message is `All web search providers failed: <provider/error>; ...`.

## Backends

- **Anthropic** — `packages/coding-agent/src/web/search/providers/anthropic.ts`
   - Models: Claude models whose catalog class declares `web-search "anthropic"` (for example `github-copilot/claude-sonnet-4.5`).
   - Availability: credentials for the selected model's provider, or `ANTHROPIC_SEARCH_API_KEY` when that provider is `anthropic`. Endpoint and configured headers come from the selected model; GitHub Copilot tokens are parsed for their API endpoint and sent with Copilot headers.
   - Querying: Messages API with the `web_search` server tool. `max_tokens` passes through (default `4096`); `temperature` only for models that accept sampling parameters.
   - Output may include `answer`, `sources`, `citations`, `searchQueries`, `usage.searchRequests`, `model`, `requestId`.
- **OpenAI Responses** — `packages/coding-agent/src/web/search/providers/openai.ts`
   - Models: GPT-5+ models on the `openai-responses` API whose catalog class declares `web-search "openai"` (for example `github-copilot/gpt-6.1-sol`).
   - Availability: non-OAuth credentials for the selected model's provider through the model-registry resolver.
   - Querying: non-streaming POST to `<model.baseUrl>/responses` with hosted `web_search`. `site:` hosts map to `filters.allowed_domains`; other directives are re-emitted in the query. A generated answer is rejected unless the response includes a `web_search_call`.
   - `providers.openaiExternalWebAccess: false` adds `external_web_access: false` to the tool (cached index only).
   - `num_search_results ?? limit` hard-caps parsed sources/citations locally (default `10`, max `100`).

## CLI

`omp q "<query>"` (alias `omp web-search`) resolves the configured `default` model role and passes it as the session model, so the default `web/hosted` entry searches through that model. `--model <selector>` pins one candidate (for example `--model github-copilot/gpt-6.1-sol`); `--recency`, `--limit`, and `--compact` map to the tool parameters and rendering.

## Side Effects

- Network: one HTTPS request per attempted candidate to the selected model's own endpoint.
- Session state: a module-global backend-instance cache in `packages/coding-agent/src/web/search/provider.ts`; reported token usage is journaled to the session usage ledger.
- `packages/coding-agent/src/tools/index.ts` gates tool availability behind `web_search.enabled`.

## Limits & Caps

- `formatForLLM()` truncates snippets and citation text to 240 chars and emits at most 3 search queries of 120 chars each.
- OpenAI local sources/citations cap: default `10`, max `100`.
- Anthropic default `max_tokens`: `4096`.
- Per-transport timeout: `providers.webSearchTimeoutSeconds` (default `60`, max `300`).

## Errors

- No candidate: a normal tool result with `Error: No web search model configured.` (or the selector / `--offline` variants).
- All candidates failed: a normal tool result with `Error: ...` naming each failure.
- Backends throw `SearchProviderError(provider, message, status)` for HTTP or protocol failures; missing Anthropic credentials throw a plain `Error`.

## Notes

- The model-facing schema does not expose a provider or model; CLI/internal callers can pin one through `SearchQueryParams.model`.
- `SEARCH_PROVIDER_LABELS` in `packages/coding-agent/src/web/search/provider-types.ts` is the id→label registry for the grounding backends. Selection itself lives only in the `web` model role.
- Under `--offline`, only candidates on the session model's provider run.
