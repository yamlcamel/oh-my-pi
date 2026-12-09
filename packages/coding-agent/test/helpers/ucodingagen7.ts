import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExecutorBackendResult } from "@oh-my-pi/pi-coding-agent/eval/backend";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

export function toolSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: overrides.settings ?? Settings.isolated(),
		...overrides,
	};
}

interface ResultBlocks {
	content: ReadonlyArray<{ type: string; text?: string }>;
}

export function resultText(result: ResultBlocks): string {
	return result.content
		.filter(block => block.type === "text" && typeof block.text === "string")
		.map(block => block.text)
		.join("\n");
}

export function searchFixture(provider: string, authStorage: AuthStorage) {
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("web", provider);
	if (!model) throw new Error(`Expected bundled web/${provider} model`);
	return (query: string) => ({ query, authStorage, model, modelRegistry, systemPrompt: `${provider} test prompt` });
}

export interface SearchRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

export function captureJson(captured: SearchRequest[], reply: () => Response): FetchImpl {
	return async (input, init) => {
		captured.push({
			url: input instanceof Request ? input.url : String(input),
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
		});
		return reply();
	};
}

export function evalResult(output = "", overrides: Partial<ExecutorBackendResult> = {}): ExecutorBackendResult {
	const lines = output ? output.trimEnd().split("\n").length : 0;
	const bytes = Buffer.byteLength(output);
	return {
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		artifactId: undefined,
		totalLines: lines,
		totalBytes: bytes,
		outputLines: lines,
		outputBytes: bytes,
		displayOutputs: [],
		...overrides,
	};
}
