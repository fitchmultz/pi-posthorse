import assert from "node:assert/strict";
import { normalize } from "node:path";
import { test } from "node:test";
import type { EntryLike, Immutable } from "../../src/core-contracts.ts";
import {
	FILE_TARGET,
	corePathCandidates,
	fileTargets,
	legacyCorePath,
	normalizeCoreToolPath,
	recordedTarget,
} from "../../src/core-tool-paths.ts";
import {
	isArchivedManagedForksPath,
	normalizeWindowsShellPath,
	samePlatformText,
} from "../../src/paths.ts";

type AssertSame<Left, Right> = [Left] extends [Right]
	? [Right] extends [Left]
		? true
		: never
	: never;

type AssertNotAssignable<Source, Target> = [Source] extends [Target] ? never : true;

await test("Immutable preserves tuple arity, element positions, labels, and variadic shapes", () => {
	type Pair = Immutable<[string, number]>;
	type Labeled = Immutable<[label: string, nested: { count: number }]>;
	type Variadic = Immutable<[head: string, ...items: { flag: boolean }[]]>;
	type OptionalVariadic = Immutable<[id?: string, ...items: { x: number }[]]>;
	type HomogeneousOptionalVariadic = Immutable<
		[head?: string | undefined, ...tail: (string | undefined)[]]
	>;
	type TrailingVariadic = Immutable<[...items: { flag: boolean }[], tail: number]>;
	type MiddleVariadic = Immutable<[first: string, ...mid: { x: number }[], last: boolean]>;
	type EmptyTuple = Immutable<[]>;
	type PlainArray = Immutable<{ x: number }[]>;

	const typeChecks: readonly [
		AssertSame<Pair, readonly [string, number]>,
		AssertSame<Pair["length"], 2>,
		AssertSame<Pair[0], string>,
		AssertSame<Pair[1], number>,
		AssertSame<Labeled, readonly [label: string, nested: { readonly count: number }]>,
		AssertSame<
			Variadic,
			readonly [head: string, ...items: readonly { readonly flag: boolean }[]]
		>,
		AssertSame<
			OptionalVariadic,
			readonly [id?: string, ...items: readonly { readonly x: number }[]]
		>,
		AssertSame<
			HomogeneousOptionalVariadic,
			readonly [head?: string | undefined, ...tail: readonly (string | undefined)[]]
		>,
		"0" extends keyof HomogeneousOptionalVariadic ? true : never,
		"0" extends keyof PlainArray ? never : true,
		AssertSame<
			TrailingVariadic,
			readonly [...items: readonly { readonly flag: boolean }[], tail: number]
		>,
		AssertSame<
			MiddleVariadic,
			readonly [first: string, ...mid: readonly { readonly x: number }[], last: boolean]
		>,
		AssertSame<EmptyTuple, readonly []>,
		AssertSame<PlainArray, readonly { readonly x: number }[]>,
		AssertNotAssignable<[{ x: number }], OptionalVariadic>,
		AssertNotAssignable<[string], Pair>,
		AssertNotAssignable<[string, number, boolean], Pair>,
		AssertNotAssignable<[number, string], Pair>,
		AssertNotAssignable<readonly (string | number)[], Pair>,
	] = [
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
		true,
	];
	assert.equal(typeChecks.length, 19);
});

await test("core-tool-paths handles uppercase FILE:// URLs and tries both NFC and NFD candidates", () => {
	assert.equal(normalizeCoreToolPath("FILE:///tmp/note.md", "linux"), "/tmp/note.md");
	assert.equal(normalizeCoreToolPath("FiLe:///C:/repo/note.md", "win32"), "C:\\repo\\note.md");
	assert.deepEqual(
		corePathCandidates("read", "FILE:///tmp/note.md", (value) => value, "literal", "linux"),
		["FILE:///tmp/note.md"],
	);
	assert.deepEqual(
		corePathCandidates(
			"read",
			"FILE:///tmp/cafe%CC%81.md",
			(value) => normalizeCoreToolPath(value, "linux"),
			"literal",
			"linux",
		),
		["/tmp/cafe\u0301.md", "/tmp/caf\u00e9.md"],
	);
	if (process.platform !== "win32") {
		assert.equal(legacyCorePath("FILE:///tmp/note.md"), "/tmp/note.md");
	}

	const nfdInput = "cafe\u0301.md";
	const nfcInput = "caf\u00e9.md";
	assert.ok(
		corePathCandidates("read", nfdInput, (value) => value, "literal", "linux").includes(
			nfcInput,
		),
	);
	assert.ok(
		corePathCandidates("read", nfcInput, (value) => value, "literal", "linux").includes(
			nfdInput,
		),
	);
	assert.ok(
		corePathCandidates(
			"read",
			"owner's cafe\u0301.md",
			(value) => value,
			"literal",
			"linux",
		).includes("owner\u2019s caf\u00e9.md"),
	);
});

