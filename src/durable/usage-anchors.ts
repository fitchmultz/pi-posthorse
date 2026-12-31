import type { ContextEdit, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { fastJsonEqual } from "../json-equality.ts";
import { applyEntryContribution, sameContextContribution } from "./host.ts";
import type { DurableMessage } from "./types.ts";

type EditRevision = { readonly at: EntryId; readonly edit: ContextEdit };

type Contribution = {
	readonly messages: readonly DurableMessage[];
	readonly edited: boolean;
};

type Anchor = {
	readonly at: EntryId;
	readonly tailIndex: number;
	readonly index: number;
	readonly measured: number;
};

function compatibleAnchors(
	anchors: readonly Anchor[],
	entry: EntryRecord,
	revisions: readonly EditRevision[],
	messages: readonly DurableMessage[],
): Anchor[] {
	// Both lists are newest first. Compare each projected version at most once.
	let revision = 0;
	let matches = true;
	return anchors.filter(({ at }) => {
		const before = revision;
		for (
			let edit = revisions[revision];
			edit !== undefined && edit.at >= at;
			edit = revisions[revision]
		) {
			revision++;
		}
		if (revision !== before) {
			matches = sameContextContribution(
				messages,
				applyEntryContribution(entry, revisions[revision]?.edit),
			);
		}
		return matches;
	});
}

/** Bind a provider measurement to its original message and the effective
 * contribution of every prefix entry touched by a later edit. */
export class UsageAnchors {
	readonly #edits = new Map<EntryId, EditRevision[]>();
	#anchors: Anchor[] = [];
	#first: EntryId | undefined;

	remember(entry: EntryRecord): void {
		for (const edit of entry.edits?.toReversed() ?? []) {
			if (this.#first !== undefined && edit.target < this.#first) {
				continue;
			}
			const revision = { at: entry.id, edit };
			const revisions = this.#edits.get(edit.target);
			if (revisions === undefined) {
				this.#edits.set(edit.target, [revision]);
			} else if (revisions.at(-1)?.at !== entry.id) {
				revisions.push(revision);
			}
		}
	}

	boundWindow(first: EntryId): void {
		this.#first = first;
		for (const target of this.#edits.keys()) {
			if (target < first) {
				this.discard(target);
			}
		}
	}

	discard(id: EntryId): void {
		this.#edits.delete(id);
	}

	contribute(entry: EntryRecord, override?: readonly DurableMessage[]): Contribution {
		const revisions = this.#edits.get(entry.id);
		this.discard(entry.id);
		const messages = override ?? applyEntryContribution(entry, revisions?.[0]?.edit);
		if (override === undefined && revisions !== undefined && this.#anchors.length > 0) {
			this.#anchors = compatibleAnchors(this.#anchors, entry, revisions, messages);
		}
		return { messages, edited: override === undefined && revisions !== undefined };
	}

	consider(
		entry: EntryRecord,
		contribution: Contribution,
		tailIndex: number,
		measure: (message: DurableMessage) => number,
	): void {
		const { messages, edited } = contribution;
		const original = edited ? applyEntryContribution(entry, undefined) : messages;
		const changed = edited
			? messages.findIndex(
					(message, index) => !fastJsonEqual(message, original[index], "structural"),
				)
			: -1;
		// A replacement can carry copied usage. Only measure unchanged original
		// messages, including a prefix of a multi-message entry.
		for (let index = (changed < 0 ? messages.length : changed) - 1; index >= 0; index--) {
			const message = original[index];
			const measured = message === undefined ? 0 : measure(message);
			if (measured > 0) {
				this.#anchors.push({ at: entry.id, tailIndex, index, measured });
				return;
			}
		}
	}

	get verified(): Anchor | undefined {
		return this.#edits.size === 0 ? this.#anchors[0] : undefined;
	}

	atWindowStart(): Anchor | undefined {
		// Remaining targets never contributed to this active window.
		return this.#anchors[0];
	}
}
