"""INCI vocabulary (EU CosIng names via the Open Beauty Facts taxonomy) and the spelling / format checks built on it.

The vocabulary ships as ``geo_crawler/data/inci_vocab.txt.gz`` (see ``data/SOURCE.md``; rebuild with
``tools/build_inci_vocab.py``). A token is reported as misspelled only when it is unknown **and** a known name is
within a small edit distance, so trade names (``TRIBIOMA``) and translations (``HUILE MINERALE``) without a close
neighbour are left alone.
"""
from __future__ import annotations

import gzip
import re
from dataclasses import dataclass, field
from functools import lru_cache
from importlib import resources

from .normalize import inci_separators

# Common label spellings missing from the CosIng export (US names, trade complexes printed on EU labels).
_EXTRA_NAMES = (
    "MINERAL OIL", "HUILE MINERALE", "PARFUM/FRAGRANCE", "FRAGRANCE/PARFUM", "AROMA", "FLAVOR", "TRIBIOMA",
    "CETEARYL ISONONANOATE", "ACETYL DIPEPTIDE-1 CETYL ESTER", "AQUA/WATER/EAU", "EAU", "LIMONENE", "LINALOOL",
    "CERAMIDE", "HEPES",
)
_ALWAYS_VALID = re.compile(r"^(?:CI ?\d{5}|E\d{3}[A-Z]?|\d+(?:[.,]\d+)?\s*%?|NANO|\(NANO\))$")
_WORD = re.compile(r"[A-Z0-9-]+")


def _compact(name: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", name.upper())


def _display(name: str) -> str:
    return re.sub(r"\s*/\s*", "/", name)


@dataclass
class InciVocabulary:
    names: set[str] = field(default_factory=set)              # normalized names ("AQUA/WATER")
    compact: dict[str, str] = field(default_factory=dict)     # compact key → display name
    by_length: dict[int, list[str]] = field(default_factory=dict)
    words: set[str] = field(default_factory=set)
    words_by_length: dict[int, list[str]] = field(default_factory=dict)

    def add(self, name: str) -> None:
        norm = _display(re.sub(r"\s+", " ", name.strip().upper()))
        if not norm:
            return
        self.names.add(norm)
        key = _compact(norm)
        if key and key not in self.compact:
            self.compact[key] = norm
            self.by_length.setdefault(len(key), []).append(key)
        for word in re.findall(r"[A-Z0-9-]+", norm):
            if word not in self.words:
                self.words.add(word)
                self.words_by_length.setdefault(len(word), []).append(word)

    def known(self, token: str) -> bool:
        norm = _display(token.upper())
        return norm in self.names or _compact(norm) in self.compact or bool(_ALWAYS_VALID.match(norm))


@lru_cache(maxsize=1)
def load_vocabulary() -> InciVocabulary:
    vocab = InciVocabulary()
    data = resources.files("geo_crawler").joinpath("data/inci_vocab.txt.gz").read_bytes()
    for line in gzip.decompress(data).decode("utf-8").splitlines():
        names = [n for n in line.split("|") if n.strip()]
        if not names:
            continue
        for n in names:
            vocab.add(n)
    for n in _EXTRA_NAMES:
        vocab.add(n)
    return vocab


def bounded_levenshtein(a: str, b: str, limit: int) -> int:
    """Edit distance, or ``limit + 1`` as soon as it is known to exceed ``limit`` (banded DP)."""
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    if a == b:
        return 0
    prev = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        lo, hi = max(1, i - limit), min(len(b), i + limit)
        cur = [limit + 1] * (len(b) + 1)
        cur[0] = i if i <= limit else limit + 1
        best = cur[0]
        ca = a[i - 1]
        for j in range(lo, hi + 1):
            v = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != b[j - 1]))
            cur[j] = v
            if v < best:
                best = v
        if best > limit:
            return limit + 1
        prev = cur
    return prev[len(b)] if prev[len(b)] <= limit else limit + 1


def _limit_for(length: int, *, word: bool = False) -> int:
    """Edit budget by length: short strings allow one typo; OCR-damaged long words (``WOROXYSULTAINE``) three."""
    if length < 4:
        return 0
    if length <= 6:
        return 1
    if word and length >= 12:
        return 3
    return 2


def _nearest(key: str, buckets: dict[int, list[str]], limit: int) -> tuple[str, int] | None:
    best: tuple[str, int] | None = None
    for length in range(len(key) - limit, len(key) + limit + 1):
        for cand in buckets.get(length, ()):
            d = bounded_levenshtein(key, cand, limit)
            if d <= limit and (best is None or d < best[1] or (d == best[1] and cand < best[0])):
                best = (cand, d)
                if d == 1 and limit == 1:
                    return best
    return best


