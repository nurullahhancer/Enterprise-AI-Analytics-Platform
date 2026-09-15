from __future__ import annotations

from typing import Any, Dict, List
import math

import pandas as pd


def _finite(value) -> float | None:
    """Sayiya cevrilebiliyorsa float, cevrilemiyorsa None. Varsayilan uydurmaz."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def analyze_ecom_stockout(sku_data: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Mevcut stogun, verilen gunluk tuketim hizinda kac gun yetecegini hesaplar.

    Bu bir TAHMIN DEGIL, bir bolme islemidir: stok / gunluk hiz. Gunluk hiz
    cagirandan gelir; bu fonksiyon onu ne hesaplar ne dogrular. Sonucun
    gecerliligi tamamen o girdinin dogruluguna ve tuketimin sabit kalacagi
    varsayimina baglidir.

    Onceki surum buna uydurma bir guven skoru ve uydurma hata metrikleri
    ekliyordu: `confidence = 0.75 + gecmis_gun / 200` — yani yalnizca gecmisin
    UZUNLUGUNUN fonksiyonu, isabetle hicbir ilgisi yok — ve
    `mae = gunluk_hiz * 0.1`, `rmse = gunluk_hiz * 0.15`, `mape = 0.05`.
    Hicbiri olculmuyordu, sabit carpanlarla uretiliyordu. Ustune
    `reliability_grade` bu uydurma guvenden turetiliyordu.

    Olculmemis bir sayiyi metrik diye sunmak bu serviste baska hicbir yerde
    yapilmiyor: `forecasting_v7.py` dogrulanamayan seride `None` metrik
    dondurur. Burada da yapilmamali. Guven ve hata metrikleri kaldirildi;
    hesaplanan sey ne ise o donuluyor.
    """
    results = []
    total_critical = 0
    total_warning = 0
    total_unknown = 0

    for item in sku_data:
        sku = str(item.get("sku", "UNKNOWN"))
        name = str(item.get("name", "Urun"))
        stock_qty = _finite(item.get("stock_qty"))
        daily_velocity = _finite(item.get("daily_velocity"))

        # Hiz bilinmiyorsa veya sifirsa kalan gun HESAPLANAMAZ. Onceki surum
        # eksik hizi sessizce 0.1'e yuvarliyordu; bu, veri olmayan yerden
        # kesin gorunumlu bir "kac gun kaldi" sayisi uretiyordu.
        if stock_qty is None or daily_velocity is None or daily_velocity <= 0:
            total_unknown += 1
            results.append({
                "sku": sku,
                "name": name,
                "stock_qty": stock_qty,
                "daily_velocity": daily_velocity,
                "stock_days": None,
                "risk_level": "UNKNOWN",
                "reason": "Gunluk tuketim hizi veya stok miktari bilinmiyor; kalan gun hesaplanamaz.",
            })
            continue

        stock_days = round(stock_qty / daily_velocity, 1)
        if stock_days < 7:
            risk_level = "CRITICAL"
            total_critical += 1
        elif stock_days < 15:
            risk_level = "WARNING"
            total_warning += 1
        else:
            risk_level = "HEALTHY"

        results.append({
            "sku": sku,
            "name": name,
            "stock_qty": stock_qty,
            "daily_velocity": daily_velocity,
            "stock_days": stock_days,
            "risk_level": risk_level,
        })

    return {
        "status": "success",
        "inventory_predictions": results,
        "summary": {
            "total_items": len(results),
            "critical_stockout_count": total_critical,
            "warning_stockout_count": total_warning,
            "unknown_count": total_unknown,
        },
        "method": "stock_divided_by_supplied_daily_velocity",
        "assumptions": [
            "Gunluk tuketim hizi cagiran tarafindan saglanir; burada hesaplanmaz ve dogrulanmaz.",
            "Tuketimin sabit kalacagi varsayilir; mevsimsellik, kampanya ve talep degisimi hesaba katilmaz.",
            "Tedarik suresi bilinmedigi icin siparis zamani onerilmez.",
        ],
        "measured": False,
        "measurement_note": (
            "Bu sonuc bir bolme islemidir, dogrulanmis bir tahmin degildir. "
            "Hata payi olculmedigi icin raporlanmaz."
        ),
    }


