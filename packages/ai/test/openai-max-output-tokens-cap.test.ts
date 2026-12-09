import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { type Context, type Model, OPENAI_MAX_OUTPUT_TOKENS } from "@oh-my-pi/pi-ai/types";
import { testModel } from "./helpers/uai2";

// Output-token wire policy for OpenAI-family providers:
//   - Non-aggregator completions and responses clamp to OPENAI_MAX_OUTPUT_TOKENS (mirrors Anthropic's
//     cap) so a catalog maxTokens tracking the context window never overflows the upstream.
//   - OpenRouter omits default max token fields: it filters out any upstream whose output cap is below the request
//     (e.g. Cerebras GLM-4.7 ~40k), silently defeating provider routing. Explicit caller caps and Kimi
//     chat-completions via OpenRouter (TPM rate limits need max_tokens) are still sent.

const CAP = OPENAI_MAX_OUTPUT_TOKENS;
const ctx: Context = { systemPrompt: ["hi"], messages: [{ role: "user", content: "ping", timestamp: 0 }] };
const OPENROUTER = "https://openrouter.ai/api/v1";
const LOOPBACK = "http://127.0.0.1:8080/v1";
const LITELLM = "http://127.0.0.1:4000/v1";

type OutputApi = "openai-completions" | "openai-responses";
const model = (api: OutputApi, provider: string, id: string, baseUrl: string, maxTokens: number | null) =>
	testModel(api, provider, id, { baseUrl, maxTokens, reasoning: false, contextWindow: 131_072 }) as Model;

const RESPONSES_DONE = {
	type: "response.completed",
	response: {
		status: "completed",
		usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
	},
};
const COMPLETIONS_CHUNKS = [
	{ choices: [{ index: 0, delta: { content: "ok" } }] },
	{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
].map(chunk => ({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", ...chunk }));

/** The output-token cap a request for `target` sends, or undefined when the field is omitted. */
async function sentCap(target: Model, maxTokens?: number): Promise<unknown> {
	let body: Record<string, unknown> = {};
	const completions = target.api === "openai-completions";
	const fetch: FetchImpl = async (_url, init) => {
		body = JSON.parse(String(init?.body));
		const events = completions
			? [...COMPLETIONS_CHUNKS.map(e => JSON.stringify(e)), "[DONE]"]
			: [JSON.stringify(RESPONSES_DONE)];
		return new Response(events.map(e => `data: ${e}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const result = await streamSimple(target, ctx, {
		apiKey: "k",
		...(maxTokens === undefined ? {} : { maxTokens }),
		fetch,
	}).result();
	if (completions) expect(result.stopReason).toBe("stop");
	return completions ? (body.max_completion_tokens ?? body.max_tokens) : body.max_output_tokens;
}

describe("OpenAI-family output-token cap", () => {
	it("clamps openai-responses max_output_tokens to the 64k ceiling", async () => {
		expect(
			await sentCap(model("openai-responses", "openai", "gpt-4o-mini", "https://api.openai.com/v1", 200_000)),
		).toBe(CAP);
	});

	const glm = (api: OutputApi) => model(api, "openrouter", "z-ai/glm-4.7", OPENROUTER, 131_072);
	const cerebras = (maxTokens: number) =>
		model("openai-completions", "cerebras", "glm-4.7", "https://api.cerebras.ai/v1", maxTokens);
	it.each<[string, Model, number | undefined, number | undefined]>([
		["OpenRouter completions omits the default", glm("openai-completions"), undefined, undefined],
		["OpenRouter completions sends a caller cap", glm("openai-completions"), 2_048, 2_048],
		[
			"Kimi via OpenRouter still sends a cap",
			model("openai-completions", "openrouter", "moonshotai/kimi-k2.5", OPENROUTER, 131_072),
			undefined,
			CAP,
		],
		["non-aggregator completions clamp to the ceiling", cerebras(131_072), 131_072, CAP],
		["a request below the ceiling is never raised", cerebras(131_072), 8_000, 8_000],
		["a model maxTokens below the ceiling is respected", cerebras(32_000), 131_072, 32_000],
		[
			"loopback custom completions use model.maxTokens above 64k",
			model("openai-completions", "custom", "local-model", LOOPBACK, 131_072),
			131_072,
			131_072,
		],
		[
			"LiteLLM completions still clamp",
			model("openai-completions", "litellm", "local-model", LITELLM, 131_072),
			131_072,
			CAP,
		],
		[
			"local completions with null maxTokens keep the 64k fallback",
			model("openai-completions", "llama.cpp", "local-model", LOOPBACK, null),
			100_000,
			CAP,
		],
		[
			"loopback custom Responses use model.maxTokens above 64k",
			model("openai-responses", "custom", "local-model", LOOPBACK, 131_072),
			131_072,
			131_072,
		],
		[
			"LiteLLM Responses still clamp",
			model("openai-responses", "litellm", "local-model", LITELLM, 131_072),
			131_072,
			CAP,
		],
		[
			"local Responses with null maxTokens keep the 64k fallback",
			model("openai-responses", "llama.cpp", "local-model", LOOPBACK, null),
			100_000,
			CAP,
		],
	])("%s", async (_label, target, maxTokens, expected) => {
		expect(await sentCap(target, maxTokens)).toBe(expected);
	});
});
