import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POSTHORSE_REMINDER_ENTRY_KIND } from "../../src/durable/reminder.ts";
import { REPO_ROOT, stagePluginCopy, test, assertRoamValue } from "./roam-compat-helpers.ts";
import { openRoamWeb } from "./roam-web-fixture.ts";

await test("pi-roam accepts the packaged source without dist/", async (_roam, t) => {
	const dir = await mkdtemp(join(tmpdir(), "posthorse-roam-check-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await stagePluginCopy(dir);
	execFileSync(join(REPO_ROOT, "node_modules/.bin/pi-roam"), ["plugin", "check", dir], {
		encoding: "utf8",
		timeout: 30_000,
	});
});

await test("Chord registers the Roam settings page, Notes routes, commands, and reminders", async (roam, t) => {
	const {
		host,
		ctx,
		session,
		pane,
		thingPages,
		Commands,
		EntryRenderers,
		language,
		german,
		activeLanguage,
		markup,
	} = await openRoamWeb(roam, t);
	const { createElement } = await import("react");
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	const { messages } = await import("../../roam/messages.ts");
	const { api } = roam;
	const page = thingPages.get(PosthorseSettingsKind.name)?.value;
	assert.ok(page?.configuration === true && page.make && page.settings && page.title);
	const commands = (await host.registry(Commands, ctx)).value;
	for (const [locale, settings, entries] of [
		[
			language,
			"Posthorse settings",
			[
				["new-context", "New context…", "Fresh context", "Reset context"],
				["rollover", "Roll over context…", "Rollover"],
			],
		],
		[
			german,
			"Posthorse-Einstellungen",
			[
				["new-context", "Neuer Kontext…", "Frischer Kontext", "Kontext zurücksetzen"],
				["rollover", "Kontext wechseln…", "Rollover"],
			],
		],
	] as const) {
		assert.equal(api.renderMessage(page.title, locale), settings);
		for (const [id, title, ...terms] of entries) {
			const command = commands.get(`posthorse.${id}`)?.value;
			assert.ok(command?.searchTerms);
			assert.equal(api.renderMessage(command.title, locale), title);
			assert.deepEqual(
				command.searchTerms.map((term) => api.renderMessage(term, locale)),
				[`/${id}`, ...terms],
			);
		}
	}
	const en = messages.translations.find((entry) => entry.locale === "en");
	const de = messages.translations.find((entry) => entry.locale === "de");
	assert.ok(en && de);
	assert.deepEqual(Object.keys(de.messages).toSorted(), Object.keys(en.messages).toSorted());
	assert.ok(pane?.slot === "side");
	assert.equal(pane.keepMounted, true);
	for (const [destination, route] of [
		[{ path: "design/ideas.md" }, ["design", "ideas.md"]],
		[
			{ conversation: "1", path: "design/ideas.md" },
			[".posthorse-notes-1", "design", "ideas.md"],
		],
		[{ conversation: "1" }, [".posthorse-notes-1"]],
		[{ conversation: "not-a-conversation", path: "task.md" }, []],
		...["", "./task.md", "../task.md", "notes//task.md"].map(
			(path) => [{ conversation: "1", path }, []] as const,
		),
	] as const) {
		assert.deepEqual(pane.pieceOf(destination), route);
	}
	const conversation: unknown = "1";
	assertRoamValue(roam, roam.harness.ConversationKey, conversation);
	const renderPane = (...piece: string[]) =>
		markup(
			createElement(pane.component, {
				session,
				conversation,
				piece,
				onPiece: () => undefined,
			}),
		);
	assert.doesNotMatch(
		renderPane(".posthorse-notes-invalid", "task.md"),
		/Notes from another conversation/u,
	);
	for (const segments of [
		["", "task.md"],
		["folder/task.md"],
		["folder", "..", "task.md"],
		[".forks", "task.md"],
		["folder", ".posthorse-notes-3", "task.md"],
		["a\\b"],
		["\uD800"],
	]) {
		assert.doesNotMatch(
			renderPane(".posthorse-notes-2", ...segments),
			/Notes from another conversation/u,
			JSON.stringify(segments),
		);
	}
	assert.match(
		renderPane(".posthorse-notes-2", "folder", "task.md"),
		/Notes from another conversation.*Back to this conversation’s notes/su,
	);
	activeLanguage.set(german);
	assert.match(
		renderPane(".posthorse-notes-2"),
		/Notizen aus einer anderen Unterhaltung.*Zurück zu den Notizen dieser Unterhaltung/su,
	);
	activeLanguage.set(language);

	const renderer = (await host.registry(EntryRenderers, ctx)).value.get(
		POSTHORSE_REMINDER_ENTRY_KIND,
	);
	assert.ok(renderer);
	const reminder = (tokens: number, contextWindow: number) =>
		createElement(renderer.value.component, {
			key: tokens,
			entry: {
				kind: POSTHORSE_REMINDER_ENTRY_KIND,
				data: {
					version: 1,
					tokens,
					contextWindow,
				},
			},
			committed: undefined,
			conversation,
			session,
		});
	for (const [tokens, window] of [
		[NaN, 10],
		[Infinity, 10],
		[-1, 10],
		[1, 0],
		[1, Infinity],
		[1e308, 1],
	] as const) {
		assert.doesNotMatch(markup(reminder(tokens, window)), /context window used/u);
	}
	const html = markup([reminder(7200, 10_000), reminder(0, 10_000)]);
	const labels = [...html.matchAll(/role="note" aria-labelledby="([^"]+)"/gu)]
		.map((match) => match[1])
		.filter((label) => label !== undefined);
	assert.equal(labels.length, 2);
	assert.equal(new Set(labels).size, 2);
	for (const label of labels) {
		assert.ok(html.includes(`<strong id="${label}">Task-note reminder</strong>`));
	}
	assert.match(
		html,
		/72% of context window.*Update the task’s current-state note if it is stale.*0% of context window/su,
	);
	assert.doesNotMatch(html, /<style\b|\sstyle=/iu);
});
