import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionEntry, type SessionHost, type SessionIdentity } from "./host.ts";

/** A cached value with the session state it was computed from. */
export type EpochValue<Value> = {
	readonly identity: SessionIdentity;
	readonly value: Value;
};
type EpochCache<Value> = {
	readonly read: (ctx: SessionContext) => Value;
	readonly reset: () => void;
};
export type SessionContext = { readonly sessionManager: SessionHost };
type SessionProjection = ReturnType<SessionHost["buildSessionProjection"]>;
type ExtensionProjection = ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>;
export type ProjectionCache = {
	readonly read: {
		(ctx: ExtensionContext): ExtensionProjection;
		(ctx: SessionContext): SessionProjection;
	};
	readonly reset: () => void;
};

export function createProjectionCache(): ProjectionCache {
	const cache = createEpochCache<SessionProjection>((ctx) =>
		ctx.sessionManager.buildSessionProjection(),
	);
	// The loaded Pi session manager returns its richer projection type; test hosts use SessionHost.
	function read(ctx: ExtensionContext): ExtensionProjection;
	function read(ctx: SessionContext): SessionProjection;
	function read(ctx: SessionContext): SessionProjection | ExtensionProjection {
		return cache.read(ctx);
	}
	return { read, reset: cache.reset };
}

function sameSession(left: SessionIdentity, right: SessionIdentity): boolean {
	return left.sessionId === right.sessionId && left.file === right.file;
}
/**
 * Caches one session fact for the current leaf. A new leaf recomputes unless its walk reaches the
 * cached leaf entry itself: entry identity, not a reusable id, certifies an append-only extension.
 */
export function createEpochCache<Value>(
	compute: (
		ctx: SessionContext,
		identity: SessionIdentity,
		previous: EpochValue<Value> | undefined,
	) => Value,
): EpochCache<Value> {
	let cached:
		| (EpochValue<Value> & { readonly manager: object; readonly leafId: string | null })
		| undefined;
	return {
		reset: () => {
			cached = undefined;
		},
		read: (ctx) => {
			const manager: object = ctx.sessionManager;
			const leafId = ctx.sessionManager.getLeafId();
			const identity: SessionIdentity = {
				sessionId: ctx.sessionManager.getSessionId(),
				file: ctx.sessionManager.getSessionFile(),
				leaf: sessionEntry(ctx.sessionManager, leafId),
			};
			const previous =
				cached !== undefined &&
				cached.manager === manager &&
				sameSession(cached.identity, identity)
					? cached
					: undefined;
			if (
				previous !== undefined &&
				previous.leafId === leafId &&
				previous.identity.leaf === identity.leaf
			) {
				return previous.value;
			}
			const value = compute(ctx, identity, previous);
			cached = { manager, leafId, identity, value };
			return value;
		},
	};
}
