# action-cron-hub

[简体中文](./README.md) | [English](./README.en.md)

GitHub 的定时任务会晚、会丢。公开仓库 60 天没动静，还会被关掉。

这个 Worker 到点直接调用 `workflow_dispatch`，不进那条队列。
你要盯的几个仓库跑完，Telegram 里只来一条：成了几个，挂了哪个，挂的可以点重跑。

适合已经有 workflow、只是不想再靠 `schedule` 的人。
不会替你绕过 GitHub 的使用限制。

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
    <img src="https://img.shields.io/badge/Telegram-%E6%89%93%E5%BC%80_TG_%E5%BC%95%E5%AF%BC%E5%8A%A9%E6%89%8B_@actioncronbot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram Guide Bot" />
  </a>
</p>

---

## 部署

部署时设一把口令，再填 PAT。PAT 只需要 Actions 读写。

### 方式一：发给 AI Agent 一句话全自动部署（推荐）

仓库根目录内置了标准化自动部署手册 [`AGENTS.md`](./AGENTS.md)。直接复制下面这句话发给 **Antigravity、Codex、Claude Code 或 Cursor**，由 AI 自动完成创建 `STATE_KV`、部署上线、扫描纳管仓库与 Telegram 绑定：

```text
请帮我把 https://github.com/XLHsy/action-cron-hub 部署到我的 Cloudflare 账号：请先阅读仓库根目录的 AGENTS.md，自动创建 STATE_KV、完成部署，并引导我完成仓库纳管与可选的 Telegram Bot 绑定。
```

### 方式二：3 步网页一键部署（无需本地安装任何工具）

