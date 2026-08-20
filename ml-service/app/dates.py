"""Tarih cozumleme — bicime gore ayrisan, pandas surumunden bagimsiz.

Neden ayri bir modul
--------------------
Servis boyunca tarihler `pd.to_datetime(..., dayfirst=True, format="mixed")`
ile cozuluyordu. Bu tek ayar iki farkli bicimi ayni anda dogru cozemez:

* pandas 2.2.3 (su anki sabitleme) bu ayarla hem "05.01.2026" hem
  "2026-01-05" degerlerini dogru cozer — ama bu bir tesadüftur, dokumante
  edilmis bir garanti degil.
* pandas 3.0.2 ile ayni ayar ISO tarihleri **yil-gun-ay** okur:
  `pd.to_datetime("2026-01-05", dayfirst=True, format="mixed")` 1 Mayis 2026
  dondurur. Yani surum yukseltmesi, hicbir uyari vermeden butun ISO tarihli
  veri setlerinin zaman eksenini bozar.

Ayrica `dayfirst` bayragi olmadan cagrilan yerler de vardi; orada Turkce
gg.aa.yyyy degerleri ABD bicimi okunuyor, gunu 12'den buyuk olan satirlar
(ornegin "20.01.2026") tamamen dusuyordu.

Cozum
-----
Bayraga degil **degerin bicimine** bakariz. ISO benzeri degerler (yil onde)
gun-onde bayragi olmadan, geri kalan her sey gun-onde bayragiyla cozulur.
Boylece iki bicim de dogru cozulur ve sonuc pandas surumune bagli kalmaz.

Bir tarih iceren hicbir alan `format="mixed"` icin ayrica belirtilmez: her iki
grup kendi icinde tutarli oldugu icin pandas her grubu tek bir bicim olarak
cozebilir; cozemedigi tekil degerler `NaT` olur.
"""

from __future__ import annotations

import pandas as pd

__all__ = ["parse_dates", "is_date_like_ratio"]

# Yil onde gelen degerler: 2026-01-05, 2026/1/5, 2026-01-05T10:30:00Z ...
# ISO 8601'de sira daima yil-ay-gun'dur, bu yuzden gun-onde yorumu yasaktir.
_ISO_LIKE = r"^\s*\d{4}[-/.]\d{1,2}[-/.]\d{1,2}"


def parse_dates(values: pd.Series | pd.Index | list) -> pd.Series:
    """Karisik bicimli tarih serisini cozer; cozulemeyen deger `NaT` olur.

    ISO benzeri degerler yil-ay-gun, digerleri gun-ay-yil kabul edilir.
    """
    series = values if isinstance(values, pd.Series) else pd.Series(values)

    # Zaten datetime ise dokunma: yeniden cozmek bilgi kaybettirebilir.
    if pd.api.types.is_datetime64_any_dtype(series):
        return series

    text = series.astype("string")
    iso_mask = text.str.match(_ISO_LIKE, na=False).fillna(False).to_numpy(dtype=bool)

    parsed = pd.Series(pd.NaT, index=series.index, dtype="datetime64[ns]")

    # `utc=True` + tz kaldirma: ayni kolonda hem "...Z" hem saat dilimsiz deger
    # bulunabiliyor. Karisik tz'li bir seri pandas'ta object dtype'a duser ve
    # zaman ekseni hesaplari sessizce bozulur. Servis gun bazinda calistigi
    # icin tumunu UTC'ye getirip saat dilimini dusuruyoruz.
    if iso_mask.any():
        iso_parsed = pd.to_datetime(text[iso_mask], errors="coerce", format="mixed", utc=True)
        parsed.loc[iso_mask] = iso_parsed.dt.tz_localize(None)
    if (~iso_mask).any():
        rest_parsed = pd.to_datetime(
            text[~iso_mask], errors="coerce", dayfirst=True, format="mixed", utc=True
        )
        parsed.loc[~iso_mask] = rest_parsed.dt.tz_localize(None)

    return parsed


def is_date_like_ratio(values: pd.Series, threshold: float = 0.7) -> bool:
    """Serinin tarih kolonu sayilip sayilmayacagi."""
    parsed = parse_dates(values)
    return bool(parsed.notna().mean() >= threshold)
