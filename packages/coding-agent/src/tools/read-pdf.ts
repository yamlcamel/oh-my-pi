import type { ToolSession } from "../sdk";
import { ToolError } from "./tool-errors";

const PDF_IMAGE_MEMBER_RE = /^(.*\.pdf):(.*)$/i;
const PDF_PAGE_MEMBER_RE = /^(?:p|page[-_]?)(\d+)(?:[-_].*)?\.png$/i;
/** A legacy PDF image-member path interpreted as a page screenshot request. */
export interface PdfImageReadTarget {
	pdfPath: string;
	member: string;
	/** One-indexed page inferred from names such as `p2-img0.png`; defaults to page 1. */
	page: number;
}

/** A page read's physical PDF input, separate from its public read identity. */
export interface PdfPageReadOptions {
	readPath: string;
	absolutePdfPath: string;
	page: number;
	pdfFileSize: number;
	question?: string;
	suffixResolution?: { from: string; to: string };
	signal?: AbortSignal;
}

/** Parse a former PDF image-member path as a Chromium page screenshot request. */
export function splitPdfImageReadPath(readPath: string): PdfImageReadTarget | null {
	const match = PDF_IMAGE_MEMBER_RE.exec(readPath);
	if (!match) return null;
	const member = match[2]!;
	const page = Number(PDF_PAGE_MEMBER_RE.exec(member)?.[1] ?? 1);
	return { pdfPath: match[1]!, member, page: Number.isSafeInteger(page) && page > 0 ? page : 1 };
}

/** A rendered page image on disk. */
export interface PdfPageScreenshot {
	dest: string;
	mimeType: string;
}

/** PDF page images were rendered by the browser capability, which this build does not ship. */
export async function renderPdfPageScreenshot(
	_session: ToolSession,
	_absolutePdfPath: string,
	page: number,
	_signal?: AbortSignal,
): Promise<PdfPageScreenshot> {
	throw new ToolError(`Cannot render PDF page ${page} as an image: this build has no browser. Read the PDF as text.`);
}
