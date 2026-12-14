"""``geo-products``: product sitemap discovery and product page checks for EchoRank's Catalog Guard.

    geo-products sitemap --url <sitemap> [--etag X] [--last-modified Y] --out sitemap.json
    geo-products fetch --urls-file urls.txt --out products.json --profile tsoft --lang tr \
        [--rate auto|<rps>] [--start-rps 1.0] [--max-rps 4] [--deadline 2026-11-27T00:00:00Z] \
        [--user-agent UA] [--progress]

Output shapes are documented in ``docs/catalog-guard.md``. Exit code 0 also when single pages failed (they carry
``error`` / ``statusCode``); 2 for invalid arguments or unusable input, 1 when the sitemap could not be read at all.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from .fetcher import FetchOptions, ProductFetcher
from .profiles import available_profiles
from .sitemap_products import fetch_product_sitemap
from .brand_site import discover_brand_site, index_brand_site


def _progress(done: int, total: int) -> None:
    print("GEO_PROGRESS " + json.dumps({"stage": "products", "done": done, "total": total}), file=sys.stderr, flush=True)


def _deadline(value: str) -> datetime:
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise argparse.ArgumentTypeError(f"invalid ISO 8601 time: {value!r}") from None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _rate(value: str) -> str | float:
    if value == "auto":
        return value
    try:
        rate = float(value)
    except ValueError:
        raise argparse.ArgumentTypeError("--rate must be 'auto' or a number of requests per second") from None
    if not 0.05 <= rate <= 20:
        raise argparse.ArgumentTypeError("--rate must be between 0.05 and 20")
    return rate


def _write(path: str, data: dict) -> None:
    Path(path).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="geo-products", description="Product sitemap discovery and product page checks")
    sub = ap.add_subparsers(dest="command", required=True)

    sm = sub.add_parser("sitemap", help="stream a product sitemap (or sitemap index) into a URL list")
    sm.add_argument("--url", required=True)
    sm.add_argument("--out", required=True)
    sm.add_argument("--etag")
    sm.add_argument("--last-modified")
    sm.add_argument("--user-agent")

    fe = sub.add_parser("fetch", help="fetch product pages, parse them and run the per-page rules")
    fe.add_argument("--urls-file", required=True)
    fe.add_argument("--out", required=True)
    fe.add_argument("--profile", default="tsoft", choices=available_profiles())
    fe.add_argument("--lang", default="en", choices=["en", "tr"])
    fe.add_argument("--rate", default="auto", type=_rate)
    fe.add_argument("--start-rps", type=float, default=1.0)
    fe.add_argument("--max-rps", type=float, default=4.0)
    fe.add_argument("--deadline", type=_deadline)
    fe.add_argument("--user-agent")
    fe.add_argument("--progress", action="store_true")

    bd = sub.add_parser("brand-discover", help="find and score the official site of a brand")
    bd.add_argument("--brand", required=True)
    bd.add_argument("--out", required=True)
    bd.add_argument("--gtins-file", help="EANs of our products of this brand, one per line")
    bd.add_argument("--candidates", default="", help="comma separated extra candidate domains (e.g. from an LLM search)")
    bd.add_argument("--exclude", default="", help="comma separated hosts never to accept (the shop itself)")
    bd.add_argument("--no-wikidata", action="store_true")
    bd.add_argument("--deadline", type=_deadline)
    bd.add_argument("--user-agent")

    bi = sub.add_parser("brand-index", help="read the product pages of a brand site into comparable records")
    bi.add_argument("--url", required=True)
    bi.add_argument("--out", required=True)
    bi.add_argument("--brand")
    bi.add_argument("--max-pages", type=int, default=300)
    bi.add_argument("--rate", type=float, default=0.5)
    bi.add_argument("--deadline", type=_deadline)
    bi.add_argument("--user-agent")
    return ap


async def _sitemap(args: argparse.Namespace) -> int:
    result = await fetch_product_sitemap(args.url, etag=args.etag, last_modified=args.last_modified, user_agent=args.user_agent)
    _write(args.out, result.to_json())
    if not result.not_modified and not result.urls and result.errors:
        print(f"geo-products: sitemap could not be read ({len(result.errors)} error(s))", file=sys.stderr)
        return 1
    return 0


async def _fetch(args: argparse.Namespace) -> int:
    try:
        urls = [line.strip() for line in Path(args.urls_file).read_text(encoding="utf-8").splitlines()]
    except OSError as exc:
        print(f"geo-products: cannot read --urls-file: {exc}", file=sys.stderr)
        return 2
    urls = [u for u in urls if u and not u.startswith("#")]
    bad = [u for u in urls if not u.startswith(("http://", "https://"))]
    if bad:
        print(f"geo-products: invalid URL(s) in --urls-file: {bad[:3]}", file=sys.stderr)
        return 2
    max_rps = max(0.1, min(args.max_rps, 20.0))
    opts = FetchOptions(profile=args.profile, lang=args.lang, rate=args.rate, start_rps=max(0.1, min(args.start_rps, max_rps)),
                        max_rps=max_rps, deadline=args.deadline, user_agent=args.user_agent)
    fetcher = ProductFetcher(opts, progress=_progress if args.progress else None)
    _write(args.out, await fetcher.run(urls))
    return 0


async def _brand_discover(args: argparse.Namespace) -> int:
    gtins: list[str] = []
    if args.gtins_file:
        try:
            gtins = [g.strip() for g in Path(args.gtins_file).read_text(encoding="utf-8").splitlines() if g.strip()]
        except OSError as exc:
            print(f"geo-products: cannot read --gtins-file: {exc}", file=sys.stderr)
            return 2
    split = lambda v: [x.strip() for x in v.split(",") if x.strip()]  # noqa: E731
    result = await discover_brand_site(args.brand, gtins=gtins, candidates=split(args.candidates), exclude=split(args.exclude),
                                       user_agent=args.user_agent, deadline=args.deadline, use_wikidata=not args.no_wikidata)
    _write(args.out, result)
    return 0


async def _brand_index(args: argparse.Namespace) -> int:
    if not args.url.startswith(("http://", "https://")):
        print("geo-products: --url must be an http(s) URL", file=sys.stderr)
        return 2
    result = await index_brand_site(args.url, brand=args.brand, max_pages=max(1, min(args.max_pages, 5000)),
                                    rps=max(0.1, min(args.rate, 2.0)), deadline=args.deadline, user_agent=args.user_agent)
    _write(args.out, result)
    return 0


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    runner = {"sitemap": _sitemap, "fetch": _fetch, "brand-discover": _brand_discover, "brand-index": _brand_index}[args.command]
    return asyncio.run(runner(args))


if __name__ == "__main__":
    raise SystemExit(main())
