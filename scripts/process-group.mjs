/**
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessGroupAlive(pid) {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return !(
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "ESRCH"
		);
	}
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
	return new Promise((resolveSleep) => {
		setTimeout(resolveSleep, ms);
	});
}

/**
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 * @returns {Promise<void>}
 */
export async function reapProcessGroup(pid, signal) {
	if (process.platform === "win32" || !isProcessGroupAlive(pid)) {
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch {
		// Group may have exited between check and signal.
	}
	for (let attempt = 0; attempt < 8 && isProcessGroupAlive(pid); attempt++) {
		await sleep(25);
	}
	if (isProcessGroupAlive(pid)) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// Group may have exited just before SIGKILL.
		}
		for (let attempt = 0; attempt < 20 && isProcessGroupAlive(pid); attempt++) {
			await sleep(25);
		}
	}
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} signal
 * @returns {void}
 */
export function terminateChildGroup(child, signal) {
	const pid = child.pid;
	if (pid !== undefined && process.platform !== "win32") {
		if (isProcessGroupAlive(pid)) {
			try {
				process.kill(-pid, signal);
			} catch {
				// Process group may already be gone.
			}
			const timer = setTimeout(() => {
				if (isProcessGroupAlive(pid)) {
					try {
						process.kill(-pid, "SIGKILL");
					} catch {
						// Already exited.
					}
				}
			}, 150);
			timer.unref();
		}
		return;
	}
	if (child.exitCode === null && child.signalCode === null) {
		child.kill(signal);
	}
}
