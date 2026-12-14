"""Claim lexicon matching (``geo_crawler/data/claims_tr.json``) over the sentences of a product page.

Patterns run on ASCII-folded lower-case sentences (see ``normalize.fold``), which makes them tolerant of Turkish
letters and case; suffixes are covered with ``\\w*`` in the patterns. Evidence is always the original sentence.
"""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from functools import lru_cache
from importlib import resources
from typing import Any

from .normalize import clean_ws, fold

_SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+(?=[^\s])|\n+|\s*•\s*")


@dataclass(frozen=True)
class Rule:
    patterns: tuple[re.Pattern[str], ...]
    exceptions: tuple[re.Pattern[str], ...]


@dataclass(frozen=True)
class Statement:
    id: str
    patterns: tuple[re.Pattern[str], ...]
    stems: tuple[str, ...]


@dataclass(frozen=True)
class Lexicon:
    version: str
    verified: bool
    cosmetic: dict[str, Rule]
    supplement: dict[str, Rule]
    statements: tuple[Statement, ...]
    dosage: tuple[re.Pattern[str], ...]
    actives: dict[str, tuple[re.Pattern[str], ...]]
    warning_cues: tuple[re.Pattern[str], ...]


def _compile(patterns: list[str]) -> tuple[re.Pattern[str], ...]:
    return tuple(re.compile(p) for p in patterns)


def _rule(data: dict[str, Any]) -> Rule:
    return Rule(_compile(data.get("patterns", [])), _compile(data.get("exceptions", [])))


def lexicon_from_dict(data: dict[str, Any]) -> Lexicon:
    sup = data.get("supplement", {})
    warn = data.get("warning_actives", {})
    return Lexicon(
        version=str(data.get("version", "")),
        verified=bool(data.get("verified", False)),
        cosmetic={k: _rule(v) for k, v in data.get("cosmetic", {}).items()},
        supplement={k: _rule(v) for k, v in sup.items() if isinstance(v, dict) and "patterns" in v},
        statements=tuple(Statement(s["id"], _compile(s.get("patterns", [])), tuple(s.get("stems", [])))
                         for s in sup.get("mandatory_statements", [])),
        dosage=_compile(sup.get("dosage_patterns", [])),
        actives={k: _compile(v) for k, v in warn.get("actives", {}).items()},
        warning_cues=_compile(warn.get("cues", [])),
    )


@lru_cache(maxsize=1)
def load_lexicon() -> Lexicon:
    raw = resources.files("geo_crawler").joinpath("data/claims_tr.json").read_text(encoding="utf-8")
    return lexicon_from_dict(json.loads(raw))


def split_sentences(text: str | None) -> list[str]:
    """Sentences / list items of ``text`` (original spelling kept, whitespace collapsed, duplicates removed)."""
    out: list[str] = []
    seen: set[str] = set()
    for part in _SENTENCE_SPLIT.split(text or ""):
        s = clean_ws(part)
        if len(s) < 3 or s in seen:
            continue
        seen.add(s)
        out.append(s)
    return out


@dataclass
class ClaimHit:
    sentence: str
    match: str


def find_claims(rule: Rule, sentences: list[str], limit: int = 10) -> list[ClaimHit]:
    hits: list[ClaimHit] = []
    for sentence in sentences:
        folded = fold(sentence)
        if any(e.search(folded) for e in rule.exceptions):
            continue
        for pattern in rule.patterns:
            m = pattern.search(folded)
            if m:
                hits.append(ClaimHit(sentence=sentence[:500], match=sentence[m.start():m.end()]))
                break
        if len(hits) >= limit:
            break
    return hits


def statement_present(statement: Statement, sentences: list[str]) -> bool:
    """Exact pattern match, or a fuzzy match: one sentence contains at least 75% of the statement's word stems."""
    need = math.ceil(0.75 * len(statement.stems)) if statement.stems else 0
    for sentence in sentences:
        folded = fold(sentence)
        if any(p.search(folded) for p in statement.patterns):
            return True
        if need:
            words = re.findall(r"[a-z0-9]+", folded)
            found = sum(1 for stem in statement.stems if any(w.startswith(stem) or stem.startswith(w) and len(w) >= 5
                                                             for w in words))
            if found >= need:
                return True
    return False


def has_dosage(lexicon: Lexicon, sentences: list[str]) -> bool:
    return any(p.search(fold(s)) for s in sentences for p in lexicon.dosage)


def find_actives(lexicon: Lexicon, text: str) -> list[str]:
    folded = fold(text)
    return [name for name, patterns in lexicon.actives.items() if any(p.search(folded) for p in patterns)]


def warning_sentences(lexicon: Lexicon, sentences: list[str]) -> list[str]:
    return [s for s in sentences if any(c.search(fold(s)) for c in lexicon.warning_cues)]
