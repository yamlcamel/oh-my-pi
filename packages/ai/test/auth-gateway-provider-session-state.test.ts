/**
 * The auth-gateway owns `providerSessionState` per logical session.
 *
 * Providers learn sticky lessons about an endpoint from rejections (Anthropic's
 * fast-mode / strict-tools / unsigned-thinking flags, OpenAI's strict-tools and
 * effort fallbacks). The map holding them is non-serializable, so a gateway
 * client cannot supply one; without a server-side owner every remote turn
 * re-pays the rejected round-trip that already taught the lesson.
 */
import { describe, expect, it, spyOn } from "bun:test";
import {
	AUTH_GATEWAY_MAX_SESSION_STATES,
	AuthGatewaySessionStateStore,
	type AuthGatewaySessionStateRequest,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { Context, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { type CapturedRequest, captureFetch, completionsChunks, kimiK3 } from "./helpers/factory-droid";
import { type Gateway, startGateway, startMockGateway } from "./helpers/tai7";

withOfficialAnthropicEndpoint();

const CONTEXT: Context = { systemPrompt: ["Stay concise."], messages: [{ role: "user", content: "Hi", timestamp: 1 }] };
const anthropicModel = (id: string, baseUrl: string, reasoning: boolean) =>
	buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl,
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64,
	});
const ANTHROPIC_MODEL = anthropicModel("claude-opus-4-7", "https://api.anthropic.com", true);

/** One route turn; asserts success and returns the decoded body. */
async function turn(gw: Gateway, route: string, body: object): Promise<unknown> {
	const response = await gw.post(route, body);
	const decoded = await response.json();
	expect({ status: response.status, body: decoded }).toMatchObject({ status: 200 });
	return decoded;
}
const piTurn = (gw: Gateway, modelId: string, options: object) =>
	turn(gw, "/v1/pi/stream", { modelId, context: CONTEXT, options, stream: false });
const chatTurn = (gw: Gateway, model: string, messages: object[], extra: object = {}) =>
	turn(gw, "/v1/chat/completions", { model, messages, stream: false, ...extra });

const factoryTurn = (gw: Gateway, route: string, sessionId: string) =>
	route === "/v1/pi/stream"
		? piTurn(gw, kimiK3().id, { sessionId })
		: chatTurn(gw, kimiK3().id, [{ role: "user", content: "Hi" }]);

it.each(["/v1/pi/stream", "/v1/chat/completions"])(
	"keeps the selected Factory identity after a concurrent token replacement through %s",
	async route => {
		const model = kimiK3();
		const captured: CapturedRequest[] = [];
		const credential = {
			type: "oauth" as const,
			access: "global-token",
			refresh: "refresh-token",
			expires: Date.now() + 3_600_000,
			orgId: "org-global",
			region: "global" as const,
			inferenceRegion: "us" as const,
		};
		const eu = { ...credential, orgId: "org-eu", region: "eu" as const, inferenceRegion: "global" as const };
		await using gw = await startGateway({
			models: [model],
			fetch: captureFetch(captured, completionsChunks("ok", model.id)),
		});
		const { storage } = gw;
		await storage.credentials.set("factory-droid", credential);
		const getWithCredential = storage.keys.getWithCredential.bind(storage.keys);
		let replaceToken = false;
		const bearerSpy = spyOn(storage.keys, "getWithCredential").mockImplementation(async (...args) => {
			const selected = await getWithCredential(...args);
			if (replaceToken) await storage.credentials.set("factory-droid", { ...eu, access: "eu-refreshed-token" });
			return selected;
		});
		try {
			// Seed the provider's fallback cache with a different account/host.
			expect(JSON.stringify(await factoryTurn(gw, route, "factory-race"))).toContain("ok");
			await storage.credentials.set("factory-droid", { ...eu, access: "eu-selected-token" });
			replaceToken = true;
			expect(JSON.stringify(await factoryTurn(gw, route, "factory-race"))).toContain("ok");
			expect(storage.credentials.get("factory-droid")).toMatchObject({ access: "eu-refreshed-token" });
			expect(
				captured.map(request => [request.url, request.headers["x-factory-org-id"], request.headers.authorization]),
			).toEqual([
				["https://api.factory.ai/api/llm/o/v1/chat/completions", "org-global", "Bearer global-token"],
				["https://api.eu.factory.ai/api/llm/o/v1/chat/completions", "org-eu", "Bearer eu-selected-token"],
			]);
		} finally {
			bearerSpy.mockRestore();
		}
	},
);

it.each(["/v1/pi/stream", "/v1/chat/completions"])(
	"does not borrow cached Factory organization or EU routing for an unscoped OAuth row through %s",
	async route => {
		const model = kimiK3();
		model.baseUrl = "https://api.eu.factory.ai/api/llm/o/v1";
		model.factoryDroidOrgId = "stale-org";
		const captured: CapturedRequest[] = [];
		await using gw = await startGateway({
			models: [model],
			fetch: captureFetch(captured, completionsChunks("ok", model.id)),
		});
		await gw.storage.credentials.set("factory-droid", {
			type: "oauth",
			access: "unscoped-token",
			refresh: "refresh-token",
			expires: Date.now() + 3_600_000,
		});
		expect(JSON.stringify(await factoryTurn(gw, route, "factory-unscoped"))).toContain("ok");
		expect(captured).toMatchObject([
			{
				url: "https://api.factory.ai/api/llm/o/v1/chat/completions",
				headers: { authorization: "Bearer unscoped-token" },
			},
		]);
		expect(captured[0].headers).not.toHaveProperty("x-factory-org-id");
	},
);

