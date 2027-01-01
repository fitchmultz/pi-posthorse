import { open, stat, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { BoundedCache, matchesStat, StatCache, type FileStatFingerprint } from "./bounded-cache.ts";
import { errorCode, type EntryLike } from "./core-contracts.ts";
import { pathComparisonKey, samePath } from "./paths.ts";
import { parseSessionLine, sessionLines } from "./session-lines.ts";
import {
	NOTES_BINDING,
	NOTES_TOUCH,
	bindingsOf,
	parseTouchRecord,
	sameOwner,
	sameScope,
	type ForkBinding,
	type NoteScope,
	type NoteTouchRecord,
} from "./note-scopes.ts";

export type SourceScan = {
	readonly entries: readonly EntryLike[];
	readonly missing: readonly string[];
};
type LineLocation = {
	readonly file: string;
	readonly start: number;
	readonly end: number;
};
type TombstoneWitness = LineLocation & {
	verifiedStat?: FileStatFingerprint | undefined;
};

const MAX_CACHED_JOURNAL_METADATA = 128;
const HEADER_CHUNK_BYTES = 4 * 1024;
const MAX_WITNESS_LINE_BYTES = 64 * 1024;
const MAX_TOMBSTONE_WITNESSES = 512;

const journalMetadataCache = new StatCache<readonly EntryLike[]>(MAX_CACHED_JOURNAL_METADATA);
const sessionHeaderCache = new StatCache<EntryLike | undefined>(MAX_CACHED_JOURNAL_METADATA);
const entryLocations = new WeakMap<EntryLike, LineLocation>();
const tombstoneWitnesses = new BoundedCache<string, TombstoneWitness>({
	maxEntries: MAX_TOMBSTONE_WITNESSES,
	touchOnGet: true,
});

function isNoteCustomType(customType: string | undefined): boolean {
	return customType === NOTES_BINDING || customType === NOTES_TOUCH;
}
function includedJournalHead(head: string): boolean {
	const type = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/u.exec(head)?.[1];
	if (type === undefined || type === "session") {
		return true;
	}
	if (type !== "custom") {
		return false;
	}
	const customType = /"customType"\s*:\s*"([^"]+)"/u.exec(head)?.[1];
	return customType === undefined || isNoteCustomType(customType);
}
function includedJournalEntry(entry: EntryLike): boolean {
	if (entry.type === "session") {
		return true;
	}
	return entry.type === "custom" && isNoteCustomType(entry.customType);
}
function recordEntryLocation(
	entry: EntryLike,
	resolvedFile: string,
	start: number,
	end: number,
): void {
	if (
		entry.type === "custom" &&
		entry.customType === NOTES_TOUCH &&
		start > 0 &&
		end - start <= MAX_WITNESS_LINE_BYTES
	) {
		entryLocations.set(entry, { file: resolvedFile, start, end });
	}
}
async function readJournalMetadataEntries(
	file: string,
	signal?: AbortSignal,
): Promise<readonly EntryLike[]> {
	const resolvedFile = resolve(file);
	const entries: EntryLike[] = [];
	for await (const line of sessionLines(file, signal)) {
		if (!includedJournalHead(line.head)) {
			continue;
		}
		const entry = parseSessionLine(await line.text());
		if (entry !== undefined && includedJournalEntry(entry)) {
			recordEntryLocation(entry, resolvedFile, line.start, line.end);
			entries.push(entry);
		}
	}
	return entries;
}
async function scanSessionHeader(
	file: string,
	signal?: AbortSignal,
): Promise<EntryLike | undefined> {
	for await (const line of sessionLines(file, signal, undefined, HEADER_CHUNK_BYTES)) {
		if (line.head.trim() === "") {
			continue;
		}
		const entry = parseSessionLine(await line.text());
		if (entry === undefined) {
			continue;
		}
		return entry.type === "session" ? entry : undefined;
	}
	return undefined;
}
/** Read only the first valid `session` header entry from a journal without scanning its body. */
export async function readSessionHeaderEntry(
	file: string,
	signal?: AbortSignal,
): Promise<{ readonly entry: EntryLike | undefined; readonly found: boolean }> {
	const key = pathComparisonKey(resolve(file));
	try {
		const info = await stat(file);
		const cached = sessionHeaderCache.get(key, info);
		if (cached !== undefined) {
			return { entry: cached.value, found: true };
		}
		const metadataCached = journalMetadataCache.get(key, info);
		if (metadataCached !== undefined) {
			const header = metadataCached.value.find((entry) => entry.type === "session");
			sessionHeaderCache.set(key, info, header);
			return { entry: header, found: true };
		}
		const entry = await scanSessionHeader(file, signal);
		if (matchesStat(info, await stat(file))) {
			sessionHeaderCache.set(key, info, entry);
		}
		return { entry, found: true };
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw error;
		}
		sessionHeaderCache.delete(key);
		return { entry: undefined, found: false };
	}
}
function customEntryKey(entry: EntryLike): string | undefined {
	return entry.type === "custom" && entry.id !== undefined
		? `${entry.customType ?? ""}\0${entry.id}`
		: undefined;
}
/** Merge note metadata entries without duplicating copied custom entries that keep the same ID. */
export function mergeNoteEntries(
	primary: readonly EntryLike[],
	secondary: readonly EntryLike[],
): readonly EntryLike[] {
	if (secondary.length === 0) {
		return primary;
	}
	if (primary.length === 0) {
		return secondary;
	}
	const seen = new Set<string>();
	for (const entry of primary) {
		const key = customEntryKey(entry);
		if (key !== undefined) {
			seen.add(key);
		}
	}
	const merged = primary.slice();
	for (const entry of secondary) {
		const key = customEntryKey(entry);
		if (key !== undefined) {
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
		}
		merged.push(entry);
	}
	return merged;
}
async function journalMetadata(
	file: string,
	signal?: AbortSignal,
): Promise<{ readonly entries: readonly EntryLike[]; readonly found: boolean }> {
	const key = pathComparisonKey(resolve(file));
	try {
		const info = await stat(file);
		const cached = journalMetadataCache.get(key, info);
		if (cached !== undefined) {
			return { entries: cached.value, found: true };
		}
		const entries = await readJournalMetadataEntries(file, signal);
		if (matchesStat(info, await stat(file))) {
			journalMetadataCache.set(key, info, entries);
		}
		return { entries, found: true };
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw error;
		}
		journalMetadataCache.delete(key);
		return { entries: [], found: false };
	}
}
/** Read only; opening a SessionManager here could migrate or create an archived source. */
export async function scanSourceEntries(
	file: string | undefined,
	signal?: AbortSignal,
): Promise<SourceScan> {
	let current = file;
	const seen = new Set<string>();
	const entries: EntryLike[] = [];
	const missing: string[] = [];
	while (current !== undefined && !seen.has(current)) {
		seen.add(current);
		// Each ancestor's current ownership prevents falling through a deleted owned file.
		const metadata = await journalMetadata(current, signal);
		if (!metadata.found) {
			missing.push(current);
		}
		entries.push(...metadata.entries);
		current = metadata.entries.find((entry) => entry.type === "session")?.parentSession;
	}
	return { entries, missing };
}
/** Read only; stop once the fork provenance chain reaches a terminal project scope. */
export async function referenceSourceEntries(
	file: string | undefined,
	startScope: NoteScope,
	signal?: AbortSignal,
): Promise<readonly EntryLike[]> {
	if (file === undefined || startScope.scope === "") {
		return [];
	}
	let currentFile: string | undefined = file;
	let currentScope: NoteScope | null = startScope;
	const seen = new Set<string>();
	const seenCustom = new Set<string>();
	const entries: EntryLike[] = [];
	while (
		currentFile !== undefined &&
		currentScope !== null &&
		currentScope.scope !== "" &&
		!seen.has(currentFile)
	) {
		seen.add(currentFile);
		const metadata = await journalMetadata(currentFile, signal);
		for (const entry of metadata.entries) {
			const key = customEntryKey(entry);
			if (key !== undefined) {
				if (seenCustom.has(key)) {
					continue;
				}
				seenCustom.add(key);
			}
			entries.push(entry);
		}
		const activeScope: NoteScope = currentScope;
		const matched = bindingsOf(metadata.entries).findLast((binding) =>
			sameScope(binding, activeScope),
		);
		if (matched !== undefined) {
			currentScope = matched.kind === "fork" ? matched.source : null;
		}
		currentFile = metadata.entries.find((entry) => entry.type === "session")?.parentSession;
	}
	return entries;
}
/** Read only; opening a SessionManager here could migrate or create an archived source. */
export async function sourceEntries(
	file: string | undefined,
	signal?: AbortSignal,
): Promise<readonly EntryLike[]> {
	return (await scanSourceEntries(file, signal)).entries;
}
function witnessKey(binding: ForkBinding, pathKey: string): string {
	return JSON.stringify([
		pathComparisonKey(binding.root),
		binding.scope,
		binding.owner.id,
		binding.owner.timestamp,
		pathKey,
	]);
}
function recordOwnsPath(
	record: NoteTouchRecord,
	binding: ForkBinding,
	pathKey: string,
	keyOf: (path: string) => string,
): boolean {
	return (
		sameOwner(record.owner, binding.owner) &&
		record.files.some(
			(file) =>
				file.kind !== "read" && sameScope(binding, file) && keyOf(file.path) === pathKey,
		)
	);
}
async function readExactBytes(
	handle: FileHandle,
	buffer: Buffer,
	position: number,
	signal?: AbortSignal,
): Promise<boolean> {
	let offset = 0;
	while (offset < buffer.length) {
		signal?.throwIfAborted();
		const { bytesRead } = await handle.read(
			buffer,
			offset,
			buffer.length - offset,
			position + offset,
		);
		if (bytesRead === 0) {
			return false;
		}
		offset += bytesRead;
	}
	return true;
}
async function isFileInAncestorChain(
	targetFile: string,
	sourceFile: string | undefined,
	maxHops: number,
	signal?: AbortSignal,
): Promise<boolean> {
	if (sourceFile === undefined) {
		return false;
	}
	if (samePath(sourceFile, targetFile)) {
		return true;
	}
	let current: string | undefined = sourceFile;
	const seen = new Set<string>();
	for (let hop = 0; hop < maxHops && current !== undefined && !seen.has(current); hop++) {
		seen.add(current);
		const header = await readSessionHeaderEntry(current, signal);
		current = header.entry?.parentSession;
		if (current !== undefined && samePath(current, targetFile)) {
			return true;
		}
	}
	return false;
}
function matchesCachedWitness(
	cachedEntries: readonly EntryLike[],
	witness: LineLocation,
	binding: ForkBinding,
	pathKey: string,
	keyOf: (path: string) => string,
): boolean {
	for (const entry of cachedEntries) {
		const location = entryLocations.get(entry);
		if (location?.start === witness.start && location.end === witness.end) {
			const record = parseTouchRecord(entry);
			if (record !== undefined && recordOwnsPath(record, binding, pathKey, keyOf)) {
				return true;
			}
		}
	}
	return false;
}
async function readWitnessLine(
	witness: LineLocation,
	span: number,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const handle = await open(witness.file, "r");
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size < witness.end) {
			return undefined;
		}
		const hasTrailing = info.size > witness.end;
		const buffer = Buffer.allocUnsafe(1 + span + (hasTrailing ? 1 : 0));
		if (!(await readExactBytes(handle, buffer, witness.start - 1, signal))) {
			return undefined;
		}
		if (buffer[0] !== 10 || (hasTrailing && buffer[buffer.length - 1] !== 10)) {
			return undefined;
		}
		return buffer.subarray(1, 1 + span).toString("utf8");
	} finally {
		await handle.close();
	}
}
async function rememberVerifiedStat(
	witness: TombstoneWitness,
	before: FileStatFingerprint,
): Promise<void> {
	if (matchesStat(before, await stat(witness.file))) {
		witness.verifiedStat = {
			dev: before.dev,
			ino: before.ino,
			size: before.size,
			mtimeMs: before.mtimeMs,
			ctimeMs: before.ctimeMs,
		};
	}
}
async function verifyWitnessOnDisk(
	witness: TombstoneWitness,
	span: number,
	binding: ForkBinding,
	pathKey: string,
	keyOf: (path: string) => string,
	signal?: AbortSignal,
): Promise<boolean> {
	const fileStat = await stat(witness.file);
	if (!fileStat.isFile() || fileStat.size < witness.end) {
		return false;
	}
	if (witness.verifiedStat !== undefined && matchesStat(witness.verifiedStat, fileStat)) {
		return true;
	}
	const cached = journalMetadataCache.get(pathComparisonKey(witness.file), fileStat);
	if (cached !== undefined) {
		return matchesCachedWitness(cached.value, witness, binding, pathKey, keyOf);
	}
	const line = await readWitnessLine(witness, span, signal);
	const entry = line === undefined ? undefined : parseSessionLine(line);
	const record = entry === undefined ? undefined : parseTouchRecord(entry);
	if (record === undefined || !recordOwnsPath(record, binding, pathKey, keyOf)) {
		return false;
	}
	await rememberVerifiedStat(witness, fileStat);
	return true;
}
/**
 * Live-verify a previously observed `NOTES_TOUCH` tombstone line by reading only its exact
 * newline-delimited byte range from disk, without assuming that file growth is append-only.
 */
