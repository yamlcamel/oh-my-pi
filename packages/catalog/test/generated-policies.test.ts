import { describe, expect, it } from "bun:test";
import type { Api, Model, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";
import { applyGeneratedModelPolicies, linkOpenAIPromotionTargets } from "../scripts/generated-policies";
import { buildModel } from "../src/build";
import { resolveProviderModels } from "../src/model-manager";
import { cursorModelManagerOptions } from "../src/provider-models/special";
import { modelSpec } from "./helpers/tcatalog2";

const spec = (id: string, api: Api, provider: Provider, overrides: Partial<ModelSpec<Api>> = {}) =>
	modelSpec(id, api, provider, { contextWindow: 200_000, maxTokens: 32_000, ...overrides });

const cursor = (id: string, overrides?: Partial<ModelSpec<Api>>) => spec(id, "cursor-agent", "cursor", overrides);
const codex = (id: string, overrides?: Partial<ModelSpec<Api>>) =>
	spec(id, "openai-codex-responses", "openai-codex", overrides);

/** Production generation seam: apply the generated policies, then build. */
function buildGenerated(model: ModelSpec<Api>): Model<Api> {
	const specs = [model];
	applyGeneratedModelPolicies(specs);
	return buildModel(specs[0]);
}

/** Asserts each dotted field path of `value` equals its expected value. */
function expectFields(value: unknown, fields: Record<string, unknown>) {
	for (const field in fields) {
		const actual = field
			.split(".")
			.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], value);
		expect(actual, field).toEqual(fields[field]);
	}
}

