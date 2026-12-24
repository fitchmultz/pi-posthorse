import assert from "node:assert/strict";
import { hash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_HANDOFF_CONFIG,
	isDeterministicWriter,
	parseHandoffMode,
	parseHandoffThinking,
	resolveHandoffConfig,
} from "../../src/handoff-config.ts";
import {
	appendHandoffTelemetry,
	formatActiveRolloverDigest,
	handoffPaths,
	projectHashFor,
	readHandoffSnapshot,
	readSessionTelemetrySummary,
	renderHandoffMarkdown,
	sessionFileKey,
	writeHandoffSnapshot,
} from "../../src/handoff-store.ts";
import type { HandoffSnapshot, HandoffTelemetryRecord } from "../../src/handoff-types.ts";

async function withAgentDir(run: (agentDir: string) => void | Promise<void>): Promise<void> {
	const agentDir = mkdtempSync(join(tmpdir(), "posthorse-handoff-"));
	try {
		await run(agentDir);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

function writeSettings(dir: string, handoff: unknown): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "posthorse.json");
	writeFileSync(path, JSON.stringify({ handoff }));
	return path;
}

await test("handoff is off and deterministic without settings", async () => {
	await withAgentDir((agentDir) => {
		const result = resolveHandoffConfig({ agentDir, cwd: agentDir, env: {} });
		assert.deepEqual(result, {
			config: DEFAULT_HANDOFF_CONFIG,
			source: "default",
			warnings: [],
		});
		assert.equal(result.config.mode, "off");
		assert.equal(result.config.writer, "deterministic");
	});
});

await test("mode, thinking, and deterministic writer names are case insensitive", () => {
	for (const mode of ["off", "shadow", "active"]) {
		assert.equal(parseHandoffMode(` ${mode.toUpperCase()} `), mode);
	}
	for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
		assert.equal(parseHandoffThinking(` ${thinking.toUpperCase()} `), thinking);
	}
	for (const invalid of [undefined, null, true, 1, [], {}, "", "auto"]) {
		assert.equal(parseHandoffMode(invalid), undefined);
		assert.equal(parseHandoffThinking(invalid), undefined);
	}
	assert.ok(isDeterministicWriter(" Deterministic "));
	assert.equal(isDeterministicWriter("provider/deterministic"), false);
});

await test("untrusted project settings do not activate a writer or produce file warnings", async () => {
	await withAgentDir((agentDir) => {
		const cwd = join(agentDir, "project");
		const options = { agentDir, cwd, env: {} };
		const path = writeSettings(join(cwd, CONFIG_DIR_NAME), {
			mode: "active",
			writer: "active-model",
		});
		assert.equal(resolveHandoffConfig(options).source, "project");
		const untrusted = { ...options, projectTrusted: false };
		assert.deepEqual(resolveHandoffConfig(untrusted), {
			config: DEFAULT_HANDOFF_CONFIG,
			source: "default",
			warnings: [],
		});
		writeFileSync(path, "{bad");
		assert.deepEqual(resolveHandoffConfig(untrusted).warnings, []);
	});
});

await test("global, project, environment, and session override only their own handoff keys", async () => {
	await withAgentDir((agentDir) => {
		const cwd = join(agentDir, "project");
		const options = { agentDir, cwd, env: {} };
		writeSettings(agentDir, { mode: "shadow", maxOwnerTurns: 24, minIntervalRuns: 0 });
		const global = resolveHandoffConfig(options);
		assert.equal(global.source, "global");
		assert.equal(global.config.mode, "shadow");
		writeSettings(join(cwd, CONFIG_DIR_NAME), {
			mode: "active",
			writer: "active-model",
			maxAnchorChars: 1000,
			minOwnerChars: 0,
		});
		const project = resolveHandoffConfig(options);
		assert.equal(project.source, "project");
		assert.equal(project.config.mode, "active");
		assert.equal(project.config.writer, "active-model");
		const env = {
			PI_POSTHORSE_HANDOFF: " Off ",
			PI_POSTHORSE_HANDOFF_WRITER: " Vendor/Model/v2 ",
			PI_POSTHORSE_HANDOFF_THINKING: " XHIGH ",
		};
		const environment = resolveHandoffConfig({ ...options, env });
		assert.equal(environment.source, "env");
		assert.equal(environment.config.mode, "off");
		const result = resolveHandoffConfig({
			...options,
			env,
			sessionOverride: { mode: "shadow", maxDigestChars: 8000, updateOnFileChanges: false },
		});
		assert.deepEqual(result, {
			config: {
				mode: "shadow",
				writer: "Vendor/Model/v2",
				thinking: "xhigh",
				maxOwnerTurns: 24,
				maxAnchorChars: 1000,
				maxDigestChars: 8000,
				minIntervalRuns: 0,
				minOwnerChars: 0,
				updateOnFileChanges: false,
			},
			source: "session",
			warnings: [],
		});
	});
});

