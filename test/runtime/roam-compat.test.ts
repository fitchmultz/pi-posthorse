import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import type { Principal } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	AUTO_HANDOFF_PREFIX,
	EMPTY_HANDOFF,
	ESTIMATED_IMAGE_CHARS,
} from "../../src/core-contracts.ts";
import type { FileFallbackValue } from "../../roam/own.ts";
import type { ManualRolloverOpen } from "../../roam/worker.ts";
import { POSTHORSE_REMINDER_ENTRY_KIND } from "../../src/durable/reminder.ts";
import type { NoteBodyState, NotesIndexState } from "../../src/durable/types.ts";
import type { Conversation } from "@earendil-works/pi-durable";
import type { MessageData, Schema, Static } from "@earendil-works/pi-roam/v1";
import type {
	NestedCall,
	ToolCall,
	ToolCardEntry,
} from "@earendil-works/pi-roam/v1/web/transcript";
import type { TestHarness, TestServer } from "@earendil-works/pi-roam/v1/testing";
import type { ThingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { peerSkipReason, versionAtLeast } from "../pi-loader.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const PI_ROAM_BIN = join(REPO_ROOT, "node_modules/.bin/pi-roam");
const TEST_TIMEOUT_MS = 30_000;
const TEARDOWN_TIMEOUT_MS = 10_000;

function createBoundedContext(timeoutMs = TEST_TIMEOUT_MS): {
	readonly context: typeof BACKGROUND_CONTEXT;
	readonly dispose: () => void;
} {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error(`roam-compat timeout after ${timeoutMs}ms`)),
		timeoutMs,
	);
	timer.unref();
	return {
		context: withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
		dispose: () => {
			clearTimeout(timer);
			controller.abort();
		},
	};
}

async function teardownRoamTest(
	harness: TestHarness | undefined,
	server: TestServer | undefined,
	bounded: ReturnType<typeof createBoundedContext>,
	tempRoot: string,
): Promise<void> {
	let firstError: Error | undefined;
	const capture = (error: unknown): void => {
		if (firstError === undefined) {
			firstError = error instanceof Error ? error : new Error(String(error));
		}
	};
	const harnessTeardown = createBoundedContext(TEARDOWN_TIMEOUT_MS);
	try {
		try {
			await harness?.close(harnessTeardown.context);
		} catch (error) {
			capture(error);
		}
	} finally {
		harnessTeardown.dispose();
	}
	const serverTeardown = createBoundedContext(TEARDOWN_TIMEOUT_MS);
	try {
		try {
			await server?.close(serverTeardown.context);
		} catch (error) {
			capture(error);
		}
	} finally {
		serverTeardown.dispose();
	}
	bounded.dispose();
	try {
		await rm(tempRoot, { recursive: true, force: true });
	} catch (error) {
		capture(error);
	}
	if (firstError !== undefined) {
		throw firstError;
	}
}

/**
 * Copy `{ roam, src, package.json }` to a temp directory without `node_modules/`.
 * Works around `@earendil-works/chord@1.12.0` (`dist/node/plugins/build.js:761`), where
 * `#regionOf(path)` matches the plugin repo's own `node_modules/` before `#publishedIn(path)`.
 */
async function stagePluginCopy(targetDir: string): Promise<void> {
	await cp(join(REPO_ROOT, "roam"), join(targetDir, "roam"), { recursive: true });
	await cp(join(REPO_ROOT, "src"), join(targetDir, "src"), { recursive: true });
	await cp(join(REPO_ROOT, "package.json"), join(targetDir, "package.json"));
}

async function loadRoam() {
	// Roam ships built-in plugins as TypeScript; register its strip-types hook first.
	await import("@earendil-works/pi-roam/v1/testing/register");
	return {
		testing: await import("@earendil-works/pi-roam/v1/testing"),
		api: await import("@earendil-works/pi-roam/v1"),
		harness: await import("@earendil-works/pi-roam/v1/harness"),
		durable: await import("@earendil-works/pi-durable"),
		posthorse: await import("../../src/durable/index.ts"),
	};
}

type Roam = Awaited<ReturnType<typeof loadRoam>>;

async function test(
	name: string,
	run: (roam: Roam, t: TestContext) => Promise<void>,
): Promise<void> {
	await nodeTest(name, async (t) => {
		if (!versionAtLeast(process.versions.node, 26, 15, 1)) {
			t.skip(`pi-roam requires Node >= 26.15.1 (running ${process.versions.node}).`);
			return;
		}
		if (peerSkipReason !== undefined) {
			t.skip(peerSkipReason);
			return;
		}
		await run(await loadRoam(), t);
	});
}

function assertRoamValue<S extends Schema>(
	roam: Roam,
	schema: S,
	value: unknown,
): asserts value is Static<S> {
	const error = roam.api.checkValue(schema, value);
	assert.equal(error, undefined, error);
}

