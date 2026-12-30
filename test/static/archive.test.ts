import assert from "node:assert/strict";
import { hash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { MAX_PAGE_CHARS, type EntryLike } from "../../src/core-contracts.ts";
import { registerHistory } from "../../src/history.ts";
import { PageReservations } from "../../src/paging.ts";
import { encodedCwd } from "../../src/session-project-scope.ts";
import { retainFile } from "../fixture-files.ts";
import { executeFixtureTool, loadFixture, requireValue } from "../harness.ts";

async function historyAt(
	dir: string,
	branch: readonly EntryLike[] | SessionManager = [],
	sdk?: unknown,
) {
	const { extension } = await loadFixture((pi) => {
		registerHistory(
			pi,
			() => ({
				getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
				getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
				getSystemPrompt: () => "Synthetic archive test",
			}),
			new PageReservations(() => 0),
			sdk,
		);
	});
	const context = {
		cwd: dir,
		sessionManager:
			branch instanceof SessionManager
				? branch
				: {
						getHeader: () => null,
						getSessionDir: () => dir,
						getCustomSessionDir: () => dir,
						getAgentDir: () => join(dir, "agent"),
						getSessionFile: () => join(dir, "synthetic.jsonl"),
						getBranch: () => branch,
						getLeafId: () => branch.at(-1)?.id ?? null,
						getEntry: (id: string) => branch.find((entry) => entry.id === id),
						buildSessionProjection: () => ({ entries: [] }),
					},
	};
	return async (
		params: Readonly<Record<string, unknown>>,
		signal = new AbortController().signal,
	) =>
		executeFixtureTool(extension, "history", params, context, {
			id: "archive-test",
			signal,
		});
}
function text(result: {
	readonly content: readonly { readonly type: string; readonly text?: string }[];
}): string {
	return result.content.map((part) => part.text ?? "").join("\n");
}
function header(dir: string): string {
	return (
		JSON.stringify({
			type: "session",
			version: 3,
			id: "synthetic",
			timestamp: "2026-10-24T00:00:00Z",
			cwd: dir,
		}) + "\n"
	);
}
function message(id: string, content: unknown, parentId: string | null = null): string {
	return JSON.stringify({ type: "message", id, parentId, message: { role: "user", content } });
}

await test("archived image blobs load only on read, including replacements and missing attachments", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-blob-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "synthetic.jsonl");
	const bytes = Buffer.alloc(40_000, 17);
	const blobRef = hash("sha256", bytes, "hex") + ".png";
	const blob = { type: "image", mimeType: "image/png", blobRef };
	const inline = { type: "image", mimeType: "image/png", data: "AA==" };
	const missing = { ...blob, blobRef: "0".repeat(64) + ".png" };
	mkdirSync(join(dir, "blobs"));
	writeFileSync(join(dir, "blobs", blobRef), bytes);
	writeFileSync(
		file,
		header(dir) +
			[
				message("user", [blob]),
				JSON.stringify({
					type: "message",
					id: "tool",
					parentId: "user",
					message: { role: "toolResult", content: [inline, blob, missing] },
				}),
				JSON.stringify({
					type: "context_edit",
					id: "edit",
					parentId: "tool",
					targetId: "user",
					replacement: { content: [blob] },
				}),
			].join("\n") +
			"\n",
	);
	const readJournalImageBlob = t.mock.fn(
		(
			sessionFile: string,
			ref: string,
			options: { agentDir: string; customSessionDir: string },
		) => {
			assert.equal(sessionFile, file);
			assert.deepEqual(options, { agentDir: join(dir, "agent"), customSessionDir: dir });
			return readFileSync(join(options.customSessionDir, "blobs", ref), "base64");
		},
	);
	const history = await historyAt(dir, [], { readJournalImageBlob });
	const search = text(await history({ op: "search", query: "image/png", all: true }));
	assert.equal(readJournalImageBlob.mock.callCount(), 0);
	const image = { ...inline, data: bytes.toString("base64") };
	for (const entry of ["user", "tool", "edit"]) {
		const id = requireValue(
			search.match(new RegExp(`\\[(${entry}@[^\\]]+)\\]`, "u"))?.[1],
			search,
		);
		const page = await history({ op: "read", id });
		assert.deepEqual(page.content.slice(1), entry === "tool" ? [inline, image] : [image]);
		if (entry === "tool") {
			assert.match(text(page), /attachment 3 unavailable/iu);
		}
		const unsupported = await historyAt(dir, [], {});
		assert.match(text(await unsupported({ op: "read", id })), /attachment \d+ unavailable/iu);
	}
	assert.equal(readJournalImageBlob.mock.callCount(), 4);
});

