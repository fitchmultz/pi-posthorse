import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Principal, SessionId } from "@earendil-works/pi-roam/v1";
import type { Browser } from "@earendil-works/pi-roam/v1/testing";
import type { NestedCall, ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import type { ReactNode } from "react";
import { peerSkipReason, versionAtLeast } from "../pi-loader.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const ROAM = join(ROOT, "roam");

async function loadViews() {
	const { registerHooks } = await import("node:module");
	const { transformSync } = await import("esbuild");
	const roamUrl = pathToFileURL(`${ROAM}/`).href;
	const jsx = registerHooks({
		load(url, context, next) {
			if (url.startsWith(roamUrl) && url.endsWith(".tsx")) {
				const sourcefile = fileURLToPath(url);
				return {
					format: "module",
					shortCircuit: true,
					source: transformSync(readFileSync(sourcefile, "utf8"), {
						loader: "tsx",
						jsx: "automatic",
						sourcefile,
					}).code,
				};
			}
			if (url.startsWith(roamUrl) && url.endsWith(".module.css")) {
				return {
					format: "module",
					shortCircuit: true,
					source: "export default new Proxy({}, {get: (_, name) => name});",
				};
			}
			return next(url, context);
		},
	});
	try {
		const { notesRoute } = await import("../../roam/notes-pane.tsx");
		const { budgetCard, historyCard, notesCard } = await import("../../roam/tool-cards.tsx");
		const { CheckpointReminder } = await import("../../roam/web.tsx");
		return { notesRoute, budgetCard, historyCard, notesCard, CheckpointReminder };
	} finally {
		jsx.deregister();
	}
}

async function checkCards(t: TestContext, session: SessionId): Promise<void> {
	const api = await import("@earendil-works/pi-roam/v1");
	const { defineFacet } = await import("@earendil-works/chord");
	const { HostProvider } = await import("@earendil-works/chord/react");
	const { createElement } = await import("react");
	const { renderToStaticMarkup } = await import("react-dom/server");
	const { messages } = await import("../../roam/messages.ts");
	const { notesRoute, budgetCard, historyCard, notesCard, CheckpointReminder } =
		await loadViews();
	const ctx = api.BACKGROUND_CONTEXT;
	const principal: Principal = { kind: "worker", session };
	await using cleanup = new AsyncDisposableStack();
	const host = api.createHost({
		address: api.Session({ session }),
		principal,
		onError: (error) => assert.fail(JSON.stringify(error)),
	});
	cleanup.defer(() => host.close(ctx));
	const wording = (translations: typeof messages.translations) =>
		defineFacet((_registry, self) => self.contribute(api.Translations, translations));
	const loaded = await host.load(
		[
			{ name: "translations", facet: api.translationsFacet() },
			{ name: "pi.things", facet: wording(api.thingsMessages.translations) },
			{ name: "posthorse", facet: wording(messages.translations) },
		],
		ctx,
	);
	assert.deepEqual(loaded.failed, []);
	const translations = (await host.registry(api.Translations, ctx)).value;
	const language = api.createLanguage("en", translations, (error) =>
		assert.fail(JSON.stringify(error)),
	);
	api.hostLanguage(host).set(language);

	function render(node: ReactNode): string {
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
			toolCall: "call",
			output,
			images: [],
			diagnostics: [],
		};
	}

	const cases: Promise<void>[] = [];
	function check(name: string, run: (context: TestContext) => void | Promise<void>): void {
		cases.push(t.test(name, run));
	}

	const noteDetail = notesCard.detail;
	const budgetDetail = budgetCard.detail;
	const historyCallDetail = historyCard.callDetail;
	assert.ok(noteDetail && budgetDetail && historyCallDetail);

	check("R2-179: malformed route segments cannot masquerade as a known notes route", () => {
		for (const segments of [
			[".posthorse-notes-invalid", "task.md"],
			[".posthorse-notes-"],
			[".posthorse-notes-2", "../bad.md"],
			["folder", "", "task.md"],
			["folder/task.md"],
			[".forks", "task.md"],
			["a\\b"],
			["\uD800"],
		]) {
			assert.equal(notesRoute.parse(segments), undefined, JSON.stringify(segments));
		}
		assert.deepEqual(notesRoute.parse([]), { value: undefined, inner: [] });
		assert.deepEqual(notesRoute.parse([".posthorse-notes-2"]), {
			value: { conversation: "2" },
			inner: [],
		});
		const valid = [".posthorse-notes-2", "folder", "task.md"];
		assert.deepEqual(notesRoute.format(notesRoute.parse(valid)?.value), valid);
	});

	check("R2-184 and R2-185: a named note reminder omits invalid usage", () => {
		const reminder = (tokens: number, contextWindow: number) =>
			createElement(CheckpointReminder, {
				key: tokens,
				entry: {
					data: { text: "[posthorse] Keep task notes current", tokens, contextWindow },
				},
			});
		for (const [used, window] of [
			[NaN, 10],
			[Infinity, 10],
			[-1, 10],
			[1, 0],
			[1, Infinity],
			[1e308, 1],
		]) {
			assert.doesNotMatch(
				render(reminder(used ?? NaN, window ?? NaN)),
				/context window used/u,
			);
		}
		const html = render([reminder(7200, 10_000), reminder(0, 10_000)]);
		const labels = [...html.matchAll(/role="note" aria-labelledby="([^"]+)"/gu)].map(
			(match) => match[1],
		);
		assert.equal(new Set(labels).size, 2);
		for (const label of labels) {
			assert.ok(html.includes(`<strong id="${label ?? ""}">Task-note reminder</strong>`));
		}
		assert.match(
			html,
			/72% of context window used.*Keep task notes current.*0% of context window used/su,
		);
	});

	check("R2-186: invalid counts, versions, and partial note offsets remain unformatted", () => {
		for (const raw of [",", "9".repeat(310), "9007199254740992"]) {
			const html = render(
				createElement(noteDetail, {
					call: call("notes", `- task.md (v1, ${raw} bytes)`, { op: "list" }),
				}),
			);
			assert.ok(html.includes(`(v1, ${raw} bytes)`));
			const budgetHtml = render(
				createElement(budgetDetail, {
					call: call("get_context_remaining", `Active context usage: ${raw}`),
				}),
			);
			assert.match(budgetHtml, /Active context usage:/u);
		}
		assert.match(
			render(
				createElement(noteDetail, {
					call: call("notes", "- task.md (v9007199254740992, 10 bytes)", { op: "list" }),
				}),
			),
			/\(v9007199254740992, 10 bytes\)/u,
		);
		const read = (offset: number) =>
			render(
				createElement(noteDetail, {
					call: call("notes", "File: task.txt (v1, 4 bytes)\nread", {
						op: "read",
						path: "task.txt",
						offset,
					}),
				}),
			);
		for (const offset of [0, 1.5, Infinity, Number.MAX_SAFE_INTEGER, 1e20]) {
			assert.doesNotMatch(read(offset), /Partial read/u);
		}
		assert.match(read(42), /Partial read: characters 43–46/u);
	});

	check("R2-187: notes list preserves legacy rows and unrecognized output", () => {
		const detail = (op: string, output: string) =>
			render(createElement(noteDetail, { call: call("notes", output, { op }) }));
		assert.match(
			detail("list", "- task.md (v3, 13 bytes)\n- legacy row"),
			/<li[^>]*>legacy row<\/li>/u,
		);
		for (const op of ["list", "search"]) {
			assert.match(detail(op, "Unexpected response"), /Unexpected response/u);
			assert.doesNotMatch(
				detail(op, "Unexpected response"),
				/No task notes|No matching notes/u,
			);
		}
	});

	check("R2-187: canonical empty notes receipts are localized in German", () => {
		const activeLanguage = api.hostLanguage(host);
		const german = api.createLanguage("de", translations, (error) =>
			assert.fail(JSON.stringify(error)),
		);
		const detail = (op: "list" | "search", output: string) =>
			render(createElement(noteDetail, { call: call("notes", output, { op }) }));
		activeLanguage.set(german);
		try {
			assert.match(detail("list", "No notes."), /Noch keine Aufgabennotizen/u);
			assert.match(detail("search", 'No notes match "foo".'), /Keine passenden Notizen/u);
			assert.match(
				detail("search", 'No notes match "foo\n- bar".'),
				/Keine passenden Notizen/u,
			);
			assert.match(detail("list", "No notes under project."), /No notes under project\./u);
			assert.match(
				detail("search", "No matches at offset 15 (3 total)."),
				/No matches at offset 15 \(3 total\)\./u,
			);
		} finally {
			activeLanguage.set(language);
		}
	});

	check("R2-188: script history inputs and otherwise empty failures are visible", () => {
		for (const args of [
			{ op: "search", query: "deploy" },
			{ op: "read", id: "#42" },
		]) {
			const nested: NestedCall = { ...call("history", "", args), depth: 1 };
			assert.match(
				render(createElement(historyCallDetail, { call: nested })),
				/(?:Searched history for deploy|Read history entry #42).*Result isn’t kept for script calls/su,
			);
		}
		const failed = (diagnostics: ToolCall["diagnostics"]) =>
			render(
				createElement(noteDetail, {
					call: { ...call("notes", ""), status: "interrupted", diagnostics },
				}),
			);
		assert.match(
			failed([
				{ severity: "warn", message: "Partial failure" },
				{ severity: "info", message: "Try again" },
			]),
			/role="alert">Partial failure\nTry again/u,
		);
		assert.match(
			failed([{ severity: "warn", message: " " }]),
			/role="alert">Something went wrong\./u,
		);
	});

	check("R2-188: a settled history call keeps its subject when arguments are cut", () => {
		const nested: NestedCall = {
			...call("history", ""),
			depth: 1,
			args: { kind: "cut", text: '{"op":"search","query":' },
			subject: { op: "search", query: "deploy logs" },
		};
		const html = render(createElement(historyCallDetail, { call: nested }));
		assert.match(html, /Searched history for deploy logs/u);
		assert.match(html, /role="status">Arguments were truncated\./u);
		assert.match(html, /role="status">Result isn’t kept for script calls/u);
	});

	check("R2-189: meters expose their denominator, including an exhausted zero budget", () => {
		const detail = (output: string) =>
			render(createElement(budgetDetail, { call: call("get_context_remaining", output) }));
		assert.match(detail("Remaining tokens: 6,000"), /Remaining tokens: 6,000/u);
		assert.match(detail("Context capacity: 1,000 tokens"), /Context capacity: 1,000 tokens/u);
		const base = "Context capacity: 1,000 tokens\nActive context usage: 290 tokens";
		assert.match(
			detail(base),
			/aria-valuetext="29%"[^>]*aria-label="29% of context window used"/u,
		);
		assert.match(
			detail(`${base}\nRollover line: 1 tokens`),
			/aria-valuetext="100%"[^>]*aria-label="100% of usable budget used"/u,
		);
		assert.match(
			detail("Active context usage: 0 tokens\nRollover line: 1 tokens"),
			/aria-label="0% of usable budget used"/u,
		);
	});

	check("R2-189: a known rollover line stays structured with unknown usage", () => {
		const detail = (output: string) =>
			render(createElement(budgetDetail, { call: call("get_context_remaining", output) }));
		const html = detail(
			"Context capacity: 200,000 tokens\nActive context usage: unknown\nRollover line: 183,617 tokens",
		);
		assert.match(html, /<dt[^>]*>Used<\/dt><dd>Unknown<\/dd>/u);
		assert.match(html, /<dt[^>]*>Usable budget<\/dt><dd>183,616 tokens<\/dd>/u);
		assert.match(html, /<dt[^>]*>Automatic rollover<\/dt><dd>Enabled<\/dd>/u);
		const partial = detail("Remaining tokens: 6,000");
		assert.match(partial, />Remaining tokens: 6,000</u);
		assert.doesNotMatch(partial, /<dl\b/u);
	});

	check(
		"R2-195: Roam documentation names the conditional card rows and live configuration",
		async () => {
			const readme = await readFile(join(ROAM, "README.md"), "utf8");
			assert.match(readme, /both the token limit and the budget share/u);
			assert.match(readme, /JSONC.*admin layer/u);
			assert.match(readme, /\(`history`\).*\(`new_context`\)/u);
			assert.match(readme, /\*\*Escape\*\*/u);
			assert.match(
				readme,
				/rows appear when automatic rollover is enabled and the budget is known/u,
			);
			assert.match(readme, /Turning on `proactiveNewContext`.*`new_context`/u);
		},
	);

	await Promise.allSettled(cases);
}

