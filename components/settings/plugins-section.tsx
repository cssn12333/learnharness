"use client";

import { useState } from "react";
import { ChevronRight, ExternalLink, FolderOpen, RefreshCw, Shield } from "lucide-react";
import { useT } from "@/components/i18n";
import { usePlugins } from "@/components/plugins";
import type { FrontendPlugin } from "@/components/plugin-manager";
import { Button } from "@/components/ui/button";
import { SettingsRow, SettingsSection } from "./controls";
import { PluginEnableControls } from "./plugin-enable-controls";
import { CatalogOperationStatus, CommunityPluginBrowser } from "./community-plugin-browser";
import { communitySource } from "@/src/core";

export const PLUGIN_TRUST_WARNING = "Community plugins run unreviewed third-party code. They are not sandboxed and can read or change local files, including your chats and credentials, and make network requests.";

export function PluginsSection({ onOpenSettings, origin = "community" }: { onOpenSettings?: (pluginId: string) => void; origin?: "core" | "community" }) {
	const t = useT();
	const { manager, snapshot } = usePlugins();
	const core = origin === "core";
	const allowed = snapshot.communityEnabled === true;
	const modeBusy = snapshot.loading || snapshot.communityChanging || (!allowed && (snapshot.refreshing || snapshot.plugins.some(plugin => plugin.busy)));
	const plugins = snapshot.plugins.filter(plugin => plugin.info.origin === origin);
	const installed = snapshot.loading ? <p role="status" className="text-xs text-muted-foreground">{t("Loading plugins…", "正在加载插件…")}</p>
		: plugins.length === 0 ? <p className="text-xs text-muted-foreground">{core ? t("No Core plugins available.", "暂无可用核心插件。") : t("No community plugins installed.", "尚未安装社区插件。")}</p>
			: plugins.map(plugin => <PluginRow key={plugin.info.id} plugin={plugin} onSettings={() => onOpenSettings?.(plugin.info.id)} />);
	return <SettingsSection title={core ? t("Core plugins", "核心插件") : t("Community plugins", "社区插件")} testid={core ? "section-core-plugins" : "section-plugins"}>
		{snapshot.error && snapshot.error !== snapshot.communityModeError && <p role="alert" className="text-xs text-destructive">{snapshot.error}</p>}
		{core ? installed : <div className="flex flex-col gap-3 [&>*:not(:last-child)]:border-b [&>*:not(:last-child)]:border-border/60 [&>*:not(:last-child)]:pb-4">
			<div>
				<div className={allowed ? undefined : "rounded-lg border border-border bg-muted/25 p-4"}>
					<PluginSettingsAction
						label={<span className="flex items-center gap-2">{!allowed && <Shield aria-hidden="true" className="size-4 text-muted-foreground" />}{t("Restricted mode", "受限模式")}</span>}
						hint={allowed ? t("Turn off community plugins without changing your saved choices.", "暂时停用社区插件，同时保留已保存的开关配置。") : t("Community plugins are off.", "社区插件已停用。")}>
						<Button variant={allowed ? "outline" : "default"} type="button" disabled={!manager || modeBusy} onClick={() => void manager?.setCommunityEnabled(!allowed)}>
							{allowed ? t("Turn on restricted mode", "开启受限模式") : t("Exit restricted mode", "退出受限模式")}
						</Button>
					</PluginSettingsAction>
					{!allowed && <div className="mt-3 space-y-1 border-t border-border/60 pt-3 font-prose text-sm leading-relaxed text-muted-foreground">
						<p>{t(PLUGIN_TRUST_WARNING, "社区插件运行未经过人工审查的第三方代码，没有沙盒隔离，可能会读写你的对话与凭据等本地文件或发起网络请求。")}</p>
						<p>{t("Exiting restricted mode resumes any plugins you previously enabled.", "退出受限模式后，将恢复此前已启用的社区插件。")}</p>
					</div>}
				</div>
				{snapshot.communityModeError && <div role="alert" className="mt-2 space-y-2 text-xs text-destructive"><p>{snapshot.communityModeError}</p><Button variant="outline" size="sm" disabled={!manager || snapshot.communityChanging} onClick={() => void manager?.setCommunityEnabled(false)}>{t("Retry saving Restricted mode", "重试保存受限模式")}</Button></div>}
				{(!allowed || snapshot.communityChanging) && snapshot.catalogOperation?.phase !== "success" && <CatalogOperationStatus operation={snapshot.catalogOperation} />}
			</div>
			{allowed && !snapshot.communityChanging && <BrowseControl onOpenSettings={onOpenSettings} />}
			<div className="space-y-3" data-testid="plugin-authoring-help">
				<h3 className="text-xs uppercase tracking-widest text-muted-foreground">{t("Build a plugin", "开发插件")}</h3>
				<PluginSettingsAction label={t("Authoring skill", "插件编写技能")} hint={t("Download the authoring skill for your coding agent.", "下载适用于您编程智能体的插件编写技能包。")}>
					<Button variant="outline" size="sm" asChild><a href="/plugin-authoring/learnharness-plugins.zip" download={`learnharness-plugins-${process.env.LH_VERSION ?? "authoring"}.zip`} data-testid="download-plugin-authoring">{t("Download authoring skill", "下载编写技能")}</a></Button>
				</PluginSettingsAction>
				{allowed && <details data-testid="plugin-install-help" className="group font-prose text-sm text-muted-foreground">
					<summary className="flex w-fit cursor-pointer list-none items-center gap-1 hover:text-foreground [&::-webkit-details-marker]:hidden"><ChevronRight aria-hidden="true" className="size-3 transition-transform group-open:rotate-90" /> {t("Manual installation", "手动安装插件")}</summary>
					<ol className="mt-2 list-decimal space-y-2 pl-5">
						<li>{t("Use the folder button next to Installed plugins on desktop, or find plugins/ inside your LearnHarness data folder.", "桌面端可点击下方“已安装插件”右侧的文件夹按钮打开目录，或在 LearnHarness 数据目录中找到 plugins/。")}</li>
						<li>{t(
							<>Copy or clone the plugin into a folder named for its plugin ID. A prebuilt plugin contains <code>dist/manifest.json</code>; follow the project’s build instructions if it doesn’t.</>,
							<>将插件复制或克隆到以其插件 ID 命名的文件夹中。预构建插件已包含 <code>dist/manifest.json</code>；若没有则按项目构建说明自行编译。</>,
						)}</li>
						<li>{t("Refresh Installed plugins, then enable the plugin if you trust it.", "刷新“已安装插件”列表，确认信任后再启用。")}</li>
						<li>{t(
							<>Restart LearnHarness after changing loaded code. Preserve the plugin’s <code>data/</code> when updating.</>,
							<>修改已加载的代码后请重启 LearnHarness。更新时注意保留插件同级的 <code>data/</code> 目录。</>,
						)}</li>
					</ol>
				</details>}
			</div>
			{allowed && !snapshot.communityChanging && <InstalledCommunityPlugins>{installed}</InstalledCommunityPlugins>}
		</div>}
	</SettingsSection>;
}

