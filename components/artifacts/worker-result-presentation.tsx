"use client";

import type { ReactNode } from "react";
import { CheckIcon, ChevronRight } from "lucide-react";
import { useT } from "@/components/i18n";
import { Hint } from "@/components/ui/hint";

/** Shared research/PDF completion grammar. The host owns the summary; only
 * the expanded body is replaceable by a plugin renderer. */
export function WorkerResultDetails({ heading, children, icon = <CheckIcon className="size-3.5" />, testId, headerTestId, headerTooltip, disclosure = "labels", viewLabel, hideLabel }: {
	heading: ReactNode;
	children: ReactNode;
	icon?: ReactNode;
	testId?: string;
	headerTestId?: string;
	headerTooltip?: string;
	/** Native brief labels remain the default; compact results opt into a chevron. */
	disclosure?: "labels" | "chevron";
	viewLabel?: string;
	hideLabel?: string;
}) {
	const t = useT();
	const summary = (
		<summary data-testid={headerTestId} className="relative flex cursor-pointer select-none list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
			{icon}
			{heading}
			{disclosure === "chevron" ? (
				<ChevronRight aria-hidden="true" className="size-3 shrink-0 opacity-50 transition-transform group-open:rotate-90" />
			) : <>
				<span className="ml-1 text-xs text-muted-foreground/70 group-open:hidden">{viewLabel ?? t("view brief", "查看摘要")}</span>
				<span className="ml-1 hidden text-xs text-muted-foreground/70 group-open:inline">{hideLabel ?? t("hide brief", "收起摘要")}</span>
			</>}
		</summary>
	);
	return (
		<details data-testid={testId} className="group w-full text-xs text-muted-foreground">
			{headerTooltip ? <Hint label={headerTooltip}>{summary}</Hint> : summary}
			<div className="mt-2">{children}</div>
		</details>
	);
}
