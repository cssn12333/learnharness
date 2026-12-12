import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import {
	STUDY_NOTES_DIR_NAME,
	bilingualTeachingEnabled,
	extractAttachedPaths,
	extractChatIdFromNote,
	formatLessonNoteMarkdown,
	parentFolderOfPath,
	placementOf,
	resolveConversationSpec,
	resolveRoleSpec,
	resolveSlot,
	sanitizeNoteFileName,
	sessionMarkdown,
	toNoteFileName,
	type StudyNoteInfo,
	type StudyNoteSaveResult,
	type StudyNoteStatus,
} from "../core/index.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { guardSourcePath, isWithin, resolvePolicy, type ResolvedFileAccessPolicy } from "../agent/tools/file-access.ts";
import { isSensitivePath } from "../agent/tools/fs-shared.ts";
import { desktopAPIAuthorized, subscriptionRequestOrigin } from "./desktop-access.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { providerKeyPresent } from "./keys.ts";
import { needsDynamicCatalogRefresh, refreshConnectionCatalog } from "./model-catalog.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";

export interface SaveLessonNoteInput {
	title?: string;
	filename?: string;
	targetDir?: string;
	mastered?: string | readonly string[];
	mistakes?: string | readonly string[];
	keyTerms?: string | readonly string[];
	handoffSummary?: string;
	extraNotes?: string;
	rawMarkdown?: string;
	mode?: "summary" | "transcript";
}

export interface StudyNoteDestination {
	dir: string;
	courseFolder: string | null;
	isCourseFolder: boolean;
	sourceStem?: string;
	sourceFiles: string[];
}

export type GenerateNoteOutcome =
	| ({ ok: true; status: 200 } & StudyNoteSaveResult)
	| { ok: false; status: 400 | 404 | 409 | 502; error: string };

const MAX_DISCOVERED_NOTES = 20;
const PROVENANCE_HEAD_BYTES = 512;

export function isTrustedMutationRequest(request: Request): boolean {
	const desktop = process.env.LH_DESKTOP_SERVER === "1" || Boolean(process.env.LH_DESKTOP_API_SECRET);
	if (desktop) return desktopAPIAuthorized(request.headers);
	const origin = request.headers.get("origin");
	if (!origin || origin === "null") return false;
	try {
		return origin === subscriptionRequestOrigin(request)
			&& (!request.headers.has("sec-fetch-site") || request.headers.get("sec-fetch-site") === "same-origin");
	} catch {
		return false;
	}
}

function expandHomePath(raw: string): string {
	const home = os.homedir();
	if (raw === "~") return home;
	if (raw.startsWith("~/") || raw.startsWith(`~${path.sep}`)) {
		return path.join(/* turbopackIgnore: true */ home, raw.slice(2));
	}
	return path.resolve(/* turbopackIgnore: true */ home, raw);
}

function stepOutOfStudyNotesDir(dir: string): string {
	const normalized = path.resolve(/* turbopackIgnore: true */ dir);
	if (path.basename(normalized) === STUDY_NOTES_DIR_NAME) {
		const parent = path.dirname(/* turbopackIgnore: true */ normalized);
		if (parent && parent !== normalized) return parent;
	}
	return normalized;
}

function sidebarFolderNameForChat(chatId: string): string | undefined {
	const org = stores.sourceOrganizationStore.read();
	const placed = placementOf(org, chatId);
	if (!placed?.folderId) return undefined;
	return org.folders.find((f) => f.id === placed.folderId)?.name;
}

function appFallbackNotesDir(chatId: string): string {
	const base = path.join(/* turbopackIgnore: true */ PATHS.data, "notes");
	const folderName = sidebarFolderNameForChat(chatId);
	return folderName ? path.join(/* turbopackIgnore: true */ base, sanitizeNoteFileName(folderName, "course")) : base;
}

