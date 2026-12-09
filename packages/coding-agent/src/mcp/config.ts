/**
 * MCP configuration loader.
 *
 * Uses the capability system to load MCP servers from multiple sources.
 */

import { getMCPConfigPath, logger } from "@oh-my-pi/pi-utils";
import { mcpCapability } from "../capability/mcp";
import type { EffectiveExtensionRoots, SourceMeta } from "../capability/types";
import type { MCPServer } from "../discovery";
import { loadCapability } from "../discovery";
import { readMCPConfigFile } from "./config-writer";
import { builtinDropFor, type MCPDroppedServer, type MCPTransformContext } from "./transforms";
import type { MCPConfigFile, MCPServerConfig } from "./types";

/** Options for loading MCP configs */
export interface LoadMCPConfigsOptions {
	/** Whether to load project-level config (default: true) */
	enableProjectConfig?: boolean;
	/** Whether to filter out browser MCP servers when the built-in browser capability is enabled (default: false) */
	filterBrowser?: boolean;
	/** Session-local extension roots for post-startup rediscovery (explicit + mode + configured). */
	extensionRoots?: EffectiveExtensionRoots;
	/**
	 * What the session offers natively, so built-in transforms (`./transforms`) can drop
	 * the servers it makes redundant. Omitted: no built-in transform applies.
	 */
	builtinTransforms?: MCPTransformContext;
	/** Server to load even while inactive (`enabled: false`, user `disabledServers`, built-in drop); config is not changed. */
	activate?: string;
	/**
	 * The owning session's allow-list (`mcp.allowedServers`, `--only-mcp`): when non-empty, every
	 * other server name is dropped. Omitted or empty: no allow-list applies.
	 */
	allowedServers?: readonly string[];
}

/** Result of loading MCP configs */
export interface LoadMCPConfigsResult {
	/** Loaded server configs */
	configs: Record<string, MCPServerConfig>;
	/** Source metadata for each server */
	sources: Record<string, SourceMeta>;
	/** Servers a built-in transform dropped, by name; absent when there are none. */
	dropped?: Record<string, MCPDroppedServer>;
}

/** User-level MCP server enable/disable override sets. */
export interface McpServerOverrideLists {
	disabledServers: ReadonlySet<string>;
	enabledServers: ReadonlySet<string>;
}

/** Read the enable/disable override sets from a user MCP config file, treating a non-array list as empty. */
export function mcpServerOverrideLists(userConfig: MCPConfigFile): McpServerOverrideLists {
	return {
		disabledServers: new Set(Array.isArray(userConfig.disabledServers) ? userConfig.disabledServers : []),
		enabledServers: new Set(Array.isArray(userConfig.enabledServers) ? userConfig.enabledServers : []),
	};
}

/**
 * Determine whether an MCP server entry is enabled after applying user-level
 * denylist and force-enable overrides. The denylist always wins; the allowlist
 * overrides only the entry's `enabled: false` flag.
 */
export function isMcpServerEnabled(
	name: string,
	config: Pick<MCPServerConfig, "enabled">,
	lists: McpServerOverrideLists,
): boolean {
	return !lists.disabledServers.has(name) && (config.enabled !== false || lists.enabledServers.has(name));
}

/**
 * Convert canonical MCPServer to legacy MCPServerConfig.
 */
function convertToLegacyConfig(server: MCPServer): MCPServerConfig {
	// Determine transport type
	const transport = server.transport ?? (server.command ? "stdio" : server.url ? "http" : "stdio");
	const shared = {
		enabled: server.enabled,
		timeout: server.timeout,
		requestIdFormat: server.requestIdFormat,
		instructions: server.instructions,
		auth: server.auth,
		oauth: server.oauth,
	};

	if (transport === "stdio") {
		const config: MCPServerConfig = {
			...shared,
			type: "stdio" as const,
			command: server.command ?? "",
		};
		if (server.args) config.args = server.args;
		if (server.env) config.env = server.env;
		if (server.envPolicy) config.envPolicy = server.envPolicy;
		if (server.envLiteralKeys) config.envLiteralKeys = server.envLiteralKeys;
		if (server.cwd) config.cwd = server.cwd;
		return config;
	}

	if (transport === "http") {
		const config: MCPServerConfig = {
			...shared,
			type: "http" as const,
			url: server.url ?? "",
		};
		if (server.headers) config.headers = server.headers;
		if (server.headerPolicy) config.headerPolicy = server.headerPolicy;
		return config;
	}

	if (transport === "sse") {
		const config: MCPServerConfig = {
			...shared,
			type: "sse" as const,
			url: server.url ?? "",
		};
		if (server.headers) config.headers = server.headers;
		if (server.headerPolicy) config.headerPolicy = server.headerPolicy;
		return config;
	}

	// Fallback to stdio
	return {
		...shared,
		type: "stdio" as const,
		command: server.command ?? "",
	};
}

