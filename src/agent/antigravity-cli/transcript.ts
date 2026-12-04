import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

export type AcpPromptBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export type AntigravityInput = {
	systemPrompt: string;
	tools: Tool[];
	prompt: AcpPromptBlock[];
};

export const COLD_REPLAY_MAX_BYTES = 150_000;

type ReplayPart = string | ImageContent;

function getLabelledParts(label: string, content: string | (TextContent | ImageContent)[]): ReplayPart[] {
	if (typeof content === "string") return [`${label}\n${content}`];
	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const images = content.filter((block) => block.type === "image");
	return [text ? `${label}\n${text}` : label, ...images];
}

function getReplayParts(message: Message): ReplayPart[] {
	switch (message.role) {
		case "system":
			return [];
		case "user":
			return getLabelledParts("[user]", message.content);
		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});
		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return getLabelledParts(label, message.content);
		}
	}
}

function toUnlabelledBlocks(content: string | (TextContent | ImageContent)[]): AcpPromptBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map((block) =>
		block.type === "text"
			? { type: "text", text: block.text }
			: { type: "image", data: block.data, mimeType: block.mimeType },
	);
}

function partsToBlocks(parts: ReplayPart[]): AcpPromptBlock[] {
	const blocks: AcpPromptBlock[] = [];
	let pendingText: string[] = [];

	const flush = () => {
		if (pendingText.length > 0) {
			blocks.push({ type: "text", text: pendingText.join("\n\n") });
			pendingText = [];
		}
	};

	for (const part of parts) {
		if (typeof part === "string") {
			pendingText.push(part);
		} else {
			flush();
			blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
		}
	}
	flush();
	return blocks;
}

function pickUniqueHistoryTag(text: string): string {
	let n = 1;
	while (text.includes(`<${n === 1 ? "conversation_history" : `conversation_history_${n}`}>`)
		|| text.includes(`</${n === 1 ? "conversation_history" : `conversation_history_${n}`}>`)) {
		n++;
	}
	return n === 1 ? "conversation_history" : `conversation_history_${n}`;
}

function truncateUtf8Head(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	return text.slice(0, lo);
}

function truncateUtf8Tail(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (Buffer.byteLength(text.slice(mid), "utf8") <= maxBytes) hi = mid;
		else lo = mid + 1;
	}
	return text.slice(hi);
}

/** Format incremental messages (new user turn or resumed tool results) into ACP prompt blocks. */
export function toAcpPromptBlocks(messages: readonly Message[]): AcpPromptBlock[] {
	const conversation = messages.filter((m) => m.role !== "system");
	if (conversation.length === 1 && conversation[0]?.role === "user") {
		return toUnlabelledBlocks(conversation[0].content);
	}
	return partsToBlocks(conversation.flatMap(getReplayParts));
}

/**
 * Format a cold replay under agy CLI's transfer ceiling (`COLD_REPLAY_MAX_BYTES`),
 * always retaining the latest learner/tool tail while trimming older history chronologically.
 */
export function toColdReplayPromptBlocks(
	messages: readonly Message[],
	maxBytes: number = COLD_REPLAY_MAX_BYTES,
): AcpPromptBlock[] {
	const conversation = messages.filter((m) => m.role !== "system");
	if (conversation.length === 0) return [];
	if (conversation.length === 1 && conversation[0]?.role === "user") {
		const blocks = toUnlabelledBlocks(conversation[0].content);
		let remaining = maxBytes;
		return blocks.map((block) => {
			if (block.type !== "text") return block;
			const trimmed = truncateUtf8Tail(block.text, remaining);
			remaining = Math.max(0, remaining - Buffer.byteLength(trimmed, "utf8"));
			return { ...block, text: trimmed };
		});
	}

	const allParts = conversation.flatMap(getReplayParts);
	const rawJoined = allParts.filter((p): p is string => typeof p === "string").join("\n\n");
	const tag = pickUniqueHistoryTag(rawJoined);
	const openTag = `<${tag}>\n`;
	const closeTag = `\n</${tag}>\nContinue the tutoring conversation using only the declared learnharness MCP tools.`;
	const wrapperBytes = Buffer.byteLength(openTag + closeTag, "utf8");
	const budgetForEntries = Math.max(512, maxBytes - wrapperBytes);

	// Walk backwards so the most recent messages/tool results are ALWAYS preserved first.
	const kept: ReplayPart[] = [];
	let usedTextBytes = 0;
	let omittedOlder = false;
	const OMISSION_BANNER = "[earlier conversation omitted to stay within CLI transfer limit]\n\n";
	const reserveBanner = Buffer.byteLength(OMISSION_BANNER, "utf8");

	for (let i = allParts.length - 1; i >= 0; i--) {
		const part = allParts[i]!;
		if (typeof part !== "string") {
			kept.push(part);
			continue;
		}
		const sepBytes = kept.some((k) => typeof k === "string") ? 2 : 0;
		const partBytes = Buffer.byteLength(part, "utf8");
		if (usedTextBytes + sepBytes + partBytes <= budgetForEntries - reserveBanner) {
			kept.push(part);
			usedTextBytes += sepBytes + partBytes;
		} else {
			if (!kept.some((k) => typeof k === "string")) {
				// Even the newest single entry exceeds budget: keep a bounded slice of its head/tail.
				const tail = truncateUtf8Tail(part, Math.max(256, budgetForEntries - reserveBanner - 16));
				kept.push(truncateUtf8Head("...\n" + tail, budgetForEntries - reserveBanner));
			}
			omittedOlder = true;
			break;
		}
	}

	kept.reverse();
	const prefixParts: ReplayPart[] = [openTag];
	if (omittedOlder) prefixParts.push(OMISSION_BANNER);
	return partsToBlocks([...prefixParts, ...kept, closeTag]);
}

export function toAntigravityInput(messages: Message[]): AntigravityInput {
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		tools: getCurrentTools(messages),
		prompt: toColdReplayPromptBlocks(messages),
	};
}
