import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_SEARCH_LIMIT,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
	MAX_SEARCH_LIMIT,
	PROVIDER_SUMMARY_MODES,
	isProviderSummaryMode,
	stripDurableSummaryEnvelope,
	validateRelativeNotePath,
} from "../../src/core-contracts.ts";
import {
	POSTHORSE_CAPABILITIES_REPLY,
	POSTHORSE_CAPABILITIES_REQUEST,
	POSTHORSE_PEER_PROTOCOL,
	assertSupportedPeerProtocol,
	createDefaultPeerCapabilities,
	negotiatePosthorseComposition,
} from "../../src/peer-contract.ts";

await test("the v1 protocol rejects unknown hosts, versions, and malformed capability claims", () => {
	assert.equal(POSTHORSE_PEER_PROTOCOL, "posthorse-peer@1");
	assert.equal(POSTHORSE_CAPABILITIES_REQUEST, "pi-posthorse:capabilities:request");
	assert.equal(POSTHORSE_CAPABILITIES_REPLY, "pi-posthorse:capabilities:reply");
	const base = createDefaultPeerCapabilities("coding-agent");
	const sparseToolNames = ["search", "read"];
	sparseToolNames.length = 3;
	for (const value of [
		null,
		{},
		{ ...base, protocol: "posthorse-peer@2" },
		{ ...base, hostKind: "unknown" },
		{ ...base, history: { owner: "host", toolNames: [1] } },
		{ ...base, history: { owner: "host", toolNames: sparseToolNames } },
		{ ...base, history: { owner: "host", toolNames: [] } },
		{ ...base, history: { owner: "host", toolNames: [""] } },
		{ ...base, history: { owner: "host", toolNames: [" \t"] } },
		{ ...base, history: { owner: "host", toolNames: [" read "] } },
		{ ...base, history: { owner: "host", toolNames: ["read\t"] } },
		{ ...base, history: { owner: "host", toolNames: ["read"], codeModeNamespace: " " } },
		{ ...base, history: { owner: "host", toolNames: ["read"], codeModeNamespace: " ns " } },
		{ ...base, compaction: { providerSummary: "maybe" } },
		{ ...base, handoff: { owner: "host", toolName: "reset" } },
		{ ...base, handoff: { owner: "host", toolName: "\t", mode: "direct" } },
		{ ...base, handoff: { owner: "host", toolName: " reset ", mode: "direct" } },
		{ ...base, notes: { owner: "unexpected" } },
		{ ...base, notes: { owner: "host", toolName: "" } },
		{ ...base, notes: { owner: "posthorse-docs", toolName: " notes " } },
		{ ...base, notes: { owner: "host", toolName: "docs\n" } },
		{ ...base, sectionKey: " " },
		{ ...base, sectionKey: " agent" },
		{ ...base, sectionKey: "bad\nkey" },
		{ ...base, notes: { owner: "posthorse-docs", toolName: "new_context" } },
		{ ...base, notes: { owner: "posthorse-docs", toolName: "get_context_remaining" } },
		{ ...base, notes: { owner: "posthorse-docs", toolName: "history" } },
		{ ...base, handoff: { owner: "host", toolName: "notes", mode: "direct" } },
		{ ...base, handoff: { owner: "host", toolName: "get_context_remaining", mode: "direct" } },
		{ ...base, history: { owner: "host", toolNames: ["notes"] } },
		{ ...base, history: { owner: "host", toolNames: ["read", "read"] } },
		{ ...base, contextBudget: { enabled: 1 } },
		{ ...base, contextBudget: { contextWindow: 0 } },
		{ ...base, contextBudget: { contextWindow: -100 } },
		{ ...base, contextBudget: { contextWindow: 100.5 } },
		{ ...base, contextBudget: { reserveTokens: -1 } },
		{ ...base, contextBudget: { reserveTokens: 1.5 } },
		{ ...base, contextBudget: { keepRecentTokens: -1 } },
		{ ...base, contextBudget: { keepRecentTokens: 1.5 } },
	]) {
		assert.throws(() => assertSupportedPeerProtocol(value), /Posthorse peer/u);
		assert.throws(
			() => Reflect.apply(negotiatePosthorseComposition, undefined, [value]),
			/Posthorse peer/u,
		);
	}
	assert.doesNotThrow(() =>
		assertSupportedPeerProtocol({
			...base,
			contextBudget: { contextWindow: 100, reserveTokens: 0, keepRecentTokens: 0 },
		}),
	);
	assert.doesNotThrow(() =>
		assertSupportedPeerProtocol({
			...base,
			handoff: { owner: "host", toolName: "new_context", mode: "direct" },
		}),
	);
	assert.doesNotThrow(() =>
		assertSupportedPeerProtocol({
			...base,
			notes: { owner: "host", toolName: "docs" },
			handoff: { owner: "host", toolName: "notes", mode: "direct" },
		}),
	);
});

await test("coding-agent owns the four tools; only it may persist a provider block", () => {
	const base = createDefaultPeerCapabilities("coding-agent");
	assert.deepEqual(negotiatePosthorseComposition(base), {
		hostKind: "coding-agent",
		providerSummaryEnabled: true,
		compactionMode: "automatic",
		registerNotesTool: true,
		notesToolName: "notes",
		registerHistoryTool: true,
		historyToolName: "history",
		historyDelegateTools: [],
		registerResetTool: true,
		resetToolName: "new_context",
		resetDelegateTool: undefined,
		registerContextRemainingTool: true,
		sectionKey: "posthorse",
		directTools: false,
	});
	assert.equal(
		negotiatePosthorseComposition({ ...base, compaction: { providerSummary: "unsupported" } })
			.providerSummaryEnabled,
		false,
	);
	assert.equal(
		negotiatePosthorseComposition({
			...base,
			compaction: { mode: "off", providerSummary: "persist-block" },
		}).providerSummaryEnabled,
		false,
	);
	for (const hostKind of ["durable", "roam", "coding-agent-tool-host"] as const) {
		const peer = createDefaultPeerCapabilities(hostKind);
		assert.equal(peer.compaction?.providerSummary, "unsupported");
		assert.equal(
			negotiatePosthorseComposition({
				...peer,
				compaction: { providerSummary: "persist-block" },
			}).providerSummaryEnabled,
			false,
		);
	}
});

