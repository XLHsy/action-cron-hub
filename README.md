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

---

## 快速开始（二选一，无需手敲命令行）

### 🚀 方式一：发给 AI Agent 全自动部署（最省心）
仓库根目录内置了自动部署规范 [`AGENTS.md`](./AGENTS.md)。直接复制下面这句话发给 **Antigravity、Codex、Claude Code 或 Cursor**，AI 会自动完成建 KV、部署上线、扫描仓库并把直达链接交给你：

```text
请帮我把 https://github.com/XLHsy/action-cron-hub 部署到我的 Cloudflare 账号：先阅读仓库根目录的 AGENTS.md，自动创建 STATE_KV、部署上线，并帮我完成仓库扫描与 Telegram 机器人绑定。
```

### ⚡ 方式二：纯网页 3 步上线（无需安装任何环境）
1. **点按钮部署**：点击上方 **Deploy to Cloudflare** 按钮（自动克隆仓库并创建 `STATE_KV` 上线）。
2. **同页一次激活**：打开部署后的 `workers.dev` 网址，在同一页粘贴 **GitHub Fine-grained PAT**（仅需勾选 `Actions: Read and write`；下方可选填 `@BotFather` 的 **Bot Token** 开启 Telegram 早报与手机面板，也可留空直接用网页版）。
3. **复选框一键批量导入**：页面自动扫描出你账号下的所有 Actions 仓库，**点一下「🚀 一键批量纳管」** 即可完成全部配置！

