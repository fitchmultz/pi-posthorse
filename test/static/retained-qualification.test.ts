import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repository, runCli } from "../quality-support.ts";

await test("release qualification must cover the retained package and selected host", async () => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-retained-"));
	const candidatePath = join(root, "release.json");
	const reportPath = join(root, "qualification.json");
	const host = {
		version: "1.4.0",
		indexSha256: "index",
		cliSha256: "cli",
		runtimeLockSha256: "lock",
		runtimeGraphSha256: "graph",
	};
	const candidate = {
		source: "reviewed-source",
		name: "pi-posthorse",
		version: "0.10.1",
		sha256: "retained-package",
		hosts: { official: host },
	};
	const report = {
		result: "passed",
		source: "reviewed-source",
		sourceDirty: false,
		flavor: "official",
		package: { name: "pi-posthorse", version: "0.10.1", sha256: "retained-package" },
		host,
	};
	try {
		const runWith = async (cand: unknown, value: unknown) => {
			writeFileSync(candidatePath, JSON.stringify(cand));
			writeFileSync(reportPath, JSON.stringify(value));
			return runCli(
				process.execPath,
				[
					join(repository, "scripts/verify-retained-qualification.ts"),
					candidatePath,
					reportPath,
					"official",
				],
				root,
			);
		};
		const run = async (value: unknown) => runWith(candidate, value);
		const matching = await run(report);
		assert.equal(matching.status, 0, matching.stderr);
		const mismatches = [
			[
				await run({
					...report,
					package: { ...report.package, sha256: "different-package" },
				}),
				/Qualified package differs: sha256/u,
			],
			[
				await run({
					...report,
					host: { ...report.host, runtimeGraphSha256: "different-host" },
				}),
				/Qualified host differs: runtimeGraphSha256/u,
			],
			[
				await run({ ...report, source: "different-source" }),
				/Host qualification used a different source/u,
			],
			[await run({ ...report, result: "failed" }), /Host qualification did not pass/u],
			[
				await run({ ...report, sourceDirty: true }),
				/Host qualification used a dirty source/u,
			],
			[
				await run({ ...report, flavor: "fork" }),
				/Host qualification used a different flavor/u,
			],
		] as const;
		for (const [result, message] of mismatches) {
			assert.equal(result.status, 1);
			assert.match(result.stderr, message);
		}
		// Both sides missing/empty/whitespace/null/non-string must still be rejected.
		for (const bad of [undefined, "", "   ", "\t\n", null, 42]) {
			const invalidCases = [
				[
					await runWith({ ...candidate, source: bad }, { ...report, source: bad }),
					/Host qualification used a different source/u,
				],
				[
					await runWith(
						{ ...candidate, sha256: bad },
						{ ...report, package: { ...report.package, sha256: bad } },
					),
					/Qualified package differs: sha256/u,
				],
				[
					await runWith(
						{ ...candidate, hosts: { official: { ...host, runtimeGraphSha256: bad } } },
						{ ...report, host: { ...report.host, runtimeGraphSha256: bad } },
					),
					/Qualified host differs: runtimeGraphSha256/u,
				],
			] as const;
			for (const [result, message] of invalidCases) {
				assert.equal(result.status, 1);
				assert.match(result.stderr, message);
			}
		}
		writeFileSync(candidatePath, JSON.stringify(candidate));
		writeFileSync(reportPath, JSON.stringify(report));
		const extraArg = await runCli(
			process.execPath,
			[
				join(repository, "scripts/verify-retained-qualification.ts"),
				candidatePath,
				reportPath,
				"official",
				"unexpected",
			],
			root,
		);
		assert.equal(extraArg.status, 1);
		assert.match(extraArg.stderr, /Expected exactly 3 arguments/u);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
