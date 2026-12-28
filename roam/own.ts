import { Server, bool, int, num, obj, oneOf, opt } from "@earendil-works/pi-roam/v1";
import { posthorse } from "./plugin.ts";

const tokens = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
export const Compaction = obj({
	enabled: opt(bool()),
	reserveTokens: opt(tokens),
	keepRecentTokens: opt(tokens),
	backgroundTokens: opt(tokens),
	providerSummary: opt(oneOf("off", "auto", "prefix", "window")),
	softReminder: opt(
		obj({
			// Chord's numeric bounds are inclusive. Durable requires 0 < threshold < 1.
			threshold: opt(num({ min: Number.MIN_VALUE, max: 1 - Number.EPSILON / 2 })),
			band: opt(
				obj({
					maxTokens: int({ min: 1, max: Number.MAX_SAFE_INTEGER }),
					fraction: num({ min: Number.MIN_VALUE, max: 1 }),
				}),
			),
		}),
	),
});

export const PosthorseSettings = posthorse.remote("settings", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { compaction: Compaction },
});
