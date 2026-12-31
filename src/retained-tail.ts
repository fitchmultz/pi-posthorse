import {
	isRecord,
	type EntryLike,
	type MessageLike,
	type ProjectedEntry,
} from "./core-contracts.ts";
import type { ProjectionCache } from "./epoch-cache.ts";
import {
	sessionBranchMetadata,
	sessionIdentity,
	sessionProjection,
	type SessionHost,
} from "./host.ts";
import type { StaleReminderPredicate } from "./reminders.ts";

/**
 * What a rollover retains: where Pi keeps the tail, which entries it holds, and how it must start.
 * A prefix summary block stands for the request that produced the tail's first message, so that
 * message must be a reply the provider completed.
 */
export type RetainedTail = {
	readonly firstKeptEntryId: string | undefined;
	readonly ids: ReadonlySet<string>;
	readonly requiresAssistantStart: boolean;
	readonly tokens: number;
};
export type RetainedSpan = { readonly firstId: string; readonly lastId: string };

/** The tail Pi retained for the latest boundary, read back from the journal. */
export function journalRetainedIds(branch: readonly EntryLike[]): ReadonlySet<string> | undefined {
	const compactionIdx = branch.findLastIndex((entry) => entry.type === "compaction");
	const firstKeptId = compactionIdx > 0 ? branch[compactionIdx]?.firstKeptEntryId : undefined;
	if (typeof firstKeptId !== "string" || firstKeptId === "") {
		return undefined;
	}
	const firstKeptIdx = branch.findIndex((entry) => entry.id === firstKeptId);
	if (firstKeptIdx < 0 || firstKeptIdx >= compactionIdx) {
		return undefined;
	}
	return new Set(
		branch
			.slice(firstKeptIdx, compactionIdx)
			.flatMap((entry) =>
				typeof entry.id === "string" && entry.id !== "" ? [entry.id] : [],
			),
	);
}
/** The first and last journal entries a record describes, preferring entries that produce a message. */
export function retainedSpan(
	entries: readonly EntryLike[],
	retained: ReadonlySet<string>,
): RetainedSpan | undefined {
	if (retained.size === 0) {
		return undefined;
	}
	const kept = entries.filter(
		(e) =>
			e.id !== undefined &&
			e.id !== "" &&
			retained.has(e.id) &&
			(e.type === "message" || e.type === "custom_message" || e.type === "branch_summary"),
	);
	const list =
		kept.length > 0
			? kept
			: entries.filter((e) => e.id !== undefined && e.id !== "" && retained.has(e.id));
	const firstId = list[0]?.id?.slice(0, 120);
	const lastId = list.at(-1)?.id?.slice(0, 120);
	return firstId === undefined || lastId === undefined ? undefined : { firstId, lastId };
}

/**
 * Where the retained tail ends in a provider message list: the position after the last message
 * that matches the journal's next retained message, in order. Opaque system presentations of
 * custom messages must preserve their journal timestamp and order. Other interleaved messages
 * are skipped. Returns undefined when the whole tail cannot be matched.
 */
export function retainedTailEnd(
	messages: readonly MessageLike[],
	summaryIndex: number,
	retained: readonly MessageLike[],
	projected: () => readonly MessageLike[] = () => retained,
): number | undefined {
	return scanRetainedTail(messages, summaryIndex, retained, projectedMessageMatcher(projected));
}

function scanRetainedTail(
	messages: readonly MessageLike[],
	summaryIndex: number,
	retained: readonly MessageLike[],
	matches: ProjectedMessageMatcher,
): number | undefined {
	if (retained.length === 0) {
		return summaryIndex + 1;
	}
	let expected = 0;
	let end: number | undefined;
	for (
		let index = summaryIndex + 1;
		index < messages.length && expected < retained.length;
		index++
	) {
		const message = messages.at(index);
		const journal = retained.at(expected);
		if (message === undefined || journal === undefined) {
			break;
		}
		if (matches(journal, message)) {
			expected += 1;
			end = index + 1;
		}
	}
	return expected === retained.length ? end : undefined;
}