await test("bad files warn without applying a duplicate project layer or losing defaults", async () => {
	await withAgentDir((cwd) => {
		const agentDir = join(cwd, CONFIG_DIR_NAME);
		const path = writeSettings(agentDir, []);
		const options = { cwd, agentDir, env: {} };
		const invalid = resolveHandoffConfig(options);
		assert.equal(invalid.source, "default");
		assert.equal(invalid.warnings.length, 1);
		assert.ok(invalid.warnings.join("").includes(path));
		assert.match(invalid.warnings.join(""), /handoff/);
		writeFileSync(path, "{");
		const broken = resolveHandoffConfig(options);
		assert.deepEqual(broken.config, DEFAULT_HANDOFF_CONFIG);
		assert.equal(broken.warnings.length, 1);
		assert.ok(broken.warnings.join("").includes(path));
		assert.match(broken.warnings.join(""), /invalid JSON/);
	});
});

await test("invalid keys warn independently and do not claim a higher source", async () => {
	await withAgentDir((agentDir) => {
		const cwd = join(agentDir, "project");
		const options = { agentDir, cwd, env: {} };
		writeSettings(agentDir, { mode: "active", writer: "active-model", maxOwnerTurns: 1 });
		const global = resolveHandoffConfig(options);
		const bad = {
			mode: "yes",
			writer: "/model",
			thinking: false,
			maxOwnerTurns: 1.5,
			maxAnchorChars: 999,
			maxDigestChars: 8001,
			minIntervalRuns: -1,
			minOwnerChars: 501,
			updateOnFileChanges: "true",
		};
		const path = writeSettings(join(cwd, CONFIG_DIR_NAME), bad);
		const env = {
			PI_POSTHORSE_HANDOFF: "yes",
			PI_POSTHORSE_HANDOFF_WRITER: "provider/",
			PI_POSTHORSE_HANDOFF_THINKING: "auto",
		};
		const result = resolveHandoffConfig({
			...options,
			env,
			sessionOverride: { writer: " ", maxOwnerTurns: 25 },
		});
		assert.equal(result.source, "global");
		assert.deepEqual(result.config, global.config);
		for (const key of Object.keys(bad)) {
			assert.ok(
				result.warnings.some(
					(warning) => warning.includes(path) && warning.includes(`handoff.${key}`),
				),
				key,
			);
		}
		for (const name of Object.keys(env)) {
			assert.ok(
				result.warnings.some((warning) => warning.startsWith(`${name}:`)),
				name,
			);
		}
		assert.equal(result.warnings.length, Object.keys(bad).length + Object.keys(env).length + 2);
		writeSettings(join(cwd, CONFIG_DIR_NAME), { mode: "shadow", writer: "model" });
		const mixed = resolveHandoffConfig(options);
		assert.equal(mixed.source, "project");
		assert.equal(mixed.config.mode, "shadow");
		assert.equal(mixed.config.writer, "active-model");
		assert.equal(mixed.warnings.length, 1);
	});
});

const timestamp = "2026-01-01T00:00:00Z";
const root = {
	id: "a",
	label: "Request",
	tag: "root",
	timestamp,
	text: "  Keep this.\n\nExactly.  ",
	chars: 24,
	clipped: false,
} as const;
const latest = {
	id: "c",
	label: "Latest",
	tag: "latest",
	timestamp: "2026-01-01T00:00:02Z",
	text: "Only this",
	chars: 90,
	clipped: true,
} as const;
const counts = {
	totalOwnerTurns: 3,
	keptOwnerTurns: 2,
	prunedOwnerTurns: 1,
	prunedCorrectionCount: 1,
	anchorChars: 33,
};
const snapshot: HandoffSnapshot = {
	version: 1,
	sessionId: "../session\\one",
	branchLeafId: "c",
	ancestryIds: ["a", "b", "c"],
	updatedAt: latest.timestamp,
	mode: "shadow",
	writer: "active-model",
	thinking: "high",
	selection: {
		...counts,
		anchors: [root, latest],
		pruned: [
			{
				id: "b",
				timestamp: "2026-01-01T00:00:01Z",
				chars: 45,
				isCorrection: true,
				preview: "No, use this.",
			},
		],
		clippedTurns: 1,
		latestOwnerTurn: latest,
	},
	observed: { touchedNotes: ["task.md"], changedFiles: ["src/main.ts"] },
	digest: "  Latest progress.  ",
	digestWriter: "vendor/model",
	digestUpdatedAt: latest.timestamp,
	digestAddsRestrictionTerms: true,
};

