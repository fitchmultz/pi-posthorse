import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Principal } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Host, Language, MessageData, SessionId, TableItem } from "@earendil-works/pi-roam/v1";
import type {
	EntryRenderers as EntryRenderersRegistry,
	SessionPart,
	ToolCall,
	ToolCardEntry,
} from "@earendil-works/pi-roam/v1/web/transcript";
import type { ReactNode } from "react";
import type { Commands as CommandsRegistry } from "../../node_modules/@earendil-works/pi-roam/dist/src/api/v1/web/commands.js";
import type { ThingPage } from "../../node_modules/@earendil-works/pi-roam/dist/src/things/thing-page.js";
import { type Roam, stagePluginCopy } from "./roam-compat-helpers.ts";

type RoamWebFixture = {
	ctx: typeof BACKGROUND_CONTEXT;
	host: Host;
	session: SessionId;
	cards: ReadonlyMap<string, TableItem<ToolCardEntry>>;
	pane: SessionPart | undefined;
	thingPages: ReadonlyMap<string, TableItem<ThingPage>>;
	Commands: typeof CommandsRegistry;
	EntryRenderers: typeof EntryRenderersRegistry;
	language: Language;
	german: Language;
	activeLanguage: ReturnType<Roam["api"]["hostLanguage"]>;
	render: (message: MessageData | string | undefined) => string | undefined;
	markup: (node: ReactNode) => string;
	call: (name: string, output: string, args?: Record<string, string | number>) => ToolCall;
};

