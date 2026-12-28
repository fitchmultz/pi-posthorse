import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_SEARCH_LIMIT,
	DURABLE_SUMMARY_PREFIX,
	DURABLE_SUMMARY_SUFFIX,
	MAX_SEARCH_LIMIT,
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
	for (const value of [
		null,
		{},
		{ ...base, protocol: "posthorse-peer@2" },
		{ ...base, hostKind: "unknown" },
		{ ...base, history: { owner: "host", toolNames: [1] } },
		{ ...base, compaction: { providerSummary: "maybe" } },
		{ ...base, handoff: { owner: "host", toolName: "reset" } },
		{ ...base, notes: { owner: "unexpected" } },
		{ ...base, contextBudget: { enabled: 1 } },
	]) {
		assert.throws(() => assertSupportedPeerProtocol(value), /Posthorse peer/u);
		assert.throws(
			() => Reflect.apply(negotiatePosthorseComposition, undefined, [value]),
			/Posthorse peer/u,
		);
	}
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
	]) {
		const result = negotiatePosthorseComposition(peer);
		assert.equal(result.providerSummaryEnabled, false);
		assert.equal(result.compactionMode, "off");
		assert.equal(result.registerContextRemainingTool, false);
		assert.equal(result.registerResetTool, false);
		assert.equal(result.registerNotesTool, true);
		assert.equal(result.registerHistoryTool, true);
	}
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
		"a/.posthorse-secret",
	]) {
		assert.equal(validateRelativeNotePath(path).ok, false, JSON.stringify(path));
	}
	for (const path of ["active/plan ①.md", "K:note", "ſ:note"]) {
		assert.deepEqual(validateRelativeNotePath(path), { ok: true, path });
	}
});

await test("only a complete Durable summary envelope is removed", () => {
	const body = " text\n</summary>\n";
	const text = `${DURABLE_SUMMARY_PREFIX}${body}${DURABLE_SUMMARY_SUFFIX}`;
	assert.deepEqual(stripDurableSummaryEnvelope(text), { wrapped: true, body });
	for (const raw of [body, `${DURABLE_SUMMARY_PREFIX}partial`, `${text} trailing`]) {
		assert.deepEqual(stripDurableSummaryEnvelope(raw), { wrapped: false, body: raw });
	}
});