function tryExistingDirCandidate(
	rawPath: string,
	policy: ResolvedFileAccessPolicy,
): { courseFolder: string; sourceStem?: string } | null {
	const expanded = expandHomePath(rawPath.trim());
	if (!expanded) return null;

	let courseFolder: string;
	let sourceStem: string | undefined;
	try {
		const stat = fs.statSync(/* turbopackIgnore: true */ expanded);
		if (stat.isDirectory()) {
			courseFolder = expanded;
		} else {
			courseFolder = path.dirname(/* turbopackIgnore: true */ expanded);
			sourceStem = path.parse(expanded).name || undefined;
		}
	} catch {
		const fallback = parentFolderOfPath(expanded);
		courseFolder = fallback.folder;
		sourceStem = fallback.sourceStem;
	}

	if (!courseFolder) return null;
	courseFolder = stepOutOfStudyNotesDir(courseFolder);

	try {
		if (!fs.statSync(/* turbopackIgnore: true */ courseFolder).isDirectory()) return null;
	} catch {
		return null;
	}

	const notesDir = path.join(/* turbopackIgnore: true */ courseFolder, STUDY_NOTES_DIR_NAME);
	if (isSensitivePath(courseFolder) || isSensitivePath(notesDir)) return null;

	try {
		const canonicalCourse = guardSourcePath(courseFolder, policy);
		if (isSensitivePath(canonicalCourse)) return null;
		const canonicalNotes = path.join(/* turbopackIgnore: true */ canonicalCourse, STUDY_NOTES_DIR_NAME);
		if (isSensitivePath(canonicalNotes)) return null;
		return { courseFolder: canonicalCourse, sourceStem };
	} catch {
		return null;
	}
}

export function resolveCourseNoteDestination(chatId: string, preferredDir?: string): StudyNoteDestination {
	const record = stores.chatStore.getChat(chatId);
	const attached = record ? extractAttachedPaths(record.messages) : [];
	const policy = resolvePolicy(fileAccessPolicy());
	const sourceFiles = attached.map((item) => path.basename(item.replace(/[\\/]+$/, "")) || item);

	const candidates = preferredDir?.trim() ? [preferredDir.trim(), ...attached] : attached;
	let firstStem: string | undefined;
	for (const candidate of candidates) {
		const parsed = parentFolderOfPath(candidate);
		if (!firstStem && parsed.sourceStem) firstStem = parsed.sourceStem;
		const resolved = tryExistingDirCandidate(candidate, policy);
		if (resolved) {
			return {
				dir: path.join(/* turbopackIgnore: true */ resolved.courseFolder, STUDY_NOTES_DIR_NAME),
				courseFolder: resolved.courseFolder,
				isCourseFolder: true,
				sourceStem: resolved.sourceStem ?? firstStem,
				sourceFiles,
			};
		}
	}

	return {
		dir: appFallbackNotesDir(chatId),
		courseFolder: null,
		isCourseFolder: false,
		sourceStem: firstStem,
		sourceFiles,
	};
}

