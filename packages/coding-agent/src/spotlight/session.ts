import { logger } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import type { Settings } from "../config/settings";
import type { CustomEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import intentField from "../prompts/spotlight/intent-field.md" with { type: "text" };
import intentGuidance from "../prompts/spotlight/intent-guidance.md" with { type: "text" };
import { cfgSpotlightExperimentEnabled, cfgSpotlightExperimentHoldout, cfgSpotlightExperimentTools } from "./settings";
import { newShapeState, type ShapeState } from "./shape";
import { ArtifactShapeSink, readArtifactText } from "./sink";
import { ALL_TOOLS, SPOTLIGHT_ENTRY, type SpotlightEntryType, type SpotlightSession } from "./types";

/**
 * Schema description of the tool-call intent field `i` in experiment sessions; the UI shows its brief label.
 * `PI_INTENT_DESC` still overrides it.
 */
export const SPOTLIGHT_INTENT_DESCRIPTION: string = intentField.trim();

/**
 * System-prompt guidance for `i` in experiment sessions (see {@link SPOTLIGHT_INTENT_DESCRIPTION});
 * `PI_INTENT_PROMPT` still overrides it.
 */
export const SPOTLIGHT_INTENT_GUIDANCE: string = intentGuidance.trim();

/** The journal fields of a `spotlight:session` entry: what the session shapes with, and the coin shares in effect. */
export interface SpotlightSessionEntry extends SpotlightShares {
	/** The tools whose results the session shapes and journals (`spotlight.experiment.tools`; `*`: every tool). */
	tools: string[];
	piVersion: string;
}

/** The coin the experiment draws per result, as a share in [0, 1]. */
export interface SpotlightShares {
	/** Would-be cuts held out (`spotlight.experiment.holdout`). */
	holdout: number;
}

/** How an experiment draws its coin and which tools it shapes. */
export interface SpotlightExperimentOptions extends Partial<SpotlightShares> {
	/** Tool names whose results are shaped (`*`: every tool); default every tool. */
	tools?: readonly string[];
}

/**
 * The experiment's state for one session: the holdout share, and the per-session shaping state (lines already shown,
 * cuts made) shaping reads and updates.
 */
export class SpotlightExperiment implements SpotlightSession {
	readonly sink: ArtifactShapeSink;
	shapeState: ShapeState = newShapeState();
	readonly shares: SpotlightShares;
	/** The configured tool list, as journaled. */
	readonly tools: readonly string[];
	/** The tools shaped, or null for every tool. */
	readonly #toolSet: ReadonlySet<string> | null;
	/** Calls whose result was already shaped (or kept) and journaled, so no wrapper does it twice. */
	#shapedCalls = new Set<string>();
	readonly #sessionManager: SessionManager;
	readonly #random: () => number;

	constructor(
		sessionManager: SessionManager,
		options: SpotlightExperimentOptions = {},
		random: () => number = Math.random,
	) {
		this.shares = { holdout: Math.min(1, Math.max(0, options.holdout ?? 0)) };
		this.tools = (options.tools ?? [ALL_TOOLS]).flatMap(name =>
			typeof name === "string" && name.trim() ? [name.trim()] : [],
		);
		this.#toolSet = this.tools.includes(ALL_TOOLS) ? null : new Set(this.tools);
		this.#sessionManager = sessionManager;
		this.#random = random;
		this.sink = new ArtifactShapeSink(sessionManager);
	}

	/** Whether the session shapes and journals the results of `tool` (`spotlight.experiment.tools`). */
	shapesTool(tool: string): boolean {
		return this.#toolSet === null || this.#toolSet.has(tool);
	}

	/**
	 * Marks call `toolCallId` as shaped; false when it already was (a tool delegating to another under the same call
	 * id, a tool that shaped its own result before its wrapper returned).
	 */
	claimCall(toolCallId: string): boolean {
		if (this.#shapedCalls.has(toolCallId)) return false;
		this.#shapedCalls.add(toolCallId);
		return true;
	}

	/**
	 * The holdout coin of one result the arm is about to shape, drawn before shaping so the groups are alike: lands with
	 * probability {@link SpotlightShares.holdout}.
	 */
	drawHoldout(): boolean {
		const { holdout } = this.shares;
		return holdout > 0 && this.#random() < holdout;
	}

	log(type: SpotlightEntryType, data: Record<string, unknown>): void {
		try {
			this.#sessionManager.appendCustomEntry(type, data);
		} catch (error) {
			logger.warn("spotlight: journal entry failed", { type, error: String(error) });
		}
	}

	/** The `spotlight:session` entry this session writes. */
	sessionEntry(): SpotlightSessionEntry {
		return { ...this.shares, tools: [...this.tools], piVersion: VERSION };
	}

	/** Text of a session artifact (a tool's full output), or null when it is gone or unreadable. */
	readArtifact(id: string): Promise<string | null> {
		return readArtifactText(this.#sessionManager, id);
	}

	/**
	 * The agent session moved to another session file (new, resume, fork): its journal gets the live
	 * `spotlight:session` entry unless its last one already matches, and shaping starts over.
	 */
	onSessionChange(): void {
		this.shapeState = newShapeState();
		this.#shapedCalls = new Set();
		const last = lastSessionEntry(this.#sessionManager.getEntries());
		if (last?.holdout === this.shares.holdout && last.tools?.join(",") === this.tools.join(",")) return;
		this.log(SPOTLIGHT_ENTRY.session, { ...this.sessionEntry() });
	}
}

/** Starts the experiment for a session when `spotlight.experiment.enabled`: journals the `spotlight:session` entry. */
export function startSpotlightExperiment(
	settings: Settings,
	sessionManager: SessionManager,
): SpotlightExperiment | undefined {
	if (!cfgSpotlightExperimentEnabled.get(settings)) return undefined;
	const experiment = new SpotlightExperiment(sessionManager, {
		holdout: cfgSpotlightExperimentHoldout.get(settings),
		tools: cfgSpotlightExperimentTools.get(settings),
	});
	experiment.log(SPOTLIGHT_ENTRY.session, { ...experiment.sessionEntry() });
	return experiment;
}

/** The session's last journaled `spotlight:session` entry, as far as it is well-formed. */
function lastSessionEntry(entries: readonly { type: string }[]): Partial<SpotlightSessionEntry> | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "custom" || (entry as CustomEntry).customType !== SPOTLIGHT_ENTRY.session) continue;
		const data = (entry as CustomEntry<Partial<SpotlightSessionEntry>>).data;
		return { ...data, tools: Array.isArray(data?.tools) ? data.tools : undefined };
	}
	return undefined;
}
