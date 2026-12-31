import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue, stringValue } from "../harness.ts";
import {
	branchContext,
	setup,
	toolText,
	run,
	usageContext,
	automaticHandoff,
} from "../posthorse-helpers.ts";
import { historyJournal, historyRoot } from "./history-fixtures.ts";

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

await test("same-MIME edits and summaries preserve audio, video, and document attachments without returning raw non-image blocks", async (t) => {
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
	const root = historyRoot(t);
	const documentBytes = Buffer.from("%PDF-1.4\n% Unnamed document fixture\n%%EOF\n");
	const blobRef = `${hash("sha256", documentBytes, "hex")}.pdf`;
	const blobDir = join(root, "blobs");
	mkdirSync(blobDir);
	writeFileSync(join(blobDir, blobRef), documentBytes);
	const docNoName = {
		type: "document",
		mimeType: "application/pdf",
		blobRef,
	} as const;
	const file = join(root, "media.jsonl");
	const cases = [
		["audio", audio, [caption, { ...audio, data: "TkVXQVVESU8=" }], /\[1 audio: audio\/wav\]/u],
		["video", video, [caption], /\[1 video: video\/mp4\]/u],
		[
			"document",
			document,
			[{ ...document, data: "TkVXUERG" }],
			/\[1 document: brief\.pdf \(application\/pdf\)\]/u,
		],
	] as const;
	let parentId: string | null = null;
	const records = cases.flatMap(([id, block, content], index) => {
		const message = {
			type: "message",
			id,
			parentId,
			message: { role: "user", content: [caption, block], timestamp: index + 1 },
		};
		const edit = {
			type: "context_edit",
			id: `edit-${id}`,
			parentId: id,
			targetId: id,
			replacement: { content },
		};
		parentId = edit.id;
		return [message, edit];
	});
	historyJournal(file, { id: "media", cwd: root }, [
		...records,
		{
			type: "message",
			id: "active",
			parentId,
			message: { role: "user", content: [docNoName], timestamp: 4 },
		},
	]);
	const manager = SessionManager.open(file, root);
	const ctx = { ...context, cwd: root, agentDir: root, sessionManager: manager };
	for (const [id, block, , expected] of cases) {
		const found = toolText(
			await run(tools, "history", { op: "search", query: block.mimeType }, ctx),
		);
		assert.ok(found.includes(`[${id}]`), found);
		assert.ok(!found.includes(`[edit-${id}]`), found);
		assert.match(found, expected);
		if (id === "document") {
			assert.doesNotMatch(found, /\[active\]/u);
			assert.match(found, /Skipped 2 matches already in your active context/u);
		}
		const read = await run(tools, "history", { op: "read", id }, ctx);
		assert.match(toolText(read), expected);
		assert.equal(read.content.length, 1);
		assert.doesNotMatch(toolText(read), /QVVESU8|UERGRkFLRQ|TkVXQVVESU8|TkVXUERG/u);
	}
	const active = await run(tools, "history", { op: "read", id: "active" }, ctx);
	const activeText = toolText(active);
	assert.match(activeText, /\[1 document: application\/pdf\]/u);
	assert.equal(active.content.length, 1);
	assert.ok(!activeText.includes(documentBytes.toString("base64")));

	const handoff = automaticHandoff(handlers, context, [
		...records.filter((entry) => entry.type === "message"),
		{ type: "message", id: "reviewed", message: fauxAssistantMessage("Reviewed.") },
	]);
	for (const [, , , expected] of cases) {
		assert.match(handoff, new RegExp(`${expected.source} \\(summary only\\)`, "u"));
	}
	assert.doesNotMatch(
		handoff,
		/recover with history read id|non-text content|QVVESU8|UERGRkFLRQ/u,
	);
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
