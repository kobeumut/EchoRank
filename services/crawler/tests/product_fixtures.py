"""Synthetic T-Soft storefront product pages for the Catalog Guard tests.

Every store, brand, product, barcode and price here is made up. The markup follows the T-Soft page anatomy that
``geo_crawler.products.profiles.tsoft`` documents (JSON-LD ``@graph``, ``#product-fullbody`` label blocks, price and
stock elements), so the parser is exercised without shipping copies of real shop pages.
"""
from __future__ import annotations

import html
import json
from dataclasses import dataclass, field

SITE = "https://shop.example.com"


def gtin13(first12: str) -> str:
    """Appends the GS1 check digit to 12 digits."""
    total = sum(int(d) * (3 if i % 2 else 1) for i, d in enumerate(first12))
    return first12 + str((10 - total % 10) % 10)


@dataclass
class Product:
    slug: str
    name: str
    brand: str
    gtin: str
    price: float
    category: list[str]
    sections: dict[str, str] = field(default_factory=dict)
    in_stock: bool = True

    @property
    def url(self) -> str:
        return f"{SITE}/{self.slug}"

    def html(self) -> bytes:
        esc = html.escape
        graph = {
            "@context": "https://schema.org",
            "@graph": [
                {"@type": "Organization", "name": "Example Shop", "url": SITE},
                {
                    "@type": "Product", "name": self.name, "image": [f"{SITE}/img/{self.slug}-1.jpg"],
                    "description": self.sections.get("Ürün Özeti", self.name), "sku": self.gtin[-6:],
                    "gtin13": self.gtin, "productID": self.gtin[-5:], "category": " > ".join(self.category),
                    "brand": {"@type": "Brand", "name": self.brand},
                    "aggregateRating": {"@type": "AggregateRating", "ratingValue": "4.6", "reviewCount": "12"},
                    "offers": {
                        "@type": "Offer", "price": f"{self.price:.2f}", "priceCurrency": "TRY", "url": self.url,
                        "availability": "https://schema.org/" + ("InStock" if self.in_stock else "OutOfStock"),
                    },
                },
                {
                    "@type": "BreadcrumbList",
                    "itemListElement": [
                        {"@type": "ListItem", "position": i + 1, "name": c, "item": f"{SITE}/c{i}"}
                        for i, c in enumerate(["Anasayfa", *self.category, self.name])
                    ],
                },
            ],
        }
        body = "".join(f"<p><strong>{esc(label)}:</strong><br>{esc(text)}</p>" for label, text in self.sections.items())
        price = f"{self.price:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
        return f"""<!DOCTYPE html>
<html lang="tr"><head>
<meta charset="utf-8">
<title>{esc(self.name)} | Example Shop</title>
<meta name="description" content="{esc(self.name)} uygun fiyatla Example Shop'ta.">
<link rel="canonical" href="{self.url}">
<meta property="og:image" content="{SITE}/img/{self.slug}-K.jpg">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="1200">
<script type="application/ld+json">{json.dumps(graph, ensure_ascii=False)}</script>
</head><body>
<div id="product-detail">
  <div id="product-left"><div class="product-images-item"><img src="/img/{self.slug}-1.jpg" alt="{esc(self.name)}"></div></div>
  <h1 id="product-title">{esc(self.name)}</h1>
  <a id="brand-title" href="/{esc(self.brand.lower())}">{esc(self.brand)}</a>
  <div class="product-current-price"><span class="price">{price} TL</span></div>
  <div class="in-stock-available{'' if self.in_stock else ' d-none'}">Stokta</div>
  <div class="out-stock-available{' d-none' if self.in_stock else ''}">Tükendi</div>
  <button id="addToCartBtn">Sepete ekle</button>
  <input type="hidden" id="product-stock-status" value="{1 if self.in_stock else 0}">
  <input type="hidden" id="product-barcode-code" value="{self.gtin}">
  <div id="product-features"><div id="product-fullbody">{body}</div></div>
</div>
</body></html>""".encode()


COSMETIC = ["Cilt Bakımı", "Yüz Bakımı"]
SUPPLEMENT = ["Gıda Takviyesi", "Vitaminler"]

