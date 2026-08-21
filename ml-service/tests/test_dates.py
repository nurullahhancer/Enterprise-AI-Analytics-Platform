"""`app.dates.parse_dates` icin surum bagimsizlik testleri.

Bu dosya bilerek pandas surumune bagli varsayim yapmaz: ayni testler hem
sabitlenmis 2.2.3 hem de 3.x ile gecmelidir. Eski `dayfirst=True,
format="mixed"` cagrisi pandas 3'te ISO tarihleri yil-gun-ay okudugu icin
buradaki ISO testlerini gecemez.
"""

from __future__ import annotations

import pandas as pd

from app.dates import infer_dayfirst, is_date_like_ratio, parse_dates


def gunler(series: pd.Series) -> list[str]:
    return [("NaT" if pd.isna(value) else value.strftime("%Y-%m-%d")) for value in series]


# ── Turkce gg.aa.yyyy ───────────────────────────────────────────────────────

def test_turkce_nokta_ayracli_tarihler():
    series = pd.Series(["05.01.2026", "06.01.2026", "14.01.2026", "20.01.2026"])
    assert gunler(parse_dates(series)) == ["2026-01-05", "2026-01-06", "2026-01-14", "2026-01-20"]


def test_turkce_slash_ayracli_tarihler():
    series = pd.Series(["05/01/2026", "15/01/2026", "31/12/2026"])
    assert gunler(parse_dates(series)) == ["2026-01-05", "2026-01-15", "2026-12-31"]


def test_gunu_on_ikiden_kucuk_olan_deger_de_gun_onde_okunur():
    # Belirsiz durum: 05.01.2026 hem 5 Ocak hem 1 Mayis olabilir.
    # Turkce urunde dogru yorum 5 Ocak'tir.
    assert gunler(parse_dates(pd.Series(["05.01.2026"]))) == ["2026-01-05"]


# ── ISO ─────────────────────────────────────────────────────────────────────

def test_iso_tarihler_yil_ay_gun_okunur():
    series = pd.Series(["2026-01-05", "2026-01-06", "2026-01-07"])
    assert gunler(parse_dates(series)) == ["2026-01-05", "2026-01-06", "2026-01-07"]


def test_iso_zaman_damgasi_cozulur():
    parsed = parse_dates(pd.Series(["2026-01-05T10:30:00Z", "2026-01-06 23:59:59"]))
    assert parsed.notna().all()
    assert gunler(parsed) == ["2026-01-05", "2026-01-06"]


def test_iso_ayin_on_ikiden_buyuk_gunu_kaymaz():
    # dayfirst bayragi ISO'ya uygulanirsa bu deger NaT olurdu (25. ay yok).
    assert gunler(parse_dates(pd.Series(["2026-01-25"]))) == ["2026-01-25"]


# ── Karisik ────────────────────────────────────────────────────────────────

def test_ayni_kolonda_iki_bicim_birlikte_cozulur():
    series = pd.Series(["2026-01-05", "14.02.2026", "2026-03-20", "25/04/2026"])
    assert gunler(parse_dates(series)) == ["2026-01-05", "2026-02-14", "2026-03-20", "2026-04-25"]


# ── Reddedilmesi gerekenler ────────────────────────────────────────────────

def test_urun_ve_musteri_kodlari_tarih_uretmez():
    series = pd.Series(["URN-100", "Musteri-5", "SIP-3", "Temsilci-17"])
    assert parse_dates(series).isna().all()


def test_bos_ve_eksik_degerler_nat_olur():
    series = pd.Series(["", None, "   ", "abc"])
    assert parse_dates(series).isna().all()


def test_takvim_disi_tarih_nat_olur():
    assert parse_dates(pd.Series(["31.02.2026"])).isna().all()


# ── Davranis sozlesmeleri ──────────────────────────────────────────────────

def test_indeks_korunur():
    series = pd.Series(["05.01.2026", "06.01.2026"], index=[7, 9])
    parsed = parse_dates(series)
    assert list(parsed.index) == [7, 9]


def test_zaten_datetime_olan_seri_degistirilmez():
    series = pd.to_datetime(pd.Series(["2026-01-05", "2026-01-06"]))
    assert parse_dates(series).equals(series)


def test_liste_girdisi_de_kabul_edilir():
    assert gunler(parse_dates(["05.01.2026"])) == ["2026-01-05"]


def test_bos_seri_bos_doner():
    parsed = parse_dates(pd.Series([], dtype="object"))
    assert len(parsed) == 0


def test_tarih_orani_esigi():
    assert is_date_like_ratio(pd.Series(["05.01.2026", "06.01.2026", "07.01.2026", "abc"])) is True
    assert is_date_like_ratio(pd.Series(["abc", "def", "gh", "05.01.2026"])) is False


# ── Eski davranisin somut hatasi ───────────────────────────────────────────

def test_ayni_rakamlar_bicime_gore_ters_anlama_gelir():
    """Tek bir `dayfirst` bayraginin neden yetmedigini sabitler.

    "2026-05-01" ISO'dur ve 1 Mayis demektir. "05.01.2026" Turkce'dir ve
    5 Ocak demektir. Rakamlar ayni, anlam ters. Tek bayrakla ikisi ayni anda
    dogru cozulemez; bu yuzden karar bayraga degil bicime bakilarak verilir.
    """
    assert gunler(parse_dates(pd.Series(["2026-05-01"]))) == ["2026-05-01"]
    assert gunler(parse_dates(pd.Series(["05.01.2026"]))) == ["2026-01-05"]
    assert gunler(parse_dates(pd.Series(["2026-05-01", "05.01.2026"]))) == ["2026-05-01", "2026-01-05"]


