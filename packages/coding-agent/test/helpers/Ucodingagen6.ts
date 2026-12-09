import { afterEach, beforeEach } from "bun:test";

/** Serves `routes[pathname]` (or `routes["*"]`) as HTML on a free 127.0.0.1 port. */
export function serveHtml(routes: Record<string, string>, headers: Record<string, string> = {}) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request =>
			new Response(routes[new URL(request.url).pathname] ?? routes["*"], {
				headers: { "content-type": "text/html", ...headers },
			}),
	});
	return { server, url: `http://127.0.0.1:${server.port}/` };
}

/** Clears `keys` from the environment before each test of the calling scope and restores them after. */
export function isolateEnv(keys: readonly string[]): void {
	let saved: (string | undefined)[] = [];
	beforeEach(() => {
		saved = keys.map(key => process.env[key]);
		for (const key of keys) delete process.env[key];
	});
	afterEach(() => {
		keys.forEach((key, i) => {
			const value = saved[i];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
	});
}
