<div align="center">

<img src="assets/logo.svg" width="96" alt="English News Vocabulary logo">

# English News Vocabulary — 新闻取词生词本

**Learn English from the news you actually read.**
Double-click any word on BBC, NYT, WSJ or YouTube and get its meaning, examples and collocations instantly — then review it later with spaced repetition, all inside your browser.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4.svg)](manifest.json)
[![Offline dictionary](https://img.shields.io/badge/dictionary-380k%20entries%20offline-2ea44f.svg)](#offline-first-dictionary)
[![GitHub stars](https://img.shields.io/github/stars/takajie6223-cloud/english-news-vocabulary?style=social)](https://github.com/takajie6223-cloud/english-news-vocabulary)

[简体中文](README.md) | English

[Quick start](#one-minute-quick-start) · [Install](#deployment--installation) · [Features](#features) · [Examples](#usage-examples) · [FAQ](#faq)

</div>

---

## One-minute quick start

> New here? Do this and look up your first word within a minute:
>
> 1. Click the green **Code** button at the top of this page → **Download ZIP**, then **unzip** it.
> 2. Type `chrome://extensions` in Chrome's address bar, and turn on **Developer mode** (top-right).
> 3. Click **Load unpacked** and select the unzipped folder (the one that directly contains `manifest.json`).
> 4. Open any English news article (e.g. BBC) and **double-click a word** — the popup shows phonetics, meaning and examples instantly.
>
> Full steps and troubleshooting are in [Deployment & installation](#deployment--installation) below.

## Why this exists

Reading English news with a dictionary tab open kills your flow — and words you look up once are forgotten by tomorrow. This extension turns every article and video into study material without leaving the page:

1. **Double-click any word** → an instant popup with phonetics (UK/US), Chinese meaning, English definition, examples, collocations, etymology, synonyms and word-family forms. Common words answer in ~100 ms from the offline dictionary.
2. **Save with one click** → the word joins your wordbook together with the original sentence, source article and timestamp.
3. **Review with spaced repetition** → FSRS-lite scheduling, spelling and cloze modes, article-level review ("review this article's words"), and one-click Anki push.

Everything runs locally: a ~49k common-word layer plus a ~332k full dictionary, phrase and entity layers, all offline. Your wordbook never leaves your browser.

## Deployment & installation

### Requirements

- **Browser**: Chrome, Edge, Brave, Arc or another Chromium browser, version **116 or newer** (Manifest V3). Firefox / Safari are not supported.
- **OS**: Windows, macOS or Linux.
- **Account**: none needed — the offline dictionary works out of the box.
- **Disk space**: ~70 MB (offline dictionary data).

### Option 1: Install from ZIP (recommended, no coding needed)

1. On this repository page, click the green **Code** button → **Download ZIP**.
2. **Unzip** the download. You get a folder named like `english-news-vocabulary-main`; open it and you should see `manifest.json`, `README.md`, `src/`, etc. at the top level — **this is the folder you will select in step 5**.
3. Open Chrome, type `chrome://extensions` in the address bar and press Enter (Edge: `edge://extensions`).
4. Turn on the **Developer mode** switch at the top-right of the page.
5. Click **Load unpacked** (top-left) and select the folder from step 2 — the one **directly containing `manifest.json`** (`english-news-vocabulary-main`).
6. "新闻取词生词本" (English News Vocabulary) now appears in the extension list. Click the puzzle-piece icon in the toolbar and **pin** it for quick access to the wordbook.

> ⚠️ The most common mistake is selecting the wrong folder level. If Chrome complains the manifest is missing or unreadable, you picked the wrong folder: do **not** select the parent directory of the unzipped folder, and do **not** select the `src` subfolder — select the folder that **directly contains `manifest.json`**.

### Option 2: Install from git (for developers)

```bash
git clone https://github.com/takajie6223-cloud/english-news-vocabulary.git
```

Then open `chrome://extensions`, enable Developer mode, click **Load unpacked**, and select the cloned `english-news-vocabulary` folder (its root contains `manifest.json`).

### First-use setup

No configuration is required to start:

1. Open any English web page (e.g. BBC, Reuters) and **double-click a word** — the popup should show phonetics, meaning, examples and collocations.
2. Select a full sentence to see its translation; press `Alt+T` for paragraph-by-paragraph bilingual reading.
3. Open a YouTube video, turn on bilingual subtitles, and **click a word in the captions** to look it up; use the save button in the popup to add the word with its original sentence to your wordbook.
4. Click the toolbar icon to open the wordbook side panel and start reviewing.

Two optional extras (offline lookup, saving and review all work without them):

- **LLM contextual help (optional)**: right-click the toolbar icon → Options, and fill in **Base URL**, **API Key** and **model name**. A local Ollama / LM Studio endpoint works without a key; a cloud key you provide (e.g. DeepSeek) is stored only in your browser — never synced, never included in backups. With it configured, multi-sense words gain an "in this sentence…" contextual meaning.
- **One-click Anki push (optional)**: install Anki desktop plus the AnkiConnect add-on, keep Anki running, and enable push in the extension's Anki settings (off by default). Without Anki you can still use the built-in FSRS review or export CSV/TSV.

### Updating

1. Download the new ZIP (Option 1) or run `git pull` in the cloned folder.
2. Replace the old folder contents with the new ones (keep the same folder path).
3. Open `chrome://extensions` and click the **reload** icon on the extension card.

Your wordbook and settings live in the browser's local storage, separate from the folder, so updates don't erase them. Export a JSON backup from the side panel first if you want extra safety.

### Uninstalling

Click **Remove** on `chrome://extensions`. Note that uninstalling also deletes the wordbook stored in the browser — export a JSON backup first.

## Features

### Instant lookup on news & video
- **Word popup**: phonetics, senses (expandable), examples, collocations, etymology, synonyms/antonyms, inflections (went·gone·goes·going), entity notes, frequency badges (Collins stars, Oxford 3000). Multi-sense words get a sense picker when saving; an optional LLM adds a contextual "in this sentence…" meaning.
- **Sentence translation**: select a full sentence for instant translation; **paragraph-by-paragraph bilingual reading** (Alt+T) inserts translations under each paragraph as you scroll, with Markdown/HTML bilingual export.
- **YouTube & video**: bilingual subtitles toggle, click a caption word to look it up (auto-pause optional), replay the current line, save whole sentences with `&t=42s` timestamps. Works on YouTube, Bilibili, TED, Vimeo and generic HTML5 players. A caption line-list supports intensive listening — jump, highlight, save per line.
- **Saved words glow in the page**: collected words are highlighted in article text; hover to recall the meaning.

### A serious wordbook
- **Side panel**: search, filters (due / mastered / sentences / by article / by tag), inline editing, batch operations, virtual scrolling for 10k+ words.
- **Review modes**: flip cards, **spelling mode** (type the word, per-letter feedback, inflection-tolerant grading), **cloze mode** (your original sentence with the word blanked), sentence cards (Chinese → recall English), confusable-word contrasts (adapt vs adopt).
- **FSRS-lite scheduling**: per-word ease factor, daily new-word caps, review-first ordering, wrong-answer re-drills, streaks and 7-day/30-day activity heatmaps.
- **Article & week views**: "this article: 12 words, 5 due" — review exactly what you just read.
- **Export everything**: Anki CSV/TSV, Quizlet TSV, JSONL, Markdown, JSON backup/restore, and direct **AnkiConnect push** with tag filtering and duplicate skipping.

### Built-in PDF & ePub readers
- Open local PDFs/ePubs or right-click any PDF link. Full-text search, outline navigation with keyboard support, dark mode, reading-position memory — and the same click-to-lookup, highlight and save experience as web pages.

### Offline-first dictionary
- Layered local data: ECDICT common (~49k) → full layer (~332k, lazy) → phrases (~9k) → finance terms → Wikidata entities (~34k multi-word) → inflections, synonyms (WordNet), collocations, etymology. All offline, millisecond answers.
- Online race fallback (Google ∥ clients5 ∥ MyMemory) and optional local-LLM completion (Ollama / LM Studio / DeepSeek API with your own key, stored only on your device).
- Covers ~100 built-in English news sites (Reuters, NYT, WSJ, FT, The Economist, BBC, CNN, Bloomberg…); enable anywhere else with one right-click.

## Usage examples

**Reading a BBC article.** Double-click unknown words for meaning, collocations and etymology; save the good ones with their sentences. When you finish, open the side panel → "This article" → review exactly those words while they're fresh.

**Deep-reading a WSJ / FT long-form piece.** Press `Alt+T` for paragraph-by-paragraph bilingual reading; words you've saved glow in the text — hover to recall. Export the finished article as a bilingual Markdown file for your archive.

**Watching English YouTube.** Turn on bilingual subtitles, click caption words to look them up, replay lines to shadow them, and save whole sentences with timestamps. Review later as sentence cards (Chinese → English recall) to train listening and speaking together.

**Reading a PDF or ePub.** Open it in the built-in reader — lookup, highlighting and saving work exactly as on news sites, and your reading position is remembered.

## How it compares

| | This extension | Online dictionary sites | Generic selection translators |
|---|---|---|---|
| Lookup flow | Double-click, ~100 ms offline | Switch tab, type manually | In-page selection |
| Works offline | ✅ 380k entries, examples, review | ❌ | Usually needs a network API |
| Entry depth | Phonetics, collocations, etymology, synonyms, inflections, frequency badges | Meanings mainly | One-line translation |
| Bilingual video captions | ✅ YouTube/TED/Bilibili etc. | ❌ | Rare |
| Wordbook + spaced repetition | ✅ FSRS-lite + spelling/cloze/sentence cards | ❌ | Simple save lists |
| Per-article review | ✅ "Review this article" | ❌ | ❌ |
| Anki push | ✅ AnkiConnect + multi-format export | ❌ | Export only, sometimes |
| Data ownership | Local browser only | Cloud account | Cloud account |

## Screenshots

> 📸 Screenshots are being prepared for this repository: lookup popup, bilingual YouTube subtitles, side-panel wordbook, review cards, PDF reader and the stats overview. Real screenshots will land in `docs/screenshots/` — contributions welcome!

## Three workflows

**Read news, learn words.** Open an article, double-click unknown words, save the good ones with their sentences. When you finish, open the side panel → "This article" → review exactly those words.

**Watch video, learn sentences.** Turn on bilingual subtitles, click words in captions, replay lines to shadow them, and save whole sentences with timestamps. Review them later as sentence cards (Chinese → English recall).

**Review & export.** Daily FSRS review in the side panel (keyboard: Space flip, 1–4 grade), then push the deck to Anki with tags, or export a bilingual Markdown of the article you read.

## How it works

```
manifest.json            MV3 manifest (Chrome 116+)
src/
  background/            Service worker: layered dictionary engine, storage, SRS
  content/               Page integration: popup, highlights, video adapters, paragraph mode
  sidepanel/             Wordbook, review modes, stats, export
  popup/  options/       Quick-lookup popup and settings (incl. diagnostics)
  lib/                   Local dictionary, SRS, storage, export
  epub/  pdf/            Built-in readers (JSZip / pdf.js)
  data/                  Offline dictionary data (ECDICT / Wikidata / WordNet derived)
```

Lookup is offline-first and layered: common dictionary → phrases/entities → personal cache → online race → local LLM. Each layer degrades independently, so a missing network never blocks reading. The service worker mirrors caches into `storage.session`, surviving MV3 restarts.

## Privacy

- Wordbook and settings live in `chrome.storage.local` / `sync` on your machine. Nothing is uploaded.
- LLM API keys are stored only in local storage, never synced, never included in backups.
- Online translation sends only the text you selected to the provider you enabled.

## Data & licenses

Code is MIT-licensed (see [LICENSE](LICENSE)). Dictionary data derives from [ECDICT](https://github.com/skywind3000/ECDICT) (MIT), [Wikidata](https://www.wikidata.org/) (CC0) and [WordNet 3.1](https://wordnet.princeton.edu/); bundled pdf.js is Apache-2.0 and JSZip is MIT. Full attributions: [DATA-LICENSES.md](DATA-LICENSES.md).

> Note on this source snapshot: binary assets (PNG icons, pdf.js CMap tables) are not included in the git tree; Chrome shows a default icon and CJK-font PDFs may render with reduced fidelity. See [docs/BINARY-ASSETS.md](docs/BINARY-ASSETS.md). The personal example-sentence file shipped empty — your own collected examples stay yours.

## Roadmap

- [ ] Chrome Web Store release
- [ ] Real screenshots & demo GIF in this README
- [ ] More video-site adapters
- [ ] Listening dictation mode from saved sentences

## Contributing

Issues and PRs welcome — a failing word + page URL is the most useful bug report. Zero-build vanilla JS: edit, reload the extension, verify in the browser.

## FAQ

**Chrome says the manifest is missing or unreadable. What went wrong?**
Almost always the wrong folder level. Click **Load unpacked** again and select the folder that **directly contains `manifest.json`** (`english-news-vocabulary-main` from the ZIP, `english-news-vocabulary` from git) — not its parent directory and not the `src` subfolder.

**I installed it but double-clicking a word does nothing.**
Make sure the extension is enabled and pinned. On sites that aren't built in, right-click the page and choose "Enable on this site" once (or turn on all-sites mode in settings). If it still doesn't react, click the reload icon on the extension card at `chrome://extensions`, then refresh the page. On some sites a double-click first selects the word — give the popup a moment to appear.

**Why is the icon a generic puzzle piece?**
This repository doesn't include binary assets such as PNG icons (see Data & licenses), so Chrome shows a default icon. Functionality is unaffected; [docs/BINARY-ASSETS.md](docs/BINARY-ASSETS.md) explains how to restore custom icons.

**The first lookup feels slow. Is that normal?**
The full dictionary layer loads lazily: the first hit takes a moment, then lookups are millisecond-fast. The common-word layer answers in ~100 ms from the start.

**Does it work offline?**
Yes — dictionary, phrases, entities, examples and review are fully local. Online sources only add sentence translation, and degrade gracefully without a network.

**Which sites work?**
~100 English news/video sites built in; right-click "Enable on this site" anywhere else, or all-sites mode in settings.

**Can it push to Anki?**
Yes — AnkiConnect direct push with tag filters and duplicate detection, plus CSV/TSV/Quizlet/JSONL exports. AnkiConnect requires Anki desktop to be running and push enabled in settings.

**Where is my wordbook stored? Is anything uploaded?**
In your browser's local storage. Nothing is uploaded; use the side panel's JSON export/import to move between machines.

**Will updating erase my wordbook?**
No. The wordbook lives in browser storage, separate from the extension folder. Replace the folder, click reload, and your data is intact. Export a JSON backup first if you want extra safety.

---

<div align="center">

**If this extension makes English news easier to read, a ⭐ star helps other learners find it.**

Built for people who learn English from real journalism — not word lists.

</div>
