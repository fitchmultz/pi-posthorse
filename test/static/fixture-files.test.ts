import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { gitFixtureEnv, retainFile, retainSession, runFixtureGit } from "../fixture-files.ts";
import { executeFixtureTool, loadFixture, record, requireValue } from "../harness.ts";
import { isolateAgentDir } from "../host-helpers.ts";
import { indexedBranch, run, setup } from "../posthorse-helpers.ts";
import { fixtureResult } from "../results.ts";

await test("retainFile and retainSession isolate matching basenames, disambiguate repeated phases, and write snapshot fallbacks", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-evidence-test-")));
	const previousEvidence = process.env["PI_COMPAT_EVIDENCE_DIR"];
	const evidenceDir = join(dir, "evidence");
	process.env["PI_COMPAT_EVIDENCE_DIR"] = evidenceDir;
	t.after(() => {
		if (previousEvidence === undefined) {
			delete process.env["PI_COMPAT_EVIDENCE_DIR"];
		} else {
			process.env["PI_COMPAT_EVIDENCE_DIR"] = previousEvidence;
		}
		rmSync(dir, { recursive: true, force: true });
	});

	const rootA = join(dir, "a", "project");
	const rootB = join(dir, "b", "project");
	mkdirSync(rootA, { recursive: true });
	mkdirSync(rootB, { recursive: true });

	const fileA = join(rootA, "journal.jsonl");
	const fileB = join(rootB, "journal.jsonl");
	writeFileSync(fileA, "root-a-v1\n");
	writeFileSync(fileB, "root-b-v1\n");

	retainFile(rootA, fileA, "final");
	retainFile(rootB, fileB, "final");

	const subdirs = readdirSync(evidenceDir).toSorted();
	assert.equal(subdirs.length, 2, "distinct roots sharing a basename must not collide");
	for (const subdir of subdirs) {
		assert.match(subdir, /^project-[0-9a-f]{12}$/u);
	}
	const retainedContents = subdirs
		.map((subdir) => readFileSync(join(evidenceDir, subdir, "final-journal.jsonl"), "utf8"))
		.toSorted();
	assert.deepEqual(retainedContents, ["root-a-v1\n", "root-b-v1\n"]);

	// Repeated retentions of the same (root, file, phase) append incrementing suffixes without overwriting.
	writeFileSync(fileA, "rewrite-1\n");
	retainFile(rootA, fileA, "before-rewrite");
	writeFileSync(fileA, "rewrite-2\n");
	retainFile(rootA, fileA, "before-rewrite");
	writeFileSync(fileA, "rewrite-3\n");
	retainFile(rootA, fileA, "before-rewrite");

	const rootASubdir = subdirs.find(
		(subdir) =>
			readFileSync(join(evidenceDir, subdir, "final-journal.jsonl"), "utf8") ===
			"root-a-v1\n",
	);
	assert.ok(rootASubdir !== undefined);
	const rootAEvidence = join(evidenceDir, rootASubdir);
	assert.equal(
		readFileSync(join(rootAEvidence, "before-rewrite-journal.jsonl"), "utf8"),
		"rewrite-1\n",
	);
	assert.equal(
		readFileSync(join(rootAEvidence, "before-rewrite-2-journal.jsonl"), "utf8"),
		"rewrite-2\n",
	);
	assert.equal(
		readFileSync(join(rootAEvidence, "before-rewrite-3-journal.jsonl"), "utf8"),
		"rewrite-3\n",
	);

	// retainSession copies on-disk journals with disambiguation and falls back to snapshots when missing.
	const sessionFile = join(rootA, "session.jsonl");
	writeFileSync(sessionFile, '{"version":1}\n');
	const onDiskSession = {
		getSessionFile: () => sessionFile,
		getHeader: () => ({ id: "disk-1" }),
		getEntries: () => [],
	};
	retainSession(rootA, onDiskSession, "session");
	writeFileSync(sessionFile, '{"version":2}\n');
	retainSession(rootA, onDiskSession, "session");
	assert.equal(
		readFileSync(join(rootAEvidence, "session-session.jsonl"), "utf8"),
		'{"version":1}\n',
	);
	assert.equal(
		readFileSync(join(rootAEvidence, "session-2-session.jsonl"), "utf8"),
		'{"version":2}\n',
	);

	const missingPath = join(rootA, "not-written-yet.jsonl");
	retainSession(
		rootA,
		{
			getSessionFile: () => undefined,
			getHeader: () => ({ id: "mem-1" }),
			getEntries: () => [{ id: "e1" }],
		},
		"snapshot",
	);
	retainSession(
		rootA,
		{
			getSessionFile: () => missingPath,
			getHeader: () => ({ id: "pending-1" }),
			getEntries: () => [{ id: "e2" }],
		},
		"snapshot",
	);
	const inMemorySnapshot: unknown = JSON.parse(
		readFileSync(join(rootAEvidence, "snapshot.native-session.snapshot.json"), "utf8"),
	);
	const missingFileSnapshot: unknown = JSON.parse(
		readFileSync(join(rootAEvidence, "snapshot-2.native-session.snapshot.json"), "utf8"),
	);
	assert.deepEqual(inMemorySnapshot, {
		kind: "native session snapshot (no on-disk journal)",
		persistence: "in-memory",
		sessionFile: null,
		header: { id: "mem-1" },
		entries: [{ id: "e1" }],
	});
	assert.deepEqual(missingFileSnapshot, {
		kind: "native session snapshot (no on-disk journal)",
		persistence: "journal not yet on disk",
		sessionFile: missingPath,
		header: { id: "pending-1" },
		entries: [{ id: "e2" }],
	});
});