await test("pi-roam plugin check succeeds for repo root and clean checkout without dist/", async () => {
	const output = execFileSync(PI_ROAM_BIN, ["plugin", "check", REPO_ROOT], {
		encoding: "utf8",
		timeout: 30_000,
	});
	assert.equal(output.includes("error"), false, output);

	const cleanDir = await mkdtemp(join(tmpdir(), "posthorse-roam-check-nodist-"));
	try {
		await stagePluginCopy(cleanDir);
		const cleanOutput = execFileSync(PI_ROAM_BIN, ["plugin", "check", cleanDir], {
			encoding: "utf8",
			timeout: 30_000,
		});
		assert.equal(cleanOutput.includes("error"), false, cleanOutput);
	} finally {
		await rm(cleanDir, { recursive: true, force: true });
	}
});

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
	assert.ok(web.css);
	assert.match(web.css.text, /@container/u);
	assert.match(web.css.text, /--semantic-color-text-secondary/u);
	assert.match(
		web.css.text,
		/@media[^{]+\{[^{}]*\[data-posthorse-setting=["']?proactiveNewContext["']?\]/u,
	);
	return evaluateFacet(web, { hostPackages, plugin });
}

async function assertContextCommandsDeclared(
	roam: Roam,
	host: ReturnType<Roam["api"]["createHost"]>,
	language: ReturnType<Roam["api"]["createLanguage"]>,
	german: ReturnType<Roam["api"]["createLanguage"]>,
	ctx: typeof BACKGROUND_CONTEXT,
): Promise<void> {
	const { api } = roam;
	const { Commands } =
		await import("../../node_modules/@earendil-works/pi-roam/dist/src/api/v1/web/commands.js");
	const declaredCommands = (await host.registry(Commands, ctx)).value;
	const newContextCmd = declaredCommands.get("posthorse.new-context")?.value;
	const rolloverCmd = declaredCommands.get("posthorse.rollover")?.value;
	assert.ok(newContextCmd !== undefined && rolloverCmd !== undefined);
	assert.ok(newContextCmd.searchTerms !== undefined && rolloverCmd.searchTerms !== undefined);
	assert.equal(api.renderMessage(newContextCmd.title, language), "New context…");
	assert.equal(api.renderMessage(newContextCmd.title, german), "Neuer Kontext…");
	assert.deepEqual(
		newContextCmd.searchTerms.map((term) => api.renderMessage(term, language)),
		["/new-context", "Fresh context", "Reset context"],
	);
	assert.deepEqual(
		newContextCmd.searchTerms.map((term) => api.renderMessage(term, german)),
		["/new-context", "Frischer Kontext", "Kontext zurücksetzen"],
	);
	assert.equal(api.renderMessage(rolloverCmd.title, language), "Roll over context…");
	assert.equal(api.renderMessage(rolloverCmd.title, german), "Kontext wechseln…");
	assert.deepEqual(
		rolloverCmd.searchTerms.map((term) => api.renderMessage(term, language)),
		["/rollover", "Rollover"],
	);
	assert.deepEqual(
		rolloverCmd.searchTerms.map((term) => api.renderMessage(term, german)),
		["/rollover", "Rollover"],
	);
}

await test("Chord builds the worker and web facets, and renders registered transcript cards, Notes, and Settings", async (roam, t) => {
	const { api } = roam;
	const { defineFacet } = await import("@earendil-works/chord");
	const web = await import("@earendil-works/pi-roam/v1/web");
	const { Commands, composeCommands } =
		await import("../../node_modules/@earendil-works/pi-roam/dist/src/api/v1/web/commands.js");
	const { EntryRenderers, ToolCards, SessionParts, SessionSideProvider } =
		await import("@earendil-works/pi-roam/v1/web/transcript");
	const { ThingPages } =
		await import("../../node_modules/@earendil-works/pi-roam/dist/src/things/thing-page.js");
	const { heldStoreOf, paramsKey } =
		await import("../../node_modules/@earendil-works/pi-roam/dist/src/api/v1/web/held-store.js");
	const { PosthorseNotes } = await import("../../roam/contract.ts");
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	const { messages } = await import("../../roam/messages.ts");
	const { HostProvider } = await import("@earendil-works/chord/react");
	const { createElement } = await import("react");
	const { renderToStaticMarkup } = await import("react-dom/server");
	const ctx = BACKGROUND_CONTEXT;
	const dir = await mkdtemp(join(tmpdir(), "posthorse-roam-web-"));
	const errors: unknown[] = [];
	const sampleSession: unknown = "12345678-1234-4234-8234-123456789012";
	assertRoamValue(roam, api.SessionId, sampleSession);
	const session = sampleSession;
	const principal: Principal = { kind: "worker", session };
	const host = api.createHost({
		address: api.Session({ session }),
		principal,
		onError: (error) => errors.push(error),
	});
	try {
		await stagePluginCopy(join(dir, "posthorse"));
		const report = await host.load(
			[
				{ name: "translations", facet: api.translationsFacet() },
				{
					name: "pi.things",
					facet: defineFacet((registry, self) => {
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
						registry.serve(web.Components, {
							compose: (table) =>
								new Map(
									table
										.flatMap((item) =>
											item.value.map((entry) => ({
												plugin: item.plugin,
												value: entry,
											})),
										)
										.map((item) => [item.value.token.name, item]),
								),
						});
						self.contribute(web.Components, [
							web.componentOf(web.RowList, ({ children, data }) =>
								createElement("ul", data, children),
							),
							web.componentOf(web.RowHeading, ({ children }) =>
								createElement("h3", null, children),
							),
							web.componentOf(web.RowNote, ({ children, data }) =>
								createElement("p", data, children),
							),
							web.componentOf(web.ErrorLine, ({ text }) =>
								text === undefined
									? null
									: createElement("div", { role: "alert" }, text),
							),
							web.componentOf(
								web.PickRow,
								({ label, description, options, value, onPick, data }) =>
									createElement(
										"li",
										{
											...data,
											"data-editable":
												onPick === undefined ? "false" : "true",
										},
										createElement("span", null, label),
										description === undefined
											? null
											: createElement("small", null, description),
										createElement(
											"span",
											{ "data-value": value },
											options.find((option) => option.value === value)
												?.label ?? "",
										),
									),
							),
							web.componentOf(
								web.InputRow,
								({ label, description, value, placeholder, end, data }) =>
									createElement(
										"li",
										data,
										createElement("label", null, label),
										description === undefined
											? null
											: createElement("small", null, description),
										createElement("input", {
											value,
											placeholder,
											readOnly: true,
										}),
										end ?? null,
									),
							),
							web.componentOf(web.ValueRow, ({ label, description, value, data }) =>
								createElement(
									"li",
									{ ...data, "data-readonly": "true" },
									createElement("span", null, label),
									description === undefined
										? null
										: createElement("small", null, description),
									createElement("span", null, value),
								),
							),
							web.componentOf(web.ActionRow, ({ label, data }) =>
								createElement(
									"li",
									data,
									createElement("button", { type: "button" }, label),
								),
							),
						]);
					}),
				},
				{
					name: "notes-fixture",
					facet: defineFacet((registry) => {
						registry.serve(
							PosthorseNotes,
							({ path }, _principal, _admitted, object) => {
								const note = object.derive(
									[],
									():
										| NotesIndexState
										| NoteBodyState
										| { closing: true }
										| null =>
										path === ""
											? {
													entries: [
														{ path: "older.md", updatedAt: 1 },
														{ path: "selected.md", updatedAt: 2 },
														{ path: "also-new.md", updatedAt: 2 },
													].map(({ path: notePath, updatedAt }) => ({
														path: notePath,
														updatedAt,
														version: 1,
														bytes: 8,
													})),
												}
											: null,
								);
								return { note: () => note };
							},
							{ admit: () => api.constant(api.allow({ granted: ["read"] })) },
						);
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
		const settingsPage = thingPages.get(PosthorseSettingsKind.name)?.value;
		assert.ok(settingsPage, "expected posthorse.settings thingPage registration");
		assert.equal(settingsPage.configuration, true);
		assert.equal(typeof settingsPage.make, "function", "expected PosthorseSettingsMake");
		assert.equal(typeof settingsPage.settings, "function", "expected PosthorseSettingsView");
		const translations = (await host.registry(api.Translations, ctx)).value;
		const language = api.createLanguage("en", translations, (error) => errors.push(error));
		const german = api.createLanguage("de", translations, (error) => errors.push(error));
		const activeLanguage = api.hostLanguage(host);
		function render(message: MessageData | string | undefined) {
			return message === undefined || typeof message === "string"
				? message
				: api.renderMessage(message, activeLanguage.read() ?? language);
		}
		assert.equal(render(settingsPage.title), "Posthorse settings");
		assert.ok(settingsPage.title !== undefined);
		assert.equal(api.renderMessage(settingsPage.title, german), "Posthorse-Einstellungen");
		const enT = messages.in(language);
		const deT = messages.in(german);
		assert.equal(deT("uses", 2, "later"), "Aufgabennotizen 2-mal verwendet");
		assert.equal(deT("checks", 2, "later"), "Kontextbudget 2-mal geprüft");
		assert.equal(enT("hostDefaultTokens", 16_384), "Built-in default (16,384)");
		assert.equal(deT("hostDefaultTokens", 16_384), "Voreinstellung (16.384)");
		assert.equal(enT("defaultFileOption", "Enabled"), "Default (settings file: Enabled)");
		assert.equal(
			deT("defaultFileOption", "Aktiviert"),
			"Standard (Einstellungsdatei: Aktiviert)",
		);
		assert.equal(enT("fromFileTokens", 64_000), "Settings file: 64,000");
		assert.equal(deT("fromFileTokens", 64_000), "Einstellungsdatei: 64.000");
		assert.equal(enT("hostDefaultFraction", 0.9), "Built-in default (0.9)");
		assert.equal(deT("hostDefaultFraction", 0.9), "Voreinstellung (0,9)");
		assert.equal(deT("fromFileFraction", 0.85), "Einstellungsdatei: 0,85");
		assert.equal(deT("fraction", 0.85), "0,85");
		assert.match(deT("softReminderBandMaxTokens"), /\(Tokens\)$/u);
		assert.match(deT("softReminderBandMaxTokensDescription"), /So viele Tokens/u);
		assert.match(deT("contextOpInProgress"), /zurückgesetzt oder gewechselt/u);
		assert.equal(enT("noConversation"), "This conversation is no longer available.");
		assert.equal(deT("noConversation"), "Diese Unterhaltung ist nicht mehr verfügbar.");
		await t.test("English and German provide the same message keys", () => {
			const enEntry = messages.translations.find((entry) => entry.locale === "en");
			const deEntry = messages.translations.find((entry) => entry.locale === "de");
			assert.ok(enEntry !== undefined && deEntry !== undefined);
			assert.deepEqual(
				Object.keys(deEntry.messages).toSorted(),
				Object.keys(enEntry.messages).toSorted(),
			);
		});
		assert.ok(pane?.slot === "side");
		assert.equal(pane.keepMounted, true);
		assert.equal(typeof pane.commands, "function");
		assert.equal(render(pane.title), "Notes");
		await assertContextCommandsDeclared(roam, host, language, german, ctx);
		await t.test("notes routes format only valid conversation keys and note paths", () => {
			assert.deepEqual(pane.pieceOf({ path: "design/ideas.md" }), ["design", "ideas.md"]);
			assert.deepEqual(pane.pieceOf({ conversation: "1", path: "design/ideas.md" }), [
				".posthorse-notes-1",
				"design",
				"ideas.md",
			]);
			assert.deepEqual(pane.pieceOf({ conversation: "1" }), [".posthorse-notes-1"]);
			assert.deepEqual(
				pane.pieceOf({ conversation: "not-a-conversation", path: "task.md" }),
				[],
			);
			for (const path of ["", "./task.md", "../task.md", "notes//task.md"]) {
				assert.deepEqual(pane.pieceOf({ conversation: "1", path }), []);
			}
		});
		assert.deepEqual([...cards.keys()].toSorted(), [
			"get_context_remaining",
			"history",
			"new_context",
			"notes",
		]);
		const conversation: unknown = "1";
		assertRoamValue(roam, roam.harness.ConversationKey, conversation);
		assert.ok(pane.commands !== undefined);
		assert.equal(
			renderToStaticMarkup(
				createElement(
					HostProvider,
					{ host },
					createElement(pane.commands, {
						session,
						conversation,
						side: {
							area: "test",
							open: () => undefined,
						},
					}),
				),
			),
			"",
		);
		const renderPane = (piece: readonly string[]) =>
			renderToStaticMarkup(
				createElement(
					HostProvider,
					{ host },
					createElement(pane.component, {
						session,
						conversation,
						piece,
						onPiece: () => undefined,
					}),
				),
			);
		const index = renderPane([".posthorse-notes-1", ""]);
		assert.match(index, /data-reading="false"/u);
		assert.doesNotMatch(index, /Notes from another conversation/u);
		assert.match(renderPane([".posthorse-notes-invalid", "task.md"]), /data-reading="false"/u);
		assert.match(
			renderPane([".posthorse-notes-2", "task.md"]),
			/Notes from another conversation.*<button[^>]*>Back to this conversation’s notes<\/button>.*data-reading="true"/su,
		);
		activeLanguage.set(german);
		assert.match(
			renderPane([".posthorse-notes-2"]),
			/Notizen aus einer anderen Unterhaltung.*Zurück zu den Notizen dieser Unterhaltung/su,
		);
		activeLanguage.set(language);
		await t.test(
			"the live notes index sorts revisions and marks only the selected row current",
			async (subtest) => {
				const store = heldStoreOf(host);
				const params = { session, conversation, path: "" };
				const key = paramsKey(params);
				// The bundled facet owns its contract object; pre-hold that same object before SSR.
				let bundledNotes: typeof PosthorseNotes | undefined;
				const peek = store.peek.bind(store);
				const spy = subtest.mock.method(
					store,
					"peek",
					(type: typeof PosthorseNotes, requested: string) => {
						if (requested === key) {
							bundledNotes = type;
						}
						return peek(type, requested);
					},
				);
				renderPane(["selected.md"]);
				spy.mock.restore();
				assert.ok(bundledNotes);
				const taken = store.take(bundledNotes, params, key);
				try {
					assert.equal(taken.kind, "held");
					const ready = createBoundedContext();
					try {
						await api.until(
							taken.ref.state,
							(state) => state.kind === "live",
							ready.context,
						);
					} finally {
						ready.dispose();
					}
					const reader = renderPane(["selected.md"]);
					assert.match(
						reader,
						/also-new\.md.*aria-current="true"[^>]*>.*selected\.md.*older\.md/su,
					);
					assert.equal(reader.match(/aria-current=/gu)?.length, 1);
				} finally {
					taken.give();
					store.drain();
				}
			},
		);
		const renderer = (await host.registry(EntryRenderers, ctx)).value.get(
			POSTHORSE_REMINDER_ENTRY_KIND,
		);
		assert.ok(renderer);
		const reminder = renderToStaticMarkup(
			createElement(
				HostProvider,
				{ host },
				createElement(renderer.value.component, {
					entry: {
						kind: POSTHORSE_REMINDER_ENTRY_KIND,
						data: { version: 1, tokens: 7200, contextWindow: 10000 },
					},
					committed: undefined,
					conversation,
					session,
				}),
			),
		);
		assert.match(
			reminder,
			/Task-note reminder.*72% of context window.*Update the task’s current-state note if it is stale, or write one if the task has none, then continue with the next step in this run\./su,
		);
		assert.doesNotMatch(reminder, /<style\b|\sstyle=/iu);
		function check(
			name: string,
			args: Record<string, string | number>,
			output: string,
			kind: string,
			running: string,
			done: string,
			target?: string,
			receipt?: { description?: string; details?: ToolCall["details"] },
		) {
			const card = cards.get(name)?.value.card;
			assert.ok(card);
			const call: ToolCall = {
				session,
				name,
				args: { kind: "object", value: args },
				status: "done",
				toolCall: "t",
				output,
				images: [],
				diagnostics: [],
				...(receipt?.details === undefined ? {} : { details: receipt.details }),
			};
			assert.equal(card.running?.(call).kind, kind);
			assert.equal(render(card.running(call).verb), running);
			assert.equal(card.describe?.(call).kind, kind);
			assert.equal(render(card.describe(call).verb), done);
			if (name === "notes" || name === "history") {
				assert.equal(card.running(call).object, target);
				assert.equal(card.describe(call).object, target);
				assert.equal(render(card.description?.(call)), receipt?.description);
			} else {
				assert.equal(render(card.description?.(call)), target);
			}
			assert.equal(card.input?.(call), null);
			if (card.detail === undefined) {
				return "";
			}
			const markup = renderToStaticMarkup(
				createElement(HostProvider, { host }, createElement(card.detail, { call })),
			);
			assert.doesNotMatch(markup, /<style\b|\sstyle=/iu);
			return markup;
		}
		const path = "task.md";
		assert.match(
			check(
				"notes",
				{
					op: "write",
					path,
					content:
						"**Plan**\n\n- [x] Done\n\n| A long column with a measured width |\n| --- |\n| A |\n\n```ts\nconst answer = 42;\n```",
				},
				"Wrote task.md (v2, 8 bytes)",
				"edit",
				"Saving task note",
				"Saved task note",
				path,
			),
			/Saved · v2 · 8 bytes.*<strong[^>]*>Plan/su,
		);
		assert.match(
			check(
				"notes",
				{ op: "write", path, content: "" },
				"Deleted task.md",
				"edit",
				"Clearing task note",
				"Cleared task note",
				path,
			),
			/Cleared/u,
		);
		assert.match(
			check(
				"notes",
				{ op: "append", path, content: "Done" },
				"Appended to task.md (v3, 13 bytes)",
				"edit",
				"Appending to task note",
				"Appended to task note",
				path,
			),
			/Appended · v3 · 13 bytes.*Done/su,
		);
		assert.match(
			check(
				"notes",
				{ op: "read", path },
				"File: task.md (v3, 13 bytes)\nPlan\n[Showing chars 1-4 of 13; continue with offset 4]",
				"read",
				"Reading task note",
				"Read task note",
				path,
				{ details: { page: { offset: 0, end: 4, total: 13 } } },
			),
			/v3 · 13 bytes.*Plan.*Characters 1–4 of 13<\/footer>/su,
		);
		const quotedFooter = "[Showing chars 1-4 of 13; continue with offset 4]";
		const quotedBody = `Plan\n${quotedFooter}`;
		for (const [offset, details] of [
			[0, undefined],
			[0, { page: { offset: 0, end: quotedBody.length, total: quotedBody.length } }],
			[9, undefined],
		] as const) {
			const html = check(
				"notes",
				{ op: "read", path, offset },
				`File: task.md (v3, ${offset + quotedBody.length} bytes)\n${quotedBody}`,
				"read",
				"Reading task note",
				"Read task note",
				path,
				{ details },
			);
			assert.ok(html.replace(/<[^>]+>/gu, "").includes(quotedFooter), html);
			if (offset > 0) {
				assert.match(html, /<footer[^>]*>Partial read: characters 10–63\.<\/footer>/u);
			} else {
				assert.doesNotMatch(html, /<footer\b/u);
			}
		}
		const legacyReceipt = "[Showing chars 4-8 of 13. Pass offset=8 to continue.]";
		const legacyPage = check(
			"notes",
			{ op: "read", path, offset: 4 },
			`File: task.md (v3, 13 bytes)\nPlan\n${legacyReceipt}`,
			"read",
			"Reading task note",
			"Read task note",
			path,
		);
		assert.ok(legacyPage.replace(/<[^>]+>/gu, "").includes(`Plan${legacyReceipt}`), legacyPage);
		assert.doesNotMatch(legacyPage, /<footer\b/u);
		const tail = check(
			"notes",
			{ op: "read", path, offset: 9 },
			"File: task.md (v3, 13 bytes)\nDone\n[Showing chars 10-13 of 13]",
			"read",
			"Reading task note",
			"Read task note",
			path,
			{ details: { page: { offset: 9, end: 13, total: 13 } } },
		);
		assert.match(tail, /Done.*Characters 10–13 of 13<\/footer>/su);
		const pastEnd = "Offset 500 is past the end of task.md (13 chars). Restart with offset 0.";
		const notice = check(
			"notes",
			{ op: "read", path, offset: 500 },
			pastEnd,
			"read",
			"Reading task note",
			"Read task note",
			path,
		);
		assert.ok(notice.includes(pastEnd), notice);
		assert.doesNotMatch(notice, /Characters|<footer|<p>/u);
		assert.match(
			check(
				"notes",
				{ op: "list" },
				"- task.md (v3, 13 bytes)",
				"read",
				"Listing task notes",
				"Listed task notes",
			),
			/task\.md.*v3 · 13 bytes/su,
		);
		assert.match(
			check(
				"notes",
				{ op: "list" },
				"- task.md (v1, 1 byte)",
				"read",
				"Listing task notes",
				"Listed task notes",
			),
			/task\.md.*v1 · 1 byte</su,
		);
		assert.match(
			check(
				"notes",
				{ op: "search", query: "plan" },
				"- task.md (v3): My plan",
				"search",
				"Searching task notes",
				"Searched task notes",
				"plan",
			),
			/task\.md.*My plan/su,
		);
		for (const output of ["No notes under design.", "No notes at offset 3 (2 total)."]) {
			const html = check(
				"notes",
				{ op: "list", path: "design" },
				output,
				"read",
				"Listing task notes",
				"Listed task notes",
				"design",
			);
			assert.ok(html.includes(output), html);
		}
		const noMore = "No matches at offset 4 (2 total).";
		const hits = check(
			"notes",
			{ op: "search", query: "plan" },
			noMore,
			"search",
			"Searching task notes",
			"Searched task notes",
			"plan",
		);
		assert.ok(hits.includes(noMore), hits);
		const notesCard = cards.get("notes")?.value.card;
		assert.ok(notesCard);
		assert.equal(render(notesCard.summary?.(1, "first").message), "Used task notes");
		assert.equal(render(notesCard.summary?.(2, "later").message), "used task notes 2 times");
		assert.equal(
			render(cards.get("get_context_remaining")?.value.card.summary?.(1, "later").message),
			"checked context budget",
		);
		for (const [locale, copy] of [
			[
				language,
				{
					requestingContext: "Requesting a fresh context",
					requestedContext: "Requested a fresh context",
					handoffHeading: "Handoff",
					noHandoff: "No handoff provided",
					searchingHistory: "Searching history for upload",
					searchedHistory: "Searched history for upload",
					twoMatches: "2 matches",
					zeroMatches: "0 matches",
					user: "User",
					assistant: "Assistant",
					more: "More results available (offset 1020)",
					noMatches: "No matching history entries",
					noMatchesOnPage: "No matches on this page (2,222 total)",
					readingHistory: "Reading history entry #42",
					readHistory: "Read history entry #42",
					entryTitle: "Entry #42 · User",
					pageRange: "Characters 5–8 of 2,222",
				},
			],
			[
				german,
				{
					requestingContext: "Neuer Kontext wird angefordert",
					requestedContext: "Neuen Kontext angefordert",
					handoffHeading: "Übergabe",
					noHandoff: "Keine Übergabe angegeben",
					searchingHistory: "Verlauf wird nach upload durchsucht",
					searchedHistory: "Verlauf nach upload durchsucht",
					twoMatches: "2 Treffer",
					zeroMatches: "0 Treffer",
					user: "Nutzer",
					assistant: "Assistent",
					more: "Weitere Ergebnisse verfügbar (Offset 1020)",
					noMatches: "Keine passenden Verlaufseinträge",
					noMatchesOnPage: "Keine Treffer auf dieser Seite (2.222 insgesamt)",
					readingHistory: "Verlaufseintrag #42 wird gelesen",
					readHistory: "Verlaufseintrag #42 gelesen",
					entryTitle: "Eintrag #42 · Nutzer",
					pageRange: "Zeichen 5–8 von 2.222",
				},
			],
		] as const) {
			activeLanguage.set(locale);
			const handoff = check(
				"new_context",
				{ handoff: "Read task.md.\nThen run the checks." },
				"Reset requested.",
				"agent",
				copy.requestingContext,
				copy.requestedContext,
			);
			assert.match(
				handoff,
				/<article\b.*>Read task\.md\.\nThen run the checks\.<.*<\/article>/su,
			);
			assert.ok(handoff.includes(`>${copy.handoffHeading}<`), handoff);
			const emptyHandoff = check(
				"new_context",
				{},
				"Reset requested.",
				"agent",
				copy.requestingContext,
				copy.requestedContext,
			);
			assert.ok(emptyHandoff.includes(`>${copy.noHandoff}<`), emptyHandoff);

			const search = check(
				"history",
				{ operation: "search", query: "upload", offset: 1_018 },
				"- #42 [user]: upload a new test file\n- #38 [assistant]: upload succeeded\n[More matches available. Pass offset=1020 to continue.]",
				"search",
				copy.searchingHistory,
				copy.searchedHistory,
				"upload",
				{ description: copy.twoMatches },
			);
			assert.match(
				search,
				/<article\b.*<ul\b.*<li\b.*#42.*upload a new test file.*<li\b.*#38.*upload succeeded/su,
			);
			assert.ok(search.includes(`>${copy.user}<`), search);
			assert.ok(search.includes(`>${copy.assistant}<`), search);
			assert.ok(search.includes(`>${copy.more}<`), search);
			assert.doesNotMatch(search, /Pass offset=/u);
			for (const [offset, output, emptyMessage] of [
				[0, 'No history entries match "upload".', copy.noMatches],
				[3_000, "No matches at offset 3,000 (2,222 total).", copy.noMatchesOnPage],
			] as const) {
				const empty = check(
					"history",
					{ op: "search", query: "upload", offset },
					output,
					"search",
					copy.searchingHistory,
					copy.searchedHistory,
					"upload",
					{ description: copy.zeroMatches },
				);
				assert.match(empty, /<article\b/u);
				assert.ok(empty.includes(`>${emptyMessage}<`), empty);
				assert.doesNotMatch(empty, /<ul\b|No history entries match|No matches at offset/u);
			}
			const entry = check(
				"history",
				{ operation: "read", id: "42", offset: 4 },
				"Entry #42 [user]\nad a\n[Showing chars 5-8 of 2,222; continue with offset 8]",
				"read",
				copy.readingHistory,
				copy.readHistory,
				"#42",
				{
					description: copy.pageRange,
					details: { page: { offset: 4, end: 8, total: 2_222 } },
				},
			);
			assert.match(entry, /<article\b.*>ad a<\/div>/su);
			assert.ok(entry.includes(`>${copy.entryTitle}<`), entry);
			assert.ok(entry.includes(`>${copy.pageRange}<`), entry);
			assert.doesNotMatch(entry, /continue with offset/u);
			const fullEntry = check(
				"history",
				{ op: "read", id: "42" },
				"Entry #42 [user]\nFull body",
				"read",
				copy.readingHistory,
				copy.readHistory,
				"#42",
				{ details: { page: { offset: 0, end: 9, total: 9 } } },
			);
			assert.ok(fullEntry.includes(`>${copy.entryTitle}<`), fullEntry);
			assert.doesNotMatch(fullEntry, /(?:Characters|Zeichen) 1–9/u);
		}
		activeLanguage.set(language);
		assert.equal(
			check(
				"history",
				{ op: "search", query: "upload" },
				"",
				"search",
				"Searching history for upload",
				"Searched history for upload",
				"upload",
			),
			"",
			"Roam supplies the missing-output notice for nested calls",
		);
		function budget(output: string, description?: string) {
			return check(
				"get_context_remaining",
				{},
				output,
				"agent",
				"Checking context budget",
				"Checked context budget",
				description,
			);
		}
		const enabled = budget(
			"Context capacity: 200,000 tokens\nActive context usage: 56,000 tokens\nRemaining tokens: 144,000\nRollover line: 190,001 tokens\nRemaining until rollover: 134,001 tokens\nReserve: 10,000 tokens\nProvider summary: auto\nAutomatic rollover: enabled\nCumulative session tokens (not active occupancy): 45,678",
			"29% of usable budget used",
		);
		assert.ok(enabled.includes('data-semantic="neutral"'), enabled);
		assert.match(enabled, /Usable budget<\/dt><dd>190,000 tokens<\/dd>/u);
		assert.match(enabled, /Used<\/dt><dd>56,000 tokens<\/dd>/u);
		assert.match(enabled, /Remaining budget<\/dt><dd>134,000 tokens<\/dd>/u);
		assert.match(enabled, /Summary at rollover<\/dt><dd>Chosen by the model<\/dd>/u);
		assert.match(enabled, /Automatic rollover<\/dt><dd>Enabled<\/dd>/u);
		assert.equal((enabled.match(/<dt\b/g) ?? []).length, 5);
		assert.doesNotMatch(
			enabled,
			/Until rollover|Rolls over at|Effective budget|Context window|Reply reserve|Before context limit|Cumulative session tokens/u,
		);
		assert.match(enabled, /aria-valuetext="29%"/u);
		await t.test("budget cards render usable ratios and preserve unrecognized output", () => {
			assert.match(
				budget(
					"Active context usage: 56,000 tokens\nRollover line: 190,001 tokens",
					"29% of usable budget used",
				),
				/role="meter"[^>]*aria-valuetext="29%"|aria-valuetext="29%"[^>]*role="meter"/u,
			);
			const unrecognizedBudget = budget(
				"Context snapshot is still being restored.\nUnrelated metric: 42",
			);
			assert.match(unrecognizedBudget, /Context snapshot is still being restored/u);
			assert.doesNotMatch(unrecognizedBudget, /<dl\b|<dt\b/u);
			const budgetCard = cards.get("get_context_remaining")?.value.card;
			assert.equal(
				budgetCard?.description?.({
					session,
					name: "get_context_remaining",
					args: { kind: "object", value: {} },
					status: "error",
					toolCall: "failed-budget",
					output: "Automatic rollover: disabled",
					images: [],
					diagnostics: [],
				}),
				undefined,
			);
		});
		for (const [used, description, tone] of [
			[56_000, "29% of usable budget used", "neutral"],
			[160_000, "84% of usable budget used", "warning"],
			[190_001, "100% of usable budget used", "negative"],
		] as const) {
			const html = budget(
				`Context capacity: 200,000 tokens\nActive context usage: ${used} tokens\nRollover line: 190,001 tokens\nReserve: 10,000 tokens`,
				description,
			);
			assert.ok(html.includes(`data-semantic="${tone}"`), html);
		}
		assert.doesNotMatch(
			budget(
				"Active context usage: unknown\nAutomatic rollover: disabled",
				"Automatic rollover disabled",
			),
			/role="meter"/u,
		);
		const disabled = budget(
			"Context capacity: 16,000 tokens\nActive context usage: 3,000 tokens\nRemaining tokens: 13,000\nAutomatic rollover: disabled\nCumulative session tokens (not active occupancy): 45,678",
			"13,000 tokens remaining · Automatic rollover disabled",
		);
		assert.match(disabled, /Used<\/dt><dd>3,000 tokens<\/dd>/u);
		assert.match(disabled, /Automatic rollover<\/dt><dd>Disabled<\/dd>/u);
		assert.equal((disabled.match(/<dt\b/g) ?? []).length, 2);
		assert.doesNotMatch(
			disabled,
			/Usable budget|Remaining budget|Context window|Until rollover|Rolls over at|Reply reserve|Before context limit|Cumulative session tokens/u,
		);
		assert.match(disabled, /aria-valuetext="19%"/u);
		const unsupportedBudget = budget(
			"Context capacity: 8,000 tokens\nActive context usage: 2,000 tokens\nRemaining tokens: 6,000\nAutomatic rollover: unsupported (usable budget 6,000 tokens is below the 10,000-token minimum; native compaction applies)\nReserve: 2,000 tokens",
			"6,000 tokens remaining · Automatic rollover unsupported",
		);
		assert.match(unsupportedBudget, /Used<\/dt><dd>2,000 tokens<\/dd>/u);
		assert.match(unsupportedBudget, /Automatic rollover<\/dt><dd>Unsupported<\/dd>/u);
		assert.doesNotMatch(unsupportedBudget, /Usable budget|Remaining budget/u);
		assert.match(
			budget("Automatic rollover: unknown until the active model context window is known"),
			/Automatic rollover<\/dt><dd>Unknown<\/dd>/u,
		);
		const unresolved = budget(
			"Context capacity: 200,000 tokens\nActive context usage: 20,000 tokens\nRemaining tokens: 180,000\nAutomatic rollover: enabled (rollover line unknown without resolved compaction settings)",
			"10% of context window used",
		);
		assert.match(unresolved, /Automatic rollover<\/dt><dd>Enabled<\/dd>/u);
		assert.match(unresolved, /Used<\/dt><dd>20,000 tokens<\/dd>/u);
		assert.doesNotMatch(
			unresolved,
			/Usable budget|Remaining budget|Context window|Until rollover|Effective budget|Rolls over at/u,
		);
		const full = budget(
			"Context capacity: 32,768 tokens\nActive context usage: 32,768 tokens\nRemaining tokens: 0 tokens\nRollover line: 16,385 tokens\nRemaining until rollover: 0 tokens\nReserve: 16,384 tokens\nProvider summary: window",
			"100% of usable budget used",
		);
		assert.match(full, /Usable budget<\/dt><dd>16,384 tokens<\/dd>/u);
		assert.match(full, /Used<\/dt><dd>32,768 tokens<\/dd>/u);
		assert.match(full, /Remaining budget<\/dt><dd>0 tokens<\/dd>/u);
		assert.match(full, /Automatic rollover<\/dt><dd>Enabled<\/dd>/u);
		assert.match(full, /Summary at rollover<\/dt><dd>Everything in the current context<\/dd>/u);
		assert.ok(full.includes('data-semantic="negative"'), full);
		assert.match(
			budget("Provider summary: auto"),
			/Summary at rollover<\/dt><dd>Chosen by the model<\/dd>/u,
		);
		assert.doesNotMatch(budget("Provider summary: auto"), /<dd>auto<\/dd>/u);
		assert.match(
			budget("Provider summary: prefix"),
			/Summary at rollover<\/dt><dd>Before the first reply carried over<\/dd>/u,
		);
		assert.doesNotMatch(full, /Session total/u);
		const scriptList = check(
			"notes",
			{ op: "list" },
			"",
			"read",
			"Listing task notes",
			"Listed task notes",
		);
		assert.match(scriptList, /Result isn’t kept for script calls/u);
		assert.doesNotMatch(scriptList, /No task notes yet/u);
		const scriptBudget = check(
			"get_context_remaining",
			{},
			"",
			"agent",
			"Checking context budget",
			"Checked context budget",
		);
		assert.match(scriptBudget, /Result isn’t kept for script calls/u);
		assert.doesNotMatch(scriptBudget, /role="meter"/u);
		const notesTool = roam.posthorse
			.createPosthorseDurableExtension()
			.tools?.find((tool) => tool.name === "notes");
		assert.ok(typeof notesTool?.subject === "function");
		const write = { op: "write", content: "plan".repeat(1_000), path };
		const outcome = { details: { conversation }, structuredOutput: undefined };
		const subject = notesTool.subject(write, outcome);
		assert.deepEqual(subject, { op: "write", path, conversation });
		assert.deepEqual(notesTool.subject({ op: "search", query: "plan" }, outcome), {
			op: "search",
			query: "plan",
			conversation,
		});
		assert.deepEqual(
			notesTool.subject({ op: "search", query: "plan".repeat(1_000) }, outcome),
			{
				op: "search",
				conversation,
			},
		);
		const cutCall: NestedCall = {
			session,
			name: "notes",
			args: { kind: "cut", text: JSON.stringify(write).slice(0, 128) },
			subject,
			status: "done",
			toolCall: "cut",
			depth: 1,
		};
		const notesDetail = notesCard.detail;
		const nestedDetail = notesCard.callDetail;
		assert.ok(notesDetail);
		assert.ok(nestedDetail);
		const describeNote = notesCard.describe?.bind(notesCard);
		assert.ok(describeNote);
		assert.equal(describeNote(cutCall).kind, "edit");
		assert.equal(describeNote(cutCall).object, path);
		assert.equal(notesCard.running?.(cutCall).object, path);
		const cutHtml = renderToStaticMarkup(
			createElement(
				HostProvider,
				{ host },
				createElement(
					SessionSideProvider,
					{ value: { area: "steps", open: () => undefined } },
					createElement(nestedDetail, { call: cutCall }),
				),
			),
		);
		assert.match(
			cutHtml,
			/Write.*aria-label="Open task\.md in Notes".*task\.md.*Arguments were truncated\..*Result isn’t kept for script calls/su,
		);
		const retainedCut: NestedCall = {
			...cutCall,
			output: "Saved task.md (v2, 5 bytes)",
		};
		const retainedCutHtml = renderToStaticMarkup(
			createElement(
				HostProvider,
				{ host },
				createElement(nestedDetail, { call: retainedCut }),
			),
		);
		assert.match(
			retainedCutHtml,
			/Arguments were truncated\..*Saved task\.md \(v2, 5 bytes\)/su,
		);
		assert.doesNotMatch(retainedCutHtml, /Result isn’t kept for script calls/u);
		const failedCut: NestedCall = {
			...cutCall,
			subject: notesTool.subject(write),
			status: "error",
			error: "Note task.md exceeds 1,024 UTF-8 bytes (4,000 bytes).",
		};
		const failedCutHtml = renderToStaticMarkup(
			createElement(HostProvider, { host }, createElement(nestedDetail, { call: failedCut })),
		);
		assert.match(
			failedCutHtml,
			/Arguments were truncated\..*role="alert".*Note task\.md exceeds/su,
		);
		assert.doesNotMatch(failedCutHtml, /Result isn’t kept for script calls/u);
		const unknownCut: NestedCall = {
			...cutCall,
			subject: null,
			args: { kind: "cut", text: '{"op":"read","path":"task.md"' },
		};
		assert.equal(describeNote(unknownCut).kind, "tool");
		assert.equal(render(describeNote(unknownCut).verb), "Worked with task notes");
		const failedCall: ToolCall = {
			session,
			name: "notes",
			args: { kind: "object", value: {} },
			status: "error",
			toolCall: "failed",
			output: "",
			images: [],
			diagnostics: [{ severity: "error", message: "Invalid arguments: op is required" }],
		};
		const failedHtml = renderToStaticMarkup(
			createElement(HostProvider, { host }, createElement(notesDetail, { call: failedCall })),
		);
		assert.match(failedHtml, /role="alert".*Invalid arguments: op is required/su);
		await t.test("notes use generic labels and only link unambiguous note paths", () => {
			const renderNoteDetail = (call: ToolCall) =>
				renderToStaticMarkup(
					createElement(
						HostProvider,
						{ host },
						createElement(
							SessionSideProvider,
							{ value: { area: "steps", open: () => undefined } },
							createElement(notesDetail, { call }),
						),
					),
				);
			for (const args of [{ path: "task.md" }, { op: "unknown", path: "task.md" }]) {
				const call: ToolCall = {
					...failedCall,
					status: "done",
					args: { kind: "object", value: args },
					output: "Legacy notes output",
				};
				assert.equal(describeNote(call).kind, "tool");
				assert.equal(render(describeNote(call).verb), "Worked with task notes");
				assert.match(renderNoteDetail(call), />Legacy notes output</u);
			}
			const searchNoteDetail = renderNoteDetail({
				...failedCall,
				status: "done",
				args: { kind: "object", value: { op: "search", query: "excerpt" } },
				output: "- actual.md (v2): excerpt\n- foo (v1): bar.md (v2): excerpt\n- ../invalid.md (v1): excerpt",
			});
			assert.match(searchNoteDetail, /aria-label="Open actual\.md in Notes"/u);
			assert.match(searchNoteDetail, /foo \(v1\): bar\.md \(v2\): excerpt/u);
			assert.match(searchNoteDetail, /\.\.\/invalid\.md \(v1\): excerpt/u);
			assert.doesNotMatch(searchNoteDetail, /aria-label="Open (?:foo|\.\.\/invalid\.md)/u);
			for (const args of [
				{ op: "list", path: "folder" },
				{ op: "write", path: "cleared.md", content: "" },
				{ op: "read", path: "folder/../other.md" },
			]) {
				const detail = renderNoteDetail({
					...failedCall,
					status: "done",
					args: { kind: "object", value: args },
				});
				assert.ok(
					args.path.split("/").every((part) => detail.includes(part)),
					detail,
				);
				assert.doesNotMatch(detail, /<button\b/u);
			}
		});

		const MakeComponent = settingsPage.make;
		assert.ok(MakeComponent !== undefined);
		const fakeWorkspace = roam.testing.ids.workspace("ws-settings");
		const editableMakeHtml = renderToStaticMarkup(
			createElement(
				HostProvider,
				{ host },
				createElement(MakeComponent, {
					workspace: fakeWorkspace,
					blocked: false,
					prefill: {
						enabled: false,
						proactiveNewContext: true,
						reserveTokens: 48_000,
						providerSummary: "auto",
						softReminderBandMaxTokens: 32_000,
					},
					onState: () => undefined,
				}),
			),
		);
		assert.match(editableMakeHtml, /data-posthorse-settings=""/u);
		assert.match(
			editableMakeHtml,
			/data-posthorse-setting="enabled"[^>]*data-editable="true"/u,
		);
		assert.match(
			editableMakeHtml,
			/data-posthorse-setting="proactiveNewContext"[^>]*data-editable="true"/u,
		);
		assert.match(editableMakeHtml, /Proactive fresh context/u);
		assert.match(editableMakeHtml, /data-value="disabled">Disabled/u);
		assert.match(editableMakeHtml, /data-value="enabled">Enabled/u);
		activeLanguage.set(german);
		const germanMakeHtml = renderToStaticMarkup(
			createElement(
				HostProvider,
				{ host },
				createElement(MakeComponent, {
					workspace: fakeWorkspace,
					blocked: false,
					prefill: { proactiveNewContext: true },
					onState: () => undefined,
				}),
			),
		);
		assert.match(germanMakeHtml, /Proaktiver Kontextwechsel/u);
		activeLanguage.set(language);
		assert.match(editableMakeHtml, /data-value="auto">Chosen by the model/u);
		assert.match(editableMakeHtml, /Summary at rollover/u);
		assert.match(editableMakeHtml, /Reminder window limit \(tokens\)/u);
		assert.match(editableMakeHtml, /value="48000"/u);
		assert.match(editableMakeHtml, /placeholder="Default"/u);
		assert.doesNotMatch(editableMakeHtml, /Built-in default|posthorse\.json/u);
		assert.match(editableMakeHtml, /data-posthorse-incomplete-band=""/u);
		assert.doesNotMatch(editableMakeHtml, /<style\b|\sstyle=/iu);

		const readOnlyMakeHtml = renderToStaticMarkup(
			createElement(
				HostProvider,
				{ host },
				createElement(MakeComponent, {
					workspace: fakeWorkspace,
					blocked: true,
					prefill: {
						reserveTokens: 48_000,
						softReminderBandMaxTokens: 32_000,
					},
					onState: () => undefined,
				}),
			),
		);
		assert.match(
			readOnlyMakeHtml,
			/data-posthorse-setting="enabled"[^>]*data-editable="false"/u,
		);
		assert.match(readOnlyMakeHtml, /data-value="default">Default<\/span>/u);
		assert.match(readOnlyMakeHtml, /data-readonly="true"/u);
		assert.match(readOnlyMakeHtml, /48,000 tokens/u);
		assert.doesNotMatch(readOnlyMakeHtml, /Built-in default|posthorse\.json/u);
		assert.doesNotMatch(readOnlyMakeHtml, /data-posthorse-save=/u);
		assert.doesNotMatch(readOnlyMakeHtml, /data-posthorse-reset-all=/u);
		assert.doesNotMatch(readOnlyMakeHtml, /<style\b|\sstyle=/iu);
		assert.deepEqual(errors, []);
	} finally {
		await host.close(ctx);
		await rm(dir, { recursive: true, force: true });
	}
});

await test("a Roam worker with the original v1 file-settings contract binds to the upgraded server", async (roam) => {
	const { api, testing } = roam;
	const { ServerRuntime } = await import("@earendil-works/pi-roam/v1/server");
	const { PosthorseFileSettings } = await import("../../roam/own.ts");
	// Frozen pre-#345 wire shape, independent of the server's compatibility declarations.
	const tokens = api.int({ min: 0, max: Number.MAX_SAFE_INTEGER });
	const compactionV1 = api.obj({
		enabled: api.opt(api.bool()),
		reserveTokens: api.opt(tokens),
		keepRecentTokens: api.opt(tokens),
		backgroundTokens: api.opt(tokens),
		providerSummary: api.opt(api.oneOf("off", "auto", "prefix", "window")),
		softReminder: api.opt(
			api.obj({
				threshold: api.opt(api.num({ min: Number.MIN_VALUE, max: 1 - Number.EPSILON / 2 })),
				band: api.opt(
					api.obj({
						maxTokens: api.int({ min: 1, max: Number.MAX_SAFE_INTEGER }),
						fraction: api.num({ min: Number.MIN_VALUE, max: 1 }),
					}),
				),
			}),
		),
	});
	const legacy = api.plugin("posthorse").remote("file-settings", {
		version: 1,
		params: {},
		hostAddress: () => api.Server(),
		admission: api.obj({}),
		state: {
			compaction: compactionV1,
			fallback: api.union([
				api.obj({ kind: api.lit("hold") }),
				api.obj({ kind: api.lit("apply"), compaction: compactionV1 }),
			]),
		},
	});
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-file-settings-upgrade-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		server = await testing.testServer({ plugins: [plugin, testing.TEST_MODEL_PROVIDER] }, ctx);
		const compaction = { enabled: false, reserveTokens: 48_000 };
		await writeFile(
			join(server.dataDir, "posthorse.json"),
			JSON.stringify({ compaction, proactiveNewContext: true }),
		);
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
		await config.check(ctx);
		harness = await testing.testHarness(server, { plugins: [] }, ctx);

		const current = await harness.host.get(PosthorseFileSettings, {}, ctx);
		assert.deepEqual(
			await api.until(current.compaction, (value) => value.proactiveNewContext === true, ctx),
			{ ...compaction, proactiveNewContext: true },
		);
		const old = await harness.host.get(legacy, {}, ctx, { readyTimeout: 10_000 });
		assert.deepEqual(old.compaction.value, compaction);
		assert.deepEqual(await api.until(old.fallback, (value) => value.kind === "apply", ctx), {
			kind: "apply",
			compaction,
		});
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("Roam merges the reminder threshold and band across both posthorse.json layers", async (roam) => {
	const { TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { PosthorseFileSettings } = await import("../../roam/own.ts");
	const { ServerRuntime } = await import("@earendil-works/pi-roam/v1/server");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-file-layers-"));
	const plugin = join(tempRoot, "posthorse");
	const folder = join(tempRoot, "admin");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		await mkdir(folder);
		server = await testServer(
			{ plugins: [plugin, TEST_MODEL_PROVIDER], admin: { folder } },
			ctx,
		);
		harness = await testHarness(server, { plugins: [] }, ctx);
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
		const current = await harness.host.get(PosthorseFileSettings, {}, ctx);
		const band = { maxTokens: 32_000, fraction: 0.1 };
		for (const [pi, admin, expected] of [
			[{ threshold: 0.85 }, { band }, { threshold: 0.85, band }],
			[{ band }, { threshold: 0.91 }, { threshold: 0.91, band }],
		] as const) {
			await writeFile(
				join(server.dataDir, "posthorse.json"),
				JSON.stringify({ compaction: { softReminder: pi } }),
			);
			await writeFile(
				join(folder, "posthorse.json"),
				JSON.stringify({ compaction: { softReminder: admin } }),
			);
			await config.check(ctx);
			// Wait for the admin change before proving that its sibling from Pi survives.
			const layered = await roam.api.until(
				current.compaction,
				(value) =>
					"band" in admin
						? value.softReminder?.band?.maxTokens === band.maxTokens
						: value.softReminder?.threshold === admin.threshold,
				ctx,
			);
			assert.deepEqual(layered.softReminder, expected);
		}
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("posthorse.json updates Roam's compaction settings and budget without restarting the worker", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { HarnessSettings } = await import("@earendil-works/pi-roam/v1/worker/harness");
	const { ServerRuntime } = await import("@earendil-works/pi-roam/v1/server");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-settings-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
		const path = join(server.dataDir, "posthorse.json");
		const band = { maxTokens: 32_000, fraction: 0.1 };
		const compaction = {
			enabled: true,
			reserveTokens: 64_000,
			keepRecentTokens: 30_000,
			backgroundTokens: 0,
			providerSummary: "auto",
			softReminder: { band, threshold: 0.85 },
		};
		await writeFile(path, JSON.stringify({ compaction }));
		const report = await config.check(ctx);
		assert.ok(report.files.some((file) => file.name === "posthorse.json"));
		harness = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
			ctx,
		);
		await harness.harness(ctx);
		const settings = await harness.host.registry(HarnessSettings, ctx);
		const initial = await roam.api.until(
			settings,
			(value) => value.compaction?.reserveTokens === 64_000,
			ctx,
		);
		const actual = initial.compaction;
		assert.equal(actual?.reserveTokens, 64_000);
		assert.equal(actual.keepRecentTokens, 30_000);
		assert.equal(actual.backgroundTokens, 0);
		const reminders = "providerSummary" in roam.durable.DEFAULT_COMPACTION_POLICY;
		const auto = Reflect.get(roam.durable, "SUPPORTS_AUTO_PROVIDER_SUMMARY") === true;
		assert.equal(Reflect.get(actual, "providerSummary"), auto ? "auto" : undefined);
		if (reminders) {
			assert.partialDeepStrictEqual(actual, { softReminder: compaction.softReminder });
		} else {
			assert.equal("softReminder" in actual, false);
		}
		harness.respond([
			fauxAssistantMessage([fauxToolCall("get_context_remaining", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("checked"),
		]);
		await harness.ask("Check the configured budget", ctx);
		const budget = harness.results().find((item) => item.tool === "get_context_remaining");
		assert.match(budget?.text ?? "", /Rollover line: 64,001 tokens/u);
		// The faux model has no summary scope, even when its host accepts automatic selection.
		assert.equal(budget?.text.includes("Provider summary:"), false);
		assert.equal(harness.sections().get("posthorse")?.includes("Provider summary:"), false);
		await writeFile(path, JSON.stringify({ compaction: { softReminder: { threshold: 1 } } }));
		const invalid = await config.check(ctx);
		const file = invalid.files.find((item) => item.name === "posthorse.json");
		assert.ok(file && file.problems.length > 0);
		assert.equal(settings.value.compaction?.reserveTokens, 64_000);
		await writeFile(path, JSON.stringify({ compaction: { enabled: false } }));
		await config.check(ctx);
		const disabled = await roam.api.until(
			settings,
			(value) => value.compaction?.enabled === false,
			ctx,
		);
		assert.equal(disabled.compaction?.reserveTokens, undefined);
		await rm(path);
		await config.check(ctx);
		await roam.api.until(settings, (value) => value.compaction?.enabled === undefined, ctx);
		if (reminders) {
			assert.partialDeepStrictEqual(settings.value, {
				compaction: { softReminder: { threshold: 0.9 } },
			});
		} else {
			assert.equal(settings.value.compaction, undefined);
		}
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("Roam reports the occupancy of audio, video, and documents in a fresh context", async (roam) => {
	const worker = await import("@earendil-works/pi-roam/v1/worker");
	const { createRoamPosthorse } = await import("../../roam/worker.ts");
	const { Harness, MemoryStorage, ResetEntry, createRegistry, defineExtension, wrapTool } =
		roam.durable;
	const ctx = BACKGROUND_CONTEXT;
	const pdfWithoutPageCount = Buffer.alloc(10 * 1024 * 1024);
	pdfWithoutPageCount.write("%PDF-1.7\n");
	pdfWithoutPageCount.write("\n%%EOF\n", pdfWithoutPageCount.length - 7);
	const faux = fauxProvider({
		models: [{ id: "gemini-3-pro-preview", contextWindow: 100_000 }],
	});
	const model = faux.getModel();
	const models = createModels();
	models.setProvider(faux.provider);
	const extension = createRoamPosthorse(worker).createExtension();
	const budget = extension.tools?.find((tool) => tool.name === "get_context_remaining");
	assert.ok(budget);
	const registry = createRegistry();
	registry.install(extension);
	registry.install(
		defineExtension({
			name: "restored-context",
			wraps: [
				wrapTool(budget, (tool) => ({
					...tool,
					async execute(args, api, context) {
						// A restored head can contain media written by Fitch Pi, beyond the
						// official 1.12 SDK's compile-time Message types. No usage has measured it.
						await api.commit(async (tx) => {
							await Reflect.apply(tx.appendEntry.bind(tx), undefined, [
								api.conversationId,
								{
									kind: ResetEntry.kind,
									head: "self",
									model: [
										{
											role: "user",
											timestamp: 1,
											content: [
												{
													type: "audio",
													mimeType: "audio/wav",
													data: Buffer.from(
														"RIFF\x04\0\0\0WAVE",
													).toString("base64"),
													durationSec: 60,
												},
												{
													type: "video",
													mimeType: "video/mp4",
													data: Buffer.from(
														"\0\0\0\x10ftypisom\0\0\0\0",
													).toString("base64"),
													durationSec: 90,
													options: { startSec: 15, endSec: 75 },
												},
												{
													type: "document",
													mimeType: "application/pdf",
													data: Buffer.from("%PDF-1.7\n%%EOF\n").toString(
														"base64",
													),
													pageCount: 30,
													options: { startPage: 4, endPage: 23 },
												},
												{
													type: "document",
													mimeType: "application/pdf",
													filename: "legacy.pdf",
													data: pdfWithoutPageCount.toString("base64"),
													size: pdfWithoutPageCount.length,
												},
												{
													type: "document",
													mimeType: "application/pdf",
													data: Buffer.from(
														"%PDF-1.7\n%%EOF\n".padEnd(7_000),
													).toString("base64"),
													size: 7_000,
													pageCount: 2,
													options: { startPage: 3 },
												},
												{
													type: "audio",
													mimeType: "audio/mpeg",
													data: Buffer.from("ID3").toString("base64"),
												},
											],
										},
									],
								},
							]);
						}, context);
						return tool.execute(args, api, context);
					},
				})),
			],
		}),
	);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	try {
		const root = await harness.root(ctx);
		await root.configure({ model: { provider: model.provider, modelId: model.id } }, ctx);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall(budget.name, {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("checked"),
		]);
		const turn = await root.submit({ type: "input", content: "budget" }, ctx);
		await turn.wait(ctx);
		const { items } = await root.entries({}, 20, undefined, ctx);
		const result = items
			.flatMap((entry) => entry.model ?? [])
			.find((message) => message.role === "toolResult" && message.toolName === budget.name);
		assert.ok(
			result?.role === "toolResult" && !result.isError,
			JSON.stringify(result ?? items.map(({ kind }) => kind)),
		);
		const output = result.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("");
		const expected = Reflect.has(worker, "estimateContentTokens") ? "34,600" : "34,635";
		assert.ok(output.split("\n").includes(`Active context usage: ${expected} tokens`), output);
	} finally {
		await harness.close(ctx);
	}
});

await test("Roam reports provider summary only when its worker supports the requested scope", async (roam) => {
	const worker = await import("@earendil-works/pi-roam/v1/worker");
	const { createRoamPosthorse } = await import("../../roam/worker.ts");
	const { Harness, MemoryStorage, createRegistry, defineExtension, wrapTool } = roam.durable;
	const ctx = BACKGROUND_CONTEXT;
	const faux = fauxProvider({ models: [{ id: "test", contextWindow: 16_000 }] });
	const model = faux.getModel();
	const models = createModels();
	models.setProvider(faux.provider);
	const capable = {
		...worker,
		getProviderSummaryScope: (candidate: typeof model) =>
			candidate.id === model.id ? ("window" as const) : undefined,
	};
	for (const host of [worker, capable]) {
		const extension = createRoamPosthorse(host).createExtension();
		const budget = extension.tools?.find((tool) => tool.name === "get_context_remaining");
		assert.ok(budget);
		const registry = createRegistry();
		registry.install(extension);
		// Supply the same run-pinned policy on both hosts, including stock Durable without policy.
		const policy = {
			...worker.DEFAULT_COMPACTION_POLICY,
			enabled: true,
			reserveTokens: 2_000,
			providerSummary: "window" as const,
		};
		registry.install(
			defineExtension({
				name: "run-policy",
				wraps: [
					wrapTool(budget, (tool) => ({
						...tool,
						execute(args, api, context) {
							const pinned = { ...api, policy };
							return tool.execute(args, pinned, context);
						},
					})),
				],
			}),
		);
		const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
		try {
			const root = await harness.root(ctx);
			await root.configure({ model: { provider: model.provider, modelId: model.id } }, ctx);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall(budget.name, {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("checked"),
			]);
			const turn = await root.submit({ type: "input", content: "budget" }, ctx);
			await turn.wait(ctx);
			const { messages } = await root.context(ctx);
			const result = messages.find((message) => message.role === "toolResult");
			assert.ok(result && !result.isError);
			const output = result.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
			assert.match(output, /Rollover line: 14,001 tokens/u);
			if (host === capable) {
				assert.match(output, /Provider summary: window/u);
			} else {
				assert.doesNotMatch(output, /Provider summary:/u);
			}
		} finally {
			await harness.close(ctx);
		}
	}
});

await test("opening Notes during worker shutdown does not subscribe to a closing Durable session", async (roam, t) => {
	const { testServer, testHarness, TEST_MODEL_PROVIDER, builtInPlugin } = roam.testing;
	const { PosthorseNotes } = await import("../../roam/contract.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-closing-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
		harness = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
			ctx,
		);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		const subscription = t.mock.method(open.durable, "observeCommits");
		const closing = t.mock.getter(open, "closing", () => true);
		const list = await harness.host.get(
			PosthorseNotes,
			{
				session: harness.session,
				conversation: roam.harness.conversationKey(root.id),
				path: "",
			},
			ctx,
		);
		try {
			assert.deepEqual(list.note?.value, { closing: true });
			assert.equal(subscription.mock.callCount(), 0);
			assert.deepEqual(harness.errors, []);
		} finally {
			list.release();
			closing.mock.restore();
			subscription.mock.restore();
		}
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("roam plugin loads cleanly, serves docs, isolates forks, preserves notes across restart, and runs zero-LLM rollover", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry } = roam.durable;
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-main-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		const serverPlugins = [pluginCopy, TEST_MODEL_PROVIDER];
		const harnessPlugins = [
			pluginCopy,
			builtInPlugin("context"),
			builtInPlugin("providers"),
			builtInPlugin("docs"),
			builtInPlugin("mentions"),
		];
		server = await testServer({ plugins: serverPlugins }, ctx);
		harness = await testHarness(server, { plugins: harnessPlugins }, ctx);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		const agent = await root.agent(ctx);
		const { PosthorseNotes } = await import("../../roam/contract.ts");
		const origin = {
			session: harness.session,
			conversation: roam.harness.conversationKey(root.id),
		};
		const list = await harness.host.get(PosthorseNotes, { ...origin, path: "" }, ctx);
		const active = await harness.host.get(PosthorseNotes, { ...origin, path: "roam.md" }, ctx);
		assert.ok(list.note && active.note);
		assert.deepEqual([list.note.value, active.note.value], [null, null]);
		const toolNames = agent.tools.map((tool) => tool.name);
		const callableNames = agent.callable.map((tool) => tool.name);

		assert.equal(toolNames.includes("notes"), true, `tools: ${toolNames.join(", ")}`);
		assert.equal(toolNames.includes("get_context_remaining"), true);
		assert.equal(toolNames.includes("handoff"), true, `tools: ${toolNames.join(", ")}`);
		assert.equal(
			callableNames.includes("pi__context__tools__search"),
			true,
			`callable: ${callableNames.join(", ")}`,
		);
		assert.equal(
			callableNames.includes("pi__context__tools__read"),
			true,
			`callable: ${callableNames.join(", ")}`,
		);
		assert.equal(toolNames.includes("new_context"), false, "handoff is owned by pi.context");
		assert.equal(toolNames.includes("history"), false, "history is owned by pi.context");
		// Verify zero Posthorse tools were withheld (public Agent API + Roam install error arrays).
		const posthorseExt = agent.extensions.find((ext) => ext.name === "posthorse");
		assert.ok(posthorseExt !== undefined, "expected posthorse extension on resolved agent");
		const exposedTools = new Set([...toolNames, ...callableNames]);
		for (const tool of posthorseExt.tools ?? []) {
			assert.equal(
				exposedTools.has(tool.name),
				true,
				`expected posthorse tool "${tool.name}" in agent.tools or agent.callable`,
			);
		}
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);

		// Docs read, notes write/read, get_context_remaining, and zero-withheld-tools check.
		harness.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "roam.md", content: "roam-state-v1" },
						{ id: "rw1" },
					),
					fauxToolCall("get_context_remaining", {}, { id: "rc1" }),
					fauxToolCall(
						"codemode",
						{
							code: 'return await tools.pi__docs__tools__read({ doc: "posthorse" });',
						},
						{ id: "rd1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "read", path: "roam.md", limit: 4 },
						{ id: "page1" },
					),
					fauxToolCall(
						"notes",
						{ op: "read", path: "roam.md", offset: 4 },
						{ id: "page2" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("roam ready"),
		]);
		const settled = await harness.ask("Check posthorse in Roam", ctx);
		assert.equal(settled.status, "done");
		const results = harness.results();
		const notesWrite = results.find((item) => item.tool === "notes");
		assert.ok(notesWrite !== undefined);
		assert.equal(notesWrite.isError, false);
		const pages = results.filter(
			(item) => item.tool === "notes" && item.text.startsWith("File:"),
		);
		assert.deepEqual(pages.map((page) => page.text).toSorted(), [
			"File: roam.md (v1, 13 bytes)\n-state-v1\n[Showing chars 5-13 of 13]",
			"File: roam.md (v1, 13 bytes)\nroam\n[Showing chars 1-4 of 13; continue with offset 4]",
		]);
		await roam.api.until(
			list.note,
			(value) =>
				value !== null &&
				"entries" in value &&
				value.entries.some((entry) => entry.path === "roam.md"),
			ctx,
		);
		const original = await roam.api.until(
			active.note,
			(value) => value !== null && "content" in value && value.content === "roam-state-v1",
			ctx,
		);
		const remaining = results.find((item) => item.tool === "get_context_remaining");
		assert.ok(remaining !== undefined);
		assert.equal(remaining.isError, false);
		assert.ok(remaining.text.includes("Context capacity:"));
		assert.match(remaining.text, /Active context usage: [\d,]+ tokens/u);
		const docsResult = results.find((item) => item.tool === "codemode");
		assert.ok(docsResult !== undefined);
		assert.equal(docsResult.isError, false, docsResult.text);
		assert.ok(docsResult.text.includes("Posthorse"), docsResult.text);

		const sections = harness.sections();
		const posthorseSection = sections.get("posthorse");
		assert.ok(posthorseSection !== undefined, "expected posthorse system prompt section");
		assert.ok(posthorseSection.includes("handoff"), posthorseSection);
		assert.ok(posthorseSection.includes("pi__context__tools__search"), posthorseSection);
		assert.ok(posthorseSection.includes("pi__context__tools__read"), posthorseSection);
		assert.equal(posthorseSection.includes("new_context"), false, posthorseSection);
		assert.equal(posthorseSection.includes("use history"), false, posthorseSection);

		// Fork isolation: fork updates roam.md without changing root.
		const rootEntries = (await root.entries({}, 20, undefined, ctx)).items;
		const pageDetails = rootEntries
			.flatMap((entry) => entry.model ?? [])
			.flatMap((message) => {
				if (message.role !== "toolResult" || message.toolName !== "notes") {
					return [];
				}
				const { details } = message;
				return typeof details === "object" && details !== null && "page" in details
					? [details.page]
					: [];
			});
		assert.deepEqual(
			new Set(pageDetails),
			new Set([
				{ offset: 0, end: 4, total: 13 },
				{ offset: 4, end: 13, total: 13 },
			]),
		);
		const forkAt = rootEntries[0]?.id;
		assert.ok(forkAt !== undefined);
		const fork = await root.fork(forkAt, { ownership: { kind: "ownerless" } }, ctx);
		const child = await harness.host.get(
			PosthorseNotes,
			{ ...origin, conversation: roam.harness.conversationKey(fork.id), path: "roam.md" },
			ctx,
		);
		assert.ok(child.note);
		harness.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"notes",
						{ op: "write", path: "roam.md", content: "fork-only" },
						{ id: "fw1" },
					),
					fauxToolCall(
						"codemode",
						{
							code: 'return await tools.notes({ op: "write", content: "plan".repeat(1000), path: "task.md" });',
						},
						{ id: "fc1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("fork done"),
		]);
		const forkSub = await fork.submit({ type: "input", content: "update fork note" }, ctx);
		await forkSub.wait(ctx);
		const forkResults = (await fork.entries({}, 20, undefined, ctx)).items.flatMap(
			(entry) => entry.model ?? [],
		);
		const conversation = roam.harness.conversationKey(fork.id);
		assert.partialDeepStrictEqual(
			forkResults.find((item) => item.role === "toolResult" && item.toolCallId === "fw1"),
			{ details: { conversation } },
		);
		assert.partialDeepStrictEqual(
			forkResults.find((item) => item.role === "toolResult" && item.toolCallId === "fc1"),
			{ details: { calls: [{ subject: { op: "write", path: "task.md", conversation } }] } },
		);
		await roam.api.until(
			child.note,
			(value) => value !== null && "content" in value && value.content === "fork-only",
			ctx,
		);
		assert.deepEqual(active.note.value, original);
		child.release();
		active.release();
		list.release();

		// Restart worker and verify root and fork notes persisted isolated from each other.
		await harness.restart(ctx);
		harness.respond([
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "roam.md" }, { id: "rr1" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("verified root after restart"),
		]);
		await harness.ask("verify note after restart", ctx);
		const readAfterRestart = harness.results().findLast((item) => item.tool === "notes");
		assert.ok(readAfterRestart !== undefined);
		assert.equal(readAfterRestart.isError, false);
		assert.ok(
			readAfterRestart.text.includes("roam-state-v1"),
			`Expected root note content after restart, got: ${readAfterRestart.text}`,
		);
		assert.equal(readAfterRestart.text.includes("fork-only"), false);

		const reopened = await harness.harness(ctx);
		const reopenedFork = await reopened.durable.conversation(fork.id, ctx);
		assert.ok(reopenedFork !== undefined);
		harness.respond([
			fauxAssistantMessage(
				[fauxToolCall("notes", { op: "read", path: "roam.md" }, { id: "fr1" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("verified fork after restart"),
		]);
		const forkReadSub = await reopenedFork.submit(
			{ type: "input", content: "verify fork note after restart" },
			ctx,
		);
		await forkReadSub.wait(ctx);
		const forkEntries = (
			await reopenedFork.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const forkReadText = forkEntries
			.flatMap((entry) => entry.model ?? [])
			.flatMap((message) =>
				message.role === "toolResult" &&
				message.toolName === "notes" &&
				message.toolCallId === "fr1"
					? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
					: [],
			)
			.join("\n");
		assert.ok(
			forkReadText.includes("fork-only"),
			`Expected fork note content, got: ${forkReadText}`,
		);
		assert.equal(forkReadText.includes("roam-state-v1"), false);

		// Verify overflow, threshold, and manual compactions cleanly.
		const reopenedRoot = await reopened.durable.root(ctx);
		// Run overflow first while reserveTokens leaves headroom so threshold does not preempt it.
		await reopenedRoot.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 200,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
		let overflowModelCalls = 0;
		harness.respond([
			() => {
				overflowModelCalls++;
				return fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "prompt is too long: 200000 tokens > 128000 maximum",
				});
			},
			() => {
				overflowModelCalls++;
				return fauxAssistantMessage("ack after overflow rollover");
			},
		]);
		await harness.ask("Trigger overflow", ctx);
		assert.equal(overflowModelCalls, 2);
		const entriesAfterOverflow = (
			await reopenedRoot.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const overflowCompaction = entriesAfterOverflow.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "overflow",
		);
		assert.ok(overflowCompaction !== undefined, "expected Roam overflow compaction entry");
		assert.ok(JSON.stringify(overflowCompaction.model).includes(AUTO_HANDOFF_PREFIX));

		// FAUX_MODELS contextWindow is 128,000, so reserve 118,000 => usable 10,000 (supported minimum).
		await reopenedRoot.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 118_000,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
		let thresholdModelCalls = 0;
		harness.respond([
			() => {
				thresholdModelCalls++;
				return fauxAssistantMessage("ack big input");
			},
			() => {
				thresholdModelCalls++;
				return fauxAssistantMessage("ack after threshold rollover");
			},
		]);
		await harness.ask(`Trigger threshold ${"token ".repeat(8_000)}`, ctx);
		await harness.ask("continue after threshold", ctx);
		assert.equal(thresholdModelCalls, 2);
		const entriesAfterThreshold = (
			await reopenedRoot.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const thresholdCompaction = entriesAfterThreshold.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(thresholdCompaction !== undefined, "expected Roam threshold compaction entry");
		assert.ok(JSON.stringify(thresholdCompaction.model).includes(AUTO_HANDOFF_PREFIX));

		let manualModelCalls = 0;
		harness.respond([
			() => {
				manualModelCalls++;
				return fauxAssistantMessage("roam native manual summary");
			},
		]);
		const compactTaskId = await reopenedRoot.compact("native summary please", ctx);
		await reopened.durable.waitForTask(compactTaskId, ctx);
		assert.equal(manualModelCalls, 1);
		const afterEntries = (
			await reopenedRoot.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const manual = afterEntries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "manual",
		);
		assert.ok(manual !== undefined, "expected Roam manual compaction entry");
		const manualText = JSON.stringify(manual.model);
		assert.ok(manualText.includes("roam native manual summary"));
		assert.equal(manualText.includes(AUTO_HANDOFF_PREFIX), false);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("roam plugin hot reloads cleanly from a temp copy and coexists with a stacked sibling Durable extension", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry, defineExtension, defineTool } = roam.durable;
	const { until } = roam.api;
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-reload-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		const siblingDir = join(tempRoot, "sibling");
		await cp(join(REPO_ROOT, "roam"), siblingDir, { recursive: true });
		await rm(join(siblingDir, "server.ts"));
		await writeFile(
			join(siblingDir, "package.json"),
			JSON.stringify({
				name: "posthorse-test-sibling",
				version: "1.0.0",
				private: true,
				type: "module",
				keywords: ["pi-roam-plugin"],
				peerDependencies: { "@earendil-works/pi-roam": "*" },
			}),
		);
		await writeFile(
			join(siblingDir, "plugin.json"),
			JSON.stringify({
				name: "test.sibling",
				version: "1.0.0",
				title: "Sibling",
				description: "Test sibling Durable extension.",
				default: "on",
			}),
		);
		await writeFile(
			join(siblingDir, "plugin.ts"),
			'import { plugin } from "@earendil-works/pi-roam/v1";\nexport const sibling = plugin("test.sibling");\n',
		);
		await writeFile(
			join(siblingDir, "worker.ts"),
			[
				'import { defineFacet } from "@earendil-works/pi-roam/v1";',
				'import { defineExtension, defineTool } from "@earendil-works/pi-roam/v1/worker";',
				'import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";',
				"export default defineFacet((_host, self) => {",
				'  const ext = defineExtension({ name: "test-sibling", tools: [defineTool({ name: "sibling_ping", direct: true, description: "Ping", parameters: { type: "object", properties: {} }, async execute() { return { output: [{ type: "text", text: "pong" }] }; } })] });',
				"  self.contribute(HarnessPlugins, [ext]);",
				"});",
			].join("\n"),
		);
		assert.equal(typeof defineExtension, "function");
		assert.equal(typeof defineTool, "function");

		const serverPlugins = [pluginCopy, siblingDir, TEST_MODEL_PROVIDER];
		const harnessPlugins = [
			pluginCopy,
			siblingDir,
			builtInPlugin("context"),
			builtInPlugin("providers"),
			builtInPlugin("mentions"),
		];
		server = await testServer({ plugins: serverPlugins }, ctx);
		harness = await testHarness(server, { plugins: harnessPlugins }, ctx);
		const initialOpen = await harness.harness(ctx);
		const initialRoot = await initialOpen.durable.root(ctx);
		const initialAgent = await initialRoot.agent(ctx);
		assert.ok(initialAgent.sections.some((section) => section.key === "posthorse"));
		assert.ok(initialAgent.extensions.some((ext) => ext.name === "test-sibling"));

		// Edit the staged temp copy so hot reload must actually rebuild and swap behavior.
		const workerFile = join(pluginCopy, "roam/worker.ts");
		const worker = await readFile(workerFile, "utf8");
		await writeFile(
			workerFile,
			worker.replace(
				'createDefaultPeerCapabilities("roam")',
				'{ ...createDefaultPeerCapabilities("roam"), sectionKey: "posthorse_reloaded" }',
			),
		);
		await until(server.plugins, (state) => state.dirty.length > 0, ctx);
		await server.apply(ctx);
		await harness.reload(ctx);
		assert.equal(harness.errors.length, 0);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		const agent = await root.agent(ctx);
		assert.ok(agent.extensions.some((ext) => ext.name === "posthorse"));
		assert.ok(agent.extensions.some((ext) => ext.name === "test-sibling"));
		assert.equal(
			agent.sections.some((section) => section.key === "posthorse_reloaded"),
			true,
			"expected reloaded temp copy sectionKey to take effect",
		);
		assert.equal(
			agent.sections.some((section) => section.key === "posthorse"),
			false,
		);

		// Run a real turn exercising the sibling tool and trigger Posthorse automatic rollover.
		await root.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 118_000,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
		let stackedModelCalls = 0;
		harness.respond([
			() => {
				stackedModelCalls++;
				return fauxAssistantMessage([fauxToolCall("sibling_ping", {}, { id: "sp1" })], {
					stopReason: "toolUse",
				});
			},
			() => {
				stackedModelCalls++;
				return fauxAssistantMessage("sibling pong ack");
			},
			() => {
				stackedModelCalls++;
				return fauxAssistantMessage("post-rollover ack");
			},
		]);
		await harness.ask(`Run sibling tool ${"stacked ".repeat(6_000)}`, ctx);
		const siblingResult = harness.results().findLast((item) => item.tool === "sibling_ping");
		await harness.ask("continue after stacked rollover", ctx);
		assert.ok(siblingResult !== undefined, "expected sibling_ping tool result");
		assert.equal(siblingResult.isError, false);
		assert.ok(siblingResult.text.includes("pong"));
		assert.equal(stackedModelCalls, 3);
		const stackedEntries = (await root.entries({ order: "ascending" }, 200, undefined, ctx))
			.items;
		const stackedCompaction = stackedEntries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(
			stackedCompaction !== undefined,
			"expected Posthorse rollover with sibling active",
		);
		assert.ok(JSON.stringify(stackedCompaction.model).includes(AUTO_HANDOFF_PREFIX));
		const afterAgent = await root.agent(ctx);
		assert.ok(afterAgent.extensions.some((ext) => ext.name === "test-sibling"));
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("roam recovery extracts owner text from real inputDraft before clipping and filters out digests, mention expansions, subagent reports, plugin notices, and pi.user continuations", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry } = roam.durable;
	const { ExpandedMention, InputAuthor, inputDraft } = roam.harness;
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-authorship-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		server = await testServer({ plugins: [pluginCopy, TEST_MODEL_PROVIDER] }, ctx);
		harness = await testHarness(
			server,
			{
				plugins: [
					pluginCopy,
					builtInPlugin("context"),
					builtInPlugin("providers"),
					builtInPlugin("mentions"),
				],
			},
			ctx,
		);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		await root.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 118_000,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);

		const personAuthor: unknown = {
			kind: "person",
			person: "person-1",
			name: "Mitch",
		};
		assertRoamValue(roam, InputAuthor, personAuthor);
		const subagentAuthor: unknown = {
			kind: "subagent",
			conversation: "2",
			name: "scout",
			outcome: "answered",
		};
		assertRoamValue(roam, InputAuthor, subagentAuthor);
		const pluginAuthor: unknown = {
			kind: "plugin",
			plugin: "acme.alerts",
			name: "Pager",
		};
		assertRoamValue(roam, InputAuthor, pluginAuthor);

		const longDigest = `CHAT_DIGEST_NOISE ${"digest-chatter ".repeat(120)}`;
		const longMention = `MENTION_EXPANSION_NOISE ${"expanded-file-body ".repeat(120)}`;
		const ownerCorrection = "OWNER_CORRECTION: switch transport to unix socket";
		const expandedMention: unknown = {
			mention: {
				type: "pi.files.file",
				subject: { path: "server.ts" },
				label: "server.ts",
				at: 0,
				end: 9,
				outcome: "expanded",
			},
			content: [{ type: "text", text: longMention }],
		};
		assertRoamValue(roam, ExpandedMention, expandedMention);
		const personDraft = inputDraft(
			personAuthor,
			ownerCorrection,
			[expandedMention],
			undefined,
			{ text: longDigest, messages: 12 },
		);
		const subagentDraft = inputDraft(subagentAuthor, "SUBAGENT_REPORT_MUST_NOT_BE_OWNER", []);
		const pluginDraft = inputDraft(pluginAuthor, "PLUGIN_NOTICE_MUST_NOT_BE_OWNER", []);
		const drawnPluginDraft = inputDraft(
			pluginAuthor,
			"DRAWN_PLUGIN_WEBHOOK_MUST_NOT_BE_OWNER",
			[],
			{ kind: "acme.webhook", data: { event: "deploy" } },
		);

		let modelCalls = 0;
		harness.respond([
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack owner correction");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack subagent");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack plugin");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack drawn plugin");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack continuation");
			},
			() => {
				modelCalls++;
				return fauxAssistantMessage("ack post-rollover");
			},
		]);

		const s1 = await root.submit(personDraft, ctx);
		await s1.wait(ctx);
		const s2 = await root.submit(subagentDraft, ctx);
		await s2.wait(ctx);
		const s3 = await root.submit(pluginDraft, ctx);
		await s3.wait(ctx);
		const s4 = await root.submit(drawnPluginDraft, ctx);
		await s4.wait(ctx);
		const s5 = await root.submit(
			{ type: "input", content: "DURABLE_PI_USER_CONTINUATION_MUST_NOT_BE_OWNER" },
			ctx,
		);
		await s5.wait(ctx);
		const s6 = await root.submit(
			inputDraft(personAuthor, `FINAL_TRIGGER ${"padding ".repeat(6_000)}`, []),
			ctx,
		);
		await s6.wait(ctx);

		assert.equal(modelCalls, 6);
		const entries = (await root.entries({ order: "ascending" }, 200, undefined, ctx)).items;
		const compaction = entries.find(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "threshold",
		);
		assert.ok(compaction !== undefined, "expected automatic Roam threshold compaction");
		const recoveryText = JSON.stringify(compaction.model);
		assert.ok(recoveryText.includes(AUTO_HANDOFF_PREFIX), recoveryText);
		assert.ok(
			recoveryText.includes(ownerCorrection),
			`expected owner correction to survive unclipped, got:\n${recoveryText}`,
		);
		assert.equal(recoveryText.includes("CHAT_DIGEST_NOISE"), false, recoveryText);
		assert.equal(recoveryText.includes("MENTION_EXPANSION_NOISE"), false, recoveryText);
		assert.equal(recoveryText.includes("<sender "), false, recoveryText);
		assert.equal(
			recoveryText.includes("SUBAGENT_REPORT_MUST_NOT_BE_OWNER"),
			false,
			recoveryText,
		);
		assert.equal(recoveryText.includes("PLUGIN_NOTICE_MUST_NOT_BE_OWNER"), false, recoveryText);
		assert.equal(
			recoveryText.includes("DRAWN_PLUGIN_WEBHOOK_MUST_NOT_BE_OWNER"),
			false,
			recoveryText,
		);
		assert.equal(
			recoveryText.includes("DURABLE_PI_USER_CONTINUATION_MUST_NOT_BE_OWNER"),
			false,
			recoveryText,
		);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("post-cut ContextEdit replacement of a Roam plugin input never appears as owner input", async (roam) => {
	const { Harness, MemoryStorage, createRegistry, CompactionEntry } = roam.durable;
	const { InputAuthor, inputDraft } = roam.harness;
	const {
		createPosthorseDurableExtension,
		createDefaultPeerCapabilities,
		buildDurableRecoveryRecord,
	} = roam.posthorse;
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 16_000, maxTokens: 512 }],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const compactionSettings = {
		enabled: true,
		reserveTokens: 200,
		keepRecentTokens: 60,
		backgroundTokens: 0,
	};
	registry.install(
		createPosthorseDurableExtension({
			compaction: compactionSettings,
			roamInputHelpers: roam.harness,
			peer: {
				...createDefaultPeerCapabilities("roam"),
				compaction: { mode: "all" },
			},
		}),
	);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: {
				compaction: compactionSettings,
			},
		},
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await root.configure(
			{ model: { provider: "faux", modelId: "faux-1" } },
			BACKGROUND_CONTEXT,
		);
		const personAuthor: unknown = {
			kind: "person",
			person: "person-1",
			name: "Mitch",
		};
		assertRoamValue(roam, InputAuthor, personAuthor);
		const pluginAuthor: unknown = {
			kind: "plugin",
			plugin: "acme.alerts",
			name: "Pager",
		};
		assertRoamValue(roam, InputAuthor, pluginAuthor);

		faux.setResponses([
			fauxAssistantMessage("ack owner"),
			fauxAssistantMessage("ack plugin 1"),
			fauxAssistantMessage("ack plugin 2"),
			fauxAssistantMessage("ack tail"),
		]);
		const s1 = await root.submit(
			inputDraft(personAuthor, "OWNER_GOAL_MUST_SURVIVE", []),
			BACKGROUND_CONTEXT,
		);
		await s1.wait(BACKGROUND_CONTEXT);
		const s2 = await root.submit(
			inputDraft(pluginAuthor, "PLUGIN_ORIGINAL_TAGGED", []),
			BACKGROUND_CONTEXT,
		);
		await s2.wait(BACKGROUND_CONTEXT);
		const s3 = await root.submit(
			inputDraft(pluginAuthor, "PLUGIN_ORIGINAL_PLAIN", []),
			BACKGROUND_CONTEXT,
		);
		await s3.wait(BACKGROUND_CONTEXT);
		const s4 = await root.submit(
			inputDraft(personAuthor, `KEEP_TAIL ${"tail ".repeat(140)}`, []),
			BACKGROUND_CONTEXT,
		);
		await s4.wait(BACKGROUND_CONTEXT);

		const beforeEntries = (
			await root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
		).items;
		const pluginTaggedEntry = beforeEntries.find((entry) =>
			JSON.stringify(entry.model ?? []).includes("PLUGIN_ORIGINAL_TAGGED"),
		);
		const pluginPlainEntry = beforeEntries.find((entry) =>
			JSON.stringify(entry.model ?? []).includes("PLUGIN_ORIGINAL_PLAIN"),
		);
		assert.ok(pluginTaggedEntry !== undefined, "expected first plugin entry");
		assert.ok(pluginPlainEntry !== undefined, "expected second plugin entry");

		// Post-cut ContextEdit replacements placed AFTER the kept tail entry.
		const editSub = await root.submit(
			{
				type: "write",
				entry: {
					kind: "pi.user",
					edits: [
						{
							target: pluginTaggedEntry.id,
							action: "replace",
							messages: [
								{
									role: "user",
									content: [
										{
											type: "text",
											text: '<sender kind="plugin" plugin="acme.alerts" name="Pager"/> PLUGIN_REPLACEMENT_WITH_TAG',
										},
									],
									timestamp: 9001,
								},
							],
						},
						{
							target: pluginPlainEntry.id,
							action: "replace",
							messages: [
								{
									role: "user",
									content: [
										{ type: "text", text: "PLUGIN_REPLACEMENT_PLAIN_TEXT" },
									],
									timestamp: 9002,
								},
							],
						},
					],
				},
			},
			BACKGROUND_CONTEXT,
		);
		await editSub.wait(BACKGROUND_CONTEXT);

		const compactTaskId = await root.compact(undefined, BACKGROUND_CONTEXT);
		await harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
		const afterEntries = (
			await root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
		).items;
		const compaction = afterEntries.find((entry) => CompactionEntry.is(entry));
		assert.ok(compaction !== undefined, "expected compaction entry");
		const recoveryText = JSON.stringify(compaction.model ?? []);
		assert.ok(recoveryText.includes(AUTO_HANDOFF_PREFIX), recoveryText);
		assert.ok(recoveryText.includes("OWNER_GOAL_MUST_SURVIVE"), recoveryText);
		assert.equal(recoveryText.includes("PLUGIN_REPLACEMENT_WITH_TAG"), false, recoveryText);
		assert.equal(recoveryText.includes("PLUGIN_REPLACEMENT_PLAIN_TEXT"), false, recoveryText);
		assert.equal(recoveryText.includes("PLUGIN_ORIGINAL_TAGGED"), false, recoveryText);
		assert.equal(recoveryText.includes("PLUGIN_ORIGINAL_PLAIN"), false, recoveryText);

		// Text alone is not sender provenance. Only the actual person's entry is trusted.
		const directSummary = buildDurableRecoveryRecord({
			entries: beforeEntries,
			messages: [
				...beforeEntries.flatMap((entry) => entry.model ?? []),
				{
					role: "user",
					content: '<sender kind="person"/> SPOOFED_OWNER',
					timestamp: 500,
				},
			],
			roamInputHelpers: roam.harness,
			notesIndex: undefined,
			historyPointer: "use pi__context__tools__search",
			hostKind: "roam",
		});
		assert.equal(directSummary.includes("SPOOFED_OWNER"), false, directSummary);
		assert.equal(directSummary.includes("PLUGIN_ORIGINAL_TAGGED"), false, directSummary);
		assert.ok(directSummary.includes("OWNER_GOAL_MUST_SURVIVE"), directSummary);
		assert.equal(directSummary.includes("<sender "), false, directSummary);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("PosthorseSettingsKind helpers merge nullable overrides over posthorse.json and validate bounds", async (roam) => {
	const {
		applySettingsPatch,
		Compaction,
		DEFAULT_POSTHORSE_SETTINGS,
		formatPosthorseNumericInput,
		mergeCompactionSettings,
		normalizeSettingsState,
		parsePosthorseNumericInput,
		PosthorseSettingsStateSchema,
		resolveProactiveNewContext,
		StoredPosthorseSettingsStateSchema,
	} = await import("../../roam/own.ts");

	// Legacy persisted documents without proactiveNewContext remain valid and normalize to null.
	const { proactiveNewContext: _omittedProactive, ...legacyStored } = DEFAULT_POSTHORSE_SETTINGS;
	assert.equal(roam.api.checkValue(StoredPosthorseSettingsStateSchema, legacyStored), undefined);
	assert.deepEqual(normalizeSettingsState(legacyStored), DEFAULT_POSTHORSE_SETTINGS);
	assert.equal(resolveProactiveNewContext({}, DEFAULT_POSTHORSE_SETTINGS), false);
	assert.equal(
		resolveProactiveNewContext({ proactiveNewContext: true }, DEFAULT_POSTHORSE_SETTINGS),
		true,
	);
	assert.equal(
		resolveProactiveNewContext(
			{ proactiveNewContext: true },
			applySettingsPatch(DEFAULT_POSTHORSE_SETTINGS, { proactiveNewContext: false }),
		),
		false,
	);
	const fileFallbackWithProactive: FileFallbackValue = {
		enabled: true,
		proactiveNewContext: true,
	};
	assert.deepEqual(mergeCompactionSettings(fileFallbackWithProactive, undefined), {
		enabled: true,
	});

	// All-null overrides preserve file fallback untouched.
	const fileFallback = {
		enabled: true,
		reserveTokens: 64_000,
		keepRecentTokens: 30_000,
		backgroundTokens: 16_000,
		providerSummary: "auto" as const,
		softReminder: { threshold: 0.85, band: { maxTokens: 32_000, fraction: 0.1 } },
	};
	assert.deepEqual(
		mergeCompactionSettings(fileFallback, DEFAULT_POSTHORSE_SETTINGS),
		fileFallback,
	);
	assert.deepEqual(mergeCompactionSettings(fileFallback, undefined), fileFallback);

	// False and 0 override truthy / non-zero file fallbacks; partial band merges with file band.
	const overridden = applySettingsPatch(DEFAULT_POSTHORSE_SETTINGS, {
		enabled: false,
		backgroundTokens: 0,
		softReminderBandMaxTokens: 48_000,
	});
	assert.deepEqual(mergeCompactionSettings(fileFallback, overridden), {
		...fileFallback,
		enabled: false,
		backgroundTokens: 0,
		softReminder: { threshold: 0.85, band: { maxTokens: 48_000, fraction: 0.1 } },
	});

	// Partial band without file fallback does not emit an incomplete band.
	assert.deepEqual(
		mergeCompactionSettings(
			{},
			applySettingsPatch(DEFAULT_POSTHORSE_SETTINGS, {
				softReminderBandMaxTokens: 32_000,
			}),
		),
		{},
	);

	// Schema accepts band fraction 1 (matching posthorse.json 1:1) and rejects 0, >1, and threshold 1.
	assert.equal(
		roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			softReminderBandMaxTokens: 32_000,
			softReminderBandFraction: 1,
		}),
		undefined,
	);
	assert.equal(
		roam.api.checkValue(Compaction, {
			softReminder: { band: { maxTokens: 32_000, fraction: 1 } },
		}),
		undefined,
	);
	assert.notEqual(
		roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			softReminderThreshold: 1,
		}),
		undefined,
	);
	assert.notEqual(
		roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			softReminderBandFraction: 0,
		}),
		undefined,
	);
	assert.notEqual(
		roam.api.checkValue(PosthorseSettingsStateSchema, {
			...DEFAULT_POSTHORSE_SETTINGS,
			softReminderBandFraction: 1.1,
		}),
		undefined,
	);

	// Decimal fraction parser accepts both dot and German decimal comma inputs.
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", "0,9"), {
		ok: true,
		value: 0.9,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", ",85"), {
		ok: true,
		value: 0.85,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandFraction", "0,1"), {
		ok: true,
		value: 0.1,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandFraction", "1,0"), {
		ok: true,
		value: 1,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", "1,0"), {
		ok: false,
		key: "invalidThreshold",
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandFraction", "0,9,1"), {
		ok: false,
		key: "invalidBandFraction",
	});

	// Tiny fractions format without scientific notation and round-trip cleanly through the parser.
	const tinyParsed = parsePosthorseNumericInput("softReminderThreshold", "0.0000001");
	assert.deepEqual(tinyParsed, { ok: true, value: 1e-7 });
	const tinyFormatted = formatPosthorseNumericInput(tinyParsed.value);
	assert.equal(tinyFormatted, "0.0000001");
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", tinyFormatted), {
		ok: true,
		value: 1e-7,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderThreshold", "1e-7"), {
		ok: true,
		value: 1e-7,
	});
	assert.equal(formatPosthorseNumericInput(2.5e-8), "0.000000025");

	// Whole-number token parser accepts consistently grouped EN/DE counts and rejects decimals or mixed/malformed groups.
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "64,000"), {
		ok: true,
		value: 64_000,
	});
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "1,000,000"), {
		ok: true,
		value: 1_000_000,
	});
	assert.deepEqual(parsePosthorseNumericInput("keepRecentTokens", "64.000"), {
		ok: true,
		value: 64_000,
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandMaxTokens", "32\u202f000"), {
		ok: true,
		value: 32_000,
	});
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "64.5"), {
		ok: false,
		key: "invalidNonNegativeInt",
	});
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "64,00"), {
		ok: false,
		key: "invalidNonNegativeInt",
	});
	assert.deepEqual(parsePosthorseNumericInput("reserveTokens", "1,000.000"), {
		ok: false,
		key: "invalidNonNegativeInt",
	});
	assert.deepEqual(parsePosthorseNumericInput("softReminderBandMaxTokens", "0"), {
		ok: false,
		key: "invalidPositiveInt",
	});
});

