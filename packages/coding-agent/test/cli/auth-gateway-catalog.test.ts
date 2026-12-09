import { afterEach, describe, expect, test } from "bun:test";
import { type Api, AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	createSerializedRebuilder,
	gatewayRoutableModels,
	gatewayRoutableProviders,
	indexModelsByRequestId,
	resolveGatewayModel,
} from "../../src/cli/auth-gateway-cli";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";

const authStores: AuthStorage[] = [];

/** In-memory auth storage holding API keys for `providers`; closed after each test. */
async function createAuthStorage(...providers: string[]): Promise<AuthStorage> {
	const storage = await AuthStorage.create(":memory:");
	authStores.push(storage);
	for (const provider of providers)
		await storage.credentials.set(provider, { type: "api_key", key: `sk-test-${provider}` });
	return storage;
}

afterEach(() => {
	for (const storage of authStores.splice(0)) storage.close();
});

/** A models.yml routing each provider to the local gateway port, `pi-native` ones through the gateway transport. */
async function writeModelsYml(dir: TempDir, providers: Record<string, boolean>): Promise<string> {
	const lines = ["providers:"];
	for (const provider in providers) {
		lines.push(`  ${provider}:`, "    baseUrl: http://127.0.0.1:18899", "    apiKey: gateway-token");
		if (providers[provider]) lines.push("    transport: pi-native");
	}
	const file = dir.join("models.yml");
	await Bun.write(file, `${lines.join("\n")}\n`);
	return file;
}

/** Gateway catalog index over a registry that ignores local config, scoped to credentialed, enabled providers. */
async function gatewayIndex(providers: string[], settingsOverrides: Record<string, unknown> = {}) {
	const storage = await createAuthStorage(...providers);
	const settings = Settings.isolated(settingsOverrides);
	const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
	const routable = gatewayRoutableProviders(storage, settings);
	return { routable, index: indexModelsByRequestId(gatewayRoutableModels(registry), routable) };
}