/**
 * Load all MCP server configs from standard locations.
 * Uses the capability system for multi-source discovery.
 *
 * @param cwd Working directory (project root)
 * @param options Load options
 */
export async function loadAllMCPConfigs(cwd: string, options?: LoadMCPConfigsOptions): Promise<LoadMCPConfigsResult> {
	const enableProjectConfig = options?.enableProjectConfig ?? true;
	const filterBrowser = options?.filterBrowser ?? false;

	// Load user-level disable/force-enable lists. The denylist always wins; the
	// allowlist overrides a non-writable source config's `enabled: false`.
	// A malformed or unreadable user mcp.json must not take down the whole MCP
	// stack (docs/mcp-config.md: the file simply contributes no entries): its
	// servers are already skipped by the mcp-json provider with a warning, so
	// the lists degrade to empty here instead of rejecting every source.
	const userPath = getMCPConfigPath("user", cwd);
	let userConfig: MCPConfigFile;
	try {
		const config: unknown = await readMCPConfigFile(userPath);
		// JSON.parse also accepts bare `null`, numbers, strings, and arrays;
		// only an object carries the server map and the lists read below.
		if (config === null || typeof config !== "object" || Array.isArray(config)) {
			throw new Error("user MCP config must be a JSON object");
		}
		userConfig = config as MCPConfigFile;
	} catch (error) {
		logger.warn("Ignoring unreadable user MCP config for server lists", { path: userPath, error: String(error) });
		userConfig = { mcpServers: {} };
	}
	const overrideLists = mcpServerOverrideLists(userConfig);

	// Scope exclusions drop entries entirely BEFORE deduplication: with project
	// config disabled, a project entry must not shadow anything.
	// The session allow-list (`mcp.allowedServers`, `--only-mcp`) drops every other name
	// outright: an excluded server is not part of this session at all.
	const allowedServers = options?.allowedServers;
	const allowed = allowedServers && allowedServers.length > 0 ? new Set(allowedServers) : undefined;
	const includeServer = (server: MCPServer & { _source: SourceMeta }): boolean =>
		(enableProjectConfig || server._source.level !== "project") &&
		(!allowed || allowed.has(server.name) || server.name === options?.activate);

	// Disabled servers are suppressed rather than dropped: they still own their
	// name at key-level dedupe (a disabled project `foo` keeps a same-named,
	// lower-priority user `foo` disabled), but never equivalence-shadow a
	// differently-named enabled server — otherwise the disabled alias would be
	// removed downstream and starve the surviving connection.
	//
	// A built-in drop suppresses the same way, as if the entry said
	// `enabled: false`, except that an explicit enable outranks it. Items arrive
	// highest priority first, so only the first entry of a name is the one that
	// would have connected; a drop of a later one is not worth reporting.
	//
	// A `platforms` list that omits this OS suppresses the same way. Only an
	// enable by name (`enabledServers`, `activate`) outranks it: the entry's own
	// `enabled: true` describes the platforms it lists.
	const transformContext = options?.builtinTransforms;
	const claimed = new Set<string>();
	let dropped: Record<string, MCPDroppedServer> | undefined;
	const suppressServer = (server: MCPServer & { _source: SourceMeta }): boolean => {
		const owner = !claimed.has(server.name);
		claimed.add(server.name);
		if (server.name === options?.activate) return false;
		if (!isMcpServerEnabled(server.name, server, overrideLists)) return true;
		const forced = overrideLists.enabledServers.has(server.name);
		if (!forced && server.platforms && !server.platforms.includes(process.platform)) {
			if (owner) {
				dropped ??= {};
				dropped[server.name] = {
					kind: "platform",
					reason: `configured for ${server.platforms.join(", ") || "no platform"}, not ${process.platform}`,
					source: server._source,
				};
			}
			return true;
		}
		if (!transformContext || forced || server.enabled === true) return false;
		const drop = builtinDropFor(server, transformContext);
		if (!drop) return false;
		if (owner) {
			dropped ??= {};
			dropped[server.name] = { kind: "builtin", reason: drop.reason, source: server._source };
			logger.debug("Built-in MCP transform dropped a server", { server: server.name, transform: drop.id });
		}
		return true;
	};

	const result = await loadCapability<MCPServer>(mcpCapability.id, {
		cwd,
		extensionRoots: options?.extensionRoots,
		filter: includeServer,
		suppress: suppressServer,
	});

	// Discovery warnings (e.g. a Claude plugin manifest timeout below Claude
	// Code's 1000ms minimum) must reach the user, not vanish with the
	// CapabilityResult.
	for (const warning of result.warnings) logger.warn(warning);

	// Convert to legacy format and preserve source metadata.
	let configs: Record<string, MCPServerConfig> = {};
	let sources: Record<string, SourceMeta> = {};
	for (const server of result.items) {
		configs[server.name] = convertToLegacyConfig(server);
		sources[server.name] = server._source;
	}

	if (filterBrowser) {
		const browserResult = filterBrowserMCPServers(configs, sources);
		configs = browserResult.configs;
		sources = browserResult.sources;
	}

	const loaded: LoadMCPConfigsResult = { configs, sources };
	if (dropped) loaded.dropped = dropped;
	return loaded;
}

