"""Storefront parsing profiles. A profile turns one fetched HTML page into a :class:`~..model.ProductPage`.

Register a new profile by adding a module with ``PROFILE = "<name>"`` and ``parse(html, url, *, final_url,
status_code, headers)`` and listing it in ``_PROFILES``.
"""
from __future__ import annotations

from typing import Callable, Protocol

from ..model import ProductPage
from . import tsoft


class ProfileParser(Protocol):
    def __call__(self, html: str | bytes, url: str, *, final_url: str | None = None, status_code: int | None = 200,
                 headers: dict[str, str] | None = None) -> ProductPage: ...


_PROFILES: dict[str, Callable[..., ProductPage]] = {tsoft.PROFILE: tsoft.parse}


def available_profiles() -> list[str]:
    return sorted(_PROFILES)


def get_profile(name: str) -> ProfileParser:
    try:
        return _PROFILES[name]
    except KeyError:
        raise ValueError(f"unknown product profile {name!r} (available: {', '.join(available_profiles())})") from None


def register_profile(name: str, parser: Callable[..., ProductPage]) -> None:
    _PROFILES[name] = parser
