# action-cron-hub

**专治 GitHub Actions 定时任务「高峰期延迟、静默丢单、60 天被停用、通知刷屏、手机难查日志」的零成本 Cloudflare Worker 管家。**

[简体中文](./README.md) | [English](./README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-100%25_Free_Tier-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](./tsconfig.json)
[![Runtime Dependencies](https://img.shields.io/badge/Runtime_Deps-0-success)](./package.json)

<p align="left">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/XLHsy/action-cron-hub">
    <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" />
  </a>
  &nbsp;
  <a href="https://t.me/actioncronbot">
    <img src="https://img.shields.io/badge/Telegram-%E4%BD%93%E9%AA%8C_TG_%E9%83%A8%E7%BD%B2%E5%BC%95%E5%AF%BC%E5%8A%A9%E6%89%8B_@actioncronbot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram Guide Bot" />
  </a>
</p>

> **3 分钟免命令行上手**：可以先打开官方引导机器人 [**`@actioncronbot`**](https://t.me/actioncronbot) 浏览精选签到库、把中文时间转成 Cron、查看分步教程；再点上方按钮部署到你自己的免费 Cloudflare 账号 → 打开部署后的网址粘贴 `@BotFather` Bot Token 激活 → 点链接回 Telegram 点 `Start` 认主并自动扫描仓库纳管。

---

## 能解决什么问题？

使用 GitHub Actions 跑每日签到、数据同步、备份或巡检任务时，常见以下 6 个痛点：

| 常见痛点 | 原生 GitHub `on: schedule` | 简陋触发脚本 | **action-cron-hub** |
| :--- | :--- | :--- | :--- |
| **UTC 00:xx 高峰期排队延迟数小时甚至静默丢单** | ❌ 经常延迟/丢单 | ✅ 走 `workflow_dispatch` | ✅ **准点走 `workflow_dispatch` 秒级发车** |
| **多时区配置 & Cloudflare 免费版最多 5 个 Cron 限制** | ❌ 仅支持 UTC | ❌ 受限于 5 条规则 | ✅ **单心跳驱动无限个任务，原生支持 `Asia/Shanghai`** |
| **触发后没跑起来 / 偶发网络抖动报错** | ❌ 无人知晓 | ❌ 发完即忘 | ✅ **3 分钟漏跑自动补发 + `rerun-failed-jobs` 自动重试** |
| **多个仓库每天早上连响多条通知刷屏** | ❌ 各自为战 | ❌ 无状态追踪 | ✅ **等快慢任务全部跑完后发「N 合 1」汇总早报 + 提取关键结果** |
| **公开/Fork 仓库 60 天无提交被自动停用定时任务** | ❌ 静默停用 | ❌ 无法感知 | ✅ **每周自动巡检并调用官方 API 重新激活保活** |
| **出门在外想重跑任务或看报错原因** | ❌ 手机翻网页极难受 | ❌ 无交互 | ✅ **Telegram 按钮面板直接看日志、单跑、暂停/恢复** |

---

## 工作原理

```mermaid
flowchart LR
    CF["Cloudflare Cron<br/>(*/5 * * * *)"] --> Hub["action-cron-hub<br/>(Worker + KV 状态机)"]
    TG["Telegram 手机端<br/>(/panel /setup /logs)"] <-->|"Webhook (SHA-256 常量时间鉴权)"| Hub
    Hub -->|"1. 准点触发 workflow_dispatch"| GH["GitHub Actions<br/>(无限个私有/公开仓库)"]
    Hub -->|"2. 轮询状态 · 漏跑补发 · 失败重跑"| GH
    Hub -->|"3. 流式拉取关键日志 & 60 天防休眠"| GH
    Hub -->|"4. 快慢任务全结束后推送 N 合 1 战报"| TG
```

### 100% 运行在 Cloudflare 免费额度内
- **Worker 请求数**：`*/5 * * * *` 每天仅唤醒 `288` 次，占免费额度（100,000 次/天）的 **`0.28%`**。
- **KV 写入次数**：采用「滑动窗口 + 空闲零写入」状态机——没有任务触发时 **KV 写入为 `0`**，每天仅消耗约 `5~15` 次写入（占免费额度 1,000 次/天的 **`~1%`**）。
- **流式日志读取**：自动处理 GitHub Actions 日志 `302` 跳转 Azure Blob SAS 鉴权，并以 `64 KB` 环形流式窗口提取末尾关键输出，避免大日志撑爆内存。

---

## 方式一：3 分钟一键部署（无需本地命令行）

1. **向 `@BotFather` 申请机器人**：在 Telegram 打开 [@BotFather](https://t.me/BotFather) 发送 `/newbot`，复制生成的 `TG_BOT_TOKEN`。
2. **一键部署到 Cloudflare**：点击下方按钮登录 GitHub 与 Cloudflare，系统会自动克隆仓库、创建 `STATE_KV` 并上线到 `https://action-cron-hub.<你的子域>.workers.dev`：

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/XLHsy/action-cron-hub)

3. **网页 1 步激活**：用浏览器打开部署完成后的 Worker 网址，粘贴 `TG_BOT_TOKEN` 点击「⚡ 一键激活 Bot 并生成 TG 认主链接」，系统会自动注册 Webhook 与 `/` 菜单。
4. **回 Telegram 点 `Start` 认主并扫库**：点击页面给出的专属认主链接并在机器人里点 `Start`，永久绑定你为唯一管理员（初始化入口随之自动锁定关闭），随后自动弹出 `/setup` 向导：
   - **第 1 步**：按提示创建最小权限 GitHub Fine-grained PAT（仅勾选 `Actions: Read and write`），发给机器人后会立即用 **AES-256-GCM 加密**存入 KV 并**自动撤回销毁聊天明文**；
   - **第 2 步**：点 **「2️⃣ 自动扫描仓库纳管」**，无需手敲仓库名或 `.yml` 文件名，点一下仓库 → 选每日运行时间即可完成配置。

---

## 方式二：命令行部署（Wrangler CLI）

### 1. 准备 GitHub Fine-grained PAT
前往 GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**：
- **Repository access**：选择需要调度的仓库（或 All repositories）。
- **Repository permissions**：仅勾选 **`Actions` → `Read and write`**（`Metadata` 会自动设为 `Read-only`，无需代码读写权限）。

### 2. 克隆仓库并创建 Cloudflare KV
```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install

npx wrangler login
npx wrangler kv namespace create STATE_KV
```
将输出的 `id` 填入 [`wrangler.jsonc`](./wrangler.jsonc) 的 `kv_namespaces[0].id` 中。（可选：在 `vars.PAT_EXPIRES_AT` 填写 Token 到期日如 `"2027-03-01"`，到期前 14 天早报会自动提醒续期。）

### 3. 编辑任务清单 `jobs.config.json`
直接按北京时间（`Asia/Shanghai`）编写任务，无需手动换算 UTC：

```json
{
  "title": "📋 每日自动任务早报",
  "timezone": "Asia/Shanghai",
  "jobs": [
    {
      "id": "db-backup",
      "name": "数据库每日快照",
      "repo": "your-name/infra-backups",
      "workflow": "daily_backup.yml",
      "ref": "main",
      "cron": "30 8 * * *",
      "maxRetries": 1,
      "timeoutMinutes": 30,
      "keepAlive": true
    },
    {
      "id": "long-task",
      "name": "长耗时同步任务",
      "repo": "your-name/data-sync",
      "workflow": "sync.yml",
      "cron": "30 8 * * *",
      "inputs": {
        "target_minutes": "45"
      },
      "timeoutMinutes": 75
    }
  ]
}
```

> [!TIP]
> **目标仓库免写推送代码**：接入 `action-cron-hub` 后，各个目标仓库工作流只需保留 `on: workflow_dispatch:` 并将关键结果 `print` / `echo` 到标准输出即可——系统会自动过滤 GitHub Runner 噪音并提取输出合并为 1 条早报。
>
> **私有仓库隐私保护**：如果你 Fork 了公开仓库，不想把私有仓库名提交到 Git，可通过 TG `/setup` 扫库或在网页端添加任务（配置会存入你自己的 KV 键 `config:jobs`，自动优先读取 KV）。

### 4. 配置 Secrets 并部署
```bash
npx wrangler secret put GITHUB_PAT
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
npx wrangler secret put TG_WEBHOOK_SECRET
npx wrangler secret put TRIGGER_SECRET

npm run deploy
```

### 5. 注册 Telegram Webhook 与菜单
```bash
TG_BOT_TOKEN="你的BotToken" \
TG_WEBHOOK_SECRET="你设置的Webhook密钥" \
WORKER_URL="https://action-cron-hub.<你的子域名>.workers.dev" \
npm run register-webhook
```

---

## 方式三：交给 AI Agent 自动部署（Antigravity / Codex / Claude Code / Cursor）

本仓库根目录内置了面向 AI 编程助手的标准化自动部署手册 [`AGENTS.md`](./AGENTS.md)。直接把下面这段话复制发给你的 **Antigravity、Codex、Claude Code 或 Cursor**，Agent 会自动完成克隆、建 KV、部署上线、绑定 Webhook 并给出 Telegram 一键认主链接：

```text
请帮我把 https://github.com/XLHsy/action-cron-hub 部署到我的 Cloudflare 账号：请先阅读仓库根目录的 AGENTS.md，按里面的步骤自动创建 STATE_KV、完成部署，并引导我完成 Telegram Bot 绑定与认主。
```

---

## 日常配置与使用方式

### 1. Telegram 引导向导与按钮总控台
- 发送 `/setup`：绑定/更换 PAT、自动扫描 GitHub 仓库勾选纳管、切换时区、设置 PAT 到期提醒、导出/导入 JSON 备份。
- 发送 `/panel`（或 `/start`、`/status`）：呼出原地刷新的交互按钮面板，一键**实时同步、生成 N 合 1 战报、查末尾干净日志、单跑/全跑、暂停/恢复定时、60 天保活巡检**。

### 2. AI 自然语言改配置
直接在 Telegram 聊天框打字（或在 Web 控制台顶部输入），例如：
- `把 B站签到改到工作日早上 9 点 15`
- `暂停每日备份` / `恢复每日备份`
- `把 user/my-checkin 的 daily.yml 加进来每晚 10 点半跑，名字叫网盘签到`
- `我想配一个夸克网盘签到怎么弄？`

内置免费的中文自然语言解析引擎（亦可在 `/setup` 中可选绑定 DeepSeek / Gemini / OpenAI / SiliconFlow API Key 增强推理）。所有解析结果都会先弹出**变更预览卡片**，点击 **「✅ 确认应用变更」** 后才生效。

### 3. Web 可视化控制台 & 推荐签到广场
访问 Worker 根路径 `/`（或点 Telegram 面板底部的「🌐 打开可视化控制台 & 推荐签到广场」按钮免密直达）：
- **我的任务总控台**：可视化增删任务、自动扫库、AI 改配置、查日志、预览/推送早报。
- **推荐 Check-in 精选广场**（TG `/explore` 与 Web 双端同步）：汇集 `BiliBiliToolPro`、`Sitoi/dailycheckin`、`MihoyoBBSTools`、`Quark Auto Save`、`WeRead2Notion-Pro`、`Upptime` 等高星项目及免写推送 Workflow 模板，Fork 后一键接入。

### 常用指令速查

| 命令 | 说明 | 示例 |
| :--- | :--- | :--- |
| `/panel` / `/status` | 打开按钮总控面板 | `/panel` |
| `/setup` | 打开一站式配置向导（绑 PAT、扫库、时区、JSON 导入导出） | `/setup` |
| `/ai <自然语言>` | 解析自然语言配置意图（直接打字也可触发） | `/ai 暂停每日备份` |
| `/digest` | 立即拉取所有托管仓库最近一次运行日志生成 N 合 1 战报 | `/digest` |
| `/explore` | 在 Telegram 内浏览推荐 Check-in Actions 精选库 | `/explore` |
| `/run <id\|all> [k=v]` | 手动触发单个或全部任务，支持透传 `inputs` 参数 | `/run long-task target_minutes=15` |
| `/logs <id> [行数]` | 查看最近一次运行的干净末尾日志（默认 20 行，最高 50 行） | `/logs db-backup 30` |
| `/add` & `/remove` | 动态新增或移除托管任务（实时写入 KV） | `/add v2ex V2EX签到 user/repo wf.yml` |
| `/pause` & `/resume` | 暂停或恢复某任务的定时调度 | `/pause db-backup` |
| `/export` | 导出当前完整 JSON 配置备份 | `/export` |
| `/keepalive` | 立即巡检并唤醒因 60 天无提交被停用的工作流 | `/keepalive` |

---

## `jobs.config.json` 字段说明

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :---: | :--- |
| `id` | `string` | ✅ | - | 短别名（字母/数字/连字符），用于 `/run <id>`、`/logs <id>` |
| `name` | `string` | ✅ | - | 战报与面板中展示的名称 |
| `repo` | `string` | ✅ | - | GitHub 仓库路径，格式 `owner/repo` |
| `workflow` | `string` | ✅ | - | `.github/workflows/` 下的文件名（如 `daily.yml`）或数字 ID |
| `cron` | `string` | ✅ | - | 标准 5 段式 Cron（`分 时 日 月 周`），支持 `*/n`、`a-b`、`MON-FRI` |
| `timezone` | `string` | ❌ | 全局 `timezone` | 单任务独立 IANA 时区（如 `Asia/Shanghai`、`America/New_York`） |
| `ref` | `string` | ❌ | `"main"` | 触发分支或 Tag 名 |
| `inputs` | `Record<string, string>` | ❌ | - | 传给 `workflow_dispatch` 的默认参数字典 |
| `maxRetries` | `number` | ❌ | `1` | 运行失败/超时时自动调 `rerun-failed-jobs` 的次数 |
| `timeoutMinutes` | `number` | ❌ | `75` | 批次汇总最长等待分钟数 |
| `keepAlive` | `boolean` | ❌ | `true` | 是否参与每周 60 天防休眠巡检与自动唤醒 |
| `extractRegex` | `string` | ❌ | - | 可选正则表达式，仅提取匹配的重点日志行放入汇总早报 |
| `enabled` | `boolean` | ❌ | `true` | 静态开关（设为 `false` 则停用定时与 `all` 触发） |

---

## 可选：部署公开引导机器人（`BOT_MODE=guide`）

如需独立运行一个公开的 Telegram 部署引导机器人（完全无状态、无需绑定 KV，提供分步部署指引、Worker 网址体检、中文转 Cron 工具与精选库浏览，且自动销毁用户误发的密钥）：
1. 单独部署一个 Worker，设置普通变量 `BOT_MODE = "guide"`、`PUBLIC_REPO_URL = "https://github.com/XLHsy/action-cron-hub"`；
2. 设置 Secret：`TG_BOT_TOKEN`、`TG_WEBHOOK_SECRET`；
3. 注册菜单：
   ```bash
   BOT_MODE=guide TG_BOT_TOKEN="..." TG_WEBHOOK_SECRET="..." WORKER_URL="..." npm run register-webhook
   ```

---

## 本地运行与测试

```bash
npm run cf-typegen   # 根据 wrangler.jsonc 重新生成类型定义
npm run typecheck    # TypeScript 类型检查
npm test             # 运行全部 Vitest 单元测试
npm run dev          # 启动本地调试环境
```

## License

[MIT](./LICENSE)
