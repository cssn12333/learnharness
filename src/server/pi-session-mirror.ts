import type { ChatRecord, JobRecord } from "../core/contracts.ts";
import {
	countMirroredPiFiles,
	syncAllChatsToPiSessions,
	type PiMirrorOptions,
} from "../store/pi-session-mirror.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { loadAllChatsForPiMirror, loadAllJobsForPiMirror, syncPiSessionMirrorOnBoot } from "./pi-session-mirror-boot.ts";
import { isTrustedMutationRequest } from "./study-notes.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

export { syncPiSessionMirrorOnBoot };

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function authorizedMirrorRequest(request: Request): boolean {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	return Boolean(
		origin
			&& request.headers.get("x-learnharness-pi-mirror") === "1"
			&& request.headers.get("sec-fetch-site") !== "cross-site"
			&& (supplied === null || supplied === origin),
	);
}

export async function piSessionMirrorGetResponse(
	request: Request,
	deps: {
		readRecord?: typeof readSettings;
		mirrorOptions?: PiMirrorOptions;
	} = {},
): Promise<Response> {
	if (request.method !== "GET" || !authorizedMirrorRequest(request)) {
		return Response.json({ error: "Pi session mirror requires a same-origin LearnHarness request." }, { status: 403, headers: HEADERS });
	}
	const settings = (deps.readRecord ?? readSettings)();
	const enabled = settings?.piSessionMirror?.enabled !== false;
	const { targetDir, mirroredFiles } = countMirroredPiFiles(deps.mirrorOptions);
	return Response.json({ enabled, targetDir, mirroredFiles }, { headers: HEADERS });
}

export async function piSessionMirrorPutResponse(
	request: Request,
	deps: {
		readRecord?: typeof readSettings;
		writeRecord?: typeof writeSettings;
		loadChats?: () => ChatRecord[];
		loadJobs?: () => JobRecord[];
		mirrorOptions?: PiMirrorOptions;
		trustedMutation?: (req: Request) => boolean;
	} = {},
): Promise<Response> {
	if (request.method !== "PUT" || !authorizedMirrorRequest(request) || !(deps.trustedMutation ?? isTrustedMutationRequest)(request)) {
		return Response.json({ error: "Pi session mirror settings require a trusted same-origin request." }, { status: 403, headers: HEADERS });
	}
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body." }, { status: 400, headers: HEADERS });
	}
	if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as Record<string, unknown>).enabled !== "boolean") {
		return Response.json({ error: "enabled must be a boolean." }, { status: 400, headers: HEADERS });
	}
	const enabled = (body as { enabled: boolean }).enabled;
	const readRecord = deps.readRecord ?? readSettings;
	const writeRecord = deps.writeRecord ?? writeSettings;
	const record = readRecord() ?? { version: 1 };
	const stored = writeRecord({ ...record, piSessionMirror: { enabled } });
	const sync = enabled
		? syncAllChatsToPiSessions(
			(deps.loadChats ?? (() => loadAllChatsForPiMirror()))(),
			deps.mirrorOptions,
			deps.loadJobs ? deps.loadJobs() : deps.loadChats ? [] : loadAllJobsForPiMirror(),
		)
		: undefined;
	const { targetDir, mirroredFiles } = countMirroredPiFiles(deps.mirrorOptions);
	return Response.json({
		enabled,
		settings: stored,
		targetDir,
		mirroredFiles,
		...(sync ? { sync } : {}),
	}, { headers: HEADERS });
}

export async function piSessionMirrorPostResponse(
	request: Request,
	deps: {
		loadChats?: () => ChatRecord[];
		loadJobs?: () => JobRecord[];
		mirrorOptions?: PiMirrorOptions;
		trustedMutation?: (req: Request) => boolean;
	} = {},
): Promise<Response> {
	if (request.method !== "POST" || !authorizedMirrorRequest(request) || !(deps.trustedMutation ?? isTrustedMutationRequest)(request)) {
		return Response.json({ error: "Pi session mirror sync requires a trusted same-origin request." }, { status: 403, headers: HEADERS });
	}
	const sync = syncAllChatsToPiSessions(
		(deps.loadChats ?? (() => loadAllChatsForPiMirror()))(),
		deps.mirrorOptions,
		deps.loadJobs ? deps.loadJobs() : deps.loadChats ? [] : loadAllJobsForPiMirror(),
	);
	const { mirroredFiles } = countMirroredPiFiles(deps.mirrorOptions);
	return Response.json({ ok: true, ...sync, mirroredFiles }, { headers: HEADERS });
}
