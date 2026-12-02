import type { ActionCategory, RecommendedActionItem } from "./types";

export const CATALOG_CATEGORIES: Array<{ key: "all" | ActionCategory; label: string }> = [
  { key: "all", label: "🌟 全部精选" },
  { key: "checkin", label: "🎯 热门签到" },
  { key: "sync", label: "📚 阅读与备份" },
  { key: "devops", label: "🛠️ 主页与监控" },
  { key: "template", label: "⚡ 自建签到模板" },
];

const PYTHON_STARTER_YAML = `name: Daily Custom Checkin

on:
  workflow_dispatch:

jobs:
  checkin:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: '3.12'
      - name: Run checkin script
        env:
          APP_COOKIE: \${{ secrets.APP_COOKIE }}
        run: python -u checkin.py
      # 无需编写 Notify Telegram 步骤，action-cron-hub 会自动提取标准输出合并为早报！`;

const DAILYCHECKIN_BOX_YAML = `name: Multi-Platform DailyCheckin

on:
  workflow_dispatch:

jobs:
  checkin:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-python@v5
        with:
          python-version: '3.11'
      - name: Install & Run Sitoi/dailycheckin
        env:
          CONFIG_JSON: \${{ secrets.DAILYCHECKIN_CONFIG }}
        run: |
          pip install dailycheckin -q
          mkdir -p config
          printf '%s' "$CONFIG_JSON" > config/config.json
          dailycheckin`;

