"""Text normalization helpers for product pages: Turkish-aware folding, brand keys, sizes, GTINs, INCI tokens and
product kind detection.

Several functions contain Turkish words (unit names, category names, keywords). They are deliberate language data:
the catalog checks run against Turkish storefronts, so the patterns must recognize Turkish product text.
"""
from __future__ import annotations

import re
import unicodedata
from typing import Iterable

_WS = re.compile(r"\s+")

# Turkish letters are mapped one-to-one so that offsets in folded text match the original text.
_FOLD_MAP = str.maketrans({
    "İ": "i", "I": "i", "ı": "i", "Ş": "s", "ş": "s", "Ğ": "g", "ğ": "g", "Ç": "c", "ç": "c",
    "Ö": "o", "ö": "o", "Ü": "u", "ü": "u", "Â": "a", "â": "a", "Î": "i", "î": "i", "Û": "u", "û": "u",
})


def clean_ws(text: str | None) -> str:
    return _WS.sub(" ", (text or "").replace("​", " ").replace("\xa0", " ")).strip()


def tr_lower(text: str) -> str:
    """Turkish lower case: ``I`` → ``ı`` and ``İ`` → ``i`` (``str.lower`` would turn ``İ`` into ``i̇``)."""
    return text.replace("I", "ı").replace("İ", "i").lower()


def fold(text: str | None) -> str:
    """Lower-case ASCII-ish fold used for matching (``Gıda Takviyesi`` → ``gida takviyesi``).

    Turkish letters map one-to-one (same length), other accents are stripped per character, so the folded string has
    the same length as the input and match offsets can be mapped back to the original text.
    """
    out = []
    for ch in (text or "").translate(_FOLD_MAP):
        low = ch.lower()
        if len(low) != 1:
            low = ch
        decomposed = unicodedata.normalize("NFD", low)
        base = decomposed[0] if decomposed and unicodedata.category(decomposed[0])[0] == "L" else low
        out.append(base if len(base) == 1 else low)
    return "".join(out)


def slugify(text: str | None) -> str:
    """ASCII slug: lower-case words joined by ``-`` (apostrophes dropped: ``L'Oréal`` → ``loreal``)."""
    folded = fold(text).replace("'", "").replace("’", "").replace("`", "")
    folded = unicodedata.normalize("NFKD", folded).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9]+", "-", folded).strip("-")


def brand_key(name: str | None) -> str | None:
    """Spelling-independent brand key: ``LumVera``/``Lumvera`` → ``lumvera``, ``Velnia-Derm`` → ``velnia-derm``."""
    key = slugify(name)
    return key or None


def text_key(name: str | None) -> str:
    """Comparable form of a product name (folded, punctuation removed, single spaces)."""
    return " ".join(re.findall(r"[a-z0-9]+", fold(name)))


# ------------------------------------------------------------------------------------------------- sizes

# Unit spellings seen on Turkish storefronts (deliberate Turkish language data) → canonical unit and multiplier.
_UNITS: dict[str, tuple[str, float]] = {
    "ml": ("ml", 1), "mlt": ("ml", 1), "cl": ("ml", 10), "lt": ("ml", 1000), "l": ("ml", 1000), "litre": ("ml", 1000),
    "liter": ("ml", 1000), "g": ("g", 1), "gr": ("g", 1), "gram": ("g", 1), "kg": ("g", 1000),
    "adet": ("adet", 1), "ad": ("adet", 1), "pcs": ("adet", 1), "saşe": ("adet", 1), "sase": ("adet", 1),
    "şase": ("adet", 1), "sachet": ("adet", 1), "ampul": ("adet", 1), "ampül": ("adet", 1), "pastil": ("adet", 1),
    "tablet": ("tablet", 1), "tb": ("tablet", 1), "tbl": ("tablet", 1), "tabs": ("tablet", 1), "tableti": ("tablet", 1),
    "efervesan": ("tablet", 1), "kapsül": ("kapsul", 1), "kapsul": ("kapsul", 1), "kapsülü": ("kapsul", 1),
    "kapsulu": ("kapsul", 1), "kaps": ("kapsul", 1), "caps": ("kapsul", 1), "capsule": ("kapsul", 1),
    "capsules": ("kapsul", 1), "softgel": ("kapsul", 1), "softjel": ("kapsul", 1), "tabletten": ("tablet", 1),
}
# Words that may sit between the number and a count unit: "60 yumuşak kapsül", "30 çiğneme tablet".
_UNIT_FILLERS = r"(?:(?:yumu[sş]ak|bitkisel|[cç]i[gğ]neme|efervesan|vegan|kutu|soft|film|kaplı|kapli|jel)\s+){0,3}"
_NUM = r"(\d+(?:[.,]\d+)?)"
_UNIT_ALT = "|".join(sorted((re.escape(u) for u in _UNITS), key=len, reverse=True))
# "2x50 ml" reads as 50 ml (the per-item size), hence "x" is allowed right before the number.
_SIZE_RE = re.compile(rf"(?<![\d.,a-wyzçğıöşü]){_NUM}\s*{_UNIT_FILLERS}({_UNIT_ALT})(?![\wçğıöşü])", re.I)

