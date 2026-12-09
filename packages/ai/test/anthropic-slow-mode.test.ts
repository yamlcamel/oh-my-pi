import { describe, expect, it } from "bun:test";
import { parseAnthropicSlowModeHeaders } from "@oh-my-pi/pi-ai/providers/anthropic-slow-mode";

/** `anthropic-ratelimit-unified-*` headers from their suffixes. */
function unified(headers: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const suffix in headers) out[`anthropic-ratelimit-unified-${suffix}`] = headers[suffix]!;
	return out;
}

describe("parseAnthropicSlowModeHeaders", () => {
	it("converts server seconds to milliseconds and keeps known statuses", () => {
		const signal = parseAnthropicSlowModeHeaders(
			unified({
				"slow-offer": "treatment",
				"slow-status": "slot_busy",
				"slow-retry-after": "15",
				"slow-max-wait": "600",
				"slow-budget-utilization": "0.25",
				reset: "1780405800",
				"representative-claim": "five_hour",
			}),
		);
		expect(signal).toEqual({
			offer: "treatment",
			status: "slot_busy",
			retryAfterMs: 15_000,
			maxWaitMs: 600_000,
			budgetUtilization: 0.25,
			unifiedResetAtSec: 1780405800,
			unifiedLimitClaim: true,
			overageInUse: false,
		});
	});

	it("maps an unknown status to `unrecognized` and ignores a non-experiment offer value", () => {
		const signal = parseAnthropicSlowModeHeaders(
			new Headers(unified({ "slow-offer": "holdout", "slow-status": "paused_for_maintenance" })),
		);
		expect(signal?.offer).toBeUndefined();
		expect(signal?.status).toBe("unrecognized");
	});

	it("reads wrap-up utilization only from unified-status responses, keeping zero readings", () => {
		const inWindow = parseAnthropicSlowModeHeaders(
			unified({
				status: "allowed",
				"grace-5h-utilization": "0.4",
				"grace-7d-utilization": "garbage",
				"overage-status": "allowed_warning",
			}),
		);
		expect(inWindow).toMatchObject({ graceUtilization: { fiveHour: 0.4, sevenDay: 0 }, overageAllowed: true });
		// The closing response carries no other slow facts but must still reach the controller.
		expect(parseAnthropicSlowModeHeaders(unified({ status: "allowed" }))?.graceUtilization).toEqual({
			fiveHour: 0,
			sevenDay: 0,
		});
		const noStatus = unified({ "grace-5h-utilization": "0.4", "5h-reset": "1780405800" });
		expect(parseAnthropicSlowModeHeaders(noStatus)?.graceUtilization).toBeUndefined();
	});

	it("returns undefined when a response carries no slow-lane or unified-limit facts", () => {
		expect(parseAnthropicSlowModeHeaders({ "content-type": "text/event-stream" })).toBeUndefined();
		expect(parseAnthropicSlowModeHeaders(undefined)).toBeUndefined();
	});
});
