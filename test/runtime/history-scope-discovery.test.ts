import { strict as assert } from "node:assert";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { test, mock, type TestContext as NodeTestContext } from "node:test";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { FileStatFingerprint } from "../../src/bounded-cache.ts";
import { shortKey } from "../../src/message-text.ts";
import { scopedSessionFiles, type ScopedSessionFile } from "../../src/session-files.ts";
import { membership } from "../../src/session-membership.ts";
import {
	encodedCwd,
	headerReader,
	historyProjectCwd,
	isSubagentFile,
	newestFirst,
	resolveProjectLayout,
} from "../../src/session-project-scope.ts";
import { fixtureAgentDir, requireValue, record, stringValue } from "../harness.ts";
import { type TestContext, emptyProjection, setup, toolText, run } from "../posthorse-helpers.ts";

await test("repeated project searches reuse listings, but discover nested moves and in-place fork changes", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-live-scope-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessions = join(root, "sessions");
	const project = join(sessions, "project");
	const nested = join(sessions, "sibling", "nested");
	mkdirSync(project, { recursive: true });
	mkdirSync(nested, { recursive: true });
	const artifacts = ["background-commands", ".pi-agent-browser-artifacts"].map((name) =>
		join(project, name),
	);
	for (const directory of artifacts) {
		mkdirSync(directory);
	}
	const main = join(project, "main.jsonl");
	const sibling = join(nested, "fork.jsonl");
	const writeFork = () =>
		writeSmallBoundedJournal(
			sibling,
			{ id: "fork", cwd: nested, parentSession: main },
			"f",
			"scope-token fork",
			2_000,
		);
	writeSmallBoundedJournal(main, { id: "main", cwd: root }, "m", "scope-token main", 1_000);
	writeSmallBoundedJournal(sibling, { id: "fork", cwd: nested }, "f", "scope-token fork", 2_000);
	const { tools, context } = await setup();
	assert.equal(getAgentDir(), fixtureAgentDir, "history must not use the caller's Pi cache");
	const ctx = {
		...context,
		cwd: root,
		sessionManager: {
			...context.sessionManager,
			getSessionDir: () => project,
			getSessionFile: () => main,
		},
	};
	const params = { op: "search", query: "scope-token", all: true };
	const search = async () => toolText(await run(tools, "history", params, ctx));
	const listing = mock.method(fsPromises, "readdir");
	const stats = mock.method(fsPromises, "stat");
	syncBuiltinESMExports();
	try {
		const initial = await search();
		assert.ok(existsSync(join(fixtureAgentDir, "cache", "posthorse")));
		assert.match(initial, /scope-token main/u);
		assert.doesNotMatch(initial, /scope-token fork/u);
		assert.equal(
			listing.mock.calls.some(({ arguments: args }) => artifacts.includes(String(args[0]))),
			false,
		);
		listing.mock.resetCalls();
		stats.mock.resetCalls();
		assert.equal(await search(), initial);
		assert.equal(stats.mock.calls.filter(({ arguments: args }) => args[0] === main).length, 1);
		assert.equal(
			listing.mock.calls.some(({ arguments: args }) => args[0] === nested),
			false,
		);
	} finally {
		listing.mock.restore();
		stats.mock.restore();
		syncBuiltinESMExports();
	}
	writeFork();
	const found = await search();
	assert.match(found, /scope-token fork/u);
	const moved = join(sessions, "new-project", "moved.jsonl");
	mkdirSync(join(sessions, "new-project"));
	renameSync(sibling, moved);
	const relocated = await search();
	assert.match(relocated, /scope-token fork/u);
	assert.notEqual(relocated, found);
	rmSync(moved);
	assert.doesNotMatch(await search(), /scope-token fork/u);
	writeFork();
	assert.match(await search(), /scope-token fork/u);
});

