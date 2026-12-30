import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdtempDisposableSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import fsPromises, { open } from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { AgentDoc, GenerationTask } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { createPosthorse } from "../../index.ts";
import {
	BOUNDARY_TYPE,
	POSTHORSE_SOFT_REMINDER_TEXT,
	type EntryLike,
} from "../../src/core-contracts.ts";
import {
	createPosthorseDurableExtension,
	createPosthorseSoftReminder,
	POSTHORSE_REMINDER_ENTRY_KIND,
	type PosthorseDurableOptions,
} from "../../src/durable/index.ts";
import { createEpochCache, createProjectionCache } from "../../src/epoch-cache.ts";
import { notesDir } from "../../src/files.ts";
import { cursorFor, decodeCursor, MAX_HISTORY_CURSOR_LENGTH } from "../../src/history-cursor.ts";
import { ResetRequests } from "../../src/reset-requests.ts";
import { rangeText } from "../../src/session-lines.ts";
import {
	executeFixtureTool,
	fixturePolicy,
	isCallable,
	loadFixture,
	requireValue,
} from "../harness.ts";
import { isolateNativeEnvironment } from "../host-helpers.ts";
import { branchContext, notesIn, setup, turnEnd } from "../posthorse-helpers.ts";
import { runCli } from "../quality-support.ts";

for (const throws of [false, true]) {
	await test(`fixture tool emits one failed receipt when execution ${throws ? "throws" : "returns isError"}`, async () => {
		const failure = new Error("tool failed");
		const result = {
			content: [{ type: "text", text: failure.message }],
			isError: true,
		} as const;
		const ended: unknown[] = [];
		let requests: ResetRequests | undefined;
		const { extension } = await loadFixture((pi) => {
			const resets = new ResetRequests(pi);
			requests = resets;
			pi.on("tool_execution_end", (event) => {
				ended.push(event);
			});
			pi.registerTool({
				name: "fails",
				label: "Fails",
				description: "Requests a reset before failing",
				parameters: Type.Object({}),
				async execute(id) {
					resets.request(id, "should not commit");
					if (throws) {
						throw failure;
					}
					return { ...result, content: [...result.content], details: undefined };
				},
			});
		});
		const id = "failed-fixture-call";
		const call = executeFixtureTool(extension, "fails", {}, {}, { id });
		if (throws) {
			await assert.rejects(call, (error) => error === failure);
		} else {
			assert.equal(Reflect.get(await call, "isError"), true);
		}
		assert.deepEqual(ended, [
			{
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "fails",
				isError: true,
				result: throws ? failure : { ...result, details: undefined },
			},
		]);
		const resets = requireValue(requests);
		assert.throws(() => resets.request(id, "tool has already ended"), /foreground tool batch/u);
		assert.deepEqual(
			resets.settle(
				[
					{
						role: "toolResult",
						toolCallId: id,
						toolName: "fails",
						content: [],
						isError: false,
						timestamp: 0,
					},
				],
				{ aborted: false },
			).reset,
			{ kind: "no-reset", reason: "failed" },
		);
	});
}

await test("turnEnd returns a handler draft and lets callers observe rejection", async () => {
	const { context } = await setup();
	const draft = { entries: [{ type: "compaction" }] };
	assert.equal(turnEnd(new Map([["turn_end", () => draft]]), context), draft);
	const failure = new Error("turn failed");
	const pending = turnEnd(
		new Map([
			[
				"turn_end",
				async () => {
					throw failure;
				},
			],
		]),
		context,
	);
	assert.ok(pending instanceof Promise);
	await assert.rejects(pending, (error) => error === failure);
});

await test(
	"runCli terminates a SIGTERM-ignoring child and reaps it",
	{
		skip: process.platform === "win32" && "Windows does not deliver a catchable SIGTERM",
	},
	async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-timeout-"));
		const pidFile = join(dir.path, "pid");
		const terminated = join(dir.path, "term");
		const child = `
			const { writeFileSync } = require("node:fs");
			process.on("SIGTERM", () => writeFileSync(process.argv[2], "ignored"));
			writeFileSync(process.argv[1], String(process.pid));
			setTimeout(() => {
				writeFileSync(process.argv[2], "exited without SIGKILL");
				process.exit(42);
			}, 4000);
		`;
		await assert.rejects(
			runCli(process.execPath, ["-e", child, pidFile, terminated], dir.path, 1000),
			/timed out after 1000 ms/u,
		);
		assert.equal(readFileSync(terminated, "utf8"), "ignored");
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	},
);

