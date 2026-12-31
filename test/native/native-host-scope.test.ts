import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { retainSession, runFixtureGit } from "../fixture-files.ts";
import { requireValue } from "../harness.ts";
import { isolateAgentDir, lastToolResult, textOf, toolTurn } from "../host-helpers.ts";
import {
	fixture,
	nativeCall,
	notesCall,
	reset,
	stubExecutionCwd,
	withTempDir,
	type ExecutionCwdReply,
} from "./native-host-helpers.ts";

function seedPeerSession(
	workspace: string,
	cwd: string,
	userContent: string,
	reply: string,
	phase: string,
): SessionManager {
	const peer = SessionManager.create(cwd);
	peer.appendMessage({ role: "user", content: userContent, timestamp: 1 });
	peer.appendMessage(fauxAssistantMessage(reply));
	retainSession(workspace, peer, phase);
	return peer;
}

await test("all-session history scopes project sessions and their nested subagents", async (t) => {
	let foreignId: string | undefined;
	let ownId: string | undefined;
	let foreignChildId: string | undefined;
	let ownChildId: string | undefined;
	let ownFreshChildId: string | undefined;
	const { session, faux, sessionManager } = await fixture(t, {
		seed(manager) {
			const sessionsRoot = dirname(manager.getSessionDir());
			const archive = (
				cwd: string,
				content: string,
				options: {
					readonly dir?: string;
					readonly parentSession?: string;
					readonly sourceBase?: string;
				} = {},
			) => {
				const dir = options.dir ?? manager.getSessionDir();
				mkdirSync(cwd, { recursive: true });
				mkdirSync(dir, { recursive: true });
				const other = SessionManager.create(cwd, dir);
				if (options.parentSession !== undefined) {
					other.newSession({ parentSession: options.parentSession });
				}
				const id = other.appendMessage({ role: "user", content, timestamp: Date.now() });
				other.appendMessage(fauxAssistantMessage("Archive saved."));
				retainSession(dirname(manager.getCwd()), other, "archive");
				const file = requireValue(other.getSessionFile());
				const source = relative(options.sourceBase ?? manager.getSessionDir(), file);
				return {
					id: `${id}@${hash("sha256", source.replaceAll("\\", "/"), "base64url").slice(0, 10)}`,
					file,
					sessionId: other.getSessionId(),
				};
			};
			const foreignCwd = join(manager.getCwd(), "..", "foreign-project");
			const foreign = archive(foreignCwd, "SCOPE_NEEDLE foreign");
			const own = archive(manager.getCwd(), "SCOPE_NEEDLE own");
			const agentRunDir = (ownerId: string, runId: string) =>
				join(sessionsRoot, "agent-runs", ownerId, runId);
			foreignId = foreign.id;
			ownId = own.id;
			foreignChildId = archive(manager.getCwd(), "SCOPE_NEEDLE foreign child", {
				dir: agentRunDir(foreign.sessionId, "run-1"),
				parentSession: foreign.file,
				sourceBase: sessionsRoot,
			}).id;
			ownChildId = archive(foreignCwd, "SCOPE_NEEDLE own child", {
				dir: agentRunDir(own.sessionId, "run-1"),
				parentSession: own.file,
				sourceBase: sessionsRoot,
			}).id;
			ownFreshChildId = archive(foreignCwd, "SCOPE_NEEDLE own fresh child", {
				dir: agentRunDir(own.sessionId, "run-2"),
				sourceBase: sessionsRoot,
			}).id;
		},
	});
	const search = fauxToolCall("history", { op: "search", query: "SCOPE_NEEDLE", all: true });
	const foreignRead = fauxToolCall("history", { op: "read", id: requireValue(foreignId) });
	const foreignChildRead = fauxToolCall("history", {
		op: "read",
		id: requireValue(foreignChildId),
	});
	const ownRead = fauxToolCall("history", { op: "read", id: requireValue(ownId) });
	const ownChildRead = fauxToolCall("history", { op: "read", id: requireValue(ownChildId) });
	const ownFreshChildRead = fauxToolCall("history", {
		op: "read",
		id: requireValue(ownFreshChildId),
	});
	faux.setResponses([
		toolTurn(search, foreignRead, foreignChildRead, ownRead, ownChildRead, ownFreshChildRead),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("Check archived history.");
	const result = (call: ToolCall) => lastToolResult(sessionManager, { toolCallId: call.id });
	assert.match(textOf(result(search)), /\[user\] SCOPE_NEEDLE own/);
	assert.match(textOf(result(search)), /\[user\] SCOPE_NEEDLE own child/);
	assert.match(textOf(result(search)), /\[user\] SCOPE_NEEDLE own fresh child/);
	assert.doesNotMatch(textOf(result(search)), /\[user\] SCOPE_NEEDLE foreign/);
	assert.equal(result(foreignRead).isError, true);
	assert.equal(result(foreignChildRead).isError, true);
	assert.match(textOf(result(ownRead)), /\[user\] SCOPE_NEEDLE own/);
	assert.match(textOf(result(ownChildRead)), /\[user\] SCOPE_NEEDLE own child/);
	assert.match(textOf(result(ownFreshChildRead)), /\[user\] SCOPE_NEEDLE own fresh child/);
});

for (const kind of ["fork", "agent-run"] as const) {
	await test(`history keeps the active journal and follows destination peers after change_dir (${kind})`, async (t) => {
		await withTempDir(t, "posthorse-history-scope-", async (workspace) => {
			const repoA = join(workspace, "repo-a");
			const repoB = join(workspace, "repo-b");
			isolateAgentDir(t, join(workspace, "agent"));
			for (const [cwd, text] of [
				[repoA, "PEER_SCOPE_NEEDLE: launch project"],
				[repoB, "PEER_SCOPE_NEEDLE: destination project"],
			] as const) {
				mkdirSync(join(cwd, "sub"), { recursive: true });
				runFixtureGit(["init", "-q"], { cwd });
				seedPeerSession(workspace, cwd, text, "Peer reply.", "peer");
			}

			const parent = seedPeerSession(
				workspace,
				repoA,
				"Start a session in the launch project.",
				"Parent reply.",
				"parent-initial",
			);
			const parentDir = parent.getSessionDir();
			let activeCwd = join(repoA, "sub");
			let archivedId = "";
			const archived = "PEER_SCOPE_NEEDLE: abandoned branch";
			const inContext = "PEER_SCOPE_NEEDLE: active branch";
			const parentOnly = "PEER_SCOPE_NEEDLE: parent after fork";
			const fork = await fixture(t, {
				cwd: repoA,
				manager: (cwd) => {
					const dir =
						kind === "fork"
							? parentDir
							: join(dirname(parentDir), "agent-runs", "owner-a", "run-a");
					return SessionManager.forkFrom(requireValue(parent.getSessionFile()), cwd, dir);
				},
				seed(manager) {
					const branchPoint = requireValue(manager.getLeafId());
					archivedId = manager.appendMessage({
						role: "user",
						content: archived,
						timestamp: 1,
					});
					manager.branch(branchPoint);
					manager.appendMessage({ role: "user", content: inContext, timestamp: 2 });
				},
				afterExtension(pi) {
					stubExecutionCwd(pi, () => ({ cwd: activeCwd }));
				},
			});
			parent.appendMessage({ role: "user", content: parentOnly, timestamp: 3 });
			parent.appendMessage(fauxAssistantMessage("Parent reply after the fork."));
			retainSession(workspace, parent, "parent");
			for (const [cwd, nextCwd, expected, other] of [
				[repoA, repoB, "launch project", "destination project"],
				[repoB, repoA, "destination project", "launch project"],
			] as const) {
				activeCwd = join(cwd, "sub");
				const result = await nativeCall(
					fork,
					fauxToolCall("history", {
						op: "search",
						query: "PEER_SCOPE_NEEDLE",
						all: true,
					}),
				);
				const output = textOf(result);
				assert.equal(result.isError, false, output);
				assert.ok(output.includes(`PEER_SCOPE_NEEDLE: ${expected}`), output);
				assert.ok(!output.includes(`PEER_SCOPE_NEEDLE: ${other}`), output);
				assert.equal(output.includes(parentOnly), cwd === repoA, output);
				assert.ok(!output.includes(inContext), output);
				assert.ok(output.includes(archived), output);
				assert.match(output, /\[Skipped \d+ matches already in your active context\.\]/u);

				const [qualified] = requireValue(output.match(new RegExp(`${archivedId}@[\\w-]+`)));
				const peer = requireValue(
					output.match(
						/\[([\w-]+@[\w-]+)\] \[user\] PEER_SCOPE_NEEDLE: (?:launch|destination) project/u,
					)?.[1],
				);
				activeCwd = nextCwd;
				for (const id of [archivedId, qualified]) {
					const read = await nativeCall(
						fork,
						fauxToolCall("history", { op: "read", id }),
					);
					assert.equal(read.isError, false, textOf(read));
					assert.ok(textOf(read).includes(archived), textOf(read));
					if (id === qualified) {
						assert.ok(textOf(read).includes(`[${id}]`), textOf(read));
					}
				}
				const excluded = await nativeCall(
					fork,
					fauxToolCall("history", { op: "read", id: peer }),
				);
				assert.equal(excluded.isError, true, textOf(excluded));
				assert.match(textOf(excluded), /No history entry/u);
			}
		});
	});
}

await test("history recovers current-session entries after change_dir is removed", async (t) => {
	await withTempDir(t, "posthorse-history-missing-cwd-", async (workspace) => {
		const launch = join(workspace, "launch");
		const selected = join(workspace, "worktree");
		mkdirSync(launch);
		mkdirSync(selected);
		const message = "CURRENT_SESSION_NEEDLE before rollover";
		const unavailable = `Working directory is no longer available: ${selected}`;
		const h = await fixture(t, {
			cwd: launch,
			seed(manager) {
				manager.appendMessage({ role: "user", content: message, timestamp: 1 });
				manager.appendMessage(fauxAssistantMessage("Saved reply."));
				reset(manager, "Carry on.");
			},
			afterExtension(pi) {
				stubExecutionCwd(pi, () =>
					existsSync(selected) ? { cwd: selected } : { error: unavailable },
				);
			},
		});
		const search = (all?: boolean) =>
			nativeCall(
				h,
				fauxToolCall("history", {
					op: "search",
					query: message,
					...(all === undefined ? {} : { all }),
				}),
			);
		const before = await search(true);
		assert.equal(before.isError, false, textOf(before));
		const [qualified, entryId] = requireValue(textOf(before).match(/\b([\w-]+)@[\w-]+/u));
		const id = requireValue(entryId);
		rmSync(selected, { recursive: true });

		for (const all of [false, undefined]) {
			const result = await search(all);
			assert.equal(result.isError, false, textOf(result));
			assert.ok(textOf(result).includes(`[${id}] [user] ${message}`), textOf(result));
		}
		for (const reference of [id, qualified]) {
			const result = await nativeCall(
				h,
				fauxToolCall("history", { op: "read", id: reference }),
			);
			assert.equal(result.isError, false, textOf(result));
			assert.ok(textOf(result).includes(`[${reference}]`), textOf(result));
			assert.ok(textOf(result).includes(`[user] ${message}`), textOf(result));
		}
		const projectWide = await search(true);
		assert.equal(projectWide.isError, true);
		assert.equal(textOf(projectWide), unavailable);
	});
});

await test("notes and history honor active change_dir execution cwd and fail closed on removed cwd", async (t) => {
	await withTempDir(t, "posthorse-active-cwd-", async (workspace) => {
		const launchDir = join(workspace, "ecosystem");
		const docsDir = join(launchDir, "docs");
		const repoB = join(workspace, "repo-b");
		const repoBSub = join(repoB, "sub");
		mkdirSync(docsDir, { recursive: true });
		mkdirSync(repoBSub, { recursive: true });
		runFixtureGit(["init", "-q"], { cwd: launchDir });
		runFixtureGit(["init", "-q"], { cwd: repoB });

		isolateAgentDir(t, join(workspace, "agent"));
		const repoBSession = seedPeerSession(
			workspace,
			repoB,
			"REPO_B_HISTORICAL_NEEDLE: destination session content",
			"Repo B historical answer.",
			"repo-b",
		);
		seedPeerSession(
			workspace,
			launchDir,
			"REPO_A_HISTORICAL_NEEDLE: launch session content",
			"Repo A historical answer.",
			"repo-a",
		);

		let activeReply: ExecutionCwdReply | undefined;
		const targetManagers = new Set<unknown>();
		const main = await fixture(t, {
			cwd: launchDir,
			manager: (cwd) => SessionManager.create(cwd),
			afterExtension(pi) {
				stubExecutionCwd(pi, (query) =>
					targetManagers.has(query["sessionManager"]) ? activeReply : undefined,
				);
			},
		});
		targetManagers.add(main.sessionManager);

		activeReply = { cwd: repoB };
		const writeReceipt = await notesCall(main, {
			op: "write",
			path: "slice.md",
			content: "scoped to repoB",
		});
		const expectedNotePath = join(repoB, ".pi", "notes", "slice.md");
		assert.match(
			writeReceipt,
			new RegExp(expectedNotePath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
		);
		assert.equal(readFileSync(expectedNotePath, "utf8"), "scoped to repoB");
		assert.equal(existsSync(join(launchDir, ".pi", "notes", "slice.md")), false);
		assert.match(await notesCall(main, { op: "list" }), /slice\.md/u);

		assert.notEqual(main.sessionManager.getSessionDir(), repoBSession.getSessionDir());
		for (const [cwd, expected, other] of [
			[docsDir, "REPO_A_HISTORICAL_NEEDLE: launch session content", "REPO_B"],
			[repoB, "REPO_B_HISTORICAL_NEEDLE: destination session content", "REPO_A"],
			[repoBSub, "REPO_B_HISTORICAL_NEEDLE: destination session content", "REPO_A"],
		] as const) {
			activeReply = { cwd };
			const search = await nativeCall(
				main,
				fauxToolCall("history", { op: "search", query: "HISTORICAL_NEEDLE", all: true }),
			);
			const output = textOf(search);
			assert.equal(search.isError, false, output);
			assert.ok(output.includes(expected), `${cwd}: ${output}`);
			assert.ok(!output.includes(other), `${cwd}: ${output}`);
			const id = requireValue(output.match(/\b[\w-]+@[\w-]+/u)?.[0]);
			const read = await nativeCall(main, fauxToolCall("history", { op: "read", id }));
			assert.equal(read.isError, false, textOf(read));
			assert.ok(textOf(read).includes(expected), `${cwd}: ${textOf(read)}`);
		}

		const deletedDir = join(workspace, "deleted-worktree");
		activeReply = {
			cwd: deletedDir,
			error: `Working directory is no longer available: ${deletedDir}`,
		};
		const failedNotes = await nativeCall(main, fauxToolCall("notes", { op: "list" }));
		assert.equal(failedNotes.isError, true);
		assert.match(textOf(failedNotes), /Working directory is no longer available:/u);

		const failedHistory = await nativeCall(
			main,
			fauxToolCall("history", { op: "search", query: "REPO_B", all: true }),
		);
		assert.equal(failedHistory.isError, true);
		assert.match(textOf(failedHistory), /Working directory is no longer available:/u);
	});
});
