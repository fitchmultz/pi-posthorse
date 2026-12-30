import { mkdirSync, mkdtempSync, realpathSync, rmSync, type StatOptions } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue } from "../harness.ts";
import {
	forkScope,
	NOTES_TOUCH,
	type ForkBinding,
	type NoteScope,
	type NoteTouchRecord,
} from "../../src/note-scopes.ts";

/** Runs `during` while each completed `fs.promises.stat` also reports its path to `observe`. */
export async function withObservedStats<T>(
	observe: (path: string) => void,
	during: () => Promise<T>,
): Promise<T> {
	const { stat } = fsPromises;
	const observed = mock.method(
		fsPromises,
		"stat",
		async (path: string, options?: Readonly<StatOptions>) => {
			const info = await stat(path, options);
			observe(path);
			return info;
		},
	);
	syncBuiltinESMExports();
	try {
		return await during();
	} finally {
		observed.mock.restore();
		syncBuiltinESMExports();
	}
}

export function temporaryNotes(t: TestContext): { readonly cwd: string; readonly root: string } {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-note-reliability-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const root = join(cwd, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	return { cwd, root };
}

export function forkBindingOf(
	manager: SessionManager,
	root: string,
	source: NoteScope | null = { root, scope: "" },
): ForkBinding {
	const { id, timestamp } = requireValue(manager.getHeader());
	const owner = { id, timestamp };
	return {
		version: 1,
		kind: "fork",
		owner,
		scope: forkScope(owner),
		root,
		source,
		seeds: [],
		absent: [],
	};
}

export function recordNotesReceipt(
	manager: SessionManager,
	scope: NoteScope,
	files: NoteTouchRecord["files"],
): string {
	const call = fauxToolCall("write_files", { files: [] });
	manager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	manager.appendCustomEntry(NOTES_TOUCH, {
		version: 1,
		owner: requireValue(manager.getHeader()),
		scope,
		rootToolCallId: call.id,
		toolCallId: call.id,
		files,
	} satisfies NoteTouchRecord);
	return manager.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: "write_files",
		content: [{ type: "text", text: "Completed note operations" }],
		isError: false,
		timestamp: 0,
	});
}