async function checkFallbackDiscovery(change: "rewrite" | "remove") {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-sibling-fallback-"));
	try {
		const sessionsRoot = join(root, "sessions");
		const projectCwd = join(root, "work", "shared-proj");
		const staleDir = join(sessionsRoot, "00-stale-copy");
		const activeDir = join(sessionsRoot, "zz-active-project");
		const childDir = join(sessionsRoot, "agent-runs", "deleted-owner-uuid", "run-1");
		mkdirSync(staleDir, { recursive: true });
		mkdirSync(activeDir, { recursive: true });
		mkdirSync(childDir, { recursive: true });

		const staleFile = join(staleDir, "2026-01-01T00-00-00-000Z_stale.jsonl");
		const activeFile = join(activeDir, "2026-01-02T00-00-00-000Z_active.jsonl");
		const childFile = join(childDir, "2026-01-03T00-00-00-000Z_child.jsonl");
		writeFileSync(
			staleFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "stale-1", cwd: projectCwd }),
				JSON.stringify({
					type: "message",
					id: "st-1",
					parentId: null,
					message: { role: "user", content: "FALLBACK_DIR_NEEDLE stale copy" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			activeFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "active-1", cwd: projectCwd }),
				JSON.stringify({
					type: "message",
					id: "ac-1",
					parentId: null,
					message: { role: "user", content: "FALLBACK_DIR_NEEDLE newest active" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			childFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "child-1", cwd: projectCwd }),
				JSON.stringify({
					type: "message",
					id: "ch-1",
					parentId: null,
					message: { role: "user", content: "FALLBACK_DIR_NEEDLE child entry" },
				}),
			].join("\n") + "\n",
		);
		utimesSync(staleFile, 1_700_000_000, 1_700_000_000);
		utimesSync(activeFile, 1_700_000_100, 1_700_000_100);
		utimesSync(childFile, 1_700_000_200, 1_700_000_200);

		const { tools, context: base } = await setup();
		const childCtx: TestContext = {
			...base,
			cwd: projectCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "child-1",
					timestamp: "2026-01-03T00:00:00Z",
					cwd: projectCwd,
				}),
				getSessionDir: () => childDir,
				getSessionFile: () => childFile,
				getSessionId: () => "child-1",
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};
		const search = async () =>
			toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "FALLBACK_DIR_NEEDLE", all: true, limit: 20 },
					childCtx,
				),
			);
		const hits = await search();
		assert.match(hits, /FALLBACK_DIR_NEEDLE newest active/);
		assert.match(hits, /FALLBACK_DIR_NEEDLE child entry/);
		assert.doesNotMatch(hits, /FALLBACK_DIR_NEEDLE stale copy/);

		const active = readFileSync(activeFile, "utf8");
		if (change === "rewrite") {
			// Growing the same inode can change the header, not just append more messages.
			writeFileSync(activeFile, active.replace("shared-proj", "other-project"));
			const rewritten = await search();
			assert.match(rewritten, /FALLBACK_DIR_NEEDLE stale copy/);
			assert.match(rewritten, /FALLBACK_DIR_NEEDLE child entry/);
			assert.doesNotMatch(rewritten, /FALLBACK_DIR_NEEDLE newest active/);
			return;
		}

		// A warm lookup must follow a restored directory and a replaced anchor file.
		rmSync(activeDir, { recursive: true });
		const removed = await search();
		assert.match(removed, /FALLBACK_DIR_NEEDLE stale copy/);
		assert.match(removed, /FALLBACK_DIR_NEEDLE child entry/);
		assert.doesNotMatch(removed, /FALLBACK_DIR_NEEDLE newest active/);

		mkdirSync(activeDir);
		writeFileSync(activeFile, active.replace("newest active", "recreated active"));
		const recreated = await search();
		assert.match(recreated, /FALLBACK_DIR_NEEDLE recreated active/);
		assert.match(recreated, /FALLBACK_DIR_NEEDLE child entry/);
		assert.doesNotMatch(recreated, /FALLBACK_DIR_NEEDLE stale copy/);

		writeFileSync(
			`${activeFile}.new`,
			active
				.replace("shared-proj", "other-project")
				.replace("newest active", "wrong project"),
		);
		renameSync(`${activeFile}.new`, activeFile);
		const replaced = await search();
		assert.match(replaced, /FALLBACK_DIR_NEEDLE stale copy/);
		assert.doesNotMatch(replaced, /FALLBACK_DIR_NEEDLE (?:wrong project|recreated active)/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

await test("agent-runs fallback cwd discovery follows removal and restoration of the selected directory", () =>
	checkFallbackDiscovery("remove"));

await test("agent-runs fallback cwd discovery rechecks a selected journal rewritten in place", () =>
	checkFallbackDiscovery("rewrite"));

type LoggedRgRun = { readonly cwd: string; readonly args: readonly string[] };

function writeRgRecorder(binDir: string): void {
	mkdirSync(binDir, { recursive: true });
	const rgPath = join(binDir, "rg");
	const script = [
		`#!${process.execPath}`,
		'const fs = require("node:fs");',
		'const path = require("node:path");',
		"const argv = process.argv.slice(2);",
		"if (process.env.POSTHORSE_RG_LOG) {",
		'  fs.appendFileSync(process.env.POSTHORSE_RG_LOG, JSON.stringify({ cwd: process.cwd(), args: argv }) + "\\n");',
		"}",
		"const needles = [];",
		'const sep = argv.indexOf("--");',
		"for (let i = 0; i < sep; i++) {",
		'  if (argv[i] === "--regexp" && typeof argv[i + 1] === "string") {',
		"    needles.push(argv[i + 1].toLowerCase());",
		"    i++;",
		"  }",
		"}",
		"const files = sep >= 0 ? argv.slice(sep + 1) : [];",
		"const matched = files.filter((rel) => {",
		"  try {",
		'    const text = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8").toLowerCase();',
		"    return needles.some((needle) => text.includes(needle));",
		"  } catch {",
		"    return false;",
		"  }",
		"});",
		"if (matched.length === 0) process.exit(1);",
		'process.stdout.write(matched.join("\\0"));',
	].join("\n");
	writeFileSync(rgPath, `${script}\n`);
	chmodSync(rgPath, 0o755);
}

function parseLoggedRgRuns(logFile: string): LoggedRgRun[] {
	if (!existsSync(logFile)) {
		return [];
	}
	return readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => {
			const parsed = record(JSON.parse(line));
			const rawArgs = Array.isArray(parsed["args"]) ? parsed["args"] : [];
			return {
				cwd: stringValue(parsed["cwd"]),
				args: rawArgs.filter((item): item is string => typeof item === "string"),
			};
		});
}

function writeSmallBoundedJournal(
	file: string,
	header: { readonly id: string; readonly cwd: string; readonly parentSession?: string },
	entryId: string,
	text: string,
	mtime: number,
): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(
		file,
		[
			JSON.stringify({
				type: "session",
				version: 3,
				timestamp: "2026-03-01T00:00:00Z",
				...header,
			}),
			JSON.stringify({
				type: "message",
				id: entryId,
				parentId: null,
				timestamp: "2026-03-01T00:00:00Z",
				message: { role: "user", content: text },
			}),
		].join("\n") + "\n",
	);
	utimesSync(file, new Date(mtime), new Date(mtime));
}

