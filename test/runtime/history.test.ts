import { strict as assert } from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue, record, stringValue } from "../harness.ts";
import { hostFixture, textOf, toolResults, toolTurn } from "../host-helpers.ts";
import {
	historySearchPage,
	indexedBranch,
	branchContext,
	setup,
	toolText,
	archivedId,
	writeArchive,
	run,
	usageContext,
	automaticHandoff,
} from "../posthorse-helpers.ts";

await test("history reads current entries without opening every archived session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-history-test-"));
	try {
		mkdirSync(join(dir, "unrelated.jsonl"));
		const { tools, context: base } = await setup();
		const context = branchContext(base, {
			sessionDir: dir,
			branch: [
				{
					type: "message",
					id: "current",
					parentId: null,
					timestamp: "1",
					message: { role: "user", content: "keep me" },
				},
			],
		});

		const reads = await Promise.all(
			Array.from({ length: 5 }, () =>
				run(tools, "history", { op: "read", id: "current" }, context),
			),
		);
		for (const result of reads) {
			assert.match(toolText(result), /keep me/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history keeps the selected session after a cwd override but excludes foreign and unidentified archives", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-history-scope-"));
	try {
		const entry = (id: string, content: string) =>
			JSON.stringify({
				type: "message",
				id,
				parentId: null,
				message: { role: "user", content },
			});
		const header = (cwd?: string) => JSON.stringify({ type: "session", id: "fixture", cwd });
		const current = join(dir, "current.jsonl");
		writeFileSync(
			current,
			`${header(join(dir, "prior-cwd"))}\n${entry("current", "scope needle current")}`,
		);
		writeFileSync(
			join(dir, "same.jsonl"),
			`invalid prefix\nnull\n${header(process.cwd())}\n${entry("same", "scope needle same")}`,
		);
		writeFileSync(
			join(dir, "foreign.jsonl"),
			`${header(join(dir, "foreign"))}\n${entry("foreign", "scope needle foreign")}`,
		);
		writeFileSync(
			join(dir, "legacy.jsonl"),
			`${header()}\n${entry("legacy", "scope needle legacy")}`,
		);
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir, sessionFile: current });
		const hits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "scope needle", all: true },
				context,
			),
		);
		assert.match(hits, /\[user\] scope needle current/);
		assert.match(hits, /\[user\] scope needle same/);
		assert.doesNotMatch(hits, /\[user\] scope needle (foreign|legacy)/);
		assert.match(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: archivedId("current", "current.jsonl") },
					context,
				),
			),
			/scope needle current/,
		);
		await Promise.all(
			["foreign", "legacy"].map((source) =>
				assert.rejects(
					run(
						tools,
						"history",
						{ op: "read", id: archivedId(source, `${source}.jsonl`) },
						context,
					),
					/No history entry/,
				),
			),
		);
		await assert.rejects(
			run(tools, "history", { op: "read", id: "same@" }, context),
			/No history entry/,
		);
		await assert.rejects(
			run(tools, "history", { op: "read", id: "21:45:25.912Z" }, context),
			/Pass an id exactly as history search prints it, such as 1a2f07de/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("archived history preserves Unicode separators across chunks and an unterminated final record", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-jsonl-"));
	try {
		const { tools, context: base } = await setup();
		const body = `${"x".repeat(66_000)}unicode needle\u2028line\u2029paragraph`;
		const entries = [
			{
				type: "compaction",
				details: { posthorse: 1, reason: "explicit" },
				id: "unicode-window",
				parentId: null,
				summary: "prior\u2028checkpoint",
			},
			{
				type: "message",
				id: "unicode",
				parentId: "unicode-window",
				message: { role: "user", content: body },
			},
			{
				type: "message",
				id: "last",
				parentId: "unicode",
				message: { role: "user", content: "final needle\u2029tail" },
			},
		];
		writeArchive(
			join(dir, "session.jsonl"),
			entries.map((entry) => JSON.stringify(entry)).join("\r\n"),
		);
		const context = branchContext(base, { sessionDir: dir });
		const hits = toolText(
			await run(tools, "history", { op: "search", query: "needle", all: true }, context),
		);
		assert.ok(
			hits.includes(`[window unicode-window] [${archivedId("unicode", "session.jsonl")}]`),
		);
		assert.ok(
			hits.includes(`[window unicode-window] [${archivedId("last", "session.jsonl")}]`),
		);
		const read = toolText(
			await run(tools, "history", { op: "read", id: "unicode", offset: 66_000 }, context),
		);
		assert.ok(read.endsWith(body.slice(66_000 - "[user] ".length)));
		assert.ok(
			toolText(await run(tools, "history", { op: "read", id: "last" }, context)).endsWith(
				"[user] final needle\u2029tail",
			),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("same-MIME context edits expose the original image without re-listing its replacement", async () => {
	const { tools, context } = await setup();
	const manager = SessionManager.inMemory();
	const caption = { type: "text", text: "same caption" } as const;
	const original = { type: "image", data: "AA==", mimeType: "image/png" } as const;
	const id = manager.appendMessage({ role: "user", content: [caption, original], timestamp: 1 });
	const edit = manager.appendContextEdit(id, {
		content: [caption, { ...original, data: "AQ==" }],
	});
	const ctx = { ...context, sessionManager: manager };
	const found = toolText(await run(tools, "history", { op: "search", query: "image/png" }, ctx));
	assert.ok(found.includes(`[${id}]`), found);
	assert.ok(!found.includes(`[${edit}]`), found);
	assert.deepEqual((await run(tools, "history", { op: "read", id }, ctx)).content.slice(1), [
		original,
	]);
});

await test("same-MIME edits and summaries preserve audio, video, and document attachments without returning raw non-image blocks", async () => {
	const { handlers, tools, context } = await setup();
	const caption = { type: "text", text: "same caption" } as const;
	const audio = { type: "audio", data: "QVVESU8=", mimeType: "audio/wav" } as const;
	const video = {
		type: "video",
		mimeType: "video/mp4",
		source: { kind: "file", path: "/tmp/demo.mp4", size: 128, mtimeMs: 1 },
	} as const;
	const document = {
		type: "document",
		filename: "brief.pdf",
		mimeType: "application/pdf",
		data: "UERGRkFLRQ==",
	} as const;
	const docNoName = {
		type: "document",
		mimeType: "application/pdf",
		blobRef: `${"a".repeat(64)}.pdf`,
	} as const;
	const audioEntry = {
		type: "message",
		id: "audio-1",
		parentId: null,
		timestamp: "1",
		message: { role: "user", content: [caption, audio], timestamp: 1 },
	};
	const audioEdit = {
		type: "context_edit",
		id: "audio-edit",
		parentId: "audio-1",
		timestamp: "2",
		targetId: "audio-1",
		replacement: { content: [caption, { ...audio, data: "TkVXQVVESU8=" }] },
	};
	const videoEntry = {
		type: "message",
		id: "video-1",
		parentId: "audio-edit",
		timestamp: "3",
		message: { role: "user", content: [caption, video], timestamp: 2 },
	};
	const videoEdit = {
		type: "context_edit",
		id: "video-edit",
		parentId: "video-1",
		timestamp: "4",
		targetId: "video-1",
		replacement: { content: [caption] },
	};
	const docEntry = {
		type: "message",
		id: "doc-1",
		parentId: "video-edit",
		timestamp: "5",
		message: { role: "user", content: [document], timestamp: 3 },
	};
	const docEdit = {
		type: "context_edit",
		id: "doc-edit",
		parentId: "doc-1",
		timestamp: "6",
		targetId: "doc-1",
		replacement: { content: [{ ...document, data: "TkVXUERG" }] },
	};
	const activeDocEntry = {
		type: "message",
		id: "doc-2",
		parentId: "doc-edit",
		timestamp: "7",
		message: { role: "user", content: [docNoName], timestamp: 4 },
	};
	const branch = [
		audioEntry,
		audioEdit,
		videoEntry,
		videoEdit,
		docEntry,
		docEdit,
		activeDocEntry,
	];
	const ctx = {
		...context,
		sessionManager: {
			...context.sessionManager,
			...indexedBranch(branch),
			buildSessionProjection: () => ({
				entries: [
					{
						sourceEntry: audioEntry,
						messages: [{ role: "user", content: audioEdit.replacement.content }],
					},
					{ sourceEntry: audioEdit, messages: [] },
					{
						sourceEntry: videoEntry,
						messages: [{ role: "user", content: videoEdit.replacement.content }],
					},
					{ sourceEntry: videoEdit, messages: [] },
					{
						sourceEntry: docEntry,
						messages: [{ role: "user", content: docEdit.replacement.content }],
					},
					{ sourceEntry: docEdit, messages: [] },
					{
						sourceEntry: activeDocEntry,
						messages: [activeDocEntry.message],
					},
				],
			}),
		},
	};
	const audioId = audioEntry.id;
	const videoId = videoEntry.id;
	const docId = docEntry.id;
	const activeDocId = activeDocEntry.id;

	const audioFound = toolText(
		await run(tools, "history", { op: "search", query: "audio/wav" }, ctx),
	);
	assert.ok(audioFound.includes(`[${audioId}]`), audioFound);
	assert.ok(!audioFound.includes(`[${audioEdit.id}]`), audioFound);
	assert.match(audioFound, /\[1 audio: audio\/wav\]/u);
	assert.doesNotMatch(audioFound, /QVVESU8|TkVXQVVESU8/u);

	const videoFound = toolText(
		await run(tools, "history", { op: "search", query: "video/mp4" }, ctx),
	);
	assert.ok(videoFound.includes(`[${videoId}]`), videoFound);
	assert.ok(!videoFound.includes(`[${videoEdit.id}]`), videoFound);
	assert.match(videoFound, /\[1 video: video\/mp4\]/u);

	const docFound = toolText(
		await run(tools, "history", { op: "search", query: "application/pdf" }, ctx),
	);
	assert.ok(docFound.includes(`[${docId}]`), docFound);
	assert.ok(!docFound.includes(`[${docEdit.id}]`), docFound);
	assert.ok(!docFound.includes(`[${activeDocId}]`), docFound);
	assert.match(docFound, /\[1 document: brief\.pdf \(application\/pdf\)\]/u);
	assert.match(docFound, /Skipped 2 matches already in your active context/u);

	for (const [id, expected] of [
		[audioId, /\[1 audio: audio\/wav\]/u],
		[videoId, /\[1 video: video\/mp4\]/u],
		[docId, /\[1 document: brief\.pdf \(application\/pdf\)\]/u],
		[activeDocId, /\[1 document: application\/pdf\]/u],
	] as const) {
		const read = await run(tools, "history", { op: "read", id }, ctx);
		assert.match(toolText(read), expected);
		assert.equal(read.content.length, 1, "history read never leaks non-image media blocks");
		assert.doesNotMatch(toolText(read), /QVVESU8|UERGRkFLRQ/u);
	}

	const handoff = automaticHandoff(handlers, context, [
		{
			type: "message",
			id: audioId,
			timestamp: "1",
			message: { role: "user", content: [audio] },
		},
		{
			type: "message",
			id: videoId,
			timestamp: "2",
			message: { role: "user", content: [video] },
		},
		{
			type: "message",
			id: docId,
			timestamp: "3",
			message: { role: "user", content: [document] },
		},
		{ type: "message", id: "reviewed", message: fauxAssistantMessage("Reviewed.") },
	]);
	assert.match(handoff, /\[1 audio: audio\/wav\] \(summary only\)/u);
	assert.match(handoff, /\[1 video: video\/mp4\] \(summary only\)/u);
	assert.match(handoff, /\[1 document: brief\.pdf \(application\/pdf\)\] \(summary only\)/u);
	assert.doesNotMatch(
		handoff,
		/recover with history read id|non-text content|QVVESU8|UERGRkFLRQ/u,
	);
});

await test("non-persisting history pages across active and archived entries, original before echo", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "history-memory-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const previous = process.env["PI_CODING_AGENT_DIR"];
	process.env["PI_CODING_AGENT_DIR"] = dir;
	t.after(() => {
		if (previous === undefined) {
			delete process.env["PI_CODING_AGENT_DIR"];
		} else {
			process.env["PI_CODING_AGENT_DIR"] = previous;
		}
	});
	const peer = SessionManager.create(dir);
	const archived = peer.appendMessage({ role: "user", content: "needle peer", timestamp: 1 });
	peer.appendMessage(fauxAssistantMessage("done"));
	const manager = SessionManager.inMemory(dir);
	const active = manager.appendMessage({ role: "user", content: "needle active", timestamp: 1 });
	const echo = manager.appendMessage({
		role: "toolResult",
		toolCallId: "search",
		toolName: "history",
		content: [{ type: "text", text: "needle echo" }],
		isError: false,
		timestamp: 2,
	});
	manager.appendCompaction("after", null, 1000);
	const { tools, context } = await setup();
	const ctx = { ...context, cwd: dir, sessionManager: manager };
	const search = { op: "search", query: "needle", limit: 1 };
	assert.ok(toolText(await run(tools, "history", search, ctx)).includes(`[${active}]`));
	let cursor: string | undefined;
	const ids: string[] = [];
	do {
		const { id, output } = historySearchPage(
			await run(tools, "history", { ...search, all: true, cursor }, ctx),
		);
		assert.ok(!ids.includes(id));
		ids.push(id);
		assert.match(toolText(await run(tools, "history", { op: "read", id }, ctx)), /needle/u);
		cursor = output.match(/continue with cursor "([^"]+)"/u)?.[1];
	} while (cursor !== undefined);
	assert.deepEqual(
		ids.map((id) => id.split("@")[0]),
		[active, archived, echo],
	);
});

await test("history and its all parameter describe child runs in project-wide searches", async () => {
	const { toolDefinitions } = await setup();
	const history = requireValue(toolDefinitions.find(({ name }) => name === "history"));
	const properties = record(record(history.parameters)["properties"]);
	assert.match(
		stringValue(history.description),
		/all=true includes this project's other sessions and child runs/u,
	);
	assert.match(
		stringValue(record(properties["all"])["description"]),
		/other sessions and child runs/u,
	);
});

await test("the reference explains rollover, history visibility, and child run provenance", () => {
	const reference = readFileSync(new URL("../../docs/reference.md", import.meta.url), "utf8");
	assert.ok(reference.includes("Automatic rollover without a generated progress summary"));
	assert.ok(
		reference.includes(
			"`search` skips content already visible in the active context, but earlier image-bearing versions remain searchable",
		),
	);
	assert.ok(/Hits from child runs .* are tagged `\[subagent\]`/u.test(reference));
});

await test("history returns stored images for a requested entry and summarizes them elsewhere", async () => {
	const { handlers, tools, context: base } = await setup();
	const png = { type: "image", data: "UE5HREFUQQ==", mimeType: "image/png" };
	const jpeg = { type: "image", data: "SlBFR0RBVEE=", mimeType: "image/jpeg" };
	const webp = { type: "image", data: "V0VCUERBVEE=", mimeType: "image/webp" };
	const branch = [
		{
			type: "message",
			id: "img-user",
			parentId: null,
			timestamp: "1",
			message: { role: "user", content: [png] },
		},
		{
			type: "message",
			id: "img-tool",
			parentId: "img-user",
			timestamp: "2",
			message: { role: "toolResult", toolName: "screenshot", content: [jpeg] },
		},
		{
			type: "message",
			id: "mixed",
			parentId: "img-tool",
			timestamp: "3",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "look at this" },
					webp,
					{ type: "text", text: "and fix it" },
				],
			},
		},
	];
	const context = branchContext(base, { branch });

	const user = await run(tools, "history", { op: "read", id: "img-user" }, context);
	assert.match(
		stringValue(requireValue(user.content[0]).text),
		/\[user\] \[1 image: image\/png\]/,
	);
	assert.deepEqual(user.content.slice(1), [png]);
	const tool = await run(tools, "history", { op: "read", id: "img-tool" }, context);
	assert.match(
		stringValue(requireValue(tool.content[0]).text),
		/\[toolResult\] \[1 image: image\/jpeg\]/,
	);
	assert.deepEqual(tool.content.slice(1), [jpeg]);
	const mixed = await run(tools, "history", { op: "read", id: "mixed" }, context);
	assert.match(
		stringValue(requireValue(mixed.content[0]).text),
		/look at this\nand fix it\n\[1 image: image\/webp\]/,
	);
	assert.deepEqual(mixed.content.slice(1), [webp]);
	const laterPage = await run(tools, "history", { op: "read", id: "mixed", offset: 5 }, context);
	assert.equal(laterPage.content.length, 1, "images ride along with the first page only");

	const longImage = [
		{
			type: "message",
			id: "long-image",
			parentId: null,
			timestamp: "4",
			message: {
				role: "user",
				content: [{ type: "text", text: "z".repeat(25_000) }, png],
			},
		},
	];
	const tightImage = branchContext(usageContext(base, 100_000, 82_117), { branch: longImage });
	const tight = await run(tools, "history", { op: "read", id: "long-image" }, tightImage);
	assert.deepEqual(tight.content.slice(1), [png], "a tight read still returns the next image");
	assert.match(
		toolText(tight),
		/\[chars 0-1000 of \d+\][\s\S]*and offset 1000 and imageOffset 1\./,
	);

	const search = toolText(
		await run(tools, "history", { op: "search", query: "image/" }, context),
	);
	assert.match(search, /\[img-tool\] \[toolResult\] \[1 image: image\/jpeg\]/);
	assert.match(search, /\[img-user\] \[user\] \[1 image: image\/png\]/);
	assert.doesNotMatch(search, /UE5HREFUQQ|SlBFR0RBVEE/);

	const handoff = automaticHandoff(handlers, context, [
		...branch,
		{ type: "message", id: "reviewed", message: fauxAssistantMessage("Reviewed.") },
	]);
	assert.match(
		handoff,
		/\[owner input \| 1 \| entry img-user\]\n\[1 image: image\/png\] — recover with history read id img-user/,
	);
	assert.match(
		handoff,
		/look at this\nand fix it\n\[1 image: image\/webp\] — recover with history read id mixed/,
	);
	assert.doesNotMatch(handoff, /UE5HREFUQQ|SlBFR0RBVEE|V0VCUERBVEE/);
});