function retainedProjectedMessages(
	projected: readonly ProjectedEntry[],
	retainedIds: ReadonlySet<string>,
	stale: StaleReminderPredicate,
): MessageLike[] {
	const retained: MessageLike[] = [];
	for (const item of projected) {
		if (!retainedIds.has(item.sourceEntry.id ?? "")) {
			continue;
		}
		for (const msg of item.messages) {
			if (
				!stale({ role: msg.role ?? "", customType: msg.customType, details: msg.details })
			) {
				retained.push(msg);
			}
		}
	}
	return retained;
}

function retainedTailState(
	ctx: { readonly sessionManager: Pick<SessionHost, "getBranch" | "buildSessionProjection"> },
	stale: StaleReminderPredicate,
	readProjection: () => readonly ProjectedEntry[] = () => sessionProjection(ctx.sessionManager),
): { readonly retained: readonly MessageLike[]; readonly projection: readonly ProjectedEntry[] } {
	const retainedIds = journalRetainedIds(sessionBranchMetadata(ctx.sessionManager));
	if (retainedIds === undefined || retainedIds.size === 0) {
		return { retained: [], projection: [] };
	}
	const projection = readProjection();
	return { retained: retainedProjectedMessages(projection, retainedIds, stale), projection };
}

/** Find the retained journal tail using Pi's projected messages. */
export function findRetainedTailEnd(
	messages: readonly MessageLike[],
	summaryIndex: number,
	ctx: { readonly sessionManager: Pick<SessionHost, "getBranch" | "buildSessionProjection"> },
	stale: StaleReminderPredicate,
): number | undefined {
	const { retained, projection } = retainedTailState(ctx, stale);
	return retained.length === 0
		? undefined
		: retainedTailEnd(messages, summaryIndex, retained, () =>
				projection.flatMap((item) => item.messages),
			);
}

type CachedJournalTail = {
	readonly manager: object;
	readonly sessionId: string;
	readonly file: string | undefined;
	readonly leaf: EntryLike | undefined;
	readonly staleKey: string;
	readonly retained: readonly MessageLike[];
	readonly matches: ProjectedMessageMatcher;
};
export type RetainedTailLookup = {
	readonly find: (
		messages: readonly MessageLike[],
		summaryIndex: number,
		ctx: { readonly sessionManager: SessionHost },
		options: { readonly stale: StaleReminderPredicate; readonly staleKey: string },
	) => number | undefined;
	readonly reset: () => void;
};
function matchesJournalTailCache(
	cached: CachedJournalTail,
	current: Pick<CachedJournalTail, "manager" | "sessionId" | "file" | "leaf" | "staleKey">,
): boolean {
	return (
		cached.manager === current.manager &&
		cached.sessionId === current.sessionId &&
		cached.file === current.file &&
		cached.leaf === current.leaf &&
		cached.staleKey === current.staleKey
	);
}
export function createRetainedTailLookup(projectionCache?: ProjectionCache): RetainedTailLookup {
	let cached: CachedJournalTail | undefined;
	return {
		reset: () => {
			cached = undefined;
		},
		find: (messages, summaryIndex, ctx, { stale, staleKey }) => {
			const identity = sessionIdentity(ctx.sessionManager);
			const key = {
				manager: ctx.sessionManager,
				sessionId: identity.sessionId,
				file: identity.file,
				leaf: identity.leaf,
				staleKey,
			};
			if (cached === undefined || !matchesJournalTailCache(cached, key)) {
				const { retained, projection } = retainedTailState(ctx, stale, () =>
					projectionCache === undefined
						? sessionProjection(ctx.sessionManager)
						: projectionCache.read(ctx).entries,
				);
				cached = {
					...key,
					retained,
					matches: projectedMessageMatcher(() =>
						projection.flatMap((item) => item.messages),
					),
				};
			}
			const active = cached;
			if (active.retained.length === 0) {
				return;
			}
			return scanRetainedTail(messages, summaryIndex, active.retained, active.matches);
		},
	};
}