// Replace only the owning host's data and row/command adapters. Render the actual
// Posthorse components, Roam actions and translations, and Elanor controls in Chromium.
const BROWSER_ADAPTER = String.raw`
import { createElement as h, useLayoutEffect, useSyncExternalStore } from "react";
export const handlers = new Map();
const listeners = new Set();
let state = {};
export const read = () => state;
export function patch(change) {
  state = { ...state, ...change };
  for (const fn of listeners) fn();
}
function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function useFixture() { return useSyncExternalStore(subscribe, read); }
export function usePaneShown() { return useFixture().shown; }
const ready = (held) => ({ kind: "ready", held });
export function useHeld(Type, { session, conversation, path }) {
  const s = useFixture();
  if (Type.name === "posthorse.notes") {
    const indexKey = session + "/" + conversation;
    const paths = s.index[indexKey];
    if (path === "" && paths === undefined) return {kind: "loading"};
    const note = path === "" ? {entries: paths.map((path, updatedAt) => ({path, updatedAt, version: 1, bytes: 1}))}
      : {exists: true, version: 1, bytes: 1, content: s.note};
    return ready({data: {note}});
  }
  if (Type.name === "posthorse.context-control") {
    const call = (op, outcome) => () => s.invoke(op, outcome, session, conversation);
    return ready({can: {configure: s.configure ? {newContext: call("newContext", "reset"), rollover: call("rollover", "rolled-over")} : undefined}});
  }
  return s.send === "loading" ? {kind: "loading"} : ready({can: {send: s.send ? {
    submit: ({parts}) => s.invoke("send", undefined, session, conversation, parts[0]),
  } : undefined}});
}
export function useThing(_kind, _workspace, thing) {
  const s = useFixture();
  return ready({data: {...s.values, reserveTokens: s.inherited[thing]}});
}
export function useCommand(command, handler) {
  useLayoutEffect(() => {
    if (!handler) return;
    handlers.set(command.id, handler);
    return () => handlers.delete(command.id);
  }, [command, handler]);
}
export function useCommandMenuQuery() { return useFixture().query; }
export function CommandGroup({children}) { return h("div", null, children); }
export function CommandItem({disabled, hint, title, onPick}) {
  return h("div", null, h("button", {id: "pick", disabled, onClick: () => {
    patch({menu: null});
    void onPick();
  }}, title), h("p", {id: "hint"}, hint));
}
export function RowHeading({children}) { return h("h3", null, children); }
export function RowList({children, data}) { return h("div", data, children); }
export function RowNote({children, data}) { return h("p", data, children); }
export function ErrorLine({text}) { return h("p", {role: "alert"}, text); }
export function ActionRow({label, disabled, data, onChoose}) { return h("button", {...data, disabled, onClick: onChoose}, label); }
export function InputRow({label, description, value, data, end, onChange, onSubmit}) {
  return h("div", data, h("label", null, label, h("input", {value, onChange: (e) => onChange(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") onSubmit?.(); }})), h("small", null, description), end);
}
export function ValueRow({label, description, value, data}) { return h("div", data, label, description, value); }
export function PickRow({label, description, options, value, onPick, data}) {
  return h("div", {...data, style: {display: "grid"}}, h("div", null, label, h("small", null, description)), h("button", {onClick: () => onPick?.(options.find((option) => option.value !== value).value)}, options.find((option) => option.value === value)?.label));
}
`;

