"use client";

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { GeneralSettings, UiLocale } from "@/src/core";
import { notifySettingsSaved } from "@/components/settings-signal";

export const UI_LOCALE_EVENT = "learnharness:locale-change";

export interface TranslateFn {
	(en: string, zh: string): string;
	(en: ReactNode, zh: ReactNode): ReactNode;
}

export interface LocaleContextValue {
	locale: UiLocale;
	setLocale: (next: UiLocale, currentGeneral?: GeneralSettings) => Promise<boolean>;
	syncLocale: (next: UiLocale) => void;
	t: TranslateFn;
	saving: boolean;
}

/** Normalize persisted or untrusted locale values to "en" | "zh". */
export function normalizeUiLocale(value: unknown): UiLocale {
	return value === "zh" ? "zh" : "en";
}

/** Translate between English and Simplified Chinese strings or React nodes. */
export function trLocale(locale: UiLocale, en: string, zh: string): string;
export function trLocale(locale: UiLocale, en: ReactNode, zh: ReactNode): ReactNode;
export function trLocale(locale: UiLocale, en: ReactNode, zh: ReactNode): ReactNode {
	return locale === "zh" ? zh : en;
}

function defaultTranslate(en: string, zh: string): string;
function defaultTranslate(en: ReactNode, zh: ReactNode): ReactNode;
function defaultTranslate(en: ReactNode): ReactNode {
	return en;
}

// Standalone component tests render outside <LocaleProvider> and expect English.
const DEFAULT_CONTEXT: LocaleContextValue = {
	locale: "en",
	setLocale: async () => true,
	syncLocale: () => {},
	t: defaultTranslate,
	saving: false,
};

const LocaleContext = createContext<LocaleContextValue>(DEFAULT_CONTEXT);

export function LocaleProvider({
	initialLocale = "en",
	children,
}: {
	initialLocale?: UiLocale;
	children: ReactNode;
}) {
	const [locale, setLocaleState] = useState<UiLocale>(normalizeUiLocale(initialLocale));
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		setLocaleState(normalizeUiLocale(initialLocale));
	}, [initialLocale]);

	useEffect(() => {
		if (typeof document !== "undefined") {
			document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
		}
	}, [locale]);

	const syncLocale = useCallback((next: UiLocale) => {
		const normalized = normalizeUiLocale(next);
		setLocaleState(normalized);
		if (typeof window !== "undefined") {
			(window.lh as { setLocale?: (next: UiLocale) => void } | undefined)?.setLocale?.(normalized);
			window.dispatchEvent(new CustomEvent(UI_LOCALE_EVENT, { detail: { locale: normalized } }));
		}
	}, []);

	const setLocale = useCallback(
		async (next: UiLocale, currentGeneral?: GeneralSettings): Promise<boolean> => {
			const normalized = normalizeUiLocale(next);
			if (normalized === locale) return true;
			const previous = locale;
			syncLocale(normalized);
			setSaving(true);
			try {
				let baseGeneral: GeneralSettings = currentGeneral ? { ...currentGeneral } : {};
				if (currentGeneral === undefined) {
					const currentRes = await fetch("/api/settings", { cache: "no-store" });
					if (!currentRes.ok) {
						syncLocale(previous);
						return false;
					}
					const body = (await currentRes.json().catch(() => null)) as { settings?: { general?: GeneralSettings } | null } | null;
					if (!body || typeof body !== "object") {
						syncLocale(previous);
						return false;
					}
					if (body.settings?.general) baseGeneral = { ...body.settings.general };
				}
				const res = await fetch("/api/settings/general", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ ...baseGeneral, language: normalized }),
				});
				if (!res.ok) {
					syncLocale(previous);
					return false;
				}
				notifySettingsSaved("general");
				return true;
			} catch {
				syncLocale(previous);
				return false;
			} finally {
				setSaving(false);
			}
		},
		[locale, syncLocale],
	);

	const t = useCallback<TranslateFn>(
		((en: ReactNode, zh: ReactNode) => (locale === "zh" ? zh : en)) as TranslateFn,
		[locale],
	);

	return (
		<LocaleContext.Provider value={{ locale, setLocale, syncLocale, t, saving }}>
			{children}
		</LocaleContext.Provider>
	);
}

/** Access current UI locale, language switcher, and inline translator. */
export function useLocale(): LocaleContextValue {
	return useContext(LocaleContext);
}

/** Shorthand hook returning only the inline translator `t(en, zh)`. */
export function useT(): TranslateFn {
	return useContext(LocaleContext).t;
}
