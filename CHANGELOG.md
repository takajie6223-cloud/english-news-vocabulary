# Changelog

## v1.274.0

- First open-source release of 新闻取词生词本 (English News Vocabulary).
- Source snapshot: binary assets (icons, pdf.js CMaps) omitted — see docs/BINARY-ASSETS.md.
- Full dictionary split into `ecdict-full.json` + `ecdict-full-2.json` for GitHub push limits; merged at runtime.
- `examples-personal.json` ships empty (personal reading data is not published).

## Earlier development (pre-open-source, selected milestones)

- 1.9–1.11: paragraph bilingual reading, AnkiConnect push, stats overview, runtime diagnostics.
- 1.13–1.17: quick-lookup popup, custom tags, batch operations, virtual scrolling for 10k+ words, FSRS-lite adaptive intervals.
- 1.18–1.22: PDF outline panel, paragraph-translation cache, TED/Bilibili/Vimeo video adapters with real-site smoke tests.
- 1.25–1.40: review heatmaps, article/week word aggregation, spelling & cloze modes, caption line-list for intensive listening.
- 1.41–1.56: PDF cross-line selection fixes, bilingual export with auto-completion, storage-capacity warnings, scoring hardening.
- 1.61–1.82: honest failure feedback for scoring/saving, sense-picker in quick lookup, subtitle-column self-healing.
- 1.86–1.274: dictionary-correction receipts, accessibility passes, degradation & pageerror audit suites, startup race fixes — 129 test suites in the maintainer's full tree.
