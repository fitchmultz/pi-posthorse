import { isAbsolute } from "node:path";
import { Type, type Static } from "typebox";
import { presentText, requireValue, type Immutable } from "./core-contracts.ts";
import { noteRelative } from "./note-scopes.ts";

export function requireNotePath({ path, op }: NotesParams): string {
	const content = op === "write" || op === "append" ? ',"content":"..."' : "";
	return requireValue(
		path,
		"path",
		op,
		`notes ${op} requires "path" relative to the notes directory (for example: {"op":"${op}","path":"task.md"${content}})`,
	);
}
export function normalizeNoteScope(params: NotesParams): NotesParams {
	const { scope, ...unscoped } = params;
	const localQuery = scope === "local" && params.op !== "write" && params.op !== "append";
	return localQuery || presentText(scope) === undefined ? unscoped : params;
}
export function mutationInput(
	params: NotesParams,
	op: "append" | "write",
): { readonly path: string; readonly content: string } {
	if (params.scope !== undefined) {
		throw new Error(
			"scope is only valid for read/list/search; writes use this session’s notes scope.",
		);
	}
	const path = requireNotePath(params);
	if (isAbsolute(path)) {
		throw new Error(
			`notes ${op} cannot use absolute path ${JSON.stringify(path)}; use a relative path such as "task.md" (only read accepts absolute note paths).`,
		);
	}
	const content = op === "append" ? requireValue(params.content, "content", op) : params.content;
	if (content === undefined) {
		throw new Error('"content" is required for op "write" (use "" to clear a note).');
	}
	// These path errors do not depend on an initialized notes scope.
	noteRelative(path);
	return { path, content };
}
export const notesParameters = Type.Object(
	{
		op: Type.Enum(["list", "read", "write", "append", "search"], {
			type: "string",
			description: "Operation to perform",
		}),
		path: Type.Optional(
			Type.String({
				description:
					"Write and append require a relative path (e.g. task.md). Read requires a path. With scope, use a relative path. Without scope, read also accepts an absolute path inside this session's notes directory. Optional folder for list; unused for search.",
			}),
		),
		scope: Type.Optional(
			Type.String({
				description:
					'Scope selector from list/search. Use "local" for local list, read, or search. Omit for current notes and default discovery.',
			}),
		),
		content: Type.Optional(
			Type.String({ description: "Full file content (write) or text to add (append)" }),
		),
		idempotencyKey: Type.Optional(
			Type.String({
				description:
					"Write or append: reuse a key only to retry the exact same path, operation, and content.",
				minLength: 1,
			}),
		),
		query: Type.Optional(Type.String({ description: "Substring to find in notes (search)" })),
		limit: Type.Optional(
			Type.Integer({
				description:
					"Maximum rows for list (default 100) or search (default 20), both capped at 100, or body characters for read. Context budget may return fewer.",
				minimum: 1,
			}),
		),
		offset: Type.Optional(
			Type.Integer({
				description: "Character offset for list/read/search (default 0)",
				minimum: 0,
			}),
		),
	},
	{ additionalProperties: false },
);
export type NotesParams = Immutable<Static<typeof notesParameters>>;