describe("indexModelsByRequestId (auth-gateway catalog)", () => {
	test("resolves a discovery-only model absent from the bundled catalog", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		const registry = new ModelRegistry(await createAuthStorage(), tempDir.join("models.yml"));
		// Simulate a model reached via provider discovery but not compiled into
		// the bundle (e.g. a post-release id). registerProvider merges it into
		// getAll() exactly as runtime discovery does.
		registry.registerProvider("github-copilot", {
			baseUrl: "https://api.githubcopilot.com",
			api: "anthropic-messages",
			apiKey: "test-key",
			models: [
				{
					id: "claude-opus-5-repro",
					name: "Claude Opus 5 (repro)",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200000,
					maxTokens: 8192,
				},
			],
		});
		expect(getBundledModels("github-copilot").map(m => m.id)).not.toContain("claude-opus-5-repro");

		const index = indexModelsByRequestId(registry.getAll(), new Set(["github-copilot"]));

		// The gateway can now resolve it by qualified id and bare id — was
		// "Unknown model" when the index was built from getBundledModels only.
		expect(resolveGatewayModel("github-copilot/claude-opus-5-repro", index)?.id).toBe("claude-opus-5-repro");
		expect(resolveGatewayModel("claude-opus-5-repro", index)?.id).toBe("claude-opus-5-repro");
	});

	test("gateway registry ignores local models.yml credential and routing overrides", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		// github-copilot: a plain credential/baseUrl override (a key leak); cursor: a pi-native self-routing loop.
		const modelsPath = await writeModelsYml(tempDir, { "github-copilot": false, cursor: true });

		// A normal client registry applies the overrides and installs config API keys into AuthStorage.
		const clientAuthStorage = await createAuthStorage();
		const clientRegistry = new ModelRegistry(clientAuthStorage, modelsPath);
		expect(clientRegistry.find("github-copilot", "claude-sonnet-4.5")?.baseUrl).toBe("http://127.0.0.1:18899");
		expect(clientRegistry.getAll().find(model => model.provider === "cursor")?.transport).toBe("pi-native");
		expect(await clientAuthStorage.keys.get("github-copilot")).toBe("gateway-token");

		// The gateway registry ignores models.yml: bundled routing wins, no config key or self-route survives.
		const gatewayAuthStorage = await createAuthStorage();
		const gatewayRegistry = new ModelRegistry(gatewayAuthStorage, modelsPath, {
			ignoreLocalModelConfig: true,
		});
		const gatewayModel = gatewayRegistry.find("github-copilot", "claude-sonnet-4.5");
		const bundledModel = getBundledModels("github-copilot").find(model => model.id === "claude-sonnet-4.5");
		if (!gatewayModel || !bundledModel) throw new Error("expected bundled Claude model");

		expect(gatewayModel.baseUrl).toBe(bundledModel.baseUrl);
		expect(gatewayModel.transport).toBeUndefined();
		expect(await gatewayAuthStorage.keys.get("github-copilot")).not.toBe("gateway-token");
		expect(gatewayRegistry.getAll().find(model => model.provider === "cursor")?.transport).toBeUndefined();
		const gatewayIndex = indexModelsByRequestId(gatewayRegistry.getAll(), new Set(["github-copilot"]));
		expect(resolveGatewayModel(gatewayModel.id, gatewayIndex)).toBe(gatewayModel);
	});

	test("a pi-native provider override lists models only through the gateway", async () => {
		using tempDir = TempDir.createSync("omp-pi-native-discovery-");
		const modelsPath = await writeModelsYml(tempDir, { cursor: true });
		const requests: string[] = [];
		const registry = new ModelRegistry(await createAuthStorage(), modelsPath, {
			fetch: async input => {
				requests.push(String(input));
				return new Response("{}", { status: 404 });
			},
		});

		await registry.refreshProvider("cursor", "online");

		// The roster comes from the gateway's catalog route (a provider-shaped listing would leak the token
		// elsewhere); a gateway without the route keeps the bundled roster.
		expect(requests).toEqual(["http://127.0.0.1:18899/v1/pi/models"]);
		expect(registry.find("cursor", "gemini-2.5-flash")?.transport).toBe("pi-native");
	});

	test("a pi-native provider keeps its gateway roster when reloaded from the model cache", async () => {
		using tempDir = TempDir.createSync("omp-pi-native-cache-");
		const modelsPath = await writeModelsYml(tempDir, { cursor: true });
		const bundled = getBundledModels("cursor").find(model => model.id === "gemini-2.5-flash");
		if (!bundled) throw new Error("bundled cursor catalog lacks gemini-2.5-flash");
		const body = JSON.stringify({ models: [toPiNativeModelSpec(bundled)] });
		const fetch = async () => new Response(body, { headers: { "content-type": "application/json" } });

		const registry = new ModelRegistry(await createAuthStorage(), modelsPath, { fetch });
		await registry.refreshProvider("cursor", "online");
		expect(registry.find("cursor", "gemini-2.5-flash")?.transport).toBe("pi-native");

		// A fresh registry over the populated cache must not filter the gateway roster
		// as an additive models.dev cache and then prune the bundled fallback.
		const reloaded = new ModelRegistry(await createAuthStorage(), modelsPath, { fetch });
		expect(reloaded.find("cursor", "gemini-2.5-flash")?.transport).toBe("pi-native");
	});

	test("scopes the catalog to providers with credentials", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		const registry = new ModelRegistry(await createAuthStorage(), tempDir.join("models.yml"));
		const all = registry.getAll();
		const copilotModel = all.find(m => m.provider === "github-copilot");
		const foreignModel = all.find(m => m.provider !== "github-copilot");
		if (!copilotModel || !foreignModel) throw new Error("expected mixed-provider bundled catalog");

		const index = indexModelsByRequestId(all, new Set(["github-copilot"]));

		expect(resolveGatewayModel(`github-copilot/${copilotModel.id}`, index)).toBeDefined();
		expect(resolveGatewayModel(`${foreignModel.provider}/${foreignModel.id}`, index)).toBeUndefined();
	});

	test("drops providers disabled in settings from the served catalog", async () => {
		const { routable, index } = await gatewayIndex(["github-copilot", "cursor"], {
			disabledProviders: ["cursor"],
		});

		expect([...routable].sort()).toEqual(["github-copilot"]);
		expect(index.models.some(model => model.provider === "cursor")).toBe(false);
		expect(index.models.some(model => model.provider === "github-copilot")).toBe(true);
	});
});

