import { expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { useSessionHarness } from "./helpers/agent-session-9";

// Regression (#3260, PR #3236): a /model switch must evict
// `openai-completions:<provider>:<baseUrl>:<modelId>` provider session entries of the old
// backend, or its strict-tools disable scopes and reasoning-effort fallbacks survive forever.
const h = useSessionHarness({ "github-copilot": "k", cursor: "k" });

function completionsModel(provider: string, id: string): Model {
	const model = h.registry.find(provider, id)!;
	expect(model.api).toBe("openai-completions");
	return model;
}
const otherProviderModel = (): Model => h.registry.find("cursor", "gpt-5.5")!;
const keyOf = (model: Model) => `openai-completions:${model.provider}:${model.baseUrl ?? ""}:${model.id}`;

/** Start on `from` with cached provider state under `keys`, switch to `to`; returns which keys survived and which were closed. */
async function switchWith(from: Model, to: Model, keys: string[]) {
	const { session } = h.create({ model: from });
	const closes = new Map(keys.map(key => [key, vi.fn()]));
	for (const [key, close] of closes) session.providerSessionState.set(key, { close });
	await session.setModel(to);
	expect(session.model?.id).toBe(to.id);
	return {
		kept: keys.filter(key => session.providerSessionState.has(key)),
		closed: keys.filter(key => closes.get(key)!.mock.calls.length === 1),
	};
}

it("evicts every cached entry under the old provider prefix and leaves unrelated state", async () => {
	const pro = completionsModel("github-copilot", "gpt-4o");
	const flash = completionsModel("github-copilot", "gpt-4.1");
	const unrelated = "openai-completions:other-provider:https://other.example/v1:other-model";

	const result = await switchWith(pro, otherProviderModel(), [keyOf(pro), keyOf(flash), unrelated]);

	expect(result).toEqual({ kept: [unrelated], closed: [keyOf(pro), keyOf(flash)] });
});

it("evicts entries whose base URL was resolved at request time", async () => {
	const from = completionsModel("github-copilot", "kimi-k3");
	const resolved = `openai-completions:${from.provider}:https://resolved.example/v1:${from.id}`;

	const result = await switchWith(from, otherProviderModel(), [resolved]);

	expect(result).toEqual({ kept: [], closed: [resolved] });
});

it("keeps cached state when switching models on the same (provider, baseUrl)", async () => {
	const pro = completionsModel("github-copilot", "gpt-4o");
	const flash = completionsModel("github-copilot", "gpt-4.1");
	expect(pro.baseUrl).toBe(flash.baseUrl);

	expect(await switchWith(pro, flash, [keyOf(pro)])).toEqual({ kept: [keyOf(pro)], closed: [] });
});
