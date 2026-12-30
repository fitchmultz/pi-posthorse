import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";

const npm = process.env.npm_execpath;
const gates = process.argv.slice(2);
if (npm === undefined || npm === "" || gates.length === 0) {
	throw new Error("Run acceptance through an npm script with at least one required gate.");
}

interface GateResult {
	readonly status: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly error: Error | undefined;
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
let activeChild: ChildProcess | undefined;
let receivedSignal: NodeJS.Signals | undefined;

function signalExitCode(signal: NodeJS.Signals): number {
	return 128 + constants.signals[signal];
}

function getReceivedSignal(): NodeJS.Signals | undefined {
	return receivedSignal;
}

function isProcessGroupAlive(pid: number): boolean {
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

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => {
		setTimeout(resolveSleep, ms);
	});
}

async function reapProcessGroup(pid: number, signal: NodeJS.Signals): Promise<void> {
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

function terminateChild(child: ChildProcess, signal: NodeJS.Signals): void {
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

function forwardSignal(signal: NodeJS.Signals): void {
	receivedSignal = signal;
	if (activeChild !== undefined) {
		terminateChild(activeChild, signal);
	}
}

function runGate(npmCli: string, gate: string): Promise<GateResult> {
	return new Promise((resolveResult) => {
		const child = spawn(process.execPath, [npmCli, "run", gate], {
			stdio: "inherit",
			detached: process.platform !== "win32",
		});
		activeChild = child;
		if (receivedSignal !== undefined) {
			terminateChild(child, receivedSignal);
		}
		let settled = false;
		const finish = (result: GateResult): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (activeChild === child) {
				activeChild = undefined;
			}
			resolveResult(result);
		};
		child.on("error", (error) => {
			finish({ status: null, signal: null, error });
		});
		child.on("close", (status, signal) => {
			const pid = child.pid;
			const interrupted = getReceivedSignal();
			const shouldReap =
				pid !== undefined &&
				process.platform !== "win32" &&
				(interrupted !== undefined ||
					signal !== null ||
					(status !== null && status >= 129 && status <= 159));
			if (shouldReap) {
				void reapProcessGroup(pid, interrupted ?? signal ?? "SIGTERM").then(
					() => finish({ status, signal, error: undefined }),
					() => finish({ status, signal, error: undefined }),
				);
				return;
			}
			finish({ status, signal, error: undefined });
		});
	});
}

for (const signal of FORWARDED_SIGNALS) {
	process.on(signal, forwardSignal);
}

// A failed independent check must not prevent the compiler, tests or other gates from running.
try {
	for (const gate of gates) {
		if (receivedSignal !== undefined) {
			process.exitCode = signalExitCode(receivedSignal);
			break;
		}
		console.log(`\n--- Gate: ${gate} ---`);
		const result = await runGate(npm, gate);
		if (result.error !== undefined) {
			console.error(result.error);
		}
		console.log(
			`Gate ${gate}: ${result.status === null ? (result.signal ?? "spawn failed") : `exit ${result.status}`}`,
		);
		if (result.signal !== null) {
			process.exitCode = signalExitCode(result.signal);
			break;
		}
		if (result.status !== null && result.status >= 129 && result.status <= 159) {
			process.exitCode = result.status;
			break;
		}
		const signalAfterGate = getReceivedSignal();
		if (signalAfterGate !== undefined) {
			process.exitCode = signalExitCode(signalAfterGate);
			break;
		}
		if (result.status !== 0 || result.error !== undefined) {
			process.exitCode = 1;
		}
	}
} finally {
	for (const signal of FORWARDED_SIGNALS) {
		process.off(signal, forwardSignal);
	}
}