await test("native isolation uses disposable home, agent, and temp paths and restores inherited values", () => {
	const keys = ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "PI_CODING_AGENT_DIR"];
	const previous = keys.map((key) => process.env[key]);
	let isolated: string[];
	{
		using _environment = isolateNativeEnvironment();
		isolated = keys.map((key) => requireValue(process.env[key], key));
		assert.deepEqual(isolated, [
			homedir(),
			homedir(),
			tmpdir(),
			tmpdir(),
			tmpdir(),
			process.env["PI_CODING_AGENT_DIR"],
		]);
		assert.equal(new Set(isolated).size, 3);
		for (const [index, path] of isolated.entries()) {
			assert.notEqual(path, previous[index]);
			assert.ok(lstatSync(path).isDirectory());
		}
	}
	assert.deepEqual(
		keys.map((key) => process.env[key]),
		previous,
	);
	assert.ok(isolated.every((path) => !existsSync(path)));
});

await test("epoch and projection caches reuse empty leaves but invalidate replaced entry objects", () => {
	const entries: EntryLike[] = [];
	let projections = 0;
	const context = {
		sessionManager: {
			getSessionId: () => "session",
			getSessionFile: () => undefined,
			getBranch: () => entries,
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntry: (id: string) => entries.find((entry) => entry.id === id),
			buildSessionProjection() {
				projections++;
				return {
					entries: entries.map((sourceEntry) => ({ sourceEntry, messages: [] })),
					messages: [],
				};
			},
		},
	};
	const epoch = createEpochCache(() => ({}));
	const projection = createProjectionCache();
	const read = () => [epoch.read(context), projection.read(context)] as const;
	const [emptyEpoch, emptyProjection] = read();
	assert.equal(epoch.read(context), emptyEpoch);
	assert.equal(projection.read(context), emptyProjection);
	assert.deepEqual(emptyProjection.entries, []);

	const leaf = { type: "message", id: "same-id" };
	entries.push(leaf);
	const [firstEpoch, firstProjection] = read();
	assert.notEqual(firstEpoch, emptyEpoch);
	assert.notEqual(firstProjection, emptyProjection);
	assert.equal(epoch.read(context), firstEpoch);
	assert.equal(projection.read(context), firstProjection);
	const replacement = { ...leaf };
	entries[0] = replacement;
	const [nextEpoch, nextProjection] = read();
	assert.notEqual(nextEpoch, firstEpoch);
	assert.notEqual(nextProjection, firstProjection);
	assert.equal(nextProjection.entries[0]?.sourceEntry, replacement);
	assert.equal(projections, 3);

	projection.reset();
	assert.notEqual(projection.read(context), nextProjection);
});

await test("decodeCursor accepts the length boundary and rejects noncanonical base64url", () => {
	const key = "key";
	const make = (id: string) => cursorFor(key, { id, priority: 1 }, 0);
	const overhead = Buffer.from(make(""), "base64url").length;
	const id = "x".repeat((MAX_HISTORY_CURSOR_LENGTH * 3) / 4 - overhead);
	const boundary = make(id);
	assert.equal(boundary.length, MAX_HISTORY_CURSOR_LENGTH);
	assert.deepEqual(decodeCursor(boundary, key), [id, 1, 0, key]);
	assert.throws(() => decodeCursor(make(`${id}x`), key), /Invalid cursor encoding/u);

	const short = make("x".repeat(1 + ((3 - (overhead % 3)) % 3)));
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	const unusedBitSet =
		short.slice(0, -1) + alphabet.charAt(alphabet.indexOf(short.slice(-1)) | 1);
	assert.notEqual(unusedBitSet, short);
	assert.deepEqual(Buffer.from(unusedBitSet, "base64url"), Buffer.from(short, "base64url"));
	assert.throws(() => decodeCursor(unusedBitSet, key), /Invalid cursor encoding/u);
});