SIZE_GROUPS = {"ml": "volume", "g": "mass", "adet": "count", "tablet": "count", "kapsul": "count"}


def _to_float(num: str) -> float:
    return float(num.replace(",", "."))


def extract_sizes(text: str | None) -> list[tuple[float, str]]:
    """Every ``(value, unit)`` size mention in ``text``; units are ``ml | g | adet | tablet | kapsul``."""
    if not text:
        return []
    low = tr_lower(text)
    out: list[tuple[float, str]] = []
    for m in _SIZE_RE.finditer(low):
        unit, mult = _UNITS[m.group(2).lower()]
        try:
            value = _to_float(m.group(1)) * mult
        except ValueError:
            continue
        if value <= 0:
            continue
        out.append((round(value, 3), unit))
    return out


def parse_size(text: str | None) -> tuple[float, str] | None:
    """The size declared in a short text (``"473 ml"``, ``"50ML"``, ``"30 Kapsül"``, ``"1 Litre"`` → ``(1000, "ml")``).

    When several sizes are mentioned (``"Nutrava Omega 3 1200 mg 60 kapsül"``), the last one wins: product names put
    the pack size at the end, while strengths such as ``mg`` are not sizes at all.
    """
    sizes = extract_sizes(text)
    return sizes[-1] if sizes else None


def size_from_slug(url: str | None) -> tuple[float, str] | None:
    """Size encoded in a product URL slug (``/...-473-ml``, ``/...-60ml-refill``, ``/...-1-5-ml`` is ambiguous → 5 ml)."""
    if not url:
        return None
    path = re.sub(r"[?#].*$", "", url).rstrip("/").rsplit("/", 1)[-1]
    return parse_size(path.replace("-", " ").replace("_", " "))


def same_size(a: tuple[float, str] | None, b: tuple[float, str] | None) -> bool | None:
    """True/False when both sizes are comparable (same dimension); None when either is unknown or they measure
    different things (``50 ml`` vs ``50 g`` is not treated as a contradiction)."""
    if not a or not b:
        return None
    ga, gb = SIZE_GROUPS.get(a[1]), SIZE_GROUPS.get(b[1])
    if ga != gb:
        return None
    return abs(a[0] - b[0]) < 0.01 * max(a[0], b[0], 1)


def format_size(size: tuple[float, str] | None) -> str | None:
    if not size:
        return None
    value = int(size[0]) if float(size[0]).is_integer() else size[0]
    return f"{value} {size[1]}"


# ------------------------------------------------------------------------------------------------- GTIN

def normalize_gtin(value: object) -> str | None:
    if value is None:
        return None
    digits = re.sub(r"[\s-]", "", str(value))
    return digits if digits.isdigit() else None


def looks_like_gtin(value: object) -> bool:
    code = normalize_gtin(value)
    return bool(code) and len(code) in (8, 12, 13, 14)


def gtin_valid(value: object) -> bool:
    """GTIN-8/12/13/14 mod-10 check digit validation."""
    code = normalize_gtin(value)
    if not code or len(code) not in (8, 12, 13, 14):
        return False
    body, check = code[:-1], int(code[-1])
    total = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(reversed(body)))
    return (10 - total % 10) % 10 == check


