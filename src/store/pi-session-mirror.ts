import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CallUsage, ChatRecord, JobRecord } from "../core/contracts.ts";
import type { UserSettings } from "../core/settings.ts";

const PI_TREE_ID_MAX_BYTES = 256;
const TEXT_SNIPPET_MAX_CHARS = 16_000;
const BASE64_IMAGE_URL_RE = /data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

export interface PiMirrorPathResolution {
	dir: string;
	layout: "flat" | "project";
}

export interface PiMirrorOptions {
	dir?: string;
	env?: Record<string, string | undefined>;
	homeDir?: string;
}

export interface PiChatMirrorResult {
	filePath: string;
	appended: number;
	skipped: boolean;
}

export interface PiAllMirrorResult {
	targetDir: string;
	chatsScanned: number;
	chatsUpdated: number;
	entriesAppended: number;
	errors: string[];
}

/** Validate entry IDs under CC Switch's Pi tree-ID constraints. */
export function isValidPiTreeId(id: string): boolean {
	if (!id || Buffer.byteLength(id, "utf8") > PI_TREE_ID_MAX_BYTES) return false;
	return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id);
}

/** Deterministically normalize an arbitrary identifier into a valid Pi tree ID. */
export function toValidPiTreeId(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
	if (isValidPiTreeId(cleaned) && cleaned.length <= 200) return cleaned;
	const hash = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12);
	const prefix = cleaned.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 180) || "entry";
	return `lh_${prefix}_${hash}`;
}

function expandTilde(value: string, homeDir: string): string {
	const trimmed = value.trim();
	if (trimmed === "~") return homeDir;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.join(/* turbopackIgnore: true */ homeDir, trimmed.slice(2));
	}
	return trimmed;
}

/** Resolve the session directory matching CC Switch's `providers/pi.rs` discovery precedence. */
export function resolvePiMirrorDir(options: PiMirrorOptions = {}): PiMirrorPathResolution {
	if (options.dir?.trim()) {
		return { dir: options.dir.trim(), layout: "flat" };
	}
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();

	const lhOverride = env.LH_PI_SESSION_MIRROR_DIR?.trim();
	if (lhOverride) {
		return { dir: path.resolve(lhOverride), layout: "flat" };
	}

	const sessionDirOverride = env.PI_CODING_AGENT_SESSION_DIR?.trim();
	if (sessionDirOverride) {
		const expanded = expandTilde(sessionDirOverride, homeDir);
		if (path.isAbsolute(expanded)) {
			return { dir: expanded, layout: "flat" };
		}
	}

	const agentDirOverride = env.PI_CODING_AGENT_DIR?.trim();
	const expandedAgent = agentDirOverride ? expandTilde(agentDirOverride, homeDir) : "";
	const agentDir = expandedAgent && path.isAbsolute(expandedAgent)
		? expandedAgent
		: path.join(/* turbopackIgnore: true */ homeDir, ".pi", "agent");

	return {
		dir: path.join(/* turbopackIgnore: true */ agentDir, "sessions", "learnharness"),
		layout: "project",
	};
}

/** Auto-mirroring defaults on outside automated test runs unless explicitly disabled. */
export function shouldAutoMirrorPi(
	settings?: UserSettings | null,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (env.LH_PI_SESSION_MIRROR === "0") return false;
	const nodeEnv = env.NODE_ENV ?? process.env.NODE_ENV;
	if (nodeEnv === "test" && !env.LH_PI_SESSION_MIRROR_DIR?.trim()) return false;
	return settings?.piSessionMirror?.enabled !== false;
}

export function splitPiModel(modelId: string): { provider: string; model: string } {
	const trimmed = modelId.trim();
	if (!trimmed) return { provider: "learnharness", model: "unknown" };
	const colon = trimmed.indexOf(":");
	if (colon === -1) return { provider: "learnharness", model: trimmed };
	const providerPart = trimmed.slice(0, colon).trim();
	const modelPart = trimmed.slice(colon + 1).trim();
	const provider = !providerPart || providerPart === "custom"
		? "learnharness"
		: `learnharness:${providerPart}`;
	return { provider, model: modelPart || "unknown" };
}

function normInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: 0;
}

function stepTokens(step: CallUsage): { input: number; output: number; cacheRead: number; cacheWrite: number } {
	return {
		input: normInt(step.inputTokens),
		output: normInt(step.outputTokens),
		cacheRead: normInt(step.cacheReadTokens),
		cacheWrite: normInt(step.cacheWriteTokens),
	};
}

