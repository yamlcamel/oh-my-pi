import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effort, type FetchImpl, type Model, type OpenAICompat, type ThinkingConfig } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { factoryDroidRegistry, resolveFactoryDroidPolicy } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { writeThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
import { type Api, type ModelSpec, modelKind } from "@oh-my-pi/pi-catalog/types";
import { mergeDiscoveredModel } from "@oh-my-pi/pi-coding-agent/config/model-patch";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveSessionModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompactionModelThresholds, cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const PROXY = "https://my-proxy.example.com/v1";
const GATEWAY = "http://localhost:4000";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const SONNET = "anthropic/claude-sonnet-4.6";

type Providers = Record<string, unknown>;
type RegistryOptions = { fetch?: FetchImpl; settings?: Settings; cacheDbPath?: string };

/** Clears `keys` from the environment and returns a function restoring their previous values. */
function clearEnv(keys: readonly string[]): () => void {
	const saved = keys.map(key => [key, Bun.env[key]] as const);
	for (const key of keys) delete Bun.env[key];
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	};
}

/** Built catalog row with neutral defaults for the fields a test does not care about. */
function row<TApi extends Api>(
	provider: string,
	id: string,
	api: TApi,
	baseUrl: string,
	extra: Partial<ModelSpec<TApi>> = {},
): Model<TApi> {
	return buildModel<TApi>({
		id,
		name: id,
		provider,
		api,
		baseUrl,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 128_000,
		maxTokens: 16_384,
		...extra,
	});
}

/** models.yml provider block; string models are bare ids. */
function customProvider(api: string | undefined, baseUrl: string, ...models: Array<string | Record<string, unknown>>) {
	const ids = models.map(model => (typeof model === "string" ? { id: model } : model));
	return { baseUrl, apiKey: "TEST_KEY", ...(api && { api }), models: ids };
}

/** Provider that lists its models through `type` discovery. */
function discoveryProvider(type: string, baseUrl: string, api = "openai-completions") {
	return { ...customProvider(api, baseUrl), discovery: { type } };
}

/** OpenAI-compatible `/models` listing body. */
function listing(...ids: string[]) {
	return { data: ids.map(id => ({ id })) };
}

/** Fetch mock answering `table[url]` as JSON and 404 otherwise; records every request. */
function routes(table: Record<string, unknown>) {
	const requests: Request[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		requests.push(request);
		const body = table[request.url];
		return body === undefined ? new Response("Not Found", { status: 404 }) : Response.json(body);
	};
	return { fetch, requests, urls: () => requests.map(request => request.url) };
}

function oauth(access: string, extra: { enterpriseUrl?: string; apiEndpoint?: string; region?: string } = {}) {
	return { type: "oauth" as const, access, refresh: access, expires: Date.now() + 60_000, ...extra };
}

function providerModels(registry: ModelRegistry, provider: string) {
	return registry.getAll().filter(model => model.provider === provider);
}

/** Sparse configured compat; every custom-model override flows through the OpenAI compat schema. */
function compatConfig(model: Model | undefined): OpenAICompat | undefined {
	return model?.compatConfig as OpenAICompat | undefined;
}

function resolvedCompat(model: Model | undefined): OpenAICompat | undefined {
	return model?.compat as OpenAICompat | undefined;
}