def gtin_equal(a: object, b: object) -> bool:
    ca, cb = normalize_gtin(a), normalize_gtin(b)
    return bool(ca and cb) and ca.zfill(14) == cb.zfill(14)


# ------------------------------------------------------------------------------------------------- INCI

_INCI_SEPARATORS = re.compile(r"\s*(?:•|·|●|;|\|)\s*")
_AND_JOINER = re.compile(r"\(\s*and\s*\)|\s+&\s+", re.I)
_MAY_CONTAIN = re.compile(r"\[?\s*(?:\+/-|\+/−|may contain|peut contenir|i[cç]erebilir)\s*:?", re.I)
_TURKISH_ONLY = re.compile(r"[ğışĞİŞ]")
# Turkish words that open a note after the ingredient list (deliberate Turkish language data).
_PROSE_START = re.compile(r"^(?:bilgilendirme|not|uyar[ıi]|[öo]nemli|a[çc][ıi]klama|men[şs]ei|[üu]retici)\b", re.I)


def inci_separators(raw: str) -> list[str]:
    """Separator kinds used between ingredients (``,``, ``.``, ``•``, ``;``, newline)."""
    kinds: list[str] = []
    if re.search(r"(?<!\d),|,(?!\d)", raw):
        kinds.append(",")
    if re.search(r"[A-Za-z)]\.\s+[A-Za-z(]", raw):
        kinds.append(".")
    for sep in ("•", "·", "●", ";", "|"):
        if sep in raw:
            kinds.append(sep)
    if "\n" in raw.strip():
        kinds.append("\\n")
    return kinds


def _split_top_level(text: str) -> list[str]:
    """Split on commas and sentence periods that are outside parentheses and not between digits (``1,2-HEXANEDIOL``)."""
    parts: list[str] = []
    depth = 0
    cur: list[str] = []
    n = len(text)
    for i, ch in enumerate(text):
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        if depth == 0 and ch in ",.\n":
            prev = text[i - 1] if i > 0 else ""
            nxt = text[i + 1] if i + 1 < n else ""
            if prev.isdigit() and nxt.isdigit():
                cur.append(ch)
                continue
            if ch == "." and nxt and not nxt.isspace():
                cur.append(ch)  # "0.5%" or an abbreviation inside a name; a separator period is followed by a space
                continue
            parts.append("".join(cur))
            cur = []
            continue
        cur.append(ch)
    parts.append("".join(cur))
    return parts


def normalize_inci_token(token: str) -> str:
    t = clean_ws(token).strip(" .*:-–")
    t = re.sub(r"\s*/\s*", "/", t)
    t = re.sub(r"\(\s+", "(", t)
    t = re.sub(r"\s+\)", ")", t)
    return t.upper()


def split_inci(raw: str | None) -> list[str]:
    """Tokenize an ingredient list into normalized (upper-case, single-spaced) INCI names.

    Handles comma / bullet / semicolon / period separators, ``(and)`` joiners, ``[+/- ...]`` may-contain blocks,
    keeps parentheses (``PARFUM (FRAGRANCE)``, ``CI 77491 (IRON OXIDES)``) and commas between digits
    (``1,2-HEXANEDIOL``) intact, and stops at trailing prose (Turkish sentences after the list).
    """
    if not raw:
        return []
    text = raw.replace("\r", "\n")
    text = re.sub(r"^\s*(?:ingredients|ingr[ée]dients|i̇?[çc]indekiler|[üu]r[üu]n bile[şs]imi|bile[şs]enler)\s*:\s*",
                  "", text, flags=re.I)
    text = _AND_JOINER.sub(",", text)
    text = _MAY_CONTAIN.sub(",", text)
    text = _INCI_SEPARATORS.sub(",", text)
    tokens: list[str] = []
    for part in _split_top_level(text):
        part = part.strip().strip("[]").strip()
        if not part:
            continue
        if _TURKISH_ONLY.search(part) or _PROSE_START.match(part) or (len(part.split()) > 12 and re.search(r"[a-z]", part)):
            if tokens:
                break  # prose after the list ("Bilgilendirme; ...")
            continue
        token = normalize_inci_token(part)
        if token and re.search(r"[A-Z0-9]", token):
            tokens.append(token)
    return tokens


