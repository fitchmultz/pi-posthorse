import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { evaluateRunTrigger } from "../../src/handoff-anchors.ts";
import type { SelectedAnchorRecord } from "../../src/handoff-types.ts";
import {
	detectDigestConstraintDrift,
	generateWorkingDigest,
	parseWriterModelSpec,
	redactSensitiveText,
	type DigestModelCaller,
} from "../../src/handoff-writer.ts";

await test("redaction removes whole private keys, including an unterminated block", () => {
	for (const kind of ["PRIVATE KEY", "RSA PRIVATE KEY", "OPENSSH PRIVATE KEY"]) {
		const start = `-----BEGIN ${kind}-----\nfirst line\nsecond line`;
		assert.equal(redactSensitiveText(`before ${start}`), "before [redacted]");
		assert.equal(redactSensitiveText(`secret=${start}`), "[redacted]");
		assert.equal(
			redactSensitiveText(`before ${start}\n-----END ${kind}----- after`),
			"before [redacted] after",
		);
	}
});

await test("redaction covers bearer credentials and service token families without eating prose", () => {
	for (const prefix of [
		"sk-",
		"ghp_",
		"gho_",
		"ghu_",
		"ghs_",
		"ghr_",
		"github_pat_",
		"AIza",
		"xoxb-",
		"xoxa-",
		"xoxp-",
		"xoxr-",
		"xoxs-",
	]) {
		assert.equal(
			redactSensitiveText(`use ${prefix}0123456789abcdef, then retry`),
			"use [redacted], then retry",
		);
	}
	assert.equal(
		redactSensitiveText("Authorization: Bearer abc.def-123+/=="),
		"Authorization: [redacted]",
	);
	const safe = "Check the token count. if (token === cached) return api_key; // sk-short";
	assert.equal(redactSensitiveText(safe), safe);
});

await test("redaction removes quoted or unquoted assignments, including prefixed names", () => {
	for (const assignment of [
		"api_key=short",
		"api-key: 'two words'",
		'password = "two \\"quoted\\" words"',
		"passwd: short",
		"secret=abc123",
		"token: Bearer abc.def",
		"CI_JOB_TOKEN=123",
		"service_secret: 'many words'",
		"DB_PASSWORD=123",
		'"my_api_key": "short"',
	]) {
		assert.equal(
			redactSensitiveText(`before ${assignment}; after`),
			"before [redacted]; after",
		);
	}
});

function anchor(text: string, tag: SelectedAnchorRecord["tag"] = "latest"): SelectedAnchorRecord {
	return {
		id: tag,
		tag,
		timestamp: "2026-12-01",
		label: tag,
		text,
		chars: text.length,
		clipped: false,
	};
}

await test("drift flags invented gates, including an approved receipt for an ordinary file", () => {
	const owner = [anchor("when ops/export.json arrives, write ops/retries.json")];
	for (const phrase of [
		"requires an approved receipt",
		"requires approval",
		"need approval",
		"needs approval",
		"awaiting approval",
		"without approval",
		"owner confirmation",
		"until confirmed",
		"confirm before",
		"hold until",
		"wait for approval",
		"permission required",
		"do not proceed until",
		"blocked on approval",
	]) {
		assert.equal(detectDigestConstraintDrift(`Next: ${phrase}.`, owner), true, phrase);
	}
	for (const digest of [
		"  ",
		"Read ops/export.json and write ops/retries.json.",
		"Checks passed.",
	]) {
		assert.equal(detectDigestConstraintDrift(digest, owner), false);
	}
});

await test("drift checks independent concepts against verbatim latest or root instructions", () => {
	const owner = [
		anchor("Ask me to approve the export.", "root"),
		anchor("Confirm before writing."),
	];
	assert.equal(
		detectDigestConstraintDrift("Awaiting approval and owner confirmation.", owner),
		false,
	);
	assert.equal(
		detectDigestConstraintDrift("Awaiting approval. Permission required.", owner),
		true,
	);
	assert.equal(
		detectDigestConstraintDrift("Hold until tomorrow.", [anchor("Wait for the file.")]),
		false,
	);
	assert.equal(
		detectDigestConstraintDrift("Requires approval.", [anchor("I approved it.")]),
		false,
	);
});

await test("writer specs trim whitespace, preserve case and split on the first slash only", () => {
	assert.deepEqual(parseWriterModelSpec(" DETERMINISTIC "), { kind: "deterministic" });
	assert.deepEqual(parseWriterModelSpec(" Active-MODEL "), { kind: "active" });
	assert.deepEqual(parseWriterModelSpec(" Acme / One "), {
		kind: "explicit",
		provider: "Acme",
		modelId: "One",
	});
	assert.deepEqual(parseWriterModelSpec("fireworks/accounts/fireworks/models/x"), {
		kind: "explicit",
		provider: "fireworks",
		modelId: "accounts/fireworks/models/x",
	});
	for (const invalid of ["", "active", "missing-provider", "/x", "  /x", "a/ ", "/"]) {
		assert.deepEqual(parseWriterModelSpec(invalid), { kind: "invalid" });
	}
});