const BROWSER_ENTRY = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import "@earendil-works/elanor-react/elanor.min.css";
import "@earendil-works/elanor-markdown/markdown.css";
import {HostProvider} from "@earendil-works/chord/react";
import * as api from "@earendil-works/pi-roam/v1";
import {handlers, read, patch, useFixture} from "hardening-fixture";
import {NotesPane, NoteText} from "./roam/notes-pane.tsx";
import {PosthorseSessionCommands} from "./roam/context-commands.tsx";
import {PosthorseSettingsView, PosthorseSettingsMake} from "./roam/settings-ui.tsx";
import {budgetCard} from "./roam/tool-cards.tsx";
import {messages} from "./roam/messages.ts";
import {DEFAULT_POSTHORSE_SETTINGS as defaults} from "./roam/own.ts";

const session = "12345678-1234-4234-8234-123456789012";
const otherSession = "12345678-1234-4234-8234-123456789013";
const conversation = "1";
const address = api.Session({session});
const host = api.createHost({address, principal: {kind: "worker", session}, onError: (error) => { throw error; }});
const root = createRoot(document.getElementById("root"));
const pending = [];
const calls = [];
const defer = (record, success) => new Promise((resolve, reject) => {
  calls.push(record);
  pending.push({resolve: () => resolve(success()), reject});
});
function mount(mode, more = {}) {
  pending.length = 0;
  calls.length = 0;
  patch({ mode, session, conversation, index: {}, path: undefined, shown: true, note: "Live note",
    query: "", menu: null, send: "loading", configure: true, values: defaults, blocked: false,
    readOnly: false, overrides: undefined, inherited: {a: 24000, b: 48000}, makeState: null, ...more,
    invoke: (op, outcome, session, conversation, followUp) => defer({op, session, conversation, followUp}, () => outcome),
  });
}
function open(id) { patch({menu: handlers.get("posthorse." + id)()?.page ?? null}); }
function finish(error) {
  const request = pending.shift();
  if (error) request.reject(new Error(error)); else request.resolve();
}
function editSettings(values) {
  return defer({op: "configure", values}, () => patch({values: {...read().values, ...values}}));
}
function setInput(field, value) {
  const input = document.querySelector('[data-posthorse-setting="' + field + '"] input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
  input.dispatchEvent(new Event("input", {bubbles: true}));
}
function Scene() {
  const s = useFixture();
  if (s.mode === "notes") {
    const navigate = (next) => patch({path: next});
    return h("div", null, h("button", {id: "outside"}, "Open note from transcript"),
      h("div", {id: "frame", style: {width: "720px", height: "500px", display: s.shown ? "flex" : "none"}}, h(NotesPane, {
      session: s.session, conversation: s.conversation, route: {value: s.path, inner: [], go: navigate, replace: navigate},
    })));
  }
  if (s.mode === "commands") {
    return h("div", null, h(PosthorseSessionCommands, {session: s.session, conversation: s.conversation, open: () => {}}), s.menu);
  }
  if (s.mode === "live") {
    const held = {data: {...s.values, fileFallback: s.fileFallback}, can: {edit: {configure: editSettings}}};
    return h(PosthorseSettingsView, {held, readOnly: s.readOnly});
  }
  if (s.mode === "make") {
    return h("div", null, h(PosthorseSettingsMake, {workspace: session, blocked: s.blocked, overrides: s.overrides, onState}),
      h("p", {id: "footer"}, s.makeState?.line));
  }
  return h("div", null, h("div", {id: "table-frame", style: {width: "320px"}}, h(NoteText, {text: s.note})),
    h("div", {id: "budget-frame", style: {width: "340px"}}, h(budgetCard.detail, {call: {status: "done", output: "Active context usage: 20 tokens\nRollover line: 100 tokens"}})));
}
function onState(makeState) { patch({makeState}); }
async function start() {
  const wording = (translations) => api.defineFacet((_registry, self) => self.contribute(api.Translations, translations));
  const report = await host.load([
    {name: "translations", facet: api.translationsFacet()},
    {name: "posthorse", facet: wording(messages.translations)},
  ], api.BACKGROUND_CONTEXT);
  if (report.failed.length) throw report.failed[0].error;
  const translations = (await host.registry(api.Translations, api.BACKGROUND_CONTEXT)).value;
  const locale = (tag) => api.hostLanguage(host).set(api.createLanguage(tag, translations));
  locale("en");
  mount("notes");
  root.render(h(HostProvider, {host}, h(Scene)));
  const hasCommand = (id) => handlers.has("posthorse." + id);
  window.fixture = {mount, patch, finish, calls, locale, open, hasCommand, setInput, session, otherSession};
}
void start();
`;

async function openBrowserFixture(browser: Browser, dir: string): Promise<void> {
	const { build } = await import("esbuild");
	await build({
		stdin: { contents: BROWSER_ENTRY, resolveDir: ROOT, sourcefile: "fixture.js" },
		bundle: true,
		jsx: "automatic",
		outfile: join(dir, "fixture.js"),
		assetNames: "[name]",
		loader: { ".woff2": "file", ".woff": "file", ".svg": "file" },
		plugins: [
			{
				name: "posthorse-ui-fixture",
				setup(builder) {
					// esbuild passes regex flags through to Go, which has no `u` flag.
					const filter = (pattern: RegExp) => new RegExp(pattern.source);
					builder.onResolve({ filter: filter(/^hardening-fixture$/u) }, () => ({
						path: "controls",
						namespace: "fixture",
					}));
					builder.onResolve(
						{
							filter: filter(
								/^(?:@earendil-works\/pi-roam\/v1\/web(?:\/(?:commands|layout))?|\.\/thing-page\.js)$/u,
							),
						},
						(args) => {
							if (args.importer.startsWith(`${ROAM}/`)) {
								return { path: args.path, namespace: "fixture" };
							}
							if (args.importer.endsWith("/overridden-start.js")) {
								return { path: "thing", namespace: "fixture" };
							}
							return;
						},
					);
					builder.onLoad({ filter: filter(/.*/u), namespace: "fixture" }, ({ path }) => {
						if (path === "controls") {
							return { contents: BROWSER_ADAPTER, resolveDir: ROOT };
						}
						let names =
							"useHeld, useCommand, RowHeading, RowList, RowNote, ErrorLine, ActionRow, InputRow, ValueRow, PickRow";
						if (path.endsWith("/commands")) {
							names = "CommandGroup, CommandItem, useCommandMenuQuery";
						} else if (path.endsWith("/layout")) {
							names = "usePaneShown";
						}
						const contents =
							path === "thing"
								? 'export { useThing } from "hardening-fixture";'
								: `export * from ${JSON.stringify(path)}; export { ${names} } from "hardening-fixture";`;
						return { contents, resolveDir: ROOT };
					});
				},
			},
		],
	});
	const html = join(dir, "index.html");
	await writeFile(
		html,
		'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><main id="root"></main><script src="fixture.js"></script>',
	);
	await browser.size({ width: 1280, height: 800, phone: false });
	await browser.open(pathToFileURL(html).href);
	await browser.wait("window.fixture !== undefined");
}

function focus(browser: Browser, selector: string): Promise<void> {
	return browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
}

async function expectFocus(browser: Browser, selector: string): Promise<void> {
	assert.equal(
		await browser.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`),
		true,
		`Expected focus on ${selector}`,
	);
}

