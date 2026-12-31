import type { ContextEdit, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { fastJsonEqual } from "../json-equality.ts";
import { applyEntryContribution, sameContextContribution } from "./host.ts";
import type { DurableMessage, PosthorseDurablePrimitives } from "./types.ts";

function isContextModelMatcher(
	value: unknown,
): value is NonNullable<PosthorseDurablePrimitives["matchesContextModel"]> {
	return typeof value === "function";
}

export function hostUsageMatcher(
	host: object,
): Pick<PosthorseDurablePrimitives, "matchesContextModel"> {
	const match: unknown = Reflect.get(host, "matchesContextModel");
	return isContextModelMatcher(match) ? { matchesContextModel: match } : {};
}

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

// Entry IDs in (after, through] measured a different version of a prefix.
type Exclusion = { readonly after: EntryId; readonly through: EntryId };

function excludeChangedPrefixes(
	entry: EntryRecord,
	revisions: readonly EditRevision[],
	messages: readonly DurableMessage[],
	newest: EntryId,
	oldest: EntryId,
	exclusions: Exclusion[],
): void {
	let through = revisions[0]?.at;
	for (let index = 1; through !== undefined && through >= oldest; index++) {
		const older = revisions[index];
		const after = older?.at ?? entry.id;
		if (
			after < newest &&
			!sameContextContribution(messages, applyEntryContribution(entry, older?.edit))
		) {
			exclusions.push({ after, through });
		}
		through = older?.at;
	}
}

/** Bind a provider measurement to its original message and the effective
 * contribution of every prefix entry touched by a later edit. */
export class UsageAnchors {
	readonly #edits = new Map<EntryId, EditRevision[]>();
	readonly #anchors: Anchor[] = [];
	readonly #exclusions: Exclusion[] = [];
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
		if (override === undefined && revisions !== undefined) {
			const newest = this.#anchors[0];
			const oldest = this.#anchors.at(-1);
			if (newest !== undefined && oldest !== undefined) {
				excludeChangedPrefixes(
					entry,
					revisions,
					messages,
					newest.at,
					oldest.at,
					this.#exclusions,
				);
			}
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
		return this.#edits.size === 0 ? this.#latestCompatible() : undefined;
	}

	atWindowStart(): Anchor | undefined {
		// Remaining targets never contributed to this active window.
		return this.#latestCompatible();
	}

	*compatible(): IterableIterator<Anchor> {
		if (this.#exclusions.length === 0) {
			yield* this.#anchors;
			return;
		}
		this.#exclusions.sort((left, right) => right.through - left.through);
		let index = 0;
		let after: EntryId | undefined;
		for (const anchor of this.#anchors) {
			for (
				let exclusion = this.#exclusions[index];
				exclusion !== undefined && exclusion.through >= anchor.at;
				exclusion = this.#exclusions[index]
			) {
				if (after === undefined || exclusion.after < after) {
					after = exclusion.after;
				}
				index++;
			}
			// Every exclusion seen reaches this candidate's ID from above. Only
			// the lowest lower bound matters, even when exclusions overlap.
			if (after === undefined || anchor.at <= after) {
				yield anchor;
			}
		}
	}

	#latestCompatible(): Anchor | undefined {
		if (this.#exclusions.length === 0) {
			return this.#anchors[0];
		}
		for (const anchor of this.compatible()) {
			return anchor;
		}
		// The scan found no survivor; all future candidates are older than
		// these resolved edits' targets and cannot be covered by them.
		this.#anchors.length = 0;
		this.#exclusions.length = 0;
		return undefined;
	}
}
