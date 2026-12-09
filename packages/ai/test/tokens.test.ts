import { describe, expect, it } from "bun:test";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, OptionsForApi } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveApiKey } from "./oauth";
import { userMessage } from "./helpers/uai7";

// Resolve OAuth tokens at module level (async, runs before tests)
const githubCopilotToken = await resolveApiKey("github-copilot");

async function testTokensOnAbort<TApi extends Api>(llm: Model<TApi>, options: OptionsForApi<TApi> = {}) {
	const context: Context = {
		messages: [userMessage("Write a long poem with 20 stanzas about the beauty of nature.", Date.now())],
	};

	const controller = new AbortController();
	const response = stream(llm, context, { ...options, signal: controller.signal });

	let abortFired = false;
	let text = "";
	for await (const event of response) {
		if (!abortFired && (event.type === "text_delta" || event.type === "thinking_delta")) {
			text += event.delta;
			if (text.length >= 1000) {
				abortFired = true;
				controller.abort();
			}
		}
	}

	const msg = await response.result();

	expect(msg.stopReason).toBe("aborted");

	// OpenAI APIs only send usage in the final chunk, so when aborted they have no
	// token stats; Anthropic sends usage information early in the stream.
	if (llm.api === "openai-completions" || llm.api === "openai-responses") {
		expect(msg.usage.input).toBe(0);
		expect(msg.usage.output).toBe(0);
	} else {
		expect(msg.usage.input).toBeGreaterThan(0);
		expect(msg.usage.output).toBeGreaterThan(0);
		expect(msg.usage.cost.input).toBeGreaterThan(0);
		expect(msg.usage.cost.total).toBeGreaterThan(0);
	}
}

describe("Token Statistics on Abort", () => {
	const cases = [
		["github-copilot", "gpt-4o", githubCopilotToken, { apiKey: githubCopilotToken }],
		["github-copilot", "claude-sonnet-4", githubCopilotToken, { apiKey: githubCopilotToken }],
	] as const;
	for (const [provider, id, available, options] of cases) {
		it.skipIf(!available)(
			`${provider}/${id} (OAuth) reports abort usage`,
			() => {
				return testTokensOnAbort(getBundledModel(provider, id), options);
			},
			{ retry: 3, timeout: 30_000 },
		);
	}
});
