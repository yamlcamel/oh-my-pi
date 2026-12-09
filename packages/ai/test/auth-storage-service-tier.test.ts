import { describe, expect, test } from "bun:test";
import { SERVICE_TIER_UNAVAILABLE_FEATURE, streamSimple } from "@oh-my-pi/pi-ai";
import type { ApiKeyResolveContext } from "@oh-my-pi/pi-ai/auth-retry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { Context } from "@oh-my-pi/pi-ai/types";

describe("streamSimple with a credential that does not offer the requested tier", () => {
	const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
	registerMockApi();

	test("resolves for the tier, sends the request without it, and tags the reply", async () => {
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const resolves: ApiKeyResolveContext[] = [];

		const reply = await streamSimple(mock.model, context, {
			serviceTier: "priority",
			apiKey: ctx => {
				resolves.push(ctx);
				return { apiKey: "key", credentialId: 7, serviceTierUnavailable: true };
			},
		}).result();

		expect(resolves.map(ctx => ctx.serviceTier)).toEqual(["priority"]);
		expect(mock.calls[0]?.options?.serviceTier).toBeUndefined();
		expect(reply.disabledFeatures).toEqual([SERVICE_TIER_UNAVAILABLE_FEATURE]);
	});

	test("leaves the tier alone for a credential that offers it", async () => {
		const mock = createMockModel({ handler: { content: ["ok"] } });

		const reply = await streamSimple(mock.model, context, {
			serviceTier: "priority",
			apiKey: () => ({ apiKey: "key", credentialId: 7 }),
		}).result();

		expect(mock.calls[0]?.options?.serviceTier).toBe("priority");
		expect(reply.disabledFeatures).toBeUndefined();
	});
});
