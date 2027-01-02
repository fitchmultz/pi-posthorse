import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempDisposableSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionFactory,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage,
	fauxProvider,
	InMemoryCredentialStore,
	type AssistantMessage,
	type FauxContentBlock,
	type FauxModelDefinition,
	type FauxResponseFactory,
	type ImageContent,
	type Model,
	type Provider,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createPosthorse } from "../index.ts";
import { isRecord, REMINDER_TYPE } from "../src/core-contracts.ts";
import { textOf as plainTextOf } from "../src/ui/text.ts";
import { retainFile, retainSession } from "./fixture-files.ts";
import {
	fixtureTempRoot,
	ISOLATED_LOADER_FLAGS,
	record,
	requireValue,
	setFixtureEnv,
} from "./harness.ts";

export type TranscriptMessages = TranscriptContext["messages"];

export const FIXTURE_PNG: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=",
};

/** Transcript assertions read text blocks without treating tool calls or images as text. */
export function textOf(message: unknown): string {
	return plainTextOf(isRecord(message) ? message["content"] : message);
}

// Probe the loaded host: official Pi leaves origin metadata out of provider text.
const originProbe = {
	role: "user" as const,
	origin: { kind: "extension" as const },
	content: "Origin projection probe",
	timestamp: 0,
};
const projectsOrigin = requireForkCapability(
	undefined,
	textOf(normalizeContext({ messages: [originProbe] }).messages[0]) ===
		`[extension] ${originProbe.content} [/extension]`,
	"MessageOrigin projection in normalizeContext",
);

export function extensionProviderText(text: string, name?: string): string {
	const label = name === undefined ? "extension" : `extension:${name}`;
	return projectsOrigin ? `[${label}] ${text} [/extension]` : text;
}

export function messageEntry(
	entry: SessionEntry | undefined,
): Extract<SessionEntry, { type: "message" }> {
	assert.ok(entry?.type === "message", "Expected a persisted message entry");
	return entry;
}

export function posthorseBoundaries(
	manager: Pick<SessionManager, "getBranch">,
): Extract<SessionEntry, { type: "compaction" }>[] {
	return manager
		.getBranch()
		.filter((entry) => entry.type === "compaction")
		.filter((entry) => isRecord(entry.details) && entry.details["posthorse"] === 1);
}

export function reminderEntries(
	manager: Pick<SessionManager, "getBranch">,
): Extract<SessionEntry, { type: "custom_message" }>[] {
	return manager
		.getBranch()
		.filter(
			(entry): entry is Extract<SessionEntry, { type: "custom_message" }> =>
				entry.type === "custom_message" && entry.customType === REMINDER_TYPE,
		);
}

export function toolTurn(...calls: FauxContentBlock[]): AssistantMessage {
	return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

export function toolResults(
	manager: Pick<SessionManager, "getBranch">,
	match?: string | { readonly toolCallId: string },
): ToolResultMessage[] {
	return manager.getBranch().flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "toolResult") {
			return [];
		}
		if (typeof match === "string" && entry.message.toolName !== match) {
			return [];
		}
		if (typeof match === "object" && entry.message.toolCallId !== match.toolCallId) {
			return [];
		}
		return [entry.message];
	});
}

export function lastToolResult(
	manager: Pick<SessionManager, "getBranch">,
	match: string | { readonly toolCallId: string },
): ToolResultMessage {
	const found = toolResults(manager, match).at(-1);
	assert.ok(
		found !== undefined,
		`Missing ${typeof match === "string" ? match : match.toolCallId} result`,
	);
	return found;
}

interface DumpOptions {
	readonly terminate?: boolean;
	readonly size?: number | readonly [number, ...number[]];
	readonly image?: ImageContent;
}