await test("executeFixtureTool and run generate unique monotonic toolCallIds by default while honoring explicit overrides", async () => {
	const started: string[] = [];
	const executed: string[] = [];
	const ended: string[] = [];
	const loaded = await loadFixture((pi) => {
		pi.on("tool_execution_start", (event) => {
			started.push(event.toolCallId);
		});
		pi.on("tool_execution_end", (event) => {
			ended.push(event.toolCallId);
		});
		pi.registerTool({
			name: "probe",
			label: "Probe",
			description: "Records toolCallId",
			parameters: Type.Object({}),
			async execute(id) {
				executed.push(id);
				await Promise.resolve();
				return { content: [{ type: "text", text: id }], details: undefined };
			},
		});
	});

	const concurrent = await Promise.all([
		executeFixtureTool(loaded.extension, "probe", {}, {}),
		executeFixtureTool(loaded.extension, "probe", {}, {}),
		executeFixtureTool(loaded.extension, "probe", {}, {}),
	]);
	const directIds = concurrent.map((result) => {
		const block = result.content[0];
		assert.ok(block?.type === "text");
		return block.text;
	});
	assert.equal(new Set(directIds).size, 3);
	for (const id of directIds) {
		assert.match(id, /^call-\d+$/u);
	}
	assert.deepEqual(started, directIds);
	assert.deepEqual(executed, directIds);
	assert.deepEqual(ended, directIds);

	const explicit = await executeFixtureTool(
		loaded.extension,
		"probe",
		{},
		{},
		{ id: "explicit-1" },
	);
	assert.deepEqual(explicit.content, [{ type: "text", text: "explicit-1" }]);

	const runIds: string[] = [];
	const probeTools = new Map([
		[
			"probe",
			{
				execute: (
					id: string | undefined,
					params: Readonly<Record<string, unknown>>,
					signal: AbortSignal | undefined,
					context: unknown,
				) =>
					executeFixtureTool(loaded.extension, "probe", params, context, {
						id,
						signal,
					}).then((res) => {
						const block = res.content[0];
						if (block?.type === "text") {
							runIds.push(block.text);
						}
						return res;
					}),
			},
		],
	]);
	const { tools, context } = await setup();
	await Promise.all([
		run(probeTools, "probe", {}, context),
		run(probeTools, "probe", {}, context),
		run(probeTools, "probe", {}, context),
	]);
	assert.equal(new Set(runIds).size, 3);
	for (const id of runIds) {
		assert.match(id, /^call-\d+$/u);
	}
	const explicitRun = await run(
		probeTools,
		"probe",
		{},
		context,
		new AbortController().signal,
		"explicit-run-id",
	);
	assert.deepEqual(explicitRun.content, [{ type: "text", text: "explicit-run-id" }]);

	const budgetResults = await Promise.all([
		run(tools, "get_context_remaining", {}, context),
		run(tools, "get_context_remaining", {}, context),
	]);
	assert.equal(budgetResults.length, 2);
});

await test("explicit call ids match turn_end verbatim and auto-generated ids are not aliased to 'id'", async () => {
	const { handlers, tools, context } = await setup();
	const signal = new AbortController().signal;

	// An auto-generated call must not silently match a hardcoded placeholder "id".
	await run(tools, "new_context", { handoff: "auto only" }, context, signal);
	const unmatched = requireValue(handlers.get("turn_end"))(
		{
			message: { role: "assistant", stopReason: "toolUse", content: [] },
			toolResults: [{ toolName: "new_context", toolCallId: "id" }],
			entries: [],
			continue: true,
			outcome: "completed",
			context: { pendingMessages: [] },
		},
		context,
	);
	assert.equal(unmatched, undefined);

	// Concurrent explicit "id" + auto-generated id preserves exact matching on "id".
	await Promise.all([
		run(tools, "new_context", { handoff: "first explicit id" }, context, signal, "id"),
		run(tools, "new_context", { handoff: "second auto id" }, context, signal),
	]);
	const drafts = record(
		requireValue(handlers.get("turn_end"))(
			{
				message: { role: "assistant", stopReason: "toolUse" },
				toolResults: [{ toolName: "new_context", toolCallId: "id" }],
				entries: [],
				continue: true,
				outcome: "completed",
				context: { pendingMessages: [] },
			},
			context,
		),
	);
	assert.ok(Array.isArray(drafts["entries"]));
	assert.equal(record(drafts["entries"][0])["summary"], "first explicit id");
});