function readProvenanceHead(filePath: string): string | null {
	try {
		const fd = fs.openSync(/* turbopackIgnore: true */ filePath, "r");
		try {
			const buf = Buffer.alloc(PROVENANCE_HEAD_BYTES);
			const bytesRead = fs.readSync(fd, buf, 0, PROVENANCE_HEAD_BYTES, 0);
			return buf.subarray(0, bytesRead).toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return null;
	}
}

function findExistingNoteForChat(dir: string, chatId: string): string | null {
	if (!fs.existsSync(/* turbopackIgnore: true */ dir)) return null;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(/* turbopackIgnore: true */ dir, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
		const fullPath = path.join(/* turbopackIgnore: true */ dir, entry.name);
		const head = readProvenanceHead(fullPath);
		if (head && extractChatIdFromNote(head) === chatId) {
			return fullPath;
		}
	}
	return null;
}

function resolveNoteFilePath(dir: string, chatId: string, baseStem: string): { filePath: string; existed: boolean } {
	const existing = findExistingNoteForChat(dir, chatId);
	if (existing) {
		return { filePath: existing, existed: true };
	}

	const stem = sanitizeNoteFileName(baseStem, STUDY_NOTES_DIR_NAME);
	let candidate = path.join(/* turbopackIgnore: true */ dir, toNoteFileName(stem));
	if (!fs.existsSync(/* turbopackIgnore: true */ candidate)) {
		return { filePath: candidate, existed: false };
	}

	const suffix = chatId.replace(/[^A-Za-z0-9_-]/g, "").slice(-6) || "note";
	candidate = path.join(/* turbopackIgnore: true */ dir, toNoteFileName(`${stem}-${suffix}`));
	let counter = 2;
	while (fs.existsSync(/* turbopackIgnore: true */ candidate)) {
		candidate = path.join(/* turbopackIgnore: true */ dir, toNoteFileName(`${stem}-${suffix}-${counter}`));
		counter++;
	}
	return { filePath: candidate, existed: false };
}

function writeUtf8Atomic(filePath: string, content: string): void {
	const dir = path.dirname(/* turbopackIgnore: true */ filePath);
	fs.mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true });
	const tmp = path.join(/* turbopackIgnore: true */ dir, `.lh-note-${randomUUID()}.tmp`);
	try {
		fs.writeFileSync(/* turbopackIgnore: true */ tmp, content, "utf8");
		try {
			fs.renameSync(/* turbopackIgnore: true */ tmp, filePath);
		} catch {
			fs.writeFileSync(/* turbopackIgnore: true */ filePath, content, "utf8");
		}
	} finally {
		if (fs.existsSync(/* turbopackIgnore: true */ tmp)) {
			try { fs.unlinkSync(/* turbopackIgnore: true */ tmp); } catch { /* ignore cleanup error */ }
		}
	}
}

export function writeLessonNote(chatId: string, input: SaveLessonNoteInput): StudyNoteSaveResult {
	const record = stores.chatStore.getChat(chatId);
	if (!record) throw new Error(`Unknown chat: ${chatId}`);

	const dest = resolveCourseNoteDestination(chatId, input.targetDir);
	const defaultTitle = input.title?.trim() || record.title || STUDY_NOTES_DIR_NAME;
	const baseStem = input.filename?.trim()
		|| (dest.sourceStem ? `${dest.sourceStem}-学习笔记` : defaultTitle);
	const { filePath, existed } = resolveNoteFilePath(dest.dir, chatId, baseStem);
	const updatedAt = new Date().toISOString();

	let content: string;
	if (input.rawMarkdown !== undefined) {
		const trimmed = input.rawMarkdown.trim();
		const provenance = `<!-- lh-chat-id: ${chatId} -->`;
		const body = extractChatIdFromNote(trimmed) === chatId
			? trimmed
			: `${provenance}\n\n${trimmed}`;
		content = `${body}\n`;
	} else {
		content = formatLessonNoteMarkdown({
			chatId,
			title: defaultTitle,
			updatedAt,
			sourceFiles: dest.sourceFiles,
			mastered: input.mastered ?? "",
			mistakes: input.mistakes,
			keyTerms: input.keyTerms,
			handoffSummary: input.handoffSummary ?? "",
			extraNotes: input.extraNotes,
		});
	}

	writeUtf8Atomic(filePath, content);
	return {
		ok: true,
		filePath,
		dir: dest.dir,
		isCourseFolder: dest.isCourseFolder,
		updated: existed,
		updatedAt,
		...(input.mode ? { mode: input.mode } : {}),
	};
}

function realPathOrLexical(rawPath: string): string {
	const resolved = path.resolve(/* turbopackIgnore: true */ rawPath);
	try {
		return fs.realpathSync.native(/* turbopackIgnore: true */ resolved);
	} catch {
		return resolved;
	}
}