describe("ModelRegistry", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let cacheDb: string;
	let authStorage: AuthStorage;
	let restoreEnv: () => void;
	const spies: Array<{ mockRestore: () => void }> = [];

	beforeEach(async () => {
		resetSettingsForTest();
		restoreEnv = clearEnv(["OLLAMA_BASE_URL", "OLLAMA_HOST", "OLLAMA_CONTEXT_LENGTH"]);
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		cacheDb = path.join(tempDir, "models.db");
		// Fake Copilot tokens must not reach github.com through the background billing probe.
		authStorage = await AuthStorage.create(":memory:", { copilotBillingProbe: false });
	});

	afterEach(() => {
		resetSettingsForTest();
		for (const spy of spies.splice(0)) spy.mockRestore();
		restoreEnv();
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	function writeConfig(providers: Providers) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	/** Registry over the per-test auth; `providers`, when given, becomes models.json first. */
	function create(providers?: Providers, options?: RegistryOptions): ModelRegistry {
		if (providers) writeConfig(providers);
		return new ModelRegistry(authStorage, modelsJsonPath, options);
	}

	async function createFromYaml(providers: Providers): Promise<ModelRegistry> {
		const modelsPath = path.join(tempDir, "models.yml");
		await Bun.write(modelsPath, Bun.YAML.stringify({ providers }));
		return new ModelRegistry(authStorage, modelsPath);
	}

	/** Checks `provider/id`'s window, then flips extended context before each further expected window. */
	async function expectWindows(
		registry: ModelRegistry,
		testSettings: Settings,
		provider: string,
		id: string,
		windows: number[],
	) {
		for (const [index, window] of windows.entries()) {
			if (index > 0) {
				cfgExtendedContext.set(testSettings, !cfgExtendedContext.get(testSettings));
				await registry.reapplyModelPolicies();
			}
			expect(registry.find(provider, id)?.contextWindow).toBe(window);
		}
	}

	function extendedSettings(enabled: boolean): Settings {
		const testSettings = Settings.isolated();
		cfgExtendedContext.set(testSettings, enabled);
		return testSettings;
	}

	describe("model kind pools", () => {
		const isRunner = (model: Model) => ["local", "web"].includes(model.provider);

		test("zero-argument pools remain chat-only while find remains kind-agnostic", () => {
			const registry = create();
			for (const pool of [registry.getAll(), registry.getAvailable()]) {
				expect(pool.every(model => modelKind(model) === "chat")).toBe(true);
				expect(pool.some(isRunner)).toBe(false);
			}
			expect(registry.find("local", "falcon-h1-90m")).toMatchObject({ kind: "tiny" });
			expect(registry.find("web", "hosted")).toMatchObject({ kind: "search" });
		});

		test("all and kind pools expose keyless runners", () => {
			const registry = create();
			const runners = [
				["local", "falcon-h1-90m", "tiny"],
				["local", "phonon-31m", "tts"],
				["local", "whisper-base", "stt"],
				["web", "hosted", "search"],
			] as const;

			expect(registry.getAll("all")).toEqual(
				expect.arrayContaining(
					runners.map(([provider, id, kind]) => expect.objectContaining({ provider, id, kind })),
				),
			);
			for (const [provider, id, kind] of runners) {
				expect(registry.getAvailable(kind)).toContainEqual(expect.objectContaining({ provider, id }));
			}
		});

		test("disabled runner providers remain excluded from available kind and all pools", () => {
			const disabledProviders = ["local", "web"];
			const registry = create(undefined, { settings: Settings.isolated({ disabledProviders }) });
			for (const kind of ["tiny", "tts", "stt", "search", "all"] as const) {
				expect(registry.getAvailable(kind).some(isRunner)).toBe(false);
			}
		});
	});

	describe("provider overrides without custom models", () => {
		test.each([
			[
				"baseUrl + headers",
				{ baseUrl: PROXY, headers: { "X-Custom-Header": "custom-value" } },
				{ "X-Custom-Header": "custom-value" },
			],
			["headers-only", { headers: { "X-Custom-Header": "custom-only" } }, { "X-Custom-Header": "custom-only" }],
			[
				"authHeader (#929)",
				{ baseUrl: PROXY, apiKey: "issue-929-key", authHeader: true },
				{ Authorization: "Bearer issue-929-key" },
			],
		] as const)(
			"%s override applies to every built-in model of that provider only",
			async (_name, override, expected) => {
				const registry = create({ "github-copilot": override });
				const models = providerModels(registry, "github-copilot");
				expect(models.length).toBeGreaterThan(1);
				for (const model of models) {
					expect(await registry.resolveModelHeaders(model)).toMatchObject(expected);
					if ("baseUrl" in override) expect(model.baseUrl).toBe(override.baseUrl);
				}
				expect(providerModels(registry, "cursor").some(model => model.baseUrl !== PROXY)).toBe(true);
			},
		);

		test("provider header lookup excludes unrelated model overrides", async () => {
			const otherId = getBundledModels("cursor").find(
				model => model.id !== "default" && modelKind(model) === "chat",
			)?.id;
			if (!otherId) throw new Error("Expected another bundled Cursor model");
			const registry = create({
				cursor: {
					headers: { "X-Provider-Tenant": "search-tenant" },
					modelOverrides: { [otherId]: { headers: { "X-Model-Tenant": "other-model-tenant" } } },
				},
			});
			const model = registry.find("cursor", otherId);
			expect(model && (await registry.resolveModelHeaders(model))?.["X-Model-Tenant"]).toBe("other-model-tenant");
			expect({ ...(await registry.getProviderHeaders("cursor")) }).toEqual({ "X-Provider-Tenant": "search-tenant" });
		});

		test("apiKey-only override supplies fallback auth for built-in models", async () => {
			const restoreKey = clearEnv(["CURSOR_API_KEY"]);
			try {
				const registry = create({ cursor: { apiKey: "issue-typed-key" } });
				const [model] = providerModels(registry, "cursor");
				if (!model) throw new Error("Expected bundled Cursor models");
				await expect(registry.getApiKey(model)).resolves.toBe("issue-typed-key");
			} finally {
				restoreKey();
			}
		});

		test("pi-native providers take their roster from the gateway and keep the bundled one without it (#2555)", async () => {
			// Background discovery once re-fetched the provider's own catalog and dropped
			// `transport: pi-native`, so `/model` switches 404'd on `${baseUrl}/chat/completions`.
			const [kept, pruned] = getBundledModels("github-copilot").filter(model => modelKind(model) === "chat");
			const gatewayOnly = row(
				"github-copilot",
				"gpt-gateway-only",
				"openai-responses",
				"https://api.githubcopilot.com",
				{
					reasoning: true,
					input: ["text", "image"],
					contextWindow: 500_000,
					maxTokens: 128_000,
				},
			);
			const otherProvider = getBundledModels("cursor")[0];
			const rosterGateway = "http://localhost:4001";
			const { fetch, requests } = routes({
				[`${rosterGateway}/v1/pi/models`]: { models: [kept, gatewayOnly, otherProvider].map(toPiNativeModelSpec) },
			});
			const registry = create(
				{
					cursor: { baseUrl: GATEWAY, apiKey: "gateway-token", transport: "pi-native" },
					"github-copilot": { baseUrl: rosterGateway, apiKey: "gateway-token", transport: "pi-native" },
				},
				{ fetch },
			);
			const expectCursorOnGateway = () => {
				const models = providerModels(registry, "cursor");
				expect(models.length).toBeGreaterThan(0);
				for (const model of models) expect(model).toMatchObject({ transport: "pi-native", baseUrl: GATEWAY });
			};

			expectCursorOnGateway();
			await registry.refreshProvider("cursor", "online");
			await registry.refreshProvider("github-copilot", "online");

			expect(requests.map(request => request.url)).toEqual([
				`${GATEWAY}/v1/pi/models`,
				`${rosterGateway}/v1/pi/models`,
			]);
			expect(requests[1].headers.get("Authorization")).toBe("Bearer gateway-token");
			expectCursorOnGateway();
			expect(registry.find("github-copilot", "gpt-gateway-only")).toMatchObject({
				transport: "pi-native",
				baseUrl: rosterGateway,
				contextWindow: 500_000,
				thinking: { efforts: gatewayOnly.thinking?.efforts },
			});
			expect(registry.find("github-copilot", kept.id)?.transport).toBe("pi-native");
			expect(registry.find("github-copilot", pruned.id)).toBeUndefined();
			expect(registry.find("github-copilot", otherProvider.id)).toBeUndefined();
		});
	});

	describe("provider compat overrides", () => {
		const wsIds = ["default", "explicit-http", "explicit-ws"];
		const wsPrefs = (registry: ModelRegistry, provider: string) =>
			wsIds.map(id => registry.find(provider, id)?.preferWebsockets);

		test("discovered model WebSocket overrides survive refresh and cache restoration", async () => {
			const { fetch } = routes({ "https://discovery.example.com/v1/models": listing(...wsIds) });
			const registry = create(
				{
					"discovery-provider": {
						...discoveryProvider("openai-models-list", "https://discovery.example.com/v1", "openai-responses"),
						authHeader: true,
						modelOverrides: {
							"explicit-http": { preferWebsockets: false },
							"explicit-ws": { preferWebsockets: true },
						},
					},
				},
				{ fetch },
			);
			await registry.refresh("offline");
			await registry.refreshProvider("discovery-provider", "online");
			for (const current of [registry, create(undefined, { fetch })]) {
				expect(current.find("discovery-provider", "default")).toMatchObject({ api: "openai-responses" });
				expect(wsPrefs(current, "discovery-provider")).toEqual([undefined, false, true]);
			}
		});

		test("runtime models preserve explicit WebSocket preferences before and after materialization", () => {
			for (const materialized of [false, true]) {
				const registry = create();
				const base = registry.find("github-copilot", "gpt-5");
				if (!base) throw new Error("Expected bundled Responses model");
				if (materialized) registry.getAll();
				const preferences = [undefined, false, true];
				registry.registerProvider("runtime-ws", {
					api: "openai-responses",
					baseUrl: "https://runtime.example.com/v1",
					apiKey: "test-key",
					models: wsIds.map((id, index) => ({
						...base,
						id,
						contextWindow: 32000,
						maxTokens: 1024,
						preferWebsockets: preferences[index],
					})),
				});
				expect(wsPrefs(registry, "runtime-ws")).toEqual(preferences);
				registry.unregisterProvider("runtime-ws");
				expect(registry.find("runtime-ws", "default")).toBeUndefined();
			}
		});

		test("models.yml model-level WebSocket and stateful-chaining settings beat provider defaults", async () => {
			const registry = await createFromYaml({
				"responses-proxy": {
					...customProvider(
						"openai-responses",
						"https://proxy.example.com/v1",
						"websocket-model",
						{ id: "http-model", preferWebsockets: true, compat: { statefulResponses: false } },
						"default-model",
					),
					compat: { statefulResponses: true },
					modelOverrides: {
						"websocket-model": { preferWebsockets: true },
						"http-model": { preferWebsockets: false },
					},
				},
			});
			expect(registry.find("responses-proxy", "websocket-model")).toMatchObject({
				api: "openai-responses",
				preferWebsockets: true,
				compat: { statefulResponses: true, officialEndpoint: false },
			});
			expect(registry.find("responses-proxy", "http-model")).toMatchObject({
				preferWebsockets: false,
				compat: { statefulResponses: false, officialEndpoint: false },
			});
			expect(registry.find("responses-proxy", "default-model")?.preferWebsockets).toBeUndefined();
		});

		test("provider-level compat applies to built-in models", () => {
			const compat = {
				supportsUsageInStreaming: false,
				supportsStrictMode: false,
				supportsMultipleSystemMessages: false,
				disableReasoningOnToolChoice: true,
				allowsSyntheticReasoningContentForToolCalls: false,
			};
			const models = providerModels(create({ "github-copilot": { compat } }), "github-copilot");
			expect(models.length).toBeGreaterThan(0);
			for (const model of models) expect(compatConfig(model)).toMatchObject(compat);
		});

		test("custom models inherit provider-level compat unless model-level compat overrides it", () => {
			const providerCompat = {
				supportsUsageInStreaming: false,
				maxTokensField: "max_tokens",
				cacheControlFormat: "anthropic",
			};
			const modelCompat = { supportsUsageInStreaming: true, maxTokensField: "max_completion_tokens" };
			const registry = create({
				demo: {
					...customProvider("openai-completions", "https://example.com/v1", "inherits", {
						id: "overrides",
						compat: modelCompat,
					}),
					compat: providerCompat,
				},
			});
			expect(compatConfig(registry.find("demo", "inherits"))).toMatchObject(providerCompat);
			expect(compatConfig(registry.find("demo", "overrides"))).toMatchObject(modelCompat);
		});

		test("custom Responses providers can disable configuration_update and declare prompt-cache breakpoints", () => {
			const compat = { supportsConfigurationUpdate: false, supportsPromptCacheBreakpoints: true };
			const registry = create({
				"astra-proxy": {
					...customProvider("openai-responses", "https://proxy.example.com/v1", {
						id: "gpt-6-astra",
						reasoning: true,
					}),
					compat,
				},
			});
			const model = registry.find("astra-proxy", "gpt-6-astra");
			// The sparse override survives validation and beats the gpt-6-astra class
			// rule on the resolved view the driver reads.
			expect(compatConfig(model)).toMatchObject(compat);
			expect(resolvedCompat(model)?.supportsConfigurationUpdate).toBe(false);
		});
	});

	describe("mixed provider routes", () => {
		const PROXY_ANTHROPIC = "https://copilot-proxy.example.com/anthropic";
		const COPILOT = "https://api.githubcopilot.com";

		test("keeps a discovered model route when the provider override uses another API", () => {
			const model = row("github-copilot", "gpt-4o", "openai-completions", COPILOT);
			const merged = mergeDiscoveredModel(model, model, {
				baseUrlApis: ["anthropic-messages"],
				baseUrl: PROXY_ANTHROPIC,
			});
			expect(merged).toMatchObject({ api: "openai-completions", baseUrl: COPILOT });
		});

		const direct = "https://direct.example.com";
		test.each<[string, Providers, Record<string, string>, string]>([
			[
				"one custom API scopes the provider baseUrl to that API",
				{ models: [{ id: "custom-claude", api: "anthropic-messages" }] },
				{ "custom-claude": PROXY_ANTHROPIC },
				COPILOT,
			],
			[
				"several custom APIs share the provider baseUrl",
				{
					models: [
						{ id: "custom-anthropic", api: "anthropic-messages" },
						{ id: "custom-openai", api: "openai-completions" },
					],
				},
				{ "custom-anthropic": PROXY_ANTHROPIC, "custom-openai": PROXY_ANTHROPIC },
				PROXY_ANTHROPIC,
			],
			[
				"a custom model baseUrl keeps its own host and does not scope the provider",
				{ models: [{ id: "custom-direct", api: "anthropic-messages", baseUrl: direct }] },
				{ "custom-direct": direct },
				PROXY_ANTHROPIC,
			],
			[
				"an override-only provider api keeps bundled models on their catalog route",
				{ api: "anthropic-messages" },
				{},
				COPILOT,
			],
		])("%s", (_name, config, customBaseUrls, flashUrl) => {
			const registry = create({ "github-copilot": { baseUrl: PROXY_ANTHROPIC, apiKey: "TEST_KEY", ...config } });
			expect(registry.find("github-copilot", "gpt-4o")).toMatchObject({
				api: "openai-completions",
				baseUrl: flashUrl,
			});
			for (const id in customBaseUrls) expect(registry.find("github-copilot", id)?.baseUrl).toBe(customBaseUrls[id]);
		});

		test("refresh keeps pi-native gateway baseUrl across APIs", async () => {
			const copilot = customProvider("anthropic-messages", GATEWAY, {
				id: "custom-anthropic",
				api: "anthropic-messages",
			});
			const registry = create({ "github-copilot": { ...copilot, transport: "pi-native" } });
			await registry.refreshProvider("github-copilot", "offline");

			expect(registry.find("github-copilot", "gpt-4o")).toMatchObject({
				api: "openai-completions",
				baseUrl: GATEWAY,
				transport: "pi-native",
			});
			expect(registry.find("github-copilot", "custom-anthropic")).toMatchObject({
				api: "anthropic-messages",
				baseUrl: GATEWAY,
			});
		});
	});

	describe("custom models merge behavior", () => {
		describe("provider transport on custom models", () => {
			const id = "transport-fixture";
			const customModel = { id, api: "openai-completions", headers: { "X-Route": "model" } };
			const usage = {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { ...ZERO_COST, total: 0 },
			};
			const message = {
				role: "assistant",
				api: "openai-completions",
				provider: "openai",
				model: id,
				usage,
				timestamp: 0,
			};
			const nativeEvents = [
				{
					type: "done",
					reason: "stop",
					message: { ...message, content: [{ type: "text", text: "OK" }], stopReason: "stop" },
				},
			];
			const completionEvents = [
				{ id: "chatcmpl-transport-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] },
				{
					id: "chatcmpl-transport-fixture",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				},
			];
			const gatewayStream = "https://gateway.example/v1/pi/stream";
			const modelBase = "https://model.example/v1";

			test.each([
				["a new custom model on lazy find", "pi-native", undefined, false, gatewayStream],
				["a same-ID replacement with its own model baseUrl", "pi-native", modelBase, true, gatewayStream],
				["a custom model without provider transport", undefined, modelBase, false, `${modelBase}/chat/completions`],
			] as const)(
				"%s streams through the expected route",
				async (_name, transport, modelBaseUrl, replacesBundled, url) => {
					if (replacesBundled) {
						const bundledModel = row("openai", id, "openai-completions", "https://bundled.example/v1", {
							headers: customModel.headers,
						});
						const getBundledModels = catalogModels.getBundledModels;
						spies.push(
							spyOn(catalogModels, "getBundledModels").mockImplementation(provider =>
								provider === "openai" ? [bundledModel] : getBundledModels(provider),
							),
						);
					}
					const registry = await createFromYaml({
						openai: {
							...customProvider("openai-completions", "https://gateway.example", {
								...customModel,
								...(modelBaseUrl && { baseUrl: modelBaseUrl }),
							}),
							apiKey: "gateway-bearer",
							headers: { "X-Route": "provider" },
							...(transport && { transport }),
						},
					});
					// A fresh full snapshot must not reuse a model already composed by find().
					const model = replacesBundled
						? providerModels(registry, "openai").find(model => model.id === id)
						: registry.find("openai", id);
					if (!model) throw new Error("custom transport fixture was not loaded");
					let request: Request | undefined;
					const fetch: FetchImpl = async (input, init) => {
						request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
						const events = transport ? nativeEvents : completionEvents;
						const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
						return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
					};
					const context = { messages: [{ role: "user" as const, content: "Reply OK.", timestamp: 0 }] };
					const result = await streamSimple(model, context, {
						apiKey: await registry.getApiKey(model),
						fetch,
					}).result();
					if (!request) throw new Error("custom transport fixture did not make a request");

					expect(result.content).toEqual(expect.arrayContaining([{ type: "text", text: "OK" }]));
					expect(result.stopReason).toBe("stop");
					expect(request.url).toBe(url);
					expect(request.headers.get("X-Route")).toBe("model");
					const body = (await request.json()) as Record<string, unknown>;
					if (transport) {
						expect(request.method).toBe("POST");
						expect(body).toMatchObject({ modelId: `openai/${id}`, stream: true });
						expect(request.headers.get("Authorization")).toBe("Bearer gateway-bearer");
					} else {
						expect(body.model).toBe(id);
						expect(body.modelId).toBeUndefined();
					}
				},
			);
		});

		test("same-name custom provider merges its models into the built-ins and reroutes them all", () => {
			const registry = create({
				"github-copilot": customProvider(
					undefined,
					PROXY,
					{ id: "claude-custom", api: "anthropic-messages" },
					{ id: "gpt-custom", api: "openai-responses" },
					{ id: "chat-custom", api: "openai-completions" },
				),
			});
			const copilot = providerModels(registry, "github-copilot");
			expect(copilot.length).toBeGreaterThan(1);
			expect(copilot.map(model => model.id)).toContain("claude-custom");
			expect(copilot.every(model => model.baseUrl === PROXY)).toBe(true);
			expect(providerModels(registry, "cursor").some(model => model.baseUrl !== PROXY)).toBe(true);
		});

		test("same-id custom definitions replace bundled rows without leaking bundled headers or compat", async () => {
			const proxy = "https://proxy.example.com/v1";
			const registry = create({
				openrouter: customProvider("openai-completions", PROXY, SONNET),
				openai: customProvider("openai-responses", PROXY, "gpt-5.4"),
				"github-copilot": {
					...customProvider("openai-completions", proxy, "gpt-4o"),
					headers: { "X-Proxy": "proxy" },
				},
				"minimax-code": {
					...customProvider("openai-completions", proxy, "MiniMax-M2.5"),
					compat: { extraBody: { source: "proxy" } },
				},
			});
			const sonnets = providerModels(registry, "openrouter").filter(model => model.id === SONNET);
			expect(sonnets.map(model => model.baseUrl)).toEqual([PROXY]);
			// An omitted contextWindow keeps gpt-5.4's hardcoded window.
			expect(registry.find("openai", "gpt-5.4")).toMatchObject({ contextWindow: 1_000_000, baseUrl: PROXY });
			const copilot = registry.find("github-copilot", "gpt-4o");
			expect(copilot && (await registry.resolveModelHeaders(copilot))).toEqual({ "X-Proxy": "proxy" });
			const compat = compatConfig(registry.find("minimax-code", "MiniMax-M2.5"));
			expect(compat?.extraBody).toEqual({ source: "proxy" });
			expect(compat?.thinkingFormat).toBeUndefined();
			expect(compat?.reasoningContentField).toBeUndefined();
		});

		test("refresh() reloads baseUrl overrides, custom models, model overrides and their removal", async () => {
			const CURSOR_SONNET = "claude-sonnet-4-5";
			const proxyUrl = (name: string) => `https://${name}-proxy.example.com/v1`;
			const registry = create({
				"github-copilot": customProvider(
					undefined,
					proxyUrl("first"),
					{ id: "claude-custom", api: "anthropic-messages" },
					{ id: "gpt-custom", api: "openai-responses" },
					{ id: "chat-custom", api: "openai-completions" },
				),
				cursor: { modelOverrides: { [CURSOR_SONNET]: { name: "First Name" } } },
			});
			const expectCopilot = (baseUrl: string | undefined, customIds: string[]) => {
				const models = providerModels(registry, "github-copilot");
				const ids = models.map(model => model.id);
				expect(ids.filter(id => id.startsWith("claude-custom"))).toEqual(customIds);
				// Built-in Copilot models stay throughout.
				expect(models.length).toBeGreaterThan(customIds.length + 1);
				const proxied = models.filter(model => model.baseUrl.includes("proxy.example.com"));
				expect(proxied.map(model => model.baseUrl)).toEqual(baseUrl ? models.map(() => baseUrl) : []);
			};
			const sonnetName = () => registry.find("cursor", CURSOR_SONNET)?.name;
			const reload = async (providers: Providers) => {
				writeConfig(providers);
				await registry.refresh("offline");
			};

			expectCopilot(proxyUrl("first"), ["claude-custom"]);
			expect(sonnetName()).toBe("First Name");

			await reload({
				"github-copilot": { baseUrl: proxyUrl("second") },
				cursor: { modelOverrides: { [CURSOR_SONNET]: { name: "Second Name" } } },
			});
			expectCopilot(proxyUrl("second"), []);
			expect(sonnetName()).toBe("Second Name");

			await reload({
				"github-copilot": customProvider(
					undefined,
					proxyUrl("third"),
					{ id: "claude-custom-2", api: "anthropic-messages" },
					{ id: "gpt-custom", api: "openai-responses" },
					{ id: "chat-custom", api: "openai-completions" },
				),
			});
			expectCopilot(proxyUrl("third"), ["claude-custom-2"]);

			await reload({});
			expectCopilot(undefined, []);
			expect(sonnetName()).not.toBe("Second Name");
		});

		test("discovery refresh keeps custom replacements and overrides; new ids inherit only provider fields", async () => {
			const special = "https://special.example.com/v1";
			const { fetch } = routes({ "https://provider.example.com/v1/models": listing("gpt-5.4", "gpt-5.5") });
			const replacement = {
				id: "gpt-5.4",
				name: "Proxy GPT-5.4",
				contextWindow: 256000,
				baseUrl: special,
				headers: { "X-Model": "special" },
				compat: { extraBody: { source: "proxy" } },
			};
			const proxyOpenai = {
				...customProvider("openai-responses", "https://provider.example.com/v1", replacement),
				discovery: { type: "openai-models-list" },
				headers: { "X-Provider": "provider" },
				modelOverrides: {
					"gpt-5.4": { contextWindow: 512000, preferWebsockets: true },
					"gpt-5.5": { preferWebsockets: false },
				},
			};
			const registry = create({ "proxy-openai": proxyOpenai }, { fetch });
			const expectReplacement = () => {
				const model = registry.find("proxy-openai", "gpt-5.4");
				expect(model).toMatchObject({
					name: "Proxy GPT-5.4",
					contextWindow: 512000,
					preferWebsockets: true,
					baseUrl: special,
				});
				expect(compatConfig(model)?.extraBody).toEqual({ source: "proxy" });
			};

			expectReplacement();
			await registry.refreshProvider("proxy-openai", "online");
			expectReplacement();

			const discovered = registry.find("proxy-openai", "gpt-5.5");
			expect(discovered).toMatchObject({ baseUrl: "https://provider.example.com/v1", preferWebsockets: false });
			const headers = discovered ? await registry.resolveModelHeaders(discovered) : undefined;
			expect(headers?.["X-Provider"]).toBe("provider");
			expect(headers?.["X-Model"]).toBeUndefined();
		});

		const headerScenarios = [
			["provider", { "X-Shared": "provider" }],
			["modelOverride", { "X-Shared": "model", "X-Model": "model" }],
			["runtimeProvider", { "X-Shared": "runtime", "X-Runtime": "runtime" }],
		] as const;
		test.each(
			headerScenarios.flatMap(([scenario, expected]) =>
				[true, false].map(eager => [scenario, eager, expected] as const),
			),
		)(
			"refreshes keep discovered %s headers one resolver deep (materialized=%p)",
			async (scenario, materialized, expected) => {
				const { fetch } = routes({ "https://proxy.example/v1/models": listing("gpt-5") });
				const proxy = {
					...discoveryProvider("openai-models-list", "https://proxy.example/v1"),
					headers: { "X-Shared": "provider", "X-Provider": "provider" },
					...(scenario === "modelOverride" && { modelOverrides: { "gpt-5": { headers: expected } } }),
				};
				const registry = create({ proxy }, { fetch });
				if (materialized) registry.getAll();
				if (scenario === "runtimeProvider") registry.registerProvider("proxy", { headers: expected });
				// Every nested resolver layer re-resolves its sources, each behind one
				// abort listener; the count is the resolver's depth.
				const resolveCountingListeners = async () => {
					const controller = new AbortController();
					const addEventListener = spyOn(controller.signal, "addEventListener");
					const headers = await registry.find("proxy", "gpt-5")?.resolveHeaders?.(controller.signal);
					return { headers, listeners: addEventListener.mock.calls.length };
				};

				await registry.refreshProvider("proxy", "online");
				const first = await resolveCountingListeners();
				for (let refresh = 0; refresh < 5; refresh++) await registry.refreshProvider("proxy", "online");
				const sixth = await resolveCountingListeners();

				expect(first.headers).toMatchObject({ ...expected, "X-Provider": "provider" });
				expect(sixth.headers).toEqual(first.headers);
				expect(sixth.listeners).toBe(first.listeners);
			},
		);
	});

	describe("thinking metadata", () => {
		test.each([false, true])(
			"loads learned capabilities from the registry's scoped database (override=%s)",
			override => {
				const ladder = {
					id: "authored-ladder",
					reasoning: true,
					thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
				};
				const ids = ["unknown-local", "authored-plain", "authored-ladder", "gpt-5"];
				writeConfig({
					"custom-thinking": customProvider(
						"openai-completions",
						"https://custom.example/v1",
						"unknown-local",
						{ id: "authored-plain", reasoning: false },
						ladder,
						"gpt-5",
					),
				});
				const dbPath = override ? path.join(tempDir, "capabilities.db") : cacheDb;
				const options = override ? { cacheDbPath: dbPath } : undefined;
				const initial = create(undefined, options);
				expect(initial.find("custom-thinking", "unknown-local")?.thinking?.unverified).toBe(true);
				const attempts = [{ format: "openai" as const, effort: Effort.Medium, accepted: true, observed: false }];
				for (const id of ids) {
					const model = initial.find("custom-thinking", id);
					if (!model) throw new Error(`Expected custom-thinking/${id}`);
					const enable = {
						checkedAt: Date.now(),
						format: "openai" as const,
						efforts: [Effort.Medium],
						observed: false,
						attempts,
					};
					writeThinkingCapability(model, { enable }, dbPath);
				}

				const restored = create(undefined, options);
				const learned = restored.find("custom-thinking", "unknown-local");
				expect(learned?.reasoning).toBe(true);
				expect(learned?.thinking?.unverified).not.toBe(true);
				expect(learned?.thinking?.efforts).toEqual([Effort.Medium]);
				const plain = restored.find("custom-thinking", "authored-plain");
				expect(plain?.reasoning).toBe(false);
				expect(plain?.thinking).toBeUndefined();
				// Known ladders on this unknown host keep their tiers, narrowed to the ones the host accepted.
				expect(restored.find("custom-thinking", "authored-ladder")?.thinking?.efforts).toEqual(
					ladder.thinking.efforts,
				);
				const gpt5 = initial.find("custom-thinking", "gpt-5")?.thinking;
				if (!gpt5) throw new Error("Expected the catalog gpt-5 ladder");
				expect(restored.find("custom-thinking", "gpt-5")?.thinking).toEqual({ ...gpt5, efforts: [Effort.Medium] });
			},
		);

		test("probes thinking controls for unconfigured custom hosts and projects a learned off switch", () => {
			const deepseek = "deepseek-ai/DeepSeek-V4.1-Flash";
			writeConfig({
				"hosted-deepseek": customProvider("openai-completions", "https://hosted-app.example/v1", {
					id: deepseek,
					reasoning: true,
					thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max] },
				}),
				"hosted-configured": customProvider("openai-completions", "https://hosted-app.example/v1", {
					id: deepseek,
					compat: { reasoningDisableMode: "none-effort" },
				}),
			});
			const initial = create();
			const unknown = initial.find("hosted-deepseek", deepseek);
			if (!unknown) throw new Error(`Expected hosted-deepseek/${deepseek}`);
			expect(unknown.thinking).toMatchObject({
				efforts: [Effort.Low, Effort.High, Effort.Max],
				dialectUnverified: true,
			});
			expect(resolvedCompat(unknown)?.reasoningDisableMode).toBe("lowest-effort");
			expect(initial.find("hosted-configured", deepseek)?.thinking?.dialectUnverified).toBeUndefined();

			writeThinkingCapability(
				unknown,
				{
					disable: {
						checkedAt: Date.now(),
						mode: "chat-template-thinking-false",
						attempts: [{ mode: "chat-template-thinking-false", accepted: true, observed: false }],
					},
				},
				cacheDb,
			);
			const learned = create().find("hosted-deepseek", deepseek);
			expect(resolvedCompat(learned)?.reasoningDisableMode).toBe("chat-template-thinking-false");
			expect(learned?.thinking).toEqual(unknown.thinking);
		});

		test("custom rows keep explicit thinking verbatim; overrides replace it but keep catalog prefix binding", () => {
			const customThinking: ThinkingConfig = { mode: "anthropic-adaptive", efforts: [Effort.Minimal, Effort.High] };
			const budget: ThinkingConfig = { mode: "budget", efforts: [Effort.Low, Effort.Medium] };
			const effort: ThinkingConfig = {
				mode: "effort",
				efforts: [Effort.Max, Effort.High, Effort.Low],
				defaultLevel: Effort.High,
			};
			const opus: ThinkingConfig = {
				mode: "anthropic-adaptive",
				supportsDisplay: true,
				efforts: [Effort.Low, Effort.High],
			};
			const registry = create({
				"github-copilot": {
					...customProvider("anthropic-messages", PROXY, {
						id: "claude-custom",
						reasoning: true,
						thinking: customThinking,
					}),
					modelOverrides: {
						"claude-opus-5.5": { thinking: opus },
						"claude-sonnet-4.5": { thinking: budget },
						"gpt-5": { thinking: effort },
					},
				},
			});
			const thinkingOf = (provider: string, id: string) =>
				providerModels(registry, provider).find(model => model.id === id)?.thinking;

			// Adaptive effort ladders are wire-exact: no backfilled effortMap.
			expect(thinkingOf("github-copilot", "claude-custom")).toEqual(customThinking);
			expect(thinkingOf("github-copilot", "claude-sonnet-4.5")).toEqual(budget);
			expect(thinkingOf("github-copilot", "gpt-5")).toEqual(effort);
			// Without prefixBinding, pruning/compaction stop preserving the bound prefix
			// and prefix-mismatch 400s are not retried (#17276).
			expect(thinkingOf("github-copilot", "claude-opus-5.5")).toEqual({ ...opus, prefixBinding: true });
		});

		test("collapses X/X-thinking twins from custom providers", () => {
			const base = "[Kiro] claude-opus-4-7";
			const registry = create({
				newapi: customProvider(
					"anthropic-messages",
					"https://newapi.example.com/v1",
					{ id: base, reasoning: false },
					{ id: `${base}-thinking`, reasoning: false },
				),
			});
			const models = providerModels(registry, "newapi");
			expect(models.map(model => model.id)).toEqual([base]);
			// Effort routing to the consumed twin forces reasoning even though the config never marked it.
			expect(models[0]?.reasoning).toBe(true);
			expect(models[0]?.thinking?.effortRouting?.[Effort.High]).toBe(`${base}-thinking`);
			expect(models[0]?.thinking?.effortRouting?.off).toBe(base);
			// Saved selectors for the consumed twin resolve via the grammar alias.
			expect(registry.find("newapi", `${base}-thinking`)?.id).toBe(base);
		});

		test("a gateway model id with an @upstream prefix keeps its full wire id at every effort", async () => {
			const id = "@modal/GLM-5-2-FP8";
			const reasoningEffortMap = { minimal: "none", low: "low", medium: "medium", high: "high", xhigh: "max" };
			const registry = await createFromYaml({
				gateway: {
					...customProvider("openai-completions", "https://gateway.example.com/v1", {
						id,
						name: "glm-5p2 (modal)",
						reasoning: true,
						contextWindow: 1048576,
						maxTokens: 131072,
						compat: { thinkingFormat: "openai", supportsReasoningEffort: true, reasoningEffortMap },
					}),
					authHeader: true,
					headers: { "x-portkey-api-key": "test" },
				},
			});
			const model = registry.find("gateway", id);
			if (!model) throw new Error("Expected the gateway model");
			expect(resolveWireModelId(model, Effort.High)).toBe(id);
			expect(resolveWireModelId(model, undefined)).toBe(id);
		});
	});

	describe("modelOverrides (per-model customization)", () => {
		test("overrides merge compat, headers and names onto the targeted built-ins and ignore unknown ids", async () => {
			const [GPT_4O, GPT_41] = ["gpt-4o", "gpt-4.1"];
			const registry = create({
				"github-copilot": {
					baseUrl: PROXY,
					compat: { extraBody: { gateway: "default", controller: "provider" } },
					modelOverrides: {
						[GPT_4O]: {
							name: "Proxied Sonnet",
							headers: { "X-Custom-Model-Header": "value" },
							compat: {
								openRouterRouting: { order: ["anthropic", "together"] },
								extraBody: { controller: "model" },
							},
						},
						[GPT_41]: { compat: { openRouterRouting: { only: ["anthropic"] } } },
						"nonexistent/model-id": { name: "This should not appear" },
					},
				},
			});
			expect(registry.getError()).toBeUndefined();
			const models = providerModels(registry, "github-copilot");
			const sonnet = models.find(model => model.id === GPT_4O);
			const opus = models.find(model => model.id === GPT_41);
			expect(models.find(model => model.id === "nonexistent/model-id")).toBeUndefined();

			expect(sonnet).toMatchObject({ name: "Proxied Sonnet", baseUrl: PROXY });
			expect(resolvedCompat(sonnet)?.openRouterRouting).toEqual({ order: ["anthropic", "together"] });
			expect(resolvedCompat(sonnet)?.extraBody).toEqual({ gateway: "default", controller: "model" });
			expect(sonnet && (await registry.resolveModelHeaders(sonnet))?.["X-Custom-Model-Header"]).toBe("value");

			expect(opus?.baseUrl).toBe(PROXY);
			expect(opus?.name).not.toBe("Proxied Sonnet");
			expect(resolvedCompat(opus)?.openRouterRouting).toEqual({ only: ["anthropic"] });
		});

		test("invalid models config exposes schema errors instead of silently dropping providers", () => {
			const myprovider = { ...customProvider("openai-completions", "http://localhost:8000/v1", "my-model") };
			const invalid = create({
				myprovider: { ...myprovider, auth: "none", compat: { thinkingFormat: "deepseek" } },
			});
			const message = invalid.getError()?.message;

			expect(message).toContain("Failed to load config file models, Schema error");
			expect(message).toContain("providers.myprovider.compat.thinkingFormat");
			expect(message).toContain("deepseek");
			expect(invalid.find("myprovider", "my-model")).toBeUndefined();
		});

		test("omitMaxOutputTokens applies via modelOverrides and custom definitions without clearing maxTokens", () => {
			const glm = { id: "glm-5.1:cloud", contextWindow: 202752, maxTokens: 202752, omitMaxOutputTokens: true };
			const registry = create({
				"github-copilot": { modelOverrides: { "gpt-5": { omitMaxOutputTokens: true } } },
				"local-gateway": { ...customProvider("openai-responses", "http://localhost:11434/v1", glm), auth: "none" },
			});
			// maxTokens stays populated locally — only the wire emission is suppressed.
			const builtin = registry.find("github-copilot", "gpt-5");
			expect(builtin?.omitMaxOutputTokens).toBe(true);
			expect(builtin?.maxTokens).toBeGreaterThan(0);
			expect(registry.find("local-gateway", glm.id)).toMatchObject({ omitMaxOutputTokens: true, maxTokens: 202752 });
		});

		test("an api change moves a custom model to a kind the new api serves and keeps one it still serves", () => {
			const registry = create({
				gateway: {
					...customProvider(
						"openai-responses",
						"https://gateway.example.com/v1",
						"gpt-image-9",
						"gpt-chat-9",
						{ id: "embed-9", api: "openai-embeddings" },
						{ id: "small-9", api: "openai-completions", kind: "tiny" },
						{ id: "flux-9", api: "openai-images" },
					),
					modelOverrides: {
						"gpt-image-9": { api: "openai-images" },
						"small-9": { api: "openai-responses" },
						"flux-9": { api: "openai-completions" },
					},
				},
			});
			const expected: Record<string, { kind: string; api: string }> = {
				"gpt-image-9": { kind: "image", api: "openai-images" },
				"embed-9": { kind: "embedding", api: "openai-embeddings" },
				"small-9": { kind: "tiny", api: "openai-responses" },
			};
			for (const id in expected) expect(registry.find("gateway", id)).toMatchObject(expected[id]);
			// Chat apis do not serve image, so a runner model moved onto one becomes chat.
			const chatApis: Record<string, string> = { "gpt-chat-9": "openai-responses", "flux-9": "openai-completions" };
			for (const id in chatApis) {
				const model = registry.find("gateway", id);
				expect(model?.kind ?? "chat").toBe("chat");
				expect(model?.api).toBe(chatApis[id]);
			}
		});

		test("a configured kind outranks the catalog's classification across override rebuilds", () => {
			// The bundled catalog classifies `local/falcon-h1-90m` as `tiny`.
			const local = customProvider(undefined, "https://gateway.example.com/v1", {
				id: "falcon-h1-90m",
				api: "openai-images",
			});
			const registry = create({ local: { ...local, modelOverrides: { "falcon-h1-90m": { name: "Renamed" } } } });
			expect(registry.find("local", "falcon-h1-90m")).toMatchObject({ kind: "image", name: "Renamed" });
		});

		test("a same-id definition on a chat api drops a built-in runner kind that api cannot serve", () => {
			const registry = create({
				local: customProvider(
					undefined,
					"https://gateway.example.com/v1",
					{ id: "phonon-31m", api: "openai-completions" },
					{ id: "whisper-base", api: "openai-completions" },
				),
			});
			const tts = registry.find("local", "phonon-31m");
			expect(tts).toMatchObject({ api: "openai-completions" });
			expect(modelKind(tts!)).toBe("chat");
			expect(registry.getAll().some(model => model.id === "phonon-31m")).toBe(true);
			expect(modelKind(registry.find("local", "whisper-base")!)).toBe("chat");
		});
	});

	describe("account-scoped providers", () => {
		const BUSINESS_MODELS = "https://api.business.githubcopilot.com/models";
		const businessAccount = () =>
			oauth("ghu_business_token", { apiEndpoint: "https://api.business.githubcopilot.com" });

		test("getApiKey rotates Copilot accounts without mutating the bundled github-copilot baseUrl", async () => {
			await authStorage.credentials.set("github-copilot", [
				oauth("ghu_individual_token_123"),
				oauth("ghu_enterprise_token_456", { enterpriseUrl: "ghe.example.com" }),
			]);
			const registry = create();
			const model = registry.find("github-copilot", "gpt-4o");
			if (!model) throw new Error("Expected github-copilot/gpt-4o model");
			const initialBaseUrl = model.baseUrl;
			const nextKey = async () =>
				JSON.parse((await registry.getApiKey(model)) ?? "{}") as { token?: string; enterpriseUrl?: string };

			const first = await nextKey();
			expect(first.token).toBe("ghu_individual_token_123");
			expect(first.enterpriseUrl).toBeUndefined();
			expect(await nextKey()).toMatchObject({ token: "ghu_enterprise_token_456", enterpriseUrl: "ghe.example.com" });
			expect(model.baseUrl).toBe(initialBaseUrl);
		});

		test("refreshProvider uses enterprise Copilot discovery host for peeked credentials", async () => {
			await authStorage.credentials.set("github-copilot", [
				oauth("ghu_enterprise_token_456", { enterpriseUrl: "ghe.example.com" }),
			]);
			const enterpriseModels = "https://copilot-api.ghe.example.com/models";
			const { fetch, requests, urls } = routes({
				[enterpriseModels]: { data: [{ id: "gpt-5-mini", name: "GPT-5 mini" }] },
			});

			await create(undefined, { fetch }).refreshProvider("github-copilot", "online");

			expect(urls()).toContain(enterpriseModels);
			expect(urls()).not.toContain("https://api.githubcopilot.com/models");
			expect(requests.find(request => request.url === enterpriseModels)?.headers.get("Authorization")).toBe(
				"Bearer ghu_enterprise_token_456",
			);
		});

		test("lists only the Copilot models the account can select, before and after a restart", async () => {
			await authStorage.credentials.set("github-copilot", [businessAccount()]);
			const chat = { type: "chat" };
			const { fetch } = routes({
				[BUSINESS_MODELS]: {
					data: [
						{ id: "gpt-4o", capabilities: chat, policy: { state: "enabled" } },
						{ id: "claude-haiku-5.5", capabilities: chat, policy: { state: "disabled" } },
						{ id: "claude-sonnet-4.5", capabilities: chat, policy: { state: "unconfigured" } },
						{ id: "gpt-4o-mini", capabilities: chat, model_picker_enabled: false },
					],
				},
			});
			const cacheDbPath = path.join(tempDir, "copilot-models.db");
			const copilotIds = (registry: ModelRegistry) =>
				providerModels(registry, "github-copilot").map(model => model.id);
			const registry = create(undefined, { fetch, cacheDbPath });
			await registry.refreshProvider("github-copilot", "online");
			expect(copilotIds(registry)).toEqual(["claude-sonnet-4.5", "gpt-4o", "gpt-4o-mini"]);

			const restarted = create(undefined, { cacheDbPath });
			await restarted.refreshProvider("github-copilot", "online-if-uncached");
			expect(copilotIds(restarted)).toEqual(["claude-sonnet-4.5", "gpt-4o", "gpt-4o-mini"]);
		});

		test("keeps a discovered Copilot 1M model restorable during background refresh without models.yml", async () => {
			const provider = "github-copilot";
			const baseId = "claude-opus-5.5";
			const variantId = `${baseId}-1m`;
			await authStorage.credentials.set(provider, businessAccount());
			const limits = { max_context_window_tokens: 1_000_000, max_output_tokens: 64_000 };
			const tokenPrices = { default: { context_max: 200_000 }, long_context: { context_max: 936_000 } };
			const { fetch } = routes({
				[BUSINESS_MODELS]: {
					data: [{ id: baseId, capabilities: { type: "chat", limits }, billing: { token_prices: tokenPrices } }],
				},
			});
			const registry = create(undefined, { fetch });
			await registry.refreshDiscoverableProviders([provider], "online");
			expect(registry.getAvailableForProviders(new Set([provider])).some(model => model.id === variantId)).toBe(
				true,
			);

			registry.refreshInBackground();
			try {
				// The refresh has started, but its async discovery cannot have published a new catalog yet.
				await Promise.resolve();
				expect(resolveSessionModelSelector(registry, `${provider}/${variantId}`)?.model).toMatchObject({
					id: variantId,
					requestModelId: baseId,
					contextWindow: 1_000_000,
				});
			} finally {
				await registry.awaitBackgroundRefresh();
			}
		});

		test("Factory Droid uses the selected token's region instead of a sibling account's region", async () => {
			await authStorage.credentials.set("factory-droid", [
				oauth("factory-global-token", { region: "global" }),
				oauth("factory-eu-token", { region: "eu" }),
			]);
			authStorage.keys.setRuntime("factory-droid", "factory-eu-token");
			const eu = "https://api.eu.factory.ai/api";
			const { fetch, requests, urls } = routes({
				[`${eu}/feature-flags`]: { flags: {} },
				[`${eu}/organization/managed-settings`]: { settings: { modelPolicy: { allowAllFactoryModels: true } } },
			});
			const registry = create(undefined, { fetch });
			await registry.refreshProvider("factory-droid", "online");

			expect(urls()).toEqual(expect.arrayContaining([`${eu}/feature-flags`, `${eu}/organization/managed-settings`]));
			for (const request of requests) expect(request.headers.get("Authorization")).toBe("Bearer factory-eu-token");
			expect(registry.find("factory-droid", "gpt-5.4")?.baseUrl).toBe(`${eu}/llm/o/v1`);
			expect(registry.find("factory-droid", "kimi-k3")).toBeUndefined();
		});

		test("Factory Droid preserves native capacity despite reference-price and direct-host heuristics", async () => {
			authStorage.keys.setRuntime("factory-droid", "factory-token");
			const flags = Object.fromEntries(
				factoryDroidRegistry().flatMap(({ policy }) =>
					policy.entitlement.featureFlag ? [[policy.entitlement.featureFlag, true]] : [],
				),
			);
			const managed = { settings: { modelPolicy: { allowAllFactoryModels: true } } };
			const registry = create(undefined, {
				settings: extendedSettings(false),
				fetch: async input => Response.json(String(input).endsWith("/api/feature-flags") ? { flags } : managed),
			});
			await registry.refreshProvider("factory-droid", "online");
			// Reference-price tiers cannot shrink subscription capacity, and
			// direct-host capacity heuristics cannot inflate the native input limit.
			for (const id of ["gpt-6-astra", "grok-4.7", "gpt-5.4"]) {
				expect(registry.find("factory-droid", id)?.contextWindow).toBe(
					resolveFactoryDroidPolicy({ id })?.limits.contextWindow,
				);
			}
		});
	});

	describe("disabled provider filtering", () => {
		test("a disabled provider is hidden from pools, discovery, find and key lookup", async () => {
			// Every `resolved.model ?? find(...)` fallback (retry fallback candidates, advisors,
			// restored and CLI models) and every request path goes through find() and getApiKey():
			// a disabled provider reached through either would answer despite disabledProviders.
			writeConfig({
				"local-gateway": { ...discoveryProvider("openai-models-list", "http://127.0.0.1:11434/v1"), auth: "none" },
			});
			await authStorage.credentials.set("github-copilot", [oauth("ghu_test_token_for_disabled")]);
			const registry = create(undefined, {
				settings: Settings.isolated({ disabledProviders: ["github-copilot", "local-gateway"] }),
			});
			const bundled = getBundledModels("github-copilot")[0];
			if (!bundled) throw new Error("the bundled catalog has no github-copilot model");

			expect(registry.getAvailable().some(model => model.provider === "github-copilot")).toBe(false);
			expect(registry.getDiscoverableProviders()).not.toContain("local-gateway");
			expect(registry.find("github-copilot", bundled.id)).toBeUndefined();
			expect(await registry.getApiKey(bundled)).toBeUndefined();
			expect(await registry.getApiKeyForProvider("github-copilot")).toBeUndefined();

			const enabled = create(undefined, { settings: Settings.isolated({}) });
			expect(enabled.find("github-copilot", bundled.id)?.id).toBe(bundled.id);
			expect(await enabled.getApiKey(bundled)).toBeDefined();
			expect(await enabled.getApiKeyForProvider("github-copilot")).toBeDefined();
			expect(enabled.getDiscoverableProviders()).toContain("local-gateway");
		});
	});

	describe("extended context", () => {
		test.each(
			[
				["github-copilot", "gpt-6-astra"],
				["github-copilot", "gpt-5.6-luna"],
				["github-copilot", "claude-opus-5.5"],
			].flatMap(([provider, id]) => [false, true].map(extendedContext => [provider, id, extendedContext] as const)),
		)("%s/%s extendedContext=%j preserves capacity across effort restrictions", (provider, id, extendedContext) => {
			const testSettings = Settings.isolated({ extendedContext });
			const baseline = create(undefined, { settings: testSettings }).find(provider, id);
			if (!baseline?.thinking) throw new Error(`Missing thinking-capable model: ${provider}/${id}`);
			const overrideThinking = {
				...baseline.thinking,
				efforts: [Effort.Low, Effort.Medium],
				defaultLevel: Effort.Low,
			};
			const registry = create(
				{ [provider]: { modelOverrides: { [id]: { thinking: overrideThinking } } } },
				{ settings: testSettings },
			);
			const actual = registry.find(provider, id);
			expect(actual?.thinking).toEqual(overrideThinking);
			expect(actual).toMatchObject({ contextWindow: baseline.contextWindow, maxTokens: baseline.maxTokens });
		});

		const sonnetWindows = {
			"github-copilot": {
				modelOverrides: { "claude-sonnet-4.5": { contextWindow: 128_000, maxContextWindow: 512_000 } },
			},
		};
		test.each<[string, string, boolean, number[], Providers | undefined]>([
			// Copilot's long tier is the opt-in `-1m` sibling; the base rows carry its
			// 1.05M ceiling and no `cost.longContext`, so nothing else caps them.
			["github-copilot", "gpt-5.6-sol", false, [272_000, 1_050_000], undefined],
			// modelOverrides supply standard and extended windows.
			["github-copilot", "claude-sonnet-4.5", false, [128_000, 512_000, 128_000], sonnetWindows],
		])("%s/%s starting extended=%p walks windows %j", async (provider, id, extended, windows, providers) => {
			const testSettings = extendedSettings(extended);
			await expectWindows(create(providers, { settings: testSettings }), testSettings, provider, id, windows);
		});

		test("keeps a bundled row at its default window without a settings source", () => {
			// `beforeEach` leaves global settings uninitialized: the no-settings
			// fallback must match the schema default (off).
			expect(create().find("github-copilot", "gpt-6-astra")?.contextWindow).toBe(272_000);
		});

		test("keeps Cursor's explicit 500K Grok 4.7 lane at its served window with extended context off", () => {
			// The KDL `long-context-window-uncapped` rule matches by provider and id,
			// so the served window survives the registry's premium-tier cap.
			const longContext = { inputThreshold: 256_000, input: 4, output: 12, cacheRead: 1, cacheWrite: 0 };
			const cost = { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0, longContext };
			const lane = { id: "grok-4.7-500k", reasoning: true, contextWindow: 500_000, maxTokens: 64_000, cost };
			const cursor = { ...customProvider("openai-completions", "https://example.com/v1", lane), auth: "none" };
			const registry = create({ cursor }, { settings: extendedSettings(false) });
			expect(registry.find("cursor", lane.id)?.contextWindow).toBe(500_000);
		});

		test("custom provider models follow the extended-context toggle without retaining an earlier window", async () => {
			const astra = { id: "gpt-6-astra", contextWindow: 272_000, maxContextWindow: 922_000, maxTokens: 128_000 };
			const proxyWindow = { ...customProvider("openai-responses", "https://example.com/v1", astra), auth: "none" };
			const testSettings = extendedSettings(false);
			const registry = create({ "proxy-window": proxyWindow }, { settings: testSettings });
			await expectWindows(registry, testSettings, "proxy-window", astra.id, [272_000, 922_000, 272_000]);

			writeConfig({
				"proxy-window": { ...proxyWindow, modelOverrides: { [astra.id]: { maxContextWindow: 512_000 } } },
			});
			cfgExtendedContext.set(testSettings, true);
			await registry.reapplyModelPolicies();
			expect(registry.find("proxy-window", astra.id)?.contextWindow).toBe(512_000);
		});

		test("a custom maximum replacing a bundled row reports and runs the window an opt-in actually gets", async () => {
			const terra = { id: "gpt-6.1-terra", contextWindow: 128_000, maxContextWindow: 512_000, maxTokens: 64_000 };
			const testSettings = extendedSettings(false);
			const copilot = { ...customProvider("openai-responses", "https://example.com/v1", terra), auth: "none" };
			const registry = create({ "github-copilot": copilot }, { settings: testSettings });
			// The overlay's own pair, not the bundled 272K/1M tiers it replaced.
			const tiers = registry.contextWindowTiers({ provider: "github-copilot", id: terra.id });
			expect(tiers).toEqual({ standard: 128_000, extended: 512_000 });

			cfgCompactionModelThresholds.set(testSettings, { "github-copilot/gpt-6.1-terra": 200_000 });
			await registry.reapplyModelPolicies();
			const row = registry.find("github-copilot", terra.id);
			if (!row) throw new Error("Expected the custom gpt-6.1-terra row");
			expect(row.contextWindow).toBe(512_000);
			// A scope with model entries off (an overridden subagent) refits the row to the standard tier.
			const subagentScope = Settings.isolated({
				extendedContext: false,
				"compaction.modelThresholdsEnabled": false,
			});
			expect(registry.fitContextWindow(row, subagentScope).contextWindow).toBe(128_000);
		});

		test("an overlay that authors no window keeps the bundled row's tiers", () => {
			const testSettings = Settings.isolated();
			cfgCompactionModelThresholds.set(testSettings, { "github-copilot/gpt-6.1-terra": 400_000 });
			const copilot = {
				...customProvider("openai-responses", "https://example.com/v1", "gpt-6.1-terra"),
				auth: "none",
			};
			const registry = create({ "github-copilot": copilot }, { settings: testSettings });
			const terra = registry.find("github-copilot", "gpt-6.1-terra");
			if (!terra) throw new Error("Expected the overlaid gpt-6.1-terra row");
			expect(terra).toMatchObject({ baseUrl: "https://example.com/v1", contextWindow: 1_000_000 });
			const subagentScope = Settings.isolated({ "compaction.modelThresholdsEnabled": false });
			expect(registry.fitContextWindow(terra, subagentScope).contextWindow).toBe(272_000);
		});
	});

	describe("provider-wide request settings", () => {
		const strictToolsOff = (compat: unknown) =>
			(compat as { disableStrictTools?: boolean } | undefined)?.disableStrictTools;

		test("disableStrictTools merges into compat for custom and override-only providers", () => {
			const custom = customProvider(
				"anthropic-messages",
				"https://proxy.example.com/anthropic",
				"claude-sonnet-4-5",
			);
			const registry = create({
				"proxy-anthropic": { ...custom, disableStrictTools: true },
				"github-copilot": { disableStrictTools: true },
			});
			expect(strictToolsOff(registry.find("proxy-anthropic", "claude-sonnet-4-5")?.compat)).toBe(true);
			const builtins = providerModels(registry, "github-copilot").filter(
				model => model.api === "anthropic-messages",
			);
			expect(builtins.length).toBeGreaterThan(0);
			for (const model of builtins) expect(strictToolsOff(model.compat)).toBe(true);
		});

		test("without overrides, built-in models carry no strict-tool setting", () => {
			const registry = create();
			const copilot = providerModels(registry, "github-copilot");
			expect(copilot.length).toBeGreaterThan(0);
			for (const model of copilot) expect(strictToolsOff(model.compatConfig)).toBeUndefined();
		});

		test("anthropic-messages providers default to OAuth unless auth: apiKey opts out", async () => {
			const proxy = (api: string, auth?: string) => ({
				...customProvider(api, "https://proxy.example.com", "claude-sonnet-4-5"),
				...(auth && { auth }),
			});
			const registry = create({
				explicit: proxy("anthropic-messages", "oauth"),
				implicit: proxy("anthropic-messages"),
				"api-key": proxy("anthropic-messages", "apiKey"),
				openai: proxy("openai-completions"),
			});
			await registry.refresh("offline");
			const isOAuth = (provider: string) => {
				const model = registry.find(provider, "claude-sonnet-4-5");
				if (!model) throw new Error(`Expected ${provider} model`);
				return model.isOAuth;
			};
			expect(["explicit", "implicit", "api-key", "openai"].map(isOAuth)).toEqual([true, true, undefined, undefined]);
		});
	});

	describe("cached discovery on startup", () => {
		test("legacy cached discovery sentinels are ignored after nullable limit cutover", () => {
			// Legacy v5 row with retired sentinel limits; the schema bump must ignore
			// it rather than treat 222222/8888 as real limits.
			const namespace = "legacy-proxy:openai-models-list-context-v10";
			const legacy = row("legacy-proxy", "gpt-4o", "openai-completions", PROXY, {
				contextWindow: 222_222,
				maxTokens: 8_888,
			});
			writeModelCache(namespace, Date.now(), [legacy], true, "", cacheDb);
			const db = new Database(cacheDb);
			try {
				db.run("UPDATE model_cache SET version = 5 WHERE provider_id = ?", [namespace]);
			} finally {
				db.close();
			}
			const registry = create({ "legacy-proxy": discoveryProvider("openai-models-list", PROXY) });
			expect(registry.find("legacy-proxy", "gpt-4o")).toBeUndefined();
		});

		test("applies provider remoteCompaction to cached configured discovery models", () => {
			const base = "https://compact-proxy.example.com/v1";
			const remoteCompaction = {
				enabled: true,
				api: "openai-responses",
				endpoint: `${base}/responses/provider-compact`,
				model: "provider-compact",
			};
			const cached = row("cached-compact-proxy", "cached-compact-model", "openai-responses", base);
			writeModelCache(
				"cached-compact-proxy:openai-models-list-context-v10",
				Date.now(),
				[cached],
				true,
				"",
				cacheDb,
			);
			const provider = { ...discoveryProvider("openai-models-list", base, "openai-responses"), remoteCompaction };
			const registry = create({ "cached-compact-proxy": provider });
			expect(registry.find("cached-compact-proxy", cached.id)?.remoteCompaction).toEqual(remoteCompaction);
		});

		test.each([
			// PR #15652 reads `top_provider.max_completion_tokens`; v3 rows kept a larger output limit.
			[
				"openai-models-list context-v3",
				"stale-openai-proxy",
				"openai-models-list",
				"openai-models-list-context-v3",
				"stale-vlm",
			],
		])("ignores discovery rows cached under the retired %s namespace", (_name, provider, type, namespace, id) => {
			const baseUrl = "https://stale-proxy.example.com/v1";
			writeModelCache(
				`${provider}:${namespace}`,
				Date.now(),
				[row(provider, id, "openai-completions", baseUrl)],
				true,
				"",
				cacheDb,
			);
			const registry = create({ [provider]: discoveryProvider(type, baseUrl) });
			expect(registry.find(provider, id)).toBeUndefined();
			expect(providerModels(registry, provider)).toHaveLength(0);
		});
	});

	describe("a models.yml entry that fails validation", () => {
		const gateway = "https://gateway.example/v1";
		const onVendorHost = (model: Model<Api>) => new URL(model.baseUrl).host !== new URL(gateway).host;
		const listing: FetchImpl = async input => {
			const url = new URL(String(input));
			if (url.host === "catalog.stencil.so") return Response.json({});
			return Response.json({ data: [{ id: "claude-opus-5.5" }, { id: "claude-sonnet-4.5" }] });
		};
		// Neither the provider nor these declared models name an api, so each model fails validation.
		const withInvalidModels = () =>
			customProvider(undefined, gateway, "claude-opus-5.5", { id: "claude-gateway-only", name: "Gateway Only" });

		test("skips the invalid declared models alone; the provider keeps its gateway and key for every row", async () => {
			// The reference roster comes from its own auth store and directory, so no key it
			// installs can stand in for the key the registry under test must load.
			const referenceDir = path.join(tempDir, "reference");
			fs.mkdirSync(referenceDir);
			const referencePath = path.join(referenceDir, "models.json");
			const reference = { providers: { "github-copilot": customProvider(undefined, gateway) } };
			fs.writeFileSync(referencePath, JSON.stringify(reference));
			const referenceAuth = await AuthStorage.create(":memory:", { copilotBillingProbe: false });
			const expectedIds = providerModels(new ModelRegistry(referenceAuth, referencePath), "github-copilot")
				.map(model => model.id)
				.sort();
			referenceAuth.close();
			expect(expectedIds.length).toBeGreaterThan(1);

			const registry = create({ "github-copilot": withInvalidModels() });
			const expectRoster = async () => {
				const rows = providerModels(registry, "github-copilot");
				expect(rows.map(model => model.id).sort()).toEqual(expectedIds);
				for (const row of rows) {
					expect(row.baseUrl).toBe(gateway);
					expect(await registry.getApiKey(row)).toBe("TEST_KEY");
				}
				expect(registry.find("github-copilot", "claude-gateway-only")).toBeUndefined();
			};

			await expectRoster();
			const message = registry.getError()?.message;
			expect(message).toContain('Provider github-copilot, model claude-opus-5.5: no "api" specified.');
			expect(message).toContain('Provider github-copilot, model claude-gateway-only: no "api" specified.');
		});

		test("keeps a valid declared model next to an invalid one", () => {
			const valid = { id: "claude-gateway-extra", name: "Gateway Extra", api: "anthropic-messages" };
			const registry = create({
				"github-copilot": customProvider(undefined, gateway, valid, "claude-gateway-only"),
			});
			expect(registry.find("github-copilot", "claude-gateway-extra")?.baseUrl).toBe(gateway);
			expect(registry.find("github-copilot", "claude-gateway-only")).toBeUndefined();
			const anthropicRows = providerModels(registry, "github-copilot").filter(
				row => row.api === "anthropic-messages",
			);
			for (const row of anthropicRows) expect(row.baseUrl).toBe(gateway);
			expect(registry.getError()?.message).toContain("model claude-gateway-only");
		});

		test("skips a provider whose own fields are invalid; another provider keeps its redirect", () => {
			const registry = create({
				"github-copilot": customProvider(undefined, gateway),
				"broken-gateway": {
					...customProvider(undefined, "https://broken.example/v1"),
					discovery: { type: "openai-models-list" },
				},
			});
			const rows = providerModels(registry, "github-copilot");
			expect(rows.length).toBeGreaterThan(1);
			for (const row of rows) expect(row.baseUrl).toBe(gateway);
			expect(registry.getError()?.message).toContain(
				'Provider broken-gateway: "api" or "type" is required when discovery is enabled at provider level.',
			);
			expect(registry.getDiscoverableProviders()).not.toContain("broken-gateway");
		});

		test("never puts a key an extension registers after a file error on a vendor-host row", async () => {
			const extensionKey = "EXTENSION_KEY";
			const registry = create({ "github-copilot": withInvalidModels() });
			registry.registerProvider("github-copilot", {
				api: "anthropic-messages",
				baseUrl: gateway,
				apiKey: extensionKey,
				models: [
					{
						id: "claude-extension-1",
						name: "Claude Extension 1",
						input: ["text"],
						cost: ZERO_COST,
						contextWindow: 200_000,
						maxTokens: 8_192,
					},
				],
			});
			const rows = providerModels(registry, "github-copilot");
			expect(rows.some(row => !onVendorHost(row))).toBe(true);
			for (const row of rows) {
				if (onVendorHost(row)) expect(await registry.getApiKey(row)).not.toBe(extensionKey);
			}
		});

		test("control: a provider at its own endpoint keeps it when a declared model is invalid", () => {
			const registry = create({
				"github-copilot": customProvider(undefined, "https://api.githubcopilot.com", "claude-gateway-only"),
			});
			const rows = providerModels(registry, "github-copilot");
			expect(rows.length).toBeGreaterThan(1);
			for (const row of rows) expect(new URL(row.baseUrl).host).toBe("api.githubcopilot.com");
			expect(registry.getError()?.message).toContain("model claude-gateway-only");
		});
	});
});