await test("history image continuations preserve order and text, even near the rollover line", async () => {
	await Promise.all(
		["short", "x".repeat(25_000)].map(async (text) => {
			const { handlers, tools, context: base } = await setup();
			const images = Array.from({ length: 13 }, (_, index) => ({
				type: "image",
				mimeType: "image/png",
				data: Buffer.from(`image ${index}`).toString("base64"),
			}));
			const context = branchContext(usageContext(base, 32_000, 1_000), {
				branch: [
					{
						type: "message",
						id: "images",
						message: { role: "user", content: [{ type: "text", text }, ...images] },
					},
				],
			});
			let offset = 0,
				imageOffset = 0;
			let recoveredText = "";
			const recoveredImages = [];
			for (let page = 0; page < 30; page++) {
				requireValue(handlers.get("turn_start"))({}, context);
				const result = await run(
					tools,
					"history",
					{ op: "read", id: "images", offset, imageOffset },
					context,
				);
				const display = result.details;
				assert.equal(display?.kind, "history-read");
				recoveredText += toolText(result).slice(
					display.headerLength,
					display.headerLength + display.end - display.offset,
				);
				recoveredImages.push(...result.content.slice(1));
				const next =
					toolText(result).match(/and offset (\d+) and imageOffset (\d+)\./) ?? undefined;
				if (next === undefined) {
					break;
				}
				offset = Number(next[1]);
				imageOffset = Number(next[2]);
				assert.ok(offset > display.offset || imageOffset > (display.imageOffset ?? 0));
			}
			assert.equal(recoveredText, `[user] ${text}\n[13 images: image/png]`);
			assert.deepEqual(recoveredImages, images);
			const pastImage = await run(
				tools,
				"history",
				{ op: "read", id: "images", imageOffset: 14 },
				context,
			);
			assert.equal(
				toolText(pastImage),
				'Image offset 14 is past the end of history entry "images" (13 images). Restart with offset 0 and imageOffset 0.',
			);
			assert.equal(pastImage.content.length, 1);
			const tight = usageContext(context, 32_000, 14_117);
			const page = await run(
				tools,
				"history",
				{ op: "read", id: "images", offset: 5, imageOffset: 4 },
				tight,
			);
			assert.deepEqual(page.content.slice(1), [images[4]]);
			assert.match(toolText(page), /and offset \d+ and imageOffset 5\./);
		}),
	);
});

