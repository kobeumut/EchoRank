"""T-Soft storefront profile (verified on a live T-Soft storefront, 2026-11).

Page anatomy the parser relies on:

* JSON-LD ``@graph`` with Product (+ Organization, WebSite, BreadcrumbList). Product has ``name, image[], description,
  sku, gtin13, productID, category ("A > B > C"), brand{name}, aggregateRating, offers{price, availability ...}``.
* ``#product-features > #product-fullbody``: free editor HTML with ``<strong>Label:</strong><br>value`` blocks.
* ``#product-document``: an optional infographic tab (text is used for claims and word counts only).
* ``.product-current-price .price`` (visible price), ``.in-stock-available`` / ``.out-stock-available`` with ``d-none``
  toggling, ``#addToCartBtn`` and hidden inputs ``#product-stock-status``, ``#product-barcode-code``.

The section labels below are Turkish because they are the storefront's own headings (deliberate language data).
"""
from __future__ import annotations

import re
from typing import Any
from urllib.parse import urljoin

from bs4 import BeautifulSoup, NavigableString, Tag

from ...jsonld import loads_lenient
from ...parser import flatten_json_ld
from ..claims import has_dosage, load_lexicon, split_sentences
from ..model import ProductPage, truncate
from ..normalize import (
    brand_key, clean_ws, detect_kind, fold, normalize_gtin, parse_size, size_from_slug, split_inci,
)

PROFILE = "tsoft"

# folded label → canonical field. Turkish storefront headings (deliberate language data).
LABEL_FIELDS: dict[str, str] = {
    "urun adi": "name", "urunun adi": "name",
    "urun markasi": "brand", "marka": "brand", "markasi": "brand",
    "urun boyutu": "size", "boyut": "size", "net miktar": "size", "net miktari": "size", "hacim": "size",
    "urun hacmi": "size", "miktar": "size", "net agirlik": "size",
    "ozet bilgi": "summary", "urun ozeti": "summary", "ozet": "summary", "urun aciklamasi": "summary",
    "urun faydalari": "benefits", "urunun faydalari": "benefits", "faydalari": "benefits", "faydalar": "benefits",
    "uygun cilt tipi": "skinType", "cilt tipi": "skinType", "uygun cilt tipleri": "skinType",
    "kimler kullanabilir": "skinType", "kimler icin": "skinType", "uygun sac tipi": "skinType",
    "kullanim sekli": "usage", "kullanim": "usage", "kullanimi": "usage", "kullanim onerisi": "usage",
    "nasil kullanilir": "usage", "kullanim talimati": "usage", "kullanim talimatlari": "usage",
    "onerilen kullanim": "usage", "kullanim onerileri": "usage",
    "kullanim sikligi": "frequency",
    "urun bilesimi": "ingredients", "bilesimi": "ingredients", "bilesim": "ingredients", "bilesenler": "ingredients",
    "icindekiler": "ingredients", "icerigi": "ingredients", "icerik": "ingredients", "ingredients": "ingredients",
    "urun icerigi": "ingredients", "inci": "ingredients", "tum icerik": "ingredients",
    "uyarilar": "warnings", "uyari": "warnings", "onemli uyarilar": "warnings", "dikkat": "warnings",
    "uyarilar ve onlemler": "warnings", "onemli uyari": "warnings",
    "gunluk doz": "dosage", "doz": "dosage", "dozaj": "dosage", "porsiyon": "dosage", "gunluk porsiyon": "dosage",
    "servis miktar": "dosage", "servis miktari": "dosage", "gunluk kullanim miktari": "dosage",
    "beslenme referans degeri": "composition", "besin degerleri": "composition", "besin ogesi": "composition",
    "etken madde": "composition", "aktif icerik": "composition",
}
_LABEL_RE = re.compile(r"^\s*([^\W\d_][^:]{0,44}?)\s*:\s*(.*)$", re.S)
_BLOCK_TAGS = {"p", "div", "li", "ul", "ol", "tr", "table", "tbody", "h1", "h2", "h3", "h4", "h5", "h6", "br",
               "section", "article", "dd", "dt", "blockquote"}