export const RECOMMENDED_ACTIONS: RecommendedActionItem[] = [
  {
    id: "bilitool",
    icon: "📺",
    name: "BiliBiliToolPro（B站全能助手）",
    category: "checkin",
    stars: "9.2k ★",
    upstreamRepo: "RayWangQvQ/BiliBiliToolPro",
    repoUrl: "https://github.com/RayWangQvQ/BiliBiliToolPro",
    suggestedId: "bili",
    suggestedWorkflow: "bili_task_daily.yml",
    suggestedCron: "30 8 * * *",
    secretsNeeded: ["Ray_BiliBiliCookies__1"],
    description:
      "自动完成 B 站每日登录、观看分享、投币升 Lv6、大会员积分与漫画签到，支持多账号。",
    setupTip:
      "Fork 后在仓库 Settings → Secrets 中添加 Ray_BiliBiliCookies__1，启用 Actions 后即可交由本管家准点触发与 60 天防休眠保活。",
  },
  {
    id: "dailycheckin",
    icon: "🧰",
    name: "DailyCheckin 多合一签到盒",
    category: "checkin",
    stars: "8.8k ★",
    upstreamRepo: "Sitoi/dailycheckin",
    repoUrl: "https://github.com/Sitoi/dailycheckin",
    suggestedId: "checkin-box",
    suggestedWorkflow: "dailycheckin.yml",
    suggestedCron: "35 8 * * *",
    secretsNeeded: ["DAILYCHECKIN_CONFIG"],
    description:
      "一个包覆盖百度贴吧、爱奇艺、有道云笔记、什么值得买、V2EX、AcFun、恩山论坛等 20+ 常见站点。",
    setupTip:
      "推荐新建私有仓库并复制下方极简 workflow 模板，将 JSON 配置存入 DAILYCHECKIN_CONFIG Secret 即可零服务器运行。",
    starterYaml: DAILYCHECKIN_BOX_YAML,
  },
  {
    id: "mihoyobbs",
    icon: "🎮",
    name: "MihoyoBBSTools（米游社/原神/星铁）",
    category: "checkin",
    stars: "1.4k ★",
    upstreamRepo: "Womsxd/MihoyoBBSTools",
    repoUrl: "https://github.com/Womsxd/MihoyoBBSTools",
    suggestedId: "mihoyo",
    suggestedWorkflow: "main.yml",
    suggestedCron: "40 8 * * *",
    secretsNeeded: ["CONFIG"],
    description:
      "自动完成米游社讨论区打卡领米游币，以及原神、崩坏：星穹铁道、绝区零、崩坏3每日游戏签到。",
    setupTip:
      "搭配私有仓库或 Fork 使用，交由 action-cron-hub 走 workflow_dispatch 可彻底避开早八点 Actions 排队漏签。",
  },
  {
    id: "quark",
    icon: "☁️",
    name: "Quark Auto Save（夸克网盘签到）",
    category: "checkin",
    stars: "3.1k ★",
    upstreamRepo: "Cp0204/quark-auto-save",
    repoUrl: "https://github.com/Cp0204/quark-auto-save",
    suggestedId: "quark",
    suggestedWorkflow: "quark_daily.yml",
    suggestedCron: "45 8 * * *",
    secretsNeeded: ["QUARK_COOKIE"],
    description:
      "支持夸克网盘每日自动签到领取免费扩容空间，并可扩展追更转存任务。",
    setupTip:
      "抓包获取夸克网盘 Cookie 存入私有仓库 Secret 后，每日由管家准点触发并在早报展示当日领取容量。",
  },
  {
    id: "v2ex",
    icon: "💬",
    name: "V2EX 每日铜币自动签到",
    category: "checkin",
    stars: "精选",
    upstreamRepo: "BYGD/v2ex-checkin",
    repoUrl: "https://github.com/BYGD/v2ex-checkin",
    suggestedId: "v2ex",
    suggestedWorkflow: "checkin.yml",
    suggestedCron: "50 8 * * *",
    secretsNeeded: ["V2EX_COOKIE"],
    description:
      "轻量级 V2EX 每日登录领取随机铜币脚本，支持连签天数统计与 Cookie 过期告警。",
    setupTip:
      "Fork 后配置 V2EX A2 Cookie，开启本管家的 keepAlive 可防止 Fork 仓库 60 天不提交被 GitHub 停用。",
  },
  {
    id: "weread-notion",
    icon: "📚",
    name: "WeRead2Notion-Pro（微信读书同步）",
    category: "sync",
    stars: "3.4k ★",
    upstreamRepo: "malinkang/weread2notion-pro",
    repoUrl: "https://github.com/malinkang/weread2notion-pro",
    suggestedId: "weread-sync",
    suggestedWorkflow: "sync.yml",
    suggestedCron: "0 23 * * *",
    secretsNeeded: ["WEREAD_COOKIE", "NOTION_TOKEN", "NOTION_PAGE"],
    description:
      "每晚自动将微信读书书架、划线、想法与阅读时长统计增量同步到你的 Notion 知识库。",
    setupTip:
      "Fork 仓库属于典型的「零代码提交」仓库，极易触发 GitHub 60 天自动休眠，接入本管家即可永久自动保活。",
  },
  {
    id: "mybili-backup",
    icon: "🗂️",
    name: "MyBili 收藏夹防失效备份",
    category: "sync",
    stars: "716 ★",
    upstreamRepo: "ellermister/mybili",
    repoUrl: "https://github.com/ellermister/mybili",
    suggestedId: "bili-backup",
    suggestedWorkflow: "backup.yml",
    suggestedCron: "0 21 * * 0",
    secretsNeeded: ["BILI_SESSDATA"],
    description:
      "定期归档备份哔哩哔哩收藏夹元数据与封面，告别「视频已失效」却想不起原视频是什么的痛点。",
    setupTip: "建议设为每周日 21:00（0 21 * * 0）定时运行。",
  },
  {
    id: "waka-readme",
    icon: "📈",
    name: "WakaTime GitHub 主页周报卡片",
    category: "devops",
    stars: "4.0k ★",
    upstreamRepo: "anmol098/waka-readme-stats",
    repoUrl: "https://github.com/anmol098/waka-readme-stats",
    suggestedId: "profile-stats",
    suggestedWorkflow: "waka.yml",
    suggestedCron: "0 6 * * *",
    secretsNeeded: ["WAKATIME_API_KEY", "GH_TOKEN"],
    description:
      "每天自动在你的个人同名仓库 README 生成编码语言占比、时段分布统计卡片。",
    setupTip:
      "填写 <你的用户名>/<你的用户名> 同名仓库与工作流文件名即可由管家准点更新。",
  },
  {
    id: "upptime",
    icon: "🩺",
    name: "Upptime 零成本服务可用性监控",
    category: "devops",
    stars: "17.2k ★",
    upstreamRepo: "upptime/upptime",
    repoUrl: "https://github.com/upptime/upptime",
    suggestedId: "uptime-check",
    suggestedWorkflow: "uptime.yml",
    suggestedCron: "*/15 * * * *",
    secretsNeeded: ["GH_PAT"],
    description:
      "纯靠 GitHub Actions 与 GitHub Pages 驱动的开源站点存活监控、SSL 证书检查与故障看板。",
    setupTip:
      "突破 GitHub 原生高频 schedule 严重延迟问题——用本管家每 15 分钟走 workflow_dispatch 实测响应更准时。",
  },
  {
    id: "py-custom-tpl",
    icon: "🐍",
    name: "自建抓包签到通用脚手架（免写推送）",
    category: "template",
    stars: "官方内置",
    upstreamRepo: "your-username/my-app-checkin",
    repoUrl: "https://docs.github.com/en/actions/using-workflows/events-that-trigger-workflows#workflow_dispatch",
    suggestedId: "my-checkin",
    suggestedWorkflow: "daily.yml",
    suggestedCron: "30 8 * * *",
    secretsNeeded: ["APP_COOKIE"],
    description:
      "接入 action-cron-hub 后，新写任何 App/网页签到脚本都无需再写 Telegram 通知代码，只需 print 关键结果！",
    setupTip:
      "在私有仓库新建 .github/workflows/daily.yml 粘贴下方模板，你的 Python 脚本直接 print 积分变化即可自动汇入每日早报。",
    starterYaml: PYTHON_STARTER_YAML,
  },
];