await test("history flattens bashExecution entries and honors excludeFromContext", async () => {
	const { tools, context: base } = await setup();
	const branch = [
		{
			type: "message",
			id: "sh",
			parentId: null,
			timestamp: "1",
			message: { role: "bashExecution", command: "ls -la", output: "total 0\nnotes.md" },
		},
		{
			type: "message",
			id: "hidden",
			parentId: "sh",
			timestamp: "2",
			message: {
				role: "bashExecution",
				command: "cat token",
				output: "TOPSECRET",
				excludeFromContext: true,
			},
		},
	];
	const context = branchContext(base, { branch });
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "notes.md" }, context)),
		/\[sh\] \[bashExecution\] \$ ls -la\ntotal 0\nnotes\.md/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "read", id: "sh" }, context)),
		/\[bashExecution\] \$ ls -la\ntotal 0\nnotes\.md$/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "TOPSECRET" }, context)),
		/No history matches/,
	);
	assert.match(
		toolText(await run(tools, "history", { op: "search", query: "cat token" }, context)),
		/No history matches/,
	);
	const hidden = toolText(await run(tools, "history", { op: "read", id: "hidden" }, context));
	assert.match(hidden, /\[bashExecution\] \(excluded from model context by Pi\)$/);
	assert.doesNotMatch(hidden, /TOPSECRET|cat token/);
	const excluded = requireValue(branch[1]);
	context.sessionManager = {
		...context.sessionManager,
		buildSessionProjection: () => ({
			entries: [{ sourceEntry: excluded, messages: [excluded.message] }],
		}),
	};
	const result = await run(
		tools,
		"history",
		{ op: "search", query: "excluded from model context" },
		context,
	);
	assert.match(
		toolText(result),
		/\[hidden\] \[bashExecution\] \(excluded from model context by Pi\)/,
	);
	assert.doesNotMatch(toolText(result), /Skipped/);
});