describe("generated model policies", () => {
	it.each<[string, ModelSpec<Api>, Record<string, unknown>]>([
		["marks Cursor's default router as variably priced", cursor("default"), { pricingStatus: "variable" }],
		["leaves named Cursor models fixed-priced", cursor("composer-2.5"), { pricingStatus: undefined }],
		// Zero-priced subscription rows have no band, so no 100K window cap.
		[
			"no Copilot Haiku 5.5 band",
			spec("claude-haiku-5.5", "anthropic-messages", "github-copilot"),
			{ "cost.longContext": undefined },
		],
	])("%s", (_label, model, fields) => {
		expectFields(buildGenerated(model), fields);
	});

	it("projects Cursor tool schemas only for Anthropic Fable variants", () => {
		const fable = ["high", "low", "max", "medium", "xhigh"].map(effort =>
			buildGenerated(cursor(`claude-fable-5-${effort}`)),
		);
		for (const model of fable) expect(model.requiresCursorToolSchemaProjection).toBe(true);
		expect(buildGenerated(cursor("cursor-grok-4.6")).requiresCursorToolSchemaProjection).toBeUndefined();
		expect(buildGenerated(cursor("claude-opus-4-7-high")).requiresCursorToolSchemaProjection).toBeUndefined();
		expect(
			buildModel({ ...fable[0], id: "cursor-grok-4.6", name: "cursor-grok-4.6" }).requiresCursorToolSchemaProjection,
		).toBeUndefined();
	});

	it("bakes verified Cursor image families and documented context-window floors", () => {
		// Rule-owned (`providers/cursor.kdl` input-modalities and context-window-floor), baked at build time
		// over the 200k discovery fallback.
		const image: ("text" | "image")[] = ["text", "image"];
		const cases: [string, ("text" | "image")[] | undefined, number][] = [
			["kimi-k3-high", image, 1_000_000],
			["kimi-k3-low", image, 1_000_000],
			["kimi-k3-max", image, 1_000_000],
			["cursor-grok-4.5", image, 256_000],
			["cursor-grok-4.5-fast", image, 256_000],
			["cursor-grok-4.6", image, 256_000],
			["cursor-grok-4.6-fast", image, 256_000],
			["composer-2.5", image, 200_000],
			["composer-2.5-fast", image, 200_000],
			["cursor-grok-5", ["text"], 200_000],
			["composer-2.50", ["text"], 200_000],
			["k3-256k", ["text"], 200_000],
			["default", undefined, 256_000],
			["kimi-k2.7-code", undefined, 262_000],
			["claude-opus-5-preview", undefined, 300_000],
			["claude-fable-5-preview", undefined, 300_000],
			["gpt-5.6-sol-fast", undefined, 272_000],
		];
		for (const [id, input, contextWindow] of cases) {
			const model = buildGenerated(cursor(id));
			expect(model.contextWindow, id).toBe(contextWindow);
			if (input) expect(model.input, id).toEqual(input);
		}
		expect(buildGenerated(cursor("cursor-grok-4.6", { contextWindow: 1_000_000 })).contextWindow).toBe(1_000_000);
	});

	it("resolves documented Cursor context windows offline", async () => {
		const resolved = await resolveProviderModels(cursorModelManagerOptions(), "offline");
		const windows = Object.fromEntries(resolved.models.map(model => [model.id, model.contextWindow]));
		expect(windows).toMatchObject({
			"cursor-grok-4.5": 256_000,
			"cursor-grok-4.6": 256_000,
			default: 256_000,
			"kimi-k2.7-code": 262_000,
			"gpt-5.6-sol-fast": 272_000,
		});
	});

	it("normalizes Copilot generated fallback limits", () => {
		const models = [
			spec("claude-opus-4.6", "anthropic-messages", "github-copilot", { contextWindow: 144_000, maxTokens: 64_000 }),
			spec("gpt-5.2", "openai-responses", "github-copilot", { contextWindow: 400_000, maxTokens: 128_000 }),
			spec("grok-code-fast-1", "openai-completions", "github-copilot", {
				contextWindow: 128_000,
				maxTokens: 64_000,
			}),
		];
		applyGeneratedModelPolicies(models);
		expect(models.map(model => [model.contextWindow, model.maxTokens])).toEqual([
			[168_000, 32_000],
			[272_000, 128_000],
			[192_000, 64_000],
		]);
	});

	it("links spark variants and gpt-5.5 to their context promotion targets", () => {
		const models = ["gpt-5.3-codex-spark", "gpt-5.5", "gpt-5.4"].map(id => codex(id));
		linkOpenAIPromotionTargets(models);
		expect(models.map(model => model.contextPromotionTarget)).toEqual([
			"openai-codex/gpt-5.5",
			"openai-codex/gpt-5.4",
			undefined,
		]);
	});

	it("links every gpt-5.5 flavor to its gpt-5.4 sibling across namespaced and dated provider ids", () => {
		const models = [
			// Namespaced provider ids (id carries an `openai/` prefix).
			...["openai/gpt-5.5", "openai/gpt-5.5-pro", "openai/gpt-5.4", "openai/gpt-5.4-pro", "openai/gpt-5.4-mini"].map(
				id => spec(id, "openai-responses", "openrouter"),
			),
			// Dated snapshot ids on a provider with no plain `gpt-5.4`.
			spec("gpt-5.5-2026-04-23", "openai-responses", "aimlapi"),
			spec("gpt-5.4-2026-03-05", "openai-responses", "aimlapi"),
			// Dotted namespace (amazon-bedrock `openai.gpt-5.x`).
			spec("openai.gpt-5.5", "openai-responses", "amazon-bedrock"),
			spec("openai.gpt-5.4", "openai-responses", "amazon-bedrock"),
		];
		linkOpenAIPromotionTargets(models);
		// Base and pro promote to the plainest same-provider gpt-5.4, and the namespaced target round-trips
		// through parseModelString; gpt-5.4 rows get no target; dated and dotted siblings resolve by version.
		expect(models.map(model => model.contextPromotionTarget)).toEqual([
			"openrouter/openai/gpt-5.4",
			"openrouter/openai/gpt-5.4",
			undefined,
			undefined,
			undefined,
			"aimlapi/gpt-5.4-2026-03-05",
			undefined,
			"amazon-bedrock/openai.gpt-5.4",
			undefined,
		]);
	});
});
