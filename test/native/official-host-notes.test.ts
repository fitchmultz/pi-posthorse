import assert from "node:assert/strict";
import {
	mkdirSync,
	readFileSync,
	writeFileSync,
	chmodSync,
	existsSync,
	lstatSync,
	readdirSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { textOf, toolResults, toolTurn } from "../host-helpers.ts";
import { requireValue } from "../harness.ts";
import { boundaries, fixture, toolResult } from "./official-host-helpers.ts";

for (const initial of ["missing", "existing"]) {
	await test(`/new-context keeps the latest note after a keyed clear of an initially ${initial} note is replayed`, async (t) => {
		const h = await fixture(t, { keepRecentTokens: 1 });
		const clear = { op: "write", path: "task.md", content: "", idempotencyKey: "clear" };
		const dir = join(h.cwd, ".pi", "notes");
		const path = join(dir, clear.path);
		if (initial === "existing") {
			mkdirSync(dir, { recursive: true });
			writeFileSync(path, "prior");
		}
		h.faux.setResponses([
			toolTurn(fauxToolCall("notes", clear)),
			toolTurn(fauxToolCall("notes", { op: "write", path: clear.path, content: "latest" })),
			toolTurn(fauxToolCall("notes", clear)),
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt("Update the task note.");
		const receipt =
			initial === "missing" ? "No note at task.md; nothing to clear." : `Wrote ${path}`;
		assert.deepEqual(toolResults(h.sessionManager, "notes").map(textOf), [
			receipt,
			`Wrote ${path}`,
			receipt,
		]);
		assert.equal(readFileSync(path, "utf8"), "latest");
		await h.session.prompt("/new-context");
		assert.match(
			requireValue(boundaries(h).at(-1)).summary,
			/Active note \(written\): task\.md/,
		);
	});
}

await test("/new-context uses recorded effects for keyed notes nested in codemode", async (t) => {
	const h = await fixture(t, { keepRecentTokens: 1, extension: createCodemodeExtension() });
	h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
	const clear =
		'await tools.notes({op:"write",path:"task.md",content:"",idempotencyKey:"clear"});';
	const write =
		'await tools.notes({op:"write",path:"task.md",content:"latest",idempotencyKey:"write"});';
	h.faux.setResponses([
		toolTurn(fauxToolCall("codemode", { code: `${clear}\n${write}` })),
		toolTurn(fauxToolCall("codemode", { code: clear })),
		fauxAssistantMessage("Done."),
	]);
	await h.session.prompt("Update the task note.");
	assert.equal(toolResult(h, "codemode").isError, false);
	assert.equal(readFileSync(join(h.cwd, ".pi", "notes", "task.md"), "utf8"), "latest");
	await h.session.prompt("/new-context");
	assert.match(requireValue(boundaries(h).at(-1)).summary, /Active note \(written\): task\.md/);
});

await test("note publication retains symlinks/modes, serializes write+append, and propagates failure", async (t) => {
	const h = await fixture(t);
	const dir = join(h.cwd, ".pi", "notes");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "target.md"), "old");
	chmodSync(join(dir, "target.md"), 0o640);
	symlinkSync("target.md", join(dir, "alias.md"));
	symlinkSync("new-target.md", join(dir, "dangling.md"));
	mkdirSync(join(dir, "directory"));
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", { op: "write", path: "alias.md", content: "new" }),
			fauxToolCall("notes", { op: "append", path: "alias.md", content: "tail" }),
			fauxToolCall("notes", { op: "write", path: "dangling.md", content: "created" }),
			fauxToolCall("notes", {
				op: "write",
				path: "n".repeat(250),
				content: "long filename",
			}),
		),
		toolTurn(
			fauxToolCall("notes", { op: "write", path: "directory", content: "failure" }),
			fauxToolCall("new_context", { handoff: "MUST_NOT_COMMIT" }),
		),
		fauxAssistantMessage("Failed publication reported."),
	]);
	await h.session.prompt("Update notes.");
	assert.equal(readFileSync(join(dir, "target.md"), "utf8"), "new\ntail\n");
	assert.equal(readFileSync(join(dir, "new-target.md"), "utf8"), "created");
	assert.equal(readFileSync(join(dir, "n".repeat(250)), "utf8"), "long filename");
	assert.equal(lstatSync(join(dir, "alias.md")).isSymbolicLink(), true);
	assert.equal(lstatSync(join(dir, "target.md")).mode & 0o777, 0o640);
	assert.equal(toolResult(h, "notes").isError, true);
	assert.equal(boundaries(h).length, 0);
	assert.equal(
		readdirSync(dir).some((name) => name.endsWith(".tmp")),
		false,
	);
	const temporary = ".posthorse-98acee24-244c-44d8-b63e-5bc0a66ee690.tmp";
	writeFileSync(join(dir, temporary), "unpublished checkpoint");
	writeFileSync(join(dir, ".posthorse-user.tmp"), "user checkpoint");
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", { op: "list" }),
			fauxToolCall("notes", { op: "search", query: "checkpoint" }),
			fauxToolCall("notes", { op: "list", path: temporary }),
			fauxToolCall("notes", { op: "read", path: temporary }),
		),
		fauxAssistantMessage("Inspected notes."),
	]);
	await h.session.prompt("Find the published checkpoint and inspect the leftover explicitly.");
	const [list, search, selected, read] = toolResults(h.sessionManager, "notes")
		.slice(-4)
		.map(textOf);
	assert.doesNotMatch(requireValue(list), /98acee24/);
	assert.match(requireValue(list), /\.posthorse-user\.tmp/);
	assert.doesNotMatch(requireValue(search), /unpublished checkpoint/);
	assert.match(requireValue(search), /user checkpoint/);
	assert.match(requireValue(selected), /\(no notes in .*\)$/);
	assert.match(requireValue(read), /unpublished checkpoint/);
	assert.equal(readFileSync(join(dir, temporary), "utf8"), "unpublished checkpoint");
});

