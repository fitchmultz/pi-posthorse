import { presentText, type EntryLike } from "./core-contracts.ts";

function formatModelRef(
	provider: string | undefined,
	model: string | undefined,
): string | undefined {
	const modelId = presentText(model);
	if (modelId === undefined) {
		return undefined;
	}
	const providerId = presentText(provider);
	return providerId === undefined ? modelId : `${providerId}/${modelId}`;
}
function entryModelFrom(entry: EntryLike):
	| {
			readonly kind: "change" | "assistant";
			readonly ref: string;
	  }
	| undefined {
	if (entry.type === "model_change") {
		const ref = formatModelRef(entry.provider, entry.modelId);
		return ref === undefined ? undefined : { kind: "change", ref };
	}
	if (entry.type === "message" && entry.message?.role === "assistant") {
		const ref = formatModelRef(entry.message.provider, entry.message.model);
		return ref === undefined ? undefined : { kind: "assistant", ref };
	}
	return undefined;
}
function backfillPendingModels(
	models: Map<string, string>,
	pendingLeading: readonly string[],
	ref: string,
): void {
	for (const pendingId of pendingLeading) {
		models.set(pendingId, ref);
	}
}
function resolvedEntryModel(
	entry: EntryLike,
	models: ReadonlyMap<string, string>,
	active: string | undefined,
): string | undefined {
	if (entry.type === "context_edit" && entry.targetId !== undefined) {
		return models.get(entry.targetId);
	}
	return active;
}
/** Map each branch entry id to the model active when it was recorded. */
export function entryModels(entries: readonly EntryLike[]): ReadonlyMap<string, string> {
	const models = new Map<string, string>();
	const pendingLeading: string[] = [];
	let active: string | undefined;
	for (const entry of entries) {
		const observed = entryModelFrom(entry);
		if (observed !== undefined) {
			if (observed.kind === "assistant" && active === undefined) {
				backfillPendingModels(models, pendingLeading, observed.ref);
			}
			pendingLeading.length = 0;
			active = observed.ref;
		}
		const id = presentText(entry.id);
		if (id === undefined) {
			continue;
		}
		const resolved = resolvedEntryModel(entry, models, active);
		if (resolved !== undefined) {
			models.set(id, resolved);
		} else if (active === undefined) {
			pendingLeading.push(id);
		}
	}
	return models;
}
