import { inspectGeminiAuth, launchGeminiLogin, logoutGeminiCli } from "../agent/gemini-cli/auth.ts";
import { inspectGeminiInstallation } from "../agent/gemini-cli/installation.ts";
import type { GeminiCliAuthStatus, GeminiCliStatus } from "../core/contracts/gemini-cli.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { initAuthEnv } from "./keys.ts";
import { geminiCliEnabled } from "./gemini-cli-config.ts";
import { isTrustedMutationRequest } from "./study-notes.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function authorizedGeminiRequest(request: Request): boolean {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	return Boolean(
		origin
			&& request.headers.get("x-learnharness-gemini-cli") === "1"
			&& request.headers.get("sec-fetch-site") !== "cross-site"
			&& (supplied === null || supplied === origin),
	);
}

export async function geminiCliInstallationStatus(deps: {
	inspect?: () => Promise<GeminiCliStatus>;
	inspectAuth?: () => GeminiCliAuthStatus;
} = {}): Promise<GeminiCliStatus> {
	initAuthEnv();
	const status = await (deps.inspect ?? inspectGeminiInstallation)();
	const auth = (deps.inspectAuth ?? inspectGeminiAuth)();
	return { ...status, auth };
}

export async function geminiCliGetResponse(
	request: Request,
	inspect: () => Promise<GeminiCliStatus> = geminiCliInstallationStatus,
	enabled: () => boolean = geminiCliEnabled,
): Promise<Response> {
	if (request.method !== "GET" || !authorizedGeminiRequest(request)) {
		return Response.json({ error: "Gemini CLI checks require a same-origin LearnHarness request." }, { status: 403, headers: HEADERS });
	}
	if (!enabled()) {
		return Response.json({ error: "Gemini CLI is disabled." }, { status: 403, headers: HEADERS });
	}
	return Response.json(await inspect(), { headers: HEADERS });
}

export async function geminiCliPutResponse(
	request: Request,
	deps: {
		readRecord?: typeof readSettings;
		writeRecord?: typeof writeSettings;
		trustedMutation?: (req: Request) => boolean;
	} = {},
): Promise<Response> {
	if (request.method !== "PUT" || !authorizedGeminiRequest(request) || !(deps.trustedMutation ?? isTrustedMutationRequest)(request)) {
		return Response.json({ error: "Gemini CLI settings require a trusted same-origin request." }, { status: 403, headers: HEADERS });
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
	const stored = writeRecord({ ...record, geminiCli: { enabled } });
	return Response.json({ settings: stored }, { headers: HEADERS });
}

export async function geminiCliAuthResponse(
	request: Request,
	deps: {
		enabled?: () => boolean;
		inspect?: () => Promise<GeminiCliStatus>;
		launchLogin?: typeof launchGeminiLogin;
		runLogout?: typeof logoutGeminiCli;
		trustedMutation?: (req: Request) => boolean;
	} = {},
): Promise<Response> {
	if (request.method !== "POST" || !authorizedGeminiRequest(request) || !(deps.trustedMutation ?? isTrustedMutationRequest)(request)) {
		return Response.json({ error: "Gemini CLI authentication requires a trusted same-origin request." }, { status: 403, headers: HEADERS });
	}
	if (!(deps.enabled ?? geminiCliEnabled)()) {
		return Response.json({ error: "Gemini CLI is disabled." }, { status: 403, headers: HEADERS });
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body." }, { status: 400, headers: HEADERS });
	}
	const action = body && typeof body === "object" && !Array.isArray(body)
		? (body as Record<string, unknown>).action
		: undefined;
	if (action !== "login" && action !== "logout") {
		return Response.json({ error: 'action must be "login" or "logout".' }, { status: 400, headers: HEADERS });
	}

	if (action === "logout") {
		const outcome = (deps.runLogout ?? logoutGeminiCli)();
		return Response.json(outcome, { status: outcome.ok ? 200 : 500, headers: HEADERS });
	}

	initAuthEnv();
	const status = await (deps.inspect ?? inspectGeminiInstallation)();
	if (status.state !== "meets-minimum") {
		return Response.json({ error: "Gemini CLI is not installed or needs an update.", status }, { status: 409, headers: HEADERS });
	}

	const outcome = (deps.launchLogin ?? launchGeminiLogin)();
	return Response.json(outcome, { status: outcome.ok ? 200 : 409, headers: HEADERS });
}