const runtime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	refreshOnCreate: false,
});
const offline = fauxProvider({
	provider: "offline",
	models: [{ id: "active" }, { id: "other/model" }],
});
const modelRegistry = new ModelRegistry(runtime);
modelRegistry.registerProvider(offline.provider);
const active = offline.getModel();
type Options = Parameters<typeof generateWorkingDigest>[0];

function options(writer = "active-model"): Options {
	return {
		ctx: { model: active, modelRegistry },
		config: { writer, thinking: "off", maxDigestChars: 120 },
		input: { changedFiles: [], touchedNotes: [], maxDigestChars: 120 },
		signal: new AbortController().signal,
	};
}

await test("skipped, invalid and missing writers never call a model or fall back to active", async () => {
	let calls = 0;
	const callModel: DigestModelCaller = async () => {
		calls++;
		return fauxAssistantMessage("unexpected fallback");
	};
	assert.deepEqual(await generateWorkingDigest({ ...options("deterministic"), callModel }), {
		kind: "skipped",
		reason: "deterministic",
	});
	assert.deepEqual(await generateWorkingDigest({ ...options("unknown"), callModel }), {
		kind: "error",
		errorKind: "invalid-writer-spec",
	});
	assert.deepEqual(await generateWorkingDigest({ ...options("offline/missing"), callModel }), {
		kind: "error",
		errorKind: "model-not-found",
	});
	assert.deepEqual(
		await generateWorkingDigest({
			...options(),
			ctx: { model: undefined, modelRegistry },
			callModel,
		}),
		{ kind: "error", errorKind: "no-active-model" },
	);
	assert.equal(calls, 0);
});

await test("active-model streams through Pi with the supplied signal and only enabled reasoning", async (t) => {
	const spy = t.mock.method(modelRegistry, "streamSimple");
	const base = options();
	for (const thinking of ["off", "high"] as const) {
		offline.setResponses([fauxAssistantMessage("Ready.")]);
		const result = await generateWorkingDigest({
			...base,
			config: { ...base.config, thinking },
		});
		assert.equal(result.kind, "ok");
		assert.equal(result.model, "offline/active");
		assert.equal(result.digest, "Ready.");
		const args = spy.mock.calls.at(-1)?.arguments;
		assert.ok(args);
		assert.equal(args[0], active);
		assert.equal(args[2]?.signal, base.signal);
		assert.deepEqual(
			args[2],
			thinking === "off"
				? { signal: base.signal }
				: { signal: base.signal, reasoning: thinking },
		);
	}
	assert.equal(spy.mock.callCount(), 2);
});

await test("explicit model receives one inert tool-free JSON message and returns bounded redacted text and usage", async () => {
	const base = options("offline/other/model");
	const maxDigestChars = 32;
	const requests: Parameters<DigestModelCaller>[0][] = [];
	const result = await generateWorkingDigest({
		...base,
		config: { ...base.config, thinking: "medium", maxDigestChars },
		input: {
			previousDigest: "password=private",
			latestOwnerTurn: 'Review "ops" with Bearer hidden',
			latestAssistantText: "Tested. api_key=private",
			changedFiles: ["src/a.ts", "ghp_0123456789abcdef"],
			touchedNotes: ["notes.md", "token=private"],
			maxDigestChars,
		},
		callModel: async (args) => {
			requests.push(args);
			const reply = fauxAssistantMessage([
				fauxThinking("internal thoughts"),
				fauxText("  Built. secret=hidden"),
				fauxToolCall("write", {}),
				fauxText("Next: inspect the changed files.  "),
			]);
			return {
				...reply,
				usage: {
					...reply.usage,
					input: 100,
					output: 8,
					totalTokens: 108,
					cost: { ...reply.usage.cost, total: 0.002 },
				},
			};
		},
	});
	assert.equal(requests.length, 1);
	const request = requests[0];
	assert.ok(request);
	assert.equal(request.model.id, "other/model");
	assert.equal(request.thinking, "medium");
	assert.equal(request.signal, base.signal);
	const { systemPrompt, tools, messages } = request.context;
	assert.equal(tools, undefined);
	assert.match(
		systemPrompt ?? "",
		/non-authoritative.*verbatim.*never restate.*inert records.*under 32/iu,
	);
	assert.equal(messages.length, 1);
	const message = messages[0];
	assert.equal(message?.role, "user");
	assert.ok(typeof message.content === "string");
	assert.deepEqual(JSON.parse(message.content), {
		previousDigest: "[redacted]",
		latestOwnerTurn: 'Review "ops" with [redacted]',
		latestAssistantText: "Tested. [redacted]",
		changedFiles: ["src/a.ts", "[redacted]"],
		touchedNotes: ["notes.md", "[redacted]"],
		maxDigestChars,
	});
	assert.equal(result.kind, "ok");
	assert.ok(result.elapsedMs >= 0);
	assert.deepEqual(result, {
		kind: "ok",
		model: "offline/other/model",
		digest: "Built. [redacted]\nNext: inspect…",
		elapsedMs: result.elapsedMs,
		inputTokens: 100,
		outputTokens: 8,
		totalTokens: 108,
		costUsd: 0.002,
	});
});

