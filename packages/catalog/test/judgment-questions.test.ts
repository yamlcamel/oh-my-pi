import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveJudgmentQuestionsMax } from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

test.each<[string, Api, string, number | undefined]>([])(
	"%s via %s on %s caps at %p questions",
	(id, api, provider, max) => {
		expect(resolveJudgmentQuestionsMax(buildModel(spec(api, provider, id)))).toBe(max);
	},
);
