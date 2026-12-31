import type { EntryLike } from "../../src/core-contracts.ts";
import type { sessionNoteTouches } from "../../src/note-evidence.ts";
import { NOTES_TOUCH, type NoteTouchRecord } from "../../src/note-scopes.ts";
import { project } from "./recovery-working-set-fixture.ts";

export const scope = { root: "/workspace/.pi/notes", scope: "" };
export const owner = { id: "child", timestamp: "2026-11-12T00:00:00Z" };
export function record(
	id: string,
	toolCallId: string,
	files: NoteTouchRecord["files"],
	rootToolCallId = "batch",
): EntryLike {
	return {
		type: "custom",
		id,
		customType: NOTES_TOUCH,
		data: { version: 1, owner, scope, rootToolCallId, toolCallId, files },
	};
}
export function evidence(entries: readonly EntryLike[]): Parameters<typeof sessionNoteTouches>[0] {
	return {
		branch: entries,
		allEntries: entries,
		projected: project(entries),
		retained: new Set<string>(),
	};
}
