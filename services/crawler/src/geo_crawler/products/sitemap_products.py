"""Streaming product sitemap reader (``urlset`` with ``image:image`` entries, or a ``sitemapindex``).

Large product sitemaps (T-Soft's ``/xml/sitemap/product.xml`` is ~9 MB with ~18.5k URLs) are parsed incrementally
while they download: ``lxml``'s pull parser receives the body chunk by chunk and every finished ``<url>`` element is
cleared, so memory stays bounded regardless of the file size. Gzipped sitemaps are inflated on the fly.
"""
from __future__ import annotations

import zlib
from dataclasses import dataclass, field
from typing import Any, BinaryIO, Iterable, Iterator

import httpx
from lxml import etree

from ..netguard import guarded_async_client

DEFAULT_MAX_BYTES = 60_000_000      # sitemaps may be 50 MB uncompressed; leave headroom for XML overhead
DEFAULT_MAX_URLS = 200_000
DEFAULT_MAX_CHILDREN = 50
CHUNK = 64 * 1024


def _local(tag: Any) -> str:
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


@dataclass
class SitemapResult:
    not_modified: bool = False
    etag: str | None = None
    last_modified: str | None = None
    status: int | None = None
    kind: str | None = None                      # "urlset" | "sitemapindex"
    urls: list[dict[str, Any]] = field(default_factory=list)   # {loc, lastmod, images}
    sitemaps: list[str] = field(default_factory=list)          # children of a sitemap index
    truncated: bool = False
    errors: list[str] = field(default_factory=list)

    def to_json(self, *, include_images: bool = False) -> dict[str, Any]:
        return {
            "notModified": self.not_modified, "etag": self.etag, "lastModified": self.last_modified,
            "urls": [u if include_images else {"loc": u["loc"], "lastmod": u["lastmod"]} for u in self.urls],
        }


class SitemapStreamParser:
    """Feed bytes in, get ``{loc, lastmod, images}`` entries out (bounded memory)."""

    def __init__(self, *, max_urls: int = DEFAULT_MAX_URLS):
        self._parser = etree.XMLPullParser(events=("start", "end"), recover=True, resolve_entities=False,
                                           no_network=True, huge_tree=False)
        self._inflate: Any = None
        self._first = True
        self.kind: str | None = None
        self.max_urls = max_urls
        self.count = 0
        self.truncated = False

    def feed(self, chunk: bytes) -> Iterator[dict[str, Any]]:
        if self._first and chunk:
            self._first = False
            if chunk[:2] == b"\x1f\x8b":
                self._inflate = zlib.decompressobj(16 + zlib.MAX_WBITS)
        if self._inflate is not None:
            chunk = self._inflate.decompress(chunk)
        if chunk:
            self._parser.feed(chunk)
        yield from self._drain()

    def close(self) -> Iterator[dict[str, Any]]:
        if self._inflate is not None:
            rest = self._inflate.flush()
            if rest:
                self._parser.feed(rest)
        try:
            self._parser.close()
        except etree.XMLSyntaxError:
            pass
        yield from self._drain()

    def _drain(self) -> Iterator[dict[str, Any]]:
        for event, elem in self._parser.read_events():
            name = _local(elem.tag)
            if event == "start":
                if self.kind is None and name in ("urlset", "sitemapindex"):
                    self.kind = name
                continue
            if name not in ("url", "sitemap"):
                continue
            entry = self._entry(elem)
            elem.clear(keep_tail=False)
            parent = elem.getparent()
            if parent is not None:
                while elem.getprevious() is not None:
                    del parent[0]
            if entry is None:
                continue
            if self.count >= self.max_urls:
                self.truncated = True
                continue
            self.count += 1
            yield entry

    @staticmethod
    def _entry(elem: Any) -> dict[str, Any] | None:
        loc = lastmod = None
        images: list[str] = []
        for child in elem:
            name = _local(child.tag)
            if name == "loc" and child.text:
                loc = child.text.strip()
            elif name == "lastmod" and child.text:
                lastmod = child.text.strip()
            elif name == "image":
                for sub in child:
                    if _local(sub.tag) == "loc" and sub.text:
                        images.append(sub.text.strip())
        if not loc:
            return None
        return {"loc": loc, "lastmod": lastmod, "images": images}


def iter_sitemap_chunks(chunks: Iterable[bytes], *, max_urls: int = DEFAULT_MAX_URLS) -> Iterator[dict[str, Any]]:
    parser = SitemapStreamParser(max_urls=max_urls)
    for chunk in chunks:
        yield from parser.feed(chunk)
    yield from parser.close()