const notesNav = 'nav[aria-label="Notes"]';
const readerScroll = '[role="region"][tabindex="0"]';
const back = '[aria-label="Back to notes"]';
const current = `${notesNav} button[aria-current="true"]`;
const settings = "[data-posthorse-settings]";
const save = (field: string) => `[data-posthorse-save="${field}"]`;
const input = (field: string) => `[data-posthorse-setting="${field}"] input`;

async function notesResize(browser: Browser): Promise<void> {
	await browser.evaluate(
		`fixture.mount("notes", {index: {[fixture.session + "/1"]: ["older.md", "selected.md", "newest.md"]}})`,
	);
	await browser.wait(`document.querySelectorAll('${notesNav} button').length === 3`);
	const middle = `${notesNav} button:nth-child(2)`;
	await focus(browser, middle);
	await browser.enter();
	await browser.wait(`document.querySelector('${current}') !== null`);
	await expectFocus(browser, current);
	await browser.evaluate('document.querySelector("#frame").style.width = "350px"');
	await browser.wait(`document.activeElement.matches('${back}')`);
	await browser.evaluate('document.querySelector("#frame").style.width = "720px"');
	await browser.wait(`document.activeElement.matches('${readerScroll}')`);
	await browser.escape();
	await expectFocus(browser, middle);
}

