import {
	generateAndSaveStudyNote,
	getStudyNoteStatus,
	isTrustedMutationRequest,
} from "@/src/server";

export async function GET(
	_req: Request,
	{ params }: { params: Promise<{ id: string }> },
): Promise<Response> {
	const { id } = await params;
	const status = getStudyNoteStatus(id);
	if (!status) {
		return Response.json({ error: "Unknown chat" }, { status: 404 });
	}
	return Response.json(status);
}

export async function POST(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
): Promise<Response> {
	if (!isTrustedMutationRequest(req)) {
		return Response.json(
			{ error: "Study note mutation requires a trusted same-origin request." },
			{ status: 403 },
		);
	}
	const { id } = await params;
	const outcome = await generateAndSaveStudyNote(id);
	if (!outcome.ok) {
		return Response.json({ error: outcome.error }, { status: outcome.status });
	}
	const { status: _status, ...payload } = outcome;
	return Response.json(payload);
}
