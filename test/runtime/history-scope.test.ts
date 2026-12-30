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
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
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
import {
	type TestContext,
	emptyProjection,
	setup,
	toolText,
	archivedId,
	run,
} from "../posthorse-helpers.ts";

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

await test("all-session history discovers project agent-runs children, excludes other projects, and works from child sessions", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-agent-runs-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const sessionsRoot = join(root, "sessions");
		const projectCwd = join(root, "work", "proj");
		const otherCwd = join(root, "work", "other");
		const worktreeCwd = join(root, "worktrees", "proj", "feat");
		const projectDirName = `--${projectCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
		const otherDirName = `--${otherCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
		const projectDir = join(sessionsRoot, projectDirName);
		const otherDir = join(sessionsRoot, otherDirName);
		const agentRunsDir = join(sessionsRoot, "agent-runs");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(otherDir, { recursive: true });

		const writeSession = (
			file: string,
			session: {
				readonly id: string;
				readonly cwd: string;
				readonly parentSession?: string;
			},
			entry: { readonly id: string; readonly content: string; readonly timestamp: string },
			mtime: number,
		) => {
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(
				file,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						id: session.id,
						timestamp: entry.timestamp,
						cwd: session.cwd,
						...(session.parentSession === undefined
							? {}
							: { parentSession: session.parentSession }),
					}),
					JSON.stringify({
						type: "message",
						id: entry.id,
						parentId: null,
						timestamp: entry.timestamp,
						message: { role: "user", content: entry.content },
					}),
				].join("\n") + "\n",
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		};

		const mainAFile = join(projectDir, "2026-01-01T00-00-00-000Z_main-a.jsonl");
		const mainBFile = join(projectDir, "2026-01-02T00-00-00-000Z_main-b.jsonl");
		const foreignInProjectDir = join(projectDir, "2026-01-03T00-00-00-000Z_foreign-main.jsonl");
		const otherProjectMain = join(otherDir, "2026-01-04T00-00-00-000Z_other-main.jsonl");
		const forkedChildFile = join(
			agentRunsDir,
			"main-a",
			"run-fork",
			"2026-01-05T00-00-00-000Z_child-fork.jsonl",
		);
		const freshChildFile = join(
			agentRunsDir,
			"main-b",
			"run-fresh",
			"2026-01-06T00-00-00-000Z_child-fresh.jsonl",
		);
		const foreignChildFile = join(
			agentRunsDir,
			"foreign-main",
			"run-foreign",
			"2026-01-07T00-00-00-000Z_child-foreign.jsonl",
		);
		const otherProjectChildFile = join(
			agentRunsDir,
			"other-main",
			"run-other",
			"2026-01-08T00-00-00-000Z_child-other.jsonl",
		);

		writeSession(
			mainAFile,
			{ id: "main-a", cwd: projectCwd },
			{ id: "e-main-a", content: "RUN_NEEDLE main a", timestamp: "2026-01-01T00:00:00Z" },
			1_000,
		);
		writeSession(
			mainBFile,
			{ id: "main-b", cwd: projectCwd },
			{
				id: "e-main-b",
				content: "RUN_NEEDLE sibling main",
				timestamp: "2026-01-02T00:00:00Z",
			},
			2_000,
		);
		writeSession(
			foreignInProjectDir,
			{ id: "foreign-main", cwd: otherCwd },
			{
				id: "e-foreign-main",
				content: "RUN_NEEDLE foreign main",
				timestamp: "2026-01-03T00:00:00Z",
			},
			3_000,
		);
		writeSession(
			otherProjectMain,
			{ id: "other-main", cwd: otherCwd },
			{
				id: "e-other-main",
				content: "RUN_NEEDLE other project",
				timestamp: "2026-01-04T00:00:00Z",
			},
			4_000,
		);
		// Forked child running in a worktree cwd, inheriting project via native SessionHeader.parentSession.
		writeSession(
			forkedChildFile,
			{ id: "child-fork", cwd: worktreeCwd, parentSession: mainAFile },
			{
				id: "e-child-fork",
				content: "RUN_NEEDLE forked child",
				timestamp: "2026-01-05T00:00:00Z",
			},
			5_000,
		);
		// Fresh pi-subagents child (no parentSession) in a worktree cwd, owned by sibling main-b.
		writeSession(
			freshChildFile,
			{ id: "child-fresh", cwd: worktreeCwd },
			{
				id: "e-child-fresh",
				content: "RUN_NEEDLE fresh child",
				timestamp: "2026-01-06T00:00:00Z",
			},
			6_000,
		);
		// Foreign child whose own cwd happens to match projectCwd must stay excluded.
		writeSession(
			foreignChildFile,
			{ id: "child-foreign", cwd: projectCwd, parentSession: foreignInProjectDir },
			{
				id: "e-child-foreign",
				content: "RUN_NEEDLE foreign child",
				timestamp: "2026-01-07T00:00:00Z",
			},
			7_000,
		);
		// Child belonging to a different project's main session must stay excluded.
		writeSession(
			otherProjectChildFile,
			{ id: "child-other", cwd: projectCwd, parentSession: otherProjectMain },
			{
				id: "e-child-other",
				content: "RUN_NEEDLE other child",
				timestamp: "2026-01-08T00:00:00Z",
			},
			8_000,
		);

		const { tools, context: base } = await setup();
		const contextFor = (options: {
			readonly cwd: string;
			readonly sessionDir: string;
			readonly sessionFile: string;
			readonly header: {
				readonly id: string;
				readonly cwd: string;
				readonly parentSession?: string;
			};
		}): TestContext => ({
			...base,
			cwd: options.cwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					timestamp: "2026-01-01T00:00:00Z",
					...options.header,
				}),
				getSessionId: () => options.header.id,
				getSessionDir: () => options.sessionDir,
				getSessionFile: () => options.sessionFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		});

		const mainContext = contextFor({
			cwd: projectCwd,
			sessionDir: projectDir,
			sessionFile: mainAFile,
			header: { id: "main-a", cwd: projectCwd },
		});
		const mainSearch = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "RUN_NEEDLE", all: true, limit: 20 },
				mainContext,
			),
		);
		const mainExpectedSibling = archivedId("e-main-b", "2026-01-02T00-00-00-000Z_main-b.jsonl");
		const expectedForkChild = archivedId(
			"e-child-fork",
			"agent-runs/main-a/run-fork/2026-01-05T00-00-00-000Z_child-fork.jsonl",
		);
		const expectedFreshChild = archivedId(
			"e-child-fresh",
			"agent-runs/main-b/run-fresh/2026-01-06T00-00-00-000Z_child-fresh.jsonl",
		);
		assert.ok(mainSearch.includes(`[window initial] [${mainExpectedSibling}]`), mainSearch);
		assert.ok(
			mainSearch.includes(`[subagent] [window initial] [${expectedForkChild}]`),
			mainSearch,
		);
		assert.ok(
			mainSearch.includes(`[subagent] [window initial] [${expectedFreshChild}]`),
			mainSearch,
		);
		assert.doesNotMatch(mainSearch, /foreign (main|child)|other (project|child)/);

		const readForkChild = toolText(
			await run(tools, "history", { op: "read", id: expectedForkChild }, mainContext),
		);
		assert.match(readForkChild, /\[subagent\] \[window initial\].*RUN_NEEDLE forked child$/);
		const readFreshChild = toolText(
			await run(tools, "history", { op: "read", id: expectedFreshChild }, mainContext),
		);
		assert.match(readFreshChild, /\[subagent\] \[window initial\].*RUN_NEEDLE fresh child$/);
		await assert.rejects(
			run(
				tools,
				"history",
				{
					op: "read",
					id: archivedId(
						"e-child-other",
						"agent-runs/other-main/run-other/2026-01-08T00-00-00-000Z_child-other.jsonl",
					),
				},
				mainContext,
			),
			/No history entry/,
		);
		await assert.rejects(
			run(
				tools,
				"history",
				{
					op: "read",
					id: archivedId(
						"e-child-foreign",
						"agent-runs/foreign-main/run-foreign/2026-01-07T00-00-00-000Z_child-foreign.jsonl",
					),
				},
				mainContext,
			),
			/No history entry/,
		);

		// `pi --session <file>` defaults to the worktree sessions directory even for a child journal.
		const sessionManager = SessionManager.open(forkedChildFile);
		assert.equal(
			sessionManager.getSessionDir(),
			SessionManager.create(worktreeCwd).getSessionDir(),
		);
		assert.notEqual(sessionManager.getSessionDir(), join(agentRunsDir, "main-a", "run-fork"));
		assert.equal(sessionManager.getSessionFile(), forkedChildFile);
		const forkedChildContext = { ...base, cwd: worktreeCwd, sessionManager };
		const childSearch = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "RUN_NEEDLE", all: true, limit: 20 },
				forkedChildContext,
			),
		);
		assert.ok(childSearch.includes(`[${mainExpectedSibling}]`), childSearch);
		assert.ok(childSearch.includes(`[${expectedFreshChild}]`), childSearch);
		assert.doesNotMatch(childSearch, /foreign (main|child)|other (project|child)/);
		assert.match(
			toolText(
				await run(
					tools,
					"history",
					{ op: "read", id: mainExpectedSibling },
					forkedChildContext,
				),
			),
			/RUN_NEEDLE sibling main$/,
		);

		// A fresh child session without parentSession resolves its project dir and sibling agent runs.
		const freshChildInProjFile = join(
			agentRunsDir,
			"main-b",
			"run-fresh-proj",
			"2026-01-06T12-00-00-000Z_child-fresh-proj.jsonl",
		);
		writeSession(
			freshChildInProjFile,
			{ id: "child-fresh-proj", cwd: projectCwd },
			{
				id: "e-child-fresh-proj",
				content: "RUN_NEEDLE fresh child in proj",
				timestamp: "2026-01-06T12:00:00Z",
			},
			6_500,
		);
		const freshChildContext = contextFor({
			cwd: projectCwd,
			sessionDir: join(agentRunsDir, "main-b", "run-fresh-proj"),
			sessionFile: freshChildInProjFile,
			header: { id: "child-fresh-proj", cwd: projectCwd },
		});
		const freshChildSearch = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "RUN_NEEDLE", all: true, limit: 20 },
				freshChildContext,
			),
		);
		assert.ok(freshChildSearch.includes(`[${mainExpectedSibling}]`), freshChildSearch);
		assert.ok(freshChildSearch.includes(`[${expectedForkChild}]`), freshChildSearch);
		assert.doesNotMatch(freshChildSearch, /foreign (main|child)|other (project|child)/);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(root, { recursive: true, force: true });
	}
});