function PluginSettingsAction({ label, hint, children }: { label: React.ReactNode; hint: string; children: React.ReactNode }) {
	return <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
		<div className="min-w-0 font-prose">
			<div className="text-base font-semibold">{label}</div>
			<p className="text-sm text-muted-foreground">{hint}</p>
		</div>
		{children}
	</div>;
}

function InstalledCommunityPlugins({ children }: { children: React.ReactNode }) {
	const t = useT();
	const { manager, snapshot } = usePlugins();
	const openFolder = window.lh?.openPluginsFolder;
	const [folderError, setFolderError] = useState(false);
	return <div className="space-y-3" data-testid="group-installed-plugins">
		<div className="flex items-center justify-between gap-2">
			<h3 className="text-xs uppercase tracking-widest text-muted-foreground">{t("Installed plugins", "已安装插件")}</h3>
			<div className="flex items-center gap-1">
				<Button variant="ghost" size="icon-sm" aria-label={t("Refresh plugins", "刷新插件")} title={t("Refresh plugins", "刷新插件")} aria-busy={snapshot.refreshing}
					disabled={!manager || snapshot.refreshing || snapshot.plugins.some(plugin => plugin.busy)} onClick={() => void manager?.refresh()}>
					<RefreshCw aria-hidden="true" className={snapshot.refreshing ? "animate-spin" : undefined} />
				</Button>
				{openFolder && <Button variant="ghost" size="icon-sm" aria-label={t("Open plugins folder", "打开插件目录")} title={t("Open plugins folder", "打开插件目录")} onClick={() => {
					setFolderError(false);
					void openFolder().catch(() => setFolderError(true));
				}}><FolderOpen aria-hidden="true" /></Button>}
			</div>
		</div>
		{folderError && <p role="alert" className="font-prose text-sm text-destructive">{t("Could not open the plugins folder.", "无法打开插件目录。")}</p>}
		{snapshot.conflicts.map(conflict => <p role="alert" key={conflict.id} className="break-words font-prose text-sm text-destructive">{conflict.error}</p>)}
		{children}
	</div>;
}