async function verifyTombstoneWitness(
	witness: TombstoneWitness,
	binding: ForkBinding,
	pathKey: string,
	keyOf: (path: string) => string,
	signal?: AbortSignal,
): Promise<boolean> {
	signal?.throwIfAborted();
	const span = witness.end - witness.start;
	if (witness.start <= 0 || span <= 0 || span > MAX_WITNESS_LINE_BYTES) {
		return false;
	}
	try {
		return await verifyWitnessOnDisk(witness, span, binding, pathKey, keyOf, signal);
	} catch (error) {
		if (signal?.aborted === true) {
			throw error;
		}
		return false;
	}
}
export async function hasVerifiedTombstoneWitness(
	binding: ForkBinding,
	pathKey: string,
	keyOf: (path: string) => string,
	sourceFile: string | undefined,
	hop: number,
	signal?: AbortSignal,
): Promise<boolean> {
	if (sourceFile === undefined) {
		return false;
	}
	const key = witnessKey(binding, pathKey);
	const witness = tombstoneWitnesses.get(key);
	if (witness === undefined) {
		return false;
	}
	const inChain = await isFileInAncestorChain(witness.file, sourceFile, hop, signal).catch(
		() => false,
	);
	if (inChain && (await verifyTombstoneWitness(witness, binding, pathKey, keyOf, signal))) {
		return true;
	}
	tombstoneWitnesses.delete(key);
	return false;
}
export function recordTombstoneWitness(
	entries: readonly EntryLike[],
	binding: ForkBinding,
	pathKey: string,
	keyOf: (path: string) => string,
): void {
	for (const entry of entries) {
		const location = entryLocations.get(entry);
		if (location === undefined) {
			continue;
		}
		const record = parseTouchRecord(entry);
		if (record !== undefined && recordOwnsPath(record, binding, pathKey, keyOf)) {
			tombstoneWitnesses.set(witnessKey(binding, pathKey), { ...location });
			return;
		}
	}
}
