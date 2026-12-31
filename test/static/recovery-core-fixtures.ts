import assert from "node:assert/strict";
import { contextStart } from "../../src/boundary.ts";
import {
	AUTO_HANDOFF_PREFIX,
	posthorseDetails,
	type EntryLike,
	type ProjectedEntry,
} from "../../src/core-contracts.ts";
import type { RecoveryEvidenceCollector } from "../../src/host.ts";
import { buildAutoRecovery } from "../../src/recovery.ts";
import type { PreparationFileOps } from "../../src/recovery-working-set.ts";

export function owner(id: string | undefined, content: unknown, timestamp?: string): EntryLike {
	const time = timestamp ?? (id === undefined ? undefined : `time-${id}`);
	return {
		type: "message",
		...(id === undefined ? {} : { id }),
		...(time === undefined ? {} : { timestamp: time }),
		message: { role: "user", content },
	};
}

export function autoRollover(
	id: string | undefined,
	firstKeptEntryId: string | null = null,
): EntryLike {
	return {
		type: "compaction",
		...(id === undefined ? {} : { id }),
		firstKeptEntryId,
		details: posthorseDetails("threshold"),
		summary: AUTO_HANDOFF_PREFIX,
	};
}

export function customNotice(
	id: string | undefined,
	customType: string,
	content: string,
	options?: {
		readonly details?: unknown;
		readonly display?: boolean | undefined;
		readonly timestamp?: string | undefined;
	},
): EntryLike {
	return {
		type: "custom_message",
		...(id === undefined ? {} : { id }),
		timestamp: options?.timestamp ?? "2026-11-16T10:02:00Z",
		customType,
		display: options?.display ?? true,
		content,
		...(options?.details === undefined ? {} : { details: options.details }),
	};
}

export function toolCallMessage(
	id: string | undefined,
	calls: readonly Record<string, unknown>[],
	options?: {
		readonly stopReason?: string | undefined;
		readonly timestamp?: string | undefined;
	},
): EntryLike {
	return {
		type: "message",
		...(id === undefined ? {} : { id }),
		timestamp: options?.timestamp ?? "2026-11-16T10:01:00Z",
		message: {
			role: "assistant",
			stopReason: options?.stopReason ?? "toolUse",
			content: calls,
		},
	};
}

export function toolResultMessage(
	id: string | undefined,
	toolCallId: string | undefined,
	toolName: string | undefined,
	options?: {
		readonly content?: unknown;
		readonly details?: unknown;
		readonly isError?: boolean | undefined;
		readonly namespace?: string | undefined;
		readonly nestedCalls?: unknown;
		readonly timestamp?: string | undefined;
	},
): EntryLike {
	return {
		type: "message",
		...(id === undefined ? {} : { id }),
		timestamp: options?.timestamp ?? "2026-11-16T10:01:01Z",
		message: {
			role: "toolResult",
			...(toolCallId === undefined ? {} : { toolCallId }),
			...(toolName === undefined ? {} : { toolName }),
			...(options?.namespace === undefined ? {} : { namespace: options.namespace }),
			isError: options?.isError === true,
			...(options?.content === undefined ? {} : { content: options.content }),
			...(options?.details === undefined ? {} : { details: options.details }),
			...(options?.nestedCalls === undefined ? {} : { nestedCalls: options.nestedCalls }),
		},
	};
}

export function toolPair(
	callEntryId: string,
	resultEntryId: string,
	callId: string,
	toolName: string,
	args: Readonly<Record<string, unknown>>,
	result: {
		readonly details?: unknown;
		readonly content?: string | undefined;
		readonly isError?: boolean | undefined;
		readonly namespace?: string | undefined;
		readonly executionArguments?: Readonly<Record<string, unknown>> | undefined;
	} = {},
): EntryLike[] {
	return [
		toolCallMessage(callEntryId, [
			{
				type: "toolCall",
				id: callId,
				name: toolName,
				...(result.namespace === undefined ? {} : { namespace: result.namespace }),
				arguments: args,
				...(result.executionArguments === undefined
					? {}
					: { executionArguments: result.executionArguments }),
			},
		]),
		toolResultMessage(resultEntryId, callId, toolName, {
			namespace: result.namespace,
			isError: result.isError,
			content: result.content ?? JSON.stringify(result.details ?? {}),
			details: result.details,
		}),
	];
}

export function projectFromCurrent(
	entries: readonly EntryLike[],
	omittedIds: ReadonlySet<string> = new Set(),
): ProjectedEntry[] {
	return entries.slice(contextStart(entries).start).map((sourceEntry): ProjectedEntry => {
		if (
			sourceEntry.type === "custom" ||
			(sourceEntry.id !== undefined && omittedIds.has(sourceEntry.id))
		) {
			return { sourceEntry, messages: [] };
		}
		if (sourceEntry.type === "custom_message") {
			return {
				sourceEntry,
				messages: [
					{
						role: "custom",
						customType: sourceEntry.customType,
						content: sourceEntry.content,
						details: sourceEntry.details,
					},
				],
			};
		}
		return {
			sourceEntry,
			messages: [sourceEntry.message ?? { role: "custom", content: sourceEntry.content }],
		};
	});
}

type RecoverOptions = {
	readonly maxChars?: number | undefined;
	readonly sessionId?: string | undefined;
	readonly registered?: boolean | undefined;
	readonly retained?: readonly string[] | undefined;
	readonly omitted?: readonly string[] | undefined;
	readonly preparedFirstKeptEntryId?: string | undefined;
	readonly fileOps?: PreparationFileOps | undefined;
	readonly cwd?: string | undefined;
	readonly projected?: readonly ProjectedEntry[] | undefined;
	readonly collectEvidence?: RecoveryEvidenceCollector | undefined;
};

export function recover(
	entries: readonly EntryLike[],
	options: RecoverOptions = {},
): ReturnType<typeof buildAutoRecovery> {
	const limit = options.maxChars ?? 20_000;
	const projected =
		options.projected ??
		projectFromCurrent(
			entries,
			options.omitted === undefined ? undefined : new Set(options.omitted),
		);
	const result = buildAutoRecovery(entries, projected, limit, {
		sessionId: options.sessionId,
		ownerQuestionRegistered: options.registered ?? true,
		retainedEntryIds: new Set(options.retained),
		preparedFirstKeptEntryId: options.preparedFirstKeptEntryId,
		fileOps: options.fileOps,
		cwd: options.cwd,
		collectEvidence: options.collectEvidence,
	});
	assert.ok(result.handoff.length <= Math.max(0, limit), `${result.handoff.length} > ${limit}`);
	assert.ok(result.handoff.isWellFormed(), "handoff must be well-formed UTF-16");
	return result;
}
