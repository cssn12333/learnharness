import { codexCliGetResponse, codexCliPutResponse } from "@/src/server";

export async function GET(request: Request) {
	return codexCliGetResponse(request);
}

export async function PUT(request: Request) {
	return codexCliPutResponse(request);
}
