"""Catalog Guard: product normalization, T-Soft profile, per-page rules, sitemap streaming, fetcher and CLI."""
from __future__ import annotations

import gzip
import json
from datetime import datetime, timedelta, timezone

import httpx
import pytest
import respx

from geo_crawler.jsonld import loads_lenient
from geo_crawler.products.cli import main as cli_main
from geo_crawler.products.fetcher import AdaptiveRate, FetchOptions, ProductFetcher, is_challenge, retry_after_seconds
from geo_crawler.products.normalize import brand_key, detect_kind, gtin_valid, parse_size, size_from_slug, split_inci
from geo_crawler.products.profiles import get_profile
from geo_crawler.products.sitemap_products import parse_sitemap_bytes
from geo_crawler.scoring.product import RULES_VERSION, apply_rules

from product_fixtures import B_COMPLEX, BABY_LOTION, BARRIER_CREAM, CLEANSER, ECHINACEA, PROBIOTIC, SITE, Product, gtin13


def page(product: Product, lang: str = "tr"):
    return apply_rules(get_profile("tsoft")(product.html(), product.url, final_url=product.url, status_code=200, headers={}), lang=lang)


def rules(p) -> dict[str, dict]:
    return {f["ruleId"]: f for f in p.findings}


SUPPLEMENTS = [ECHINACEA, PROBIOTIC, B_COMPLEX]


# ---- normalization ----

def test_brand_keys_merge_spellings():
    assert brand_key("Lumora") == brand_key("LuMora") == "lumora"
    assert brand_key("Velnia Derm") == brand_key("Velnia-Derm") == "velnia-derm"


@pytest.mark.parametrize("text,expected", [
    ("473 ml", (473.0, "ml")), ("50ML", (50.0, "ml")), ("30 Kapsül", (30.0, "kapsul")),
    ("60 tablet", (60.0, "tablet")), ("100 g", (100.0, "g")),
])
def test_parse_size(text, expected):
    assert parse_size(text) == expected


def test_size_from_slug_and_gtin():
    assert size_from_slug(CLEANSER.url) == (473.0, "ml")
    valid = gtin13("869000000999")
    assert gtin_valid(valid)
    assert not gtin_valid(valid[:-1] + str((int(valid[-1]) + 1) % 10))
    assert gtin_valid("96385074")  # GTIN-8


def test_split_inci_and_kind():
    assert split_inci("AQUA / WATER, GLYCERIN, CI 77891") == ["AQUA/WATER", "GLYCERIN", "CI 77891"]
    assert detect_kind(name="Ekinezya 60 Kapsül", breadcrumb=["Anasayfa", "Gıda Takviyesi"]) == "supplement"
    assert detect_kind(name="Nemlendirici Krem 50 ml", breadcrumb=["Cilt Bakımı"]) == "cosmetic"


def test_lenient_jsonld_control_chars_and_entities():
    raw = '{"@type":"Product","name":"Velnia&#45;Derm\tBariyer","description":"a\nb",}'
    data = loads_lenient(raw)
    assert data["@type"] == "Product"
    assert data["name"].startswith("Velnia-Derm")


# ---- T-Soft profile on storefront-shaped pages (tests/product_fixtures.py, all made up) ----

@pytest.mark.parametrize("product,size,kind", [
    (CLEANSER, (473.0, "ml"), "cosmetic"),
    (BARRIER_CREAM, (40.0, "ml"), "cosmetic"),
    (BABY_LOTION, (200.0, "ml"), "cosmetic"),
    (ECHINACEA, (60.0, "kapsul"), "supplement"),
    (B_COMPLEX, (60.0, "tablet"), "supplement"),
], ids=lambda v: v.slug if isinstance(v, Product) else None)
def test_tsoft_profile_parses_storefront_pages(product, size, kind):
    p = page(product)
    r = p.to_record()
    assert r["isProduct"] and r["statusCode"] == 200
    assert r["brand"] == product.brand and r["gtin"] == product.gtin and r["kind"] == kind
    assert (r["sizeValue"], r["sizeUnit"]) == size
    assert r["fields"]["price"] and r["fields"]["availability"] == "InStock"
    assert r["fields"]["meta"]["title"]
    assert len(r["contentHash"]) == 64
    assert isinstance(r["score"], int) and 0 <= r["score"] <= 100
    for f in r["findings"]:
        assert {"ruleId", "severity", "category", "title", "evidence", "review"} <= set(f)