await test("non-persisting history reads archived image blobs without an empty custom session directory", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-memory-blob-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const manager = SessionManager.inMemory(dir);
	assert.equal(manager.getSessionDir(), "");
	// Exercise the read-only manager surface that only exposes getSessionDir.
	Object.defineProperties(manager, {
		getCustomSessionDir: { value: undefined },
		getAgentDir: { value: () => dir },
	});
	const sessions = join(dir, "sessions");
	const archive = join(sessions, encodedCwd(dir));
	const bytes = Buffer.alloc(40_000, 23);
	const blobRef = `${hash("sha256", bytes, "hex")}.png`;
	mkdirSync(archive, { recursive: true });
	mkdirSync(join(sessions, "blobs"));
	writeFileSync(join(sessions, "blobs", blobRef), bytes);
	const file = join(archive, "peer.jsonl");
	writeFileSync(
		file,
		header(dir) + message("shot", [{ type: "image", mimeType: "image/png", blobRef }]) + "\n",
	);
	const readJournalImageBlob = t.mock.fn(
		(_file: string, ref: string, options: { agentDir: string; customSessionDir?: string }) =>
			readFileSync(join(options.agentDir, "sessions", "blobs", ref), "base64"),
	);
	const history = await historyAt(dir, manager, { readJournalImageBlob });
	const found = text(await history({ op: "search", query: "image/png", all: true }));
	const id = requireValue(found.match(/\[(shot@[^\]]+)\]/u)?.[1], found);
	const page = await history({ op: "read", id });
	assert.deepEqual(page.content.slice(1), [
		{ type: "image", mimeType: "image/png", data: bytes.toString("base64") },
	]);
	assert.deepEqual(
		readJournalImageBlob.mock.calls.map((call) => call.arguments),
		[[file, blobRef, { agentDir: dir, customSessionDir: undefined }]],
	);
});

await test("history searches and reads structured system messages in memory and on disk", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-system-archive-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const model = "<model>\nYou are powered by the model Blackbird.\n</model>";
	const workspace = "<workspace>Session working directory patch</workspace>";
	const system = {
		type: "message",
		id: "system-patch",
		parentId: null,
		message: { role: "system", content: "", sections: { model, workspace, removed: null } },
	};
	const live = await historyAt(dir, [system]);
	const assertHistory = async (history: Awaited<ReturnType<typeof historyAt>>, all: boolean) => {
		const found = text(await history({ op: "search", query: "<model>", all }));
		const id = requireValue(found.match(/\[(system-patch(?:@[^\]]+)?)\] \[system\]/u)?.[1]);
		assert.ok(found.includes(model));
		assert.ok(
			text(await history({ op: "search", query: "directory patch", all })).includes(id),
		);
		const read = text(await history({ op: "read", id }));
		assert.ok(read.includes(`[system] ${model}\n\n${workspace}`));
		assert.doesNotMatch(read, /removed|null/u);
	};
	await assertHistory(live, false);
	writeFileSync(join(dir, "synthetic.jsonl"), header(dir) + JSON.stringify(system) + "\n");
	await assertHistory(await historyAt(dir), true);
});

