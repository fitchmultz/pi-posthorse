import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { shortKey } from "../../src/message-text.ts";
import { scopedSessionFiles } from "../../src/session-files.ts";
import {
	encodedCwd,
	headerReader,
	resolveProjectLayout,
	sessionFiles,
} from "../../src/session-project-scope.ts";

await test("fileKey lookups and agent-run owner resolution avoid scanning unrelated sibling project dirs", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-sibling-skip-"));
	const root = realpathSync(temp.path);
	const sessionsRoot = join(root, "sessions");
	const projectCwd = join(root, "work", "my-app");
	const projectDir = join(sessionsRoot, encodedCwd(projectCwd));
	const unrelatedDir = join(sessionsRoot, "--unrelated-other-project--");
	const runDir = join(sessionsRoot, "agent-runs", "owner-1", "run-1");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(unrelatedDir, { recursive: true });
	mkdirSync(runDir, { recursive: true });

	const ownerFile = join(projectDir, "2026-01-01T00-00-00-000Z_owner-1.jsonl");
	const unrelatedFile = join(unrelatedDir, "2026-01-02T00-00-00-000Z_other.jsonl");
	const childFile = join(runDir, "2026-01-03T00-00-00-000Z_child-1.jsonl");
	writeFileSync(
		ownerFile,
		`${JSON.stringify({ type: "session", version: 3, id: "owner-1", cwd: projectCwd })}\n`,
	);
	writeFileSync(
		unrelatedFile,
		`${JSON.stringify({ type: "session", version: 3, id: "other-1", cwd: "/other" })}\n`,
	);
	writeFileSync(
		childFile,
		`${JSON.stringify({ type: "session", version: 3, id: "child-1", cwd: projectCwd })}\n`,
	);

	const readFiles: string[] = [];
	const readHeader = headerReader();
	const trackingReader = (file: string) => {
		readFiles.push(file);
		return readHeader(file);
	};
	const layout = await resolveProjectLayout(
		{ dir: runDir, cwd: projectCwd, currentFile: childFile },
		trackingReader,
	);
	assert.equal(layout.projectDir, projectDir);
	assert.equal(
		readFiles.some((file) => file.startsWith(unrelatedDir)),
		false,
		"agent-run owner resolution must not read headers from unrelated sibling project dirs",
	);

	const key = shortKey("2026-01-01T00-00-00-000Z_owner-1.jsonl");
	const found: string[] = [];
	for await (const item of scopedSessionFiles({
		dir: projectDir,
		cwd: projectCwd,
		currentFile: ownerFile,
		fileKey: key,
	})) {
		found.push(item.file);
	}
	assert.deepEqual(found, [ownerFile]);
});