await test("PosthorseSettingsKind overrides posthorse.json live, supports workspace overrides, persists across restart, and obeys pi.json policy locks", async (roam) => {
	const {
		builtInPlugin,
		ids,
		owner,
		PolicySnapshots,
		TEST_MODEL_PROVIDER,
		testHarness,
		testServer,
		within,
	} = roam.testing;
	const { HarnessSettings, HeldThings } =
		await import("@earendil-works/pi-roam/v1/worker/harness");
	const { makeThing, OneThing, ServerRuntime, Things } =
		await import("@earendil-works/pi-roam/v1/server");
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-native-settings-"));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(plugin);
		server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
		const principal = await owner(server, ctx);

		// Seeded global Posthorse settings thing exists with all-null defaults.
		const seed = await server.host.root(async (rootCtx) => {
			const one = await rootCtx.get(OneThing, { kind: PosthorseSettingsKind.name });
			const id = await roam.api.until(
				one.thing,
				(value) => value !== "",
				within("Posthorse settings seed", rootCtx),
			);
			const workspace = await (await rootCtx.get(Things, {})).pi({}, rootCtx);
			return { workspace, thing: ids.thing(id, PosthorseSettingsKind) };
		}, ctx);

		// Write posthorse.json fallback and verify seeded fileFallback + worker pick it up live.
		const configPath = join(server.dataDir, "posthorse.json");
		const fileCompaction = {
			enabled: true,
			reserveTokens: 64_000,
			keepRecentTokens: 30_000,
			backgroundTokens: 4_000,
			providerSummary: "prefix" as const,
			softReminder: { threshold: 0.85, band: { maxTokens: 32_000, fraction: 0.1 } },
		};
		await writeFile(configPath, JSON.stringify({ compaction: fileCompaction }));
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
		await config.check(ctx);

		await server.host.root(
			async (rootCtx) => {
				const ref = await rootCtx.get(PosthorseSettingsKind.contract, seed);
				assert.equal(ref.name.value, "Posthorse settings");
				const read = roam.api.withTicks(ref, "read");
				assert.ok(read);
				assert.equal(read.enabled.value, null);
				assert.equal(read.reserveTokens.value, null);
				assert.equal(read.hostDefaults.value.enabled, true);
				assert.equal(
					read.hostDefaults.value.reserveTokens,
					roam.durable.DEFAULT_COMPACTION_POLICY.reserveTokens,
				);
				assert.equal(
					read.hostDefaults.value.keepRecentTokens,
					roam.durable.DEFAULT_COMPACTION_POLICY.keepRecentTokens,
				);
				assert.equal(
					read.hostDefaults.value.backgroundTokens,
					roam.durable.DEFAULT_COMPACTION_POLICY.backgroundTokens,
				);
				assert.equal(
					read.hostDefaults.value.softReminderThreshold,
					"providerSummary" in roam.durable.DEFAULT_COMPACTION_POLICY ? 0.9 : undefined,
				);
				assert.equal(
					read.hostDefaults.value.supportsAutoProviderSummary,
					Reflect.get(roam.durable, "SUPPORTS_AUTO_PROVIDER_SUMMARY") === true,
				);
				await roam.api.until(
					read.fileFallback,
					(value) => value.reserveTokens === 64_000,
					within("file fallback on seed", rootCtx),
				);
			},
			ctx,
			{ principal },
		);

		harness = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
			ctx,
		);
		await harness.harness(ctx);
		await harness.held(
			seed.thing,
			(held) => held.granted.has("read"),
			within("inherited Posthorse settings", ctx),
		);
		const settings = await harness.host.registry(HarnessSettings, ctx);
		await roam.api.until(
			settings,
			(value) => value.compaction?.reserveTokens === 64_000,
			within("file fallback applied", ctx),
		);

		// Explicit edits on seeded Posthorse settings override posthorse.json live without restart.
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure(
					{
						enabled: false,
						reserveTokens: 48_000,
						backgroundTokens: 0,
						softReminderBandMaxTokens: 16_000,
					},
					rootCtx,
				);
			},
			ctx,
			{ principal },
		);
		const overridden = await roam.api.until(
			settings,
			(value) =>
				value.compaction?.reserveTokens === 48_000 &&
				value.compaction.enabled === false &&
				value.compaction.backgroundTokens === 0,
			within("seed override applied", ctx),
		);
		assert.equal(overridden.compaction?.keepRecentTokens, 30_000);
		if ("providerSummary" in roam.durable.DEFAULT_COMPACTION_POLICY) {
			assert.partialDeepStrictEqual(overridden.compaction, {
				providerSummary: "prefix",
				softReminder: { threshold: 0.85, band: { maxTokens: 16_000, fraction: 0.1 } },
			});
		}

		// Resetting individual fields to null falls back to posthorse.json live while keeping other overrides.
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ enabled: null, reserveTokens: null }, rootCtx);
			},
			ctx,
			{ principal },
		);
		await roam.api.until(
			settings,
			(value) =>
				value.compaction?.reserveTokens === 64_000 &&
				value.compaction.enabled === true &&
				value.compaction.backgroundTokens === 0,
			within("partial reset fallback", ctx),
		);

		// Workspace override takes precedence over the global seed; revoking it falls back to seed.
		const sessionWorkspace = harness.workspace;
		const sessionId = harness.session;
		const { thing: childThing } = await server.host.root(
			async (rootCtx) =>
				makeThing(
					await rootCtx.get(Things, {}),
					PosthorseSettingsKind,
					{
						workspace: sessionWorkspace,
						name: "Workspace Posthorse",
						input: { reserveTokens: 24_000, keepRecentTokens: 12_000 },
						by: { kind: "person", person: principal.person },
					},
					rootCtx,
				),
			ctx,
		);
		await harness.held(
			childThing,
			(held) => held.granted.has("read"),
			within("child Posthorse settings", ctx),
		);
		await roam.api.until(
			settings,
			(value) =>
				value.compaction?.reserveTokens === 24_000 &&
				value.compaction.keepRecentTokens === 12_000 &&
				value.compaction.backgroundTokens === 4_000,
			within("child override active", ctx),
		);

		const holding = await harness.host.registry(HeldThings, ctx);
		await server.host.root(
			async (rootCtx) => {
				const share = roam.api.withTicks(
					await rootCtx.get(roam.api.Workspace, { workspace: sessionWorkspace }),
					"share",
				);
				assert.ok(share);
				await share.setRole(
					{
						thing: childThing,
						party: { kind: "agent", session: sessionId },
						role: "none",
					},
					rootCtx,
				);
			},
			ctx,
			{ principal },
		);
		await roam.api.until(
			holding,
			(value) =>
				value?.things
					.get(PosthorseSettingsKind.name)
					?.some((candidate) => candidate.thing === childThing) !== true,
			within("revoked child settings", ctx),
		);
		await roam.api.until(
			settings,
			(value) =>
				value.compaction?.reserveTokens === 64_000 &&
				value.compaction.backgroundTokens === 0,
			within("reverted to seed settings", ctx),
		);

		// Persisted overrides survive a server restart.
		await harness.close(ctx);
		harness = undefined;
		server = await server.restart(ctx);
		const restartedConfig = (await server.host.registry(ServerRuntime, ctx)).value.config;
		await server.host.root(
			async (rootCtx) => {
				const read = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"read",
				);
				assert.ok(read);
				assert.equal(read.backgroundTokens.value, 0);
				assert.equal(read.softReminderBandMaxTokens.value, 16_000);
				assert.equal(read.reserveTokens.value, null);
			},
			ctx,
			{ principal },
		);

		// pi.json policy value push and lock withhold edit, block conflicting writes at commit,
		// and never transiently leak posthorse.json fallback into a running worker while gating.
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ enabled: false, reserveTokens: 48_000 }, rootCtx);
			},
			ctx,
			{ principal },
		);
		harness = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("providers"), builtInPlugin("mentions")] },
			ctx,
		);
		await harness.harness(ctx);
		const lockedSettings = await harness.host.registry(HarnessSettings, ctx);
		await roam.api.until(
			lockedSettings,
			(value) =>
				value.compaction?.enabled === false && value.compaction.reserveTokens === 48_000,
			within("pre-lock seed applied", ctx),
		);
		const observedDuringLock: Array<{
			readonly enabled?: boolean | undefined;
			readonly reserveTokens?: number | undefined;
		}> = [];
		const settingsWatch = await lockedSettings.watch(ctx);
		try {
			settingsWatch.start(async (call) => {
				if (call.kind === "value") {
					observedDuringLock.push({
						enabled: call.value.compaction?.enabled,
						reserveTokens: call.value.compaction?.reserveTokens,
					});
				}
			});
			const policyValue = {
				enabled: false,
				reserveTokens: 50_000,
				providerSummary: "window" as const,
			};
			const kinds = { [PosthorseSettingsKind.name]: { value: policyValue, lock: true } };
			await writeFile(join(server.dataDir, "pi.json"), JSON.stringify({ kinds }), {
				mode: 0o600,
			});
			// Reconcile explicitly: the test observes the live policy transition, not OS file watching.
			await restartedConfig.check(ctx);
			await roam.api.until(
				await server.host.registry(PolicySnapshots, ctx),
				(now) => now?.locked.has(PosthorseSettingsKind.name) === true,
				within("Posthorse policy lock", ctx),
			);
			await roam.api.until(
				lockedSettings,
				(value) =>
					value.compaction?.enabled === false &&
					value.compaction.reserveTokens === 50_000,
				within("locked policy applied to worker", ctx),
			);
		} finally {
			await settingsWatch.stop();
		}
		assert.equal(
			observedDuringLock.some(
				(entry) => entry.enabled === true || entry.reserveTokens === 64_000,
			),
			false,
			`Unexpected transient posthorse.json fallback during lock apply: ${JSON.stringify(observedDuringLock)}`,
		);
		await server.host.root(
			async (rootCtx) => {
				const ref = await rootCtx.get(PosthorseSettingsKind.contract, seed);
				assert.equal(roam.api.withTicks(ref, "edit"), undefined);
				const read = roam.api.withTicks(ref, "read");
				assert.ok(read);
				assert.equal(read.enabled.value, false);
				assert.equal(read.reserveTokens.value, 50_000);
				assert.equal(read.providerSummary.value, "window");
				assert.equal(read.backgroundTokens.value, 0);
			},
			ctx,
			{ principal },
		);
		await server.host.root(async (rootCtx) => {
			const edit = roam.api.withTicks(
				await rootCtx.get(PosthorseSettingsKind.contract, seed),
				"edit",
			);
			assert.ok(edit);
			await assert.rejects(edit.configure({ reserveTokens: 1_000 }, rootCtx), {
				code: "forbidden",
			});
		}, ctx);

		// Settled lock with Global seed unreadable (role: none) clears a withdrawn workspace override
		// and applies the locked policy without leaking posthorse.json.
		await rm(join(server.dataDir, "pi.json"), { force: true });
		await restartedConfig.check(ctx);
		await roam.api.until(
			await server.host.registry(PolicySnapshots, ctx),
			(now) => now?.locked.has(PosthorseSettingsKind.name) !== true,
			within("Posthorse policy unlocked", ctx),
		);
		const lockedWorkspace = harness.workspace;
		const lockedSessionId = harness.session;
		const { thing: overrideThing } = await server.host.root(
			async (rootCtx) =>
				makeThing(
					await rootCtx.get(Things, {}),
					PosthorseSettingsKind,
					{
						workspace: lockedWorkspace,
						name: "Withdrawn Override",
						input: { enabled: true, reserveTokens: 24_000 },
						by: { kind: "person", person: principal.person },
					},
					rootCtx,
				),
			ctx,
		);
		await harness.held(
			overrideThing,
			(held) => held.granted.has("read"),
			within("override thing active before lock", ctx),
		);
		await roam.api.until(
			lockedSettings,
			(value) =>
				value.compaction?.enabled === true && value.compaction.reserveTokens === 24_000,
			within("workspace override applied before lock", ctx),
		);
		await server.host.root(
			async (rootCtx) => {
				const share = roam.api.withTicks(
					await rootCtx.get(roam.api.Workspace, { workspace: seed.workspace }),
					"share",
				);
				assert.ok(share);
				await share.setRole(
					{
						thing: seed.thing,
						party: { kind: "agent", session: lockedSessionId },
						role: "none",
					},
					rootCtx,
				);
			},
			ctx,
			{ principal },
		);
		const lockOnly = {
			[PosthorseSettingsKind.name]: {
				value: { enabled: false, reserveTokens: 50_000 },
				lock: true,
			},
		};
		await writeFile(join(server.dataDir, "pi.json"), JSON.stringify({ kinds: lockOnly }), {
			mode: 0o600,
		});
		await restartedConfig.check(ctx);
		await roam.api.until(
			await server.host.registry(PolicySnapshots, ctx),
			(now) => now?.locked.has(PosthorseSettingsKind.name) === true,
			within("Posthorse policy re-locked", ctx),
		);
		const lockedHolding = await harness.host.registry(HeldThings, ctx);
		await roam.api.until(
			lockedHolding,
			(value) => (value?.things.get(PosthorseSettingsKind.name)?.length ?? 0) === 0,
			within("withdrawn override and unreadable seed", ctx),
		);
		const enforced = await roam.api.until(
			lockedSettings,
			(value) =>
				value.compaction?.enabled === false && value.compaction.reserveTokens === 50_000,
			within("locked policy clears withdrawn override", ctx),
		);
		assert.equal(enforced.compaction?.keepRecentTokens, undefined);

		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("worker thingHarness ready() stays pending while policy fallback is held and resolves once settled", async (roam) => {
	const { api } = roam;
	const { ids, testServer } = roam.testing;
	const { AgentKind } = await import("@earendil-works/pi-roam/v1/sessions");
	const { HarnessPlugins, HarnessSettings, SessionHarness, ThingHarnessParts } =
		await import("@earendil-works/pi-roam/v1/worker/harness");
	const { PosthorseFileSettings, PosthorseSettingsKind } = await import("../../roam/own.ts");
	const { default: workerFacet } = await import("../../roam/worker.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-hold-"));
	const bounded = createBoundedContext();
	const ctx = bounded.context;
	const workspaceId = ids.workspace("hold-test");
	const agentThingId = ids.thing("hold-agent", AgentKind);
	let objects: Parameters<NonNullable<ThingHarness["part"]>>[1] | undefined;
	let setCompaction:
		| ((next: {
				readonly enabled?: boolean;
				readonly reserveTokens?: number;
				readonly backgroundTokens?: number;
		  }) => void)
		| undefined;
	let setFallback:
		| ((
				next:
					| { readonly kind: "hold" }
					| {
							readonly kind: "apply";
							readonly compaction: { enabled?: boolean; reserveTokens?: number };
					  },
		  ) => void)
		| undefined;
	let server: TestServer | undefined;
	try {
		server = await testServer(
			{
				dataDir: tempRoot,
				plugins: [],
				facets: [
					{
						name: "pi.harness",
						facet: api.defineFacet((registry) => {
							api.contribute(registry, "test.harness.objects", (part) => {
								objects = {
									here: part.get(api.Workspace, { workspace: workspaceId }),
									agent: part.get(AgentKind.contract, {
										workspace: workspaceId,
										thing: agentThingId,
									}),
									given: async () => "not-given" as const,
								};
							});
							registry.serve(HarnessPlugins, {
								compose: (table, context) =>
									api.collectedByKey(
										table,
										(item) => item.name,
										(conflict) => context.report(conflict),
									),
							});
							registry.serve(HarnessSettings, {
								compose: (table) => {
									const compaction = table.find(
										(item) => item.value.compaction !== undefined,
									)?.value.compaction;
									return compaction === undefined ? {} : { compaction };
								},
							});
							registry.serve(SessionHarness, {
								compose: () => undefined,
							});
							registry.serve(ThingHarnessParts, {
								compose: (table, context) =>
									api.collectedByKey(
										table,
										(entry) => entry.kind,
										(conflict) => context.report(conflict),
									),
							});
						}),
					},
					{
						name: "posthorse.server",
						facet: api.defineFacet((registry) => {
							registry.serve(
								PosthorseFileSettings,
								(_params, _principal, _admitted, own) => {
									const compactionState = own.writable<{
										readonly enabled?: boolean;
										readonly reserveTokens?: number;
										readonly backgroundTokens?: number;
									}>({});
									const fallbackState = own.writable<
										| { readonly kind: "hold" }
										| {
												readonly kind: "apply";
												readonly compaction: {
													readonly enabled?: boolean;
													readonly reserveTokens?: number;
												};
										  }
									>({
										kind: "apply",
										compaction: { enabled: true, reserveTokens: 24_000 },
									});
									setCompaction = (next) => {
										compactionState.set(next);
									};
									setFallback = (next) => {
										fallbackState.set(next);
									};
									return {
										compaction: own.derive(
											[compactionState],
											([value]) => value,
										),
										fallback: own.derive([fallbackState], ([value]) => value),
									};
								},
								{ admit: () => api.constant(api.allow({})) },
							);
						}),
					},
					{ name: "posthorse", facet: workerFacet },
				],
			},
			ctx,
		);

		const parts = await server.host.registry(ThingHarnessParts, ctx);
		await api.until(parts, (table) => table.has(PosthorseSettingsKind.name), ctx);
		const entry = parts.value.get(PosthorseSettingsKind.name)?.value;
		assert.ok(entry?.part);
		assert.ok(objects);

		// Establish an active compaction setting before entering a policy hold.
		const settings = await server.host.registry(HarnessSettings, ctx);
		await api.until(
			settings,
			(value) =>
				value.compaction?.enabled === true && value.compaction.reserveTokens === 24_000,
			ctx,
		);
		const initial = entry.part([], objects);
		assert.ok(initial.ready);
		await initial.ready(ctx);

		// Enter a policy hold and synchronize on the worker receiving the hold state.
		assert.ok(setFallback);
		setFallback({ kind: "hold" });
		await server.host.root(async (rootCtx) => {
			const fileRef = await rootCtx.get(PosthorseFileSettings, {});
			await api.until(fileRef.fallback, (value) => value.kind === "hold", rootCtx);
		}, ctx);

		// Re-apply an empty holding while policy fallback is held.
		const withdrawn = entry.part([], objects);
		const ready = withdrawn.ready;
		assert.ok(ready);

		let readySettled = false;
		const readyPromise = (async () => {
			await ready(ctx);
			readySettled = true;
		})();

		// Synchronize through a real Chord watch barrier on PosthorseFileSettings (no fixed timer).
		assert.ok(setCompaction);
		setCompaction({ backgroundTokens: 4_000 });
		await server.host.root(async (rootCtx) => {
			const fileRef = await rootCtx.get(PosthorseFileSettings, {});
			await api.until(
				fileRef.compaction,
				(value) => value.backgroundTokens === 4_000,
				rootCtx,
			);
		}, ctx);
		assert.equal(
			readySettled,
			false,
			"ready() must remain pending while policy fallback is held",
		);
		assert.equal(settings.value.compaction?.enabled, true);
		assert.equal(settings.value.compaction.reserveTokens, 24_000);

		// Release the hold and verify ready() resolves with the settled locked compaction policy.
		setFallback({
			kind: "apply",
			compaction: { enabled: false, reserveTokens: 50_000 },
		});
		await readyPromise;
		assert.equal(readySettled, true);
		assert.equal(settings.value.compaction.enabled, false);
		assert.equal(settings.value.compaction.reserveTokens, 50_000);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(undefined, server, bounded, tempRoot);
	}
});

