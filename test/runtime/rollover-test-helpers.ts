import { mkdtempDisposableSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, type UserMessage } from "@earendil-works/pi-ai";
import {
	createEventBus,
	SessionManager,
	type SessionBeforeCompactEvent,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { createPosthorse } from "../../index.ts";
import { fixturePolicy, fixtureTempRoot, loadFixture, requireValue } from "../harness.ts";

export const policy = Object.freeze({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 });
export const system = Object.freeze({
	role: "system",
	content: "prompt",
	sections: Object.freeze({}),
	timestamp: 0,
});
export const user = (timestamp: number): UserMessage => ({
	role: "user",
	content: `request ${timestamp}`,
	timestamp,
});
export const assistant = (timestamp: number): ReturnType<typeof fauxAssistantMessage> => ({
	...fauxAssistantMessage(`reply ${timestamp}`),
	timestamp,
});

async function createFixture(t: TestContext) {
	const dir = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-rollover-"));
	t.after(() => dir.remove());
	const events = createEventBus();
	const { extension, runtime } = await loadFixture((pi) =>
		createPosthorse(fixturePolicy)({ ...pi, events }),
	);
	const manager = SessionManager.inMemory(dir.path);
	const notices: { message: string; level: string | undefined }[] = [];
	const sent: unknown[] = [];
	const context = {
		cwd: dir.path,
		hasUI: true,
		sessionManager: manager,
		model: { ...fauxProvider().getModel(), contextWindow: 100_000 },
		getCompactionSettings: () => policy,
		getSystemPrompt: () => system.content,
		hasPendingMessages: () => false,
		ui: { notify: (message: string, level?: string) => notices.push({ message, level }) },
		getContextUsage: () => ({ contextWindow: 100_000, tokens: 85_000, percent: 85 }),
	};
	runtime.getActiveTools = () => [];
	runtime.getAllTools = () => [];
	runtime.sendMessage = (message) => sent.push(message);
	runtime.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
	return {
		events,
		extension,
		runtime,
		manager,
		context,
		notices,
		sent,
		prepare: requireValue(extension.handlers.get("session_before_compact")?.[0]),
		turn: requireValue(extension.handlers.get("turn_end")?.[0]),
		contextHooks: requireValue(extension.handlers.get("context_with_system")),
	};
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;
export const rolloverFixture: (t: TestContext) => Promise<Fixture> = createFixture;

type Turn = Pick<TurnEndEvent, "outcome" | "toolResults" | "entries" | "continue"> & {
	message: ReturnType<typeof assistant>;
	context: Pick<TurnEndEvent["context"], "contextEntries" | "pendingMessages">;
};

export function boundary(f: Fixture): Turn {
	return {
		outcome: "completed",
		message: assistant(9),
		toolResults: [],
		entries: [],
		continue: true,
		context: {
			contextEntries: f.manager.buildSessionProjection().entries,
			pendingMessages: [],
		},
	};
}

export function prepareEvent(f: Fixture): Pick<
	SessionBeforeCompactEvent,
	"reason" | "signal" | "branchEntries"
> & {
	preparation: Pick<SessionBeforeCompactEvent["preparation"], "settings" | "tokensBefore">;
} {
	return {
		reason: "threshold",
		signal: new AbortController().signal,
		branchEntries: f.manager.getBranch(),
		preparation: { settings: policy, tokensBefore: 85_000 },
	};
}
