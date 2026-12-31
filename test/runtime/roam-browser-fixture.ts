import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "@earendil-works/pi-roam/v1/testing";
import { REPO_ROOT as ROOT } from "./roam-compat-helpers.ts";

const ROAM = join(ROOT, "roam");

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
    const note = path === "" ? {entries: paths.map((entry, index) => {
      const [path, updatedAt] = typeof entry === "string" ? [entry, index] : entry;
      return {path, updatedAt, version: 1, bytes: 1};
    })}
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
  return h("div", {...data, style: {display: "grid"}}, h("div", null, label, h("small", null, description)), h("button", {disabled: onPick === undefined, onClick: () => onPick?.(options.find((option) => option.value !== value).value)}, options.find((option) => option.value === value)?.label));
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
    readOnly: false, overrides: undefined, prefill: undefined, inherited: {a: 24000, b: 48000}, makeState: null, ...more,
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
    return h("div", null, h(PosthorseSettingsMake, {workspace: session, blocked: s.blocked, overrides: s.overrides, prefill: s.prefill, onState}),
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

export async function buildBrowserFixture(dir: string): Promise<string> {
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
	return pathToFileURL(html).href;
}

export async function openBrowserFixture(browser: Browser, url: string): Promise<void> {
	await browser.size({ width: 1280, height: 800, phone: false });
	await browser.open(url);
	await browser.wait("window.fixture !== undefined");
}

export function focus(browser: Browser, selector: string): Promise<void> {
	return browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
}

export async function expectFocus(browser: Browser, selector: string): Promise<void> {
	assert.equal(
		await browser.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`),
		true,
		`Expected focus on ${selector}`,
	);
}
