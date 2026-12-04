# macOS 本地部署指南（人工 / AI Agent 通用）

本指南适用于直接在 **macOS（Apple Silicon M1–M4 或 Intel）** 上构建并安装 `zh-v0.7.0` 中文社区版桌面端，无需 Apple 开发者证书，也不要求安装 Xcode 26。

> 如需交给 Claude Code / Antigravity / Cursor / Codex 等 AI Agent 自动执行，只需将本仓的 `zh-v0.7.0` 分支链接与「方式一」命令发给它即可。

---

## 环境前提

- **系统**：macOS（Apple Silicon 或 Intel）
- **工具**：`git`、`node`、`npm`（Node.js **>= 20**，推荐 22 / 24 / 26）

确认基础命令可用：

```bash
node -v && npm -v && git --version
```

---

## 方式一：一键免签名打包并安装桌面 App（推荐）

执行以下命令即可自动完成依赖安装、Next.js 生产构建、原生运行时自检、免签名 `.app`/`.dmg` 打包，并安装到 `/Applications/LearnHarness.app`（若无 `/Applications` 写权限则自动装入 `~/Applications/LearnHarness.app`）：

```bash
git clone -b zh-v0.7.0 https://github.com/cssn12333/learnharness.git
cd learnharness
bash scripts/deploy-mac.sh
```

脚本会自动处理以下 macOS 细节：
1. **芯片架构自动识别**：自动识别 `arm64`（含在 Rosetta 转译终端下运行 `x86_64` 的 Apple Silicon）或原生 Intel `x64`。
2. **免 Xcode 26 / 免苹果证书**：使用 `CSC_IDENTITY_AUTO_DISCOVERY=false` 进行本地 ad-hoc 签名，并自动回退到仓库自带高清图标 `build/icon.icns`。
3. **无损安装与权限清理**：使用 `ditto` 保留签名与符号链接写入 `/Applications/LearnHarness.app`，并执行 `xattr -cr` 清除隔离属性，避免首次启动触发 Gatekeeper 拦截。

### 常用参数

- **构建并自动打开**：`bash scripts/deploy-mac.sh --open`（也可在仓库内直接运行 `npm run deploy:mac`）
- **仅打包不安装**（只在 `dist/` 生成 `.app` 和 `.dmg`）：`bash scripts/deploy-mac.sh --build-only`（或 `npm run desktop:dist:mac-local`）
- **跳过重复装依赖**（已跑过 `npm ci && npm run plugins:setup` 时）：`bash scripts/deploy-mac.sh --skip-install-deps`
- **手动指定架构**：`bash scripts/deploy-mac.sh --arch arm64` 或 `--arch x64`

---

## 方式二：免打包直接从源码启动

如果只是临时体验或开发调试，可不打 `.dmg` 直接运行：

- **Electron 桌面窗口开发模式**（支持 ChatGPT OAuth 订阅登录）：
  ```bash
  git clone -b zh-v0.7.0 https://github.com/cssn12333/learnharness.git
  cd learnharness
  npm ci
  npm run plugins:setup
  npm run desktop:dev
  ```
- **纯浏览器 Web 模式**（访问 `http://localhost:3000`，支持 API Key、自定义中转端口、Claude Code CLI 与 Antigravity CLI）：
  ```bash
  git clone -b zh-v0.7.0 https://github.com/cssn12333/learnharness.git
  cd learnharness
  npm ci
  npm run plugins:setup
  npm run build
  npm start
  ```

---

## 安装后检查与常用功能说明

1. **安装位置与用户数据**
   - 应用路径：`/Applications/LearnHarness.app`（或 `~/Applications/LearnHarness.app`）
   - 用户配置、密钥与对话记录：`~/Library/Application Support/LearnHarness`（重装/覆盖升级会完整保留）
2. **中英双语切换与题目参考公式模式**
   - 打开 **设置 → 通用 → 界面语言**，或点击左侧边栏底部的 `中文 / EN` 一键切换。
   - 针对开卷/闭卷/附公式表不同科目，可在 **设置 → Agent → 题目参考公式**（或直接在输入框底部「公式」快捷按钮）切换 `关闭 / 公式表 / 开卷` 三档模式，支持全局默认与单对话独立覆盖。
3. **接入模型与 CLI**
   - **API Key / 自定义 OpenAI 兼容端点**：在 **设置 → 提供商** 填写 Google Gemini、OpenAI、Anthropic、OpenRouter 或自定义反代地址。
   - **ChatGPT 订阅 OAuth 登录**：桌面端（`.app` / `desktop:dev`）已通过 `electron.net.fetch` 走系统代理。
   - **Antigravity CLI（`agy`）与 Claude Code CLI**：会自动检测 `PATH`、`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 中的可执行文件，支持应用内查询配额、登录与登出。
   - **拉取最新 Gemini / GPT 模型**：在 **设置 → Agent → 模型目录** 点击「刷新模型目录」，会同步从 `pi.dev` 及已开启 CLI（如 `agy models`）拉取最新可用模型。
4. **Gatekeeper 提示排查**
   - 如果手动从 `dist/*.dmg` 拖入后系统提示「无法验证开发者」或「已损坏」，在终端执行一次：
     ```bash
     xattr -cr /Applications/LearnHarness.app
     ```
   - 若安装在用户目录则为 `xattr -cr ~/Applications/LearnHarness.app`。
