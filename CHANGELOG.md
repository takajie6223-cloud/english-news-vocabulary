# 更新日志 Changelog

## v2.1.0 — 2026-12-04

全链路大升级。四个 P0 级问题全部修复，并新增专项验收套件 `test/upgrade-v210.test.mjs`（24 项）。

### ⚡ 速度与翻译
- 空闲预热 3,500 高频词 + 俚语缩略表，本地命中 <15ms，点击延迟 100ms → 16ms
- 多层词典 25ms 非阻塞竞速，先出本地义项再补在线详情
- 免费多源翻译矩阵：Edge 神经翻译（免 Key）+ Chrome 端侧 Translator + Google / clients5 / MyMemory 竞速，≤6 句批量合并防 429
- 启用 LLM 时流式输出，超时包装修复（空闲 10s + 硬上限 60s，AbortController 正确传递）

### 🔤 词形与消歧
- 0ms 离线消歧：~240 个不规则动词、所有格剥离、美/英拼写兼容
- 可分离短语动词吸附（`stepped down` → `step down`）
- 词形归并去重：存 `running` 自动合并到 `run` 并记录 forms[]

### 🎬 视频与直播
- YouTube 整轨预翻译：滑窗（前 2 + 后 18）+ 后台整轨，按 videoId 持久化最近 15 个视频
- 多字幕轨切换、ASR 碎片合并；统一双语字幕浮层，全屏对齐，原生 CC 可恢复
- 精听快捷键 `[` `]` `R` `A` `B` `L` `S`；侧栏例句无刷新跳回视频秒数
- Twitch 三档免费字幕：原生 CC / 本地 Whisper（900ms 探活 + 盒内一键启动指引）/ 云端流式
- Whisper：VAD 静音切分 420ms、7.2kHz 抗混叠、静音幻觉过滤、词级重叠去重、IDB 音频切片

### 🧠 复习与生词本
- FSRS-5 完整调度（desiredRetention 与 countLearnedNewToday 修复，IDB 迁移后徽章刷新）
- 每日复习上限、保留率紧急度排序、可配置提醒窗口 + 点击通知直达复习
- Z 键撤销评分；多源时间戳无刷新跳转；概览懒渲染
- Anki 推送带原文/时间戳回跳链接，单事务回填；JSON 导入恢复 encounters；CSV UTF-8 BOM
- 侧栏 Edge TTS + 60 条 LRU + 下一卡预取，自动发音，A/E 快捷键

### 🔊 发音与外壳
- Edge TTS 连接复用 25s、请求去重、L1 LRU 80 + L2 会话 30 双缓存、美/英音切换、预取
- 断网 0ms 快退 + 3 次失败 60s 熔断到 speechSynthesis
- Popup 站点状态条（启用/暂停/恢复免刷新）、4 个核心动作、快速查词美/英预览
- 设置页 4 张常用卡展开 / 9 张高级折叠；30 秒三步新手引导
- X Articles 纯净精读 + 逐段预取发音；Service Worker 设置缓存 + 冷启动瘦身

### 🛡️ P0 修复
1. 实时字幕翻译读取错误字段导致静默失效 → 改读 `res.text || res.meaning`
2. 设置导出未剔除 `liveCapApiKey` → 导出删除、导入白名单跳过（llmApiKey 同步处理）
3. Service Worker 休眠丢失实时字幕会话 → 持久化到 `chrome.storage.session`，唤醒恢复
4. LLM 超时包装参数错误 → `capped()` 正确创建 AbortController 并传递 signal

### 仓库版说明
- 全量词典拆为 `ecdict-full.json` + `ecdict-full-2.json` 发布（单文件超平台上限），加载器自动合并
- 新增 `test/` 验收套件（upgrade-v210 / regression / sw-lookup 等，共 94 项）

## v2.0.0 — 2026-12-03

- 架构重构：后台拆 8 模块、内容脚本拆 15 模块并打包为 `dist/content.js`、侧栏拆 14 模块
- 数据层：新增 3,500 高频词热词典、俚语缩略表、常用词典扩至 49,108 条
- FSRS-5 迁移与实时音频 VAD 架构落地

## v1.290.0 — 2026-12-03

- 性能、荧光高亮、视频三件套、生词本强化、阅读器升级（见数据版本清单）

## v1.280.0 — 2026-12-02

- 批量优化 A/B：查词链路与字幕链路多项修复

## v1.274.0 — 2026-12-02

- GitHub 首发版本：离线分层词典、取词气泡、段落双语、YouTube 字幕、生词本侧栏、Anki 同步、PDF/ePub 阅读器
