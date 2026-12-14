"""Per-product rules for the Catalog Guard (PLAN §4.1–4.4): everything that can be decided from one product page.

Catalog-wide rules (duplicate titles, templated meta descriptions, brand spelling drift, duplicate content, long
out-of-stock) need the whole catalog and are evaluated by the web app; this module exposes the inputs they need
(``fields.meta``, raw ``brand`` spelling) through the product record.

    findings, score = evaluate(page, lang="tr")

Every finding is ``{ruleId, severity, category, title, description, fix, evidence[], review, data{}}``. ``review``
marks findings that need a human decision (lexicon-based compliance findings stay in review until the lexicon is
verified against the regulation text).
"""
from __future__ import annotations

import difflib
import re
from typing import Any, Callable
from urllib.parse import urlsplit, urlunsplit

from ..i18n import Translator, get_translator
from ..products.claims import (
    Lexicon, find_actives, find_claims, has_dosage, load_lexicon, statement_present, warning_sentences,
)
from ..products.inci import check_inci
from ..products.model import ProductPage
from ..products.normalize import (
    brand_key, format_size, gtin_equal, gtin_valid, looks_like_gtin, normalize_gtin, parse_size, same_size,
    size_from_slug, slugify, text_key,
)

RULES_VERSION = "2026.11.1"

SEVERITY_PENALTY = {"critical": 25, "major": 10, "minor": 3}
TITLE_MIN, TITLE_MAX = 20, 70
THIN_CONTENT_WORDS = 80
OG_IMAGE_MIN_WIDTH = 1200
FAQ_REVIEW_THRESHOLD = 20
H1_SIMILARITY_MIN = 0.8
DESCRIPTION_BLOAT_CHARS = 1500
MAX_EVIDENCE = 8

# rule id → (default severity, category, needs human review)
RULES: dict[str, tuple[str, str, bool]] = {
    # 4.1 technical SEO
    "product.http_status": ("critical", "product", False),
    "product.noindex": ("critical", "product", False),
    "product.canonical": ("major", "product", False),
    "product.title_length": ("minor", "product", False),
    "product.h1_mismatch": ("minor", "product", False),
    "product.og_image_small": ("minor", "product", False),
    "product.image_alt": ("minor", "product", False),
    "product.thin_content": ("major", "product", False),
    # 4.2 schema.org and GEO
    "product.schema_missing": ("critical", "product", False),
    "product.schema_field": ("major", "product", False),
    "product.gtin_checksum": ("critical", "product", False),
    "product.gtin_sku_mismatch": ("major", "product", False),
    "product.price_mismatch": ("critical", "product", False),
    "product.availability_mismatch": ("major", "product", False),
    "product.size_not_structured": ("minor", "product", False),
    "product.ingredients_not_structured": ("minor", "product", False),
    "product.description_bloat": ("minor", "product", False),
    "product.answer_sections": ("major", "product", False),
    "product.faq_missing": ("minor", "product", False),
    # 4.3 content integrity
    "product.required_sections": ("major", "accuracy", False),
    "product.inci_spelling": ("major", "accuracy", False),
    "product.inci_format": ("minor", "accuracy", False),
    "product.size_consistency": ("critical", "accuracy", False),
    "product.brand_consistency": ("major", "accuracy", False),
    "product.warning_hint": ("major", "accuracy", True),
    # 4.4 compliance lexicon
    "compliance.medical_claim": ("critical", "compliance", True),
    "compliance.absolute_claim": ("major", "compliance", True),
    "compliance.free_from_claim": ("minor", "compliance", True),
    "compliance.drug_confusion": ("major", "compliance", True),
    "supplement.disease_claim": ("critical", "compliance", True),
    "supplement.drug_claim": ("critical", "compliance", True),
    "supplement.mandatory_statements": ("major", "compliance", True),
    "supplement.dosage_missing": ("major", "compliance", True),
    "supplement.health_claim_review": ("minor", "compliance", True),
    "supplement.absolute_claim": ("major", "compliance", True),
}

