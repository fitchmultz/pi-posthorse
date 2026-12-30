import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { objectValue, readObject } from "./quality-settings.ts";

type Configuration = Readonly<Record<string, unknown>>;

const PI_SCOPE = "@earendil-works/";
const PI_CODING_AGENT = "@earendil-works/pi-coding-agent";
const REQUIRED_PI_PACKAGES: readonly string[] = [
	"@earendil-works/pi-ai",
	PI_CODING_AGENT,
	"@earendil-works/pi-tui",
];
const EXPECTED_NODE_ENGINE = ">=24 <25 || >=26.13.1";
const EXACT_SEMVER = /^\d+\.\d+\.\d+$/u;

function field(value: unknown, ...keys: readonly string[]): unknown {
	return keys.reduce<unknown>(
		(parent, key) => (objectValue(parent) ? parent[key] : undefined),
		value,
	);
}

function mismatch(path: string, actual: unknown, expected: string | boolean): string[] {
	return actual === expected
		? []
		: [
				`${path}: expected ${JSON.stringify(expected)}, got ${actual === undefined ? "missing" : JSON.stringify(actual)}`,
			];
}

function isHostProvidedPackage(name: string): boolean {
	return name.startsWith(PI_SCOPE) || name === "typebox";
}

function forbiddenHostDepsProblems(manifest: Configuration, file: string): string[] {
	const problems: string[] = [];
	for (const section of ["dependencies", "optionalDependencies"] as const) {
		const deps = field(manifest, section);
		if (!objectValue(deps)) {
			continue;
		}
		for (const name of Object.keys(deps).toSorted()) {
			if (isHostProvidedPackage(name)) {
				problems.push(
					`${file}:${section}.${name}: host-provided package must not be declared in ${section}`,
				);
			}
		}
	}
	for (const section of ["bundledDependencies", "bundleDependencies"] as const) {
		const bundled = field(manifest, section);
		if (!Array.isArray(bundled)) {
			continue;
		}
		for (const entry of bundled) {
			if (typeof entry === "string" && isHostProvidedPackage(entry)) {
				problems.push(
					`${file}:${section}: host-provided package ${JSON.stringify(entry)} must not be bundled`,
				);
			}
		}
	}
	return problems;
}

function piPackageNames(section: unknown): readonly string[] {
	const declared = objectValue(section)
		? Object.keys(section).filter((name) => name.startsWith(PI_SCOPE))
		: [];
	return [...new Set([...REQUIRED_PI_PACKAGES, ...declared])].toSorted();
}

function piPeerProblems(manifest: Configuration): string[] {
	const peers = field(manifest, "peerDependencies");
	const peerMeta = field(manifest, "peerDependenciesMeta");
	const problems: string[] = [];
	for (const name of piPackageNames(peers)) {
		problems.push(
			...mismatch(
				`package.json:peerDependencies.${name} (Pi peers must use wildcard "*")`,
				field(peers, name),
				"*",
			),
			...mismatch(
				`package.json:peerDependenciesMeta.${name}.optional (Pi peers must be optional)`,
				field(peerMeta, name, "optional"),
				true,
			),
		);
	}
	return problems;
}

function typeboxProblems(root: string, manifest: Configuration): string[] {
	const peers = field(manifest, "peerDependencies");
	const peerMeta = field(manifest, "peerDependenciesMeta");
	const devDeps = field(manifest, "devDependencies");
	const peerTypebox = field(peers, "typebox");
	const devTypebox = field(devDeps, "typebox");
	const metaTypebox = field(peerMeta, "typebox");
	const problems: string[] = [];
	if (peerTypebox !== undefined || devTypebox !== undefined || metaTypebox !== undefined) {
		problems.push(
			...mismatch(
				'package.json:peerDependencies.typebox (typebox peer must use wildcard "*")',
				peerTypebox,
				"*",
			),
			...mismatch(
				"package.json:peerDependenciesMeta.typebox.optional (typebox peer must be optional)",
				field(peerMeta, "typebox", "optional"),
				true,
			),
		);
	}
	if (devTypebox !== undefined) {
		const lockPath = resolve(root, "package-lock.json");
		if (!existsSync(lockPath)) {
			problems.push(
				"package-lock.json: required to verify package.json:devDependencies.typebox alignment",
			);
			return problems;
		}
		const lock = readObject(lockPath);
		const lockedTypebox = field(
			lock,
			"packages",
			`node_modules/${PI_CODING_AGENT}`,
			"dependencies",
			"typebox",
		);
		if (typeof lockedTypebox !== "string") {
			problems.push(
				`package-lock.json: expected packages["node_modules/${PI_CODING_AGENT}"].dependencies.typebox`,
			);
		} else {
			problems.push(
				...mismatch(
					`package.json:devDependencies.typebox (match ${PI_CODING_AGENT}'s locked typebox)`,
					devTypebox,
					lockedTypebox,
				),
			);
		}
	}
	return problems;
}

