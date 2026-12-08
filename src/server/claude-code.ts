import { isClaudeLoginPending, cancelClaudeAuthLogin, currentClaudeLoginUrl, readClaudeAuthStatus, runClaudeAuthLogout, startClaudeAuthLogin } from "../agent/claude-code/auth.ts";
import { getClaudeBinary } from "../agent/claude-code/binary.ts";
import { inspectClaudeInstallation } from "../agent/claude-code/installation.ts";
import type { ClaudeCodeAuthStatus, ClaudeCodeStatus } from "../core/contracts/claude-code.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { claudeCodeEnabled } from "./claude-code-config.ts";
import { isTrustedMutationRequest } from "./study-notes.ts";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function authorizedClaudeRequest(request: Request): boolean {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	if (!origin
		|| request.headers.get("x-learnharness-claude-code") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return false;
	}
	return true;
}

/** The Settings status seam: initialize provenance before any child env is copied. */
export async function claudeCodeInstallationStatus(deps: {
	findBinary?: () => string | null;
	inspect?: (findBinary?: () => string | null) => Promise<ClaudeCodeStatus>;
	readAuth?: (binary: string) => Promise<ClaudeCodeAuthStatus | null>;
	loginPending?: () => boolean;
} = {}): Promise<ClaudeCodeStatus> {
	initAuthEnv();
	const findBinary = deps.findBinary ?? getClaudeBinary;
	const inspect = deps.inspect ?? inspectClaudeInstallation;
	const status = await inspect(findBinary);
	if (status.state !== "meets-minimum") return status;
	const binary = findBinary();
	if (!binary) return status;
	const readAuth = deps.readAuth ?? readClaudeAuthStatus;
	const auth = await readAuth(binary).catch(() => null);
	if (!auth) return status;
	const pending = (deps.loginPending ?? isClaudeLoginPending)();
	return {
		...status,
		auth: {
			...auth,
			...(pending ? { loginPending: true } : {}),
		},
	};
}

/** Same-origin browser intent, not user authentication. No CORS grants.
 * A public/shared server still requires its own access-control boundary. */
export async function claudeCodeInstallationResponse(
	request: Request,
	inspect = claudeCodeInstallationStatus,
	enabled = claudeCodeEnabled,
): Promise<Response> {
	if (request.method !== "GET" || !authorizedClaudeRequest(request)) {
		return Response.json({ error: "Claude Code checks require a same-origin LearnHarness request." }, { status: 403, headers: HEADERS });
	}
	if (!enabled()) return Response.json({ error: "Claude Code is disabled." }, { status: 403, headers: HEADERS });
	return Response.json(await inspect(), { headers: HEADERS });
}

export async function claudeCodeAuthResponse(
	request: Request,
	deps: {
		enabled?: () => boolean;
		findBinary?: () => string | null;
		inspect?: (findBinary?: () => string | null) => Promise<ClaudeCodeStatus>;
		readAuth?: (binary: string) => Promise<ClaudeCodeAuthStatus | null>;
		startLogin?: typeof startClaudeAuthLogin;
		runLogout?: typeof runClaudeAuthLogout;
		cancelLogin?: () => boolean;
		loginPending?: () => boolean;
		loginUrl?: () => string | undefined;
		trustedMutation?: (req: Request) => boolean;
	} = {},
): Promise<Response> {
	const method = request.method.toUpperCase();
	if (!["GET", "POST"].includes(method) || !authorizedClaudeRequest(request)) {
		return Response.json({ error: "Claude Code authentication requires a same-origin LearnHarness request." }, { status: 403, headers: HEADERS });
	}
	if (method === "POST" && !(deps.trustedMutation ?? isTrustedMutationRequest)(request)) {
		return Response.json({ error: "Claude Code authentication requires a trusted same-origin request." }, { status: 403, headers: HEADERS });
	}
	if (!(deps.enabled ?? claudeCodeEnabled)()) {
		return Response.json({ error: "Claude Code is disabled." }, { status: 403, headers: HEADERS });
	}

	initAuthEnv();
	const findBinary = deps.findBinary ?? getClaudeBinary;
	const binary = findBinary();
	const status = await (deps.inspect ?? inspectClaudeInstallation)(() => binary);
	if (!binary || status.state !== "meets-minimum") {
		return Response.json({ error: "Claude Code CLI is not installed or needs an update.", status }, { status: 409, headers: HEADERS });
	}

	const readAuth = deps.readAuth ?? readClaudeAuthStatus;
	const pendingFn = deps.loginPending ?? isClaudeLoginPending;

	if (method === "GET") {
		const auth = (await readAuth(binary).catch(() => null)) ?? { loggedIn: false, authMethod: "none" };
		const pending = pendingFn();
		const authUrl = pending ? (deps.loginUrl ?? currentClaudeLoginUrl)() : undefined;
		return Response.json({
			ok: true,
			auth: { ...auth, ...(pending ? { loginPending: true } : {}) },
			...(authUrl ? { authUrl } : {}),
		}, { headers: HEADERS });
	}

	let parsedBody: unknown;
	try {
		parsedBody = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body." }, { status: 400, headers: HEADERS });
	}
	const parsedRecord = parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
		? (parsedBody as Record<string, unknown>)
		: null;
	const action = parsedRecord?.action;
	const force = parsedRecord?.force === true;
	if (action !== "login" && action !== "logout" && action !== "cancel") {
		return Response.json({ error: 'action must be "login", "logout", or "cancel".' }, { status: 400, headers: HEADERS });
	}

	if (action === "cancel") {
		const cancelled = (deps.cancelLogin ?? cancelClaudeAuthLogin)();
		const auth = (await readAuth(binary).catch(() => null)) ?? { loggedIn: false, authMethod: "none" };
		return Response.json({ ok: true, cancelled, auth }, { headers: HEADERS });
	}

	if (action === "logout") {
		const result = await (deps.runLogout ?? runClaudeAuthLogout)(binary, { readStatus: readAuth });
		return Response.json(result, { status: result.ok ? 200 : 500, headers: HEADERS });
	}

	const result = await (deps.startLogin ?? startClaudeAuthLogin)(binary, { readStatus: readAuth, force });
	return Response.json(result, { status: result.ok ? 200 : result.cancelled ? 499 : 409, headers: HEADERS });
}