await test("PosthorseContextControl runs /new-context and /rollover without LLM calls while leaving /compact native", async (roam) => {
	const { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } = roam.testing;
	const { CompactionEntry, ResetEntry } = roam.durable;
	const { PosthorseContextControl } = await import("../../roam/own.ts");
	const { messages } = await import("../../roam/messages.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-ctx-cmd-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext(60_000);
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		server = await testServer({ plugins: [pluginCopy, TEST_MODEL_PROVIDER] }, ctx);
		harness = await testHarness(
			server,
			{
				plugins: [
					pluginCopy,
					builtInPlugin("context"),
					builtInPlugin("providers"),
					builtInPlugin("mentions"),
				],
			},
			ctx,
		);
		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		const origin = {
			session: harness.session,
			conversation: roam.harness.conversationKey(root.id),
		};
		const controlRef = await harness.host.get(PosthorseContextControl, origin, ctx);
		const control = roam.api.withTicks(controlRef, "configure");
		assert.ok(control !== undefined, "expected configure tick on PosthorseContextControl");
		const absent: unknown = "999999";
		assertRoamValue(roam, roam.harness.ConversationKey, absent);
		const missingRef = await harness.host.get(
			PosthorseContextControl,
			{ ...origin, conversation: absent },
			ctx,
		);
		const missing = roam.api.withTicks(missingRef, "configure");
		assert.ok(missing);
		await assert.rejects(
			() => missing.newContext({}, ctx),
			(error: unknown) => {
				assert.ok(roam.api.isChordError(error, "invalid"));
				assert.deepEqual(error.details, { message: messages.message("noConversation") });
				return true;
			},
		);

		// 1. Fresh conversation: newContext reports already-fresh without writing a reset; rollover refuses.
		assert.equal(await control.newContext({}, ctx), "already-fresh");
		const initialEntries = (await root.entries({ order: "ascending" }, 100, undefined, ctx))
			.items;
		assert.equal(
			initialEntries.some((entry) => ResetEntry.is(entry)),
			false,
		);
		await assert.rejects(() => control.rollover({}, ctx), /context is already fresh/iu);

		// 2. Build a multi-turn conversation with an active task note so rollover has an earlier cut.
		await root.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 16_384,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
		let modelCalls = 0;
		harness.respond([
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"notes",
							{ op: "write", path: "plan.md", content: "Ship Roam context commands" },
							{ id: "n1" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Saved plan note. ${"detail ".repeat(120)}`);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Second turn done. ${"recent ".repeat(120)}`);
			},
		]);
		await harness.ask("First turn: save plan.md with the goal", ctx);
		await harness.ask("Second turn: continue working on tests", ctx);
		await root.waitForIdle(ctx);
		assert.equal(modelCalls, 3);

		// 3. Manual /rollover produces Posthorse's zero-LLM recovery record and preserves the recent tail.
		assert.equal(await control.rollover({}, ctx), "rolled-over");
		assert.equal(modelCalls, 3, "rollover must not invoke the model");
		const entriesAfterRollover = (
			await root.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const manualRollover = entriesAfterRollover.findLast(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "manual",
		);
		assert.ok(manualRollover !== undefined, "expected manual compaction entry from rollover");
		const rolloverText = JSON.stringify(manualRollover.model);
		assert.ok(rolloverText.includes(AUTO_HANDOFF_PREFIX));
		assert.ok(rolloverText.includes("plan.md"));
		assert.ok(rolloverText.includes("First turn: save plan.md with the goal"));
		const contextAfterRollover = await root.context(ctx);
		assert.ok(
			contextAfterRollover.messages.some(
				(message) =>
					message.role === "assistant" &&
					JSON.stringify(message.content).includes("Second turn done."),
			),
			"rollover must keep recent tail messages",
		);

		// 4. Repeating /rollover immediately with no new messages after the checkpoint refuses cleanly.
		await assert.rejects(
			() => control.rollover({}, ctx),
			/no new messages follow the last checkpoint/iu,
		);

		// 5. Ordinary /compact stays native and still calls the model summarizer.
		harness.respond([
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Third turn output. ${"extra ".repeat(120)}`);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage("Native manual summary preserved");
			},
		]);
		await harness.ask("Third turn before native compact", ctx);
		await root.waitForIdle(ctx);
		const compactTask = await root.compact("Keep decisions", ctx);
		await open.durable.waitForTask(compactTask, ctx);
		assert.equal(modelCalls, 5, "ordinary /compact must still invoke native summarization");
		const entriesAfterCompact = (
			await root.entries({ order: "ascending" }, 200, undefined, ctx)
		).items;
		const nativeCompact = entriesAfterCompact.findLast(
			(entry) => CompactionEntry.is(entry) && entry.data.reason === "manual",
		);
		assert.ok(nativeCompact !== undefined);
		const nativeCompactText = JSON.stringify(nativeCompact.model);
		assert.ok(nativeCompactText.includes("Native manual summary preserved"));
		assert.equal(nativeCompactText.includes(AUTO_HANDOFF_PREFIX), false);

		// 6. /new-context with active task notes writes pi.reset carrying EMPTY_HANDOFF + note pointer.
		assert.equal(await control.newContext({}, ctx), "reset");
		assert.equal(modelCalls, 5, "newContext must not invoke the model");
		const contextAfterReset = await root.context(ctx);
		assert.equal(contextAfterReset.head?.kind, ResetEntry.kind);
		const nonSystemAfterReset = contextAfterReset.messages.filter(
			(message) => message.role !== "system",
		);
		assert.equal(nonSystemAfterReset.length, 1);
		const resetHandoffText = JSON.stringify(nonSystemAfterReset[0]);
		assert.ok(resetHandoffText.includes(EMPTY_HANDOFF));
		assert.ok(resetHandoffText.includes("plan.md"));
		assert.equal(await control.newContext({}, ctx), "already-fresh");

		// 7. Unsupported usable budget: /rollover declines without falling back to native LLM summarization.
		await root.configure(
			{
				compaction: {
					enabled: true,
					reserveTokens: 120_000,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
			ctx,
		);
		harness.respond([
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"notes",
							{ op: "write", path: "plan.md", content: "" },
							{ id: "n-clear" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Cleared plan note. ${"body ".repeat(140)}`);
			},
			() => {
				modelCalls += 1;
				return fauxAssistantMessage(`Another turn. ${"body ".repeat(140)}`);
			},
		]);
		await harness.ask("Clear plan.md", ctx);
		await harness.ask("Second turn under unsupported budget", ctx);
		await root.waitForIdle(ctx);
		const callsBeforeUnsupportedRollover = modelCalls;
		await assert.rejects(
			() => control.rollover({}, ctx),
			/not supported for this model budget/iu,
		);
		assert.equal(
			modelCalls,
			callsBeforeUnsupportedRollover,
			"unsupported rollover must never delegate to native LLM summarization",
		);

		// 8. /new-context with no active task notes writes a plain pi.reset with no user handoff message.
		assert.equal(await control.newContext({}, ctx), "reset");
		const contextAfterPlainReset = await root.context(ctx);
		assert.equal(contextAfterPlainReset.head?.kind, ResetEntry.kind);
		assert.deepEqual(
			contextAfterPlainReset.messages.filter((message) => message.role !== "system"),
			[],
		);
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("proactiveNewContext opt-in exposes new_context live without disturbing pi.context default", async (roam) => {
	const { builtInPlugin, ids, owner, TEST_MODEL_PROVIDER, testHarness, testServer, within } =
		roam.testing;
	const { OneThing, ServerRuntime, Things } = await import("@earendil-works/pi-roam/v1/server");
	const { HarnessPlugins } = await import("@earendil-works/pi-roam/v1/worker/harness");
	const { ResetEntry } = roam.durable;
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	const tempRoot = await mkdtemp(join(tmpdir(), "posthorse-roam-proactive-"));
	const pluginCopy = join(tempRoot, "posthorse");
	const bounded = createBoundedContext(60_000);
	const ctx = bounded.context;
	let server: TestServer | undefined;
	let harness: TestHarness | undefined;
	try {
		await stagePluginCopy(pluginCopy);
		server = await testServer({ plugins: [pluginCopy, TEST_MODEL_PROVIDER] }, ctx);
		const principal = await owner(server, ctx);
		const seed = await server.host.root(async (rootCtx) => {
			const one = await rootCtx.get(OneThing, { kind: PosthorseSettingsKind.name });
			const id = await roam.api.until(
				one.thing,
				(value) => value !== "",
				within("Posthorse settings seed", rootCtx),
			);
			const workspace = await (await rootCtx.get(Things, {})).pi({}, rootCtx);
			return {
				workspace,
				thing: ids.thing(id, PosthorseSettingsKind),
			};
		}, ctx);
		harness = await testHarness(
			server,
			{
				plugins: [
					pluginCopy,
					builtInPlugin("context"),
					builtInPlugin("providers"),
					builtInPlugin("mentions"),
				],
			},
			ctx,
		);

		const open = await harness.harness(ctx);
		const root = await open.durable.root(ctx);
		await harness.held(seed.thing, (held) => held.granted.has("read"), ctx);

		// Default (off): pi.context's handoff stays active and new_context is not registered.
		const defaultAgent = await root.agent(ctx);
		const defaultTools = new Set(defaultAgent.tools.map((tool) => tool.name));
		assert.equal(defaultTools.has("handoff"), true);
		assert.equal(defaultTools.has("new_context"), false);

		harness.respond([fauxAssistantMessage("default check")]);
		await harness.ask("Check default guidance", ctx);
		const defaultSection = harness.sections().get("posthorse") ?? "";
		assert.match(defaultSection, /handoff is only when the person asks for a fresh context/u);
		assert.doesNotMatch(defaultSection, /new_context is an optional clean reset/u);

		// Opt in live via PosthorseSettingsKind: new_context appears without restarting the worker.
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ proactiveNewContext: true }, rootCtx);
			},
			ctx,
			{ principal },
		);
		const pluginsRegistry = await harness.host.registry(HarnessPlugins, ctx);
		await roam.api.until(
			pluginsRegistry,
			(plugins) =>
				plugins
					.get("posthorse")
					?.value.tools?.some((tool) => tool.name === "new_context") === true,
			ctx,
		);
		const enabledAgent = await root.agent(ctx);
		const enabledTools = new Set(enabledAgent.tools.map((tool) => tool.name));
		assert.equal(enabledTools.has("new_context"), true);
		assert.equal(enabledTools.has("handoff"), true, "pi.context handoff remains untouched");

		harness.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"new_context",
						{ handoff: "Continue with proactive reset state" },
						{ id: "nc1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("continued in fresh window"),
		]);
		const settled = await harness.ask("Use proactive new_context", ctx);
		assert.equal(settled.status, "done");
		const enabledSection = harness.sections().get("posthorse") ?? "";
		assert.match(enabledSection, /new_context is an optional clean reset/u);
		const contextAfterToolReset = await root.context(ctx);
		assert.equal(contextAfterToolReset.head?.kind, ResetEntry.kind);
		assert.ok(
			JSON.stringify(contextAfterToolReset.messages).includes(
				"Continue with proactive reset state",
			),
		);

		// posthorse.json fallback also works when PosthorseSettings leaves proactiveNewContext unset,
		// and explicit false on PosthorseSettings overrides posthorse.json live.
		await writeFile(
			join(server.dataDir, "posthorse.json"),
			JSON.stringify({ proactiveNewContext: true }),
		);
		const { config } = (await server.host.registry(ServerRuntime, ctx)).value;
		await config.check(ctx);
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ proactiveNewContext: null }, rootCtx);
			},
			ctx,
			{ principal },
		);
		assert.equal(
			(await root.agent(ctx)).tools.some((tool) => tool.name === "new_context"),
			true,
			"file fallback should keep proactiveNewContext enabled while override is null",
		);
		await server.host.root(
			async (rootCtx) => {
				const edit = roam.api.withTicks(
					await rootCtx.get(PosthorseSettingsKind.contract, seed),
					"edit",
				);
				assert.ok(edit);
				await edit.configure({ proactiveNewContext: false }, rootCtx);
			},
			ctx,
			{ principal },
		);
		await roam.api.until(
			pluginsRegistry,
			(plugins) =>
				plugins
					.get("posthorse")
					?.value.tools?.some((tool) => tool.name === "new_context") !== true,
			ctx,
		);
		const disabledAgent = await root.agent(ctx);
		assert.equal(
			disabledAgent.tools.some((tool) => tool.name === "new_context"),
			false,
		);
		assert.equal(
			disabledAgent.tools.some((tool) => tool.name === "handoff"),
			true,
		);
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await teardownRoamTest(harness, server, bounded, tempRoot);
	}
});