function esbuildPinProblems(root: string, manifest: Configuration): string[] {
	const esbuild = field(manifest, "devDependencies", "esbuild");
	if (typeof esbuild !== "string" || !EXACT_SEMVER.test(esbuild)) {
		return ["package.json:devDependencies.esbuild must declare an exact x.y.z version pin"];
	}
	const lockPath = resolve(root, "package-lock.json");
	if (!existsSync(lockPath)) {
		return [];
	}
	const lock = readObject(lockPath);
	const lockedEsbuild = field(lock, "packages", "node_modules/esbuild", "version");
	if (lockedEsbuild === undefined) {
		return [];
	}
	if (typeof lockedEsbuild !== "string") {
		return ['package-lock.json: expected string packages["node_modules/esbuild"].version'];
	}
	return mismatch(
		"package.json:devDependencies.esbuild (match locked esbuild version)",
		esbuild,
		lockedEsbuild,
	);
}

function piDevCohortProblems(manifest: Configuration, version: string): string[] {
	const devDeps = field(manifest, "devDependencies");
	const problems: string[] = [];
	for (const name of piPackageNames(devDeps)) {
		// Elanor's UI packages ship independently of the Pi release train.
		if (name === PI_CODING_AGENT || name.startsWith("@earendil-works/elanor-")) {
			continue;
		}
		problems.push(
			...mismatch(
				`package.json:devDependencies.${name} (use ${PI_CODING_AGENT}'s support-floor baseline)`,
				field(devDeps, name),
				version,
			),
		);
	}
	return problems;
}

function pluginPiNames(manifest: Configuration): readonly string[] {
	const peers = field(manifest, "peerDependencies");
	const devDeps = field(manifest, "devDependencies");
	const names = new Set<string>();
	for (const section of [peers, devDeps]) {
		if (!objectValue(section)) {
			continue;
		}
		for (const name of Object.keys(section)) {
			if (name.startsWith(PI_SCOPE) && !name.startsWith("@earendil-works/elanor-")) {
				names.add(name);
			}
		}
	}
	return [...names].toSorted();
}

function pluginTypeboxProblems(
	pluginFile: string,
	pluginManifest: Configuration,
	rootManifest: Configuration,
): string[] {
	const peerTypebox = field(pluginManifest, "peerDependencies", "typebox");
	const devTypebox = field(pluginManifest, "devDependencies", "typebox");
	if (peerTypebox === undefined && devTypebox === undefined) {
		return [];
	}
	const problems = mismatch(
		`${pluginFile}:peerDependencies.typebox (typebox peer must use wildcard "*")`,
		peerTypebox,
		"*",
	);
	const rootDevTypebox = field(rootManifest, "devDependencies", "typebox");
	if (devTypebox !== undefined) {
		if (typeof rootDevTypebox === "string") {
			problems.push(
				...mismatch(
					`${pluginFile}:devDependencies.typebox (match root package.json typebox)`,
					devTypebox,
					rootDevTypebox,
				),
			);
		} else {
			problems.push(
				`${pluginFile}:devDependencies.typebox must not declare typebox when root package.json does not`,
			);
		}
	}
	return problems;
}

