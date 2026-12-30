import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

let ownStart: string | undefined;
let pendingStart: { deadline: number; promise: Promise<string> } | undefined;
async function waitForStart(promise: Promise<string>, deadline: number): Promise<string> {
	const remaining = Math.max(0, deadline - performance.now());
	if (remaining === 0) {
		return "";
	}
	const timer = new AbortController();
	try {
		return await Promise.race([promise, setTimeout(remaining, "", { signal: timer.signal })]);
	} finally {
		timer.abort();
	}
}
export async function publisherStart(deadline: number): Promise<string> {
	if (ownStart !== undefined) {
		return ownStart;
	}
	// Equal relative timeouts can expire at different instants across concurrent forks.
	if (pendingStart !== undefined && pendingStart.deadline >= deadline) {
		return pendingStart.deadline === deadline
			? pendingStart.promise
			: waitForStart(pendingStart.promise, deadline);
	}
	const probe = { deadline, promise: processStart(process.pid, deadline) };
	pendingStart = probe;
	const start = await probe.promise;
	if (pendingStart === probe) {
		pendingStart = undefined;
	}
	if (start !== "") {
		ownStart = start;
	}
	return start;
}
function parseProcStartTime(statLine: string): string {
	const close = statLine.lastIndexOf(")");
	if (close === -1) {
		return "";
	}
	const fields = statLine
		.slice(close + 1)
		.trimStart()
		.split(/\s+/u);
	return fields[19] ?? "";
}
export async function processStart(pid: number, deadline: number): Promise<string> {
	try {
		if (process.platform === "linux" || process.platform === "android") {
			const statLine = await readFile(`/proc/${pid}/stat`, "utf8");
			return parseProcStartTime(statLine);
		}
		// Check at spawn time: execFile treats a zero timeout as unlimited.
		const now = performance.now();
		if (deadline <= now) {
			return "";
		}
		const options = { timeout: Math.ceil(deadline - now), killSignal: "SIGKILL" } as const;
		const { stdout } =
			process.platform === "win32"
				? await promisify(execFile)(
						"powershell.exe",
						[
							"-NoProfile",
							"-Command",
							`(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`,
						],
						options,
					)
				: await promisify(execFile)("ps", ["-p", String(pid), "-o", "lstart="], {
						...options,
						env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
					});
		return stdout.trim();
	} catch {
		// A restricted host may allow a liveness probe but not access to process metadata.
		return "";
	}
}