REQUIRED_SECTIONS = {
    "cosmetic": ("ingredients", "usage", "size"),
    "supplement": ("ingredients", "usage", "warnings", "size"),
}
ANSWER_SECTIONS = {
    "cosmetic": ("benefits", "skinType", "usage"),
    "supplement": ("summary", "usage"),
}
SCHEMA_FIELDS = ("gtin13", "brand", "offers.price", "availability", "image", "description")


class _Collector:
    def __init__(self, t: Translator):
        self.t = t
        self.items: list[dict[str, Any]] = []

    def add(self, rule_id: str, *, evidence: list[str] | None = None, data: dict[str, Any] | None = None,
            severity: str | None = None, variant: str | None = None, **params: Any) -> None:
        default_severity, category, review = RULES[rule_id]
        base = f"catalog.rules.{rule_id}"
        desc_key = f"{base}.description_{variant}" if variant else f"{base}.description"
        self.items.append({
            "ruleId": rule_id,
            "severity": severity or default_severity,
            "category": category,
            "title": self.t(f"{base}.title", **params),
            "description": self.t(desc_key, **params),
            "fix": self.t(f"{base}.fix", **params),
            "evidence": [str(e)[:500] for e in (evidence or [])][:MAX_EVIDENCE],
            "review": review,
            "data": data or {},
        })


def score_findings(findings: list[dict[str, Any]]) -> int:
    return max(0, 100 - sum(SEVERITY_PENALTY.get(f["severity"], 0) for f in findings))


def _norm_url(url: str | None) -> str:
    if not url:
        return ""
    parts = urlsplit(url.strip())
    path = parts.path.rstrip("/") or "/"
    return urlunsplit((parts.scheme.lower(), parts.netloc.lower(), path, parts.query, ""))


def _jsonld(page: ProductPage) -> dict[str, Any]:
    return page.fields.get("jsonld") or {}


# ------------------------------------------------------------------------------------------------ 4.1

def _http(page: ProductPage, out: _Collector) -> bool:
    """Returns False when the page could not be evaluated further."""
    status = page.status_code
    if page.error or status is None or status == 0:
        out.add("product.http_status", variant="error", evidence=[page.error or "no response"],
                data={"statusCode": status, "error": page.error}, status=page.error or "-")
        return False
    if status >= 400:
        out.add("product.http_status", evidence=[f"HTTP {status}"], data={"statusCode": status}, status=status)
        return False
    if page.final_url and _norm_url(page.final_url) != _norm_url(page.url):
        out.add("product.http_status", variant="redirect", severity="major", evidence=[f"{page.url} → {page.final_url}"],
                data={"statusCode": status, "finalUrl": page.final_url}, status=status, target=page.final_url)
    return True


def _indexing(page: ProductPage, out: _Collector) -> None:
    meta = page.fields["meta"]
    robots = (meta.get("robots") or "").lower()
    header = (page.headers.get("x-robots-tag") or "").lower()
    if "noindex" in robots or "noindex" in header:
        source = f"meta robots: {meta.get('robots')}" if "noindex" in robots else f"X-Robots-Tag: {header}"
        out.add("product.noindex", evidence=[source], data={"robots": meta.get("robots"), "xRobotsTag": header or None})
    canonical = meta.get("canonical")
    target = page.final_url or page.url
    if not canonical:
        out.add("product.canonical", variant="missing", evidence=[target], data={"canonical": None}, canonical="-")
    elif _norm_url(canonical) != _norm_url(target):
        out.add("product.canonical", evidence=[f"canonical: {canonical}", f"URL: {target}"],
                data={"canonical": canonical, "url": target}, canonical=canonical)


def _title_h1(page: ProductPage, out: _Collector) -> None:
    meta = page.fields["meta"]
    title = meta.get("title") or ""
    if not title or len(title) < TITLE_MIN or len(title) > TITLE_MAX:
        out.add("product.title_length", evidence=[title or "-"], data={"length": len(title)},
                length=len(title), min=TITLE_MIN, max=TITLE_MAX)
    h1, name = meta.get("h1"), page.name
    if name:
        ratio = difflib.SequenceMatcher(None, text_key(h1), text_key(name)).ratio() if h1 else 0.0
        if ratio < H1_SIMILARITY_MIN:
            out.add("product.h1_mismatch", evidence=[f"H1: {h1 or '-'}", f"name: {name}"],
                    data={"h1": h1, "name": name, "similarity": round(ratio, 2)})