1. **点击一键部署**：点击上方 **`Deploy to Cloudflare`** 按钮（登录 GitHub 与 Cloudflare 后自动克隆仓库；`wrangler.jsonc` 中的 `STATE_KV` 不写 `id`，部署时由 Cloudflare 自动创建并绑定）。  
   *（也可先点开 Telegram 引导助手 [**`@actioncronbot`**](https://t.me/actioncronbot) 逛精选签到库、转换 Cron 或做部署后网址体检。）*
2. **同页填入密钥**：用浏览器打开刚部署好的 `https://action-cron-hub.<你的子域>.workers.dev`：
   - 在 Cloudflare 控制台 → Workers → `action-cron-hub` → **Settings → Variables and Secrets** 添加类型为 **Secret** 的 `ENC_KEY`（任意 32 位随机字符，独立保存于 Wrangler Secret，不进 KV）；
   - 填 **初始化令牌**（防止他人抢先初始化）：在同处添加 `SETUP_TOKEN` Secret 自定义，或在 Workers → **Logs** 中查找首次点击激活后打印的 `setup_token` 日志；
   - 贴入 **GitHub Fine-grained PAT**（仅需勾选 `Actions: Read and write`）；
   - **Telegram Bot Token 可同时填入，也可直接留空跳过**（不填可直接用网页总控台，后续随时可在面板内补绑；若只填 Bot Token 也可全程在 Telegram `/setup` 内完成配置）。
3. **复选框一键批量纳管**：点击激活后，当页自动扫描出你账号下的全部工作流（自动排除 CI/构建脚本并默认勾选日常任务），点一下 **「🚀 一键批量纳管」** 即可一次导入全部仓库！

<details>
<summary><b>方式三：使用 Wrangler CLI 命令行部署（点击展开）</b></summary>

#### 1. 准备 GitHub Fine-grained PAT
前往 GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**，选择目标仓库，在 **Repository permissions** 中仅勾选 **`Actions` → `Read and write`**。

#### 2. 克隆仓库并创建 Cloudflare KV
```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install

npx wrangler login
```
无需手动创建 KV：[`wrangler.jsonc`](./wrangler.jsonc) 中 `STATE_KV` 未填写 `id`，首次 `npm run deploy` 时 Wrangler 会自动创建并绑定，之后的部署复用同一个命名空间。

#### 3. 配置 Secrets 并部署
```bash
npx wrangler secret put ENC_KEY
npx wrangler secret put GITHUB_PAT
npx wrangler secret put TRIGGER_SECRET
# 如需启用 Telegram 机器人通知与交互面板，额外配置：
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
npx wrangler secret put TG_WEBHOOK_SECRET

npm run deploy

# 注册 Telegram Webhook 与指令菜单（启用 TG 时执行）：
TG_BOT_TOKEN="你的BotToken" \
TG_WEBHOOK_SECRET="你的Webhook密钥" \
WORKER_URL="https://action-cron-hub.<你的子域名>.workers.dev" \
npm run register-webhook
```

</details>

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
| **出门在外想重跑任务或看报错原因** | ❌ 手机翻网页极难受 | ❌ 无交互 | ✅ **Web 面板 + Telegram 按钮面板查日志、单跑、暂停/恢复** |

---

## 工作原理

```mermaid
flowchart LR
    CF["Cloudflare Cron<br/>(*/5 * * * *)"] --> Hub["action-cron-hub<br/>(Worker + KV 状态机)"]
    TG["Web 面板 / Telegram 手机端<br/>(/panel /setup /logs)"] <-->|"Bearer / SHA-256 常量时间鉴权"| Hub
    Hub -->|"1. 准点触发 workflow_dispatch"| GH["GitHub Actions<br/>(无限个私有/公开仓库)"]
    Hub -->|"2. 轮询状态 · 漏跑补发 · 失败重跑"| GH
    Hub -->|"3. 流式拉取关键日志 & 60 天防休眠"| GH
    Hub -->|"4. 快慢任务全结束后推送 N 合 1 战报"| TG
```

### 100% 运行在 Cloudflare 免费额度内
- **Worker 请求数**：`*/5 * * * *` 每天仅唤醒 `288` 次，占免费额度（100,000 次/天）的 **`0.28%`**。
- **KV 写入次数**：采用「滑动窗口 + 空闲零写入」状态机——没有任务触发时 **KV 写入为 `0`**，每天仅消耗约 `5~15` 次写入（占免费额度 1,000 次/天的 **`~1%`**）。
- **流式日志读取**：自动处理 GitHub Actions 日志 `302` 跳转 Azure Blob SAS 鉴权，并以 `64 KB` 环形流式窗口提取末尾关键输出，避免大日志撑爆内存。

> [!TIP]
> **目标仓库免写推送代码**：接入 `action-cron-hub` 后，各个目标仓库工作流只需保留 `on: workflow_dispatch:` 并将关键结果 `print` / `echo` 到标准输出即可——系统会自动过滤 GitHub Runner 噪音并提取输出合并为 1 条早报。

---

## 日常配置与使用方式

### 1. Web 可视化总控台 & 推荐签到广场
访问 Worker 根路径 `/`（或点 Telegram 面板底部的「🌐 打开可视化控制台 & 推荐签到广场」免密直达）：
- **任务总控台**：支持**复选框批量扫描接入仓库**、单点触发/全跑、查看末尾日志、预览/推送 N 合 1 战报、60 天保活巡检，以及随时点击 **「✈️ 绑定/更换 TG 机器人」**。
- **推荐 Check-in 精选广场**（Web 与 TG `/explore` 双端同步）：汇集 `BiliBiliToolPro`、`Sitoi/dailycheckin`、`MihoyoBBSTools`、`Quark Auto Save`、`WeRead2Notion-Pro`、`Upptime` 等高星项目及免写推送 Workflow 模板，Fork 后一键接入。

### 2. Telegram 引导向导与按钮面板（完整保留）
- 发送 `/setup`：支持聊天框粘贴绑定 PAT（`AES-256-GCM` 加密 + **自动撤回销毁聊天明文**）、自动扫描仓库并点 **「⚡ 一键全部按 08:30 纳管」** 一次导入所有未纳管任务、切换时区、设置 PAT 到期提醒、JSON 备份导入导出。
- 发送 `/panel`（或 `/start`、`/status`）：呼出原地刷新的交互按钮面板，手机端一键同步状态、看战报、查末尾日志、单跑/暂停。

### 3. AI 自然语言改配置
直接在 Web 顶部输入栏或 Telegram 聊天框输入自然语言，例如：
- `把 B站签到改到工作日早上 9 点 15`
- `暂停每日备份` / `恢复每日备份`
- `把 user/my-checkin 的 daily.yml 加进来每晚 10 点半跑，名字叫网盘签到`
- `我想配一个夸克网盘签到怎么弄？`

内置免费的中文自然语言解析引擎（亦可在 `/setup` 中可选绑定 DeepSeek / Gemini / OpenAI / SiliconFlow API Key）。每次变更都会先生成**预览确认卡**，确认后生效。

### Telegram 指令速查

| 命令 | 说明 | 示例 |
| :--- | :--- | :--- |
| `/panel` / `/status` | 打开按钮总控面板 | `/panel` |
| `/setup` | 打开一站式配置向导（绑 PAT、一键批量扫库、时区、JSON 导入导出） | `/setup` |
| `/ai <自然语言>` | 解析自然语言配置意图（直接打字也可触发） | `/ai 暂停每日备份` |
| `/digest` | 立即拉取所有托管仓库最近一次运行日志生成 N 合 1 战报 | `/digest` |
| `/explore` | 在 Telegram 内浏览推荐 Check-in Actions 精选库 | `/explore` |
| `/run <id\|all> [k=v]` | 手动触发单个或全部任务，支持透传 `inputs` 参数 | `/run long-task target_minutes=15` |
| `/logs <id> [行数]` | 查看最近一次运行的干净末尾日志（默认 20 行，最高 50 行） | `/logs db-backup 30` |
| `/add` & `/remove` | 动态新增或移除托管任务（实时写入 KV） | `/add v2ex V2EX签到 user/repo wf.yml` |
| `/pause` & `/resume` | 暂停或恢复某任务的定时调度 | `/pause db-backup` |
| `/export` | 导出当前完整 JSON 配置备份 | `/export` |
| `/keepalive` | 立即巡检并唤醒因 60 天无提交被停用的工作流 | `/keepalive` |

<details>
<summary><b>附录：<code>jobs.config.json</code> 字段说明 & 公开引导机器人模式（点击展开）</b></summary>

### `jobs.config.json` 字段说明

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

### 可选：部署公开引导机器人（`BOT_MODE=guide`）

如需独立运行一个公开的 Telegram 部署引导机器人（无状态、无需绑定 KV，提供分步部署指引、Worker 网址体检、中文转 Cron 工具与精选库浏览，且自动销毁误发的密钥）：
1. 单独部署一个 Worker，设置普通变量 `BOT_MODE = "guide"`、`PUBLIC_REPO_URL = "https://github.com/XLHsy/action-cron-hub"`；
2. 设置 Secret：`TG_BOT_TOKEN`、`TG_WEBHOOK_SECRET`；
3. 执行 `BOT_MODE=guide TG_BOT_TOKEN="..." TG_WEBHOOK_SECRET="..." WORKER_URL="..." npm run register-webhook`。

### 本地运行与测试
```bash
npm run cf-typegen   # 根据 wrangler.jsonc 重新生成类型定义
npm run typecheck    # TypeScript 类型检查
npm test             # 运行全部 Vitest 单元测试
npm run dev          # 启动本地调试环境
```

</details>

## License

[MIT](./LICENSE)
