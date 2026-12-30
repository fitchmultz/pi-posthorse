import * as host from "@earendil-works/pi-ai";
import { hasProviderSummaryBlock } from "./boundary.ts";
import { isRecord, optionalString } from "./contracts.ts";

/** Pi requests a provider block at automatic rollover and chooses its position in the next window. */
export type ProviderSummaryRequest = { readonly instructions: string };
export type ProviderSummaryScope = "prefix" | "window";
type SupportProbe = (model: unknown) => unknown;
function isProbe(value: unknown): value is SupportProbe {
	return typeof value === "function";
}
type ProviderSummarySupportOptions = {
	readonly hostSupportsProviderSummary?: boolean;
	readonly isUsingOAuth?: boolean | undefined;
	readonly lastAssistantApi?: string | undefined;
};
const OPENAI_PUBLIC_BASE_URL = "https://api.openai.com/v1";
/**
 * Sign in with ChatGPT (personal OAuth on OpenAI Responses) unconditionally rejects OpenAI
 * `compaction_trigger`. Work Codex (`openai-codex-responses`) and API-key OpenAI still support it.
 */
export function isPersonalSignInWithChatGPT(
	model: unknown,
	options?: ProviderSummarySupportOptions,
): boolean {
	if (!isRecord(model)) {
		return false;
	}
	const provider = optionalString(model.provider);
	const api = optionalString(model.api);
	const baseUrl = optionalString(model.baseUrl)?.replace(/\/+$/u, "");
	// ChatGPT rotation accounts can report personal sign-in through the last assistant API even
	// when the model registry does not mark the routed model as OAuth.
	if (provider === "chatgpt-rotate" && options?.lastAssistantApi === "openai-responses") {
		return true;
	}
	if (options?.isUsingOAuth !== true) {
		return false;
	}
	if (provider === "openai" && api === "openai-responses") {
		return baseUrl === undefined || baseUrl === OPENAI_PUBLIC_BASE_URL;
	}
	return provider === "chatgpt-secondary" && api === "openai-responses";
}
/** Exported by a host that can make the block; it knows which models return one. */
const hostSupport: unknown = Reflect.get(host, "supportsProviderSummary");
const hostScope: unknown = Reflect.get(host, "getProviderSummaryScope");
export function hostMakesProviderSummary(
	model: unknown,
	options?: ProviderSummarySupportOptions,
): boolean {
	return (
		options?.hostSupportsProviderSummary !== false &&
		isProbe(hostSupport) &&
		model !== undefined &&
		hostSupport(model) === true &&
		!isPersonalSignInWithChatGPT(model, options)
	);
}
/** Hosts predating the scope probe summarize only the prefix before the retained reply. */
export function hostProviderSummaryScope(
	model: unknown,
	options?: ProviderSummarySupportOptions,
): ProviderSummaryScope | undefined {
	if (!hostMakesProviderSummary(model, options)) {
		return undefined;
	}
	return isProbe(hostScope) && hostScope(model) === "window" ? "window" : "prefix";
}
/** Budget allowance based on measured one-line blocks of 59 to 77 tokens. */
export const PROVIDER_SUMMARY_TOKENS = 100;
/**
 * Ask for a one-line pointer, not a fixed reply. Without a note, refer to retained context:
 * Claude can refuse a request to point to a recovery record it has not seen.
 */
export function providerSummaryInstructions(notePath: string | undefined): string {
	const pointer =
		notePath === undefined
			? "say to continue the active request using the retained context"
			: `point to the latest note \`${notePath}\` and say to read it if relevant and continue the active request`;
	return `Write a summary of one line, at most 20 words: name the active request in a few words, then ${pointer}. Do not mention progress, a pending step or a next step. Do not call any tools; respond with the summary text only.`;
}
type MessageLike = { readonly role: string };
/**
 * How many leading messages Posthorse must leave to Pi when a block is present. On the tested
 * Claude route, preserving the prefix kept the retained reasoning valid. A tail that reaches
 * back across an earlier rollover holds that rollover's record too, so use the last record.
 */
export function messagesHeldByProviderSummary(messages: readonly MessageLike[]): number {
	const [first] = messages;
	if (
		first?.role !== "system" ||
		!("providerSummary" in first) ||
		!hasProviderSummaryBlock(first.providerSummary)
	) {
		return 0;
	}
	const record = messages.findLastIndex((message) => message.role === "compactionSummary");
	return record < 0 ? messages.length : record;
}