await test("note publication rejects directory-only symlink targets and traversal through a file", async (t) => {
	const h = await fixture(t);
	const dir = join(h.cwd, ".pi", "notes");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "blocker"), "REGULAR_FILE");
	writeFileSync(join(dir, "protected.md"), "ORIGINAL_BYTES");
	symlinkSync("missing-directory/", join(dir, "directory-link.md"));
	symlinkSync("blocker/../protected.md", join(dir, "file-parent-link.md"));
	h.faux.setResponses([
		toolTurn(
			fauxToolCall("notes", {
				op: "write",
				path: "directory-link.md",
				content: "MUST_NOT_CREATE",
			}),
			fauxToolCall("notes", {
				op: "write",
				path: "file-parent-link.md",
				content: "MUST_NOT_REPLACE",
			}),
			fauxToolCall("new_context", { handoff: "MUST_NOT_COMMIT" }),
		),
		fauxAssistantMessage("Both publication failures reported."),
	]);
	await h.session.prompt("Check malformed note links.");
	const failures = toolResults(h.sessionManager, "notes");
	assert.equal(failures.length, 2);
	assert.ok(failures.every((message) => message.isError));
	assert.equal(existsSync(join(dir, "missing-directory")), false);
	assert.equal(readFileSync(join(dir, "protected.md"), "utf8"), "ORIGINAL_BYTES");
	assert.equal(readFileSync(join(dir, "blocker"), "utf8"), "REGULAR_FILE");
	assert.ok(lstatSync(join(dir, "directory-link.md")).isSymbolicLink());
	assert.ok(lstatSync(join(dir, "file-parent-link.md")).isSymbolicLink());
	assert.equal(boundaries(h).length, 0);
	assert.ok(!readdirSync(dir).some((name) => name.startsWith(".posthorse-")));
});
