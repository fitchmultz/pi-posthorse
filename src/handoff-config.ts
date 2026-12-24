import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { errorCode, isRecord, presentText } from "./contracts.ts";
import type {
	HandoffConfig,
	HandoffConfigResolution,
	HandoffConfigSource,
	HandoffMode,
	HandoffThinking,
} from "./handoff-types.ts";
import { samePath } from "./paths.ts";

export const DEFAULT_HANDOFF_CONFIG: HandoffConfig = {
	mode: "off",
	writer: "deterministic",
	thinking: "high",
	maxOwnerTurns: 6,
	maxAnchorChars: 6000,
	maxDigestChars: 2400,
	minIntervalRuns: 1,
	minOwnerChars: 24,
	updateOnFileChanges: true,
};

export const handoffModeSchema = Type.Enum(["off", "shadow", "active"]);
export const handoffThinkingSchema = Type.Enum([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

export function parseHandoffMode(value: unknown): HandoffMode | undefined {
	const mode = presentText(value)?.trim().toLowerCase();
	return Check(handoffModeSchema, mode) ? mode : undefined;
}

export function parseHandoffThinking(value: unknown): HandoffThinking | undefined {
	const thinking = presentText(value)?.trim().toLowerCase();
	return Check(handoffThinkingSchema, thinking) ? thinking : undefined;
}

export function isDeterministicWriter(writer: string): boolean {
	return writer.trim().toLowerCase() === "deterministic";
}

function parseWriter(value: unknown): string | undefined {
	const writer = presentText(value)?.trim();
	if (writer === undefined) {
		return undefined;
	}
	if (isDeterministicWriter(writer) || writer.toLowerCase() === "active-model") {
		return writer.toLowerCase();
	}
	const slash = writer.indexOf("/");
	return slash > 0 && writer.slice(slash + 1).trim() !== "" ? writer : undefined;
}

function integerRange(min: number, max: number) {
	return {
		expected: `an integer from ${min} to ${max}`,
		parse: (value: unknown) =>
			typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
				? value
				: undefined,
	};
}

const settings = {
	mode: { expected: "off, shadow, or active", parse: parseHandoffMode },
	writer: { expected: "deterministic, active-model, or provider/model-id", parse: parseWriter },
	thinking: {
		expected: "off, minimal, low, medium, high, xhigh, or max",
		parse: parseHandoffThinking,
	},
	maxOwnerTurns: integerRange(1, 24),
	maxAnchorChars: integerRange(1000, 24000),
	maxDigestChars: integerRange(400, 8000),
	minIntervalRuns: integerRange(0, 50),
	minOwnerChars: integerRange(0, 500),
	updateOnFileChanges: {
		expected: "a boolean",
		parse: (value: unknown) => (typeof value === "boolean" ? value : undefined),
	},
} satisfies {
	[K in keyof HandoffConfig]: {
		expected: string;
		parse: (value: unknown) => HandoffConfig[K] | undefined;
	};
};

function isSetting(key: string): key is keyof HandoffConfig {
	return Object.hasOwn(settings, key);
}

function fileSettings(path: string, warnings: string[]): Readonly<Record<string, unknown>> {
	try {
		const data: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(data) || (data.handoff !== undefined && !isRecord(data.handoff))) {
			warnings.push(`${path}: expected a handoff object.`);
			return {};
		}
		return data.handoff ?? {};
	} catch (error) {
		if (error instanceof SyntaxError) {
			warnings.push(`${path}: invalid JSON; ignored handoff settings.`);
		} else if (errorCode(error) !== "ENOENT") {
			warnings.push(`${path}: could not read handoff settings.`);
		}
		return {};
	}
}

const envSettings = {
	mode: "PI_POSTHORSE_HANDOFF",
	writer: "PI_POSTHORSE_HANDOFF_WRITER",
	thinking: "PI_POSTHORSE_HANDOFF_THINKING",
};

export function resolveHandoffConfig(options: {
	readonly agentDir: string;
	readonly cwd?: string | undefined;
	readonly projectTrusted?: boolean | undefined;
	readonly env?: Readonly<Record<string, string | undefined>> | undefined;
	readonly sessionOverride?:
		| { [K in keyof HandoffConfig]?: HandoffConfig[K] | undefined }
		| undefined;
}): HandoffConfigResolution {
	let config = DEFAULT_HANDOFF_CONFIG;
	let source: HandoffConfigSource = "default";
	const warnings: string[] = [];
	function apply(layer: HandoffConfigSource, key: string, raw: unknown, label: string): void {
		if (!isSetting(key)) {
			warnings.push(`${label}: unknown handoff setting.`);
			return;
		}
		const setting = settings[key];
		const value = setting.parse(raw);
		if (value === undefined) {
			warnings.push(`${label}: expected ${setting.expected}.`);
			return;
		}
		config = { ...config, [key]: value };
		source = layer;
	}
	const globalPath = join(options.agentDir, "posthorse.json");
	function applyFile(layer: "global" | "project", path: string): void {
		if (layer === "project" && samePath(path, globalPath)) {
			return;
		}
		for (const [key, value] of Object.entries(fileSettings(path, warnings))) {
			apply(layer, key, value, `${path}: handoff.${key}`);
		}
	}
	applyFile("global", globalPath);
	const cwd = presentText(options.cwd);
	if (options.projectTrusted !== false && cwd !== undefined && cwd.trim() !== "") {
		applyFile("project", join(cwd, CONFIG_DIR_NAME, "posthorse.json"));
	}
	const env = options.env ?? process.env;
	for (const [key, name] of Object.entries(envSettings)) {
		const value = env[name];
		if (value !== undefined) {
			apply("env", key, value, name);
		}
	}
	for (const [key, value] of Object.entries(options.sessionOverride ?? {})) {
		if (value !== undefined) {
			apply("session", key, value, `session: handoff.${key}`);
		}
	}
	return { config, source, warnings };
}