def unknown_words(token: str) -> list[str]:
    vocab = load_vocabulary()
    return [w for w in _WORD.findall(token.upper())
            if w not in vocab.words and not re.fullmatch(r"[\d-]+", w) and not _ALWAYS_VALID.match(w)]


@lru_cache(maxsize=20000)
def suggest(token: str) -> str | None:
    """Closest known INCI name for an unknown token, or None when nothing is close enough to be a typo.

    Tokens made only of known words are treated as valid names missing from the vocabulary (``MANGANESE GLUCONATE``
    must not become ``MANGANESE GLYCINATE``), so at least one word has to be unknown.
    """
    vocab = load_vocabulary()
    norm = _display(token.upper())
    key = _compact(norm)
    bad = set(unknown_words(norm))
    if len(key) < 4 or not bad:
        return None
    hit = _nearest(key, vocab.by_length, _limit_for(len(key)))
    if hit:
        return vocab.compact[hit[0]]
    # word level: fix the misspelled words of a multi-word name and keep the result only if it is a known name
    pieces = re.findall(r"[A-Z0-9-]+|[^A-Z0-9-]+", norm)
    changed = False
    out: list[str] = []
    for w in pieces:
        if w in bad and len(w) >= 4:
            near = _nearest(w, vocab.words_by_length, _limit_for(len(w), word=True))
            if near:
                out.append(near[0])
                changed = True
                continue
        out.append(w)
    if changed:
        candidate = "".join(out)
        if vocab.known(candidate):
            return vocab.compact.get(_compact(candidate), _display(candidate))
    return None


def _split_missing_separator(token: str, vocab: InciVocabulary) -> list[str] | None:
    """``CHOLESTEROL PHENOXYETHANOL`` → ``[CHOLESTEROL, PHENOXYETHANOL]`` when both halves are known names."""
    words = token.split()
    for i in range(1, len(words)):
        left, right = " ".join(words[:i]), " ".join(words[i:])
        if _compact(left) in vocab.compact and _compact(right) in vocab.compact:
            return [left, right]
    return None


@dataclass
class InciCheck:
    misspelled: list[dict[str, str]] = field(default_factory=list)   # {"token", "suggestion"}
    unknown: list[str] = field(default_factory=list)                 # unknown, no close match (not reported)
    missing_separator: list[dict[str, object]] = field(default_factory=list)
    unseparated: list[str] = field(default_factory=list)             # long runs with no separators at all
    duplicates: list[str] = field(default_factory=list)
    empty_items: int = 0
    separators: list[str] = field(default_factory=list)
    mixed_case: bool = False


def _parts(token: str) -> list[str]:
    """Alternative names of one ingredient: ``AQUA/WATER``, ``PARFUM (FRAGRANCE)``."""
    base = re.sub(r"\(([^)]*)\)", r"/\1", token)
    return [p.strip() for p in base.split("/") if p.strip()]


def check_inci(tokens: list[str], raw: str | None = None) -> InciCheck:
    vocab = load_vocabulary()
    result = InciCheck()
    seen: dict[str, int] = {}
    for token in tokens:
        if len(token.split()) > 8 or len(token) > 90:
            result.unseparated.append(token[:120])
            continue
        key = _compact(token)
        seen[key] = seen.get(key, 0) + 1
        if seen[key] == 2:
            result.duplicates.append(token)
        if vocab.known(token):
            continue
        parts = _parts(token)
        if len(parts) > 1 and all(vocab.known(p) for p in parts):
            continue
        # names that contain slashes themselves ("CETYL PEG/PPG-10/1 DIMETHICONE") are checked as one name
        candidates = parts if len(parts) > 1 and unknown_words(token) else [token]
        for part in candidates:
            part = re.sub(r"\s*\d+(?:[.,]\d+)?\s*%$", "", part).strip()
            if not part or vocab.known(part):
                continue
            if not unknown_words(part):
                split = _split_missing_separator(part, vocab)
                if split:
                    result.missing_separator.append({"token": part, "parts": split})
                else:
                    result.unknown.append(part)  # plausible valid name missing from the vocabulary
                continue
            hint = suggest(part)
            if hint and _compact(hint) != _compact(part):
                result.misspelled.append({"token": part, "suggestion": hint})
            else:
                result.unknown.append(part)
    if raw:
        result.separators = [s for s in inci_separators(raw) if s != "\\n"]
        result.empty_items = len(re.findall(r",\s*(?=[,.]|\s*$)", raw.strip()))
        letters = [t for t in re.findall(r"[A-Za-z][A-Za-z-]{3,}", raw)]
        upper = sum(1 for t in letters if t.isupper())
        mixed = sum(1 for t in letters if not t.isupper() and not t.islower())
        result.mixed_case = bool(letters) and upper >= 0.2 * len(letters) and mixed >= 0.2 * len(letters)
    return result