def iter_sitemap_file(fh: BinaryIO, *, max_urls: int = DEFAULT_MAX_URLS) -> Iterator[dict[str, Any]]:
    """Stream entries from an open binary file (plain or gzipped)."""
    return iter_sitemap_chunks(iter(lambda: fh.read(CHUNK), b""), max_urls=max_urls)


def parse_sitemap_bytes(content: bytes, *, max_urls: int = DEFAULT_MAX_URLS) -> tuple[str | None, list[dict[str, Any]]]:
    parser = SitemapStreamParser(max_urls=max_urls)
    entries = list(parser.feed(content)) + list(parser.close())
    return parser.kind, entries


async def _fetch_one(client: httpx.AsyncClient, url: str, result: SitemapResult, headers: dict[str, str], *,
                     max_bytes: int, max_urls: int) -> tuple[str | None, list[dict[str, Any]]]:
    parser = SitemapStreamParser(max_urls=max_urls)
    entries: list[dict[str, Any]] = []
    async with client.stream("GET", url, headers=headers) as resp:
        if result.status is None:
            result.status = resp.status_code
            result.etag = resp.headers.get("etag")
            result.last_modified = resp.headers.get("last-modified")
        if resp.status_code == 304:
            result.not_modified = True
            return None, []
        if resp.status_code != 200:
            result.errors.append(f"{url}: HTTP {resp.status_code}")
            return None, []
        received = 0
        async for chunk in resp.aiter_bytes(CHUNK):
            received += len(chunk)
            if received > max_bytes:
                result.truncated = True
                result.errors.append(f"{url}: body larger than {max_bytes} bytes, truncated")
                break
            entries.extend(parser.feed(chunk))
    entries.extend(parser.close())
    if parser.truncated:
        result.truncated = True
    return parser.kind, entries


async def fetch_product_sitemap(url: str, *, etag: str | None = None, last_modified: str | None = None,
                                client: httpx.AsyncClient | None = None, user_agent: str | None = None,
                                timeout: float = 60.0, max_bytes: int = DEFAULT_MAX_BYTES,
                                max_urls: int = DEFAULT_MAX_URLS,
                                max_children: int = DEFAULT_MAX_CHILDREN) -> SitemapResult:
    """Download and stream-parse a product sitemap; a sitemap index is followed one level (children on any host
    pass the SSRF guard). ``etag`` / ``last_modified`` become ``If-None-Match`` / ``If-Modified-Since``; a 304 answer
    returns ``not_modified=True`` with no URLs."""
    from ..crawler import DEFAULT_UA

    own = client is None
    if client is None:
        client = guarded_async_client(follow_redirects=True, timeout=timeout,
                                      headers={"User-Agent": user_agent or DEFAULT_UA,
                                               "Accept": "application/xml,text/xml;q=0.9,*/*;q=0.5"})
    result = SitemapResult()
    try:
        conditional: dict[str, str] = {}
        if etag:
            conditional["If-None-Match"] = etag
        if last_modified:
            conditional["If-Modified-Since"] = last_modified
        kind, entries = await _fetch_one(client, url, result, conditional, max_bytes=max_bytes, max_urls=max_urls)
        result.kind = kind
        if kind == "sitemapindex":
            result.sitemaps = [e["loc"] for e in entries]
            seen: set[str] = set()
            for child in result.sitemaps[:max_children]:
                if len(result.urls) >= max_urls:
                    result.truncated = True
                    break
                child_result = SitemapResult(status=0)  # status set: child headers do not overwrite the index's
                try:
                    _, child_entries = await _fetch_one(client, child, child_result, {},
                                                        max_bytes=max_bytes, max_urls=max_urls - len(result.urls))
                except httpx.HTTPError as exc:
                    result.errors.append(f"{child}: {type(exc).__name__}: {exc}")
                    continue
                result.errors.extend(child_result.errors)
                result.truncated = result.truncated or child_result.truncated
                for e in child_entries:
                    if e["loc"] not in seen:
                        seen.add(e["loc"])
                        result.urls.append(e)
        else:
            seen = set()
            for e in entries:
                if e["loc"] not in seen:
                    seen.add(e["loc"])
                    result.urls.append(e)
    finally:
        if own:
            await client.aclose()
    if result.not_modified:
        result.etag = result.etag or etag
        result.last_modified = result.last_modified or last_modified
    return result