_CELL_TAGS = {"td", "th"}
# Sentences that read as warnings (Turkish usage-text cues, deliberate language data).
_WARNING_CUE = re.compile(
    r"(uygulamay|surmeyin|surulmemeli|kacinin|temasindan|temas halinde|onerilmez|danisin|danisiniz|danisilmalidir|"
    r"ulasamayacag|erisemeyecegi|asmayiniz|asilmamalidir|kullanmayin|kullanilmamalidir|hamile|emziren|alerji|"
    r"ilac degildir|yerine gecmez|tahris|dikkat|uyari)")
_COMPOSITION_UNITS = re.compile(r"\b\d+(?:[.,]\d+)?\s*(mg|µg|mcg|μg|iu|ie|kob|cfu|milyar|g)\b", re.I)
_PRICE_RE = re.compile(r"(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)")
_FAQ_HEADING = re.compile(r"(s[ıi]k[çc]a sorulan|\bsss\b|\bfaq\b|frequently asked)", re.I)
_WITCDN_SIZES = {"K": 300}  # T-Soft image size suffix "-K." is the 300 px thumbnail used for og:image


def _type_of(node: dict[str, Any]) -> list[str]:
    t = node.get("@type")
    return [str(x) for x in t] if isinstance(t, list) else [str(t or "")]


def parse_price(value: Any) -> float | None:
    """``959.90``, ``"959,90 TL"``, ``"1.097,85"`` → float (Turkish thousands ``.`` and decimal ``,``)."""
    if value is None:
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    text = clean_ws(str(value)).replace(" ", "")
    plain = re.search(r"\d+\.\d{1,2}(?!\d)", text)
    if plain and "," not in text and not re.search(r"\d\.\d{3}(?!\d)", text):
        return float(plain.group(0))  # schema.org style "959.90"
    m = _PRICE_RE.search(text)
    if not m:
        return None
    num = m.group(1)
    if "," in num:
        num = num.replace(".", "").replace(",", ".")
    elif re.fullmatch(r"\d{1,3}(?:\.\d{3})+", num):
        num = num.replace(".", "")
    try:
        return float(num)
    except ValueError:
        return None


def _availability(value: Any) -> str | None:
    if not value:
        return None
    text = str(value).rstrip("/").rsplit("/", 1)[-1]
    return text or None


def _text_lines(root: Tag) -> str:
    """Rendered-ish text: block elements start new lines, inline nodes are concatenated as the browser shows them."""
    parts: list[str] = []
    for node in root.descendants:
        if isinstance(node, NavigableString):
            if node.parent is not None and node.parent.name in ("script", "style", "noscript", "template"):
                continue
            if type(node) is not NavigableString:
                continue  # comments, CDATA
            parts.append(str(node))
        elif isinstance(node, Tag):
            if node.name in _BLOCK_TAGS:
                parts.append("\n")
            elif node.name in _CELL_TAGS:
                parts.append(" ")
    lines = [clean_ws(line) for line in "".join(parts).split("\n")]
    return "\n".join(line for line in lines if line)


def _label_of(tag: Tag) -> tuple[str, str] | None:
    if tag.name not in ("strong", "b", "h3", "h4", "h5"):
        return None
    text = clean_ws(tag.get_text(""))
    m = _LABEL_RE.match(text)
    if not m:
        return None
    label = m.group(1).strip()
    if len(label.split()) > 5 or label.endswith("."):
        return None
    return label, m.group(2).strip()