# ── Zorlu indeks durumlari ─────────────────────────────────────────────────

def test_tekrarli_indeks_bozulmaz():
    # Filtrelenmis/birlestirilmis cerceve kolonlarinda indeks tekil olmayabilir.
    series = pd.Series(["2026-01-05", "14.02.2026", "2026-03-20"], index=[0, 0, 1])
    assert gunler(parse_dates(series)) == ["2026-01-05", "2026-02-14", "2026-03-20"]


def test_bosluklu_indeks_bozulmaz():
    frame = pd.DataFrame({"t": ["2026-01-05", "abc", "14.02.2026", "25/04/2026"]})
    filtered = frame[frame["t"] != "abc"]["t"]
    assert list(filtered.index) == [0, 2, 3]
    parsed = parse_dates(filtered)
    assert list(parsed.index) == [0, 2, 3]
    assert gunler(parsed) == ["2026-01-05", "2026-02-14", "2026-04-25"]


def test_sadece_iso_ve_sadece_turkce_yollari_ayri_ayri_calisir():
    assert gunler(parse_dates(pd.Series(["2026-01-05"]))) == ["2026-01-05"]
    assert gunler(parse_dates(pd.Series(["05.01.2026"]))) == ["2026-01-05"]


def test_sayisal_seri_tarih_uretmez():
    # Cıplak sayilar tarih degildir; epoch tahmini yapilmaz.
    assert parse_dates(pd.Series([1, 2, 3])).isna().all()


def test_saat_dilimli_ve_dilimsiz_karisik_kolon_object_dtype_uretmez():
    parsed = parse_dates(pd.Series(["2026-01-05T10:30:00+03:00", "2026-01-06 08:00:00"]))
    assert pd.api.types.is_datetime64_any_dtype(parsed)
    assert parsed.notna().all()


# ── Kolon duzeyinde bicim tespiti ──────────────────────────────────────────
#
# Gercek veriyle olculdu: yaygin bir perakende veri seti aa/gg/yyyy bicimindeydi.
# Sabit `dayfirst=True` ile 1000 tarihin 373'u yanlis cozuldu ve uc aylik veri
# on iki aya yayildi. Tek bir degere bakarak "1/5/2019" cozulemez; kolonun
# tamamina bakarak cozulebilir.

def test_amerikan_bicimli_kolon_ay_onde_okunur():
    # 2. bilesen 12'yi asiyor => gun ikinci sirada.
    series = pd.Series(["1/5/2019", "3/8/2019", "1/27/2019", "2/20/2019"])
    assert gunler(parse_dates(series)) == ["2019-01-05", "2019-03-08", "2019-01-27", "2019-02-20"]


def test_turkce_bicimli_kolon_gun_onde_okunur():
    # 1. bilesen 12'yi asiyor => gun ilk sirada.
    series = pd.Series(["5/1/2019", "8/3/2019", "27/1/2019", "20/2/2019"])
    assert gunler(parse_dates(series)) == ["2019-01-05", "2019-03-08", "2019-01-27", "2019-02-20"]


def test_ayirt_edilemeyen_kolon_varsayilana_duser():
    # Hicbir bilesen 12'yi asmiyor: karar verilemez, Turkce varsayilan gecerli.
    series = pd.Series(["05.01.2026", "06.02.2026"])
    assert gunler(parse_dates(series)) == ["2026-01-05", "2026-02-06"]
    assert gunler(parse_dates(series, dayfirst_default=False)) == ["2026-05-01", "2026-06-02"]


def test_karar_gerekcesi_bildirilir():
    assert infer_dayfirst(pd.Series(["1/27/2019"]).astype("string")) == (False, "ikinci_bilesen_12_asiyor")
    assert infer_dayfirst(pd.Series(["27/1/2019"]).astype("string")) == (True, "ilk_bilesen_12_asiyor")
    assert infer_dayfirst(pd.Series(["05.01.2026"]).astype("string")) == (True, "ayirt_edilemedi")
    assert infer_dayfirst(pd.Series(["abc"]).astype("string")) == (True, "belirsiz_yok")


def test_tutarsiz_kolonda_varsayilana_donulur():
    # Hem "27/1" hem "1/27" iceren kolon tutarsizdir; tek yorum hepsini
    # dogru cozemez. Sessizce rastgele secmek yerine varsayilana donuyoruz.
    decision, reason = infer_dayfirst(pd.Series(["27/1/2019", "1/27/2019"]).astype("string"))
    assert reason == "tutarsiz_kolon"
    assert decision is True


def test_iso_kolon_tespitten_etkilenmez():
    # ISO degerler ayri yoldan gecer; ayni kolonda aa/gg/yyyy olsa bile bozulmaz.
    series = pd.Series(["2019-01-25", "1/27/2019"])
    assert gunler(parse_dates(series)) == ["2019-01-25", "2019-01-27"]