async function notesLive(browser: Browser): Promise<void> {
	await focus(browser, "#outside");
	await browser.evaluate(
		`fixture.mount("notes", {shown: false, path: {path: "selected.md"}, index: {[fixture.session + "/1"]: ["older.md", "selected.md", "newest.md"]}})`,
	);
	await browser.wait(`document.querySelector('${readerScroll}') !== null`);
	await expectFocus(browser, "#outside");
	await browser.evaluate("fixture.patch({shown: true})");
	await browser.wait(`document.activeElement.matches('${readerScroll}')`);
	const firstReader = await browser.evaluate(
		`document.querySelector('${readerScroll}').getAttribute("aria-labelledby")`,
	);
	assert.ok(typeof firstReader === "string" && firstReader.length > 0);
	assert.equal(
		await browser.evaluate(
			`document.querySelectorAll('[aria-labelledby="${firstReader}"]').length`,
		),
		1,
	);
	await browser.evaluate(
		`fixture.patch({session: fixture.otherSession, index: {[fixture.otherSession + "/1"]: ["older.md", "newest.md"]}})`,
	);
	await browser.wait(
		`document.querySelector('${readerScroll}').getAttribute("aria-labelledby") !== ${JSON.stringify(firstReader)}`,
	);
	assert.match(await browser.text("h2"), /selected\.md/u);
	await browser.evaluate(
		`fixture.patch({index: {[fixture.otherSession + "/1"]: ["older.md", "selected.md", "newest.md"]}})`,
	);
	await browser.wait(`document.querySelector('${current}') !== null`);
	await browser.evaluate(
		`fixture.patch({index: {[fixture.otherSession + "/1"]: ["older.md", "newest.md"]}})`,
	);
	await browser.wait(`document.querySelector('${readerScroll}') === null`);
	assert.match(
		await browser.evaluate<string>("document.activeElement.textContent"),
		/older\.md/u,
	);
	await browser.evaluate('fixture.patch({path: {path: "older.md"}, index: {}})');
	await browser.wait(`document.activeElement.matches('${readerScroll}')`);
	await browser.escape();
	await expectFocus(browser, notesNav);
	await browser.evaluate(`fixture.patch({index: {[fixture.otherSession + "/1"]: ["older.md"]}})`);
	await browser.wait(`document.querySelector('${notesNav} button') !== null`);
	await expectFocus(browser, notesNav);
	await browser.evaluate('fixture.patch({path: {path: "older.md"}})');
	await browser.wait(`document.activeElement.matches('${readerScroll}')`);
	await browser.evaluate(
		`fixture.patch({conversation: "2", path: undefined, index: {[fixture.otherSession + "/2"]: ["older.md"]}})`,
	);
	await browser.wait(`document.querySelector('${readerScroll}') === null`);
	await expectFocus(browser, notesNav);
}

