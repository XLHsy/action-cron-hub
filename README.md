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

> **3 分钟零命令行上线**：可以先打开官方引导机器人 [**`@actioncronbot`**](https://t.me/actioncronbot) 逛精选签到库、翻译中文 Cron、看分步教程；然后点击上方按钮一键部署到你自己的免费 Cloudflare 账号 → 打开部署后的网址粘贴 `@BotFather` Bot Token 一键激活 → 点击专属链接回 Telegram 点 `Start` 认主并自动扫库纳管！

---

## 为什么需要 `action-cron-hub`？

很多开发者在 GitHub Actions 上托管每日备份、数据同步、爬虫巡检或自动任务，但几乎都踩过以下 5 个深坑：

| 常见痛点 | 原生 GitHub `on: schedule` | 简陋触发脚本 | **action-cron-hub** |
| :--- | :--- | :--- | :--- |
| **UTC 00:xx 高峰期排队延迟数小时甚至静默丢单** | ❌ 经常延迟/丢单 | ✅ 走 `workflow_dispatch` | ✅ **准点走 `workflow_dispatch` 秒级发车** |
| **多时区配置 & Cloudflare 免费版最多 5 个 Cron 限制** | ❌ 仅支持 UTC | ❌ 受限于 5 条规则 | ✅ **单心跳驱动无限个任务，原生支持 `Asia/Shanghai`** |
| **触发后没跑起来 / 偶发网络抖动报错** | ❌ 无人知晓 | ❌ 发完即忘 | ✅ **3 分钟漏跑自动补发 + `rerun-failed-jobs` 自动重试** |
| **10 个仓库每天早上连响 10 条通知轰炸** | ❌ 各自为战 | ❌ 无状态追踪 | ✅ **等快慢任务全部跑完后发「N 合 1」汇总早报 + 提取关键结果** |
| **公开/Fork 仓库 60 天无提交被自动停用定时任务** | ❌ 静默停用 | ❌ 无法感知 | ✅ **每周自动巡检并调用官方 API 重新激活保活** |
| **出门在外想重跑任务或看报错原因** | ❌ 手机翻网页极难受 | ❌ 无交互 | ✅ **Telegram 聊天框直接 `/run`、`/logs` 看末尾日志、`/pause` 暂停** |

---

## 工作原理

```mermaid
flowchart LR
    CF["Cloudflare Cron<br/>(*/5 * * * *)"] --> Hub["action-cron-hub<br/>(Worker + KV 状态机)"]
    TG["Telegram 手机端<br/>(/status /run /logs /pause)"] <-->|"Webhook (SHA-256 常量时间鉴权)"| Hub
    Hub -->|"1. 准点触发 workflow_dispatch"| GH["GitHub Actions<br/>(无限个私有/公开仓库)"]
    Hub -->|"2. 轮询状态 · 漏跑补发 · 失败重跑"| GH
    Hub -->|"3. 流式拉取关键日志 & 60 天防休眠"| GH
    Hub -->|"4. 快慢任务全结束后推送 N 合 1 战报"| TG
```

### 100% 跑在 Cloudflare 免费额度内（极致省配额设计）
- **Worker 请求数**：`*/5 * * * *` 每天仅唤醒 `288` 次，占免费额度（100,000 次/天）的 **`0.28%`**。
- **KV 写入次数**：采用「滑动窗口 + 空闲零写入」状态机设计——没有任务触发时 **KV 写入为 `0`**，每天仅消耗约 `5~15` 次写入（占免费额度 1,000 次/天的 **`~1%`**）。
- **内存安全流式日志**：自动处理 GitHub Actions 日志 `302` 跳转 Azure Blob SAS 签名鉴权冲突，并通过 `64 KB` 环形流式窗口读取末尾日志，哪怕构建日志高达 100 MB 也绝不撑爆 Worker 内存。

---

## 3 分钟零命令行部署（推荐新手）

1. **向 `@BotFather` 申请机器人**：发送 `/newbot` 获取 `TG_BOT_TOKEN`。
2. **一键部署到 Cloudflare**：点击下方按钮登录 GitHub 与 Cloudflare，系统会自动克隆仓库、创建 `STATE_KV` 并发布到 `https://action-cron-hub.<你的子域>.workers.dev`：

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/XLHsy/action-cron-hub)

3. **网页 1 步激活并认主**：用浏览器打开你刚部署的 Worker 网址，粘贴 `TG_BOT_TOKEN` 点击「⚡ 一键激活 Bot 并生成 TG 认主链接」（系统会自动注册 Webhook 与 `/` 菜单，并生成一次性认主链接）。
4. **回 Telegram 点 `Start` 扫库完工**：点击认主链接打开你的机器人并点 `Start`，永久绑定你为唯一管理员后会自动弹出 `/setup` 向导——粘贴 GitHub Fine-grained PAT（自动 AES-256-GCM 加密并撤回消息）→ 点「自动扫描仓库纳管」勾选你要跑的仓库即可！

