import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { withPublicationClaim } from "../../src/note-snapshots.ts";
import { requireValue } from "../harness.ts";
import { notesIn, setup, toolText } from "../posthorse-helpers.ts";
import { project } from "./tool-host-isolation-fixture.ts";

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
for (const [op, otherOp, expected] of [
	["append", "write", "résumé\n"],
	["write", "append", "résumé"],
] as const) {
	await test(`${op} keys bind the exact path, operation, and unnormalized content`, async (t) => {
		const cwd = project(t);
		const root = join(cwd, ".pi", "notes");
		const original = { ...request, op };
		const first = await (await openNotes(cwd))(original);
		const { tools, context } = await setup();
		const retry = notesIn(tools, context);
		for (const change of [{ content: "résumé\n" }, { op: otherOp }, { path: "other.md" }]) {
			const result = await retry(cwd, { ...original, ...change });
			assert.ok("isError" in result && result.isError === true, toolText(result));
			assert.match(toolText(result), /idempotency key.*conflict/iu);
		}
		assert.equal(readFileSync(join(root, request.path), "utf8"), expected);
		assert.equal(existsSync(join(root, "other.md")), false);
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
	await notes({ ...request, idempotencyKey: "twice" });
	await notes({ ...request, path: "other.md", idempotencyKey: "third" });
	const retry = await openNotes(cwd);
	assert.equal(await retry(request), first);
	assert.equal(readFileSync(join(root, "task.md"), "utf8"), "résumé\nrésumé\n");
	assert.equal(readFileSync(join(root, "other.md"), "utf8"), "résumé\n");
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

for (const [stage, before] of [
	["intent", "initial"],
	["receipt", "initial\nrésumé\n"],
] as const) {
	await test(`a retry cannot substitute new content after interrupted ${stage} publication`, async (t) => {
		const { note, intent, receipt, retry } = await interrupt(t, stage);
		if (stage === "receipt") {
			assert.doesNotMatch(await retry({ op: "list" }), /\.posthorse-append-/u);
			assert.match(await retry({ op: "search", query: "preDigest" }), /No notes match/u);
			await assert.rejects(retry({ op: "read", path: basename(intent) }), /reserved/u);
		}
		assert.match(await retry({ ...request, content: "replacement" }), /conflict/iu);
		assert.equal(readFileSync(note, "utf8"), before);
		await retry(request);
		assert.equal(readFileSync(note, "utf8"), "initial\nrésumé\n");
		assert.ok(existsSync(receipt));
		assert.equal(existsSync(intent), false);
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

for (const [name, initial] of [
	["dangling alias", null],
	["removed alias", "initial"],
] as const) {
	await test(`the real note settles an interrupted append through a ${name}`, async (t) => {
		const alias = { ...request, path: "alias.md" };
		const { note, receipt, retry } = await interrupt(t, "receipt", alias, "real.md", initial);
		if (initial !== null) {
			unlinkSync(note);
		}
		await retry({ op: "append", path: "real.md", content: "later" });
		assert.match(readFileSync(receipt, "utf8"), /"status":"committed"/u);
		assert.equal(
			readFileSync(join(dirname(note), "real.md"), "utf8"),
			`${initial === null ? "" : `${initial}\n`}résumé\nlater\n`,
		);
	});
}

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
	await assert.rejects(retry(request), /changed during an interrupted append/u);
	assert.equal(existsSync(intent), false);
	assert.match(readFileSync(receipt, "utf8"), /"status":"conflict"/u);
	assert.equal(readFileSync(note, "utf8"), "external edit");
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
		const ready = Promise.race([
			once(child.stdout, "data"),
			exit.then(() =>
				assert.fail("a retry process exited before accepting the start signal"),
			),
		]);
		return { child, exit, ready };
	});
	await Promise.all(peers.map(({ ready }) => ready));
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
