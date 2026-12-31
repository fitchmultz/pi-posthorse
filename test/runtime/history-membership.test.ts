import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { shortKey } from "../../src/message-text.ts";
import { membership } from "../../src/session-membership.ts";
import {
	headerReader,
	historyProjectCwd,
	isSubagentFile,
	resolveProjectLayout,
} from "../../src/session-project-scope.ts";
import { historyLayout as discoveryFixture, listHistoryScope } from "./history-fixtures.ts";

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
	assert.ok((await listHistoryScope(launch)).some(({ file }) => file === child));
	const detached = { dir, cwd, currentSessionId: "old", detachedCurrentFile: original };
	assert.deepEqual(
		new Set((await listHistoryScope(detached)).map(({ file }) => file)),
		new Set([main, original]),
	);
	assert.deepEqual(
		await listHistoryScope({
			...detached,
			fileKey: shortKey("agent-runs/old/run/child.jsonl"),
		}),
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
