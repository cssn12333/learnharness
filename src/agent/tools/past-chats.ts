import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { filePathLabel } from "../../core/file-paths.ts";
import type { ChatStore } from "../../core/ports.ts";
import { sessionMarkdown } from "../../core/session-markdown.ts";
import { extractAttachedPaths } from "../../core/study-notes.ts";
import { serverExecute } from "../tool-execute.ts";

export interface PastChatsToolContext {
	currentChatId: string;
	chatStore: ChatStore;
	folderNameForChat?: (chatId: string) => string | undefined;
}

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 50;

function formatSize(bytes: number): string {
	return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

function sliceMarkdownBody(text: string, offset: number | undefined, limit: number | undefined): string {
	const allLines = text.split("\n");
	const totalLines = allLines.length;
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	if (startLine >= totalLines) {
		throw new Error(`Offset ${offset} is beyond end of session (${totalLines} lines total).`);
	}
	let selected = allLines.slice(startLine, limit !== undefined ? startLine + limit : totalLines);
	let truncatedBy: "lines" | "bytes" | null = null;
	if (selected.length > MAX_LINES) {
		selected = selected.slice(0, MAX_LINES);
		truncatedBy = "lines";
	}
	if (Buffer.byteLength(selected.join("\n"), "utf8") > MAX_BYTES) {
		while (selected.length > 0 && Buffer.byteLength(selected.join("\n"), "utf8") > MAX_BYTES) {
			selected.pop();
		}
		truncatedBy = "bytes";
	}
	if (truncatedBy === null) {
		const remaining = totalLines - (startLine + selected.length);
		if (remaining > 0) {
			return `${selected.join("\n")}\n\n[${remaining} more lines in session. Use offset=${startLine + selected.length + 1} to continue.]`;
		}
		return selected.join("\n");
	}
	const endLineDisplay = startLine + selected.length;
	const reason = truncatedBy === "lines" ? `${MAX_LINES} line limit` : `${formatSize(MAX_BYTES)} limit`;
	return `${selected.join("\n")}\n\n[Showing lines ${startLine + 1}-${endLineDisplay} of ${totalLines} (${reason}). Use offset=${endLineDisplay + 1} to continue.]`;
}

const listPastChatsInput = Type.Object({
	query: Type.Optional(
		Type.String({
			description: "Optional case-insensitive filter matching session title, folder name, or attached filename.",
		}),
	),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_LIST_LIMIT,
			description: "Maximum number of sessions to list (default 20, max 50).",
		}),
	),
});

const readPastChatInput = Type.Object({
	chatId: Type.String({
		minLength: 1,
		description: "The past session id returned by `list_past_chats`.",
	}),
	offset: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "1-indexed line number to start reading from.",
		}),
	),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Maximum number of lines to return.",
		}),
	),
});

export function pastChatTools(ctx: PastChatsToolContext): Record<string, AgentTool<any>> {
	return {
		list_past_chats: {
			name: "list_past_chats",
			label: "list_past_chats",
			description:
				"List other saved LearnHarness sessions (excluding the current session), prioritizing sessions in the same sidebar folder. " +
				"Shows each session's title, kind, folder, updated time, attached file names, and `id` for `read_past_chat`.",
			parameters: listPastChatsInput,
			execute: serverExecute("list_past_chats", listPastChatsInput, async ({ query, limit }) => {
				const currentFolder = ctx.folderNameForChat?.(ctx.currentChatId);
				const q = query?.trim().toLowerCase() ?? "";
				const maxItems = Math.min(MAX_LIST_LIMIT, Math.max(1, limit ?? DEFAULT_LIST_LIMIT));
				const candidates = ctx.chatStore
					.listChats()
					.filter((summary) => summary.id !== ctx.currentChatId)
					.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

				const enriched = candidates.map((summary) => {
					const folder = ctx.folderNameForChat?.(summary.id);
					const record = ctx.chatStore.getChat(summary.id);
					const files = record ? extractAttachedPaths(record.messages).map(filePathLabel) : [];
					const sameFolder = Boolean(currentFolder && folder && folder === currentFolder);
					return { summary, folder, files, sameFolder };
				});

				const filtered = q
					? enriched.filter(({ summary, folder, files }) =>
						summary.title.toLowerCase().includes(q)
						|| (folder?.toLowerCase().includes(q) ?? false)
						|| files.some((file) => file.toLowerCase().includes(q)),
					)
					: enriched;

				filtered.sort((a, b) => {
					if (a.sameFolder !== b.sameFolder) return a.sameFolder ? -1 : 1;
					return b.summary.updatedAt.localeCompare(a.summary.updatedAt);
				});

				const shown = filtered.slice(0, maxItems);
				if (shown.length === 0) {
					return q
						? `No past sessions matched "${query?.trim()}".`
						: "No other saved sessions found.";
				}

				const lines = shown.map(({ summary, folder, files, sameFolder }, index) => {
					const tags: string[] = [
						summary.kind,
						`updated ${summary.updatedAt.slice(0, 10)}`,
						`${summary.messageCount} msgs`,
					];
					if (folder) tags.unshift(sameFolder ? `same folder: ${folder}` : `folder: ${folder}`);
					if (files.length > 0) tags.push(`files: ${files.slice(0, 4).join(", ")}${files.length > 4 ? ", …" : ""}`);
					return `${index + 1}. ${summary.title} (${tags.join(", ")}) — id: ${summary.id}`;
				});

				return `${shown.length} past session(s)${filtered.length > shown.length ? ` (showing first ${shown.length} of ${filtered.length})` : ""}:\n${lines.join("\n")}`;
			}),
		},
		read_past_chat: {
			name: "read_past_chat",
			label: "read_past_chat",
			description:
				"Read a clean Markdown transcript of another LearnHarness session (strips raw JSON, markers, and image base64 payloads). " +
				"Output is capped at 2000 lines / 50.0KB per call; pass `offset` to paginate when needed.",
			parameters: readPastChatInput,
			execute: serverExecute("read_past_chat", readPastChatInput, async ({ chatId, offset, limit }) => {
				const record = ctx.chatStore.getChat(chatId);
				if (!record) {
					throw new Error(`Past session "${chatId}" not found. Call list_past_chats to get valid session IDs.`);
				}
				const folder = ctx.folderNameForChat?.(record.id);
				const files = extractAttachedPaths(record.messages).map(filePathLabel);
				const planTopics = record.tree?.nodes.map((node) => node.title).filter(Boolean) ?? [];
				const headerLines = [
					`# ${record.title}`,
					"",
					`- Session ID: ${record.id}`,
					`- Kind: ${record.kind ?? "teach"}`,
					`- Updated: ${record.updatedAt}`,
					...(folder ? [`- Folder: ${folder}`] : []),
					...(files.length > 0 ? [`- Attached files: ${files.join(", ")}`] : []),
					...(planTopics.length > 0 ? [`- Plan topics: ${planTopics.join(" -> ")}`] : []),
				];
				const transcript = sessionMarkdown(record.messages, { anchors: false }).trim();
				const fullDocument = transcript
					? `${headerLines.join("\n")}\n\n${transcript}`
					: `${headerLines.join("\n")}\n\n(No conversation transcript recorded yet.)`;
				return sliceMarkdownBody(fullDocument, offset, limit);
			}),
		},
	};
}
