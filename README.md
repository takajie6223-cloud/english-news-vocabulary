<div align="center">

# 📖 新闻取词生词本

**看英文新闻、X 长文、YouTube / Twitch 视频时，点一下就查词、听发音、存生词、按 FSRS 科学复习 —— 全部免费，不用任何 API Key。**

[![Version](https://img.shields.io/badge/version-2.1.0-blue)](https://github.com/takajie6223-cloud/english-news-vocabulary/releases)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-green)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-94%20passing-brightgreen)](test/)
[![Stars](https://img.shields.io/github/stars/takajie6223-cloud/english-news-vocabulary?style=social)](https://github.com/takajie6223-cloud/english-news-vocabulary/stargazers)

[English README](README.en.md) · [更新日志](CHANGELOG.md) · [问题反馈](https://github.com/takajie6223-cloud/english-news-vocabulary/issues)
</div>

---

## 为什么用它

学英语最痛的不是查不到词，而是**查完就忘、视频跟不上、工具要收费**。这个插件把整条链路一次打通：

- ⚡ **点词 15 毫秒出释义** —— 本地 38 万词分层词典（ECDICT 常用 4.9 万 + 全量 33 万 + 短语 4.4 万 + 金融术语 + 实体 9.1 万），离线可用，不联网、不等接口
- 🎬 **YouTube / Twitch 双语字幕** —— 整轨预翻译、精听快捷键、点字幕跳回原句；Twitch 直播还有三档免费实时字幕（原生 CC → 本地 Whisper → 云端可选）
- 🧠 **FSRS-5 科学复习** —— 和 Anki 同代的记忆算法，侧栏复习、每日上限、保留率排序，一键同步 Anki（带原文时间戳回跳链接）
- 🔊 **免费自然发音** —— Edge 神经网络 TTS 美/英音切换，预取缓存，断网自动降级
- 📚 **PDF / ePub 阅读器** —— 内置阅读器里同样点词查词，目录导航、全文搜索、阅读位置记忆
- 🔒 **隐私优先** —— 生词本只存在你的浏览器本地，无遥测、无账号、无订阅；可选的 LLM 密钥也只存本地

**一句话：一个插件 = 离线词典 + 视频精听 + 直播字幕 + 生词本 + Anki 复习 + 电子书阅读器，全部免费开源。**

## 30 秒安装

1. 到 [Releases](https://github.com/takajie6223-cloud/english-news-vocabulary/releases) 下载最新 zip 并解压（或克隆本仓库）
2. 打开 `chrome://extensions/`，开启右上角「开发者模式」
3. 点「加载已解压的扩展程序」，选择解压后的文件夹
4. 打开任意英文网页，点一个词 —— 完成 🎉

> Chrome 网上应用店版筹备中。在此之前，手动加载与商店版功能完全一致。

## 截图

![取词气泡：BBC 文章点词，6ms 本地词典释义](docs/screenshots/01-bubble.png)

![YouTube 双语字幕：英文原句 + 中文翻译同屏](docs/screenshots/04-youtube.png)

![生词本侧栏：今日进度、筛选与 FSRS 复习入口](docs/screenshots/02-sidepanel.png)

<img src="docs/screenshots/03-popup.png" width="300" alt="Popup：快速查词与今日统计">

## v2.1.0 重磅更新

这次是全链路大升级，四个 P0 级问题全部修复并有专项测试覆盖（`test/upgrade-v210.test.mjs`，24 项全过）：

| 方向 | 升级内容 |
|---|---|
| ⚡ 速度 | 空闲预热 3,500 高频词 + 俚语表，本地命中 <15ms，点击延迟 100ms → 16ms；多层词典 25ms 非阻塞竞速 |
| 🌐 翻译 | 免费多源矩阵：Edge 神经翻译（免 Key）+ Chrome 端侧翻译 + Google / clients5 / MyMemory 竞速，≤6 句批量合并防 429；启用 LLM 时流式输出 |
| 🔤 词形 | 0ms 离线消歧：~240 个不规则动词、所有格剥离、美/英拼写兼容、可分离短语动词吸附（`stepped down` → `step down`） |
| 🎬 视频 | YouTube 整轨预翻译（滑窗 + 按视频持久化最近 15 个）、多轨切换、ASR 碎片合并；统一双语字幕浮层，全屏对齐，精听快捷键 `[` `]` `R` `A` `B` `L` `S` |
| 📺 直播 | Twitch 三档免费字幕：原生 CC / 本地 Whisper（900ms 探活 + 盒内一键启动指引）/ 云端流式；VAD 静音切分 + 幻觉过滤 |
| 🧠 复习 | FSRS-5 完整调度、每日复习上限、保留率紧急度排序、词形归并去重（`running` → `run`）、Z 键撤销评分、Anki 推送带时间戳回跳 |
| 🛡️ 修复 | 实时字幕翻译静默失效、设置导出泄漏 API Key、Service Worker 休眠丢会话、LLM 超时包装 —— 四个 P0 全部修复 |

## 功能巡礼

### 🔍 取词气泡
点词或划词即出：美/英音标、词性义项、例句、搭配、词源、同义词、词形变化、词频与 Collins/Oxford 星级。两层渐进渲染（先秒出本地义项，再补在线详情），全键盘操作（`S` 收藏 / `A` 发音 / `T` 翻译 / `1-6` 选义项）。已收藏的词在页面上高亮标注「✓ 已熟」。

### 📰 段落双语阅读
`Alt+T` 开启段落对照翻译，逐段中英对照，支持导出 Markdown / HTML。X (Twitter) 长文有纯净精读模式，逐段预取发音。

### 🎬 视频精听
YouTube / Bilibili / TED / Vimeo 字幕逐词可点，点词查词、整句收藏（带时间戳）。双语字幕浮层与全屏对齐，精听快捷键单句循环、A-B 复读、变速。侧栏点例句无刷新跳回视频对应秒数。

### 📺 Twitch 直播字幕
三档免费方案自动降级：L0 原生 CC → L1 本地 Whisper（免费、离线，盒内一键启动指引）→ L2 云端流式（自备 Key 可选）。VAD 切分、静音幻觉过滤、词级重叠去重。

### 🗂️ 生词本侧栏
`Alt+V` 打开：今日进度条、热力图与趋势统计、按文章/周聚合、拼写与完形练习、10,000 词虚拟滚动不卡顿。FSRS-5 调度复习，自动发音，`A`/`E` 快捷键评分。

### 🔄 Anki 同步
一键推送到 Anki（AnkiConnect），卡片附带原文出处与视频时间戳回跳链接；推送前有确认框，单事务回填防重复。

### 📚 PDF / ePub 阅读器
内置双阅读器：目录键盘导航、全文搜索、深色模式、阅读位置记忆，阅读中同样点词查词存词。

### ⌨️ 快捷键速查

| 快捷键 | 功能 | 快捷键 | 功能 |
|---|---|---|---|
| `Alt+S` | 收藏气泡中的词 | `Alt+V` | 打开生词本侧栏 |
| `Alt+R` | 进入复习模式 | `Alt+T` | 段落对照阅读开关 |
| `[` / `]` | 视频上/下一句 | `R` | 重播当前句 |
| `A` / `B` | A-B 复读起止点 | `L` | 单句循环 |
| `S`（气泡内） | 收藏 | `Z`（复习中） | 撤销评分 |

## 和同类工具比

| 能力 | 本插件 | 沙拉查词 | 沉浸式翻译 | Language Reactor |
|---|---|---|---|---|
| 离线大词典（38 万词） | ✅ | ✅ | ❌ | ❌ |
| 视频双语字幕 + 点词 | ✅ | ❌ | 部分 | ✅ |
| 直播实时字幕（免费） | ✅ | ❌ | ❌ | ❌ |
| FSRS 科学复习 | ✅ | ❌ | ❌ | ❌ |
| Anki 同步（带时间戳） | ✅ | 部分 | ❌ | 部分 |
| PDF / ePub 阅读器 | ✅ | ❌ | ❌ | ❌ |
| 完全免费、无需 Key | ✅ | ✅ | 免费版有限 | 付费版为主 |
| 开源 | ✅ MIT | ✅ | ❌ | ❌ |

> 对比基于各工具公开功能（2026-12），如有出入欢迎指正。

## 隐私

- 生词本、复习记录存 `chrome.storage.local` / IndexedDB，**只在你的浏览器里**
- 设置走 `chrome.storage.sync`（跟随你的 Chrome 账号）
- 无遥测、无统计、无账号系统
- 可选 LLM / 云端 ASR 的 API Key 只存本地，**导出设置时自动剔除**
- 在线翻译只发送你选中的文本到对应免费接口（Edge / Google / MyMemory），本地词典命中时不发任何请求

## 数据与许可

| 数据 | 来源 | 许可 |
|---|---|---|
| ECDICT 英汉词典 | [skywind3000/ECDICT](https://github.com/skywind3000/ECDICT) | MIT |
| 实体词表 | Wikidata | CC0 |
| 词源/同义词等 | WordNet 等公开数据 | 各自许可 |
| 代码 | 本仓库 | MIT |

> GitHub 仓库版将全量词典拆为 `ecdict-full.json` + `ecdict-full-2.json` 两个文件发布（单文件超平台上限），加载器会自动合并；Release zip 与仓库版行为一致。

## 开发

```bash
git clone https://github.com/takajie6223-cloud/english-news-vocabulary.git
cd english-news-vocabulary
node test/upgrade-v210.test.mjs   # v2.1.0 全链路验收（24 项）
node test/regression.test.mjs     # 回归套件（20 项）
node test/sw-lookup.test.mjs      # 查词/SRS 套件（50 项）
```

架构：MV3 Service Worker（`src/background/` 8 模块）+ 内容脚本打包（`dist/content.js`，源在 `src/content/` 15 模块）+ 侧栏（`src/sidepanel/`）+ 离屏音频（`src/offscreen/`）+ 阅读器（`src/pdf/`、`src/epub/`）。

## 路线图

- [ ] Chrome 网上应用店上架
- [ ] Firefox 适配
- [ ] 更多站点适配（Netflix 等）
- [ ] 生词本云同步（可选、端到端加密）

## 参与贡献

Issue、PR 都欢迎 —— 尤其是站点适配、词典纠错、翻译质量反馈。如果它帮你省了查词的时间，点个 ⭐ 就是最大的支持。

---

<div align="center">

**[⬆ 回到顶部](#-新闻取词生词本)** · MIT License · Made for English learners who read real news

</div>