await test("Roam claims a scheduled rollover again when Durable re-enters selection", async () => {
	const { manualRolloverClaim } = await import("../../roam/worker.ts");
	const token = `posthorse:rollover:${crypto.randomUUID()}`;
	const pending = { conversationId: 1, claimed: false };
	const pendingTokens = new Map([[token, pending]]);
	const claim = manualRolloverClaim(pendingTokens);
	const compaction = { reason: "manual" as const, instructions: token };
	assert.equal(claim(compaction, { conversationId: 1 }), true);
	assert.equal(pending.claimed, true);
	assert.equal(claim(compaction, { conversationId: 2 }), false);
	assert.equal(claim({ ...compaction, reason: "threshold" }, { conversationId: 1 }), false);
	assert.equal(claim(compaction, { conversationId: 1 }), true);
	pendingTokens.delete(token);
	assert.equal(claim(compaction, { conversationId: 1 }), false);
});

await test("Roam's fallback budget estimates assistant media, including empty video previews", async () => {
	const { estimateMessageTokens } = await import("../../roam/worker.ts");
	const imageEstimate = Math.ceil(ESTIMATED_IMAGE_CHARS / 3.5);
	const parts = [
		[{ type: "image", data: "", mimeType: "image/png" }, imageEstimate],
		[{ type: "audio", durationSec: 2 }, 64],
		[{ type: "document", pageCount: 2 }, 1120],
		[{ type: "video", durationSec: 90, options: { startSec: 0, endSec: 0 } }, imageEstimate],
		[{ type: "video", durationSec: 90, options: { layers: [] } }, imageEstimate],
		[{ type: "video", durationSec: 2, options: { resolution: "low" } }, 196],
	] as const;
	for (const [part, expected] of parts) {
		// The official SDK does not declare these blocks in AssistantMessage; restored
		// context can nevertheless contain newer media kinds.
		assert.equal(
			Reflect.apply(estimateMessageTokens, undefined, [
				{ ...fauxAssistantMessage(""), content: [part] },
			]),
			expected,
			JSON.stringify(part),
		);
		if (part.type === "video") {
			assert.equal(
				Reflect.apply(estimateMessageTokens, undefined, [
					{ role: "user", timestamp: 1, content: [part] },
				]),
				expected,
				JSON.stringify(part),
			);
		}
	}
});

