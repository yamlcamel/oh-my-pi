import { describe, expect, test } from "bun:test";
import { classifyModel, collapseVariantId } from "../src/compat/taxonomy";
import { Effort } from "../src/effort";

describe("classifyModel", () => {
	test.each([
		// Bare K3 SKUs and provider-qualified selectors retain Kimi K3 identity.
		["", "k3", { class: "kimi", family: "k3" }],
		["", "kimi-coding/K3-256K", { class: "kimi", family: "k3" }],
		["kimi-coding", "K3", { class: "kimi", family: "k3" }],
		["", "k3.1-pro", { class: "kimi", family: "k3", revision: "3.1.0" }],
		// Reviewed Bonsai basenames and quantized namespaces keep their Qwen generation.
		["custom-local", "Bonsai-27B", { class: "qwen", revision: "3.6.0" }],
		["custom-local", "PrismML/Ternary-Bonsai-27B-q2_0", { class: "qwen", revision: "3.6.0" }],
		["custom-local", "local/prefix-Ternary-BONSAI-2-27B-Q5_K_S.gguf", { class: "qwen", revision: "3.8.0" }],
	])("%s %s", (provider, model, expected) => {
		expect(classifyModel(provider, model)).toEqual(expected);
	});

	test.each([
		["test", "anthropicology"],
		["test", "deepseeker"],
		// K3 identity does not absorb adjacent bare names.
		["", "k30"],
		["", "k3-custom"],
		["", "k3anthropic"],
		["", "k3-256kb"],
		["", "k3-256k-custom"],
		["", "kimi-code/k3-256kb"],
	])("%s %s stays unknown", (provider, model) => {
		expect(classifyModel(provider, model)).toEqual({ class: "unknown" });
	});

	test("only ties at the strongest class rank are ambiguous", () => {
		// A lenient lookup that swallowed a tie must not mask the strict error.
		expect(classifyModel("test", "OpenAI/Cohere/foo", { lenient: true })).toEqual({ class: "unknown" });
		expect(() => classifyModel("test", "OpenAI/Cohere/foo")).toThrow(
			"ambiguous class for `openai/cohere/foo`: `cohere` and `openai` tie",
		);
		expect(classifyModel("test", "OpenAI/Cohere/claude-foo").class).toBe("anthropic");
	});

	test("effort suffix collapses with except-bare-prefix gate", () => {
		// qwen3.6-max is a product SKU: the -max suffix carries except-bare-prefix="qwen".
		const qwen = classifyModel("alibaba-token-plan", "qwen3.6-max");
		expect(qwen.class).toBe("qwen");
		expect(qwen.effort).toBeUndefined();
	});
});

describe("collapse and variant vocabulary", () => {
	test("collapse assigns effort tier from the declared suffix", () => {
		expect(collapseVariantId("openai", "gpt-5.2-codex-xhigh")).toEqual({
			logicalId: "gpt-5.2-codex",
			effort: Effort.XHigh,
			thinkingVariant: false,
		});
	});
});