function hasAnyBillableStep(record: ChatRecord): boolean {
	for (const turn of record.turns ?? []) {
		for (const step of turn.steps ?? []) {
			const t = stepTokens(step);
			if (t.input + t.output + t.cacheRead + t.cacheWrite > 0) return true;
		}
	}
	for (const ext of record.extractions ?? []) {
		for (const stage of [ext.stages?.extractor, ext.stages?.auditor]) {
			for (const step of stage?.steps ?? []) {
				const t = stepTokens(step);
				if (t.input + t.output + t.cacheRead + t.cacheWrite > 0) return true;
			}
		}
	}
	return false;
}

function sanitizeText(raw: string): string {
	return raw.replace(BASE64_IMAGE_URL_RE, "[attached image]").trim();
}

function truncateSnippet(text: string): string {
	if (text.length <= TEXT_SNIPPET_MAX_CHARS) return text;
	return `${text.slice(0, TEXT_SNIPPET_MAX_CHARS - 3)}...`;
}

function extractCleanText(content: unknown): string {
	if (typeof content === "string") {
		return truncateSnippet(sanitizeText(content));
	}
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string") {
			const cleaned = sanitizeText(rec.text);
			if (cleaned) parts.push(cleaned);
		} else if (rec.type === "image") {
			parts.push("[attached image]");
		}
	}
	return truncateSnippet(parts.join("\n"));
}

function toIsoTimestamp(value: unknown, fallbackIso: string): string {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return new Date(value).toISOString();
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	return fallbackIso;
}

function scanExistingMirror(filePath: string): {
	hasHeader: boolean;
	existingIds: Set<string>;
	lastTreeId: string | null;
	lastTitle: string | null;
	needsLeadingNewline: boolean;
} {
	const existingIds = new Set<string>();
	let hasHeader = false;
	let lastTreeId: string | null = null;
	let lastTitle: string | null = null;
	let needsLeadingNewline = false;

	if (!fs.existsSync(/* turbopackIgnore: true */ filePath)) {
		return { hasHeader, existingIds, lastTreeId, lastTitle, needsLeadingNewline };
	}

	const raw = fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf8");
	needsLeadingNewline = raw.length > 0 && !raw.endsWith("\n");

	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
		const obj = parsed as Record<string, unknown>;
		if (obj.type === "session") {
			hasHeader = true;
			continue;
		}
		if (obj.type === "title") continue;
		if (typeof obj.id === "string" && isValidPiTreeId(obj.id)) {
			existingIds.add(obj.id);
			lastTreeId = obj.id;
		}
		if (obj.type === "session_info" && typeof obj.name === "string") {
			lastTitle = obj.name;
		}
	}

	return { hasHeader, existingIds, lastTreeId, lastTitle, needsLeadingNewline };
}

