import type { ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { Box, MouseRegion, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clean } from "./ui/text.ts";

function controls(keys: KeybindingsManager): string {
	const up = keys.getKeys("tui.select.up").at(0);
	const down = keys.getKeys("tui.select.down").at(0);
	const cancel = keys.getKeys("tui.select.cancel").at(0);
	const scroll = [up === "up" ? "↑" : up, down === "down" ? "↓" : down].join("/");
	const close = cancel === "escape" ? "esc" : (cancel ?? "q");
	return `${scroll} scroll · ${close} close`;
}

function movement(data: string, keys: KeybindingsManager, page: number): number {
	if (keys.matches(data, "tui.select.up")) {
		return -1;
	}
	if (keys.matches(data, "tui.select.down")) {
		return 1;
	}
	if (keys.matches(data, "tui.select.pageUp")) {
		return -page;
	}
	return keys.matches(data, "tui.select.pageDown") ? page : 0;
}

export async function showHandoffViewer(
	ctx: ExtensionContext,
	title: string,
	content: string,
): Promise<void> {
	if (!ctx.hasUI) {
		console.info(content);
		return;
	}
	if (ctx.mode !== "tui") {
		const preview = clean(content)
			.split("\n", 3)
			.map((line) => truncateToWidth(line, 100));
		ctx.ui.notify(
			[clean(title), ...preview, "/posthorse-handoff export [path]"].join("\n"),
			"info",
		);
		return;
	}
	const body = clean(content).trimEnd().replaceAll("\t", "    ");
	await ctx.ui.custom<undefined>(
		(tui, theme, keys, done) => {
			let offset = 0;
			let page = 1;
			let columns = 0;
			let lines: string[] = [];
			function scroll(delta: number): boolean {
				const before = offset;
				offset = Math.max(0, Math.min(lines.length - page, offset + delta));
				return before !== offset;
			}
			const region = new MouseRegion(
				{
					invalidate() {
						columns = 0;
					},
					render(width) {
						const pad = width >= 8 ? 2 : 0;
						const inner = Math.max(1, width - pad * 2);
						if (columns !== inner) {
							columns = inner;
							lines = wrapTextWithAnsi(body, inner);
						}
						page = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 6);
						scroll(0);
						const visible = lines.slice(offset, offset + page);
						const position = `lines ${offset + 1}-${offset + visible.length} of ${lines.length}`;
						const footer = `${controls(keys)} · ${position}`;
						const rule = theme.fg("borderMuted", "─".repeat(inner));
						const rows = [
							truncateToWidth(theme.fg("accent", theme.bold(clean(title))), inner),
							rule,
							...visible.map((line) => truncateToWidth(line, inner)),
							rule,
							truncateToWidth(theme.fg("dim", footer), inner),
						];
						const box = new Box(pad, 1, (line) => theme.bg("customMessageBg", line));
						box.addChild({
							render: () => rows,
							invalidate() {
								// Rebuilt per render frame with current scroll slice.
							},
						});
						return box.render(width);
					},
				},
				(event) => {
					if (event.type === "wheel") {
						return { handled: true, render: scroll(event.wheelDelta ?? 0) };
					}
					return;
				},
			);
			return {
				capturesViewportInput: true,
				render: (width) => region.render(width),
				invalidate: () => region.invalidate(),
				handleMouse: (event) => region.handleMouse(event),
				handleInput(data) {
					if (data === "q" || keys.matches(data, "tui.select.cancel")) {
						done(undefined);
					} else if (scroll(movement(data, keys, page))) {
						tui.requestRender();
					}
				},
			};
		},
		{ overlay: true, overlayOptions: { width: "90%" } },
	);
}
