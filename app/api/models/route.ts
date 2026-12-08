import {
	hasRefreshableConnectionProvider,
	initializeModelCatalog,
	modelCatalog,
	refreshConnectionCatalog,
	refreshModelCatalog,
} from "@/src/server";
import type { ModelCatalogRefreshOutcome, ModelCatalogRefreshResponse } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

/**
 * The model picker's data (model-control wave): pi-ai's configured-provider
 * catalog as client-safe DTOs — id/name/cost/context/modality plus each
 * model's supported thinking levels. Reads bundled and locally saved
 * metadata; the existing connection catalogs still refresh independently.
 */
export async function GET() {
	await refreshConnectionCatalog();
	return Response.json(modelCatalog(), { headers });
}

/** Only this explicit action may contact pi.dev. The API Proxy guards it. */
export async function POST() {
	initializeModelCatalog();
	const before = modelCatalog().models;
	let outcome: ModelCatalogRefreshOutcome | null = null;
	let remoteFailed = false;
	try {
		outcome = await refreshModelCatalog();
	} catch {
		remoteFailed = true;
	}
	await refreshConnectionCatalog(undefined, { force: true }).catch(() => {});
	const catalog = modelCatalog();
	const changed = JSON.stringify(catalog.models) !== JSON.stringify(before);
	if (remoteFailed) {
		if (!changed && !hasRefreshableConnectionProvider()) {
			return Response.json({ error: "Model catalog refresh failed" }, { status: 502, headers });
		}
		outcome = changed ? "updated" : "unchanged";
	} else if (changed) {
		outcome = "updated";
	} else if (outcome === "no-providers" && hasRefreshableConnectionProvider()) {
		outcome = "unchanged";
	}
	return Response.json({ outcome: outcome ?? "unchanged", catalog } satisfies ModelCatalogRefreshResponse, { headers });
}