await test("all-session history keeps run ancestry when reading a fork inside the run tree by file key", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-runtree-fork-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const sessionsRoot = join(root, "sessions");
		const projectCwd = join(root, "work", "proj");
		const runCwd = join(root, "worktrees", "proj", "feat");
		const encode = (cwd: string) =>
			`--${cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
		const projectDir = join(sessionsRoot, encode(projectCwd));
		const agentRunsDir = join(sessionsRoot, "agent-runs");
		const writeSession = (
			file: string,
			session: {
				readonly id: string;
				readonly cwd: string;
				readonly parentSession?: string;
			},
			entry: { readonly id: string; readonly content: string },
			mtime: number,
		) => {
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(
				file,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						id: session.id,
						timestamp: "2026-01-01T00:00:00Z",
						cwd: session.cwd,
						...(session.parentSession === undefined
							? {}
							: { parentSession: session.parentSession }),
					}),
					JSON.stringify({
						type: "message",
						id: entry.id,
						parentId: null,
						timestamp: "2026-01-01T00:00:00Z",
						message: { role: "user", content: entry.content },
					}),
				].join("\n") + "\n",
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		};

		const mainAFile = join(projectDir, "2026-01-01T00-00-00-000Z_main-a.jsonl");
		const mainBFile = join(projectDir, "2026-01-01T01-00-00-000Z_main-b.jsonl");
		const freshRunFile = join(
			agentRunsDir,
			"main-a",
			"run-fresh",
			"2026-01-02T00-00-00-000Z_fresh-parent.jsonl",
		);
		const forkFile = join(
			agentRunsDir,
			"main-a",
			"run-fresh",
			"2026-01-03T00-00-00-000Z_fork-child.jsonl",
		);
		writeSession(
			mainAFile,
			{ id: "main-a", cwd: projectCwd },
			{ id: "e-main-a", content: "RUNTREE_NEEDLE main a" },
			1_000,
		);
		writeSession(
			mainBFile,
			{ id: "main-b", cwd: projectCwd },
			{ id: "e-main-b", content: "RUNTREE_NEEDLE main b" },
			1_100,
		);
		writeSession(
			freshRunFile,
			{ id: "fresh-parent", cwd: runCwd },
			{ id: "e-fresh-parent", content: "RUNTREE_NEEDLE fresh parent" },
			2_000,
		);
		writeSession(
			forkFile,
			{ id: "fork-child", cwd: runCwd, parentSession: freshRunFile },
			{ id: "e-fork-child", content: "RUNTREE_NEEDLE fork child" },
			3_000,
		);

		// A secondary project session resolves the keyed fork through full fallback discovery.
		const forkSource = "agent-runs/main-a/run-fresh/2026-01-03T00-00-00-000Z_fork-child.jsonl";
		const found: string[] = [];
		for await (const item of scopedSessionFiles({
			dir: projectDir,
			cwd: projectCwd,
			currentFile: mainBFile,
			currentSessionId: "main-b",
			fileKey: shortKey(forkSource),
		})) {
			found.push(item.source);
		}
		assert.deepEqual(found, [forkSource]);

		const { tools, context: base } = await setup();
		const mainContext: TestContext = {
			...base,
			cwd: projectCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "main-a",
					timestamp: "2026-01-01T00:00:00Z",
					cwd: projectCwd,
				}),
				getSessionId: () => "main-a",
				getSessionDir: () => projectDir,
				getSessionFile: () => mainAFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};
		const hits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "RUNTREE_NEEDLE", all: true, limit: 20 },
				mainContext,
			),
		);
		assert.match(hits, /RUNTREE_NEEDLE fresh parent/u);
		assert.match(hits, /RUNTREE_NEEDLE fork child/u);
		const forkRef = requireValue(/\[(e-fork-child@[^\]]+)\]/u.exec(hits)?.[1]);
		assert.match(
			toolText(await run(tools, "history", { op: "read", id: forkRef }, mainContext)),
			/RUNTREE_NEEDLE fork child$/u,
		);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(root, { recursive: true, force: true });
	}
});

await test("all-session history keeps run ancestry when reading a sibling journal forked from an agent run by file key", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-sibling-run-fork-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const sessionsRoot = join(root, "sessions");
		const projectCwd = join(root, "work", "proj");
		const runCwd = join(root, "worktrees", "proj", "feat");
		const encode = (cwd: string) =>
			`--${cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
		const projectDir = join(sessionsRoot, encode(projectCwd));
		const siblingDir = join(sessionsRoot, encode(runCwd));
		const agentRunsDir = join(sessionsRoot, "agent-runs");
		const writeSession = (
			file: string,
			session: {
				readonly id: string;
				readonly cwd: string;
				readonly parentSession?: string;
			},
			entry: { readonly id: string; readonly content: string },
			mtime: number,
		) => {
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(
				file,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						id: session.id,
						timestamp: "2026-01-01T00:00:00Z",
						cwd: session.cwd,
						...(session.parentSession === undefined
							? {}
							: { parentSession: session.parentSession }),
					}),
					JSON.stringify({
						type: "message",
						id: entry.id,
						parentId: null,
						timestamp: "2026-01-01T00:00:00Z",
						message: { role: "user", content: entry.content },
					}),
				].join("\n") + "\n",
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		};

		const mainFile = join(projectDir, "2026-01-01T00-00-00-000Z_main-a.jsonl");
		const freshRunFile = join(
			agentRunsDir,
			"main-a",
			"run-fresh",
			"2026-01-02T00-00-00-000Z_fresh-parent.jsonl",
		);
		const siblingFile = join(siblingDir, "2026-01-03T00-00-00-000Z_sibling-fork.jsonl");
		writeSession(
			mainFile,
			{ id: "main-a", cwd: projectCwd },
			{ id: "e-main-a", content: "SIBLING_RUN_NEEDLE main" },
			1_000,
		);
		writeSession(
			freshRunFile,
			{ id: "fresh-parent", cwd: runCwd },
			{ id: "e-fresh-parent", content: "SIBLING_RUN_NEEDLE fresh parent" },
			2_000,
		);
		writeSession(
			siblingFile,
			{ id: "sibling-fork", cwd: runCwd, parentSession: freshRunFile },
			{ id: "e-sibling-fork", content: "SIBLING_RUN_NEEDLE sibling fork" },
			3_000,
		);

		const { tools, context: base } = await setup();
		const mainContext: TestContext = {
			...base,
			cwd: projectCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "main-a",
					timestamp: "2026-01-01T00:00:00Z",
					cwd: projectCwd,
				}),
				getSessionId: () => "main-a",
				getSessionDir: () => projectDir,
				getSessionFile: () => mainFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};
		const hits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "SIBLING_RUN_NEEDLE", all: true, limit: 20 },
				mainContext,
			),
		);
		assert.match(hits, /SIBLING_RUN_NEEDLE fresh parent/u);
		assert.match(hits, /SIBLING_RUN_NEEDLE sibling fork/u);
		const forkRef = requireValue(/\[(e-sibling-fork@[^\]]+)\]/u.exec(hits)?.[1]);
		assert.match(
			toolText(await run(tools, "history", { op: "read", id: forkRef }, mainContext)),
			/SIBLING_RUN_NEEDLE sibling fork$/u,
		);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(root, { recursive: true, force: true });
	}
});

