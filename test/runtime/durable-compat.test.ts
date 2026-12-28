import { test } from "node:test";
import { peerSkipReason } from "../pi-loader.ts";

// The official floor lacks dependencies required even to evaluate the Durable SDK.
if (peerSkipReason === undefined) {
	await import("./durable-cases.ts");
} else {
	await test("Pi Durable compatibility", (t) => t.skip(peerSkipReason));
}
