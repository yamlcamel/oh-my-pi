import { expect, it, spyOn } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { ResponsesWebSocketConnection } from "../src/providers/responses-websocket-connection";
import { chatSse, recordingFetch, responsesSse } from "./helpers/tai12";
import { gpt4oMini } from "./helpers/tai8";
import { userMessage } from "./helpers/uai7";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const context = { messages: [userMessage("Say hello")] };
const apiKey = "test-key";

it("routes Chat Completions requests through the custom fetch", async () => {
	const model = gpt4oMini;
	const { urls, fetch } = recordingFetch(() => chatSse("hi"));
	const result = await streamOpenAICompletions(model, context, { apiKey, fetch }).result();
	expect(result.stopReason).toBe("stop");
	expect(urls).toEqual(["https://api.openai.com/v1/chat/completions"]);
});

it("uses custom fetch for Responses without opening a WebSocket", async () => {
	const model = buildModel({
		id: "gpt-5-mini",
		name: "GPT-5 mini",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
	});
	const { urls, fetch } = recordingFetch(() => responsesSse("hi"));
	const connect = spyOn(ResponsesWebSocketConnection.prototype, "connect").mockImplementation(() => {
		throw new Error("A custom fetch without WS opt-in must not open a socket");
	});
	try {
		const result = await streamOpenAIResponses(model, context, { apiKey, fetch }).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "hi" }));
		expect(urls).toEqual(["https://api.openai.com/v1/responses"]);
		expect(connect).not.toHaveBeenCalled();
	} finally {
		connect.mockRestore();
	}
});