await test("recordedTarget and fileTargets normalize consistently, reject NUL/empty ids, and retain archived Windows targets", () => {
	const hostEtcPasswd = normalize("/tmp/../etc/passwd");
	assert.equal(recordedTarget({ workingTarget: "/tmp/../etc/passwd" }), hostEtcPasswd);
	assert.equal(recordedTarget({ workingTarget: "/tmp/a\0b" }), undefined);
	assert.equal(recordedTarget({ workingTarget: "C:\\repo\\sub\\..\\a.md" }), "C:\\repo\\a.md");
	assert.equal(
		recordedTarget({ workingPath: "\\\\server\\share\\sub\\..\\a.md" }),
		"\\\\server\\share\\a.md",
	);
	assert.equal(
		recordedTarget({ workingTarget: "//server/share/../note.md" }),
		"\\\\server\\share\\note.md",
	);
	assert.equal(
		recordedTarget({ workingTarget: "//server//share/../note.md" }),
		"\\\\server\\share\\note.md",
	);
	assert.equal(
		recordedTarget({ workingTarget: "//server/share/sub/../note.md" }),
		"\\\\server\\share\\note.md",
	);
	assert.equal(recordedTarget({ workingTarget: "C:relative.md" }), undefined);

	const entries: EntryLike[] = [
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "", path: "/tmp/ignored.md" },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "nul", path: "/tmp/a\0b" },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "rel", path: "C:relative.md" },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "posix", path: "/tmp/../etc/passwd" },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "win-drive", path: "C:\\repo\\sub\\..\\a.md" },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "win-unc", path: "\\\\server\\share\\sub\\..\\b.md" },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "slash-unc", path: "//server/share/../note.md" },
		},
		{
			type: "custom",
			customType: FILE_TARGET,
			data: {
				version: 1,
				toolCallId: "slash-unc-double",
				path: "//server//share/../note.md",
			},
		},
	];
	const targets = fileTargets(entries);
	assert.equal(targets.has(""), false);
	assert.equal(targets.has("nul"), false);
	assert.equal(targets.has("rel"), false);
	assert.equal(targets.get("posix"), hostEtcPasswd);
	assert.equal(targets.get("win-drive"), "C:\\repo\\a.md");
	assert.equal(targets.get("win-unc"), "\\\\server\\share\\b.md");
	assert.equal(targets.get("slash-unc"), "\\\\server\\share\\note.md");
	assert.equal(targets.get("slash-unc-double"), "\\\\server\\share\\note.md");
});

await test("paths normalizes mixed-separator Git Bash paths and case-folds Windows UNC contexts", () => {
	assert.equal(normalizeWindowsShellPath("/c/Users\\me\\a.md"), "C:\\Users\\me\\a.md");
	assert.equal(normalizeWindowsShellPath("/c\\Users/me\\a.md"), "C:\\Users\\me\\a.md");
	assert.equal(normalizeWindowsShellPath("/c/Users/me/a.md"), "C:\\Users\\me\\a.md");
	assert.equal(
		normalizeWindowsShellPath("/mnt/d/work\\notes/plan.md"),
		"D:\\work\\notes\\plan.md",
	);
	assert.equal(normalizeWindowsShellPath("/cygdrive/e/notes\\plan.md"), "E:\\notes\\plan.md");
	assert.equal(normalizeWindowsShellPath("//server/share/file.md"), "//server/share/file.md");
	assert.equal(normalizeWindowsShellPath("/usr/local/bin"), "/usr/local/bin");

	assert.equal(samePlatformText("\\\\server\\Share\\A", "\\\\server\\share\\a", "darwin"), true);
	assert.equal(samePlatformText("//server/Share/A", "//server/share/a", "darwin"), true);
	assert.equal(samePlatformText("//server//Share/A", "//server//share/a", "darwin"), true);
	assert.equal(samePlatformText("/Users/Foo", "/Users/foo", "darwin"), false);
	assert.equal(samePlatformText("///tmp/Foo", "///tmp/foo", "darwin"), false);
	assert.equal(samePlatformText("Foo/Bar", "foo/bar", "darwin"), false);

	assert.equal(isArchivedManagedForksPath(".FORKS/x", "\\\\server\\share\\repo", "darwin"), true);
	assert.equal(isArchivedManagedForksPath(".FORKS/x", "//server/share/repo", "darwin"), true);
	assert.equal(isArchivedManagedForksPath(".FORKS/x", "/Users/mitch/repo", "darwin"), false);
	assert.equal(isArchivedManagedForksPath(".FORKS/x", "///tmp/repo", "darwin"), false);
});
