import {
	piSessionMirrorGetResponse,
	piSessionMirrorPostResponse,
	piSessionMirrorPutResponse,
} from "@/src/server";

export async function GET(request: Request) {
	return piSessionMirrorGetResponse(request);
}

export async function PUT(request: Request) {
	return piSessionMirrorPutResponse(request);
}

export async function POST(request: Request) {
	return piSessionMirrorPostResponse(request);
}
