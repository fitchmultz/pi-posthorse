import { globSync, statSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const OWNED_TEST_PATH = /^test\/(?:static|quality|runtime|native)\//u;
const HEAVY_TEST_PATH = /^test\/(?:quality\/|runtime\/roam-)/u;

function assertOwnedTests(): void {
	const unowned = globSync("test/**/*.test.ts")
		.map((path) => path.replaceAll("\\", "/"))
		.filter((path) => !OWNED_TEST_PATH.test(path))
		.toSorted();
	if (unowned.length > 0) {
		throw new Error(
			`Unowned test files outside test/{static,quality,runtime,native}/: ${unowned.join(", ")}`,
		);
	}
}

function testPattern(suite: string | undefined): string {
	switch (suite) {
		case "static":
			return "test/{static,quality}/**/*.test.ts";
		case "runtime":
			return "test/{runtime,native}/**/*.test.ts";
		case "native":
			return "test/native/**/*.test.ts";
		case undefined:
			return "test/**/*.test.ts";
		default:
			throw new Error(`Unknown test suite: ${suite}`);
	}
}

assertOwnedTests();
// Start subprocess-heavy quality probes and Roam suites ahead of smaller files so workers drain evenly.
const files = globSync(testPattern(process.argv[2]))
	.toSorted()
	.map((path) => ({
		path,
		heavy: HEAVY_TEST_PATH.test(path.replaceAll("\\", "/")),
		size: statSync(path).size,
	}))
	.sort((a, b) => {
		const priority = Number(b.heavy) - Number(a.heavy);
		return priority !== 0 ? priority : b.size - a.size;
	})
	.map(({ path }) => path);
if (files.length === 0) {
	throw new Error("No test files selected");
}
const results = run({ files, concurrency: true, execArgv: ["--import", "./test/pi-loader.ts"] });
results.on("test:summary", ({ success }) => {
	if (!success) {
		process.exitCode = 1;
	}
});
results.pipe(spec()).pipe(process.stdout);