### 可选：运行公开的「部署引导小助手」机器人（`BOT_MODE=guide`）
如果你想运营一个公开的 Telegram 引导机器人帮社区用户完成部署、体检网址、翻译中文 Cron 与逛精选签到库（绝不索要任何用户密钥，误发 PAT 会立即撤回销毁），只需单独部署一个 Worker 并设置变量：
- `BOT_MODE = "guide"`、`PUBLIC_REPO_URL = "https://github.com/XLHsy/action-cron-hub"`
- Secret：`TG_BOT_TOKEN`、`TG_WEBHOOK_SECRET`
- 运行 `BOT_MODE=guide TG_BOT_TOKEN="..." TG_WEBHOOK_SECRET="..." WORKER_URL="..." npm run register-webhook`

---

## 极客 CLI 部署方式（5 分钟）

### 1. 准备 GitHub Fine-grained PAT（最小权限原则）
前往 GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**：
- **Repository access**：选择你要调度的仓库（或 All repositories）。
- **Repository permissions**：仅需勾选 **`Actions` → `Read and write`**（`Metadata` 会自动设为 `Read-only`，无需授予代码读写权限，极度安全！）。

### 2. 克隆项目并创建 Cloudflare KV
```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install

# 登录 Cloudflare 并创建状态存储 KV
npx wrangler login
npx wrangler kv namespace create STATE_KV
```
将终端输出的 `id` 填入 [`wrangler.jsonc`](./wrangler.jsonc) 的 `kv_namespaces[0].id` 中。（可选：在 `vars.PAT_EXPIRES_AT` 中填入 Token 到期日如 `"2027-03-01"`，到期前 14 天早报会自动提醒续期。）

### 3. 编辑任务清单 `jobs.config.json`
直接按北京时间（`Asia/Shanghai`）编写你的任务，无需再手动减 8 小时换算 UTC：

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
> **保持被调度仓库精简**：接入 `action-cron-hub` 后，你的各个目标仓库工作流只需保留 `on: workflow_dispatch:` 并将关键结果直接 `print` / `echo` 到标准输出即可——**不再需要每个仓库单独写 `Notify Telegram` 推送步骤**，管家会自动过滤掉 GitHub Runner 环境噪音并提取你的脚本输出合成 1 条早报！
>
> **隐私进阶用法**：如果你 Fork 了本公开仓库，不想把自己的私有仓库名字提交到 Git，可以将你的专属 JSON 直接写入 KV 键 `config:jobs`（`npx wrangler kv key put --binding=STATE_KV "config:jobs" --path=jobs.local.json --remote`），系统会自动优先读取 KV 配置！

### 4. 配置加密 Secrets 并一键部署
```bash
npx wrangler secret put GITHUB_PAT
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
# 生成一个随机串作为 Telegram Webhook 验签密钥（如 openssl rand -hex 24）
npx wrangler secret put TG_WEBHOOK_SECRET

# 部署上线
npm run deploy
```

### 5. 一键绑定 Telegram 交互控制台与命令菜单
```bash
TG_BOT_TOKEN="你的BotToken" \
TG_WEBHOOK_SECRET="你刚才设置的Webhook密钥" \
WORKER_URL="https://action-cron-hub.<你的子域名>.workers.dev" \
npm run register-webhook
```

现在打开你的 Telegram 机器人对话框，输入 `/` 即可呼出完整菜单！

---

## 三种配置方式全支持（新手零门槛 · 老手全可控）

1. **🧭 TG 引导式向导（一部手机完成 95% 配置）**：
   部署后首次打开机器人发 `/start` 或 `/setup`，按按钮两步走：
   - **第 1 步：发 PAT 自动绑定**（消息收到后 0.5 秒内**自动撤回销毁聊天明文** + `AES-256-GCM` 加密落库）；
   - **第 2 步：自动扫描账号下所有 GitHub 仓库与工作流**，不用手敲 `owner/repo` 或文件名，点一下仓库按钮 → 选执行时间 → 立即纳管！
2. **🤖 AI 自然语言配置（免记 Cron 语法）**：
   直接在聊天框或网页端输入人话（如 *「把小米商城改到工作日早上 9 点 15」*、*「暂停海底捞」*、*「把 user/repo 的 daily.yml 加进来每晚 10 点半跑，名字叫网盘签到」*），内置免费中文语义解析引擎（亦可在 `/setup` 中外接 DeepSeek / Gemini / OpenAI API Key 增强推理），自动生成**变更预览卡片**，点「✅ 确认应用」后安全生效。
