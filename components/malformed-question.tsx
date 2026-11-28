"use client";

import { Button } from "@/components/ui/button";
import { useT } from "@/components/i18n";

/** Recovery belongs to the transcript, never the answer dock. The caller
 * only offers it for the current saved malformed batch, not failed/aborted
 * generations or historical attempts. */
export function MalformedQuestion({ onRetry, disabled, reason }: {
	onRetry?: () => void;
	disabled?: boolean;
	reason?: string;
}) {
	const t = useT();
	return (
		<div data-testid="malformed-question" className="my-2 rounded-xl border border-dashed bg-card/60 p-3 text-sm text-muted-foreground">
			<p>{t("This question could not be displayed.", "此问题暂时无法显示。")}{onRetry ? t(" Retry it or send a message to continue.", " 可点击重试，或发送消息继续。") : ""}</p>
			{onRetry && <Button type="button" variant="outline" size="xs" className="mt-2" disabled={disabled}
				title={reason ?? t("Requests a replacement from the model.", "向模型重新请求替换题目。")} data-testid="retry-malformed-question" onClick={onRetry}>
				{t("Retry question", "重试此题")}
			</Button>}
			{reason && <p className="mt-1 text-xs">{reason}</p>}
		</div>
	);
}
