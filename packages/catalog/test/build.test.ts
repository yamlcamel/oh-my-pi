import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import * as bundled from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const { getBundledModels, getBundledModelSlice } = bundled;

function spec<TApi extends Api>(api: TApi, overrides: Partial<ModelSpec<TApi>> = {}): ModelSpec<TApi> {
	return {
		id: "some-model",
		name: "Some Model",
		api,
		provider: "custom",
		baseUrl: "https://api.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		...overrides,
	} as ModelSpec<TApi>;
}

const chatSpec = (overrides: Partial<ModelSpec<"openai-completions">> = {}) => spec("openai-completions", overrides);
const respSpec = (overrides: Partial<ModelSpec<"openai-responses">> = {}) => spec("openai-responses", overrides);

const hosts = {
	openai: { provider: "openai", baseUrl: "https://api.openai.com/v1" },
	openrouter: { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
	fireworks: { provider: "fireworks", baseUrl: "https://api.fireworks.ai/inference/v1" },
	nvidia: { provider: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1" },
	moonshot: { provider: "moonshot", baseUrl: "https://api.moonshot.ai/v1" },
	zen: { provider: "opencode-zen", baseUrl: "https://opencode.ai/zen/v1" },
};
const vision: { input: Array<"text" | "image"> } = { input: ["text", "image"] };
const GATEWAY = "https://gateway.example/v1";

/** Exact equality on just the listed fields (missing fields compare as undefined). */
function expectFields(actual: object | undefined, expected: Record<string, unknown>): void {
	const source = (actual ?? {}) as Record<string, unknown>;
	const picked: Record<string, unknown> = {};
	for (const key in expected) picked[key] = source[key];
	expect(picked).toEqual(expected);
}

const byId = <T extends { id: string }>(models: readonly T[], id: string) => models.find(model => model.id === id);

/** Rebuild a built model on another route, as a provider override would. */
function reroute(model: Model<"openai-responses">, target: Partial<ModelSpec<"openai-responses">>) {
	return buildModel({ ...model, ...target, compat: model.compatConfig } as ModelSpec<"openai-responses">)
		.supportsComputerUse;
}

describe("buildModel", () => {
	it("lets sparse overrides win over detection and keeps the verbatim config", () => {
		expect(buildModel(chatSpec()).compatConfig).toBeUndefined();
		const sparse = { supportsDeveloperRole: true } as const;
		const model = buildModel(
			chatSpec({ provider: "groq", baseUrl: "https://api.groq.com/openai/v1", compat: sparse }),
		);
		// Detection would say false for a non-OpenAI host; the override wins.
		expect(model.compat.supportsDeveloperRole).toBe(true);
		expect(model.compatConfig).toBe(sparse);
	});

	it.each([
		["Anthropic: Claude Opus 4.6 (Fast) ($$$$)", "Claude Opus 4.6 (Fast)"],
		["Claude Opus 4.5 (latest)", "Claude Opus 4.5"],
		["Stealth: Claude Opus 4.6 (20% off)", "Claude Opus 4.6"],
		["NousResearch: Hermes 2 Pro (retires Jun 5)", "Hermes 2 Pro"],
		["Z.ai: GLM 5", "GLM 5"],
		// Variant tags that map to distinct wire ids stay.
		["Trinity Large Preview (free)", "Trinity Large Preview (free)"],
		["Grok 4.1 Fast (Non-Reasoning)", "Grok 4.1 Fast (Non-Reasoning)"],
		["GPT-4o (2024-08-06)", "GPT-4o (2024-08-06)"],
		["Claude Haiku 3.5 (EU)", "Claude Haiku 3.5 (EU)"],
		["Llama-3.3+(3.1v3.3)-70B-Hanami-x1", "Llama-3.3+(3.1v3.3)-70B-Hanami-x1"],
	])("cleans display name %s", (raw, cleaned) => {
		expect(buildModel(chatSpec({ name: raw })).name).toBe(cleaned);
	});

	it("recomputes inferred computer capability on reroute while preserving explicit metadata", () => {
		const direct = respSpec({ id: "gpt-5.4", name: "GPT-5.4", reasoning: true, ...vision, ...hosts.openai });
		expect(reroute(buildModel(direct), { baseUrl: GATEWAY })).toBe(false);
		expect(reroute(buildModel(direct), { provider: "gpt-proxy" })).toBe(false);
		expect(reroute(buildModel({ ...direct, supportsComputerUse: true }), { baseUrl: GATEWAY })).toBe(true);
		expect(reroute(buildModel({ ...direct, supportsComputerUse: false }), {})).toBe(false);
	});

	it.each<[string, string, Array<"text" | "image">]>([["jev-latest", "unrelated-provider", ["text"]]])(
		"exposes TypeSafe image input only for confirmed direct ids: %s on %s",
		(id, provider, input) => {
			expect(buildModel(spec("typesafe", { id, provider, baseUrl: "https://api.typesafe.ai" })).input).toEqual(
				input,
			);
		},
	);

	it("prices Copilot Haiku 5.5 cache legs and gives its -1m row no second long-context tier", () => {
		// `billing.token_prices` carries no cache prices for Haiku 5.5, so discovery yields $0 cache legs.
		const copilot = (id: string, cost: ModelSpec["cost"]) =>
			buildModel(chatSpec({ id, provider: "github-copilot", cost }));
		const card = { input: 0.1, output: 0.5, cacheRead: 0, cacheWrite: 0 };
		expect(copilot("claude-haiku-5.5", card).cost).toEqual({ ...card, cacheRead: 0.01, cacheWrite: 0.125 });
		// The `-1m` sibling is the long tier itself; a nested tier would charge it 5x twice.
		const long = copilot("claude-haiku-5.5-1m", { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 });
		expect(long.cost.longContext).toBeUndefined();
	});
});

describe("Responses native-resolution image compatibility", () => {
	it.each([["custom opt-in", "custom", "openai-responses", "http://127.0.0.1:8080/v1", true]] as const)(
		"lets explicit image-detail compat win: %s",
		(_label, provider, api, baseUrl, supported) => {
			const compat = { supportsImageDetailOriginal: supported };
			const model = buildModel(spec(api, { id: "grok-4.3", provider, baseUrl, ...vision, compat }));
			expect(model.compat.supportsImageDetailOriginal).toBe(supported);
		},
	);
});

describe("resolved compat detection", () => {
	const dsReasoner = { id: "deepseek-v4-flash", reasoning: true };
	const loopback = "http://127.0.0.1:8080/v1";
	const dsml = { streamMarkupHealingPattern: "dsml" };
	const clamp = { clampOutputToModelMax: true };
	const noClamp = { clampOutputToModelMax: false };
	const localStreams = { ...clamp, streamFirstEventTimeoutMs: 0, streamIdleTimeoutMs: 300_000 };
	const localQwen = { replayReasoningContent: true, qwenPreserveThinking: true, toolSchemaFlavor: "grammar" };
	const qwenTemplate = {
		id: "qwen3.8-27b",
		reasoning: true,
		compat: { thinkingFormat: "qwen-chat-template" },
	} as const;
	const cache30m = { supportsPromptCacheBreakpoints: true, promptCacheBreakpointTtl: "30m" } as const;

	const cases: Array<[ModelSpec, Record<string, unknown>]> = [
		[respSpec(), { promptCacheSessionHeader: undefined }],
		[chatSpec({ ...dsReasoner, baseUrl: "https://opencode.ai/zen/go/v1" }), { supportsForcedToolChoice: false }],
		[chatSpec({ baseUrl: "https://proxy.example/mistral.ai/v1" }), { requiresAssistantAfterToolResult: true }],
		// Gemini 4 answers user text after a function response with MALFORMED_RESPONSE; 3.x does not.
		// OpenRouter's Gemini translator fuzzy-parses raw string tool outputs unless wrapped as JSON objects;
		// Gemma and non-Gemini OpenRouter models, and non-OpenRouter Gemini hosts, stay unwrapped.
		[
			chatSpec({ provider: "github-copilot", id: "gemini-4-neon", baseUrl: "https://api.githubcopilot.com" }),
			{ foldUserAfterToolResult: true, wrapToolResultJson: false, reasoningOpaqueReplay: true },
		],
		[
			respSpec({ id: "gemini-4-neon", baseUrl: "https://proxy.example/v1" }),
			{ foldUserAfterToolResult: true, wrapToolResultJson: false },
		],
		// vLLM's Llama 3 templates reject multi-call assistant turns; Llama 4 takes parallel calls.
		[chatSpec({ id: "llama3.3:70b", baseUrl: "http://localhost:8000/v1" }), { splitToolCalls: true }],
		[chatSpec({ id: "MiniMax-M2" }), { reasoningDeltasMayBeCumulative: true }],
		[chatSpec({ id: "kimi-k2.7-code", reasoning: true }), { streamIdleTimeoutMs: undefined }],
		[chatSpec({ id: "some-reasoner", reasoning: true }), { streamIdleTimeoutMs: undefined }],
		[
			chatSpec({
				provider: "nous",
				id: "deepseek/deepseek-v4-flash-0731",
				baseUrl: "https://inference-api.nousresearch.com/v1",
			}),
			dsml,
		],
		[chatSpec({ id: "deepseek-v4-pro" }), dsml],
		[chatSpec({ baseUrl: loopback }), clamp],
		[chatSpec({ baseUrl: "http://192.168.1.10:8080/v1" }), clamp],
		[chatSpec({ baseUrl: "http://box.local:8080/v1" }), clamp],
		[chatSpec({ baseUrl: "https://api.example.com./v1" }), noClamp],
		[chatSpec({ ...qwenTemplate, baseUrl: "http://box.local.:8133/v1" }), { ...localStreams, ...localQwen }],
		[chatSpec({ ...qwenTemplate, baseUrl: "http://localhost.:8133/v1" }), { ...localStreams, ...localQwen }],
		[respSpec({ baseUrl: "http://10.0.0.8:8080/v1" }), clamp],
		[respSpec({ baseUrl: "http://box.local.:8133/v1" }), localStreams],
		[chatSpec({ id: "gpt-5.6", compat: cache30m }), cache30m],
	];

	const label = ({ api, provider, id, baseUrl, reasoning, compat }: ModelSpec) =>
		`${api} ${provider}/${id}${reasoning ? " reasoning" : ""}${compat ? " +compat" : ""} @ ${baseUrl}`;
	it.each(cases.map(([modelSpec, expected]) => [label(modelSpec), modelSpec, expected] as const))(
		"%s",
		(_label, modelSpec, expected) => {
			expectFields(resolveModelPolicy(modelSpec).compat, expected);
		},
	);

	it("omits reasoningOpaqueReplay on Copilot responses specs", () => {
		expect(
			"reasoningOpaqueReplay" in
				resolveModelPolicy(
					respSpec({ provider: "github-copilot", id: "gemini-4-neon", baseUrl: "https://api.githubcopilot.com" }),
				).compat,
		).toBe(false);
	});
});

describe("isOfficialAnthropicApiUrl", () => {
	it.each([
		[undefined, true],
		["https://api.anthropic.com/v1", true],
		["http://api.anthropic.com", false],
		["https://api.anthropic.com.evil.com", false],
	])("%s → %s", (baseUrl, official) => {
		expect(isOfficialAnthropicApiUrl(baseUrl)).toBe(official);
	});
});

/** `it` with a fresh, private model-cache database. */
function cacheTest(name: string, run: (dbPath: string) => Promise<void>): void {
	it(name, async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-build-test-"));
		try {
			await run(path.join(dir, "models.db"));
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
}

function withDb<T>(dbPath: string, use: (db: Database) => T): T {
	const db = new Database(dbPath);
	try {
		return use(db);
	} finally {
		db.close();
	}
}

const PROVIDER = "cache-test";
function cacheColumn(dbPath: string, column: string, providerId = PROVIDER): unknown {
	const sql = `SELECT ${column} AS value FROM model_cache WHERE provider_id = ?`;
	return withDb(dbPath, db => db.query<{ value: unknown }, [string]>(sql).get(providerId)?.value);
}
const cacheRowCount = (dbPath: string) =>
	withDb(dbPath, db => db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM model_cache").get()?.count);
const cachedCount = (dbPath: string, providerId: string) =>
	readModelCache(providerId, Infinity, Date.now, dbPath)?.models.length;
const persistedModels = <T>(dbPath: string) => JSON.parse(String(cacheColumn(dbPath, "models") ?? "[]")) as T[];

/** A dynamic discovery stub whose result tests swap between calls. */
function discovery<T>(result: T) {
	const source = {
		result,
		fetches: 0,
		fetch: async () => {
			source.fetches++;
			return source.result;
		},
	};
	return source;
}

/** Options for an authoritative discovery-only provider with a controllable clock. */
function authoritative<T>(cacheDbPath: string, source: { fetch: () => Promise<T> }, now = () => 1_000_000) {
	const fetchDynamicModels = source.fetch;
	return {
		providerId: PROVIDER,
		staticModels: [],
		dynamicModelsAuthoritative: true,
		cacheDbPath,
		now,
		fetchDynamicModels,
	};
}

const ids = (models: readonly { id: string }[]) => models.map(model => model.id);
const RETRY_MS = 5 * 60 * 1_000;

describe("model cache materialized round trip", () => {
	const imageRunner = { kind: "image", api: "openai-images", supportsTools: false } as const;
	it("fingerprints current static content without mutating caller arrays", () => {
		for (const models of [[chatSpec()], Object.freeze([chatSpec()])]) {
			const initial = fingerprintStaticModels(models);
			models[0]!.name = "Changed in place";
			expect(fingerprintStaticModels(models)).not.toBe(initial);
		}
	});

	it("preserves bundled content and policy identities across shared slice lookups", () => {
		const shared = getBundledModelSlice("anthropic");
		const copy = getBundledModels("anthropic");
		expect(getBundledModelSlice("anthropic")).toBe(shared);
		expect(Object.isFrozen(shared)).toBe(true);
		for (const policy of [{}, { additive: true }, { authoritative: true }, { authoritative: true, additive: true }]) {
			expect(fingerprintStaticModels(shared, policy)).toBe(fingerprintStaticModels(copy, policy));
		}
	});

	cacheTest("skips bundled rows for a matching scoped cache unless headers need restoring", async cacheDbPath => {
		const rows = getBundledModels("github-copilot");
		const model = rows.find(row => row.headers)!;
		const fingerprint = fingerprintStaticModels(rows, { authoritative: true, additive: true });
		const options = {
			providerId: "github-copilot",
			cacheProviderId: PROVIDER,
			cacheDbPath,
			now: () => 1_000,
			dynamicModelsAuthoritative: true,
			modelsDev: { additiveOnly: true, fetch: async () => [], map: () => [] },
		};
		const slice = spyOn(bundled, "getBundledModelSlice");
		try {
			writeModelCache(PROVIDER, 1_000, [{ ...model, headers: undefined }], true, fingerprint, cacheDbPath);
			const headerless = await resolveProviderModels(options, "offline");
			expect(headerless).toMatchObject({ source: "cache", models: [{ id: model.id }] });
			expect(headerless.models[0]?.headers).toBeUndefined();
			expect(slice).not.toHaveBeenCalled();

			writeModelCache(PROVIDER, 1_000, [model], true, fingerprint, cacheDbPath, rows);
			const restored = await resolveProviderModels(options, "offline");
			expect(restored.models).toMatchObject([{ id: model.id, headers: model.headers }]);
			expect(slice).toHaveBeenCalledWith("github-copilot");
		} finally {
			slice.mockRestore();
		}
	});

	cacheTest("persists and directly restores fully resolved models with their sparse provenance", async cacheDbPath => {
		const sparse = { supportsDeveloperRole: true } as const;
		const modelSpec = chatSpec({ provider: PROVIDER, compat: sparse });
		const options = { providerId: PROVIDER, staticModels: [], cacheDbPath };
		const online = await resolveProviderModels({ ...options, fetchDynamicModels: async () => [modelSpec] }, "online");
		const [persisted] = persistedModels<Model<"openai-completions">>(cacheDbPath);
		expectFields(persisted, { compatConfig: sparse, identity: online.models[0]!.identity });
		expectFields(persisted!.compat, { supportsDeveloperRole: true, isOpenRouterHost: false });

		// A compatible materialized row is trusted rather than sent back through buildModel.
		persisted!.compat.supportsDeveloperRole = false;
		const models = JSON.stringify([persisted]);
		withDb(cacheDbPath, db => db.run("UPDATE model_cache SET models = ?", [models]));
		const model = byId((await resolveProviderModels<"openai-completions">(options, "offline")).models, modelSpec.id);
		expect(model?.compat.supportsDeveloperRole).toBe(false);
		expect(model?.compatConfig).toEqual(sparse);
	});

	cacheTest("keeps bundled runner models when authoritative chat discovery collides or empties", async cacheDbPath => {
		const image: ModelSpec = { ...chatSpec({ id: "collision", provider: PROVIDER }), ...imageRunner };
		const speech: ModelSpec = { ...image, id: "tts-only", kind: "tts", api: "openai-speech" };
		const source = discovery<ModelSpec[]>([
			chatSpec({ id: image.id, provider: PROVIDER }),
			chatSpec({ id: "live-chat", provider: PROVIDER }),
			{ ...image, id: "live-image" },
		]);
		const options = {
			...authoritative(cacheDbPath, source),
			staticModels: [image, speech, chatSpec({ id: "retired-chat", provider: PROVIDER })],
		};
		const refreshed = await resolveProviderModels(options, "online");
		expect(ids(refreshed.models).sort()).toEqual(["collision", "live-chat", "live-image", "tts-only"]);
		expect(byId(refreshed.models, image.id)).toMatchObject(imageRunner);
		expect(byId((await resolveProviderModels(options, "offline")).models, image.id)?.api).toBe("openai-images");

		const refreshedImage = { name: "Refreshed Image", api: "openrouter-images", contextWindow: 32_000 };
		source.result = [{ ...image, ...refreshedImage }];
		const explicit = await resolveProviderModels(options, "online");
		expect(byId(explicit.models, image.id)).toMatchObject({ ...refreshedImage, kind: "image" });

		source.result = [];
		const emptied = await resolveProviderModels(options, "online");
		expect(ids(emptied.models).sort()).toEqual([image.id, speech.id]);
	});

	cacheTest("preserves static long-context pricing through dynamic refresh and cache restore", async cacheDbPath => {
		const longContext = { inputThreshold: 272_000, input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2.5 };
		const cost = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25, longContext };
		const staticModel = chatSpec({ provider: PROVIDER, cost });
		const dynamicCost = { input: 3, output: 4, cacheRead: 0.3, cacheWrite: 3.75 };
		const options = { providerId: PROVIDER, staticModels: [staticModel], cacheDbPath };
		const fetchDynamicModels = async () => [{ ...staticModel, cost: dynamicCost }];
		const online = await resolveProviderModels({ ...options, fetchDynamicModels }, "online");
		expect(online.models[0]?.cost).toEqual({ ...dynamicCost, longContext });
		const offline = await resolveProviderModels(options, "offline");
		expect(offline.models[0]?.cost.longContext).toEqual(longContext);
	});

	cacheTest("keeps rows materialized under another build or rules policy beside this build's row", async dbPath => {
		const model = buildModel(chatSpec({ provider: PROVIDER }));
		writeModelCache("stale-policy", Date.now(), [model], true, "", dbPath);
		writeModelCache("other-policy", Date.now(), [model], true, "", dbPath);
		withDb(dbPath, db => db.run("UPDATE model_cache SET materialization_policy = 'stale-builder:stale-rules'"));

		// Another app version's rows read as absent and are not mass-deleted on
		// open; this build's next write adds its own row instead of replacing theirs.
		expect(cachedCount(dbPath, "stale-policy")).toBeUndefined();
		expect(cacheRowCount(dbPath)).toBe(2);
		writeModelCache("stale-policy", Date.now(), [model], true, "", dbPath);
		expect([cachedCount(dbPath, "stale-policy"), cachedCount(dbPath, "other-policy")]).toEqual([1, undefined]);
		expect(cacheRowCount(dbPath)).toBe(3);
	});

	cacheTest("invalidates schema-v10 rows that predate computer-use capability provenance", async dbPath => {
		writeModelCache(PROVIDER, Date.now(), [buildModel(respSpec({ ...hosts.openai, ...vision }))], true, "", dbPath);
		withDb(dbPath, db => db.run("UPDATE model_cache SET version = 10"));
		expect(cachedCount(dbPath, PROVIDER)).toBeUndefined();
		expect(cacheRowCount(dbPath)).toBe(0);
	});

	cacheTest("keeps header-free v11/v12 rows until their own provider is rewritten", async dbPath => {
		const model = buildModel(chatSpec({ provider: PROVIDER }));
		const providers = ["current", "v11", "v12"];
		for (const providerId of providers) writeModelCache(providerId, Date.now(), [model], true, "", dbPath);
		withDb(dbPath, db => {
			db.run("UPDATE model_cache SET version = 11 WHERE provider_id = 'v11'");
			db.run("UPDATE model_cache SET version = 12 WHERE provider_id = 'v12'");
		});
		const versions = () => providers.map(id => cacheColumn(dbPath, "version", id));
		const [current] = versions();

		// Opening the cache for an unrelated provider must not purge them.
		expect([cachedCount(dbPath, "current"), cachedCount(dbPath, "v12")]).toEqual([1, undefined]);
		expect(versions()).toEqual([current, 11, 12]);
		writeModelCache("v12", Date.now(), [model], true, "", dbPath);
		expect(cachedCount(dbPath, "v12")).toBe(1);
		expect(versions()).toEqual([current, 11, current]);
	});

	cacheTest("uses current static limits for same-id cache rows after a fingerprint change", async cacheDbPath => {
		const limits = (id: string, contextWindow: number, maxTokens: number) =>
			chatSpec({ id, provider: PROVIDER, contextWindow, maxTokens });
		const cachedRows = [limits("catalog-updated", 64_000, 4_000), limits("cache-only", 96_000, 6_000)];
		writeModelCache(PROVIDER, Date.now(), cachedRows.map(buildModel), true, "stale-static-catalog", cacheDbPath);
		const staticModels = [limits("catalog-updated", 256_000, 32_000)];
		const offline = await resolveProviderModels({ providerId: PROVIDER, staticModels, cacheDbPath }, "offline");
		expect(byId(offline.models, "catalog-updated")).toMatchObject({ contextWindow: 256_000, maxTokens: 32_000 });
		expect(byId(offline.models, "cache-only")).toMatchObject({ contextWindow: 96_000, maxTokens: 6_000 });
	});

	cacheTest("prunes an emptied catalog, retries after the short interval, caches recovery", async dbPath => {
		const model = chatSpec({ id: "going-away", provider: PROVIDER });
		const source = discovery<ModelSpec[]>([model]);
		let currentTime = 1_000_000;
		const options = authoritative(dbPath, source, () => currentTime);
		expect(ids((await resolveProviderModels(options, "online")).models)).toEqual([model.id]);

		source.result = [];
		const empty = await resolveProviderModels(options, "online");
		expect(empty.models).toEqual([]);
		// Authoritative for the cycle (ModelRegistry prunes removed models) yet not
		// pinned into the cache as authoritative (keeps the short retry interval).
		expect(empty.stale).toBe(false);
		expect(cacheColumn(dbPath, "authoritative")).toBe(0);

		source.result = [model];
		currentTime += RETRY_MS - 1;
		expect((await resolveProviderModels(options, "online-if-uncached")).models).toEqual([]);
		expect(source.fetches).toBe(2);

		for (const expectedFetches of [3, 3]) {
			currentTime++;
			const result = await resolveProviderModels(options, "online-if-uncached");
			expect(ids(result.models)).toEqual([model.id]);
			expect(result.stale).toBe(false);
			expect(source.fetches).toBe(expectedFetches);
		}
	});

	cacheTest("refreshes an existing empty cache row when discovery fails to preserve retry backoff", async dbPath => {
		const recovered = chatSpec({ id: "recovered-model", provider: PROVIDER });
		const source = discovery<ModelSpec[] | null>([]);
		let currentTime = 1_000_000;
		const options = authoritative(dbPath, source, () => currentTime);
		const resolve = async () => ids((await resolveProviderModels(options, "online-if-uncached")).models);
		expect(await resolveProviderModels(options, "online")).toMatchObject({ models: [], stale: false });

		currentTime += RETRY_MS;
		source.result = null;
		expect(await resolve()).toEqual([]);
		expect(source.fetches).toBe(2);

		// The failed refresh advances the existing empty row's timestamp, so
		// another launch waits for the normal backoff instead of retrying now.
		source.result = [recovered];
		expect(await resolve()).toEqual([]);
		expect(source.fetches).toBe(2);

		currentTime += RETRY_MS;
		expect(await resolve()).toEqual([recovered.id]);
		expect(source.fetches).toBe(3);
	});

	cacheTest("caches no empty row on failed discovery so the next launch retries (#10964)", async dbPath => {
		const recovered = chatSpec({ id: "vendor-7/model-7", provider: PROVIDER });
		// A timeout/network failure surfaces to the manager as null, distinct from a cached empty [] catalog.
		const source = discovery<ModelSpec[] | null>(null);
		const options = authoritative(dbPath, source);
		expect((await resolveProviderModels(options, "online")).models).toEqual([]);

		// The clock does not advance, so a retry proves no empty snapshot was persisted.
		source.result = [recovered];
		const result = await resolveProviderModels(options, "online-if-uncached");
		expect(ids(result.models)).toEqual([recovered.id]);
		expect(result.stale).toBe(false);
		expect(source.fetches).toBe(2);
	});

	cacheTest("keeps a header-bearing catalog after a failed refresh for refetch (#18227)", async dbPath => {
		// Live headers with no static source: the cache omits them and the row cannot be restored offline.
		const model = chatSpec({ id: "tenant-model", provider: PROVIDER, headers: { "X-Tenant": "tenant-a" } });
		const source = discovery<ModelSpec[] | null>([model]);
		const options = authoritative(dbPath, source);
		expect(ids((await resolveProviderModels(options, "online")).models)).toEqual([model.id]);
		source.result = null;
		await resolveProviderModels(options, "online");

		// The clock does not advance: a rewritten empty snapshot would read back fresh and skip this fetch.
		source.result = [model];
		expect(ids((await resolveProviderModels(options, "online-if-uncached")).models)).toEqual([model.id]);
		expect(source.fetches).toBe(3);
	});

	cacheTest("restores static model headers on fresh cache reads", async cacheDbPath => {
		const headers = { "X-Project-Id": "project-42" };
		const source = discovery<ModelSpec[]>([]);
		const staticModels = [chatSpec({ provider: PROVIDER, headers })];
		const options = { providerId: PROVIDER, staticModels, cacheDbPath, fetchDynamicModels: source.fetch };
		for (const strategy of ["online", "offline", "online-if-uncached"] as const) {
			expect((await resolveProviderModels(options, strategy)).models[0]?.headers).toEqual(headers);
			expect(source.fetches).toBe(1);
		}
	});

	cacheTest("keeps restored headers private across cold, shared and concurrent reads", async cacheDbPath => {
		const model = buildModel(chatSpec({ provider: PROVIDER, headers: { "X-Route": "seed" } }));
		const routeFor = async (route: string) => {
			const restoreCachedHeaders = () => ({ headers: { "X-Route": route } });
			const options = { providerId: PROVIDER, cacheDbPath, staticModels: [], restoreCachedHeaders };
			return byId((await resolveProviderModels(options, "offline")).models, model.id)?.headers?.["X-Route"];
		};
		writeModelCache(PROVIDER, Date.now(), [model], true, "", cacheDbPath);
		const first = await routeFor("tenant-a");
		const raw = readModelCache(PROVIDER, 60_000, Date.now, cacheDbPath);
		const [second, third] = await Promise.all([routeFor("tenant-b"), routeFor("tenant-c")]);
		expect([first, second, third]).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
		expect(raw?.models.map(row => row.headers)).toEqual([undefined]);
	});

	cacheTest("refetches dynamic-only models whose headers cannot be restored", async dbPath => {
		const headers = { "X-Required-Route": "route-42" };
		const source = discovery([chatSpec({ provider: PROVIDER, headers })]);
		const options = authoritative(dbPath, source);
		expect((await resolveProviderModels(options, "online")).models[0]?.headers).toEqual(headers);
		expect((await resolveProviderModels(options, "online-if-uncached")).models[0]?.headers).toEqual(headers);
		expect(source.fetches).toBe(2);

		const offline = await resolveProviderModels(options, "offline");
		expect(offline.models).toEqual([]);
		expect(offline.stale).toBe(true);
		expect(source.fetches).toBe(2);
	});

	cacheTest("restores variant headers from the static base, legacy rows too (#6037/#6284)", async cacheDbPath => {
		// Copilot `-1m` variants omit headers from the cache but recover them from the base's static headers.
		const headers = { "X-GitHub-Api-Version": "2026-06-01" };
		const base = chatSpec({ id: "sol", provider: PROVIDER, headers });
		const variant = chatSpec({ ...base, id: "sol-1m", requestModelId: "sol", contextWindow: 1_000_000 });
		const options = { providerId: PROVIDER, staticModels: [base], cacheDbPath };
		const offlineHeaders = async () => {
			const { models } = await resolveProviderModels(
				{ ...options, fetchDynamicModels: async () => null },
				"offline",
			);
			return [byId(models, "sol-1m")?.headers, byId(models, "sol")?.headers];
		};
		await resolveProviderModels({ ...options, fetchDynamicModels: async () => [base, variant] }, "online");
		expect(await offlineHeaders()).toEqual([headers, headers]);

		// The legacy id-only writer flagged the variant unrestorable; requestModelId must still recover it.
		writeModelCache(PROVIDER, Date.now(), [buildModel(variant)], true, "", cacheDbPath);
		withDb(cacheDbPath, db => db.run("UPDATE model_cache SET header_restore_version = 0"));
		expect((await offlineHeaders())[0]).toEqual(headers);
	});

	cacheTest("refetches a current request-model alias whose headers differ from its static base", async cacheDbPath => {
		const base = chatSpec({ id: "base", provider: PROVIDER, headers: { "X-Route": "static" } });
		const headers = { "X-Route": "tenant-specific" };
		const aliasSpec = chatSpec({ id: "custom-alias", provider: PROVIDER, requestModelId: "base", headers });
		const source = discovery([aliasSpec]);
		const options = { providerId: PROVIDER, staticModels: [base], cacheDbPath, fetchDynamicModels: source.fetch };
		writeModelCache(PROVIDER, Date.now(), [buildModel(aliasSpec)], true, "", cacheDbPath, [buildModel(base)]);

		const refreshed = await resolveProviderModels(options, "online-if-uncached");
		expect(source.fetches).toBe(1);
		expect(byId(refreshed.models, aliasSpec.id)?.headers).toEqual(headers);
		expect(byId((await resolveProviderModels(options, "offline")).models, aliasSpec.id)).toBeUndefined();
	});
});
