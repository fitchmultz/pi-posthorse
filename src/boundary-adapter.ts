import { classifyBoundary, type BoundaryKind } from "./boundary.ts";
import {
	AUTO_HANDOFF_PREFIX,
	isRecord,
	optionalString,
	presentText,
	stripDurableSummaryEnvelope,
	unknownArray,
} from "./core-contracts.ts";
import { hasStoredProviderSummary } from "./durable/host.ts";

type UniversalBoundaryKind = BoundaryKind | "reset";
export type UniversalBoundaryRecord = {
	readonly source: "coding-agent" | "durable";
	readonly kind: UniversalBoundaryKind;
	readonly reason: string | undefined;
	readonly window: boolean;
	readonly chainsAncestry: boolean;
	readonly freshGuidance: boolean;
	readonly firstKeptId: string | number | null;
	readonly providerSummaryBlocked: boolean;
	readonly summaryText: string;
};

function userText(model: unknown): string {
	const message = unknownArray(model)?.find((item) => isRecord(item) && item["role"] === "user");
	if (!isRecord(message)) {
		return "";
	}
	const { content } = message;
	return (
		optionalString(content) ??
		unknownArray(content)
			?.flatMap((part) => {
				const text =
					isRecord(part) && part["type"] === "text"
						? presentText(part["text"])
						: undefined;
				return text === undefined ? [] : [text];
			})
			.join("\n") ??
		""
	);
}

function durableFirstKeptId(head: unknown): string | number | null {
	if (typeof head === "number") {
		return Number.isSafeInteger(head) && head >= 0 ? head : null;
	}
	return presentText(head) ?? null;
}

function codingAgentBoundary(
	entry: Readonly<Record<string, unknown>>,
): UniversalBoundaryRecord | undefined {
	const summaryText = optionalString(entry["summary"]) ?? "";
	const boundary = classifyBoundary({
		type: "compaction",
		summary: summaryText,
		details: entry["details"],
		providerSummary: entry["providerSummary"],
	});
	if (boundary === undefined) {
		return;
	}
	return {
		...boundary,
		source: "coding-agent",
		reason: isRecord(entry["details"]) ? optionalString(entry["details"]["reason"]) : undefined,
		firstKeptId: presentText(entry["firstKeptEntryId"]) ?? null,
		providerSummaryBlocked: !boundary.freshGuidance,
		summaryText,
	};
}

function durableCompactionBoundary(
	entry: Readonly<Record<string, unknown>>,
	base: Omit<
		UniversalBoundaryRecord,
		"kind" | "reason" | "window" | "chainsAncestry" | "summaryText"
	>,
	text: string,
): UniversalBoundaryRecord | undefined {
	const stripped = stripDurableSummaryEnvelope(text.trim());
	const body = stripped.wrapped ? stripped.body : text;
	const reason = isRecord(entry["data"]) ? entry["data"]["reason"] : undefined;
	if (reason !== "threshold" && reason !== "overflow" && reason !== "manual") {
		if (!base.providerSummaryBlocked) {
			return;
		}
		return {
			...base,
			kind: "native",
			reason: optionalString(reason),
			window: false,
			chainsAncestry: false,
			summaryText: body,
		};
	}
	const handoff = body.trim().startsWith(AUTO_HANDOFF_PREFIX);
	const posthorseWindow = handoff || base.providerSummaryBlocked;
	const kind = reason === "manual" ? "rollover" : "automatic";
	return {
		...base,
		kind: posthorseWindow ? kind : "native",
		reason,
		window: posthorseWindow,
		chainsAncestry: handoff,
		summaryText: body,
	};
}

export function classifyUniversalBoundary(entry: unknown): UniversalBoundaryRecord | undefined {
	if (!isRecord(entry)) {
		return;
	}
	if (entry["type"] === "compaction") {
		return codingAgentBoundary(entry);
	}
	if (entry["kind"] !== "pi.compaction" && entry["kind"] !== "pi.reset") {
		return;
	}
	const providerSummaryBlocked =
		entry["kind"] === "pi.compaction" && hasStoredProviderSummary(entry);
	const base = {
		source: "durable",
		freshGuidance: !providerSummaryBlocked,
		firstKeptId: durableFirstKeptId(entry["head"]),
		providerSummaryBlocked,
	} as const;
	const text = userText(entry["model"]);
	if (entry["kind"] === "pi.reset") {
		return {
			...base,
			kind: "reset",
			reason: "reset",
			window: true,
			chainsAncestry: false,
			summaryText: text,
		};
	}
	return durableCompactionBoundary(entry, base, text);
}
