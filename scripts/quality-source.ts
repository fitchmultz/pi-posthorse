import {
	API,
	ModuleKind,
	ModuleResolutionKind,
	type Project,
	type Snapshot,
	type CompilerOptions,
} from "typescript/sync";
import type { SourceFile } from "typescript/ast";
import { dirname, relative, resolve } from "node:path";

export interface SourcePolicy {
	readonly file: string;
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
	"noPropertyAccessFromIndexSignature",
	"exactOptionalPropertyTypes",
	"noUncheckedSideEffectImports",
	"forceConsistentCasingInFileNames",
	"allowJs",
	"checkJs",
	"verbatimModuleSyntax",
	"erasableSyntaxOnly",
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
	const effectiveModuleResolution =
		options.moduleResolution ??
		(options.module === ModuleKind.NodeNext ? ModuleResolutionKind.NodeNext : undefined);
	if (options.module !== ModuleKind.NodeNext) {
		problems.push("module must be NodeNext");
	}
	if (effectiveModuleResolution !== ModuleResolutionKind.NodeNext) {
		problems.push("moduleResolution must be NodeNext");
	}
	for (const name of [
		"allowUnusedLabels",
		"allowUnreachableCode",
		"isolatedDeclarations",
	] as const) {
		if (options[name] !== false) {
			problems.push(`${name} must be false`);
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
	const imports = [
		...new Set([
			...source.imports.flatMap(
				(node) =>
					project.checker
						.getSymbolAtLocation(node)
						?.declarations.flatMap((declaration) => {
							// Handles use canonical paths; source filenames retain filesystem spelling.
							const imported = declaration.resolve()?.getSourceFile();
							return imported === undefined
								? []
								: [relative(root, imported.fileName).replaceAll("\\", "/")];
						}) ?? [],
			),
			...source.referencedFiles.map((reference) =>
				relative(root, resolve(dirname(absolute), reference.fileName)).replaceAll(
					"\\",
					"/",
				),
			),
		]),
	];
	return {
		file,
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