export function discoverCourseNotesForChat(chatId: string): StudyNoteInfo[] {
	const record = stores.chatStore.getChat(chatId);
	if (!record) return [];
	const policy = resolvePolicy(fileAccessPolicy());
	const dirs = new Set<string>();

	for (const attached of extractAttachedPaths(record.messages)) {
		const resolved = tryExistingDirCandidate(attached, policy);
		if (resolved) {
			dirs.add(path.join(/* turbopackIgnore: true */ resolved.courseFolder, STUDY_NOTES_DIR_NAME));
		}
	}

	const appDir = appFallbackNotesDir(chatId);
	if (!isSensitivePath(appDir)) {
		dirs.add(path.resolve(/* turbopackIgnore: true */ appDir));
	}

	const allowedRoots = policy.restricted
		? [realPathOrLexical(PATHS.data), ...policy.folders.map((f) => realPathOrLexical(expandHomePath(f)))]
		: [];
	const found: Array<StudyNoteInfo & { mtimeMs: number }> = [];
	const seenFiles = new Set<string>();
	for (const dir of dirs) {
		if (!fs.existsSync(/* turbopackIgnore: true */ dir)) continue;
		if (isSensitivePath(dir)) continue;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(/* turbopackIgnore: true */ dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
			const fullPath = path.join(/* turbopackIgnore: true */ dir, entry.name);
			const canonical = realPathOrLexical(fullPath);
			if (policy.restricted && !allowedRoots.some((root) => isWithin(canonical, root))) {
				continue;
			}
			if (seenFiles.has(canonical)) continue;
			seenFiles.add(canonical);
			const head = readProvenanceHead(canonical);
			if (head && extractChatIdFromNote(head) === chatId) continue;
			try {
				const stat = fs.statSync(/* turbopackIgnore: true */ canonical);
				found.push({
					filePath: canonical,
					name: entry.name,
					updatedAt: stat.mtime.toISOString(),
					mtimeMs: stat.mtimeMs,
				});
			} catch { /* skip unreadable file */ }
		}
	}

	found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
	return found.slice(0, MAX_DISCOVERED_NOTES).map(({ mtimeMs: _m, ...info }) => info);
}

export function getStudyNoteStatus(chatId: string): StudyNoteStatus | null {
	const record = stores.chatStore.getChat(chatId);
	if (!record) return null;
	const dest = resolveCourseNoteDestination(chatId);
	const existingNotePath = findExistingNoteForChat(dest.dir, chatId);
	const priorNotes = discoverCourseNotesForChat(chatId);
	return {
		targetDir: dest.dir,
		isCourseFolder: dest.isCourseFolder,
		existingNotePath,
		priorNotesCount: priorNotes.length,
	};
}

function stripOuterMarkdownFence(text: string): string {
	const trimmed = text.trim();
	const match = trimmed.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
	return match?.[1] ? match[1].trim() : trimmed;
}

async function resolveSummaryEngine(chatId: string): Promise<{ engine?: PiEngine; missingOrError?: string }> {
	const settings = stores.settingsStore.readSettings();
	const record = stores.chatStore.getChat(chatId);
	const spec =
		resolveRoleSpec("extractor", settings) ??
		resolveConversationSpec(record?.settings, resolveSlot(settings?.models?.strong)) ??
		undefined;
	if (!spec) return {};
	if (needsDynamicCatalogRefresh(spec.provider)) {
		await refreshConnectionCatalog(spec.provider);
	}
	if (!providerKeyPresent(spec.provider)) return {};
	try {
		return { engine: piEngineForSpec(spec, true) };
	} catch (err) {
		return { missingOrError: err instanceof Error ? err.message : "The selected model is unavailable." };
	}
}