await test("Roam delegates context, Durable accepts host ownership, and tool hosts have no loop", () => {
	const roam = negotiatePosthorseComposition(createDefaultPeerCapabilities("roam"));
	assert.equal(roam.directTools, true);
	assert.equal(roam.registerHistoryTool, false);
	assert.deepEqual(roam.historyDelegateTools, [
		"pi__context__tools__search",
		"pi__context__tools__read",
	]);
	assert.equal(roam.registerResetTool, false);
	assert.equal(roam.resetDelegateTool, "handoff");
	const durable = createDefaultPeerCapabilities("durable");
	const negotiated = negotiatePosthorseComposition({
		...durable,
		notes: { owner: "host", toolName: "docs" },
		compaction: { mode: "all" },
		sectionKey: "agent",
	});
	assert.equal(negotiated.registerNotesTool, false);
	assert.equal(negotiated.notesToolName, "docs");
	assert.equal(negotiated.sectionKey, "agent");
	assert.equal(negotiated.compactionMode, "all");
	for (const peer of [
		createDefaultPeerCapabilities("coding-agent-tool-host"),
		{ ...createDefaultPeerCapabilities("coding-agent"), toolHostOnly: true },
		{ ...durable, toolHostOnly: true },
		{
			...createDefaultPeerCapabilities("coding-agent-tool-host"),
			handoff: { owner: "host" as const, toolName: "reset", mode: "direct" as const },
		},
		{
			...createDefaultPeerCapabilities("coding-agent"),
			toolHostOnly: true,
			handoff: { owner: "host" as const, toolName: "reset", mode: "direct" as const },
		},
	]) {
		const result = negotiatePosthorseComposition(peer);
		assert.equal(result.providerSummaryEnabled, false);
		assert.equal(result.compactionMode, "off");
		assert.equal(result.registerContextRemainingTool, false);
		assert.equal(result.registerResetTool, false);
		assert.equal(result.resetDelegateTool, undefined);
		assert.equal(result.registerNotesTool, true);
		assert.equal(result.registerHistoryTool, true);
	}
});

await test("negotiated history delegates are independent of the peer input", () => {
	const toolNames = ["search", "read"];
	const negotiated = negotiatePosthorseComposition({
		...createDefaultPeerCapabilities("coding-agent"),
		history: { owner: "host", toolNames },
	});
	toolNames.splice(0, 2, "replacement");
	assert.deepEqual(negotiated.historyDelegateTools, ["search", "read"]);
});

await test("portable paths exclude private scopes, metadata, and non-relative spellings", () => {
	assert.equal(DEFAULT_SEARCH_LIMIT, 20);
	assert.equal(MAX_SEARCH_LIMIT, 100);
	for (const path of [
		"",
		"   ",
		"a\0",
		"x\n",
		"x\u007f",
		"\\a",
		"a\\b",
		"/a",
		"C:foo",
		"z:/a",
		".",
		"a/.",
		"../a",
		"a//b",
		"a/",
		".forks/a",
		"a/.FORKS/b",
		"a/.posthorse-secret",
		"a/.POSTHORSE-secret",
		"a/\ud800.md",
		"a/\udc00.md",
		"\u202eexe.md",
		"a\u200eb.md",
		"a\u200fb.md",
		"a\u061cb.md",
		"a\u2066b.md",
		"foo\u200bbar.md",
		"a/b\u2028",
		"a/b\u2029",
		"\ufeffplan.md",
		"a\ufff9b.md",
		"a\ufffab.md",
		"a\ufffbb.md",
	]) {
		assert.equal(validateRelativeNotePath(path).ok, false, JSON.stringify(path));
	}
	for (const path of ["active/plan ①.md", "active/🚀.md", "K:note", "ſ:note"]) {
		assert.deepEqual(validateRelativeNotePath(path), { ok: true, path });
	}
});

await test("only a complete Durable summary envelope is removed", () => {
	const body = " text\n</summary>\n";
	const text = `${DURABLE_SUMMARY_PREFIX}${body}${DURABLE_SUMMARY_SUFFIX}`;
	assert.deepEqual(stripDurableSummaryEnvelope(text), { wrapped: true, body });
	assert.deepEqual(
		stripDurableSummaryEnvelope(`${DURABLE_SUMMARY_PREFIX}${DURABLE_SUMMARY_SUFFIX}`),
		{ wrapped: true, body: "" },
	);
	for (const raw of [
		body,
		`${DURABLE_SUMMARY_PREFIX}partial`,
		`${DURABLE_SUMMARY_PREFIX}</summary>`,
		`${text} trailing`,
	]) {
		assert.deepEqual(stripDurableSummaryEnvelope(raw), { wrapped: false, body: raw });
	}
});

await test("provider-summary settings recognize only the four host modes", () => {
	assert.deepEqual(PROVIDER_SUMMARY_MODES, ["off", "auto", "prefix", "window"]);
	for (const value of PROVIDER_SUMMARY_MODES) {
		assert.equal(isProviderSummaryMode(value), true);
	}
	for (const value of ["on", "Auto", "", null, undefined, true, 1]) {
		assert.equal(isProviderSummaryMode(value), false);
	}
});
