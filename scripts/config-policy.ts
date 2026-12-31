import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { readObject } from "./quality-settings.ts";
import { isRecord } from "../src/core-contracts.ts";

type Configuration = Readonly<Record<string, unknown>>;
const CI = ".github/workflows/ci.yml";
const RELEASE = ".github/workflows/npm-release.yml";
const VERSION = ".github/workflows/npm-version.yml";
const QUALIFICATION = ".github/workflows/release-qualification.yml";
const SHARED_REPO = "fitchmultz/.github";
const SHARED_WORKFLOWS = `${SHARED_REPO}/.github/workflows/`;
const PI_SCOPE = "@earendil-works/";
const PI_CODING_AGENT = "@earendil-works/pi-coding-agent";
const REQUIRED_PI_PACKAGES: readonly string[] = [
	"@earendil-works/pi-ai",
	PI_CODING_AGENT,
	"@earendil-works/pi-tui",
];
const ACTION_SHA_REF = /^[^@\s]+@([a-f0-9]{40})$/u;
const CONTROLS_GUARD = "steps.controls-scope.outputs.controls-required == 'true'";

interface SharedWorkflowCall {
	readonly path: string;
	readonly sha: string;
}

function field(value: unknown, ...keys: readonly string[]): unknown {
	return keys.reduce<unknown>(
		(parent, key) => (isRecord(parent) ? parent[key] : undefined),
		value,
	);
}
function workflow(root: string, file: string): Configuration {
	const document = parseDocument(readFileSync(resolve(root, file), "utf8"));
	if (document.errors.length > 0) {
		throw new Error(`${file}: ${document.errors.map((error) => error.message).join("; ")}`);
	}
	const value: unknown = document.toJS();
	if (!isRecord(value)) {
		throw new Error(`${file}: expected a workflow mapping`);
	}
	return value;
}
function mismatch(path: string, actual: unknown, expected: string | boolean): string[] {
	return actual === expected
		? []
		: [
				`${path}: expected ${JSON.stringify(expected)}, got ${actual === undefined ? "missing" : JSON.stringify(actual)}`,
			];
}
function jobEntries(config: Configuration): readonly [string, unknown][] {
	const jobs = field(config, "jobs");
	return isRecord(jobs) ? Object.entries(jobs) : [];
}
function stepEntries(job: unknown): readonly [number, unknown][] {
	const steps = field(job, "steps");
	return Array.isArray(steps) ? [...steps.entries()] : [];
}
// GitHub repository identities are case-insensitive. Paths and refs are not.
function sharedReference(value: unknown): string | undefined {
	if (
		typeof value !== "string" ||
		value.slice(0, SHARED_REPO.length).toLowerCase() !== SHARED_REPO
	) {
		return;
	}
	const suffix = value.slice(SHARED_REPO.length);
	if (suffix === "" || suffix.startsWith("/") || suffix.startsWith("@")) {
		return SHARED_REPO + suffix;
	}
	return;
}
function sharedJobProblems(file: string, name: string, job: unknown, uses: string): string[] {
	const path = `${file}:jobs.${name}`;
	const [workflowName] = uses.split("@", 1);
	const problems: string[] = [];
	const resolvesHosts = workflowName === `${SHARED_WORKFLOWS}resolve-hosts.yml`;
	if (
		resolvesHosts ||
		workflowName === `${SHARED_WORKFLOWS}npm-release-coverage.yml` ||
		workflowName === `${SHARED_WORKFLOWS}npm-release-prepare.yml` ||
		workflowName === `${SHARED_WORKFLOWS}npm-release-qualified.yml`
	) {
		problems.push(
			...mismatch(
				`${path}.with.automation-ref`,
				field(job, "with", "automation-ref"),
				resolvesHosts
					? "${{ inputs.automation-ref }}"
					: "${{ needs.plan.outputs.automation-ref }}",
			),
		);
	} else if (field(job, "with", "automation-ref") !== undefined) {
		problems.push(
			`${path}.with.automation-ref: remove hardcoded automation-ref; shared workflows resolve their own SHA`,
		);
	}
	return problems;
}
function sharedJobs(config: Configuration, file: string, requireShared = true): string[] {
	const jobs = field(config, "jobs");
	if (!isRecord(jobs)) {
		return requireShared
			? [`${file}: expected jobs using ${SHARED_WORKFLOWS} pinned to a 40-hex commit SHA`]
			: [];
	}
	let shared = 0;
	const problems: string[] = [];
	for (const [name, job] of Object.entries(jobs)) {
		const uses = sharedReference(field(job, "uses"));
		if (uses === undefined || !uses.startsWith(SHARED_WORKFLOWS)) {
			continue;
		}
		shared++;
		problems.push(...sharedJobProblems(file, name, job, uses));
	}
	if (requireShared && shared === 0) {
		problems.push(
			`${file}: no shared automation workflow found; use ${SHARED_WORKFLOWS} pinned to a 40-hex commit SHA`,
		);
	}
	return problems;
}
function sharedWorkflowAlignmentProblems(pinnedCalls: readonly SharedWorkflowCall[]): string[] {
	const locationsBySha = Map.groupBy(pinnedCalls, (call) => call.sha);
	if (locationsBySha.size <= 1) {
		return [];
	}
	const summary = [...locationsBySha.entries()]
		.map(([sha, locations]) => `${sha} (${locations.map((call) => call.path).join(", ")})`)
		.join("; ");
	return [
		`shared automation refs must pin one identical 40-hex commit SHA across workflows; found ${locationsBySha.size}: ${summary}`,
	];
}
function checkActionUses(path: string, uses: unknown, shared: SharedWorkflowCall[]): string[] {
	if (typeof uses !== "string" || uses.startsWith("./")) {
		return [];
	}
	const sha = ACTION_SHA_REF.exec(uses)?.[1];
	const firstParty = sharedReference(uses) !== undefined;
	if (sha === undefined) {
		const kind = firstParty ? "shared automation" : "third-party action";
		return [
			`${path}.uses: ${kind} must be pinned to a full lowercase 40-hex commit SHA, got ${JSON.stringify(uses)}`,
		];
	}
	if (firstParty) {
		shared.push({ path, sha });
	}
	return [];
}

