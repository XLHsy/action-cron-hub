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
<style>:root{--bg:#0b1120;--panel:#131c31;--panel-hover:#192540;--border:#243252;--text:#f1f5f9;--muted:#94a3b8;--accent:#38bdf8;--accent-dark:#0284c7;--ok:#22c55e;--warn:#f59e0b;--err:#ef4444}*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:radial-gradient(circle at top,#15223d 0%,var(--bg) 55%);color:var(--text);min-height:100vh;line-height:1.5}a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}.container{max-width:1120px;margin:0 auto;padding:24px 16px 64px}.topbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;padding-bottom:20px;border-bottom:1px solid var(--border)}.brand{display:flex;align-items:center;gap:12px}.brand-logo{width:40px;height:40px;border-radius:11px;background:linear-gradient(135deg,#38bdf8,#6366f1);display:grid;place-items:center;font-size:20px;font-weight:700}.brand h1{font-size:20px;font-weight:700;letter-spacing:-.01em}.brand p{font-size:12.5px;color:var(--muted)}.nav-tabs{display:flex;gap:8px;background:var(--panel);padding:5px;border-radius:12px;border:1px solid var(--border)}.tab-btn{border:0;background:transparent;color:var(--muted);padding:8px 16px;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;transition:.15s}.tab-btn.active{background:var(--accent-dark);color:#fff}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:20px 0}.kpi{background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:14px 16px}.kpi .label{font-size:12px;color:var(--muted)}.kpi .val{font-size:24px;font-weight:700;margin-top:4px}.toolbar{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px;align-items:center;justify-content:space-between}.btn{display:inline-flex;align-items:center;gap:6px;padding:8px 13px;border-radius:9px;border:1px solid var(--border);background:var(--panel);color:var(--text);font-size:13px;font-weight:600;cursor:pointer;transition:.15s}.btn:hover{background:var(--panel-hover);border-color:#3b5183}.btn.primary{background:var(--accent-dark);border-color:var(--accent-dark);color:#fff}.btn.primary:hover{background:#0369a1}.btn.sm{padding:5px 10px;font-size:12px;border-radius:7px}.btn.danger:hover{border-color:var(--err);color:#fca5a5}.pill-row{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}.pill{padding:6px 13px;border-radius:999px;font-size:13px;cursor:pointer;background:var(--panel);border:1px solid var(--border);color:var(--muted)}.pill.active{background:rgba(56,189,248,.16);border-color:var(--accent);color:var(--accent);font-weight:600}.search-input,.input{background:#0d1527;border:1px solid var(--border);color:var(--text);padding:8px 12px;border-radius:9px;font-size:13.5px;outline:none}.search-input:focus,.input:focus{border-color:var(--accent)}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:14px}.card{background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:16px;display:flex;flex-direction:column;justify-content:space-between;gap:12px;transition:transform .15s,border-color .15s}.card:hover{border-color:#364d7d;transform:translateY(-1px)}.card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}.card-title{font-size:15.5px;font-weight:700;display:flex;align-items:center;gap:7px}.badge{font-size:11.5px;padding:2px 8px;border-radius:999px;font-weight:600;border:1px solid var(--border);background:rgba(255,255,255,.04);white-space:nowrap}.badge.ok{color:#4ade80;border-color:rgba(34,197,94,.35);background:rgba(34,197,94,.1)}.badge.warn{color:#fbbf24;border-color:rgba(245,158,11,.35);background:rgba(245,158,11,.1)}.badge.err{color:#f87171;border-color:rgba(239,68,68,.35);background:rgba(239,68,68,.1)}.meta{font-size:12.5px;color:var(--muted);display:flex;flex-wrap:wrap;gap:10px}.desc{font-size:13.5px;color:#cbd5e1}.tip{font-size:12px;color:#93c5fd;background:rgba(56,189,248,.08);border:1px solid rgba(56,189,248,.2);border-radius:8px;padding:8px 10px}.secret-tag{font-family:monospace;font-size:11.5px;background:#0b1222;padding:2px 6px;border-radius:5px;border:1px solid var(--border)}.card-actions{display:flex;flex-wrap:wrap;gap:7px;padding-top:6px;border-top:1px solid rgba(255,255,255,.05)}.auth-box{max-width:440px;margin:48px auto;background:var(--panel);border:1px solid var(--border);border-radius:16px;padding:24px;text-align:center}.modal-backdrop{position:fixed;inset:0;background:rgba(4,8,18,.76);backdrop-filter:blur(4px);display:none;align-items:center;justify-content:center;padding:16px;z-index:50}.modal-backdrop.open{display:flex}.modal{background:var(--panel);border:1px solid var(--border);border-radius:16px;width:100%;max-width:680px;max-height:86vh;display:flex;flex-direction:column;overflow:hidden}.modal-header{padding:14px 18px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;font-weight:700}.modal-body{padding:18px;overflow-y:auto;display:flex;flex-direction:column;gap:12px}pre.codebox{background:#070d19;border:1px solid var(--border);border-radius:10px;padding:12px;font-family:monospace;font-size:12.5px;color:#e2e8f0;white-space:pre-wrap;word-break:break-all;max-height:52vh;overflow-y:auto}.form-row{display:flex;flex-direction:column;gap:5px}.form-row label{font-size:12.5px;color:var(--muted);font-weight:600}.toast{position:fixed;bottom:22px;right:22px;background:#0f172a;border:1px solid var(--accent);color:#fff;padding:10px 16px;border-radius:10px;font-size:13.5px;display:none;z-index:90;box-shadow:0 10px 30px rgba(0,0,0,.45)}.hidden{display:none!important}</style>
</head>
<body>
<div class="container">
  <header class="topbar">
    <div class="brand">
      <div class="brand-logo">⚡</div>
      <div>
        <h1>action-cron-hub</h1>
        <p>GitHub Actions 定时与补跑 · N合1早报 · 签到库</p>
      </div>
    </div>
    <nav class="nav-tabs">
      <button class="tab-btn active" id="tabBtnDash" onclick="switchTab('dash')">🎛️ 我的任务总控台</button>
      <button class="tab-btn" id="tabBtnMarket" onclick="switchTab('market')">🌟 推荐 Check-in 精选广场</button>
    </nav>
  </header>

  <section id="viewDash">
<div id="bootstrapBox" class="auth-box hidden" style="max-width:640px;text-align:left;">
<h3 style="margin-bottom:6px;text-align:center;">初始化任务管家</h3>
<p style="font-size:13px;color:var(--muted);margin-bottom:16px;text-align:center;">用 <b>GitHub PAT</b> 批量启用仓库，<b>Telegram 可稍后绑定</b>。</p>
<div id="bootEncKeyWarn" class="hidden" style="margin-bottom:12px;padding:10px 12px;border-radius:10px;background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.4);font-size:12.5px;color:#fcd34d;">缺少 <code>ENC_KEY</code>。在 <b>Settings → Variables and Secrets</b> 添加同名 <b>Secret</b>（32 个随机字符，勿存 KV）。</div>
<div id="bootStaticSecretNotice" class="hidden" style="margin-bottom:12px;padding:10px 12px;border-radius:10px;background:rgba(56,189,248,.12);border:1px solid rgba(56,189,248,.38);font-size:12.5px;color:#bae6fd;">激活后用预设的 <code>TRIGGER_SECRET</code> 解锁。</div>
<div id="bootFormArea" style="display:flex;flex-direction:column;gap:12px;">
<div class="form-row"><label>初始化令牌（必填）</label>
<input id="bootSetupToken" type="password" class="input" autocomplete="off" placeholder="setup_...">
<div id="bootSetupTokenHint" style="font-size:12px;color:var(--muted);margin-top:4px;">填部署时的 <code>SETUP_TOKEN</code>。未设置则在 Worker Logs 或 <code>npx wrangler tail</code> 中查找 <code>setup_token</code>。</div></div>
<div class="form-row">
<div style="display:flex;justify-content:space-between;align-items:center;"><label>GitHub Fine-grained PAT（推荐）</label><a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer" style="font-size:12px;">创建 PAT（仅选 Actions 读写）</a></div>
<input id="bootGhPat" type="password" class="input" placeholder="github_pat_...（AES-256-GCM）"></div>
<div class="form-row">
<div style="display:flex;justify-content:space-between;align-items:center;"><label>Telegram Bot Token（可选）</label><a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer" style="font-size:12px;">从 @BotFather 获取</a></div>
<input id="bootBotToken" type="password" class="input" placeholder="123456:AA...（留空仅用网页）"></div>
<div id="bootAdminKeyRow" class="form-row"><label>网页密钥（可选）</label>
<input id="bootAdminKey" type="text" class="input" placeholder="16-256 个可见 ASCII 字符，留空随机生成"></div>
<button id="bootSubmitBtn" class="btn primary" style="justify-content:center;padding:10px 14px;" onclick="runZeroCliBootstrap()">激活并扫描仓库</button></div>
<div id="bootUnlockPanel" class="hidden" style="margin-top:16px;padding:14px;border-radius:12px;background:rgba(56,189,248,.1);border:1px solid rgba(56,189,248,.35);">
<div style="font-weight:700;color:#7dd3fc;margin-bottom:6px;">已激活</div>
<p style="font-size:12.5px;color:#cbd5e1;margin-bottom:10px;"><code>TRIGGER_SECRET</code> 不回显。输入后即可扫描仓库。</p>
<button class="btn primary sm" onclick="openAuthGateFromBootstrap()">解锁控制台</button></div>
<div id="bootClaimPanel" class="hidden" style="margin-top:16px;padding:14px;border-radius:12px;background:rgba(34,197,94,.1);border:1px solid rgba(34,197,94,.35);">
<div style="font-weight:700;color:#4ade80;margin-bottom:6px;">Telegram Bot 已激活</div>
<p style="font-size:12.5px;color:#cbd5e1;margin-bottom:10px;">打开 <b id="bootBotName"></b>，点 <b>Start</b> 成为唯一管理员，发 <code>/setup</code> 管理。</p>
<div style="display:flex;flex-wrap:wrap;gap:8px;">
<a id="bootClaimLink" class="btn primary sm" href="#" target="_blank" rel="noopener noreferrer">打开 Telegram</a>
<button class="btn sm" onclick="checkClaimedAndEnter()">已认领，进入控制台</button></div></div>
<div id="bootScanPanel" class="hidden" style="margin-top:16px;padding-top:16px;border-top:1px solid var(--border);">
<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
<span style="font-weight:700;font-size:14.5px;">选择要定时运行的 GitHub 工作流</span>
<div style="display:flex;gap:8px;font-size:12px;"><a href="javascript:void(0)" onclick="toggleBatchChecks('recommended')">全选推荐</a><a href="javascript:void(0)" onclick="toggleBatchChecks('none')">清空</a></div></div>
<div id="bootScanList" style="max-height:260px;overflow-y:auto;border:1px solid var(--border);border-radius:10px;padding:6px 12px;background:#0a101f;"></div>
<div id="bootScanMoreWrap" class="hidden" style="margin-top:8px;text-align:center;"><button id="bootScanMoreBtn" class="btn sm" onclick="loadMoreDiscoverCandidates('boot')">加载更多仓库</button></div>
<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px;justify-content:space-between;">
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><span style="font-size:12.5px;color:var(--muted);">统一运行时间（北京时间）</span>
<select id="bootBatchCronSelect" class="input" style="padding:6px 10px;" onchange="if(this.value)$('bootBatchCron').value=this.value">
<option value="30 8 * * *">每天 08:30（推荐）</option>
<option value="30 7 * * *">每天 07:30</option>
<option value="0 10 * * *">每天 10:00</option>
<option value="30 12 * * *">每天 12:30</option>
<option value="0 22 * * *">每天 22:00</option>
<option value="">自定义 Cron</option></select>
<input id="bootBatchCron" class="input" style="width:130px;padding:6px 10px;" value="30 8 * * *"></div>
<div style="display:flex;gap:8px;"><button class="btn sm" onclick="finishBootstrapToDash()">跳过，进入面板</button><button class="btn primary" onclick="submitBatchFromBootstrap()">批量纳管并进入控制台</button></div>
</div></div></div>

<div id="authGate" class="auth-box hidden">
<h3 style="margin-bottom:8px;">解锁控制台</h3>
<p style="font-size:13px;color:var(--muted);margin-bottom:16px;">输入 <code>TRIGGER_SECRET</code> 或从 Telegram 免密进入。</p>
<div style="display:flex;gap:8px;"><input id="secretInput" type="password" class="input" style="flex:1;" placeholder="密钥"><button class="btn primary" onclick="saveKeyAndLoad()">解锁</button></div>
<p style="font-size:12px;color:var(--muted);margin-top:14px;"><a href="javascript:void(0)" onclick="switchTab('market')">浏览任务模板</a></p>
</div>
<div id="dashContent" class="hidden">
<div class="kpis">
<div class="kpi"><div class="label">任务总数</div><div class="val" id="kpiTotal">-</div></div>
<div class="kpi"><div class="label">上次成功</div><div class="val" style="color:var(--ok)" id="kpiOk">-</div></div>
<div class="kpi"><div class="label">运行中</div><div class="val" style="color:var(--accent)" id="kpiRun">-</div></div>
<div class="kpi"><div class="label">暂停/异常</div><div class="val" style="color:var(--warn)" id="kpiOther">-</div></div>
</div>
<div class="card" style="margin-bottom:16px;padding:12px 14px;background:rgba(56,189,248,.06);border-color:rgba(56,189,248,.25);"><div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
<span style="font-size:13.5px;font-weight:700;">AI 指令</span>
<input id="aiPromptInput" class="input" style="flex:1;min-width:240px;" placeholder="小米商城改为每天 9:15" oninput="onAiPromptEdited()" onkeydown="if(event.key==='Enter')submitAiPrompt()">
<button class="btn primary sm" onclick="submitAiPrompt()">解析预览</button>
<button class="btn sm" onclick="scanReposModal()">扫描 GitHub 仓库</button>
</div></div>
<div class="toolbar"><div style="display:flex;flex-wrap:wrap;gap:8px;">
<button class="btn primary" onclick="openJobModal()">添加仓库</button>
<button class="btn" onclick="loadDashboard(true)">同步状态</button>
<button class="btn" onclick="previewOrSendDigest(false)">预览日报</button>
<button class="btn" onclick="previewOrSendDigest(true)">推送日报到 TG</button>
<button class="btn" onclick="runKeepAlive()">60 天保活巡检</button>
<button class="btn" onclick="openTgBindModal()">绑定/更换 TG 机器人</button>
</div><div style="display:flex;gap:8px;">
<button class="btn" onclick="triggerJob('')">全部运行</button>
<button class="btn sm" onclick="logoutKey()">退出</button>
</div></div>
<div id="jobsGrid" class="grid"></div>
</div></section>
<section id="viewMarket" class="hidden">
<div style="margin-top:18px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;"><div>
<h2 style="font-size:18px;">GitHub Actions 任务广场</h2>
<p style="font-size:13px;color:var(--muted);margin-top:2px;">Fork 仓库或推送模板，一键配置北京时间调度、60 天保活和汇总早报。</p>
</div><input id="marketSearch" class="search-input" style="min-width:240px;" placeholder="搜索平台、仓库或关键词" oninput="renderMarketplace()"></div>
<div id="catPills" class="pill-row"></div><div id="marketGrid" class="grid"></div>
</section></div>
<div id="textModal" class="modal-backdrop" onclick="if(event.target===this)closeModal('textModal')"><div class="modal">
<div class="modal-header"><span id="textModalTitle">详情</span><div style="display:flex;gap:8px;">
<button class="btn sm" onclick="copyModalText()">复制</button>
<button class="btn sm" onclick="closeModal('textModal')">关闭</button>
</div></div>
<div class="modal-body"><div id="textModalHtml" style="font-size:13.5px;line-height:1.65;"></div><pre id="textModalPre" class="codebox hidden"></pre></div>
</div></div>
<div id="jobModal" class="modal-backdrop" onclick="if(event.target===this)closeModal('jobModal')"><div class="modal" style="max-width:520px;">
<div class="modal-header"><span>添加 GitHub Actions 任务</span><button class="btn sm" onclick="closeModal('jobModal')">关闭</button></div>
<div class="modal-body">
<div class="form-row"><label>任务 ID（英文/连字符）</label><input id="fId" class="input" placeholder="bili"></div>
<div class="form-row"><label>任务名称</label><input id="fName" class="input" placeholder="B站签到"></div>
<div class="form-row"><label>GitHub 仓库</label><input id="fRepo" class="input" placeholder="owner/repo"></div>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
<div class="form-row"><label>工作流文件名</label><input id="fWf" class="input" placeholder="daily.yml"></div>
<div class="form-row"><label>Cron（北京时间）</label><input id="fCron" class="input" value="30 8 * * *"></div>
</div>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
<div class="form-row"><label>分支</label><input id="fRef" class="input" value="main"></div>
<div class="form-row"><label>失败重试次数</label><input id="fRetry" type="number" min="0" max="3" class="input" value="1"></div>
</div>
<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px;"><button class="btn" onclick="closeModal('jobModal')">取消</button><button class="btn primary" onclick="submitJobForm()">保存</button></div>
</div></div></div>
<div id="toast" class="toast"></div>

<script>
const CATALOG = ${embeddedCatalog};
const STORAGE_KEY = "ach_admin_key";
const $ = id => document.getElementById(id);
let activeCategory = "all";
let lastModalRawText = "";

// Read the client-only fragment, then clear it from the address bar.
let pendingSetupTokenFromHash = "";
(function initKeyFromHash() {
  if (location.hash.startsWith("#key=")) {
    const k = decodeURIComponent(location.hash.slice(5)).trim();
    if (k) localStorage.setItem(STORAGE_KEY, k);
  } else if (location.hash.startsWith("#setup=")) {
    pendingSetupTokenFromHash = decodeURIComponent(location.hash.slice(7)).trim();
  } else {
    return;
  }
  history.replaceState(null, "", location.pathname + location.search);
})();

function getKey() { return localStorage.getItem(STORAGE_KEY) || ""; }
function showPanel(id) { $(id).classList.remove("hidden"); }
function hidePanel(id) { $(id).classList.add("hidden"); }

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.style.display = "block";
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => { el.style.display = "none"; }, 3200);
}