await test("distinct run owners share sibling listings and header traversal during base fork discovery", async (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-owner-share-"));
	const root = realpathSync(temp.path);
	const sessionsRoot = join(root, "sessions");
	const projectCwd = join(root, "work", "my-app");
	const projectDir = join(sessionsRoot, encodedCwd(projectCwd));
	const siblingDirA = join(sessionsRoot, "--sibling-owner-a--");
	const siblingDirB = join(sessionsRoot, "--sibling-owner-b--");
	const agentRunsDir = join(sessionsRoot, "agent-runs");
	const writeSession = (file: string, header: Record<string, unknown>) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			`${JSON.stringify({
				type: "session",
				version: 3,
				timestamp: "2026-01-01T00:00:00Z",
				...header,
			})}\n`,
		);
	};
	const mainFile = join(projectDir, "2026-01-01T00-00-00-000Z_main.jsonl");
	writeSession(mainFile, { id: "main", cwd: projectCwd });
	const ownerAFile = join(siblingDirA, "2026-01-01T00-00-00-000Z_owner-a.jsonl");
	const ownerBFile = join(siblingDirB, "2026-01-01T00-00-00-000Z_owner-b.jsonl");
	writeSession(ownerAFile, { id: "owner-a", cwd: projectCwd });
	writeSession(ownerBFile, { id: "owner-b", cwd: projectCwd });
	const runAFile = join(agentRunsDir, "owner-a", "run-1", "2026-01-01T00-00-00-000Z_run-a.jsonl");
	const runBFile = join(agentRunsDir, "owner-b", "run-1", "2026-01-01T00-00-00-000Z_run-b.jsonl");
	writeSession(runAFile, { id: "run-a", cwd: projectCwd });
	writeSession(runBFile, { id: "run-b", cwd: projectCwd });
	const forkAFile = join(projectDir, "2026-01-02T00-00-00-000Z_fork-a.jsonl");
	const forkBFile = join(projectDir, "2026-01-03T00-00-00-000Z_fork-b.jsonl");
	writeSession(forkAFile, { id: "fork-a", cwd: projectCwd, parentSession: runAFile });
	writeSession(forkBFile, { id: "fork-b", cwd: projectCwd, parentSession: runBFile });

	const listingPaths = new Set([sessionsRoot, siblingDirA, siblingDirB]);
	const statSpy = t.mock.method(fsPromises, "stat");
	syncBuiltinESMExports();
	try {
		const found: string[] = [];
		for await (const item of scopedSessionFiles({
			dir: projectDir,
			cwd: projectCwd,
			currentFile: mainFile,
			currentSessionId: "main",
		})) {
			found.push(item.source);
		}
		assert.ok(found.includes("2026-01-02T00-00-00-000Z_fork-a.jsonl"));
		assert.ok(found.includes("2026-01-03T00-00-00-000Z_fork-b.jsonl"));
		for (const dir of listingPaths) {
			assert.equal(
				statSpy.mock.calls.filter(({ arguments: [path] }) => String(path) === dir).length,
				1,
				`list ${dir} once across owner lookups`,
			);
		}
	} finally {
		statSpy.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("sessionFiles and agent-run discovery bound concurrent readdir fan-out", async (t) => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "posthorse-dir-batch-"));
	const root = realpathSync(temp.path);
	const sessionsRoot = join(root, "sessions");
	const projectDir = join(sessionsRoot, "project");
	const agentRunsDir = join(sessionsRoot, "agent-runs");
	mkdirSync(projectDir, { recursive: true });
	for (let i = 0; i < 40; i++) {
		const nested = join(projectDir, `nested-${i}`);
		mkdirSync(nested, { recursive: true });
		writeFileSync(
			join(nested, `s-${i}.jsonl`),
			`${JSON.stringify({ type: "session", version: 3, id: `owner-${i}`, cwd: root })}\n`,
		);
		const run = join(agentRunsDir, `owner-${i}`, "run-1");
		mkdirSync(run, { recursive: true });
		writeFileSync(
			join(run, `r-${i}.jsonl`),
			`${JSON.stringify({ type: "session", version: 3, id: `run-${i}`, cwd: root })}\n`,
		);
	}

	let active = 0;
	let peak = 0;
	const realReaddir = fsPromises.readdir.bind(fsPromises);
	const spy = t.mock.method(
		fsPromises,
		"readdir",
		async (...args: Parameters<typeof fsPromises.readdir>) => {
			active++;
			peak = Math.max(peak, active);
			try {
				await delay(2);
				return await realReaddir(...args);
			} finally {
				active--;
			}
		},
	);
	syncBuiltinESMExports();
	try {
		const discovered = await sessionFiles(projectDir);
		assert.equal(discovered.length, 40);
		assert.ok(peak <= 16, `sessionFiles peak readdir concurrency was ${peak} (> 16)`);

		peak = 0;
		const scoped: string[] = [];
		for await (const item of scopedSessionFiles({ dir: projectDir, cwd: root })) {
			scoped.push(item.file);
		}
		assert.equal(scoped.length, 80);
		assert.ok(peak <= 16, `scopedSessionFiles peak readdir concurrency was ${peak} (> 16)`);
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});
