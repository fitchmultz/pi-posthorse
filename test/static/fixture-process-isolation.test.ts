import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempDisposableSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { requireValue } from "../harness.ts";
import { isolateAgentDir, isolateNativeEnvironment } from "../host-helpers.ts";
import { runCli } from "../quality-support.ts";

await test("native isolation uses disposable home, agent, and temp paths and restores inherited values", () => {
	const keys = ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "PI_CODING_AGENT_DIR"];
	const previous = keys.map((key) => process.env[key]);
	let isolated: string[];
	{
		using _environment = isolateNativeEnvironment();
		isolated = keys.map((key) => requireValue(process.env[key], key));
		assert.deepEqual(isolated.slice(0, 5), [
			homedir(),
			homedir(),
			tmpdir(),
			tmpdir(),
			tmpdir(),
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

await test("nested agent directory overrides restore the original environment", async (t) => {
	using outer = mkdtempDisposableSync(join(tmpdir(), "posthorse-agent-outer-"));
	using inner = mkdtempDisposableSync(join(tmpdir(), "posthorse-agent-inner-"));
	const previous = process.env["PI_CODING_AGENT_DIR"];
	await t.test("both overrides apply within a fixture", (fixture) => {
		isolateAgentDir(fixture, outer.path);
		assert.equal(process.env["PI_CODING_AGENT_DIR"], outer.path);
		isolateAgentDir(fixture, inner.path);
		assert.equal(process.env["PI_CODING_AGENT_DIR"], inner.path);
	});
	assert.equal(process.env["PI_CODING_AGENT_DIR"], previous);
});

await test(
	"runCli kills and reaps a timed-out child that ignores SIGTERM",
	{ skip: process.platform === "win32" && "Windows does not deliver a catchable SIGTERM" },
	async () => {
		using dir = mkdtempDisposableSync(join(tmpdir(), "posthorse-timeout-"));
		const pidFile = join(dir.path, "pid");
		const terminated = join(dir.path, "term");
		const child = `
			const { writeFileSync } = require("node:fs");
			process.on("SIGTERM", () => writeFileSync(process.argv[2], "ignored"));
			writeFileSync(process.argv[1], String(process.pid));
			setTimeout(() => process.exit(42), 4000);
		`;
		await assert.rejects(
			runCli(process.execPath, ["-e", child, pidFile, terminated], dir.path, 1000),
			/timed out after 1000 ms/u,
		);
		assert.equal(readFileSync(terminated, "utf8"), "ignored");
		assert.throws(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), {
			code: "ESRCH",
		});
	},
);
