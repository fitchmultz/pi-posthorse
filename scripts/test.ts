import { globSync, statSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const OWNED_TEST_PATH = /^test\/(?:static|quality|runtime|native)\//u;
const TEST_LIKE_PATTERN = "test/**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}";

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function assertOwnedTests(): void {
	const testLikeFiles = globSync(TEST_LIKE_PATTERN)
		.filter(isFile)
		.map((path) => path.replaceAll("\\", "/"))
		.toSorted();
	const noncanonical = testLikeFiles.filter((path) => !path.endsWith(".test.ts"));
	if (noncanonical.length > 0) {
		throw new Error(
			`Noncanonical test files under test/ (use *.test.ts): ${noncanonical.join(", ")}`,
		);
	}
	const unowned = testLikeFiles.filter((path) => !OWNED_TEST_PATH.test(path));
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

if (process.argv.length > 3) {
	throw new Error(`Unexpected extra arguments: ${process.argv.slice(3).join(" ")}`);
}

assertOwnedTests();
// Use file size as a proxy for run time so larger suites get workers first.
const files = globSync(testPattern(process.argv[2]))
	.filter(isFile)
	.map((path) => ({ path, size: statSync(path).size }))
	.sort((a, b) => b.size - a.size)
	.map(({ path }) => path);
if (files.length === 0) {
	throw new Error("No test files selected");
}
const results = run({ files, concurrency: true, execArgv: ["--import", "./test/pi-loader.ts"] });
results.on("error", (error) => {
	console.error(error);
	process.exitCode = 1;
});
results.on("test:fail", (data) => {
	if (
		(data.todo !== undefined && data.todo !== false) ||
		(data.skip !== undefined && data.skip !== false)
	) {
		return;
	}
	process.exitCode = 1;
});
results.on("test:summary", ({ success }) => {
	if (!success) {
		process.exitCode = 1;
	}
});
results.pipe(spec()).pipe(process.stdout);
