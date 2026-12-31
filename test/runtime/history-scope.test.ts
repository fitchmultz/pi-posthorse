import assert from "node:assert/strict";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requireValue } from "../harness.ts";
import { archivedId, run, toolText } from "../posthorse-helpers.ts";
import {
	archiveHistory,
	historyJournal,
	historyLayout,
	historyUser,
	projectHits,
} from "./history-fixtures.ts";

function scopeJournal(file: string, id: string, cwd: string, parentSession?: string): string {
	return historyJournal(
		file,
		{ id, cwd, ...(parentSession === undefined ? {} : { parentSession }) },
		[historyUser(`e-${id}`, `scope needle ${id}`)],
	);
}

function hitId(hits: string, session: string): string {
	const line = requireValue(
		hits.split("\n").find((candidate) => candidate.endsWith(`scope needle ${session}`)),
		session,
	);
	return requireValue(/\[(e-[^\]]+@[^\]]+)\]/u.exec(line)?.[1], line);
}

await test("project history includes owned children from main and resumed child sessions; foreign runs cannot be searched or read", async (t) => {
	const { root, cwd, dir, projectDir, runs } = historyLayout(t);
	const other = join(root, "other");
	const worktree = join(root, "worktree");
	const main = scopeJournal(join(dir, "main.jsonl"), "main", cwd);
	scopeJournal(join(dir, "sibling.jsonl"), "sibling", cwd);
	const fork = scopeJournal(join(runs, "main", "fork", "forked.jsonl"), "forked", worktree, main);
	const fresh = scopeJournal(join(runs, "sibling", "fresh", "fresh.jsonl"), "fresh", worktree);
	const misplaced = scopeJournal(join(dir, "foreign.jsonl"), "foreign", other);
	const otherMain = scopeJournal(join(projectDir(other), "other.jsonl"), "other-main", other);
	for (const [owner, file] of [
		["foreign", misplaced],
		["other-main", otherMain],
	] as const) {
		scopeJournal(join(runs, owner, "run", "hidden.jsonl"), `hidden-${owner}`, cwd, file);
	}

	const { tools, context, select } = await archiveHistory(root);
	const canonical = select(main, { id: "main", cwd });
	const hits = await projectHits(tools, canonical);
	assert.match(hits, /scope needle sibling/u);
	assert.doesNotMatch(hits, /scope needle (?:hidden-|foreign|other-main)/u);
	for (const id of ["forked", "fresh"]) {
		const entry = hitId(hits, id);
		const line = requireValue(
			hits.split("\n").find((candidate) => candidate.includes(`[${entry}]`)),
		);
		assert.match(line, /\[subagent\] \[window/u);
		assert.match(
			toolText(await run(tools, "history", { op: "read", id: entry }, canonical)),
			/\[subagent\] \[window/u,
		);
	}
	for (const owner of ["foreign", "other-main"]) {
		const id = archivedId(`e-hidden-${owner}`, `agent-runs/${owner}/run/hidden.jsonl`);
		await assert.rejects(
			run(tools, "history", { op: "read", id }, canonical),
			/No history entry/u,
		);
	}
	const resumedFork = {
		...context,
		cwd: worktree,
		agentDir: root,
		sessionManager: SessionManager.open(fork, projectDir(worktree)),
	};
	for (const [ctx, expectedChild] of [
		[resumedFork, "fresh"],
		[select(fresh, { id: "fresh", cwd: worktree }), "forked"],
	] as const) {
		const resumed = await projectHits(tools, ctx);
		assert.match(resumed, /scope needle sibling/u);
		hitId(resumed, expectedChild);
		assert.doesNotMatch(resumed, /scope needle (?:hidden-|foreign|other-main)/u);
	}
	assert.match(
		toolText(
			await run(tools, "history", { op: "read", id: hitId(hits, "sibling") }, resumedFork),
		),
		/scope needle sibling$/u,
	);
});

await test("forked descendants inside and outside agent-runs keep ancestry on cold source-qualified reads", async (t) => {
	const { root, cwd, dir, projectDir, runs } = historyLayout(t);
	const worktree = join(root, "worktree");
	scopeJournal(join(dir, "owner.jsonl"), "owner", cwd);
	const sibling = scopeJournal(join(dir, "sibling.jsonl"), "sibling", cwd);
	const runDir = join(runs, "owner", "run");
	const parent = scopeJournal(join(runDir, "parent.jsonl"), "parent", worktree);
	const scenarios = [
		[runDir, "run-fork", "agent-runs/owner/run/run-fork.jsonl"],
		[
			projectDir(worktree),
			"sibling-fork",
			`${basename(projectDir(worktree))}/sibling-fork.jsonl`,
		],
	] as const;
	for (const [directory, id] of scenarios) {
		scopeJournal(join(directory, `${id}.jsonl`), id, worktree, parent);
	}
	const { tools, select } = await archiveHistory(root);
	const ctx = select(sibling, { id: "sibling", cwd });
	for (const [, session, source] of scenarios) {
		const output = toolText(
			await run(
				tools,
				"history",
				{ op: "read", id: archivedId(`e-${session}`, source) },
				ctx,
			),
		);
		assert.ok(output.endsWith(`scope needle ${session}`), output);
	}
	const hits = await projectHits(tools, ctx);
	for (const session of ["parent", "run-fork", "sibling-fork"]) {
		hitId(hits, session);
	}
});

await test("history scopes from the launch header unless the session has no header", async (t) => {
	const { root, cwd, dir, runs } = historyLayout(t);
	const subdir = join(cwd, "subdir");
	const main = scopeJournal(join(dir, "main.jsonl"), "main", cwd);
	scopeJournal(join(dir, "subdir.jsonl"), "subdir", subdir);
	scopeJournal(join(runs, "main", "run", "child.jsonl"), "child", subdir, main);
	scopeJournal(join(dir, "dangling.jsonl"), "dangling", cwd, join(dir, "deleted-parent.jsonl"));
	const cycleA = join(dir, "cycle-a.jsonl");
	const cycleB = scopeJournal(join(dir, "cycle-b.jsonl"), "cycle-b", cwd, cycleA);
	scopeJournal(cycleA, "cycle-a", cwd, cycleB);
	const { tools, select } = await archiveHistory(root);
	const changed = select(join(dir, "current.jsonl"), { id: "current", cwd }, subdir);
	const hits = await projectHits(tools, changed);
	for (const session of ["main", "child", "dangling"]) {
		hitId(hits, session);
	}
	assert.doesNotMatch(hits, /scope needle (?:subdir|cycle)/u);
	const ephemeral = {
		...changed,
		sessionManager: {
			...changed.sessionManager,
			getHeader: () => null,
			getSessionFile: () => undefined,
		},
	};
	const ephemeralHits = await projectHits(tools, ephemeral);
	hitId(ephemeralHits, "subdir");
	assert.doesNotMatch(ephemeralHits, /scope needle main/u);
});

await test("cross-worktree forks and owned runs can search and read the same lineage with accurate provenance", async (t) => {
	const { root, cwd, dir, projectDir, runs } = historyLayout(t);
	const worktreeA = join(root, "worktree-a");
	const worktreeB = join(root, "worktree-b");
	const other = join(root, "other");
	const main = scopeJournal(join(dir, "main.jsonl"), "main", cwd);
	const sibling = scopeJournal(join(dir, "sibling.jsonl"), "sibling", cwd);
	const a = scopeJournal(join(projectDir(worktreeA), "a.jsonl"), "a", worktreeA, main);
	const b = scopeJournal(join(projectDir(worktreeB), "b.jsonl"), "b", worktreeB, a);
	const child = scopeJournal(join(runs, "a", "run", "child.jsonl"), "child", worktreeA);
	scopeJournal(join(dirname(a), "subagents", "nested.jsonl"), "nested", worktreeA, a);
	const foreign = scopeJournal(join(dir, "foreign.jsonl"), "foreign", other);
	scopeJournal(join(dirname(a), "foreign-fork.jsonl"), "foreign-fork", worktreeA, foreign);
	const { tools, select } = await archiveHistory(root);
	const fromSibling = select(sibling, { id: "sibling", cwd });
	const siblingHits = await projectHits(tools, fromSibling);
	const cases = [
		["b", false],
		["child", true],
		["nested", true],
	] as const;
	for (const [session, subagent] of cases) {
		const id = hitId(siblingHits, session);
		const line = requireValue(
			siblingHits.split("\n").find((candidate) => candidate.includes(`[${id}]`)),
		);
		const read = toolText(await run(tools, "history", { op: "read", id }, fromSibling));
		assert.equal(line.includes("[subagent] [window"), subagent, line);
		assert.equal(read.includes("[subagent] [window"), subagent, read);
		assert.ok(read.endsWith(`scope needle ${session}`), read);
	}
	for (const [ctx, additionallyVisible] of [
		[select(b, { id: "b", cwd: worktreeB, parentSession: a }), "child"],
		[select(child, { id: "child", cwd: worktreeA }), "b"],
	] as const) {
		const hits = await projectHits(tools, ctx);
		for (const session of ["main", "sibling", "a", additionallyVisible]) {
			hitId(hits, session);
		}
		assert.doesNotMatch(hits, /scope needle foreign/u);
		assert.match(
			toolText(await run(tools, "history", { op: "read", id: hitId(hits, "sibling") }, ctx)),
			/scope needle sibling$/u,
		);
	}
	assert.doesNotMatch(siblingHits, /scope needle foreign/u);
});

await test("a native main session forked from a child run can search and read its sibling runs", async (t) => {
	const { root, cwd, dir, runs } = historyLayout(t);
	const worktree = join(root, "worktree");
	const journal = (launchCwd: string, sessionDir: string, label: string) => {
		const manager = SessionManager.create(launchCwd, sessionDir);
		const id = manager.appendMessage({
			role: "user",
			content: `scope needle ${label}`,
			timestamp: 1,
		});
		manager.appendMessage(fauxAssistantMessage("done"));
		return { id, file: requireValue(manager.getSessionFile()) };
	};
	const child = journal(worktree, join(runs, "main-a", "first"), "root child");
	const sibling = journal(worktree, join(runs, "main-a", "second"), "other child");
	journal(worktree, join(runs, "other-owner", "third"), "foreign child");
	journal(cwd, dir, "project sibling");
	const manager = SessionManager.forkFrom(child.file, cwd, dir);
	manager.appendMessage({ role: "user", content: "scope needle current main", timestamp: 3 });
	manager.appendCompaction("new window", null, 1000);

	const { tools, context } = await archiveHistory(root);
	const ctx = { ...context, cwd, agentDir: root, sessionManager: manager };
	const hits = await projectHits(tools, ctx);
	for (const label of ["project sibling", "root child", "other child", "current main"]) {
		assert.ok(hits.includes(`scope needle ${label}`), hits);
	}
	assert.doesNotMatch(hits, /scope needle foreign child/u);
	const line = requireValue(
		hits.split("\n").find((hit) => hit.endsWith("scope needle other child")),
	);
	const id = requireValue(/\[([^\]]+@[^\]]+)\]/u.exec(line)?.[1]);
	assert.ok(id.startsWith(`${sibling.id}@`));
	assert.match(
		toolText(await run(tools, "history", { op: "read", id }, ctx)),
		/scope needle other child$/u,
	);
});