function showError(e) { showToast("❌ " + e.message); }

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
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

function renderReportHtml(html) {
  const template = document.createElement("template");
  template.innerHTML = String(html || "");
  const allowed = new Set(["b", "strong", "i", "em", "u", "s", "code", "pre", "blockquote"]);

  function render(node) {
    if (node.nodeType === Node.TEXT_NODE) return esc(node.textContent).replace(/\\n/g, "<br/>");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.localName;
    if (tag === "br") return "<br/>";
    if (tag === "script" || tag === "style") return "";
    const content = Array.from(node.childNodes, render).join("");
    if (tag === "a") {
      const href = sanitizeHttpsUrl(node.getAttribute("href"));
      return href
        ? '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + content + '</a>'
        : content;
    }
    return allowed.has(tag) ? "<" + tag + ">" + content + "</" + tag + ">" : content;
  }

  return Array.from(template.content.childNodes, render).join("");
}

let bootstrapHasStaticTriggerSecret = false;

async function apiFetch(path, opts = {}, { isCurrent, allowBatchFailure } = {}) {
  const headers = { Authorization: "Bearer " + getKey(), ...opts.headers };
  const resp = await fetch(path, { ...opts, headers });
  if (isCurrent && !isCurrent()) return;
  if (resp.status === 401) {
    localStorage.removeItem(STORAGE_KEY);
    hidePanel("dashContent");
    showPanel("authGate");
    throw new Error("管理密钥无效或未登录");
  }
  let data = null, badJson = false;
  try { data = await resp.json(); } catch { badJson = true; }
  const hasBatchResult = data?.batch || Number.isInteger(data?.accepted);
  if (!resp.ok && !(allowBatchFailure && resp.status === 502 && hasBatchResult)) {
    throw Object.assign(new Error(data?.error || ("HTTP " + resp.status)), { status: resp.status });
  }
  if (resp.ok && (badJson || !data || typeof data !== "object")) {
    throw Object.assign(new Error("响应格式无效"), { status: resp.status });
  }
  return data;
}
function postApiJson(path, body, flags) {
  return apiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, flags);
}