async function buildRoamWeb(roam: Roam, dir: string) {
	const { buildFacet, discoverPlugins, evaluateFacet, HostExports } =
		await import("@earendil-works/chord/plugins");
	// Use the installed app's actual build configuration, not a test-owned allowlist.
	// Only this host test reads it. The plugin imports public v1 entry points exclusively.
	const { KINDS } = await import("../../node_modules/@earendil-works/pi-roam/dist/src/app.js");
	const { PLUGIN_API, PLUGIN_HOSTS } =
		await import("../../node_modules/@earendil-works/pi-roam/dist/src/install.js");
	const ctx = BACKGROUND_CONTEXT;
	const { plugins, problems } = await discoverPlugins([dir], { kinds: Object.keys(KINDS) }, ctx);
	assert.deepEqual(problems, []);
	const [plugin] = plugins;
	assert.ok(plugin);
	const hostPackages = {
		"@earendil-works/pi-roam/v1": roam.api,
		"@earendil-works/pi-roam/v1/web": await import("@earendil-works/pi-roam/v1/web"),
		"@earendil-works/pi-roam/v1/harness": await import("@earendil-works/pi-roam/v1/harness"),
		"@earendil-works/elanor-react": await import("@earendil-works/elanor-react"),
		"@earendil-works/elanor-markdown/react":
			await import("@earendil-works/elanor-markdown/react"),
		react: await import("react"),
		"react/jsx-runtime": await import("react/jsx-runtime"),
	};
	const options = {
		plugins,
		hostExports: new HostExports(PLUGIN_HOSTS),
		api: PLUGIN_API,
	};
	const worker = await buildFacet(plugin, "worker", { ...options, ...KINDS.worker }, ctx);
	assert.equal(
		worker.kind,
		"script",
		worker.kind === "failed" ? worker.errors.join("\n") : undefined,
	);
	const web = await buildFacet(plugin, "web", { ...options, ...KINDS.web }, ctx);
	assert.equal(web.kind, "script", web.kind === "failed" ? web.errors.join("\n") : undefined);
	assert.ok(web.css !== undefined && web.css.text.trim().length > 0, "expected web CSS");
	return evaluateFacet(web, { hostPackages, plugin });
}
export async function openRoamWeb(roam: Roam, t: TestContext): Promise<RoamWebFixture> {
	const { api } = roam;
	const { defineFacet } = await import("@earendil-works/chord");
	const { Commands, composeCommands } =
		await import("../../node_modules/@earendil-works/pi-roam/dist/src/api/v1/web/commands.js");
	const { EntryRenderers, ToolCards, SessionParts } =
		await import("@earendil-works/pi-roam/v1/web/transcript");
	const { ThingPages } =
		await import("../../node_modules/@earendil-works/pi-roam/dist/src/things/thing-page.js");
	const { HostProvider } = await import("@earendil-works/chord/react");
	const { createElement } = await import("react");
	const { renderToStaticMarkup } = await import("react-dom/server");
	const ctx = BACKGROUND_CONTEXT;
	const dir = await mkdtemp(join(tmpdir(), "posthorse-roam-web-"));
	const errors: unknown[] = [];
	const session = roam.testing.ids.session("12345678-1234-4234-8234-123456789012");
	const principal: Principal = { kind: "worker", session };
	const host = api.createHost({
		address: api.Session({ session }),
		principal,
		onError: (error) => errors.push(error),
	});
	const cleanup = new AsyncDisposableStack();
	cleanup.defer(() => rm(dir, { recursive: true, force: true }));
	cleanup.defer(() => host.close(ctx));
	t.after(async () => {
		await cleanup.disposeAsync();
		assert.deepEqual(errors, []);
	});
	await stagePluginCopy(join(dir, "posthorse"));
	const report = await host.load(
		[
			{ name: "translations", facet: api.translationsFacet() },
			{
				name: "pi.things",
				facet: defineFacet((registry) => {
					registry.serve(Commands, {
						compose: (table, context) =>
							composeCommands(table, (conflict) => context.report(conflict)),
					});
					registry.serve(ThingPages, {
						compose: (table, context) =>
							api.collectedByKey(
								table,
								(page) => page.kind,
								(conflict) => context.report(conflict),
							),
					});
				}),
			},
			{
				name: "pi.transcript",
				facet: defineFacet((registry) => {
					registry.serve(EntryRenderers, {
						compose: (table, context) =>
							api.collectedByKey(
								table,
								(entry) => entry.kind,
								(conflict) => context.report(conflict),
							),
					});
					registry.serve(ToolCards, {
						compose: (table, context) =>
							api.collectedByKey<ToolCardEntry>(
								table,
								(entry) => entry.tool,
								(conflict) => context.report(conflict),
							),
					});
					registry.serve(SessionParts, {
						compose: (table) => table.flatMap((item) => item.value),
					});
				}),
			},
			{ name: "posthorse", facet: await buildRoamWeb(roam, dir) },
		],
		ctx,
	);
	assert.deepEqual(report.failed, []);
	const cards = (await host.registry(ToolCards, ctx)).value;
	const [pane] = (await host.registry(SessionParts, ctx)).value;
	const thingPages = (await host.registry(ThingPages, ctx)).value;
	const translations = (await host.registry(api.Translations, ctx)).value;
	const language = api.createLanguage("en", translations, (error) => errors.push(error));
	const german = api.createLanguage("de", translations, (error) => errors.push(error));
	const activeLanguage = api.hostLanguage(host);
	function render(message: MessageData | string | undefined) {
		return message === undefined || typeof message === "string"
			? message
			: api.renderMessage(message, activeLanguage.read() ?? language);
	}
	function markup(node: ReactNode) {
		return renderToStaticMarkup(createElement(HostProvider, { host, children: node }));
	}
	function call(
		name: string,
		output: string,
		args: Record<string, string | number> = {},
	): ToolCall {
		return {
			session,
			name,
			args: { kind: "object", value: args },
			status: "done",
			toolCall: "test",
			output,
			images: [],
			diagnostics: [],
		};
	}
	return {
		ctx,
		host,
		session,
		cards,
		pane,
		thingPages,
		Commands,
		EntryRenderers,
		language,
		german,
		activeLanguage,
		render,
		markup,
		call,
	};
}