await test("handoff cache paths are project-scoped and safe for arbitrary session IDs", () => {
	const sessionId = "../NUL: \\*?" + "z".repeat(80);
	const key = sessionFileKey(sessionId);
	assert.match(key, /^[a-zA-Z0-9_-]{48}-[0-9a-f]{8}$/);
	assert.ok(key.endsWith(hash("sha256", sessionId).slice(0, 8)));
	assert.notEqual(key, sessionFileKey(`${sessionId}a`));
	assert.notEqual(sessionFileKey("a/b"), sessionFileKey("a\\b"));
	const projectHash = hash("sha256", "project").slice(0, 16);
	assert.equal(projectHashFor("project"), projectHash);
	const cache = join("agent", "cache", "posthorse");
	const dir = join(cache, "handoffs", projectHash);
	assert.deepEqual(handoffPaths("agent", "project", sessionId), {
		dir,
		jsonPath: join(dir, `${key}.json`),
		markdownPath: join(dir, `${key}.md`),
		telemetryPath: join(cache, "handoff-telemetry.jsonl"),
		projectHash,
	});
});

await test("snapshot round-trips privately and rejects invalid, stale, or foreign JSON", async () => {
	await withAgentDir(async (agentDir) => {
		const read = () => readHandoffSnapshot(agentDir, "project", snapshot.sessionId);
		assert.equal(read(), undefined);
		const { jsonPath, markdownPath } = await writeHandoffSnapshot(
			agentDir,
			"project",
			snapshot,
		);
		assert.deepEqual(read(), snapshot);
		assert.equal(readFileSync(markdownPath, "utf8"), renderHandoffMarkdown(snapshot));
		if (process.platform !== "win32") {
			assert.equal(statSync(jsonPath).mode & 0o777, 0o600);
			assert.equal(statSync(markdownPath).mode & 0o777, 0o600);
			assert.equal(
				statSync(handoffPaths(agentDir, "project", snapshot.sessionId).dir).mode & 0o777,
				0o700,
			);
		}
		const replacement = { ...snapshot, digest: "Updated." };
		await writeHandoffSnapshot(agentDir, "project", replacement);
		assert.deepEqual(read(), replacement);
		assert.equal(readFileSync(markdownPath, "utf8"), renderHandoffMarkdown(replacement));
		for (const invalid of [
			"{",
			"null",
			"{}",
			JSON.stringify({ ...snapshot, version: 2 }),
			JSON.stringify({ ...snapshot, sessionId: "other" }),
			JSON.stringify({ ...snapshot, selection: { ...snapshot.selection, anchors: [null] } }),
			JSON.stringify({ ...snapshot, observed: { changedFiles: [1], touchedNotes: [] } }),
			JSON.stringify({ ...snapshot, digest: false }),
		]) {
			writeFileSync(jsonPath, invalid);
			assert.equal(read(), undefined);
		}
	});
});

