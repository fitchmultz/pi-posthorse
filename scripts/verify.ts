import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";
import { reapProcessGroup, terminateChildGroup } from "./process-group.mjs";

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

function forwardSignal(signal: NodeJS.Signals): void {
	receivedSignal = signal;
	if (activeChild !== undefined) {
		terminateChildGroup(activeChild, signal);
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
			terminateChildGroup(child, receivedSignal);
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
