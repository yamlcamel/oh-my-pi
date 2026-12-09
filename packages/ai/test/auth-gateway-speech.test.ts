import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Gateway, startGateway } from "./helpers/tai7";
import { testModel } from "./helpers/uai7";

const openaiSpeech = testModel({
	id: "hexgrad/Kokoro-82M",
	api: "openai-speech",
	provider: "deepinfra",
	kind: "tts",
	baseUrl: "https://api.deepinfra.com/v1/openai",
	contextWindow: null,
	maxTokens: null,
});
const AUDIO = new Uint8Array([1, 3, 3, 7]);

let gw: Gateway;
beforeEach(async () => {
	gw = await startGateway({
		keys: { deepinfra: "deepinfra-secret" },
		models: [openaiSpeech],
		upstream: () => new Response(AUDIO, { headers: { "Content-Type": "application/octet-stream" } }),
	});
});
afterEach(() => gw.close());

describe("auth-gateway speech", () => {
	it.each([
		{
			name: "translates OpenAI speech JSON and returns raw MP3 bytes",
			request: {
				model: openaiSpeech.id,
				input: "Speak warmly",
				voice: "sky",
				response_format: "mp3",
				speed: 1.2,
				instructions: "Sound welcoming",
			},
			contentType: "audio/mpeg",
			upstream: {
				url: `${openaiSpeech.baseUrl}/audio/speech`,
				auth: "Bearer deepinfra-secret",
				json: {
					model: openaiSpeech.id,
					input: "Speak warmly",
					response_format: "mp3",
					voice: "sky",
					speed: 1.2,
					instructions: "Sound welcoming",
				},
			},
		},
	])("$name", async ({ request, contentType, upstream }) => {
		const response = await gw.post("/v1/audio/speech", request);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(contentType);
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(AUDIO);
		expect(gw.calls).toHaveLength(1);
		expect(gw.calls[0]).toMatchObject(upstream);
		expect(gw.calls[0].json).toEqual(upstream.json);
	});

	it.each([
		{
			name: "an unsupported response_format",
			request: { model: openaiSpeech.id, input: "No OGG", response_format: "ogg" },
			status: 400,
		},
		{
			name: "an unknown speech model",
			request: { model: "missing-voice-model", input: "Hello" },
			status: 404,
			message: "Unknown model: missing-voice-model",
		},
	])("rejects $name before dispatch", async ({ request, status, message }) => {
		const response = await gw.post("/v1/audio/speech", request);
		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({
			error: { code: status, type: "invalid_request_error", ...(message && { message }) },
		});
		expect(gw.calls).toHaveLength(0);
	});
});
