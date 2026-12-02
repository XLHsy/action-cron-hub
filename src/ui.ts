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
      <div id="bootstrapBox" class="auth-box hidden" style="max-width:540px;text-align:left;">
        <h3 style="margin-bottom:6px;text-align:center;">🎉 零命令行 · 1 步激活你的专属管家</h3>
        <p style="font-size:13px;color:var(--muted);margin-bottom:16px;text-align:center;">
          检测到这是刚部署好的全新实例！只需粘贴你向 <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a> 申请的 Bot Token，即可自动注册 Webhook、菜单并生成专属 TG 认主链接：
        </p>
        <div style="display:flex;flex-direction:column;gap:12px;">
          <div class="form-row">
            <label>1. Telegram Bot Token（必填，来自 @BotFather）</label>
            <input id="bootBotToken" type="password" class="input" placeholder="例如：123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxx" />
          </div>
          <div class="form-row">
            <label>2. 自定义网页管理密码（可选，留空自动生成随机密钥）</label>
            <input id="bootAdminKey" type="text" class="input" placeholder="留空自动生成安全密钥..." />
          </div>
          <button id="bootSubmitBtn" class="btn primary" style="justify-content:center;padding:10px 14px;" onclick="runZeroCliBootstrap()">⚡ 一键激活 Bot 并生成 TG 认主链接</button>
        </div>
        <div id="bootClaimPanel" class="hidden" style="margin-top:16px;padding:14px;border-radius:12px;background:rgba(34,197,94,.1);border:1px solid rgba(34,197,94,.35);">
          <div style="font-weight:700;color:#4ade80;margin-bottom:6px;">✅ Bot 激活成功！最后一步：点击下方按钮在 Telegram 认主</div>
          <p style="font-size:12.5px;color:#cbd5e1;margin-bottom:12px;">
            点击链接打开你的机器人 <b id="bootBotName"></b> 并点 <b>Start</b>，系统会自动绑定你为唯一管理员并立即弹出 <code>/setup</code> 扫库向导！
          </p>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            <a id="bootClaimLink" class="btn primary" href="#" target="_blank" rel="noopener">✈️ 打开 Telegram 点击 Start 认主</a>
            <button class="btn" onclick="checkClaimedAndEnter()">🔄 我已点 Start，进入总控台</button>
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

    // Extract client-only #key=... fragment on arrival (never transmitted in HTTP URL)
    (function initKeyFromHash() {
      if (location.hash.startsWith("#key=")) {
        const k = decodeURIComponent(location.hash.slice(5)).trim();
        if (k) localStorage.setItem(STORAGE_KEY, k);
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
      return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
    }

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
            document.getElementById("bootstrapBox").classList.remove("hidden");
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

    async function runZeroCliBootstrap() {
      const botToken = document.getElementById("bootBotToken").value.trim();
      const adminKey = document.getElementById("bootAdminKey").value.trim();
      if (!botToken) return showToast("请先粘贴从 @BotFather 获取的 Bot Token");
      const btn = document.getElementById("bootSubmitBtn");
      btn.disabled = true;
      btn.textContent = "⏳ 正在校验 Token 并自动注册 Webhook...";
      try {
        const resp = await fetch("/api/bootstrap", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ botToken, adminKey }),
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || ("HTTP " + resp.status));
        if (data.triggerSecret) localStorage.setItem(STORAGE_KEY, data.triggerSecret);
        document.getElementById("bootBotName").textContent = "@" + data.botUsername;
        document.getElementById("bootClaimLink").href = data.claimUrl;
        document.getElementById("bootClaimPanel").classList.remove("hidden");
        showToast("✅ Webhook 与菜单已自动绑定！请点击绿色按钮去 TG 认主");
      } catch (e) {
        showToast("❌ " + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "⚡ 一键激活 Bot 并生成 TG 认主链接";
      }
    }

    async function checkClaimedAndEnter() {
      const resp = await fetch("/api/bootstrap/status").then(r => r.json());
      if (resp.initialized) {
        document.getElementById("bootstrapBox").classList.add("hidden");
        loadDashboard(false);
        showToast("🎉 认主成功，欢迎进入总控台！");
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

        const runLink = latest && latest.htmlUrl
          ? '<a href="' + esc(latest.htmlUrl) + '" target="_blank" rel="noopener">查看 GitHub Run ↗</a>'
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
            '<button class="btn sm primary" onclick="triggerJob(\\'' + esc(j.id) + '\\')">⚡ 立即运行</button>' +
            '<button class="btn sm" onclick="viewJobLog(\\'' + esc(j.id) + '\\', \\'' + esc(j.name) + '\\')">📜 查看日志</button>' +
            '<button class="btn sm" onclick="toggleJob(\\'' + esc(j.id) + '\\')">' + (isPaused ? '▶️ 恢复定时' : '⏸️ 暂停定时') + '</button>' +
            '<button class="btn sm danger" onclick="deleteJob(\\'' + esc(j.id) + '\\')">🗑️ 移除</button>' +
          '</div>' +
        '</div>';
      });

      document.getElementById("kpiTotal").textContent = jobs.length;
      document.getElementById("kpiOk").textContent = ok;
      document.getElementById("kpiRun").textContent = run;
      document.getElementById("kpiOther").textContent = other;
      document.getElementById("jobsGrid").innerHTML = cards.join("") || '<p style="color:var(--muted)">暂无任务，点击左上角「纳管新仓库」或去精选广场一键导入吧！</p>';
    }

    async function triggerJob(jobId) {
      if (!jobId && !confirm("确认立即触发全部已启用的任务吗？")) return;
      try {
        showToast("🚀 正在下发 workflow_dispatch...");
        const res = await apiFetch("/api/trigger", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(jobId ? { jobId } : {}),
        });
        showToast("✅ 已触发 " + res.batch.items.length + " 个任务！");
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
        showToast("🛡️ 正在巡检全部仓库 60 天休眠状态...");
        const res = await apiFetch("/api/keepalive", { method: "POST" });
        showToast("🛡️ 已巡检 " + res.checkedCount + " 个工作流，唤醒 " + res.rescued.length + " 个");
      } catch (e) { showToast("❌ " + e.message); }
    }

    let pendingWebAiPlan = null;
    async function submitAiPrompt() {
      const prompt = document.getElementById("aiPromptInput").value.trim();
      if (!prompt) return showToast("请输入一句配置指令");
      try {
        showToast("🤖 AI 正在解析配置意图...");
        const res = await apiFetch("/api/ai/plan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt }),
        });
        pendingWebAiPlan = res.plan;
        const acts = (res.plan.actions || []).map(a => {
          if (a.type === "upsert_job") return "➕ 纳管 <b>" + esc(a.job.name) + "</b> (" + esc(a.job.repo) + " · " + esc(a.job.cron) + ")";
          if (a.type === "update_cron") return "⏱ 改时 <b>" + esc(a.jobName) + "</b>: <code>" + esc(a.oldCron) + "</code> → <code>" + esc(a.newCron) + "</code>";
          return "• " + esc(a.type) + ": <b>" + esc(a.jobName || "") + "</b>";
        }).join("<br/>");
        const confirmBtn = (res.plan.actions || []).length > 0
          ? '<div style="margin-top:14px;"><button class="btn primary" onclick="applyWebAiPlan()">✅ 确认应用变更</button></div>'
          : '';
        openTextModal(
          "🤖 AI 配置方案预览",
          "<b>识别结果：</b>" + esc(res.plan.summary) + "<br/><br/>" + (acts || res.plan.adviceHtml || "") + confirmBtn,
          ""
        );
      } catch (e) { showToast("❌ " + e.message); }
    }

    async function applyWebAiPlan() {
      if (!pendingWebAiPlan) return;
      try {
        await apiFetch("/api/ai/apply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ plan: pendingWebAiPlan }),
        });
        closeModal("textModal");
        document.getElementById("aiPromptInput").value = "";
        showToast("✅ AI 配置已生效！");
        loadDashboard(false);
      } catch (e) { showToast("❌ " + e.message); }
    }

    async function scanReposModal() {
      try {
        showToast("🔍 正在扫描你 GitHub 账号下的工作流...");
        const res = await apiFetch("/api/discover");
        const list = (res.candidates || []).map(c => {
          const shortName = c.repo.split("/")[1] || c.repo;
          const btn = c.alreadyManaged
            ? '<span class="badge ok">✅ 已纳管</span>'
            : '<button class="btn sm primary" onclick="closeModal(\\'textModal\\');openJobModal({id:\\'' + esc(shortName.toLowerCase().replace(/[^a-z0-9-]+/g,'-').slice(0,20)) + '\\',name:\\'' + esc(c.workflowName || shortName) + '\\',repo:\\'' + esc(c.repo) + '\\',workflow:\\'' + esc(c.workflowFile) + '\\',cron:\\'30 8 * * *\\'})">➕ 一键接入</button>';
          return '<div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);">' +
            '<div><b>' + esc(c.repo) + '</b> · <code>' + esc(c.workflowFile) + '</code></div>' + btn + '</div>';
        }).join("");
        openTextModal("🔍 自动发现的 GitHub Actions 仓库", list || "未发现可接入的 workflow 文件", "");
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
        await apiFetch("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        closeModal("jobModal");
        showToast("✅ 已成功纳管：" + payload.name);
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
        const repoTail = it.upstreamRepo.split("/")[1] || "my-checkin";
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
              '<a href="' + esc(it.repoUrl) + '" target="_blank" rel="noopener">📦 ' + esc(it.upstreamRepo) + ' ↗</a>' +
              '<span>⏱ 推荐: <code>' + esc(it.suggestedCron) + '</code></span>' +
            '</div>' +
            '<div style="font-size:12px;color:var(--muted);">🔑 需配 Secret：' + secrets + '</div>' +
            '<div class="tip">💡 ' + esc(it.setupTip) + '</div>' +
          '</div>' +
          '<div class="card-actions">' +
            '<button class="btn sm primary" onclick="importTemplate(\\'' + esc(it.id) + '\\')">⚡ 一键填入纳管配置</button>' +
            yamlBtn +
            '<a class="btn sm" href="' + esc(it.repoUrl) + '" target="_blank" rel="noopener">🍴 去 GitHub Fork</a>' +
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

    function closeModal(id) { document.getElementById(id).classList.remove("open"); }

    // Boot
    initDashboardView();
  </script>
</body>
</html>`;
}