# ------------------------------------------------------------------------------------------------- product kind

# Deliberate Turkish language data: storefront category names and product words that identify the product kind.
_SUPPLEMENT_STRONG = ("gida takviyesi", "takviye edici gida", "takviye edici gidalar", "food supplement",
                      "dietary supplement", "besin takviyesi")
_SUPPLEMENT_CATEGORY = ("vitamin ve saglik", "vitamin", "mineral", "probiyotik", "prebiyotik", "bitkisel urun",
                        "takviye", "kolajen", "collagen", "omega", "balik yagi", "spor besin", "multivitamin",
                        "sporcu gida")
_SUPPLEMENT_FORMS = ("kapsul", "tablet", "softjel", "softgel", "sase", "efervesan", "cigneme tablet", "damla",
                     "probiyotik", "kolajen", "omega 3", "omega-3", "multivitamin", "toz icecek")
_MEDICAL_DEVICE = ("tibbi cihaz", "medical device", "medikal cihaz")
_COSMETIC_CATEGORY = ("cilt bakimi", "yuz bakimi", "vucut bakimi", "sac bakimi", "makyaj", "gunes", "bebek bakimi",
                      "agiz ve dis", "parfum", "dermokozmetik", "kozmetik", "kisisel bakim", "el ve ayak",
                      "anne bebek", "deodorant", "temizleme", "nemlendirici", "tiras")
_COSMETIC_WORDS = ("krem", "serum", "sampuan", "temizleyici", "losyon", "jel", "tonik", "maske", "balsam",
                   "gunes", "spf", "deodorant", "sabun", "yag", "kopuk", "fluid", "bakim", "ruj", "rimel",
                   "fondoten", "micellar", "misel", "dus jeli", "sut")
_INCI_MARKERS = re.compile(r"\b(AQUA|WATER|GLYCERIN|PARFUM|DIMETHICONE|PHENOXYETHANOL|TOCOPHEROL)\b")


def _has_any(haystack: str, needles: Iterable[str]) -> bool:
    return any(re.search(rf"(?<![a-z]){re.escape(n)}", haystack) for n in needles)


def detect_kind(*, name: str | None = None, breadcrumb: Iterable[str] = (), category: Iterable[str] = (),
                labels: Iterable[str] = (), text: str | None = None, ingredients: str | None = None) -> str:
    """``cosmetic | supplement | medical_device | other`` from breadcrumb / JSON-LD category / name keywords.

    Category signals beat name keywords, so ``"Velnia Pure Vitamin C"`` under ``Cilt Bakımı`` stays a
    cosmetic while ``"Nutrava B Vitamin Complex 60 Tablet"`` under ``Vitamin ve Sağlık`` is a supplement.
    """
    cats = fold(" > ".join([*breadcrumb, *category]))
    nm = fold(name)
    lbl = fold(" | ".join(labels))
    body = fold(text)[:20000]
    everything = " ".join((cats, nm, lbl, body))
    if _has_any(" ".join((cats, nm, lbl)), _MEDICAL_DEVICE) or _has_any(body, ("tibbi cihazdir", "medical device")):
        return "medical_device"
    sup = cos = 0
    if _has_any(everything, _SUPPLEMENT_STRONG):
        sup += 4
    if _has_any(cats, _SUPPLEMENT_CATEGORY):
        sup += 2
    if _has_any(nm, _SUPPLEMENT_FORMS):
        sup += 2
    if _has_any(cats, _COSMETIC_CATEGORY):
        cos += 3
    if _has_any(nm, _COSMETIC_WORDS):
        cos += 1
    if ingredients and len(_INCI_MARKERS.findall(ingredients.upper())) >= 2:
        cos += 2
    if sup >= 2 and sup > cos:
        return "supplement"
    if cos >= 1:
        return "cosmetic"
    return "other"