def parse_sections(body: Tag | None) -> tuple[str, dict[str, str]]:
    """Split editor HTML into ``(intro, {label: text})`` at ``<strong>Label:</strong>`` headings."""
    if body is None:
        return "", {}
    labels: dict[int, tuple[str, str]] = {}
    for tag in body.find_all(["strong", "b", "h3", "h4", "h5"]):
        if any(id(p) in labels for p in tag.parents):
            continue
        found = _label_of(tag)
        if found:
            labels[id(tag)] = found
    order: list[tuple[str | None, list[str]]] = [(None, [])]
    for node in body.descendants:
        if isinstance(node, Tag):
            if id(node) in labels:
                label, inline = labels[id(node)]
                order.append((label, [inline] if inline else []))
                continue
            if any(id(p) in labels for p in node.parents):
                continue
            if node.name in _BLOCK_TAGS:
                order[-1][1].append("\n")
            elif node.name in _CELL_TAGS:
                order[-1][1].append(" ")
        elif type(node) is NavigableString:
            if any(id(p) in labels for p in node.parents):
                continue
            if node.parent is not None and node.parent.name in ("script", "style"):
                continue
            order[-1][1].append(str(node))
    intro = ""
    sections: dict[str, str] = {}
    for label, chunks in order:
        lines = [clean_ws(line) for line in "".join(chunks).split("\n")]
        text = "\n".join(line for line in lines if line and line not in (".", "-"))
        if label is None:
            intro = text
            continue
        if label in sections:
            sections[label] = (sections[label] + "\n" + text).strip() if text else sections[label]
        else:
            sections[label] = text
    return intro, sections


def _canonical_sections(sections: dict[str, str]) -> dict[str, str]:
    out: dict[str, str] = {}
    for label, text in sections.items():
        key = LABEL_FIELDS.get(" ".join(fold(label).split()))
        if key and text and key not in out:
            out[key] = text
        elif key and text:
            out[key] = out[key] + "\n" + text
    return out


def _meta(soup: BeautifulSoup, name: str, attr: str = "name") -> str | None:
    tag = soup.find("meta", attrs={attr: re.compile(f"^{re.escape(name)}$", re.I)})
    content = tag.get("content") if tag else None
    return clean_ws(content) if content else None


def _int(value: Any) -> int | None:
    try:
        return int(float(str(value).replace(",", ".")))
    except (TypeError, ValueError):
        return None


def _float(value: Any) -> float | None:
    try:
        return float(str(value).replace(",", "."))
    except (TypeError, ValueError):
        return None


def _jsonld_nodes(soup: BeautifulSoup) -> list[dict[str, Any]]:
    nodes: list[dict[str, Any]] = []
    for script in soup.find_all("script", attrs={"type": re.compile(r"application/ld\+json", re.I)}):
        data = loads_lenient(script.string or script.get_text() or "")
        if data is not None:
            nodes.extend(flatten_json_ld(data))
    return nodes


def _brand_name(value: Any) -> str | None:
    if isinstance(value, list):
        value = value[0] if value else None
    if isinstance(value, dict):
        value = value.get("name")
    return clean_ws(str(value)) if value else None


def _first(value: Any) -> Any:
    return value[0] if isinstance(value, list) and value else value


def _compact_jsonld(product: dict[str, Any]) -> dict[str, Any]:
    offers = _first(product.get("offers")) or {}
    rating = product.get("aggregateRating") or {}
    images = product.get("image")
    images = images if isinstance(images, list) else ([images] if images else [])
    props = product.get("additionalProperty") or []
    props = props if isinstance(props, list) else [props]
    desc = product.get("description")
    return {
        "type": _type_of(product)[0], "name": product.get("name"), "sku": product.get("sku"),
        "gtin13": product.get("gtin13"),
        "gtin": next((product.get(k) for k in ("gtin", "gtin14", "gtin12", "gtin8") if product.get(k)), None),
        "productID": product.get("productID"), "mpn": product.get("mpn"), "brand": _brand_name(product.get("brand")),
        "category": product.get("category"),
        "description": truncate(desc if isinstance(desc, str) else None, 4000),
        "descriptionLength": len(desc) if isinstance(desc, str) else 0,
        "imageCount": len(images),
        "size": product.get("size") if isinstance(product.get("size"), (str, int, float)) else None,
        "weight": bool(product.get("weight")),
        "additionalProperty": [clean_ws(str(p.get("name"))) for p in props if isinstance(p, dict) and p.get("name")],
        "offers": {
            "type": _type_of(offers)[0] if isinstance(offers, dict) else None,
            "price": (offers.get("price") or offers.get("lowPrice")) if isinstance(offers, dict) else None,
            "priceCurrency": offers.get("priceCurrency") if isinstance(offers, dict) else None,
            "availability": _availability(offers.get("availability")) if isinstance(offers, dict) else None,
            "priceValidUntil": offers.get("priceValidUntil") if isinstance(offers, dict) else None,
            "itemCondition": _availability(offers.get("itemCondition")) if isinstance(offers, dict) else None,
        } if offers else None,
        "aggregateRating": {"ratingValue": _float(rating.get("ratingValue")),
                            "reviewCount": _int(rating.get("reviewCount") or rating.get("ratingCount"))}
        if isinstance(rating, dict) and rating else None,
    }