def analyze_cash_flow_forecast(financial_records: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Kayitlardaki ortalamalardan 30 gunluk net nakit akisini toplar.

    Yaptigi hesap sudur:
        (ortalama gelir + toplam alacak) - (ortalama gider + toplam borc)

    Onceki surum bunu `SARIMAXCashFlowForecaster_v2` diye adlandiriyordu.
    Ortada SARIMAX yok; zaman serisi modeli hic kurulmuyor, yalnizca ortalama
    aliniyor. Yontem hakkinda yanlis beyandi.

    Ayrica `confidence = 0.87` ve `reliability_grade = "high"` SABIT yazilmisti;
    hata metrikleri de tutarin sabit yuzdeleri olarak uretiliyordu
    (`mae = |tutar| * 0.04`, `mape = 0.04`). Hicbiri olculmuyordu. Kaldirildi.
    """
    if not financial_records:
        return {
            "forecast_30d": None,
            "risk_status": "UNKNOWN",
            "method": "no_records",
            "measured": False,
            "measurement_note": "Kayit yok; hesaplanacak bir sey bulunmadi.",
        }

    frame = pd.DataFrame(financial_records)
    total_receivables = float(frame.get("receivables", pd.Series([0])).sum())
    total_payables = float(frame.get("payables", pd.Series([0])).sum())
    average_revenue = float(frame.get("revenue", pd.Series([0])).mean())
    average_expense = float(frame.get("expenses", pd.Series([0])).mean())

    net_cash_flow_30d = round((average_revenue + total_receivables) - (average_expense + total_payables), 2)

    risk_status = "HEALTHY"
    if net_cash_flow_30d < 0:
        risk_status = "CRITICAL_DEFICIT"
    elif net_cash_flow_30d < 10_000:
        risk_status = "LOW_LIQUIDITY"

    return {
        "forecast_30d": net_cash_flow_30d,
        "projected_revenue": round(average_revenue, 2),
        "projected_expense": round(average_expense, 2),
        "total_receivables": round(total_receivables, 2),
        "total_payables": round(total_payables, 2),
        "risk_status": risk_status,
        "method": "average_revenue_plus_receivables_minus_average_expense_and_payables",
        "record_count": int(len(frame)),
        "assumptions": [
            "Alacaklarin tamami 30 gun icinde tahsil edilecegi varsayilir.",
            "Borclarin tamami 30 gun icinde odenecegi varsayilir.",
            "Gelir ve gider icin gecmis ortalama kullanilir; egilim ve mevsimsellik modellenmez.",
        ],
        "measured": False,
        "measurement_note": (
            "Bu bir muhasebe toplamidir, dogrulanmis bir tahmin degildir. "
            "Hata payi olculmedigi icin raporlanmaz."
        ),
    }


def analyze_customer_reviews_nlp(reviews: List[str]) -> Dict[str, Any]:
    """
    NLP module for customer reviews & feedback.
    Categorizes complaints into clusters (Shipping, Quality/Fit, Packaging, Service).
    Summarizes review trends without sending raw bulk text to LLM.
    """
    if not reviews:
        return {
            "total_reviews": 0,
            "sentiment_summary": {"positive_pct": 0, "neutral_pct": 0, "negative_pct": 0},
            "top_complaint_clusters": []
        }

    categories = {
        "shipping_delay": {"keywords": ["kargo", "gecikti", "gelmedi", "teslimat", "gec", "gonderim", "shipping", "late", "delay"], "count": 0},
        "size_fit": {"keywords": ["kucuk", "buyuk", "dar", "bol", "beden", "oturmadi", "size", "small", "large", "fit"], "count": 0},
        "packaging_damage": {"keywords": ["paket", "ezik", "kirik", "hasar", "ambalaj", "kutu", "package", "damaged", "broken"], "count": 0},
        "product_quality": {"keywords": ["kalitesiz", "bozuk", "yırtık", "kumas", "dandik", "poor quality", "defective"], "count": 0},
        "customer_service": {"keywords": ["ilgisiz", "cevap", "iade etmediler", "destek", "fatura", "support", "service"], "count": 0}
    }

    positive_count = 0
    negative_count = 0
    neutral_count = 0

    for review in reviews:
        text = str(review).lower()

        # Simple sentiment rules
        if any(w in text for w in ["harika", "super", "guzel", "begendim", "kaliteli", "hizli", "tesekkur", "excellent", "great"]):
            positive_count += 1
        elif any(w in text for w in ["kotu", "berbat", "iade", "rezalet", "memnun kalmadim", "tercih etmem", "terk", "poor", "horrible"]):
            negative_count += 1
        else:
            neutral_count += 1

        # Complaint clustering
        for cat_key, cat_data in categories.items():
            if any(kw in text for kw in cat_data["keywords"]):
                cat_data["count"] += 1

    total = len(reviews)
    positive_pct = round((positive_count / total) * 100, 1)
    negative_pct = round((negative_count / total) * 100, 1)
    neutral_pct = round((neutral_count / total) * 100, 1)

    clusters = []
    category_labels = {
        "shipping_delay": "Kargo ve Teslimat Gecikmesi",
        "size_fit": "Beden ve Ebat Uyuşmazlığı",
        "packaging_damage": "Hasarlı Paketleme / Ambalaj",
        "product_quality": "Ürün Kalite Sorunu",
        "customer_service": "Müşteri Hizmetleri Yetersizliği"
    }

    for cat_key, cat_data in categories.items():
        if cat_data["count"] > 0:
            pct = round((cat_data["count"] / total) * 100, 1)
            clusters.append({
                "category_key": cat_key,
                "category_name": category_labels[cat_key],
                "count": cat_data["count"],
                "percentage": pct
            })

    # Sort clusters by percentage descending
    clusters.sort(key=lambda x: x["percentage"], reverse=True)

    return {
        "total_reviews": total,
        "sentiment_summary": {
            "positive_pct": positive_pct,
            "neutral_pct": neutral_pct,
            "negative_pct": negative_pct
        },
        "top_complaint_clusters": clusters,
        # Ad, yontemi dogru soylemeli: ortada TF-IDF yok, anahtar kelime
        # eslemesi var. Yaklasimin kendisi savunulabilir (basit, seffaf,
        # denetlenebilir) ama olmadigi bir sey gibi adlandirilmamali.
        "method": "keyword_match_sentiment_and_clustering",
        "measured": False,
        "measurement_note": (
            "Duygu ve sikayet kumeleri sabit anahtar kelime listeleriyle sayilir; "
            "egitilmis bir siniflandirici degildir ve dogrulugu olculmemistir."
        )
    }
