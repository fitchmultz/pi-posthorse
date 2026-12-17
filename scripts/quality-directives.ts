import type { SourcePolicy } from "./quality-source.ts";

function compilerProblem(file: string, text: string): string | undefined {
	// TypeScript folds file pragmas to lowercase and matches line directives by prefix.
	if (/^@ts-nocheck(?![a-z-])/iu.test(text) || text.startsWith("@ts-ignore")) {
		return "compiler suppression is forbidden";
	}
	if (
		text.startsWith("@ts-expect-error") &&
		(!/^test\/.*\.(?:test|spec)-d\.[cm]?ts$/u.test(file) ||
			text.replace(/^@ts-expect-error\s*:?\s*/u, "").length < 10)
	) {
		return "expected compiler errors belong in described dedicated type tests";
	}
	return;
}

function directiveProblem(file: string, text: string): string | undefined {
	// The compiler also scans the final line of a multiline block comment.
	const compiler =
		compilerProblem(file, text) ??
		compilerProblem(file, text.replace(/^.*[\n\r\u2028\u2029][/*\s]*/su, ""));
	if (compiler !== undefined) {
		return compiler;
	}
	if (/^(?:oxfmt|prettier)-ignore\b/u.test(text)) {
		return "formatting suppressions require a recorded byte or readability contract";
	}
	if (/^(?:eslint|oxlint)-(?:disable|enable)\b/u.test(text)) {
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
		const problem = directiveProblem(source.file, text);
		if (problem !== undefined) {
			problems.push(`${source.file}:${comment.line + 1}: ${problem}`);
		}
	}
	return { problems };
}
