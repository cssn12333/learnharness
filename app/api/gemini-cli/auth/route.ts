import { geminiCliAuthResponse } from "@/src/server";

export async function POST(request: Request) {
	return geminiCliAuthResponse(request);
}