await test("rangeText rejects EOF after a short read when a selected journal line was truncated", async (t) => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-range-"));
	const file = join(dir.path, "session.jsonl");
	const text = '{"id":"a","content":"a complete line"}';
	const header = "{}\n";
	writeFileSync(file, `${header}${text}\n`);
	await using handle = await open(file, "r");
	const line = { start: header.length, end: header.length + text.length, bytes: undefined };
	assert.equal(await rangeText(handle, line), text);
	const read = handle.read.bind(handle);
	t.mock.method(
		handle,
		"read",
		async (buffer: Buffer, offset: number, length: number, position: number) => {
			const result = await read(buffer, offset, Math.min(length, 5), position);
			if (offset === 0) {
				truncateSync(file, position + result.bytesRead);
			}
			return result;
		},
	);
	await assert.rejects(
		rangeText(handle, line),
		/Session file changed while reading a history entry/u,
	);
});

await test("notes mutations report a file used as a directory and preserve nonregular targets", async (t) => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-note-errors-"));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	await notes(dir.path, { op: "write", path: "parent", content: "existing" });
	const root = notesDir(dir.path);
	if (process.platform !== "win32") {
		execFileSync("mkfifo", [join(root, "pipe")], { timeout: 3000 });
		for (const op of ["write", "append"]) {
			await assert.rejects(
				notes(dir.path, { op, path: "pipe", content: "never written" }),
				/non-regular file/u,
			);
		}
		assert.ok(lstatSync(join(root, "pipe")).isFIFO());
	}
	for (const op of ["write", "append"]) {
		await assert.rejects(
			notes(dir.path, { op, path: "parent/child", content: "never written" }),
			/a parent path segment .* is not a directory/u,
		);
	}
	assert.equal(readFileSync(join(root, "parent"), "utf8"), "existing");
	if (process.platform !== "win32") {
		const target = realpathSync(join(root, "parent"));
		const lstat = fsPromises.lstat.bind(fsPromises);
		t.mock.method(fsPromises, "lstat", async (path: string) => {
			// Replace the validated regular target when publication starts resolving it.
			if (path === target && existsSync(join(root, "pipe"))) {
				renameSync(join(root, "pipe"), target);
			}
			return lstat(path);
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(
				notes(dir.path, { op: "write", path: "parent", content: "never written" }),
				/is a non-regular file\./u,
			);
			assert.ok(lstatSync(target).isFIFO());
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	}
});

await test("notes reject reserved mutation paths and refuse to replay unsafe append receipts", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-note-receipt-"));
	const { tools, context } = await setup();
	const notes = notesIn(tools, context);
	const params = { op: "append", path: "task", content: "original", idempotencyKey: "key" };
	await notes(dir.path, params);
	const root = notesDir(dir.path);
	const receiptName = `.posthorse-append-receipt-${hash("sha256", params.idempotencyKey)}.json`;
	const receipt = join(root, receiptName);
	const original = readFileSync(receipt, "utf8");
	const alias = join(root, "safe-name");
	symlinkSync(receiptName, alias, "file");
	for (const op of ["write", "append"]) {
		for (const path of [receiptName, "safe-name"]) {
			await assert.rejects(
				notes(dir.path, { op, path, content: "never written" }),
				/reserved for Posthorse append metadata/u,
			);
		}
	}
	assert.equal(readFileSync(receipt, "utf8"), original);
	rmSync(alias);

	const elsewhere = join(dir.path, "receipt-copy");
	writeFileSync(elsewhere, original);
	rmSync(receipt);
	symlinkSync(elsewhere, receipt, "file");
	await assert.rejects(notes(dir.path, params), /symbolic link.*append metadata/u);
	assert.equal(readFileSync(elsewhere, "utf8"), original);
	rmSync(receipt);
	writeFileSync(receipt, "[]");
	await assert.rejects(notes(dir.path, params), /Invalid Posthorse append metadata/u);
	writeFileSync(receipt, "{");
	await assert.rejects(
		notes(dir.path, params),
		(error) =>
			error instanceof SyntaxError ||
			(error instanceof Error && /Invalid Posthorse append metadata/u.test(error.message)),
	);
	assert.equal(readFileSync(join(root, "task"), "utf8"), "original\n");
});