function switchTab(tab) {
  const isDash = tab === "dash";
  $("tabBtnDash").classList.toggle("active", isDash);
  $("tabBtnMarket").classList.toggle("active", !isDash);
  $("viewDash").classList.toggle("hidden", !isDash);
  $("viewMarket").classList.toggle("hidden", isDash);
  if (isDash) initDashboardView();
  else renderMarketplace();
}

function saveKeyAndLoad() {
  const val = $("secretInput").value.trim();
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
        showPanel("bootstrapBox");
        if (pendingSetupTokenFromHash) {
          const tokenEl = $("bootSetupToken");
          if (tokenEl) tokenEl.value = pendingSetupTokenFromHash;
        }
        if (st.setupTokenFrom === "secret") {
          const hintEl = $("bootSetupTokenHint");
          if (hintEl) hintEl.innerHTML = "填写部署时设置的 <code>SETUP_TOKEN</code> Secret。";
        }
        if (st.hasEncryptionKey === false) $("bootEncKeyWarn")?.classList.remove("hidden");
        const staticNoticeEl = $("bootStaticSecretNotice");
        const adminKeyRowEl = $("bootAdminKeyRow");
        const adminKeyInputEl = $("bootAdminKey");
        staticNoticeEl?.classList.toggle("hidden", !bootstrapHasStaticTriggerSecret);
        adminKeyRowEl?.classList.toggle("hidden", bootstrapHasStaticTriggerSecret);
        if (adminKeyInputEl) {
          adminKeyInputEl.disabled = bootstrapHasStaticTriggerSecret;
          if (bootstrapHasStaticTriggerSecret) adminKeyInputEl.value = "";
        }
        hidePanel("authGate");
        hidePanel("dashContent");
        return;
      }
      hidePanel("bootstrapBox");
    }
  } catch {}

  if (!getKey()) {
    showPanel("authGate");
    hidePanel("dashContent");
  } else {
    loadDashboard(false);
  }
}

