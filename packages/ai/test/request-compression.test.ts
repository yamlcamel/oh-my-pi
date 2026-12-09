import { afterEach, describe, expect, it } from "bun:test";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import {
	resetRequestCompressionForTesting,
	wrapFetchForRequestCompression,
} from "@oh-my-pi/pi-ai/utils/request-compression";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { testModel } from "./helpers/uai7";

const COPILOT_URL = "https://api.individual.githubcopilot.com/chat/completions";
const COPILOT_BUSINESS_URL = "https://api.business.githubcopilot.com/chat/completions";
const LARGE_BODY = JSON.stringify({ messages: [{ role: "user", content: "hello world ".repeat(500) }] });

function model(provider: string, api: Api, baseUrl: string): Model {
	return testModel({
		id: "test-model",
		name: "Test Model",
		api,
		provider,
		baseUrl,
		contextWindow: 128000,
	});
}

const copilot = model("github-copilot", "openai-completions", "https://api.individual.githubcopilot.com");

interface Captured {
	body: RequestInit["body"];
	headers: Record<string, string | undefined>;
}

function captureFetch(responses: Response[]): { calls: Captured[]; fetch: FetchImpl } {
	const calls: Captured[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		calls.push({ body: init?.body, headers: init?.headers as Record<string, string | undefined> });
		return responses.shift() ?? new Response("{}", { status: 200 });
	};
	return { calls, fetch };
}

const post = (headers: Record<string, string> = { "Content-Type": "application/json" }) => ({
	method: "POST",
	headers,
	body: LARGE_BODY,
});

const decode = (body: RequestInit["body"], decoder: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array) =>
	new TextDecoder().decode(decoder(body as Uint8Array<ArrayBuffer>));

const copilotRejection = () =>
	Response.json({ error: { message: "Failed to read request body.", code: "invalid_request_body" } }, { status: 400 });
const proxyPage = (status: number) =>
	new Response("<html><body>Compressed uploads are blocked.</body></html>", {
		status,
		headers: { "Content-Type": "text/html" },
	});

afterEach(() => resetRequestCompressionForTesting());

describe("wrapFetchForRequestCompression", () => {
	it("zstd-compresses large bodies to the first-party Copilot API without disturbing other headers", async () => {
		const { calls, fetch } = captureFetch([]);
		await wrapFetchForRequestCompression(fetch, copilot)(COPILOT_URL, post());

		expect(calls[0].headers).toEqual({ "Content-Type": "application/json", "Content-Encoding": "zstd" });
		expect(decode(calls[0].body, Bun.zstdDecompressSync)).toBe(LARGE_BODY);
	});

	it("leaves proxies, unverified Copilot hosts, providers without rules, and tiny bodies uncompressed", async () => {
		const { calls, fetch } = captureFetch([]);
		await wrapFetchForRequestCompression(fetch, copilot)("https://gateway.example/copilot/chat/completions", post());
		await wrapFetchForRequestCompression(fetch, copilot)("https://copilot-api.acme.ghe.com/chat/completions", post());
		const relay = model("deepseek", "openai-completions", "https://api.deepseek.com");
		await wrapFetchForRequestCompression(fetch, relay)("https://api.deepseek.com/chat/completions", post());
		await wrapFetchForRequestCompression(fetch, copilot)(COPILOT_URL, { method: "POST", body: '{"model":"x"}' });

		expect(calls.map(call => call.body)).toEqual([LARGE_BODY, LARGE_BODY, LARGE_BODY, '{"model":"x"}']);
		expect(calls[0].headers).toEqual({ "Content-Type": "application/json" });
	});

	it("resends uncompressed after an encoding rejection and stops compressing for that host only", async () => {
		const { calls, fetch } = captureFetch([copilotRejection()]);
		const toCopilot = wrapFetchForRequestCompression(fetch, copilot);

		const response = await toCopilot(COPILOT_URL, post());
		await toCopilot(COPILOT_URL, post());
		await toCopilot(COPILOT_BUSINESS_URL, post());

		expect(response.status).toBe(200);
		expect(calls.map(call => call.headers["Content-Encoding"])).toEqual(["zstd", undefined, "gzip", "zstd"]);
		expect(calls[1].body).toBe(LARGE_BODY);
	});

	type RetryCase = [string, Model, string, () => Response[], number[], Array<string | undefined>];
	it.each<RetryCase>([
		["proxy HTML 403", copilot, COPILOT_URL, () => [proxyPage(403)], [200, 200], ["zstd", undefined, "gzip"]],
		["proxy HTML 415", copilot, COPILOT_URL, () => [proxyPage(415)], [200, 200], ["zstd", undefined, "gzip"]],
		[
			"proxy also denies the raw request",
			copilot,
			COPILOT_URL,
			() => [proxyPage(403), proxyPage(403), proxyPage(403)],
			[403, 403],
			["zstd", undefined, "zstd"],
		],
		[
			"raw request reaches a provider JSON error",
			copilot,
			COPILOT_URL,
			() => [
				proxyPage(403),
				Response.json({ error: { message: "Model not accessible." } }, { status: 403 }),
				proxyPage(403),
			],
			[403, 200],
			["zstd", undefined, "zstd", undefined],
		],
		[
			"Copilot rejects zstd but accepts fallback",
			copilot,
			COPILOT_URL,
			() => [copilotRejection()],
			[200, 200],
			["zstd", undefined, "gzip"],
		],
		[
			"Copilot rejects zstd and the raw request",
			copilot,
			COPILOT_URL,
			() => [copilotRejection(), copilotRejection()],
			[400, 200],
			["zstd", undefined, "zstd"],
		],
	])("selects next encodings when %s", async (_name, model, url, responses, statuses, encodings) => {
		const { calls, fetch } = captureFetch(responses());
		const send = wrapFetchForRequestCompression(fetch, model);
		expect([(await send(url, post())).status, (await send(url, post())).status]).toEqual(statuses);
		expect(calls.map(call => call.headers["Content-Encoding"])).toEqual(encodings);
		for (const [index, encoding] of encodings.entries()) {
			const body = calls[index]?.body;
			const plain =
				encoding === "gzip"
					? decode(body, Bun.gunzipSync)
					: encoding === "zstd"
						? decode(body, Bun.zstdDecompressSync)
						: body;
			expect(plain).toBe(LARGE_BODY);
		}
	});

	it("surfaces unrelated 400s once, with the error body still readable", async () => {
		const error =
			'{"error":{"message":"prompt token count exceeds the limit","code":"model_max_prompt_tokens_exceeded"}}';
		const { calls, fetch } = captureFetch([new Response(error, { status: 400 })]);

		const response = await wrapFetchForRequestCompression(fetch, copilot)(COPILOT_URL, post());

		expect(calls).toHaveLength(1);
		expect(await response.text()).toBe(error);
	});
});