await test("retain-none rollover cancels if the host does not persist its boundary", async () => {
	using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-missing-boundary-"));
	const { context: base } = await setup();
	const { extension, runtime } = await loadFixture(createPosthorse(fixturePolicy));
	const markers: string[] = [];
	runtime.getActiveTools = () => [];
	runtime.getAllTools = () => [];
	runtime.appendEntry = (kind) => {
		markers.push(kind);
	};
	const notices: unknown[] = [];
	const context = {
		...branchContext(base, { cwd: dir.path }),
		hasUI: true,
		ui: { notify: (message: string, level: string) => notices.push([message, level]) },
	};
	const handler = requireValue(extension.handlers.get("session_before_compact")?.[0]);
	const outcome: unknown = await handler(
		{
			reason: "threshold",
			branchEntries: [],
			signal: new AbortController().signal,
			preparation: {
				settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
				tokensBefore: 85_000,
			},
		},
		context,
	);
	assert.deepEqual(markers, [BOUNDARY_TYPE], JSON.stringify({ notices, outcome }));
	assert.deepEqual(outcome, { cancel: true });
	assert.deepEqual(notices, [
		[
			"Posthorse automatic rollover cancelled: Pi did not persist the context boundary.",
			"error",
		],
	]);
});

async function providerSummaryWithFakeHost(scope: "prefix" | "window" | undefined) {
	const module = new URL("../../src/provider-summary.ts", import.meta.url);
	module.searchParams.set("scope-fixture", scope ?? "legacy");
	const exports = `
		export const supportsProviderSummary = (model) => model.supported !== false;
		${scope === undefined ? "" : `export const getProviderSummaryScope = () => ${JSON.stringify(scope)};`}
	`;
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			return specifier === "@earendil-works/pi-ai" && context.parentURL === module.href
				? { url: `data:text/javascript,${encodeURIComponent(exports)}`, shortCircuit: true }
				: next(specifier, context);
		},
	});
	let loaded: unknown;
	try {
		loaded = await import(module.href);
	} finally {
		hooks.deregister();
	}
	assert.ok(typeof loaded === "object" && loaded !== null);
	assert.ok("hostMakesProviderSummary" in loaded && isCallable(loaded.hostMakesProviderSummary));
	assert.ok("hostProviderSummaryScope" in loaded && isCallable(loaded.hostProviderSummaryScope));
	return { makes: loaded.hostMakesProviderSummary, scope: loaded.hostProviderSummaryScope };
}

await test("provider summary routing honors scope, host disable, and OAuth or rotate routes", async () => {
	const publicOpenAI = {
		provider: "openai",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1/",
	};
	const oauth = { isUsingOAuth: true };
	for (const hostScope of [undefined, "prefix", "window"] as const) {
		const { makes, scope } = await providerSummaryWithFakeHost(hostScope);
		for (const [model, options, expected] of [
			[publicOpenAI, undefined, true],
			[publicOpenAI, oauth, false],
			[{ ...publicOpenAI, baseUrl: "https://proxy.example.test/v1" }, oauth, true],
			[{ ...publicOpenAI, provider: "chatgpt-secondary" }, oauth, false],
			[
				{ provider: "chatgpt-rotate", api: "openai-codex-responses" },
				{ ...oauth, lastAssistantApi: "openai-responses" },
				false,
			],
			[
				{ provider: "chatgpt-rotate", api: "openai-codex-responses" },
				{ ...oauth, lastAssistantApi: "openai-codex-responses" },
				true,
			],
			[{ ...publicOpenAI, supported: false }, undefined, false],
			[publicOpenAI, { hostSupportsProviderSummary: false }, false],
			[undefined, undefined, false],
		] as const) {
			const label = JSON.stringify({ hostScope, model, options });
			assert.equal(makes(model, options), expected, label);
			assert.equal(
				scope(model, options),
				expected ? (hostScope ?? "prefix") : undefined,
				label,
			);
		}
	}
});

function beforeRequest(options?: PosthorseDurableOptions) {
	const extension = createPosthorseDurableExtension(options);
	const registration = requireValue(
		extension.hooks?.find((hook) => hook.task === GenerationTask.definition.name),
	);
	const handler: unknown = Reflect.get(registration.handlers, "beforeRequest");
	assert.ok(isCallable(handler));
	return handler;
}

