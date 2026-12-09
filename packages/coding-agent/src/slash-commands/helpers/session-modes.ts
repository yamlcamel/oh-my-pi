import type { AgentSession } from "../../session/agent-session";
import {} from "../../tools/settings";

/** Slow-mode value: the flex tier, or the Anthropic low-priority window state. */
function describeSlowMode(session: AgentSession): string {
	if (!session.isSlowModeEnabled()) return "off";
	if (session.model?.provider !== "anthropic") return "flex tier";
	return session.getAnthropicSlowModeLabel() ?? "low priority at the Claude session limit";
}

/** Speed-tier selection shown by `/session info`. */
export function sessionModeRows(session: AgentSession): [label: string, value: string][] {
	const fast = session.isUltrafastModeEnabled()
		? "Ultrafast"
		: session.isFastModeEnabled()
			? "Fast (priority)"
			: "off";
	const slow = describeSlowMode(session);
	return [
		["Fast tier", fast],
		["Slow mode", slow],
	];
}
