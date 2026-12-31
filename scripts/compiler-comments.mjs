import { relative } from "node:path";
import { definePlugin } from "@oxlint/plugins";

const NEGATIVE_TYPE_TEST = /^test[\\/](?:.*[\\/])?[^\\/]+\.(?:test|spec)-d\.(?:tsx?|mts|cts)$/u;
const NARROW_DISABLE =
	/^\/\/[ \t]+oxlint-disable-next-line[ \t]+(?:[a-z][a-z0-9-]*\/)?[a-z][a-z0-9-]*[ \t]+--[ \t]+(.+)$/u;
const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/u;
// TypeScript's file pragma boundary uses ASCII case matching, not Unicode folding.
const COMPILER_PRAGMA = /^[/*\s]*(@ts-nocheck(?![a-z-])|@ts-ignore|@ts-expect-error)/i;

/** @param {import("@oxlint/plugins").Context} context */
function rejectSelfDisable(context) {
	for (const { type, value } of context.sourceCode.getDisableDirectives().directives) {
		const rules = value.split(/[,\s]+/u).filter(Boolean);
		if (
			type !== "enable" &&
			(rules.length === 0 ||
				rules.some((rule) => /(?:^|\/)(?:ban-ts-comment|directives)$/u.test(rule)))
		) {
			// A regular diagnostic could be hidden by the directive being rejected.
			throw new Error(`Disabling comment policy is prohibited in ${context.filename}.`);
		}
	}
}

/** @param {import("@oxlint/plugins").Comment} comment */
function nativePragma(comment) {
	// Oxlint uses LF to find the last line of a block comment.
	const nativeLine = comment.value.slice(comment.value.lastIndexOf("\n") + 1);
	const match = COMPILER_PRAGMA.exec(nativeLine);
	const pragma = match?.[1];
	if (
		match === null ||
		pragma === undefined ||
		match[0].includes("\ufeff") ||
		(comment.type === "Line" && match[0].includes("*"))
	) {
		return;
	}
	return pragma;
}

/**
 * @param {string} text
 * @param {string | undefined} native
 * @param {boolean} allowsExpectedError
 */
function pragmaProblem(text, native, allowsExpectedError) {
	const match = COMPILER_PRAGMA.exec(text);
	const pragma = match?.[1];
	if (match === null || pragma === undefined) {
		return;
	}
	const lower = pragma.toLowerCase();
	const skipsNative = lower !== native || pragma !== lower;
	if (lower !== "@ts-expect-error") {
		return skipsNative ? "compiler suppression is forbidden" : undefined;
	}
	const reason = text
		.slice(match[0].length)
		.replace(/^\s*:?\s*/u, "")
		.trimEnd();
	if (allowsExpectedError && reason.length >= 10) {
		return;
	}
	if (skipsNative || allowsExpectedError) {
		return "expected compiler errors belong in described dedicated type tests";
	}
	return;
}

/**
 * Native ban-ts-comment checks TypeScript, but misses checked JS, U+FEFF,
 * case and slash variants of file pragmas, and non-LF block-comment endings.
 * @param {import("@oxlint/plugins").Comment} comment
 * @param {boolean} isJs
 * @param {boolean} allowsExpectedError
 * @param {number | undefined} firstStatement
 */
function compilerProblem(comment, isJs, allowsExpectedError, firstStatement) {
	let native = isJs ? undefined : nativePragma(comment);
	if (
		native === "@ts-nocheck" &&
		(comment.type === "Block" ||
			comment.value.trimStart().startsWith("/") ||
			(firstStatement !== undefined && firstStatement <= comment.range[0]))
	) {
		native = undefined;
	}
	const lastLine = comment.value.split(LINE_BREAK).at(-1) ?? "";
	return (
		pragmaProblem(lastLine, native, allowsExpectedError) ??
		pragmaProblem(comment.value, native, allowsExpectedError)
	);
}

/**
 * @param {import("@oxlint/plugins").SourceCode} source
 * @param {import("@oxlint/plugins").Comment} comment
 */
function directiveProblem(source, comment) {
	const text = comment.value.replace(/^[/*\s]+/u, "");
	if (/^(?:oxfmt|prettier)-ignore\b/iu.test(text)) {
		return "formatting suppressions require a recorded byte or readability contract";
	}
	if (!/^(?:eslint|oxlint)-(?:disable|enable)\b/iu.test(text)) {
		return;
	}
	const { line, column } = comment.loc.start;
	const reason = NARROW_DISABLE.exec(source.getText(comment).trimEnd())?.[1];
	const nextLine = source.lines[line]?.trimStart() ?? "";
	if (
		comment.type === "Line" &&
		source.lines[line - 1]?.slice(0, column).trim() === "" &&
		reason !== undefined &&
		reason.length >= 10 &&
		nextLine !== "" &&
		!/^\/[*/]/u.test(nextLine)
	) {
		return;
	}
	return "lint suppressions are not permitted";
}

/** @param {import("@oxlint/plugins").Context} context */
function checkComments(context) {
	rejectSelfDisable(context);
	const { sourceCode } = context;
	const isJs = /\.[cm]?jsx?$/u.test(context.filename);
	const allowsExpectedError = NEGATIVE_TYPE_TEST.test(relative(context.cwd, context.filename));
	const firstStatement = sourceCode.ast.body[0]?.range[0];
	for (const comment of sourceCode.getAllComments()) {
		const message =
			compilerProblem(comment, isJs, allowsExpectedError, firstStatement) ??
			directiveProblem(sourceCode, comment);
		if (message !== undefined) {
			context.report({ node: comment, message });
		}
	}
}

export default definePlugin({
	meta: { name: "compiler-comments" },
	rules: {
		directives: {
			meta: {
				type: "problem",
				docs: { description: "Enforce compiler, lint and format comment policy." },
			},
			create(context) {
				return {
					Program() {
						checkComments(context);
					},
				};
			},
		},
	},
});
