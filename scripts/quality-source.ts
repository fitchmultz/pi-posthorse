import { API, type Project, type Snapshot, type CompilerOptions } from "typescript/sync";
import type { SourceFile } from "typescript/ast";
import { parseSync } from "oxc-parser";
import { relative, resolve } from "node:path";

export interface SourceComment {
	readonly text: string;
	readonly line: number;
}
export interface SourcePolicy {
	readonly file: string;
	readonly comments: readonly SourceComment[];
	readonly compilerProblems: readonly string[];
	readonly imports: readonly string[];
}

// Section 4.2; strict-family flags inherit true from strict unless explicitly disabled.
const required = [
	"strict",
	"noUnusedLocals",
	"noUnusedParameters",
	"noImplicitReturns",
	"noFallthroughCasesInSwitch",
	"noImplicitOverride",
	"noUncheckedIndexedAccess",
	"exactOptionalPropertyTypes",
	"noUncheckedSideEffectImports",
	"forceConsistentCasingInFileNames",
	"allowJs",
	"checkJs",
] as const satisfies readonly (keyof CompilerOptions)[];
const strictFamily = [
	"noImplicitAny",
	"noImplicitThis",
	"strictNullChecks",
	"strictFunctionTypes",
	"strictBindCallApply",
	"strictPropertyInitialization",
	"strictBuiltinIteratorReturn",
	"useUnknownInCatchVariables",
] as const satisfies readonly (keyof CompilerOptions)[];

function compilerProblems(project: Project, source: SourceFile): readonly string[] {
	const options = project.program.getCompilerOptions();
	const problems = required.flatMap((name) =>
		options[name] === true ? [] : [`${name} must be true`],
	);
	for (const name of strictFamily) {
		if (options[name] === false) {
			problems.push(`${name} must not disable the strict family`);
		}
	}
	if (options.noCheck === true) {
		problems.push("noCheck must be false");
	}
	if (source.isDeclarationFile && options.skipLibCheck === true) {
		problems.push("handwritten declarations need a canonical skipLibCheck:false project");
	}
	return problems;
}

/** Oxc's complete comment stream includes empty containers and punctuation gaps. */
function parsedComments(file: string, source: SourceFile): readonly SourceComment[] {
	const parsed = parseSync(file, source.text);
	if (parsed.errors.length > 0) {
		throw new Error(
			`Could not parse ${file}: ${parsed.errors.map((error) => error.message).join("; ")}`,
		);
	}
	return parsed.comments.map((comment) => ({
		text: source.text.slice(comment.start, comment.end),
		line: source.getLineAndCharacterOfPosition(comment.start).line,
	}));
}

function oneSource(root: string, file: string, snapshot: Snapshot): SourcePolicy {
	const absolute = resolve(root, file);
	const canonical = snapshot.getConfiguredProject(resolve(root, "tsconfig.json"));
	// Editors prefer a nearer project (e.g. roam/tsconfig.json). Check membership
	// and resolve imports in the program actually run by the root compiler gate.
	const project =
		canonical?.program.getSourceFile(absolute) === undefined
			? snapshot.getDefaultProjectForFile(absolute)
			: canonical;
	const source = project?.program.getSourceFile(absolute);
	if (source === undefined || project === undefined) {
		throw new Error(`Compiler could not assign maintained source ${file}`);
	}
	const comments = parsedComments(file, source);
	const imports = source.imports.flatMap(
		(node) =>
			project.checker.getSymbolAtLocation(node)?.declarations.flatMap((declaration) => {
				// Handles use canonical paths; source filenames retain filesystem spelling.
				const imported = declaration.resolve()?.getSourceFile();
				return imported === undefined
					? []
					: [relative(root, imported.fileName).replaceAll("\\", "/")];
			}) ?? [],
	);
	return {
		file,
		comments,
		compilerProblems:
			project.id === canonical?.id
				? compilerProblems(project, source)
				: ["source is not assigned to the canonical tsconfig.json compiler gate"],
		imports,
	};
}

/** The native compiler owns canonical project membership, including inferred projects. */
export function sourcePolicies(root: string, files: readonly string[]): readonly SourcePolicy[] {
	using api = new API({ cwd: root });
	using snapshot = api.createSnapshot({
		openProjects: [resolve(root, "tsconfig.json")],
		openFiles: files.map((file) => resolve(root, file)),
	});
	return files.map((file) => oneSource(root, file, snapshot));
}
