import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { listWorkflowFiles } from "./check-workflows.ts";
import { isMainModule } from "./main-module.mjs";
import { objectValue, readObject } from "./quality-settings.ts";

type Configuration = Readonly<Record<string, unknown>>;
const CI = ".github/workflows/ci.yml";
const RELEASE = ".github/workflows/npm-release.yml";
const VERSION = ".github/workflows/npm-version.yml";
const QUALIFICATION = ".github/workflows/release-qualification.yml";
const CORE_SHARED_WORKFLOWS = new Set([CI, RELEASE, VERSION]);
const SHARED_WORKFLOWS = "fitchmultz/.github/.github/workflows/";
const SHARED_REPO = "fitchmultz/.github";
const PI_SCOPE = "@earendil-works/";
const PI_CODING_AGENT = "@earendil-works/pi-coding-agent";
const REQUIRED_PI_PACKAGES: readonly string[] = [
	"@earendil-works/pi-ai",
	PI_CODING_AGENT,
	"@earendil-works/pi-tui",
];
const EXPECTED_NODE_ENGINE = ">=24 <25 || >=26.13.1";
const ACTION_SHA_REF = /@[a-f0-9]{40}$/u;
const EXACT_SEMVER = /^\d+\.\d+\.\d+$/u;
const CONTROLS_GUARD = "steps.controls-scope.outputs.controls-required == 'true'";
const FLOOR_COMMAND = /^qualify\s+floor\s+1\.9\.0(?:\s|&|;|\||$)/u;
const SCOPE_COMMAND = /^node\s+scripts\/release-quality-scope\.ts(?:\s|$)/u;

const REQUIRED_QUALIFICATION_LANES = [
	{ os: "ubuntu-26.04", host: "static", node: "26" },
	{ os: "macos-latest", host: "locked", node: "26" },
	{ os: "ubuntu-26.04", host: "official", node: "26" },
	{ os: "ubuntu-26.04", host: "floor", node: "26" },
	{ os: "ubuntu-26.04", host: "fork", node: "26" },
] as const;

const EXPECTED_RELEASE_CI_INPUTS = {
	"automation-ref": "${{ needs.plan.outputs.automation-ref }}",
	"source-ref": "${{ needs.plan.outputs.source }}",
	"release-source": "${{ needs.plan.outputs.release-source }}",
	"candidate-artifact": "npm-candidate-${{ needs.plan.outputs.source }}",
	"fork-artifact": "npm-fork-host-${{ needs.plan.outputs.source }}",
	"official-version": "${{ needs.plan.outputs.official-version }}",
	"fork-ref": "${{ needs.plan.outputs.fork-ref }}",
} as const;

const EXPECTED_QUALIFY_BIND_ENV = {
	SOURCE_REF: "${{ needs.plan.outputs.source }}",
	RELEASE_SOURCE: "${{ needs.plan.outputs.release-source }}",
	OFFICIAL_VERSION: "${{ needs.plan.outputs.official-version }}",
	FORK_REF: "${{ needs.plan.outputs.fork-ref }}",
} as const;