/**
 * Presenters such as pi-change-working-dir replace a custom message's content and details with
 * system sections but preserve its timestamp. Timestamp/order correlation is their integration
 * contract, not a globally unique message ID. A system message without that timestamp is not
 * evidence that the expected custom message survived.
 */
function isOpaquePresentation(journal: MessageLike, event: MessageLike): boolean {
	if (
		journal.role !== "custom" ||
		journal.timestamp === undefined ||
		event.timestamp !== journal.timestamp
	) {
		return false;
	}
	if (event.role === "system") {
		if (event.content !== "" || !isRecord(event.sections)) {
			return false;
		}
		return Object.keys(event.sections).some(
			(key) => key !== "posthorse" && key !== "delegation_role",
		);
	}
	return isUserDirectoryUpdate(journal, event);
}
// On models without mid-conversation system messages, the cwd presenter emits a user update.
function isUserDirectoryUpdate(journal: MessageLike, event: MessageLike): boolean {
	if (
		event.role !== "user" ||
		journal.customType !== "change-working-dir:context" ||
		!isRecord(journal.details)
	) {
		return false;
	}
	const { cwd, notice } = journal.details;
	const suffix =
		typeof notice === "string"
			? `\n\n<change-working-dir>\n${notice}\n</change-working-dir>`
			: "";
	return typeof cwd === "string" && event.content === `<cwd>\n${cwd}\n</cwd>${suffix}`;
}

export type ProjectedMessageMatcher = (journal: MessageLike, event: MessageLike) => boolean;
type EnvelopeCollision = (journal: MessageLike, envelope: string) => boolean;

const envelopeIdentityCache = new WeakMap<object, string>();

function cachedEnvelopeIdentity(message: MessageLike): string {
	const cached = envelopeIdentityCache.get(message);
	if (cached !== undefined) {
		return cached;
	}
	const computed = envelopeIdentity(message);
	envelopeIdentityCache.set(message, computed);
	return computed;
}

/** Queued messages can share a timestamp. Do not infer a rewrite when the journal is ambiguous. */
export function projectedMessageMatcher(
	projected: () => readonly MessageLike[],
): ProjectedMessageMatcher {
	let byTimestamp: ReadonlyMap<number | undefined, readonly MessageLike[]> | undefined;
	const hasCollision: EnvelopeCollision = (journal, envelope) => {
		byTimestamp ??= Map.groupBy(projected(), (message) => message.timestamp);
		return (
			(byTimestamp.get(journal.timestamp) ?? []).filter(
				(other) =>
					other.role === journal.role && cachedEnvelopeIdentity(other) === envelope,
			).length > 1
		);
	};
	return (journal, event) =>
		sameRetainedMessage(journal, event, hasCollision) || isOpaquePresentation(journal, event);
}

function sameOptionalScalar(left: unknown, right: unknown): boolean {
	if (left === right) {
		return true;
	}
	return (left === undefined || left === null) && (right === undefined || right === null);
}

function isJsonNull(value: unknown): boolean {
	return value === null || (typeof value === "number" && !Number.isFinite(value));
}

function isJsonArrayNull(value: unknown): boolean {
	return (
		value === undefined ||
		isJsonNull(value) ||
		typeof value === "function" ||
		typeof value === "symbol"
	);
}

