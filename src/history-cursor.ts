import { presentText, unknownArray } from "./core-contracts.ts";
import { shortKey } from "./message-text.ts";
import { pathComparisonKey } from "./paths.ts";

/** Where a search page stopped: the anchor entry, its rank, its offset, and the search it belongs to. */
export type HistoryCursor = readonly [id: string, priority: 0 | 1, offset: number, key: string];
/** Upper bound shared by emitted cursors, decodeCursor, and the history tool schema. */
export const MAX_HISTORY_CURSOR_LENGTH = 2_048;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;

export function historySearchKey(query: string, projectDir: string | undefined): string {
	const scope = projectDir === undefined ? [false] : [true, pathComparisonKey(projectDir)];
	return shortKey(JSON.stringify([query, ...scope]));
}

function encodeCursor(cursor: HistoryCursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}
export function cursorFor(
	key: string,
	hit: { readonly id: string; readonly priority: 0 | 1 },
	offset: number,
): string {
	return encodeCursor([hit.id, hit.priority, offset, key]);
}
function cursorOffset(value: unknown, storedKey: unknown, key: string): number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < 0 ||
		storedKey !== key
	) {
		throw new Error("Invalid cursor offset or scope.");
	}
	return value;
}
/** A cursor is anonymous unless it decodes to the same query and scope that produced it. */
export function decodeCursor(encoded: string | undefined, key: string): HistoryCursor | undefined {
	const cursor = presentText(encoded);
	if (cursor === undefined) {
		return undefined;
	}
	if (cursor.length > MAX_HISTORY_CURSOR_LENGTH || !BASE64URL.test(cursor)) {
		throw new Error("Invalid cursor encoding.");
	}
	const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
	const parts = unknownArray(value);
	if (parts === undefined || parts.length !== 4) {
		throw new Error("Invalid cursor tuple.");
	}
	const [id, priority, offset, storedKey] = parts;
	if (typeof id !== "string" || id === "" || (priority !== 0 && priority !== 1)) {
		throw new Error("Invalid cursor anchor.");
	}
	const decoded: HistoryCursor = [id, priority, cursorOffset(offset, storedKey, key), key];
	if (encodeCursor(decoded) !== cursor) {
		throw new Error("Invalid cursor encoding.");
	}
	return decoded;
}