let lastScannedCandidates = [];
let lastScanNextPage = null;

function setDiscoveryResults(res) {
  lastScannedCandidates = res.candidates || [];
  lastScanNextPage = res.hasMore ? res.nextPage : null;
}
function candidateKey(c) { return c.repo.toLowerCase() + "#" + c.workflowFile; }
function isRecommendedCandidate(c) { return !c.alreadyManaged && !c.likelyCi; }
function candidateForCheckbox(el) { return lastScannedCandidates[Number(el.getAttribute("data-idx"))]; }
function scanPageLabel(page) { return "📥 加载第 " + page + " 页仓库"; }

function renderCandidateChecklistHtml(candidates, prefix, preserveCheckedKeys) {
  if (!candidates || candidates.length === 0) {
    return '<div style="padding:14px 4px;color:var(--muted);font-size:13px;">未找到含 <code>.github/workflows/*.yml</code> 的仓库。</div>';
  }
  return candidates.map((c, idx) => {
    const key = candidateKey(c);
    const isChecked = preserveCheckedKeys ? preserveCheckedKeys.has(key) : isRecommendedCandidate(c);
    const checked = isChecked ? "checked" : "";
    const tag = c.alreadyManaged
      ? '<span class="badge ok">✅ 已纳管</span>'
      : (c.likelyCi ? '<span class="badge">⚙️ CI/构建</span>' : '<span class="badge warn">➕ 待纳管</span>');
    return '<label style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 2px;border-bottom:1px solid rgba(255,255,255,.06);cursor:pointer;font-size:13px;">' +
      '<div style="display:flex;align-items:center;gap:8px;">' +
      '<input type="checkbox" class="' + prefix + '-chk" data-idx="' + idx + '" ' + checked + ' />' +
      '<span><b>' + esc(c.repo) + '</b> · <code>' + esc(c.workflowFile) + '</code></span></div>' +
      tag + '</label>';
  }).join("");
}

async function loadMoreDiscoverCandidates(prefix) {
  if (!lastScanNextPage) return;
  const scanId = prefix === "boot" ? "bootScan" : "modalScan";
  const btnId = scanId + "MoreBtn";
  const wrapId = scanId + "MoreWrap";
  const listId = scanId + "List";
  const btn = $(btnId);
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ 正在加载第 " + lastScanNextPage + " 页...";
  }
  try {
    const prevChecked = new Set();
    document.querySelectorAll("." + prefix + "-chk:checked").forEach(el => {
      const c = candidateForCheckbox(el);
      if (c) prevChecked.add(candidateKey(c));
    });
    const existingKeys = new Set(lastScannedCandidates.map(candidateKey));
    const res = await apiFetch("/api/discover?page=" + lastScanNextPage + "&perPage=15");
    const added = (res.candidates || []).filter(c => !existingKeys.has(candidateKey(c)));
    for (const c of added) {
      lastScannedCandidates.push(c);
      if (isRecommendedCandidate(c)) prevChecked.add(candidateKey(c));
    }
    lastScanNextPage = res.hasMore ? res.nextPage : null;
    const listEl = $(listId);
    if (listEl) listEl.innerHTML = renderCandidateChecklistHtml(lastScannedCandidates, prefix, prevChecked);
    const wrapEl = $(wrapId);
    if (wrapEl) {
      if (lastScanNextPage) {
        wrapEl.classList.remove("hidden");
        if (btn) {
          btn.disabled = false;
          btn.textContent = scanPageLabel(lastScanNextPage);
        }
      } else {
        wrapEl.classList.add("hidden");
      }
    }
  } catch (e) {
    showError(e);
    if (btn) {
      btn.disabled = false;
      btn.textContent = "📥 重试加载下一页";
    }
  }
}

