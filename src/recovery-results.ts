import { presentText, safeJsonStringify, type EntryLike, type ToolCallLike } from "./contracts.ts";
import {
	excerpt,
	journalMedia,
	mediaRecoveryLine,
	textOf,
	toolCalls,
	toolIdentity,
} from "./message-text.ts";
import { sanitizeFullId, sanitizeHeaderField } from "./recovery-records.ts";

const MAX_RESULT_HEADER_ID_CHARS = 120;
const MAX_CALL_ARGUMENTS_CHARS = 240;
const MAX_EXECUTION_ARGUMENTS_CHARS = 160;
const MAX_ARGUMENTS_ERROR_CHARS = 120;
const MIN_OUTPUT_PRIORITY_CHARS = 300;
const MIN_ARGS_DISPLAY_CHARS = 48;

export type RecoveryEntry = EntryLike & {
	readonly retained: boolean;
	readonly prepared?: boolean | undefined;
	readonly cwd?: string | undefined;
	readonly background?: {
		readonly runId: string | undefined;
		readonly calls: readonly unknown[];
	};
};
const INCOMPLETE_STOPS = new Set(["error", "aborted", "length"]);
export type LinkedCall = { readonly entry: RecoveryEntry; readonly block: ToolCallLike };
export type RecoveryBlock = {
	readonly result: RecoveryEntry;
	readonly header: string;
	readonly text: string;
	readonly output: string;
	readonly identity: string;
	readonly argumentsText: string;
};
export type RecoveryBatch = {
	readonly callId?: string | undefined;
	readonly blocks: readonly RecoveryBlock[];
};
export function callsById(entries: readonly RecoveryEntry[]): Map<string, LinkedCall> {
	const calls = new Map<string, LinkedCall>();
	const duplicates = new Set<string>();
	for (const entry of entries) {
		if (entry.message?.role !== "assistant") {
			continue;
		}
		for (const block of toolCalls(entry.message.content)) {
			const id = presentText(block.id);
			if (id === undefined || duplicates.has(id)) {
				continue;
			}
			if (calls.has(id)) {
				calls.delete(id);
				duplicates.add(id);
			} else {
				calls.set(id, { entry, block });
			}
		}
	}
	return calls;
}
function assistantMatchesTrailing(content: unknown, trailingCallIds: ReadonlySet<string>): boolean {
	return toolCalls(content).some((call) => {
		const id = presentText(call.id);
		return id !== undefined && trailingCallIds.has(id);
	});
}
function trailingStart(entries: readonly EntryLike[]): number {
	const trailingCallIds = new Set<string>();
	for (let i = entries.length - 1; i >= 0; i--) {
		const message = entries[i]?.message;
		if (message?.role === "toolResult") {
			const callId = presentText(message.toolCallId);
			if (callId !== undefined) {
				trailingCallIds.add(callId);
			}
		} else if (message?.role === "assistant") {
			const invalid = INCOMPLETE_STOPS.has(message.stopReason ?? "");
			if (!invalid || assistantMatchesTrailing(message.content, trailingCallIds)) {
				return i;
			}
		}
	}
	return -1;
}
function resultOutput(result: EntryLike): string {
	const message = result.message ?? {};
	const resultId = sanitizeFullId(result.id);
	const output = [
		textOf(message).trim(),
		mediaRecoveryLine(journalMedia(message.content), resultId),
	]
		.filter((part) => part !== "")
		.join("\n");
	return output === "" ? "(empty result)" : output;
}
function boundedExecutionText(call: ToolCallLike): string {
	const execution =
		call.executionArguments === undefined
			? ""
			: `\nExecution arguments: ${excerpt(safeJsonStringify(call.executionArguments), MAX_EXECUTION_ARGUMENTS_CHARS)}`;
	const error = presentText(call.argumentsError);
	const errorLine =
		error === undefined
			? ""
			: `\nArguments error: ${excerpt(error.toWellFormed(), MAX_ARGUMENTS_ERROR_CHARS)}`;
	return `${execution}${errorLine}`;
}
function callProvenance(
	matching: LinkedCall | undefined,
	allLinked: boolean,
): { readonly entryLine: string; readonly argumentsText: string } {
	if (matching === undefined) {
		return { entryLine: "\nNo matching projected call", argumentsText: "" };
	}
	const entryLine = allLinked
		? ""
		: `\nCall entry: ${sanitizeHeaderField(matching.entry.id, "unknown", MAX_RESULT_HEADER_ID_CHARS)}`;
	const args = excerpt(
		safeJsonStringify(matching.block.arguments ?? {}),
		MAX_CALL_ARGUMENTS_CHARS,
	);
	return {
		entryLine,
		argumentsText: `\nCall arguments: ${args}${boundedExecutionText(matching.block)}`,
	};
}
function resultBlock(
	result: RecoveryEntry,
	toolCallId: string,
	matching: LinkedCall | undefined,
	allLinked: boolean,
): RecoveryBlock {
	const message = result.message ?? {};
	const name = toolIdentity(
		presentText(message.toolName) ?? presentText(matching?.block.name),
		presentText(message.namespace) ?? presentText(matching?.block.namespace),
	).toWellFormed();
	const resultId = sanitizeHeaderField(result.id, "unknown", MAX_RESULT_HEADER_ID_CHARS);
	const output = resultOutput(result);
	const { entryLine, argumentsText } = callProvenance(matching, allLinked);
	const identity = `\n\nTool: ${name}\nCall ID: ${sanitizeFullId(toolCallId)}${entryLine}`;
	return {
		result,
		header: `[${message.isError === true ? "error" : "result"} entry ${resultId}]`,
		text: `${output}${identity}${argumentsText}`,
		output,
		identity,
		argumentsText,
	};
}
/** Preserve result output tail and tool/call identity ahead of bulky call arguments under tight caps. */
export function formatRecoveryBlock(block: RecoveryBlock, limit: number): string {
	if (limit <= 0) {
		return "";
	}
	if (block.text.length <= limit) {
		return block.text;
	}
	if (block.identity.length >= limit) {
		return excerpt(block.identity.trimStart(), limit);
	}
	const remaining = limit - block.identity.length;
	let args = "";
	let outputRoom = remaining;
	if (block.argumentsText !== "") {
		const slack = Math.max(
			remaining - block.output.length,
			remaining - MIN_OUTPUT_PRIORITY_CHARS,
		);
		const argsRoom = Math.min(block.argumentsText.length, slack);
		if (argsRoom >= block.argumentsText.length) {
			args = block.argumentsText;
			outputRoom = remaining - args.length;
		} else if (argsRoom >= MIN_ARGS_DISPLAY_CHARS) {
			args = excerpt(block.argumentsText, argsRoom);
			outputRoom = remaining - args.length;
		}
	}
	const output = outputRoom > 0 ? excerpt(block.output, outputRoom) : "";
	return `${output}${block.identity}${args}`;
}
/** Async receipts may arrive after a response; completion does not establish receipt delivery. */
export function recoverableToolResults(
	entries: readonly RecoveryEntry[],
	calls: ReadonlyMap<string, LinkedCall> = callsById(entries),
): RecoveryBatch | undefined {
	const start = trailingStart(entries);
	const results: { readonly entry: RecoveryEntry; readonly toolCallId: string }[] = [];
	for (const [index, entry] of entries.entries()) {
		const message = entry.message;
		const toolCallId =
			message?.role === "toolResult" ? presentText(message.toolCallId) : undefined;
		if (toolCallId === undefined || entry.retained) {
			continue;
		}
		const call = calls.get(toolCallId);
		// Only projected provenance is eligible. Orphans never resurrect a raw call.
		if (index > start || call === undefined || call.block.async === true) {
			results.push({ entry, toolCallId });
		}
	}
	const first = results.at(0);
	if (first === undefined) {
		return undefined;
	}
	const call = calls.get(first.toolCallId)?.entry;
	const allLinked =
		call !== undefined &&
		results.every(({ toolCallId }) => calls.get(toolCallId)?.entry === call);
	return {
		callId: allLinked ? sanitizeFullId(call.id) : undefined,
		blocks: results.map(({ entry, toolCallId }) =>
			resultBlock(entry, toolCallId, calls.get(toolCallId), allLinked),
		),
	};
}