function writeBoundedHeaderFixture(root: string): {
	readonly canonicalCwd: string;
	readonly canonicalDir: string;
	readonly mainFile: string;
	readonly giantUnforkedSibling: string;
} {
	const sessionsRoot = join(root, "sessions");
	const encodeDir = (cwd: string) =>
		join(sessionsRoot, `--${cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`);
	const canonicalCwd = join(root, "Users", "dev", "Projects", "proj");
	const wtACwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "wt-a");
	const wtBCwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "wt-b");
	const unrelatedCwd = join(root, "Users", "dev", "Projects", "unrelated-giant");
	const canonicalDir = encodeDir(canonicalCwd);
	const wtADir = encodeDir(wtACwd);
	const wtBDir = encodeDir(wtBCwd);
	const unrelatedDir = encodeDir(unrelatedCwd);
	const agentRunsDir = join(sessionsRoot, "agent-runs");

	const mainFile = join(canonicalDir, "2026-03-01T00-00-00-000Z_main.jsonl");
	const forkAFile = join(wtADir, "2026-03-01T01-00-00-000Z_fork-a.jsonl");
	const grandchildBFile = join(wtBDir, "2026-03-01T02-00-00-000Z_grand-b.jsonl");
	const forkSubagentFile = join(
		agentRunsDir,
		"fork-a",
		"run-1",
		"2026-03-01T03-00-00-000Z_fork-sub.jsonl",
	);
	const giantUnforkedSibling = join(
		unrelatedDir,
		"2026-03-01T04-00-00-000Z_giant-unforked.jsonl",
	);

	writeSmallBoundedJournal(
		mainFile,
		{ id: "main", cwd: canonicalCwd },
		"e-main",
		"BOUNDED_HEADER_NEEDLE canonical main",
		1_000,
	);
	writeSmallBoundedJournal(
		forkAFile,
		{ id: "fork-a", cwd: wtACwd, parentSession: mainFile },
		"e-fork-a",
		`BOUNDED_HEADER_NEEDLE worktree fork a ${"p".repeat(4 * 1024 * 1024)}`,
		2_000,
	);
	writeSmallBoundedJournal(
		grandchildBFile,
		{ id: "grand-b", cwd: wtBCwd, parentSession: forkAFile },
		"e-grand-b",
		"BOUNDED_HEADER_NEEDLE grandchild fork b",
		3_000,
	);
	writeSmallBoundedJournal(
		forkSubagentFile,
		{ id: "fork-sub", cwd: wtACwd },
		"e-fork-sub",
		"BOUNDED_HEADER_NEEDLE subagent of fork a",
		4_000,
	);

	// 6 MiB unforked sibling journal with no parentSession in its header ( only unforked body prose).
	mkdirSync(unrelatedDir, { recursive: true });
	const chunkLine =
		JSON.stringify({
			type: "message",
			id: "pad",
			parentId: null,
			message: {
				role: "assistant",
				content: `${"p".repeat(64 * 1024)} BOUNDED_HEADER_NEEDLE unforked sibling body`,
			},
		}) + "\n";
	writeFileSync(
		giantUnforkedSibling,
		JSON.stringify({
			type: "session",
			version: 3,
			id: "giant-unforked",
			timestamp: "2026-03-01T04:00:00Z",
			cwd: unrelatedCwd,
		}) +
			"\n" +
			chunkLine.repeat(96),
	);
	utimesSync(giantUnforkedSibling, new Date(5_000), new Date(5_000));
	assert.ok(statSync(giantUnforkedSibling).size > 6 * 1024 * 1024);

	return {
		canonicalCwd,
		canonicalDir,
		mainFile,
		giantUnforkedSibling: resolve(giantUnforkedSibling),
	};
}