function buildJobsPayloadFromChecked(checkboxClass, cron) {
  const boxes = Array.from(document.querySelectorAll("." + checkboxClass + ":checked"));
  const usedIds = new Set();
  return boxes.map(box => {
    const c = candidateForCheckbox(box);
    if (!c) return null;
    const repoBase = c.repo.split("/")[1] || "job";
    const baseId = repoBase.toLowerCase().replace(/-(?:daily-)?checkin$/i, "")
      .replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 18) || "job";
    let id = baseId;
    if (usedIds.has(id)) {
      const wfSlug = c.workflowFile.replace(/\\.ya?ml$/i, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 8);
      id = baseId + "-" + (wfSlug || "2");
    }
    let n = 2;
    while (usedIds.has(id)) id = baseId + "-" + n++;
    usedIds.add(id);
    const name = (c.workflowName && !/\\.ya?ml$/i.test(c.workflowName)) ? c.workflowName : repoBase;
    return {
      id, name,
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
    const c = candidateForCheckbox(el);
    el.checked = mode === "recommended" && Boolean(c && isRecommendedCandidate(c));
  });
}

function openAuthGateFromBootstrap() {
  $("bootstrapBox")?.classList.add("hidden");
  $("dashContent")?.classList.add("hidden");
  $("authGate")?.classList.remove("hidden");
}

async function runZeroCliBootstrap() {
  const setupToken = $("bootSetupToken").value.trim();
  const githubPat = $("bootGhPat").value.trim();
  const botToken = $("bootBotToken").value.trim();
  const adminKey = bootstrapHasStaticTriggerSecret ? "" : ($("bootAdminKey")?.value || "").trim();
  if (!setupToken) return showToast("请先填写初始化令牌（SETUP_TOKEN）");
  if (!githubPat && !botToken) return showToast("请至少填写 GitHub PAT（推荐）或 Telegram Bot Token 其中一项");
  if (!bootstrapHasStaticTriggerSecret && adminKey && !/^[\\x21-\\x7E]{16,256}$/.test(adminKey)) {
    return showToast("自定义网页管理密钥需为 16-256 位可见 ASCII 字符（不含中文、空格或控制字符）");
  }
  const btn = $("bootSubmitBtn");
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
    if ((safeClaimUrl || data.usingStaticOwner) && data.botUsername) {
      $("bootBotName").textContent = "@" + data.botUsername;
      const claimLinkEl = $("bootClaimLink");
      if (claimLinkEl) {
        if (safeClaimUrl) {
          claimLinkEl.href = safeClaimUrl;
          claimLinkEl.classList.remove("hidden");
        } else {
          claimLinkEl.classList.add("hidden");
        }
      }
      showPanel("bootClaimPanel");
      if (!safeClaimUrl) showToast("✅ @" + data.botUsername + " 已激活，当前实例使用预配置的静态 TG_CHAT_ID 管理员");
    }

    if (githubPat) {
      hidePanel("bootFormArea");
      if (!data.triggerSecret && !getKey()) {
        $("bootUnlockPanel")?.classList.remove("hidden");
        showToast("✅ 初始化成功！请使用你预配置的 TRIGGER_SECRET 解锁控制台");
        return;
      }
      showToast("✅ 初始化成功！正在自动扫描你的 GitHub 仓库...");
      const disc = await apiFetch("/api/discover?page=1&perPage=15");
      setDiscoveryResults(disc);
      $("bootScanList").innerHTML = renderCandidateChecklistHtml(lastScannedCandidates, "boot");
      const moreWrap = $("bootScanMoreWrap");
      const moreBtn = $("bootScanMoreBtn");
      if (lastScanNextPage) {
        moreWrap.classList.remove("hidden");
        moreBtn.textContent = scanPageLabel(lastScanNextPage);
      } else {
        moreWrap.classList.add("hidden");
      }
      showPanel("bootScanPanel");
    } else {
      showToast("✅ Bot 已绑定！请点击绿色按钮去 Telegram 点 Start 认主");
    }
  } catch (e) {
    showError(e);
  } finally {
    btn.disabled = false;
    btn.textContent = "⚡ 一键激活并自动扫描我的 GitHub 仓库";
  }
}

async function submitBatchFromBootstrap() {
  const cron = $("bootBatchCron").value.trim() || "30 8 * * *";
  const jobs = buildJobsPayloadFromChecked("boot-chk", cron);
  if (jobs.length === 0) return finishBootstrapToDash();
  try {
    showToast("🚀 正在一键批量纳管 " + jobs.length + " 个仓库...");
    await postApiJson("/api/jobs/batch", { jobs });
    showToast("🎉 已成功纳管 " + jobs.length + " 个任务！");
    finishBootstrapToDash();
  } catch (e) { showError(e); }
}

function finishBootstrapToDash() {
  hidePanel("bootstrapBox");
  loadDashboard(false);
}

