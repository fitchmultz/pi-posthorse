import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { NOTES_ARCHIVE_RESOLVE_EVENT, type NotesArchiveProvider } from "../../src/contract.ts";
import { isCallable, record, requireValue } from "../harness.ts";
import { textOf, toolTurn, type HostFixture } from "../host-helpers.ts";
import { fixture, toolResult } from "./official-host-helpers.ts";

async function notes(h: HostFixture, params: Parameters<typeof fauxToolCall>[1]) {
	h.faux.setResponses([toolTurn(fauxToolCall("notes", params)), fauxAssistantMessage("Done.")]);
	await h.session.prompt("Check the notes.");
	return toolResult(h, "notes");
}

const scope = "vault:test/device";
const scheme = "vault:";
const path = 'project/remote "note".md';
const remote = `project/remote "note".md [remote/archive; device=device project=project; read ${JSON.stringify({ scope, path })}]  checkpoint remote`;
const query = "checkpoint";

function register(value: unknown, provider: NotesArchiveProvider) {
	const request = record(value);
	assert.ok(isCallable(request["register"]));
	request["register"](provider);
}

await test("native notes without an archive keep their exact local results", async (t) => {
	const h = await fixture(t);
	await notes(h, { op: "write", path: "seed.md", content: "checkpoint local" });
	const baseline = await notes(h, { op: "search", query });
	const local = await notes(h, { op: "search", scope: "local", query });
	assert.equal(textOf(baseline), "seed.md:1: checkpoint local");
	assert.deepEqual(local.content, baseline.content);
	assert.equal(local.isError, false);
	for (const params of [{ op: "list" }, { op: "read", path: "seed.md" }] as const) {
		const unscoped = await notes(h, params);
		const scoped = await notes(h, { ...params, scope: "local" });
		assert.equal(scoped.isError, false);
		assert.deepEqual(scoped.content, unscoped.content);
	}
});

