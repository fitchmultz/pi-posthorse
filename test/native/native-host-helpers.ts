import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type ToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { record, requireValue } from "../harness.ts";
import { isRecord } from "../../src/core-contracts.ts";
import {
	hostFixture,
	isolateNativeEnvironment,
	lastToolResult,
	textOf,
	toolTurn,
	type HostFixture,
} from "../host-helpers.ts";
import type { NotesParams } from "../../src/notes.ts";

export const environment: DisposableStack = isolateNativeEnvironment();
// Serial top-level tests can outlive a root test hook. Unwind before the base fixture environment.
process.prependOnceListener("exit", () => environment.dispose());

export const fixture: typeof hostFixture = hostFixture;

export type ExecutionCwdReply = {
	readonly cwd?: string;
	readonly error?: string;
};

/**
 * Runs a test body with an isolated temp root whose cleanup is registered after the body returns,
 * so FIFO `t.after` hooks dispose SDK fixtures and retain evidence before removing the directory.
 */
export async function withTempDir<T>(
	t: TestContext,
	prefix: string,
	run: (root: string) => Promise<T>,
): Promise<T> {
	const dir = mkdtempDisposableSync(join(tmpdir(), prefix));
	try {
		return await run(realpathSync(dir.path));
	} finally {
		t.after(() => dir.remove());
	}
}

export function stubExecutionCwd(
	pi: Pick<ExtensionAPI, "events">,
	resolve: (query: Record<string, unknown>) => ExecutionCwdReply | undefined,
): void {
	pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
		if (!isRecord(value)) {
			return;
		}
		const reply = resolve(value);
		if (reply !== undefined) {
			Reflect.set(value, "result", reply);
		}
	});
}

export function registerPadTool(
	pi: ExtensionAPI,
	text: string = "pad ".repeat(2_000),
	options: { readonly steerProgress?: boolean } = {},
): void {
	pi.registerTool({
		name: "pad",
		label: "pad",
		description: "Small local result",
		parameters: { type: "object", properties: {} },
		async execute() {
			if (options.steerProgress === true) {
				pi.sendMessage(
					{ customType: "progress", content: "progress", display: false },
					{ deliverAs: "steer" },
				);
			}
			return { content: [{ type: "text", text }], details: {} };
		},
	});
}

export function nextCursor(text: string): string | undefined {
	return text.match(
		/\[More results; continue with cursor "([^"]+)" and the same query\/scope\.\]$/,
	)?.[1];
}

export function noteFilePath(output: string): string {
	return requireValue(/^File: ([^\n]+)/u.exec(output)?.[1], "note file path");
}

export function noteDirPath(listing: string): string {
	return requireValue(/^Notes directory: ([^\n]+)/u.exec(listing)?.[1], "notes directory");
}

export function reset(manager: SessionManager, handoff: string): string {
	return manager.appendCompaction(handoff, null, 100, { posthorse: 1 });
}

export async function nativeCall(h: HostFixture, call: ToolCall): Promise<ToolResultMessage> {
	h.faux.setResponses([toolTurn(call), fauxAssistantMessage("Note operation complete.")]);
	await h.session.prompt("Use the requested notes operation.");
	return lastToolResult(h.sessionManager, { toolCallId: call.id });
}

export async function notesCall(h: HostFixture, params: NotesParams): Promise<string> {
	const result = await nativeCall(h, fauxToolCall("notes", params));
	assert.equal(result.isError, false, textOf(result));
	return textOf(result);
}

/**
 * Reads what a session stored on disk. Every note record it wrote names a notes location by
 * root, scope and path, and never holds the binding that owns that location.
 */
export function assertStoredNoteLocations(
	manager: SessionManager,
	notesDirectory?: string,
): { readonly files: number; readonly seeds: number } {
	const own = readFileSync(requireValue(manager.getSessionFile()), "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => record(JSON.parse(line)))
		.filter(
			(entry) =>
				entry["type"] === "custom" &&
				isRecord(entry["data"]) &&
				isRecord(entry["data"]["owner"]) &&
				entry["data"]["owner"]["id"] === manager.getSessionId(),
		);
	const stored = (type: string) =>
		own.filter((entry) => entry["customType"] === type).map((entry) => record(entry["data"]));
	const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
	const files = stored("posthorse-note-touch").flatMap((touch) => list(touch["files"]));
	const bindings = stored("posthorse-notes-scope");
	if (notesDirectory !== undefined) {
		bindings.push(
			record(
				JSON.parse(readFileSync(join(dirname(notesDirectory), "manifest.json"), "utf8")),
			),
		);
	}
	const seeds = [
		...bindings.flatMap((binding) => list(binding["seeds"])),
		...files.flatMap((file) => (file["seed"] === undefined ? [] : [record(file["seed"])])),
	];
	for (const file of files) {
		const { seed: _seed, ...location } = file;
		assert.deepEqual(Object.keys(location).sort(), ["kind", "path", "root", "scope"]);
	}
	for (const seed of seeds) {
		assert.deepEqual(Object.keys(record(seed["source"])).sort(), ["path", "root", "scope"]);
		assert.deepEqual(Object.keys(record(seed["lineage"])).sort(), ["path", "root", "scope"]);
	}
	return { files: files.length, seeds: seeds.length };
}
