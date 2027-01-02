import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { Extension } from "@earendil-works/pi-durable";
import posthorse, { createPosthorse } from "pi-posthorse";
import {
	createDefaultPeerCapabilities,
	negotiatePosthorseComposition,
	type NegotiatedPosthorseComposition,
	type NotesArchiveProvider,
} from "pi-posthorse/contract";
import {
	createPosthorseDurableExtension,
	type PosthorseToolRegistration,
} from "pi-posthorse/durable";

export const codingAgentExtensions: readonly ExtensionFactory[] = [posthorse, createPosthorse()];

const peer = createDefaultPeerCapabilities("durable");
const archiveProvider: NotesArchiveProvider = {
	scheme: "archive:",
	search: () => Promise.resolve({ hits: [] }),
	read: () => Promise.resolve(null),
};
export const durableExtension: Extension<PosthorseToolRegistration> =
	createPosthorseDurableExtension({ peer, archiveProvider });
export const composition: NegotiatedPosthorseComposition = negotiatePosthorseComposition(peer);
