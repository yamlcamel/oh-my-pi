import { describe, expect, it } from "bun:test";
import type { Api, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";
import { applyCanonicalLimitFallback } from "../scripts/generated-policies";
import { spec } from "./helpers/ucatalog2";

const row = (provider: Provider, id: string, contextWindow: number | null, maxTokens: number | null, input = 1) =>
	spec("openai-completions", provider, id, {
		contextWindow,
		maxTokens,
		cost: { input, output: input, cacheRead: 0, cacheWrite: 0 },
	});
type Limits = [number | null, number | null];

describe("applyCanonicalLimitFallback", () => {
	// Each case: rows, then the [provider, id] whose limits are checked after the fallback.
	it.each<[string, ModelSpec<Api>[], Provider, string, Limits]>([
		[
			"leaves holes null without a canonical reference",
			[row("custom", "bespoke-xyz", null, null)],
			"custom",
			"bespoke-xyz",
			[null, null],
		],
	])("%s", (_label, models, provider, id, limits) => {
		applyCanonicalLimitFallback(models);
		const model = models.find(m => m.provider === provider && m.id === id);
		expect([model?.contextWindow, model?.maxTokens]).toEqual(limits);
	});
});
