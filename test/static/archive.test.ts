import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { MAX_PAGE_CHARS } from "../../src/core-contracts.ts";
import { shortKey } from "../../src/message-text.ts";
import { encodedCwd } from "../../src/session-project-scope.ts";
import { requireValue } from "../harness.ts";
import { header, historyAt, message, text } from "./archive-fixture.ts";

await test("archived image blobs load only on read, including replacements and missing attachments", async (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-blob-"));
	const dir = temp.path;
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
	const unsupported = await historyAt(dir, [], {});
	for (const [entry, images] of [
		["user", [image]],
		["tool", [inline, image]],
		["edit", [image]],
	] as const) {
		const id = requireValue(
			search.match(new RegExp(`\\[(${entry}@[^\\]]+)\\]`, "u"))?.[1],
			search,
		);
		const page = await history({ op: "read", id });
		assert.deepEqual(page.content.slice(1), images);
		if (entry === "tool") {
			assert.match(text(page), /attachment 3 unavailable/iu);
		}
		assert.match(text(await unsupported({ op: "read", id })), /attachment \d+ unavailable/iu);
	}
	assert.equal(readJournalImageBlob.mock.callCount(), 4);
});

await test("non-persisting history reads archived image blobs without an empty custom session directory", async (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-memory-blob-"));
	const dir = temp.path;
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

await test("history searches and reads structured system messages in memory and on disk", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-system-archive-"));
	const dir = temp.path;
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

await test("history distinguishes parent tasks from inherited chat on each journal branch", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-task-history-"));
	const dir = temp.path;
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

await test("history search keeps complete code points and speakers at both excerpt boundaries", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-excerpt-"));
	// The 100-unit lookback starts inside the first emoji. The other hit ends inside the last.
	const history = await historyAt(temp.path, [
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

await test("history reads formatted and escaped journal IDs with or without a file key", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-spaced-id-"));
	const { path: dir } = temp;
	writeFileSync(
		join(dir, "spaced.jsonl"),
		header(dir) +
			'{ "type": "message", "id": "spaced", "parentId": null, "message": { "role": "user", "content": "pretty formatted entry" } }\n' +
			'{"type":"message","id":"esca\\u0070ed","parentId":"spaced","message":{"role":"user","content":"neutral id entry"}}\n',
	);
	const history = await historyAt(dir);
	const key = shortKey("spaced.jsonl");
	for (const [id, expected] of [
		["spaced", /pretty formatted entry/u],
		["escaped", /neutral id entry/u],
	] as const) {
		assert.match(text(await history({ op: "read", id })), expected);
		assert.match(text(await history({ op: "read", id: `${id}@${key}` })), expected);
	}
});

await test("history labels expanded skills at a user edit ID but not edits to coordination data", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-skill-edit-"));
	const dir = temp.path;
	const manager = SessionManager.inMemory(dir);
	const user = manager.appendMessage({ role: "user", content: "Original", timestamp: 0 });
	const agentMessage = {
		role: "user" as const,
		origin: { kind: "agent" as const, name: "reviewer" },
		content: "Original",
		timestamp: 0,
	};
	const agent = manager.appendMessage(agentMessage);
	const custom = manager.appendCustomMessageEntry("status", "Original", true);
	const content =
		'<skill name="chart" location="chart.md">\nDraw columns.\n</skill>\n\nUse violet.';
	const updated = manager.appendContextEdit(user, { content });
	const example = manager.appendContextEdit(custom, { content });
	const agentEdit = manager.appendContextEdit(agent, { content });
	const lines = manager.getEntries().map((entry) => JSON.stringify(entry));
	writeFileSync(join(dir, "synthetic.jsonl"), header(dir) + lines.join("\n"));
	for (const all of [false, true]) {
		const history = await historyAt(dir, all ? [] : manager.getBranch());
		const hits = text(await history({ op: "search", query: "violet", all }));
		const line = (id: string) =>
			requireValue(hits.split("\n").find((row) => row.includes(`[${id}`)));
		assert.match(line(updated), /\[match in skill arguments\]/u);
		assert.doesNotMatch(line(example), /skill arguments/u);
		assert.match(line(agentEdit), /\[context_edit\] \[agent:reviewer\]/u);
		assert.doesNotMatch(line(agentEdit), /skill arguments/u);
		const read = text(await history({ op: "read", id: updated }));
		assert.ok(
			read.includes(
				`[skill source; arguments from char ${"[context_edit] ".length + content.indexOf("Use violet.")}]`,
			),
		);
		assert.ok(read.endsWith(`[context_edit] ${content}`));
	}
});

await test("history distinguishes source and caller text across joined skill invocations", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-joined-skills-"));
	const dir = temp.path;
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
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-skill-page-"));
	const history = await historyAt(temp.path, [
		{ type: "message", id: "pair", message: { role: "user", content } },
	]);
	const first = text(await history({ op: "read", id: "pair" }));
	assert.ok(first.includes(label));
	assert.ok(first.includes(`and offset ${next}.`));
	const rest = text(await history({ op: "read", id: "pair", offset: next }));
	assert.ok(rest.includes(`[skill source; arguments from char ${next + source.length}]`));
	assert.ok(rest.endsWith(`${source}Use violet.`));
});