describe("auth-gateway provider session state", () => {
	it("re-probes account-scoped state before retrying with a sibling credential", async () => {
		type AnthropicState = ProviderSessionState & { fastModeDisabled: boolean; strictToolsDisabled: boolean };
		const observed: Array<{ fastModeDisabled: boolean; strictToolsDisabled: boolean }> = [];
		let attempt = 0;
		await using gw = await startMockGateway(
			{
				id: "gw-session-account-retry",
				handler: (_context, options) => {
					const states = options?.providerSessionState;
					if (!states) throw new Error("expected retained provider state");
					if (attempt++ === 0) {
						states.set("anthropic-messages", {
							fastModeDisabled: true,
							strictToolsDisabled: true,
							close: () => {},
						} as AnthropicState);
						throw new ProviderHttpError("expired credential", 401);
					}
					const { fastModeDisabled, strictToolsDisabled } = states.get("anthropic-messages") as AnthropicState;
					observed.push({ fastModeDisabled, strictToolsDisabled });
					return { content: ["ok"] };
				},
			},
			{ keys: {} },
		);
		await gw.storage.credentials.set(
			"mock",
			["key-one", "key-two"].map(key => ({ type: "api_key", key })),
		);
		await piTurn(gw, gw.mock.id, { sessionId: "session-a", serviceTier: "priority" });
		expect(new Set(gw.mock.calls.map(call => call.options?.apiKey)).size).toBe(2);
		expect(gw.mock.calls).toHaveLength(2);
		expect(observed).toEqual([{ fastModeDisabled: false, strictToolsDisabled: true }]);
	});

	const stateRequest = (clientKey: string): AuthGatewaySessionStateRequest => ({
		clientKey,
		model: ANTHROPIC_MODEL,
		context: CONTEXT,
		account: "key:test-account",
	});

	it("closes the provider state it evicts at the session ceiling", () => {
		const store = new AuthGatewaySessionStateStore(1);
		const closed: string[] = [];
		const first = store.acquire(stateRequest("session-a"));
		first.states.set("probe", { close: () => closed.push("session-a") });
		first.release();
		const again = store.acquire(stateRequest("session-a"));
		expect(again.states).toBe(first.states);
		again.release();
		expect(closed).toEqual([]);

		store.acquire(stateRequest("session-b")).release();
		// Dropping without closing leaks sockets and timers; handing the map back
		// would resurrect state whose close() already ran.
		expect(closed).toEqual(["session-a"]);
		expect(store.size).toBe(1);
		expect(store.acquire(stateRequest("session-a")).states).not.toBe(first.states);
	});

	it("leaves an entry a request is still holding alone, and closes it on release", () => {
		const store = new AuthGatewaySessionStateStore(1);
		const closed: string[] = [];
		const live = store.acquire(stateRequest("session-live"));
		live.states.set("probe", { close: () => closed.push("live") });
		// Closing a mid-turn entry would tear down its stream, so the ceiling gives.
		const next = store.acquire(stateRequest("session-next"));
		next.states.set("probe", { close: () => closed.push("next") });
		expect([closed.length, store.size]).toEqual([0, 2]);
		// The least recently acquired entry is evicted once released.
		live.release();
		expect([closed, store.size]).toEqual([["live"], 1]);
		next.release();
		expect([closed, store.size]).toEqual([["live"], 1]);
	});

	it("hands the retained state back when a request throws, so the ceiling still applies", async () => {
		await using gw = await startMockGateway({
			provider: "openrouter",
			id: "gw-session-throw",
			handler: () => ({ content: ["ok"] }),
		});
		gw.mock.push(() => {
			throw new Error("upstream transport exploded");
		});
		const session = (sessionId: string) =>
			gw.post("/v1/pi/stream", { modelId: gw.mock.id, context: CONTEXT, options: { sessionId }, stream: false });
		const failed = await session("throwing-session");
		expect(failed.status).toBeGreaterThanOrEqual(400);
		await failed.json();

		// The map the failed request was handed IS its retained entry.
		const closed: string[] = [];
		gw.mock.calls[0]?.options?.providerSessionState?.set("probe", { close: () => closed.push("probe") });
		// A claim leaked on the error path would pin this entry and evict a newer idle one instead.
		for (let index = 0; index < AUTH_GATEWAY_MAX_SESSION_STATES; index++) {
			const next = await session(`next-session-${index}`);
			if (!next.ok) throw new Error(`next session ${index} failed with ${next.status}`);
			await next.json();
		}
		expect(closed).toEqual(["probe"]);
	});

	it("closes every retained provider state when the gateway shuts down", async () => {
		await using gw = await startMockGateway({
			provider: "openrouter",
			id: "gw-session-drain",
			responses: [{ content: ["ok"] }],
		});
		await piTurn(gw, gw.mock.id, { sessionId: "drain-session" });
		const closed: string[] = [];
		gw.mock.calls[0]?.options?.providerSessionState?.set("probe", { close: () => closed.push("probe") });
		await gw.close();
		expect(closed).toEqual(["probe"]);
	});
});
