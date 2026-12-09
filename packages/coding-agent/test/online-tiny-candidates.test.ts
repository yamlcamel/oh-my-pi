import { describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getRoleInfo } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	collectOnlineTinyCandidates,
	expandOnlineTinyModelFallbacks,
} from "@oh-my-pi/pi-coding-agent/tiny/online-candidates";

const localTiny = getBundledModel("local", "lfm2.5-230m")!;
const primary = getBundledModel("github-copilot", "gemini-3.8-flash")!;
const secondary = getBundledModel("github-copilot", "gpt-4o")!;
const fallback = getBundledModel("cursor", "gemini-3.8-flash")!;
const models = [primary, secondary, fallback];
const primarySelector = `${primary.provider}/${primary.id}`;
const localTinySelector = `${localTiny.provider}/${localTiny.id}`;
const secondarySelector = `${secondary.provider}/${secondary.id}`;
const fallbackSelector = `${fallback.provider}/${fallback.id}`;

const roles = ["tiny", "smol"];

function candidates(
	chains: Record<string, string[]>,
	tiny = primarySelector,
	smol = secondarySelector,
	enabled = true,
) {
	const settings = Settings.isolated({
		modelRoles: { tiny, smol },
		"retry.modelFallback": enabled,
		"retry.fallbackChains": chains,
	});
	return collectOnlineTinyCandidates(roles, settings, models).map(candidate => candidate.model);
}

describe("online tiny fallback candidates", () => {
	it("selects a configured local-inference tiny model before explicit fallbacks", () => {
		const settings = Settings.isolated({
			"retry.fallbackChains": { tiny: [fallbackSelector, secondarySelector] },
		});
		settings.setModelRole("tiny", localTinySelector);
		const callerPool = [localTiny, primary, secondary, fallback].filter(getRoleInfo("tiny", settings).accepts);

		expect(collectOnlineTinyCandidates(["tiny"], settings, callerPool).map(candidate => candidate.model)).toEqual([
			localTiny,
			fallback,
			secondary,
		]);
	});

	it("does not let normal chat roles select a nonchat pool after caller filtering", () => {
		const settings = Settings.isolated({});
		settings.setModelRole("smol", localTinySelector);
		const callerPool = [localTiny].filter(getRoleInfo("smol", settings).accepts);

		expect(collectOnlineTinyCandidates(["smol"], settings, callerPool)).toEqual([]);
	});

	it.each([
		["resolvable primary", primarySelector, primary],
		["first role unavailable", "missing/unavailable", secondary],
	] as const)("uses just the first resolvable model with fallback disabled: %s", (_name, tiny, expected) => {
		expect(candidates({ tiny: [fallbackSelector] }, tiny, secondarySelector, false)).toEqual([expected]);
	});

	const chainCases: [string, Record<string, string[]>, typeof models][] = [
		[
			"prioritize both role primaries and dedupe",
			{ tiny: [fallbackSelector, secondarySelector, fallbackSelector] },
			models,
		],
		[
			"model over role and default chain",
			{ [primarySelector]: [fallbackSelector], tiny: [secondarySelector], default: [] },
			models,
		],
		["wildcard uses current model id", { tiny: ["cursor/*"] }, models],
		[
			"ignore default if both role chains exist",
			{ tiny: [secondarySelector], smol: [], default: [fallbackSelector] },
			[primary, secondary],
		],
		["inherit default if a role has no chain", { tiny: [], default: [fallbackSelector] }, models],
		[
			"skip unavailable and invalid selectors",
			{ tiny: ["missing/model", "invalid", primarySelector, fallbackSelector] },
			models,
		],
	];
	it.each(chainCases)("resolves fallback chains: %s", (_name, chains, expected) => {
		expect(candidates(chains)).toEqual(expected);
	});

	it("preserves distinct role chains when they share a primary", () => {
		expect(
			candidates({ tiny: [secondarySelector], smol: [fallbackSelector] }, primarySelector, primarySelector),
		).toEqual(models);
	});

	it("retains the role chain for a bare selector", () => {
		const settings = Settings.isolated({
			modelRoles: { smol: secondary.id },
			"retry.fallbackChains": { smol: [fallbackSelector] },
		});
		expect(collectOnlineTinyCandidates(["smol"], settings, models).map(candidate => candidate.model)).toEqual([
			secondary,
			fallback,
		]);
	});

	it("traverses model-keyed fallbacks at every hop", () => {
		const settings = Settings.isolated({
			modelRoles: { tiny: primarySelector },
			"retry.fallbackChains": {
				tiny: [secondarySelector],
				[secondarySelector]: [fallbackSelector],
			},
		});
		expect(collectOnlineTinyCandidates(["tiny"], settings, models).map(candidate => candidate.model)).toEqual(models);
	});

	it.each([false, true])("expands only the seed model's own chain (multi-hop=%s)", multi => {
		const settings = Settings.isolated({
			modelRoles: { tiny: primarySelector },
			"retry.fallbackChains": {
				tiny: [secondarySelector],
				[primarySelector]: [multi ? secondarySelector : fallbackSelector],
				[secondarySelector]: [fallbackSelector],
			},
		});
		expect(expandOnlineTinyModelFallbacks(primary, settings, models)).toEqual(multi ? models : [primary, fallback]);
	});
});
