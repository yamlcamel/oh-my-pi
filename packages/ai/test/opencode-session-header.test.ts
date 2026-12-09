import { describe, expect, it } from "bun:test";
import { completeSimple, type SimpleStreamOptions, stream } from "@oh-my-pi/pi-ai";
import { buildAnthropicClientOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	type OpenAIRequestSetupModel,
	type OpenAIRequestSetupOptions,
	resolveOpenAIRequestSetup,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { USER_AGENT } from "@oh-my-pi/pi-utils";

const SESSION = "x-opencode-session";

function model<TApi extends Api>(
	api: TApi,
	provider: string,
	id: string,
	baseUrl: string,
	extra: Pick<ModelSpec<TApi>, "providerType" | "compat"> = {},
): Model<TApi> {
	return buildModel({
		...extra,
		provider,
		id,
		name: id,
		api,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8192,
	});
}

const openai = () => model("openai-completions", "openai", "gpt-5.5", "https://api.openai.com/v1");
const anthropic = () => model("anthropic-messages", "anthropic", "claude-sonnet-4", "https://api.anthropic.com");
const proxy = <TApi extends "openai-completions" | "anthropic-messages">(
	api: TApi,
	baseUrl = "https://proxy.example/v1",
) => model(api, "proxy", "proxy-model", baseUrl);

type SetupOptions = Omit<OpenAIRequestSetupOptions, "apiKey" | "messages">;

function setupHeaders(target: OpenAIRequestSetupModel, options: SetupOptions): Record<string, string> {
	return resolveOpenAIRequestSetup(target, { apiKey: "key", messages: [], ...options }).headers;
}

const sse = (events: unknown[]) =>
	new Response(
		events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""),
		{
			status: 200,
			headers: { "content-type": "text/event-stream" },
		},
	);

const chunk = (delta: unknown, finish_reason: string | null) => ({
	id: "x",
	object: "chat.completion.chunk",
	created: 0,
	choices: [{ index: 0, delta, finish_reason }],
});
const chatSse = () => sse([chunk({ content: "ok" }, null), chunk({}, "stop"), "[DONE]"]);

/** Runs one `completeSimple` turn per option set and returns the headers each request carried. */
async function wireHeaders(
	target: Model<Api>,
	optionSets: Omit<SimpleStreamOptions, "fetch">[],
	respond: () => Response = chatSse,
): Promise<Headers[]> {
	const seen: Headers[] = [];
	const fetch: FetchImpl = async (input, init) => {
		seen.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
		return respond();
	};
	for (const options of optionSets) {
		const response = await completeSimple(
			target,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "key", ...options, fetch },
		);
		if (respond !== unauthorized) expect(response.stopReason).toBe("stop");
	}
	expect(seen).toHaveLength(optionSets.length);
	return seen;
}

const unauthorized = () =>
	new Response(JSON.stringify({ error: { type: "authentication_error", message: "Unauthorized" } }), {
		status: 401,
		headers: { "Content-Type": "application/json" },
	});

describe("session headers on OpenAI transports", () => {
	it("sends codex-rs hyphenated session headers on OpenAI requests", () => {
		const headers = setupHeaders(openai(), { sessionId: "session-1" });
		expect(headers["session-id"]).toBe("session-1");
		expect(headers["thread-id"]).toBe("session-1");
		expect(headers["x-client-request-id"]).toBe("session-1");
		// Proxies reject underscored header names; codex-rs dropped this spelling.
		expect(headers.session_id).toBeUndefined();
		expect(headers[SESSION]).toBeUndefined();
		expect(headers["x-litellm-session-id"]).toBeUndefined();
	});

	it("applies omp's common User-Agent through both entrypoints and preserves an explicit one", async () => {
		const userAgents: Array<string | null> = [];
		const fetch: FetchImpl = async (_input, init) => {
			userAgents.push(new Headers(init?.headers).get("User-Agent"));
			return chatSse();
		};
		const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };
		await completeSimple(openai(), context, { apiKey: "key", sessionId: "session-1", fetch });
		await stream(openai(), context, { apiKey: "key", sessionId: "session-1", fetch }).result();
		await completeSimple(openai(), context, {
			apiKey: "key",
			sessionId: "session-1",
			headers: { "User-Agent": "other-client/1.0" },
			fetch,
		});
		expect(userAgents).toEqual([USER_AGENT, USER_AGENT, "other-client/1.0"]);
	});
});

