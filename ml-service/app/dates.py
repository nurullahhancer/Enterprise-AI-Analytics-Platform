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

__all__ = ["parse_dates", "is_date_like_ratio", "infer_dayfirst"]

# Yil onde gelen degerler: 2026-01-05, 2026/1/5, 2026-01-05T10:30:00Z ...
# ISO 8601'de sira daima yil-ay-gun'dur, bu yuzden gun-onde yorumu yasaktir.
_ISO_LIKE = r"^\s*\d{4}[-/.]\d{1,2}[-/.]\d{1,2}"

# gg.aa.yyyy / aa/gg/yyyy ailesi: ilk iki bilesen belirsizdir.
_TWO_PART_DATE = r"^\s*(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})"

# Yalnizca saat damgasi ("11:34", "09:15:30"): tarih degil, pandas'in
# bugune tamamlayip serinin sonuna yillarca yapay bosluk ekledigi bicim.
_TIME_ONLY = r"^\s*\d{1,2}:\d{2}(:\d{2})?\s*$"


def infer_dayfirst(text: pd.Series, default: bool = True) -> tuple[bool, str]:
    """Kolonun tamami icin gun-onde mi ay-onde mi oldugunu belirler.

    Tek bir degere bakarak "05.01.2026" cozulemez: 5 Ocak da 1 Mayis da
    olabilir. Ama **kolonun tamamina** bakarak cozulebilir: bir satirda ilk
    bilesen 12'yi asiyorsa o bilesen gundur; ikinci bilesen asiyorsa gun
    ikincidir. Bu, gercek veriyle olculmus bir gerekliliktir — sabit
    `dayfirst=True` ile aa/gg/yyyy bicimli gercek bir perakende dosyasinda
    1000 tarihin 373'u yanlis cozulmus, uc aylik veri on iki aya yayilmisti.

    Hicbir satir ayrim yapmiyorsa (tum bilesenler <= 12) karar verilemez;
    `default` kullanilir. Turkce urunde varsayilan gun-ondedir.
    """
    extracted = text.str.extract(_TWO_PART_DATE)
    if extracted.empty or extracted[0].isna().all():
        return default, "belirsiz_yok"

    first = pd.to_numeric(extracted[0], errors="coerce")
    second = pd.to_numeric(extracted[1], errors="coerce")

    first_exceeds = bool((first > 12).any())
    second_exceeds = bool((second > 12).any())

    if first_exceeds and not second_exceeds:
        return True, "ilk_bilesen_12_asiyor"
    if second_exceeds and not first_exceeds:
        return False, "ikinci_bilesen_12_asiyor"
    if first_exceeds and second_exceeds:
        # Iki bilesen de 12'yi asiyor: kolon tutarsiz. Tek bir yorum tum
        # satirlari dogru cozemez; varsayilana donup kaybi gorunur birakiyoruz.
        return default, "tutarsiz_kolon"
    return default, "ayirt_edilemedi"


def parse_dates(values: pd.Series | pd.Index | list, *, dayfirst_default: bool = True) -> pd.Series:
    """Karisik bicimli tarih serisini cozer; cozulemeyen deger `NaT` olur.

    ISO benzeri degerler daima yil-ay-gun okunur. Geri kalanlarin gun-onde mi
    ay-onde mi oldugu **kolonun tamamina** bakilarak belirlenir; bkz.
    `infer_dayfirst`.
    """
    series = values if isinstance(values, pd.Series) else pd.Series(values)

    # Zaten datetime ise dokunma: yeniden cozmek bilgi kaybettirebilir.
    if pd.api.types.is_datetime64_any_dtype(series):
        return series

    text = series.astype("string")
    # Saat-damgali degerler tarih sayilmaz; pandas bunlari bugune tamamlayarak
    # serinin sonuna buyuk yapay bosluklar ekliyordu (olculdu: gercek bir hisse
    # dosyasinda tek "11:34" satiri 2871 gunluk bosluk uretip duzenlilik
    # skorunu bozuyor ve tahmin tamamen iptal oluyordu).
    time_only_mask = text.str.match(_TIME_ONLY, na=False).fillna(False)
    iso_mask = text.str.match(_ISO_LIKE, na=False).fillna(False).to_numpy(dtype=bool)

    parsed = pd.Series(pd.NaT, index=series.index, dtype="datetime64[ns]")

    # `utc=True` + tz kaldirma: ayni kolonda hem "...Z" hem saat dilimsiz deger
    # bulunabiliyor. Karisik tz'li bir seri pandas'ta object dtype'a duser ve
    # zaman ekseni hesaplari sessizce bozulur. Servis gun bazinda calistigi
    # icin tumunu UTC'ye getirip saat dilimini dusuruyoruz.
    if iso_mask.any():
        iso_parsed = pd.to_datetime(text[iso_mask], errors="coerce", format="mixed", utc=True)
        parsed.loc[iso_mask] = iso_parsed.dt.tz_localize(None)
    restable = (~iso_mask) & (~time_only_mask.to_numpy(dtype=bool))
    if restable.any():
        rest_text = text[restable]
        dayfirst, _reason = infer_dayfirst(rest_text, default=dayfirst_default)
        rest_parsed = pd.to_datetime(
            rest_text, errors="coerce", dayfirst=dayfirst, format="mixed", utc=True
        )
        parsed.loc[restable] = rest_parsed.dt.tz_localize(None)

    return parsed


def is_date_like_ratio(values: pd.Series, threshold: float = 0.7) -> bool:
    """Serinin tarih kolonu sayilip sayilmayacagi."""
    parsed = parse_dates(values)
    return bool(parsed.notna().mean() >= threshold)