# A cleanser whose INCI list has two OCR-style misspellings.
CLEANSER = Product(
    slug="lumora-arindirici-kopuren-temizleyici-473-ml", name="Lumora Arındırıcı Köpüren Temizleyici 473 ml",
    brand="Lumora", gtin=gtin13("869000000101"), price=959.90, category=COSMETIC,
    sections={
        "Ürün Özeti": "Normal ve yağlı ciltler için günlük köpüren temizleyici.",
        "Ürün Faydaları": "Cildi kurutmadan arındırır ve nem bariyerini destekler.",
        "Uygun Cilt Tipi": "Normal ve yağlı ciltler.",
        "Kullanım Şekli": "Nemli cilde uygulayın, köpürtün ve durulayın. Göz çevresine temasından kaçının.",
        "Ürün Bileşimi": "AOUAMATER, GLYCERIN, COCAMIDOPROPYL BETAINE, SODIUM METHYL COCOYL TAURATE, NIACINAMIDE, "
                         "CERAMIDE NP, CERAMIDE AP, CHOLESTEROL, SODIUM HYALURONATE, SODIUM CHLORIDE, CITRIC ACID, "
                         "TETRASODIUM EOTA, PHENOXYETHANOL",
        "Net Miktar": "473 ml",
    },
)
BARRIER_CREAM = Product(
    slug="velnia-bariyer-onarici-bakim-kremi-40-ml", name="Velnia Bariyer Onarıcı Bakım Kremi 40 ml",
    brand="Velnia Derm", gtin=gtin13("869000000102"), price=489.50, category=COSMETIC,
    sections={
        "Ürün Özeti": "Kuru ve hassas ciltler için yatıştırıcı bakım kremi.",
        "Ürün Faydaları": "Cildi nemlendirir ve rahatlatır.",
        "Kullanım Şekli": "Temiz cilde günde iki kez uygulayın.",
        "Ürün Bileşimi": "AQUA / WATER, GLYCERIN, PANTHENOL, BUTYROSPERMUM PARKII BUTTER, DIMETHICONE, "
                         "CETEARYL ALCOHOL, TOCOPHEROL, XANTHAN GUM, CITRIC ACID",
        "Net Miktar": "40 ml",
    },
)
BABY_LOTION = Product(
    slug="aquelle-nemlendirici-bebek-losyonu-200-ml", name="Aquelle Nemlendirici Bebek Losyonu 200 ml",
    brand="Aquelle", gtin=gtin13("869000000103"), price=325.00, category=COSMETIC,
    sections={
        "Ürün Faydaları": "Bebek cildini nemlendirir.",
        "Kullanım Şekli": "Banyodan sonra tüm vücuda uygulayın.",
        "Ürün Bileşimi": "AQUA / WATER, GLYCERIN, PARAFFINUM LIQUIDUM, CETEARYL ALCOHOL, ALLANTOIN, "
                         "SODIUM HYALURONATE, TOCOPHEROL",
        "Net Miktar": "200 ml",
    },
)
ECHINACEA = Product(
    slug="vitaform-ekinezya-60-kapsul", name="Vitaform Ekinezya 60 Kapsül",
    brand="Vitaform", gtin=gtin13("869000000201"), price=279.00, category=SUPPLEMENT,
    sections={
        "Ürün Özeti": "Ekinezya ekstresi içeren takviye edici gıda.",
        "Kullanım Şekli": "Günde 1 kapsül su ile alınız.",
        "İçindekiler": "Ekinezya ekstresi 400 mg, jelatin (kapsül).",
        "Net Miktar": "60 kapsül",
    },
)
B_COMPLEX = Product(
    slug="nutrava-b-vitamin-kompleks-60-tablet", name="Nutrava B Vitamin Kompleks 60 Tablet",
    brand="Nutrava", gtin=gtin13("869000000202"), price=342.75, category=SUPPLEMENT,
    sections={
        "Ürün Özeti": "B grubu vitaminleri içeren takviye edici gıda.",
        "Kullanım Şekli": "Günde 1 tablet yemekle birlikte alınız.",
        "İçindekiler": "B1 vitamini 1,1 mg, B6 vitamini 1,4 mg, B12 vitamini 2,5 µg.",
        "Net Miktar": "60 tablet",
    },
)
PROBIOTIC = Product(
    slug="probiona-probiyotik-takviye-edici-gida-30-cigneme-tablet",
    name="Probiona Probiyotik Takviye Edici Gıda 30 Çiğneme Tableti",
    brand="Probiona", gtin=gtin13("869000000203"), price=410.00, category=SUPPLEMENT,
    sections={
        "Kullanım Şekli": "Günde 1 tablet çiğneyiniz.",
        "İçindekiler": "Lactobacillus acidophilus 1 milyar KOB, sorbitol.",
        "Net Miktar": "30 tablet",
    },
)

ALL = [CLEANSER, BARRIER_CREAM, BABY_LOTION, ECHINACEA, B_COMPLEX, PROBIOTIC]
