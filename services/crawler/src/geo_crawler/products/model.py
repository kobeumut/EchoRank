"""Parsed product page: the JSON record written by ``geo-products fetch`` plus rule-only extras."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from typing import Any

TEXT_LIMIT = 20_000

FIELD_KEYS = ("description", "summary", "benefits", "skinType", "usage", "frequency", "dosage", "warnings", "inci",
              "inciRaw", "composition", "sections", "images", "price", "currency", "availability", "visiblePrice",
              "inStockVisible", "rating", "reviewCount", "category", "breadcrumb", "meta", "jsonld")
META_KEYS = ("title", "description", "canonical", "robots", "ogImage", "ogImageWidth", "ogImageHeight", "h1")


def empty_fields() -> dict[str, Any]:
    out: dict[str, Any] = {k: None for k in FIELD_KEYS}
    out.update(inci=[], sections={}, images=[], category=[], breadcrumb=[], meta={k: None for k in META_KEYS})
    return out


def truncate(text: str | None, limit: int = TEXT_LIMIT) -> str | None:
    if text is None:
        return None
    return text if len(text) <= limit else text[: limit - 1] + "…"


@dataclass
class ProductPage:
    url: str
    final_url: str | None = None
    status_code: int | None = None
    error: str | None = None
    fetched_at: str | None = None
    is_product: bool = False
    kind: str = "other"
    name: str | None = None
    brand: str | None = None
    brand_key: str | None = None
    gtin: str | None = None
    sku: str | None = None
    size_value: float | None = None
    size_unit: str | None = None
    fields: dict[str, Any] = field(default_factory=empty_fields)
    findings: list[dict[str, Any]] = field(default_factory=list)
    score: int | None = None

    # rule-only extras (not serialized)
    headers: dict[str, str] = field(default_factory=dict)
    product_id: str | None = None
    has_product_jsonld: bool = False
    jsonld_product: dict[str, Any] | None = None
    sentences: list[str] = field(default_factory=list)
    word_count: int = 0
    gallery_images: int = 0
    images_missing_alt: list[str] = field(default_factory=list)
    has_faq: bool = False
    has_composition_table: bool = False
    hreflang: dict[str, str] = field(default_factory=dict)
    canon: dict[str, str] = field(default_factory=dict)  # section text by canonical field (size, usage, ...)

    def content_hash(self) -> str:
        """SHA-256 of the normalized values the rules look at (no fetch time, rating counts or price validity)."""
        f = self.fields
        jsonld = {k: v for k, v in (f.get("jsonld") or {}).items() if k not in ("aggregateRating",)}
        offers = jsonld.get("offers")
        if isinstance(offers, dict):
            jsonld["offers"] = {k: v for k, v in offers.items() if k not in ("priceValidUntil",)}
        payload = {
            "statusCode": self.status_code, "finalUrl": self.final_url, "error": self.error,
            "isProduct": self.is_product, "kind": self.kind, "name": self.name, "brand": self.brand,
            "gtin": self.gtin, "sku": self.sku, "size": [self.size_value, self.size_unit],
            "fields": {k: f.get(k) for k in FIELD_KEYS if k not in ("rating", "reviewCount", "jsonld")},
            "jsonld": jsonld, "headers": {k: v for k, v in sorted(self.headers.items()) if k == "x-robots-tag"},
            "faq": self.has_faq, "missingAlt": len(self.images_missing_alt),
        }
        canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def to_record(self) -> dict[str, Any]:
        return {
            "url": self.url, "finalUrl": self.final_url, "statusCode": self.status_code, "error": self.error,
            "fetchedAt": self.fetched_at, "isProduct": self.is_product, "kind": self.kind, "name": self.name,
            "brand": self.brand, "brandKey": self.brand_key, "gtin": self.gtin, "sku": self.sku,
            "sizeValue": self.size_value, "sizeUnit": self.size_unit, "fields": self.fields,
            "contentHash": self.content_hash(), "score": self.score, "findings": self.findings,
        }