def _images(page: ProductPage, out: _Collector) -> None:
    meta = page.fields["meta"]
    width, height = meta.get("ogImageWidth"), meta.get("ogImageHeight")
    if meta.get("ogImage") and width and width < OG_IMAGE_MIN_WIDTH:
        out.add("product.og_image_small", evidence=[f"{meta['ogImage']} ({width}×{height or '?'})"],
                data={"width": width, "height": height}, width=width, height=height or "?", min=OG_IMAGE_MIN_WIDTH)
    if page.images_missing_alt:
        count = len(page.images_missing_alt)
        out.add("product.image_alt", evidence=page.images_missing_alt, data={"missing": count,
                "total": page.gallery_images}, count=count, total=page.gallery_images)


def _content(page: ProductPage, out: _Collector) -> None:
    if page.word_count < THIN_CONTENT_WORDS:
        out.add("product.thin_content", evidence=[f"{page.word_count} words"], data={"words": page.word_count},
                words=page.word_count, min=THIN_CONTENT_WORDS)


# ------------------------------------------------------------------------------------------------ 4.2

def _schema(page: ProductPage, out: _Collector) -> None:
    jl = _jsonld(page)
    offers = jl.get("offers") or {}
    present = {
        "gtin13": bool(jl.get("gtin13") or jl.get("gtin")), "brand": bool(jl.get("brand")),
        "offers.price": offers.get("price") not in (None, ""), "availability": bool(offers.get("availability")),
        "image": bool(jl.get("imageCount")), "description": bool(jl.get("descriptionLength")),
    }
    missing = [k for k in SCHEMA_FIELDS if not present[k]]
    if missing:
        out.add("product.schema_field", evidence=missing, data={"missing": missing}, fields=", ".join(missing))

    gtin = page.gtin
    if gtin and not gtin_valid(gtin):
        out.add("product.gtin_checksum", evidence=[gtin], data={"gtin": gtin}, gtin=gtin)
    codes = {"gtin": gtin, "sku": page.sku}
    if page.product_id and looks_like_gtin(page.product_id):
        codes["productID"] = page.product_id
    gtin_like = {k: normalize_gtin(v) for k, v in codes.items() if v and looks_like_gtin(v)}
    if len(gtin_like) >= 2:
        values = list(gtin_like.values())
        if any(not gtin_equal(values[0], v) for v in values[1:]):
            out.add("product.gtin_sku_mismatch", evidence=[f"{k}: {v}" for k, v in gtin_like.items()],
                    data=dict(gtin_like))

    f = page.fields
    if f.get("price") is not None and f.get("visiblePrice") is not None and abs(f["price"] - f["visiblePrice"]) > 0.01:
        out.add("product.price_mismatch", evidence=[f"JSON-LD: {f['price']}", f"page: {f['visiblePrice']}"],
                data={"jsonld": f["price"], "visible": f["visiblePrice"], "currency": f.get("currency")},
                jsonld=f["price"], visible=f["visiblePrice"])
    availability = (f.get("availability") or "").lower()
    visible = f.get("inStockVisible")
    if availability and visible is not None:
        in_stock = availability in ("instock", "limitedavailability", "onlineonly", "presale", "preorder")
        if in_stock != visible:
            out.add("product.availability_mismatch",
                    evidence=[f"JSON-LD: {f.get('availability')}", f"add to cart visible: {visible}"],
                    data={"jsonld": f.get("availability"), "inStockVisible": visible},
                    jsonld=f.get("availability"))

    props = " ".join(jl.get("additionalProperty") or []).lower()
    if page.size_value is not None and not jl.get("size") and not jl.get("weight") and not re.search(
            r"size|volume|hacim|boyut|miktar|weight|net", props):
        size = format_size((page.size_value, page.size_unit or ""))
        out.add("product.size_not_structured", evidence=[size or "-"], data={"size": size}, size=size or "-")
    has_ingredients = bool(f.get("inciRaw") or f.get("composition"))
    if has_ingredients and not re.search(r"ingredient|i[çc]erik|bile[şs]|inci|composition", props):
        out.add("product.ingredients_not_structured", evidence=[(f.get("inciRaw") or f.get("composition") or "")[:200]])

    desc = jl.get("description") or ""
    reasons: list[str] = []
    if re.search(r"<[a-zA-Z][^>]*>", desc):
        reasons.append("html")
    if (jl.get("descriptionLength") or 0) > DESCRIPTION_BLOAT_CHARS:
        reasons.append("length")
    inci = f.get("inci") or []
    if len(inci) >= 5 and sum(1 for token in inci[:40] if token and token in desc.upper()) >= 5:
        reasons.append("inci")
    if reasons:
        out.add("product.description_bloat", evidence=[desc[:300]],
                data={"reasons": reasons, "length": jl.get("descriptionLength")}, reasons=", ".join(reasons),
                length=jl.get("descriptionLength") or 0)