def _stock_visible(soup: BeautifulSoup) -> bool | None:
    def hidden(tag: Tag) -> bool:
        return "d-none" in (tag.get("class") or []) or "display:none" in (tag.get("style") or "").replace(" ", "")

    inside = soup.select_one(".in-stock-available")
    outside = soup.select_one(".out-stock-available")
    button = soup.select_one("#addToCartBtn")
    if outside is not None and not hidden(outside) and (inside is None or hidden(inside)):
        return False
    if inside is not None and not hidden(inside) and button is not None:
        return True
    status = soup.select_one("#product-stock-status")
    if status is not None and status.get("value") in ("0", "1"):
        return status.get("value") == "1"
    if button is not None:
        return not button.has_attr("disabled")
    return None


def _og_dimensions(soup: BeautifulSoup, og_image: str | None) -> tuple[int | None, int | None]:
    width = _int(_meta(soup, "og:image:width", "property"))
    height = _int(_meta(soup, "og:image:height", "property"))
    if (width is None or height is None) and og_image:
        m = re.search(r"-([A-Z])\.(?:jpe?g|png|webp)(?:\?|$)", og_image)
        if m and m.group(1) in _WITCDN_SIZES:
            size = _WITCDN_SIZES[m.group(1)]
            width, height = width or size, height or size
    return width, height


def _first_sentence_matching(sentences: list[str], pattern: re.Pattern[str]) -> list[str]:
    return [s for s in sentences if pattern.search(fold(s))]