await test("all-session history discovers cross-directory forks via stat-cached 4 KiB header reads without rg or full-scanning unforked multi-MB sibling journals", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-bounded-header-"));
	const savedEnv = {
		PATH: process.env["PATH"],
		PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
		POSTHORSE_RG_LOG: process.env["POSTHORSE_RG_LOG"],
	};
	try {
		const agentWithRg = join(root, "agent-with-rg");
		const agentWithoutRg = join(root, "agent-no-rg");
		const rgLog = join(root, "rg-calls.jsonl");
		mkdirSync(agentWithoutRg, { recursive: true });
		writeRgRecorder(join(agentWithRg, "bin"));
		const fixtureData = writeBoundedHeaderFixture(root);

		const { tools, context: base } = await setup();
		const mainContext: TestContext = {
			...base,
			cwd: fixtureData.canonicalCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "main",
					timestamp: "2026-03-01T00:00:00Z",
					cwd: fixtureData.canonicalCwd,
				}),
				getSessionId: () => "main",
				getSessionDir: () => fixtureData.canonicalDir,
				getSessionFile: () => fixtureData.mainFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};

		const fspOpenPaths: string[] = [];
		const readRequests: Array<{ readonly path: string; readonly length: number }> = [];
		const realFspOpen = fsPromises.open.bind(fsPromises);
		const fspOpenSpy = mock.method(
			fsPromises,
			"open",
			async (...args: Parameters<typeof fsPromises.open>) => {
				const openedPath = resolve(String(args[0]));
				fspOpenPaths.push(openedPath);
				const handle = await realFspOpen(...args);
				const realRead = handle.read.bind(handle);
				mock.method(handle, "read", (...readArgs: Parameters<typeof handle.read>) => {
					const length = readArgs.at(2);
					if (typeof length === "number") {
						readRequests.push({ path: openedPath, length });
					}
					return realRead(...readArgs);
				});
				return handle;
			},
		);
		syncBuiltinESMExports();
		try {
			const giantOpenCount = () =>
				fspOpenPaths.filter((path) => path === fixtureData.giantUnforkedSibling).length;
			const giantReadSizes = () =>
				readRequests
					.filter((entry) => entry.path === fixtureData.giantUnforkedSibling)
					.map((entry) => entry.length);

			process.env["PI_CODING_AGENT_DIR"] = agentWithRg;
			process.env["POSTHORSE_RG_LOG"] = rgLog;

			// Cold scan: reads <= 4 KiB per header (including the 6 MiB unforked sibling) and never runs rg on it.
			const coldHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "BOUNDED_HEADER_NEEDLE", all: true, limit: 20 },
					mainContext,
				),
			);
			assert.match(coldHits, /canonical main/u);
			assert.match(coldHits, /worktree fork a/u);
			assert.match(coldHits, /grandchild fork b/u);
			assert.match(coldHits, /subagent of fork a/u);
			assert.doesNotMatch(coldHits, /unforked sibling body/u);

			const rgRuns = parseLoggedRgRuns(rgLog);
			const first = requireValue(rgRuns[0]);
			assert.ok(first.args.some((arg) => arg.endsWith("_fork-a.jsonl")));
			assert.ok(
				!first.args.some((arg) => arg.endsWith("_main.jsonl")),
				"the newest 4 MiB are checked before prefiltering older sessions",
			);
			assert.ok(
				rgRuns
					.slice(1)
					.some((entry) => entry.args.some((arg) => arg.endsWith("_main.jsonl"))),
			);
			assert.equal(
				rgRuns.some((entry) => entry.args.some((arg) => arg.includes("parentSession"))),
				false,
				"rg must never prefilter sibling archives for parentSession",
			);
			assert.equal(
				rgRuns.some((entry) =>
					entry.args.some(
						(arg) => resolve(entry.cwd, arg) === fixtureData.giantUnforkedSibling,
					),
				),
				false,
				"rg must never scan unrelated unforked sibling session files",
			);
			assert.equal(
				giantOpenCount(),
				1,
				"cold header read opens unforked sibling once and sessionLines never reopens it",
			);
			assert.deepEqual(giantReadSizes(), [4096]);

			// Warm scan with unchanged (mtimeMs, size): 0 opens and 0 header reads.
			fspOpenPaths.length = 0;
			readRequests.length = 0;
			const warmHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "BOUNDED_HEADER_NEEDLE", all: true, limit: 20 },
					mainContext,
				),
			);
			assert.equal(warmHits, coldHits);
			assert.equal(
				giantOpenCount(),
				0,
				"stat-cached header read performs 0 opens on repeat calls",
			);
			assert.deepEqual(giantReadSizes(), []);

			// Without rg at all (and with invalidated mtime), discovery still finds all forks and reads <= 4 KiB.
			utimesSync(fixtureData.giantUnforkedSibling, new Date(9_000), new Date(9_000));
			process.env["PATH"] = "";
			process.env["PI_CODING_AGENT_DIR"] = agentWithoutRg;
			delete process.env["POSTHORSE_RG_LOG"];
			fspOpenPaths.length = 0;
			readRequests.length = 0;
			const noRgHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "BOUNDED_HEADER_NEEDLE", all: true, limit: 20 },
					mainContext,
				),
			);
			assert.equal(noRgHits, coldHits);
			assert.equal(giantOpenCount(), 1);
			assert.deepEqual(giantReadSizes(), [4096]);
		} finally {
			fspOpenSpy.mock.restore();
			syncBuiltinESMExports();
		}
	} finally {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		rmSync(root, { recursive: true, force: true });
	}
});

