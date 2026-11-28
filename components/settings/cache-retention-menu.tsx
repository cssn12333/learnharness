"use client";

import type { CacheRetention } from "@earendil-works/pi-ai";
import type { UiLocale } from "@/src/core";
import { useLocale } from "@/components/i18n";

const OPTIONS = [
	{
		value: undefined,
		compact: "default",
		compactZh: "默认",
		label: "Pi default",
		labelZh: "Pi 默认",
		description: "Leave the option unset. Pi’s normal behavior and environment override apply.",
		descriptionZh: "保留默认不设置，遵循 Pi 的默认策略与环境变量覆盖。",
	},
	{
		value: "none",
		compact: "not requested",
		compactZh: "不请求",
		label: "Don’t request caching",
		labelZh: "不请求缓存",
		description: "Pass Pi’s native none preference. Providers may still cache automatically.",
		descriptionZh: "向 Pi 传递 none 偏好；模型提供商仍可能自动启用缓存。",
	},
	{
		value: "short",
		compact: "short",
		compactZh: "短保留",
		label: "Short retention",
		labelZh: "短期缓存保留",
		description: "Pass Pi’s native short preference. The duration depends on the provider and model.",
		descriptionZh: "向 Pi 传递 short 偏好；实际保留时长取决于提供商与模型。",
	},
	{
		value: "long",
		compact: "long",
		compactZh: "长保留",
		label: "Long retention",
		labelZh: "长期缓存保留",
		description: "Pass Pi’s native long preference. Cache-write costs may be higher.",
		descriptionZh: "向 Pi 传递 long 偏好；缓存写入费用可能更高。",
	},
] as const;

export function cacheRetentionLabel(value: CacheRetention | undefined, locale: UiLocale = "en"): string {
	const item = OPTIONS.find((option) => option.value === value)!;
	return locale === "zh" ? `缓存：${item.compactZh}` : `Cache: ${item.compact}`;
}

export function CacheRetentionMenu({ value, onPick }: {
	value: CacheRetention | undefined;
	onPick: (value: CacheRetention | undefined) => void;
}) {
	const { locale, t } = useLocale();
	return <>
		<div className="border-b border-border px-2 pb-2">
			<p className="text-card-foreground">{t("Cache retention", "缓存保留策略")}</p>
			<p className="mt-1 text-muted-foreground">{t("Controls the cache-retention preference sent to Pi. Support and duration depend on the provider and model. This does not guarantee a cache hit.", "控制发送给 Pi 的提示词缓存保留偏好；支持情况与保留时长取决于提供商和模型，并不保证必然命中缓存。")}</p>
		</div>
		{OPTIONS.map((option) => <button
			key={option.value ?? "default"}
			type="button"
			data-testid={`cache-retention-option-${option.value ?? "default"}`}
			aria-pressed={value === option.value}
			onClick={() => onPick(option.value)}
			className={`rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted ${value === option.value ? "bg-muted/60" : ""}`}
		>
			<span className="flex justify-between gap-2 text-card-foreground"><span>{locale === "zh" ? option.labelZh : option.label}</span>{value === option.value && <span aria-hidden>✓</span>}</span>
			<span className="mt-1 block text-muted-foreground">{locale === "zh" ? option.descriptionZh : option.description}</span>
		</button>)}
	</>;
}
