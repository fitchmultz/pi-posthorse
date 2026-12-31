import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	hostFixture,
	isolateNativeEnvironment,
	lastToolResult,
	posthorseBoundaries,
	type HostFixture,
	type HostFixtureOptions,
} from "../host-helpers.ts";
import { isCallable, record } from "../harness.ts";
import { RECOVERY_EVIDENCE_EVENT } from "../../src/host.ts";

const environment = isolateNativeEnvironment();
process.prependOnceListener("exit", () => environment.dispose());

export function overflow(): AssistantMessage {
	return fauxAssistantMessage("", {
		stopReason: "error",
		errorMessage: "prompt is too long: 300000 tokens > 100000 maximum",
	});
}

export function boundaries(h: HostFixture): ReturnType<typeof posthorseBoundaries> {
	return posthorseBoundaries(h.sessionManager);
}

export function toolResult(h: HostFixture, name: string): ReturnType<typeof lastToolResult> {
	return lastToolResult(h.sessionManager, name);
}

export function fixture(t: TestContext, options: HostFixtureOptions = {}): Promise<HostFixture> {
	return hostFixture(t, { systemPrompt: "OFFICIAL_SYSTEM_POLICY", ...options });
}

export function evidenceListener(): {
	readonly requests: Record<string, unknown>[];
	readonly extension: ExtensionFactory;
} {
	const requests: Record<string, unknown>[] = [];
	const extension: ExtensionFactory = (pi) => {
		pi.events.on(RECOVERY_EVIDENCE_EVENT, (data) => {
			const request = record(data);
			requests.push(request);
			const { addSection } = request;
			assert.ok(isCallable(addSection));
			addSection("Local observation");
			queueMicrotask(() => addSection("Too late"));
		});
		pi.events.on(RECOVERY_EVIDENCE_EVENT, (data) => {
			const { addSection } = record(data);
			assert.ok(isCallable(addSection));
			addSection("Second observation");
		});
	};
	return { requests, extension };
}

export function seedResettableTail(manager: SessionManager): void {
	manager.appendMessage({ role: "user", content: "Earlier user input.", timestamp: 1 });
	manager.appendMessage(fauxAssistantMessage("Earlier reply."));
	manager.appendMessage({ role: "user", content: "Most recent user input.", timestamp: 2 });
}

export function afterNextRun(): {
	readonly extension: ExtensionFactory;
	readonly settled: Promise<void>;
} {
	const { promise, resolve } = Promise.withResolvers<undefined>();
	return {
		extension: (pi) => {
			pi.on("agent_settled", () => {
				resolve(undefined);
			});
		},
		settled: promise,
	};
}
