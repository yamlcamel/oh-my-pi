import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { EARLIEST_EFFECTIVE_FROM, NO_RECURRING_TARIFF } from "@oh-my-pi/pi-catalog/pricing";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { mergeDiscoveredModel } from "@oh-my-pi/pi-coding-agent/config/model-patch";
import { testModel } from "./helpers/t-model-3";

const OPENAI_URL = "https://api.openai.com/v1";
const fixtureModel = (id = "merge-fixture") =>
	testModel({ id, provider: "openai", baseUrl: OPENAI_URL, contextWindow: 8192, maxTokens: 1024 });

describe("model merge reuse", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("shares the discovery snapshot when bundled fallbacks contribute no values, until a fallback changes", () => {
		const discovered = { ...fixtureModel(), supportsTools: false };
		const existing = {
			...fixtureModel(),
			baseUrl: "https://stale.example/v1",
			contextWindow: 4096,
			supportsTools: true,
		};

		const merged = mergeDiscoveredModel(discovered, existing);
		expect(merged).toBe(discovered);
		expect(merged).toMatchObject({ baseUrl: OPENAI_URL, contextWindow: 8192, supportsTools: false });

		existing.transport = "pi-native";
		expect(mergeDiscoveredModel(discovered, existing).transport).toBe("pi-native");
	});

	test("shares discovery with an out-of-scope endpoint override but applies matching overrides", () => {
		const discovered = fixtureModel();
		const baseUrl = "https://proxy.example/v1";
		const scoped = (api: Api) => mergeDiscoveredModel(discovered, undefined, { baseUrl, baseUrlApis: [api] });

		expect(scoped("anthropic-messages")).toBe(discovered);
		expect(scoped("openai-completions").baseUrl).toBe(baseUrl);
		expect(discovered.baseUrl).toBe(OPENAI_URL);
	});

	test("normalizes stale resolved compatibility before deciding a discovery merge is unchanged", () => {
		const current = fixtureModel();
		const expected = current.compat.supportsDeveloperRole;
		const stale = { ...current, compat: { ...current.compat, supportsDeveloperRole: !expected } };

		expect(mergeDiscoveredModel(stale, current).compat.supportsDeveloperRole).toBe(expected);
		expect(mergeDiscoveredModel(stale, undefined, {}).compat.supportsDeveloperRole).toBe(expected);
		expect(stale.compat.supportsDeveloperRole).toBe(!expected);
	});

	test("an equivalent merge rechecks effective prices and the current runtime rules", () => {
		const clock = spyOn(Date, "now").mockReturnValue(999);
		const model = fixtureModel();
		model.provider = "merge-fixture-provider";
		model.cost.timeBased = {
			...NO_RECURRING_TARIFF,
			effectiveRates: [
				{ effectiveFrom: EARLIEST_EFFECTIVE_FROM, ...model.cost },
				{ effectiveFrom: 1_000, ...model.cost, input: 7 },
			],
		};
		const before = mergeDiscoveredModel(model, model);
		const supportsDeveloperRole = !before.compat.supportsDeveloperRole;
		setRuntimeProviderRule(model.provider, { "supports-developer-role": supportsDeveloperRole });
		try {
			clock.mockReturnValue(1_000);
			const after = mergeDiscoveredModel(model, model);
			expect([before.cost.input, after.cost.input, model.cost.input]).toEqual([0, 7, 0]);
			expect(after.compat.supportsDeveloperRole).toBe(supportsDeveloperRole);
		} finally {
			setRuntimeProviderRule(model.provider, undefined);
		}
	});
});
