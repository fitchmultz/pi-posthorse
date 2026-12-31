import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { isToolOnlyHost, observeSessionStart, resolveAgentDir } from "../../src/host.ts";
import { NOTES_BINDING } from "../../src/note-scopes.ts";
import { withPublicationClaim } from "../../src/note-snapshots.ts";
import {
	POSTHORSE_CAPABILITIES_REPLY,
	POSTHORSE_CAPABILITIES_REQUEST,
	POSTHORSE_PEER_PROTOCOL,
	negotiatePosthorseComposition,
} from "../../src/peer-contract.ts";
import { hostProviderSummaryScope } from "../../src/provider-summary.ts";
import {
	executeFixtureTool,
	fixtureAgentDir,
	fixturePolicy,
	loadFixture,
	requireValue,
} from "../harness.ts";
import { notesIn, run, setup, toolText } from "../posthorse-helpers.ts";

function project(t: TestContext): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posthorse-tool-host-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

await test("session-start directories and tool-only flags remain isolated across overlapping managers", () => {
	const left = { sessionManager: {} };
	const right = { sessionManager: { getAgentDir: () => "" } };
	observeSessionStart({ toolHost: true, agentDir: "/agent/left" }, left);
	observeSessionStart({ agentDir: "/agent/right" }, right);
	assert.equal(resolveAgentDir({ ...left }), "/agent/left");
	assert.equal(resolveAgentDir({ ...right }), "/agent/right");
	assert.equal(resolveAgentDir({ ...left, agentDir: "/agent/context" }), "/agent/context");
	assert.equal(isToolOnlyHost(left), true);
	assert.equal(isToolOnlyHost(right), false);
	observeSessionStart({}, left);
	assert.equal(isToolOnlyHost(left), false);
	assert.equal(resolveAgentDir(left), fixtureAgentDir);
	assert.equal(resolveAgentDir(right), "/agent/right");
});

await test("a tool host without an agentDir can use project notes but never ambient package notes or history", async (t) => {
	const root = project(t);
	const ambient = join(root, ".pi", "agent");
	const pkg = join(ambient, "git", "github.com", "owner", "package");
	const repo = join(root, "git", "work", "team", "repo");
	for (const cwd of [pkg, repo]) {
		mkdirSync(cwd, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd });
	}
	const { context, handlers, tools } = await setup();
	const ctx = {
		...context,
		cwd: pkg,
		sessionManager: {
			...context.sessionManager,
			getAgentDir: () => "",
			getSessionDir: () => "",
		},
	};
	let ambientReads = 0;
	// Count lookups, not environment copies passed to child processes during a local write.
	t.mock.property(
		process,
		"env",
		Object.defineProperty({ ...process.env }, "PI_CODING_AGENT_DIR", {
			enumerable: false,
			get() {
				ambientReads++;
				return ambient;
			},
		}),
	);
	await requireValue(handlers.get("session_start"))({ toolHost: true }, ctx);
	const missing = /tool-only host.*explicit agentDir/iu;
	assert.throws(() => resolveAgentDir(ctx), missing);
	const write = { op: "write", path: "task.md", content: "local" };
	await assert.rejects(run(tools, "notes", write, ctx), missing);
	await assert.rejects(
		run(tools, "history", { op: "search", query: "local", all: true }, ctx),
		missing,
	);
	await run(tools, "notes", write, { ...ctx, cwd: repo });
	assert.equal(readFileSync(join(repo, ".pi", "notes", "task.md"), "utf8"), "local");
	assert.equal(ambientReads, 0);
	assert.deepEqual(readdirSync(ambient), ["git"]);
	assert.equal(existsSync(join(pkg, ".pi")), false);
});