await test("indexedBranch preserves explicit null parentId on non-root entries", () => {
	const branch = indexedBranch([
		{ id: "a" },
		{ id: "b", parentId: null },
		{ id: "c" },
	]).getBranch();
	assert.equal(branch.length, 3);
	assert.deepEqual(
		branch.map((entry) => {
			assert.ok(
				typeof entry === "object" && entry !== null && "id" in entry && "parentId" in entry,
			);
			return { id: entry.id, parentId: entry.parentId };
		}),
		[
			{ id: "a", parentId: null },
			{ id: "b", parentId: null },
			{ id: "c", parentId: "b" },
		],
	);
});

await test("fixtureResult requires mimeType on image content blocks", () => {
	const valid = fixtureResult({
		content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
	});
	assert.equal(valid.content.length, 1);

	assert.throws(
		() =>
			fixtureResult({
				content: [{ type: "image", data: "AAAA" }],
			}),
		/Expected a valid Posthorse tool result/u,
	);
});

await test("isolateAgentDir restores PI_CODING_AGENT_DIR in LIFO order for nested calls", async (t) => {
	const original = process.env["PI_CODING_AGENT_DIR"];
	await t.test("nested isolateAgentDir calls unwind in reverse order", (nested) => {
		isolateAgentDir(nested, "/tmp/posthorse-agent-outer");
		assert.equal(process.env["PI_CODING_AGENT_DIR"], "/tmp/posthorse-agent-outer");
		isolateAgentDir(nested, "/tmp/posthorse-agent-inner");
		assert.equal(process.env["PI_CODING_AGENT_DIR"], "/tmp/posthorse-agent-inner");
	});
	assert.equal(process.env["PI_CODING_AGENT_DIR"], original);
});

await test("runFixtureGit and gitFixtureEnv isolate fixture repos from host global Git config and GIT_* overrides", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-git-isolation-")));
	const envKeys = [
		"GIT_CONFIG_GLOBAL",
		"GIT_CONFIG_COUNT",
		"GIT_CONFIG_KEY_0",
		"GIT_CONFIG_VALUE_0",
		"GIT_CONFIG_PARAMETERS",
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_COMMON_DIR",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_TEMPLATE_DIR",
	] as const;
	const previous = new Map<string, string | undefined>(
		envKeys.map((key) => [key, process.env[key]]),
	);
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		rmSync(dir, { recursive: true, force: true });
	});

	const hostileConfig = join(dir, "hostile.gitconfig");
	writeFileSync(
		hostileConfig,
		["[commit]", "\tgpgSign = true", "[gpg]", "\tprogram = /nonexistent-gpg-binary", ""].join(
			"\n",
		),
	);
	const isolatedEnv = gitFixtureEnv({
		...process.env,
		GIT_CONFIG_GLOBAL: hostileConfig,
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "core.hooksPath",
		GIT_CONFIG_VALUE_0: "/nonexistent-hooks",
		GIT_CONFIG_PARAMETERS: "'commit.gpgSign=true'",
		GIT_DIR: "/nonexistent-git-dir",
		GIT_WORK_TREE: "/nonexistent-work-tree",
		GIT_INDEX_FILE: "/nonexistent-index",
		GIT_COMMON_DIR: "/nonexistent-common",
		GIT_OBJECT_DIRECTORY: "/nonexistent-objects",
		GIT_ALTERNATE_OBJECT_DIRECTORIES: "/nonexistent-alt",
		GIT_TEMPLATE_DIR: "/nonexistent-templates",
	});
	assert.equal(isolatedEnv["GIT_CONFIG_GLOBAL"], "/dev/null");
	assert.equal(isolatedEnv["GIT_CONFIG_NOSYSTEM"], "1");
	for (const key of envKeys.slice(1)) {
		assert.equal(isolatedEnv[key], undefined, `${key} must be stripped from fixture git env`);
	}

	process.env["GIT_CONFIG_GLOBAL"] = hostileConfig;
	process.env["GIT_CONFIG_COUNT"] = "1";
	process.env["GIT_CONFIG_KEY_0"] = "core.hooksPath";
	process.env["GIT_CONFIG_VALUE_0"] = "/nonexistent-hooks";
	process.env["GIT_DIR"] = "/nonexistent-git-dir";
	const repo = join(dir, "repo");
	mkdirSync(repo);
	runFixtureGit(["init", "-q"], { cwd: repo });
	runFixtureGit(["commit", "--allow-empty", "-m", "isolated fixture commit"], { cwd: repo });
});
