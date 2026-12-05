import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";

export function renderWebAppHtml(): string {
  const embeddedCatalog = JSON.stringify({
    categories: CATALOG_CATEGORIES,
    items: RECOMMENDED_ACTIONS,
  }).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>action-cron-hub · 控制中心 & 推荐签到广场</title>
  <style>
    :root {
      --bg: #0b1120;
      --panel: #131c31;
      --panel-hover: #192540;
      --border: #243252;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-dark: #0284c7;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: radial-gradient(circle at top, #15223d 0%, var(--bg) 55%);
      color: var(--text);
      min-height: 100vh;
      line-height: 1.5;
    }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .container { max-width: 1120px; margin: 0 auto; padding: 24px 16px 64px; }
    .topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 14px; padding-bottom: 20px; border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand-logo {
      width: 40px; height: 40px; border-radius: 11px;
      background: linear-gradient(135deg, #38bdf8, #6366f1);
      display: grid; place-items: center; font-size: 20px; font-weight: 700;
    }
    .brand h1 { font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
    .brand p { font-size: 12.5px; color: var(--muted); }
    .nav-tabs { display: flex; gap: 8px; background: var(--panel); padding: 5px; border-radius: 12px; border: 1px solid var(--border); }
    .tab-btn {
      border: 0; background: transparent; color: var(--muted); padding: 8px 16px;
      border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; transition: .15s;
    }
    .tab-btn.active { background: var(--accent-dark); color: #fff; }
    .kpis {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px; margin: 20px 0;
    }
    .kpi {
      background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 14px 16px;
    }
    .kpi .label { font-size: 12px; color: var(--muted); }
    .kpi .val { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; align-items: center; justify-content: space-between; }
    .btn {
      display: inline-flex; align-items: center; gap: 6px; padding: 8px 13px;
      border-radius: 9px; border: 1px solid var(--border); background: var(--panel);
      color: var(--text); font-size: 13px; font-weight: 600; cursor: pointer; transition: .15s;
    }
    .btn:hover { background: var(--panel-hover); border-color: #3b5183; }
    .btn.primary { background: var(--accent-dark); border-color: var(--accent-dark); color: #fff; }
    .btn.primary:hover { background: #0369a1; }
    .btn.sm { padding: 5px 10px; font-size: 12px; border-radius: 7px; }
    .btn.danger:hover { border-color: var(--err); color: #fca5a5; }
    .pill-row { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0; }
    .pill {
      padding: 6px 13px; border-radius: 999px; font-size: 13px; cursor: pointer;
      background: var(--panel); border: 1px solid var(--border); color: var(--muted);
    }
    .pill.active { background: rgba(56,189,248,.16); border-color: var(--accent); color: var(--accent); font-weight: 600; }
    .search-input, .input {
      background: #0d1527; border: 1px solid var(--border); color: var(--text);
      padding: 8px 12px; border-radius: 9px; font-size: 13.5px; outline: none;
    }
    .search-input:focus, .input:focus { border-color: var(--accent); }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 14px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
      padding: 16px; display: flex; flex-direction: column; justify-content: space-between; gap: 12px;
      transition: transform .15s, border-color .15s;
    }
    .card:hover { border-color: #364d7d; transform: translateY(-1px); }
    .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
    .card-title { font-size: 15.5px; font-weight: 700; display: flex; align-items: center; gap: 7px; }
    .badge {
      font-size: 11.5px; padding: 2px 8px; border-radius: 999px; font-weight: 600;
      border: 1px solid var(--border); background: rgba(255,255,255,.04); white-space: nowrap;
    }
    .badge.ok { color: #4ade80; border-color: rgba(34,197,94,.35); background: rgba(34,197,94,.1); }
    .badge.warn { color: #fbbf24; border-color: rgba(245,158,11,.35); background: rgba(245,158,11,.1); }
    .badge.err { color: #f87171; border-color: rgba(239,68,68,.35); background: rgba(239,68,68,.1); }
    .meta { font-size: 12.5px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 10px; }
    .desc { font-size: 13.5px; color: #cbd5e1; }
    .tip {
      font-size: 12px; color: #93c5fd; background: rgba(56,189,248,.08);
      border: 1px solid rgba(56,189,248,.2); border-radius: 8px; padding: 8px 10px;
    }
    .secret-tag {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px; background: #0b1222; padding: 2px 6px; border-radius: 5px; border: 1px solid var(--border);
    }
    .card-actions { display: flex; flex-wrap: wrap; gap: 7px; padding-top: 6px; border-top: 1px solid rgba(255,255,255,.05); }
    .auth-box {
      max-width: 440px; margin: 48px auto; background: var(--panel); border: 1px solid var(--border);
      border-radius: 16px; padding: 24px; text-align: center;
    }
    .modal-backdrop {
      position: fixed; inset: 0; background: rgba(4,8,18,.76); backdrop-filter: blur(4px);
      display: none; align-items: center; justify-content: center; padding: 16px; z-index: 50;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      background: var(--panel); border: 1px solid var(--border); border-radius: 16px;
      width: 100%; max-width: 680px; max-height: 86vh; display: flex; flex-direction: column; overflow: hidden;
    }
    .modal-header {
      padding: 14px 18px; border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between; font-weight: 700;
    }
    .modal-body { padding: 18px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
    pre.codebox {
      background: #070d19; border: 1px solid var(--border); border-radius: 10px; padding: 12px;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12.5px;
      color: #e2e8f0; white-space: pre-wrap; word-break: break-all; max-height: 52vh; overflow-y: auto;
    }
    .form-row { display: flex; flex-direction: column; gap: 5px; }
    .form-row label { font-size: 12.5px; color: var(--muted); font-weight: 600; }
    .toast {
      position: fixed; bottom: 22px; right: 22px; background: #0f172a; border: 1px solid var(--accent);
      color: #fff; padding: 10px 16px; border-radius: 10px; font-size: 13.5px; display: none; z-index: 90;
      box-shadow: 0 10px 30px rgba(0,0,0,.45);
    }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="brand">
        <div class="brand-logo">⚡</div>
        <div>
          <h1>action-cron-hub</h1>
          <p>GitHub Actions 准点调度 · 漏跑自愈 · N合1早报 · 精选签到库</p>
        </div>
      </div>
      <nav class="nav-tabs">
        <button class="tab-btn active" id="tabBtnDash" onclick="switchTab('dash')">🎛️ 我的任务总控台</button>
        <button class="tab-btn" id="tabBtnMarket" onclick="switchTab('market')">🌟 推荐 Check-in 精选广场</button>
      </nav>
    </header>

    <!-- TAB 1: DASHBOARD -->
    <section id="viewDash">
      <div id="bootstrapBox" class="auth-box hidden" style="max-width:640px;text-align:left;">
        <h3 style="margin-bottom:6px;text-align:center;">🎉 3 步零命令行 · 初始化你的任务管家</h3>
        <p style="font-size:13px;color:var(--muted);margin-bottom:16px;text-align:center;">
          同页一次配齐，无需反复切换软件！填好 <b>GitHub PAT</b> 即可当页批量勾选仓库上线；<b>Telegram 机器人可同时填，也可直接跳过稍后再绑</b>（或只填 Bot Token 全程在 TG 内完成引导）。
        </p>
        <div id="bootEncKeyWarn" class="hidden" style="margin-bottom:12px;padding:10px 12px;border-radius:10px;background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.4);font-size:12.5px;color:#fcd34d;">
          ⚠️ 尚未检测到 <code>ENC_KEY</code> Secret：请先到 Cloudflare 控制台 → Workers → <b>Settings → Variables and Secrets</b> 添加类型为 <b>Secret</b> 的 <code>ENC_KEY</code>（任意 32 位随机字符，不会存入 KV），再回来点击激活。
        </div>
        <div id="bootStaticSecretNotice" class="hidden" style="margin-bottom:12px;padding:10px 12px;border-radius:10px;background:rgba(56,189,248,.12);border:1px solid rgba(56,189,248,.38);font-size:12.5px;color:#bae6fd;">
          🔑 当前实例已预配置静态 <code>TRIGGER_SECRET</code>：激活时无需设置自定义管理密钥，激活完成后请使用你预配置的 <code>TRIGGER_SECRET</code> 解锁控制台。
        </div>
        <div id="bootFormArea" style="display:flex;flex-direction:column;gap:12px;">
          <div class="form-row">
            <label>0. 初始化令牌（必填，防止他人抢先初始化你的实例）</label>
            <input id="bootSetupToken" type="password" class="input" autocomplete="off" placeholder="setup_..." />
            <div id="bootSetupTokenHint" style="font-size:12px;color:var(--muted);margin-top:4px;">
              填写部署时设置的 <code>SETUP_TOKEN</code>；未设置时，在 Cloudflare 控制台 → Workers → 本 Worker → Logs（或 <code>npx wrangler tail</code>）中查找 <code>setup_token</code> 日志。
            </div>
          </div>
          <div class="form-row">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <label>1. GitHub Fine-grained PAT（推荐填写，用于扫描与触发仓库）</label>
              <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer" style="font-size:12px;">🔗 去 GitHub 创建 (仅勾选 Actions 读写) ↗</a>
            </div>
            <input id="bootGhPat" type="password" class="input" placeholder="粘贴 github_pat_... （AES-256-GCM 加密存储）" />
          </div>
          <div class="form-row">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <label>2. Telegram Bot Token（可选，可跳过进面板后再绑；来自 @BotFather）</label>
              <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer" style="font-size:12px;">🤖 打开 @BotFather ↗</a>
            </div>
            <input id="bootBotToken" type="password" class="input" placeholder="例如：123456789:AAH...（不填则先使用纯网页总控台）" />
          </div>
          <div id="bootAdminKeyRow" class="form-row">
            <label>3. 自定义网页管理密钥（可选，16-256 位可见 ASCII 字符，不含空格/中文；留空自动生成）</label>
            <input id="bootAdminKey" type="text" class="input" placeholder="16-256 位可见 ASCII 字符，或留空自动生成高强度随机密钥..." />
          </div>
          <button id="bootSubmitBtn" class="btn primary" style="justify-content:center;padding:10px 14px;" onclick="runZeroCliBootstrap()">⚡ 一键激活并自动扫描我的 GitHub 仓库</button>
        </div>

        <div id="bootUnlockPanel" class="hidden" style="margin-top:16px;padding:14px;border-radius:12px;background:rgba(56,189,248,.1);border:1px solid rgba(56,189,248,.35);">
          <div style="font-weight:700;color:#7dd3fc;margin-bottom:6px;">✅ 实例已激活！请使用你预配置的 TRIGGER_SECRET 解锁控制台</div>
          <p style="font-size:12.5px;color:#cbd5e1;margin-bottom:10px;">
            出于安全策略，服务端不会回显静态环境变量 <code>TRIGGER_SECRET</code>。点击下方按钮输入你部署时配置的 <code>TRIGGER_SECRET</code> 即可解锁并扫描仓库：
          </p>
          <button class="btn primary sm" onclick="openAuthGateFromBootstrap()">🔒 使用预配置的 TRIGGER_SECRET 解锁控制台</button>
        </div>

        <div id="bootClaimPanel" class="hidden" style="margin-top:16px;padding:14px;border-radius:12px;background:rgba(34,197,94,.1);border:1px solid rgba(34,197,94,.35);">
          <div style="font-weight:700;color:#4ade80;margin-bottom:6px;">✅ Telegram Bot 已激活！点下方按钮在 TG 点 Start 即可认主</div>
          <p style="font-size:12.5px;color:#cbd5e1;margin-bottom:10px;">
            打开 <b id="bootBotName"></b> 点击 <b>Start</b> 即可绑定你为唯一管理员（在 TG 发送 <code>/setup</code> 也可随时管理）：
          </p>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            <a id="bootClaimLink" class="btn primary sm" href="#" target="_blank" rel="noopener noreferrer">✈️ 打开 Telegram 点击 Start 认主</a>
            <button class="btn sm" onclick="checkClaimedAndEnter()">🔄 我已在 TG 认主，进入总控台</button>
          </div>
        </div>

        <div id="bootScanPanel" class="hidden" style="margin-top:16px;padding-top:16px;border-top:1px solid var(--border);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <span style="font-weight:700;font-size:14.5px;">📦 勾选要定时调度的 GitHub 仓库工作流</span>
            <div style="display:flex;gap:8px;font-size:12px;">
              <a href="javascript:void(0)" onclick="toggleBatchChecks('recommended')">全选推荐</a>
              <a href="javascript:void(0)" onclick="toggleBatchChecks('none')">清空</a>
            </div>
          </div>
          <div id="bootScanList" style="max-height:260px;overflow-y:auto;border:1px solid var(--border);border-radius:10px;padding:6px 12px;background:#0a101f;"></div>
          <div id="bootScanMoreWrap" class="hidden" style="margin-top:8px;text-align:center;">
            <button id="bootScanMoreBtn" class="btn sm" onclick="loadMoreDiscoverCandidates('boot')">📥 加载下一页仓库</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px;justify-content:space-between;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span style="font-size:12.5px;color:var(--muted);">统一运行时间 (北京时间)：</span>
              <select id="bootBatchCronSelect" class="input" style="padding:6px 10px;" onchange="if(this.value)document.getElementById('bootBatchCron').value=this.value">
                <option value="30 8 * * *">☀️ 每天 08:30 (推荐)</option>
                <option value="30 7 * * *">🌅 每天 07:30</option>
                <option value="0 10 * * *">🕙 每天 10:00</option>
                <option value="30 12 * * *">🕛 每天 12:30</option>
                <option value="0 22 * * *">🌙 每晚 22:00</option>
                <option value="">✏️ 自定义 Cron...</option>
              </select>
              <input id="bootBatchCron" class="input" style="width:130px;padding:6px 10px;" value="30 8 * * *" />
            </div>
            <div style="display:flex;gap:8px;">
              <button class="btn sm" onclick="finishBootstrapToDash()">跳过，直接进面板</button>
              <button class="btn primary" onclick="submitBatchFromBootstrap()">🚀 一键批量纳管并进入总控台</button>
            </div>
          </div>
        </div>
      </div>

      <div id="authGate" class="auth-box hidden">
        <h3 style="margin-bottom:8px;">🔒 解锁任务总控台</h3>
        <p style="font-size:13px;color:var(--muted);margin-bottom:16px;">
          请输入部署时配置的 <code>TRIGGER_SECRET</code> 管理密钥（或直接从 Telegram 机器人面板点击「打开可视化控制台」免密进入）。
        </p>
        <div style="display:flex;gap:8px;">
          <input id="secretInput" type="password" class="input" style="flex:1;" placeholder="输入 TRIGGER_SECRET..." />
          <button class="btn primary" onclick="saveKeyAndLoad()">解锁</button>
        </div>
        <p style="font-size:12px;color:var(--muted);margin-top:14px;">
          还没有想跑的任务？可先切到右上角 <a href="javascript:void(0)" onclick="switchTab('market')">🌟 推荐 Check-in 精选广场</a> 挑选模板！
        </p>
      </div>

      <div id="dashContent" class="hidden">
        <div class="kpis">
          <div class="kpi"><div class="label">📦 托管任务总数</div><div class="val" id="kpiTotal">-</div></div>
          <div class="kpi"><div class="label">✅ 最近运行成功</div><div class="val" style="color:var(--ok)" id="kpiOk">-</div></div>
          <div class="kpi"><div class="label">⏳ 正在执行中</div><div class="val" style="color:var(--accent)" id="kpiRun">-</div></div>
          <div class="kpi"><div class="label">⏸️ 已暂停 / 异常</div><div class="val" style="color:var(--warn)" id="kpiOther">-</div></div>
        </div>

        <div class="card" style="margin-bottom:16px;padding:12px 14px;background:rgba(56,189,248,.06);border-color:rgba(56,189,248,.25);">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
            <span style="font-size:13.5px;font-weight:700;">🤖 AI 自然语言配置：</span>
            <input id="aiPromptInput" class="input" style="flex:1;min-width:240px;" placeholder="例如：把小米商城改到每天早上9点15 / 暂停海底捞 / 把 user/repo 的 daily.yml 加进来每晚10点跑" onkeydown="if(event.key==='Enter')submitAiPrompt()" />
            <button class="btn primary sm" onclick="submitAiPrompt()">✨ AI 解析预览</button>
            <button class="btn sm" onclick="scanReposModal()">🔍 自动扫描 GitHub 仓库</button>
          </div>
        </div>

        <div class="toolbar">
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            <button class="btn primary" onclick="openJobModal()">➕ 纳管新仓库</button>
            <button class="btn" onclick="loadDashboard(true)">🔄 实时同步状态</button>
            <button class="btn" onclick="previewOrSendDigest(false)">📊 预览今日汇总战报</button>
            <button class="btn" onclick="previewOrSendDigest(true)">📨 推送汇总早报到 TG</button>
            <button class="btn" onclick="runKeepAlive()">🛡️ 60天保活巡检</button>
            <button class="btn" onclick="openTgBindModal()">✈️ 绑定/更换 TG 机器人</button>
          </div>
          <div style="display:flex;gap:8px;">
            <button class="btn" onclick="triggerJob('')">🚀 一键全跑</button>
            <button class="btn sm" onclick="logoutKey()">🔑 退出密钥</button>
          </div>
        </div>

        <div id="jobsGrid" class="grid"></div>
      </div>
    </section>

    <!-- TAB 2: RECOMMENDED CHECK-IN ACTIONS MARKETPLACE -->
    <section id="viewMarket" class="hidden">
      <div style="margin-top:18px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;">
        <div>
          <h2 style="font-size:18px;">🌟 精选 GitHub Actions 自动签到与定时任务广场</h2>
          <p style="font-size:13px;color:var(--muted);margin-top:2px;">
            精选高 Star 开源项目与免写推送脚手架——Fork 后点「⚡ 一键填入纳管配置」，即可享受北京时间准点发车、60 天防休眠与 N 合 1 早报！
          </p>
        </div>
        <input id="marketSearch" class="search-input" style="min-width:240px;" placeholder="🔍 搜索平台 / 仓库 / 关键词..." oninput="renderMarketplace()" />
      </div>
      <div id="catPills" class="pill-row"></div>
      <div id="marketGrid" class="grid"></div>
    </section>
  </div>

  <!-- MODAL: LOGS / DIGEST / YAML VIEWER -->
  <div id="textModal" class="modal-backdrop" onclick="if(event.target===this)closeModal('textModal')">
    <div class="modal">
      <div class="modal-header">
        <span id="textModalTitle">详情</span>
        <div style="display:flex;gap:8px;">
          <button class="btn sm" onclick="copyModalText()">📋 复制内容</button>
          <button class="btn sm" onclick="closeModal('textModal')">✕ 关闭</button>
        </div>
      </div>
      <div class="modal-body">
        <div id="textModalHtml" style="font-size:13.5px;line-height:1.65;"></div>
        <pre id="textModalPre" class="codebox hidden"></pre>
      </div>
    </div>
  </div>

  <!-- MODAL: ADD / EDIT JOB -->
  <div id="jobModal" class="modal-backdrop" onclick="if(event.target===this)closeModal('jobModal')">
    <div class="modal" style="max-width:520px;">
      <div class="modal-header">
        <span>➕ 纳管 GitHub Actions 任务（实时存入 KV）</span>
        <button class="btn sm" onclick="closeModal('jobModal')">✕</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <label>任务短 ID（英文/连字符，用于 /logs &lt;id&gt;）</label>
          <input id="fId" class="input" placeholder="例如：bili 或 v2ex" />
        </div>
        <div class="form-row">
          <label>任务显示名称</label>
          <input id="fName" class="input" placeholder="例如：Bilibili 每日签到" />
        </div>
        <div class="form-row">
          <label>GitHub 仓库路径（owner/repo）</label>
          <input id="fRepo" class="input" placeholder="例如：你的用户名/bili-daily-checkin" />
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="form-row">
            <label>Workflow 文件名</label>
            <input id="fWf" class="input" placeholder="例如：daily.yml" />
          </div>
          <div class="form-row">
            <label>Cron 表达式（北京时间）</label>
            <input id="fCron" class="input" value="30 8 * * *" />
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="form-row">
            <label>分支名 (ref)</label>
            <input id="fRef" class="input" value="main" />
          </div>
          <div class="form-row">
            <label>失败自动重跑次数</label>
            <input id="fRetry" type="number" min="0" max="3" class="input" value="1" />
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px;">
          <button class="btn" onclick="closeModal('jobModal')">取消</button>
          <button class="btn primary" onclick="submitJobForm()">💾 保存纳管</button>
        </div>
      </div>
    </div>
  </div>

  <div id="toast" class="toast"></div>

  <script>
    const CATALOG = ${embeddedCatalog};
    const STORAGE_KEY = "ach_admin_key";
    let activeCategory = "all";
    let lastModalRawText = "";

    // Extract client-only #key=... / #setup=... fragments on arrival (never transmitted in HTTP URL)
    let pendingSetupTokenFromHash = "";
    (function initKeyFromHash() {
      if (location.hash.startsWith("#key=")) {
        const k = decodeURIComponent(location.hash.slice(5)).trim();
        if (k) localStorage.setItem(STORAGE_KEY, k);
        history.replaceState(null, "", location.pathname + location.search);
      } else if (location.hash.startsWith("#setup=")) {
        pendingSetupTokenFromHash = decodeURIComponent(location.hash.slice(7)).trim();
        history.replaceState(null, "", location.pathname + location.search);
      }
    })();

    function getKey() { return localStorage.getItem(STORAGE_KEY) || ""; }

    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.style.display = "block";
      clearTimeout(window.__toastTimer);
      window.__toastTimer = setTimeout(() => { el.style.display = "none"; }, 3200);
    }

    function esc(s) {
      return String(s ?? "")
        .replace(/&/g,"&amp;")
        .replace(/</g,"&lt;")
        .replace(/>/g,"&gt;")
        .replace(/"/g,"&quot;")
        .replace(/'/g,"&#39;");
    }

    function sanitizeHttpsUrl(rawUrl) {
      if (typeof rawUrl !== "string") return null;
      const trimmed = rawUrl.trim();
      if (!trimmed || /[\\u0000-\\u001F\\u007F]/.test(trimmed)) return null;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:") return null;
        if (!parsed.hostname || parsed.username || parsed.password) return null;
        return parsed.toString();
      } catch {
        return null;
      }
    }

    let bootstrapHasStaticTriggerSecret = false;

    async function apiFetch(path, opts = {}) {
      const headers = Object.assign({ "Authorization": "Bearer " + getKey() }, opts.headers || {});
      const resp = await fetch(path, Object.assign({}, opts, { headers }));
      if (resp.status === 401) {
        localStorage.removeItem(STORAGE_KEY);
        document.getElementById("dashContent").classList.add("hidden");
        document.getElementById("authGate").classList.remove("hidden");
        throw new Error("管理密钥无效或未登录");
      }
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || ("HTTP " + resp.status));
      return data;
    }

    function switchTab(tab) {
      const isDash = tab === "dash";
      document.getElementById("tabBtnDash").classList.toggle("active", isDash);
      document.getElementById("tabBtnMarket").classList.toggle("active", !isDash);
      document.getElementById("viewDash").classList.toggle("hidden", !isDash);
      document.getElementById("viewMarket").classList.toggle("hidden", isDash);
      if (isDash) initDashboardView();
      else renderMarketplace();
    }

    function saveKeyAndLoad() {
      const val = document.getElementById("secretInput").value.trim();
      if (!val) return showToast("请输入密钥");
      localStorage.setItem(STORAGE_KEY, val);
      loadDashboard(false);
    }

    function logoutKey() {
      localStorage.removeItem(STORAGE_KEY);
      initDashboardView();
    }

    async function initDashboardView() {
      try {
        const bootResp = await fetch("/api/bootstrap/status");
        if (bootResp.ok) {
          const st = await bootResp.json();
          if (st.needsBootstrap) {
            bootstrapHasStaticTriggerSecret = Boolean(st.hasStaticTriggerSecret);
            document.getElementById("bootstrapBox").classList.remove("hidden");
            if (pendingSetupTokenFromHash) {
              const tokenEl = document.getElementById("bootSetupToken");
              if (tokenEl) tokenEl.value = pendingSetupTokenFromHash;
            }
            if (st.setupTokenFrom === "secret") {
              const hintEl = document.getElementById("bootSetupTokenHint");
              if (hintEl) hintEl.innerHTML = "填写部署时设置的 <code>SETUP_TOKEN</code> Secret。";
            }
            if (st.hasEncryptionKey === false) {
              document.getElementById("bootEncKeyWarn")?.classList.remove("hidden");
            }
            const staticNoticeEl = document.getElementById("bootStaticSecretNotice");
            const adminKeyRowEl = document.getElementById("bootAdminKeyRow");
            const adminKeyInputEl = document.getElementById("bootAdminKey");
            if (staticNoticeEl) staticNoticeEl.classList.toggle("hidden", !bootstrapHasStaticTriggerSecret);
            if (adminKeyRowEl) adminKeyRowEl.classList.toggle("hidden", bootstrapHasStaticTriggerSecret);
            if (adminKeyInputEl) {
              adminKeyInputEl.disabled = bootstrapHasStaticTriggerSecret;
              if (bootstrapHasStaticTriggerSecret) adminKeyInputEl.value = "";
            }
            document.getElementById("authGate").classList.add("hidden");
            document.getElementById("dashContent").classList.add("hidden");
            return;
          }
          document.getElementById("bootstrapBox").classList.add("hidden");
        }
      } catch {}

      if (!getKey()) {
        document.getElementById("authGate").classList.remove("hidden");
        document.getElementById("dashContent").classList.add("hidden");
      } else {
        loadDashboard(false);
      }
    }

    let lastScannedCandidates = [];
    let lastScanNextPage = null;

    function candidateKey(c) {
      return String(c && c.repo || "").trim().toLowerCase() + "#" + String(c && c.workflowFile || "").trim();
    }

    function renderCandidateChecklistHtml(candidates, prefix, preserveCheckedKeys) {
      if (!candidates || candidates.length === 0) {
        return '<div style="padding:14px 4px;color:var(--muted);font-size:13px;">未扫描到包含 <code>.github/workflows/*.yml</code> 的仓库（可稍后去精选签到广场 Fork 模板）。</div>';
      }
      return candidates.map((c, idx) => {
        const key = candidateKey(c);
        const isChecked = preserveCheckedKeys
          ? preserveCheckedKeys.has(key)
          : (!c.alreadyManaged && !c.likelyCi);
        const checked = isChecked ? "checked" : "";
        const tag = c.alreadyManaged
          ? '<span class="badge ok">✅ 已纳管</span>'
          : (c.likelyCi ? '<span class="badge">⚙️ CI/构建</span>' : '<span class="badge warn">➕ 待纳管</span>');
        return '<label style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 2px;border-bottom:1px solid rgba(255,255,255,.06);cursor:pointer;font-size:13px;">' +
          '<div style="display:flex;align-items:center;gap:8px;">' +
            '<input type="checkbox" class="' + prefix + '-chk" data-idx="' + idx + '" ' + checked + ' />' +
            '<span><b>' + esc(c.repo) + '</b> · <code>' + esc(c.workflowFile) + '</code></span>' +
          '</div>' +
          tag +
        '</label>';
      }).join("");
    }

    async function loadMoreDiscoverCandidates(prefix) {
      if (!lastScanNextPage) return;
      const btnId = prefix === "boot" ? "bootScanMoreBtn" : "modalScanMoreBtn";
      const wrapId = prefix === "boot" ? "bootScanMoreWrap" : "modalScanMoreWrap";
      const listId = prefix === "boot" ? "bootScanList" : "modalScanList";
      const btn = document.getElementById(btnId);
      if (btn) { btn.disabled = true; btn.textContent = "⏳ 正在加载第 " + lastScanNextPage + " 页..."; }
      try {
        const prevChecked = new Set();
        document.querySelectorAll("." + prefix + "-chk:checked").forEach(el => {
          const c = lastScannedCandidates[Number(el.getAttribute("data-idx"))];
          if (c) prevChecked.add(candidateKey(c));
        });
        const existingKeys = new Set(lastScannedCandidates.map(candidateKey));
        const res = await apiFetch("/api/discover?page=" + lastScanNextPage + "&perPage=15");
        const added = (res.candidates || []).filter(c => {
          const key = candidateKey(c);
          if (existingKeys.has(key)) return false;
          existingKeys.add(key);
          return true;
        });
        for (const c of added) {
          lastScannedCandidates.push(c);
          if (!c.alreadyManaged && !c.likelyCi) prevChecked.add(candidateKey(c));
        }
        lastScanNextPage = res.hasMore ? res.nextPage : null;
        const listEl = document.getElementById(listId);
        if (listEl) listEl.innerHTML = renderCandidateChecklistHtml(lastScannedCandidates, prefix, prevChecked);
        const wrapEl = document.getElementById(wrapId);
        if (wrapEl) {
          if (lastScanNextPage) {
            wrapEl.classList.remove("hidden");
            if (btn) { btn.disabled = false; btn.textContent = "📥 加载第 " + lastScanNextPage + " 页仓库"; }
          } else {
            wrapEl.classList.add("hidden");
          }
        }
      } catch (e) {
        showToast("❌ " + e.message);
        if (btn) { btn.disabled = false; btn.textContent = "📥 重试加载下一页"; }
      }
    }

    function buildJobsPayloadFromChecked(checkboxClass, cron) {
      const boxes = Array.from(document.querySelectorAll("." + checkboxClass + ":checked"));
      const usedIds = new Set();
      const seenTargets = new Set();
      return boxes.map(box => {
        const c = lastScannedCandidates[Number(box.getAttribute("data-idx"))];
        if (!c) return null;
        const targetKey = candidateKey(c);
        if (seenTargets.has(targetKey)) return null;
        seenTargets.add(targetKey);
        const repoBase = c.repo.split("/")[1] || "job";
        let baseId = repoBase.toLowerCase().replace(/-(?:daily-)?checkin$/i, "").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 18) || "job";
        let id = baseId;
        if (usedIds.has(id)) {
          const wfSlug = c.workflowFile.replace(/\\.ya?ml$/i, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 8);
          id = wfSlug ? (baseId + "-" + wfSlug) : (baseId + "-2");
        }
        let n = 2;
        while (usedIds.has(id)) { id = baseId + "-" + (n++); }
        usedIds.add(id);
        const name = (c.workflowName && !/\\.ya?ml$/i.test(c.workflowName)) ? c.workflowName : repoBase;
        return {
          id,
          name,
          repo: c.repo,
          workflow: c.workflowFile,
          ref: c.defaultBranch || "main",
          cron: cron || "30 8 * * *",
          keepAlive: true,
          maxRetries: 1,
        };
      }).filter(Boolean);
    }

    function toggleBatchChecks(mode) {
      document.querySelectorAll(".boot-chk, .modal-chk").forEach(el => {
        const c = lastScannedCandidates[Number(el.getAttribute("data-idx"))];
        el.checked = mode === "recommended" ? Boolean(c && !c.alreadyManaged && !c.likelyCi) : false;
      });
    }

    function openAuthGateFromBootstrap() {
      document.getElementById("bootstrapBox")?.classList.add("hidden");
      document.getElementById("dashContent")?.classList.add("hidden");
      document.getElementById("authGate")?.classList.remove("hidden");
    }

    async function runZeroCliBootstrap() {
      const setupToken = document.getElementById("bootSetupToken").value.trim();
      const githubPat = document.getElementById("bootGhPat").value.trim();
      const botToken = document.getElementById("bootBotToken").value.trim();
      const adminKey = bootstrapHasStaticTriggerSecret
        ? ""
        : (document.getElementById("bootAdminKey")?.value || "").trim();
      if (!setupToken) {
        return showToast("请先填写初始化令牌（SETUP_TOKEN）");
      }
      if (!githubPat && !botToken) {
        return showToast("请至少填写 GitHub PAT（推荐）或 Telegram Bot Token 其中一项");
      }
      if (!bootstrapHasStaticTriggerSecret && adminKey && !/^[\\x21-\\x7E]{16,256}$/.test(adminKey)) {
        return showToast("自定义网页管理密钥需为 16-256 位可见 ASCII 字符（不含中文、空格或控制字符）");
      }
      const btn = document.getElementById("bootSubmitBtn");
      btn.disabled = true;
      btn.textContent = "⏳ 正在验证密钥并初始化实例...";
      try {
        const resp = await fetch("/api/bootstrap", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ setupToken, githubPat, botToken, adminKey }),
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || ("HTTP " + resp.status));
        if (data.triggerSecret) localStorage.setItem(STORAGE_KEY, data.triggerSecret);

        const safeClaimUrl = sanitizeHttpsUrl(data.claimUrl);
        if (safeClaimUrl && data.botUsername) {
          document.getElementById("bootBotName").textContent = "@" + data.botUsername;
          const claimLinkEl = document.getElementById("bootClaimLink");
          if (claimLinkEl) {
            claimLinkEl.href = safeClaimUrl;
            claimLinkEl.classList.remove("hidden");
          }
          document.getElementById("bootClaimPanel").classList.remove("hidden");
        } else if (data.usingStaticOwner && data.botUsername) {
          document.getElementById("bootBotName").textContent = "@" + data.botUsername;
          document.getElementById("bootClaimLink")?.classList.add("hidden");
          document.getElementById("bootClaimPanel").classList.remove("hidden");
          showToast("✅ @" + data.botUsername + " 已激活，当前实例使用预配置的静态 TG_CHAT_ID 管理员");
        }

        if (githubPat) {
          document.getElementById("bootFormArea").classList.add("hidden");
          if (!data.triggerSecret && !getKey()) {
            document.getElementById("bootUnlockPanel")?.classList.remove("hidden");
            showToast("✅ 初始化成功！请使用你预配置的 TRIGGER_SECRET 解锁控制台");
            return;
          }
          showToast("✅ 初始化成功！正在自动扫描你的 GitHub 仓库...");
          const disc = await apiFetch("/api/discover?page=1&perPage=15");
          lastScannedCandidates = disc.candidates || [];
          lastScanNextPage = disc.hasMore ? disc.nextPage : null;
          document.getElementById("bootScanList").innerHTML = renderCandidateChecklistHtml(lastScannedCandidates, "boot");
          const moreWrap = document.getElementById("bootScanMoreWrap");
          const moreBtn = document.getElementById("bootScanMoreBtn");
          if (lastScanNextPage) {
            moreWrap.classList.remove("hidden");
            moreBtn.textContent = "📥 加载第 " + lastScanNextPage + " 页仓库";
          } else {
            moreWrap.classList.add("hidden");
          }
          document.getElementById("bootScanPanel").classList.remove("hidden");
        } else {
          showToast("✅ Bot 已绑定！请点击绿色按钮去 Telegram 点 Start 认主");
        }
      } catch (e) {
        showToast("❌ " + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "⚡ 一键激活并自动扫描我的 GitHub 仓库";
      }
    }

    async function submitBatchFromBootstrap() {
      const cron = document.getElementById("bootBatchCron").value.trim() || "30 8 * * *";
      const jobs = buildJobsPayloadFromChecked("boot-chk", cron);
      if (jobs.length === 0) return finishBootstrapToDash();
      try {
        showToast("🚀 正在一键批量纳管 " + jobs.length + " 个仓库...");
        await apiFetch("/api/jobs/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jobs }),
        });
        showToast("🎉 已成功纳管 " + jobs.length + " 个任务！");
        finishBootstrapToDash();
      } catch (e) { showToast("❌ " + e.message); }
    }

    function finishBootstrapToDash() {
      document.getElementById("bootstrapBox").classList.add("hidden");
      loadDashboard(false);
    }

    async function checkClaimedAndEnter() {
      const resp = await fetch("/api/bootstrap/status").then(r => r.json());
      if (resp.initialized) {
        document.getElementById("bootstrapBox").classList.add("hidden");
        if (!getKey()) {
          document.getElementById("authGate").classList.remove("hidden");
          showToast("🎉 认主成功！请使用预配置的 TRIGGER_SECRET 解锁控制台");
          return;
        }
        loadDashboard(false);
        showToast("🎉 欢迎进入任务总控台！");
      } else {
        showToast("⏳ 尚未检测到认主，请先点击绿色链接在 Telegram 点 Start");
      }
    }

    async function loadDashboard(syncNow) {
      try {
        if (syncNow) showToast("⏳ 正在同步 GitHub 最新状态...");
        const data = await apiFetch("/api/dashboard" + (syncNow ? "?sync=1" : ""));
        document.getElementById("authGate").classList.add("hidden");
        document.getElementById("dashContent").classList.remove("hidden");
        renderJobs(data.config, data.state);
        if (syncNow) showToast("✅ 状态已同步");
      } catch (e) {
        showToast("❌ " + e.message);
      }
    }

    function renderJobs(config, state) {
      const jobs = config.jobs || [];
      const paused = new Set(state.pausedJobs || []);
      const running = new Set();
      (state.activeBatches || []).forEach(b => (b.items || []).forEach(it => {
        if (it.status === "dispatched" || it.status === "running") running.add(it.jobId);
      }));

      let ok = 0, run = 0, other = 0;
      const cards = jobs.map(j => {
        const isPaused = j.enabled === false || paused.has(j.id);
        const isRun = running.has(j.id);
        const latest = (state.latestRuns || {})[j.id];

        let badge = '<span class="badge">⚪ 待首次运行</span>';
        if (isRun) { run++; badge = '<span class="badge warn">⏳ 运行中</span>'; }
        else if (isPaused) { other++; badge = '<span class="badge warn">⏸️ 已暂停</span>'; }
        else if (latest) {
          if (latest.status === "completed" && latest.conclusion === "success") {
            ok++;
            const sec = latest.durationSeconds != null ? Math.round(latest.durationSeconds) + "s" : "-";
            badge = '<span class="badge ok">✅ 成功 · ' + sec + '</span>';
          } else {
            other++;
            badge = '<span class="badge err">❌ ' + esc(latest.conclusion || latest.status) + '</span>';
          }
        }

        const safeRunUrl = latest ? sanitizeHttpsUrl(latest.htmlUrl) : null;
        const runLink = safeRunUrl
          ? '<a href="' + esc(safeRunUrl) + '" target="_blank" rel="noopener noreferrer">查看 GitHub Run ↗</a>'
          : '<span>暂无记录</span>';

        const summaryBlock = latest && latest.summary
          ? '<div class="tip" style="color:#cbd5e1;border-color:var(--border);background:#0b1325;font-family:monospace;white-space:pre-line;">' + esc(latest.summary) + '</div>'
          : '';

        return '<div class="card">' +
          '<div>' +
            '<div class="card-head">' +
              '<div class="card-title">' + esc(j.name) + ' <span class="secret-tag">' + esc(j.id) + '</span></div>' +
              badge +
            '</div>' +
            '<div class="meta" style="margin-top:8px;">' +
              '<span>📦 ' + esc(j.repo) + '</span>' +
              '<span>📄 ' + esc(j.workflow) + '</span>' +
              '<span>⏱ ' + esc(j.cron) + '</span>' +
              runLink +
            '</div>' +
            (summaryBlock ? '<div style="margin-top:10px;">' + summaryBlock + '</div>' : '') +
          '</div>' +
          '<div class="card-actions">' +
            '<button class="btn sm primary" data-job-action="trigger" data-job-id="' + esc(j.id) + '">⚡ 立即运行</button>' +
            '<button class="btn sm" data-job-action="logs" data-job-id="' + esc(j.id) + '" data-job-name="' + esc(j.name) + '">📜 查看日志</button>' +
            '<button class="btn sm" data-job-action="toggle" data-job-id="' + esc(j.id) + '">' + (isPaused ? '▶️ 恢复定时' : '⏸️ 暂停定时') + '</button>' +
            '<button class="btn sm danger" data-job-action="delete" data-job-id="' + esc(j.id) + '">🗑️ 移除</button>' +
          '</div>' +
        '</div>';
      });

      document.getElementById("kpiTotal").textContent = jobs.length;
      document.getElementById("kpiOk").textContent = ok;
      document.getElementById("kpiRun").textContent = run;
      document.getElementById("kpiOther").textContent = other;
      document.getElementById("jobsGrid").innerHTML = cards.join("") || '<p style="color:var(--muted)">暂无任务，点击左上角「纳管新仓库」或去精选广场一键导入吧！</p>';
    }

    document.getElementById("jobsGrid").addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-job-action]");
      if (!btn) return;
      const action = btn.getAttribute("data-job-action");
      const jobId = btn.getAttribute("data-job-id") || "";
      const jobName = btn.getAttribute("data-job-name") || jobId;
      if (action === "trigger") triggerJob(jobId);
      else if (action === "logs") viewJobLog(jobId, jobName);
      else if (action === "toggle") toggleJob(jobId);
      else if (action === "delete") deleteJob(jobId);
    });

    async function triggerJob(jobId) {
      if (!jobId && !confirm("确认立即触发全部已启用的任务吗？")) return;
      try {
        showToast("🚀 正在下发 workflow_dispatch...");
        const res = await apiFetch("/api/trigger", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(jobId ? { jobId } : {}),
        });
        const items = (res.batch && Array.isArray(res.batch.items)) ? res.batch.items : [];
        const accepted = typeof res.accepted === "number"
          ? res.accepted
          : items.filter(i => i.status !== "dispatch_failed").length;
        const indeterminate = typeof res.indeterminate === "number" ? res.indeterminate : 0;
        const failed = typeof res.failed === "number"
          ? res.failed
          : items.filter(i => i.status === "dispatch_failed").length;
        const unattempted = typeof res.unattempted === "number"
          ? res.unattempted
          : (typeof res.deferred === "number"
            ? res.deferred
            : (typeof res.deferredCount === "number" ? res.deferredCount : 0));
        const unattemptedIds = Array.isArray(res.unattemptedJobIds) ? res.unattemptedJobIds : [];
        const skippedIds = Array.isArray(res.skippedJobIds) ? res.skippedJobIds : [];
        const skipped = typeof res.skipped === "number" ? res.skipped : skippedIds.length;
        const parts = [];
        if (accepted > 0) parts.push("已受理 " + accepted + " 个");
        if (indeterminate > 0) parts.push("待确认 " + indeterminate + " 个");
        if (failed > 0) parts.push("失败 " + failed + " 个");
        if (skipped > 0) {
          const preview = skippedIds.slice(0, 5).join(", ");
          const more = skippedIds.length > 5 ? " 等" : "";
          parts.push("因配置变更跳过 " + skipped + " 个" + (preview ? "（" + preview + more + "）" : ""));
        }
        if (unattempted > 0) {
          const preview = unattemptedIds.slice(0, 5).join(", ");
          const more = unattemptedIds.length > 5 ? " 等" : "";
          parts.push(
            "未尝试 " + unattempted + " 个（超单次上限，需手动重试" +
            (preview ? "：" + preview + more : "") + "）"
          );
        }
        if (accepted === 0 && indeterminate === 0 && failed > 0) {
          showToast("❌ 触发失败：" + parts.join("，"));
        } else if (indeterminate > 0 || failed > 0 || unattempted > 0 || skipped > 0) {
          showToast("⚠️ 触发结果：" + parts.join("，"));
        } else {
          showToast("✅ 已触发 " + accepted + " 个任务！");
        }
        loadDashboard(false);
      } catch (e) { showToast("❌ " + e.message); }
    }

    async function toggleJob(jobId) {
      try {
        const res = await apiFetch("/api/toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jobId }),
        });
        showToast(res.paused ? "⏸️ 已暂停定时" : "▶️ 已恢复定时");
        loadDashboard(false);
      } catch (e) { showToast("❌ " + e.message); }
    }

    async function deleteJob(jobId) {
      if (!confirm("确认从管家配置中移除任务 [" + jobId + "] 吗？（不会修改你的 GitHub 仓库）")) return;
      try {
        await apiFetch("/api/jobs?jobId=" + encodeURIComponent(jobId), { method: "DELETE" });
        showToast("🗑️ 已移除 " + jobId);
        loadDashboard(false);
      } catch (e) { showToast("❌ " + e.message); }
    }

    async function viewJobLog(jobId, name) {
      try {
        showToast("📜 正在拉取 " + name + " 最新日志...");
        const res = await apiFetch("/api/logs?jobId=" + encodeURIComponent(jobId) + "&lines=35");
        openTextModal("📜 " + name + " · Run #" + (res.runId || "-"), "", res.log || "（暂无输出）");
      } catch (e) { showToast("❌ " + e.message); }
    }

    async function previewOrSendDigest(sendToTelegram) {
      try {
        showToast("⏳ 正在汇总全部仓库最新执行结果...");
        const res = await apiFetch("/api/digest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sendToTelegram }),
        });
        if (sendToTelegram) showToast("📨 已推送汇总早报到你的 Telegram！");
        openTextModal("📊 N 合 1 实时战报汇总", res.html.replace(/\\n/g, "<br/>"), "");
        loadDashboard(false);
      } catch (e) { showToast("❌ " + e.message); }
    }

    async function runKeepAlive() {
      try {
        showToast("🛡️ 正在巡检仓库 60 天休眠状态...");
        const res = await apiFetch("/api/keepalive", { method: "POST" });
        const suffix = res.remainingCount > 0 ? "（剩余 " + res.remainingCount + " 个将分批继续）" : "";
        showToast("🛡️ 已巡检 " + res.checkedCount + "/" + (res.totalTargets ?? res.checkedCount) + " 个工作流，唤醒 " + res.rescued.length + " 个" + suffix);
      } catch (e) { showToast("❌ " + e.message); }
    }

    let pendingWebAiPlan = null;
    let webAiPlanSeq = 0;
    let textModalSeq = 0;
    let webAiApplyBusy = false;
    let aiDraftRev = 0;
    document.getElementById("aiPromptInput")?.addEventListener("input", () => { aiDraftRev += 1; });
    async function submitAiPrompt() {
      const draftRev = ++aiDraftRev;
      const prompt = document.getElementById("aiPromptInput").value;
      if (!prompt.trim()) return showToast("请输入一句配置指令");
      const seq = ++webAiPlanSeq;
      const startModalSeq = textModalSeq;
      const draft = prompt;
      pendingWebAiPlan = null;
      try {
        showToast("🤖 AI 正在解析配置意图...");
        const res = await apiFetch("/api/ai/plan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt }),
        });
        if (seq !== webAiPlanSeq || textModalSeq !== startModalSeq) return;
        const acts = (res.plan.actions || []).map(a => {
          if (a.type === "upsert_job") {
            const j = a.job;
            const details = ["ref", "timezone", "enabled", "keepAlive", "maxRetries", "timeoutMinutes", "inputs", "extractRegex"]
              .filter(key => j[key] !== undefined)
              .map(key => key + "=" + esc(key === "inputs" ? JSON.stringify(j[key]) : String(j[key])));
            return "➕ 纳管 <b>" + esc(j.name?.trim() || j.id) + "</b> (" + esc(j.repo) + " · " +
              esc(j.workflow) + " · " + esc(j.cron) + ")" +
              (details.length ? "<br/><code>" + details.join("</code> · <code>") + "</code>" : "");
          }
          if (a.type === "update_cron") return "⏱ 改时 <b>" + esc(a.jobName) + "</b>: <code>" + esc(a.oldCron) + "</code> → <code>" + esc(a.newCron) + "</code>";
          return "• " + esc(a.type) + ": <b>" + esc(a.jobName || "") + "</b>";
        }).join("<br/>");
        const rawAdvice = res.plan.adviceHtml || "";
        const advice = rawAdvice
          ? (res.plan.engine === "llm" && /[<>]/.test(rawAdvice) ? esc(rawAdvice) : rawAdvice).replace(/\\n/g, "<br/>")
          : "";
        const confirmBtn = (res.plan.actions || []).length > 0
          ? '<div style="margin-top:14px;"><button id="webAiApplyBtn" class="btn primary" data-plan-id="' + esc(res.plan.planId || "") + '">✅ 确认应用变更</button></div>'
          : '';
        openTextModal(
          "🤖 AI 配置方案预览",
          "<b>识别结果：</b>" + esc(res.plan.summary) + "<br/><br/>" + [acts, advice].filter(Boolean).join("<br/><br/>") + confirmBtn,
          ""
        );
        pendingWebAiPlan = { plan: res.plan, modalSeq: textModalSeq, draft, draftRev };
        const btn = document.getElementById("webAiApplyBtn");
        if (btn) btn.addEventListener("click", () => applyWebAiPlan(btn.getAttribute("data-plan-id") || ""));
      } catch (e) { if (seq === webAiPlanSeq) showToast("❌ " + e.message); }
    }

    async function applyWebAiPlan(clickedPlanId) {
      const entry = pendingWebAiPlan;
      if (!entry || !entry.plan) return;
      if (webAiApplyBusy) return showToast("⏳ 上一笔变更仍在应用中，请稍候");
      if (clickedPlanId && (entry.plan.planId || "") !== clickedPlanId) return;
      webAiApplyBusy = true;
      const btn = document.getElementById("webAiApplyBtn");
      if (btn) btn.disabled = true;
      try {
        const res = await apiFetch("/api/ai/apply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ plan: entry.plan }),
        });
        if (pendingWebAiPlan === entry && textModalSeq === entry.modalSeq) closeModal("textModal");
        const inputEl = document.getElementById("aiPromptInput");
        if (inputEl && inputEl.value === entry.draft && aiDraftRev === entry.draftRev) inputEl.value = "";
        showToast(res.alreadyApplied ? "✅ 该配置变更此前已生效" : "✅ AI 配置已生效！");
        loadDashboard(false);
      } catch (e) { showToast("❌ " + e.message); }
      finally {
        webAiApplyBusy = false;
        if (btn && pendingWebAiPlan === entry && textModalSeq === entry.modalSeq) btn.disabled = false;
      }
    }

    async function scanReposModal() {
      try {
        showToast("🔍 正在扫描你 GitHub 账号下的工作流...");
        const res = await apiFetch("/api/discover?page=1&perPage=15");
        lastScannedCandidates = res.candidates || [];
        lastScanNextPage = res.hasMore ? res.nextPage : null;
        const checklist = '<div id="modalScanList">' + renderCandidateChecklistHtml(lastScannedCandidates, "modal") + '</div>';
        const moreBtnHtml =
          '<div id="modalScanMoreWrap" class="' + (lastScanNextPage ? '' : 'hidden') + '" style="margin-top:10px;text-align:center;">' +
            '<button id="modalScanMoreBtn" class="btn sm" onclick="loadMoreDiscoverCandidates(\\'modal\\')">📥 加载第 ' + (lastScanNextPage || 2) + ' 页仓库</button>' +
          '</div>';
        const footer =
          '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin-top:14px;padding-top:12px;border-top:1px solid var(--border);">' +
            '<div style="display:flex;align-items:center;gap:8px;">' +
              '<span style="font-size:12.5px;color:var(--muted);">批量定时：</span>' +
              '<input id="modalBatchCron" class="input" style="width:130px;padding:6px 10px;" value="30 8 * * *" />' +
              '<a href="javascript:void(0)" style="font-size:12px;" onclick="toggleBatchChecks(\\'recommended\\')">全选推荐</a>' +
              '<a href="javascript:void(0)" style="font-size:12px;" onclick="toggleBatchChecks(\\'none\\')">清空</a>' +
            '</div>' +
            '<button class="btn primary sm" onclick="submitBatchFromModal()">🚀 一键批量纳管勾选仓库</button>' +
          '</div>';
        openTextModal("🔍 自动发现的 GitHub Actions 仓库（勾选一键批量接入）", checklist + moreBtnHtml + footer, "");
      } catch (e) { showToast("❌ " + e.message); }
    }

    async function submitBatchFromModal() {
      const cron = (document.getElementById("modalBatchCron")?.value || "30 8 * * *").trim();
      const jobs = buildJobsPayloadFromChecked("modal-chk", cron);
      if (jobs.length === 0) return showToast("请先勾选至少 1 个要接入的仓库");
      try {
        await apiFetch("/api/jobs/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jobs }),
        });
        closeModal("textModal");
        showToast("🎉 已批量接入 " + jobs.length + " 个仓库！");
        loadDashboard(false);
      } catch (e) { showToast("❌ " + e.message); }
    }

    function openTgBindModal() {
      const html =
        '<p style="font-size:13px;color:var(--muted);margin-bottom:12px;">' +
          '如果在首次初始化时跳过了 Telegram，或者想更换新机器人，请在下方粘贴从 <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a> 获取的 Bot Token：' +
        '</p>' +
        '<div style="display:flex;gap:8px;">' +
          '<input id="bindTgTokenInput" type="password" class="input" style="flex:1;" placeholder="123456789:AAH..." />' +
          '<button class="btn primary" onclick="submitTgBindModal()">⚡ 绑定并生成认主链接</button>' +
        '</div>' +
        '<div id="bindTgResult" style="margin-top:14px;"></div>';
      openTextModal("✈️ 绑定 / 更换 Telegram 机器人", html, "");
    }

    async function submitTgBindModal() {
      const botToken = (document.getElementById("bindTgTokenInput")?.value || "").trim();
      if (!botToken) return showToast("请粘贴 Bot Token");
      try {
        showToast("⏳ 正在注册 Telegram Webhook 与指令菜单...");
        const res = await apiFetch("/api/settings/telegram", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ botToken }),
        });
        const safeClaimUrl = sanitizeHttpsUrl(res.claimUrl);
        const warningHtml = res.warning
          ? '<div style="margin-top:10px;color:#fbbf24;">⚠️ ' + esc(res.warning) + '</div>'
          : '';
        document.getElementById("bindTgResult").innerHTML = safeClaimUrl
          ? '<div class="tip" style="border-color:rgba(34,197,94,.4);background:rgba(34,197,94,.1);color:#e2e8f0;">' +
              '✅ 已成功绑定 <b>@' + esc(res.botUsername) + '</b>！请点击下方按钮打开 Telegram 点 <b>Start</b> 完成管理员认主：<br/><br/>' +
              '<a class="btn primary sm" href="' + esc(safeClaimUrl) + '" target="_blank" rel="noopener noreferrer">✈️ 打开 Telegram 点击 Start 认主</a>' +
              warningHtml +
            '</div>'
          : res.usingStaticOwner
            ? '<div class="tip" style="border-color:rgba(34,197,94,.4);background:rgba(34,197,94,.1);color:#e2e8f0;">' +
                '✅ 已成功绑定 <b>@' + esc(res.botUsername) + '</b>！当前实例已通过环境变量静态配置 <code>TG_CHAT_ID</code> 管理员，无需认主链接，预配置管理员持续生效。' +
                warningHtml +
              '</div>'
            : '<div class="tip" style="border-color:rgba(34,197,94,.4);background:rgba(34,197,94,.1);color:#e2e8f0;">' +
                '✅ 已刷新 <b>@' + esc(res.botUsername) + '</b> 的 Webhook 配置，当前管理员绑定保持不变。' +
                warningHtml +
              '</div>';
      } catch (e) { showToast("❌ " + e.message); }
    }

    function openJobModal(prefill) {
      document.getElementById("fId").value = prefill?.id || "";
      document.getElementById("fName").value = prefill?.name || "";
      document.getElementById("fRepo").value = prefill?.repo || "";
      document.getElementById("fWf").value = prefill?.workflow || "daily.yml";
      document.getElementById("fCron").value = prefill?.cron || "30 8 * * *";
      document.getElementById("fRef").value = "main";
      document.getElementById("fRetry").value = "1";
      document.getElementById("jobModal").classList.add("open");
    }

    async function submitJobForm() {
      const payload = {
        id: document.getElementById("fId").value.trim(),
        name: document.getElementById("fName").value.trim(),
        repo: document.getElementById("fRepo").value.trim(),
        workflow: document.getElementById("fWf").value.trim(),
        cron: document.getElementById("fCron").value.trim(),
        ref: document.getElementById("fRef").value.trim() || "main",
        maxRetries: Number(document.getElementById("fRetry").value || 1),
        keepAlive: true,
      };
      try {
        if (!getKey()) {
          closeModal("jobModal");
          switchTab("dash");
          return showToast("请先输入 TRIGGER_SECRET 解锁后再保存");
        }
        const res = await apiFetch("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        closeModal("jobModal");
        const assignedNote = res.jobId && res.jobId !== payload.id ? "（ID: " + res.jobId + "）" : "";
        showToast("✅ 已成功纳管：" + (payload.name || res.jobId || payload.id) + assignedNote);
        switchTab("dash");
      } catch (e) { showToast("❌ " + e.message); }
    }

    function renderMarketplace() {
      const pillsHtml = CATALOG.categories.map(c =>
        '<button class="pill ' + (c.key === activeCategory ? 'active' : '') + '" onclick="activeCategory=\\'' + c.key + '\\';renderMarketplace()">' + esc(c.label) + '</button>'
      ).join("");
      document.getElementById("catPills").innerHTML = pillsHtml;

      const q = (document.getElementById("marketSearch").value || "").trim().toLowerCase();
      const filtered = CATALOG.items.filter(it => {
        if (activeCategory !== "all" && it.category !== activeCategory) return false;
        if (!q) return true;
        return (it.name + " " + it.upstreamRepo + " " + it.description).toLowerCase().includes(q);
      });

      document.getElementById("marketGrid").innerHTML = filtered.map(it => {
        const secrets = (it.secretsNeeded || []).map(s => '<span class="secret-tag">' + esc(s) + '</span>').join(" ");
        const safeRepoUrl = sanitizeHttpsUrl(it.repoUrl);
        const yamlBtn = it.starterYaml
          ? '<button class="btn sm" onclick="showStarterYaml(\\'' + esc(it.id) + '\\')">📄 复制免推送 YAML</button>'
          : '';
        return '<div class="card">' +
          '<div style="display:flex;flex-direction:column;gap:10px;">' +
            '<div class="card-head">' +
              '<div class="card-title">' + esc(it.icon) + ' ' + esc(it.name) + '</div>' +
              '<span class="badge ok">' + esc(it.stars) + '</span>' +
            '</div>' +
            '<div class="desc">' + esc(it.description) + '</div>' +
            '<div class="meta">' +
              (safeRepoUrl
                ? '<a href="' + esc(safeRepoUrl) + '" target="_blank" rel="noopener noreferrer">📦 ' + esc(it.upstreamRepo) + ' ↗</a>'
                : '<span>📦 ' + esc(it.upstreamRepo) + '</span>') +
              '<span>⏱ 推荐: <code>' + esc(it.suggestedCron) + '</code></span>' +
            '</div>' +
            '<div style="font-size:12px;color:var(--muted);">🔑 需配 Secret：' + secrets + '</div>' +
            '<div class="tip">💡 ' + esc(it.setupTip) + '</div>' +
          '</div>' +
          '<div class="card-actions">' +
            '<button class="btn sm primary" onclick="importTemplate(\\'' + esc(it.id) + '\\')">⚡ 一键填入纳管配置</button>' +
            yamlBtn +
            (safeRepoUrl
              ? '<a class="btn sm" href="' + esc(safeRepoUrl) + '" target="_blank" rel="noopener noreferrer">🍴 去 GitHub Fork</a>'
              : '') +
          '</div>' +
        '</div>';
      }).join("");
    }

    function importTemplate(itemId) {
      const it = CATALOG.items.find(x => x.id === itemId);
      if (!it) return;
      const repoName = it.upstreamRepo.split("/")[1] || "my-checkin";
      openJobModal({
        id: it.suggestedId,
        name: it.name.split("（")[0],
        repo: "你的GitHub用户名/" + repoName,
        workflow: it.suggestedWorkflow,
        cron: it.suggestedCron,
      });
    }

    function showStarterYaml(itemId) {
      const it = CATALOG.items.find(x => x.id === itemId);
      if (!it || !it.starterYaml) return;
      openTextModal("📄 " + it.name + " · .github/workflows/" + it.suggestedWorkflow, "", it.starterYaml);
    }

    function openTextModal(title, richHtml, preText) {
      textModalSeq += 1;
      pendingWebAiPlan = null;
      document.getElementById("textModalTitle").textContent = title;
      const htmlEl = document.getElementById("textModalHtml");
      const preEl = document.getElementById("textModalPre");
      htmlEl.innerHTML = richHtml || "";
      htmlEl.classList.toggle("hidden", !richHtml);
      preEl.textContent = preText || "";
      preEl.classList.toggle("hidden", !preText);
      lastModalRawText = preText || htmlEl.innerText || "";
      document.getElementById("textModal").classList.add("open");
    }

    function copyModalText() {
      navigator.clipboard.writeText(lastModalRawText).then(() => showToast("📋 已复制到剪贴板"));
    }

    function closeModal(id) {
      document.getElementById(id).classList.remove("open");
      if (id === "textModal") { textModalSeq += 1; webAiPlanSeq += 1; pendingWebAiPlan = null; }
    }

    // Boot
    initDashboardView();
  </script>
</body>
</html>`;
}
