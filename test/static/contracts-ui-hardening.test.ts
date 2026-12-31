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
		: false
	: false;
type AssertNotAssignable<Source, Target> = [Source] extends [Target] ? false : true;
type Expect<T extends true> = T;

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

/** Compile-time check: Immutable preserves tuple arity, labels, and variadic shapes. */
export type ImmutableTupleChecks = readonly [
	Expect<AssertSame<Pair, readonly [string, number]>>,
	Expect<AssertSame<Pair["length"], 2>>,
	Expect<AssertSame<Pair[0], string>>,
	Expect<AssertSame<Pair[1], number>>,
	Expect<AssertSame<Labeled, readonly [label: string, nested: { readonly count: number }]>>,
	Expect<
		AssertSame<
			Variadic,
			readonly [head: string, ...items: readonly { readonly flag: boolean }[]]
		>
	>,
	Expect<
		AssertSame<
			OptionalVariadic,
			readonly [id?: string, ...items: readonly { readonly x: number }[]]
		>
	>,
	Expect<
		AssertSame<
			HomogeneousOptionalVariadic,
			readonly [head?: string | undefined, ...tail: readonly (string | undefined)[]]
		>
	>,
	Expect<"0" extends keyof HomogeneousOptionalVariadic ? true : false>,
	Expect<"0" extends keyof PlainArray ? false : true>,
	Expect<
		AssertSame<
			TrailingVariadic,
			readonly [...items: readonly { readonly flag: boolean }[], tail: number]
		>
	>,
	Expect<
		AssertSame<
			MiddleVariadic,
			readonly [first: string, ...mid: readonly { readonly x: number }[], last: boolean]
		>
	>,
	Expect<AssertSame<EmptyTuple, readonly []>>,
	Expect<AssertSame<PlainArray, readonly { readonly x: number }[]>>,
	Expect<AssertNotAssignable<[{ x: number }], OptionalVariadic>>,
	Expect<AssertNotAssignable<[string], Pair>>,
	Expect<AssertNotAssignable<[string, number, boolean], Pair>>,
	Expect<AssertNotAssignable<[number, string], Pair>>,
	Expect<AssertNotAssignable<readonly (string | number)[], Pair>>,
];

await test("core-tool-paths handles uppercase FILE:// URLs and tries both NFC and NFD candidates", () => {
	for (const [input, platform, expected] of [
		["FILE:///tmp/note.md", "linux", "/tmp/note.md"],
		["FiLe:///C:/repo/note.md", "win32", "C:\\repo\\note.md"],
	] as const) {
		assert.equal(normalizeCoreToolPath(input, platform), expected);
	}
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
	for (const [input, expectedCandidate] of [
		["cafe\u0301.md", "caf\u00e9.md"],
		["caf\u00e9.md", "cafe\u0301.md"],
		["owner's cafe\u0301.md", "owner\u2019s caf\u00e9.md"],
	] as const) {
		assert.ok(
			corePathCandidates("read", input, (value) => value, "literal", "linux").includes(
				expectedCandidate,
			),
			input,
		);
	}
});

await test("recordedTarget and fileTargets normalize consistently, reject NUL/empty ids, and retain archived Windows targets", () => {
	const hostEtcPasswd = normalize("/tmp/../etc/passwd");
	const cases: readonly (readonly [string, string, string | undefined])[] = [
		["posix", "/tmp/../etc/passwd", hostEtcPasswd],
		["nul", "/tmp/a\0b", undefined],
		["rel", "C:relative.md", undefined],
		["win-drive", "C:\\repo\\sub\\..\\a.md", "C:\\repo\\a.md"],
		["win-unc", "\\\\server\\share\\sub\\..\\b.md", "\\\\server\\share\\b.md"],
		["slash-unc", "//server/share/../note.md", "\\\\server\\share\\note.md"],
		["slash-unc-double", "//server//share/../note.md", "\\\\server\\share\\note.md"],
		["slash-unc-sub", "//server/share/sub/../note.md", "\\\\server\\share\\note.md"],
	];
	for (const [, path, expected] of cases) {
		assert.equal(recordedTarget({ workingTarget: path }), expected, path);
	}
	assert.equal(
		recordedTarget({ workingPath: "\\\\server\\share\\sub\\..\\a.md" }),
		"\\\\server\\share\\a.md",
	);

	const entries: EntryLike[] = [
		{
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId: "", path: "/tmp/ignored.md" },
		},
		...cases.map(([toolCallId, path]) => ({
			type: "custom",
			customType: FILE_TARGET,
			data: { version: 1, toolCallId, path },
		})),
	];
	const targets = fileTargets(entries);
	assert.equal(targets.has(""), false);
	for (const [id, , expected] of cases) {
		assert.equal(targets.get(id), expected, id);
	}
});

await test("paths normalizes mixed-separator Git Bash paths and case-folds Windows UNC contexts", () => {
	for (const [input, expected] of [
		["/c/Users/me/a.md", "C:\\Users\\me\\a.md"],
		["/c/Users\\me\\a.md", "C:\\Users\\me\\a.md"],
		["/c\\Users/me\\a.md", "C:\\Users\\me\\a.md"],
		["/mnt/d/work\\notes/plan.md", "D:\\work\\notes\\plan.md"],
		["/cygdrive/e/notes\\plan.md", "E:\\notes\\plan.md"],
		["//server/share/file.md", "//server/share/file.md"],
		["/usr/local/bin", "/usr/local/bin"],
	] as const) {
		assert.equal(normalizeWindowsShellPath(input), expected, input);
	}
	for (const [left, right, expected] of [
		["\\\\server\\Share\\A", "\\\\server\\share\\a", true],
		["//server/Share/A", "//server/share/a", true],
		["//server//Share/A", "//server//share/a", true],
		["/Users/Foo", "/Users/foo", false],
		["///tmp/Foo", "///tmp/foo", false],
		["Foo/Bar", "foo/bar", false],
	] as const) {
		assert.equal(samePlatformText(left, right, "darwin"), expected, left);
	}
	for (const [contextPath, expected] of [
		["\\\\server\\share\\repo", true],
		["//server/share/repo", true],
		["/Users/dev/repo", false],
		["///tmp/repo", false],
	] as const) {
		assert.equal(isArchivedManagedForksPath(".FORKS/x", contextPath, "darwin"), expected);
	}
});
