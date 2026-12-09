/**
 * Screen-row types shared by session recordings (`/record`, `omp play`).
 *
 * Rows are terminal lines carrying only SGR and OSC 8 escapes; the encoder
 * strips every other sequence, truncates to the pane width, and redacts
 * secrets before a row leaves the session process.
 */

/** History rows retained per screen; older rows fall off the top. */
export const STREAM_HISTORY_LIMIT = 2000;

/** One terminal row: ANSI text limited to SGR + OSC 8, width-truncated. */
export type StreamRow = string;

/** Provider id under which `/login` stores the stencil.so credential; `STENCIL_API_KEY` overrides it. */
export const STREAM_AUTH_PROVIDER = "stencil";
export const STREAM_AUTH_ENV = "STENCIL_API_KEY";
