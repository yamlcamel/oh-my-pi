import { describe, expect, it } from "bun:test";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessage, Context, FetchImpl, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Body, bodyFetch, chatSse, jsonResponse, responsesSse } from "./helpers/tai12";

const testContext: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
const effortCompat = {
	thinkingFormat: "openai",
	supportsReasoningParams: true,
	supportsReasoningEffort: true,
} as const;
const LADDER = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];

function model<A extends "openai-completions" | "openai-responses">(
	api: A,
	id: string,
	provider: string,
	baseUrl: string,
	extra: Partial<ModelSpec<A>> = {},
): Model<A> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...extra,
	} as ModelSpec<A>);
}

const effortExtra = (efforts: Effort[]) => ({ compat: effortCompat, thinking: { mode: "effort" as const, efforts } });
const completionsModel = model(
	"openai-completions",
	"fallback-reasoner",
	"custom",
	"https://proxy.example.test/v1",
	effortExtra(LADDER),
);
const responsesModel = model(
	"openai-responses",
	"fallback-responses-reasoner",
	"custom-responses",
	"https://responses.example.test/v1",
	effortExtra(LADDER),
);
const maxLadderModel = model(
	"openai-responses",
	"max-ladder-responses-reasoner",
	"custom-responses",
	"https://responses.example.test/v1",
	effortExtra([...LADDER, Effort.Max]),
);

function chat(
	m: Model<"openai-completions">,
	fetch: FetchImpl,
	options: OpenAICompletionsOptions = {},
	context = testContext,
) {
	return streamOpenAICompletions(m, context, { apiKey: "test-key", fetch, ...options }).result();
}
function responses(m: Model<"openai-responses">, fetch: FetchImpl, options: OpenAIResponsesOptions = {}) {
	return streamOpenAIResponses(m, testContext, { apiKey: "test-key", fetch, ...options }).result();
}
const responsesEffort = (body: Body) => (body.reasoning as { effort?: string } | undefined)?.effort;

const rejection = (message: string, extra: Record<string, unknown> = {}) =>
	jsonResponse(400, { error: { message, type: "invalid_request_error", ...extra } });
const invalidValue = (param: string, value: string) =>
	rejection(`invalid reasoning value: '${value}' (must be "high", "medium", "low", "max", or "none")`, { param });
// cliproxy-style: field never named, rejected value before the verdict.
const unsupportedLevel = (value: string) =>
	rejection(`level "${value}" not supported, valid levels: low, medium, high, xhigh, max`);
// GitHub Copilot-style: field never named, allowed list phrased as `Supported values are: …`.
const copilotUnsupported = (value: string) =>
	rejection(
		`Unsupported value: '${value}' is not supported with the 'gpt-6-astra' model. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'.`,
		{ type: "invalid_request_body" },
	);
type Send = (fetch: FetchImpl) => Promise<AssistantMessage>;

