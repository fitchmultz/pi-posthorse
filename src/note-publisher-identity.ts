import { execFile } from "node:child_process";
import { addAbortListener } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

let ownStart: string | undefined;
type StartProbe = {
	readonly deadline: number;
	readonly controller: AbortController;
	readonly promise: Promise<string>;
	waiters: number;
};
let pendingStart: StartProbe | undefined;
async function waitForStart(
	promise: Promise<string>,
	deadline: number | undefined,
	signal?: AbortSignal,
): Promise<string> {
	signal?.throwIfAborted();
	if (deadline === undefined) {
		if (signal === undefined) {
			return promise;
		}
		const { promise: canceled, reject } = Promise.withResolvers<never>();
		const cancellation = addAbortListener(signal, () => reject(signal.reason));
		try {
			return await Promise.race([promise, canceled]);
		} finally {
			cancellation[Symbol.dispose]();
		}
	}
	const remaining = Math.max(0, deadline - performance.now());
	if (remaining === 0) {
		return "";
	}
	const timer = new AbortController();
	try {
		const stop = signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal]);
		return await Promise.race([promise, setTimeout(remaining, "", { signal: stop })]);
	} catch (error) {
		signal?.throwIfAborted();
		throw error;
	} finally {
		timer.abort();
	}
}
function startProbe(deadline: number): StartProbe {
	const controller = new AbortController();
	const probe = {
		deadline,
		controller,
		waiters: 0,
		promise: processStart(process.pid, deadline, controller.signal).then((start) => {
			if (pendingStart === probe) {
				pendingStart = undefined;
			}
			if (start !== "") {
				ownStart = start;
			}
			return start;
		}),
	};
	return probe;
}
export async function publisherStart(deadline: number, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	// A final claim check may acquire after the wait expires. /proc can still
	// identify that owner without starting a subprocess outside the budget.
	const probeDeadline = hasProcStartTime() ? undefined : deadline;
	while (ownStart === undefined) {
		if (probeDeadline !== undefined && probeDeadline <= performance.now()) {
			return "";
		}
		pendingStart ??= startProbe(deadline);
		const probe = pendingStart;
		probe.waiters++;
		try {
			const start = await waitForStart(probe.promise, probeDeadline, signal);
			if (start !== "" || probeDeadline === undefined || probe.deadline >= deadline) {
				return start;
			}
			// A joined probe may have expired while this caller still has time left.
		} finally {
			if (--probe.waiters === 0 && pendingStart === probe) {
				pendingStart = undefined;
				probe.controller.abort();
			}
		}
	}
	return ownStart;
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
export function hasProcStartTime(): boolean {
	return process.platform === "linux" || process.platform === "android";
}
export async function processStart(
	pid: number,
	deadline: number,
	signal?: AbortSignal,
): Promise<string> {
	try {
		if (hasProcStartTime()) {
			const statLine = await readFile(`/proc/${pid}/stat`, { encoding: "utf8", signal });
			return parseProcStartTime(statLine);
		}
		// Check at spawn time: execFile treats a zero timeout as unlimited.
		const now = performance.now();
		if (deadline <= now) {
			return "";
		}
		const options = {
			timeout: Math.ceil(deadline - now),
			killSignal: "SIGKILL",
			signal,
		} as const;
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
