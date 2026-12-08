import * as fs from "node:fs";
import { PATHS } from "../../config.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { chatStore } from "../store/chats.ts";
import {
	shouldAutoMirrorPi,
	syncAllChatsToPiSessions,
	type PiAllMirrorResult,
	type PiMirrorOptions,
} from "../store/pi-session-mirror.ts";
import { readSettings } from "../store/settings.ts";

const BOOT_SYNC_KEY = Symbol.for("lh.piMirrorBootSynced");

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

/** Idempotent one-time sync on server startup so historical chats are ready for CC Switch. */
export function syncPiSessionMirrorOnBoot(deps: {
	readRecord?: typeof readSettings;
	loadChats?: () => ChatRecord[];
	mirrorOptions?: PiMirrorOptions;
	force?: boolean;
} = {}): PiAllMirrorResult | null {
	const g = globalThis as Record<symbol, boolean | undefined>;
	if (!deps.force && g[BOOT_SYNC_KEY]) return null;
	try {
		const settings = (deps.readRecord ?? readSettings)();
		if (!shouldAutoMirrorPi(settings, deps.mirrorOptions?.env)) return null;
		const records = (deps.loadChats ?? (() => loadAllChatsForPiMirror()))();
		const result = syncAllChatsToPiSessions(records, deps.mirrorOptions);
		if (!deps.force) g[BOOT_SYNC_KEY] = true;
		return result;
	} catch (error) {
		console.warn("[pi-session-mirror] boot sync failed:", error);
		return null;
	}
}
