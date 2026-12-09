import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

export function toolSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	};
}

export function artifactSession(cwd: string, settings: Record<string, unknown> = {}): ToolSession {
	const dir = path.join(cwd, "session");
	let nextId = 0;
	return toolSession(cwd, {
		getSessionFile: () => `${dir}.jsonl`,
		getArtifactsDir: () => dir,
		allocateOutputArtifact: async () => {
			const id = String(nextId++);
			return { id, path: path.join(dir, `${id}.log`) };
		},
		settings: Settings.isolated(settings),
	});
}

export function resultText(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.flatMap(block => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
}

export function htmlUrl(html: string, mime = "text/html"): string {
	return `data:${mime},${encodeURIComponent(html)}`;
}
