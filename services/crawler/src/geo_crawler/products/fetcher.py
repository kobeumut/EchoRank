"""Polite product-page fetcher for ``geo-products fetch``.

Reads product pages the way a search bot does: robots.txt per origin (including ``Crawl-delay``), the SSRF-guarded
client, a bounded body, and an adaptive request rate:

* start at ``start_rps`` (default 1/s), add ``step`` every ``increase_every`` seconds while the p95 latency stays
  under ``p95_ms`` and nothing was throttled, never above ``max_rps`` or the robots crawl-delay;
* halve on 429 / 503 / timeouts / bot challenges and honour ``Retry-After``;
* stop with ``stoppedReason="challenged"`` after ``max_challenges`` consecutive challenges and with
  ``"deadline"`` when the next request would start after ``deadline``.

Transient failures (timeouts, connection errors, 429/503, challenges) are not reported as product results: the URL
goes to ``remaining`` and is retried in the next window, so a slow night never produces "page is down" findings.
Clock, sleep and wall time are injectable so the tests run instantly.
"""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

import httpx

from ..netguard import BlockedTargetError, guarded_async_client
from ..sitemap import RobotsInfo, fetch_robots
from ..scoring.product import RULES_VERSION, apply_rules
from .model import ProductPage
from .profiles import get_profile

Clock = Callable[[], float]
Sleep = Callable[[float], Awaitable[None]]
Now = Callable[[], datetime]
Progress = Callable[[int, int], None]

MIN_RPS = 0.1


@dataclass
class FetchOptions:
    profile: str = "tsoft"
    lang: str = "en"
    rate: str | float = "auto"
    start_rps: float = 1.0
    max_rps: float = 4.0
    step: float = 0.5
    increase_every: float = 120.0
    p95_ms: float = 800.0
    deadline: datetime | None = None
    user_agent: str | None = None
    timeout: float = 20.0
    max_body_bytes: int = 5_000_000
    max_challenges: int = 3
    retries: int = 1
    max_retry_after: float = 120.0


class AdaptiveRate:
    """AIMD request rate (requests per second)."""

    def __init__(self, start: float, max_rps: float, *, fixed: bool = False, step: float = 0.5,
                 increase_every: float = 120.0, p95_ms: float = 800.0, clock: Clock = time.monotonic):
        self.max_rps = max(MIN_RPS, max_rps)
        self.fixed = fixed
        self.step = step
        self.increase_every = increase_every
        self.p95_ms = p95_ms
        self.clock = clock
        self.cap = self.max_rps
        self.rate = min(max(MIN_RPS, start), self.cap)
        self._window_start = clock()
        self._latencies: list[float] = []
        self._throttled = False

    def apply_crawl_delay(self, delay: float | None) -> None:
        if delay and delay > 0:
            self.cap = min(self.cap, max(MIN_RPS, 1.0 / delay))
            self.rate = min(self.rate, self.cap)

    def record_success(self, latency_ms: float) -> None:
        if self.fixed:
            return
        self._latencies.append(latency_ms)
        if self.clock() - self._window_start < self.increase_every:
            return
        if not self._throttled and self._latencies and self.p95() < self.p95_ms:
            self.rate = min(self.cap, self.rate + self.step)
        self._reset()

    def record_throttle(self) -> None:
        if self.fixed:
            return
        self.rate = max(MIN_RPS, self.rate / 2)
        self._throttled = True
        self._reset(keep_throttle=True)

    def p95(self) -> float:
        if not self._latencies:
            return 0.0
        ordered = sorted(self._latencies)
        return ordered[min(len(ordered) - 1, int(round(0.95 * (len(ordered) - 1))))]

    def _reset(self, keep_throttle: bool = False) -> None:
        self._window_start = self.clock()
        self._latencies = []
        if not keep_throttle:
            self._throttled = False


class Pacer:
    """Spaces request starts by 1/rate seconds; refuses slots past the deadline."""

    def __init__(self, rate: AdaptiveRate, *, clock: Clock = time.monotonic, sleep: Sleep = asyncio.sleep):
        self.rate = rate
        self.clock = clock
        self.sleep = sleep
        self.next_at = clock()

    def backoff(self, seconds: float) -> None:
        self.next_at = max(self.next_at, self.clock() + max(0.0, seconds))

    async def wait(self, deadline_ts: float | None) -> bool:
        now = self.clock()
        slot = max(now, self.next_at)
        if deadline_ts is not None and slot >= deadline_ts:
            return False
        if slot > now:
            await self.sleep(slot - now)
        self.next_at = slot + 1.0 / self.rate.rate
        return True


