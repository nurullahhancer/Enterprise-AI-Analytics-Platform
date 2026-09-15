"""SKU bazında talep planlama.

Tek bir hedef kolonu tahmin etmekle, yüzlerce ürünün her biri için "kaç adet
tutmalıyım" sorusunu yanıtlamak farklı işlerdir. Bu modül ikincisini yapar.

**Yöntem talep karakterine göre seçilir, hıza göre değil.** Ölçüldü: gerçek bir
SKU veri setinde (811 ürün, 52 hafta) ürünlerin 810'u `intermittent` çıkıyor. O
serilerde per-dönem nokta tahmini karar için uygun bir çıktı DEĞİLDİR — hatayı
minimize eden tahmin medyandır, dönemlerin çoğu sıfırsa medyan da sıfırdır.
"Her hafta 0 sat" tahmini doğrudur ve işe yaramaz.

Doğru çıktı ufuk boyunca TOPLAM talep ve onu karşılayan servis seviyesidir; o
da geçmiş pencerelerin ampirik dağılımından gelir, model kurmadan. Bu aynı
zamanda 5000 kat hızlıdır (811 ürün için 199 ms, tam motorla 18 dakika) ama
seçim sebebi bu değil — sebep, aralıklı talepte doğru sorunun bu olması.

Tam tahmin motoru (`predict_history_v7`) tek seri için hâlâ doğru araçtır ve
`/predict` ucundan erişilebilir; burada SKU başına çağrılmaz.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import pandas as pd

from app.dates import parse_dates
from app.forecasting_v7 import (
    _demand_pattern,
    _horizon_total_historical_coverage,
    coerce_numeric_series,
)

# Tek istekte işlenecek en fazla SKU. Ucuz yol SKU başına ~0.25 ms olduğu için
# bu sınır hesap maliyeti değil, yanıt boyutu ve okunabilirlik içindir.
MAX_SKUS = 2_000

# Bir SKU'nun analiz edilebilmesi için gereken en az dönem sayısı. Ufuk
# uzunluğunun dört katı: `_horizon_total_historical_coverage` en az dört bağımsız
# pencere ister, altında quantile pratikte gözlenen maksimuma dönüşür.
MIN_PERIODS_MULTIPLIER = 4

# Eğilim eşiği: son yarı ile önceki yarının pencere toplamları arasında bu
# orandan fazla fark varsa, geçmiş dağılım geleceği temsil etmiyor demektir.
#
# Ampirik dağılım DURAĞANLIK varsayar. Aralıklı talepte bu genellikle makuldür,
# ama büyüyen ya da sönen bir üründe geçmiş pencereler sistematik olarak yanlış
# taraftan bakar. Varsayım sessizce taşınmaz: eşiği aşan üründe seviye
# düzeltilir ve durum kullanıcıya yazılır.
_TREND_WARNING_RATIO = 0.35


def _trend_shift(window_totals: np.ndarray) -> float | None:
    """Pencere toplamlarının son yarısı ile ilk yarısı arasındaki oransal fark."""
    if len(window_totals) < 6:
        return None
    midpoint = len(window_totals) // 2
    earlier = float(np.mean(window_totals[:midpoint]))
    recent = float(np.mean(window_totals[midpoint:]))
    if abs(earlier) <= 1e-9:
        return None
    shift = (recent - earlier) / abs(earlier)
    return shift if math.isfinite(shift) else None


def _series_for_sku(frame: pd.DataFrame, frequency: str) -> pd.Series | None:
    """Bir SKU'nun dönem bazlı talep serisi; eksik dönemler sıfırla doldurulur.

    Sıfır doldurma burada savunulabilir çünkü girdi İŞLEM satırlarıdır: bir
    ürünün satır bulunmayan haftası, veri eksikliği değil "o hafta satılmadı"
    demektir. (Zaten toplulaştırılmış bir veri setinde bu varsayım geçmezdi;
    `forecasting_v7._regularize_additive_series` aynı ayrımı yapar.)
    """
    grouped = frame.groupby("_period")["_quantity"].sum().sort_index()
    if grouped.empty:
        return None
    full_index = pd.date_range(grouped.index.min(), grouped.index.max(), freq=frequency)
    if len(full_index) == 0:
        return None
    return grouped.reindex(full_index, fill_value=0.0)


def analyze_sku_demand(
    rows: list[dict[str, Any]],
    sku_column: str,
    date_column: str,
    quantity_column: str,
    periods: int = 8,
    frequency: str = "W-MON",
    coverage_target: float = 0.95,
) -> dict[str, Any]:
    """Her SKU için ufuk boyunca beklenen talep ve servis seviyesi miktarı.

    Reddetmek, uydurmaktan iyidir: yeterli geçmişi olmayan SKU sayı almaz,
    sebebi yazılır ve kaç ürünün bu durumda olduğu raporlanır.
    """
    periods = max(1, int(periods))
    frame = pd.DataFrame(rows)
    for column in (sku_column, date_column, quantity_column):
        if column not in frame.columns:
            return {
                "status": "rejected",
                "reason": f"'{column}' kolonu veri setinde yok.",
                "items": [],
            }

    frame["_period"] = parse_dates(frame[date_column])
    frame["_quantity"] = coerce_numeric_series(frame[quantity_column])
    frame["_sku"] = frame[sku_column].astype(str).str.strip()
    usable = frame.dropna(subset=["_period", "_quantity"])
    dropped_rows = int(len(frame) - len(usable))
    if usable.empty:
        return {
            "status": "rejected",
            "reason": "Tarih ve miktar birlikte okunabilen hiçbir satır yok.",
            "items": [],
        }
    usable = usable.assign(_period=usable["_period"].dt.normalize())

    minimum_periods = periods * MIN_PERIODS_MULTIPLIER
    volume_by_sku = usable.groupby("_sku")["_quantity"].sum().sort_values(ascending=False)
    total_volume = float(volume_by_sku.sum())
    selected = volume_by_sku.head(MAX_SKUS)
    skipped_for_cap = int(len(volume_by_sku) - len(selected))

    items: list[dict[str, Any]] = []
    insufficient = 0
    covered_volume = 0.0

    for sku in selected.index:
        series = _series_for_sku(usable[usable["_sku"] == sku], frequency)
        if series is None or len(series) < minimum_periods:
            insufficient += 1
            items.append({
                "sku": sku,
                "status": "insufficient_history",
                "periods_observed": 0 if series is None else int(len(series)),
                "periods_required": minimum_periods,
                "reason": (
                    f"{periods} dönemlik bir planlama için en az {minimum_periods} dönem "
                    "geçmiş gerekir; bu üründe yeterli geçmiş yok."
                ),
            })
            continue

        values = series.to_numpy(dtype=float)
        pattern, average_interval, size_variation = _demand_pattern(values)
        expected, quantity, achieved_level, independent = _horizon_total_historical_coverage(
            values, periods, requested_level=coverage_target
        )

        window_totals = np.asarray(
            [float(np.sum(values[start : start + periods])) for start in range(len(values) - periods + 1)],
            dtype=float,
        )
        shift = _trend_shift(window_totals)
        notes: list[str] = []
        if shift is not None and abs(shift) >= _TREND_WARNING_RATIO:
            # Seviye düzeltmesi: dağılımın ŞEKLİ ve örneklem sayısı korunur,
            # yalnız merkezi son dönemlere taşınır.
            #
            # Ölçüldü (811 ürünlük gerçek veri, son 8 hafta saklanarak): eğilimli
            # ürünlerde MAE 4.05 -> 3.54. Aynı kazanç "yalnız son yarı pencereyi
            # kullan" ile de elde ediliyor ama o, quantile örneklemini 37'den
            # 18'e düşürüp servis seviyesini zayıflatıyordu. Ölçeklemek ikisini
            # birden verir: aynı isabet, bozulmayan örneklem.
            overall_mean = float(np.mean(window_totals))
            recent_mean = float(np.mean(window_totals[len(window_totals) // 2 :]))
            if overall_mean > 1e-9:
                level_scale = recent_mean / overall_mean
                if expected is not None:
                    expected *= level_scale
                if quantity is not None:
                    quantity *= level_scale
            direction = "arttı" if shift > 0 else "azaldı"
            notes.append(
                f"Son dönemlerde talep belirgin şekilde {direction} (%{abs(shift) * 100:.0f}); "
                "rakamlar bu yeni seviyeye göre düzeltildi."
            )
        if quantity is None:
            notes.append(
                "Üst kestirim üretilemedi: bu ufuk uzunluğunda yeterli bağımsız pencere yok, "
                "quantile gözlenen maksimuma dönüşürdü."
            )

        covered_volume += float(selected[sku])
        items.append({
            "sku": sku,
            "status": "analyzed",
            "demand_pattern": pattern,
            "average_demand_interval": None if average_interval is None else round(average_interval, 2),
            "demand_size_variation": None if size_variation is None else round(size_variation, 3),
            "periods_observed": int(len(values)),
            "total_observed": round(float(np.sum(values)), 2),
            "horizon_total_expected": None if expected is None else round(expected, 2),
            "horizon_total_high_estimate": None if quantity is None else round(quantity, 2),
            "horizon_total_historical_coverage": None if achieved_level is None else round(achieved_level, 3),
            "independent_windows": independent,
            "notes": notes,
        })

    analyzed = [item for item in items if item["status"] == "analyzed"]
    pattern_counts: dict[str, int] = {}
    for item in analyzed:
        pattern_counts[item["demand_pattern"]] = pattern_counts.get(item["demand_pattern"], 0) + 1

    return {
        "status": "success",
        "horizon_periods": periods,
        "frequency": frequency,
        "items": items,
        "summary": {
            "sku_count": int(len(volume_by_sku)),
            "analyzed": len(analyzed),
            "insufficient_history": insufficient,
            "skipped_for_cap": skipped_for_cap,
            "demand_patterns": pattern_counts,
            # Analiz edilen ürünlerin toplam hacim içindeki payı. Ürün SAYISI
            # yanıltıcı olabilir: yüzlerce ürün elenmiş görünse de hacmin
            # tamamına yakını kapsanıyor olabilir.
            "analyzed_volume_share": None if total_volume <= 0 else round(covered_volume / total_volume, 4),
            "unreadable_rows": dropped_rows,
        },
        "method": "empirical_horizon_window_distribution_per_sku",
        "measured": False,
        "measurement_note": (
            "Rakamlar geçmiş pencerelerin ampirik dağılımından gelir; dağılım varsayımı "
            "yapılmaz. `horizon_total_historical_coverage`, geçmişte bu uzunluktaki "
            "pencerelerin ne kadarının üst kestirimin altında kaldığını söyler — "
            "geleceğin aynı oranda kapsanacağını SÖYLEMEZ. Ölçüldü: 811 ürünlük gerçek "
            "veride geçmişin %83'ünü kapsayan miktar geleceğin %70'ini kapsadı. "
            "Eğilim tespit edilen üründe seviye düzeltilir ve not düşülür."
        ),
    }


# ---------------------------------------------------------------------------
# Tahmine dayali stok yetersizligi
# ---------------------------------------------------------------------------

def project_stockout_risk(
    demand: dict[str, Any],
    stock_by_sku: dict[str, float],
) -> dict[str, Any]:
    """Ufuk boyunca beklenen talebi mevcut stokla karsilastirir.

    Mevcut stok uyarisi (`intelligence/actionEngine.ts`) kullanicinin GIRDIGI
    yeniden-siparis esigine bakiyor ve varsayimini da yaziyor: "tedarik
    sirasinda ek talep olusmayacagi varsayilmistir". Bu fonksiyon tam olarak o
    varsayimin yerine gecer — esik yerine olculmus talep kullanir.

    NE ZAMAN SIPARIS VERILECEGINI SOYLEMEZ. Tedarik suresi veride yok; onu
    bilmeden "su tarihte siparis ver" demek, olculmemis bir sayi uretmek olur.
    Soylenen sey acigin BUYUKLUGU ve stogun kac donem yettigidir; tedarik
    suresini bilen kullanicidir.

    Ust kestirimin ileriye donuk kapsamasi sinirlidir (bkz.
    `_horizon_total_service_level`): olculdu, gecmisin %83'unu kapsayan miktar
    gelecegin %70'ini kapsadi. Bu yuzden "ust kestirimi karsiliyor" bir garanti
    degil, yalnizca daha genis bir tampon anlamina gelir ve cikti bunu soyler.
    """
    horizon = int(demand.get("horizon_periods", 0) or 0)
    items = demand.get("items") or []
    if demand.get("status") != "success" or horizon < 1:
        return {
            "status": "rejected",
            "reason": "Talep analizi basarili degil; stok karsilastirmasi yapilamaz.",
            "items": [],
        }

    normalized_stock = {str(sku).strip(): _finite_stock(value) for sku, value in stock_by_sku.items()}

    results: list[dict[str, Any]] = []
    short_count = 0
    tight_count = 0
    unknown_count = 0
    total_expected_shortfall = 0.0

    for item in items:
        sku = item["sku"]
        stock = normalized_stock.get(sku)
        expected = item.get("horizon_total_expected")

        if item.get("status") != "analyzed" or expected is None:
            unknown_count += 1
            results.append({
                "sku": sku,
                "status": "no_demand_estimate",
                "current_stock": stock,
                "reason": item.get("reason", "Bu urun icin talep kestirimi uretilemedi."),
            })
            continue
        if stock is None:
            unknown_count += 1
            results.append({
                "sku": sku,
                "status": "no_stock_level",
                "horizon_total_expected": expected,
                "reason": "Bu urunun mevcut stok miktari veride yok; karsilastirma yapilamaz.",
            })
            continue

        high_estimate = item.get("horizon_total_high_estimate")
        expected_shortfall = max(0.0, expected - stock)
        high_shortfall = None if high_estimate is None else max(0.0, high_estimate - stock)

        # Stok kac donem yeter? Beklenen talep ufka esit dagitilir; bu bir
        # yaklasimdir ve mevsimsellik tasimaz, o yuzden yuvarlanip "yaklasik"
        # olarak sunulur.
        per_period = expected / horizon if horizon > 0 else 0.0
        periods_of_cover = None if per_period <= 1e-9 else round(stock / per_period, 1)

        if expected_shortfall > 0:
            status = "will_run_short"
            short_count += 1
        elif high_shortfall is not None and high_shortfall > 0:
            status = "tight"
            tight_count += 1
        else:
            status = "covers_high_estimate"
        total_expected_shortfall += expected_shortfall

        results.append({
            "sku": sku,
            "status": status,
            "current_stock": stock,
            "demand_pattern": item.get("demand_pattern"),
            "horizon_total_expected": expected,
            "horizon_total_high_estimate": high_estimate,
            "shortfall_vs_expected": round(expected_shortfall, 2),
            "shortfall_vs_high_estimate": None if high_shortfall is None else round(high_shortfall, 2),
            "periods_of_cover": periods_of_cover,
            "notes": item.get("notes", []),
        })

    # Stokta olup satis gecmisinde hic gorunmeyen urunler. Bunlar sessizce
    # dusurulmemeli: "hic satmadigin bir seyden elinde stok var" bilgidir, ve
    # eksik veriyle ayni sey degildir. Ikisi ayri sebeple raporlanir.
    analyzed_skus = {item["sku"] for item in items}
    for sku, stock in normalized_stock.items():
        if sku in analyzed_skus:
            continue
        unknown_count += 1
        results.append({
            "sku": sku,
            "status": "no_sales_history",
            "current_stock": stock,
            "reason": (
                "Bu urun stok verisinde var ama satis gecmisinde hic gorunmuyor; "
                "talep kestirilemez."
            ),
        })

    results.sort(key=lambda row: -(row.get("shortfall_vs_expected") or 0.0))

    return {
        "status": "success",
        "horizon_periods": horizon,
        "frequency": demand.get("frequency"),
        "items": results,
        "summary": {
            "will_run_short": short_count,
            "tight": tight_count,
            "covers_high_estimate": len(results) - short_count - tight_count - unknown_count,
            "not_comparable": unknown_count,
            "total_expected_shortfall": round(total_expected_shortfall, 2),
        },
        "method": "expected_horizon_demand_vs_current_stock",
        "assumptions": [
            "Mevcut stok miktari veride verildigi haliyle dogru kabul edilir.",
            "Beklenen talep ufka esit dagitilarak 'kac donem yeter' hesaplanir; mevsimsellik tasimaz.",
            "Yoldaki siparisler ve rezerve stok hesaba katilmaz; veride yoklar.",
        ],
        "limitations": [
            "Tedarik suresi veride olmadigi icin SIPARIS ZAMANI onerilmez; yalnizca acigin buyuklugu bildirilir.",
            (
                "'Ust kestirimi karsiliyor' bir garanti degildir: olculdu, gecmisin %83'unu "
                "kapsayan miktar gelecegin %70'ini kapsadi. Daha genis bir tampon anlamina gelir."
            ),
        ],
        "measured": False,
    }


def _finite_stock(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None
