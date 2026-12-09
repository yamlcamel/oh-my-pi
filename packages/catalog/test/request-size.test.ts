import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	resolveImageCountBudget,
	resolveInlineImageByteBudget,
	resolveRequestBodyByteLimit,
} from "@oh-my-pi/pi-catalog/compat/request-size";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

const ANTHROPIC_API = "https://api.anthropic.com";
const CURSOR_URL = "https://api2.cursor.sh";

/** The configured endpoint's classification; request-time env reroutes are pi-ai's to apply. */
const configuredOfficial = (model: Model) =>
	!!model.compat && "officialEndpoint" in model.compat && model.compat.officialEndpoint === true;
/** Image, byte, and body budgets for a spec-built image model (budgets come from the KDL rules). */
function budgets(provider: string, api: Api, baseUrl: string, id: string) {
	const model = buildModel(
		spec(api, provider, id, { baseUrl, reasoning: true, input: ["text", "image"], contextWindow: 1_000_000 }),
	);
	const official = configuredOfficial(model);
	return {
		official,
		images: resolveImageCountBudget(model, official),
		bytes: resolveInlineImageByteBudget(model, official),
		body: resolveRequestBodyByteLimit(model, official),
	};
}
describe("image-count-budget", () => {
	test.each([
		["cursor", "cursor-agent", CURSOR_URL, "gpt-5.5", 60],
		// Claude on Cursor, and Cursor's default route, carry Claude's 20-image many-image limit.
		["cursor", "cursor-agent", CURSOR_URL, "claude-opus-5-high", 20],
		["cursor", "cursor-agent", CURSOR_URL, "claude-4.5-sonnet", 20],
		["cursor", "cursor-agent", CURSOR_URL, "default", 20],
		["ramp", "anthropic-messages", ANTHROPIC_API, "claude-opus-5-5", undefined],
	] as const)("%s %s/%s carries %p images", (provider, api, baseUrl, id, images) => {
		expect(budgets(provider, api, baseUrl, id).images).toBe(images);
	});
});
