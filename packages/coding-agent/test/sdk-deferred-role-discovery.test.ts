import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const runtimeProvider: ExtensionFactory = pi => {
	pi.registerProvider("runtime-provider", {
		baseUrl: "https://runtime.example.com/v1",
		apiKey: "RUNTIME_KEY",
		api: "openai-completions",
		models: [
			{
				id: "runtime-model",
				name: "Runtime Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
	});
};

interface RoleCase {
	issue: string;
	/** `models.yml` content; written before the registry loads, so its discovery cache starts cold. */
	providers?: Record<string, unknown>;
	/** Discovery endpoints: exact URL → JSON body; anything else 404s. */
	routes?: Record<string, unknown>;
	keys: string[];
	role: [string, string];
	options?: Partial<CreateAgentSessionOptions>;
}

// Each case: a role resolves to a model the SDK cannot see in its static+cached startup catalog, while a stray
// bundled-provider key would win `pickDefaultAvailableModel` and mask the still-unresolved role.
const CASES: RoleCase[] = [
	{
		// Extensions register their providers after the SDK's early `defaultRoleSpec` resolution.
		issue: "#3569 default role on an extension-registered provider",
		keys: ["github-copilot"],
		role: ["default", "runtime-provider/runtime-model"],
		options: { extensions: [runtimeProvider] },
	},
	{
		issue: "#6162 default role on a models.yml openai-models-list provider",
		providers: {
			"my-provider": {
				baseUrl: "https://example.com/v1",
				api: "openai-completions",
				apiKey: "MY_API_KEY",
				discovery: { type: "openai-models-list" },
			},
		},
		routes: { "https://example.com/v1/models": { data: [{ id: "some-model" }] } },
		keys: ["my-provider", "github-copilot"],
		role: ["default", "my-provider/some-model"],
	},
];

describe("startup role resolution against providers outside the startup catalog", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
	});

	it.each(CASES)("$issue", async ({ providers, routes = {}, keys, role: [role, target], options }) => {
		kit = new LeanSessionKit("pi-sdk-role-discovery-", {
			keys,
			registry: (authStorage, modelsPath) => {
				if (providers) fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
				return new ModelRegistry(authStorage, modelsPath, {
					fetch: async input => {
						const body = routes[String(input)];
						return body ? Response.json(body) : new Response("not found", { status: 404 });
					},
				});
			},
		});
		const session = await kit.start({
			model: undefined,
			settings: Settings.isolated({ modelRoles: { [role]: target }, "compaction.enabled": false }),
			toolNames: ["read"],
			...options,
		});
		expect(`${session.model?.provider}/${session.model?.id}`).toBe(target);
	});
});