/** Strictly append new Pi session entries for a chat without ever rewriting earlier lines. */
export function mirrorChatToPiSession(
	record: ChatRecord,
	options: PiMirrorOptions = {},
): PiChatMirrorResult {
	const { dir } = resolvePiMirrorDir(options);
	if (!isValidPiTreeId(record.id)) {
		return { filePath: "", appended: 0, skipped: true };
	}

	const filePath = path.join(/* turbopackIgnore: true */ dir, `${record.id}.jsonl`);
	const fileExists = fs.existsSync(/* turbopackIgnore: true */ filePath);
	if (!fileExists && !hasAnyBillableStep(record)) {
		return { filePath, appended: 0, skipped: true };
	}

	const state = scanExistingMirror(filePath);
	const lines: string[] = [];
	const fallbackIso = toIsoTimestamp(record.createdAt, new Date().toISOString());
	let lastId = state.lastTreeId;

	if (!state.hasHeader) {
		lines.push(JSON.stringify({
			type: "session",
			version: 3,
			id: record.id,
			timestamp: fallbackIso,
			cwd: "LearnHarness",
		}));
	}

	const cleanTitle = record.title.trim();
	if (cleanTitle && cleanTitle !== state.lastTitle) {
		const titleHash = createHash("sha256").update(cleanTitle, "utf8").digest("hex").slice(0, 12);
		const titleId = toValidPiTreeId(`lh_title_${titleHash}`);
		if (!state.existingIds.has(titleId)) {
			state.existingIds.add(titleId);
			lines.push(JSON.stringify({
				type: "session_info",
				id: titleId,
				parentId: lastId,
				timestamp: toIsoTimestamp(record.updatedAt, fallbackIso),
				name: cleanTitle,
			}));
			lastId = titleId;
		}
	}

	const assistantTextById = new Map<string, string>();
	const messages = record.messages ?? [];
	for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
		const raw = messages[msgIdx] as unknown as Record<string, unknown>;
		if (raw.role === "user") {
			const msgId = typeof raw.id === "string" && raw.id.trim()
				? raw.id
				: createHash("sha256").update(`${msgIdx}:${JSON.stringify(raw.content ?? "")}`, "utf8").digest("hex").slice(0, 12);
			const entryId = toValidPiTreeId(`lh_user_${msgId}`);
			const text = extractCleanText(raw.content);
			if (text && !state.existingIds.has(entryId)) {
				state.existingIds.add(entryId);
				lines.push(JSON.stringify({
					type: "message",
					id: entryId,
					parentId: lastId,
					timestamp: toIsoTimestamp(raw.timestamp, fallbackIso),
					message: {
						role: "user",
						content: [{ type: "text", text }],
					},
				}));
				lastId = entryId;
			}
		} else if (raw.role === "assistant" && typeof raw.id === "string") {
			const text = extractCleanText(raw.content);
			if (text) assistantTextById.set(raw.id, text);
		}
	}

	for (const turn of record.turns ?? []) {
		const { provider, model } = splitPiModel(turn.model);
		const turnIso = toIsoTimestamp(turn.at, fallbackIso);
		const tsMs = Date.parse(turnIso);
		const steps = turn.steps ?? [];
		for (let i = 0; i < steps.length; i++) {
			const tokens = stepTokens(steps[i]!);
			const totalTokens = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
			if (totalTokens <= 0) continue;
			const entryId = toValidPiTreeId(`lh_turn_${turn.id}_s${i}`);
			if (state.existingIds.has(entryId)) continue;
			state.existingIds.add(entryId);
			const text = i === steps.length - 1 ? assistantTextById.get(turn.messageId) : undefined;
			lines.push(JSON.stringify({
				type: "message",
				id: entryId,
				parentId: lastId,
				timestamp: turnIso,
				message: {
					role: "assistant",
					provider,
					model,
					stopReason: "stop",
					...(Number.isFinite(tsMs) ? { timestamp: tsMs } : {}),
					content: text ? [{ type: "text", text }] : [],
					usage: {
						input: tokens.input,
						output: tokens.output,
						cacheRead: tokens.cacheRead,
						cacheWrite: tokens.cacheWrite,
						totalTokens,
					},
				},
			}));
			lastId = entryId;
		}
	}

	for (const ext of record.extractions ?? []) {
		const extIso = toIsoTimestamp(ext.at, fallbackIso);
		const tsMs = Date.parse(extIso);
		const stages = [
			["extractor", ext.stages?.extractor],
			["auditor", ext.stages?.auditor],
		] as const;
		for (const [stageName, stageData] of stages) {
			const steps = stageData?.steps ?? [];
			if (steps.length === 0) continue;
			const { provider, model } = splitPiModel(stageData.model);
			for (let i = 0; i < steps.length; i++) {
				const tokens = stepTokens(steps[i]!);
				const totalTokens = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
				if (totalTokens <= 0) continue;
				const entryId = toValidPiTreeId(`lh_ext_${ext.startedAt}_${stageName}_s${i}`);
				if (state.existingIds.has(entryId)) continue;
				state.existingIds.add(entryId);
				lines.push(JSON.stringify({
					type: "message",
					id: entryId,
					parentId: lastId,
					timestamp: extIso,
					message: {
						role: "assistant",
						provider,
						model,
						stopReason: "stop",
						...(Number.isFinite(tsMs) ? { timestamp: tsMs } : {}),
						content: [],
						usage: {
							input: tokens.input,
							output: tokens.output,
							cacheRead: tokens.cacheRead,
							cacheWrite: tokens.cacheWrite,
							totalTokens,
						},
					},
				}));
				lastId = entryId;
			}
		}
	}

	if (lines.length === 0) {
		return { filePath, appended: 0, skipped: false };
	}

	fs.mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true });
	const prefix = state.needsLeadingNewline ? "\n" : "";
	fs.appendFileSync(/* turbopackIgnore: true */ filePath, `${prefix}${lines.join("\n")}\n`, "utf8");
	return { filePath, appended: lines.length, skipped: false };
}

