import * as host from "@earendil-works/pi-ai";
import { hasProviderSummaryBlock } from "./boundary.ts";
import { isRecord, optionalString } from "./core-contracts.ts";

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
	readonly host?: unknown;
};
function isPublicOpenAiBaseUrl(raw: unknown): boolean {
	const text = optionalString(raw)?.trim();
	if (text === undefined || text === "") {
		return true;
	}
	try {
		const url = new URL(text);
		return (
			url.protocol === "https:" &&
			url.hostname === "api.openai.com" &&
			url.port === "" &&
			url.username === "" &&
			url.password === "" &&
			url.pathname.replace(/\/+$/u, "") === "/v1" &&
			url.search === "" &&
			url.hash === ""
		);
	} catch {
		return false;
	}
}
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
	const provider = optionalString(model["provider"]);
	const api = optionalString(model["api"]);
	// ChatGPT rotation accounts can report personal sign-in through the last assistant API even
	// when the model registry does not mark the routed model as OAuth.
	if (provider === "chatgpt-rotate" && options?.lastAssistantApi === "openai-responses") {
		return true;
	}
	if (options?.isUsingOAuth !== true) {
		return false;
	}
	if (provider === "openai" && api === "openai-responses") {
		return isPublicOpenAiBaseUrl(model["baseUrl"]);
	}
	if (
		provider === "chatgpt-rotate" &&
		api === "openai-responses" &&
		options.lastAssistantApi === undefined
	) {
		return true;
	}
	return provider === "chatgpt-secondary" && api === "openai-responses";
}
/** Exported by a host that can make the block; it knows which models return one. */
const hostSupport: unknown = Reflect.get(host, "supportsProviderSummary");
const hostScope: unknown = Reflect.get(host, "getProviderSummaryScope");
function hostSupportProbe(customHost: unknown): unknown {
	if (customHost === undefined) {
		return hostSupport;
	}
	return isRecord(customHost) ? Reflect.get(customHost, "supportsProviderSummary") : undefined;
}
function hostScopeProbe(customHost: unknown): unknown {
	if (customHost === undefined) {
		return hostScope;
	}
	return isRecord(customHost) ? Reflect.get(customHost, "getProviderSummaryScope") : undefined;
}
export function hostMakesProviderSummary(
	model: unknown,
	options?: ProviderSummarySupportOptions,
): boolean {
	const support = hostSupportProbe(options?.host);
	return (
		options?.hostSupportsProviderSummary !== false &&
		isProbe(support) &&
		model !== undefined &&
		support(model) === true &&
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
	const scopeProbe = hostScopeProbe(options?.host);
	if (!isProbe(scopeProbe)) {
		return "prefix";
	}
	const scope = scopeProbe(model);
	return scope === "window" || scope === "prefix" ? scope : undefined;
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