> 💬 **Telegram 引导与手机端入口**：不确定怎么操作时，可随时打开公开引导机器人 [**`@actioncronbot`**](https://t.me/actioncronbot) 看 3 步图解、逛精选签到库、测 Worker 网址或把中文时间转成 Cron。绑定你自己的 Bot 后，在 Telegram 发送 `/setup` 也支持**一键批量纳管全部未接入仓库**。

<details>
<summary><b>🛠️ 方式三：使用命令行手动部署（Wrangler CLI，点击展开）</b></summary>

```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install

# 1. 登录并创建 KV（将输出的 id 填入 wrangler.jsonc 的 kv_namespaces[0].id）
npx wrangler login
npx wrangler kv namespace create STATE_KV

# 2. 配置 Secrets 并部署（也可直接 npm run deploy 后在网页端初始化）
npx wrangler secret put GITHUB_PAT
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
npx wrangler secret put TG_WEBHOOK_SECRET
npx wrangler secret put TRIGGER_SECRET
npm run deploy

# 3. 注册 Telegram Webhook 与菜单
TG_BOT_TOKEN="..." TG_WEBHOOK_SECRET="..." WORKER_URL="https://action-cron-hub.<子域>.workers.dev" npm run register-webhook
```

</details>

---

## 能解决什么问题？

使用 GitHub Actions 跑每日签到、数据备份、同步或监控巡检时，常见以下 6 个痛点：

| 常见痛点 | 原生 GitHub `on: schedule` | 简陋触发脚本 | **action-cron-hub** |
| :--- | :--- | :--- | :--- |
| **UTC 00:xx 高峰期排队延迟数小时甚至静默丢单** | ❌ 经常延迟/丢单 | ✅ 走 `workflow_dispatch` | ✅ **准点走 `workflow_dispatch` 秒级发车** |
| **多时区配置 & Cloudflare 免费版最多 5 个 Cron 限制** | ❌ 仅支持 UTC | ❌ 受限于 5 条规则 | ✅ **单心跳驱动无限个任务，原生支持 `Asia/Shanghai`** |
| **触发后没跑起来 / 偶发网络抖动报错** | ❌ 无人知晓 | ❌ 发完即忘 | ✅ **3 分钟漏跑自动补发 + `rerun-failed-jobs` 自动重试** |
| **多个仓库每天早上连响多条通知刷屏** | ❌ 各自为战 | ❌ 无状态追踪 | ✅ **等快慢任务全部跑完后发「N 合 1」汇总早报 + 提取关键结果** |
| **公开/Fork 仓库 60 天无提交被自动停用定时任务** | ❌ 静默停用 | ❌ 无法感知 | ✅ **每周自动巡检并调用官方 API 重新激活保活** |
| **出门在外想重跑任务或看报错原因** | ❌ 手机翻网页极难受 | ❌ 无交互 | ✅ **Telegram 按钮面板 & Web 总控台直接看日志、单跑、暂停** |

---

## 工作原理与免费额度消耗

```mermaid
flowchart LR
    CF["Cloudflare Cron<br/>(*/5 * * * *)"] --> Hub["action-cron-hub<br/>(Worker + KV 状态机)"]
    TG["Telegram / Web 总控台<br/>(/panel · /setup · AI 配置)"] <-->|"Webhook / Bearer 鉴权"| Hub
    Hub -->|"1. 准点触发 workflow_dispatch"| GH["GitHub Actions<br/>(无限个私有/公开仓库)"]
    Hub -->|"2. 轮询状态 · 漏跑补发 · 失败重跑"| GH
    Hub -->|"3. 流式提取干净日志 & 60 天防休眠"| GH
    Hub -->|"4. 快慢任务全结束后推送 N 合 1 战报"| TG
```

- **Worker 请求数**：`*/5 * * * *` 每天仅唤醒 `288` 次，占 Cloudflare 免费额度（100,000 次/天）的 **`0.28%`**。
- **KV 写入次数**：采用「滑动窗口 + 空闲零写入」状态机，无任务触发时 **KV 写入为 `0`**，每天仅消耗约 `5~15` 次写入（占免费额度 1,000 次/天的 **`~1%`**）。
- **目标仓库免写推送代码**：被调度的工作流只需保留 `on: workflow_dispatch:` 并将关键结果 `print` / `echo` 到标准输出，管家会自动剥离 GitHub Runner 噪音并合并进早报。

---

## 日常管理与配置

### 1. Web 可视化总控台 & 推荐 Check-in 精选广场
访问 Worker 根路径 `/`（或点 Telegram `/panel` 底部的「🌐 打开可视化控制台」免密直达）：
- **我的任务总控台**：支持复选框批量扫描导入仓库、AI 一句话改配置、单点触发、查看末尾干净日志、预览或推送 N 合 1 早报、随时补绑/更换 Telegram Bot。
- **推荐 Check-in 精选广场**（Web 与 TG `/explore` 双端同步）：内置 `BiliBiliToolPro`、`Sitoi/dailycheckin`、`MihoyoBBSTools`、`Quark Auto Save`、`WeRead2Notion-Pro`、`Upptime` 等精选项目及免写推送 Workflow 模板，Fork 后一键接入。

### 2. AI 自然语言改配置
直接在 Telegram 聊天框打字，或在 Web 顶部输入框输入需求，例如：
- `把 B站签到改到工作日早上 9 点 15`
- `暂停每日备份` / `恢复每日备份`
- `把 user/my-checkin 的 daily.yml 加进来每晚 10 点半跑，名字叫网盘签到`

内置免费中文自然语言解析器（也可在 `/setup` 中可选绑定 DeepSeek / Gemini / OpenAI / SiliconFlow API Key），每次修改均先生成**变更预览卡片**，点击确认后生效。

### 3. Telegram 常用指令速查

| 命令 | 说明 |
| :--- | :--- |
| `/panel` / `/status` | 打开原地刷新的按钮总控面板（同步、查日志、单跑、开关、早报） |
| `/setup` | 打开配置向导（绑 PAT 阅后即焚、一键批量扫库纳管、切时区、JSON 备份导入导出） |
| `/ai <自然语言>` | 解析自然语言配置意图（直接发普通文字消息同样生效） |
| `/digest` | 立即汇总全部仓库最近一次运行日志生成 N 合 1 战报 |
| `/explore` | 浏览精选 Check-in & 自动化 Actions 推荐库 |
| `/run <id\|all> [k=v]` | 手动触发单个或全部任务，支持透传 `workflow_dispatch` 参数 |
| `/logs <id> [行数]` | 查看某任务最近一次运行的干净末尾日志（默认 20 行，最高 50 行） |
| `/pause` & `/resume` | 暂停或恢复指定任务的定时调度 |
| `/keepalive` | 立即巡检并重新激活因 60 天无提交被停用的工作流 |

<details>
<summary><b>📄 查看 <code>jobs.config.json</code> 完整字段说明与公开引导模式（<code>BOT_MODE=guide</code>）</b></summary>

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

### 运行公开引导机器人（`BOT_MODE=guide`）
如需部署一个像 `@actioncronbot` 一样的无状态公开引导机器人（无需绑定 KV、无需 Cron 触发器，误发密钥自动撤回销毁）：
- 设置变量：`BOT_MODE = "guide"`、`PUBLIC_REPO_URL = "https://github.com/XLHsy/action-cron-hub"`
- 设置 Secret：`TG_BOT_TOKEN`、`TG_WEBHOOK_SECRET`
- 注册菜单：`BOT_MODE=guide TG_BOT_TOKEN="..." TG_WEBHOOK_SECRET="..." WORKER_URL="..." npm run register-webhook`

### 本地运行与测试
```bash
npm run cf-typegen && npm run typecheck && npm test
```

</details>

## License

[MIT](./LICENSE)
