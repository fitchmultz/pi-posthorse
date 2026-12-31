import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Schema, Static } from "@earendil-works/pi-roam/v1";
import type { TestHarness, TestServer } from "@earendil-works/pi-roam/v1/testing";
import { peerSkipReason, versionAtLeast } from "../pi-loader.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");

const TEST_TIMEOUT_MS = 30_000;

const TEARDOWN_TIMEOUT_MS = 10_000;

export function createBoundedContext(timeoutMs = TEST_TIMEOUT_MS): {
	readonly context: typeof BACKGROUND_CONTEXT;
	readonly dispose: () => void;
} {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error(`roam-compat timeout after ${timeoutMs}ms`)),
		timeoutMs,
	);
	timer.unref();
	return {
		context: withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
		dispose: () => {
			clearTimeout(timer);
			controller.abort();
		},
	};
}

export async function teardownRoamTest(
	harness: TestHarness | undefined,
	server: TestServer | undefined,
	bounded: ReturnType<typeof createBoundedContext>,
	tempRoot: string,
): Promise<void> {
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => rm(tempRoot, { recursive: true, force: true }));
	cleanup.defer(bounded.dispose);
	for (const resource of [server, harness]) {
		if (resource === undefined) {
			continue;
		}
		cleanup.defer(async () => {
			const deadline = createBoundedContext(TEARDOWN_TIMEOUT_MS);
			try {
				await resource.close(deadline.context);
			} finally {
				deadline.dispose();
			}
		});
	}
}

/**
 * Copy `{ roam, src, package.json }` to a temp directory without `node_modules/`.
 * Works around `@earendil-works/chord@1.12.0` (`dist/node/plugins/build.js:761`), where
 * `#regionOf(path)` matches the plugin repo's own `node_modules/` before `#publishedIn(path)`.
 */
export async function stagePluginCopy(targetDir: string): Promise<void> {
	await cp(join(REPO_ROOT, "roam"), join(targetDir, "roam"), { recursive: true });
	await cp(join(REPO_ROOT, "src"), join(targetDir, "src"), { recursive: true });
	await cp(join(REPO_ROOT, "package.json"), join(targetDir, "package.json"));
}

async function loadRoam() {
	// Roam ships built-in plugins as TypeScript; register its strip-types hook first.
	await import("@earendil-works/pi-roam/v1/testing/register");
	return {
		testing: await import("@earendil-works/pi-roam/v1/testing"),
		api: await import("@earendil-works/pi-roam/v1"),
		harness: await import("@earendil-works/pi-roam/v1/harness"),
		durable: await import("@earendil-works/pi-durable"),
		posthorse: await import("../../src/durable/index.ts"),
	};
}

export type Roam = Awaited<ReturnType<typeof loadRoam>>;

export async function startRoamHarness(
	roam: Roam,
	t: TestContext,
	additionalPlugins: readonly string[] = [],
): Promise<{ server: TestServer; harness: TestHarness; ctx: typeof BACKGROUND_CONTEXT }> {
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-test-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	const { testServer, testHarness, TEST_MODEL_PROVIDER, builtInPlugin } = roam.testing;
	const opened: { server?: TestServer; harness?: TestHarness } = {};
	t.after(() => teardownRoamTest(opened.harness, opened.server, bounded, tempRoot));
	await stagePluginCopy(plugin);
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	opened.server = server;
	const harness = await testHarness(
		server,
		{
			plugins: [
				plugin,
				...["providers", "mentions", ...additionalPlugins].map(builtInPlugin),
			],
		},
		ctx,
	);
	opened.harness = harness;
	return { server, harness, ctx };
}

export async function test(
	name: string,
	run: (roam: Roam, t: TestContext) => Promise<void>,
): Promise<void> {
	await nodeTest(name, async (t) => {
		if (!versionAtLeast(process.versions.node, 26, 15, 1)) {
			t.skip(`pi-roam requires Node >= 26.15.1 (running ${process.versions.node}).`);
			return;
		}
		if (peerSkipReason !== undefined) {
			t.skip(peerSkipReason);
			return;
		}
		await run(await loadRoam(), t);
	});
}

export function assertRoamValue<S extends Schema>(
	roam: Roam,
	schema: S,
	value: unknown,
): asserts value is Static<S> {
	const error = roam.api.checkValue(schema, value);
	assert.equal(error, undefined, error);
}