await test("history distinguishes parent tasks from inherited chat on each journal branch", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-task-history-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const manager = SessionManager.inMemory(dir);
	const input = (content: string) =>
		manager.appendMessage({ role: "user", content, timestamp: 0 });
	const patch = (sections: Record<string, string | null>) =>
		manager.appendMessage({ role: "system", content: "", sections, timestamp: 0 });
	const owner = input("marker inherited");
	patch({ delegation_role: "Parent assignment" });
	const task = input("marker initial");
	patch({ cwd: "changed" });
	const continued = input(`${"x".repeat(40_100)}marker continued`);
	const edit = manager.appendContextEdit(task, { content: "marker edited" });
	patch({ delegation_role: null });
	const resumed = input("marker resumed");
	const projected = await historyAt(dir, manager);
	const invisible = text(await projected({ op: "search", query: "marker" }));
	assert.match(invisible, /\[parent task\] marker initial/u);
	assert.doesNotMatch(invisible, /marker (?:edited|continued|resumed|inherited)/u);
	const live = await historyAt(dir, manager.getBranch());
	manager.branch(task);
	// Custom records put ancestry after their payload. Both must carry the branch role.
	manager.appendCustomEntry("state", { id: "nested", parentId: null });
	manager.appendCustomMessageEntry("status", "x".repeat(1_200_000), true);
	const sibling = input("marker sibling");
	const file = join(dir, "synthetic.jsonl");
	writeFileSync(
		file,
		header(dir) +
			manager
				.getEntries()
				.map((entry) => JSON.stringify(entry))
				.join("\n"),
	);
	const archive = await historyAt(dir);
	for (const [history, all] of [
		[live, false],
		[archive, true],
	] as const) {
		const search = async (query: string) => text(await history({ op: "search", query, all }));
		const hits = await search("marker");
		const byLabel = await search("[parent task]");
		const unfiltered = await search("]");
		const id = (entry: string) =>
			requireValue(hits.match(new RegExp(`\\[(${entry}(?:@[^\\]]+)?)\\]`, "u"))?.[1]);
		for (const entry of [task, continued, ...(all ? [sibling] : [])]) {
			const ref = id(entry);
			assert.ok(hits.includes(`[${ref}] [parent task]`), hits);
			assert.ok(byLabel.includes(`[${ref}]`));
			assert.ok(unfiltered.includes(`[${ref}] [parent task]`));
			assert.match(text(await history({ op: "read", id: ref })), /\] \[parent task\] /u);
		}
		for (const entry of [owner, resumed]) {
			assert.ok(hits.includes(`[${id(entry)}] [user] marker`), hits);
		}
		assert.ok(hits.includes(`[${id(edit)}] [context_edit] marker edited`), hits);
		const page = text(await history({ op: "read", id: id(continued), offset: 40_000 }));
		assert.match(page, /\[parent task\]/u);
		assert.ok(page.endsWith(`${"x".repeat(100 + "[parent task] ".length)}marker continued`));
	}
});

await test("history labels expanded skills at a user edit ID but not edits to coordination data", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-skill-edit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const manager = SessionManager.inMemory(dir);
	const user = manager.appendMessage({ role: "user", content: "Original", timestamp: 0 });
	const custom = manager.appendCustomMessageEntry("status", "Original", true);
	const content =
		'<skill name="chart" location="chart.md">\nDraw columns.\n</skill>\n\nUse violet.';
	const updated = manager.appendContextEdit(user, { content });
	const example = manager.appendContextEdit(custom, { content });
	const lines = manager.getEntries().map((entry) => JSON.stringify(entry));
	writeFileSync(join(dir, "synthetic.jsonl"), header(dir) + lines.join("\n"));
	for (const all of [false, true]) {
		const history = await historyAt(dir, all ? [] : manager.getBranch());
		const hits = text(await history({ op: "search", query: "violet", all }));
		const line = (id: string) =>
			requireValue(hits.split("\n").find((row) => row.includes(`[${id}`)));
		assert.match(line(updated), /\[match in skill arguments\]/u);
		assert.doesNotMatch(line(example), /skill arguments/u);
		const read = text(await history({ op: "read", id: updated }));
		assert.ok(
			read.includes(
				`[skill source; arguments from char ${"[context_edit] ".length + content.indexOf("Use violet.")}]`,
			),
		);
		assert.ok(read.endsWith(`[context_edit] ${content}`));
	}
});