export function registerDump(pi: ExtensionAPI, options: DumpOptions = {}): void {
	const { terminate = false, size = 600_000, image } = options;
	let dumps = 0;
	pi.registerTool({
		name: "dump",
		label: "Dump",
		description: "Oversized local output",
		parameters: { type: "object", properties: {} },
		async execute() {
			const chars =
				typeof size === "number"
					? size
					: (size[Math.min(dumps++, size.length - 1)] ?? size[0]);
			return {
				content: [
					{ type: "text", text: `DUMP_HEAD ${"x".repeat(chars)} DUMP_TAIL` },
					...(image === undefined ? [] : [image]),
				],
				details: {},
				terminate,
			};
		},
	});
}

export interface HostFixtureOptions {
	readonly cwd?: string;
	readonly posthorse?: boolean;
	readonly fileTools?: boolean;
	readonly fileExtension?: boolean;
	readonly manager?: (cwd: string, directory: string) => SessionManager;
	readonly models?: FauxModelDefinition[];
	readonly tokenSize?: NonNullable<Parameters<typeof fauxProvider>[0]>["tokenSize"];
	readonly contextWindow?: number;
	readonly providerAuth?: Provider["auth"];
	readonly enabled?: boolean;
	readonly reserveTokens?: number;
	readonly keepRecentTokens?: number;
	readonly settingsFile?: string;
	readonly systemPrompt?: string | undefined;
	readonly extension?: ExtensionFactory;
	readonly afterExtension?: ExtensionFactory;
	readonly getPolicy?: Parameters<typeof createPosthorse>[0];
	readonly expectedErrors?: ReturnType<DefaultResourceLoader["getExtensions"]>["errors"];
	readonly seed?: ((manager: SessionManager, model: Model<string>) => void) | undefined;
}

export interface HostFixture {
	readonly cleanup: AsyncDisposableStack;
	readonly cwd: string;
	readonly agentDir: string;
	readonly session: AgentSession;
	readonly faux: ReturnType<typeof fauxProvider>;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	readonly modelRuntime: ModelRuntime;
	readonly resourceLoader: DefaultResourceLoader;
}

const agentDirRestorations = new WeakMap<TestContext, DisposableStack>();

/** Isolate one native test process, including children spawned by the SDK. */
export function isolateNativeEnvironment(): DisposableStack {
	using cleanup = new DisposableStack();
	const root = cleanup.use(mkdtempDisposableSync(join(fixtureTempRoot, "pph-")));
	const home = join(root.path, "home");
	const temp = join(root.path, "tmp");
	const agent = join(root.path, "agent");
	for (const directory of [home, temp, agent]) {
		mkdirSync(directory);
	}
	for (const key of ["HOME", "USERPROFILE"]) {
		setFixtureEnv(cleanup, key, home);
	}
	for (const key of ["TMPDIR", "TEMP", "TMP"]) {
		setFixtureEnv(cleanup, key, temp);
	}
	setFixtureEnv(cleanup, "PI_CODING_AGENT_DIR", agent);
	return cleanup.move();
}

export function isolateAgentDir(t: TestContext, agentDir: string): void {
	let stack = agentDirRestorations.get(t);
	if (stack === undefined) {
		const created = new DisposableStack();
		agentDirRestorations.set(t, created);
		t.after(() => created.dispose());
		stack = created;
	}
	setFixtureEnv(stack, "PI_CODING_AGENT_DIR", agentDir);
}

function createHostFaux(options: HostFixtureOptions): ReturnType<typeof fauxProvider> {
	const faux = fauxProvider({
		models: options.models ?? [
			{
				id: "official-posthorse",
				contextWindow: options.contextWindow ?? 100_000,
				maxTokens: 1000,
			},
		],
		...(options.tokenSize === undefined ? {} : { tokenSize: options.tokenSize }),
	});
	let lastTimestamp = 0;
	const setResponses = faux.setResponses;
	faux.setResponses = (steps) =>
		setResponses(
			steps.map((step): FauxResponseFactory => async (ctx, opts, state, model) => {
				const response = await (typeof step === "function"
					? step(ctx, opts, state, model)
					: step);
				// Keep each response strictly newer than prior transcript messages and responses.
				let floor = lastTimestamp;
				for (const message of ctx.messages) {
					if (message.timestamp > floor) {
						floor = message.timestamp;
					}
				}
				const timestamp = Math.max(Date.now(), floor + 1);
				lastTimestamp = timestamp;
				return { ...response, timestamp };
			}),
		);
	return faux;
}

