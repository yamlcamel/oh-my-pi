/**
 * Central directive pipeline: executeSearch parses the query once, hands the
 * StructuredQuery to the role-selected provider, then filters the returned
 * sources — enforcing constraints the provider ignored, holding scope
 * directives even when nothing is left, and relaxing any other dimension
 * that would eliminate every result.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import {
	type SearchProviderId,
	SearchProviderError,
	type SearchResponse,
	type SearchSource,
} from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const SOURCES: SearchSource[] = [
	{ title: "Docs page", url: "https://docs.example.com/guide" },
	{ title: "Blog post", url: "https://blog.other.com/post" },
];

const openAuthStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const authStorage of openAuthStorages.splice(0)) authStorage.close();
});

function fake(
	id: SearchProviderId,
	search: (params: SearchParams) => Promise<SearchResponse>,
	available = true,
): provider.SearchProvider {
	return {
		id,
		label: id,
		isAvailable: () => available,
		isExplicitlyAvailable: () => true,
		search,
	};
}

const answering = (id: SearchProviderId, sources = SOURCES) => fake(id, async () => ({ provider: id, sources }));

/** Copilot models that search through each grounding backend. */
const CLAUDE = "github-copilot/claude-sonnet-4.5";
const GPT = "github-copilot/gpt-6.1-sol";
const GROUNDED_MODELS: Record<SearchProviderId, string> = { anthropic: CLAUDE, openai: GPT };

/**
 * The web role on `role`'s model (or `roleModel`) with no fallbacks;
 * `getGroundedSearchProvider` resolves the given providers (role included).
 */
async function roleChain(
	role: provider.SearchProvider,
	others: provider.SearchProvider[] = [],
	roleModel = GROUNDED_MODELS[role.id],
) {
	const config = await Settings.init({ inMemory: true });
	config.setModelRole("web", roleModel);
	cfgRetryFallbackChains.set(config, { web: [] });
	const authStorage = createInMemoryAuthStorage();
	openAuthStorages.push(authStorage);
	authStorage.keys.setRuntime("github-copilot", "test-copilot-token");
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: config });
	const known = [role, ...others];
	vi.spyOn(provider, "getGroundedSearchProvider").mockImplementation(async requested => {
		const match = known.find(candidate => candidate.id === requested);
		if (!match) throw new Error(`Unexpected provider: ${requested}`);
		return match;
	});
	return { authStorage, modelRegistry };
}

describe("web search directive pipeline", () => {
	it("passes the parsed query to the role-selected provider and post-filters ignored constraints", async () => {
		let seen: SearchParams | undefined;
		const context = await roleChain(
			fake("anthropic", async params => {
				seen = params;
				return { provider: "anthropic", sources: SOURCES };
			}),
		);
		const result = await runSearchQuery({ query: "guide site:docs.example.com" }, context);
		expect(seen?.model).toMatchObject({ provider: "github-copilot", id: "claude-sonnet-4.5" });
		expect(seen?.parsedQuery).toMatchObject({ sites: ["docs.example.com"], text: "guide" });
		expect(result.details.response.sources.map(source => source.url)).toEqual(["https://docs.example.com/guide"]);
		expect(result.content[0]?.text).not.toContain("Note:");
	});

	it("returns an empty result, not off-site sources, when nothing matches a site: directive", async () => {
		const result = await runSearchQuery(
			{ query: "guide site:nowhere.example" },
			await roleChain(answering("anthropic")),
		);
		expect(result.details.error).toBeUndefined();
		expect(result.details.response.sources).toEqual([]);
		expect(result.content[0]?.text).toBe("No results from anthropic matched `site:nowhere.example`.");
	});

	it("names a model whose results all fell outside the scope when a later model answers", async () => {
		const offPath = answering("anthropic", [{ title: "News", url: "https://openai.com/news/a" }]);
		const inPath = answering("openai", [{ title: "Codex", url: "https://openai.com/index/codex" }]);
		const context = await roleChain(offPath, [inPath]);
		cfgRetryFallbackChains.set(settings, { web: [GPT] });

		const result = await runSearchQuery({ query: "codex site:openai.com/index" }, context);
		expect(result.details.response.provider).toBe("openai");
		expect(result.details.failures).toEqual([
			{
				provider: "anthropic",
				label: "anthropic",
				reason: "no results inside `site:openai.com/index`",
				status: 204,
			},
		]);
		expect(result.content[0]?.text).toStartWith(
			"Note: answered by openai after anthropic failed (no results inside `site:openai.com/index`)",
		);
	});

	it("relaxes a non-scope constraint that matches nothing and leads the LLM text with a note", async () => {
		const result = await runSearchQuery({ query: "guide intitle:nowhere" }, await roleChain(answering("anthropic")));
		expect(result.details.response.sources).toHaveLength(SOURCES.length);
		expect(result.content[0]?.text).toStartWith(
			"Note: no results matched `intitle:nowhere`; the constraint was relaxed",
		);
	});

	it("skips a model that answered 429 on later calls instead of paying the rate limit again", async () => {
		let limitedCalls = 0;
		const limited = fake("openai", async () => {
			limitedCalls++;
			throw new SearchProviderError("openai", "openai: rate limit reached (429)", 429);
		});
		// A model no other test uses: the cooldown outlives this test.
		const context = await roleChain(limited, [answering("anthropic")], "github-copilot/gpt-5.1");
		cfgRetryFallbackChains.set(settings, { web: [CLAUDE] });

		await runSearchQuery({ query: "first" }, context);
		const second = await runSearchQuery({ query: "second" }, context);
		expect(limitedCalls).toBe(1);
		expect(second.details.response.provider).toBe("anthropic");
		expect(second.content[0]?.text).toContain("rate-limited (429)");
	});

	it("uses a request model override instead of modelRoles.web", async () => {
		const byModel = (id: SearchProviderId, available = true) =>
			fake(
				id,
				async params => ({ provider: id, sources: [{ title: params.model.id, url: `https://${id}.example` }] }),
				available,
			);
		const context = await roleChain(byModel("anthropic"), [byModel("openai", false)]);
		const result = await runSearchQuery({ query: "override", model: GPT }, context);
		expect(result.details.response.provider).toBe("openai");
		expect(result.details.response.sources[0]?.title).toBe("gpt-6.1-sol");
	});
});