await test("cached sibling layout invalidates on ancestor rewrite, empty session ids are ignored, and newestFirst ties use code-unit order", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-imp091-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionsRoot = join(root, "sessions");
	const projectA = join(root, "proj-a");
	const projectB = join(root, "proj-b");
	const dirA = join(sessionsRoot, encodedCwd(projectA));
	const dirB = join(sessionsRoot, encodedCwd(projectB));
	const runDir = join(sessionsRoot, "agent-runs", "fork-owner", "run-1");
	mkdirSync(dirA, { recursive: true });
	mkdirSync(dirB, { recursive: true });
	mkdirSync(runDir, { recursive: true });

	const grandparent = join(dirA, "gp.jsonl");
	const owner = join(dirB, "fork-owner.jsonl");
	const child = join(runDir, "child.jsonl");
	const emptyIdFile = join(dirA, "empty-id.jsonl");
	writeFileSync(
		grandparent,
		`${JSON.stringify({ type: "session", version: 3, id: "gp", cwd: projectA })}\n`,
	);
	writeFileSync(
		owner,
		`${JSON.stringify({ type: "session", version: 3, id: "fork-owner", cwd: projectB, parentSession: grandparent })}\n`,
	);
	writeFileSync(
		child,
		`${JSON.stringify({ type: "session", version: 3, id: "child", cwd: projectB })}\n`,
	);
	writeFileSync(
		emptyIdFile,
		`${JSON.stringify({ type: "session", version: 3, id: "", cwd: projectA })}\n`,
	);

	// Empty session id must be rejected by parseHeaderLine.
	assert.equal(await headerReader()(emptyIdFile), undefined);

	// Resolve and warm cached sibling layout (projectCwd comes from grandparent = projectA).
	const firstLayout = await resolveProjectLayout(
		{ dir: runDir, cwd: projectB, currentFile: child },
		headerReader(),
	);
	assert.equal(firstLayout.projectCwd, resolve(projectA));
	assert.ok(firstLayout.ancestorFiles.includes(resolve(grandparent)));

	// Rewrite grandparent in-place (not the anchorFile!) to change its cwd to projectB.
	const updatedCwd = join(root, "proj-updated");
	writeFileSync(
		grandparent,
		`${JSON.stringify({ type: "session", version: 3, id: "gp", cwd: updatedCwd })}\n`,
	);
	utimesSync(grandparent, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));

	const refreshedLayout = await resolveProjectLayout(
		{ dir: runDir, cwd: projectB, currentFile: child },
		headerReader(),
	);
	assert.equal(refreshedLayout.projectCwd, resolve(updatedCwd));

	// Deterministic code-unit tie-breaking in newestFirst: "Z.jsonl" (0x5a) < "a.jsonl" (0x61).
	const zFile = join(dirA, "Z.jsonl");
	const aFile = join(dirA, "a.jsonl");
	writeFileSync(zFile, "");
	writeFileSync(aFile, "");
	const sameTime = new Date(1_700_000_000_000);
	utimesSync(zFile, sameTime, sameTime);
	utimesSync(aFile, sameTime, sameTime);
	const ordered = await newestFirst([aFile, zFile]);
	assert.deepEqual(
		ordered.map((item) => item.file),
		[zFile, aFile],
	);

	// Fallback owner layout terminating at another run P must still fingerprint P so rewriting P
	// to point to project A invalidates the cached layout immediately.
	const parentRunDir = join(sessionsRoot, "agent-runs", "prior-owner", "run-0");
	const childRun2Dir = join(sessionsRoot, "agent-runs", "fork-from-run", "run-1");
	mkdirSync(parentRunDir, { recursive: true });
	mkdirSync(childRun2Dir, { recursive: true });
	const mainA = join(dirA, "main-a.jsonl");
	const runP = join(parentRunDir, "run-p.jsonl");
	const ownerB = join(dirB, "fork-from-run.jsonl");
	const child2 = join(childRun2Dir, "child-2.jsonl");
	writeFileSync(
		mainA,
		`${JSON.stringify({ type: "session", version: 3, id: "main-a", cwd: projectA })}\n`,
	);
	writeFileSync(
		runP,
		`${JSON.stringify({ type: "session", version: 3, id: "run-p", cwd: projectB })}\n`,
	);
	writeFileSync(
		ownerB,
		`${JSON.stringify({ type: "session", version: 3, id: "fork-from-run", cwd: projectB, parentSession: runP })}\n`,
	);
	writeFileSync(
		child2,
		`${JSON.stringify({ type: "session", version: 3, id: "child-2", cwd: projectB })}\n`,
	);

	const fallbackWarm = await resolveProjectLayout(
		{ dir: childRun2Dir, cwd: projectB, currentFile: child2 },
		headerReader(),
	);
	assert.equal(fallbackWarm.projectCwd, resolve(projectB));

	// Rewrite traversed run P in place so it now descends from mainA (project A).
	writeFileSync(
		runP,
		`${JSON.stringify({ type: "session", version: 3, id: "run-p", cwd: projectB, parentSession: mainA })}\n`,
	);
	utimesSync(runP, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));

	const afterRunRewrite = await resolveProjectLayout(
		{ dir: childRun2Dir, cwd: projectB, currentFile: child2 },
		headerReader(),
	);
	assert.equal(afterRunRewrite.projectCwd, resolve(projectA));
	assert.equal(afterRunRewrite.projectDir, resolve(dirA));
});

await test("membership preserves a main session forked from its own child run while excluding true parentSession cycles", async () => {
	const projectCwd = "/tmp/posthorse-membership-proj";
	const mainFile = "/tmp/posthorse-membership-sessions/main.jsonl";
	const childRunFile = "/tmp/posthorse-membership-sessions/agent-runs/main-id/run-1/child.jsonl";
	const cycleA = "/tmp/posthorse-membership-sessions/cycle-a.jsonl";
	const cycleB = "/tmp/posthorse-membership-sessions/cycle-b.jsonl";

	const headers = new Map([
		[resolve(mainFile), { id: "main-id", cwd: projectCwd, parentSession: childRunFile }],
		[resolve(childRunFile), { id: "child-id", cwd: "/tmp/other-cwd" }],
		[resolve(cycleA), { id: "cycle-a", cwd: projectCwd, parentSession: cycleB }],
		[resolve(cycleB), { id: "cycle-b", cwd: projectCwd, parentSession: cycleA }],
	]);
	const makeBelongs = () =>
		membership({
			cwd: projectCwd,
			readHeader: async (file) => headers.get(resolve(file)),
			ownerOf: (file) =>
				resolve(file) === resolve(childRunFile)
					? { kind: "file", file: mainFile }
					: undefined,
		});

	// Starting from the main session first: main falls back to its own cwd (true), child inherits it (true).
	const fromMain = makeBelongs();
	assert.equal(await fromMain(mainFile), true);
	assert.equal(await fromMain(childRunFile), true);

	// Starting from the child run first: same result (order-independent).
	const fromChild = makeBelongs();
	assert.equal(await fromChild(childRunFile), true);
	assert.equal(await fromChild(mainFile), true);

	// True parentSession <-> parentSession cycle stays excluded.
	const forCycle = makeBelongs();
	assert.equal(await forCycle(cycleA), false);
	assert.equal(await forCycle(cycleB), false);

	// Multi-owner cycle (A -> runB -> B -> runA -> A, only A matches projectCwd) must be
	// completely order-independent across all four starting journals.
	const ownerA = "/tmp/posthorse-membership-sessions/multi-a.jsonl";
	const ownerB = "/tmp/posthorse-membership-sessions/multi-b.jsonl";
	const runA = "/tmp/posthorse-membership-sessions/agent-runs/multi-a/run-1/child.jsonl";
	const runB = "/tmp/posthorse-membership-sessions/agent-runs/multi-b/run-1/child.jsonl";
	const multiHeaders = new Map([
		[resolve(ownerA), { id: "multi-a", cwd: projectCwd, parentSession: runB }],
		[resolve(runB), { id: "run-b", cwd: "/tmp/other-cwd" }],
		[resolve(ownerB), { id: "multi-b", cwd: "/tmp/other-cwd", parentSession: runA }],
		[resolve(runA), { id: "run-a", cwd: "/tmp/other-cwd" }],
	]);
	const makeMulti = () =>
		membership({
			cwd: projectCwd,
			readHeader: async (file) => multiHeaders.get(resolve(file)),
			ownerOf: (file) => {
				if (resolve(file) === resolve(runA)) {
					return { kind: "file", file: ownerA };
				}
				if (resolve(file) === resolve(runB)) {
					return { kind: "file", file: ownerB };
				}
				return;
			},
		});
	const journals = [ownerA, runB, ownerB, runA] as const;
	const byStart = await Promise.all(
		journals.map(async (first) => {
			const belongs = makeMulti();
			await belongs(first);
			return Promise.all(journals.map((file) => belongs(file)));
		}),
	);
	for (const results of byStart) {
		assert.deepEqual(results, [true, true, true, true]);
	}
});