def retry_after_seconds(value: str | None, now: datetime) -> float | None:
    if not value:
        return None
    value = value.strip()
    if value.isdigit():
        return float(value)
    try:
        when = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return max(0.0, (when - now).total_seconds())


_CHALLENGE_MARKERS = ("cf-chl", "challenge-platform", "cf_chl_opt", "just a moment", "attention required",
                      "checking your browser")


def is_challenge(status: int, headers: httpx.Headers | dict[str, str], body_head: str) -> bool:
    h = {k.lower(): v for k, v in dict(headers).items()}
    if h.get("cf-mitigated", "").lower() == "challenge":
        return True
    if status in (403, 429, 503) and "cloudflare" in h.get("server", "").lower():
        head = body_head.lower()
        return any(m in head for m in _CHALLENGE_MARKERS)
    return False


@dataclass
class _Stats:
    requested: int = 0
    fetched: int = 0
    failed: int = 0
    skippedRobots: int = 0
    deferred: int = 0
    requests: int = 0
    challenges: int = 0
    throttled: int = 0
    timeouts: int = 0


@dataclass
class _Attempt:
    kind: str                       # "ok" | "transient" | "challenge" | "error"
    status: int | None = None
    final_url: str | None = None
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""
    error: str | None = None
    retry_after: float | None = None


