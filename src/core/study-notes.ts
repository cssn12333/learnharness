import { isDirectoryReference, parseFilePaths } from "./file-paths.ts";
import type { LhMessage } from "./native-messages.ts";

/** Subfolder created inside a course folder when saving session study notes. */
export const STUDY_NOTES_DIR_NAME = "学习笔记";

const NOTE_CHAT_ID_RE = /^<!--\s*lh-chat-id:\s*([A-Za-z0-9_-]+)\s*-->/m;

export interface NoteContentInput {
	chatId: string;
	title: string;
	updatedAt: string;
	sourceFiles?: readonly string[];
	mastered: string | readonly string[];
	mistakes?: string | readonly string[];
	keyTerms?: string | readonly string[];
	handoffSummary: string;
	extraNotes?: string;
}

export interface StudyNoteSaveResult {
	ok: true;
	filePath: string;
	dir: string;
	isCourseFolder: boolean;
	updated: boolean;
	updatedAt: string;
	mode?: "summary" | "transcript";
}

export interface StudyNoteInfo {
	filePath: string;
	name: string;
	updatedAt: string;
}

export interface StudyNoteStatus {
	targetDir: string;
	isCourseFolder: boolean;
	existingNotePath: string | null;
	priorNotesCount: number;
}

function collectTextFromMessage(message: LhMessage): string[] {
	if (message.role === "user") {
		if (typeof message.content === "string") return [message.content];
		if (Array.isArray(message.content)) {
			return message.content
				.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
				.map((part) => part.text);
		}
		return [];
	}
	if (message.role === "custom" && message.customType === "practice-thinking" && typeof message.content === "string") {
		return [message.content];
	}
	return [];
}

/** Extract deduplicated rooted file/folder paths attached in learner messages, in appearance order. */
export function extractAttachedPaths(messages: readonly LhMessage[]): string[] {
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const message of messages) {
		for (const text of collectTextFromMessage(message)) {
			for (const part of parseFilePaths(text)) {
				if (part.kind !== "path") continue;
				const trimmed = part.path.trim();
				if (!trimmed || seen.has(trimmed)) continue;
				seen.add(trimmed);
				paths.push(trimmed);
			}
		}
	}
	return paths;
}

function isDriveRoot(value: string): boolean {
	return /^[a-z]:[\\/]?$/i.test(value) || value === "/";
}

function stripTrailingSeparators(raw: string): string {
	if (raw === "/") return "/";
	if (/^[a-z]:[\\/]+$/i.test(raw)) return `${raw.slice(0, 2)}${raw[2] ?? "\\"}`;
	const trimmed = raw.replace(/[\\/]+$/, "");
	return trimmed || raw;
}

function splitParentAndBase(raw: string): { parent: string; base: string } {
	const cleaned = stripTrailingSeparators(raw);
	if (isDriveRoot(cleaned)) return { parent: cleaned, base: "" };
	const sepIdx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
	if (sepIdx < 0) return { parent: "", base: cleaned };
	if (sepIdx === 0) return { parent: "/", base: cleaned.slice(1) };
	if (sepIdx === 2 && /^[a-z]:/i.test(cleaned)) {
		return { parent: cleaned.slice(0, 3), base: cleaned.slice(3) };
	}
	return { parent: cleaned.slice(0, sepIdx), base: cleaned.slice(sepIdx + 1) };
}

function stripExtension(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(0, dot) : name;
}

function stepOutOfStudyNotesDir(folder: string): string {
	const { parent, base } = splitParentAndBase(folder);
	if (base === STUDY_NOTES_DIR_NAME && parent) {
		return stripTrailingSeparators(parent);
	}
	return stripTrailingSeparators(folder);
}

/** Derive the parent course directory and optional source filename stem from a rooted path without Node builtins. */
export function parentFolderOfPath(rawPath: string): { folder: string; sourceStem?: string } {
	const trimmed = rawPath.trim();
	if (!trimmed) return { folder: "" };
	if (isDirectoryReference(trimmed)) {
		return { folder: stepOutOfStudyNotesDir(trimmed) };
	}
	const { parent, base } = splitParentAndBase(trimmed);
	const folder = stepOutOfStudyNotesDir(parent || trimmed);
	const stem = stripExtension(base);
	return stem ? { folder, sourceStem: stem } : { folder };
}

/** Sanitize a study note filename (stem without `.md`) for Windows and POSIX filesystems. */
export function sanitizeNoteFileName(raw: string, fallback = STUDY_NOTES_DIR_NAME): string {
	const cleaned = raw
		.trim()
		.replace(/\.md$/i, "")
		.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-")
		.replace(/\s+/g, " ")
		.replace(/(?:-\s*)+-/g, "-")
		.replace(/^[-.\s]+|[-.\s]+$/g, "")
		.slice(0, 80)
		.replace(/[-.\s]+$/g, "");
	return cleaned || fallback;
}

/** Build a sanitized `.md` filename from a raw stem/title. */
export function toNoteFileName(raw: string, fallback = STUDY_NOTES_DIR_NAME): string {
	return `${sanitizeNoteFileName(raw, fallback)}.md`;
}

function normalizeSectionBody(value: string | readonly string[] | undefined): string {
	if (value === undefined) return "";
	if (typeof value === "string") return value.trim();
	return value
		.map((item) => item.trim())
		.filter(Boolean)
		.map((item) => (/^([-*]|\d+\.)\s/.test(item) ? item : `- ${item}`))
		.join("\n");
}

/** Format a clean, structured Markdown study note carrying hidden session provenance. */
export function formatLessonNoteMarkdown(input: NoteContentInput): string {
	const title = input.title.trim() || STUDY_NOTES_DIR_NAME;
	const lines: string[] = [
		`<!-- lh-chat-id: ${input.chatId} -->`,
		"",
		`# ${title}`,
		"",
		`- **更新时间**: ${input.updatedAt}`,
	];
	const files = (input.sourceFiles ?? []).map((f) => f.trim()).filter(Boolean);
	if (files.length > 0) {
		lines.push(`- **关联资料**: ${files.map((f) => `\`${f}\``).join(", ")}`);
	}
	const mastered = normalizeSectionBody(input.mastered);
	lines.push("", "## 核心知识点与已掌握内容", "", mastered || "（暂无记录）");

	const mistakes = normalizeSectionBody(input.mistakes);
	if (mistakes) {
		lines.push("", "## 易错点与薄弱环节", "", mistakes);
	}

	const keyTerms = normalizeSectionBody(input.keyTerms);
	if (keyTerms) {
		lines.push("", "## 关键术语与公式对照", "", keyTerms);
	}

	const handoff = input.handoffSummary.trim();
	lines.push("", "## 下次学习衔接摘要", "", handoff || "（已完成本节基础内容，可在下节直接延伸后续内容）");

	const extra = input.extraNotes?.trim();
	if (extra) {
		lines.push("", "## 补充说明", "", extra);
	}

	lines.push("");
	return lines.join("\n");
}

/** Parse the provenance marker from an existing study note header, or null if absent. */
export function extractChatIdFromNote(markdown: string): string | null {
	const match = NOTE_CHAT_ID_RE.exec(markdown);
	return match?.[1] ?? null;
}
