import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	fauxAssistantMessage,
	getCurrentSystemPrompt,
	type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { buildGuidance } from "../../src/budget.ts";
import { AUTO_HANDOFF_PREFIX } from "../../src/contracts.ts";
import { wrapGuidanceSection } from "../../src/guidance-placement.ts";
import { handoffPaths, readHandoffSnapshot } from "../../src/handoff-store.ts";
import { record, requireValue } from "../harness.ts";
import { hostFixture, posthorseBoundaries, type HostFixture } from "../host-helpers.ts";

const systemPrompt = "LOCAL_TEST_POLICY";
const request = "Add a local retry report to list --json and test the output.";
const correction = "Correction: leave list --json unchanged and write ops/retries.json instead.";
const digest = "Current target: ship local retry report. Next: run tests.";
const digestHeader =
	"Optional working-status digest (non-authoritative; follow verbatim owner inputs above and verify in files):";

function fixture(t: TestContext): Promise<HostFixture> {
	return hostFixture(t, { fileExtension: true, keepRecentTokens: 1, systemPrompt });
}

async function waitForSnapshot(t: TestContext, h: HostFixture, runs: number) {
	const notes = join(h.cwd, ".pi", "notes");
	const sessionId = h.sessionManager.getSessionId();
	const paths = handoffPaths(h.agentDir, notes, sessionId);
	return t.waitFor(
		() => {
			// Telemetry is appended after both snapshot files, including any model-written digest.
			const telemetry = readFileSync(paths.telemetryPath, "utf8");
			const rows = telemetry
				.trim()
				.split("\n")
				.map((line) => record(JSON.parse(line)));
			assert.equal(rows.length, runs);
			const snapshot = requireValue(readHandoffSnapshot(h.agentDir, notes, sessionId));
			assert.equal(snapshot.branchLeafId, h.sessionManager.getLeafId());
			const markdown = readFileSync(paths.markdownPath, "utf8");
			return { paths, snapshot, markdown, rows, telemetry };
		},
		{ interval: 10, timeout: 2000 },
	);
}

async function automaticRollover(h: HostFixture): Promise<string> {
	h.faux.setResponses([
		fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "prompt is too long: 300000 tokens > 100000 maximum",
		}),
		fauxAssistantMessage("Recovered."),
	]);
	await h.session.prompt("Continue.");
	const boundaries = posthorseBoundaries(h.sessionManager);
	assert.equal(boundaries.length, 1);
	const { summary } = requireValue(boundaries[0]);
	assert.ok(summary.startsWith(AUTO_HANDOFF_PREFIX));
	assert.ok(summary.includes(request));
	assert.ok(summary.includes("Continue."));
	return summary;
}

await test("default handoff registers only a command and adds no prompt or cache content", async (t) => {
	const h = await fixture(t);
	const posthorse = requireValue(
		h.resourceLoader
			.getExtensions()
			.extensions.find((extension) => extension.commands.has("posthorse-handoff")),
	);
	assert.deepEqual(
		new Set(posthorse.tools.keys()),
		new Set(["notes", "history", "new_context", "get_context_remaining"]),
	);
	const base = h.session.systemPrompt;
	const prompts: string[] = [];
	const answer: FauxResponseFactory = (ctx) => {
		prompts.push(getCurrentSystemPrompt(ctx.messages));
		return fauxAssistantMessage("Done.");
	};
	h.faux.setResponses([answer, answer]);
	await h.session.prompt(request);
	await h.session.prompt(correction);
	const guidance = buildGuidance({
		getCompactionSettings: () => h.settingsManager.getCompactionSettings(h.session.model),
		getContextUsage: () => h.session.getContextUsage(),
		getSystemPrompt: () => base,
	});
	const expected = `${base}\n\n${wrapGuidanceSection(guidance)}`;
	assert.deepEqual(prompts, [expected, expected]);
	assert.doesNotMatch(expected, /posthorse-handoff|working.status digest|verbatim.anchored/iu);
	assert.equal(h.faux.state.callCount, 2);
	const cache = join(h.agentDir, "cache", "posthorse");
	assert.equal(existsSync(join(cache, "handoffs")), false);
	assert.equal(existsSync(join(cache, "handoff-telemetry.jsonl")), false);
});

