# Data files

## inci_vocab.txt.gz

English INCI ingredient names (22,553 entries) used by `product.inci_spelling` / `product.inci_format`.

- Source: Open Food Facts `openfoodfacts-server`, `taxonomies/beauty/ingredients-cosing-obf.txt`
  (repository commit of 2026-08-25), downloaded 2026-11-26. Only English names were kept; misspelled synonyms removed.
  Rebuild with `tools/build_inci_vocab.py`.
- The ingredient names originate from the EU CosIng database (© European Union; reuse authorised under Commission
  Decision 2011/833/EU).
- Open Food Facts data is licensed under the Open Database License (ODbL 1.0): attribution and share-alike apply to
  this derived word list. Attribution: "Contains information from Open Beauty Facts / Open Food Facts, made available
  under the ODbL."

## claims_tr.json

Turkish claim lexicon (cosmetics and food supplements) written for EchoRank. `"verified": false`: the patterns and the
mandatory supplement statements have not yet been checked against the full regulation texts (TİTCK cosmetic claims
guideline KÜD-KLVZ-11, Türk Gıda Kodeksi Takviye Edici Gıdalar Tebliği), so every finding from it is marked
`review: true`.