/** Strictly append new Pi session entries for a background job without ever rewriting earlier lines. */
export function mirrorJobToPiSession(
	job: JobRecord,
	options: PiMirrorOptions = {},
): PiChatMirrorResult {
	const { dir } = resolvePiMirrorDir(options);
	if (!isValidPiTreeId(job.chatId) || !isValidPiTreeId(job.id) || !job.usage) {
		return { filePath: "", appended: 0, skipped: true };
	}

	const filePath = path.join(/* turbopackIgnore: true */ dir, `${job.chatId}.jsonl`);
	const state = scanExistingMirror(filePath);
	const lines: string[] = [];
	const fallbackIso = toIsoTimestamp(job.createdAt, new Date().toISOString());
	const jobIso = toIsoTimestamp(job.updatedAt, fallbackIso);
	const tsMs = Date.parse(jobIso);
	const { provider, model } = splitPiModel(job.usage.model);
	let lastId = state.lastTreeId;

	const emitHeaderIfNeeded = () => {
		if (state.hasHeader) return;
		state.hasHeader = true;
		lines.push(JSON.stringify({
			type: "session",
			version: 3,
			id: job.chatId,
			timestamp: fallbackIso,
			cwd: "LearnHarness",
		}));
	};

	const appendUsageLine = (entryId: string, tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }) => {
		const totalTokens = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
		if (totalTokens <= 0 || state.existingIds.has(entryId)) return;
		emitHeaderIfNeeded();
		state.existingIds.add(entryId);
		lines.push(JSON.stringify({
			type: "message",
			id: entryId,
			parentId: lastId,
			timestamp: jobIso,
			message: {
				role: "assistant",
				provider,
				model,
				stopReason: "stop",
				...(Number.isFinite(tsMs) ? { timestamp: tsMs } : {}),
				content: [],
				usage: {
					input: tokens.input,
					output: tokens.output,
					cacheRead: tokens.cacheRead,
					cacheWrite: tokens.cacheWrite,
					totalTokens,
				},
			},
		}));
		lastId = entryId;
	};

	const calls = job.usage.calls;
	if (Array.isArray(calls) && calls.length > 0) {
		for (let i = 0; i < calls.length; i++) {
			const call = calls[i];
			if (!call) continue;
			appendUsageLine(toValidPiTreeId(`lh_job_${job.id}_c${i}`), stepTokens(call));
		}
	} else if (job.status !== "running") {
		appendUsageLine(toValidPiTreeId(`lh_job_${job.id}_agg`), stepTokens({
			inputTokens: job.usage.inputTokens,
			outputTokens: job.usage.outputTokens,
			cacheReadTokens: job.usage.cacheReadTokens,
			cacheWriteTokens: job.usage.cacheWriteTokens,
			reasoningTokens: job.usage.reasoningTokens,
		}));
	}

	if (lines.length === 0) {
		return { filePath, appended: 0, skipped: !fs.existsSync(/* turbopackIgnore: true */ filePath) };
	}

	fs.mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true });
	const prefix = state.needsLeadingNewline ? "\n" : "";
	fs.appendFileSync(/* turbopackIgnore: true */ filePath, `${prefix}${lines.join("\n")}\n`, "utf8");
	return { filePath, appended: lines.length, skipped: false };
}

export function syncAllChatsToPiSessions(
	records: readonly ChatRecord[],
	options: PiMirrorOptions = {},
	jobs: readonly JobRecord[] = [],
): PiAllMirrorResult {
	const { dir } = resolvePiMirrorDir(options);
	const updatedChatIds = new Set<string>();
	let entriesAppended = 0;
	const errors: string[] = [];

	for (const record of records) {
		try {
			const res = mirrorChatToPiSession(record, { ...options, dir });
			if (res.appended > 0) {
				updatedChatIds.add(record.id);
				entriesAppended += res.appended;
			}
		} catch (error) {
			errors.push(`${record.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	for (const job of jobs) {
		try {
			const res = mirrorJobToPiSession(job, { ...options, dir });
			if (res.appended > 0) {
				updatedChatIds.add(job.chatId);
				entriesAppended += res.appended;
			}
		} catch (error) {
			errors.push(`${job.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	return {
		targetDir: dir,
		chatsScanned: records.length,
		chatsUpdated: updatedChatIds.size,
		entriesAppended,
		errors,
	};
}

export function countMirroredPiFiles(options: PiMirrorOptions = {}): { targetDir: string; mirroredFiles: number } {
	const { dir } = resolvePiMirrorDir(options);
	try {
		const entries = fs.readdirSync(/* turbopackIgnore: true */ dir, { withFileTypes: true });
		const mirroredFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).length;
		return { targetDir: dir, mirroredFiles };
	} catch {
		return { targetDir: dir, mirroredFiles: 0 };
	}
}