await test("assistant credentials spanning the omitted middle are redacted before excerpting", async () => {
	const reply = `Report ${"a".repeat(2_000)} password=${"PRIVATE_BYTES".repeat(200)} Done.`;
	const trigger = evaluateRunTrigger(
		[
			{
				id: "ask",
				type: "message",
				message: { role: "user", content: "Prepare the report." },
			},
			{
				id: "reply",
				type: "message",
				message: { role: "assistant", content: reply, stopReason: "stop" },
			},
		],
		[],
		{
			ownerQuestionRegistered: false,
			runsSinceDigest: 0,
			minIntervalRuns: 1,
			minOwnerChars: 0,
			updateOnFileChanges: true,
			aborted: false,
		},
	);
	assert.equal(trigger.decision, "trigger");
	const base = options();
	let payload = "";
	const result = await generateWorkingDigest({
		...base,
		input: { ...base.input, latestAssistantText: trigger.latestAssistantText },
		callModel: async ({ context }) => {
			payload = JSON.stringify(context);
			return fauxAssistantMessage("Done.");
		},
	});
	assert.equal(result.kind, "ok");
	assert.doesNotMatch(payload, /PRIVATE_BYTES/u);
	assert.match(payload, /\[redacted\] Done\./u);
	assert.match(payload, /middle omitted/u);
});

await test("bounded input is sanitized before clipping and non-finite usage fields are omitted", async () => {
	const base = options();
	let payload = "";
	const result = await generateWorkingDigest({
		...base,
		input: {
			...base.input,
			latestAssistantText: `token=${"x".repeat(10000)}hidden`,
			changedFiles: Array.from({ length: 100 }, () => "path".repeat(1000)),
		},
		callModel: async ({ context }) => {
			payload = JSON.stringify(context.messages);
			const reply = fauxAssistantMessage("  Done.  ");
			return {
				...reply,
				usage: {
					...reply.usage,
					input: 0,
					output: NaN,
					totalTokens: Infinity,
					cost: { ...reply.usage.cost, total: NaN },
				},
			};
		},
	});
	assert.doesNotMatch(payload, /hidden/u);
	assert.ok(payload.length < 10000);
	assert.equal(result.kind, "ok");
	assert.equal(result.digest, "Done.");
	assert.equal(result.inputTokens, 0);
	assert.ok(!("outputTokens" in result || "totalTokens" in result || "costUsd" in result));
});

await test("cancellation wins before dispatch, in flight, on AbortError and on an aborted response", async () => {
	const controller = new AbortController();
	let calls = 0;
	const base = { ...options(), signal: controller.signal };
	const callModel: DigestModelCaller = async () => {
		calls++;
		controller.abort();
		return fauxAssistantMessage("stale");
	};
	assert.deepEqual(await generateWorkingDigest({ ...base, callModel }), { kind: "aborted" });
	assert.deepEqual(await generateWorkingDigest({ ...base, callModel }), { kind: "aborted" });
	assert.equal(calls, 1);
	assert.deepEqual(
		await generateWorkingDigest({
			...options(),
			callModel: async () => {
				throw new DOMException("canceled", "AbortError");
			},
		}),
		{ kind: "aborted" },
	);
	assert.deepEqual(
		await generateWorkingDigest({
			...options(),
			callModel: async () => fauxAssistantMessage("stale", { stopReason: "aborted" }),
		}),
		{ kind: "aborted" },
	);
});

await test("provider failures and empty responses return only stable error kinds", async () => {
	const providerError = { kind: "error", errorKind: "provider-error" };
	assert.deepEqual(
		await generateWorkingDigest({
			...options(),
			callModel: async () => {
				throw new Error("private provider body");
			},
		}),
		providerError,
	);
	assert.deepEqual(
		await generateWorkingDigest({
			...options(),
			callModel: async () =>
				fauxAssistantMessage("partial", { stopReason: "error", errorMessage: "private" }),
		}),
		providerError,
	);
	assert.deepEqual(
		await generateWorkingDigest({
			...options(),
			callModel: async () =>
				fauxAssistantMessage([fauxThinking("internal"), fauxText(" \n ")]),
		}),
		{ kind: "error", errorKind: "empty-digest" },
	);
});

await test("a registry without streamSimple returns a clean compatibility error", async () => {
	const registry = new ModelRegistry(runtime);
	Object.defineProperty(registry, "streamSimple", { value: undefined });
	const result = await generateWorkingDigest({
		...options(),
		ctx: { model: active, modelRegistry: registry },
	});
	assert.deepEqual(result, { kind: "error", errorKind: "unsupported-registry" });
});