def parse(html: str | bytes, url: str, *, final_url: str | None = None, status_code: int | None = 200,
          headers: dict[str, str] | None = None) -> ProductPage:
    soup = BeautifulSoup(html, "lxml")
    page = ProductPage(url=url, final_url=final_url or url, status_code=status_code,
                       headers={k.lower(): v for k, v in (headers or {}).items()})
    base = final_url or url
    f = page.fields

    nodes = _jsonld_nodes(soup)
    product = next((n for n in nodes if any(t == "Product" or t.endswith("Product") for t in _type_of(n))), None)
    crumbs_node = next((n for n in nodes if "BreadcrumbList" in _type_of(n)), None)
    page.has_product_jsonld = product is not None
    page.jsonld_product = product
    if product:
        f["jsonld"] = _compact_jsonld(product)

    # ---- meta
    title = soup.title.get_text() if soup.title else None
    h1 = soup.select_one("h1#product-title") or soup.find("h1")
    canonical = soup.find("link", rel=lambda v: v and "canonical" in (v if isinstance(v, list) else [v]))
    og_image = _meta(soup, "og:image", "property")
    width, height = _og_dimensions(soup, og_image)
    f["meta"] = {
        "title": clean_ws(title) or None, "description": _meta(soup, "description"),
        "canonical": urljoin(base, canonical.get("href")) if canonical and canonical.get("href") else None,
        "robots": _meta(soup, "robots"), "ogImage": og_image, "ogImageWidth": width, "ogImageHeight": height,
        "h1": clean_ws(h1.get_text(" ")) if h1 else None,
    }
    for link in soup.find_all("link", rel=lambda v: v and "alternate" in (v if isinstance(v, list) else [v])):
        if link.get("hreflang") and link.get("href"):
            page.hreflang[link["hreflang"]] = urljoin(base, link["href"])

    # ---- description tabs
    fullbody = soup.select_one("#product-fullbody") or soup.select_one("#product-features")
    document = soup.select_one("#product-document")
    intro, raw_sections = parse_sections(fullbody)
    canon = _canonical_sections(raw_sections)
    page.canon = canon
    description = _text_lines(fullbody) if fullbody else ""
    document_text = _text_lines(document) if document else ""
    highlights = ""
    for title_el in soup.select(".sub-title"):
        if "one cikan" in fold(title_el.get_text(" ")):
            sibling = title_el.find_next_sibling()
            highlights = _text_lines(sibling) if sibling else ""
            break

    # ---- identity
    hidden_name = soup.select_one("#product-name")
    page.name = clean_ws(str(product.get("name"))) if product and product.get("name") else (
        f["meta"]["h1"] or (clean_ws(hidden_name.get("value")) if hidden_name else None) or canon.get("name"))
    brand_input = soup.select_one("#brandGet")
    brand_link = soup.select_one("#brand-title")
    page.brand = (_brand_name(product.get("brand")) if product else None) or (
        clean_ws(brand_input.get("value")) if brand_input and brand_input.get("value") else None) or (
        clean_ws(brand_link.get_text(" ")) if brand_link else None) or canon.get("brand")
    page.brand_key = brand_key(page.brand)
    barcode = soup.select_one("#product-barcode-code")
    gtin = None
    if product:
        gtin = next((product.get(k) for k in ("gtin13", "gtin14", "gtin12", "gtin8", "gtin") if product.get(k)), None)
    if not gtin and barcode is not None:
        gtin = barcode.get("value")
    page.gtin = normalize_gtin(gtin) or (clean_ws(str(gtin)) if gtin else None)
    page.sku = clean_ws(str(product.get("sku"))) if product and product.get("sku") else None
    page.product_id = clean_ws(str(product.get("productID"))) if product and product.get("productID") else None

    size = parse_size(canon.get("size")) or parse_size(page.name) or size_from_slug(final_url or url)
    if size:
        page.size_value, page.size_unit = size

    # ---- offers / stock / rating
    offers = _first(product.get("offers")) if product else None
    if isinstance(offers, dict):
        f["price"] = parse_price(offers.get("price") or offers.get("lowPrice"))
        f["currency"] = offers.get("priceCurrency")
        f["availability"] = _availability(offers.get("availability"))
    price_el = soup.select_one(".product-current-price .price") or soup.select_one(".basket-price .price")
    vat_input = soup.select_one("#product-price-vat-include")
    f["visiblePrice"] = parse_price(price_el.get_text(" ")) if price_el else (
        parse_price(vat_input.get("value")) if vat_input else None)
    f["inStockVisible"] = _stock_visible(soup)
    rating = (product or {}).get("aggregateRating") or {}
    if isinstance(rating, dict):
        f["rating"] = _float(rating.get("ratingValue"))
        f["reviewCount"] = _int(rating.get("reviewCount") or rating.get("ratingCount"))

    # ---- taxonomy
    category = (product or {}).get("category")
    if isinstance(category, str):
        f["category"] = [clean_ws(c) for c in re.split(r"\s*>\s*|\s*/\s*", category) if clean_ws(c)]
    elif isinstance(category, list):
        f["category"] = [clean_ws(str(c)) for c in category if c]
    if crumbs_node:
        items = [i for i in crumbs_node.get("itemListElement") or [] if isinstance(i, dict)]
        items.sort(key=lambda i: _int(i.get("position")) or 0)
        f["breadcrumb"] = [clean_ws(str(i.get("name") or (i.get("item") or {}).get("name") or ""))
                           for i in items if i.get("name") or isinstance(i.get("item"), dict)]
    images = (product or {}).get("image")
    images = images if isinstance(images, list) else ([images] if images else [])
    f["images"] = [urljoin(base, i if isinstance(i, str) else str((i or {}).get("url") or ""))
                   for i in images if i][:30]

    gallery = soup.select("#product-left .product-images-item img") or soup.select("#product-left img")
    gallery = [img for img in gallery if "detailIcon" not in " ".join(c for p in img.parents for c in (p.get("class") or [])[:5])]
    page.gallery_images = len(gallery)
    page.images_missing_alt = [img.get("src") or img.get("data-src") or "" for img in gallery
                               if not clean_ws(img.get("alt"))]

    # ---- sections → fields
    composition_table = fullbody.find("table") if fullbody else None
    page.has_composition_table = bool(composition_table and _COMPOSITION_UNITS.search(composition_table.get_text(" ")))
    f["sections"] = {label: truncate(text, 5000) for label, text in raw_sections.items()}
    f["summary"] = canon.get("summary")
    f["benefits"] = canon.get("benefits")
    f["skinType"] = canon.get("skinType")
    f["usage"] = canon.get("usage")
    f["frequency"] = canon.get("frequency")
    f["description"] = truncate(description or (product or {}).get("description"))

    breadcrumb_for_kind = [c for c in f["breadcrumb"] if fold(c) != fold(page.name)]
    page.kind = detect_kind(name=page.name, breadcrumb=breadcrumb_for_kind, category=f["category"],
                            labels=list(raw_sections) + [t for t in raw_sections.values() if len(t) < 120],
                            text=description, ingredients=canon.get("ingredients"))
    ingredients = canon.get("ingredients")
    if page.kind == "supplement":
        composition = "\n".join(x for x in (ingredients, canon.get("composition")) if x)
        if not composition and page.has_composition_table:
            composition = _text_lines(composition_table)
        f["composition"] = truncate(composition or None, 5000)
    else:
        f["inciRaw"] = truncate(ingredients, 5000)
        f["inci"] = split_inci(ingredients)[:200] if ingredients else []
        if canon.get("composition"):
            f["composition"] = truncate(canon["composition"], 5000)

    sentences = split_sentences("\n".join(x for x in (page.name or "", highlights, description, document_text) if x))
    page.sentences = sentences
    usage_sentences = split_sentences("\n".join(x for x in (canon.get("usage"), canon.get("frequency"),
                                                            canon.get("dosage")) if x))
    if canon.get("dosage"):
        f["dosage"] = canon["dosage"]
    elif page.kind == "supplement":
        lex = load_lexicon()
        dose = [s for s in (usage_sentences or sentences) if has_dosage(lex, [s])]
        f["dosage"] = "\n".join(dose[:3]) or None
    if canon.get("warnings"):
        f["warnings"] = canon["warnings"]
    else:
        hits = _first_sentence_matching(usage_sentences or [], _WARNING_CUE) or [
            s for s in sentences if _WARNING_CUE.search(fold(s)) and len(s) < 300]
        f["warnings"] = "\n".join(dict.fromkeys(hits[:8])) or None

    text_for_count = "\n".join(t for label, t in raw_sections.items()
                               if LABEL_FIELDS.get(" ".join(fold(label).split())) not in ("ingredients", "composition"))
    text_for_count = "\n".join(x for x in (intro, text_for_count, document_text) if x)
    page.word_count = len(re.findall(r"\w+", text_for_count))

    faq_jsonld = any("FAQPage" in _type_of(n) for n in nodes)
    faq_html = bool(soup.find(id=re.compile(r"(faq|sss)", re.I)) or soup.find(class_=re.compile(r"\b(faq|sss)\b", re.I))
                    or soup.find(["h2", "h3", "h4"], string=_FAQ_HEADING))
    page.has_faq = faq_jsonld or faq_html

    markers = soup.select_one("#product-detail") is not None and (
        soup.select_one("#addToCartBtn") is not None or soup.select_one("#product-id") is not None)
    page.is_product = page.has_product_jsonld or markers
    return page