await test("history distinguishes source and caller text across joined skill invocations", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-joined-skills-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const block = (name: string) =>
		`<skill name="${name}" location="${name}.md">\n${"x".repeat(200)}${name} body\n</skill>`;
	const content = [
		"Intro İ.",
		block("first"),
		"Keep width.",
		block("second"),
		"Use violet.",
	].join("\n\n");
	const entry = {
		type: "message",
		id: "joined",
		parentId: null,
		message: { role: "user", content },
	};
	writeFileSync(join(dir, "synthetic.jsonl"), header(dir) + JSON.stringify(entry));
	const original = `[user] ${content}`;
	for (const all of [false, true]) {
		const history = await historyAt(dir, all ? [] : [entry]);
		for (const [query, expected] of [
			["first body", "source"],
			["Keep width.", "arguments"],
			["second body", "source"],
			["Use violet.", "arguments"],
		] as const) {
			const hit = text(await history({ op: "search", query, all }));
			assert.ok(hit.includes(`[match in skill ${expected}]`), hit);
			const offset = original.indexOf(query);
			const read = text(await history({ op: "read", id: entry.id, offset }));
			assert.ok(read.includes(`[skill ${expected}`), read);
			assert.ok(read.endsWith(original.slice(offset)));
		}
		const intro = text(await history({ op: "search", query: "Intro", all }));
		assert.doesNotMatch(intro, /match in skill/u);
		const full = text(await history({ op: "read", id: entry.id }));
		for (const [name, args] of [
			["first", "Keep width."],
			["second", "Use violet."],
		] as const) {
			assert.ok(
				full.includes(
					`skill source from char ${original.indexOf(block(name))}; arguments from char ${original.indexOf(args)}`,
				),
			);
		}
		assert.ok(full.endsWith(original));
	}
});

await test("history pages keep a joined skill with its label when only its first character fits", async () => {
	const source = '<skill name="chart" location="chart.md">\nDraw columns.\n</skill>\n\n';
	const firstArg = "[user] ".length + source.length;
	const label = ` [skill source; arguments from char ${firstArg}]`;
	const next = MAX_PAGE_CHARS - label.length - 1;
	const content = source + "x".repeat(next - firstArg - 2) + "\n\n" + source + "Use violet.";
	const history = await historyAt(tmpdir(), [
		{ type: "message", id: "pair", message: { role: "user", content } },
	]);
	const first = text(await history({ op: "read", id: "pair" }));
	assert.ok(first.includes(label));
	assert.ok(first.includes(`and offset ${next}.`));
	const rest = text(await history({ op: "read", id: "pair", offset: next }));
	assert.ok(rest.includes(`[skill source; arguments from char ${next + source.length}]`));
	assert.ok(rest.endsWith(`${source}Use violet.`));
});

await test("history search keeps complete code points and speakers at both excerpt boundaries", async () => {
	// The 100-unit lookback starts inside the first emoji. The other hit ends inside the last.
	const history = await historyAt(tmpdir(), [
		{
			type: "message",
			id: "left",
			message: { role: "user", content: `📨${"x".repeat(99)}needle` },
		},
		{
			type: "message",
			id: "right",
			parentId: "left",
			message: { role: "assistant", content: `${"x".repeat(100)}needle${"y".repeat(293)}📨` },
		},
	]);
	const result = text(await history({ op: "search", query: "needle" }));
	assert.ok(result.isWellFormed());
	assert.ok(result.includes(`[left] [user] …📨${"x".repeat(99)}needle`));
	assert.ok(result.includes(`[right] [assistant] …${"x".repeat(100)}needle${"y".repeat(293)}…`));
	assert.match(text(await history({ op: "read", id: "right", offset: 100 })), /\[assistant\]/u);
});

