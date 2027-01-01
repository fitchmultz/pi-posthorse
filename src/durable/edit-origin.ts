import type { EntryRecord } from "@earendil-works/pi-durable";
import type { MessageOrigin } from "../core-contracts.ts";
import { messageOrigin, UNKNOWN_ORIGIN } from "../message-origin.ts";
import type { DurableMessage } from "./types.ts";

type ReplacementSource = {
	readonly origin: MessageOrigin | undefined;
	readonly ambiguous: boolean;
	readonly user: boolean;
};

/** A replacement array has no per-message mapping except for a singleton user-to-user edit. */
export function replacementSource(
	original: readonly DurableMessage[],
	replacements: number,
): ReplacementSource {
	const [first] = original;
	if (original.length === 1 && replacements === 1 && first?.role === "user") {
		return { origin: messageOrigin(first), ambiguous: false, user: true };
	}
	const users = original.filter((message) => message.role === "user");
	return {
		origin: users.some((message) => messageOrigin(message) !== undefined)
			? UNKNOWN_ORIGIN
			: undefined,
		ambiguous: true,
		user: users.length !== 0,
	};
}

/** Native projection distrusts a replacement's tag when no typed source substantiates it. */
export function projectedEditOrigin(
	source: ReplacementSource,
	rawOrigin: MessageOrigin | undefined,
): MessageOrigin | undefined {
	return source.origin ?? (rawOrigin === undefined ? undefined : UNKNOWN_ORIGIN);
}

/** An untagged singleton can still use its original entry's legacy source facts. */
export function recoveryEditOrigin(
	source: ReplacementSource,
	rawOrigin: MessageOrigin | undefined,
): MessageOrigin | undefined {
	return !source.user || (source.ambiguous && rawOrigin !== undefined)
		? UNKNOWN_ORIGIN
		: source.origin;
}

type MatchedEditOrigin = {
	readonly entry: EntryRecord;
	readonly replaced: boolean;
	readonly origin: MessageOrigin | undefined;
	readonly rawOrigin: MessageOrigin | undefined;
	readonly projectedOrigin: MessageOrigin | undefined;
};

export function matchEditOrigin(
	entry: EntryRecord,
	source: ReplacementSource | undefined,
	rawOrigin: MessageOrigin | undefined,
): MatchedEditOrigin {
	if (source === undefined) {
		return { entry, replaced: false, rawOrigin, projectedOrigin: rawOrigin, origin: rawOrigin };
	}
	// Older hosts use the raw replacement tag, while native projection preserves lineage.
	return {
		entry,
		replaced: true,
		rawOrigin,
		projectedOrigin: projectedEditOrigin(source, rawOrigin),
		origin: recoveryEditOrigin(source, rawOrigin),
	};
}
