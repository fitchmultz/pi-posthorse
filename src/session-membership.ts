import { resolve } from "node:path";

import { presentText } from "./contracts.ts";
import { pathComparisonKey, samePath } from "./paths.ts";
import type { HeaderReader, SessionHeaderInfo } from "./session-project-scope.ts";

type RunOwner =
	| { readonly kind: "file"; readonly file: string }
	| { readonly kind: "current" }
	| undefined;

export type MembershipConfig = {
	readonly cwd: string;
	readonly localCwd?: string | undefined;
	readonly currentFile?: string | undefined;
	readonly ancestorFiles?: readonly string[] | undefined;
	readonly readHeader: HeaderReader;
	readonly ownerOf: (file: string) => RunOwner | Promise<RunOwner>;
};

function matchesProjectCwd(headerCwd: string | undefined, config: MembershipConfig): boolean {
	const cwd = presentText(headerCwd);
	if (cwd === undefined) {
		return false;
	}
	return (
		samePath(cwd, config.cwd) ||
		(config.localCwd !== undefined && samePath(cwd, config.localCwd))
	);
}

/** Scope memoization is owned by one enumeration; forked and subagent runs inherit their parent's project. */
export function membership(config: MembershipConfig): (file: string) => Promise<boolean> {
	const visible = new Map<string, boolean>();
	const rawCurrent = presentText(config.currentFile);
	const currentKey = rawCurrent === undefined ? undefined : pathComparisonKey(rawCurrent);
	const ancestors = new Set((config.ancestorFiles ?? []).map((file) => pathComparisonKey(file)));
	const fileBelongs = async (
		resolvedFile: string,
		key: string,
		header: SessionHeaderInfo,
	): Promise<boolean> => {
		if (key === currentKey || ancestors.has(key)) {
			return true;
		}
		const parent = presentText(header.parentSession);
		if (parent !== undefined) {
			const resolvedParent = resolve(parent);
			if ((await config.readHeader(resolvedParent)) !== undefined) {
				return belongs(resolvedParent);
			}
		}
		const owner = await config.ownerOf(resolvedFile);
		if (owner?.kind === "current") {
			return true;
		}
		if (owner !== undefined) {
			return belongs(owner.file);
		}
		return matchesProjectCwd(header.cwd, config);
	};
	const belongs = async (file: string): Promise<boolean> => {
		const resolved = resolve(file);
		const key = pathComparisonKey(resolved);
		const known = visible.get(key);
		if (known !== undefined) {
			return known;
		}
		visible.set(key, false);
		const header = await config.readHeader(resolved);
		if (header === undefined) {
			return false;
		}
		const allowed = await fileBelongs(resolved, key, header);
		visible.set(key, allowed);
		return allowed;
	};
	return belongs;
}