await test("EACCES/EPERM discovery errors in sibling or agent-runs dirs do not abort project history search", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-eacces-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionsRoot = join(root, "sessions");
	const projectDir = join(sessionsRoot, encodedCwd(root));
	const agentRunsDir = join(sessionsRoot, "agent-runs");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(agentRunsDir, { recursive: true });
	const mainFile = join(projectDir, "main.jsonl");
	writeFileSync(
		mainFile,
		`${JSON.stringify({ type: "session", version: 3, id: "main", cwd: root })}\n`,
	);

	const realReaddir = fsPromises.readdir.bind(fsPromises);
	const spy = t.mock.method(
		fsPromises,
		"readdir",
		async (...args: Parameters<typeof fsPromises.readdir>) => {
			const target = String(args[0]);
			if (target === sessionsRoot || target === agentRunsDir) {
				throw Object.assign(new Error("permission denied"), { code: "EACCES" });
			}
			return realReaddir(...args);
		},
	);
	syncBuiltinESMExports();
	try {
		const found: string[] = [];
		for await (const item of scopedSessionFiles({
			dir: projectDir,
			cwd: root,
			currentFile: mainFile,
			currentSessionId: "main",
		})) {
			found.push(item.file);
		}
		assert.deepEqual(found, [resolve(mainFile)]);

		// Also verify agent-run sibling layout fallback ignores EPERM on sessionsRoot.
		const childDir = join(agentRunsDir, "missing-owner", "run-1");
		mkdirSync(childDir, { recursive: true });
		const childFile = join(childDir, "child.jsonl");
		writeFileSync(
			childFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", cwd: root })}\n`,
		);
		const layout = await resolveProjectLayout(
			{ dir: childDir, cwd: root, currentFile: childFile },
			headerReader(),
		);
		assert.equal(layout.projectCwd, resolve(root));
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("ordinary sessions under an ancestor folder named agent-runs are not misclassified as subagent trees", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-ancestor-ar-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const projectCwd = join(root, "workspace");
	const sessionsRoot = join(root, "agent-runs", ".pi", "sessions");
	const projectDir = join(sessionsRoot, encodedCwd(projectCwd));
	mkdirSync(projectDir, { recursive: true });
	const mainFile = join(projectDir, "main.jsonl");
	writeFileSync(
		mainFile,
		`${JSON.stringify({ type: "session", version: 3, id: "main", cwd: projectCwd })}\n`,
	);

	const layout = await resolveProjectLayout(
		{ dir: projectDir, cwd: projectCwd, currentFile: mainFile },
		headerReader(),
	);
	assert.equal(layout.projectDir, resolve(projectDir));
	assert.equal(layout.sessionsRoot, resolve(sessionsRoot));
	assert.equal(layout.currentRunOwnerId, undefined);
	assert.equal(isSubagentFile(mainFile, layout), false);

	const found: Array<{ file: string; subagent: boolean }> = [];
	for await (const item of scopedSessionFiles({
		dir: projectDir,
		cwd: projectCwd,
		currentFile: mainFile,
		currentSessionId: "main",
	})) {
		found.push({ file: item.file, subagent: item.subagent });
	}
	assert.deepEqual(found, [{ file: resolve(mainFile), subagent: false }]);
});

function discoveryFixture(t: NodeTestContext) {
	const root = mkdtempSync(join(tmpdir(), "posthorse-discovery-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessions = join(root, "sessions");
	const cwd = join(root, "app");
	const dir = join(sessions, encodedCwd(cwd));
	const runs = join(sessions, "agent-runs");
	const write = (
		file: string,
		id: string,
		options: { cwd?: string; parentSession?: string; bom?: boolean } = {},
	) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			`${options.bom === true ? "\uFEFF" : ""}${JSON.stringify({
				type: "session",
				version: 3,
				id,
				cwd: options.cwd ?? cwd,
				parentSession: options.parentSession,
			})}\n`,
		);
		return file;
	};
	return { root, sessions, cwd, dir, runs, write };
}

async function listScope(
	...args: Parameters<typeof scopedSessionFiles>
): Promise<ScopedSessionFile[]> {
	const files: ScopedSessionFile[] = [];
	for await (const file of scopedSessionFiles(...args)) {
		files.push(file);
	}
	return files;
}

await test("a detached current journal does not make its agent runs visible in the destination project", async (t) => {
	const { root, sessions, dir, cwd, runs, write } = discoveryFixture(t);
	const main = write(join(dir, "main.jsonl"), "other");
	const original = write(join(sessions, "original", "old.jsonl"), "old", { cwd: root });
	const child = write(join(runs, "old", "run", "child.jsonl"), "child");
	const launch = {
		dir: dirname(original),
		cwd: root,
		currentFile: original,
		currentSessionId: "old",
	};
	assert.ok((await listScope(launch)).some(({ file }) => file === child));
	const detached = { dir, cwd, currentSessionId: "old", detachedCurrentFile: original };
	assert.deepEqual(
		new Set((await listScope(detached)).map(({ file }) => file)),
		new Set([main, original]),
	);
	assert.deepEqual(
		await listScope({ ...detached, fileKey: shortKey("agent-runs/old/run/child.jsonl") }),
		[],
	);
});

await test("nested owner cycles cannot permanently hide journals queried while the cycle is active", async () => {
	const cwd = resolve("project");
	const other = resolve("other-project");
	const r2 = resolve("r2");
	const r3 = resolve("r3");
	const r5 = resolve("r5");
	const m0 = resolve("m0");
	const m1 = resolve("m1");
	const files = [r2, r3, r5, m0, m1];
	const headers = new Map([
		[r2, { id: "r2", cwd, parentSession: r3 }],
		[r3, { id: "r3", cwd: other }],
		[r5, { id: "r5", cwd: other }],
		[m0, { id: "m0", cwd: other, parentSession: r5 }],
		[m1, { id: "m1", cwd: other, parentSession: r5 }],
	]);
	const owners = new Map([
		[r2, m1],
		[r3, m0],
		[r5, r2],
	]);
	for (const first of files) {
		const belongs = membership({
			cwd,
			readHeader: async (file) => headers.get(file),
			ownerOf: (file) => {
				const owner = owners.get(file);
				return owner === undefined ? undefined : { kind: "file", file: owner };
			},
		});
		assert.equal(await belongs(first), true);
		for (const file of files) {
			assert.equal(await belongs(file), true, `${file} after ${first}`);
		}
	}
});

await test("sibling discovery ignores the shared blob tree, including when a run resolves its owner", async (t) => {
	const { sessions, runs, cwd, write } = discoveryFixture(t);
	const owner = write(join(sessions, "custom-project", "owner.jsonl"), "owner");
	write(join(sessions, "blobs", "capture.jsonl"), "not-a-journal");
	const child = write(join(runs, "owner", "run", "child.jsonl"), "child");
	const readdir = t.mock.method(fsPromises, "readdir");
	syncBuiltinESMExports();
	try {
		assert.equal(
			(await resolveProjectLayout({ dir: dirname(child), cwd }, headerReader())).projectDir,
			dirname(owner),
		);
		assert.ok(
			(await listScope({ dir: dirname(owner), cwd })).some(({ file }) => file === child),
		);
		assert.ok(
			readdir.mock.calls.every(({ arguments: [dir] }) => dir !== join(sessions, "blobs")),
		);
	} finally {
		readdir.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("agent-run layout notices a late owner and a restored parent in existing sibling directories", async (t) => {
	const { sessions, runs, cwd, write } = discoveryFixture(t);
	const child = write(join(runs, "owner", "run", "child.jsonl"), "child");
	const fallbackDir = join(sessions, "fallback");
	const ownerDir = join(sessions, "owning");
	const parent = join(sessions, "original", "parent.jsonl");
	mkdirSync(ownerDir);
	mkdirSync(dirname(parent));
	write(join(fallbackDir, "fallback.jsonl"), "fallback");
	const lookup = () => resolveProjectLayout({ dir: dirname(child), cwd }, headerReader());
	assert.equal((await lookup()).projectDir, fallbackDir);
	write(join(ownerDir, "owner.jsonl"), "owner", { parentSession: parent });
	assert.equal((await lookup()).projectDir, ownerDir);
	write(parent, "parent");
	assert.equal((await lookup()).projectDir, dirname(parent));
});

await test("run tagging handles direct owner children and nested main layouts without treating custom ancestors as runs", async (t) => {
	const { root, dir, runs, sessions, cwd, write } = discoveryFixture(t);
	const main = write(join(dir, "main.jsonl"), "owner");
	const current = write(join(runs, "owner", "direct.jsonl"), "direct");
	const layout = await resolveProjectLayout(
		{ dir: dirname(current), cwd, currentFile: current },
		headerReader(),
	);
	assert.equal(layout.sessionsRoot, sessions);
	assert.equal(layout.currentRunOwnerId, "owner");
	assert.equal(isSubagentFile(current, layout), true);
	const custom = write(
		join(root, "unrelated", "agent-runs", "repo", "journals", "main.jsonl"),
		"custom",
	);
	const customLayout = await resolveProjectLayout(
		{ dir: dirname(custom), cwd, currentFile: custom },
		headerReader(),
	);
	assert.equal(customLayout.currentRunOwnerId, undefined);
	assert.equal(isSubagentFile(custom, customLayout), false);
	const nested = write(join(dir, "nested-main", "fork.jsonl"), "fork", {
		parentSession: main,
		bom: true,
	});
	const readHeader = headerReader();
	assert.equal((await readHeader(nested))?.id, "fork");
	const forkLayout = await resolveProjectLayout(
		{ dir: dirname(nested), cwd, currentFile: nested },
		readHeader,
	);
	assert.equal(forkLayout.projectDir, dir);
	assert.equal(forkLayout.localDir, dirname(nested));
	assert.equal(isSubagentFile(nested, forkLayout), false);
	assert.equal(isSubagentFile(join(dirname(nested), "sub", "child.jsonl"), forkLayout), true);
});

await test("newestFirst skips inaccessible journals without suppressing aborts", async (t) => {
	const { dir, write } = discoveryFixture(t);
	const good = write(join(dir, "good.jsonl"), "good");
	const bad = write(join(dir, "bad.jsonl"), "bad");
	const { stat } = fsPromises;
	let failure: Error = Object.assign(new Error("denied"), { code: "EPERM" });
	const spy = t.mock.method(fsPromises, "stat", async (...args: Parameters<typeof stat>) => {
		if (args[0] === bad) {
			throw failure;
		}
		return stat(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.deepEqual(
			(await newestFirst([bad, good])).map(({ file }) => file),
			[good],
		);
		failure = new DOMException("aborted", "AbortError");
		await assert.rejects(newestFirst([bad, good]), failure);
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("a keyed agent run tests every matching owner before opening any sibling project", async (t) => {
	const { dir, sessions, runs, cwd, root, write } = discoveryFixture(t);
	write(join(dir, "00-owner-copy.jsonl"), "owner", { cwd: root });
	write(join(dir, "99-owner-main.jsonl"), "owner");
	const sibling = dirname(
		write(join(sessions, "irrelevant", "unrelated.jsonl"), "other", { cwd: root }),
	);
	const child = write(join(runs, "owner", "run", "child.jsonl"), "child");
	const scope = { dir, cwd };
	assert.ok((await listScope(scope)).some(({ file }) => file === child));
	const stats = t.mock.method(fsPromises, "stat");
	syncBuiltinESMExports();
	try {
		const layout = await resolveProjectLayout(scope, headerReader());
		const alias = process.platform === "win32" ? sessions.toUpperCase() : sessions + sep;
		for (const sessionsRoot of [sessions, alias]) {
			const [found] = await listScope(
				{ ...scope, fileKey: shortKey("agent-runs/owner/run/child.jsonl") },
				undefined,
				{ ...layout, sessionsRoot },
			);
			assert.equal(found?.file, child);
		}
		assert.ok(stats.mock.calls.every(({ arguments: [path] }) => path !== sibling));
	} finally {
		stats.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("cold keyed fork membership reads its owner candidates in a batch", async (t) => {
	const { dir, runs, cwd, write } = discoveryFixture(t);
	const child = write(join(runs, "owner", "run", "child.jsonl"), "child");
	for (let i = 0; i < 8; i++) {
		write(join(dir, `candidate-${i}.jsonl`), `candidate-${i}`);
	}
	write(join(dir, "owner.jsonl"), "owner");
	const fork = write(join(dir, "fork.jsonl"), "fork", { parentSession: child });
	const headers = headerReader();
	let active = 0;
	let max = 0;
	const readHeader = async (file: string) => {
		active++;
		max = Math.max(max, active);
		try {
			return await headers(file);
		} finally {
			active--;
		}
	};
	const [found] = await listScope(
		{ dir, cwd, fileKey: shortKey("fork.jsonl") },
		{ known: new Map(), readHeader },
	);
	assert.equal(found?.file, fork);
	assert.ok(max > 1, `only ${max} header read in flight`);
});

await test("project membership and launch resolution recognize symlinked cwd aliases", async (t) => {
	const { root, dir, cwd, write } = discoveryFixture(t);
	mkdirSync(join(cwd, "sub"), { recursive: true });
	const alias = join(root, "link");
	symlinkSync(cwd, alias, "junction");
	assert.equal(historyProjectCwd(cwd, alias), cwd);
	assert.equal(historyProjectCwd(cwd, join(alias, "sub")), cwd);
	assert.equal(historyProjectCwd(alias, cwd), alias);
	const main = write(join(dir, "main.jsonl"), "main");
	const belongs = membership({
		cwd: alias,
		readHeader: headerReader(),
		ownerOf: () => undefined,
	});
	assert.equal(await belongs(main), true);
	const localBelongs = membership({
		cwd: root,
		localCwd: alias,
		readHeader: headerReader(),
		ownerOf: () => undefined,
	});
	assert.equal(await localBelongs(main), true);
});

await test("a missing subdirectory of a symlinked launch path keeps the launch project", (t) => {
	const { root, cwd } = discoveryFixture(t);
	mkdirSync(join(cwd, "old"), { recursive: true });
	const alias = join(root, "link");
	symlinkSync(cwd, alias, "junction");
	const deleted = join(alias, "old");
	rmSync(join(cwd, "old"), { recursive: true });
	assert.equal(historyProjectCwd(alias, deleted), alias);
});

await test("Windows header and journal stat caches share fingerprints for case-variant paths", async (t) => {
	const { dir, write } = discoveryFixture(t);
	const file = write(join(dir, "parent.jsonl"), "parent");
	const alias = join(dir, "PARENT.JSONL");
	const platform = process.platform;
	Object.defineProperty(process, "platform", { value: "win32" });
	try {
		const known = new Map<string, FileStatFingerprint>();
		const readHeader = headerReader(undefined, known);
		const header = await readHeader(file);
		assert.equal(header?.id, "parent");
		assert.equal(await readHeader(alias), header);
		const fingerprint = readHeader.fingerprint?.(file);
		assert.ok(fingerprint !== undefined);
		assert.equal(readHeader.fingerprint?.(alias), fingerprint);
		assert.equal((await newestFirst([alias], known))[0]?.info, fingerprint);
		assert.equal(known.size, 1);
	} finally {
		Object.defineProperty(process, "platform", { value: platform });
	}
});
