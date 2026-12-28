import {
	allow,
	constant,
	defineFacet,
	deny,
	obj,
	opt,
	type Static,
} from "@earendil-works/pi-roam/v1";
import {
	ConfigFiles,
	configFile,
	defineConfigFile,
	type LayerRead,
} from "@earendil-works/pi-roam/v1/server";
import { Compaction, PosthorseSettings } from "./own.ts";

const schema = obj({ compaction: opt(Compaction) });
const settings = defineConfigFile({
	name: "posthorse.json",
	format: "jsonc",
	schema,
	display: { "/compaction": "value" },
	reporters: [],
});

function compaction(layer: LayerRead<Static<typeof schema>>) {
	switch (layer.kind) {
		case "read":
			return layer.value.compaction;
		case "unreadable":
			return layer.held?.value.compaction;
		case "absent":
			return;
	}
}

export default defineFacet((host, self) => {
	self.contribute(ConfigFiles, [settings]);
	host.serve(
		PosthorseSettings,
		(_params, _principal, _admitted, own) => {
			const state = own.follow(configFile(own, settings).attach);
			return {
				compaction: own.derive([state], ([{ layers }]) => ({
					...compaction(layers.pi),
					...compaction(layers.admin),
				})),
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker"
						? allow({})
						: deny("Posthorse settings are for session workers only."),
				),
		},
	);
});
