import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	clampThinkingLevelForModel,
	getSupportedEfforts,
	mapEffortToAnthropicAdaptiveEffort,
	mapEffortToGoogleThinkingLevel,
} from "@oh-my-pi/pi-catalog/model-thinking";
import type { Api, Model, ModelSpec, Provider, ThinkingConfig, ThinkingControlMode } from "@oh-my-pi/pi-catalog/types";

type Extra = Partial<Pick<ModelSpec<Api>, "name" | "baseUrl" | "reasoning" | "compat" | "thinking" | "requestModelId">>;

const MIN_TO_XHIGH = "minimal low medium high xhigh";
const LOW_TO_MAX = "low medium high xhigh max";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function mk(id: string, api: Api, provider: Provider, extra: Extra = {}): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "",
		reasoning: true,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 200000,
		maxTokens: 32000,
		...extra,
	});
}

const efforts = (tiers: string) => tiers.split(" ") as Effort[];
const th = (mode: ThinkingControlMode, tiers: string, extra: Partial<ThinkingConfig> = {}): ThinkingConfig => ({
	mode,
	efforts: efforts(tiers),
	...extra,
});
const label = (model: Model<Api>) => `${model.provider}/${model.id} via ${model.api}`;

const customAdaptive = mk("claude-opus-5", "anthropic-messages", "ccs", {
	baseUrl: "https://ccs.example/anthropic",
	thinking: th("anthropic-adaptive", MIN_TO_XHIGH),
});
const customReasoner = mk("custom-reasoner", "openai-codex-responses", "custom", {
	baseUrl: "https://example.com",
	thinking: th("effort", "medium high"),
});

describe("derived thinking metadata", () => {
	type Row = [Model<Api>, ThinkingConfig | undefined];
	const rows: Row[] = [
		// The `-reasoner` pair token backfills mandatory thinking onto an explicit ladder.
		[customReasoner, th("effort", "medium high", { requiresEffort: true })],
		// Non-reasoning models drop authored thinking; empty or mode-only explicit metadata re-derives.
		[
			mk("plain-model", "openai-responses", "custom", { reasoning: false, thinking: th("effort", "high") }),
			undefined,
		],
	];
	for (const [model, expected] of rows) it(label(model), () => expect(model.thinking).toEqual(expected));
});

describe("effort ladder and wire map", () => {
	type Row = [Model<Api>, string, Record<string, string>?];
	const rows: Row[] = [
		// A custom anthropic-messages provider may declare minimal (#10994).
		[customAdaptive, MIN_TO_XHIGH],
	];
	for (const [model, tiers, effortMap] of rows) {
		it(label(model), () => {
			expect({ efforts: getSupportedEfforts(model), effortMap: model.thinking?.effortMap }).toEqual({
				efforts: efforts(tiers),
				effortMap,
			});
		});
	}
});

describe("thinking transport mode", () => {
	const rows: [Model<Api>, ThinkingControlMode][] = [];
	for (const [model, mode] of rows) it(label(model), () => expect(model.thinking?.mode).toBe(mode));
});

describe("thinking wire flags", () => {
	type Flag = "requiresEffort" | "supportsDisplay" | "prefixBinding";
	const pro31 = (extra: Partial<ThinkingConfig> = {}) =>
		mk("gemini-3.1-pro-preview", "google-generative-ai", "google", {
			thinking: th("google-level", "low high", extra),
		});
	const rows: [Model<Api>, Flag, boolean | undefined][] = [
		[pro31(), "requiresEffort", true],
		[pro31({ requiresEffort: false }), "requiresEffort", false],
	];
	for (const [model, flag, value] of rows)
		it(`${label(model)}: ${flag}`, () => expect(model.thinking?.[flag]).toBe(value));

	it("keeps explicit wire facts, including false, when the authored ladder matches the wire truth", () => {
		const pinned = mk("claude-opus-4-8", "anthropic-messages", "anthropic", {
			thinking: th("anthropic-adaptive", LOW_TO_MAX, { effortMap: { max: "ultra" }, supportsDisplay: false }),
		});
		expect(pinned.thinking?.effortMap).toEqual({ max: "ultra" });
		expect(pinned.thinking?.supportsDisplay).toBe(false);
	});
});

