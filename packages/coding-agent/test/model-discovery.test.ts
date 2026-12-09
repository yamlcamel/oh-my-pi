import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import * as bundledReferences from "@oh-my-pi/pi-catalog/identity/bundled";
import { buildModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/reference";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { cursorModelManagerOptions, resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelKind, ModelSpec, OpenAICompat } from "@oh-my-pi/pi-catalog/types";
import {
	DISCOVERY_DEFAULT_CONTEXT_WINDOW,
	type DiscoveryProviderConfig,
	discoverOpenAIModelsList,
	discoverProxyModels,
	discoveryProbeTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/config/model-discovery";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ProviderDiscoverySchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

type Json = Record<string, unknown>;
interface FetchCall {
	url: string;
	headers: Headers;
	body: Json | undefined;
	init: RequestInit | undefined;
}
/** A JSON body, or a handler whose non-Response result is served as JSON. */
type Route = Json | ((call: FetchCall) => unknown);
type RoutedFetch = FetchImpl & { calls: FetchCall[]; to(prefix: string): FetchCall[] };

/** Fetch mock that records every call; a key ending in `*` matches a URL prefix, unrouted URLs 404. */
function routes(table: Record<string, Route>): RoutedFetch {
	const calls: FetchCall[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		const url = String(input);
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : undefined;
		const call: FetchCall = { url, headers: new Headers(init?.headers), body, init };
		calls.push(call);
		const route =
			table[url] ??
			Object.entries(table).find(([key]) => key.endsWith("*") && url.startsWith(key.slice(0, -1)))?.[1];
		if (route === undefined) return new Response("", { status: 404 });
		const result = typeof route === "function" ? await route(call) : route;
		return result instanceof Response ? result : Response.json(result);
	};
	const to = (prefix: string) => calls.filter(call => call.url.startsWith(prefix));
	return Object.assign(fetchImpl, { calls, to });
}

const offline: FetchImpl = async input => {
	throw new Error(`Unexpected fetch: ${String(input)}`);
};
const auth = (calls: FetchCall[]) => calls.map(call => call.headers.get("authorization"));
const noKeyCtx = (fetch: FetchImpl) => ({ fetch, getBearerApiKeyResolver: async () => undefined });
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const GW = "http://127.0.0.1:9990";
const CUSTOM = "https://custom.example/v1";
const LOCAL = "http://127.0.0.1:11434";

/** A configured provider entry served without credentials. */
function provider(baseUrl: string | undefined, discovery: string | Json, extra: Json = {}): Json {
	return {
		baseUrl,
		api: "openai-completions",
		auth: "none",
		discovery: typeof discovery === "string" ? { type: discovery } : discovery,
		...extra,
	};
}

/** Run `data` through a direct `/v1/models` discovery call (no registry). */
async function discoverRows(
	data: Json[],
	type: "openai-models-list" | "proxy" = "openai-models-list",
): Promise<Model[]> {
	const config: DiscoveryProviderConfig = {
		provider: "custom",
		api: "openai-completions",
		baseUrl: CUSTOM,
		discovery: { type },
	};
	const ctx = noKeyCtx(routes({ [`${CUSTOM}/models`]: { data } }));
	return type === "proxy" ? discoverProxyModels(config, ctx) : discoverOpenAIModelsList(config, ctx);
}

/** `/v1/models` listing of `ids` served by an OpenAI-compatible endpoint. */
function listRoutes(ids: string[], endpoint = LOCAL): Record<string, Route> {
	return { [`${endpoint}/v1/models`]: { data: ids.map(id => ({ id })) } };
}

/** Model-cache namespace of a configured `openai-models-list` provider. */
const listCacheId = (providerId: string) => `${providerId}:openai-models-list-context-v10`;

function localModel(provider: string, id: string, overrides: Partial<ModelSpec<Api>> = {}): Model {
	return buildModel({
		id,
		name: id,
		provider,
		api: "openai-responses",
		baseUrl: LOCAL,
		reasoning: false,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 128000,
		maxTokens: 32768,
		...overrides,
	});
}

/** Assert fields with `toMatchObject`, treating `undefined` values as "must be absent". */
function expectFields(model: Model | undefined, expected: Json) {
	for (const key in expected) {
		const value = expected[key];
		if (value === undefined) expect(model?.[key as keyof Model]).toBeUndefined();
		else expect(model).toMatchObject({ [key]: value });
	}
}

/** Stream one OpenAI-completions request for `model` and return the `reasoning_effort` it sent. */
async function sentReasoningEffort(
	model: Model,
	options: { reasoning?: Effort; disableReasoning?: boolean },
	viaStreamSimple = false,
): Promise<unknown> {
	let payload: Json | undefined;
	const fetch: FetchImpl = async (_input, init) => {
		payload = JSON.parse(String(init?.body)) as Json;
		const chunks = [{ delta: { role: "assistant", content: "OK" } }, { finish_reason: "stop", delta: {} }];
		const events = chunks.map(
			choice => `data: ${JSON.stringify({ id: "chatcmpl-1", choices: [{ index: 0, ...choice }] })}`,
		);
		return new Response(`${events.join("\n\n")}\n\ndata: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const context = { messages: [{ role: "user" as const, content: "Reply with exactly OK.", timestamp: Date.now() }] };
	const streamOptions = { apiKey: "TEST_KEY", fetch, ...options };
	const stream = viaStreamSimple
		? streamSimple(model, context, streamOptions)
		: streamOpenAICompletions(model as Model<"openai-completions">, context, streamOptions);
	await stream.result();
	if (!payload) throw new Error("stream fixture did not make a request");
	return payload.reasoning_effort;
}

const ISOLATED_ENV = ["ANTHROPIC_API_KEY"];

function setEnv(name: string, value: string | undefined) {
	if (value === undefined) delete Bun.env[name];
	else Bun.env[name] = value;
}

describe("ModelRegistry runtime discovery", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let cacheDbPath: string;
	let authStorage: AuthStorage;
	let savedEnv: [string, string | undefined][];

	beforeEach(async () => {
		resetSettingsForTest();
		// The developer's shell or ~/.omp/agent/.env must not redirect discovery probes.
		savedEnv = ISOLATED_ENV.map(name => [name, Bun.env[name]]);
		for (const name of ISOLATED_ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		cacheDbPath = path.join(tempDir, "models.db");
		// In-memory auth DB: isolated per test without the disk-open cost.
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		for (const [name, value] of savedEnv) setEnv(name, value);
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	function newRegistry(fetch?: FetchImpl) {
		return new ModelRegistry(authStorage, modelsJsonPath, fetch && { fetch });
	}

	function writeRawModelsJson(providers: Record<string, unknown>) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	/** Rewrite models config with an mtime strictly newer than the previous write. */
	function rewriteModelsJson(providers: Record<string, unknown>) {
		const previousMtime = fs.statSync(modelsJsonPath).mtimeMs;
		writeRawModelsJson(providers);
		const changedTime = new Date(previousMtime + 1_000);
		fs.utimesSync(modelsJsonPath, changedTime, changedTime);
	}

	function cacheModels(cacheProviderId: string, models: Model[], updatedAt = Date.now()) {
		writeModelCache(cacheProviderId, updatedAt, models, true, "", cacheDbPath);
	}

	function providerIds(registry: ModelRegistry, providerId: string) {
		return registry
			.getAll()
			.filter(model => model.provider === providerId)
			.map(model => model.id)
			.sort();
	}

	/** Configure `gw` with discovery `type` and discover `data` from its `/v1/models` through the registry. */
	async function discoverGateway(type: string, data: Json[], extra: Json = {}) {
		writeRawModelsJson({ gw: provider(GW, type, extra) });
		const registry = newRegistry(routes({ [`${GW}/v1/models`]: { data } }));
		await registry.refresh();
		return registry;
	}

	function setOAuth(providerId: string, access: string, ttlMs = 3_600_000) {
		return authStorage.credentials.set(providerId, {
			type: "oauth",
			access,
			refresh: `refresh-${providerId}`,
			expires: Date.now() + ttlMs,
		});
	}

	async function useAuthStorageWithRefreshTracker() {
		authStorage.close();
		const refreshCalls: string[] = [];
		authStorage = await AuthStorage.create(":memory:", {
			refreshOAuthCredential: async (providerId, _credentialId, credential): Promise<OAuthCredentials> => {
				refreshCalls.push(providerId);
				return {
					...credential,
					access: `fresh-${providerId}`,
					expires: Date.now() + 3_600_000,
				};
			},
		});
		return { refreshCalls };
	}

	test("scoped discovery coalesces with an in-flight background refresh", async () => {
		writeRawModelsJson({ gw: provider(GW, "openai-models-list") });
		const response = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		const fetch = routes({
			[`${GW}/v1/models`]: () => {
				started.resolve();
				return response.promise;
			},
		});
		const registry = newRegistry(fetch);

		registry.refreshInBackground();
		await started.promise;
		const scopedRefresh = registry.refreshDiscoverableProviders(["gw"], "online-if-uncached");
		response.resolve(Response.json({ data: [{ id: "dynamic-model" }] }));
		await Promise.all([scopedRefresh, registry.awaitBackgroundRefresh()]);

		expect(fetch.to(`${GW}/v1/models`)).toHaveLength(1);
		expect(registry.find("gw", "dynamic-model")).toBeDefined();
	});

	test("openai-models-list prices chat and embedding rows in their advertised units", async () => {
		const registry = await discoverGateway("openai-models-list", [
			{ id: "priced", pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" } },
			{
				id: "per-million",
				pricing: { unit: "per_million_tokens", prompt: "2", completion: "10", input_cache_read: "0.5" },
			},
			{ id: "embedding", output_modalities: ["embeddings"], pricing: { prompt: "0.00000025" } },
			{ id: "unpriced" },
		]);

		const priced = registry.find("gw", "priced")?.cost;
		expect(priced?.input).toBeCloseTo(3);
		expect(priced?.output).toBeCloseTo(15);
		expect(priced?.cacheRead).toBeCloseTo(0.3);
		expect(priced?.cacheWrite).toBe(0);
		expect(registry.find("gw", "per-million")?.cost).toEqual({ input: 2, output: 10, cacheRead: 0.5, cacheWrite: 0 });
		expect(registry.find("gw", "embedding")).toMatchObject({
			api: "openai-embeddings",
			cost: { ...ZERO_COST, input: 0.25 },
		});
		expect(registry.find("gw", "unpriced")?.cost).toEqual(ZERO_COST);
	});

	test("does not coalesce or apply discovery across provider config changes", async () => {
		writeRawModelsJson({ gw: provider("http://127.0.0.1:9992", "openai-models-list") });
		const oldResponse = Promise.withResolvers<Response>();
		const oldStarted = Promise.withResolvers<void>();
		const fetch = routes({
			"http://127.0.0.1:9992/v1/models": () => {
				oldStarted.resolve();
				return oldResponse.promise;
			},
			"http://127.0.0.1:9991/v1/models": { data: [{ id: "new-model" }] },
		});
		const registry = newRegistry(fetch);

		registry.refreshInBackground();
		await oldStarted.promise;
		rewriteModelsJson({ gw: provider("http://127.0.0.1:9991", "openai-models-list") });
		const refreshed = registry.refresh("online-if-uncached");
		oldResponse.resolve(Response.json({ data: [{ id: "old-model" }] }));
		await Promise.all([refreshed, registry.awaitBackgroundRefresh()]);

		expect(fetch.to("http://127.0.0.1:9991/v1/models")).toHaveLength(1);
		expect(registry.find("gw", "new-model")).toBeDefined();
		expect(registry.find("gw", "old-model")).toBeUndefined();
	});

	test("refreshIfStale rebuilds only after models config changes on disk", async () => {
		const gateway = (ids: string[]) => ({
			gw: { baseUrl: GW, api: "openai-completions", auth: "none", models: ids.map(id => ({ id })) },
		});
		writeRawModelsJson(gateway(["first-model"]));
		const registry = newRegistry();

		expect(await registry.refreshIfStale()).toBe(false);
		rewriteModelsJson(gateway(["first-model", "added-model"]));
		expect(registry.find("gw", "added-model")).toBeUndefined();
		expect(await registry.refreshIfStale()).toBe(true);
		expect(registry.find("gw", "added-model")).toBeDefined();
		expect(await registry.refreshIfStale()).toBe(false);
	});

	test("refreshIfStale picks up models another process discovered once the catalog is a TTL old", async () => {
		writeRawModelsJson({ gw: provider(GW, "openai-models-list") });
		let served = ["old-model"];
		const fetch = routes({ [`${GW}/v1/models`]: () => ({ data: served.map(id => ({ id })) }) });
		const startedAt = Date.now();
		const hour = 60 * 60 * 1000;
		try {
			setSystemTime(new Date(startedAt));
			const session = newRegistry(fetch);
			await session.refresh("online-if-uncached");

			// A later process (`omp models refresh`, a new session) sees the provider's new model.
			served = ["old-model", "new-model"];
			await newRegistry(fetch).refresh("online");

			setSystemTime(new Date(startedAt + 2 * hour - 1));
			expect(await session.refreshIfStale()).toBe(false);
			expect(session.find("gw", "new-model")).toBeUndefined();

			setSystemTime(new Date(startedAt + 2 * hour));
			session.suppressSelector("gw/old-model", startedAt + 3 * hour);
			expect(await session.refreshIfStale()).toBe(true);
			expect(session.find("gw", "new-model")).toBeDefined();
			expect(session.isSelectorSuppressed("gw/old-model")).toBe(true);
		} finally {
			setSystemTime();
		}
	});

	test("refreshIfStale refetches a configured discovery provider once its catalog is past the TTL", async () => {
		writeRawModelsJson({ gw: provider(GW, "openai-models-list") });
		let served = ["old-model"];
		const fetch = routes({ [`${GW}/v1/models`]: () => ({ data: served.map(id => ({ id })) }) });
		const startedAt = Date.now();
		try {
			setSystemTime(new Date(startedAt));
			const session = newRegistry(fetch);
			await session.refresh("online-if-uncached");

			served = ["old-model", "new-model"];
			setSystemTime(new Date(startedAt + 3 * 60 * 60 * 1000));
			expect(await session.refreshIfStale()).toBe(true);
			expect(fetch.to(`${GW}/v1/models`)).toHaveLength(2);
			expect(session.find("gw", "new-model")).toBeDefined();
		} finally {
			setSystemTime();
		}
	});

	test("refreshProvider offline does not touch expired OAuth credentials", async () => {
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await setOAuth("cursor", "expired-cursor", -60_000);

		await newRegistry(offline).refreshProvider("cursor", "offline");

		expect(refreshCalls).toEqual([]);
		expect(authStorage.credentials.getOAuth("cursor")?.access).toBe("expired-cursor");
	});

	test("Codex discovery tags an account a credential source lends after discovery landed", async () => {
		// Selection prefers tagged accounts and reads each one's Ultrafast offer from its tag.
		await authStorage.credentials.set("openai-codex", {
			type: "oauth",
			access: "stored-codex",
			refresh: "refresh-stored",
			expires: Date.now() + 3_600_000,
			accountId: "acct-stored",
		});
		const roster = (serviceTiers: string[]) => ({
			models: [
				{
					slug: "gpt-6.1-sol",
					display_name: "gpt-6.1-sol",
					context_window: 272_000,
					supported_in_api: true,
					input_modalities: ["text"],
					service_tiers: serviceTiers.map(id => ({ id, name: id })),
				},
			],
		});
		const fetch = routes({
			[`${CODEX_MODELS}*`]: call =>
				roster(
					call.headers.get("authorization") === "Bearer lent-codex" ? ["priority", "ultrafast"] : ["priority"],
				),
		});
		const registry = newRegistry(fetch);
		const accountAccess = () => registry.find("openai-codex", "gpt-6.1-sol")?.accountAccess;
		await registry.refreshProvider("openai-codex", "online");
		expect(accountAccess()).toEqual({ "acct-stored": { serviceTiers: ["priority"] } });

		// Every discovery landing reaches the registry's followers as a batch.
		const lentTagged = Promise.withResolvers<void>();
		const follower = registry.subscribeMirror(() => {
			if (accountAccess()?.["acct-lent"] !== undefined) lentTagged.resolve();
		});
		authStorage.credentials.setSource("openai-codex", {
			list: async () => [
				{
					key: "lent.json",
					credential: { access: "lent-codex", expires: Date.now() + 3_600_000, accountId: "acct-lent" },
				},
			],
			fetch: async () => null,
		});
		await lentTagged.promise;
		follower.unsubscribe();

		expect(accountAccess()).toEqual({
			"acct-stored": { serviceTiers: ["priority"] },
			"acct-lent": { serviceTiers: ["priority", "ultrafast"] },
		});
		expect(auth(fetch.to(CODEX_MODELS)).filter(header => header === "Bearer lent-codex")).toHaveLength(1);
	});

	test("configured discovery suppresses built-in special OAuth discovery", async () => {
		await setOAuth("cursor", "fresh-cursor");
		writeRawModelsJson({ cursor: provider("http://127.0.0.1:4893", "openai-models-list") });
		const listUrl = "http://127.0.0.1:4893/v1/models";
		const fetch = routes({ [listUrl]: { data: [{ id: "configured-cursor-model", context_length: 65_536 }] } });
		const registry = newRegistry(fetch);

		await registry.refreshProvider("cursor", "online");

		expect(fetch.calls.map(call => call.url)).toEqual([listUrl]);
		expect(registry.find("cursor", "configured-cursor-model")).toMatchObject({
			baseUrl: "http://127.0.0.1:4893",
			contextWindow: 65_536,
		});
	});

	test("refreshes cached discovery when models config is newer than the cache", async () => {
		writeRawModelsJson({
			local: provider(`${LOCAL}/v1`, "openai-models-list", {
				api: "openai-responses",
				modelOverrides: { "phi3:3.8b": { contextWindow: 8192, maxTokens: 4096 } },
			}),
		});
		const configMtime = fs.statSync(modelsJsonPath).mtimeMs;
		cacheModels(
			listCacheId("local"),
			[localModel("local", "phi3:3.8b", { api: "openai-completions", baseUrl: `${LOCAL}/v1` })],
			Math.floor(configMtime) - 1,
		);
		const fetch = routes(listRoutes(["phi3:3.8b"]));
		const registry = newRegistry(fetch);

		await registry.refresh("online-if-uncached");

		expect(fetch.to(`${LOCAL}/v1/models`)).toHaveLength(1);
		expect(registry.find("local", "phi3:3.8b")).toMatchObject({ contextWindow: 8192, maxTokens: 4096 });
	});

	test("loads cached local models before live refresh and preserves them when discovery fails", async () => {
		writeRawModelsJson({ local: provider(`${LOCAL}/v1`, "openai-models-list") });
		const failing: FetchImpl = () => {
			throw new Error("connection refused");
		};
		const uncached = newRegistry(failing);
		await uncached.refresh();
		// A discovery failure never fails the registry refresh.
		expect(providerIds(uncached, "local")).toEqual([]);
		expect(uncached.getError()).toBeUndefined();

		await newRegistry(routes(listRoutes(["phi4-mini"]))).refresh();
		const cachedRegistry = newRegistry(failing);
		expect(providerIds(cachedRegistry, "local")).toEqual(["phi4-mini"]);
		expect(cachedRegistry.getProviderDiscoveryState("local")?.status).toBe("cached");

		await cachedRegistry.refreshProvider("local");

		expect(providerIds(cachedRegistry, "local")).toEqual(["phi4-mini"]);
		const state = cachedRegistry.getProviderDiscoveryState("local");
		expect(state?.status).toBe("cached");
		expect(state?.error).toContain("connection refused");
	});

	test("reports unauthenticated discoverable providers without discarding cached models", async () => {
		writeRawModelsJson({
			"custom-local": {
				baseUrl: `${LOCAL}/v1`,
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
		});
		authStorage.keys.setRuntime("custom-local", "test-key");
		await newRegistry(routes(listRoutes(["local-coder"]))).refreshProvider("custom-local");

		authStorage.keys.setRuntime("custom-local", "");
		// Empty credentials must short-circuit to "unauthenticated" before any transport call.
		const cachedRegistry = newRegistry(offline);
		await cachedRegistry.refreshProvider("custom-local");

		expect(providerIds(cachedRegistry, "custom-local")).toEqual(["local-coder"]);
		const state = cachedRegistry.getProviderDiscoveryState("custom-local");
		expect(state?.status).toBe("unauthenticated");
		expect(state?.models).toContain("local-coder");
	});

	test("an expired roster without credentials stays cached instead of being fetched unauthenticated", async () => {
		const endpoint = "http://127.0.0.1:11500";
		writeRawModelsJson({
			"custom-local": {
				baseUrl: `${endpoint}/v1`,
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
		});
		const startedAt = Date.now();
		try {
			setSystemTime(new Date(startedAt));
			authStorage.keys.setRuntime("custom-local", "test-key");
			await newRegistry(routes(listRoutes(["local-coder"], endpoint))).refreshProvider("custom-local");

			authStorage.keys.setRuntime("custom-local", "");
			setSystemTime(new Date(startedAt + 3 * 60 * 60 * 1000));
			const fetch = routes(listRoutes(["anonymous-model"], endpoint));
			const registry = newRegistry(fetch);
			await registry.refresh("online-if-uncached");

			expect(fetch.to(endpoint)).toHaveLength(0);
			expect(registry.getProviderDiscoveryState("custom-local")?.status).toBe("unauthenticated");
			expect(providerIds(registry, "custom-local")).toEqual(["local-coder"]);
		} finally {
			setSystemTime();
		}
	});

	test("discoveryProbeTimeoutMs keeps loopback fast but gives non-loopback hosts a larger budget (#7087)", () => {
		// A remote/LAN base URL with normal latency timed out under the loopback budget.
		const loopbackMs = 250;
		for (const host of ["127.0.0.1", "127.5.6.7", "localhost", "[::1]", "0.0.0.0"]) {
			expect(discoveryProbeTimeoutMs(`http://${host}:8080`, loopbackMs)).toBe(loopbackMs);
		}
		const remoteBudgets = ["remote-llama.test", "192.168.1.50", "172.18.0.3", "10.0.0.4", "box.local"].map(host =>
			discoveryProbeTimeoutMs(`http://${host}:8080`, loopbackMs),
		);
		// One consistent budget for every non-loopback host, independent of the tight cap.
		expect(new Set(remoteBudgets).size).toBe(1);
		expect(remoteBudgets[0]).toBeGreaterThan(loopbackMs);
		expect(discoveryProbeTimeoutMs("http://remote-llama.test:8080", 150)).toBe(remoteBudgets[0]);
		// An explicit positive customTimeoutMs wins; invalid ones fall back to the standard resolution.
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, 30_000)).toBe(30_000);
		expect(discoveryProbeTimeoutMs("http://remote-llama.test:8080", 250, 5_000)).toBe(5_000);
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, -100)).toBe(250);
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, 0)).toBe(250);
	});

	test.each([
		[{ type: "openai-models-list", timeoutMs: 30_000 }, true],
		[{ type: "proxy", timeoutMs: 5_000 }, true],
		[{ type: "openai-models-list", timeoutMs: -500 }, false],
		[{ type: "openai-models-list", timeoutMs: 0 }, false],
		[{ type: "openai-models-list", timeoutMs: Number.NaN }, false],
		[{ type: "openai-models-list", timeoutMs: "30000" }, false],
		[{ type: "openai-models-list", injectV1: false }, true],
		[{ type: "openai-models-list", injectV1: true }, true],
		[{ type: "proxy", injectV1: false }, false],
		[{ type: "openai-models-list", advertisedReasoning: false }, true],
		[{ type: "proxy", advertisedReasoning: false }, true],
	])("ProviderDiscoverySchema allows %o: %p", (discovery, allowed) => {
		expect(ProviderDiscoverySchema.allows(discovery)).toBe(allowed);
	});

	const VLLM = "http://192.168.5.3:8085/v1";
	test("discovers custom openai-compatible models and lets configured models override discovered fields", async () => {
		writeRawModelsJson({
			vllm: provider(VLLM, "openai-models-list", {
				apiKey: "sk-1234",
				auth: "apiKey",
				models: [{ id: "qwen3.6", name: "Qwen3.6", contextWindow: 128000, maxTokens: 8192 }],
			}),
		});
		const fetch = routes({ [`${VLLM}/models`]: { data: [{ id: "qwen3.6" }, { id: "vllm-lab-fork-b2" }] } });
		const registry = newRegistry(fetch);
		await registry.refreshProvider("vllm");

		expect(auth(fetch.calls)).toEqual(["Bearer sk-1234"]);
		expect(providerIds(registry, "vllm")).toEqual(["qwen3.6", "vllm-lab-fork-b2"]);
		expect(registry.getProviderDiscoveryState("vllm")?.status).toBe("ok");
		const shared = { api: "openai-completions", provider: "vllm" };
		expect(registry.find("vllm", "qwen3.6")).toMatchObject({
			...shared,
			name: "Qwen3.6",
			contextWindow: 128000,
			maxTokens: 8192,
		});
		expect(registry.find("vllm", "vllm-lab-fork-b2")).toMatchObject({
			...shared,
			name: "vllm-lab-fork-b2",
			contextWindow: 128000,
			maxTokens: 32_768,
		});
	});

	test.each([true, false])("preserves the proxy offline roster (advertisedReasoning=%s)", advertisedReasoning => {
		const baseUrl = "https://proxy.example/v1";
		writeRawModelsJson({ "cached-proxy": provider(baseUrl, { type: "proxy", advertisedReasoning }) });
		cacheModels(`cached-proxy:proxy-v2-${advertisedReasoning ? "" : "advertised-off-"}context-v8`, [
			localModel("cached-proxy", "offline-only", { api: "openai-completions", baseUrl }),
		]);
		expect(newRegistry().find("cached-proxy", "offline-only")?.baseUrl).toBe(baseUrl);
	});

	test("configured openai-models-list discovery ignores rows cached under the bare provider namespace", async () => {
		writeRawModelsJson({ "vllm-fast": provider(VLLM, "openai-models-list") });
		cacheModels("vllm-fast", [localModel("vllm-fast", "Stale", { api: "openai-completions", baseUrl: VLLM })]);
		const fetch = routes({ [`${VLLM}/models`]: { data: [{ id: "Fresh", max_model_len: 262_144 }] } });
		const registry = newRegistry(fetch);
		await registry.refreshProvider("vllm-fast", "online-if-uncached");

		expect(fetch.calls.map(call => call.url)).toEqual([`${VLLM}/models`]);
		expect(registry.find("vllm-fast", "Fresh")?.contextWindow).toBe(262_144);
		expect(registry.find("vllm-fast", "Stale")).toBeUndefined();
	});

	test.each([
		["openai-models-list", "gw:openai-models-list-context-v8"],
		["proxy", "gw:proxy-v2-context-v6"],
	] as const)(
		"%s discovery refetches rows cached before the reasoning object ladder was read",
		async (type, retiredCacheProviderId) => {
			writeRawModelsJson({ gw: provider("https://gw.example/v1", type) });
			// A pre-fix build ignored the object and cached the row without its ladder.
			cacheModels(retiredCacheProviderId, [
				localModel("gw", "acme-object", { api: "openai-completions", baseUrl: "https://gw.example/v1" }),
			]);
			const fetch = routes({
				"https://gw.example/v1/models": {
					data: [
						{
							id: "acme-object",
							reasoning: { supported_efforts: ["none", "low", "high"], default_effort: "high" },
						},
					],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshDiscoverableProviders(["gw"], "online-if-uncached");

			expect(fetch.to("https://gw.example/v1/models")).toHaveLength(1);
			expect(registry.find("gw", "acme-object")?.thinking).toMatchObject({
				mode: "effort",
				efforts: [Effort.Low, Effort.High],
				defaultLevel: Effort.High,
			});
		},
	);

	test("openai-models-list resolves context and output limits from row fields and bundled references (#13062, #15811)", async () => {
		const nestedOutput = (max_output_tokens: unknown) => ({ max_tokens: 65_536, limits: { max_output_tokens } });
		const flatOutput = (max_tokens: unknown) => ({ max_tokens, limits: { max_output_tokens: 32_768 } });
		// [row, expected maxTokens, expected contextWindow]
		const cases: [Json, number, number?][] = [
			[{ id: "context-length", context_length: 16385 }, 16385, 16385],
			[{ id: "no-limits" }, 32_768, 128_000],
			// The bundled reference advertises 65,536 output tokens; the row's cap wins.
			[
				{
					id: "gemini-4-argon",
					context_length: 1_048_576,
					top_provider: { context_length: 1_048_576, max_completion_tokens: 32_768 },
				},
				32_768,
			],
			[
				{
					id: "limits-win",
					limits: { max_output_tokens: 16_000 },
					top_provider: { max_completion_tokens: 32_768 },
				},
				16_000,
			],
			// Nested input + output limits sum to the window.
			[{ id: "gpt-6.1-sol", limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 } }, 128_000, 1_050_000],
			[
				{
					id: "context-priority",
					context_length: 100_000,
					limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 },
				},
				100_000,
				100_000,
			],
			[
				{ id: "malformed-limits", limits: { max_input_tokens: "invalid", max_output_tokens: "invalid" } },
				32_768,
				128_000,
			],
			[{ id: "incomplete-limits", limits: { max_input_tokens: 922_000 } }, 32_768, 128_000],
			[
				{
					id: "overflowing-limits",
					limits: { max_input_tokens: Number.MAX_SAFE_INTEGER, max_output_tokens: 32_768 },
				},
				32_768,
				128_000,
			],
			[
				{ id: "output-with-invalid-input", limits: { max_input_tokens: "invalid", max_output_tokens: 64_000 } },
				64_000,
				128_000,
			],
			[{ id: "gpt-6-sol" }, 128_000, 272_000],
			// A `/v1/models` row is a catalog entry, so a flat `max_tokens` is a cap (unlike llama.cpp's per-request default).
			[{ id: "flat-max-tokens", max_tokens: 65_536 }, 65_536],
			[{ id: "flat-max-tokens-and-context", context_length: 1_048_576, max_tokens: 65_536 }, 65_536, 1_048_576],
			[{ id: "flat-over-context", context_length: 8_192, max_tokens: 65_536 }, 8_192],
			// Gateways such as OpenGateway publish a flat `context_window` that the row otherwise omits.
			[{ id: "flat-window", context_window: 1_000_000, max_output_tokens: 65_536 }, 65_536, 1_000_000],
			[
				{
					id: "flat-window-outranks-sum",
					context_window: 1_000_000,
					limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 },
				},
				128_000,
				1_000_000,
			],
			[{ id: "length-outranks-flat-window", context_length: 100_000, context_window: 1_000_000 }, 32_768, 100_000],
			[
				{ id: "metadata-outranks-flat-window", metadata: { context_window: 200_000 }, context_window: 1_000_000 },
				32_768,
				200_000,
			],
			[{ id: "malformed-flat-window", context_window: "1M" }, 32_768, 128_000],
			[
				{
					id: "fraction-flat-window",
					context_window: 0.5,
					limits: { max_input_tokens: 100_000, max_output_tokens: 32_768 },
				},
				32_768,
				132_768,
			],
			[
				{
					id: "nested-outranks-flat",
					max_tokens: 65_536,
					limits: { max_input_tokens: 131_072, max_output_tokens: 32_768 },
				},
				32_768,
			],
			// Each field is validated on its own; an unusable one never suppresses or outranks a usable one.
			[{ id: "fraction-nested", ...nestedOutput(1.5) }, 65_536],
			[{ id: "unsafe-integer-nested", ...nestedOutput(1e30) }, 65_536],
			[{ id: "zero-nested", ...nestedOutput(0) }, 65_536],
			[{ id: "negative-nested", ...nestedOutput(-1) }, 65_536],
			[{ id: "text-nested", ...nestedOutput("not-a-number") }, 65_536],
			[{ id: "null-nested", ...nestedOutput(null) }, 65_536],
			[{ id: "array-nested", ...nestedOutput([65_536]) }, 65_536],
			[{ id: "invalid-flat", ...flatOutput("not-a-number") }, 32_768],
			[{ id: "fraction-flat", ...flatOutput(1.5) }, 32_768],
			[{ id: "zero-flat", ...flatOutput(0) }, 32_768],
			[{ id: "absent-flat", limits: { max_output_tokens: 32_768 } }, 32_768],
			[{ id: "neither-usable", max_tokens: 1.5, limits: { max_output_tokens: 2.5 } }, 32_768],
			// Flat output caps outrank a bundled reference whose output reaches the whole window.
			[
				{
					id: "auto/deepseek-v4-flash",
					context_length: 1_000_000,
					max_input_tokens: 1_048_576,
					max_output_tokens: 384_000,
				},
				384_000,
			],
			[{ id: "completion-cap", context_length: 200_000, max_completion_tokens: 8_192 }, 8_192],
			[
				{
					id: "nested-wins",
					context_length: 200_000,
					limits: { max_output_tokens: 16_000 },
					max_output_tokens: 64_000,
				},
				16_000,
			],
			[
				{ id: "malformed-flat", context_length: 200_000, max_output_tokens: 1.5, max_completion_tokens: 12_000 },
				12_000,
			],
		];
		const registry = await discoverGateway(
			"openai-models-list",
			cases.map(([row]) => row),
		);

		for (const [row, maxTokens, contextWindow] of cases) {
			const expected = contextWindow === undefined ? { maxTokens } : { maxTokens, contextWindow };
			expect(registry.find("gw", String(row.id))).toMatchObject({ id: row.id, ...expected });
		}
	});

	test("proxy discovery derives the context window from nested token limits before clamping the output cap", async () => {
		const endpoints = { supported_endpoint_types: ["openai"] };
		const models = await discoverRows(
			[
				{ id: "nested-limits", ...endpoints, limits: { max_input_tokens: 200_000, max_output_tokens: 200_000 } },
				{ id: "incomplete-nested-limits", ...endpoints, limits: { max_input_tokens: 200_000 } },
				// OpenGateway-shaped proxy rows publish the window as a flat `context_window`.
				{ id: "flat-window", ...endpoints, context_window: 1_000_000 },
				{ id: "length-outranks-flat-window", ...endpoints, context_length: 100_000, context_window: 1_000_000 },
			],
			"proxy",
		);

		expect(models.find(model => model.id === "nested-limits")).toMatchObject({
			contextWindow: 400_000,
			maxTokens: 200_000,
		});
		// Half a budget is not a window: the guarded fallback must stay silent.
		expect(models.find(model => model.id === "incomplete-nested-limits")).toMatchObject({
			contextWindow: DISCOVERY_DEFAULT_CONTEXT_WINDOW,
			maxTokens: 32_768,
		});
		expect(models.find(model => model.id === "flat-window")).toMatchObject({
			contextWindow: 1_000_000,
			maxTokens: 32_768,
		});
		expect(models.find(model => model.id === "length-outranks-flat-window")).toMatchObject({
			contextWindow: 100_000,
		});
	});

	test.each(["openai-models-list", "proxy"])(
		"%s discovery keeps anthropic-messages routes at the 8192 default",
		async type => {
			// Anthropic's stream converter sends `max_tokens` as `(model.maxTokens / 3) | 0`, so the 32K discovery
			// default would request 10,922 output tokens, above the Claude 3.x hard cap.
			const anthropic = { supported_endpoint_types: ["anthropic"] };
			const registry = await discoverGateway(
				type,
				[
					{ id: "claude-3-5-sonnet", ...anthropic },
					// Dual-endpoint advertisements prefer the anthropic route in the proxy branch.
					{ id: "claude-3-5-haiku", supported_endpoint_types: ["anthropic", "openai"] },
				],
				type === "proxy" ? {} : { api: "anthropic-messages" },
			);

			for (const id of ["claude-3-5-sonnet", "claude-3-5-haiku"]) {
				expect(registry.find("gw", id)).toMatchObject({ api: "anthropic-messages", maxTokens: 8192 });
			}
		},
	);

	test("discovery skips a model whose id names two vendors instead of dropping the provider (#18770)", async () => {
		const twoVendors = "amazon/openai.gpt-6.1-sol";
		// Rows that advertise reasoning levels are classified while their spec is prepared.
		const levels = { supported_reasoning_levels: ["low", "high"] };
		const list = await discoverRows([
			{ id: "vertex/gemini-4-carbon@eu", ...levels },
			{ id: twoVendors, ...levels },
			{ id: "mistral/mistral-large-latest" },
		]);
		expect(list.map(model => model.id)).toEqual(["vertex/gemini-4-carbon@eu", "mistral/mistral-large-latest"]);

		const endpoints = { supported_endpoint_types: ["openai"] };
		const proxy = await discoverRows(
			[
				{ id: twoVendors, ...endpoints },
				{ id: "mistral/mistral-large-latest", ...endpoints },
			],
			"proxy",
		);
		expect(proxy.map(model => model.id)).toEqual(["mistral/mistral-large-latest"]);
	});

	test("openai-models-list discovery enriches thin /v1/models payloads from the bundled reference catalog", async () => {
		// Thin gateway rows carry no window; a bundled id still gets its intrinsic metadata.
		const registry = await discoverGateway("openai-models-list", [
			{ id: "gpt-5", object: "model", owned_by: "gateway" },
			{ id: "unknown-proxy-model", object: "model", owned_by: "gateway" },
		]);
		expect(registry.find("gw", "gpt-5")).toMatchObject({
			name: "GPT-5",
			contextWindow: 128_000,
			maxTokens: 128_000,
			reasoning: true,
			thinking: { mode: "effort" },
			input: ["text", "image"],
			compat: { supportsReasoningEffort: true, omitReasoningEffort: false },
			// Proxy pricing is untrusted even when the identity resolves.
			cost: ZERO_COST,
		});
		// Unknown model ids stay on the default fallback path.
		const unknown = registry.find("gw", "unknown-proxy-model");
		expect(unknown).toMatchObject({
			contextWindow: 128000,
			reasoning: true,
			thinking: { unverified: true, efforts: THINKING_EFFORTS },
		});
		expect(unknown?.compatConfig).not.toMatchObject({ supportsReasoningEffort: false });
	});

	/** Discover `vendor/host-pinned-model` as provider "custom" against one bundled reference row. */
	async function discoverWithReference(
		type: "openai-models-list" | "proxy",
		referenceProvider: string,
		compat: OpenAICompat,
	): Promise<Model> {
		const reference = buildModel({
			id: "host-pinned-model",
			name: "Host Pinned Model",
			provider: referenceProvider,
			api: "openai-completions",
			baseUrl: "https://pinned-host.example/v1",
			reasoning: true,
			input: ["text"],
			cost: ZERO_COST,
			contextWindow: 128_000,
			maxTokens: 16_384,
			compat,
		});
		vi.spyOn(bundledReferences, "getBundledModelReferenceIndex").mockReturnValue(
			buildModelReferenceIndex([reference]),
		);
		const [model] = await discoverRows([{ id: "vendor/host-pinned-model" }], type);
		expect(model?.reasoning).toBe(true);
		return model!;
	}

	// The reference row's `supportsReasoningEffort: false` is its host's contract,
	// not the model's: a "custom" reference is the discovering host and binds it,
	// while a gateway serving another host's model keeps its own default.
	test.each([
		["openai-models-list", "pinned-host", "high"],
		["proxy", "pinned-host", "high"],
		["openai-models-list", "custom", undefined],
		["proxy", "custom", undefined],
	] as const)(
		"%s discovery from a %s reference that omits reasoning_effort sends %p",
		async (type, referenceProvider, expected) => {
			const model = await discoverWithReference(type, referenceProvider, { supportsReasoningEffort: false });
			expect(await sentReasoningEffort(model, { reasoning: Effort.High })).toBe(expected);
		},
	);

	// A reference's `reasoningEffortMap` rewrites tiers on its own host's wire only.
	test.each([
		["pinned-host", "high"],
		["custom", "max"],
	] as const)(
		"openai-models-list discovery from a %s reference with a reasoning-effort map sends %p",
		async (referenceProvider, expected) => {
			const model = await discoverWithReference("openai-models-list", referenceProvider, {
				reasoningEffortMap: { [Effort.High]: "max" },
			});
			expect(await sentReasoningEffort(model, { reasoning: Effort.High })).toBe(expected);
		},
	);

	test.each(["openai-models-list", "proxy"] as const)(
		"%s discovery distinguishes missing reasoning evidence from advertised true and false",
		async type => {
			const models = await discoverRows(
				[
					{ id: "unlisted-silent" },
					{ id: "unlisted-native", reasoning: true },
					{ id: "unlisted-plain", reasoning: false },
				],
				type,
			);
			const find = (id: string) => models.find(model => model.id === id);
			expect(find("unlisted-silent")).toMatchObject({
				reasoning: true,
				thinking: { unverified: true, efforts: THINKING_EFFORTS },
			});
			expect(find("unlisted-native")?.reasoning).toBe(true);
			expect(find("unlisted-native")?.thinking?.unverified).not.toBe(true);
			expectFields(find("unlisted-plain"), { reasoning: false, thinking: undefined });
		},
	);

	test("openai-models-list discovery keeps MiMo's effort remap on a custom gateway", async () => {
		// The remap is MiMo lineage, not a borrowed host contract: without it a gateway sends `minimal`/`xhigh`,
		// which MiMo does not serve, whenever probing is off.
		// Venice's vendor-prefixed spelling is MiMo too.
		const rows = await discoverRows([{ id: "XiaomiMiMo/MiMo-V2.5" }, { id: "xiaomi-mimo-v2-6-flash" }]);
		expect(rows).toHaveLength(2);
		for (const mimo of rows) {
			expect(mimo?.compat).toMatchObject({ reasoningEffortMap: { minimal: "low", xhigh: "high" } });
		}
	});

	test("openai-models-list discovery marks advertised reasoning ladders reasoning-capable (codex-lb metadata shape)", async () => {
		// codex-lb nests `supported_reasoning_levels`, `default_reasoning_level`, identity and window under `metadata`;
		// `acme-think-1` has no bundled reference, so only the advertised levels make it reasoning-capable.
		const levels = ["low", "medium", "high", "xhigh", "max", "ultra"].map(effort => ({ effort }));
		const registry = await discoverGateway("openai-models-list", [
			{
				id: "acme-think-1",
				object: "model",
				owned_by: "codex-lb",
				metadata: {
					display_name: "Acme Think 1",
					context_window: 272000,
					input_modalities: ["text", "image"],
					supported_reasoning_levels: levels,
					default_reasoning_level: "medium",
				},
			},
		]);
		const advertised = registry.find("gw", "acme-think-1");

		expect(advertised).toMatchObject({
			name: "Acme Think 1",
			contextWindow: 272_000,
			input: ["text", "image"],
			reasoning: true,
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
				defaultLevel: Effort.Medium,
			},
			compat: { supportsReasoningEffort: true },
		});
		expect(await sentReasoningEffort(advertised!, { reasoning: Effort.High })).toBe("high");
	});

	test("openai-models-list discovery reads advertised reasoning ladders from the reasoning object shape", async () => {
		// OpenRouter-style rows carry the ladder as `reasoning: { supported_efforts, default_effort }`.
		const ladder = { supported_efforts: ["low", "high"] };
		const models = await discoverRows([
			{
				id: "acme-object",
				reasoning: { supported_efforts: ["max", "none", "low", "high"], default_effort: "high" },
			},
			{
				id: "acme-object-nested",
				metadata: {
					reasoning: { supported_efforts: [{ effort: "low" }, { effort: "medium" }], default_effort: "medium" },
				},
			},
			{
				id: "acme-flat-and-object",
				supported_reasoning_levels: ["low", "high"],
				reasoning: { supported_efforts: ["medium", "high"], default_effort: "high" },
			},
			{ id: "acme-object-mandatory", reasoning: { ...ladder, mandatory: true } },
			{ id: "acme-object-mandatory-vetoed", reasoning_required: false, reasoning: { ...ladder, mandatory: true } },
			{ id: "acme-object-thinking", reasoning: { ...ladder, mandatory: false } },
		]);
		const find = (id: string) => models.find(model => model.id === id);
		const object = find("acme-object");

		// `none` is the wire off-switch, not an effort tier.
		expect(object).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max], defaultLevel: Effort.High },
			compat: { supportsReasoningEffort: true },
		});
		expect(find("acme-object-nested")?.thinking).toMatchObject({
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium],
			defaultLevel: Effort.Medium,
		});
		// A row sending both shapes keeps the flat ladder and never borrows the object's `default_effort`.
		expect(find("acme-flat-and-object")?.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.High],
			defaultLevel: Effort.Low,
		});
		// `mandatory: true` locks reasoning on unless a flat `reasoning_required` says otherwise,
		// and `mandatory: false` leaves the identity lock of a `-thinking` id alone.
		expect(find("acme-object-mandatory")?.thinking?.requiresEffort).toBe(true);
		expect(find("acme-object-mandatory-vetoed")?.thinking?.requiresEffort).toBe(false);
		expect(find("acme-object-thinking")?.thinking?.requiresEffort).toBe(true);
		// A thinking-off request sends the `none` the object listed instead of the lowest tier.
		expect(await sentReasoningEffort(object!, { disableReasoning: true })).toBe("none");
	});

	test("openai-models-list discovery locks reasoning on for a mandatory reasoning object without a ladder", async () => {
		// Like the OpenRouter catalog mapper, `reasoning: { mandatory: true }` keeps the ladder the row would otherwise get.
		const [silent] = await discoverRows([{ id: "gpt-5" }]);
		const [lockedSilent] = await discoverRows([{ id: "gemini-3-pro-preview" }]);
		const models = await discoverRows([
			{ id: "gpt-5", reasoning: { mandatory: true } },
			{ id: "acme-native", reasoning: true },
			{ id: "acme-mandatory", reasoning: { mandatory: true } },
			{ id: "acme-mandatory-vetoed", reasoning_required: false, reasoning: { mandatory: true } },
			{ id: "gemini-3-pro-preview", reasoning_required: false, reasoning: { mandatory: true } },
		]);
		const find = (id: string) => models.find(model => model.id === id);

		// A referenced id keeps the bundled reference's ladder and gains the lock.
		expect(silent?.thinking?.efforts?.length).toBeGreaterThan(0);
		expect(silent?.thinking?.requiresEffort).not.toBe(true);
		expect(find("gpt-5")?.thinking).toMatchObject({ efforts: silent?.thinking?.efforts, requiresEffort: true });
		// Without a reference the row gets the ladder `reasoning: true` would, locked on.
		const native = find("acme-native");
		expect(native?.thinking?.efforts?.length).toBeGreaterThan(0);
		expect(native?.thinking?.requiresEffort).not.toBe(true);
		const mandatory = find("acme-mandatory");
		expect(mandatory).toMatchObject({
			reasoning: true,
			thinking: { efforts: native?.thinking?.efforts, requiresEffort: true },
		});
		expect(mandatory?.thinking?.unverified).not.toBe(true);
		// A flat `reasoning_required: false` outranks `mandatory` and the catalog lock `gemini-3-pro-preview` keeps when silent.
		expect(lockedSilent?.thinking?.requiresEffort).toBe(true);
		expect(find("gemini-3-pro-preview")?.thinking?.requiresEffort).toBe(false);
		expect(find("acme-mandatory-vetoed")?.thinking?.requiresEffort).toBe(false);
	});

	test("openai-models-list discovery carries advertised effort aliases and mandatory reasoning", async () => {
		// `example-route` names where unserved requests land (unknown names are dropped) and that reasoning
		// cannot be turned off; `acme-*-thinking` ids are locked by identity unless `reasoning_required: false`.
		const levels = { supported_reasoning_levels: ["low", "high"] };
		const registry = await discoverGateway("openai-models-list", [
			{
				id: "example-route",
				supported_reasoning_levels: ["low", "high", "max"],
				default_reasoning_level: "high",
				reasoning_effort_map: { minimal: "high", medium: "high", xhigh: "max", turbo: "low", ultra: "max" },
				reasoning_required: true,
			},
			{ id: "example-optional-route", ...levels, reasoning_required: false },
			{ id: "acme-locked-thinking", ...levels },
			{ id: "acme-unlocked-thinking", ...levels, reasoning_required: false },
		]);
		const model = registry.find("gw", "example-route");
		const optional = registry.find("gw", "example-optional-route");

		expect(model?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.High,
			effortMap: { minimal: "high", medium: "high", xhigh: "max" },
			requiresEffort: true,
			// The listing advertises the ladder, not which request fields the untyped gateway honors.
			dialectUnverified: true,
		});
		expect(optional?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High],
			defaultLevel: Effort.Low,
			requiresEffort: false,
			dialectUnverified: true,
		});
		expect(registry.find("gw", "acme-locked-thinking")?.thinking?.requiresEffort).toBe(true);
		expect(registry.find("gw", "acme-unlocked-thinking")?.thinking?.requiresEffort).toBe(false);
		expect(await sentReasoningEffort(model!, { reasoning: Effort.Minimal }, true)).toBe("high");
		expect(await sentReasoningEffort(model!, { reasoning: Effort.Medium }, true)).toBe("high");
		// With no effort requested, the mandatory route still sends its lowest tier.
		expect(await sentReasoningEffort(model!, {}, true)).toBe("low");
		expect(await sentReasoningEffort(optional!, {}, true)).toBeUndefined();
	});

	test("openai-models-list discovery reads relay rows' advertised service tiers", async () => {
		// Relays republish Codex tiers as bare ids, or (codex-lb) as `{ id }` objects nested under `metadata`.
		const registry = await discoverGateway("openai-models-list", [
			{ id: "gpt-6.1-sol", service_tiers: ["priority", "ultrafast"] },
			{ id: "gpt-6-sol", service_tiers: ["priority"] },
			{ id: "gpt-6-astra", metadata: { service_tiers: [{ id: "ultrafast", name: "Ultrafast" }] } },
		]);
		expect(registry.find("gw", "gpt-6.1-sol")?.serviceTiers).toEqual(["priority", "ultrafast"]);
		expect(registry.find("gw", "gpt-6-sol")?.serviceTiers).toEqual(["priority"]);
		expect(registry.find("gw", "gpt-6-astra")?.serviceTiers).toEqual(["ultrafast"]);
	});

	test("openai-models-list discovery reads server-advertised input modalities for ids absent from the catalog", async () => {
		const vision: Model["input"] = ["text", "image"];
		const registry = await discoverGateway("openai-models-list", [
			{ id: "high", input: vision },
			{ id: "leftover", architecture: { input_modalities: vision } },
			{ id: "synthetic-tier", input_modalities: vision },
			{ id: "low", input: ["text"] },
			{ id: "medium" },
		]);
		// Direct `input`, top-level and OpenRouter-style `architecture.input_modalities` all surface vision;
		// explicit text-only and silent rows stay text-only.
		const inputs = Object.fromEntries(
			["high", "leftover", "synthetic-tier", "low", "medium"].map(id => [id, registry.find("gw", id)?.input]),
		);
		expect(inputs).toEqual({
			high: vision,
			leftover: vision,
			"synthetic-tier": vision,
			low: ["text"],
			medium: ["text"],
		});
	});

	function rosterFor(registry: ModelRegistry, kind: ModelKind) {
		return registry
			.getAll(kind)
			.filter(model => model.provider === "gw")
			.map(model => model.id)
			.sort();
	}

	test("openai-models-list discovery routes explicit non-chat output modalities to their runner kind", async () => {
		const registry = await discoverGateway("openai-models-list", [
			{
				id: "openrouter/openai/text-embedding-3-small",
				architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] },
				context_length: 8192,
			},
			{ id: "bare-embedder", output_modalities: ["embedding"] },
			{ id: "image-generator", output: ["image"] },
			{ id: "vision-chat", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
			{ id: "multimodal-chat", architecture: { output_modalities: ["text", "image"] } },
			{ id: "speech-or-music", architecture: { output_modalities: ["audio"] } },
		]);

		// Embedding rows answer through `{baseUrl}/embeddings`, never the chat API.
		expect(registry.find("gw", "openrouter/openai/text-embedding-3-small")).toMatchObject({
			kind: "embedding",
			api: "openai-embeddings",
			baseUrl: `${GW}/v1`,
			contextWindow: 8192,
			maxTokens: null,
			supportsTools: false,
		});
		expect(registry.find("gw", "bare-embedder")?.kind).toBe("embedding");
		expect(registry.find("gw", "image-generator")).toMatchObject({ kind: "image", api: "openai-images" });
		// Text output (multimodal included) stays on chat; an audio-only row carries too little to pick a runner.
		for (const id of ["vision-chat", "multimodal-chat", "speech-or-music"]) {
			expectFields(registry.find("gw", id), { kind: undefined, api: "openai-completions" });
		}
		expect(rosterFor(registry, "chat")).toEqual(["multimodal-chat", "speech-or-music", "vision-chat"]);
		expect(rosterFor(registry, "embedding")).toEqual(["bare-embedder", "openrouter/openai/text-embedding-3-small"]);
		expect(rosterFor(registry, "image")).toEqual(["image-generator"]);
	});

	test("openai-models-list routes gateway speech and transcription rows by their declared modalities", async () => {
		const textToAudio = { input_modalities: ["text"], output_modalities: ["audio"], modality: "text->audio" };
		const registry = await discoverGateway("openai-models-list", [
			// Poe serves both a TTS voice and a music generator declaring `text->audio` on chat completions.
			{ id: "orpheus-tts", architecture: textToAudio },
			{ id: "lyria", architecture: textToAudio },
			{ id: "vendor/audio-reader", architecture: { input_modalities: ["audio"], output_modalities: ["text"] } },
			// OpenRouter's TTS and STT rows.
			{
				id: "speechify/simba-3.5",
				architecture: { modality: "text->speech", input_modalities: ["text"], output_modalities: ["speech"] },
			},
			{
				id: "x-ai/grok-stt-2.0",
				architecture: {
					modality: "audio->transcription",
					input_modalities: ["audio"],
					output_modalities: ["transcription"],
				},
			},
			{ id: "openrouter/vendor/tts-lite", architecture: { modality: "text->speech" } },
			// Nothing declared: stays chat, whatever the id suggests.
			{ id: "vendor/flash-tts", supported_methods: ["generateContent"] },
			{ id: "vendor/chat", architecture: { modality: "text+image->text", output_modalities: ["text"] } },
			{
				id: "vendor/voice-chat",
				architecture: { input_modalities: ["text", "audio"], output_modalities: ["text", "audio"] },
			},
		]);

		// Audio output, or text from audio input, names no endpoint: chat API.
		for (const id of ["orpheus-tts", "lyria", "vendor/audio-reader"]) {
			expectFields(registry.find("gw", id), { kind: undefined, api: "openai-completions" });
		}
		const runner = { baseUrl: `${GW}/v1`, supportsTools: false };
		expect(registry.find("gw", "speechify/simba-3.5")).toMatchObject({
			kind: "tts",
			api: "openai-speech",
			...runner,
		});
		expect(registry.find("gw", "x-ai/grok-stt-2.0")).toMatchObject({
			kind: "stt",
			api: "openai-transcriptions",
			...runner,
		});
		expect(rosterFor(registry, "chat")).toEqual([
			"lyria",
			"orpheus-tts",
			"vendor/audio-reader",
			"vendor/chat",
			"vendor/flash-tts",
			"vendor/voice-chat",
		]);
		expect(rosterFor(registry, "tts")).toEqual(["openrouter/vendor/tts-lite", "speechify/simba-3.5"]);
		expect(rosterFor(registry, "stt")).toEqual(["x-ai/grok-stt-2.0"]);
	});

	test("openai-models-list with injectV1: false lists {baseUrl}/models verbatim and drops the query from the chat base", async () => {
		// Gateways like opper.ai root their OpenAI surface at a versioned path, where a forced `/v1/models` lists
		// different models; chat appends `/chat/completions` to the base, so a query string would corrupt it.
		writeRawModelsJson({
			opper: provider("https://api.opper.ai/v3/compat?token=gateway", {
				type: "openai-models-list",
				injectV1: false,
			}),
		});
		const registry = newRegistry(
			routes({ "https://api.opper.ai/v3/compat/models": { data: [{ id: "opper-full-a" }] } }),
		);
		await registry.refresh();
		expect(registry.find("opper", "opper-full-a")?.baseUrl).toBe("https://api.opper.ai/v3/compat");
	});

	test("proxy discovery maps advertised context, endpoint routing, modalities, output caps and names", async () => {
		const openai = { supported_endpoint_types: ["openai"] };
		const cases: [Json, Json][] = [
			[
				{ id: "anthropic-model", supported_endpoint_types: ["anthropic"], context_length: 200000 },
				{ api: "anthropic-messages", contextWindow: 200000 },
			],
			[
				{ id: "openai-model", ...openai, context_length: 65536 },
				{ api: "openai-completions", contextWindow: 65536 },
			],
			// A non-positive upstream context_length falls through to the default, never a broken `0` window.
			[{ id: "zero-context-model", ...openai, context_length: 0 }, { contextWindow: 128000 }],
			[
				{
					id: "vision-row",
					...openai,
					context_length: 200000,
					input_modalities: ["text", "image"],
					max_output_tokens: 64000,
				},
				{ input: ["text", "image"], maxTokens: 64000 },
			],
			// OpenRouter-shaped rows carry the modalities under `architecture`.
			[
				{
					id: "architecture-row",
					supported_endpoint_types: ["anthropic"],
					context_length: 200000,
					architecture: { input_modalities: ["text", "image", "pdf"] },
					limits: { max_output_tokens: 32000 },
				},
				{ input: ["text", "image"], maxTokens: 32000 },
			],
			// No advertised modalities stays text-only; an output cap above the window is clamped to it.
			[
				{ id: "clamped-row", ...openai, context_length: 32000, max_output_tokens: 999999 },
				{ input: ["text"], maxTokens: 32000 },
			],
			// The proxy-reported name outranks the bundled one, which still fills a silent row.
			[{ id: "act_two", name: "Act Two", ...openai }, { name: "Act Two" }],
			[{ id: "gpt-5", ...openai, context_length: 128000 }, { name: "GPT-5" }],
		];
		const registry = await discoverGateway(
			"proxy",
			cases.map(([row]) => row),
		);

		for (const [row, expected] of cases) {
			expect(registry.find("gw", String(row.id))).toMatchObject({ id: row.id, ...expected });
		}
	});

	test("proxy discovery adopts the ladder its /v1/models rows advertise and sends it as reasoning_effort", async () => {
		// `acme-think-1` is absent from the bundled catalog: only the advertised ladder gives it a dial.
		const registry = await discoverGateway("proxy", [
			{
				id: "acme-think-1",
				supported_endpoint_types: ["openai"],
				supported_reasoning_levels: ["none", "low", "high", "max"].map(effort => ({ effort })),
			},
			{ id: "acme-plain", supported_endpoint_types: ["openai"] },
		]);
		const advertised = registry.find("gw", "acme-think-1");

		// `none` is the wire off-switch, not an effort tier.
		expect(advertised).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max] },
			compat: { supportsReasoningEffort: true, omitReasoningEffort: false },
		});
		expect(await sentReasoningEffort(advertised!, { reasoning: Effort.Max })).toBe("max");
		// A thinking-off request sends the advertised off-switch instead of paying for the lowest tier.
		expect(await sentReasoningEffort(advertised!, { disableReasoning: true })).toBe("none");
		// A silent row remains eligible for request-time capability discovery.
		const plain = registry.find("gw", "acme-plain");
		expect(plain).toMatchObject({ reasoning: true, thinking: { unverified: true, efforts: THINKING_EFFORTS } });
		expect(plain?.compatConfig).not.toMatchObject({ supportsReasoningEffort: false });
	});

	const ladder = (...efforts: string[]) => ({ supported_reasoning_levels: efforts.map(effort => ({ effort })) });
	test.each([
		[
			// The bundled class-rule default `max` is outside the served ladder, so the first tier is pinned.
			"pins an advertised ladder's default so catalog policy cannot inject a tier it omits",
			{ id: "kimi-k3", ...ladder("low", "high") },
			{},
			{ thinking: { efforts: [Effort.Low, Effort.High], defaultLevel: Effort.Low } },
		],
		[
			// Pinning the first tier would demote every session: `defaultLevel` outranks the user's setting.
			"keeps a catalog default that the advertised ladder contains",
			{ id: "kimi-k3", ...ladder("low", "high", "max") },
			{},
			{ thinking: { efforts: [Effort.Low, Effort.High, Effort.Max], defaultLevel: Effort.Max } },
		],
		[
			"honors a row that declares it does not reason over a reasoning-enabled reference",
			{ id: "gpt-5", reasoning: false, ...ladder("low", "max") },
			{},
			{ reasoning: false, thinking: undefined, compat: { supportsReasoningEffort: false } },
		],
		[
			"reads a reasoning denial nested under metadata",
			{ id: "gpt-5", metadata: { reasoning: false, ...ladder("low") } },
			{},
			{ reasoning: false, thinking: undefined },
		],
		[
			// The opt-out falls back to the bundled reference (absent here), not merely hiding the picker entry.
			"ignores the advertised ladder when discovery.advertisedReasoning is false",
			{ id: "acme-think-1", ...ladder("low", "max") },
			{ advertisedReasoning: false },
			{ reasoning: true, thinking: { unverified: true, efforts: THINKING_EFFORTS } },
		],
		[
			// Adaptive-vs-budget is an Anthropic wire choice the identity still owns.
			"keeps an Anthropic row's thinking mode while adopting the advertised ladder",
			{ id: "claude-sonnet-4-6", supported_endpoint_types: ["anthropic"], ...ladder("low", "high") },
			{},
			{ api: "anthropic-messages", thinking: { mode: "anthropic-adaptive", efforts: [Effort.Low, Effort.High] } },
		],
	])("proxy discovery %s", async (_label, row, discovery, expected) => {
		const registry = await discoverGateway("proxy", [{ supported_endpoint_types: ["openai"], ...row }], {
			discovery: { type: "proxy", ...discovery },
		});
		expectFields(registry.find("gw", row.id), expected);
	});

	function copilotBase() {
		const base = getBundledModel("github-copilot", "gpt-5.3-codex");
		if (!base?.headers) throw new Error("Expected bundled Copilot base to carry transport headers");
		return base;
	}

	/** A synthesized Copilot `-1m` long-context variant routed to its base via `requestModelId`. */
	function copilotLongContextVariant(base: Model) {
		return buildModel({
			...(base as ModelSpec<"openai-responses">),
			id: "gpt-5.3-codex-1m",
			name: "GPT-5.3 Codex (1M)",
			requestModelId: "gpt-5.3-codex",
			contextWindow: 1_050_000,
		});
	}

	test("startup restores a legacy stale-marked Copilot -1m variant via requestModelId (#6037, #6284)", async () => {
		// The cache omits headers, and legacy id-only writes flag the variant unrestorable (its base is a different
		// id); the startup loader must still recover the headers from the bundled base and keep it selectable.
		const base = copilotBase();
		authStorage.keys.setRuntime("github-copilot", "ghp_test_token");
		const cacheProviderId = resolveModelCacheProviderId("github-copilot", { apiKey: "ghp_test_token" });
		cacheModels(cacheProviderId, [copilotLongContextVariant(base)]);
		const db = new Database(cacheDbPath);
		db.run("UPDATE model_cache SET header_restore_version = 0 WHERE provider_id = ?", [cacheProviderId]);
		db.close();

		const registry = newRegistry();
		await registry.hydrateCredentialScopedModelCaches();

		expect(registry.find("github-copilot", "gpt-5.3-codex-1m")?.headers).toEqual(base.headers);
	});

	test("repeated Copilot cache hydration keeps the cached catalog with two signed-in accounts", async () => {
		// Repeated offline reads must keep selecting account A rather than rotating to account B's empty namespace.
		const base = copilotBase();
		const expires = Date.now() + 3_600_000;
		await authStorage.credentials.set("github-copilot", [
			{ type: "oauth", access: "gho_account_a", refresh: "refresh-a", expires },
			{ type: "oauth", access: "gho_account_b", refresh: "refresh-b", expires },
		]);
		// Discovery's Copilot key is the structured peek of account A.
		const accountACacheId = resolveModelCacheProviderId("github-copilot", {
			apiKey: JSON.stringify({ token: "gho_account_a" }),
		});
		writeModelCache(accountACacheId, Date.now(), [copilotLongContextVariant(base)], true, "", cacheDbPath, [base]);

		const registry = newRegistry();
		await registry.hydrateCredentialScopedModelCaches();
		await registry.hydrateCredentialScopedModelCaches();

		expect(registry.find("github-copilot", "gpt-5.3-codex-1m")?.headers).toEqual(base.headers);
	});

	test("launch cache hydration shares overlapping scopes and rechecks fresh inputs after settling", async () => {
		const key = "cursor-key-initial";
		authStorage.keys.setRuntime("cursor", key);
		authStorage.keys.setRuntime("github-copilot", "gho_copilot");
		authStorage.keys.setRuntime("unrelated-provider", "sk-unrelated");
		const model = localModel("cursor", "scoped-cursor-model", {
			name: "Initial Cursor catalog",
			api: "cursor-agent",
			baseUrl: "https://api2.cursor.sh",
			maxTokens: 4096,
		});
		const cacheProviderId = resolveModelCacheProviderId("cursor", { apiKey: key });
		const fingerprint = fingerprintStaticModels([], { authoritative: true });
		expect(writeModelCache(cacheProviderId, Date.now(), [model], true, fingerprint, cacheDbPath)).toBe("written");
		const peek = vi.spyOn(authStorage.keys, "peek");
		const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
		const registry = newRegistry(fetchMock);
		const hydrate = registry.createStartupModelCacheHydrator();
		await Promise.all([hydrate(new Set(["GitHub-Copilot"])), hydrate(new Set(["github-copilot", "Cursor"]))]);

		expect(peek.mock.calls.map(([providerId]) => providerId).sort()).toEqual(["cursor", "github-copilot"]);
		expect(registry.find("cursor", model.id)?.name).toBe(model.name);
		expect(registry.getProviderDiscoveryState("cursor")?.status).toBe("cached");
		const base = getBundledModel("github-copilot", "gpt-5.6-sol");
		if (!base) throw new Error("Expected a bundled Copilot model");
		const copilotId = "scoped-copilot-model";
		expect(registry.find("github-copilot", copilotId)).toBeUndefined();
		writeModelCache(
			resolveModelCacheProviderId("github-copilot", { apiKey: "gho_copilot" }),
			Date.now(),
			[{ ...base, id: copilotId, requestModelId: base.id }],
			true,
			"",
			cacheDbPath,
			[base],
		);
		await hydrate(new Set(["github-copilot"]));
		expect(registry.find("github-copilot", copilotId)?.name).toBe(base.name);

		// An independent SQLite writer can replace the row without changing our auth/config
		// or going through this process's model-cache invalidation.
		const db = new Database(cacheDbPath);
		try {
			db.run("UPDATE model_cache SET models = replace(models, ?, ?) WHERE provider_id = ?", [
				model.name,
				"Rewritten Cursor catalog",
				cacheProviderId,
			]);
		} finally {
			db.close();
		}
		const cursorOnly = new Set(["cursor"]);
		peek.mockClear();
		await hydrate(cursorOnly);
		expect(peek).toHaveBeenCalledTimes(1);
		expect(registry.find("cursor", model.id)?.name).toBe(model.name);

		await registry.hydrateCredentialScopedModelCaches(cursorOnly);
		expect(registry.find("cursor", model.id)?.name).toBe("Rewritten Cursor catalog");
		// A normal refresh superseded the launch's state; cache this hit for the launch again
		// and check the next call actually validates the key.
		await hydrate(cursorOnly);

		const rotatedKey = "cursor-key-rotated";
		const rotatedCacheId = resolveModelCacheProviderId("cursor", { apiKey: rotatedKey });
		const rotated = { ...model, name: "Rotated Cursor catalog" };
		expect(writeModelCache(rotatedCacheId, Date.now(), [rotated], true, fingerprint, cacheDbPath)).toBe("written");
		authStorage.keys.setRuntime("cursor", rotatedKey);
		peek.mockRejectedValueOnce(new Error("transient peek failure"));
		await hydrate(cursorOnly);
		expect(registry.find("cursor", model.id)?.name).toBe("Rewritten Cursor catalog");
		await hydrate(cursorOnly);
		expect(registry.find("cursor", model.id)?.name).toBe(rotated.name);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("Cursor startup hydration reads the row discovery wrote after the access token expired", async () => {
		// Cursor rows are keyed on the token's account subject, so a rotated token keys the same row. Startup
		// hydration reads offline, where peek drops an expired token; it must still key that row.
		const jwt = (claims: Record<string, unknown>) =>
			`${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
		const base = getBundledModel("cursor", "claude-opus-5-5");
		if (!base) throw new Error("Expected bundled Cursor claude-opus-5-5 model to exist");
		const discovered = buildModel({
			...(base as ModelSpec<"cursor-agent">),
			id: "claude-opus-5-5-1m",
			name: "Claude Opus 5.5 (1M)",
			contextWindow: 1_000_000,
		});
		const tokenAtWrite = jwt({ sub: "auth0|user_a", iat: 1_800_000_000, exp: 1_800_003_600 });
		const expiredStoredToken = jwt({ sub: "auth0|user_a", iat: 1_800_086_400, exp: 1_800_090_000 });
		const writeKey = cursorModelManagerOptions({ apiKey: tokenAtWrite }).cacheProviderId;
		if (!writeKey) throw new Error("Expected Cursor manager options to name a cache namespace");
		// Cursor discovery is authoritative: the row carries the manager's static fingerprint.
		const fingerprint = fingerprintStaticModels(getBundledModels("cursor"), { authoritative: true });
		writeModelCache(writeKey, Date.now(), [discovered], true, fingerprint, cacheDbPath);
		const authDbPath = path.join(tempDir, "startup-auth.db");
		authStorage.close();
		authStorage = await AuthStorage.create(authDbPath);
		// Hydration must adopt credentials written through a separate connection after its store opened.
		const writer = await AuthStorage.create(authDbPath);
		try {
			await writer.credentials.set("cursor", {
				type: "oauth",
				access: expiredStoredToken,
				refresh: "cursor-refresh",
				expires: Date.now() - 60_000,
			});
		} finally {
			writer.close();
		}

		const poll = vi.spyOn(authStorage.credentials, "poll");
		const peek = vi.spyOn(authStorage.keys, "peek");
		const registry = newRegistry();
		await registry.hydrateCredentialScopedModelCaches(new Set());
		await registry.hydrateCredentialScopedModelCaches(new Set(["openai", "cursor/not-a-provider"]));
		expect(poll).not.toHaveBeenCalled();
		expect(peek).not.toHaveBeenCalled();

		await registry.hydrateCredentialScopedModelCaches(new Set(["CuRsOr"]));

		expect(peek.mock.calls).toEqual([
			["cursor", undefined],
			["cursor", { includeExpired: true }],
		]);
		expect(registry.find("cursor", "claude-opus-5-5-1m")?.contextWindow).toBe(1_000_000);
	});

	test("startup drops a current Copilot alias whose headers differ from its bundled base", () => {
		const base = copilotBase();
		const cachedAlias = buildModel({
			...(base as ModelSpec<"openai-responses">),
			id: "gpt-5.6-sol-custom",
			name: "GPT-5.6 Sol Custom Route",
			requestModelId: "gpt-5.6-sol",
			headers: { "X-Tenant-Route": "tenant-a" },
		});
		writeModelCache(resolveModelCacheProviderId("github-copilot"), Date.now(), [cachedAlias], true, "", cacheDbPath, [
			base,
		]);

		const registry = newRegistry();

		expect(registry.find("github-copilot", cachedAlias.id)).toBeUndefined();
		expect(registry.find("github-copilot", base.id)?.headers).toEqual(base.headers);
	});
});
