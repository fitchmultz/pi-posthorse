import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repository, runCli } from "../quality-support.ts";

await test("release qualification must cover the retained package and selected host", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "posthorse-retained-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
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
	const runWith = async (id: string, cand: unknown, value: unknown) => {
		const candidatePath = join(root, `release-${id}.json`);
		const reportPath = join(root, `qualification-${id}.json`);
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

	const pkgErr = /Qualified package differs: sha256/u;
	const hostErr = /Qualified host differs: runtimeGraphSha256/u;
	const srcErr = /Host qualification used a different source/u;
	const failures = [
		[
			"package sha256",
			candidate,
			{ ...report, package: { ...report.package, sha256: "other" } },
			pkgErr,
		],
		[
			"host graph",
			candidate,
			{ ...report, host: { ...report.host, runtimeGraphSha256: "other" } },
			hostErr,
		],
		["source", candidate, { ...report, source: "other" }, srcErr],
		[
			"failed result",
			candidate,
			{ ...report, result: "failed" },
			/Host qualification did not pass/u,
		],
		[
			"dirty source",
			candidate,
			{ ...report, sourceDirty: true },
			/Host qualification used a dirty source/u,
		],
		[
			"flavor",
			candidate,
			{ ...report, flavor: "fork" },
			/Host qualification used a different flavor/u,
		],
		[
			"missing source",
			{ ...candidate, source: undefined },
			{ ...report, source: undefined },
			srcErr,
		],
		["empty source", { ...candidate, source: "" }, { ...report, source: "" }, srcErr],
		["non-string source", { ...candidate, source: 42 }, { ...report, source: 42 }, srcErr],
		[
			"empty pkg sha256",
			{ ...candidate, sha256: "" },
			{ ...report, package: { ...report.package, sha256: "" } },
			pkgErr,
		],
		[
			"empty host graph",
			{ ...candidate, hosts: { official: { ...host, runtimeGraphSha256: "" } } },
			{ ...report, host: { ...report.host, runtimeGraphSha256: "" } },
			hostErr,
		],
	] as const;

	const settled = await Promise.allSettled([
		(async () => {
			const matching = await runWith("match", candidate, report);
			assert.equal(matching.status, 0, matching.stderr);
		})(),
		...failures.map(async ([label, cand, rep, message], index) => {
			const result = await runWith(String(index), cand, rep);
			assert.equal(result.status, 1, label);
			assert.match(result.stderr, message, label);
		}),
	]);
	const rejected = settled.find((entry) => entry.status === "rejected");
	if (rejected !== undefined) {
		throw rejected.reason instanceof Error
			? rejected.reason
			: new Error(String(rejected.reason));
	}
});