// Off removes this subtree, including the open intent, even when the change
// originated in another window. Operation status lives in the window manager.
function BrowseControl({ onOpenSettings }: { onOpenSettings?: (pluginId: string) => void }) {
	const t = useT();
	const { manager, snapshot } = usePlugins();
	const [open, setOpen] = useState(false);
	return <div className="space-y-3">
		<PluginSettingsAction label={t("Community catalog", "社区插件市场")} hint={t("Find and install plugins made by the community.", "浏览并安装社区开发者提供的插件。")}>
			<Button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>{t("Browse", "浏览市场")}</Button>
		</PluginSettingsAction>
		{open ? <CommunityPluginBrowser onClose={() => setOpen(false)} operation={snapshot.catalogOperation} onInstall={offer => void manager?.installFromCatalog(offer)} onUninstall={plugin => void manager?.uninstallFromCatalog(plugin.info)} onOpenSettings={id => { setOpen(false); onOpenSettings?.(id); }} />
			: <CatalogOperationStatus operation={snapshot.catalogOperation} />}
	</div>;
}

function PluginRow({ plugin, onSettings }: { plugin: FrontendPlugin; onSettings: () => void }) {
	const t = useT();
	const { info } = plugin;
	const { manager, snapshot } = usePlugins();
	const name = info.manifest?.name ?? info.id;
	const community = info.origin === "community";
	const status = plugin.busy ? t("Saving…", "保存中…") : plugin.phase === "loading" ? t("Loading…", "加载中…") : undefined;
	const controls = <div className="flex shrink-0 items-center gap-2">
		{community && info.repository && <Button asChild variant="ghost" size="icon-sm">
			<a href={communitySource(info.repository)} target="_blank" rel="noreferrer" aria-label={t(`Catalog source for ${name}: ${info.repository}`, `${name} 市场来源：${info.repository}`)} title={info.repository}><ExternalLink aria-hidden="true" /></a>
		</Button>}
		{community && info.repository && <Button variant="outline" size="sm" aria-label={t(`Uninstall ${name}`, `卸载 ${name}`)} title={info.enabled ? t("Disable the plugin before uninstalling", "卸载前请先停用该插件") : t("Uninstall the build and keep its saved data", "仅卸载插件程序，保留已保存的数据")} disabled={!manager || !snapshot.catalogUninstallableIds?.includes(info.id) || snapshot.catalogOperation?.phase === "pending" || plugin.busy} onClick={() => void manager?.uninstallFromCatalog(info)}>{t("Uninstall", "卸载")}</Button>}
		<PluginEnableControls plugin={plugin} onSettings={onSettings} />
	</div>;
	const description = info.manifest?.description;
	return <div className="border-t border-border/60 pt-3" data-testid={`plugin-${info.id}`}>
		{community ? <div className="flex items-start justify-between gap-4">
			<div className="min-w-0 font-prose">
				<div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 break-words" data-testid="community-plugin-metadata">
					<span className="text-base font-semibold">{name}</span>
					{info.manifest && <span className="text-sm text-muted-foreground">v{info.manifest.version}</span>}
					{info.manifest?.author && <span className="text-sm text-muted-foreground">{info.manifest.author}</span>}
				</div>
				{description && <p className="mt-0.5 break-words text-sm text-muted-foreground">{description}</p>}
				{status && <p role="status" className="text-sm text-muted-foreground">{status}</p>}
			</div>
			{controls}
		</div> : <>
			<SettingsRow label={name} hint={plugin.busy ? t("Saving…", "保存中…") : plugin.error ? t("Error", "错误") : status ?? (info.enabled ? t("Enabled", "已启用") : t("Disabled", "已停用"))}>{controls}</SettingsRow>
			{description && <p className="mt-1 font-prose text-sm text-muted-foreground">{description}</p>}
		</>}
		{plugin.error && <p role="alert" className="mt-2 break-words text-xs text-destructive">{plugin.error}</p>}
	</div>;
}