await test("all-session history anchors project scope on immutable session header cwd after change_dir", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-header-cwd-"));
	try {
		const sessionsRoot = join(root, "sessions");
		const projectCwd = join(root, "work", "proj");
		const subdirCwd = join(projectCwd, "subdir");
		const projectDir = join(sessionsRoot, "--work-proj--");
		const agentRunsDir = join(sessionsRoot, "agent-runs");
		mkdirSync(projectDir, { recursive: true });

		const siblingFile = join(projectDir, "2026-01-01T00-00-00-000Z_main-1.jsonl");
		const subdirFile = join(projectDir, "2026-01-02T00-00-00-000Z_subdir-session.jsonl");
		const childFile = join(
			agentRunsDir,
			"main-1",
			"run-1",
			"2026-01-03T00-00-00-000Z_child-1.jsonl",
		);
		mkdirSync(join(childFile, ".."), { recursive: true });
		writeFileSync(
			siblingFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "main-1", cwd: projectCwd }),
				JSON.stringify({
					type: "message",
					id: "sib-1",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE project sibling" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			subdirFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "subdir-1", cwd: subdirCwd }),
				JSON.stringify({
					type: "message",
					id: "sub-1",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE subdir session" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			childFile,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "child-1",
					cwd: subdirCwd,
					parentSession: siblingFile,
				}),
				JSON.stringify({
					type: "message",
					id: "ch-1",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE child run" },
				}),
			].join("\n") + "\n",
		);
		// Also verify dangling and cyclic parentSession headers fail safely without crashing.
		writeFileSync(
			join(projectDir, "2026-01-04T00-00-00-000Z_dangling.jsonl"),
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "dangling",
					cwd: projectCwd,
					parentSession: join(projectDir, "deleted-parent.jsonl"),
				}),
				JSON.stringify({
					type: "message",
					id: "dang-1",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE dangling parent" },
				}),
			].join("\n") + "\n",
		);
		const cycleA = join(projectDir, "2026-01-05T00-00-00-000Z_cycle-a.jsonl");
		const cycleB = join(projectDir, "2026-01-06T00-00-00-000Z_cycle-b.jsonl");
		writeFileSync(
			cycleA,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "cycle-a",
					cwd: projectCwd,
					parentSession: cycleB,
				}),
				JSON.stringify({
					type: "message",
					id: "cyc-a",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE cycle a" },
				}),
			].join("\n") + "\n",
		);
		writeFileSync(
			cycleB,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "cycle-b",
					cwd: projectCwd,
					parentSession: cycleA,
				}),
				JSON.stringify({
					type: "message",
					id: "cyc-b",
					parentId: null,
					message: { role: "user", content: "CWD_NEEDLE cycle b" },
				}),
			].join("\n") + "\n",
		);

		const { tools, context: base } = await setup();
		const afterChangeDir: TestContext = {
			...base,
			cwd: subdirCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "current-main",
					timestamp: "2026-01-07T00:00:00Z",
					cwd: projectCwd,
				}),
				getSessionDir: () => projectDir,
				getSessionFile: () =>
					join(projectDir, "2026-01-07T00-00-00-000Z_current-main.jsonl"),
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};
		const hits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "CWD_NEEDLE", all: true, limit: 20 },
				afterChangeDir,
			),
		);
		assert.match(hits, /CWD_NEEDLE project sibling/);
		assert.match(hits, /CWD_NEEDLE child run/);
		assert.match(hits, /CWD_NEEDLE dangling parent/);
		assert.doesNotMatch(hits, /CWD_NEEDLE subdir session/);
		assert.doesNotMatch(hits, /CWD_NEEDLE cycle [ab]/);

		// Without a session header, ephemeral sessions fall back to ctx.cwd.
		const ephemeral: TestContext = {
			...afterChangeDir,
			sessionManager: {
				...afterChangeDir.sessionManager,
				getHeader: () => null,
				getSessionFile: () => undefined,
			},
		};
		const ephemeralHits = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "CWD_NEEDLE", all: true, limit: 20 },
				ephemeral,
			),
		);
		assert.match(ephemeralHits, /CWD_NEEDLE subdir session/);
		assert.doesNotMatch(ephemeralHits, /CWD_NEEDLE project sibling/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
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

await test("all-session history walks parentSession chains across canonical checkouts and worktrees without scanning unrelated transcripts", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-worktree-forks-"));
	try {
		const sessionsRoot = join(root, "sessions");
		const encodeDir = (cwd: string) =>
			join(sessionsRoot, `--${cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`);
		const canonicalCwd = join(root, "Users", "dev", "Projects", "AI", "pi-ecosystem", "proj");
		const wtACwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "feat-a");
		const wtBCwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "feat-b");
		const otherCwd = join(root, "Users", "dev", "Projects", "AI", "pi-ecosystem", "unrelated");
		const otherWtCwd = join(
			root,
			"Users",
			"dev",
			"Projects",
			"worktrees",
			"unrelated",
			"feat-u",
		);

		const canonicalDir = encodeDir(canonicalCwd);
		const wtADir = encodeDir(wtACwd);
		const wtBDir = encodeDir(wtBCwd);
		const otherDir = encodeDir(otherCwd);
		const otherWtDir = encodeDir(otherWtCwd);
		const agentRunsDir = join(sessionsRoot, "agent-runs");

		const writeJournal = (
			file: string,
			header: { readonly id: string; readonly cwd: string; readonly parentSession?: string },
			entry: { readonly id: string; readonly text: string; readonly padBytes?: number },
			mtime: number,
		) => {
			mkdirSync(join(file, ".."), { recursive: true });
			const padding = entry.padBytes === undefined ? "" : `${"x".repeat(entry.padBytes)}\n`;
			writeFileSync(
				file,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						timestamp: "2026-02-01T00:00:00Z",
						...header,
					}),
					...(padding === ""
						? []
						: [
								JSON.stringify({
									type: "message",
									id: `${entry.id}-pad`,
									parentId: null,
									message: { role: "assistant", content: padding },
								}),
							]),
					JSON.stringify({
						type: "message",
						id: entry.id,
						parentId: null,
						timestamp: "2026-02-01T00:00:00Z",
						message: { role: "user", content: entry.text },
					}),
				].join("\n") + "\n",
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		};

		const main1File = join(canonicalDir, "2026-02-01T00-00-00-000Z_main-1.jsonl");
		const main2File = join(canonicalDir, "2026-02-02T00-00-00-000Z_main-2.jsonl");
		const foreignInCanonical = join(
			canonicalDir,
			"2026-02-02T12-00-00-000Z_foreign-in-canonical.jsonl",
		);
		const forkAFile = join(wtADir, "2026-02-03T00-00-00-000Z_fork-wt-a.jsonl");
		const forkBFile = join(wtBDir, "2026-02-04T00-00-00-000Z_fork-wt-b.jsonl");
		const forkOfForeignFile = join(wtADir, "2026-02-04T12-00-00-000Z_fork-foreign.jsonl");
		const wtAChildFile = join(
			agentRunsDir,
			"fork-wt-a",
			"run-1",
			"2026-02-05T00-00-00-000Z_wt-a-child.jsonl",
		);
		const otherMainFile = join(otherDir, "2026-02-06T00-00-00-000Z_other-main.jsonl");
		const otherForkFile = join(otherWtDir, "2026-02-07T00-00-00-000Z_other-fork.jsonl");

		writeJournal(
			main1File,
			{ id: "main-1", cwd: canonicalCwd },
			{ id: "e-main-1", text: "WORKTREE_LINEAGE_NEEDLE canonical main 1" },
			1_000,
		);
		writeJournal(
			main2File,
			{ id: "main-2", cwd: canonicalCwd },
			{ id: "e-main-2", text: "WORKTREE_LINEAGE_NEEDLE canonical main 2" },
			2_000,
		);
		writeJournal(
			foreignInCanonical,
			{ id: "foreign-in-canonical", cwd: otherCwd },
			{ id: "e-foreign-canon", text: "WORKTREE_LINEAGE_NEEDLE foreign in canonical" },
			2_500,
		);
		writeJournal(
			forkAFile,
			{ id: "fork-wt-a", cwd: wtACwd, parentSession: main1File },
			{ id: "e-fork-a", text: "WORKTREE_LINEAGE_NEEDLE worktree fork a" },
			3_000,
		);
		writeJournal(
			forkBFile,
			{ id: "fork-wt-b", cwd: wtBCwd, parentSession: forkAFile },
			{ id: "e-fork-b", text: "WORKTREE_LINEAGE_NEEDLE worktree grandchild b" },
			4_000,
		);
		writeJournal(
			forkOfForeignFile,
			{ id: "fork-foreign", cwd: wtACwd, parentSession: foreignInCanonical },
			{ id: "e-fork-foreign", text: "WORKTREE_LINEAGE_NEEDLE fork of foreign" },
			4_500,
		);
		writeJournal(
			wtAChildFile,
			{ id: "wt-a-child", cwd: wtACwd },
			{ id: "e-wt-a-child", text: "WORKTREE_LINEAGE_NEEDLE fresh subagent of fork a" },
			5_000,
		);
		// Unrelated project journals pad past the 4 KiB header window so any full-transcript read is observable.
		writeJournal(
			otherMainFile,
			{ id: "other-main", cwd: otherCwd },
			{
				id: "e-other-main",
				text: "WORKTREE_LINEAGE_NEEDLE unrelated main",
				padBytes: 64 * 1024,
			},
			6_000,
		);
		writeJournal(
			otherForkFile,
			{ id: "other-fork", cwd: otherWtCwd, parentSession: otherMainFile },
			{
				id: "e-other-fork",
				text: "WORKTREE_LINEAGE_NEEDLE unrelated fork",
				padBytes: 64 * 1024,
			},
			7_000,
		);

		const { tools, context: base } = await setup();
		const makeContext = (options: {
			readonly cwd: string;
			readonly sessionDir: string;
			readonly sessionFile: string;
			readonly id: string;
			readonly parentSession?: string;
		}): TestContext => ({
			...base,
			cwd: options.cwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: options.id,
					timestamp: "2026-02-01T00:00:00Z",
					cwd: options.cwd,
					...(options.parentSession === undefined
						? {}
						: { parentSession: options.parentSession }),
				}),
				getSessionId: () => options.id,
				getSessionDir: () => options.sessionDir,
				getSessionFile: () => options.sessionFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		});

		// Spy on FileHandle.createReadStream() to prove unrelated project transcripts are never streamed by sessionLines
		// (readSessionHeader only performs bounded 4 KiB positioned handle.read() probes on fork candidates).
		const openedBySessionLines: string[] = [];
		const realOpen = fsPromises.open.bind(fsPromises);
		const openSpy = mock.method(
			fsPromises,
			"open",
			async (...args: Parameters<typeof fsPromises.open>) => {
				const openedPath = String(args[0]);
				const handle = await realOpen(...args);
				const realCreateReadStream = handle.createReadStream.bind(handle);
				mock.method(
					handle,
					"createReadStream",
					(...streamArgs: Parameters<typeof handle.createReadStream>) => {
						openedBySessionLines.push(openedPath);
						return realCreateReadStream(...streamArgs);
					},
				);
				return handle;
			},
		);
		syncBuiltinESMExports();
		try {
			const fromMain1 = makeContext({
				cwd: canonicalCwd,
				sessionDir: canonicalDir,
				sessionFile: main1File,
				id: "main-1",
			});
			const main1Hits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "WORKTREE_LINEAGE_NEEDLE", all: true, limit: 20 },
					fromMain1,
				),
			);
			assert.match(main1Hits, /canonical main 1/u);
			assert.match(main1Hits, /canonical main 2/u);
			assert.match(main1Hits, /worktree fork a/u);
			assert.match(main1Hits, /worktree grandchild b/u);
			assert.match(main1Hits, /fresh subagent of fork a/u);
			assert.doesNotMatch(
				main1Hits,
				/foreign in canonical|fork of foreign|unrelated (main|fork)/u,
			);
			assert.equal(
				openedBySessionLines.some(
					(path) => path === otherMainFile || path === otherForkFile,
				),
				false,
				"unrelated projects' transcripts must never be opened for archive line scanning",
			);

			// Sibling canonical session main-2 also discovers descendant worktree forks of main-1.
			const fromMain2 = makeContext({
				cwd: canonicalCwd,
				sessionDir: canonicalDir,
				sessionFile: main2File,
				id: "main-2",
			});
			const main2Hits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "WORKTREE_LINEAGE_NEEDLE", all: true, limit: 20 },
					fromMain2,
				),
			);
			assert.match(main2Hits, /worktree grandchild b/u);
			assert.match(main2Hits, /fresh subagent of fork a/u);

			// Grandchild worktree fork walks parentSession across sibling --...-- dirs back to canonical sessions.
			const fromForkB = makeContext({
				cwd: wtBCwd,
				sessionDir: wtBDir,
				sessionFile: forkBFile,
				id: "fork-wt-b",
				parentSession: forkAFile,
			});
			const forkBHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "WORKTREE_LINEAGE_NEEDLE", all: true, limit: 20 },
					fromForkB,
				),
			);
			assert.match(forkBHits, /canonical main 1/u);
			assert.match(forkBHits, /canonical main 2/u);
			assert.match(forkBHits, /worktree fork a/u);
			assert.match(forkBHits, /fresh subagent of fork a/u);
			assert.doesNotMatch(
				forkBHits,
				/foreign in canonical|fork of foreign|unrelated (main|fork)/u,
			);

			// Entry IDs printed in canonical search can be read from worktree fork and vice versa.
			const forkBRef = requireValue(/\[(e-fork-b@[^\]]+)\]/u.exec(main1Hits)?.[1]);
			const main2Ref = requireValue(/\[(e-main-2@[^\]]+)\]/u.exec(forkBHits)?.[1]);
			const childRef = requireValue(/\[(e-wt-a-child@[^\]]+)\]/u.exec(main1Hits)?.[1]);
			assert.match(
				toolText(await run(tools, "history", { op: "read", id: forkBRef }, fromMain1)),
				/worktree grandchild b$/u,
			);
			assert.match(
				toolText(await run(tools, "history", { op: "read", id: main2Ref }, fromForkB)),
				/canonical main 2$/u,
			);
			assert.match(
				toolText(await run(tools, "history", { op: "read", id: childRef }, fromMain1)),
				/fresh subagent of fork a$/u,
			);

			// Fresh subagent of worktree fork-wt-a resolves back to canonical + worktree family.
			const fromWtAChild = makeContext({
				cwd: wtACwd,
				sessionDir: join(agentRunsDir, "fork-wt-a", "run-1"),
				sessionFile: wtAChildFile,
				id: "wt-a-child",
			});
			const childHits = toolText(
				await run(
					tools,
					"history",
					{ op: "search", query: "WORKTREE_LINEAGE_NEEDLE", all: true, limit: 20 },
					fromWtAChild,
				),
			);
			assert.match(childHits, /canonical main 1/u);
			assert.match(childHits, /canonical main 2/u);
			assert.match(childHits, /worktree grandchild b/u);
			assert.doesNotMatch(childHits, /unrelated (main|fork)/u);
		} finally {
			openSpy.mock.restore();
			syncBuiltinESMExports();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("all-session history tags [subagent] only for genuine agent-runs and nested subagent journals, never sibling worktree main sessions", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-subagent-provenance-"));
	try {
		const sessionsRoot = join(root, "sessions");
		const canonicalCwd = join(root, "Users", "dev", "Projects", "AI", "pi-ecosystem", "proj");
		const wtCwd = join(root, "Users", "dev", "Projects", "worktrees", "proj", "feat");
		const canonicalDir = join(
			sessionsRoot,
			`--${canonicalCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`,
		);
		const wtDir = join(
			sessionsRoot,
			`--${wtCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`,
		);
		const agentRunsDir = join(sessionsRoot, "agent-runs");

		const writeJournal = (
			file: string,
			header: { readonly id: string; readonly cwd: string; readonly parentSession?: string },
			entryId: string,
			text: string,
			mtime: number,
		) => {
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(
				file,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						timestamp: "2026-02-10T00:00:00Z",
						...header,
					}),
					JSON.stringify({
						type: "message",
						id: entryId,
						parentId: null,
						timestamp: "2026-02-10T00:00:00Z",
						message: { role: "user", content: text },
					}),
				].join("\n") + "\n",
			);
			utimesSync(file, new Date(mtime), new Date(mtime));
		};

		const canonicalFile = join(canonicalDir, "2026-02-10T00-00-00-000Z_canon.jsonl");
		const worktreeMainFile = join(wtDir, "2026-02-10T01-00-00-000Z_wt-main.jsonl");
		const agentRunChildFile = join(
			agentRunsDir,
			"canon",
			"run-1",
			"2026-02-10T02-00-00-000Z_agent-child.jsonl",
		);
		const nestedInWtFile = join(
			wtDir,
			"subagents",
			"2026-02-10T03-00-00-000Z_nested-subagent.jsonl",
		);

		writeJournal(
			canonicalFile,
			{ id: "canon", cwd: canonicalCwd },
			"e-canon",
			"PROVENANCE_NEEDLE canonical main",
			1_000,
		);
		writeJournal(
			worktreeMainFile,
			{ id: "wt-main", cwd: wtCwd, parentSession: canonicalFile },
			"e-wt-main",
			"PROVENANCE_NEEDLE worktree main",
			2_000,
		);
		writeJournal(
			agentRunChildFile,
			{ id: "agent-child", cwd: wtCwd, parentSession: canonicalFile },
			"e-agent-child",
			"PROVENANCE_NEEDLE agent-runs child",
			3_000,
		);
		writeJournal(
			nestedInWtFile,
			{ id: "nested-subagent", cwd: wtCwd, parentSession: worktreeMainFile },
			"e-nested-sub",
			"PROVENANCE_NEEDLE nested subagent",
			4_000,
		);

		const { tools, context: base } = await setup();
		const canonicalContext: TestContext = {
			...base,
			cwd: canonicalCwd,
			sessionManager: {
				...base.sessionManager,
				getHeader: () => ({
					type: "session",
					version: 3,
					id: "canon",
					timestamp: "2026-02-10T00:00:00Z",
					cwd: canonicalCwd,
				}),
				getSessionId: () => "canon",
				getSessionDir: () => canonicalDir,
				getSessionFile: () => canonicalFile,
				getBranch: () => [],
				buildSessionProjection: emptyProjection,
			},
		};

		const searchText = toolText(
			await run(
				tools,
				"history",
				{ op: "search", query: "PROVENANCE_NEEDLE", all: true, limit: 10 },
				canonicalContext,
			),
		);
		const lines = searchText.split("\n");
		const lineFor = (entryPrefix: string) =>
			requireValue(
				lines.find((line) => line.includes(`[${entryPrefix}@`)),
				entryPrefix,
			);

		// Worktree main session lives in a sibling directory (source contains path.sep) and MUST NOT be tagged [subagent].
		assert.doesNotMatch(lineFor("e-canon"), /\[subagent\]/u);
		assert.doesNotMatch(lineFor("e-wt-main"), /\[subagent\]/u);
		// Genuine agent-runs and nested subagent journals MUST be tagged [subagent].
		assert.match(lineFor("e-agent-child"), /\[subagent\]/u);
		assert.match(lineFor("e-nested-sub"), /\[subagent\]/u);

		const wtMainId = requireValue(/\[(e-wt-main@[^\]]+)\]/u.exec(searchText)?.[1]);
		const agentChildId = requireValue(/\[(e-agent-child@[^\]]+)\]/u.exec(searchText)?.[1]);
		const nestedSubId = requireValue(/\[(e-nested-sub@[^\]]+)\]/u.exec(searchText)?.[1]);

		assert.doesNotMatch(
			toolText(await run(tools, "history", { op: "read", id: wtMainId }, canonicalContext)),
			/\[subagent\]/u,
		);
		assert.match(
			toolText(
				await run(tools, "history", { op: "read", id: agentChildId }, canonicalContext),
			),
			/\[subagent\] \[window initial\]/u,
		);
		assert.match(
			toolText(
				await run(tools, "history", { op: "read", id: nestedSubId }, canonicalContext),
			),
			/\[subagent\] \[window initial\]/u,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("a main session forked from a child run can search and read its sibling runs", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-posthorse-root-agent-run-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "project");
	const worktree = join(root, "worktree");
	const sessions = join(root, "sessions");
	const projectDir = join(sessions, "main");
	const runDir = (owner: string, runId: string) => join(sessions, "agent-runs", owner, runId);
	const journal = (cwd: string, dir: string, label: string) => {
		const manager = SessionManager.create(cwd, dir);
		const id = manager.appendMessage({
			role: "user",
			content: `ROOT_ARC_NEEDLE ${label}`,
			timestamp: 1,
		});
		manager.appendMessage(fauxAssistantMessage("done"));
		return { id, file: requireValue(manager.getSessionFile()) };
	};
	const child = journal(worktree, runDir("main-a", "first"), "root child");
	const sibling = journal(worktree, runDir("main-a", "second"), "other child");
	journal(worktree, runDir("other-owner", "third"), "foreign child");
	journal(project, projectDir, "project sibling");
	const manager = SessionManager.forkFrom(child.file, project, projectDir);
	manager.appendMessage({ role: "user", content: "ROOT_ARC_NEEDLE current main", timestamp: 3 });
	manager.appendCompaction("new window", null, 1000);

	const { tools, context: base } = await setup();
	const context = { ...base, cwd: project, sessionManager: manager };
	const hits = toolText(
		await run(tools, "history", { op: "search", query: "ROOT_ARC_NEEDLE", all: true }, context),
	);
	assert.match(hits, /ROOT_ARC_NEEDLE project sibling/u);
	assert.match(hits, /ROOT_ARC_NEEDLE root child/u);
	assert.match(hits, /ROOT_ARC_NEEDLE other child/u);
	assert.match(hits, /ROOT_ARC_NEEDLE current main/u);
	assert.doesNotMatch(hits, /ROOT_ARC_NEEDLE foreign child/u);
	const id = requireValue(
		hits
			.split("\n")
			.find((line) => line.includes("ROOT_ARC_NEEDLE other child"))
			?.match(/\[([^\]]+@[^\]]+)\]/u)?.[1],
	);
	assert.ok(id.startsWith(`${sibling.id}@`));
	assert.match(
		toolText(await run(tools, "history", { op: "read", id }, context)),
		/ROOT_ARC_NEEDLE other child$/u,
	);
});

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
			const rawArgs = Array.isArray(parsed.args) ? parsed.args : [];
			return {
				cwd: stringValue(parsed.cwd),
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
		PATH: process.env.PATH,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		POSTHORSE_RG_LOG: process.env.POSTHORSE_RG_LOG,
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

			process.env.PI_CODING_AGENT_DIR = agentWithRg;
			process.env.POSTHORSE_RG_LOG = rgLog;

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
			process.env.PATH = "";
			process.env.PI_CODING_AGENT_DIR = agentWithoutRg;
			delete process.env.POSTHORSE_RG_LOG;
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
