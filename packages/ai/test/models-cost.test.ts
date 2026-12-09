import { describe, expect, it } from "bun:test";
import type { Usage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { calculateCost, getBundledModel } from "@oh-my-pi/pi-catalog/models";

const OPUS_5 = buildModel({
	id: "claude-opus-5",
	name: "Claude Opus 5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});

const rates = { input: 1000, output: 2000, cacheRead: 500, cacheWrite: 800 };

function meter(fields: Partial<Usage>): Usage {
	const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = fields;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...fields,
	};
}

describe("calculateCost", () => {
	it("keeps token-based calculation for GitHub Copilot models", () => {
		const model = {
			...getBundledModel("github-copilot", "gpt-4o"),
			cost: rates,
		};
		const usage = meter({
			input: 1000,
			output: 500,
			cacheRead: 200,
			cacheWrite: 100,
			cost: {
				input: 123,
				output: 456,
				cacheRead: 789,
				cacheWrite: 321,
				total: 1689,
			},
		});

		calculateCost(model, usage);

		expect(usage.cost.input).toBeCloseTo(1, 8);
		expect(usage.cost.output).toBeCloseTo(1, 8);
		expect(usage.cost.cacheRead).toBeCloseTo(0.1, 8);
		expect(usage.cost.cacheWrite).toBeCloseTo(0.08, 8);
		expect(usage.cost.total).toBeCloseTo(2.18, 8);
	});

	it("prices provider orchestration tokens without changing visible usage buckets", () => {
		const model = {
			...getBundledModel("github-copilot", "gpt-4o"),
			cost: rates,
		};
		const usage = meter({
			input: 100,
			output: 20,
			cacheRead: 50,
			cacheWrite: 10,
			totalTokens: 250,
			orchestration: { input: 25, output: 40, cacheRead: 5 },
		});

		calculateCost(model, usage);

		expect(usage.input).toBe(100);
		expect(usage.output).toBe(20);
		expect(usage.cacheRead).toBe(50);
		expect(usage.cost.input).toBeCloseTo(0.125, 8);
		expect(usage.cost.output).toBeCloseTo(0.12, 8);
		expect(usage.cost.cacheRead).toBeCloseTo(0.0275, 8);
		expect(usage.cost.cacheWrite).toBeCloseTo(0.008, 8);
		expect(usage.cost.total).toBeCloseTo(0.2805, 8);
	});

	it.each([
		["1h rate (#6876)", 344139, { ephemeral1h: 344139 }, 3.44139],
		["mixed 5m and 1h", 300, { ephemeral5m: 100, ephemeral1h: 200 }, 0.002625],
		["unattributed writes at flat rate", 1000, { ephemeral1h: 400 }, 0.00775],
		["no breakdown at flat rate", 1000, undefined, 0.00625],
	] as const)("prices cache-write tokens: %s", (_case, cacheWrite, cttl, expected) => {
		const usage = meter({ cacheWrite, cttl });
		calculateCost(OPUS_5, usage);
		expect(usage.cost.cacheWrite).toBeCloseTo(expected, 12);
		expect(usage.cost.total).toBeCloseTo(expected, 12);
	});
});