async function createHostResourceLoader(
	cwd: string,
	agentDir: string,
	settingsManager: SettingsManager,
	faux: ReturnType<typeof fauxProvider>,
	options: HostFixtureOptions,
): Promise<DefaultResourceLoader> {
	const { systemPrompt } = options;
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		...ISOLATED_LOADER_FLAGS,
		...(systemPrompt !== undefined && systemPrompt !== ""
			? { systemPromptOverride: () => systemPrompt }
			: {}),
		additionalExtensionPaths:
			options.fileExtension === true
				? [fileURLToPath(new URL("../index.ts", import.meta.url))]
				: [],
		extensionFactories: [
			(pi) => {
				pi.registerProvider(
					options.providerAuth === undefined
						? faux.provider
						: { ...faux.provider, auth: options.providerAuth },
				);
				return options.extension?.(pi);
			},
			...(options.fileExtension === true || options.posthorse === false
				? []
				: [createPosthorse(options.getPolicy)]),
			...(options.afterExtension ? [options.afterExtension] : []),
		],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, options.expectedErrors ?? []);
	return resourceLoader;
}

function hasRuntimeDisposal(runtime: object): runtime is { readonly dispose: () => Promise<void> } {
	return typeof Reflect.get(runtime, "dispose") === "function";
}

export async function disposeModelRuntime(runtime: object): Promise<void> {
	if (hasRuntimeDisposal(runtime)) {
		await runtime.dispose();
	}
}

function createHostSettingsManager(
	cwd: string,
	agentDir: string,
	options: HostFixtureOptions,
): SettingsManager {
	if (options.settingsFile !== undefined) {
		writeFileSync(join(agentDir, "settings.json"), options.settingsFile);
		return SettingsManager.create(cwd, agentDir);
	}
	return SettingsManager.inMemory({
		compaction: {
			enabled: options.enabled ?? true,
			reserveTokens: options.reserveTokens ?? 16_384,
			...(options.keepRecentTokens === undefined
				? {}
				: { keepRecentTokens: options.keepRecentTokens }),
		},
		retry: { enabled: false },
	});
}

function applyDiskSettingsOverrides(
	settingsManager: SettingsManager,
	options: HostFixtureOptions,
): void {
	if (options.settingsFile === undefined) {
		return;
	}
	const compactionOverrides = {
		...(options.enabled === undefined ? {} : { enabled: options.enabled }),
		...(options.reserveTokens === undefined ? {} : { reserveTokens: options.reserveTokens }),
		...(options.keepRecentTokens === undefined
			? {}
			: { keepRecentTokens: options.keepRecentTokens }),
	};
	settingsManager.applyOverrides({
		retry: { enabled: false },
		...(Object.keys(compactionOverrides).length === 0
			? {}
			: { compaction: compactionOverrides }),
	});
}

