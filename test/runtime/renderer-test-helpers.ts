import { strict as assert } from "node:assert";
import { tmpdir } from "node:os";
import {
	SessionManager,
	type ToolDefinition,
	initTheme,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
	ProcessTerminal,
	TuiMainScreen,
	stripTerminalSequences,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { createPosthorse } from "../../index.ts";
import {
	executeFixtureTool,
	fixturePolicy,
	loadFixture,
	record,
	requireValue,
} from "../harness.ts";

interface RendererFixture {
	readonly extension: Awaited<ReturnType<typeof loadFixture>>["extension"];
	readonly tools: ReadonlyMap<string, ToolDefinition>;
	readonly messages: Awaited<ReturnType<typeof loadFixture>>["extension"]["messageRenderers"];
}

export async function setupRenderers(): Promise<RendererFixture> {
	initTheme("dark");
	const loaded = await loadFixture(createPosthorse(fixturePolicy));
	const tools = new Map(
		[...loaded.extension.tools].map(([name, registration]) => [name, registration.definition]),
	);
	loaded.runtime.appendEntry = () => {};
	loaded.runtime.getActiveTools = () => [...tools.keys()];
	loaded.runtime.getAllTools = () =>
		[...loaded.extension.tools.values()].map(({ definition, sourceInfo }) => ({
			name: definition.name,
			parameters: definition.parameters,
			description: definition.description,
			exposure: "direct",
			sourceInfo,
		}));
	return { extension: loaded.extension, tools, messages: loaded.extension.messageRenderers };
}

class RenderOnlyTUI extends TuiMainScreen {
	constructor() {
		super(new ProcessTerminal());
	}
	override requestRender(): void {
		// Renders synchronously without starting a terminal event loop.
	}
}

export function createCard(
	fixture: RendererFixture,
	name: string,
	args: unknown = {},
): ToolExecutionComponent {
	return new ToolExecutionComponent(
		name,
		"tool-1",
		args,
		{},
		requireValue(fixture.tools.get(name)),
		new RenderOnlyTUI(),
		tmpdir(),
	);
}

export function renderedLines(component: Pick<Component, "render">, width = 80): string[] {
	const rendered = component.render(width);
	for (const line of rendered) {
		assert.ok(visibleWidth(line) <= width, `row exceeds ${width} columns`);
	}
	return rendered.map((line) => stripTerminalSequences(line).trimEnd());
}

export function renderedText(component: Pick<Component, "render">, width = 80): string {
	return renderedLines(component, width).join("\n");
}

export function textResult(
	value: string,
	details?: unknown,
	isError = false,
): { content: { type: "text"; text: string }[]; details: unknown; isError: boolean } {
	return { content: [{ type: "text", text: value }], details, isError };
}

export function clickAt(
	component: {
		readonly handleMouse: (
			event: Readonly<TuiMouseEvent>,
		) => { readonly handled?: boolean } | undefined;
	},
	width: number,
	y: number,
	button: "left" | "right" = "left",
): { readonly handled?: boolean } | undefined {
	return component.handleMouse({
		type: "click",
		button,
		x: 2,
		y,
		screenX: 2,
		screenY: y,
		width,
		height: 100,
		shift: false,
		alt: false,
		ctrl: false,
	});
}

interface ToolContext {
	cwd: string;
	model: { contextWindow: number };
	getCompactionSettings: () => { enabled: boolean; reserveTokens: number };
	getContextUsage: () => {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
	};
	getSystemPrompt: () => string;
	sessionManager: {
		getHeader: () => ReturnType<SessionManager["getHeader"]>;
		getSessionId: () => string;
		getLeafId: () => string | null;
		getEntry: (id: string) => unknown;
		getEntries: () => readonly unknown[];
		getSessionFile: () => string | undefined;
		buildSessionProjection: () => { entries: unknown[]; messages: unknown[] };
		getBranch: () => readonly unknown[];
		getSessionDir: () => string;
	};
}

export function createToolContext(cwd: string, branch: readonly unknown[] = []): ToolContext {
	const manager = SessionManager.inMemory(cwd);
	return {
		cwd,
		model: { contextWindow: 100_000 },
		getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
		getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
		getSystemPrompt: () => "test",
		sessionManager: {
			getHeader: () => manager.getHeader(),
			getSessionId: () => manager.getSessionId(),
			getLeafId: () => {
				const leaf = branch.at(-1);
				const id = leaf === undefined ? undefined : record(leaf)["id"];
				return typeof id === "string" ? id : null;
			},
			getEntry: (id: string) => branch.find((entry) => record(entry)["id"] === id),
			getEntries: () => branch,
			getSessionFile: (): string | undefined => undefined,
			buildSessionProjection: () => ({ entries: [], messages: [] }),
			getBranch: () => branch,
			getSessionDir: () => cwd,
		},
	};
}

export async function executeTool(
	fixture: RendererFixture,
	name: string,
	args: Readonly<Record<string, unknown>>,
	ctx: ToolContext,
): Promise<Awaited<ReturnType<typeof executeFixtureTool>>> {
	return executeFixtureTool(fixture.extension, name, args, ctx, { id: "tool-1" });
}
