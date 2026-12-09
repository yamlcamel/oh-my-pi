import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type RunSearchQueryOptions, runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

describe("default web chain", () => {
	let settings: Settings;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let attempted: string[];

	/** Records each attempted `provider/id` and fails so the chain keeps walking. */
	const recordAndFail = async (params: SearchParams): Promise<SearchResponse> => {
		attempted.push(`${params.model.provider}/${params.model.id}`);
		throw new Error("try next");
	};

	function grounded(search: (params: SearchParams) => Promise<SearchResponse>): provider.SearchProvider {
		return {
			id: "anthropic",
			label: "Grounded",
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			search,
		};
	}

	beforeEach(async () => {
		settings = await Settings.init({ inMemory: true });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("github-copilot", "test-copilot-token");
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		attempted = [];
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(grounded(recordAndFail));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		authStorage.close();
	});

	const copilot = (id: string) => modelRegistry.find("github-copilot", id)!;
	const sonnet = () => copilot("claude-sonnet-4.5");

	function run(query: { query: string; model?: string }, extra: RunSearchQueryOptions = {}) {
		return runSearchQuery(query, { authStorage, modelRegistry, ...extra });
	}

	it("searches through the session model under the default web/hosted role", async () => {
		await run({ query: "anything" }, { sessionModel: sonnet() });
		expect(attempted).toEqual(["github-copilot/claude-sonnet-4.5"]);
	});

	it("tries the session model's same-provider search swap before the session model", async () => {
		await run({ query: "anything" }, { sessionModel: copilot("gpt-6.1-sol") });
		expect(attempted).toEqual(["github-copilot/gpt-6-luna", "github-copilot/gpt-6.1-sol"]);
	});

	it("offline keeps hosted search on the session provider", async () => {
		await run(
			{ query: "anything" },
			{ sessionModel: sonnet(), settings: Settings.isolated({ "models.offline": true }) },
		);
		expect(attempted).toEqual(["github-copilot/claude-sonnet-4.5"]);
	});

	it("uses the session model as-is when its host does not expose the swap target", async () => {
		await run(
			{ query: "anything", model: "web/hosted" },
			{ sessionModel: { ...copilot("gpt-6.1-sol"), webSearchModel: "not-exposed-here" } },
		);
		expect(attempted).toEqual(["github-copilot/gpt-6.1-sol"]);
	});

	it("reports no configured search when the session model has no search grounding", async () => {
		const result = await run({ query: "anything" }, { sessionModel: { ...sonnet(), webSearch: undefined } });
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("No web search model configured");
	});

	it("walks the session's web role, not the process-global one (#11296)", async () => {
		// An ACP session opened for another project carries that project's settings; the global stays default.
		const session = Settings.isolated({
			modelRoles: { web: "github-copilot/gpt-6.1-sol" },
			"retry.fallbackChains": { web: ["github-copilot/claude-sonnet-4.5"] },
		});
		await run({ query: "anything" }, { settings: session });
		expect(attempted).toEqual(["github-copilot/gpt-6.1-sol", "github-copilot/claude-sonnet-4.5"]);
	});

	it("rejects a grounded answer without sources so a tool-dropping host cannot pass off a plain reply", async () => {
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(
			grounded(async () => ({ provider: "anthropic", answer: "from weights", sources: [] })),
		);
		const result = await run({ query: "anything", model: "web/hosted" }, { sessionModel: sonnet() });
		expect(result.details.error).toContain("returned no sources");
	});

	it("labels a hosted answer as synthesized and drops citations outside a site: scope", async () => {
		const forum = { title: "Forum", url: "https://forums.example.com/t/1" };
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(
			grounded(async () => ({
				provider: "anthropic",
				answer: "ARR was $6.3M",
				sources: [forum],
				citations: [forum, { title: "Press", url: "https://press.other.com/release" }],
			})),
		);
		const result = await run(
			{ query: "arr site:forums.example.com", model: "web/hosted" },
			{ sessionModel: sonnet() },
		);
		const text = result.content[0]?.text ?? "";
		expect(text).toStartWith("Note: synthesized answer by github-copilot/");
		expect(text).toContain("removed 1 source outside `site:forums.example.com`");
		expect(result.details.response.citations?.map(citation => citation.url)).toEqual([forum.url]);
	});

	it("fails an explicit web/hosted selection outside a session", async () => {
		const result = await run({ query: "anything", model: "web/hosted" });
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("no web search grounding");
	});
});
