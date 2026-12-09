import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { mockFetch } from "../helpers/fetch-mock";
import { toolSession } from "../helpers/ucodingagen7";

function makeSession(fetch?: FetchImpl): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-http-status-artifacts");
	return toolSession(cwd, {
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(artifactsDir, `test.log`) }),
		settings: Settings.isolated({ "fetch.enabled": true }),
		fetch,
	});
}

describe("read URL HTTP status without a body", () => {
	it("reports a bodyless 204 as a successful empty read, not a failed fetch", async () => {
		const transport = mockFetch(() => new Response(null, { status: 204, headers: { "content-type": "text/html" } }));
		const result = await new ReadTool(makeSession(transport)).execute("call", {
			path: "https://example.com/healthz",
		});
		const text = result.content.find(block => block.type === "text")?.text;

		expect(result.details?.method).not.toBe("failed");
		expect(text).toContain("HTTP 204 No Content");
		expect(text).not.toContain("Failed to fetch URL");
	});

	it("reports a bodyless 503 as a failed fetch", async () => {
		const transport = mockFetch(() => new Response(null, { status: 503 }));
		const result = await new ReadTool(makeSession(transport)).execute("call", {
			path: "https://example.com/healthz",
		});
		const text = result.content.find(block => block.type === "text")?.text;

		expect(result.details?.method).toBe("failed");
		expect(text).toContain("Failed to fetch URL (HTTP 503)");
	});
});

// Reddit answers a logged-out fetch of a post with this form, which a browser submits from script.
const REDDIT_CHALLENGE = `<!DOCTYPE html><html><head><title>Reddit</title></head><body>
<form hidden method="GET" action="/r/LocalLLaMA/comments/1j9qhvi/">
<input type="hidden" name="solution" /><input type="hidden" name="js_challenge" value="1"/>
</form></body></html>`;

describe("read URL answered by a bot wall", () => {
	const servers: Bun.Server<undefined>[] = [];
	afterEach(() => {
		for (const server of servers) server.stop(true);
		servers.length = 0;
	});

	async function read(wall: (request: Request) => Response, raw?: true) {
		const server = Bun.serve({ port: 0, fetch: wall });
		servers.push(server);
		const remoteCalls: string[] = [];
		const origin = `http://127.0.0.1:${server.port}`;
		const transport = mockFetch((input, init) => {
			const url = String(input);
			if (new URL(url).origin === origin) return fetch(input, init);
			remoteCalls.push(url);
			return new Response("unavailable", { status: 503 });
		});
		const result = await new ReadTool(makeSession(transport)).execute("call", {
			path: `${origin}/post${raw ? ":raw" : ""}`,
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";
		return {
			method: result.details?.method,
			finalUrl: result.details?.finalUrl,
			notes: result.details?.notes?.join("\n") ?? "",
			text,
			remoteCalls,
		};
	}

	// The post's old URL redirects to its canonical one, which serves the challenge.
	const challenge = (request: Request) =>
		new URL(request.url).pathname === "/post"
			? Response.redirect(new URL("/canonical", request.url).href, 301)
			: new Response(REDDIT_CHALLENGE, { headers: { "content-type": "text/html" } });

	it("ends a 200 challenge read as blocked without sending the URL to another host", async () => {
		const result = await read(challenge);

		expect(result.method).toBe("blocked");
		expect(result.notes).toContain("JavaScript challenge, HTTP 200");
		expect(result.text).not.toMatch(/blocked by network security|(Enable|Turn on) JavaScript/);
		expect(result.remoteCalls).toEqual([]);
	});

	it("returns the challenge body as fetched for :raw", async () => {
		const result = await read(challenge, true);

		expect(result.method).toBe("raw");
		expect(result.text).toContain('name="js_challenge"');
		expect(result.remoteCalls).toEqual([]);
	});

	it.each([
		"<input type=hidden name='js_challenge'>",
		'<input type="hidden" name = "js_challenge">',
		"<INPUT TYPE=hidden NAME=js_challenge>",
		'<input type="hidden" name="js&#95;challenge">',
	])("treats %s as a challenge form", async form => {
		const result = await read(
			() =>
				new Response(`<html><body><form>${form}</form></body></html>`, {
					headers: { "content-type": "text/html" },
				}),
		);

		expect(result.method).toBe("blocked");
		expect(result.notes).toContain("JavaScript challenge, HTTP 200");
	});

	it("names the bot wall on a 403 challenge without sending the URL to a remote reader", async () => {
		const result = await read(
			() =>
				new Response("<html><head><title>Just a moment...</title></head><body></body></html>", {
					status: 403,
					headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
				}),
		);

		expect(result.method).toBe("failed");
		expect(result.notes).toContain("Blocked by bot protection (Cloudflare)");
		expect(result.notes).not.toContain("browser tool");
		expect(result.remoteCalls).toEqual([]);
	});

	it("reads an article that quotes challenge markers in its text", async () => {
		const article = `<html><head><title>Detecting bot walls</title></head><body><article><h1>Detecting bot walls</h1>
<p>${"A challenge page carries markers that a scraper can recognise before it renders anything. ".repeat(4)}</p>
<div data-example='> <input type="hidden" name="js_challenge">'></div>
<pre>window._cf_chl_opt={cType:'managed'}; &lt;input type="hidden" name="js_challenge"&gt; id="px-captcha" geo.captcha-delivery.com</pre>
<!-- <input type="hidden" name="js_challenge"> -->
<script>const sample = '</scripture><input type="hidden" name="js_challenge">';</script>
<textarea><input type="hidden" name="js_challenge"></textarea>
<xmp><input type="hidden" name="js_challenge"></xmp>
<input-example name="js_challenge"></input-example>
<input type="hidden" data-name="js_challenge">
<div data-example='<input type="hidden" name="js_challenge">'></div>
</article></body></html>`;
		const result = await read(() => new Response(article, { headers: { "content-type": "text/html" } }));

		expect(result.text).toContain("A challenge page carries markers");
		expect(result.remoteCalls).toEqual([]);
	});
});

describe("read URL behind a login wall when the headless browser cannot start", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
});
