import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { POSTHORSE_REMINDER_ENTRY_KIND } from "../../src/durable/reminder.ts";
import type { NoteBodyState, NotesIndexState } from "../../src/durable/types.ts";
import type { MessageData } from "@earendil-works/pi-roam/v1";
import type {
	NestedCall,
	ToolCall,
	ToolCardEntry,
} from "@earendil-works/pi-roam/v1/web/transcript";
import {
	REPO_ROOT,
	createBoundedContext,
	stagePluginCopy,
	type Roam,
	test,
	assertRoamValue,
} from "./roam-compat-helpers.ts";

const PI_ROAM_BIN = join(REPO_ROOT, "node_modules/.bin/pi-roam");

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