for (const source of ["context", "manager", "event"]) {
	await test(`package notes and history use only the ${source} agent directory`, async (t) => {
		const root = project(t);
		const agent = join(root, "isolated");
		const pkg = join("github.com", "owner", "package");
		const cwd = join(agent, "git", pkg);
		const sessionDir = join(agent, "sessions", "project");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd });
		const { context, handlers, tools } = await setup();
		const ignored = join(root, "ignored");
		const fromManager = source === "manager" ? agent : ignored;
		const sessionManager = {
			...context.sessionManager,
			getAgentDir: () => (source === "event" ? "" : fromManager),
			getSessionDir: () => sessionDir,
			getHeader: () => ({ ...requireValue(context.sessionManager.getHeader()), cwd }),
		};
		const ctx = {
			...context,
			cwd,
			sessionManager,
			agentDir: source === "context" ? agent : "",
		};
		const ambient = readdirSync(fixtureAgentDir, { recursive: true });
		await requireValue(handlers.get("session_start"))(
			{ toolHost: true, agentDir: source === "event" ? agent : ignored },
			ctx,
		);
		assert.equal(resolveAgentDir(ctx), agent);
		await run(tools, "notes", { op: "write", path: "task.md", content: "isolated" }, ctx);
		assert.equal(readFileSync(join(agent, "notes", pkg, "task.md"), "utf8"), "isolated");
		const header = { ...sessionManager.getHeader(), id: "other" };
		const message = {
			type: "message",
			id: "item",
			parentId: null,
			timestamp: header.timestamp,
			message: { role: "user", content: "isolation-sentinel" },
		};
		writeFileSync(
			join(sessionDir, "other.jsonl"),
			`${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
		);
		const history = await run(
			tools,
			"history",
			{ op: "search", all: true, query: "isolation-sentinel" },
			ctx,
		);
		assert.match(toolText(history), /isolation-sentinel/u);
		assert.ok(existsSync(join(agent, "cache", "posthorse")));
		assert.deepEqual(readdirSync(fixtureAgentDir, { recursive: true }), ambient);
		assert.equal(existsSync(ignored), false);
	});
}

await test("tool hosts announce the same authoritative capabilities before and after startup, without eager notes", async (t) => {
	const synchronousBus = new EventEmitter();
	const events = {
		on(channel: string, handler: (data: unknown) => void) {
			synchronousBus.on(channel, handler);
			return () => {
				synchronousBus.off(channel, handler);
			};
		},
		emit(channel: string, data: unknown) {
			synchronousBus.emit(channel, data);
		},
	};
	const { context } = await setup();
	const ctx = { ...context, cwd: project(t) };
	const { extension, runtime } = await loadFixture((pi) =>
		createPosthorse(fixturePolicy)({ ...pi, events }),
	);
	const entries: string[] = [];
	runtime.appendEntry = (type) => {
		entries.push(type);
	};
	const announcements: unknown[] = [];
	const replies: unknown[] = [];
	const steering: unknown[] = [];
	events.on(POSTHORSE_CAPABILITIES_REPLY, (value) => {
		announcements.push(value);
	});
	events.on("pi-posthorse:steering-budget", (value) => {
		steering.push(value);
	});
	const request = (requestId: string) =>
		events.emit(POSTHORSE_CAPABILITIES_REQUEST, {
			requestId,
			reply: (value: unknown) => {
				replies.push(value);
			},
		});
	const broken = () =>
		events.emit(POSTHORSE_CAPABILITIES_REQUEST, {
			requestId: "broken",
			reply: () => {
				throw new Error("peer failed");
			},
		});
	for (const handler of requireValue(extension.handlers.get("model_select"))) {
		await handler({}, ctx);
	}
	broken();
	request("early");
	assert.equal(replies.length, 0);
	assert.equal(announcements.length, 0);
	for (const handler of requireValue(extension.handlers.get("session_start"))) {
		await handler({ type: "session_start", toolHost: true }, ctx);
	}
	for (const handler of requireValue(extension.handlers.get("turn_end"))) {
		await handler({ type: "turn_end", outcome: "completed" }, ctx);
	}
	assert.deepEqual(steering, []);
	const capabilities = {
		protocol: POSTHORSE_PEER_PROTOCOL,
		hostKind: "coding-agent-tool-host",
		toolHostOnly: true,
		compaction: { providerSummary: "unsupported", mode: "off" },
	} as const;
	const expected = { capabilities, negotiated: negotiatePosthorseComposition(capabilities) };
	assert.deepEqual(announcements, [expected]);
	assert.deepEqual(replies, [{ ...expected, requestId: "early" }]);
	assert.doesNotThrow(broken);
	request("late");
	assert.deepEqual(replies, [
		{ ...expected, requestId: "early" },
		{ ...expected, requestId: "late" },
	]);
	assert.equal(entries.length, 0);
	await executeFixtureTool(
		extension,
		"notes",
		{ op: "write", path: "lazy.md", content: "ready" },
		ctx,
	);
	assert.ok(entries.includes(NOTES_BINDING));
	assert.equal(readFileSync(join(ctx.cwd, ".pi", "notes", "lazy.md"), "utf8"), "ready");
});

await test("startup and model selection reuse the provider-summary projection until the leaf or session changes", async (t) => {
	const cwd = project(t);
	const manager = SessionManager.inMemory(cwd);
	const build = t.mock.method(manager, "buildSessionProjection");
	const { context, handlers } = await setup();
	const ctx = {
		...context,
		cwd,
		sessionManager: manager,
		model: { ...context.model, provider: "chatgpt-rotate" },
	};
	const selectModel = requireValue(handlers.get("model_select"));

	await requireValue(handlers.get("session_start"))({ reason: "startup" }, ctx);
	assert.equal(build.mock.callCount(), 1);
	await selectModel({}, ctx);
	await selectModel({}, ctx);
	assert.equal(build.mock.callCount(), 1);

	manager.appendMessage({ role: "user", content: "Changed leaf", timestamp: 1 });
	await selectModel({}, ctx);
	assert.equal(build.mock.callCount(), 2);

	manager.newSession();
	await selectModel({}, ctx);
	assert.equal(build.mock.callCount(), 3);
	manager.newSession();
	await selectModel({}, ctx);
	assert.equal(build.mock.callCount(), 4, "a new session can have the same empty leaf");

	manager.appendMessage({
		role: "user",
		content: "A rotated response changed the leaf",
		timestamp: 2,
	});
	await requireValue(handlers.get("turn_end"))({ outcome: "error", toolResults: [] }, ctx);
	assert.equal(build.mock.callCount(), 5);
	await requireValue(handlers.get("session_tree"))({}, ctx);
	assert.equal(build.mock.callCount(), 6, "tree navigation rebuilds advertised capability state");
});

await test("tool-only hosts do not schedule resets, report invented budgets, or compact", async () => {
	const { tools, context, handlers } = await setup();
	const ctx = {
		...context,
		getContextUsage: (): never => {
			throw new Error("no model loop");
		},
	};
	await requireValue(handlers.get("session_start"))({ toolHost: true }, ctx);
	await assert.rejects(
		run(tools, "new_context", {}, ctx),
		/new_context is unavailable in a tool-only host without an active model loop\./u,
	);
	assert.equal(
		toolText(await run(tools, "get_context_remaining", {}, ctx)),
		"Context usage is unavailable in a tool-only host without an active model loop.",
	);
	for (const name of ["turn_end", "session_before_compact"]) {
		assert.equal(await requireValue(handlers.get(name))({}, ctx), undefined);
	}
	assert.equal(
		requireValue(handlers.get("context_with_system"))(
			{
				messages: [
					{ role: "system", content: "policy", sections: {}, timestamp: 0 },
					{ role: "user", content: "hello", timestamp: 1 },
				],
			},
			ctx,
		),
		undefined,
		"tool-only hosts never mutate context or journal guidance",
	);
	assert.equal(
		hostProviderSummaryScope(
			{
				provider: "openai",
				api: "openai-responses",
				id: "gpt-6.3-astra",
				compat: {
					supportsMidConvoEffort: true,
					supportsMidConvoSystemMessages: true,
					supportsAdditionalTools: true,
				},
			},
			{ hostSupportsProviderSummary: false },
		),
		undefined,
	);
});

await test("independent tool-host reads do not inherit a previous page reservation", async (t) => {
	const { tools, context, handlers } = await setup();
	const cwd = project(t);
	const ctx = {
		...context,
		cwd,
		sessionManager: SessionManager.inMemory(cwd),
		getContextUsage: () => undefined,
	};
	await requireValue(handlers.get("session_start"))({ toolHost: true }, ctx);
	const path = "long.md";
	await run(tools, "notes", { op: "write", path, content: "n".repeat(45_000) }, ctx);
	const ends: number[] = [];
	for (let read = 0; read < 3; read++) {
		const { details } = await run(tools, "notes", { op: "read", path, offset: 0 }, ctx);
		assert.ok(details?.kind === "note-read");
		ends.push(details.end);
	}
	const first = requireValue(ends[0]);
	assert.ok(first > 39_000, `expected a full first page, got ${first} characters`);
	assert.deepEqual(ends, [first, first, first]);
});

function metadata(root: string, path: string, key: string) {
	const note = hash("sha256", path).slice(0, 16);
	const id = hash("sha256", key);
	return {
		intent: join(root, `.posthorse-append-intent-${note}-${id}.json`),
		receipt: join(root, `.posthorse-append-receipt-${id}.json`),
	};
}

async function openNotes(cwd: string) {
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	return async (params: Readonly<Record<string, unknown>>) => toolText(await notes(cwd, params));
}
const request = { op: "append", path: "task.md", content: "résumé", idempotencyKey: "once" };
for (const op of ["append", "write"]) {
	await test(`${op} retries require the exact path, operation, and unnormalized content`, async (t) => {
		const cwd = project(t);
		const root = join(cwd, ".pi", "notes");
		const original = { ...request, op };
		const first = await (await openNotes(cwd))(original);
		const { tools, context } = await setup();
		const retry = notesIn(tools, context);
		const expected = op === "append" ? "résumé\n" : "résumé";
		for (const change of [
			{ content: "different" },
			{ content: "résumé\n" },
			{ op: op === "append" ? "write" : "append" },
			{ path: "other.md" },
		]) {
			const result = await retry(cwd, { ...original, ...change });
			assert.ok("isError" in result && result.isError === true, toolText(result));
			assert.match(toolText(result), /idempotency key.*conflict/iu);
			assert.equal(readFileSync(join(root, request.path), "utf8"), expected);
			assert.equal(existsSync(join(root, "other.md")), false);
		}
		await retry(cwd, { op: "write", path: request.path, content: "later" });
		assert.equal(toolText(await retry(cwd, original)), first);
		assert.equal(readFileSync(join(root, request.path), "utf8"), "later");
	});
}

await test("simultaneous uses of a key on different paths publish only the winning note", async (t) => {
	const cwd = project(t);
	const root = join(cwd, ".pi", "notes");
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const paths = [request.path, "other.md"];
	const results = await Promise.all(paths.map((path) => notes(cwd, { ...request, path })));
	const conflicts = results.filter((result) => "isError" in result && result.isError === true);
	assert.equal(conflicts.length, 1);
	assert.match(toolText(requireValue(conflicts[0])), /idempotency key.*conflict/iu);
	const published = paths.filter((path) => existsSync(join(root, path)));
	assert.equal(published.length, 1);
	const winner = requireValue(published[0]);
	assert.equal(readFileSync(join(root, winner), "utf8"), "résumé\n");
	const { receipt } = metadata(root, winner, request.idempotencyKey);
	assert.deepEqual(readdirSync(root).toSorted(), [basename(receipt), winner].toSorted());
});

await test("receipts are isolated per key and hidden from list, search, and reads", async (t) => {
	const cwd = project(t);
	const root = join(cwd, ".pi", "notes");
	const notes = await openNotes(cwd);
	const first = await notes(request);
	assert.equal(await notes(request), first);
	await notes({ ...request, idempotencyKey: "twice" });
	await notes({ ...request, path: "other.md", idempotencyKey: "third" });
	const retry = await openNotes(cwd);
	assert.equal(await retry(request), first);
	assert.equal(readFileSync(join(root, "task.md"), "utf8"), "résumé\nrésumé\n");
	assert.equal(readFileSync(join(root, "other.md"), "utf8"), "résumé\n");
	assert.equal(
		readdirSync(root).filter((name) => name.startsWith(".posthorse-append-receipt-")).length,
		3,
	);
	assert.doesNotMatch(await retry({ op: "list" }), /\.posthorse-append-/u);
	assert.match(await retry({ op: "search", query: "appliedAt" }), /No notes match/u);
	const { receipt } = metadata(root, request.path, request.idempotencyKey);
	for (const path of [receipt, basename(receipt)]) {
		await assert.rejects(retry({ op: "read", path }), /reserved/u);
	}
});

/** Stop at a real metadata publication boundary; the next call uses a fresh extension. */
async function interrupt(
	t: TestContext,
	stage: "intent" | "receipt",
	mutation = request,
	target = mutation.path,
	initial: string | null = "initial",
) {
	const cwd = project(t);
	const root = join(cwd, ".pi", "notes");
	const note = join(root, mutation.path);
	const files = metadata(root, target, mutation.idempotencyKey);
	const notes = await openNotes(cwd);
	if (initial === null) {
		mkdirSync(root, { recursive: true });
	} else {
		await notes({ op: "write", path: target, content: initial });
	}
	if (target !== mutation.path) {
		symlinkSync(target, note, "file");
	}
	const rename = fs.rename;
	const failing = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
		if (stage === "receipt" && args[1] === files.receipt) {
			throw new Error("interrupted");
		}
		await rename(...args);
		if (stage === "intent" && args[1] === files.intent) {
			throw new Error("interrupted");
		}
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(notes(mutation), /interrupted/u);
	} finally {
		failing.mock.restore();
		syncBuiltinESMExports();
	}
	assert.ok(existsSync(files.intent));
	assert.equal(existsSync(files.receipt), false);
	return { ...files, note, retry: await openNotes(cwd) };
}

for (const stage of ["intent", "receipt"] as const) {
	await test(`a retry cannot substitute new content after interrupted ${stage} publication`, async (t) => {
		const { note, retry } = await interrupt(t, stage);
		const before = stage === "intent" ? "initial" : "initial\nrésumé\n";
		assert.match(await retry({ ...request, content: "replacement" }), /conflict/iu);
		assert.equal(readFileSync(note, "utf8"), before);
		await retry(request);
		assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\n");
		assert.match(await retry({ ...request, content: "résumé\n" }), /conflict/iu);
	});
}

await test("a recovered write receipt keeps the original operation and exact bytes", async (t) => {
	const write = { ...request, op: "write" };
	const { note, retry } = await interrupt(t, "receipt", write);
	assert.match(await retry(request), /conflict/iu);
	await retry({ op: "append", path: request.path, content: "later" });
	await retry(write);
	assert.equal(readFileSync(note, "utf8"), "résumé\nlater\n");
});

await test("a crash after append but before receipt recovers exactly once on restart", async (t) => {
	const { note, intent, receipt, retry } = await interrupt(t, "receipt");
	assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\n");
	assert.doesNotMatch(await retry({ op: "list" }), /\.posthorse-append-/u);
	assert.match(await retry({ op: "search", query: "preDigest" }), /No notes match/u);
	await assert.rejects(retry({ op: "read", path: basename(intent) }), /reserved/u);
	await retry(request);
	assert.ok(existsSync(receipt));
	assert.equal(existsSync(intent), false);
	assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\n");
});

await test("a subsequent append settles an interrupted successful append before adding its own bytes", async (t) => {
	const { note, intent, receipt, retry } = await interrupt(t, "receipt");
	await retry({ op: "append", path: request.path, content: "later" });
	assert.equal(existsSync(intent), false);
	assert.ok(existsSync(receipt));
	await retry(request);
	assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\nlater\n");
});

await test("a shared intent prefix cannot settle another physical file's append", async (t) => {
	const { note, intent, receipt, retry } = await interrupt(t, "receipt");
	const other = "another.md";
	writeFileSync(join(dirname(note), other), readFileSync(note));
	// Force the prefix collision that case folding produces on case-sensitive macOS volumes.
	const collision = metadata(dirname(note), other, request.idempotencyKey).intent;
	renameSync(intent, collision);
	await retry({ op: "write", path: other, content: "independent" });
	assert.ok(existsSync(collision));
	assert.equal(existsSync(receipt), false);
	assert.match(await retry({ ...request, path: other }), /conflict/iu);
	renameSync(collision, intent);
	await retry(request);
	assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\n");
});

await test("a write using a case alias settles the original path's intent before replacing it", async (t) => {
	const { note, intent, receipt, retry } = await interrupt(t, "receipt");
	const alias = note.replace(/task\.md$/u, "Task.md");
	const path = existsSync(alias) ? "Task.md" : request.path;
	await retry({ op: "write", path, content: "replacement" });
	assert.equal(existsSync(intent), false);
	assert.ok(existsSync(receipt));
	await retry(request);
	assert.equal(readFileSync(note, "utf8"), "replacement");
});

await test("an identical unkeyed append cannot take credit for an unapplied intent", async (t) => {
	const { note, intent, receipt, retry } = await interrupt(t, "intent");
	assert.equal(readFileSync(note, "utf8"), "initial");
	await retry({ op: "append", path: request.path, content: request.content });
	assert.equal(existsSync(intent), false);
	assert.equal(existsSync(receipt), false);
	await retry(request);
	assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\nrésumé\n");
});

await test("a dangling root note alias cannot create a file inside managed forks", async (t) => {
	const cwd = project(t);
	const root = join(cwd, ".pi", "notes");
	mkdirSync(join(root, ".forks"), { recursive: true });
	symlinkSync(join(".forks", "new.md"), join(root, request.path), "file");
	const notes = await openNotes(cwd);
	await assert.rejects(notes(request), /leaves its scope through a filesystem alias/u);
	assert.equal(existsSync(join(root, ".forks", "new.md")), false);
});

await test("a dangling symlink claims the real note before its first append creates it", async (t) => {
	const alias = { ...request, path: "alias.md" };
	const { note, receipt, retry } = await interrupt(t, "receipt", alias, "real.md", null);
	await retry({ op: "append", path: "real.md", content: "later" });
	assert.match(readFileSync(receipt, "utf8"), /"status":"committed"/u);
	assert.equal(readFileSync(note, "utf8"), "résumé\nlater\n");
});

await test("the real note settles an interrupted append after its alias is removed", async (t) => {
	const alias = { ...request, path: "alias.md" };
	const { note, receipt, retry } = await interrupt(t, "receipt", alias, "real.md");
	unlinkSync(note);
	await retry({ op: "append", path: "real.md", content: "later" });
	assert.match(readFileSync(receipt, "utf8"), /"status":"committed"/u);
	assert.equal(readFileSync(join(dirname(note), "real.md"), "utf8"), "initial\nrésumé\nlater\n");
});

await test("a symlink append shares the real note's claim and cannot satisfy its unapplied intent", async (t) => {
	const original = { ...request, path: "real.md" };
	const { note, intent, receipt, retry } = await interrupt(t, "intent", original);
	const root = dirname(note);
	symlinkSync(original.path, join(root, "alias.md"), "file");
	const claims: string[] = [];
	const { rename } = fs;
	const moves = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
		await rename(...args);
		const destination = args[1];
		if (
			typeof destination === "string" &&
			basename(destination).startsWith(".posthorse-append-claim-")
		) {
			claims.push(destination);
		}
	});
	syncBuiltinESMExports();
	try {
		await retry({ op: "append", path: "alias.md", content: original.content });
		assert.equal(existsSync(intent), false);
		assert.equal(existsSync(receipt), false);
		assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\n");
		await retry(original);
		assert.equal(claims.length, 2);
		assert.equal(claims[0], claims[1]);
		assert.ok(existsSync(receipt));
		assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\nrésumé\n");
	} finally {
		moves.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("a conflicting key stays rejected after an external rewrite without blocking new mutations", async (t) => {
	const { note, intent, receipt, retry } = await interrupt(t, "receipt");
	writeFileSync(note, "external edit");
	for (let i = 0; i < 2; i++) {
		await assert.rejects(retry(request), /changed during an interrupted append/u);
		assert.equal(existsSync(intent), false);
		assert.match(readFileSync(receipt, "utf8"), /"status":"conflict"/u);
		assert.equal(readFileSync(note, "utf8"), "external edit");
	}
	await retry({ ...request, idempotencyKey: "new", content: "new record" });
	await assert.rejects(retry(request), /changed during an interrupted append/u);
	assert.equal(readFileSync(note, "utf8"), "external edit\nnew record\n");
});

await test("mutation claims publish and retire a complete owner directory atomically", async (t) => {
	const root = project(t);
	const claim = join(root, ".posthorse-append-claim-test");
	const { rename } = fs;
	const transitions: string[] = [];
	const moves = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
		const [from, to] = args;
		if (from === claim || to === claim) {
			const markers = readdirSync(from);
			assert.equal(markers.length, 1);
			assert.match(requireValue(markers[0]), new RegExp(`^${process.pid}-`, "u"));
			await rename(from, to);
			assert.deepEqual(readdirSync(to), markers);
			assert.equal(existsSync(from), false);
			transitions.push(to === claim ? "acquire" : "release");
			return;
		}
		await rename(...args);
	});
	syncBuiltinESMExports();
	try {
		const acquired = await withPublicationClaim(claim, async () => {
			transitions.push("publish");
			const rival = join(root, "rival");
			mkdirSync(rival);
			writeFileSync(join(rival, `${process.pid}-${randomUUID()}`), "rival");
			await assert.rejects(rename(rival, claim), (error: NodeJS.ErrnoException) => {
				t.diagnostic(
					`${process.platform} rename onto a marked claim: ${error.code ?? "unknown"}`,
				);
				return ["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(error.code ?? "");
			});
			rmSync(rival, { recursive: true });
		});
		assert.equal(acquired, true);
		assert.deepEqual(transitions, ["acquire", "publish", "release"]);
		assert.deepEqual(readdirSync(root), []);
	} finally {
		moves.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("two independent Node processes recovering a dead claim append the same key exactly once", async (t) => {
	const cwd = project(t);
	const root = join(cwd, ".pi", "notes");
	mkdirSync(root, { recursive: true });
	const claim = join(
		root,
		`.posthorse-append-claim-${hash("sha256", request.path).slice(0, 16)}`,
	);
	execFileSync(process.execPath, [
		"--input-type=module",
		"-e",
		`import { withPublicationClaim } from ${JSON.stringify(new URL("../../src/note-snapshots.ts", import.meta.url).href)};
		await withPublicationClaim(process.argv[1], () => process.exit(0));`,
		claim,
	]);
	assert.equal(readdirSync(claim).length, 1);
	const script = `import { once } from "node:events";
import { setup, notesIn } from ${JSON.stringify(new URL("../posthorse-helpers.ts", import.meta.url).href)};
const { tools, context } = await setup();
const ready = once(process.stdin, "data");
console.log("ready");
await ready;
await notesIn(tools, context)(process.cwd(), ${JSON.stringify(request)});`;
	const closed: Promise<void>[] = [];
	await using cleanup = new AsyncDisposableStack();
	// Dispose every child before joining their close events, including after a spawn error.
	cleanup.defer(async () => {
		await Promise.all(closed);
	});
	const peers = [0, 1].map(() => {
		const child = cleanup.use(
			spawn(process.execPath, ["--input-type=module", "-e", script], {
				cwd,
				timeout: 30_000,
				stdio: ["pipe", "pipe", "inherit"],
			}),
		);
		closed.push(
			new Promise<void>((resolveClose) => {
				child.once("close", () => resolveClose());
			}),
		);
		const exit = once(child, "exit");
		const ready = once(child.stdout, "data");
		return { child, exit, ready };
	});
	await Promise.all(peers.map(({ ready, exit }) => Promise.race([ready, exit])));
	for (const { child } of peers) {
		child.stdin.end("go");
	}
	for (const { exit } of peers) {
		assert.deepEqual(await exit, [0, null]);
	}
	await cleanup.disposeAsync();
	assert.equal(existsSync(claim), false);
	assert.equal(readFileSync(join(root, request.path), "utf8"), "résumé\n");
});
