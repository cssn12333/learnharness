import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import type { ChatRecord, JobRecord } from "../core/contracts.ts";
import { chatStore } from "../store/chats.ts";
import { jobStore } from "../store/jobs.ts";
import {
	shouldAutoMirrorPi,
	syncAllChatsToPiSessions,
	type PiAllMirrorResult,
	type PiMirrorOptions,
} from "../store/pi-session-mirror.ts";
import { readSettings } from "../store/settings.ts";

const BOOT_SYNC_KEY = Symbol.for("lh.piMirrorBootSynced");
const JOBS_DIR = path.join(/* turbopackIgnore: true */ PATHS.data, "jobs");

export function loadAllChatsForPiMirror(
	store: Pick<typeof chatStore, "listChats" | "getChat"> = chatStore,
): ChatRecord[] {
	if (store === chatStore) {
		try {
			const files = fs.readdirSync(/* turbopackIgnore: true */ PATHS.chats).filter((f) => f.endsWith(".json"));
			const records: ChatRecord[] = [];
			for (const file of files) {
				const rec = store.getChat(file.slice(0, -5));
				if (rec) records.push(rec);
			}
			return records;
		} catch {
			return [];
		}
	}
	const summaries = store.listChats();
	const records: ChatRecord[] = [];
	for (const summary of summaries) {
		const rec = store.getChat(summary.id);
		if (rec) records.push(rec);
	}
	return records;
}

export function loadAllJobsForPiMirror(
	store: Pick<typeof jobStore, "getJob"> = jobStore,
): JobRecord[] {
	try {
		const files = fs.readdirSync(/* turbopackIgnore: true */ JOBS_DIR).filter((f) => f.endsWith(".json"));
		const jobs: JobRecord[] = [];
		for (const file of files) {
			const rec = store.getJob(file.slice(0, -5));
			if (rec?.usage) jobs.push(rec);
		}
		return jobs;
	} catch {
		return [];
	}
}

/** Idempotent one-time sync on server startup so historical chats and jobs are ready for CC Switch. */
export function syncPiSessionMirrorOnBoot(deps: {
	readRecord?: typeof readSettings;
	loadChats?: () => ChatRecord[];
	loadJobs?: () => JobRecord[];
	mirrorOptions?: PiMirrorOptions;
	force?: boolean;
} = {}): PiAllMirrorResult | null {
	const g = globalThis as Record<symbol, boolean | undefined>;
	if (!deps.force && g[BOOT_SYNC_KEY]) return null;
	try {
		const settings = (deps.readRecord ?? readSettings)();
		if (!shouldAutoMirrorPi(settings, deps.mirrorOptions?.env)) return null;
		const records = (deps.loadChats ?? (() => loadAllChatsForPiMirror()))();
		const jobs = deps.loadJobs ? deps.loadJobs() : deps.loadChats ? [] : loadAllJobsForPiMirror();
		const result = syncAllChatsToPiSessions(records, deps.mirrorOptions, jobs);
		if (!deps.force) g[BOOT_SYNC_KEY] = true;
		return result;
	} catch (error) {
		console.warn("[pi-session-mirror] boot sync failed:", error);
		return null;
	}
}
