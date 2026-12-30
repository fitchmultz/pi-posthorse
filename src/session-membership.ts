import { resolve } from "node:path";

import { presentText } from "./core-contracts.ts";
import { pathComparisonKey } from "./paths.ts";
import { projectCwdMatcher, type HeaderReader } from "./session-discovery.ts";
import type { SessionHeaderInfo } from "./archive-types.ts";

type RunOwner =
	| { readonly kind: "file"; readonly file: string }
	| { readonly kind: "current" }
	| undefined;

type MembershipConfig = {
	readonly cwd: string;
	readonly localCwd?: string | undefined;
	readonly currentFile?: string | undefined;
	readonly ancestorFiles?: readonly string[] | undefined;
	readonly readHeader: HeaderReader;
	readonly ownerOf: (file: string) => RunOwner | Promise<RunOwner>;
};

type VisitEdge = "root" | "parent" | "owner";
type VisitFrame = {
	readonly key: string;
	readonly file: string;
	readonly header: SessionHeaderInfo;
	readonly edge: VisitEdge;
};
type VisitTrace = {
	readonly stack: VisitFrame[];
	readonly indices: Map<string, number>;
	cycles: number;
};

/** Scope memoization is owned by one enumeration; forked and subagent runs inherit their parent's project. */
export function membership(config: MembershipConfig): (file: string) => Promise<boolean> {
	const visible = new Map<string, boolean>();
	const rawCurrent = presentText(config.currentFile);
	const currentKey = rawCurrent === undefined ? undefined : pathComparisonKey(rawCurrent);
	const ancestors = new Set((config.ancestorFiles ?? []).map((file) => pathComparisonKey(file)));
	const matchCwd = projectCwdMatcher(
		...(config.localCwd === undefined ? [config.cwd] : [config.cwd, config.localCwd]),
	);
	const matchesProjectCwd = (headerCwd: string | undefined) => {
		const cwd = presentText(headerCwd);
		return cwd !== undefined && matchCwd(cwd);
	};
	const resolveOwnerCycle = async (
		cycleStart: number,
		edge: VisitEdge,
		trace: VisitTrace,
	): Promise<boolean> => {
		const cycle = trace.stack.slice(cycleStart);
		const ownerFrames = cycle.slice(1).filter((frame) => frame.edge === "owner");
		if (edge === "owner" && cycle[0] !== undefined) {
			ownerFrames.push(cycle[0]);
		}
		if (ownerFrames.length === 0) {
			return false;
		}
		const cycleKeys = new Set(cycle.map((frame) => frame.key));
		for (const frame of ownerFrames) {
			const owner = await config.ownerOf(frame.file);
			if (owner?.kind === "current") {
				return true;
			}
			if (owner !== undefined) {
				const ownerKey = pathComparisonKey(resolve(owner.file));
				if (!cycleKeys.has(ownerKey) && (await walk(owner.file, "owner", trace))) {
					return true;
				}
			}
			if (matchesProjectCwd(frame.header.cwd)) {
				return true;
			}
		}
		return false;
	};
	const fileBelongs = async (
		resolvedFile: string,
		key: string,
		header: SessionHeaderInfo,
		trace: VisitTrace,
	): Promise<boolean> => {
		if (key === currentKey || ancestors.has(key)) {
			return true;
		}
		const parent = presentText(header.parentSession);
		if (parent !== undefined) {
			const resolvedParent = resolve(parent);
			if ((await config.readHeader(resolvedParent)) !== undefined) {
				return walk(resolvedParent, "parent", trace);
			}
		}
		const owner = await config.ownerOf(resolvedFile);
		if (owner?.kind === "current") {
			return true;
		}
		if (owner !== undefined) {
			return walk(owner.file, "owner", trace);
		}
		return matchesProjectCwd(header.cwd);
	};
	const walk = async (file: string, edge: VisitEdge, trace: VisitTrace): Promise<boolean> => {
		const resolved = resolve(file);
		const key = pathComparisonKey(resolved);
		const known = visible.get(key);
		if (known !== undefined) {
			return known;
		}
		const cycleStart = trace.indices.get(key);
		if (cycleStart !== undefined) {
			trace.cycles++;
			return resolveOwnerCycle(cycleStart, edge, trace);
		}
		const header = await config.readHeader(resolved);
		if (header === undefined) {
			visible.set(key, false);
			return false;
		}
		trace.indices.set(key, trace.stack.length);
		trace.stack.push({ key, file: resolved, header, edge });
		const previousCycles = trace.cycles;
		let allowed: boolean;
		try {
			allowed = await fileBelongs(resolved, key, header, trace);
		} finally {
			trace.stack.pop();
			trace.indices.delete(key);
		}
		// A negative result from an active ancestor may change once that ancestor resolves.
		if (allowed || trace.cycles === previousCycles) {
			visible.set(key, allowed);
		}
		return allowed;
	};
	return (file: string): Promise<boolean> =>
		walk(file, "root", { stack: [], indices: new Map(), cycles: 0 });
}
