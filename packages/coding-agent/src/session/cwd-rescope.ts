import type { Settings } from "../config/settings";
import { clearClaudePluginRootsCache } from "../discovery/helpers";
import { discoverTitleSystemPromptFile, resolvePromptInput } from "../system-prompt";
import type { AgentSession } from "./agent-session";

/** How {@link rescopeSessionToCwd} was reached. */
export interface CwdRescopeOptions {
	/** The session returns to a directory after a failed move. */
	readonly restore?: boolean;
}

/**
 * Re-scope everything `session` derived from its working directory after the process moved to
 * `cwd` (`/move`, resuming a session from another project); the session manager's cwd MUST
 * already be `cwd`. Covers project settings, plugin roots, the title prompt, task
 * agents, extensions, custom tools and owned MCP servers, then skills and slash commands, whose
 * refresh rebuilds the system prompt last so it reflects every refreshed source.
 *
 * `settings` is the store to re-scope; hosts without an initialized one pass `undefined`.
 *
 * Returns a warning for the user, if any, once the session committed to `cwd`.
 */
export async function rescopeSessionToCwd(
	session: AgentSession,
	settings: Settings | undefined,
	cwd: string,
	_options?: CwdRescopeOptions,
): Promise<string | undefined> {
	if (settings) await settings.reloadForCwd(cwd);
	clearClaudePluginRootsCache();
	session.setTitleSystemPrompt(await resolvePromptInput(discoverTitleSystemPromptFile(cwd), "title system prompt"));
	await session.refreshProjectScope();
	await session.refreshSkillsAndCommands();
	return undefined;
}
