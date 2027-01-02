import {
	isRecord,
	MESSAGE_ORIGIN_KINDS,
	optionalString,
	type EntryLike,
	type MessageOrigin,
} from "./core-contracts.ts";
import { codePointBoundary } from "./text-boundaries.ts";

export const UNKNOWN_ORIGIN: MessageOrigin = { kind: "unknown" };

export function posthorseOrigin(): MessageOrigin {
	return { kind: "extension", name: "posthorse" };
}

export function messageOrigin(message: unknown): MessageOrigin | undefined {
	return readOrigin(isRecord(message) ? message["origin"] : undefined);
}

export function readOrigin(origin: unknown): MessageOrigin | undefined {
	if (origin === undefined) {
		return undefined;
	}
	if (!isRecord(origin) || (origin["name"] !== undefined && typeof origin["name"] !== "string")) {
		return UNKNOWN_ORIGIN;
	}
	const kind = MESSAGE_ORIGIN_KINDS.find((value) => value === origin["kind"]);
	if (kind === undefined) {
		return UNKNOWN_ORIGIN;
	}
	const name = optionalString(origin["name"]);
	return name === undefined ? { kind } : { kind, name };
}

export function entryOrigin(entry: EntryLike): MessageOrigin | undefined {
	if (entry.type === "message") {
		return messageOrigin(entry.message);
	}
	return entry.type === "custom_message" ? messageOrigin(entry) : undefined;
}

export function sameOrigin(
	left: MessageOrigin | undefined,
	right: MessageOrigin | undefined,
): boolean {
	return left?.kind === right?.kind && left?.name === right?.name;
}

export function originLabel(origin: MessageOrigin): string {
	const name = origin.name
		?.toWellFormed()
		.replace(/[\p{Cc}\p{Bidi_Control}[\]\s]+/gu, " ")
		.trim();
	return name === undefined || name === ""
		? origin.kind
		: `${origin.kind}:${name.slice(0, codePointBoundary(name, 80))}`;
}
