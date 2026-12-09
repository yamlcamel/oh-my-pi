/**
 * Screen frames a session emits and session recordings (`recording.ts`) persist.
 *
 * Rows are already normalized and redacted (see `paint-encoder.ts`).
 */
import { type } from "@oh-my-pi/omptype";
import { STREAM_HISTORY_LIMIT, type StreamRow } from "@oh-my-pi/pi-wire";

/** Session screen frames. `hello` opens a recording. */
export type StreamSessionFrame =
	| { t: "hello"; proto: number; sessionId: string; title: string; cols: number; rows: number }
	| { t: "resize"; cols: number; rows: number }
	| { t: "history"; rows: StreamRow[] }
	| { t: "viewport"; rows: StreamRow[] }
	| { t: "patch"; ops: [index: number, row: StreamRow][]; rows: number }
	| { t: "reset" }
	| { t: "paused"; paused: boolean };

/** Screen-content frames: everything a session emits after `hello` except the pause flag. */
export type StreamScreenFrame = Exclude<StreamSessionFrame, { t: "hello" } | { t: "paused" }>;

/** Materialized screen of one session: bounded scrollback plus the live viewport. */
export interface StreamScreen {
	cols: number;
	rows: number;
	history: StreamRow[];
	viewport: StreamRow[];
}

/**
 * Apply one screen frame to a materialized screen, as recording playback does.
 */
export function applyScreenFrame(screen: StreamScreen, frame: StreamScreenFrame): void {
	switch (frame.t) {
		case "resize":
			screen.cols = frame.cols;
			screen.rows = frame.rows;
			fitViewport(screen.viewport, frame.rows);
			break;
		case "history": {
			const overflow = screen.history.length + frame.rows.length - STREAM_HISTORY_LIMIT;
			if (overflow >= screen.history.length) {
				screen.history = frame.rows.slice(-STREAM_HISTORY_LIMIT);
			} else {
				if (overflow > 0) screen.history.splice(0, overflow);
				screen.history.push(...frame.rows);
			}
			break;
		}
		case "viewport":
			screen.viewport = frame.rows.slice();
			break;
		case "patch":
			screen.rows = frame.rows;
			fitViewport(screen.viewport, frame.rows);
			for (const [index, row] of frame.ops) {
				if (index >= 0 && index < frame.rows) screen.viewport[index] = row;
			}
			break;
		case "reset":
			screen.history = [];
			screen.viewport = [];
			break;
	}
}

function fitViewport(viewport: StreamRow[], rows: number): void {
	if (viewport.length > rows) viewport.length = rows;
	while (viewport.length < rows) viewport.push("");
}

/** Non-negative integer terminal dimension. */
const Dimension = type("number.integer >= 0");

const SessionFrame = type({
	t: "'hello'",
	proto: "number.integer",
	sessionId: "string",
	title: "string",
	cols: Dimension,
	rows: Dimension,
})
	.or({ t: "'resize'", cols: Dimension, rows: Dimension })
	.or({ t: "'history' | 'viewport'", rows: "string[]" })
	.or({ t: "'patch'", rows: Dimension, ops: type(["number.integer", "string"]).array() })
	.or({ t: "'reset'" })
	.or({ t: "'paused'", paused: "boolean" });

/** Structural validation of an untrusted session frame (a recording file). */
export function isSessionFrame(value: unknown): value is StreamSessionFrame {
	return SessionFrame.allows(value);
}

/** Non-negative integer terminal dimension. */
export function isDimension(value: unknown): value is number {
	return Dimension.allows(value);
}