describe("session header on the Anthropic transport", () => {
	it("preserves the Claude fingerprint for OAuth requests, in options and on the wire", async () => {
		const options = buildAnthropicClientOptions({
			model: anthropic(),
			apiKey: "sk-ant-oat-test",
			isOAuth: true,
			sessionId: "session-1",
		});
		expect(options.defaultHeaders["User-Agent"]).toMatch(/^claude-cli\//);

		const [headers] = await wireHeaders(
			anthropic(),
			[{ apiKey: "sk-ant-oat-test", sessionId: "session-1" }],
			unauthorized,
		);
		expect(headers.get("User-Agent")).toMatch(/^claude-cli\//);
	});

	it("always sends X-Claude-Code-Session-Id on standard Anthropic", () => {
		const options = buildAnthropicClientOptions({
			model: anthropic(),
			apiKey: "sk-ant-test",
			sessionId: "session-1",
		});
		expect(options.defaultHeaders[SESSION]).toBeUndefined();
		expect(options.defaultHeaders["X-Claude-Code-Session-Id"]).toBe("session-1");
	});
});

describe("generic x-session-id fallback", () => {
	it("sends x-session-id to an OpenAI-compatible host, routing side requests by their parent", () => {
		const headers = setupHeaders(proxy("openai-completions"), { sessionId: "session-1" });
		expect(headers["x-session-id"]).toBe("session-1");
		expect(headers["session-id"]).toBeUndefined();
		const side = setupHeaders(proxy("openai-completions"), { sessionId: "parent:side:1", parentSessionId: "parent" });
		expect(side["x-session-id"]).toBe("parent");
	});

	it("keeps a caller-set x-session-id", () => {
		const headers = setupHeaders(proxy("openai-completions"), {
			extraHeaders: { "X-Session-Id": "caller" },
			sessionId: "session-1",
		});
		expect(headers["X-Session-Id"]).toBe("caller");
		expect(headers["x-session-id"]).toBeUndefined();
	});

	it("yields to a header declared in models.yml compat, which carries the retention-gated cache key", async () => {
		// fal apps route by `X-Fal-Runner-Hint`; the name lives only in the user's models.yml.
		const fal = model("openai-completions", "fal", "proxy-model", "https://fal.run/owner/app/v1", {
			compat: { promptCacheSessionHeader: "x-fal-runner-hint" },
		});
		const [cached, uncached] = await wireHeaders(fal, [
			{ sessionId: "conversation" },
			{ sessionId: "conversation", cacheRetention: "none" },
		]);
		expect(cached.get("x-fal-runner-hint")).toBe("conversation");
		expect(cached.get("x-session-id")).toBeNull();
		expect(uncached.get("x-fal-runner-hint")).toBeNull();
		expect(uncached.get("x-session-id")).toBeNull();
	});

	it("sends x-session-id beside the Claude header to third-party Anthropic hosts, not to Anthropic", () => {
		const third = buildAnthropicClientOptions({
			model: proxy("anthropic-messages", "https://proxy.example"),
			apiKey: "key",
			sessionId: "session-1",
		});
		expect(third.defaultHeaders["X-Claude-Code-Session-Id"]).toBe("session-1");
		expect(third.defaultHeaders["x-session-id"]).toBe("session-1");

		const official = buildAnthropicClientOptions({
			model: anthropic(),
			apiKey: "sk-ant-oat-test",
			isOAuth: true,
			sessionId: "session-1",
		});
		expect(official.defaultHeaders["x-session-id"]).toBeUndefined();
	});
});
