import assert from "node:assert/strict";
import { cp, rm } from "node:fs/promises";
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
	let firstError: Error | undefined;
	const capture = (error: unknown): void => {
		if (firstError === undefined) {
			firstError = error instanceof Error ? error : new Error(String(error));
		}
	};
	const harnessTeardown = createBoundedContext(TEARDOWN_TIMEOUT_MS);
	try {
		try {
			await harness?.close(harnessTeardown.context);
		} catch (error) {
			capture(error);
		}
	} finally {
		harnessTeardown.dispose();
	}
	const serverTeardown = createBoundedContext(TEARDOWN_TIMEOUT_MS);
	try {
		try {
			await server?.close(serverTeardown.context);
		} catch (error) {
			capture(error);
		}
	} finally {
		serverTeardown.dispose();
	}
	bounded.dispose();
	try {
		await rm(tempRoot, { recursive: true, force: true });
	} catch (error) {
		capture(error);
	}
	if (firstError !== undefined) {
		throw firstError;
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