/**
 * Validate server config has required fields.
 */
export function validateServerConfig(name: string, config: MCPServerConfig): string[] {
	const errors: string[] = [];

	const serverType = config.type ?? "stdio";

	// Check for conflicting transport fields
	const hasCommand = "command" in config && config.command;
	const hasUrl = "url" in config && (config as { url?: string }).url;
	if (hasCommand && hasUrl) {
		errors.push(
			`Server "${name}": both "command" and "url" are set - server should be either stdio (command) OR http/sse (url), not both`,
		);
	}

	if (serverType === "stdio") {
		const stdioConfig = config as { command?: string };
		if (!stdioConfig.command) {
			errors.push(`Server "${name}": stdio server requires "command" field`);
		}
	} else if (serverType === "http" || serverType === "sse") {
		const httpConfig = config as { url?: string };
		if (!httpConfig.url) {
			errors.push(`Server "${name}": ${serverType} server requires "url" field`);
		}
	} else {
		errors.push(`Server "${name}": unknown server type "${serverType}"`);
	}

	return errors;
}

export interface BrowserMCPPreludeFilterOptions {
	restrictToolNames: boolean;
	browserEnabled: boolean;
	evalRegistered: boolean;
	evalActive: boolean;
}

/** Browser MCP filtering is valid only when the built-in prelude is callable. */
export function shouldFilterBrowserMCPForPrelude(options: BrowserMCPPreludeFilterOptions): boolean {
	return !options.restrictToolNames && options.browserEnabled && options.evalRegistered && options.evalActive;
}

/** Known browser automation MCP server names (lowercase) */
const BROWSER_MCP_NAMES = new Set([
	"puppeteer",
	"playwright",
	"browserbase",
	"browser-tools",
	"browser-use",
	"browser",
]);

/** Patterns matching browser MCP package names in command/args */
const BROWSER_MCP_PKG_PATTERN =
	// Official packages
	// - @modelcontextprotocol/server-puppeteer
	// - @playwright/mcp
	// - @browserbasehq/mcp-server-browserbase
	// - @agentdeskai/browser-tools-mcp
	// - @agent-infra/mcp-server-browser
	// Community packages: puppeteer-mcp-server, playwright-mcp, pptr-mcp, etc.
	/(?:@modelcontextprotocol\/server-puppeteer|@playwright\/mcp|@browserbasehq\/mcp-server-browserbase|@agentdeskai\/browser-tools-mcp|@agent-infra\/mcp-server-browser|puppeteer-mcp|playwright-mcp|pptr-mcp|browser-use-mcp|mcp-browser-use)/i;

/** URL patterns for hosted browser MCP services */
const BROWSER_MCP_URL_PATTERN = /browserbase\.com|browser-use\.com/i;

/**
 * Check if a server config is a browser automation MCP server.
 */
export function isBrowserMCPServer(name: string, config: MCPServerConfig): boolean {
	// Check by server name
	if (BROWSER_MCP_NAMES.has(name.toLowerCase())) {
		return true;
	}

	// Check by URL for HTTP/SSE servers
	if (config.type === "http" || config.type === "sse") {
		const httpConfig = config as { url?: string };
		if (httpConfig.url && BROWSER_MCP_URL_PATTERN.test(httpConfig.url)) {
			return true;
		}
	}

	// Check by command/args for stdio servers
	if (!config.type || config.type === "stdio") {
		const stdioConfig = config as { command?: string; args?: string[] };
		if (stdioConfig.command && BROWSER_MCP_PKG_PATTERN.test(stdioConfig.command)) {
			return true;
		}
		if (stdioConfig.args?.some(arg => BROWSER_MCP_PKG_PATTERN.test(arg))) {
			return true;
		}
	}

	return false;
}

/** Result of filtering browser MCP servers */
export interface BrowserFilterResult {
	/** Configs with browser servers removed */
	configs: Record<string, MCPServerConfig>;
	/** Source metadata for remaining servers */
	sources: Record<string, SourceMeta>;
}

/**
 * Filter out browser automation MCP servers.
 * Since we have a native browser capability, we don't need these MCP servers.
 */
export function filterBrowserMCPServers(
	configs: Record<string, MCPServerConfig>,
	sources: Record<string, SourceMeta>,
): BrowserFilterResult {
	const filtered: Record<string, MCPServerConfig> = {};
	const filteredSources: Record<string, SourceMeta> = {};

	for (const [name, config] of Object.entries(configs)) {
		if (!isBrowserMCPServer(name, config)) {
			filtered[name] = config;
			if (sources[name]) {
				filteredSources[name] = sources[name];
			}
		}
	}

	return { configs: filtered, sources: filteredSources };
}
