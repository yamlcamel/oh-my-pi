import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { isRetryableError } from "@oh-my-pi/pi-utils";
import { completionsModel, deltaStream, userContext } from "./helpers/tai8";

const CF_524_HTML = [
	"<!DOCTYPE html>",
	"<html>",
	"<head>",
	"<title>api.example.com | 524: A timeout occurred</title>",
	"<style>body{font-family:sans-serif;background:#fff;margin:0}</style>",
	"</head>",
	"<body>",
	"<script>window.__cf_beacon = { token: 'abc' };</script>",
	"<h1>A timeout occurred</h1>",
	"</body>",
	"</html>",
].join("\n");

function makeFetch(handler: (callIndex: number) => Promise<Response> | Response): FetchImpl & { calls: () => number } {
	let count = 0;
	const fn = async () => handler(count++);
	return Object.assign(fn, {
		preconnect: globalThis.fetch.preconnect,
		calls: () => count,
	});
}

function textOf(message: { content: Array<{ type: string; text?: string }> }): string {
	return message.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("");
}

const openaiModel = completionsModel({
	id: "gpt-test",
	provider: "openai",
	baseUrl: "https://api.openai.test/v1",
});
const noWait = async () => {};

describe("HTTP 524, HTML error stripping, and ECONNRESET handling", () => {
	it("strips mismatched closing tags inside script/style blocks and honors RetriesExhausted veto", () => {
		const trickyHtml =
			"<!DOCTYPE html><body><script>const x = '</style>'; leak();</script><p>Gateway timeout</p></body>";
		expect(AIError.summarizeHtmlErrorBody(trickyHtml, 524, "text/html")).toBe("Gateway timeout");
		// A capture cap can cut the body inside a script block: the tail stays noise, not summary text.
		const truncatedHtml = "<!DOCTYPE html><body><p>Gateway timeout</p><script>window.__cf_beacon = { token";
		expect(AIError.summarizeHtmlErrorBody(truncatedHtml, 524, "text/html")).toBe("Gateway timeout");

		const exhaustedErr = Object.assign(new Error("socket dropped"), {
			code: "ECONNRESET",
			errorId: AIError.create(AIError.Flag.Transient, AIError.Flag.RetriesExhausted),
		});
		expect(AIError.isProviderRetryableError(exhaustedErr)).toBe(false);
	});

	it("strips HTML boilerplate in OpenAI and Anthropic HTTP error capture while preserving JSON errors", async () => {
		const openaiHtml = await captureOpenAIHttpError(
			new Response(CF_524_HTML, { status: 524, headers: { "content-type": "text/html" } }),
		);
		expect(openaiHtml.message).toContain("524 api.example.com | 524: A timeout occurred");
		expect(openaiHtml.message).not.toContain("<!DOCTYPE html>");
		expect(openaiHtml.message).not.toContain("<style>");

		const anthropicHtml = await AIError.AnthropicApiError.fromResponse(
			new Response(CF_524_HTML, { status: 502, headers: { "content-type": "text/html" } }),
		);
		expect(anthropicHtml.message).toBe("502 api.example.com | 524: A timeout occurred");

		const anthropicJson = await AIError.AnthropicApiError.fromResponse(
			Response.json({ error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529 }),
		);
		expect(anthropicJson.code).toBe("overloaded_error");
		expect(anthropicJson.message).toContain("Overloaded");
	});

	it("classifies Google API error (524) text as status 524 and Flag.Transient", () => {
		const id = AIError.classify(new Error("Google API error (524): A timeout occurred"), "google-generative-ai");
		expect(AIError.status({ message: "Google API error (524): A timeout occurred" })).toBe(524);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
	});

	it("retries mid-stream pre-output ECONNRESET in streamOpenAICompletions", async () => {
		const errorStreamResponse = () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.error(Object.assign(new Error("Connection reset by peer"), { code: "ECONNRESET" }));
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);

		const openaiFetch = makeFetch(index =>
			index === 0 ? errorStreamResponse() : deltaStream([{ content: "Recovered OpenAI" }]),
		);
		const openaiResult = await streamOpenAICompletions(openaiModel, userContext(), {
			apiKey: "k",
			fetch: openaiFetch,
			providerRetryWait: noWait,
		}).result();
		expect(openaiFetch.calls()).toBe(2);
		expect(openaiResult.stopReason).toBe("stop");
		expect(textOf(openaiResult)).toBe("Recovered OpenAI");
	});

	it("treats code-only ECONNRESET and Connection reset by peer as retryable in fetch-retry unless status is 4xx", () => {
		expect(isRetryableError(Object.assign(new Error("socket dropped"), { code: "ECONNRESET" }))).toBe(true);
		expect(isRetryableError(new Error("Connection reset by peer"))).toBe(true);
		expect(isRetryableError(Object.assign(new Error("Connection reset by peer"), { status: 400 }))).toBe(false);
		expect(isRetryableError(Object.assign(new Error("tls record failure"), { code: "EPROTO" }))).toBe(true);
	});
});