def _geo(page: ProductPage, out: _Collector) -> None:
    f = page.fields
    sections = ANSWER_SECTIONS.get(page.kind)
    if sections:
        missing_sections = [s for s in sections if not _has_section(page, s)]
        if missing_sections:
            labels = [out.t(f"catalog.sections.{s}") for s in missing_sections]
            out.add("product.answer_sections", evidence=labels, data={"missing": missing_sections},
                    sections=", ".join(labels))
    reviews = f.get("reviewCount") or 0
    if reviews >= FAQ_REVIEW_THRESHOLD and not page.has_faq:
        out.add("product.faq_missing", evidence=[f"{reviews} reviews"], data={"reviewCount": reviews}, count=reviews)


def _has_section(page: ProductPage, key: str) -> bool:
    f = page.fields
    if key == "ingredients":
        return bool(f.get("inciRaw") or f.get("composition") or page.has_composition_table)
    if key == "usage":
        return bool(f.get("usage") or f.get("dosage") or f.get("frequency"))
    if key == "size":
        return bool(page.canon.get("size"))
    if key == "warnings":
        return bool(f.get("warnings"))
    return bool(f.get(key))


# ------------------------------------------------------------------------------------------------ 4.3

def _integrity(page: ProductPage, out: _Collector, lexicon: Lexicon) -> None:
    f = page.fields
    required = REQUIRED_SECTIONS.get(page.kind)
    if required:
        missing = [s for s in required if not _has_section(page, s)]
        if missing:
            labels = [out.t(f"catalog.sections.{s}") for s in missing]
            out.add("product.required_sections", evidence=labels, data={"missing": missing, "kind": page.kind},
                    sections=", ".join(labels))

    if page.kind != "supplement" and f.get("inci"):
        check = check_inci(f["inci"], f.get("inciRaw"))
        if check.misspelled:
            out.add("product.inci_spelling",
                    evidence=[f"{m['token']} → {m['suggestion']}" for m in check.misspelled],
                    data={"items": check.misspelled}, count=len(check.misspelled))
        problems: list[str] = []
        evidence: list[str] = []
        if len(check.separators) > 1:
            problems.append("mixed_separators")
            evidence.append("separators: " + " ".join(check.separators))
        if check.empty_items:
            problems.append("empty_items")
            evidence.append(f"empty items: {check.empty_items}")
        if check.missing_separator:
            problems.append("missing_separator")
            evidence.extend(f"{m['token']} → {' , '.join(m['parts'])}" for m in check.missing_separator)  # type: ignore[arg-type]
        if check.unseparated:
            problems.append("unseparated")
            evidence.extend(u[:80] + "…" for u in check.unseparated)
        if check.duplicates:
            problems.append("duplicates")
            evidence.extend(f"duplicate: {d}" for d in check.duplicates)
        if check.mixed_case:
            problems.append("mixed_case")
        if problems:
            out.add("product.inci_format", evidence=evidence or problems,
                    data={"problems": problems, "missingSeparator": check.missing_separator,
                          "duplicates": check.duplicates}, problems=", ".join(problems))

    sizes: dict[str, tuple[float, str] | None] = {
        "name": parse_size(page.name),
        "url": size_from_slug(page.final_url or page.url),
        "section": parse_size(page.canon.get("size")),
    }
    known = {k: v for k, v in sizes.items() if v}
    conflicts = [(a, b) for a in known for b in known if a < b and same_size(known[a], known[b]) is False]
    if conflicts:
        evidence = [f"{k}: {format_size(v)}" for k, v in known.items()]
        out.add("product.size_consistency", evidence=evidence,
                data={k: format_size(v) for k, v in sizes.items()}, sizes=", ".join(evidence))

    _brand(page, out)

    if page.kind == "cosmetic":
        text = "\n".join(x for x in (f.get("inciRaw"), f.get("description")) if x)
        actives = find_actives(lexicon, text)
        if actives and not warning_sentences(lexicon, page.sentences):
            out.add("product.warning_hint", evidence=actives, data={"actives": actives}, actives=", ".join(actives))