describe("OpenAI reasoning effort fallback retry", () => {
	it.each<[string, "chat" | "responses", Send, () => Response, (string | undefined)[]]>([
		[
			"Chat Completions xhigh as provider max",
			"chat",
			fetch => chat(completionsModel, fetch, { reasoning: "xhigh" }),
			() => invalidValue("reasoning_effort", "xhigh"),
			["xhigh", "max"],
		],
		[
			"CamelCase ReasoningEffort rejections with the nearest supported tier",
			"chat",
			fetch => chat(completionsModel, fetch, { reasoning: "xhigh" }),
			() => rejection("field ReasoningEffort invalid, should be one of: low, medium, high, xhigh, none"),
			["xhigh", "high"],
		],
		[
			"pipe-delimited reasoning.effort errors with the nearest supported tier",
			"responses",
			fetch => responses(maxLadderModel, fetch, { reasoning: "max" }),
			() =>
				rejection(
					'reasoning.effort: Invalid option: expected one of "xhigh"|"high"|"medium"|"low"|"minimal"|"none"',
					{
						param: "reasoning.effort",
					},
				),
			["max", "xhigh"],
		],
		[
			"medium as high when high is the closest upper tier",
			"responses",
			fetch => responses(responsesModel, fetch, { reasoning: "medium" }),
			() =>
				rejection('reasoning.effort: Invalid option: expected one of "high"|"low"|"minimal"|"none"', {
					param: "reasoning.effort",
				}),
			["medium", "high"],
		],
		[
			"a rejected reasoning-off request at the lowest level the gateway allows",
			"responses",
			fetch => responses(maxLadderModel, fetch, { reasoning: "high", forceReasoningOff: true }),
			() => unsupportedLevel("none"),
			["none", "low"],
		],
		[
			"a Copilot Supported-values rejection of reasoning-off at the lowest allowed level",
			"responses",
			fetch => responses(maxLadderModel, fetch, { reasoning: "high", forceReasoningOff: true }),
			() => copilotUnsupported("none"),
			["none", "low"],
		],
		[
			"a fieldless levels-list rejection for a real effort tier",
			"responses",
			fetch => responses(maxLadderModel, fetch, { reasoning: "xhigh" }),
			() => unsupportedLevel("xhigh"),
			["xhigh", "max"],
		],
	])("retries %s", async (_name, kind, send, reject, efforts) => {
		const { fetch, bodies } = bodyFetch((_body, attempt) =>
			attempt === 1 ? reject() : kind === "chat" ? chatSse() : responsesSse(),
		);
		expect((await send(fetch)).stopReason).toBe("stop");
		expect(bodies.map(kind === "chat" ? body => body.reasoning_effort : responsesEffort)).toEqual(efforts);
	});

	it.each<[string, Send, () => Response]>([
		[
			"the error param names another none-valued field",
			fetch => responses(maxLadderModel, fetch, { reasoning: "high", forceReasoningOff: true }),
			() =>
				rejection("Unsupported value: 'none' is not supported. Supported values are: 'auto', 'required'.", {
					param: "tool_choice",
				}),
		],
		[
			"a Supported-values rejection is aimed at another field",
			fetch => responses(maxLadderModel, fetch, { reasoning: "high" }),
			() =>
				rejection("Unsupported value: 'high' for text verbosity. Supported values are: 'low', 'medium'.", {
					type: "invalid_request_body",
				}),
		],
		[
			"an unrelated reasoning parameter is rejected",
			fetch => responses(responsesModel, fetch, { reasoning: "xhigh", reasoningSummary: "auto" }),
			() => rejection("invalid reasoning.summary value: 'verbose'", { param: "reasoning.summary" }),
		],
	])("does not retry when %s", async (_name, send, reject) => {
		const { fetch, bodies } = bodyFetch(reject);
		const result = await send(fetch);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(400);
		expect(bodies).toHaveLength(1);
	});

	it("stores the successful Responses fallback params on the stateful chain", async () => {
		const { fetch } = bodyFetch((_body, attempt) =>
			attempt === 1 ? invalidValue("reasoning.effort", "xhigh") : responsesSse(),
		);
		const providerSessionState = new Map<string, ProviderSessionState>();

		await responses(responsesModel, fetch, {
			reasoning: "xhigh",
			statefulResponses: true,
			sessionId: "reasoning-fallback-session",
			providerSessionState,
		});

		const state = [...providerSessionState.values()][0] as unknown as {
			chains: Map<string, { lastParams?: { reasoning?: { effort?: string } } }>;
		};
		expect([...state.chains.values()][0]?.lastParams?.reasoning?.effort).toBe("max");
	});

	it("does not leak an explicit-disable fallback into later normal turns", async () => {
		const { fetch, bodies } = bodyFetch(body =>
			responsesEffort(body) === "none" ? copilotUnsupported("none") : responsesSse(),
		);
		const providerSessionState = new Map<string, ProviderSessionState>();

		await responses(maxLadderModel, fetch, { reasoning: "high", forceReasoningOff: true, providerSessionState });
		expect((await responses(maxLadderModel, fetch, { reasoning: "high", providerSessionState })).stopReason).toBe(
			"stop",
		);

		expect(bodies.map(responsesEffort)).toEqual(["none", "low", "high"]);
	});
});
