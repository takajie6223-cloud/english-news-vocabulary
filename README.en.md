<div align="center">

# 📖 English News Vocabulary

**Click any word while reading English news, X articles, or watching YouTube / Twitch — get instant definitions, natural pronunciation, save it, and review with FSRS spaced repetition. Completely free, no API key required.**

[![Version](https://img.shields.io/badge/version-2.1.0-blue)](https://github.com/takajie6223-cloud/english-news-vocabulary/releases)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-green)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-94%20passing-brightgreen)](test/)
[![Stars](https://img.shields.io/github/stars/takajie6223-cloud/english-news-vocabulary?style=social)](https://github.com/takajie6223-cloud/english-news-vocabulary/stargazers)

[中文 README](README.md) · [Changelog](CHANGELOG.md) · [Issues](https://github.com/takajie6223-cloud/english-news-vocabulary/issues)

</div>

---

## Why this extension

The hard part of learning English isn't finding a definition — it's **forgetting it, falling behind on videos, and paying for yet another tool**. This extension closes the whole loop:

- ⚡ **Definitions in <15 ms** — a layered offline dictionary of ~380k entries (ECDICT common 49k + full 332k + phrases 44k + finance terms + 91k entities). Works offline, no waiting on APIs
- 🎬 **YouTube / Twitch dual subtitles** — whole-track pre-translation, intensive-listening shortcuts, click a subtitle to jump back to the exact second; Twitch live streams get a 3-tier free caption system (native CC → local Whisper → optional cloud)
- 🧠 **FSRS-5 spaced repetition** — the same generation of memory algorithm as modern Anki, with daily caps, retention-urgency sorting, and one-click Anki sync with timestamp backlinks
- 🔊 **Free natural TTS** — Edge neural voices (US/UK), prefetch caching, instant offline fallback
- 📚 **PDF / ePub readers built in** — click-to-define inside books too, with TOC navigation, full-text search, and reading-position memory
- 🔒 **Privacy first** — your wordbook lives only in your browser. No telemetry, no account, no subscription. Optional LLM keys stay local

**One extension = offline dictionary + video intensive listening + live captions + vocabulary notebook + Anki review + e-book reader. Free and open source.**

## Install in 30 seconds

1. Download the latest zip from [Releases](https://github.com/takajie6223-cloud/english-news-vocabulary/releases) and unzip it (or clone this repo)
2. Open `chrome://extensions/` and enable **Developer mode**
3. Click **Load unpacked** and select the folder
4. Open any English page and click a word — done 🎉

> Chrome Web Store release is in preparation. The manual install is fully featured.

## Screenshots

![Lookup bubble on a BBC article — 6ms local dictionary result](docs/screenshots/01-bubble.png)

![YouTube dual subtitles — English line with Chinese translation](docs/screenshots/04-youtube.png)

![Side-panel wordbook — today's progress, filters, FSRS review entry](docs/screenshots/02-sidepanel.png)

<img src="docs/screenshots/03-popup.png" width="300" alt="Popup — quick lookup and today's stats">

## What's new in v2.1.0

A full-stack upgrade; all four P0 bugs fixed with dedicated test coverage (`test/upgrade-v210.test.mjs`, 24/24 passing):

| Area | Upgrade |
|---|---|
| ⚡ Speed | Idle prewarm of 3,500 frequent words + slang table; local hits <15 ms, click latency 100 ms → 16 ms; 25 ms non-blocking race across dictionary layers |
| 🌐 Translation | Free multi-source matrix: Edge neural MT (keyless) + Chrome on-device Translator + Google / clients5 / MyMemory race, ≤6-segment batching against 429s; streaming when LLM is enabled |
| 🔤 Lemmatization | 0 ms offline disambiguation: ~240 irregular verbs, possessive stripping, US/UK spelling compatibility, separable phrasal-verb adsorption (`stepped down` → `step down`) |
| 🎬 Video | YouTube whole-track pre-translation (sliding window, persisted for last 15 videos), multi-track switching, ASR fragment merging; unified dual-subtitle overlay with fullscreen alignment; `[` `]` `R` `A` `B` `L` `S` listening shortcuts |
| 📺 Live | Twitch 3-tier free captions: native CC / local Whisper (900 ms probe + in-box one-click start guide) / cloud streaming; VAD segmentation + hallucination filtering |
| 🧠 Review | Full FSRS-5 scheduling, daily review cap, retention-urgency sort, lemma dedupe (`running` → `run`), `Z` to undo a rating, Anki push with timestamp backlinks |
| 🛡️ Fixes | Live-caption translation silently failing, settings export leaking API keys, Service Worker sleep dropping sessions, LLM timeout wrapper — all four P0s fixed |

## Feature tour

### 🔍 Lookup bubble
Click or select a word: US/UK IPA, senses, examples, collocations, etymology, synonyms, inflections, frequency and Collins/Oxford badges. Two-layer progressive rendering (local senses instantly, online detail follows), full keyboard control (`S` save / `A` speak / `T` translate / `1-6` pick sense). Saved words are highlighted on the page with a "✓ mastered" mark.

### 📰 Paragraph bilingual reading
`Alt+T` toggles paragraph-by-paragraph translation with Markdown/HTML export. X (Twitter) articles get a clean reading mode with per-paragraph TTS prefetch.

### 🎬 Video intensive listening
Clickable subtitles on YouTube / Bilibili / TED / Vimeo — look up words, save whole sentences with timestamps. Dual-subtitle overlay stays aligned in fullscreen; loop one sentence, A-B repeat, change speed. Click an example in the side panel to jump back to that second without refreshing.

### 📺 Twitch live captions
Three free tiers with automatic fallback: L0 native CC → L1 local Whisper (free, offline, in-box start guide) → L2 cloud streaming (bring your own key, optional). VAD segmentation, silence-hallucination filtering, word-level overlap dedupe.

### 🗂️ Side-panel wordbook
`Alt+V`: today's progress bar, heatmaps and trend stats, grouping by article/week, spelling and cloze drills, virtual scrolling smooth at 10,000 words. FSRS-5 review with auto-pronunciation and `A`/`E` rating shortcuts.

### 🔄 Anki sync
One-click push via AnkiConnect. Cards carry the source sentence and a video-timestamp backlink; a confirmation dialog and single-transaction backfill prevent duplicates.

### 📚 PDF / ePub readers
Built-in readers with keyboard TOC navigation, full-text search, dark mode, and position memory — click-to-define works inside books.

### ⌨️ Shortcuts

| Shortcut | Action | Shortcut | Action |
|---|---|---|---|
| `Alt+S` | Save bubble word | `Alt+V` | Open wordbook panel |
| `Alt+R` | Review mode | `Alt+T` | Toggle paragraph translation |
| `[` / `]` | Prev / next subtitle | `R` | Replay sentence |
| `A` / `B` | A-B repeat points | `L` | Loop sentence |
| `S` (in bubble) | Save | `Z` (in review) | Undo rating |

## How it compares

| Capability | This extension | Saladict | Immersive Translate | Language Reactor |
|---|---|---|---|---|
| Offline dictionary (~380k) | ✅ | ✅ | ❌ | ❌ |
| Video dual subs + click lookup | ✅ | ❌ | Partial | ✅ |
| Free live-stream captions | ✅ | ❌ | ❌ | ❌ |
| FSRS spaced repetition | ✅ | ❌ | ❌ | ❌ |
| Anki sync with timestamps | ✅ | Partial | ❌ | Partial |
| PDF / ePub readers | ✅ | ❌ | ❌ | ❌ |
| Fully free, no key | ✅ | ✅ | Limited free tier | Mostly paid |
| Open source | ✅ MIT | ✅ | ❌ | ❌ |

> Based on publicly documented features (Dec 2026); corrections welcome.

## Privacy

- Wordbook and review history live in `chrome.storage.local` / IndexedDB — **only in your browser**
- Settings use `chrome.storage.sync` (follows your Chrome account)
- No telemetry, no analytics, no account system
- Optional LLM / cloud ASR keys are stored locally and **stripped from settings exports**
- Online translation sends only the text you select to the free endpoint (Edge / Google / MyMemory); local dictionary hits send nothing

## Data & licenses

| Data | Source | License |
|---|---|---|
| ECDICT English-Chinese dictionary | [skywind3000/ECDICT](https://github.com/skywind3000/ECDICT) | MIT |
| Entity table | Wikidata | CC0 |
| Etymology/synonyms etc. | WordNet and other public data | Respective licenses |
| Code | This repo | MIT |

> The GitHub repo ships the full dictionary as two files (`ecdict-full.json` + `ecdict-full-2.json`) due to platform size limits; the loader merges them automatically. Release zips behave identically.

## Development

```bash
git clone https://github.com/takajie6223-cloud/english-news-vocabulary.git
cd english-news-vocabulary
node test/upgrade-v210.test.mjs   # v2.1.0 acceptance suite (24 tests)
node test/regression.test.mjs     # regression suite (20 tests)
node test/sw-lookup.test.mjs      # lookup/SRS suite (50 tests)
```

Architecture: MV3 service worker (`src/background/`, 8 modules) + bundled content script (`dist/content.js`, sources in `src/content/`, 15 modules) + side panel (`src/sidepanel/`) + offscreen audio (`src/offscreen/`) + readers (`src/pdf/`, `src/epub/`).

## Roadmap

- [ ] Chrome Web Store release
- [ ] Firefox support
- [ ] More site adapters (Netflix, etc.)
- [ ] Optional end-to-end-encrypted wordbook sync

## Contributing

Issues and PRs are welcome — especially site adapters, dictionary corrections, and translation-quality feedback. If it saves you time, a ⭐ is the best support.

---

<div align="center">

**[⬆ Back to top](#-english-news-vocabulary)** · MIT License · Made for English learners who read real news

</div>