export async function generateAndSaveStudyNote(
	chatId: string,
	opts?: { engine?: PiEngine },
): Promise<GenerateNoteOutcome> {
	const record = stores.chatStore.getChat(chatId);
	if (!record) return { ok: false, status: 404, error: "Unknown chat" };
	if (isTurnRunning(chatId)) {
		return { ok: false, status: 409, error: "A turn is currently running in this session." };
	}

	const hasAssistantOutput = record.messages.some((m) => m.role === "assistant");
	const transcript = sessionMarkdown(record.messages, { title: record.title, anchors: false }).trim();
	if (!hasAssistantOutput || !transcript) {
		return { ok: false, status: 400, error: "No lesson content to save yet." };
	}

	const dest = resolveCourseNoteDestination(chatId);
	let engine = opts?.engine;
	if (!engine) {
		const resolved = await resolveSummaryEngine(chatId);
		if (resolved.missingOrError) {
			return { ok: false, status: 502, error: resolved.missingOrError };
		}
		engine = resolved.engine;
	}

	if (!engine) {
		const provenanceFallback = `<!-- lh-chat-id: ${chatId} -->\n\n${transcript}`;
		const saved = writeLessonNote(chatId, {
			title: record.title,
			rawMarkdown: provenanceFallback,
			mode: "transcript",
		});
		return { ...saved, status: 200 };
	}

	const effective = effectiveSettings();
	const bilingual = bilingualTeachingEnabled(effective);
	const planTitles = record.tree?.nodes.map((n) => `- ${n.title}${n.summary ? `：${n.summary}` : ""}`).join("\n");
	const languageGuidance = bilingual
		? "请使用简体中文撰写结构化学习笔记，并把课程原文中的英文专业术语、公式、变量名和关键题干表达原样保留（可在中文后附英文括号）。"
		: "Write clean structured Markdown notes matching the learner's session language and keeping technical terminology accurate.";

	const systemPrompt = [
		"You summarize a finished or in-progress LearnHarness tutoring/practice session into concise, high-signal Markdown study notes for future sessions.",
		languageGuidance,
		"Do NOT invent facts outside the session transcript.",
		"Use this exact Markdown structure:",
		"# <课程/主题标题>",
		`- **更新时间**: ${new Date().toISOString()}`,
		...(dest.sourceFiles.length ? [`- **关联资料**: ${dest.sourceFiles.map((f) => `\`${f}\``).join(", ")}`] : []),
		"## 核心知识点与已掌握内容",
		"## 易错点与薄弱环节",
		"## 关键术语与公式对照",
		"## 下次学习衔接摘要",
	].join("\n\n");

	const promptParts = [
		`Session title: ${record.title}`,
		...(dest.sourceFiles.length ? [`Attached materials: ${dest.sourceFiles.join(", ")}`] : []),
		...(planTitles ? [`Plan nodes:\n${planTitles}`] : []),
		`Session transcript:\n\n${transcript}`,
	];

	const steps: Array<{ inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number | undefined }> = [];
	try {
		const result = await runSubagent([], {
			role: "extractor",
			engine,
			systemPrompt,
			prompt: promptParts.join("\n\n---\n\n"),
			maxTurns: 1,
			chatId,
			onUsage: (u) => {
				steps.push({
					inputTokens: u.input,
					outputTokens: u.output,
					cacheReadTokens: u.cacheRead,
					cacheWriteTokens: u.cacheWrite,
					reasoningTokens: u.reasoning,
				});
			},
		});
		if (steps.length > 0) {
			const inputTokens = steps.reduce((sum, s) => sum + s.inputTokens, 0);
			const outputTokens = steps.reduce((sum, s) => sum + s.outputTokens, 0);
			const cacheReadTokens = steps.reduce((sum, s) => sum + s.cacheReadTokens, 0);
			const cacheWriteTokens = steps.reduce((sum, s) => sum + s.cacheWriteTokens, 0);
			if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens > 0) {
				const noteTurnId = `note_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
				try {
					stores.chatStore.appendTurnUsage(chatId, {
						id: noteTurnId,
						messageId: noteTurnId,
						at: new Date().toISOString(),
						model: `${engine.model.provider}:${engine.model.id}`,
						steps,
					});
				} catch { /* best-effort usage capture */ }
			}
		}
		const summary = stripOuterMarkdownFence(result.text);
		if (!summary) {
			return { ok: false, status: 502, error: "The model returned an empty study note." };
		}
		const saved = writeLessonNote(chatId, {
			title: record.title,
			rawMarkdown: summary,
			mode: "summary",
		});
		return { ...saved, status: 200 };
	} catch (err) {
		return {
			ok: false,
			status: 502,
			error: err instanceof Error ? err.message : "Failed to summarize study note.",
		};
	}
}
