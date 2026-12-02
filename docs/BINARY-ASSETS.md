# Binary assets not in this source tree

This repository is published from a text-only snapshot, so the following
binary files from the maintainer's build are not in git:

| Asset | Effect of absence |
|---|---|
| `icons/icon{16,32,48,128}.png` | Chrome shows the default puzzle-piece icon. The `icons` keys were removed from `manifest.json` so the extension loads cleanly. |
| `src/pdf/vendor/cmaps/*.bcmap` (pdf.js CMap tables, if present in your build) | PDFs with non-embedded CJK CID fonts may extract text with reduced fidelity in the built-in PDF reader. |

## Restoring them

- **Icons**: drop any PNG set at `icons/icon16.png`, `icon32.png`,
  `icon48.png`, `icon128.png` and re-add the `icons` / `action.default_icon`
  blocks to `manifest.json`.
- **CMaps**: copy the `cmaps/` folder from the official pdf.js distribution
  (same major version as `src/pdf/vendor/pdf.min.mjs`) into
  `src/pdf/vendor/cmaps/`.
