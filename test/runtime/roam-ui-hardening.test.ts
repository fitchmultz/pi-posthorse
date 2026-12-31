import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "./roam-compat-helpers.ts";
import {
	buildBrowserFixture,
	expectFocus,
	focus,
	openBrowserFixture,
} from "./roam-browser-fixture.ts";
import type { Browser } from "@earendil-works/pi-roam/v1/testing";

await test("Roam UI in Chromium", async (roam, t) => {
	const { Browser, BROWSER_SKIP } = roam.testing;
	if (BROWSER_SKIP !== false) {
		t.skip(BROWSER_SKIP);
		return;
	}
	const dir = await mkdtemp(join(tmpdir(), "posthorse-roam-browser-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const url = await buildBrowserFixture(dir);
	const scenario = async (name: string, run: (browser: Browser) => Promise<void>) => {
		await t.test(name, { timeout: 30_000 }, async () => {
			const browser = await Browser.start();
			try {
				await openBrowserFixture(browser, url);
				await run(browser);
				assert.deepEqual(browser.errors, []);
			} finally {
				await browser.close();
			}
		});
	};

	const notesNav = 'nav[aria-label="Notes"]';
	const readerScroll = '[role="region"][tabindex="0"]';
	const back = '[aria-label="Back to notes"]';
	const current = `${notesNav} button[aria-current="true"]`;

	await scenario("Notes keep keyboard focus across narrow and wide layouts", async (browser) => {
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
	});

	await scenario("Notes preserve focus when shown, switched, or removed", async (browser) => {
		await browser.wait('document.querySelector("#outside") !== null');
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
			`fixture.patch({index: {[fixture.otherSession + "/1"]: [["older.md", 1], ["selected.md", 2], ["newest.md", 2]]}})`,
		);
		await browser.wait(`document.querySelector('${current}') !== null`);
		assert.deepEqual(
			await browser.evaluate(
				`[...document.querySelectorAll('${notesNav} button')].map(button => [button.textContent.match(/^[^.]+\\.md/u)?.[0], button.getAttribute("aria-current")])`,
			),
			[
				["newest.md", null],
				["selected.md", "true"],
				["older.md", null],
			],
		);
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
		await browser.evaluate(
			`fixture.patch({index: {[fixture.otherSession + "/1"]: ["older.md"]}})`,
		);
		await browser.wait(`document.querySelector('${notesNav} button') !== null`);
		await expectFocus(browser, notesNav);
		await browser.evaluate('fixture.patch({path: {path: "older.md"}})');
		await browser.wait(`document.activeElement.matches('${readerScroll}')`);
		await browser.evaluate(
			`fixture.patch({conversation: "2", path: undefined, index: {[fixture.otherSession + "/2"]: ["older.md"]}})`,
		);
		await browser.wait(`document.querySelector('${readerScroll}') === null`);
		await expectFocus(browser, notesNav);
	});

	await scenario(
		"Open context commands track permissions, locale, target, and pending requests",
		async (browser) => {
			await browser.evaluate('fixture.mount("commands", { query: "run tests" })');
			await browser.wait('fixture.hasCommand("new-context")');
			await browser.evaluate('fixture.open("new-context")');
			await browser.wait('document.querySelector("#pick") !== null');
			assert.equal(await browser.evaluate("document.querySelector('#pick').disabled"), true);
			assert.match(await browser.text("#hint"), /Follow-up message.*Not available/u);
			await browser.evaluate(
				'fixture.patch({send: true, conversation: "2"}); fixture.locale("de")',
			);
			await browser.wait(
				'/senden: run tests/u.test(document.querySelector("#pick")?.textContent ?? "")',
			);
			await focus(browser, "#pick");
			await browser.enter();
			await browser.wait(
				'fixture.calls.length === 1 && document.querySelector("#pick") === null',
			);
			assert.deepEqual(
				await browser.evaluate(
					"fixture.calls.map(({op, conversation}) => [op, conversation])",
				),
				[["newContext", "2"]],
			);
			await browser.evaluate('fixture.open("rollover")');
			await browser.wait('document.querySelector("#pick")?.disabled === true');
			assert.match(await browser.text("#hint"), /zurückgesetzt oder gewechselt/u);
			await browser.evaluate("fixture.finish()");
			await browser.wait("fixture.calls.length === 2");
			assert.equal(await browser.evaluate('document.querySelector("#pick").disabled'), true);
			await browser.evaluate(
				'fixture.finish(); fixture.patch({send: false}); fixture.locale("en")',
			);
			await browser.wait(
				'/Follow-up message.*Not available/u.test(document.querySelector("#hint")?.textContent ?? "")',
			);
			assert.equal(await browser.evaluate('document.querySelector("#pick").disabled'), true);
			await browser.evaluate('fixture.patch({query: ""})');
			await browser.wait('document.querySelector("#pick")?.disabled === false');
		},
	);

	const settings = "[data-posthorse-settings]";
	const save = (field: string) => `[data-posthorse-save="${field}"]`;
	const input = (field: string) => `[data-posthorse-setting="${field}"] input`;

	await scenario(
		"Settings saves and resets preserve focus and scope busy and error states",
		async (browser) => {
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
			await browser.evaluate(
				'fixture.locale("de"); fixture.setInput("keepRecentTokens", "38000")',
			);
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
			assert.equal(
				await browser.evaluate('document.querySelectorAll("[role=alert]").length'),
				0,
			);
			await browser.evaluate("fixture.patch({readOnly: false});");
			await browser.wait(`document.querySelector('${input("reserveTokens")}') !== null`);
			assert.equal(
				await browser.evaluate('document.querySelectorAll("[role=alert]").length'),
				0,
			);
			await focus(browser, "[data-posthorse-reset-all]");
			await browser.enter();
			await browser.wait("fixture.calls.length === 3");
			await browser.evaluate("fixture.finish()");
			await browser.wait('document.querySelector("[data-posthorse-reset-all]") === null');
			await expectFocus(browser, input("softReminderBandFraction"));
		},
	);

	await scenario(
		"Settings creation previews valid drafts and reloads workspace overrides",
		async (browser) => {
			const proactive = '[data-posthorse-setting="proactiveNewContext"] button';
			await browser.evaluate(
				'fixture.mount("make", {overrides: "a", prefill: {proactiveNewContext: true}})',
			);
			await browser.wait(
				`document.querySelector('${input("reserveTokens")}')?.value === "24000"`,
			);
			assert.equal(await browser.text(proactive), "Enabled");
			assert.equal(
				await browser.evaluate(`document.querySelector('${proactive}').disabled`),
				false,
			);
			await browser.type(input("softReminderBandMaxTokens"), "32000");
			await browser.evaluate('fixture.setInput("reserveTokens", "invalid")');
			await browser.wait(
				'/Enter a whole number/u.test(document.querySelector("#footer")?.textContent ?? "")',
			);
			assert.match(
				await browser.text(`${settings} [data-posthorse-incomplete-band]`),
				/Set both/u,
			);
			assert.doesNotMatch(await browser.text(settings), /Enter a whole number/u);
			await browser.evaluate("fixture.patch({blocked: true})");
			await browser.wait(`document.querySelector('${input("reserveTokens")}') === null`);
			assert.equal(await browser.text(proactive), "Enabled");
			assert.equal(
				await browser.evaluate(`document.querySelector('${proactive}').disabled`),
				true,
			);
			assert.equal(
				await browser.evaluate(
					`document.querySelector('${settings}').getAttribute('aria-busy')`,
				),
				"false",
			);
			assert.match(
				await browser.text('[data-posthorse-setting="softReminderBandMaxTokens"]'),
				/32,000 tokens/u,
			);
			await browser.evaluate('fixture.patch({blocked: false, overrides: "b"})');
			await browser.wait(
				`document.querySelector('${input("reserveTokens")}')?.value === "48000"`,
			);
			assert.equal(
				await browser.evaluate(
					`document.querySelector('${input("softReminderBandMaxTokens")}').value`,
				),
				"",
			);
		},
	);

	await scenario(
		"Notes and settings remain readable and keyboard-scrollable at narrow widths",
		async (browser) => {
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
				await browser.evaluate(
					`document.querySelector('${table}').getAttribute("aria-label")`,
				),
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
		},
	);
});