def test_cleanser_price_and_inci_spelling():
    p = page(CLEANSER)
    assert p.fields["price"] == pytest.approx(959.9)
    assert len(p.fields["inci"]) > 10
    found = rules(p)["product.inci_spelling"]
    joined = " ".join(found["evidence"])
    assert "AOUAMATER → AQUA/WATER" in joined
    assert "TETRASODIUM EOTA → TETRASODIUM EDTA" in joined


def test_correct_inci_lists_are_not_flagged():
    for product in (BARRIER_CREAM, BABY_LOTION):
        assert "product.inci_spelling" not in rules(page(product))


def test_supplements_get_supplement_rules_only():
    for product in SUPPLEMENTS:
        r = rules(page(product))
        assert "supplement.mandatory_statements" in r
        assert r["supplement.mandatory_statements"]["review"] is True
        assert "product.inci_spelling" not in r


def test_findings_are_localized():
    en = rules(page(CLEANSER, lang="en"))["product.inci_spelling"]["title"]
    tr = rules(page(CLEANSER, lang="tr"))["product.inci_spelling"]["title"]
    assert en != tr and en and tr


def test_error_and_redirect_pages():
    parse = get_profile("tsoft")
    p404 = apply_rules(parse(b"<html><title>Yok</title></html>", f"{SITE}/x", final_url=f"{SITE}/x", status_code=404, headers={}))
    assert rules(p404)["product.http_status"]["severity"] == "critical"
    moved = apply_rules(parse(CLEANSER.html(), f"{SITE}/old", final_url=CLEANSER.url, status_code=200, headers={}))
    assert rules(moved)["product.http_status"]["severity"] == "major"


# ---- sitemap ----