function chordPluginProblems(
	root: string,
	manifest: Configuration,
	baseline: string | undefined,
): string[] {
	const plugins = field(manifest, "chord", "plugins");
	if (!Array.isArray(plugins)) {
		return [];
	}
	const problems: string[] = [];
	for (const plugin of plugins) {
		if (typeof plugin !== "string" || plugin.length === 0) {
			continue;
		}
		const pluginFile = `${plugin}/package.json`;
		const pluginPath = resolve(root, pluginFile);
		if (!existsSync(pluginPath)) {
			continue;
		}
		const pluginManifest = readObject(pluginPath);
		const metaFile = `${plugin}/plugin.json`;
		const metaPath = resolve(root, metaFile);
		if (!existsSync(metaPath)) {
			problems.push(`${metaFile}: missing sibling plugin manifest`);
		}
		if (typeof manifest.version === "string") {
			problems.push(
				...mismatch(
					`${pluginFile}:version (match root package.json version)`,
					pluginManifest.version,
					manifest.version,
				),
			);
			if (existsSync(metaPath)) {
				problems.push(
					...mismatch(
						`${metaFile}:version (match root package.json version)`,
						readObject(metaPath).version,
						manifest.version,
					),
				);
			}
		}
		problems.push(
			...forbiddenHostDepsProblems(pluginManifest, pluginFile),
			...pluginTypeboxProblems(pluginFile, pluginManifest, manifest),
		);
		const peers = field(pluginManifest, "peerDependencies");
		const devDeps = field(pluginManifest, "devDependencies");
		for (const name of pluginPiNames(pluginManifest)) {
			problems.push(
				...mismatch(
					`${pluginFile}:peerDependencies.${name} (Pi peers must use wildcard "*")`,
					field(peers, name),
					"*",
				),
			);
			if (baseline !== undefined) {
				problems.push(
					...mismatch(
						`${pluginFile}:devDependencies.${name} (use ${PI_CODING_AGENT}'s support-floor baseline)`,
						field(devDeps, name),
						baseline,
					),
				);
			}
		}
	}
	return problems;
}

interface ShellScanState {
	quote: "'" | '"' | undefined;
	escaped: boolean;
	inComment: boolean;
	atWordStart: boolean;
}

function advanceQuotedChar(state: ShellScanState, ch: string): boolean {
	if (state.quote === '"' && state.escaped) {
		state.escaped = false;
	} else if (state.quote === '"' && ch === "\\") {
		state.escaped = true;
	} else if (ch === state.quote) {
		state.quote = undefined;
	}
	state.atWordStart = false;
	return true;
}

function advanceShellChar(state: ShellScanState, ch: string): boolean {
	if (state.inComment) {
		if (ch === "\n") {
			state.inComment = false;
			state.atWordStart = true;
			return true;
		}
		return false;
	}
	if (state.quote !== undefined) {
		return advanceQuotedChar(state, ch);
	}
	if (state.escaped) {
		state.escaped = false;
		state.atWordStart = false;
		return true;
	}
	if (ch === "#" && state.atWordStart) {
		state.inComment = true;
		return false;
	}
	if (ch === "\\") {
		state.escaped = true;
		state.atWordStart = false;
		return true;
	}
	if (ch === "'" || ch === '"') {
		state.quote = ch;
		state.atWordStart = false;
		return true;
	}
	state.atWordStart = ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
	return true;
}

export function stripShellComments(script: string): string {
	const state: ShellScanState = {
		quote: undefined,
		escaped: false,
		inComment: false,
		atWordStart: true,
	};
	let output = "";
	for (const ch of script) {
		if (advanceShellChar(state, ch)) {
			output += ch;
		}
	}
	return output;
}

export function floorProblems(root: string, manifest: Configuration): string[] {
	const problems = [
		...mismatch(
			"package.json:engines.node (preserve permissive Node 24 range and >=26.13.1 floor)",
			field(manifest, "engines", "node"),
			EXPECTED_NODE_ENGINE,
		),
		...esbuildPinProblems(root, manifest),
		...forbiddenHostDepsProblems(manifest, "package.json"),
		...piPeerProblems(manifest),
		...typeboxProblems(root, manifest),
	];
	const baseline = field(manifest, "devDependencies", PI_CODING_AGENT);
	if (typeof baseline !== "string" || !EXACT_SEMVER.test(baseline)) {
		return [
			...problems,
			`package.json:devDependencies.${PI_CODING_AGENT} must declare the exact x.y.z Pi support-floor baseline`,
			...chordPluginProblems(root, manifest, undefined),
		];
	}
	return [
		...problems,
		...piDevCohortProblems(manifest, baseline),
		...chordPluginProblems(root, manifest, baseline),
	];
}
