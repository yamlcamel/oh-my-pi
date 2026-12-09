// Alibaba DashScope speaks top-level `enable_thinking`. Strict-schema hosts (`additionalProperties: false`)
// reject it with a 400, so the `qwen` id pattern must not pick the DashScope format regardless of host.
import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { jsonFetch, spec } from "./helpers/ucatalog2";

const qwen = (provider: string, baseUrl: string, id = "qwen3-6-35b-a3b") =>
	spec("openai-completions", provider, id, { baseUrl, reasoning: true });

/** The JSON body a Chat Completions stream sends for `model` with the given reasoning options. */
async function captureBody(
	model: Model<"openai-completions">,
	options: { reasoning?: "high"; disableReasoning?: boolean },
) {
	const { fetch, calls } = jsonFetch(
		() => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
	);
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }] };
	for await (const _ of streamOpenAICompletions(model, context, { apiKey: "test", ...options, fetch })) {
		// drain
	}
	return JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
}

describe("Qwen thinking format per host", () => {
	// DashScope keeps top-level enable_thinking; NVIDIA NIM accepts the vLLM `chat_template_kwargs` convention;
	// Venice drives reasoning via `reasoning_effort`, detected by baseUrl even under a custom provider id.
	it.each([
		["alibaba-coding-plan", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3-6-35b-a3b", "qwen"],
		["nvidia", "https://integrate.api.nvidia.com/v1", "qwen/qwen3.5-397b-a17b", "qwen-chat-template"],
		["venice", "https://api.venice.ai/api/v1", "qwen3-6-35b-a3b", "openai"],
		["custom", "https://api.venice.ai/api/v1", "qwen3-6-35b-a3b", "openai"],
	] as const)("%s at %s resolves %s to %s", (provider, baseUrl, id, thinkingFormat) => {
		expect(resolveModelPolicy(qwen(provider, baseUrl, id)).compat.thinkingFormat).toBe(thinkingFormat);
	});

	it("Fireworks uses reasoning_effort with the lowest effort as off", () => {
		const { compat } = resolveModelPolicy(qwen("fireworks", "https://api.fireworks.ai/inference/v1", "qwen3.7-plus"));
		expect(compat).toMatchObject({ thinkingFormat: "openai", reasoningDisableMode: "lowest-effort" });
	});
});