function isOmittedObjectProp(value: unknown): boolean {
	return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function isPlainJsonObject(value: object): value is Record<string, unknown> {
	const proto: unknown = Object.getPrototypeOf(value);
	return (proto === Object.prototype || proto === null) && !("toJSON" in value);
}

function fastJsonArrayEqual(left: readonly unknown[], right: readonly unknown[]): boolean {
	if (left.length !== right.length) {
		return false;
	}
	for (let index = 0; index < left.length; index++) {
		const a = left[index];
		const b = right[index];
		if (a === b) {
			continue;
		}
		if (isJsonArrayNull(a) || isJsonArrayNull(b)) {
			if (!isJsonArrayNull(a) || !isJsonArrayNull(b)) {
				return false;
			}
			continue;
		}
		if (!fastJsonEqual(a, b)) {
			return false;
		}
	}
	return true;
}

function definedObjectKeys(record: Readonly<Record<string, unknown>>): string[] {
	const keys: string[] = [];
	for (const key of Object.keys(record)) {
		if (!isOmittedObjectProp(record[key])) {
			keys.push(key);
		}
	}
	return keys;
}

function fastJsonObjectEqual(
	left: Readonly<Record<string, unknown>>,
	right: Readonly<Record<string, unknown>>,
): boolean {
	const leftKeys = definedObjectKeys(left);
	const rightKeys = definedObjectKeys(right);
	if (leftKeys.length !== rightKeys.length) {
		return false;
	}
	for (let index = 0; index < leftKeys.length; index++) {
		const key = leftKeys[index];
		if (key === undefined || key !== rightKeys[index]) {
			return false;
		}
		if (!fastJsonEqual(left[key], right[key])) {
			return false;
		}
	}
	return true;
}

function isNonJsonPrimitive(value: unknown): boolean {
	return typeof value === "function" || typeof value === "symbol" || typeof value === "bigint";
}

function fastJsonCompositeEqual(left: object, right: object): boolean {
	if (Array.isArray(left) && Array.isArray(right)) {
		return fastJsonArrayEqual(left, right);
	}
	if (isPlainJsonObject(left) && isPlainJsonObject(right)) {
		return fastJsonObjectEqual(left, right);
	}
	return JSON.stringify(left) === JSON.stringify(right);
}

function isNonNullObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

function fastJsonEqual(left: unknown, right: unknown): boolean {
	if (left === right) {
		return true;
	}
	if (isJsonNull(left) || isJsonNull(right)) {
		return isJsonNull(left) && isJsonNull(right);
	}
	if (!isNonNullObject(left) || !isNonNullObject(right)) {
		return isNonJsonPrimitive(left) || isNonJsonPrimitive(right)
			? JSON.stringify(left) === JSON.stringify(right)
			: false;
	}
	return fastJsonCompositeEqual(left, right);
}

function sameOptionalJsonField(left: unknown, right: unknown): boolean {
	if (sameOptionalScalar(left, right)) {
		return true;
	}
	return fastJsonEqual(left, right);
}

function sameToolResultIdentity(journal: MessageLike, event: MessageLike): boolean {
	return (
		sameOptionalScalar(journal.timestamp, event.timestamp) &&
		sameOptionalScalar(journal.toolCallId, event.toolCallId) &&
		sameOptionalScalar(journal.toolName, event.toolName) &&
		sameOptionalScalar(journal.namespace, event.namespace) &&
		sameOptionalScalar(journal.isError, event.isError) &&
		sameOptionalScalar(journal.excludeFromContext, event.excludeFromContext) &&
		sameOptionalJsonField(journal.nestedCalls, event.nestedCalls)
	);
}

function sameEnvelopeToolScalars(journal: MessageLike, event: MessageLike): boolean {
	return (
		sameOptionalScalar(journal.timestamp, event.timestamp) &&
		sameOptionalScalar(journal.customType, event.customType) &&
		sameOptionalScalar(journal.toolCallId, event.toolCallId) &&
		sameOptionalScalar(journal.toolName, event.toolName) &&
		sameOptionalScalar(journal.namespace, event.namespace) &&
		sameOptionalScalar(journal.isError, event.isError)
	);
}

function sameEnvelopeOutcomeScalars(journal: MessageLike, event: MessageLike): boolean {
	return (
		sameOptionalScalar(journal.summary, event.summary) &&
		sameOptionalScalar(journal.command, event.command) &&
		sameOptionalScalar(journal.output, event.output) &&
		sameOptionalScalar(journal.stopReason, event.stopReason) &&
		sameOptionalScalar(journal.errorMessage, event.errorMessage) &&
		sameOptionalScalar(journal.excludeFromContext, event.excludeFromContext)
	);
}

function sameEnvelope(journal: MessageLike, event: MessageLike): boolean {
	return (
		sameEnvelopeToolScalars(journal, event) &&
		sameEnvelopeOutcomeScalars(journal, event) &&
		sameOptionalJsonField(journal.details, event.details) &&
		sameOptionalJsonField(journal.nestedCalls, event.nestedCalls)
	);
}

/**
 * Identity of a retained message as the provider context carries it: same envelope and receipt
 * linkage, tolerating in-place media resizing or notice rewrites from earlier `context` handlers,
 * and a role an earlier handler may only present as `system`. Journal and provider messages are
 * clones of each other, so identity is structural, never object equality.
 */
export function sameRetainedMessage(
	journal: MessageLike,
	event: MessageLike,
	hasCollision?: EnvelopeCollision,
): boolean {
	if (event.role !== "system" && journal.role !== event.role) {
		return false;
	}
	if (hasToolResultIdentity(journal)) {
		return sameToolResultIdentity(journal, event);
	}
	if (!sameEnvelope(journal, event)) {
		return false;
	}
	return sameMessageContent(
		journal,
		event,
		() => hasCollision?.(journal, cachedEnvelopeIdentity(journal)) === true,
	);
}

function hasToolResultIdentity(message: MessageLike): boolean {
	return (
		message.role === "toolResult" &&
		typeof message.toolCallId === "string" &&
		message.toolCallId !== ""
	);
}

function envelopeIdentity(message: MessageLike): string {
	// Array serialization normalizes absent optional fields to null on both clones.
	return JSON.stringify([
		message.timestamp,
		message.customType,
		message.details,
		message.toolCallId,
		message.toolName,
		message.namespace,
		message.isError,
		message.summary,
		message.command,
		message.output,
		message.stopReason,
		message.errorMessage,
		message.nestedCalls,
		message.excludeFromContext,
	]);
}

// Pi's image processing and request budget, and pi-fitch-kit's Anthropic image guard.
const IMAGE_OMISSIONS = new Set([
	"[Image omitted: could not be converted to a supported inline image format.]",
	"[Image omitted: could not be resized below the inline image size limit.]",
	"[Image omitted: exceeds model per-message image limit.]",
	"[Image omitted: exceeds model per-request image limit.]",
	"[Image omitted: exceeds model per-image limit.]",
	"[Image omitted: could not convert WebP image for this model.]",
	"[Image omitted: exceeds model request size limit.]",
	"[Image omitted: Anthropic request size limit.]",
	"[Image omitted: Anthropic does not support this image type.]",
	"[Image omitted: encoded source exceeds the Anthropic resize safety limit.]",
	"[Image omitted: could not be resized below Anthropic's inline image limits.]",
]);
const IMAGE_DIMENSIONS =
	/^\[Image: original \d+x\d+, displayed at \d+x\d+\. [^[\]\r\n]*to map to original image\.\]$/u;

function isRewrittenImage(part: unknown): boolean {
	return (
		isRecord(part) &&
		(part["type"] === "image" ||
			(part["type"] === "text" &&
				typeof part["text"] === "string" &&
				IMAGE_OMISSIONS.has(part["text"])))
	);
}

function mediaContentIdentity(content: readonly unknown[]): string {
	const hasImage = content.some(isRewrittenImage);
	return JSON.stringify(
		content.flatMap((part) => {
			if (isRewrittenImage(part)) {
				return [{ type: "image" }];
			}
			if (
				hasImage &&
				isRecord(part) &&
				part["type"] === "text" &&
				typeof part["text"] === "string" &&
				IMAGE_DIMENSIONS.test(part["text"])
			) {
				return [];
			}
			return [part];
		}),
	);
}

function sameMessageContent(
	journal: MessageLike,
	event: MessageLike,
	hasCollision: () => boolean,
): boolean {
	if (journal.content === event.content) {
		return true;
	}
	if (
		journal.timestamp !== undefined &&
		Array.isArray(journal.content) &&
		Array.isArray(event.content) &&
		(journal.content.some(isRewrittenImage) || event.content.some(isRewrittenImage)) &&
		!hasCollision() &&
		mediaContentIdentity(journal.content) === mediaContentIdentity(event.content)
	) {
		return true;
	}
	return fastJsonEqual(journal.content, event.content);
}