async function checkClaimedAndEnter() {
  const resp = await fetch("/api/bootstrap/status").then(r => r.json());
  if (resp.initialized) {
    hidePanel("bootstrapBox");
    if (!getKey()) {
      showPanel("authGate");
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
    hidePanel("authGate");
    showPanel("dashContent");
    renderJobs(data.config, data.state);
    if (syncNow) showToast("✅ 状态已同步");
  } catch (e) { showError(e); }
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
    const latest = Object.prototype.hasOwnProperty.call(state.latestRuns || {}, j.id)
      ? state.latestRuns[j.id]
      : undefined;

    let badge = '<span class="badge">⚪ 待首次运行</span>';
    if (isRun) {
      run++;
      badge = '<span class="badge warn">⏳ 运行中</span>';
    } else if (isPaused) {
      other++;
      badge = '<span class="badge warn">⏸️ 已暂停</span>';
    } else if (latest) {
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
      ? '<div style="margin-top:10px;"><div class="tip" style="color:#cbd5e1;border-color:var(--border);background:#0b1325;font-family:monospace;white-space:pre-line;">' + esc(latest.summary) + '</div></div>'
      : '';
    const jobName = esc(j.name);
    const jobId = esc(j.id);
    return '<div class="card"><div>' +
      '<div class="card-head"><div class="card-title">' + jobName + ' <span class="secret-tag">' + jobId + '</span></div>' + badge + '</div>' +
      '<div class="meta" style="margin-top:8px;">' +
      '<span>📦 ' + esc(j.repo) + '</span><span>📄 ' + esc(j.workflow) + '</span><span>⏱ ' + esc(j.cron) + '</span>' + runLink + '</div>' +
      summaryBlock + '</div>' +
      '<div class="card-actions">' +
      '<button class="btn sm primary" data-job-action="trigger" data-job-id="' + jobId + '">⚡ 立即运行</button>' +
      '<button class="btn sm" data-job-action="logs" data-job-id="' + jobId + '" data-job-name="' + jobName + '">📜 查看日志</button>' +
      '<button class="btn sm" data-job-action="toggle" data-job-id="' + jobId + '">' + (isPaused ? '▶️ 恢复定时' : '⏸️ 暂停定时') + '</button>' +
      '<button class="btn sm danger" data-job-action="delete" data-job-id="' + jobId + '">🗑️ 移除</button>' +
      '</div></div>';
  });

  $("kpiTotal").textContent = jobs.length;
  $("kpiOk").textContent = ok;
  $("kpiRun").textContent = run;
  $("kpiOther").textContent = other;
  $("jobsGrid").innerHTML = cards.join("") || '<p style="color:var(--muted)">点「纳管新仓库」或从广场导入。</p>';
}

function onDataClick(id, selector, handle) {
  $(id)?.addEventListener("click", ev => {
    const btn = ev.target.closest(selector);
    if (btn) handle(btn, ev);
  });
}

onDataClick("jobsGrid", "[data-job-action]", (btn, ev) => {
  const { jobAction: action, jobId = "" } = btn.dataset;
  const jobName = btn.dataset.jobName || jobId;
  if (action === "trigger") triggerJob(jobId);
  else if (action === "logs") viewJobLog(jobId, jobName);
  else if (action === "toggle") toggleJob(jobId);
  else if (action === "delete") deleteJob(jobId);
});

async function triggerJob(jobId) {
  if (!jobId && !confirm("确认立即触发全部已启用的任务吗？")) return;
  try {
    showToast("🚀 正在下发 workflow_dispatch...");
    const res = await postApiJson("/api/trigger", jobId ? { jobId } : {}, { allowBatchFailure: true });
    const items = res.batch?.items || [];
    const count = (n, ...states) => Number.isInteger(n) && n >= 0 ? n : items.filter(i => states.includes(i.status)).length;
    const accepted = count(res.accepted, "dispatched", "running", "completed");
    const unattempted = count(res.unattempted ?? res.deferred ?? res.deferredCount, "unattempted", "deferred");
    const summary = "已受理 " + accepted
      + " · 结果不确定 " + count(res.indeterminate, "indeterminate", "dispatch_indeterminate")
      + " · 失败 " + count(res.failed, "failed", "dispatch_failed")
      + (res.ok !== false ? " · 未尝试（超单次上限，需手动重试） " : " · 未尝试 ") + unattempted;
    showToast((res.error && !accepted ? res.error + " · " : "") + summary);
    loadDashboard(false);
  } catch (e) { showError(e); }
}

async function toggleJob(jobId) {
  try {
    const res = await postApiJson("/api/toggle", { jobId });
    showToast(res.paused ? "⏸️ 已暂停定时" : "▶️ 已恢复定时");
    loadDashboard(false);
  } catch (e) { showError(e); }
}

async function deleteJob(jobId) {
  if (!confirm("移除任务 [" + jobId + "]？GitHub 仓库不受影响。")) return;
  try {
    await apiFetch("/api/jobs?jobId=" + encodeURIComponent(jobId), { method: "DELETE" });
    showToast("🗑️ 已移除 " + jobId);
    loadDashboard(false);
  } catch (e) { showError(e); }
}

async function viewJobLog(jobId, name) {
  try {
    showToast("📜 正在拉取 " + name + " 最新日志...");
    const res = await apiFetch("/api/logs?jobId=" + encodeURIComponent(jobId) + "&lines=35");
    openTextModal("📜 " + name + " · Run #" + (res.runId || "-"), "", res.log || res.note || "（暂无输出）");
  } catch (e) { showError(e); }
}

async function previewOrSendDigest(sendToTelegram) {
  try {
    showToast("⏳ 正在汇总全部仓库最新执行结果...");
    const res = await postApiJson("/api/digest", { sendToTelegram });
    if (sendToTelegram) {
      showToast(res.telegramSent === false ? "⚠️ 战报已生成，但未能推送到 Telegram" : "📨 已推送汇总早报到 Telegram！");
    }
    openTextModal("📊 N 合 1 实时战报汇总", renderReportHtml(res.html), "");
    loadDashboard(false);
  } catch (e) { showError(e); }
}

async function runKeepAlive() {
  try {
    showToast("🛡️ 正在巡检仓库 60 天休眠状态...");
    const res = await apiFetch("/api/keepalive", { method: "POST" });
    if (res.checkedCount > 0 && res.failedCount >= res.checkedCount) {
      showToast("❌ 巡检全部失败（" + res.failedCount + "/" + res.checkedCount + "）");
      return;
    }
    const failures = res.failedCount > 0 ? "，失败 " + res.failedCount + " 个" : "";
    const suffix = res.remainingCount > 0 ? "（剩余 " + res.remainingCount + " 个将分批继续）" : "";
    showToast("🛡️ 已巡检 " + res.checkedCount + "/" + (res.totalTargets ?? res.checkedCount) +
      " 个工作流，唤醒 " + res.rescued.length + " 个" + failures + suffix);
  } catch (e) { showError(e); }
}

