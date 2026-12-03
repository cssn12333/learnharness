import { geminiCliGetResponse, geminiCliPutResponse } from "@/src/server";

export async function GET(request: Request) {
	return geminiCliGetResponse(request);
}

export async function PUT(request: Request) {
	return geminiCliPutResponse(request);
}