function field(value: unknown, ...keys: readonly string[]): unknown {
	return keys.reduce<unknown>(
		(parent, key) => (objectValue(parent) ? parent[key] : undefined),
		value,
	);
}
function workflow(root: string, file: string): Configuration {
	const document = parseDocument(readFileSync(resolve(root, file), "utf8"));
	if (document.errors.length > 0) {
		throw new Error(`${file}: ${document.errors.map((error) => error.message).join("; ")}`);
	}
	const value: unknown = document.toJS();
	if (!objectValue(value)) {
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
function continueOnErrorProblems(target: unknown, path: string): string[] {
	const value = field(target, "continue-on-error");
	return value === undefined || value === false
		? []
		: [`${path}.continue-on-error must not be enabled`];
}
function timeoutProblems(job: unknown, path: string): string[] {
	const value = field(job, "timeout-minutes");
	return typeof value === "number" && value > 0
		? []
		: [`${path}.timeout-minutes must be a positive number`];
}
function jobEntries(config: Configuration): readonly [string, unknown][] {
	const jobs = field(config, "jobs");
	return objectValue(jobs) ? Object.entries(jobs) : [];
}
function stepEntries(job: unknown): readonly [number, unknown][] {
	const steps = field(job, "steps");
	return Array.isArray(steps) ? [...steps.entries()] : [];
}
function isSharedWorkflowUses(uses: string): boolean {
	return uses.toLowerCase().startsWith(SHARED_WORKFLOWS);
}
function sharedJobProblems(file: string, name: string, job: unknown, uses: string): string[] {
	const path = `${file}:jobs.${name}`;
	const at = uses.indexOf("@");
	const workflowName = (at === -1 ? uses : uses.slice(0, at)).toLowerCase();
	const problems = mismatch(`${path}.uses (track @main)`, uses, `${workflowName}@main`);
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
	if (!objectValue(jobs)) {
		return requireShared ? [`${file}: expected jobs using ${SHARED_WORKFLOWS} at @main`] : [];
	}
	let shared = 0;
	const problems: string[] = [];
	for (const [name, job] of Object.entries(jobs)) {
		const uses = field(job, "uses");
		if (typeof uses !== "string" || !isSharedWorkflowUses(uses)) {
			continue;
		}
		shared++;
		problems.push(...sharedJobProblems(file, name, job, uses));
	}
	if (requireShared && shared === 0) {
		problems.push(
			`${file}: no shared automation workflow found; use ${SHARED_WORKFLOWS} at @main`,
		);
	}
	return problems;
}
function checkActionUses(path: string, uses: unknown, allowSharedWorkflow: boolean): string[] {
	if (
		typeof uses !== "string" ||
		uses.startsWith("./") ||
		(allowSharedWorkflow && isSharedWorkflowUses(uses)) ||
		ACTION_SHA_REF.test(uses)
	) {
		return [];
	}
	return [
		`${path}.uses: third-party action must be pinned to a full 40-hex commit SHA, got ${JSON.stringify(uses)}`,
	];
}
function pinnedActions(config: Configuration, file: string): string[] {
	const problems: string[] = [];
	for (const [name, job] of jobEntries(config)) {
		problems.push(...checkActionUses(`${file}:jobs.${name}`, field(job, "uses"), true));
		for (const [index, step] of stepEntries(job)) {
			problems.push(
				...checkActionUses(
					`${file}:jobs.${name}.steps[${index}]`,
					field(step, "uses"),
					false,
				),
			);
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
			const repo = field(step, "with", "repository");
			if (typeof repo === "string" && repo.toLowerCase() === SHARED_REPO) {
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
function runsUncommentedPattern(run: unknown, pattern: RegExp): boolean {
	if (typeof run !== "string") {
		return false;
	}
	return run.split(/\r?\n/u).some((line) => {
		const active = line.replace(/#.*$/u, "").trim();
		return active.length > 0 && pattern.test(active);
	});
}
function stepAllowsContinueOnError(step: unknown): boolean {
	const value = field(step, "continue-on-error");
	return value !== undefined && value !== false;
}
function controlsScopeStepProblems(qualitySteps: readonly unknown[]): string[] {
	const scopeSteps = qualitySteps.filter(
		(step) =>
			field(step, "id") === "controls-scope" &&
			runsUncommentedPattern(field(step, "run"), SCOPE_COMMAND),
	);
	if (scopeSteps.length === 0) {
		return [
			`${QUALIFICATION}: must retain a controls-scope step running node scripts/release-quality-scope.ts`,
		];
	}
	const problems: string[] = [];
	if (!scopeSteps.some((step) => field(step, "if") === undefined)) {
		problems.push(
			`${QUALIFICATION}: controls-scope must run unconditionally without an if guard`,
		);
	}
	if (scopeSteps.some(stepAllowsContinueOnError)) {
		problems.push(`${QUALIFICATION}: controls-scope must not set continue-on-error`);
	}
	return problems;
}
function releaseQualificationProblems(config: Configuration): string[] {
	const problems = hardcodedAutomationRefProblems(
		config,
		QUALIFICATION,
		"shared workflows resolve their own SHA",
	);
	const qualityJob = field(config, "jobs", "quality");
	if (!objectValue(qualityJob)) {
		problems.push(`${QUALIFICATION}: expected jobs.quality`);
		return problems;
	}
	if (field(qualityJob, "if") !== undefined) {
		problems.push(`${QUALIFICATION}:jobs.quality must run unconditionally without an if guard`);
	}
	problems.push(
		...continueOnErrorProblems(qualityJob, `${QUALIFICATION}:jobs.quality`),
		...timeoutProblems(qualityJob, `${QUALIFICATION}:jobs.quality`),
	);
	const qualitySteps = stepEntries(qualityJob).map(([, step]) => step);
	problems.push(...controlsScopeStepProblems(qualitySteps));
	for (const command of ["npm run check:assets", "npm run check:static"] as const) {
		const matchingSteps = qualitySteps.filter((step) => stepRunsCommand(step, command));
		if (matchingSteps.length === 0) {
			problems.push(`${QUALIFICATION}: must retain a step running ${command}`);
		} else {
			if (!matchingSteps.some((step) => field(step, "if") === undefined)) {
				problems.push(
					`${QUALIFICATION}: ${command} must run unconditionally without an if guard`,
				);
			}
			if (matchingSteps.some(stepAllowsContinueOnError)) {
				problems.push(`${QUALIFICATION}: ${command} must not set continue-on-error`);
			}
		}
	}
	const controlSteps = qualitySteps.filter((step) =>
		stepRunsCommand(step, "bash scripts/release-quality-controls.sh"),
	);
	if (controlSteps.length === 0) {
		problems.push(
			`${QUALIFICATION}: must retain a guarded bash scripts/release-quality-controls.sh step`,
		);
	} else {
		if (!controlSteps.some((step) => field(step, "if") === CONTROLS_GUARD)) {
			problems.push(
				`${QUALIFICATION}: bash scripts/release-quality-controls.sh must be guarded by ${CONTROLS_GUARD}`,
			);
		}
		if (controlSteps.some(stepAllowsContinueOnError)) {
			problems.push(
				`${QUALIFICATION}: bash scripts/release-quality-controls.sh must not set continue-on-error`,
			);
		}
	}
	return problems;
}
function releaseConcurrencyProblems(config: Configuration, file: string): string[] {
	const group = field(config, "concurrency", "group");
	const problems: string[] = [];
	if (typeof group !== "string" || group.trim().length === 0) {
		problems.push(`${file}:concurrency.group must be a non-empty string`);
	}
	problems.push(
		...mismatch(
			`${file}:concurrency.cancel-in-progress`,
			field(config, "concurrency", "cancel-in-progress"),
			false,
		),
	);
	return problems;
}
function versionWorkflowProblems(config: Configuration): string[] {
	return [
		...releaseConcurrencyProblems(config, VERSION),
		...mismatch(`${VERSION}:concurrency.queue`, field(config, "concurrency", "queue"), "max"),
		...continueOnErrorProblems(field(config, "jobs", "reconcile"), `${VERSION}:jobs.reconcile`),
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
	const problems: string[] = [];
	for (const [name, job] of callers) {
		problems.push(...continueOnErrorProblems(job, `${RELEASE}:jobs.${name}`));
		for (const [key, expected] of Object.entries(EXPECTED_RELEASE_CI_INPUTS)) {
			problems.push(
				...mismatch(
					`${RELEASE}:jobs.${name}.with.${key}`,
					field(job, "with", key),
					expected,
				),
			);
		}
	}
	return problems;
}
function hasDownloadArtifact(steps: readonly unknown[], name: string): boolean {
	return steps.some((step) => {
		const uses = field(step, "uses");
		return (
			typeof uses === "string" &&
			uses.startsWith("actions/download-artifact@") &&
			field(step, "with", "name") === name
		);
	});
}
function isObservationStep(step: unknown): boolean {
	const run = field(step, "run");
	if (typeof run !== "string") {
		return false;
	}
	return [
		"jq -e",
		".hosts.official.observation",
		".hosts.fork.observation",
		"new_context",
		"get_context_remaining",
		"notes",
		"history",
		"new-context",
		"rollover",
		"$RUNNER_TEMP/npm-candidate/release.json",
	].every((token) => run.includes(token));
}
function isQualifyBindStep(step: unknown): boolean {
	const run = field(step, "run");
	if (typeof run !== "string") {
		return false;
	}
	return [
		"node automation/scripts/npm-release.mjs qualify",
		'--artifact "$RUNNER_TEMP/npm-candidate"',
		'--fork "$RUNNER_TEMP/fork-package"',
		'--source-ref "$SOURCE_REF"',
		'--release-source "$RELEASE_SOURCE"',
		'--official-version "$OFFICIAL_VERSION"',
		'--fork-ref "$FORK_REF"',
		'--output "$RUNNER_TEMP/npm-release-qualification"',
	].every((token) => run.includes(token));
}
function releaseQualificationStepsProblems(steps: readonly unknown[], path: string): string[] {
	const problems: string[] = [];
	for (const artifact of [
		"npm-candidate-${{ needs.plan.outputs.source }}",
		"npm-fork-host-${{ needs.plan.outputs.source }}",
	]) {
		if (!hasDownloadArtifact(steps, artifact)) {
			problems.push(`${path} must download artifact ${artifact}`);
		}
	}
	const obsStep = steps.find(isObservationStep);
	if (obsStep === undefined) {
		problems.push(`${path} must retain the jq exact-tarball observation check step`);
	} else {
		if (field(obsStep, "if") !== undefined) {
			problems.push(`${path} jq observation step must run unconditionally`);
		}
		if (stepAllowsContinueOnError(obsStep)) {
			problems.push(`${path} jq observation step must not set continue-on-error`);
		}
	}
	const bindStep = steps.find(isQualifyBindStep);
	if (bindStep === undefined) {
		problems.push(
			`${path} must retain the node automation/scripts/npm-release.mjs qualify bind step`,
		);
	} else {
		if (field(bindStep, "if") !== undefined) {
			problems.push(`${path} qualify bind step must run unconditionally`);
		}
		if (stepAllowsContinueOnError(bindStep)) {
			problems.push(`${path} qualify bind step must not set continue-on-error`);
		}
		for (const [envKey, expected] of Object.entries(EXPECTED_QUALIFY_BIND_ENV)) {
			problems.push(
				...mismatch(
					`${path} qualify bind step env.${envKey}`,
					field(bindStep, "env", envKey),
					expected,
				),
			);
		}
	}
	const hasUpload = steps.some((step) => {
		const uses = field(step, "uses");
		return (
			typeof uses === "string" &&
			uses.startsWith("actions/upload-artifact@") &&
			field(step, "with", "name") === "npm-release-qualification"
		);
	});
	if (!hasUpload) {
		problems.push(`${path} must upload artifact npm-release-qualification`);
	}
	return problems;
}
function releaseQualificationJobProblems(config: Configuration): string[] {
	const problems = [
		...releaseConcurrencyProblems(config, RELEASE),
		...["plan", "prepare", "coverage", "publish"].flatMap((name) =>
			continueOnErrorProblems(field(config, "jobs", name), `${RELEASE}:jobs.${name}`),
		),
	];
	const job = field(config, "jobs", "qualification");
	const path = `${RELEASE}:jobs.qualification`;
	if (!objectValue(job)) {
		return [...problems, `${RELEASE}: expected jobs.qualification`];
	}
	problems.push(...continueOnErrorProblems(job, path), ...timeoutProblems(job, path));
	const needs = field(job, "needs");
	const needsList = Array.isArray(needs) ? needs : [];
	for (const req of ["plan", "prepare", "coverage", "checks"]) {
		if (!needsList.includes(req)) {
			problems.push(`${path}.needs must include ${req}`);
		}
	}
	const condition = field(job, "if");
	if (
		typeof condition !== "string" ||
		!condition.includes("needs.plan.outputs.release == 'true'")
	) {
		problems.push(`${path}.if must gate on needs.plan.outputs.release == 'true'`);
	}
	const steps = stepEntries(job).map(([, step]) => step);
	problems.push(...releaseQualificationStepsProblems(steps, path));
	return problems;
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
	const workflowLanes = field(ci, "env", "LANES");
	if (workflowLanes !== undefined) {
		found.push({ path: "env.LANES", value: workflowLanes });
	}
	const duplicateProblems =
		found.length > 1
			? [
					`${CI}:jobs.receipt must declare env.LANES in only one place; found ${found.map((entry) => entry.path).join(", ")}`,
				]
			: [];
	// Step-level env overrides job-level and workflow-level env in GitHub Actions.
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
	if (ciLanes.ok && !isDeepStrictEqual(ciLanes.value, REQUIRED_QUALIFICATION_LANES)) {
		problems.push(
			`${CI}:jobs.receipt env.LANES must declare the exact five required qualification lanes (static, locked, official, floor, fork)`,
		);
	}
	return problems;
}
function ciMacosProblems(ci: Configuration): string[] {
	const macos = field(ci, "jobs", "macos");
	if (!objectValue(macos)) {
		return [];
	}
	const path = `${CI}:jobs.macos`;
	const problems = [...continueOnErrorProblems(macos, path), ...timeoutProblems(macos, path)];
	const steps = stepEntries(macos).map(([, step]) => step);
	const checksSource = steps.some((step) =>
		runsUncommentedPattern(field(step, "run"), /git rev-parse HEAD/u),
	);
	if (!checksSource) {
		problems.push(`${path} must verify candidate source commit`);
	}
	const selectsNpm = steps.some((step) =>
		runsUncommentedPattern(field(step, "run"), /packageManager/u),
	);
	if (!selectsNpm) {
		problems.push(`${path} must select package.json packageManager npm version`);
	}
	return problems;
}
function ciQualifyProblems(ci: Configuration): string[] {
	const problems: string[] = [
		...continueOnErrorProblems(field(ci, "jobs", "quality"), `${CI}:jobs.quality`),
		...continueOnErrorProblems(field(ci, "jobs", "resolve"), `${CI}:jobs.resolve`),
		...ciMacosProblems(ci),
	];
	const receipt = field(ci, "jobs", "receipt");
	if (objectValue(receipt)) {
		problems.push(
			...continueOnErrorProblems(receipt, `${CI}:jobs.receipt`),
			...timeoutProblems(receipt, `${CI}:jobs.receipt`),
		);
	}
	const qualify = field(ci, "jobs", "qualify");
	problems.push(
		...continueOnErrorProblems(qualify, `${CI}:jobs.qualify`),
		...timeoutProblems(qualify, `${CI}:jobs.qualify`),
	);
	const hosts = field(qualify, "strategy", "matrix", "host");
	if (!Array.isArray(hosts) || !hosts.includes("official") || !hosts.includes("fork")) {
		problems.push(`${CI}:jobs.qualify.strategy.matrix.host must include official and fork`);
	}
	const exclude = field(qualify, "strategy", "matrix", "exclude");
	if (Array.isArray(exclude)) {
		for (const entry of exclude) {
			if (objectValue(entry) && (entry.host === "official" || entry.host === "fork")) {
				problems.push(
					`${CI}:jobs.qualify.strategy.matrix.exclude must not exclude required host ${JSON.stringify(entry.host)}`,
				);
			}
		}
	}
	const floorSteps = stepEntries(qualify)
		.map(([, step]) => step)
		.filter((step) => runsUncommentedPattern(field(step, "run"), FLOOR_COMMAND));
	if (floorSteps.length === 0) {
		problems.push(`${CI}:jobs.qualify must retain the qualify floor 1.9.0 step`);
	} else if (floorSteps.some(stepAllowsContinueOnError)) {
		problems.push(`${CI}:jobs.qualify floor step must not set continue-on-error`);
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
		if (typeof manifest.version === "string") {
			problems.push(
				...mismatch(
					`${pluginFile}:version (match root package.json version)`,
					pluginManifest.version,
					manifest.version,
				),
			);
			const metaFile = `${plugin}/plugin.json`;
			const metaPath = resolve(root, metaFile);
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
function floorProblems(root: string, manifest: Configuration): string[] {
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
/** Validate shared @main reusable-workflow refs, dynamic automation checkouts, and Pi support floors. */
export function checkConfiguration(root: string): readonly string[] {
	const discovered = listWorkflowFiles(root);
	const allWorkflowFiles = [
		...new Set([CI, RELEASE, VERSION, QUALIFICATION, ...discovered]),
	].toSorted();
	const configs = new Map<string, Configuration>();
	for (const file of allWorkflowFiles) {
		configs.set(file, workflow(root, file));
	}
	const ci = configs.get(CI);
	const release = configs.get(RELEASE);
	const version = configs.get(VERSION);
	const qualification = configs.get(QUALIFICATION);
	if (
		ci === undefined ||
		release === undefined ||
		version === undefined ||
		qualification === undefined
	) {
		throw new Error("Missing core workflow configurations");
	}
	const problems: string[] = [];
	for (const [file, config] of configs) {
		problems.push(
			...sharedJobs(config, file, CORE_SHARED_WORKFLOWS.has(file)),
			...pinnedActions(config, file),
		);
		if (file !== VERSION && field(config, "concurrency", "queue") !== undefined) {
			problems.push(`${file}:concurrency.queue is only permitted in ${VERSION}`);
		}
		if (file !== CI && file !== RELEASE && file !== VERSION && file !== QUALIFICATION) {
			problems.push(
				...hardcodedAutomationRefProblems(
					config,
					file,
					"shared workflows resolve their own SHA",
				),
			);
		}
	}
	return [
		...problems,
		...automationCheckout(ci, CI, "${{ needs.resolve.outputs.automation-ref }}"),
		...automationCheckout(release, RELEASE, "${{ needs.plan.outputs.automation-ref }}"),
		...releaseQualificationProblems(qualification),
		...versionWorkflowProblems(version),
		...releaseCiCallerProblems(release),
		...releaseQualificationJobProblems(release),
		...lanesAgreementProblems(ci, release),
		...ciQualifyProblems(ci),
		...floorProblems(root, readObject(resolve(root, "package.json"))),
	];
}

if (isMainModule(import.meta.url)) {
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