let pendingWebAiPlan = null;
let aiDraftRev = 0;
let aiRequestSeq = 0;
const aiPreviewTitle = "🤖 AI 配置方案预览";
const aiInput = () => $("aiPromptInput");

function closeAiPreview() {
  if ($("textModalTitle").textContent === aiPreviewTitle) closeModal("textModal");
}

function onAiPromptEdited() {
  aiDraftRev++;
  const hadPlan = pendingWebAiPlan !== null;
  pendingWebAiPlan = null;
  if (hadPlan) closeAiPreview();
}

async function submitAiPrompt() {
  const prompt = aiInput().value.trim();
  if (!prompt) return showToast("请输入一句配置指令");
  const rev = aiDraftRev;
  const reqSeq = ++aiRequestSeq;
  const isCurrent = () => rev === aiDraftRev && reqSeq === aiRequestSeq;
  pendingWebAiPlan = null;
  try {
    showToast("🤖 AI 正在解析配置意图...");
    const res = await postApiJson("/api/ai/plan", { prompt }, { isCurrent });
    if (!isCurrent()) return;
    const plan = res.plan;
    pendingWebAiPlan = plan;
    const actions = plan.actions || [];
    const acts = actions.map(a => {
      if (a.type === "upsert_job") {
        const j = a.job;
        const details = [j.repo, j.workflow + " @ " + (j.ref || "main"), j.cron, j.timezone];
        return "➕ 纳管 <b>" + esc(j.name) + "</b> [<code>" + esc(j.id) + "</code>] (" + details.filter(Boolean).map(esc).join(" · ") + ")";
      }
      if (a.type === "update_cron") return "⏱ 改时 <b>" + esc(a.jobName) + "</b>: <code>" + esc(a.oldCron) + "</code> → <code>" + esc(a.newCron) + "</code>";
      return "• " + esc(a.type) + ": <b>" + esc(a.jobName || "") + "</b>";
    }).join("<br/>");
    const confirmBtn = actions.length
      ? '<div style="margin-top:14px;"><button class="btn primary" onclick="applyWebAiPlan()">✅ 确认应用变更</button></div>'
      : '';
    openTextModal(aiPreviewTitle, "<b>识别结果：</b>" + esc(plan.summary) + "<br/><br/>"
      + (acts || renderReportHtml(plan.adviceHtml)) + confirmBtn, "");
  } catch (e) {
    if (isCurrent()) showError(e);
  }
}

async function applyWebAiPlan() {
  const plan = pendingWebAiPlan;
  if (!plan) return;
  const rev = aiDraftRev, reqSeq = aiRequestSeq;
  pendingWebAiPlan = null;
  try {
    await postApiJson("/api/ai/apply", { plan });
    if (rev === aiDraftRev && reqSeq === aiRequestSeq) {
      pendingWebAiPlan = null;
      closeAiPreview();
      aiInput().value = "";
      aiDraftRev++;
      showToast("✅ AI 配置已生效！");
    }
    loadDashboard(false);
  } catch (e) {
    if (rev === aiDraftRev && reqSeq === aiRequestSeq) {
      pendingWebAiPlan = plan;
      const hint = e.status !== 400 && e.status !== 409 ? "（若配置已部分写入，可直接再次点击确认重试补完）" : "";
      showToast("❌ " + e.message + hint);
    }
  }
}
async function scanReposModal() {
  try {
    showToast("🔍 正在扫描你 GitHub 账号下的工作流...");
    const res = await apiFetch("/api/discover?page=1&perPage=15");
    setDiscoveryResults(res);
    const checklist = '<div id="modalScanList">' + renderCandidateChecklistHtml(lastScannedCandidates, "modal") + '</div>';
    const moreBtnHtml =
      '<div id="modalScanMoreWrap" class="' + (lastScanNextPage ? '' : 'hidden') + '" style="margin-top:10px;text-align:center;">' +
      '<button id="modalScanMoreBtn" class="btn sm" onclick="loadMoreDiscoverCandidates(\\'modal\\')">' + scanPageLabel(esc(lastScanNextPage || 2)) + '</button></div>';
    const footer =
      '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin-top:14px;padding-top:12px;border-top:1px solid var(--border);">' +
      '<div style="display:flex;align-items:center;gap:8px;">' +
      '<span style="font-size:12.5px;color:var(--muted);">批量定时：</span>' +
      '<input id="modalBatchCron" class="input" style="width:130px;padding:6px 10px;" value="30 8 * * *" />' +
      '<a href="javascript:void(0)" style="font-size:12px;" onclick="toggleBatchChecks(\\'recommended\\')">全选推荐</a>' +
      '<a href="javascript:void(0)" style="font-size:12px;" onclick="toggleBatchChecks(\\'none\\')">清空</a></div>' +
      '<button class="btn primary sm" onclick="submitBatchFromModal()">🚀 一键批量纳管勾选仓库</button></div>';
    openTextModal("🔍 自动发现的 GitHub Actions 仓库（勾选一键批量接入）", checklist + moreBtnHtml + footer, "");
  } catch (e) { showError(e); }
}

async function submitBatchFromModal() {
  const cron = ($("modalBatchCron")?.value || "30 8 * * *").trim();
  const jobs = buildJobsPayloadFromChecked("modal-chk", cron);
  if (jobs.length === 0) return showToast("请先勾选至少 1 个要接入的仓库");
  try {
    await postApiJson("/api/jobs/batch", { jobs });
    closeModal("textModal");
    showToast("🎉 已批量接入 " + jobs.length + " 个仓库！");
    loadDashboard(false);
  } catch (e) { showError(e); }
}

function openTgBindModal() {
  const html =
    '<p style="font-size:13px;color:var(--muted);margin-bottom:12px;">' +
    '绑定或更换 Telegram 机器人，请粘贴 <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a> 提供的 Bot Token。</p>' +
    '<div style="display:flex;gap:8px;">' +
    '<input id="bindTgTokenInput" type="password" class="input" style="flex:1;" placeholder="123456789:AAH..." />' +
    '<button class="btn primary" onclick="submitTgBindModal()">⚡ 绑定并生成认主链接</button></div>' +
    '<div id="bindTgResult" style="margin-top:14px;"></div>';
  openTextModal("✈️ 绑定 / 更换 Telegram 机器人", html, "");
}

