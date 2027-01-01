import type { ExtensionAPI, MessageRenderer } from "@earendil-works/pi-coding-agent";
import {
	Box,
	MouseRegion,
	truncateToWidth,
	type Component,
	type Text,
} from "@earendil-works/pi-tui";
import { PREVIEW_ROWS, caret, clean, hint, leadingRows, textBlock, textOf } from "./src/ui/text.ts";
import { REMINDER_TYPE, RESET_DEFERRED_TYPE } from "./src/core-contracts.ts";

export type { PosthorseDisplay } from "./src/ui/display.ts";
export { toolCards } from "./src/ui/cards.ts";

interface ExpansionState {
	readonly global: boolean;
	expanded: boolean;
}

function localExpansion(
	states: WeakMap<object, ExpansionState>,
	message: object,
	globalExpanded: boolean,
): ExpansionState {
	let state = states.get(message);
	if (state === undefined || state.global !== globalExpanded) {
		state = { global: globalExpanded, expanded: globalExpanded };
		states.set(message, state);
	}
	return state;
}

function createMessageRenderer(
	states: WeakMap<object, ExpansionState>,
	label: string,
): MessageRenderer {
	return (message, options, theme) => {
		const nativeToggle = typeof Reflect.get(options, "compactView") === "boolean";
		const view = nativeToggle ? undefined : localExpansion(states, message, options.expanded);
		const raw = textOf(message.content);
		const expandHint = options.keyHint("app.tools.expand", "to expand");
		let fullText: Text | undefined;
		let previewText: ReturnType<typeof leadingRows> | undefined;
		let expandable = false;
		let cached:
			| { readonly width: number; readonly lines: ReturnType<Component["render"]> }
			| undefined;
		const messageLines = (inner: number, expanded: boolean): string[] => {
			const rows = expanded
				? (fullText ??= textBlock(raw, theme, "customMessageText")).render(inner)
				: (previewText ??= leadingRows(raw, theme, "customMessageText", PREVIEW_ROWS))(
						inner,
					);
			const hidden = rows.length > PREVIEW_ROWS;
			expandable = hidden;
			const title = hidden ? `${caret(expanded)} ${label}` : label;
			const heading = truncateToWidth(
				theme.fg("customMessageLabel", theme.bold(clean(title))),
				inner,
			);
			return expanded
				? [heading, ...rows]
				: [
						heading,
						...rows.slice(0, PREVIEW_ROWS),
						...(hidden ? [hint(theme, inner, expandHint)] : []),
					];
		};
		const content: Component = {
			invalidate() {
				fullText = undefined;
				previewText = undefined;
				cached = undefined;
			},
			render(width) {
				if (cached?.width === width) {
					return cached.lines;
				}
				const padding = Math.min(
					options.outputPad,
					Math.max(0, Math.floor((width - 1) / 2)),
				);
				const inner = Math.max(1, width - padding * 2);
				const rows = messageLines(inner, view?.expanded ?? options.expanded);
				const box = new Box(padding, 1, (line) => theme.bg("customMessageBg", line));
				box.addChild({
					render: () => rows,
					invalidate() {
						// The parent rebuilds this stateless box for every render.
					},
				});
				const lines = box.render(width);
				cached = { width, lines };
				return lines;
			},
		};
		if (view === undefined) {
			return content;
		}
		return new MouseRegion(content, (event) => {
			if (event.type !== "click" || event.button !== "left" || !expandable) {
				return;
			}
			view.expanded = !view.expanded;
			content.invalidate();
			return { handled: true };
		});
	};
}

/** Each saved message owns its click state; global expansion resets that local choice. */
export function registerPosthorseMessages(pi: ExtensionAPI): void {
	const states = new WeakMap<object, ExpansionState>();
	pi.registerMessageRenderer(REMINDER_TYPE, createMessageRenderer(states, "Checkpoint reminder"));
	pi.registerMessageRenderer(
		RESET_DEFERRED_TYPE,
		createMessageRenderer(states, "Reset deferred"),
	);
}