async function contextChoices(browser: Browser): Promise<void> {
	await browser.evaluate('fixture.mount("commands", { query: "run tests" })');
	await browser.wait('fixture.hasCommand("new-context")');
	await browser.evaluate('fixture.open("new-context")');
	await browser.wait('document.querySelector("#pick") !== null');
	assert.equal(await browser.evaluate("document.querySelector('#pick').disabled"), true);
	assert.match(await browser.text("#hint"), /Follow-up message.*Not available/u);
	await browser.evaluate('fixture.patch({send: true, conversation: "2"}); fixture.locale("de")');
	await browser.wait(
		'/senden: run tests/u.test(document.querySelector("#pick")?.textContent ?? "")',
	);
	await focus(browser, "#pick");
	await browser.enter();
	await browser.wait('fixture.calls.length === 1 && document.querySelector("#pick") === null');
	assert.deepEqual(
		await browser.evaluate("fixture.calls.map(({op, conversation}) => [op, conversation])"),
		[["newContext", "2"]],
	);
	await browser.evaluate('fixture.open("rollover")');
	await browser.wait('document.querySelector("#pick")?.disabled === true');
	assert.match(await browser.text("#hint"), /zurückgesetzt oder gewechselt/u);
	await browser.evaluate("fixture.finish()");
	await browser.wait("fixture.calls.length === 2");
	assert.equal(await browser.evaluate('document.querySelector("#pick").disabled'), true);
	await browser.evaluate('fixture.finish(); fixture.patch({send: false}); fixture.locale("en")');
	await browser.wait(
		'/Follow-up message.*Not available/u.test(document.querySelector("#hint")?.textContent ?? "")',
	);
	assert.equal(await browser.evaluate('document.querySelector("#pick").disabled'), true);
	await browser.evaluate('fixture.patch({query: ""})');
	await browser.wait('document.querySelector("#pick")?.disabled === false');
}