class ProductFetcher:
    def __init__(self, options: FetchOptions, *, client: httpx.AsyncClient | None = None,
                 clock: Clock = time.monotonic, sleep: Sleep = asyncio.sleep,
                 now: Now = lambda: datetime.now(timezone.utc), progress: Progress | None = None):
        from ..crawler import DEFAULT_UA

        self.opts = options
        self.user_agent = options.user_agent or DEFAULT_UA
        self._client = client
        self._owns_client = client is None
        self.clock = clock
        self.sleep = sleep
        self.now = now
        self.progress = progress
        fixed = options.rate != "auto"
        start = float(options.rate) if fixed else options.start_rps
        self.rate = AdaptiveRate(start, options.max_rps if not fixed else max(float(options.rate), MIN_RPS), fixed=fixed,
                                 step=options.step, increase_every=options.increase_every, p95_ms=options.p95_ms, clock=clock)
        self.pacer = Pacer(self.rate, clock=clock, sleep=sleep)
        self.parse = get_profile(options.profile)
        self._robots: dict[str, RobotsInfo] = {}

    async def _client_or_new(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = guarded_async_client(
                follow_redirects=True, timeout=self.opts.timeout,
                headers={"User-Agent": self.user_agent, "Accept": "text/html,application/xhtml+xml",
                         "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.6"},
            )
        return self._client

    def _deadline_ts(self) -> float | None:
        if self.opts.deadline is None:
            return None
        remaining = (self.opts.deadline - self.now()).total_seconds()
        return self.clock() + remaining

    async def _robots_for(self, client: httpx.AsyncClient, url: str) -> RobotsInfo:
        parts = urlsplit(url)
        origin = f"{parts.scheme}://{parts.netloc}"
        info = self._robots.get(origin)
        if info is None:
            info = await fetch_robots(client, origin + "/")
            self._robots[origin] = info
            self.rate.apply_crawl_delay(info.crawl_delay)
        return info

    async def _get(self, client: httpx.AsyncClient, url: str) -> tuple[_Attempt, float]:
        started = self.clock()
        try:
            async with client.stream("GET", url) as resp:
                latency_ms = (self.clock() - started) * 1000
                chunks: list[bytes] = []
                size = 0
                async for chunk in resp.aiter_bytes():
                    size += len(chunk)
                    if size > self.opts.max_body_bytes:
                        break
                    chunks.append(chunk)
                body = b"".join(chunks)
                headers = {k.lower(): v for k, v in resp.headers.items()}
                status = resp.status_code
                final_url = str(resp.url)
        except httpx.TimeoutException:
            return _Attempt("transient", error="timeout"), (self.clock() - started) * 1000
        except BlockedTargetError:
            return _Attempt("error", error="blocked_target"), 0.0
        except httpx.HTTPError as exc:
            return _Attempt("transient", error=type(exc).__name__), (self.clock() - started) * 1000
        head = body[:4096].decode("utf-8", "replace")
        if is_challenge(status, headers, head):
            return _Attempt("challenge", status=status, headers=headers), latency_ms
        if status in (429, 503):
            return _Attempt("transient", status=status, headers=headers, error=f"http_{status}",
                            retry_after=retry_after_seconds(headers.get("retry-after"), self.now())), latency_ms
        return _Attempt("ok", status=status, final_url=final_url, headers=headers, body=body), latency_ms

    def _record(self, url: str, attempt: _Attempt) -> dict[str, Any]:
        fetched_at = self.now().isoformat().replace("+00:00", "Z")
        if attempt.kind == "error":
            page = ProductPage(url=url, error=attempt.error, fetched_at=fetched_at)
            apply_rules(page, lang=self.opts.lang)
            return page.to_record()
        try:
            page = self.parse(attempt.body, url, final_url=attempt.final_url, status_code=attempt.status,
                              headers=attempt.headers)
        except Exception as exc:  # a broken page must not stop the batch
            page = ProductPage(url=url, final_url=attempt.final_url, status_code=attempt.status,
                               error=f"parse_error: {type(exc).__name__}")
        page.fetched_at = fetched_at
        apply_rules(page, lang=self.opts.lang)
        return page.to_record()

    def _robots_record(self, url: str) -> dict[str, Any]:
        page = ProductPage(url=url, error="robots_disallowed", fetched_at=self.now().isoformat().replace("+00:00", "Z"))
        record = page.to_record()
        record["score"] = None
        record["findings"] = []
        return record

    async def run(self, urls: list[str]) -> dict[str, Any]:
        stats = _Stats(requested=len(urls))
        products: list[dict[str, Any]] = []
        remaining: list[str] = []
        stopped: str | None = None
        consecutive_challenges = 0
        started = self.clock()
        client = await self._client_or_new()
        try:
            queue = list(dict.fromkeys(urls))
            i = 0
            while i < len(queue):
                url = queue[i]
                robots = await self._robots_for(client, url)
                if not robots.can_fetch(url, self.user_agent):
                    products.append(self._robots_record(url))
                    stats.skippedRobots += 1
                    i += 1
                    self._tick(len(products), len(queue))
                    continue
                attempt: _Attempt | None = None
                for try_no in range(self.opts.retries + 1):
                    if not await self.pacer.wait(self._deadline_ts()):
                        stopped = "deadline"
                        break
                    stats.requests += 1
                    attempt, latency_ms = await self._get(client, url)
                    if attempt.kind == "ok" or attempt.kind == "error":
                        self.rate.record_success(latency_ms)
                        break
                    self.rate.record_throttle()
                    stats.throttled += 1
                    if attempt.error == "timeout":
                        stats.timeouts += 1
                    if attempt.kind == "challenge":
                        stats.challenges += 1
                        break
                    if attempt.retry_after is not None:
                        self.pacer.backoff(min(attempt.retry_after, self.opts.max_retry_after))
                if stopped:
                    remaining.extend(queue[i:])
                    break
                assert attempt is not None
                if attempt.kind == "challenge":
                    consecutive_challenges += 1
                    if consecutive_challenges >= self.opts.max_challenges:
                        stopped = "challenged"
                        remaining.extend(queue[i:])
                        break
                    remaining.append(url)
                    stats.deferred += 1
                    i += 1
                    continue
                consecutive_challenges = 0
                if attempt.kind == "transient":
                    remaining.append(url)
                    stats.deferred += 1
                    i += 1
                    continue
                record = self._record(url, attempt)
                products.append(record)
                if record.get("error") or (record.get("statusCode") or 0) >= 400:
                    stats.failed += 1
                else:
                    stats.fetched += 1
                i += 1
                self._tick(len(products), len(queue))
        finally:
            if self._owns_client and self._client is not None:
                await self._client.aclose()
                self._client = None
        elapsed = max(1e-6, self.clock() - started)
        stats_dict = stats.__dict__.copy()
        stats_dict.update(
            avgRps=round(stats.requests / elapsed, 3) if stats.requests and elapsed >= 1 else round(self.rate.rate, 3),
            finalRps=round(self.rate.rate, 3),
            durationMs=int(elapsed * 1000),
        )
        return {
            "version": 1, "profile": self.opts.profile, "rulesVersion": RULES_VERSION, "lang": self.opts.lang,
            "stats": stats_dict, "stoppedReason": stopped, "remaining": remaining, "products": products,
        }

    def _tick(self, done: int, total: int) -> None:
        if self.progress:
            self.progress(done, total)
