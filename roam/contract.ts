import {
	Session,
	SessionId,
	arr,
	bool,
	int,
	lit,
	nul,
	obj,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { posthorse } from "./plugin.ts";

const revision = { bytes: int(), updatedAt: int(), version: int() };
const index = obj({ entries: arr(obj({ path: str(), ...revision })) });
const body = obj({ exists: bool(), content: str(), ...revision });
const closing = obj({ closing: lit(true) });

/** The index at the empty path, otherwise just the note being read. */
export const PosthorseNotes = posthorse.remote("notes", {
	version: 1,
	params: { session: SessionId, conversation: ConversationKey, path: str() },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { note: union([index, body, closing, nul()]) },
	ticks: { read: { gives: ["note"] } },
});
