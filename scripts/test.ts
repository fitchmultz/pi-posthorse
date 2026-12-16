import { readdirSync } from "node:fs";
import { join } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

// Node's CLI sorts globs alphabetically. Give the slowest suites workers first instead.
const native = ["native-host", "official-host"];
const runtime = new Set([
	...native,
	"notes",
	"history",
	"history-scope",
	"package-notes",
	"renderers",
	"compaction-retention-recovery",
	"deferred-session-images",
	"host-facts",
	"guidance-lifecycle",
	"new-context-command",
	"paging",
	"rollover-policy",
	"rollover-cost",
	"reminder-lifecycle",
]);
const priority = [
	...native,
	"quality-integrity",
	"archive",
	"notes",
	"quality-policy",
	"quality-scope",
	"history-scope",
	"package-notes",
];
const rank = new Map(priority.map((name, index) => [name, index]));
const suite = process.argv[2];
const files = readdirSync("test")
	.filter((file) => file.endsWith(".test.ts"))
	.map((file) => file.slice(0, -".test.ts".length))
	.filter((name) => {
		switch (suite) {
			case "native":
				return native.includes(name);
			case "static":
				return !runtime.has(name);
			case "runtime":
				return runtime.has(name);
			case undefined:
				return true;
			default:
				throw new Error(`Unknown test suite: ${suite}`);
		}
	})
	.sort((a, b) => (rank.get(a) ?? priority.length) - (rank.get(b) ?? priority.length))
	.map((name) => join("test", `${name}.test.ts`));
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
