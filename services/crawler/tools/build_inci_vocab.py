"""Build ``geo_crawler/data/inci_vocab.txt.gz`` from the Open Beauty Facts ingredients taxonomy.

Usage (offline, run by a maintainer when refreshing the vocabulary)::

    curl -sSL -o /tmp/ingredients-cosing-obf.txt \
      https://raw.githubusercontent.com/openfoodfacts/openfoodfacts-server/main/taxonomies/beauty/ingredients-cosing-obf.txt
    .venv/bin/python tools/build_inci_vocab.py /tmp/ingredients-cosing-obf.txt src/geo_crawler/data/inci_vocab.txt.gz

Output: gzip text, one ingredient per line, ``|``-separated: the canonical INCI name first, then its English synonyms
(e.g. ``AQUA|WATER|AQUA / WATER``). Only English (``en:``) names are kept; descriptions, CAS numbers and translations
are dropped. Misspelled synonyms that the taxonomy keeps for matching dirty labels (``Parrafinum ...``) are removed so
they cannot hide the very spelling errors the ``product.inci_spelling`` rule looks for.
"""
from __future__ import annotations

import gzip
import re
import sys

_WS = re.compile(r"\s+")


def _norm(name: str) -> str:
    name = _WS.sub(" ", name.strip().upper())
    return re.sub(r"\s*/\s*", " / ", name)


def _compact(name: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", name.upper())


def _close(a: str, b: str, limit: int = 2) -> bool:
    if abs(len(a) - len(b)) > limit:
        return False
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1] <= limit


def _split_synonyms(line: str) -> list[str]:
    full = line.strip()
    parts = [p.strip() for p in full.split(", ")]
    if len(parts) > 1 and all(len(p) >= 3 and not p.startswith("(") for p in parts):
        return parts
    return [full]


def build(src: str) -> list[list[str]]:
    groups: list[list[str]] = []
    block: list[str] = []

    def flush() -> None:
        names: list[str] = []
        for line in block:
            if line.startswith("en:") and not line.startswith("en: <"):
                names.extend(_split_synonyms(line[3:]))
        out: list[str] = []
        for raw in names:
            n = _norm(raw)
            if not n or n in out:
                continue
            if out and any(_compact(n) != _compact(o) and _close(_compact(n), _compact(o)) for o in out):
                continue  # misspelled variant kept by the taxonomy for matching dirty labels
            out.append(n)
        if out:
            groups.append(out)

    with open(src, encoding="utf-8") as fh:
        for line in fh:
            line = line.rstrip("\n")
            if line.startswith("#"):
                continue
            if not line.strip():
                if block:
                    flush()
                block = []
                continue
            block.append(line)
    if block:
        flush()
    return groups


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    groups = build(argv[0])
    groups.sort(key=lambda g: g[0])
    with gzip.open(argv[1], "wt", encoding="utf-8", compresslevel=9) as out:
        for g in groups:
            out.write("|".join(g) + "\n")
    print(f"{len(groups)} ingredients, {sum(len(g) for g in groups)} names -> {argv[1]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