await test("Markdown puts verbatim owner turns before observed artifacts and the optional digest", () => {
	const markdown = renderHandoffMarkdown(snapshot);
	let previous = -1;
	for (const part of [
		"# Posthorse handoff snapshot",
		`Session: ${snapshot.sessionId} · Leaf: c · Mode: shadow · Writer: active-model · Updated: ${latest.timestamp}`,
		"## Owner instructions (verbatim, authoritative)",
		`### [a] Request (root, ${timestamp})`,
		root.text,
		`### [c] Latest (latest, ${latest.timestamp}) [clipped]`,
		latest.text,
		"### Earlier owner turns (pruned; read with history)",
		"- [b] 2026-01-01T00:00:01Z (45 chars, correction): No, use this.",
		"## Observed files and notes (verify before acting)",
		"task.md",
		"src/main.ts",
		"## Working status (non-authoritative digest)",
		"> Generated digest (vendor/model). If anything here conflicts with the verbatim owner instructions above or live files, follow the verbatim instructions and verify in files.",
		"Latest progress.",
	]) {
		const position = markdown.indexOf(part);
		assert.ok(position > previous, part);
		previous = position;
	}
	assert.ok(markdown.endsWith("Latest progress.\n"));
	for (const digest of [undefined, " \n "]) {
		const empty = renderHandoffMarkdown({
			...snapshot,
			digest,
			selection: { ...snapshot.selection, anchors: [], pruned: [] },
			observed: { changedFiles: [], touchedNotes: [] },
		});
		assert.match(empty, /No direct owner instructions recorded yet\./);
		assert.match(empty, /None observed yet\./);
		assert.doesNotMatch(empty, /Generated digest|Working status|Earlier owner turns/);
		assert.equal(formatActiveRolloverDigest({ ...snapshot, digest }, 200), undefined);
	}
});

await test("rollover digest includes its warning in the character budget and keeps Unicode intact", () => {
	const header =
		"Optional working-status digest (non-authoritative; follow verbatim owner inputs above and verify in files):\n";
	assert.equal(formatActiveRolloverDigest(snapshot, 159), undefined);
	assert.equal(formatActiveRolloverDigest(snapshot, 160), `${header}Latest progress.`);
	const long = { ...snapshot, digest: "x".repeat(600) };
	assert.equal(
		formatActiveRolloverDigest(long, 160),
		`${header}${"x".repeat(159 - header.length)}…`,
	);
	const unicode = { ...snapshot, digest: "🌱".repeat(300) };
	for (const limit of [160, 161, 500]) {
		const digest = formatActiveRolloverDigest(unicode, limit);
		assert.ok(digest !== undefined && digest.length <= limit && digest.endsWith("…"));
		assert.ok(digest.isWellFormed());
	}
});

await test("telemetry totals only valid lines for the requested session, in append order", async () => {
	await withAgentDir(async (agentDir) => {
		const record: HandoffTelemetryRecord = {
			...counts,
			version: 1,
			timestamp,
			sessionId: "one",
			projectHash: projectHashFor("project"),
			branchLeafId: "a",
			mode: "shadow",
			writerRequested: "active-model",
			thinkingRequested: "high",
			decision: "triggered",
			reason: "owner-request",
			digestChars: 40,
			digestAddsRestrictionTerms: true,
			elapsedMs: 100,
			totalTokens: 50,
			costUsd: 0.125,
		};
		const read = () => readSessionTelemetrySummary(agentDir, "one");
		assert.deepEqual(read(), {
			runs: 0,
			triggered: 0,
			skipped: 0,
			errors: 0,
			driftFlags: 0,
			totalTokens: 0,
			totalCostUsd: 0,
		});
		await appendHandoffTelemetry(agentDir, record);
		const { telemetryPath } = handoffPaths(agentDir, "project", "one");
		assert.equal(readFileSync(telemetryPath, "utf8"), `${JSON.stringify(record)}\n`);
		if (process.platform !== "win32") {
			assert.equal(statSync(telemetryPath).mode & 0o777, 0o600);
		}
		appendFileSync(
			telemetryPath,
			`broken\nnull\n${JSON.stringify({ ...record, totalTokens: "NaN" })}\n`,
		);
		await appendHandoffTelemetry(agentDir, {
			...record,
			decision: "skipped",
			reason: "owner-ack",
			digestAddsRestrictionTerms: false,
			totalTokens: 0,
			costUsd: 0,
		});
		await appendHandoffTelemetry(agentDir, {
			...record,
			decision: "error",
			reason: "provider failure",
			totalTokens: 24,
			costUsd: 0.25,
		});
		await appendHandoffTelemetry(agentDir, { ...record, sessionId: "two" });
		appendFileSync(telemetryPath, "{");
		assert.deepEqual(read(), {
			runs: 3,
			triggered: 1,
			skipped: 1,
			errors: 1,
			driftFlags: 2,
			totalTokens: 74,
			totalCostUsd: 0.375,
			lastReason: "provider failure",
			lastDecision: "error",
		});
	});
});