describe("resolveGatewayModel", () => {
	/** A served chat model, built through the catalog rules like discovery output. */
	function servedModel(provider: string, id: string, api: Api): Model<Api> {
		return buildModel({
			id,
			name: id,
			api,
			provider,
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8192,
		});
	}

	// `cursor`, `snowflake` and `venice` are unranked by the built-in provider order; `github-copilot` is ranked.
	const anthropic = servedModel("github-copilot", "claude-x", "anthropic-messages");
	const cursor = servedModel("cursor", "claude-x", "cursor-agent");
	const snowflake = servedModel("snowflake", "claude-x", "anthropic-messages");
	const venice = servedModel("venice", "claude-x", "openai-completions");
	const catalog = [cursor, venice, snowflake, anthropic];
	const credentialed = new Set(catalog.map(model => model.provider));

	test("a bare id resolves to the highest-priority provider whatever order the catalog lists it in", () => {
		// A discovery refresh re-appends a provider's models at the catalog's end; a bare id
		// used to follow that order and land on whichever mirror stayed in front.
		for (const order of [catalog, [...catalog].reverse()]) {
			const index = indexModelsByRequestId(order, credentialed);
			expect(resolveGatewayModel("claude-x", index)).toBe(anthropic);
			// The route's wire never outranks provider priority.
			expect(resolveGatewayModel("claude-x", index, { api: "openai-completions" })).toBe(anthropic);
		}
	});

	test("the configured provider order outranks the built-in one", () => {
		const index = indexModelsByRequestId(catalog, credentialed, ["venice"]);
		expect(resolveGatewayModel("claude-x", index)).toBe(venice);
	});

	test("among equally ranked providers a bare id prefers the route's wire, then provider id", () => {
		const index = indexModelsByRequestId(catalog, credentialed);
		const unranked = { accepts: (model: Model<Api>) => model !== anthropic };
		expect(resolveGatewayModel("claude-x", index, unranked)).toBe(cursor);
		expect(resolveGatewayModel("claude-x", index, { ...unranked, api: "anthropic-messages" })).toBe(snowflake);
		expect(resolveGatewayModel("claude-x", index, { ...unranked, api: "openai-completions" })).toBe(venice);
	});

	test("a refused provider/id never resolves to another provider's bare id spelled the same way", () => {
		const aggregated = servedModel("venice", "github-copilot/claude-x", "openai-completions");
		const index = indexModelsByRequestId([anthropic, aggregated], new Set(["github-copilot", "venice"]));
		expect(resolveGatewayModel("github-copilot/claude-x", index)).toBe(anthropic);
		expect(
			resolveGatewayModel("github-copilot/claude-x", index, { accepts: model => model !== anthropic }),
		).toBeUndefined();
	});

	describe("role selectors", () => {
		const index = indexModelsByRequestId(catalog, credentialed);
		/** Resolve `selector` with `modelRoles.smol` and `retry.fallbackChains.smol` set. */
		function resolveSmol(
			smol: string,
			chain: string[],
			options?: Parameters<typeof resolveGatewayModel>[2],
			selector = "@smol",
		) {
			const settings = Settings.isolated({ modelRoles: { smol }, retry: { fallbackChains: { smol: chain } } });
			return resolveGatewayModel(selector, index, options, settings);
		}

		test("a served primary resolves to its exact provider/id, not the bare id's best provider", () => {
			expect(resolveSmol("venice/claude-x:low", ["snowflake/claude-x"])).toBe(venice);
			expect(resolveSmol("venice/claude-x", [], undefined, "@smol:high")).toBe(venice);
		});

		test("an unserved primary resolves to the first served fallback-chain entry, never the same id elsewhere", () => {
			const fireworks = servedModel("fireworks", "deepseek-v4.1-flash", "openai-completions");
			const openrouter = servedModel("openrouter", "deepseek/deepseek-v4.1-flash", "openai-completions");
			const deepseek = indexModelsByRequestId([fireworks, openrouter], new Set(["fireworks", "openrouter"]));
			const settings = Settings.isolated({
				modelRoles: { smol: "fal-deepseek/deepseek-v4.1-flash:low" },
				retry: {
					fallbackChains: {
						smol: ["fal-deepseek/other-model", "openrouter/deepseek/deepseek-v4.1-flash:low"],
					},
				},
			});
			expect(resolveGatewayModel("@smol", deepseek, undefined, settings)).toBe(openrouter);
		});

		test("a chain entry the route refuses yields to the next", () => {
			expect(resolveSmol("venice/claude-x", ["snowflake/claude-x"], { accepts: model => model !== venice })).toBe(
				snowflake,
			);
		});

		test("a role nothing in its chain serves resolves to nothing", () => {
			expect(resolveSmol("fal-deepseek/claude-x", [])).toBeUndefined();
			expect(resolveSmol("venice/claude-x", [], { accepts: model => model !== venice })).toBeUndefined();
		});

		test("an unknown role resolves to nothing", () => {
			expect(resolveSmol("venice/claude-x", [], undefined, "@no-such-role")).toBeUndefined();
		});
	});
});

describe("createSerializedRebuilder", () => {
	// Deferred `run` gate so tests drive completion without wall-clock timers.
	function makeRun() {
		const calls: boolean[] = [];
		const gates: PromiseWithResolvers<void>[] = [];
		const run = (force: boolean): Promise<void> => {
			calls.push(force);
			const gate = Promise.withResolvers<void>();
			gates.push(gate);
			return gate.promise;
		};
		return { calls, gates, run };
	}
	// Flush queued microtasks so a resolved gate lets the serialized loop advance.
	async function flush(): Promise<void> {
		for (let i = 0; i < 8; i++) await Promise.resolve();
	}

	test.each([
		// A credential-triggered forced rebuild mid-flight must run a follow-up pass so the change is not missed.
		[true, [false, true]],
		// A non-forced one coalesces onto the in-flight pass with no redundant follow-up.
		[false, [false]],
	])("a rebuild(force=%p) requested mid-flight yields passes %j", async (force, expected) => {
		const { calls, gates, run } = makeRun();
		const rebuild = createSerializedRebuilder(run);

		const first = rebuild(false);
		rebuild(force);
		expect(calls).toEqual([false]);

		gates[0].resolve();
		await flush();
		expect(calls).toEqual(expected);
		gates[1]?.resolve();
		await first;
		expect(calls).toEqual(expected);
	});
});