def test_sitemap_streaming_20k_urls():
    body = ['<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    body += [f"<url><loc>{SITE}/p{i}</loc><lastmod>2026-11-0{1 + i % 9}</lastmod></url>" for i in range(20_000)]
    body.append("</urlset>")
    kind, entries = parse_sitemap_bytes("".join(body).encode())
    assert kind == "urlset" and len(entries) == 20_000
    assert entries[5]["loc"] == f"{SITE}/p5" and entries[5]["lastmod"].startswith("2026-11-0")
    kind_gz, entries_gz = parse_sitemap_bytes(gzip.compress("".join(body).encode()))
    assert len(entries_gz) == 20_000


# ---- fetcher ----

class FakeClock:
    def __init__(self):
        self.t = 0.0

    def __call__(self) -> float:
        return self.t

    async def sleep(self, seconds: float) -> None:
        self.t += seconds


def _fetcher(clock: FakeClock, **kw) -> ProductFetcher:
    start = datetime(2026, 11, 27, 0, 0, tzinfo=timezone.utc)
    opts = FetchOptions(lang="tr", **kw)
    return ProductFetcher(opts, clock=clock, sleep=clock.sleep, now=lambda: start + timedelta(seconds=clock.t))


ROBOTS = "User-agent: *\nDisallow: /ajax.php\n\nUser-agent: Python\nDisallow: /\n"


@respx.mock
async def test_fetcher_respects_robots_and_parses():
    respx.get(f"{SITE}/robots.txt").respond(200, text=ROBOTS)
    respx.get(CLEANSER.url).respond(200, content=CLEANSER.html(), headers={"content-type": "text/html"})
    clock = FakeClock()
    out = await _fetcher(clock).run([CLEANSER.url, f"{SITE}/ajax.php?x=1"])
    assert out["rulesVersion"] == RULES_VERSION and out["stoppedReason"] is None
    by_url = {p["url"]: p for p in out["products"]}
    assert by_url[CLEANSER.url]["gtin"] == CLEANSER.gtin
    assert by_url[f"{SITE}/ajax.php?x=1"]["error"] == "robots_disallowed"
    assert out["stats"]["skippedRobots"] == 1 and out["stats"]["fetched"] == 1


@respx.mock
async def test_fetcher_stops_at_deadline():
    respx.get(f"{SITE}/robots.txt").respond(404)
    respx.get(url__regex=rf"{SITE}/p\d+").respond(200, text="<html><title>x</title></html>")
    clock = FakeClock()
    deadline = datetime(2026, 11, 27, 0, 0, tzinfo=timezone.utc) + timedelta(seconds=2.5)
    out = await _fetcher(clock, rate=1.0, deadline=deadline).run([f"{SITE}/p{i}" for i in range(10)])
    assert out["stoppedReason"] == "deadline"
    assert len(out["products"]) == 3
    assert out["remaining"] == [f"{SITE}/p{i}" for i in range(3, 10)]


@respx.mock
async def test_fetcher_defers_throttled_urls_and_halves_rate():
    respx.get(f"{SITE}/robots.txt").respond(404)
    respx.get(f"{SITE}/a").respond(429, headers={"retry-after": "3"})
    respx.get(f"{SITE}/b").respond(200, text="<html></html>")
    clock = FakeClock()
    f = _fetcher(clock, start_rps=2.0)
    out = await f.run([f"{SITE}/a", f"{SITE}/b"])
    assert out["remaining"] == [f"{SITE}/a"]
    assert [p["url"] for p in out["products"]] == [f"{SITE}/b"]
    assert out["stats"]["throttled"] == 2 and out["stats"]["deferred"] == 1
    assert f.rate.rate == pytest.approx(0.5)
    assert not any(p["findings"] and p["url"].endswith("/a") for p in out["products"])


@respx.mock
async def test_fetcher_stops_after_consecutive_challenges():
    respx.get(f"{SITE}/robots.txt").respond(404)
    respx.get(url__regex=rf"{SITE}/c\d").respond(403, headers={"server": "cloudflare", "cf-mitigated": "challenge"}, text="Just a moment...")
    clock = FakeClock()
    out = await _fetcher(clock).run([f"{SITE}/c{i}" for i in range(6)])
    assert out["stoppedReason"] == "challenged"
    assert out["products"] == []
    assert len(out["remaining"]) == 6


def test_adaptive_rate_grows_when_healthy_and_respects_caps():
    clock = FakeClock()
    rate = AdaptiveRate(1.0, 4.0, increase_every=120, clock=clock)
    for _ in range(5):
        clock.t += 121
        rate.record_success(200)
    assert rate.rate == pytest.approx(3.5)
    clock.t += 121
    rate.record_success(2_000)  # slow window: no increase
    assert rate.rate == pytest.approx(3.5)
    rate.apply_crawl_delay(2)  # robots Crawl-delay: 2 s => at most 0.5/s
    assert rate.rate == pytest.approx(0.5)
    fixed = AdaptiveRate(2.0, 2.0, fixed=True, clock=clock)
    fixed.record_throttle()
    assert fixed.rate == 2.0


def test_challenge_and_retry_after_helpers():
    assert is_challenge(403, {"server": "cloudflare"}, "<title>Just a moment...</title>")
    assert not is_challenge(403, {"server": "nginx"}, "Just a moment")
    now = datetime(2026, 11, 27, tzinfo=timezone.utc)
    assert retry_after_seconds("7", now) == 7
    assert retry_after_seconds("Fri, 27 Nov 2026 00:00:30 GMT", now) == 30


# ---- CLI ----

@respx.mock
def test_cli_fetch_and_bad_input(tmp_path):
    respx.get(f"{SITE}/robots.txt").respond(404)
    respx.get(BABY_LOTION.url).respond(200, content=BABY_LOTION.html())
    urls = tmp_path / "urls.txt"
    urls.write_text(f"{BABY_LOTION.url}\n")
    out = tmp_path / "out.json"
    assert cli_main(["fetch", "--urls-file", str(urls), "--out", str(out), "--lang", "en", "--rate", "5"]) == 0
    data = json.loads(out.read_text())
    assert data["products"][0]["brand"] == "Aquelle"
    urls.write_text("ftp://nope\n")
    assert cli_main(["fetch", "--urls-file", str(urls), "--out", str(out)]) == 2
    with pytest.raises(SystemExit):
        cli_main(["fetch", "--urls-file", str(urls), "--out", str(out), "--rate", "fast"])


@respx.mock
def test_cli_sitemap_not_modified(tmp_path):
    respx.get(f"{SITE}/xml/sitemap/product.xml").respond(304, headers={"etag": '"v1"'})
    out = tmp_path / "s.json"
    assert cli_main(["sitemap", "--url", f"{SITE}/xml/sitemap/product.xml", "--etag", '"v1"', "--out", str(out)]) == 0
    assert json.loads(out.read_text())["notModified"] is True


def test_active_ingredient_wording_is_not_drug_confusion():
    from geo_crawler.products.claims import find_claims, load_lexicon, split_sentences

    lex = load_lexicon()
    rule = lex.cosmetic["drug_confusion"] if isinstance(lex.cosmetic, dict) else None
    if rule is None:
        pytest.skip("lexicon layout differs")
    text = "Formülündeki etken maddeler cildi destekler. İçerikteki Etken Maddelerin Özellikleri: niasinamid."
    assert find_claims(rule, split_sentences(text)) == []
