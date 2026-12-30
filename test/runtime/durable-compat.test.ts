import { test } from "node:test";
import { peerSkipReason } from "../pi-loader.ts";

// The official floor lacks dependencies required even to evaluate the Durable SDK.
if (peerSkipReason === undefined) {
	await import("./durable-policy-cases.ts");
	await import("./durable-notes-cases.ts");
	await import("./durable-companion-cases.ts");
	await import("./durable-edge-cases.ts");
	await import("./durable-regressions-cases.ts");
} else {
	await test("Pi Durable compatibility", (t) => t.skip(peerSkipReason));
}