def _brand(page: ProductPage, out: _Collector) -> None:
    jl_brand = _jsonld(page).get("brand")
    bk = brand_key(jl_brand)
    if not bk:
        return
    evidence: list[str] = []
    title_key = slugify(page.name or page.fields["meta"].get("h1"))
    compact = bk.replace("-", "")
    first = bk.split("-")[0]
    if title_key and compact not in title_key.replace("-", "") and f"-{first}-" not in f"-{title_key}-":
        evidence.append(f"name: {page.name}")
    section_brand = page.canon.get("brand")
    sk = brand_key(section_brand)
    if sk and sk != bk and not sk.startswith(bk) and not bk.startswith(sk) and sk.replace("-", "") != compact:
        evidence.append(f"brand section: {section_brand}")
    if evidence:
        out.add("product.brand_consistency", evidence=[f"JSON-LD brand: {jl_brand}", *evidence],
                data={"jsonldBrand": jl_brand, "name": page.name, "sectionBrand": section_brand}, brand=jl_brand)


# ------------------------------------------------------------------------------------------------ 4.4

def _claims(page: ProductPage, out: _Collector, lexicon: Lexicon) -> None:
    sentences = page.sentences

    def run(rule_id: str, rules: dict[str, Any], key: str) -> None:
        rule = rules.get(key)
        if rule is None:
            return
        hits = find_claims(rule, sentences)
        if hits:
            out.add(rule_id, evidence=[h.sentence for h in hits], data={"matches": [h.match for h in hits],
                    "lexiconVersion": lexicon.version, "lexiconVerified": lexicon.verified}, count=len(hits))

    if page.kind == "cosmetic":
        for key in ("medical_claim", "absolute_claim", "free_from_claim", "drug_confusion"):
            run(f"compliance.{key}", lexicon.cosmetic, key)
    elif page.kind == "supplement":
        for key in ("disease_claim", "drug_claim", "health_claim_review", "absolute_claim"):
            run(f"supplement.{key}", lexicon.supplement, key)
        missing = [s.id for s in lexicon.statements if not statement_present(s, sentences)]
        if missing:
            t = out.t
            labels = [t(f"catalog.statements.{m}") for m in missing]
            out.add("supplement.mandatory_statements", evidence=labels,
                    data={"missing": missing, "lexiconVersion": lexicon.version, "lexiconVerified": lexicon.verified},
                    statements="; ".join(labels), count=len(missing))
        f = page.fields
        if not f.get("dosage") and not has_dosage(lexicon, sentences):
            out.add("supplement.dosage_missing", evidence=[(f.get("usage") or "-")[:200]])


Check = Callable[[ProductPage, _Collector], None]


def evaluate(page: ProductPage, *, lang: str = "en", lexicon: Lexicon | None = None) -> tuple[list[dict[str, Any]], int]:
    """Run every per-page rule; returns ``(findings, score)``."""
    out = _Collector(get_translator(lang))
    lexicon = lexicon or load_lexicon()
    if not _http(page, out):
        return out.items, score_findings(out.items)
    if not page.is_product:
        return out.items, score_findings(out.items)
    _indexing(page, out)
    _title_h1(page, out)
    _images(page, out)
    _content(page, out)
    if not page.has_product_jsonld:
        out.add("product.schema_missing", evidence=[page.final_url or page.url])
    else:
        _schema(page, out)
    _geo(page, out)
    _integrity(page, out, lexicon)
    _claims(page, out, lexicon)
    return out.items, score_findings(out.items)


def apply_rules(page: ProductPage, *, lang: str = "en") -> ProductPage:
    page.findings, page.score = evaluate(page, lang=lang)
    return page
