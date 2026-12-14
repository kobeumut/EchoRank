"""Manufacturer (brand) sites for Catalog Guard's optional comparison.

* :func:`discover_brand_site` finds the official site of a brand dynamically: heuristic domains
  (``{brand}.com.tr`` …), the brand's Wikidata "official website" (P856) and extra candidates (the TypeScript side
  adds the ones an LLM web search proposed). Each candidate is fetched politely and scored from signals; the strongest
  one is a GTIN of one of *our* products appearing on the candidate's product pages.
* :func:`index_brand_site` reads the brand site's sitemap and product pages (JSON-LD ``Product`` / ``ProductGroup``
  plus HTML fallbacks) into comparable records: name, GTINs, sizes, INCI, usage, warnings, benefits, SPF.

Marketplaces, retailers and social networks are never accepted as a manufacturer site.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx
from bs4 import BeautifulSoup, Tag

from ..netguard import guarded_async_client
from ..sitemap import RobotsInfo, fetch_robots
from .fetcher import AdaptiveRate, Pacer
from .normalize import brand_key, clean_ws, extract_sizes, fold, gtin_valid, normalize_gtin, split_inci
from .profiles.tsoft import _jsonld_nodes, _text_lines, _type_of
from .sitemap_products import fetch_product_sitemap

#: Hosts that sell or mention brands but are never the manufacturer's own site.
EXCLUDED_HOSTS = (
    "trendyol.com", "hepsiburada.com", "amazon.", "n11.com", "ciceksepeti.com", "gratis.com", "watsons.com.tr",
    "rossmann.com.tr", "eveshop.com.tr", "sephora.", "boyner.com.tr", "a101.com.tr", "migros.com.tr", "carrefoursa.com",
    "eczane", "pharmacy", "akakce.com", "cimri.com", "epey.com", "google.",
    "facebook.com", "instagram.com", "youtube.com", "twitter.com", "x.com", "linkedin.com", "tiktok.com",
    "wikipedia.org", "wikidata.org", "pinterest.", "openbeautyfacts.org", "openfoodfacts.org",
)

_INCI_HEAD = re.compile(r"(ingredient|i̇çindekiler|icindekiler|içerik|icerik|bileşen|bilesen|\binci\b|composition|formül|formul)", re.I)
_USAGE_HEAD = re.compile(r"(how to use|kullanım|kullanim|nasıl kullanılır|nasil kullanilir|uygulama|directions)", re.I)
_WARN_HEAD = re.compile(r"(uyarı|uyari|warning|precaution|dikkat|caution)", re.I)
_BENEFIT_HEAD = re.compile(r"(benefit|fayda|özellik|ozellik|key features|etki)", re.I)
_SPF = re.compile(r"\bspf\s*(\d{1,3})\+?", re.I)
_PRODUCT_PATH = re.compile(r"/(urun|urunler|product|products|p|cilt-bakimi|skincare|skin-care|sac-bakimi|vucut|yuz|sun|gunes)[/-]", re.I)
_SKIP_PATH = re.compile(r"/(blog|haber|news|makale|article|magazine|kampanya|campaign|iletisim|contact|kariyer|career|hakkimizda|about|search|arama|cart|sepet|login|giris|account|hesap)(/|$)", re.I)


def host_excluded(host: str, extra: tuple[str, ...] = ()) -> bool:
    h = host.lower().removeprefix("www.")
    return any(x in h for x in (*EXCLUDED_HOSTS, *extra))


def heuristic_domains(brand: str) -> list[str]:
    """``Acme Skin Care`` -> acmeskin-care.com.tr, acme-skin-care.com.tr, acmeskincare.com.tr, ... (.com.tr first)."""
    key = brand_key(brand) or ""
    parts = [p for p in key.split("-") if p]
    if not parts:
        return []
    variants = ["".join(parts), "-".join(parts)]
    if len(parts) > 2:
        variants.append("".join(parts[:-1]) + "-" + parts[-1])  # acme-skin-care -> acmeskin-care
    slugs = list(dict.fromkeys(variants))
    out: list[str] = []
    for tld in ("com.tr", "com"):
        for s in slugs:
            out.append(f"www.{s}.{tld}")
    return out


def _host(url: str) -> str:
    return urlsplit(url if "//" in url else f"https://{url}").netloc.lower()


def _norm_name(text: str | None) -> str:
    return re.sub(r"[^a-z0-9]+", "", fold(text or ""))


@dataclass
class Candidate:
    domain: str
    source: str
    final_url: str | None = None
    reachable: bool = False
    score: float = 0.0
    signals: dict[str, Any] = field(default_factory=dict)

    def to_json(self) -> dict[str, Any]:
        return {"domain": self.domain, "source": self.source, "finalUrl": self.final_url, "reachable": self.reachable,
                "score": round(self.score, 3), "signals": self.signals}


# ---- generic brand product page parsing ----

def _all_gtins(node: Any, out: set[str]) -> None:
    if isinstance(node, dict):
        for k, v in node.items():
            if k in ("gtin", "gtin8", "gtin12", "gtin13", "gtin14", "sku", "productID") and isinstance(v, (str, int)):
                g = normalize_gtin(v)
                if g and gtin_valid(g):
                    out.add(g)
            else:
                _all_gtins(v, out)
    elif isinstance(node, list):
        for v in node:
            _all_gtins(v, out)


def _prop_values(product: dict[str, Any]) -> dict[str, str]:
    out: dict[str, str] = {}
    props = product.get("additionalProperty") or []
    for p in props if isinstance(props, list) else [props]:
        if isinstance(p, dict) and p.get("name") and p.get("value"):
            value = p["value"]
            out[str(p["name"])] = clean_ws(" ".join(map(str, value)) if isinstance(value, list) else str(value))
    return out


def _section_after(soup: BeautifulSoup, head: re.Pattern[str]) -> str | None:
    for tag in soup.find_all(["h2", "h3", "h4", "h5", "button", "summary", "dt", "strong", "span", "a"]):
        text = clean_ws(tag.get_text(" "))
        if not text or len(text) > 60 or not head.search(text):
            continue
        # Accordion/tab content: the next sibling block, or the panel referenced by aria-controls.
        target: Tag | None = None
        ctl = tag.get("aria-controls") if isinstance(tag, Tag) else None
        if ctl:
            target = soup.find(id=str(ctl))
        if target is None:
            sib = tag.find_next_sibling()
            target = sib if isinstance(sib, Tag) else None
        if target is None and tag.parent is not None:
            sib = tag.parent.find_next_sibling()
            target = sib if isinstance(sib, Tag) else None
        if target is not None:
            body = _text_lines(target)
            if len(body) >= 20:
                return body[:6000]
    return None


def parse_brand_product(html: str | bytes, url: str) -> dict[str, Any] | None:
    """A brand site product page -> comparable record, or None when the page is not a product page."""
    soup = BeautifulSoup(html, "lxml")
    nodes = _jsonld_nodes(soup)
    products = [n for n in nodes if any(t in ("Product", "ProductGroup", "IndividualProduct") for t in _type_of(n))]
    if not products:
        return None
    main = products[0]
    gtins: set[str] = set()
    for p in products:
        _all_gtins(p, gtins)
    props = _prop_values(main)
    inci_raw = next((v for k, v in props.items() if _INCI_HEAD.search(k)), None) or _section_after(soup, _INCI_HEAD)
    benefits = next((v for k, v in props.items() if _BENEFIT_HEAD.search(k)), None) or _section_after(soup, _BENEFIT_HEAD)
    usage = None
    for n in nodes:
        if "HowTo" in _type_of(n):
            steps = n.get("step") or []
            raw = " ".join(str(s.get("text") or s.get("name") or "") if isinstance(s, dict) else str(s) for s in (steps if isinstance(steps, list) else [steps]))
            usage = clean_ws(BeautifulSoup(raw, "lxml").get_text(" ")) if "<" in raw else clean_ws(raw)
            break
    usage = usage or _section_after(soup, _USAGE_HEAD)
    warnings = _section_after(soup, _WARN_HEAD)
    name = clean_ws(str(main.get("name") or "")) or None
    brand = main.get("brand")
    brand = brand.get("name") if isinstance(brand, dict) else brand
    description = clean_ws(str(main.get("description") or ""))[:4000] or None
    size_text = " ".join(filter(None, [name, str(main.get("size") or ""), " ".join(clean_ws(t.get_text(" ")) for t in soup.select("[class*=size],[class*=variant],[class*=volume],[class*=boyut]")[:30])]))
    sizes = sorted(set(extract_sizes(size_text)))
    if not sizes:
        title = soup.title.get_text(" ") if soup.title else ""
        sizes = sorted(set(extract_sizes(" ".join(filter(None, [title, description])))))
    spf_text = " ".join(filter(None, [name, description]))
    spf = _SPF.search(spf_text)
    record = {
        "url": url, "name": name, "brand": clean_ws(str(brand)) if brand else None, "gtins": sorted(gtins),
        "sizes": [[v, u] for v, u in sizes], "inciRaw": inci_raw, "inci": split_inci(inci_raw) if inci_raw else [],
        "usage": usage, "warnings": warnings, "benefits": benefits, "description": description,
        "spf": int(spf.group(1)) if spf else None,
    }
    record["contentHash"] = hashlib.sha256(json.dumps(record, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    return record


# ---- discovery ----

class _Polite:
    """Fixed-rate, robots-aware GET helper shared by discovery and indexing."""

    def __init__(self, client: httpx.AsyncClient, rps: float, user_agent: str):
        self.client = client
        self.user_agent = user_agent
        self.rate = AdaptiveRate(rps, rps, fixed=True)
        self.pacer = Pacer(self.rate)
        self.robots: dict[str, RobotsInfo] = {}

    async def allowed(self, url: str) -> bool:
        parts = urlsplit(url)
        origin = f"{parts.scheme}://{parts.netloc}"
        if origin not in self.robots:
            self.robots[origin] = await fetch_robots(self.client, origin + "/")
            self.rate.apply_crawl_delay(self.robots[origin].crawl_delay)
        return self.robots[origin].can_fetch(url, self.user_agent)

    async def get(self, url: str, deadline_ts: float | None = None, max_bytes: int = 3_000_000) -> httpx.Response | None:
        if not await self.allowed(url):
            return None
        if not await self.pacer.wait(deadline_ts):
            return None
        try:
            resp = await self.client.get(url)
        except httpx.HTTPError:
            return None
        if len(resp.content) > max_bytes:
            return None
        return resp


async def _wikidata_sites(brand: str, client: httpx.AsyncClient) -> list[str]:
    from ..wikidata import WikidataClient, name_similarity

    out: list[str] = []
    try:
        wd = WikidataClient(client, sparql=False)
        hits = await wd.search(brand, "en", limit=5)
        qids = [h["id"] for h in hits if name_similarity(brand, [h.get("label", "")] + [a for a in h.get("aliases", []) if isinstance(a, str)]) >= 0.85]
        ents = await wd.get_entities(qids, ("en",), props="claims")
        for ent in ents.values():
            for claim in (ent.get("claims") or {}).get("P856", []):
                value = ((claim.get("mainsnak") or {}).get("datavalue") or {}).get("value")
                if isinstance(value, str) and value.startswith("http"):
                    out.append(value)
    except (httpx.HTTPError, ValueError, KeyError):
        return out
    return out


async def _probe(polite: _Polite, cand: Candidate, brand: str, gtins: set[str], prefixes: set[str], deadline_ts: float | None) -> None:
    url = cand.domain if cand.domain.startswith("http") else f"https://{cand.domain}/"
    resp = await polite.get(url, deadline_ts)
    if resp is None or resp.status_code >= 400:
        cand.signals["error"] = "unreachable" if resp is None else f"http_{resp.status_code}"
        return
    cand.reachable = True
    cand.final_url = str(resp.url)
    final_host = _host(cand.final_url)
    if host_excluded(final_host):
        cand.signals["excluded"] = True
        return
    want = _norm_name(brand)
    soup = BeautifulSoup(resp.text, "lxml")
    lang = (soup.html.get("lang") if soup.html else "") or ""
    cand.signals["nameInDomain"] = want and want in re.sub(r"[^a-z0-9]", "", final_host)
    cand.signals["trLocale"] = final_host.endswith(".tr") or str(lang).lower().startswith("tr") or "/tr" in urlsplit(cand.final_url).path
    org_names = [str(n.get("name") or "") for n in _jsonld_nodes(soup) if any(t in ("Organization", "Brand", "Corporation", "WebSite") for t in _type_of(n))]
    title = soup.title.get_text(" ") if soup.title else ""
    cand.signals["orgName"] = any(want and want in _norm_name(n) for n in org_names) or (want and want in _norm_name(title))
    # Sample product pages from the sitemap.
    sitemap = urljoin(cand.final_url, "/sitemap.xml")
    robots = polite.robots.get(f"{urlsplit(cand.final_url).scheme}://{final_host}")
    if robots and robots.sitemaps:
        sitemap = robots.sitemaps[0]
    sample: list[str] = []
    try:
        sm = await fetch_product_sitemap(sitemap, client=polite.client, max_urls=3000, max_children=10)
        locs = [u["loc"] for u in sm.urls if _host(u["loc"]).removeprefix("www.") == final_host.removeprefix("www.") and not _SKIP_PATH.search(u["loc"])]
        sample = [u for u in locs if _PRODUCT_PATH.search(u)][:6] or locs[:6]
        cand.signals["sitemapUrls"] = len(locs)
    except httpx.HTTPError:
        cand.signals["sitemapUrls"] = 0
    found_gtins: set[str] = set()
    brand_hits = 0
    for u in sample:
        r = await polite.get(u, deadline_ts)
        if r is None or r.status_code >= 400:
            continue
        rec = parse_brand_product(r.text, str(r.url))
        if not rec:
            continue
        found_gtins.update(rec["gtins"])
        if rec.get("brand") and want in _norm_name(rec["brand"]):
            brand_hits += 1
    cand.signals["productBrand"] = brand_hits
    cand.signals["gtinOverlap"] = sorted(found_gtins & gtins)[:5]
    cand.signals["gs1PrefixOverlap"] = bool({g[:7] for g in found_gtins} & prefixes)
    s = 0.0
    s += 0.45 if cand.signals["gtinOverlap"] else (0.3 if cand.signals["gs1PrefixOverlap"] else 0.0)
    s += 0.2 if cand.signals["orgName"] else 0.0
    s += 0.15 if cand.signals["nameInDomain"] else 0.0
    s += 0.15 if brand_hits else 0.0
    s += 0.05 if cand.signals["trLocale"] else 0.0
    cand.score = min(1.0, s)


async def discover_brand_site(brand: str, *, gtins: list[str] = (), candidates: list[str] = (), exclude: list[str] = (),
                              client: httpx.AsyncClient | None = None, user_agent: str | None = None,
                              rps: float = 1.0, deadline: datetime | None = None, use_wikidata: bool = True,
                              max_candidates: int = 8) -> dict[str, Any]:
    from ..crawler import DEFAULT_UA

    ua = user_agent or DEFAULT_UA
    own = client is None
    client = client or guarded_async_client(follow_redirects=True, timeout=15.0, headers={"User-Agent": ua})
    try:
        polite = _Polite(client, rps, ua)
        deadline_ts = None
        if deadline:
            deadline_ts = polite.pacer.clock() + (deadline - datetime.now(timezone.utc)).total_seconds()
        pool: list[Candidate] = []
        seen: set[str] = set()

        def add(raw: str, source: str) -> None:
            host = _host(raw).removeprefix("www.")
            if not host or host in seen or host_excluded(host, tuple(exclude)):
                return
            seen.add(host)
            pool.append(Candidate(domain=raw if raw.startswith("http") else f"https://{_host(raw)}/", source=source))

        for c in candidates:
            add(c, "llm")
        if use_wikidata:
            for w in await _wikidata_sites(brand, client):
                add(w, "wikidata")
        for h in heuristic_domains(brand):
            add(h, "heuristic")
        gset = {g for g in (normalize_gtin(x) for x in gtins) if g}
        prefixes = {g[:7] for g in gset if len(g) == 13}
        for cand in pool[:max_candidates]:
            await _probe(polite, cand, brand, gset, prefixes, deadline_ts)
        ranked = sorted(pool[:max_candidates], key=lambda c: c.score, reverse=True)
        return {"brand": brand, "brandKey": brand_key(brand), "candidates": [c.to_json() for c in ranked],
                "best": ranked[0].to_json() if ranked and ranked[0].score > 0 else None}
    finally:
        if own:
            await client.aclose()


async def index_brand_site(site_url: str, *, brand: str | None = None, max_pages: int = 300, rps: float = 0.5,
                           deadline: datetime | None = None, client: httpx.AsyncClient | None = None,
                           user_agent: str | None = None) -> dict[str, Any]:
    """Product records of a brand site (sitemap → product pages with Product JSON-LD)."""
    from ..crawler import DEFAULT_UA

    ua = user_agent or DEFAULT_UA
    own = client is None
    client = client or guarded_async_client(follow_redirects=True, timeout=20.0, headers={"User-Agent": ua})
    stats = {"sitemapUrls": 0, "fetched": 0, "products": 0, "skipped": 0}
    products: list[dict[str, Any]] = []
    stopped: str | None = None
    try:
        polite = _Polite(client, rps, ua)
        deadline_ts = None
        if deadline:
            deadline_ts = polite.pacer.clock() + (deadline - datetime.now(timezone.utc)).total_seconds()
        root = site_url if site_url.endswith("/") else site_url + "/"
        host = _host(root).removeprefix("www.")
        await polite.allowed(root)
        robots = polite.robots.get(f"{urlsplit(root).scheme}://{_host(root)}")
        sitemaps = (robots.sitemaps if robots and robots.sitemaps else []) or [urljoin(root, "/sitemap.xml")]
        locs: list[str] = []
        for sm_url in sitemaps[:3]:
            try:
                sm = await fetch_product_sitemap(sm_url, client=client, max_urls=20000, max_children=30)
            except httpx.HTTPError:
                continue
            locs.extend(u["loc"] for u in sm.urls if _host(u["loc"]).removeprefix("www.") == host and not _SKIP_PATH.search(u["loc"]))
        locs = list(dict.fromkeys(locs))
        stats["sitemapUrls"] = len(locs)
        # Likely product URLs first.
        locs.sort(key=lambda u: 0 if _PRODUCT_PATH.search(u) else 1)  # stable: sitemap order within each group
        want = _norm_name(brand) if brand else ""
        for u in locs[:max_pages]:
            resp = await polite.get(u, deadline_ts)
            if resp is None:
                if deadline_ts is not None and polite.pacer.clock() >= deadline_ts:
                    stopped = "deadline"
                    break
                stats["skipped"] += 1
                continue
            stats["fetched"] += 1
            if resp.status_code >= 400:
                continue
            rec = parse_brand_product(resp.text, str(resp.url))
            if not rec:
                continue
            if want and rec.get("brand") and want not in _norm_name(rec["brand"]) and want not in _norm_name(rec.get("name")):
                continue
            products.append(rec)
        stats["products"] = len(products)
    finally:
        if own:
            await client.aclose()
    return {"site": site_url, "brand": brand, "stats": stats, "stoppedReason": stopped, "products": products}


def run_sync(coro: Any) -> Any:
    return asyncio.run(coro)