async function submitTgBindModal() {
  const botToken = ($("bindTgTokenInput")?.value || "").trim();
  if (!botToken) return showToast("请粘贴 Bot Token");
  try {
    showToast("⏳ 正在注册 Telegram Webhook 与指令菜单...");
    const res = await postApiJson("/api/settings/telegram", { botToken });
    const safeClaimUrl = sanitizeHttpsUrl(res.claimUrl);
    const warningHtml = res.warning
      ? '<div style="margin-top:10px;color:#fbbf24;">⚠️ ' + esc(res.warning) + '</div>'
      : '';
    const botName = '<b>@' + esc(res.botUsername) + '</b>';
    let message;
    if (safeClaimUrl) {
      message = '✅ 已绑定 ' + botName + '。点下方按钮，再点 <b>Start</b> 认主。<br/><br/>' +
        '<a class="btn primary sm" href="' + esc(safeClaimUrl) + '" target="_blank" rel="noopener noreferrer">✈️ 打开 Telegram 点击 Start 认主</a>';
    } else if (res.usingStaticOwner) {
      message = '✅ 已绑定 ' + botName + '。管理员由 <code>TG_CHAT_ID</code> 指定。';
    } else {
      message = '✅ 已刷新 ' + botName + ' 的 Webhook，管理员未变。';
    }
    $("bindTgResult").innerHTML = '<div class="tip" style="border-color:rgba(34,197,94,.4);background:rgba(34,197,94,.1);color:#e2e8f0;">' +
      message + warningHtml + '</div>';
  } catch (e) { showError(e); }
}

function openJobModal(prefill) {
  $("fId").value = prefill?.id || "";
  $("fName").value = prefill?.name || "";
  $("fRepo").value = prefill?.repo || "";
  $("fWf").value = prefill?.workflow || "daily.yml";
  $("fCron").value = prefill?.cron || "30 8 * * *";
  $("fRef").value = "main";
  $("fRetry").value = "1";
  $("jobModal").classList.add("open");
}

async function submitJobForm() {
  const payload = {
    id: $("fId").value.trim(),
    name: $("fName").value.trim(),
    repo: $("fRepo").value.trim(),
    workflow: $("fWf").value.trim(),
    cron: $("fCron").value.trim(),
    ref: $("fRef").value.trim() || "main",
    maxRetries: Number($("fRetry").value || 1),
    keepAlive: true,
  };
  try {
    if (!getKey()) {
      closeModal("jobModal");
      switchTab("dash");
      return showToast("请先输入 TRIGGER_SECRET 解锁后再保存");
    }
    const res = await postApiJson("/api/jobs", payload);
    closeModal("jobModal");
    showToast("✅ 已成功纳管：" + payload.name + " [" + (res.jobId || payload.id) + "]");
    switchTab("dash");
  } catch (e) { showError(e); }
}

function renderMarketplace() {
  const pillsHtml = CATALOG.categories.map(c =>
    '<button class="pill ' + (c.key === activeCategory ? 'active' : '') + '" data-category="' + esc(c.key) + '">' + esc(c.label) + '</button>'
  ).join("");
  $("catPills").innerHTML = pillsHtml;

  const q = ($("marketSearch").value || "").trim().toLowerCase();
  const filtered = CATALOG.items.filter(it => {
    if (activeCategory !== "all" && it.category !== activeCategory) return false;
    if (!q) return true;
    return (it.name + " " + it.upstreamRepo + " " + it.description).toLowerCase().includes(q);
  });

  $("marketGrid").innerHTML = filtered.map(it => {
    const secrets = (it.secretsNeeded || []).map(s => '<span class="secret-tag">' + esc(s) + '</span>').join(" ");
    const safeRepoUrl = sanitizeHttpsUrl(it.repoUrl);
    const yamlBtn = it.starterYaml
      ? '<button class="btn sm" data-yaml-id="' + esc(it.id) + '">📄 复制免推送 YAML</button>'
      : '';
    const repoLink = safeRepoUrl
      ? '<a href="' + esc(safeRepoUrl) + '" target="_blank" rel="noopener noreferrer">📦 ' + esc(it.upstreamRepo) + ' ↗</a>'
      : '<span>📦 ' + esc(it.upstreamRepo) + '</span>';
    const forkLink = safeRepoUrl
      ? '<a class="btn sm" href="' + esc(safeRepoUrl) + '" target="_blank" rel="noopener noreferrer">🍴 去 GitHub Fork</a>'
      : '';
    return '<div class="card"><div style="display:flex;flex-direction:column;gap:10px;">' +
      '<div class="card-head"><div class="card-title">' + esc(it.icon) + ' ' + esc(it.name) + '</div>' +
      '<span class="badge ok">' + esc(it.stars) + '</span></div>' +
      '<div class="desc">' + esc(it.description) + '</div>' +
      '<div class="meta">' + repoLink + '<span>⏱ 推荐: <code>' + esc(it.suggestedCron) + '</code></span></div>' +
      '<div style="font-size:12px;color:var(--muted);">🔑 需配 Secret：' + secrets + '</div>' +
      '<div class="tip">💡 ' + esc(it.setupTip) + '</div></div>' +
      '<div class="card-actions"><button class="btn sm primary" data-template-id="' + esc(it.id) + '">⚡ 一键填入纳管配置</button>' +
      yamlBtn + forkLink + '</div></div>';
  }).join("");
}

onDataClick("catPills", "[data-category]", btn => {
  const { category } = btn.dataset;
  if (category === undefined) return;
  activeCategory = category;
  renderMarketplace();
});

onDataClick("marketGrid", "[data-template-id], [data-yaml-id]", btn => {
  const { templateId, yamlId } = btn.dataset;
  if (templateId !== undefined) importTemplate(templateId);
  else if (yamlId !== undefined) showStarterYaml(yamlId);
});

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
  $("textModalTitle").textContent = title;
  const htmlEl = $("textModalHtml");
  const preEl = $("textModalPre");
  htmlEl.innerHTML = richHtml || "";
  htmlEl.classList.toggle("hidden", !richHtml);
  preEl.textContent = preText || "";
  preEl.classList.toggle("hidden", !preText);
  lastModalRawText = preText || htmlEl.innerText || "";
  $("textModal").classList.add("open");
}

function copyModalText() {
  navigator.clipboard.writeText(lastModalRawText).then(() => showToast("📋 已复制到剪贴板"));
}

function closeModal(id) { $(id).classList.remove("open"); }

initDashboardView();
</script>
</body>
</html>`;
}