export async function hostFixture(
	t: TestContext,
	options: HostFixtureOptions = {},
): Promise<HostFixture> {
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const directory = cleanup.use(mkdtempDisposableSync(join(tmpdir(), "posthorse-host-")));
	const temp = realpathSync(directory.path);
	t.diagnostic(`isolated fixture: ${temp}`);
	const cwd = options.cwd ?? join(temp, "project");
	const agentDir = join(temp, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir);
	if (options.fileExtension === true) {
		isolateAgentDir(t, agentDir);
	}
	const faux = createHostFaux(options);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
	});
	// Pi only disposes runtimes it creates. This fixture supplies its own.
	cleanup.defer(() => disposeModelRuntime(modelRuntime));
	const settingsManager = createHostSettingsManager(cwd, agentDir, options);
	const resourceLoader = await createHostResourceLoader(
		cwd,
		agentDir,
		settingsManager,
		faux,
		options,
	);
	// DefaultResourceLoader.reload() reloads SettingsManager from disk, so apply runtime overrides after it.
	applyDiskSettingsOverrides(settingsManager, options);
	const sessionsDir = join(temp, "sessions");
	const sessionManager =
		options.manager?.(cwd, sessionsDir) ?? SessionManager.create(cwd, sessionsDir);
	options.seed?.(sessionManager, faux.getModel());
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		model: faux.getModel(),
		resourceLoader,
		settingsManager,
		sessionManager,
		noTools: "builtin",
		...(options.fileTools === true ? { tools: ["+read", "+write", "+edit"] } : {}),
	});
	cleanup.defer(() => retainSession(temp, sessionManager, "final"));
	cleanup.defer(() => session.dispose());
	await session.bindExtensions({
		onError(error) {
			throw new Error(error.error);
		},
	});
	return {
		cleanup,
		cwd,
		agentDir,
		session,
		faux,
		sessionManager,
		settingsManager,
		modelRuntime,
		resourceLoader,
	};
}

export async function forkFixture(
	t: TestContext,
	parent: { readonly cwd: string; readonly sessionManager: SessionManager },
	options: HostFixtureOptions & {
		readonly branch?: string | undefined;
		readonly sourceFile?: string | undefined;
	} = {},
): Promise<HostFixture> {
	const { branch, sourceFile, ...rest } = options;
	const file = sourceFile ?? requireValue(parent.sessionManager.getSessionFile());
	return hostFixture(t, {
		cwd: parent.cwd,
		...rest,
		manager: (cwd, directory) => {
			const manager = SessionManager.forkFrom(file, cwd, directory);
			if (branch !== undefined) {
				manager.branch(branch);
			}
			return manager;
		},
	});
}

export async function resumeFixture(
	t: TestContext,
	source: { readonly cwd: string; readonly sessionManager: SessionManager },
	options: HostFixtureOptions = {},
): Promise<HostFixture> {
	const file = requireValue(source.sessionManager.getSessionFile());
	return hostFixture(t, {
		cwd: source.cwd,
		...options,
		manager: (_cwd, directory) => SessionManager.open(file, directory),
	});
}

export function reopenedMessages(
	manager: SessionManager,
): ReturnType<SessionManager["buildSessionContext"]>["messages"] {
	return SessionManager.open(requireValue(manager.getSessionFile())).buildSessionContext()
		.messages;
}

export function requireForkCapability(
	t: TestContext | undefined,
	supported: boolean,
	feature: string,
): boolean {
	if (supported) {
		return true;
	}
	assert.notEqual(
		process.env["PI_COMPAT_HOST"],
		"fork",
		`The maintained fork must expose ${feature}.`,
	);
	t?.skip(`This host does not expose ${feature}; fork qualification owns this case.`);
	return false;
}

export function enableBackgroundCodemode(t: TestContext, h: HostFixture): boolean {
	h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "codemode"]);
	const codemode = requireValue(h.session.getAllTools().find((tool) => tool.name === "codemode"));
	return requireForkCapability(
		t,
		codemode.description.includes('"background": true'),
		"background codemode",
	);
}

export function rewriteSessionJsonl(
	root: string,
	file: string,
	transform: (entry: Record<string, unknown>) => Record<string, unknown>,
): void {
	const rewritten = readFileSync(file, "utf8")
		.split("\n")
		.map((line) => (line === "" ? "" : JSON.stringify(transform(record(JSON.parse(line))))))
		.join("\n");
	retainFile(root, file, "before-rewrite");
	writeFileSync(file, rewritten);
}