await test("native notes discover a provider, deduplicate by canonical path, and route archive scopes", async (t) => {
	const calls: Parameters<NotesArchiveProvider["search"]>[0][] = [];
	let discoveries = 0;
	let alias = "";
	let notice = false;
	const provider: NotesArchiveProvider = {
		scheme,
		async search(params) {
			calls.push(params);
			return {
				...(notice ? { notice: "Archive snapshot is stale" } : {}),
				hits: [
					...(params.scope === undefined && params.limit > 1
						? [{ scope, path: "duplicate.md", snippet: "duplicated", localPath: alias }]
						: []),
					{
						scope,
						path,
						project: "project",
						device: "device",
						snippet: "checkpoint remote",
					},
				],
			};
		},
		async read(params) {
			assert.equal(params.scope, scope);
			assert.equal(params.path, path);
			assert.ok(params.signal instanceof AbortSignal);
			const offset = params.offset ?? 0;
			const body = "checkpoint";
			const end = Math.min(offset + requireValue(params.limit), body.length);
			return {
				scope,
				path,
				header: "Remote note",
				content: body.slice(offset, end),
				totalChars: body.length,
				...(end < body.length ? { nextOffset: end } : {}),
			};
		},
		async list(params) {
			assert.equal(params.scope, scope);
			assert.equal(params.path, "project");
			assert.equal(params.offset, 2);
			return { text: path };
		},
	};
	const h = await fixture(t, {
		afterExtension: (pi) => {
			pi.events.on(NOTES_ARCHIVE_RESOLVE_EVENT, (value) => {
				discoveries++;
				register(value, provider);
			});
		},
	});
	const directory = join(h.cwd, ".pi", "notes");
	mkdirSync(directory, { recursive: true });
	const local = join(directory, "seed.md");
	writeFileSync(local, "checkpoint local");
	alias = join(h.cwd, "alias.md");
	symlinkSync(local, alias);

	assert.equal(
		textOf(await notes(h, { op: "search", query, scope: "local" })),
		"seed.md:1: checkpoint local",
	);
	assert.equal(discoveries, 0);
	assert.equal(
		textOf(await notes(h, { op: "search", query })),
		`seed.md:1: checkpoint local\n${remote}`,
	);
	assert.equal(discoveries, 1);
	assert.deepEqual(
		calls.map(({ localRoot, scope: selector, limit, signal }) => ({
			localRoot,
			selector,
			limit,
			abortable: signal instanceof AbortSignal,
		})),
		[{ localRoot: realpathSync(directory), selector: undefined, limit: 20, abortable: true }],
	);
	assert.equal(textOf(await notes(h, { op: "search", query, scope })), remote);
	assert.equal(calls.at(-1)?.scope, scope);
	const first = textOf(await notes(h, { op: "search", query, limit: 1 }));
	assert.match(first, /^seed\.md:1: checkpoint local\n\[chars/u);
	const offset = Number(requireValue(/continue with offset (\d+)/u.exec(first)?.[1]));
	assert.equal(
		textOf(await notes(h, { op: "search", query, limit: 1, offset })).trimStart(),
		remote,
	);
	notice = true;
	const withNotice = textOf(await notes(h, { op: "search", query, limit: 1 }));
	assert.match(
		withNotice,
		/^seed\.md:1: checkpoint local\n\[Remote archive: Archive snapshot is stale\]\n\[chars /u,
	);
	assert.equal(
		textOf(await notes(h, { op: "read", scope, path, limit: 5 })),
		"Remote note\ncheck\n[chars 0-5 of 10; continue with offset 5]",
	);
	assert.equal(
		textOf(await notes(h, { op: "read", scope, path, offset: 5 })),
		"Remote note\npoint",
	);
	assert.equal(textOf(await notes(h, { op: "list", scope, path: "project", offset: 2 })), path);
	for (const op of ["write", "append"]) {
		const result = await notes(h, { op, scope, path: "seed.md", content: "bad" });
		assert.equal(result.isError, true);
		assert.equal(textOf(result), "Remote archive notes are read-only.");
	}
	assert.equal(
		textOf(await notes(h, { op: "search", scope: "local", query })),
		"seed.md:1: checkpoint local",
	);
});

await test(
	"native archive errors and an ignored deadline preserve local search",
	{ timeout: 8_000 },
	async (t) => {
		let signal: AbortSignal | undefined;
		let hang = false;
		const provider: NotesArchiveProvider = {
			scheme,
			async search(params) {
				if (!hang) {
					throw new Error("offline\nadditional detail");
				}
				signal = params.signal;
				return new Promise(() => {});
			},
			async read() {
				return null;
			},
		};
		const h = await fixture(t, {
			extension: (pi) => {
				pi.events.on(NOTES_ARCHIVE_RESOLVE_EVENT, (value) => {
					register(value, provider);
				});
			},
		});
		await notes(h, { op: "write", path: "seed.md", content: "checkpoint local" });
		const unsupported = await notes(h, { op: "list", scope });
		assert.equal(unsupported.isError, true);
		assert.equal(textOf(unsupported), "Remote notes archive does not support listing.");
		const scopedFailure = await notes(h, { op: "search", scope, query });
		assert.equal(scopedFailure.isError, true);
		assert.equal(
			textOf(scopedFailure),
			"[Remote archive search unavailable: offline additional detail]",
		);
		const failed = await notes(h, { op: "search", query });
		assert.equal(failed.isError, false);
		assert.equal(
			textOf(failed),
			"seed.md:1: checkpoint local\n[Remote archive search unavailable: offline additional detail]",
		);
		hang = true;
		const start = performance.now();
		const timedOut = await notes(h, { op: "search", query });
		assert.ok(performance.now() - start >= 2_400);
		assert.equal(timedOut.isError, false);
		assert.equal(signal?.aborted, true);
		assert.equal(
			textOf(timedOut),
			"seed.md:1: checkpoint local\n[Remote archive search unavailable: timed out]",
		);
	},
);

await test(
	"a full native local page cancels its pending archive query without waiting for the deadline",
	{ timeout: 8_000 },
	async (t) => {
		let signal: AbortSignal | undefined;
		const provider: NotesArchiveProvider = {
			scheme,
			async search(params) {
				signal = params.signal;
				return new Promise(() => {});
			},
			async read() {
				return null;
			},
		};
		const h = await fixture(t, {
			extension: (pi) => {
				pi.events.on(NOTES_ARCHIVE_RESOLVE_EVENT, (value) => {
					register(value, provider);
				});
			},
		});
		await notes(h, {
			op: "write",
			path: "seed.md",
			content: "checkpoint first\ncheckpoint second",
		});
		const result = await notes(h, { op: "search", query, limit: 1 });
		assert.equal(result.isError, false);
		assert.match(textOf(result), /seed\.md:1: checkpoint first\n\[chars /u);
		assert.doesNotMatch(textOf(result), /Remote archive/u);
		assert.ok(signal?.reason instanceof DOMException);
		assert.equal(signal.reason.name, "AbortError");
	},
);