await test("shadow saves private verbatim anchors, logs only metadata and exports the snapshot unchanged", async (t) => {
	const h = await fixture(t);
	writeFileSync(
		join(h.agentDir, "posthorse.json"),
		JSON.stringify({ handoff: { mode: "shadow", writer: "deterministic" } }),
	);
	h.faux.setResponses([
		fauxAssistantMessage("Planning the report."),
		fauxAssistantMessage("Updated the plan."),
		fauxAssistantMessage("Acknowledged."),
	]);
	await h.session.prompt(request);
	await waitForSnapshot(t, h, 1);
	await h.session.prompt(correction);
	await waitForSnapshot(t, h, 2);
	await h.session.prompt("ok");
	const { paths, snapshot, markdown, rows, telemetry } = await waitForSnapshot(t, h, 3);
	assert.equal(h.faux.state.callCount, 3);
	assert.equal(snapshot.mode, "shadow");
	assert.equal(snapshot.writer, "deterministic");
	assert.equal(snapshot.digest, undefined);
	if (process.platform !== "win32") {
		for (const path of [paths.jsonPath, paths.markdownPath, paths.telemetryPath]) {
			assert.equal(statSync(path).mode & 0o777, 0o600);
		}
	}
	const owner = requireValue(
		markdown.split("## Owner instructions (verbatim, authoritative)\n")[1]?.split("\n## ")[0],
	);
	assert.ok(owner.includes(`\n${request}\n`));
	assert.ok(owner.includes(`\n${correction}\n`));
	assert.doesNotMatch(markdown, /digest/iu);
	assert.deepEqual(
		rows.map(({ decision, reason }) => [decision, reason]),
		[
			["triggered", "owner-request"],
			["triggered", "owner-correction"],
			["skipped", "owner-ack"],
		],
	);
	assert.doesNotMatch(
		telemetry,
		/ops\/retries\.json|leave list --json|local retry report|Updated the plan/u,
	);
	await h.session.prompt("/posthorse-handoff export custom-handoff.md");
	assert.equal(readFileSync(join(h.cwd, ".pi", "notes", "custom-handoff.md"), "utf8"), markdown);
	const summary = await automaticRollover(h);
	assert.ok(summary.includes(correction));
	assert.doesNotMatch(summary, /working-status digest|Posthorse handoff snapshot/u);
	await waitForSnapshot(t, h, 4);
});

for (const mode of ["active", "shadow"]) {
	const behavior =
		mode === "active"
			? "appends the active model's digest after owner inputs"
			: "omits a saved digest after switching to shadow";
	await test(`automatic rollover ${behavior}`, async (t) => {
		const h = await fixture(t);
		writeFileSync(
			join(h.agentDir, "posthorse.json"),
			JSON.stringify({
				handoff: { mode: "active", writer: "active-model", thinking: "high" },
			}),
		);
		let reasoning: string | undefined;
		h.faux.setResponses([
			fauxAssistantMessage("Prepared the report."),
			(_ctx, options) => {
				reasoning = options?.reasoning;
				return fauxAssistantMessage(digest);
			},
		]);
		await h.session.prompt(request);
		const { snapshot } = await waitForSnapshot(t, h, 1);
		assert.equal(h.faux.state.callCount, 2);
		assert.equal(reasoning, "high");
		assert.equal(snapshot.digest, digest);
		const model = h.faux.getModel();
		assert.equal(snapshot.digestWriter, `${model.provider}/${model.id}`);
		if (mode === "shadow") {
			await h.session.prompt("/posthorse-handoff shadow");
		}
		const summary = await automaticRollover(h);
		if (mode === "active") {
			assert.ok(summary.endsWith(`${digestHeader}\n${digest}`));
		} else {
			assert.equal(summary.includes(digestHeader), false);
			assert.equal(summary.includes(digest), false);
		}
		const rolled = await waitForSnapshot(t, h, 2);
		assert.equal(rolled.snapshot.mode, mode);
		assert.equal(h.faux.state.callCount, 4);
	});
}
