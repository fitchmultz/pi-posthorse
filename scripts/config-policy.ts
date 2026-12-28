import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseDocument } from "yaml";
import { objectValue, readObject } from "./quality-settings.ts";

type Configuration = Readonly<Record<string, unknown>>;
const CI = ".github/workflows/ci.yml";
const RELEASE = ".github/workflows/npm-release.yml";
const VERSION = ".github/workflows/npm-version.yml";
const SHARED_WORKFLOWS = "fitchmultz/.github/.github/workflows/";
const PI_SCOPE = "@earendil-works/";
const PI_CODING_AGENT = "@earendil-works/pi-coding-agent";
const REQUIRED_PI_PACKAGES: readonly string[] = [
	"@earendil-works/pi-ai",
	PI_CODING_AGENT,
	"@earendil-works/pi-tui",
];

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
function sharedJobs(config: Configuration, file: string): string[] {
	const jobs = field(config, "jobs");
	if (!objectValue(jobs)) {
		return [`${file}: expected jobs using ${SHARED_WORKFLOWS} at @main`];
	}
	let shared = 0;
	const problems: string[] = [];
	for (const [name, job] of Object.entries(jobs)) {
		const uses = field(job, "uses");
		if (typeof uses !== "string" || !uses.startsWith(SHARED_WORKFLOWS)) {
			continue;
		}
		shared++;
		const path = `${file}:jobs.${name}`;
		const workflowName = uses.slice(0, uses.indexOf("@"));
		problems.push(...mismatch(`${path}.uses (track @main)`, uses, `${workflowName}@main`));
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
	}
	if (shared === 0) {
		problems.push(
			`${file}: no shared automation workflow found; use ${SHARED_WORKFLOWS} at @main`,
		);
	}
	return problems;
}
function automationCheckout(config: Configuration, file: string, expectedRef: string): string[] {
	const jobs = field(config, "jobs");
	const problems: string[] = [];
	if (field(config, "env", "PI_AUTOMATION_REF") !== undefined) {
		problems.push(
			`${file}:env.PI_AUTOMATION_REF: remove hardcoded PI_AUTOMATION_REF; use ${expectedRef}`,
		);
	}
	let checkouts = 0;
	for (const [name, job] of Object.entries(objectValue(jobs) ? jobs : {})) {
		if (field(job, "env", "PI_AUTOMATION_REF") !== undefined) {
			problems.push(
				`${file}:jobs.${name}.env.PI_AUTOMATION_REF: remove hardcoded PI_AUTOMATION_REF; use ${expectedRef}`,
			);
		}
		const steps = field(job, "steps");
		if (!Array.isArray(steps)) {
			continue;
		}
		const entries: readonly unknown[] = steps;
		for (const [index, step] of entries.entries()) {
			if (field(step, "env", "PI_AUTOMATION_REF") !== undefined) {
				problems.push(
					`${file}:jobs.${name}.steps[${index}].env.PI_AUTOMATION_REF: remove hardcoded PI_AUTOMATION_REF; use ${expectedRef}`,
				);
			}
			if (field(step, "with", "repository") === "fitchmultz/.github") {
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
function floorProblems(manifest: Configuration): string[] {
	const problems = piPeerProblems(manifest);
	const baseline = field(manifest, "devDependencies", PI_CODING_AGENT);
	if (typeof baseline !== "string" || !/^\d+\.\d+\.\d+$/u.test(baseline)) {
		return [
			...problems,
			`package.json:devDependencies.${PI_CODING_AGENT} must declare the exact x.y.z Pi support-floor baseline`,
		];
	}
	return [...problems, ...piDevCohortProblems(manifest, baseline)];
}
/** Validate shared @main reusable-workflow refs, dynamic automation checkouts, and Pi support floors. */
export function checkConfiguration(root: string): readonly string[] {
	const ci = workflow(root, CI);
	const release = workflow(root, RELEASE);
	const version = workflow(root, VERSION);
	return [
		...sharedJobs(ci, CI),
		...sharedJobs(release, RELEASE),
		...sharedJobs(version, VERSION),
		...automationCheckout(ci, CI, "${{ needs.resolve.outputs.automation-ref }}"),
		...automationCheckout(release, RELEASE, "${{ needs.plan.outputs.automation-ref }}"),
		...floorProblems(readObject(resolve(root, "package.json"))),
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