await test("Roam's fallback budget tolerates absent or unserializable tool metadata", async () => {
	const { estimateMessageTokens } = await import("../../roam/worker.ts");
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	const tool = fauxToolCall("notes", {});
	for (const args of [undefined, circular, { tally: 1n }]) {
		assert.equal(
			Reflect.apply(estimateMessageTokens, undefined, [
				{ ...fauxAssistantMessage(""), content: [{ ...tool, arguments: args }] },
			]),
			2,
		);
	}
	const tools = [circular];
	assert.equal(
		Reflect.apply(estimateMessageTokens, undefined, [
			{ role: "system", content: "settings", timestamp: 1, toolsAdded: tools },
		]),
		3,
	);
});

await test("runManualRollover resolves post-schedule races and keeps claim tokens alive until cleanup", async (_roam, t) => {
	const { CompactionEntry, Harness, MemoryStorage, createRegistry } =
		await import("@earendil-works/pi-durable");
	const workerApi = await import("@earendil-works/pi-roam/v1/worker");
	const { createRoamPosthorse, manualRolloverClaim, runManualRollover } =
		await import("../../roam/worker.ts");
	type CompactionTaskId = Awaited<ReturnType<Conversation["compact"]>>;
	const pendingOps = new Set<number>();
	const pendingTokens = new Map<string, { readonly conversationId: number; claimed: boolean }>();
	const claimManualRollover = manualRolloverClaim(pendingTokens);
	const { createExtension } = createRoamPosthorse(workerApi);
	const extension = createExtension(
		{
			enabled: true,
			reserveTokens: 16_384,
			keepRecentTokens: 80,
			backgroundTokens: 0,
		},
		{ claimManualRollover },
	);

	let modelCalls = 0;
	const seenPrompts: string[] = [];
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 128_000, maxTokens: 4_096 }],
	});
	faux.setResponses([
		(context) => {
			modelCalls += 1;
			seenPrompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("First detailed reply ".repeat(40));
		},
		(context) => {
			modelCalls += 1;
			seenPrompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("Second detailed reply ".repeat(40));
		},
		(context) => {
			modelCalls += 1;
			seenPrompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("UNEXPECTED_NATIVE_SUMMARY");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);

	const registry = createRegistry();
	registry.install(extension);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			registry,
			models,
			settings: {
				compaction: {
					enabled: true,
					reserveTokens: 16_384,
					keepRecentTokens: 80,
					backgroundTokens: 0,
				},
			},
		},
		BACKGROUND_CONTEXT,
	);
	const waitForCleanup = async (): Promise<void> => {
		for (let attempt = 0; attempt < 200; attempt += 1) {
			if (pendingOps.size === 0 && pendingTokens.size === 0) {
				return;
			}
			await new Promise<void>((done) => {
				setTimeout(done, 10);
			});
		}
		assert.fail("timed out waiting for manual rollover cleanup to release state");
	};
	const wrapSnapshot = (
		onSnapshot: (callNumber: number) => Error | null,
	): Parameters<typeof runManualRollover>[0] => {
		let calls = 0;
		return {
			closing: false,
			ready: async () => undefined,
			durable: {
				snapshot: (doc, key, ctx) => {
					calls += 1;
					const err = onSnapshot(calls);
					if (err !== null) {
						return Promise.reject(err);
					}
					return harness.snapshot(doc, key, ctx);
				},
				abortTask: (taskId, ctx) => harness.abortTask(taskId, ctx),
				waitForTask: (taskId, ctx) => harness.waitForTask(taskId, ctx),
			},
		};
	};
	try {
		const root = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		const first = await root.submit(
			{ type: "input", content: "First task turn ".repeat(30) },
			BACKGROUND_CONTEXT,
		);
		await first.wait(BACKGROUND_CONTEXT);
		const second = await root.submit(
			{ type: "input", content: "Second task turn ".repeat(30) },
			BACKGROUND_CONTEXT,
		);
		await second.wait(BACKGROUND_CONTEXT);
		await root.waitForIdle(BACKGROUND_CONTEXT);
		assert.equal(modelCalls, 2);

		const scheduled: CompactionTaskId[] = [];
		const compact = root.compact.bind(root);
		const captureCompact = t.mock.method(
			root,
			"compact",
			async (...args: Parameters<typeof compact>) => {
				const taskId = await compact(...args);
				scheduled.push(taskId);
				return taskId;
			},
		);
		// Case 1: LiveDoc snapshot fails immediately after conversation.compact() returns a task ID.
		const failingOpen = wrapSnapshot((calls) =>
			calls === 2 ? new Error("injected LiveDoc snapshot failure") : null,
		);
		await assert.rejects(
			() =>
				runManualRollover(failingOpen, root, pendingOps, pendingTokens, BACKGROUND_CONTEXT),
			/injected LiveDoc snapshot failure/u,
		);
		await waitForCleanup();
		await root.waitForIdle(BACKGROUND_CONTEXT);
		assert.equal(
			modelCalls,
			2,
			"early exit after compact() must never drop the claim token and trigger native LLM summarization",
		);
		assert.equal(
			seenPrompts.some((prompt) => prompt.includes("posthorse:rollover:")),
			false,
		);

		// Case 2: Caller cancels the RPC context right after conversation.compact() returns a task ID.
		const abortController = new AbortController();
		const cancelCtx = withAbortSignal(abortController.signal, BACKGROUND_CONTEXT);
		const cancellingOpen = wrapSnapshot((calls) => {
			if (calls === 2) {
				abortController.abort(new Error("caller cancelled rollover RPC"));
			}
			return null;
		});
		await assert.rejects(
			() => runManualRollover(cancellingOpen, root, pendingOps, pendingTokens, cancelCtx),
			/cancelled|abort/iu,
		);
		await waitForCleanup();
		await root.waitForIdle(BACKGROUND_CONTEXT);
		assert.equal(modelCalls, 2);
		captureCompact.mock.restore();
		const [olderTaskId, pendingTaskId] = scheduled;
		assert.ok(olderTaskId !== undefined && pendingTaskId !== undefined);

		for (const trigger of ["manual", "threshold", "overflow", "run"] as const) {
			await t.test(
				`a raced ${trigger} keeps the token until the replacement wait resolves`,
				async () => {
					const settled = Promise.withResolvers<boolean>();
					const cleanup = Promise.withResolvers<boolean>();
					let snapshots = 0;
					let aborts = 0;
					let waits = 0;
					const open: ManualRolloverOpen = {
						closing: false,
						ready: async () => undefined,
						durable: {
							snapshot: async () => {
								if (++snapshots === 1) {
									return;
								}
								return trigger === "run"
									? { run: { taskId: olderTaskId, inputs: [], turns: 0 } }
									: {
											compactions: [
												{
													taskId: olderTaskId,
													trigger,
													blocking: false,
													attempt: 0,
												},
											],
										};
							},
							abortTask: async () => {
								aborts++;
								return "marked";
							},
							waitForTask: async (id) => {
								assert.equal(id, pendingTaskId);
								if (++waits === 1) {
									throw new Error("first task wait was rejected");
								}
								cleanup.resolve(true);
								await settled.promise;
								return harness.waitForTask(id, BACKGROUND_CONTEXT);
							},
						},
					};
					const fakeCompact = t.mock.method(root, "compact", async () => pendingTaskId);
					try {
						await assert.rejects(
							() =>
								runManualRollover(
									open,
									root,
									pendingOps,
									pendingTokens,
									BACKGROUND_CONTEXT,
								),
							/wait for the current turn or compaction/iu,
						);
						assert.equal(pendingOps.has(root.id), true);
						assert.equal(pendingTokens.size, 1);
						assert.equal(aborts, 2);
						await cleanup.promise;
						assert.equal(waits, 2);
					} finally {
						fakeCompact.mock.restore();
						settled.resolve(true);
						await waitForCleanup();
					}
				},
			);
		}

		await t.test("a rollover that already committed reports success", async () => {
			// Ensure a new cut is available even if an earlier abort arrived after committing.
			faux.setResponses([fauxAssistantMessage("Another turn ".repeat(40))]);
			const turn = await root.submit(
				{ type: "input", content: "More task context ".repeat(30) },
				BACKGROUND_CONTEXT,
			);
			await turn.wait(BACKGROUND_CONTEXT);
			await root.waitForIdle(BACKGROUND_CONTEXT);
			let task: CompactionTaskId | undefined;
			const captureWinningTask = t.mock.method(
				root,
				"compact",
				async (...args: Parameters<typeof compact>) => {
					task = await compact(...args);
					return task;
				},
			);
			let attempts = 0;
			const outcome = await runManualRollover(
				{
					closing: false,
					durable: {
						snapshot: async () => {
							if (task === undefined) {
								return;
							}
							const { state } = await harness.waitForTask(task, BACKGROUND_CONTEXT);
							assert.equal(state.outcome.status, "completed");
							return {
								compactions: [
									{
										taskId: olderTaskId,
										trigger: "manual",
										blocking: false,
										attempt: 0,
									},
								],
							};
						},
						waitForTask: (id, ctx) => harness.waitForTask(id, ctx),
						abortTask: (id, ctx) => {
							attempts++;
							return harness.abortTask(id, ctx);
						},
					},
					ready: async () => undefined,
				},
				root,
				pendingOps,
				pendingTokens,
				BACKGROUND_CONTEXT,
			);
			captureWinningTask.mock.restore();
			assert.equal(outcome, "rolled-over");
			assert.equal(attempts, 1);
			assert.equal((await root.context(BACKGROUND_CONTEXT)).head?.kind, CompactionEntry.kind);
		});
		assert.equal(modelCalls, 2);
		assert.equal(pendingOps.size, 0);
		assert.equal(pendingTokens.size, 0);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

await test("Roam context commands localize cancelled rollovers and follow-ups that did not send", async (roam) => {
	const { handleNewContextResult, handleRolloverResult } =
		await import("../../roam/context-command-actions.ts");
	const { messages } = await import("../../roam/messages.ts");
	const translationErrors: unknown[] = [];
	const host = roam.api.createHost({ onError: (error) => translationErrors.push(error) });
	try {
		await host.load(
			[
				{ name: "translations", facet: roam.api.translationsFacet() },
				{
					name: "posthorse-messages-test",
					facet: {
						setup: (_host, self) => {
							self.contribute(roam.api.Translations, messages.translations);
						},
					},
				},
			],
			BACKGROUND_CONTEXT,
		);
		const translations = (await host.registry(roam.api.Translations, BACKGROUND_CONTEXT)).value;
		const en = roam.api.createLanguage("en", translations, (error) =>
			translationErrors.push(error),
		);
		const de = roam.api.createLanguage("de", translations, (error) =>
			translationErrors.push(error),
		);
		const translate = (language: ReturnType<Roam["api"]["createLanguage"]>) =>
			messages.in(language);

		const sent: string[] = [];
		const sendFollowUp = async (text: string) => {
			sent.push(text);
			return { kind: "done" as const, value: text };
		};

		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "aborted" },
				{ followUp: "", sendFollowUp, t: translate(en) },
			),
			{
				kind: "failed",
				error: "Context rollover was cancelled before finishing.",
			},
		);
		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "aborted" },
				{ followUp: "Continue the PR", sendFollowUp, t: translate(en) },
			),
			{
				kind: "failed",
				error: "Context rollover was cancelled before finishing; your message was not sent.",
			},
		);
		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "aborted" },
				{ followUp: "", sendFollowUp, t: translate(de) },
			),
			{
				kind: "failed",
				error: "Der Kontextwechsel wurde abgebrochen, bevor er abgeschlossen war.",
			},
		);
		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "aborted" },
				{ followUp: "Mach weiter", sendFollowUp, t: translate(de) },
			),
			{
				kind: "failed",
				error: "Der Kontextwechsel wurde abgebrochen, bevor er abgeschlossen war; deine Nachricht wurde nicht gesendet.",
			},
		);
		assert.deepEqual(sent, []);

		assert.deepEqual(
			await handleRolloverResult(
				{ kind: "done", value: "rolled-over" },
				{ followUp: "Continue after rollover", sendFollowUp, t: translate(en) },
			),
			{ kind: "done", value: "Continue after rollover" },
		);
		assert.deepEqual(sent, ["Continue after rollover"]);

		assert.deepEqual(
			await handleNewContextResult(
				{ kind: "done", value: "already-fresh" },
				{ followUp: "", sendFollowUp, t: translate(en) },
			),
			{ kind: "failed", error: "Context is already fresh." },
		);
		assert.deepEqual(
			await handleNewContextResult(
				{ kind: "done", value: "already-fresh" },
				{ followUp: "Start fresh task", sendFollowUp, t: translate(en) },
			),
			{ kind: "done", value: "Start fresh task" },
		);
		assert.deepEqual(sent, ["Continue after rollover", "Start fresh task"]);
		const failedSend = async () => ({ kind: "failed" as const, error: "Offline." });
		const busySend = async () => ({ kind: "busy" as const });
		for (const [language, reset, rollover, fresh] of [
			[
				en,
				"Context was reset, but your message wasn’t sent.",
				"Context rollover finished, but your message wasn’t sent.",
				"Context was already fresh, but your message wasn’t sent.",
			],
			[
				de,
				"Der Kontext wurde zurückgesetzt, aber deine Nachricht wurde nicht gesendet.",
				"Der Kontextwechsel ist abgeschlossen, aber deine Nachricht wurde nicht gesendet.",
				"Der Kontext war bereits frisch, aber deine Nachricht wurde nicht gesendet.",
			],
		] as const) {
			for (const sender of [undefined, busySend, failedSend]) {
				const options = {
					followUp: "Continue",
					sendFollowUp: sender,
					t: translate(language),
				};
				const detail = sender === failedSend ? " Offline." : "";
				assert.deepEqual(
					await handleNewContextResult({ kind: "done", value: "reset" }, options),
					{
						kind: "failed",
						error: `${reset}${detail}`,
					},
				);
				assert.deepEqual(
					await handleRolloverResult({ kind: "done", value: "rolled-over" }, options),
					{
						kind: "failed",
						error: `${rollover}${detail}`,
					},
				);
				assert.deepEqual(
					await handleNewContextResult({ kind: "done", value: "already-fresh" }, options),
					{ kind: "failed", error: `${fresh}${detail}` },
				);
			}
		}
		assert.deepEqual(translationErrors, []);
	} finally {
		await host.close(BACKGROUND_CONTEXT);
	}
});