async function saveSettings(browser: Browser): Promise<void> {
	await browser.evaluate('fixture.mount("live")');
	await browser.wait(`document.querySelector('${save("reserveTokens")}') !== null`);
	await browser.type(input("reserveTokens"), "24000");
	await browser.type(input("keepRecentTokens"), "36000");
	assert.equal(
		await browser.evaluate(
			`document.querySelector('${save("reserveTokens")}').getAttribute('aria-label')`,
		),
		"Save: Reply reserve (tokens)",
	);
	await focus(browser, save("reserveTokens"));
	await browser.enter();
	await browser.wait(
		`document.querySelector('${save("reserveTokens")}').getAttribute('aria-busy') === 'true'`,
	);
	assert.equal(
		await browser.evaluate(
			`document.querySelector('${save("keepRecentTokens")}').getAttribute('aria-busy')`,
		),
		null,
	);
	await browser.evaluate("fixture.finish()");
	await browser.wait(
		`document.querySelector('${save("keepRecentTokens")}').getAttribute('aria-disabled') !== 'true'`,
	);
	await expectFocus(browser, save("reserveTokens"));
	await focus(browser, "[data-posthorse-reset-all]");
	await browser.enter();
	await browser.wait("fixture.calls.length === 2");
	await browser.evaluate('fixture.finish("Reset was refused")');
	await browser.wait(
		'document.querySelector(\'[data-posthorse-group="reset"] [role="alert"]\')?.textContent === "Reset was refused"',
	);
	assert.equal(
		await browser.evaluate(
			`document.querySelector('[data-posthorse-group="rollover"] [role="alert"]')`,
		),
		null,
	);
	await browser.type(input("backgroundTokens"), "invalid");
	await browser.enter();
	await browser.wait(
		`document.querySelector('[data-posthorse-setting="backgroundTokens"] [role="alert"]') !== null`,
	);
	await browser.type(input("softReminderThreshold"), "2");
	await browser.enter();
	await browser.evaluate('fixture.locale("de"); fixture.setInput("keepRecentTokens", "38000")');
	assert.match(
		await browser.text('[data-posthorse-setting="backgroundTokens"] [role="alert"]'),
		/Hintergrundkomprimierung/u,
	);
	assert.equal(
		await browser.evaluate(
			'document.querySelector(\'[data-posthorse-group="reset"] [role="alert"]\')',
		),
		null,
	);
	await browser.evaluate("fixture.patch({readOnly: true});");
	await browser.wait(`document.querySelector('${input("reserveTokens")}') === null`);
	assert.equal(await browser.evaluate('document.querySelectorAll("[role=alert]").length'), 0);
	await browser.evaluate("fixture.patch({readOnly: false});");
	await browser.wait(`document.querySelector('${input("reserveTokens")}') !== null`);
	assert.equal(await browser.evaluate('document.querySelectorAll("[role=alert]").length'), 0);
	await focus(browser, "[data-posthorse-reset-all]");
	await browser.enter();
	await browser.wait("fixture.calls.length === 3");
	await browser.evaluate("fixture.finish()");
	await browser.wait('document.querySelector("[data-posthorse-reset-all]") === null');
	await expectFocus(browser, input("softReminderBandFraction"));
}

async function makeSettings(browser: Browser): Promise<void> {
	await browser.evaluate('fixture.locale("en"); fixture.mount("make", {overrides: "a"})');
	await browser.wait(`document.querySelector('${input("reserveTokens")}')?.value === "24000"`);
	await browser.type(input("softReminderBandMaxTokens"), "32000");
	await browser.evaluate('fixture.setInput("reserveTokens", "invalid")');
	await browser.wait(
		'/Enter a whole number/u.test(document.querySelector("#footer")?.textContent ?? "")',
	);
	assert.match(await browser.text(`${settings} [data-posthorse-incomplete-band]`), /Set both/u);
	assert.doesNotMatch(await browser.text(settings), /Enter a whole number/u);
	await browser.evaluate("fixture.patch({blocked: true})");
	await browser.wait(`document.querySelector('${input("reserveTokens")}') === null`);
	assert.equal(
		await browser.evaluate(`document.querySelector('${settings}').getAttribute('aria-busy')`),
		"false",
	);
	assert.match(
		await browser.text('[data-posthorse-setting="softReminderBandMaxTokens"]'),
		/32,000 tokens/u,
	);
	await browser.evaluate('fixture.patch({blocked: false, overrides: "b"})');
	await browser.wait(`document.querySelector('${input("reserveTokens")}')?.value === "48000"`);
	assert.equal(
		await browser.evaluate(
			`document.querySelector('${input("softReminderBandMaxTokens")}').value`,
		),
		"",
	);
}

