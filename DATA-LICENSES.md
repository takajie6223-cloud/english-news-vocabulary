# Data & third-party licenses

The MIT license in `LICENSE` covers this project's own source code. The
following bundled data and libraries keep their original licenses:

## Dictionary data (src/data/)
- **ECDICT** — skywind3000, MIT License. The bulk of the English–Chinese
  dictionary data (common layer, full layer, phrases) is derived from
  ECDICT's `ecdict.csv` (~770k entries), filtered and slimmed by frequency,
  exam tags and Oxford/Collins ratings. Copyright of the original
  translations and phonetics belongs to the ECDICT author and contributors.
  https://github.com/skywind3000/ECDICT
- **Wikidata** — CC0. Entity layer (English–Chinese standard translations
  and identity notes) from enwiki∩zhwiki entries.
  https://www.wikidata.org/
- **WordNet 3.1** — Princeton University, used under its open license.
  Synonym/antonym layer. https://wordnet.princeton.edu/
- Example sentences, collocations, etymology, finance terms and inflection
  tables were curated/derived for this project on top of the above sources.

## Bundled libraries
- **pdf.js** (src/pdf/vendor/) — Apache License 2.0, Mozilla Foundation.
- **JSZip** (src/epub/vendor/) — MIT License.

## Notes
- `src/data/ecdict-full.json` + `ecdict-full-2.json` are split halves of
  the original single file (split only to fit GitHub push size limits; the
  loader merges them at runtime).
- `src/data/examples-personal.json` ships empty in this repository. In the
  maintainer's build it accumulates example sentences from personal reading;
  that personal data is intentionally not published.