3. **🛠️ 手动精准配置（Git / Web 表单 / JSON 导入导出）**：
   既可以修改仓库 [`jobs.config.json`](./jobs.config.json)，也可以在内置 Web 面板可视化增删，或用 `/export` 与「📥 粘贴 JSON 导入」一键备份迁移。

---

## Telegram 按钮式交互中心 & 可视化签到广场

除了传统的命令行指令外，`action-cron-hub` 内置了完整的**Telegram 按钮式面板**与**零前端依赖 Web 控制台（含推荐 Check-in Actions 广场）**：

- **Telegram 原地按钮面板**：发送 `/panel`（或 `/start`、`/status`）即可呼出宫格按钮，直接点按钮**查末尾日志、单跑任务、暂停/恢复、60 天保活巡检、一键生成实时 N 合 1 战报**，全程原地刷新消息不刷屏！
- **内置精选签到广场（Web & TG 双端可逛）**：访问 Worker 根路径 `/`（或点击 Telegram 面板底部的「🌐 打开可视化控制台 & 推荐签到广场」免密直达），即可按分类浏览高星活跃的 GitHub Actions 自动签到/同步项目（如 `BiliBiliToolPro`、`Sitoi/dailycheckin`、`MihoyoBBSTools`、`WeRead2Notion-Pro` 等），支持**一键复制免写推送的 Workflow YAML** 并**一键填入纳管配置实时存入 KV**，无需改代码重部署！

### 常用指令一览

| 命令 | 说明 | 示例 |
| :--- | :--- | :--- |
| `/panel` / `/status` | 呼出交互式按钮总控面板，查看所有任务状态与快捷操作按钮 | `/panel` |
| `/digest` | 立即拉取所有托管仓库最近一次运行日志，实时合成 1 份 N 合 1 战报 | `/digest` |
| `/explore` | 在 Telegram 聊天框内分类浏览高星 Check-in Actions 精选推荐库 | `/explore` |
| `/run <id\|all> [k=v]` | 立即触发单个或全部任务，支持动态透传 `workflow_dispatch` 的 `inputs` 参数 | `/run long-task target_minutes=15` |
| `/logs <id> [行数]` | 直接拉取该任务最近一次运行的干净末尾日志（默认 20 行，最高 50 行） | `/logs db-backup 30` |
| `/add` & `/remove` | 直接在聊天框动态新增或移除托管仓库（实时写入 KV） | `/add v2ex V2EX签到 user/repo wf.yml` |
| `/pause` & `/resume` | 临时暂停或恢复某任务的定时触发 | `/pause db-backup` |
| `/keepalive` | 立即手动巡检所有托管仓库，自动唤醒因 60 天无提交被停用的工作流 | `/keepalive` |

---

## `jobs.config.json` 字段说明

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :---: | :--- |
| `id` | `string` | ✅ | - | 短别名（字母/数字/连字符），用于 `/run <id>`、`/logs <id>` |
| `name` | `string` | ✅ | - | 战报中展示的中文/可读名称 |
| `repo` | `string` | ✅ | - | GitHub 仓库路径，格式 `owner/repo` |
| `workflow` | `string` | ✅ | - | `.github/workflows/` 下的文件名（如 `daily.yml`）或数字 ID |
| `cron` | `string` | ✅ | - | 标准 5 段式 Cron（`分 时 日 月 周`），支持 `*/n`、`a-b`、`MON-FRI` |
| `timezone` | `string` | ❌ | 全局 `timezone` | 单任务独立 IANA 时区（如 `Asia/Shanghai`、`America/New_York`） |
| `ref` | `string` | ❌ | `"main"` | 触发分支或 Tag 名 |
| `inputs` | `Record<string, string>` | ❌ | - | 传给 `workflow_dispatch` 的默认参数字典 |
| `maxRetries` | `number` | ❌ | `1` | 运行结论为 `failure`/`timed_out` 时自动调 `rerun-failed-jobs` 的次数 |
| `timeoutMinutes` | `number` | ❌ | `75` | 批次汇总最长等待分钟数（适配 45 分钟以上的长任务） |
| `keepAlive` | `boolean` | ❌ | `true` | 是否参与每周 60 天防休眠巡检与自动唤醒 |
| `extractRegex` | `string` | ❌ | - | 可选正则表达式，仅提取匹配的重点日志行放入汇总早报 |
| `enabled` | `boolean` | ❌ | `true` | 静态开关（设为 `false` 则停用定时与 `all` 触发） |

---

## 本地开发与测试

```bash
npm run cf-typegen   # 根据 wrangler.jsonc 重新生成强类型定义
npm run typecheck    # TypeScript 严格模式检查
npm test             # 运行 Vitest 单元与状态机集成测试
npm run dev          # 本地启动 Wrangler 调试环境
```

## License

[MIT](./LICENSE)
