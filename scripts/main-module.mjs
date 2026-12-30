import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @param {string} path
 * @returns {string}
 */
export function canonicalPath(path) {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/**
 * Node 24.0/24.1 lacks import.meta.main; compare argv[1] against moduleUrl.
 * @param {string} moduleUrl
 * @param {string} [entry]
 * @returns {boolean}
 */
export function isMainModule(moduleUrl, entry = process.argv[1]) {
	return (
		entry !== undefined &&
		entry !== "" &&
		canonicalPath(entry) === canonicalPath(fileURLToPath(moduleUrl))
	);
}
