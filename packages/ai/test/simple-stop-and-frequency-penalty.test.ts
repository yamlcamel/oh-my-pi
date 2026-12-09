import { describe, expect, it } from "bun:test";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { withOfficialAnthropicEndpoint } from "./helpers";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	completionsChunks,
	responsesChunks,
} from "./helpers/factory-droid";
import { testModel, userMessage } from "./helpers/uai7";

withOfficialAnthropicEndpoint();

const CONTEXT: Context = {
	messages: [userMessage("hi", 1)],
};

const STUB = "x";

async function routeGatewayRequest(
	model: Model<Api>,
	pathname: "/v1/chat/completions" | "/v1/messages",
	body: Record<string, unknown>,
	chunks: string[],
): Promise<{ status: number; upstream: CapturedRequest[] }> {
	const storage = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
	storage.keys.setRuntime(model.provider, STUB);
	const upstream: CapturedRequest[] = [];
	const router = createAuthGatewayRouter({
		storage,
		resolveModel: () => model,
		fetch: captureFetch(upstream, chunks),
	});
	try {
		const response = await router.route(
			new Request(`http://localhost${pathname}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
			"127.0.0.1",
		);
		await response.text();
		return { status: response.status, upstream };
	} finally {
		router.close();
		storage.close();
	}
}

async function projected(model: Model<Api>, chunks: string[], options: SimpleStreamOptions) {
	const requests: CapturedRequest[] = [];
	await streamSimple(model, CONTEXT, {
		apiKey: STUB,
		...options,
		fetch: captureFetch(requests, chunks),
	}).result();
	expect(requests).toHaveLength(1);
	return requests[0]!.body;
}

describe("simple request stopSequences and frequencyPenalty projection", () => {
	it("forwards OpenAI stop and frequency_penalty through auth-gateway completeSimple", async () => {
		const model = testModel({
			id: "gpt-4o-mini",
			name: "GPT-4o mini",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			contextWindow: 128_000,
			maxTokens: 16_384,
		});

		const { status, upstream } = await routeGatewayRequest(
			model,
			"/v1/chat/completions",
			{
				model: "openai/gpt-4o-mini",
				messages: [{ role: "user", content: "hi" }],
				stop: ["</end>", "HALT"],
				frequency_penalty: 0.6,
				stream: false,
			},
			completionsChunks("ok", "gpt-4o-mini"),
		);

		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.stop).toEqual(["</end>", "HALT"]);
		expect(upstream[0].body.frequency_penalty).toBe(0.6);
	});

	it("forwards Anthropic stop_sequences through auth-gateway streamSimple", async () => {
		const model = testModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
		});

		const { status, upstream } = await routeGatewayRequest(
			model,
			"/v1/messages",
			{
				model: "anthropic/claude-sonnet-4-5",
				max_tokens: 64,
				messages: [{ role: "user", content: "hi" }],
				stop_sequences: ["\n\nHuman:"],
				stream: true,
			},
			anthropicChunks("ok"),
		);

		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.stop_sequences).toEqual(["\n\nHuman:"]);
	});

	it.each([
		[
			"OpenAI reasoning",
			testModel({
				id: "gpt-5",
				api: "openai-completions",
				provider: "custom-proxy",
				baseUrl: "http://127.0.0.1:9/v1",
				reasoning: true,
				maxTokens: 32_000,
			}),
			"END",
		],
		[
			"OpenAI Responses",
			testModel({
				id: "gpt-4o-mini",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://api.openai.com/v1",
				contextWindow: 128_000,
				maxTokens: 16_384,
			}),
			undefined,
		],
	] as const)("retains stop/penalty capability filtering for %s", async (_name, model, stop) => {
		const chunks = model.api === "openai-responses" ? responsesChunks("ok") : completionsChunks("ok", model.id);
		const body = await projected(model, chunks, { stopSequences: ["END"], frequencyPenalty: 0.8 });
		if (stop) expect(body.stop).toBe(stop);
		else expect(body).not.toHaveProperty("stop");
		expect(body).not.toHaveProperty("frequency_penalty");
	});
});
