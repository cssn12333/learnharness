import { claudeCodeAuthResponse } from "@/src/server";

export async function GET(request: Request) {
	return claudeCodeAuthResponse(request);
}

export async function POST(request: Request) {
	return claudeCodeAuthResponse(request);
}