function pinnedActions(
	config: Configuration,
	file: string,
	pinnedCalls: SharedWorkflowCall[],
): string[] {
	const problems: string[] = [];
	for (const [name, job] of jobEntries(config)) {
		problems.push(...checkActionUses(`${file}:jobs.${name}`, field(job, "uses"), pinnedCalls));
		for (const [index, step] of stepEntries(job)) {
			const stepPath = `${file}:jobs.${name}.steps[${index}]`;
			const uses = field(step, "uses");
			problems.push(...checkActionUses(stepPath, uses, pinnedCalls));
		}
	}
	return problems;
}
function hardcodedAutomationRefProblems(
	config: Configuration,
	file: string,
	guidance: string,
): string[] {
	const problems: string[] = [];
	if (field(config, "env", "PI_AUTOMATION_REF") !== undefined) {
		problems.push(
			`${file}:env.PI_AUTOMATION_REF: remove hardcoded PI_AUTOMATION_REF; ${guidance}`,
		);
	}
	for (const [name, job] of jobEntries(config)) {
		if (field(job, "env", "PI_AUTOMATION_REF") !== undefined) {
			problems.push(
				`${file}:jobs.${name}.env.PI_AUTOMATION_REF: remove hardcoded PI_AUTOMATION_REF; ${guidance}`,
			);
		}
		for (const [index, step] of stepEntries(job)) {
			if (field(step, "env", "PI_AUTOMATION_REF") !== undefined) {
				problems.push(
					`${file}:jobs.${name}.steps[${index}].env.PI_AUTOMATION_REF: remove hardcoded PI_AUTOMATION_REF; ${guidance}`,
				);
			}
		}
	}
	return problems;
}
function automationCheckout(config: Configuration, file: string, expectedRef: string): string[] {
	const problems = hardcodedAutomationRefProblems(config, file, `use ${expectedRef}`);
	let checkouts = 0;
	for (const [name, job] of jobEntries(config)) {
		for (const [index, step] of stepEntries(job)) {
			if (sharedReference(field(step, "with", "repository")) === SHARED_REPO) {
				checkouts++;
				problems.push(
					...mismatch(
						`${file}:jobs.${name}.steps[${index}].with.ref (use ${expectedRef})`,
						field(step, "with", "ref"),
						expectedRef,
					),
				);
			}
		}
	}
	return checkouts === 0
		? [...problems, `${file}: shared automation checkout must use ${expectedRef}`]
		: problems;
}
function stepRunsCommand(step: unknown, command: string): boolean {
	const run = field(step, "run");
	return typeof run === "string" && run.split(/\r?\n/u).some((line) => line.trim() === command);
}
function releaseQualificationProblems(config: Configuration): string[] {
	const problems = hardcodedAutomationRefProblems(
		config,
		QUALIFICATION,
		"shared workflows resolve their own SHA",
	);
	const qualityJob = field(config, "jobs", "quality");
	if (!isRecord(qualityJob)) {
		problems.push(`${QUALIFICATION}: expected jobs.quality`);
		return problems;
	}
	if (field(qualityJob, "if") !== undefined) {
		problems.push(`${QUALIFICATION}:jobs.quality must run unconditionally without an if guard`);
	}
	problems.push(
		...mismatch(
			`${QUALIFICATION}:jobs.quality.runs-on`,
			field(qualityJob, "runs-on"),
			"ubuntu-26.04",
		),
	);
	const qualitySteps = stepEntries(qualityJob).map(([, step]) => step);
	for (const command of ["npm run check:audit", "npm run check:assets", "npm run check:static"]) {
		const matchingSteps = qualitySteps.filter((step) => stepRunsCommand(step, command));
		if (matchingSteps.length === 0) {
			problems.push(`${QUALIFICATION}: must retain a step running ${command}`);
		} else if (!matchingSteps.some((step) => field(step, "if") === undefined)) {
			problems.push(
				`${QUALIFICATION}: ${command} must run unconditionally without an if guard`,
			);
		}
	}
	const controlSteps = qualitySteps.filter((step) =>
		stepRunsCommand(step, "bash scripts/release-quality-controls.sh"),
	);
	if (controlSteps.length === 0) {
		problems.push(
			`${QUALIFICATION}: must retain a guarded bash scripts/release-quality-controls.sh step`,
		);
	} else if (!controlSteps.some((step) => field(step, "if") === CONTROLS_GUARD)) {
		problems.push(
			`${QUALIFICATION}: bash scripts/release-quality-controls.sh must be guarded by ${CONTROLS_GUARD}`,
		);
	}
	return problems;
}
function versionWorkflowProblems(config: Configuration): string[] {
	return [
		...mismatch(`${VERSION}:concurrency.queue`, field(config, "concurrency", "queue"), "max"),
		...mismatch(
			`${VERSION}:concurrency.cancel-in-progress`,
			field(config, "concurrency", "cancel-in-progress"),
			false,
		),
		...hardcodedAutomationRefProblems(
			config,
			VERSION,
			"shared workflows resolve their own SHA",
		),
	];
}
function releaseCiCallerProblems(config: Configuration): string[] {
	const callers = jobEntries(config).filter(
		([, job]) => field(job, "uses") === "./.github/workflows/ci.yml",
	);
	if (callers.length === 0) {
		return [`${RELEASE}: expected a job calling ./.github/workflows/ci.yml`];
	}
	return callers.flatMap(([name, job]) =>
		mismatch(
			`${RELEASE}:jobs.${name}.with.automation-ref`,
			field(job, "with", "automation-ref"),
			"${{ needs.plan.outputs.automation-ref }}",
		),
	);
}
function extractReceiptLanes(ci: Configuration): {
	readonly value: unknown;
	readonly duplicateProblems: readonly string[];
} {
	const receipt = field(ci, "jobs", "receipt");
	const found: { readonly path: string; readonly value: unknown }[] = [];
	for (const [index, step] of stepEntries(receipt)) {
		const stepLanes = field(step, "env", "LANES");
		if (stepLanes !== undefined) {
			found.push({ path: `jobs.receipt.steps[${index}].env.LANES`, value: stepLanes });
		}
	}
	const jobLanes = field(receipt, "env", "LANES");
	if (jobLanes !== undefined) {
		found.push({ path: "jobs.receipt.env.LANES", value: jobLanes });
	}
	const duplicateProblems =
		found.length > 1
			? [
					`${CI}:jobs.receipt must declare env.LANES in only one place; found ${found.map((entry) => entry.path).join(", ")}`,
				]
			: [];
	// Step-level env overrides job-level env in GitHub Actions, so inspect step declarations first.
	return { value: found[0]?.value, duplicateProblems };
}
function parseJsonString(
	value: unknown,
	path: string,
): { ok: true; value: unknown } | { ok: false; problem: string } {
	if (typeof value !== "string") {
		return { ok: false, problem: `${path}: expected JSON string` };
	}
	try {
		return { ok: true, value: JSON.parse(value) };
	} catch {
		return { ok: false, problem: `${path}: invalid JSON` };
	}
}
function lanesAgreementProblems(ci: Configuration, release: Configuration): string[] {
	const receiptLanes = extractReceiptLanes(ci);
	const ciLanes = parseJsonString(receiptLanes.value, `${CI}:jobs.receipt env.LANES`);
	const releaseLanes = parseJsonString(
		field(release, "jobs", "coverage", "with", "required-lanes"),
		`${RELEASE}:jobs.coverage.with.required-lanes`,
	);
	const problems: string[] = [...receiptLanes.duplicateProblems];
	if (!ciLanes.ok) {
		problems.push(ciLanes.problem);
	}
	if (!releaseLanes.ok) {
		problems.push(releaseLanes.problem);
	}
	if (ciLanes.ok && releaseLanes.ok && !isDeepStrictEqual(ciLanes.value, releaseLanes.value)) {
		problems.push(
			`${CI}:jobs.receipt env.LANES must match ${RELEASE}:jobs.coverage.with.required-lanes`,
		);
	}
	return problems;
}
function runsUncommentedPattern(run: unknown, pattern: RegExp): boolean {
	if (typeof run !== "string") {
		return false;
	}
	return run.split(/\r?\n/u).some((line) => {
		const active = line.replace(/#.*$/u, "").trim();
		return active.length > 0 && pattern.test(active);
	});
}
function ciQualifyProblems(ci: Configuration): string[] {
	const problems: string[] = [];
	const qualify = field(ci, "jobs", "qualify");
	problems.push(
		...mismatch(`${CI}:jobs.qualify.runs-on`, field(qualify, "runs-on"), "ubuntu-26.04"),
	);
	const hosts = field(qualify, "strategy", "matrix", "host");
	if (!Array.isArray(hosts) || !hosts.includes("official") || !hosts.includes("fork")) {
		problems.push(`${CI}:jobs.qualify.strategy.matrix.host must include official and fork`);
	}
	const hasFloorStep = stepEntries(qualify).some(([, step]) =>
		runsUncommentedPattern(field(step, "run"), /\bqualify floor 1\.9\.0\b/u),
	);
	if (!hasFloorStep) {
		problems.push(`${CI}:jobs.qualify must retain the qualify floor 1.9.0 step`);
	}
	return problems;
}
function isHostProvidedPackage(name: string): boolean {
	return name.startsWith(PI_SCOPE) || name === "typebox";
}
function forbiddenHostDepsProblems(manifest: Configuration, file: string): string[] {
	const problems: string[] = [];
	for (const section of ["dependencies", "optionalDependencies"] as const) {
		const deps = field(manifest, section);
		if (!isRecord(deps)) {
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
	const declared = isRecord(section)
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
	const lockPath = resolve(root, "package-lock.json");
	if (devTypebox !== undefined && existsSync(lockPath)) {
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
		if (!isRecord(section)) {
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
		if (typeof manifest["version"] === "string") {
			problems.push(
				...mismatch(
					`${pluginFile}:version (match root package.json version)`,
					pluginManifest["version"],
					manifest["version"],
				),
			);
		}
		problems.push(...forbiddenHostDepsProblems(pluginManifest, pluginFile));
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
function floorProblems(root: string, manifest: Configuration): string[] {
	const problems = [
		...forbiddenHostDepsProblems(manifest, "package.json"),
		...piPeerProblems(manifest),
		...typeboxProblems(root, manifest),
	];
	const baseline = field(manifest, "devDependencies", PI_CODING_AGENT);
	if (typeof baseline !== "string" || !/^\d+\.\d+\.\d+$/u.test(baseline)) {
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
/** Validate pinned shared reusable-workflow refs, dynamic automation checkouts, and Pi support floors. */
export function checkConfiguration(root: string): readonly string[] {
	const ci = workflow(root, CI);
	const release = workflow(root, RELEASE);
	const version = workflow(root, VERSION);
	const qualification = workflow(root, QUALIFICATION);
	const pinnedSharedCalls: SharedWorkflowCall[] = [];
	return [
		...sharedJobs(ci, CI),
		...sharedJobs(release, RELEASE),
		...sharedJobs(version, VERSION),
		...sharedJobs(qualification, QUALIFICATION, false),
		...pinnedActions(ci, CI, pinnedSharedCalls),
		...pinnedActions(release, RELEASE, pinnedSharedCalls),
		...pinnedActions(version, VERSION, pinnedSharedCalls),
		...pinnedActions(qualification, QUALIFICATION, pinnedSharedCalls),
		...sharedWorkflowAlignmentProblems(pinnedSharedCalls),
		...automationCheckout(ci, CI, "${{ needs.resolve.outputs.automation-ref }}"),
		...automationCheckout(release, RELEASE, "${{ needs.plan.outputs.automation-ref }}"),
		...releaseQualificationProblems(qualification),
		...versionWorkflowProblems(version),
		...releaseCiCallerProblems(release),
		...lanesAgreementProblems(ci, release),
		...ciQualifyProblems(ci),
		...floorProblems(root, readObject(resolve(root, "package.json"))),
	];
}

if (import.meta.main) {
	const problems = checkConfiguration(resolve(process.argv[2] ?? "."));
	if (problems.length > 0) {
		console.error(problems.join("\n"));
		process.exitCode = 1;
	} else {
		console.log(
			"Configuration policy: shared automation refs, Pi wildcard peers, and support floors agree.",
		);
	}
}