await test("archive search and later reads pass a nonmatching image beyond V8's string limit", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-giant-archive-"));
	t.diagnostic(`generated public archive: ${dir}`);
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	const file = openSync(join(dir, "synthetic.jsonl"), "wx");
	try {
		let position = writeSync(file, header(dir));
		position += writeSync(
			file,
			JSON.stringify({
				type: "compaction",
				details: { posthorse: 1, reason: "explicit" },
				id: "window",
				parentId: null,
				summary: "new window",
			}) + "\n",
		);
		// Split even the image's metadata across blocks. Missing the prefix would try to
		// materialize the entire >V8-limit record just to resolve its children's window.
		writeSync(file, " ".repeat(1024 * 1024 - position - 9) + "\n");
		writeSync(
			file,
			'{"type":"message","id":"large001","parentId":"window","message":{"role":"toolResult","toolCallId":"fake","toolName":"read","content":[{"type":"image","mimeType":"image/png","data":"',
		);
		const chunk = Buffer.alloc(1024 * 1024, 65);
		for (let i = 0; i < 513; i++) {
			writeSync(file, chunk);
		}
		writeSync(file, '"}]}}\n');
		writeSync(file, message("older", "small marker older", "large001") + "\n");
		writeSync(
			file,
			message(
				"newer",
				[
					{ type: "text", text: "small marker newer" },
					{ type: "image", mimeType: "image/png", data: "AA==" },
				],
				"older",
			) + "\n",
		);
	} finally {
		closeSync(file);
	}
	const history = await historyAt(dir);
	const first = text(await history({ op: "search", all: true, query: "small marker", limit: 1 }));
	assert.match(first, /\[window window\] \[newer@[^\]]+\] \[user\] small marker newer/);
	const cursor = requireValue(first.match(/continue with cursor "([^"]+)"/)?.[1]);
	const next = text(
		await history({ op: "search", all: true, query: "small marker", limit: 1, cursor }),
	);
	assert.match(next, /\[window window\] \[older@[^\]]+\] \[user\] small marker older/);
	assert.doesNotMatch(next, /continue with cursor/);
	// A nonfinal record also exercises early archive iterator cleanup before the next read.
	const olderId = requireValue(next.match(/\[(older@[^\]]+)\]/)?.[1]);
	assert.match(
		text(await history({ op: "read", id: olderId })),
		/\[window window\].*\[user\] small marker older/,
	);
	const id = requireValue(first.match(/\[(newer@[^\]]+)\]/)?.[1]);
	const read = await history({ op: "read", id });
	assert.match(text(read), /\[user\] small marker newer/);
	assert.deepEqual(
		read.content.filter((part) => part.type === "image"),
		[{ type: "image", mimeType: "image/png", data: "AA==" }],
	);
});

await test("archive prefilter keeps boundary-spanning text and Unicode folds", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "posthorse-boundary-archive-"));
	t.after(() => {
		retainFile(dir, join(dir, "synthetic.jsonl"), "original");
		rmSync(dir, { recursive: true, force: true });
	});
	const file = openSync(join(dir, "synthetic.jsonl"), "wx");
	const cases = [
		["ascii", "small marker", "SMALL MARKER"],
		["unicode", "éclair 🐴", "ÉCLAIR 🐴"],
		["astral", "🐴 beacon", "🐴 BEACON"],
		["kelvin", "kelvin", "KELVIN"],
		["longs", "ſail", "ſAIL"],
		["dotted", "i\u0307stanbul", "İSTANBUL"],
		["escaped", 'say "needle"', 'say "needle"'],
	] as const;
	try {
		let position = writeSync(file, header(dir) + "malformed line\n");
		for (const [id, _query, value] of cases) {
			const prefix = `{"type":"message","id":"${id}","parentId":null,"message":{"role":"user","content":"`;
			position += writeSync(file, prefix);
			const padding =
				(1024 * 1024 - 1 - (position % (1024 * 1024)) + 1024 * 1024) % (1024 * 1024);
			position += writeSync(file, Buffer.alloc(padding, 32));
			position += writeSync(
				file,
				JSON.stringify(value).slice(1, -1) + '"}}' + (id === "escaped" ? "" : "\n"),
			);
		}
	} finally {
		closeSync(file);
	}
	const history = await historyAt(dir);
	for (const [id, query] of cases) {
		// Each query reopens the same generated archive; avoid concurrent scans of this fixture.
		const output = text(await history({ op: "search", all: true, query }));
		assert.match(output, new RegExp(`\\[${id}@[^\\]]+\\]`));
	}
	const controller = new AbortController();
	const reason = new Error("cancel archive scan");
	controller.abort(reason);
	await assert.rejects(
		history({ op: "search", all: true, query: "small marker" }, controller.signal),
		(error: unknown) => error === reason,
	);
});