async function layouts(browser: Browser): Promise<void> {
	const cells = Array.from({ length: 10 }, (_, index) => `Column${index}`).join(" | ");
	const separators = Array.from({ length: 10 }, () => "---").join(" | ");
	const note = `- [x] Retain this task\n\n| ${cells} |\n| ${separators} |\n| ${cells} |`;
	await browser.evaluate(`fixture.mount("layout", {note: ${JSON.stringify(note)}})`);
	await browser.wait('document.querySelector("#table-frame table") !== null');
	assert.equal(
		await browser.evaluate(
			`getComputedStyle(document.querySelector("#budget-frame dl")).gridTemplateColumns.split(" ").length`,
		),
		1,
	);
	assert.equal(
		await browser.evaluate(
			'getComputedStyle(document.querySelector("#table-frame > div")).overflowY',
		),
		"visible",
	);
	assert.equal(
		await browser.evaluate(
			'getComputedStyle(document.querySelector("#table-frame td")).overflowWrap',
		),
		"anywhere",
	);
	const table = '#table-frame [role="group"][tabindex="0"]';
	assert.equal(
		await browser.evaluate(`document.querySelector('${table}').getAttribute("aria-label")`),
		"Note table",
	);
	assert.equal(
		await browser.evaluate(
			`((e) => e.scrollWidth > e.clientWidth)(document.querySelector('${table}'))`,
		),
		true,
	);
	await focus(browser, table);
	await browser.call("Input.dispatchKeyEvent", {
		type: "keyDown",
		key: "ArrowRight",
		code: "ArrowRight",
		windowsVirtualKeyCode: 39,
	});
	await browser.call("Input.dispatchKeyEvent", {
		type: "keyUp",
		key: "ArrowRight",
		code: "ArrowRight",
		windowsVirtualKeyCode: 39,
	});
	await browser.wait(`document.querySelector('${table}').scrollLeft > 0`);
	await browser.evaluate(
		'fixture.mount("live", {fileFallback: {providerSummary: "prefix"}}); fixture.locale("de")',
	);
	for (const width of [360, 767]) {
		await browser.size({ width, height: 800, phone: false });
		const row = '[data-posthorse-setting="providerSummary"]';
		await browser.wait(`document.querySelector('${row}') !== null`);
		assert.equal(
			await browser.evaluate(
				`((row) => getComputedStyle(row).gridTemplateColumns.split(" ").length === 1 && row.scrollWidth <= row.clientWidth)(document.querySelector('${row}'))`,
			),
			true,
		);
	}
}

await test("Roam UI hardening", async (suite) => {
	if (!versionAtLeast(process.versions.node, 26, 15, 1)) {
		suite.skip(`pi-roam requires Node >= 26.15.1 (running ${process.versions.node}).`);
		return;
	}
	if (peerSkipReason !== undefined) {
		suite.skip(peerSkipReason);
		return;
	}
	const { BROWSER_SKIP, Browser, ids } = await import("@earendil-works/pi-roam/v1/testing");
	await checkCards(suite, ids.session("12345678-1234-4234-8234-123456789012"));
	await suite.test(
		"Roam UI interactions in Chromium",
		{ skip: BROWSER_SKIP, timeout: 45_000 },
		async (t) => {
			const dir = await mkdtemp(join(tmpdir(), "posthorse-ui-hardening-"));
			try {
				const browser = await Browser.start();
				try {
					await openBrowserFixture(browser, dir);
					await t.test(
						"R2-181: focus and Escape survive resizing in either direction",
						() => notesResize(browser),
					);
					await t.test(
						"R2-178 and R2-180: notes rekey, recover focus, and return to a surviving neighbor",
						() => notesLive(browser),
					);
					await t.test(
						"R2-182 and R2-183: open context choices update permissions, locale, target, and pending state",
						() => contextChoices(browser),
					);
					await t.test(
						"R2-190 and R2-191: saves and resets preserve focus and scope busy and error states",
						() => saveSettings(browser),
					);
					await t.test(
						"R2-192: Make previews valid drafts, avoids duplicate errors, and reloads overrides",
						() => makeSettings(browser),
					);
					await t.test(
						"R2-193 and R2-194: settings and notes scroll and reflow in the available space",
						() => layouts(browser),
					);
					assert.deepEqual(browser.errors, []);
				} finally {
					await browser.close();
				}
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	);
});
