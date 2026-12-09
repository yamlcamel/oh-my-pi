import { describe, expect, it } from "bun:test";
import {
	deliveredImageSize,
	type ImageTokenization,
	imageTokens,
	resolveImageTokenization,
} from "@oh-my-pi/pi-catalog/compat/image-tokenization";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import rules from "../src/compat/rules.json";

const HIRES: ImageTokenization = { regime: "anthropic-patch", verified: true, maxEdge: 2576, maxTokens: 4784 };
const STANDARD: ImageTokenization = { regime: "anthropic-patch", maxEdge: 1568, maxTokens: 1568 };
/** GPT-5.5's sizing; `auto` sizes like `original`. */
const GPT_PATCH: ImageTokenization = {
	regime: "openai-patch",
	multiplier: 1.2,
	auto: "original",
	low: { maxEdge: 512 },
	high: { maxEdge: 2048, patchBudget: 2500 },
	original: { maxEdge: 6000, patchBudget: 10_000 },
};

/** DeepSeek V4.1 Flash's vision config: 14px patches merged 3×3, 1,024-token cap, 544² floor. */
const DEEPSEEK_PATCH: ImageTokenization = {
	regime: "deepseek-patch",
	verified: true,
	patchSize: 14,
	downsample: 3,
	maxTokens: 1024,
	minPixels: 295_936,
};

function ruleFor(provider: string, id: string): ImageTokenization {
	const rule = resolveImageTokenization({ provider, id });
	if (!rule) throw new Error(`no image rule for ${provider}/${id}`);
	return rule;
}

describe("resolveImageTokenization", () => {
	it.each([
		["claude-opus-4-6", STANDARD],
		["claude-3-5-sonnet-20241022", STANDARD],
		["claude-opus-45", STANDARD],
		["claude-opus-47", HIRES],
		["claude-sonnet-46", { ...STANDARD, verified: true }],
		["claude-opus-4-7", HIRES],
		["claude-opus-latest", HIRES],
		["claude-sonnet-latest", HIRES],
		["claude-fable-latest", HIRES],
		["claude-mythos-preview", HIRES],
	])("selects the image tier for %s", (id, rule) => {
		expect(resolveImageTokenization({ provider: "anthropic", id })).toEqual(rule);
	});

	it.each([
		["gpt-6-astra", true],
		["gpt-6.1-sol", true],
		["gpt-5.6-luna", true],
		["gpt-5.5", true],
		["gpt-daybreak-blue-latest", true],
		["gpt-5.3-codex", undefined],
		["gpt-6.2-sol", undefined],
		["gpt-7-luna", undefined],
	])("prices Codex %s with 32px patches without claiming unmeasured models are verified", (id, verified) => {
		const rule = ruleFor("openai-codex", id);
		expect(rule).toMatchObject({ regime: "openai-patch", multiplier: 1.2 });
		expect(rule.verified).toBe(verified);
		expect(imageTokens(rule, { width: 1568, height: 1562 }, "original")).toBe(2882);
	});

	it.each([
		["gpt-6-astra", 4096, 512, "high", 2458],
		["gpt-6-astra", 4096, 4096, "original", 19_661],
		["gpt-5.5", 4096, 4096, "original", 12_000],
		["gpt-5.6-sol", 4096, 512, "high", 615],
		["gpt-5.4-mini", 1932, 1920, "auto", 2940],
		["gpt-5.4-mini", 1932, 1920, "original", 4392],
	] as const)("sizes %s (%dx%d) at %s", (id, width, height, detail, tokens) => {
		expect(imageTokens(ruleFor("openai", id), { width, height }, detail)).toBe(tokens);
	});
});

