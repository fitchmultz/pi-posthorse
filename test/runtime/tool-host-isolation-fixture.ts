import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fixtureTempRoot } from "../harness.ts";

export function project(t: TestContext): string {
	const temp = mkdtempDisposableSync(join(fixtureTempRoot, "posthorse-tool-host-"));
	t.after(() => temp.remove());
	return realpathSync(temp.path);
}
