import type { SourceComment, SourcePolicy } from "./quality-source.ts";

const negativeTypeTest = /(?:^|\/)[^/]+\.(?:test|spec)-d\.[cm]?tsx?$/u;
const narrowLintDirective =
	/^\/\/[ \t]+oxlint-disable-next-line[ \t]+(?:[a-z][a-z0-9-]*\/)?[a-z][a-z0-9-]*[ \t]+--[ \t]+(.+)$/u;

function compilerProblem(file: string, text: string): string | undefined {
	// TypeScript folds file pragmas to lowercase and matches line directives by prefix.
	if (/^(?:@ts-nocheck(?![a-z-])|@ts-ignore)/iu.test(text)) {
		return "compiler suppression is forbidden";
	}
	if (
		/^@ts-expect-error/iu.test(text) &&
		(!file.startsWith("test/") ||
			!negativeTypeTest.test(file) ||
			text.replace(/^@ts-expect-error\s*:?\s*/iu, "").length < 10)
	) {
		return "expected compiler errors belong in described dedicated type tests";
	}
	return;
}

function isNarrowLintDirective(comment: SourceComment): boolean {
	const reason = narrowLintDirective.exec(comment.text.trimEnd())?.[1];
	return (
		comment.standalone &&
		reason !== undefined &&
		reason.length >= 10 &&
		comment.nextLine !== "" &&
		!/^\/[*/]/u.test(comment.nextLine)
	);
}

function directiveProblem(file: string, text: string, comment: SourceComment): string | undefined {
	// The compiler also scans the final line of a multiline block comment.
	const compiler =
		compilerProblem(file, text) ??
		compilerProblem(file, text.replace(/^.*[\n\r\u2028\u2029][/*\s]*/su, ""));
	if (compiler !== undefined) {
		return compiler;
	}
	if (/^(?:oxfmt|prettier)-ignore\b/iu.test(text)) {
		return "formatting suppressions require a recorded byte or readability contract";
	}
	if (/^(?:eslint|oxlint)-(?:disable|enable)\b/iu.test(text) && !isNarrowLintDirective(comment)) {
		return "lint suppressions are not permitted";
	}
	return;
}

/** Inspect actual comments, including used suppressions that native unused checks cannot reject. */
export function inspectSuppressions(source: SourcePolicy): {
	readonly problems: readonly string[];
} {
	const problems: string[] = [];
	for (const comment of source.comments) {
		const text = comment.text.replace(/^[/*\s]+|\*\/$/gu, "").trim();
		const problem = directiveProblem(source.file, text, comment);
		if (problem !== undefined) {
			problems.push(`${source.file}:${comment.line + 1}: ${problem}`);
		}
	}
	return { problems };
}