describe("imageTokens", () => {
	it.each([
		[1568, 1562, "original", 2882],
		[1932, 1920, "original", 4392],
		[1932, 1920, "auto", 4392],
		[1932, 1920, "high", 2940],
		[1932, 1920, "low", 308],
		[1024, 1024, "high", 1229],
		[2048, 2048, "high", 3000],
		[4096, 512, "original", 2458],
	] as const)("prices GPT %dx%d at %s", (width, height, detail, tokens) => {
		expect(imageTokens(GPT_PATCH, { width, height }, detail)).toBe(tokens);
	});

	it.each([
		[HIRES, 200, 100, 8 * 4],
		[HIRES, 4000, 4000, 69 * 69],
		[HIRES, 1932, 1920, 4761],
		[STANDARD, 1932, 1920, 40 * 39],
		[STANDARD, 1568, 1568, 39 * 39],
		[STANDARD, 1075, 1520, 33 * 47],
		[STANDARD, 1920, 1080, 52 * 30],
		[STANDARD, 3000, 2999, 39 * 39],
		[STANDARD, 2999, 3000, 39 * 39],
	] as const)("prices Anthropic %p for %dx%d", (rule, width, height, tokens) => {
		expect(imageTokens(rule, { width, height })).toBe(tokens);
	});

	// Live OpenRouter billing deltas and reference processor values for extreme aspect ratios.
	it.each([
		[256, 256, 184],
		[784, 784, 382],
		[1280, 1280, 994],
		[4000, 4000, 994],
		[1568, 784, 743],
		[784, 1568, 762],
		[2576, 1716, 977],
		[3000, 1000, 992],
		[1, 8192, 1024],
		[8192, 1, 1024],
		[64, 8192, 590],
		[8192, 64, 396],
	])("prices DeepSeek Flash %dx%d", (width, height, tokens) => {
		expect(imageTokens(DEEPSEEK_PATCH, { width, height })).toBe(tokens);
	});
});

describe("deliveredImageSize", () => {
	it.each([
		[STANDARD, 1075, 1520, undefined, 924, 1307],
		[STANDARD, 1920, 1080, undefined, 1456, 819],
		[HIRES, 1920, 1080, undefined, 1920, 1080],
		[GPT_PATCH, 2048, 2048, "high", 1600, 1600],
		[GPT_PATCH, 2048, 2048, "low", 512, 512],
		[GPT_PATCH, 2048, 2048, "auto", 2048, 2048],
		[DEEPSEEK_PATCH, 256, 256, undefined, 544, 544],
		[DEEPSEEK_PATCH, 4000, 4000, undefined, 1302, 1302],
	] as const)("delivers %p for %dx%d at %s and does not resize or rebill it", (rule, width, height, detail, w, h) => {
		const size = { width, height };
		const delivered = { width: w, height: h };
		expect(deliveredImageSize(rule, size, detail)).toEqual(delivered);
		expect(deliveredImageSize(rule, delivered, detail)).toEqual(delivered);
		expect(imageTokens(rule, delivered, detail)).toBe(imageTokens(rule, size, detail));
	});

	it("bills fixed tokens without delivering a resized pixel grid", () => {
		const rule: ImageTokenization = { regime: "fixed", tokens: 1120 };
		const size = { width: 2048, height: 2048 };
		expect(deliveredImageSize(rule, size)).toBeUndefined();
		expect(imageTokens(rule, size)).toBe(1120);
	});
});

function isPositiveNumber(value: unknown): boolean {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Why a compiled `image-tokenization` payload cannot be priced, or [] when it can. */
function payloadProblems(payload: unknown): string[] {
	if (!isRecord(payload)) return ["not an object"];
	const problems: string[] = [];
	const requirePositive = (record: Record<string, unknown>, field: string, path: string) => {
		if (!isPositiveNumber(record[field])) problems.push(`${path}${field} is not a positive number`);
	};
	switch (payload.regime) {
		case "fixed":
			requirePositive(payload, "tokens", "");
			break;
		case "anthropic-patch":
			requirePositive(payload, "maxEdge", "");
			requirePositive(payload, "maxTokens", "");
			break;
		case "deepseek-patch":
			for (const field of ["patchSize", "downsample", "maxTokens", "minPixels"]) requirePositive(payload, field, "");
			break;
		case "openai-patch":
			requirePositive(payload, "multiplier", "");
			if (payload.auto !== "high" && payload.auto !== "original") problems.push("auto is not high or original");
			for (const level of ["low", "high", "original"]) {
				const sizing = payload[level];
				if (!isRecord(sizing)) {
					problems.push(`${level} is not an object`);
					continue;
				}
				requirePositive(sizing, "maxEdge", `${level}.`);
				if (sizing.patchBudget !== undefined) requirePositive(sizing, "patchBudget", `${level}.`);
			}
			break;
		default:
			problems.push(`unknown regime ${String(payload.regime)}`);
	}
	return problems;
}

describe("compiled image-tokenization payloads", () => {
	it("carry every field their regime prices with", () => {
		const offenders: string[] = [];
		let checked = 0;
		for (const rule of rules.cascade.rules) {
			const catalog: Record<string, unknown> | undefined = rule.catalog;
			if (catalog?.imageTokenization === undefined) continue;
			checked++;
			for (const problem of payloadProblems(catalog.imageTokenization)) offenders.push(`${rule.source}: ${problem}`);
		}
		expect(checked).toBeGreaterThan(0);
		expect(offenders).toEqual([]);
	});
});
