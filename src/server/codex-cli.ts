import { inspectCodexCliAuth } from "../agent/codex-cli/auth.ts";
import { getCodexCliModels } from "../agent/codex-cli/provider.ts";
import type { CodexCliStatus } from "../core/contracts/codex-cli.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { codexCliEnabled } from "./codex-cli-config.ts";
import { isTrustedMutationRequest } from "./study-notes.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function authorizedCodexRequest(request: Request): boolean {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	return Boolean(
		origin
			&& request.headers.get("x-learnharness-codex-cli") === "1"
			&& request.headers.get("sec-fetch-site") !== "cross-site"
			&& (supplied === null || supplied === origin),
	);
}

export function codexCliStatus(): CodexCliStatus {
	return inspectCodexCliAuth(getCodexCliModels().length);
}

export async function codexCliGetResponse(
	request: Request,
	inspect: () => CodexCliStatus = codexCliStatus,
	enabled: () => boolean = codexCliEnabled,
): Promise<Response> {
	if (request.method !== "GET" || !authorizedCodexRequest(request)) {
		return Response.json(
			{ error: "Codex OAuth checks require a same-origin LearnHarness request." },
			{ status: 403, headers: HEADERS },
		);
	}
	if (!enabled()) {
		return Response.json({ error: "Codex OAuth is disabled." }, { status: 403, headers: HEADERS });
	}
	return Response.json(inspect(), { headers: HEADERS });
}

export async function codexCliPutResponse(
	request: Request,
	deps: {
		readRecord?: typeof readSettings;
		writeRecord?: typeof writeSettings;
		trustedMutation?: (req: Request) => boolean;
	} = {},
): Promise<Response> {
	if (
		request.method !== "PUT"
		|| !authorizedCodexRequest(request)
		|| !(deps.trustedMutation ?? isTrustedMutationRequest)(request)
	) {
		return Response.json(
			{ error: "Codex OAuth settings require a trusted same-origin request." },
			{ status: 403, headers: HEADERS },
		);
	}
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body." }, { status: 400, headers: HEADERS });
	}
	if (
		!body
		|| typeof body !== "object"
		|| Array.isArray(body)
		|| typeof (body as Record<string, unknown>).enabled !== "boolean"
	) {
		return Response.json({ error: "enabled must be a boolean." }, { status: 400, headers: HEADERS });
	}
	const enabled = (body as { enabled: boolean }).enabled;
	const readRecord = deps.readRecord ?? readSettings;
	const writeRecord = deps.writeRecord ?? writeSettings;
	const record = readRecord() ?? { version: 1 };
	const stored = writeRecord({ ...record, codexCli: { enabled } });
	return Response.json({ settings: stored }, { headers: HEADERS });
}
