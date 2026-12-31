import { hash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, realpathSync, type StatOptions } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fixtureTempRoot, requireValue } from "../harness.ts";
import { run, setup } from "../posthorse-helpers.ts";
import {
	forkScope,
	NOTES_TOUCH,
	type ForkBinding,
	type NoteScope,
	type NoteTouchRecord,
} from "../../src/note-scopes.ts";
import { SessionNotes } from "../../src/note-store.ts";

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

export function notesTempDirectory(t: TestContext): string {
	const directory = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-notes-"));
	t.after(() => directory.remove());
	return realpathSync(directory.path);
}

export function temporaryNotes(t: TestContext): { readonly cwd: string; readonly root: string } {
	const cwd = notesTempDirectory(t);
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

type NotesFixture = Awaited<ReturnType<typeof setup>>;

export async function noteRunner(
	cwd: string,
	sessionManager = SessionManager.inMemory(cwd),
): Promise<{
	readonly notes: (
		params: Readonly<Record<string, unknown>>,
		signal?: AbortSignal,
	) => ReturnType<typeof run>;
	readonly handlers: NotesFixture["handlers"];
	readonly ctx: NotesFixture["context"];
}> {
	const { context, tools, handlers } = await setup();
	const ctx = { ...context, cwd, sessionManager };
	return {
		notes: (params, signal) => run(tools, "notes", params, ctx, signal),
		handlers,
		ctx,
	};
}

export function observeNotesFs(t: TestContext, restore: () => void): void {
	syncBuiltinESMExports();
	t.after(() => {
		restore();
		syncBuiltinESMExports();
	});
}

export function appendRequest(
	path = "task.md",
	idempotencyKey = "retry",
): Readonly<{ op: "append"; path: string; content: string; idempotencyKey: string }> {
	return { op: "append", path, content: "added", idempotencyKey };
}

export function receiptName(key: string): string {
	return `.posthorse-append-receipt-${hash("sha256", key)}.json`;
}

export function privateSession(
	root: string,
	manager: SessionManager,
	parent?: string,
): SessionNotes {
	return new SessionNotes(
		{
			appendEntry(type, data) {
				manager.appendCustomEntry(type, data);
			},
		},
		forkBindingOf(manager, root),
		manager,
		{ entries: [], bindings: [], file: parent, missing: [] },
		{ entries: [], bindings: [] },
	);
}