await test("Durable recovery cache evicts least-recently-used conversations by count and weight", async () => {
	for (const { fill, kind } of [
		{ fill: 64, kind: "fixture-head" },
		{ fill: 8, kind: "head".padEnd(30 * 1024, "x") },
	]) {
		const request = beforeRequest();
		const messages = [
			{
				role: "user",
				timestamp: 1,
				content: "Summary of the earlier conversation:\n\nnative",
			},
		];
		let scanned = 0;
		const visit = async (conversationId: number) => {
			const outcome = await request(
				{ messages },
				{
					conversationId,
					snapshot: (doc: object) =>
						doc === AgentDoc ? {} : { sessionId: `session-${conversationId}` },
					entries: (_query: unknown, limit: number) => {
						scanned = limit;
						return { items: [{ id: 2, head: 1, kind }] };
					},
				},
				{},
			);
			assert.equal(outcome, undefined);
			return scanned;
		};
		const full = await visit(0);
		assert.notEqual(full, 0);
		const delta = await visit(0);
		assert.ok(delta < full, "a repeated request scans only for an incremental checkpoint");
		for (let id = 1; id < fill; id++) {
			assert.equal(await visit(id), full);
		}
		assert.equal(await visit(0), delta, "touch the oldest conversation");
		assert.equal(await visit(fill), full, "a new conversation forces eviction");
		assert.equal(await visit(0), delta, "the touched conversation remains cached");
		assert.equal(await visit(1), full, "the untouched oldest conversation was evicted");
	}
});

function reminderRequests() {
	const models = createModels();
	models.setProvider(
		fauxProvider({ models: [{ id: "model", contextWindow: 16_000, maxTokens: 512 }] }).provider,
	);
	const request = beforeRequest({ models });
	const softReminder = createPosthorseSoftReminder();
	const policy = { enabled: true, reserveTokens: 2_000, providerSummary: "off", softReminder };
	const messages = [{ role: "user", timestamp: 1, content: "continue" }];
	let compositions = 0;
	return {
		messages,
		get compositions() {
			return compositions;
		},
		visit: (
			conversationId: number,
			entries: readonly {
				id: number;
				kind: string;
				head?: number;
				data?: { text: string };
			}[],
		) =>
			request(
				{ messages },
				{
					conversationId,
					policy,
					snapshot: (doc: object) =>
						doc === AgentDoc
							? { softReminderKey: "posthorse-reminder:12600:16000" }
							: { sessionId: "session" },
					agent: () => {
						compositions++;
						return {
							model: { provider: "faux", modelId: "model" },
							tools: [{ name: "notes" }],
							callable: [],
							deferred: [],
						};
					},
					entries: () => ({ items: entries.toReversed() }),
					now: () => 2,
				},
				{},
			),
	};
}

await test("Durable reminder cache evicts least-recently-used weighted checkpoints", async () => {
	const fixture = reminderRequests();
	const kind = "fixture-head".padEnd(10 * 1024, "x");
	const visit = async (id: number, recomputes: boolean) => {
		const previous = fixture.compositions;
		assert.equal(await fixture.visit(id, [{ id: 1, kind, head: 1 }]), undefined);
		assert.equal(fixture.compositions, previous + Number(recomputes));
	};
	await visit(0, true);
	await visit(1, true);
	await visit(2, true);
	await visit(0, false);
	await visit(3, true);
	await visit(0, false);
	await visit(1, true);
});

await test("Durable reminder cache invalidates on a new head or reminder and falls back for blank text", async () => {
	const fixture = reminderRequests();
	const head = { id: 1, kind: "pi.compaction", head: 1 };
	const nextHead = { ...head, id: 2, head: 2 };
	const entries = [head, nextHead];
	assert.equal(await fixture.visit(1, [head]), undefined);
	const initial = fixture.compositions;
	assert.ok(initial > 0);
	assert.equal(await fixture.visit(1, [head]), undefined);
	assert.equal(fixture.compositions, initial, "the consumed reminder is cached");
	assert.equal(await fixture.visit(1, entries), undefined);
	assert.equal(fixture.compositions, initial + 1, "a new head invalidates the checkpoint");
	const reminder = { id: 3, kind: POSTHORSE_REMINDER_ENTRY_KIND, data: { text: "  " } };
	assert.deepEqual(await fixture.visit(1, [...entries, reminder]), {
		messages: [
			...fixture.messages,
			{
				role: "user",
				timestamp: 2,
				content: [{ type: "text", text: POSTHORSE_SOFT_REMINDER_TEXT }],
			},
		],
	});
	assert.equal(fixture.compositions, initial + 2, "a new reminder invalidates the checkpoint");
});
