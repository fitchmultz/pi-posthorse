import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DefaultResourceLoader,
	getAgentDir,
	SettingsManager,
	type ExtensionContext,
	type ExtensionFactory,
	type Extension,
	type ExtensionRuntime,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";

import { isRecord, type CompactionPolicy } from "../src/contracts.ts";
import { fixtureResult } from "./results.ts";

// Each test file runs in its own process. Managers without getAgentDir use Pi's environment.
const agent = mkdtempDisposableSync(join(tmpdir(), "posthorse-agent-"));
export const fixtureAgentDir = agent.path;
process.env.PI_CODING_AGENT_DIR = fixtureAgentDir;
process.once("exit", () => agent.remove());

export const ISOLATED_LOADER_FLAGS = {
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
} as const;

function hasPolicyGetter(
	value: object,
): value is { readonly getCompactionSettings: () => unknown } {
	return "getCompactionSettings" in value && typeof value.getCompactionSettings === "function";
}

export function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
	return typeof value === "function";
}

export function fixturePolicy(context: ExtensionContext): CompactionPolicy {
	if (!hasPolicyGetter(context)) {
		throw new Error("Fixture context must expose its compaction policy");
	}
	const value = record(context.getCompactionSettings());
	assert.ok(typeof value.enabled === "boolean");
	assert.ok(typeof value.reserveTokens === "number");
	return { enabled: value.enabled, reserveTokens: value.reserveTokens };
}

export async function loadFixture(
	factory: ExtensionFactory,
): Promise<{ readonly extension: Extension; readonly runtime: ExtensionRuntime }> {
	const loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		settingsManager: SettingsManager.inMemory(),
		...ISOLATED_LOADER_FLAGS,
		extensionFactories: [factory],
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	const extension = requireValue(loaded.extensions.at(0), "loaded extension");
	return { extension, runtime: loaded.runtime };
}

let nextFixtureToolCallId = 0;

export function nextToolCallId(): string {
	nextFixtureToolCallId += 1;
	return `call-${nextFixtureToolCallId}`;
}

export async function executeFixtureTool(
	extension: Extension,
	name: string,
	params: Readonly<Record<string, unknown>>,
	context: unknown,
	options: {
		readonly id?: string | undefined;
		readonly signal?: AbortSignal | undefined;
	} = {},
): Promise<ReturnType<typeof fixtureResult>> {
	const { definition } = requireValue(extension.tools.get(name), `tool ${name}`);
	const prepared =
		definition.prepareArguments === undefined ? params : definition.prepareArguments(params);
	assert.ok(
		Check(definition.parameters, prepared),
		`Fixture arguments for ${name} must satisfy the registered schema`,
	);
	const id = options.id ?? nextToolCallId();
	for (const handler of extension.handlers.get("tool_execution_start") ?? []) {
		await handler(
			{ type: "tool_execution_start", toolCallId: id, toolName: name, args: prepared },
			context,
		);
	}
	const value: unknown = await Reflect.apply(definition.execute.bind(definition), undefined, [
		id,
		prepared,
		options.signal,
		undefined,
		context,
	]);
	for (const handler of extension.handlers.get("tool_execution_end") ?? []) {
		await handler(
			{
				type: "tool_execution_end",
				toolCallId: id,
				toolName: name,
				result: value,
				isError: false,
			},
			context,
		);
	}
	return fixtureResult(value);
}

export function requireValue<T>(value: T | null | undefined, label = "fixture value"): T {
	assert.ok(value !== undefined && value !== null, `Missing ${label}`);
	return value;
}

export function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		const children: unknown[] = Object.values(value);
		for (const child of children) {
			deepFreeze(child);
		}
	}
	return value;
}

export function record(value: unknown): Record<string, unknown> {
	assert.ok(isRecord(value));
	return value;
}

export function stringValue(value: unknown): string {
	assert.ok(typeof value === "string", "Expected a fixture string");
	return value;
}