describe("thinking-related compat", () => {
	type Row = [Model<Api>, Record<string, unknown>];
	const rows: Row[] = [
		// #5606: OpenAI reasoning models reject sampling params (Copilot gpt-5.6 was the reported failure).
		[
			mk("gpt-5.6-luna", "openai-responses", "github-copilot", { baseUrl: "https://api.githubcopilot.com" }),
			{ supportsSamplingParams: false },
		],
	];
	for (const [model, expected] of rows) {
		it(`${label(model)}: ${Object.keys(expected).join(", ")}`, () => {
			const compat: Record<string, unknown> = { ...model.compat };
			const actual: Record<string, unknown> = {};
			for (const key in expected) actual[key] = compat[key];
			expect(actual).toEqual(expected);
		});
	}
});

describe("Gemini 4", () => {});

describe("Claude Haiku 5.5 discovery", () => {});

describe("model thinking runtime helpers", () => {
	const gateway = (tiers: string, effortMap: Record<string, string>) =>
		mk("example-route", "openai-completions", "example-gateway", { thinking: th("effort", tiers, { effortMap }) });

	const clampRows: [string, Model<Api>, Effort, Effort | undefined][] = [
		["clamps from explicit metadata instead of the id", customReasoner, Effort.Minimal, Effort.Medium],
		[
			"follows an effortMap alias to a served tier",
			gateway("low high max", { medium: "high" }),
			Effort.Medium,
			Effort.High,
		],
		[
			"climbs down when the alias names an unserved tier",
			gateway("low high", { medium: "max" }),
			Effort.Medium,
			Effort.Low,
		],
		// Honouring `medium → high` would serialize `max` because the map sends `high` on.
		[
			"climbs down when the map remaps the alias target again",
			gateway("low high max", { medium: "high", high: "max" }),
			Effort.Medium,
			Effort.Low,
		],
	];
	for (const [name, model, requested, expected] of clampRows) {
		it(`clampThinkingLevelForModel ${name}`, () =>
			expect(clampThinkingLevelForModel(model, requested)).toBe(expected));
	}

	it("maps efforts to Google thinkingLevel, sending LOW for minimal when a collapsed family aliases it onto -low", () => {
		const collapsed = mk("gemini-3.7-flash", "google-generative-ai", "google", {
			thinking: th("google-level", "minimal low medium high", {
				effortRouting: { minimal: "gemini-3.7-flash-low", low: "gemini-3.7-flash-low" },
			}),
		});
		expect(mapEffortToGoogleThinkingLevel(Effort.Low)).toBe("LOW");
		expect(mapEffortToGoogleThinkingLevel(Effort.High)).toBe("HIGH");
		expect(mapEffortToGoogleThinkingLevel(Effort.Minimal)).toBe("MINIMAL");
		expect(mapEffortToGoogleThinkingLevel(Effort.Minimal, collapsed)).toBe("LOW");
		expect(mapEffortToGoogleThinkingLevel(Effort.Low, collapsed)).toBe("LOW");
	});

	// `null` = rejected as not supported.
	const adaptiveRows: [Model<Api>, Effort, string | null][] = [
		// #10994: the adaptive wire has no minimal tier, so a custom ladder's minimal clamps to low.
		[customAdaptive, Effort.Minimal, "low"],
		[customAdaptive, Effort.High, "high"],
	];
	for (const [model, effort, expected] of adaptiveRows) {
		it(`mapEffortToAnthropicAdaptiveEffort ${label(model)}: ${effort}`, () => {
			if (expected === null)
				expect(() => mapEffortToAnthropicAdaptiveEffort(model, effort)).toThrow(/not supported/);
			else expect(mapEffortToAnthropicAdaptiveEffort(model, effort) as string).toBe(expected);
		});
	}
});