await test("history ignores stray paging fields and distinguishes the end of an entry from overshooting it", async () => {
	const { tools, context: base } = await setup();
	const branch = ["one", "two"].map((id) => ({
		type: "message",
		id,
		message: { role: "user", content: `needle ${id}` },
	}));
	const context = branchContext(base, { branch });
	const search = async (cursor?: string) =>
		historySearchPage(
			await run(
				tools,
				"history",
				{ op: "search", query: "needle", limit: 1, cursor, offset: 5 },
				context,
			),
		);
	const first = await search();
	assert.equal(first.id, "two");
	assert.match(first.output, /Search uses cursor, not offset/);
	const cursor = requireValue(first.output.match(/continue with cursor "([^"]+)"/)?.[1]);
	const next = await search(cursor);
	assert.equal(next.id, "one");
	assert.match(next.output, /Search uses cursor, not offset/);
	const read = async (offset: number) =>
		toolText(
			await run(tools, "history", { op: "read", id: next.id, limit: 1, offset }, context),
		);
	const entry = await read(0);
	assert.match(entry, /\[user\] needle one/);
	assert.match(entry, /\[Omit limit for history read/);
	const end = "[user] needle one".length;
	assert.match(await read(end), /End of history entry "one"/);
	assert.match(await read(end + 1), /Offset \d+ is past the end of history entry "one"/);
});

await test("all-session history reads the searched entry when independent sessions reuse an entry id", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-id-collision-"));
	try {
		for (const [name, content, time] of [
			["older", "needle approved requirement", 1_000],
			["newer", "needle unrelated request", 2_000],
		] as const) {
			const file = join(dir, `${name}.jsonl`);
			writeFileSync(
				file,
				[
					{
						type: "session",
						version: 3,
						id: `session-${name}`,
						timestamp: new Date(time).toISOString(),
						cwd: process.cwd(),
					},
					{
						type: "message",
						id: "deadbeef",
						parentId: null,
						timestamp: new Date(time).toISOString(),
						message: { role: "user", content },
					},
					{
						type: "message",
						id: "samecopy",
						parentId: "deadbeef",
						timestamp: new Date(3_000).toISOString(),
						message: { role: "user", content: "exact repeated request" },
					},
					{
						type: "message",
						id: "feedface",
						parentId: "samecopy",
						timestamp: new Date(3_000).toISOString(),
						message: {
							role: "user",
							content: [
								{
									type: "image",
									mimeType: "image/png",
									data: Buffer.from(name).toString("base64"),
								},
							],
						},
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
			utimesSync(file, new Date(time), new Date(time));
		}
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const search = (query: string, cursor?: string) =>
			run(tools, "history", { op: "search", query, all: true, limit: 1, cursor }, context);
		const older = toolText(await search("approved"));
		const id = older.match(/\[window initial\] \[([^\]]+)\]/)?.[1];
		assert.notEqual(id, undefined);
		assert.equal(id, archivedId("deadbeef", "older.jsonl"));
		const read = toolText(await run(tools, "history", { op: "read", id }, context));
		assert.match(read, /\[user\] needle approved requirement$/);

		const first = toolText(await search("needle"));
		assert.match(
			first,
			new RegExp(
				`^\\S+ \\[window initial\\] \\[${archivedId("deadbeef", "newer.jsonl")}\\] \\[user\\] needle unrelated request`,
			),
		);
		const cursor = first.match(/\[More results; continue with cursor "([^"]+)"/)?.[1];
		assert.notEqual(
			cursor,
			undefined,
			"the older session must not be hidden by a colliding id",
		);
		const second = toolText(await search("needle", cursor));
		assert.match(second, /\[user\] needle approved requirement/);
		assert.ok(second.includes(`[${id}]`), "the paged hit must use the same read reference");

		const images = toolText(
			await run(tools, "history", { op: "search", query: "image/png", all: true }, context),
		);
		assert.ok(images.includes(`[${archivedId("feedface", "newer.jsonl")}]`));
		assert.ok(images.includes(`[${archivedId("feedface", "older.jsonl")}]`));
		const olderImage = await run(
			tools,
			"history",
			{ op: "read", id: archivedId("feedface", "older.jsonl") },
			context,
		);
		assert.deepEqual(olderImage.content.slice(1), [
			{
				type: "image",
				mimeType: "image/png",
				data: Buffer.from("older").toString("base64"),
			},
		]);
		const repeated = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "exact repeated", all: true },
				context,
			),
		);
		assert.ok(repeated.includes(`[${archivedId("samecopy", "older.jsonl")}]`));
		assert.ok(repeated.includes(`[${archivedId("samecopy", "newer.jsonl")}]`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("session search and archived reads preserve modification-time ordering including ties", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-posthorse-mtime-test-"));
	try {
		for (const [name, mtime] of [
			["z", 1000],
			["m", 2000],
			["a", 2000],
		] as const) {
			const file = join(dir, `${name}.jsonl`);
			writeArchive(
				file,
				[
					{
						type: "message",
						id: "shared",
						message: { role: "user", content: "shared ancestor" },
					},
					{
						type: "message",
						id: name,
						parentId: "shared",
						message: { role: "user", content: "mtime needle" },
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		}
		const expected = readdirSync(dir).sort(
			(a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs,
		);
		const { tools, context: base } = await setup();
		const context = branchContext(base, { sessionDir: dir });
		const search = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "mtime needle", all: true },
				context,
			),
		);
		assert.deepEqual(
			search.split("\n").map((line) => line.match(/\[window initial\] \[([^\]]+)\]/)?.[1]),
			expected.map((file) => archivedId(file.replace(/\.jsonl$/, ""), file)),
		);
		const read = toolText(await run(tools, "history", { op: "read", id: "shared" }, context));
		assert.ok(
			read.includes(`[${archivedId("shared", requireValue(expected[0]))}]`),
			"a bare id resolves in the newest session and prints its qualified id",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await test("history normalizes operation to op without exposing operation or relaxing strict validation", async (t) => {
	const { tools, toolDefinitions, context: base } = await setup();
	const history = requireValue(toolDefinitions.find(({ name }) => name === "history"));
	const schema = record(history.parameters);
	const properties = record(schema["properties"]);
	assert.equal(schema["additionalProperties"], false);
	assert.equal(Object.hasOwn(properties, "operation"), false);

	const context = branchContext(base, {
		branch: [
			{
				type: "message",
				id: "alias-hit",
				parentId: null,
				timestamp: "1",
				message: { role: "user", content: "alias needle payload" },
			},
		],
	});
	const searched = await run(
		tools,
		"history",
		{ operation: "search", query: "alias needle" },
		context,
	);
	assert.match(toolText(searched), /\[alias-hit\].*alias needle payload/u);
	const entry = await run(tools, "history", { operation: "read", id: "alias-hit" }, context);
	assert.match(toolText(entry), /alias needle payload/u);

	await assert.rejects(
		() =>
			run(
				tools,
				"history",
				{ op: "search", operation: "read", query: "alias needle" },
				context,
			),
		/must satisfy the registered schema/u,
	);
	await assert.rejects(
		() =>
			run(
				tools,
				"history",
				{ operation: "search", query: "alias needle", unknown: true },
				context,
			),
		/must satisfy the registered schema/u,
	);
	await assert.rejects(
		() =>
			run(tools, "history", { op: "search", query: "alias needle", unknown: true }, context),
		/must satisfy the registered schema/u,
	);

	const h = await hostFixture(t);
	const id = h.sessionManager.appendMessage({
		role: "user",
		content: "ALIAS_HOST_NEEDLE",
		timestamp: 1,
	});
	h.faux.setResponses([
		toolTurn(fauxToolCall("new_context", { handoff: "Verify history operation alias." })),
		toolTurn(
			fauxToolCall("history", { operation: "search", query: "ALIAS_HOST_NEEDLE" }),
			fauxToolCall("history", { operation: "read", id }),
			fauxToolCall("history", {
				op: "search",
				operation: "read",
				query: "ALIAS_HOST_NEEDLE",
			}),
			fauxToolCall("history", {
				operation: "search",
				query: "ALIAS_HOST_NEEDLE",
				unknown: true,
			}),
			fauxToolCall("history", {
				op: "search",
				query: "ALIAS_HOST_NEEDLE",
				extra: 1,
			}),
		),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Run history alias checks.");
	const [hostSearch, hostRead, hostConflict, hostUnknownAlias, hostUnknownOp] = toolResults(
		h.sessionManager,
		"history",
	);
	assert.equal(requireValue(hostSearch).isError, false, textOf(hostSearch));
	assert.match(textOf(hostSearch), /ALIAS_HOST_NEEDLE/u);
	assert.equal(requireValue(hostRead).isError, false, textOf(hostRead));
	assert.match(textOf(hostRead), /ALIAS_HOST_NEEDLE/u);
	assert.equal(requireValue(hostConflict).isError, true);
	assert.match(textOf(hostConflict), /Validation failed for tool "history"/u);
	assert.match(textOf(hostConflict), /operation/u);
	assert.equal(requireValue(hostUnknownAlias).isError, true);
	assert.match(textOf(hostUnknownAlias), /Validation failed for tool "history"/u);
	assert.match(textOf(hostUnknownAlias), /unknown/u);
	assert.equal(requireValue(hostUnknownOp).isError, true);
	assert.match(textOf(hostUnknownOp), /Validation failed for tool "history"/u);
	assert.match(textOf(hostUnknownOp), /extra/u);
});
