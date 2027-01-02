import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { TestHarness, TestServer } from "@earendil-works/pi-roam/v1/testing";
import { NOTES_ARCHIVE_REGISTRY_KEY } from "../../src/contract.ts";
import {
	createBoundedContext,
	stagePluginCopy,
	teardownRoamTest,
	test,
} from "./roam-compat-helpers.ts";

await test("Roam notes resolve a real Chord worker contribution from an independent plugin", async (roam, t) => {
	const root = await mkdtemp(join(tmpdir(), "posthorse-roam-archive-"));
	const posthorse = join(root, "posthorse");
	const sibling = join(root, "archive");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	const opened: { server?: TestServer; harness?: TestHarness } = {};
	t.after(() => teardownRoamTest(opened.harness, opened.server, bounded, root));
	await stagePluginCopy(posthorse);
	await mkdir(sibling);
	await writeFile(
		join(sibling, "package.json"),
		JSON.stringify({
			name: "posthorse-archive-fixture",
			version: "1.0.0",
			private: true,
			type: "module",
			keywords: ["pi-roam-plugin"],
			peerDependencies: { "@earendil-works/pi-roam": "*" },
		}),
	);
	await writeFile(
		join(sibling, "plugin.json"),
		JSON.stringify({
			name: "test.notes-archive",
			version: "1.0.0",
			title: "Archive fixture",
			description: "Contributes a notes archive from a separate plugin.",
			default: "on",
		}),
	);
	await writeFile(
		join(sibling, "worker.ts"),
		`
import { defineFacet, plugin } from "@earendil-works/pi-roam/v1";
const registry = plugin("posthorse").registry(${JSON.stringify(NOTES_ARCHIVE_REGISTRY_KEY)}, { version: 1 });
const scope = "vault:roam-fixture";
const path = "archive.md";
export default defineFacet((_host, self) => {
	self.contribute(registry, {
		scheme: "vault:",
		async search({ query }) {
			if (query === "offline") throw new Error("fixture offline");
			return { hits: [{ scope, path, snippet: "from the archive" }] };
		},
		async read({ scope: requested, path: file }) {
			if (requested !== scope || file !== path) return null;
			return { scope, path, content: "archived checkpoint" };
		},
	});
});
`,
	);
	const { TEST_MODEL_PROVIDER, builtInPlugin, testHarness, testServer } = roam.testing;
	const server = await testServer({ plugins: [posthorse, sibling, TEST_MODEL_PROVIDER] }, ctx);
	opened.server = server;
	const harness = await testHarness(
		server,
		{
			plugins: [posthorse, sibling, builtInPlugin("providers"), builtInPlugin("mentions")],
		},
		ctx,
	);
	opened.harness = harness;
	const scope = "vault:roam-fixture";
	harness.respond([
		fauxAssistantMessage(
			[
				fauxToolCall("notes", {
					op: "write",
					path: "local.md",
					content: "checkpoint local while offline",
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			[
				fauxToolCall("notes", { op: "search", query: "checkpoint" }),
				fauxToolCall("notes", { op: "search", query: "checkpoint", scope: "local" }),
				fauxToolCall("notes", { op: "read", scope, path: "archive.md" }),
				fauxToolCall("notes", { op: "list", scope }),
				fauxToolCall("notes", { op: "search", query: "offline" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Done."),
	]);
	assert.equal((await harness.ask("Check notes federation", ctx)).status, "done");
	const results = harness.results().filter(({ tool }) => tool === "notes");
	assert.equal(results.length, 6);
	assert.deepEqual(
		results.filter(({ isError }) => isError).map(({ text }) => text),
		["Remote notes archive does not support listing."],
	);
	const local = "- local.md (v1): checkpoint local while offline";
	const merged = `${local}\narchive.md [remote/archive; read {"scope":"vault:roam-fixture","path":"archive.md"}]  from the archive`;
	assert.ok(results.some(({ text }) => text === merged));
	assert.ok(results.some(({ text }) => text === local));
	assert.ok(results.some(({ text }) => text.endsWith("\narchived checkpoint")));
	assert.ok(
		results.some(
			({ text }) => text === `${local}\n[Remote archive search unavailable: fixture offline]`,
		),
	);
	assert.equal(harness.errors.length, 0);
});
