import { findPackageJSON } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule } from "./main-module.mjs";
import { readObject } from "./quality-settings.ts";

const REQUIRED_NODE_MAJOR = 26;
const MIN_NODE_MINOR = 13;
const MIN_NODE_PATCH = 1;

export function verifyNodeVersion(version: string): void {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/u.exec(version);
	const major = match === null ? Number.NaN : Number(match[1]);
	const minor = match === null ? Number.NaN : Number(match[2]);
	const patch = match === null ? Number.NaN : Number(match[3]);
	const prerelease = match?.[4];
	const meetsFloor =
		major === REQUIRED_NODE_MAJOR &&
		(minor > MIN_NODE_MINOR ||
			(minor === MIN_NODE_MINOR &&
				(patch > MIN_NODE_PATCH ||
					(patch === MIN_NODE_PATCH && prerelease === undefined))));
	if (!meetsFloor) {
		throw new Error(
			`Toolchain policy: repository verification requires Node >=26.13.1 (<27), got ${version}.`,
		);
	}
}

function npmIdentity(): string {
	const cli = process.env.npm_execpath;
	if (cli === undefined || cli === "") {
		throw new Error(
			"Toolchain policy: npm provenance is missing; invoke acceptance with npm run verify.",
		);
	}
	let file: string | undefined;
	try {
		file = findPackageJSON(pathToFileURL(resolve(cli)));
	} catch {
		file = undefined;
	}
	if (file === undefined) {
		throw new Error(`Toolchain policy: cannot resolve the invoking npm package from ${cli}.`);
	}
	const actual = readObject(file);
	if (actual.name !== "npm" || typeof actual.version !== "string") {
		throw new Error(`Toolchain policy: ${file} is not an identifiable npm installation.`);
	}
	return `npm@${actual.version}`;
}
export function verifyToolchain(root: string, nodeVersion = process.versions.node): void {
	const expected = readObject(resolve(root, "package.json")).packageManager;
	if (typeof expected !== "string") {
		throw new Error(
			"Toolchain policy: package.json packageManager must declare the repository's npm version.",
		);
	}
	const actual = npmIdentity();
	if (expected !== actual) {
		throw new Error(
			`Toolchain policy: package.json packageManager requires ${expected}, but the invoking CLI is ${actual}. Select the declared npm before npm run verify; do not change global npm for this check.`,
		);
	}
	verifyNodeVersion(nodeVersion);
	console.log(
		`Toolchain policy: Node ${nodeVersion}, ${actual}; declared verification tools selected.`,
	);
}

if (isMainModule(import.meta.url)) {
	verifyToolchain(resolve(process.argv[2] ?? "."));
}
