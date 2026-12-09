import { afterEach, describe, expect, test } from "bun:test";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, OptionsForApi, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { simplePayload as captureSimple } from "./helpers/uai4";
import { userMessage, testModel } from "./helpers/uai7";
import { capturePayload } from "./helpers/uai8";

// Whether a model accepts `temperature`/`top_p` is a property of the model
// lineage, not of the provider serving it: GPT-5+/GPT-6 and adaptive Claude
// reject them with a 400 on every host. Class
// rules assign `supportsSamplingParams` on every compat record, and the
// stream entry points drop sampling options when it resolves `false`.

const context: Context = { messages: [userMessage("hi")] };

const sampling = { temperature: 0, topP: 0.9, topK: 40, frequencyPenalty: 1 };
const wire = (payload: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(payload));
function simplePayload(model: Model<Api>) {
	return captureSimple(model, context, {
		...sampling,
		maxTokens: 16,
	}).then(wire);
}

afterEach(() => {
	clearCustomApis();
});

describe("sampling params are gated by model, on every provider", () => {
	test("native OpenAI chat sends temperature and top_p, but not the non-standard top_k", async () => {
		const model = testModel({
			id: "gpt-4o-mini",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
		});
		const payload = await simplePayload(model);
		expect(payload).toMatchObject({ temperature: 0, top_p: 0.9 });
		expect(payload).not.toHaveProperty("top_k");
	});

	test("a custom API adapter receives no sampling options, including frequencyPenalty", () => {
		let received: SimpleStreamOptions | undefined;
		registerCustomApi("sampling-gate-test", (_model, _context, options) => {
			received = options;
			return new AssistantMessageEventStream();
		});
		const model = testModel({
			id: "gpt-5",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
		});
		void streamSimple({ ...model, api: "sampling-gate-test" }, context, {
			...sampling,
			presencePenalty: 1,
		});
		expect(received).toBeDefined();
		expect(received).not.toHaveProperty("temperature");
		expect(received).not.toHaveProperty("topP");
		expect(received).not.toHaveProperty("topK");
		expect(received).not.toHaveProperty("frequencyPenalty");
		expect(received).not.toHaveProperty("presencePenalty");
	});

	test("an explicit compat override re-enables sampling for a custom endpoint", async () => {
		const model = testModel({
			id: "gpt-5",
			api: "openai-completions",
			provider: "custom-proxy",
			baseUrl: "http://127.0.0.1:9/v1",
			reasoning: true,
			maxTokens: 32_000,
			compat: { supportsSamplingParams: true, samplingParameters: ["temperature", "top_k"] },
		});
		const payload = await simplePayload(model);
		expect(payload).toMatchObject({ temperature: 0, top_k: 40 });
		expect(payload).not.toHaveProperty("top_p");
	});

	test("the non-simple stream() entry applies the same gate", async () => {
		const model = testModel({
			id: "gpt-5",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
		});
		const options: OptionsForApi<"openai-completions"> = { apiKey: "test-key", maxTokens: 16, temperature: 0 };
		const payload = await capturePayload(stream<"openai-completions">, model, context, options);
		expect(wire(payload)).not.toHaveProperty("temperature");
	});
});
