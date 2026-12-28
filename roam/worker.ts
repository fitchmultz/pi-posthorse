import { defineFacet } from "@earendil-works/pi-roam/v1";
import {
	AgentDoc,
	CompactionEntry,
	CompactionTask,
	ResetEntry,
	UsageDoc,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTool,
	hook,
	section,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { createPosthorseDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import { createDefaultPeerCapabilities } from "../src/peer-contract.ts";

export default defineFacet((_host, self) => {
	const extension = createPosthorseDurableExtensionWithPrimitives(
		{
			defineExtension,
			defineTool,
			section,
			hook,
			CompactionTask,
			defineDoc,
			defineDocFamily,
			AgentDoc,
			UsageDoc,
			ResetEntry,
			CompactionEntry,
		},
		{
			extensionName: "posthorse",
			peer: createDefaultPeerCapabilities("roam"),
		},
	);
	self.contribute(HarnessPlugins, [extension]);
});
