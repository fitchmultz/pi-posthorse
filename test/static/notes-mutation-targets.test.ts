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
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { notesDir } from "../../src/files.ts";
import { notesIn, setup } from "../posthorse-helpers.ts";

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
	assert.equal(readFileSync(join(root, "task"), "utf8"), "original\n");
});
