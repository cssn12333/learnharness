import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

export type GeminiInput = {
	systemPrompt: string;
	tools: Tool[];
	prompt: string;
};

function formatContent(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content
		.map((block) => (block.type === "text" ? block.text : `[attached image (${block.mimeType})]`))
		.filter(Boolean)
		.join("\n");
}

function replayEntry(message: Message): string[] {
	switch (message.role) {
		case "system":
			return [];
		case "user":
			return [`[user]\n${formatContent(message.content)}`];
		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text" && block.text) return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});
		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return [`${label}\n${formatContent(message.content)}`];
		}
	}
}

export function toGeminiInput(messages: Message[]): GeminiInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const tools = getCurrentTools(messages);
	const systemPrompt = getCurrentSystemPrompt(messages);

	if (conversation.length === 1 && conversation[0]?.role === "user") {
		return { systemPrompt, tools, prompt: formatContent(conversation[0].content) };
	}

	const parts = conversation.flatMap(replayEntry);
	return {
		systemPrompt,
		tools,
		prompt: parts.join("\n\n"),
	};
}
