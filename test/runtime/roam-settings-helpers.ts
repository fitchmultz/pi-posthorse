import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { IdOf, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import type { TestHarness, TestServer } from "@earendil-works/pi-roam/v1/testing";
import type { PosthorseSettingsKind, PosthorseSettingsPatch } from "../../roam/own.ts";
import {
	createBoundedContext,
	stagePluginCopy,
	teardownRoamTest,
	type Roam,
} from "./roam-compat-helpers.ts";

type RoamCtx = ReturnType<typeof createBoundedContext>["context"];
type RoamOwner = Awaited<ReturnType<Roam["testing"]["owner"]>>;

type RoamEnv = {
	readonly tempRoot: string;
	readonly plugin: string;
	readonly ctx: RoamCtx;
	server: TestServer | undefined;
	harness: TestHarness | undefined;
};

export async function createRoamEnv(
	t: TestContext,
	prefix: string,
	options: { readonly stagePlugin?: boolean; readonly timeoutMs?: number } = {},
): Promise<RoamEnv> {
	const tempRoot = await mkdtemp(join(tmpdir(), prefix));
	const plugin = join(tempRoot, "posthorse");
	const bounded = createBoundedContext(options.timeoutMs);
	const env: RoamEnv = {
		tempRoot,
		plugin,
		ctx: bounded.context,
		server: undefined,
		harness: undefined,
	};
	t.after(() => teardownRoamTest(env.harness, env.server, bounded, tempRoot));
	if (options.stagePlugin !== false) {
		await stagePluginCopy(plugin);
	}
	return env;
}

type PosthorseSeed = {
	readonly workspace: WorkspaceId;
	readonly thing: IdOf<typeof PosthorseSettingsKind>;
};

export async function reconcileConfig(
	server: TestServer,
	ctx: RoamCtx,
): ReturnType<ServerRuntime["config"]["check"]> {
	const { ServerRuntime } = await import("@earendil-works/pi-roam/v1/server");
	return (await server.host.registry(ServerRuntime, ctx)).value.config.check(ctx);
}

export async function findPosthorseSeed(
	roam: Roam,
	server: TestServer,
	ctx: RoamCtx,
): Promise<PosthorseSeed> {
	const { OneThing, Things } = await import("@earendil-works/pi-roam/v1/server");
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	return server.host.root(async (rootCtx) => {
		const one = await rootCtx.get(OneThing, { kind: PosthorseSettingsKind.name });
		const id = await roam.api.until(
			one.thing,
			(value) => value !== "",
			roam.testing.within("Posthorse settings seed", rootCtx),
		);
		const workspace = await (await rootCtx.get(Things, {})).pi({}, rootCtx);
		return { workspace, thing: roam.testing.ids.thing(id, PosthorseSettingsKind) };
	}, ctx);
}

export async function configurePosthorseSeed(
	roam: Roam,
	server: TestServer,
	seed: PosthorseSeed,
	patch: PosthorseSettingsPatch,
	ctx: RoamCtx,
	principal: RoamOwner,
): Promise<void> {
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	await server.host.root(
		async (rootCtx) => {
			const edit = roam.api.withTicks(
				await rootCtx.get(PosthorseSettingsKind.contract, seed),
				"edit",
			);
			assert.ok(edit);
			await edit.configure(patch, rootCtx);
		},
		ctx,
		{ principal },
	);
}

export async function createWorkspaceSettings(
	server: TestServer,
	workspace: WorkspaceId,
	name: string,
	input: PosthorseSettingsPatch,
	ctx: RoamCtx,
	principal: RoamOwner,
): Promise<IdOf<typeof PosthorseSettingsKind>> {
	const { makeThing, Things } = await import("@earendil-works/pi-roam/v1/server");
	const { PosthorseSettingsKind } = await import("../../roam/own.ts");
	const created = await server.host.root(
		async (rootCtx) =>
			makeThing(
				await rootCtx.get(Things, {}),
				PosthorseSettingsKind,
				{
					workspace,
					name,
					input,
					by: { kind: "person", person: principal.person },
				},
				rootCtx,
			),
		ctx,
	);
	return created.thing;
}

export async function revokeAgentThingAccess(
	roam: Roam,
	server: TestServer,
	workspace: WorkspaceId,
	thing: PosthorseSeed["thing"],
	session: TestHarness["session"],
	ctx: RoamCtx,
	principal: RoamOwner,
): Promise<void> {
	await server.host.root(
		async (rootCtx) => {
			const share = roam.api.withTicks(
				await rootCtx.get(roam.api.Workspace, { workspace }),
				"share",
			);
			assert.ok(share);
			await share.setRole(
				{
					thing,
					party: { kind: "agent", session },
					role: "none",
				},
				rootCtx,
			);
		},
		ctx,
		{ principal },
	);
}
