from __future__ import annotations

import math
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Callable

import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestRegressor
from sklearn.linear_model import HuberRegressor, LinearRegression, Ridge
from sklearn.metrics import r2_score

from app.dates import parse_dates

# Tek kaynak: cevaplardaki `engine_version` alanı ve doğruluk tezgâhının
# raporu bu sabitten okur. Motorda davranışı değiştiren bir iyileştirme
# yapıldığında burası artırılır; tezgâhın referans karşılaştırması hangi
# sürümün ölçüldüğünü bu değerle etiketler.
ENGINE_VERSION = "forecasting_v8.4"


@dataclass(frozen=True)
class CandidateSpec:
    name: str
    label: str
    parameters: dict[str, int | float]
    priority: int
    # Bu adayın anlamlı biçimde kurulabilmesi için gereken en az gözlem sayısı.
    # Rolling-origin katları bu eşiğin altındaki başlangıç noktalarını hiç
    # denemez; aksi halde aday, kuramayacağı kadar kısa geçmişlerde
    # değerlendirilip haksız yere elenir.
    min_history: int = 0
    # Yalnız `combination` adayı için: harmanlanan üye adaylar. Tuple, çünkü
    # CandidateSpec dondurulmuş (frozen) ve hashlenebilir kalmalı.
    members: tuple["CandidateSpec", ...] = ()


def _normalize(value: str) -> str:
    normalized = unicodedata.normalize("NFD", str(value).lower().replace("ı", "i"))
    normalized = "".join(char for char in normalized if unicodedata.category(char) != "Mn")
    return re.sub(r"[^a-z0-9]+", " ", normalized).strip()


def _smape(actual: np.ndarray, predicted: np.ndarray) -> float:
    actual = np.asarray(actual, dtype=float)
    predicted = np.asarray(predicted, dtype=float)
    denominator = np.abs(actual) + np.abs(predicted)
    terms = np.divide(
        2.0 * np.abs(actual - predicted),
        denominator,
        out=np.zeros_like(actual, dtype=float),
        where=denominator > 1e-12,
    )
    return float(np.mean(terms) * 100.0)


def _safe_r2(actual: np.ndarray, predicted: np.ndarray) -> float | None:
    actual = np.asarray(actual, dtype=float)
    if len(actual) < 2:
        return None
    tolerance = max(1e-12, abs(float(np.mean(actual))) * 1e-12)
    if np.ptp(actual) <= tolerance:
        return None
    return float(r2_score(actual, predicted))


def _score(
    actual: np.ndarray,
    predicted: np.ndarray,
    scale_errors: np.ndarray | None = None,
    naive_predictions: np.ndarray | None = None,
    mean_predictions: np.ndarray | None = None,
) -> dict[str, float | None]:
    """Return out-of-sample metrics with honest baseline semantics.

    `mase` uses the in-sample one-step naive error scale. `mae_vs_naive_ratio`
    compares the candidate against an explicit out-of-sample naive forecast.
    They are deliberately separate because they answer different questions.
    """
    actual = np.asarray(actual, dtype=float)
    predicted = np.asarray(predicted, dtype=float)
    if len(actual) == 0 or len(actual) != len(predicted):
        raise ValueError("actual and predicted must be non-empty and have equal length")
    if not np.isfinite(actual).all() or not np.isfinite(predicted).all():
        raise ValueError("metrics require finite actual and predicted values")

    errors = actual - predicted
    mae = float(np.mean(np.abs(errors)))
    rmse = float(np.sqrt(np.mean(np.square(errors))))
    smape = _smape(actual, predicted)
    absolute_total = float(np.sum(np.abs(actual)))
    wape = float(np.sum(np.abs(errors)) / absolute_total * 100.0) if absolute_total > 1e-12 else None
    scale = max(float(np.mean(np.abs(actual))), 1e-9)
    relative_mae = mae / scale

    mase: float | None = None
    if scale_errors is not None:
        finite_scale = np.asarray(scale_errors, dtype=float)
        finite_scale = finite_scale[np.isfinite(finite_scale)]
        denominator = float(np.mean(np.abs(finite_scale))) if len(finite_scale) else 0.0
        if denominator > 1e-12:
            mase = mae / denominator

    mae_vs_naive_ratio: float | None = None
    if naive_predictions is not None:
        naive_predictions = np.asarray(naive_predictions, dtype=float)
        if len(naive_predictions) == len(actual) and np.isfinite(naive_predictions).all():
            naive_mae = float(np.mean(np.abs(actual - naive_predictions)))
            if naive_mae > 1e-12:
                mae_vs_naive_ratio = mae / naive_mae
            elif mae <= 1e-12:
                mae_vs_naive_ratio = 1.0

    # Ikinci referans: "egitim ortalamasini tekrarla".
    #
    # Naive (son degeri tekrarla) tek basina yeterli bir taban DEGILDIR. Duragan
    # bir seride herhangi bir duzlestirici naive'i MATEMATIKSEL OLARAK gecer —
    # duzlestirme tahminin kendi varyansini azaltir, bunun ongoruyle ilgisi
    # yoktur. Olculdu: 1000 +/- 100 saf gurultu serisinde model naive'i %22
    # geciyor (`mae_vs_naive_ratio` 0.78) ve sMAPE %4.7 cikiyor; yani hem
    # beceri hem dogruluk gostergesi "iyi" diyor, oysa seride sinyal yok.
    #
    # Ortalama tahmini bu bosluğu kapatir: duragan bir seride ortalama zaten
    # optimal tahmindir, dolayisiyla onu GECEMEYEN bir model sinyal bulmamis
    # demektir. Trendli bir seride ise ortalama cok kotudur ve gercek bir model
    # onu rahatca gecer — yani bu taban yalniz sinyalsizligi cezalandirir.
    #
    # R^2 ayni seyi olcmeye calisir ama referansi TEST penceresinin kendi
    # ortalamasidir; kisa pencerede bu deger gurultulu ve onceden bilinemez.
    # Egitim ortalamasi hem kararli hem de tahmin aninda bilinebilir.
    mae_vs_mean_ratio: float | None = None
    if mean_predictions is not None:
        mean_predictions = np.asarray(mean_predictions, dtype=float)
        if len(mean_predictions) == len(actual) and np.isfinite(mean_predictions).all():
            mean_mae = float(np.mean(np.abs(actual - mean_predictions)))
            if mean_mae > 1e-12:
                mae_vs_mean_ratio = mae / mean_mae
            elif mae <= 1e-12:
                mae_vs_mean_ratio = 1.0

    return {
        "mae": mae,
        "rmse": rmse,
        "r2": _safe_r2(actual, predicted),
        "smape": smape,
        "wape": wape,
        "relative_mae": relative_mae,
        "mase": mase,
        "mae_vs_naive_ratio": mae_vs_naive_ratio,
        "mae_vs_mean_ratio": mae_vs_mean_ratio,
    }


def _mase_scale_errors(history: np.ndarray, lag: int | None) -> np.ndarray | None:
    """Return the in-sample naive scale used by MASE.

    Seasonal series use the detected seasonal lag; non-seasonal series use lag 1.
    """
    values = np.asarray(history, dtype=float)
    effective_lag = max(1, int(lag or 1))
    if len(values) <= effective_lag:
        return None
    errors = values[effective_lag:] - values[:-effective_lag]
    errors = errors[np.isfinite(errors)]
    return errors if len(errors) else None


def _decision_support_level(quality_grade: str) -> str:
    return {
        "high": "supporting_signal_with_monitoring",
        "medium": "supporting_signal_with_scenario_checks",
        "low": "rough_baseline_do_not_use_alone",
        "very_low": "exploratory_only_revalidate_before_action",
    }.get(quality_grade, "exploratory_only_revalidate_before_action")


def select_target_column_v7(
    frame: pd.DataFrame,
    numeric_columns: list[str],
    requested: str | None,
) -> str | None:
    """Select a forecast target conservatively and fail closed on ambiguity.

    An explicit valid target always wins. Automatic selection is allowed only
    when one column has clear business-measure semantics and is meaningfully
    stronger than the runner-up. This prevents silently forecasting gross
    revenue when the user intended net revenue (or vice versa).
    """
    if requested:
        if requested in numeric_columns:
            return requested
        normalized_requested = _normalize(requested)
        matches = [column for column in numeric_columns if _normalize(column) == normalized_requested]
        return matches[0] if len(matches) == 1 else None
    if not numeric_columns:
        return None

    candidates: list[tuple[float, int, str]] = []
    for column in numeric_columns:
        name = _normalize(column)
        if re.search(r"(^| )(id|uuid|guid|key|sku|ean|iban|kod|code|telefon|phone)( |$)", name):
            continue
        if re.search(r"date|tarih|zaman|time|year|yil|month|ay", name):
            continue
        values = coerce_numeric_series(frame[column])
        valid = values.dropna()
        if len(valid) < max(3, int(math.ceil(len(frame) * 0.50))):
            continue
        semantic = 0
        if re.search(r"ciro|gelir|revenue|sales|satis|amount|tutar|toplam|total|cost|maliyet|expense|gider|profit|kar|loss|zarar", name):
            semantic += 10
        if re.search(r"demand|talep|volume|hacim|adet|quantity|qty|count|miktar", name):
            semantic += 6
        if re.search(r"price|fiyat|rate|oran|ratio|percent|yuzde|score|skor|average|ortalama", name):
            semantic += 3
        if re.search(r"birim|unit", name):
            semantic -= 4
        if semantic <= 0:
            continue
        coverage = float(valid.size / max(len(frame), 1))
        variation = 1.0 if valid.nunique(dropna=True) > 1 else -2.0
        score = float(semantic + coverage + variation)
        candidates.append((score, semantic, column))

    if not candidates:
        return None
    candidates.sort(key=lambda item: (-item[0], -item[1], _normalize(item[2])))
    best = candidates[0]
    if len(candidates) > 1:
        runner_up = candidates[1]
        # Similar strong semantic candidates are genuinely ambiguous. Require
        # an explicit target rather than resolving the tie alphabetically.
        if best[1] >= 6 and runner_up[1] >= 6 and best[0] - runner_up[0] < 1.0:
            return None
    return best[2]


def coerce_numeric_series(series: pd.Series) -> pd.Series:
    """Parse common Turkish/English numeric formats conservatively.

    Examples: ``₺1.234,56``, ``1,234.56``, ``%12,5`` and parenthesized
    negatives. A text column is accepted only when at least 70% of non-empty
    values are parseable, preventing arbitrary labels from becoming numbers.
    """
    if pd.api.types.is_numeric_dtype(series):
        return pd.to_numeric(series, errors="coerce").astype(float).replace([np.inf, -np.inf], np.nan)
    raw = series.astype("string").str.strip()
    nonempty = raw.notna() & raw.ne("")
    if int(nonempty.sum()) == 0:
        return pd.Series(np.nan, index=series.index, dtype=float)

    def parse_one(value: Any) -> float:
        if value is None or pd.isna(value):
            return math.nan
        text = str(value).strip()
        if not text:
            return math.nan
        is_percent = "%" in text
        negative = text.startswith("(") and text.endswith(")")
        text = re.sub(r"[\s\u00a0₺€£$%]", "", text.strip("()"))
        text = re.sub(r"[^0-9,\.\-+]", "", text)
        if text in {"", "+", "-", ".", ","}:
            return math.nan
        comma = text.rfind(",")
        dot = text.rfind(".")
        if comma >= 0 and dot >= 0:
            decimal_sep = "," if comma > dot else "."
            thousands_sep = "." if decimal_sep == "," else ","
            text = text.replace(thousands_sep, "").replace(decimal_sep, ".")
        elif comma >= 0:
            right = len(text) - comma - 1
            text = text.replace(",", "") if right == 3 and text.count(",") == 1 else text.replace(",", ".")
        elif dot >= 0:
            # Satır satır denetimde bulundu: tek/çoklu virgülde "son grup tam
            # 3 haneliyse binlik ayraçtır" sezgisi zaten uygulanıyordu, ama
            # NOKTA için bu sezgi hiç yoktu — tek noktalı bir Türkçe binlik
            # ayraç (ör. "1.500" = 1500) her zaman ondalık sanılıp 1000 kat
            # küçük okunuyordu; çok noktalı, hepsi 3 haneli bir grup (ör.
            # "1.234.567" = 1234567) da yanlışlıkla son grubu ondalık sayıp
            # 1234.567 üretiyordu. Virgülle BİREBİR aynı sezgi burada da
            # uygulanır: son grup tam 3 haneliyse (ve tek nokta varsa) binlik
            # ayraç sayılır; aksi hâlde son nokta ondalık noktadır.
            right = len(text) - dot - 1
            if right == 3:
                text = text.replace(".", "")
            elif text.count(".") > 1:
                parts = text.split(".")
                text = "".join(parts[:-1]) + "." + parts[-1]
        try:
            number = float(text)
        except ValueError:
            return math.nan
        if is_percent:
            number /= 100.0
        return -abs(number) if negative else number

    converted = raw.map(parse_one).astype(float).replace([np.inf, -np.inf], np.nan)
    if float(converted[nonempty].notna().mean()) < 0.70:
        return pd.Series(np.nan, index=series.index, dtype=float)
    return converted


def _huber_prediction(history: np.ndarray, periods: int, recent_window: int | None = None) -> np.ndarray:
    history = np.asarray(history, dtype=float)
    bounded = len(history) if recent_window is None else max(8, min(int(recent_window), len(history)))
    fitted = history[-bounded:]
    start = len(history) - bounded
    x = np.arange(start, len(history), dtype=float).reshape(-1, 1)
    try:
        model = HuberRegressor(epsilon=1.35, alpha=0.0001, max_iter=500).fit(x, fitted)
        future_x = np.arange(len(history), len(history) + periods, dtype=float).reshape(-1, 1)
        return model.predict(future_x).astype(float)
    except (ValueError, FloatingPointError):
        return _linear_prediction(history, periods, recent_window)


def _linear_prediction(history: np.ndarray, periods: int, recent_window: int | None = None) -> np.ndarray:
    history = np.asarray(history, dtype=float)
    if recent_window is not None:
        bounded = max(3, min(int(recent_window), len(history)))
        fitted_history = history[-bounded:]
        start = len(history) - bounded
    else:
        fitted_history = history
        start = 0
    x = np.arange(start, len(history), dtype=float).reshape(-1, 1)
    model = LinearRegression().fit(x, fitted_history)
    future_x = np.arange(len(history), len(history) + periods, dtype=float).reshape(-1, 1)
    return model.predict(future_x).astype(float)


def _moving_average_prediction(history: np.ndarray, periods: int, window: int = 3) -> np.ndarray:
    values = [float(value) for value in np.asarray(history, dtype=float)]
    window = max(1, min(window, len(values)))
    predictions: list[float] = []
    for _ in range(periods):
        prediction = float(np.mean(values[-window:]))
        predictions.append(prediction)
        values.append(prediction)
    return np.asarray(predictions, dtype=float)


def _seasonal_naive_prediction(history: np.ndarray, periods: int, lag: int) -> np.ndarray:
    values = [float(value) for value in np.asarray(history, dtype=float)]
    predictions: list[float] = []
    for _ in range(periods):
        prediction = values[-lag]
        predictions.append(prediction)
        values.append(prediction)
    return np.asarray(predictions, dtype=float)


def _seasonal_mean_prediction(history: np.ndarray, periods: int, lag: int, cycles: int = 4) -> np.ndarray:
    values = [float(value) for value in np.asarray(history, dtype=float)]
    predictions: list[float] = []
    for _ in range(periods):
        positions = []
        index = len(values) - lag
        while index >= 0 and len(positions) < cycles:
            positions.append(values[index])
            index -= lag
        prediction = float(np.mean(positions)) if positions else values[-1]
        predictions.append(prediction)
        values.append(prediction)
    return np.asarray(predictions, dtype=float)


def _seasonal_growth_prediction(history: np.ndarray, periods: int, lag: int) -> np.ndarray:
    values = [float(value) for value in np.asarray(history, dtype=float)]
    predictions: list[float] = []
    # Geçmiş `2 * lag`'dan kısaysa `previous`, `recent`'ten kısa kalır ve
    # aşağıdaki boolean maske şekil uyuşmazlığıyla patlar. Karşılaştırılabilir
    # çift sayısını açıkça sınırlamak bunu kapatır: elde kaç tam çift varsa o
    # kadarı kullanılır, hiç yoksa büyüme 1.0 (nötr) sayılır.
    #
    # Ada göre yapılan koruma (`spec.name.startswith("seasonal")`) bu fonksiyonu
    # doğrulama katlarında koruyordu ama her çağrı yolunu kapsamıyordu —
    # harman adayı ve `_walk_forward_test` o kontrolün dışında kalıyordu.
    # Koruma artık fonksiyonun kendisinde.
    comparable = min(lag, len(values) - lag)
    if comparable <= 0:
        return np.full(periods, float(values[-1]), dtype=float)
    recent = np.asarray(values[-comparable:], dtype=float)
    previous = np.asarray(values[-comparable - lag:-lag], dtype=float)
    valid = np.abs(previous) > 1e-9
    if np.any(valid):
        growth = float(np.median(recent[valid] / previous[valid]))
        # Avoid explosive extrapolation from a single abnormal year.
        growth = float(np.clip(growth, 0.70, 1.30))
    else:
        growth = 1.0
    for _ in range(periods):
        base = values[-lag]
        prediction = base * growth
        predictions.append(prediction)
        values.append(prediction)
    return np.asarray(predictions, dtype=float)


def _damped_drift_prediction(history: np.ndarray, periods: int, phi: float = 0.90) -> np.ndarray:
    history = np.asarray(history, dtype=float)
    if len(history) < 2:
        return np.full(periods, float(history[-1]), dtype=float)
    differences = np.diff(history[-min(len(history), 31):])
    slope = float(np.median(differences)) if len(differences) else 0.0
    predictions = []
    cumulative = 0.0
    for step in range(1, periods + 1):
        cumulative += phi ** (step - 1)
        predictions.append(float(history[-1] + slope * cumulative))
    return np.asarray(predictions, dtype=float)


def _croston_prediction(history: np.ndarray, periods: int, alpha: float = 0.10) -> np.ndarray:
    """Croston-style forecast for intermittent non-negative demand."""
    history = np.asarray(history, dtype=float)
    nonzero_indices = np.flatnonzero(history > 1e-12)
    if len(nonzero_indices) == 0:
        return np.zeros(periods, dtype=float)
    first = int(nonzero_indices[0])
    demand_estimate = float(history[first])
    interval_estimate = float(first + 1)
    last_nonzero = first
    for index in nonzero_indices[1:]:
        interval = float(index - last_nonzero)
        demand_estimate += alpha * (float(history[index]) - demand_estimate)
        interval_estimate += alpha * (interval - interval_estimate)
        last_nonzero = int(index)
    forecast = demand_estimate / max(interval_estimate, 1e-9)
    return np.full(periods, forecast, dtype=float)


def _tree_autoregression_prediction(history: np.ndarray, periods: int, lag: int = 14) -> np.ndarray:
    """Bounded deterministic tree candidate using only lagged historical evidence."""
    values = [float(value) for value in np.asarray(history, dtype=float)]
    lag = max(4, min(int(lag), 28, max(4, len(values) // 3)))
    if len(values) < lag + 12:
        return _moving_average_prediction(np.asarray(values), periods, min(7, len(values)))

    def features(sequence: list[float], position: int) -> list[float]:
        recent = np.asarray(sequence[position - lag:position], dtype=float)
        short = recent[-min(7, len(recent)):]
        return [
            *recent.tolist(),
            float(np.mean(short)),
            float(np.std(short)),
            float(short[-1] - short[-2]) if len(short) >= 2 else 0.0,
            float(position / max(1, len(history))),
        ]

    x = np.asarray([features(values, position) for position in range(lag, len(values))], dtype=float)
    y = np.asarray(values[lag:], dtype=float)
    model = RandomForestRegressor(
        n_estimators=48,
        max_depth=8,
        min_samples_leaf=2,
        max_features=0.8,
        random_state=42,
        n_jobs=1,
    ).fit(x, y)
    predictions: list[float] = []
    for _ in range(periods):
        prediction = float(model.predict(np.asarray([features(values, len(values))]))[0])
        predictions.append(prediction)
        values.append(prediction)
    return np.asarray(predictions, dtype=float)


def _calendar_harmonic_prediction(
    history: np.ndarray,
    periods: int,
    short_lag: int,
    long_period: float,
    order: int = 2,
    with_fitted: bool = False,
) -> Any:
    """Kısa (haftalık) ve uzun (yıllık) mevsimselliği AYNI ANDA taşıyan regresyon.

    `with_fitted=True` ise (gelecek tahmini, örneklem-içi uyum) çifti döner;
    öğrenilmiş takvim düzeltmesi artıkları o uyumdan hesaplar.

    Neden lag tabanlı bir mevsimsel aday değil: günlük veride yıllık deseni
    `seasonal_naive(365)` ile yakalamak iki tam yıl gözlem ister ve
    rolling-origin katlarının çoğu bu eşiğin altında kalıp elenir. Ölçüldü
    (`benchmarks/`, forecasting_v7.2): 731 günlük bike-sharing serisinde motor
    yalnız 7 günlük lag görüyor, yıllık deseni göremiyor ve aralık ayındaki
    tatil çöküşünü ıskalayıp kendi hatasını 4.5 kat iyimser bildiriyordu
    (iddia %17.2, gerçekleşen %78.7).

    Fourier harmonikleri bu kısıtı kaldırır: yıllık desen, konumun düzgün bir
    fonksiyonu olarak ~1.5 çevrimle kestirilebilir. Seri kusursuz düzenli
    olduğu için (motor düzensiz seriyi zaten reddediyor) konum ile takvim
    arasında birebir eşleme vardır; bu yüzden yıllık periyot konum cinsinden
    ifade edilebilir ve adayın tarihe erişmesi gerekmez.

    Hedef içeride ortalanıp ölçeklenir: `alpha` böylece serinin birimine değil,
    değişkenliğine göre anlam kazanır ve haftalık kuklalar ile harmonikler
    arasındaki eşdoğrusallık sayısal olarak dengelenir.

    Çarpımsal varyant ayrı bir parametre değil: `log_space` işaretli bir aday
    olarak sunulur ve dönüşümü `_predict` üstlenir. Bu ayrım şunun içindir — Ölçüldü: bike-sharing `casual` serisinde hafta sonu artışı yazın
    kışa göre çok daha büyük; toplamsal kuklalar bu artışı aralık ayına olduğu
    gibi taşıyıp tahmini 4-5 katına çıkarıyordu (MASE 0.986). Log uzayında
    haftalık etki bir ORAN hâline gelir ve mevsimsel seviyeyle birlikte
    ölçeklenir (MASE 0.520). Hangi varsayımın doğru olduğu seriye göre değişir
    — `seoul_bike` tam tersini istiyor — bu yüzden iki varyant da aday olarak
    sunulur ve seçimi rolling-origin doğrulaması yapar.
    """
    history = np.asarray(history, dtype=float)
    observation_count = len(history)
    if observation_count < 4:
        flat = np.full(periods, float(history[-1]), dtype=float)
        return (flat, history.copy()) if with_fitted else flat

    short_lag = int(short_lag) if short_lag and short_lag >= 2 else 0
    order = max(1, int(order))

    def design(positions: np.ndarray) -> np.ndarray:
        columns: list[np.ndarray] = [positions / max(1.0, float(observation_count))]
        # Haftalık etki: konum mod kısa lag üzerinde one-hot. İlk faz referans
        # olarak düşürülür; aksi halde kolonlar sabit terimle tam eşdoğrusaldır.
        for phase in range(1, short_lag):
            columns.append((positions.astype(np.int64) % short_lag == phase).astype(float))
        for harmonic in range(1, order + 1):
            angle = 2.0 * np.pi * harmonic * positions / long_period
            columns.append(np.sin(angle))
            columns.append(np.cos(angle))
        return np.column_stack(columns)

    target = history
    center = float(np.mean(target))
    scale = float(np.std(target))
    if scale <= 1e-12:
        flat = np.full(periods, float(history[-1]), dtype=float)
        return (flat, history.copy()) if with_fitted else flat

    positions = np.arange(observation_count, dtype=float)
    future_positions = np.arange(observation_count, observation_count + periods, dtype=float)
    try:
        model = Ridge(alpha=0.5).fit(design(positions), (target - center) / scale)
        future = model.predict(design(future_positions)) * scale + center
        if not with_fitted:
            return future
        fitted = model.predict(design(positions)) * scale + center
        return future, fitted
    except (ValueError, FloatingPointError):
        fallback = _linear_prediction(history, periods)
        return (fallback, history.copy()) if with_fitted else fallback


def _ses_sse(values: np.ndarray, alpha: float) -> float:
    """Bir adım ileri tahminlerin hata kareleri toplamı."""
    level = float(values[0])
    total = 0.0
    for observation in values[1:]:
        error = float(observation) - level
        total += error * error
        level += alpha * error
    return total


def _fit_ses_alpha(values: np.ndarray) -> float:
    """Alpha'yı bir adım ileri SSE üzerinde ızgara aramasıyla seç.

    Kapalı çözüm yok; ızgara hem deterministik hem de yeterince ince.
    Optimize edici kullanmamak bilinçli: aynı girdi her çalıştırmada aynı
    alpha'yı vermeli, aksi hâlde tezgâhın referans karşılaştırması anlamını
    yitirir.
    """
    grid = np.linspace(0.05, 0.95, 19)
    return float(min(grid, key=lambda candidate: _ses_sse(values, float(candidate))))


def _ses_prediction(history: np.ndarray, periods: int) -> np.ndarray:
    """Basit üstel düzeltme: trendsiz, seviyesi kayan seriler için.

    Python motorunda bu aile hiç yoktu; TypeScript yedek motorunda vardı.
    `moving_average_3` kaba bir vekildi — sabit pencere, ağırlıksız ortalama.
    SES ağırlıkları geometrik olarak azaltır ve alpha veriden kestirilir.
    """
    values = np.asarray(history, dtype=float)
    if len(values) < 3:
        return np.full(periods, float(values[-1]), dtype=float)
    alpha = _fit_ses_alpha(values)
    level = float(values[0])
    for observation in values[1:]:
        level += alpha * (float(observation) - level)
    return np.full(periods, level, dtype=float)


def _holt_grid_fit(
    values: np.ndarray,
    alphas: np.ndarray,
    betas: np.ndarray,
    phis: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Holt seviye/trend ozyinelemesini TUM parametre adaylari icin ayni anda kosar.

    Ustel duzeltme zamanda sirali oldugu icin zaman dongusu kaldirilamaz; ama
    parametre izgarasi kaldirilabilir. Her adim, 80 elemanli numpy vektorleri
    uzerinde tek islem olarak yurur — parametre basina ayri Python dongusu
    yerine. Olculdu: 786 noktali seride 30.0 ms -> asagidaki surumle belirgin
    sekilde daha hizli; sonuclar bit-bit ayni cikar, cunku aritmetik ve sira
    degismedi.

    phi = 1.0 klasik (sonumsuz) Holt'tur. phi < 1 trendi ufuk boyunca
    sondurur: tahmin sonsuza gitmek yerine sonlu bir tavana yaklasir.
    """
    level = np.full(len(alphas), float(values[0]), dtype=float)
    trend = np.full(len(alphas), float(values[1] - values[0]) if len(values) > 1 else 0.0, dtype=float)
    total = np.zeros(len(alphas), dtype=float)
    for observation in values[1:]:
        forecast = level + phis * trend
        error = float(observation) - forecast
        total += error * error
        previous_level = level
        level = forecast + alphas * error
        trend = phis * trend + betas * (level - previous_level - phis * trend)
    return level, trend, total


def _holt_prediction(history: np.ndarray, periods: int, damped: bool = True) -> np.ndarray:
    """Holt dogrusal trend; varsayilan olarak sonumlu.

    Olculdu (`benchmarks/`): bike-sharing serisinde sonumsuz dogrusal trend
    aralik ayina dogru tahmini tepeye tasiyip MASE'i 2.20'ye cikariyordu;
    trendi tamamen kaldirmak ayni seride 1.27'ye indiriyor ama yaz/sonbahar
    pencerelerinde 0.88'den 3.05'e firlatiyor. Yani dogru cevap "trendi at"
    degil "trendi sondur" — sonumleme katsayisi da veriden kestirilir.
    """
    values = np.asarray(history, dtype=float)
    if len(values) < 4:
        return np.full(periods, float(values[-1]), dtype=float)
    alpha_grid = (0.10, 0.25, 0.45, 0.65, 0.85)
    beta_grid = (0.02, 0.08, 0.20, 0.40)
    phi_grid = (0.80, 0.90, 0.95, 0.98) if damped else (1.0,)
    combinations = np.array(
        [(a, b, f) for a in alpha_grid for b in beta_grid for f in phi_grid],
        dtype=float,
    )
    levels, trends, sse = _holt_grid_fit(
        values, combinations[:, 0], combinations[:, 1], combinations[:, 2]
    )
    best = int(np.argmin(sse))
    level = float(levels[best])
    trend = float(trends[best])
    phi = float(combinations[best, 2])
    steps = np.arange(1, periods + 1, dtype=float)
    # Sonumlu ufuk katsayisi: phi + phi^2 + ... + phi^h
    multiplier = steps if phi >= 1.0 else phi * (1.0 - np.power(phi, steps)) / (1.0 - phi)
    return level + multiplier * trend


def _theta_prediction(history: np.ndarray, periods: int) -> np.ndarray:
    """Theta yöntemi, yarım-eğim biçiminde.

    M3 yarışmasını kazanan yöntem. Özü şudur: uzun dönemli doğrusal eğimi
    tamamen değil YARISINI taşı. Sönümlemenin farklı bir yoldan elde edilmiş
    hâli gibi davranır ve iş verisinde şaşırtıcı ölçüde sağlamdır. Burada
    klasik iki-theta ayrıştırması yerine bu bilinen sadeleştirme kullanılır;
    davranışı yakındır ve ek parametre gerektirmez.
    """
    values = np.asarray(history, dtype=float)
    observation_count = len(values)
    if observation_count < 4:
        return np.full(periods, float(values[-1]), dtype=float)
    positions = np.arange(observation_count, dtype=float)
    slope = float(np.polyfit(positions, values, 1)[0])
    alpha = _fit_ses_alpha(values)
    level = float(values[0])
    for observation in values[1:]:
        level += alpha * (float(observation) - level)
    steps = np.arange(1, periods + 1, dtype=float)
    return level + 0.5 * slope * steps


# Ogrenilmis takvim duzeltmesi icin esikler.
#
# Ayni takvim konumunda GECMIS yillarda tekrar eden sapma, ancak hem yeterince
# BUYUK hem de yeterince TUTARLI ise uygulanir. Ikisi birden gerekir: buyuk ama
# isareti degisen bir sapma gurultudur, tutarli ama minik olan zaten modelin
# icindedir.
# Adayin SUNULMASI icin gereken gecmis: tahmin edilen konumun gecen yildaki
# karsiligi veride bulunmali. Iki TAM cevrim istemek uc yillik veri gerektirir
# ve iki yillik serilerde adayi tamamen elerdi.
# Iki gecmis gozlem sart: tek gozlem, tekrar ettigi DOGRULANMAMIS bir sapmadir.
# Olculdu (`benchmarks/`, iki yillik bike serisi): tek gozleme izin verildiginde
# mekanizma her yerde asilsiz tetikleniyor ve CV composite'i 0.185'ten 0.390'a
# cikariyor — esik ne kadar sikilastirilirsa sikilastirilsin. Tekrari
# dogrulamak icin ayni konumu EN AZ IKI kez gormek gerekir, bu da ucuncu bir
# yillik cevrim demektir.
# Iki tam cevrim, ucuncu cevrimin ilerisindeki bir konum icin IKI gecmis
# gozlem saglar. Gozlem sayisi ayrica asagida acikca kontrol edilir; bu esik
# yalnizca aday hic sunulmasin diye kaba bir on eleme.
_HOLIDAY_MIN_CYCLES = 2.0
_HOLIDAY_MIN_OBSERVATIONS = 2
_HOLIDAY_WINDOW = 1          # +/- gun: tatiller yillar arasi bir gun kayabilir
# Kac gecmis yil gozlendiyse esik o kadar gevser. Tek gozlem, tekrar ettigi
# dogrulanmamis bir sapmadir: bir kerelik bir aksaklik da olabilir, o yuzden
# ancak BELIRGIN olcude buyukse dikkate alinir. Iki ve uzeri gozlem birbirini
# dogrular, orada daha kucuk etkiler de anlamlidir.
# Etki esigi MEDYAN MUTLAK ARTIK cinsindendir. Gauss gurultusunde
# medyan|artik| ~ 0.674 sigma; dolayisiyla 2.5 kati ~1.7 sigma eder, yani
# siradan dalgalanmanin belirgin disi.
#
# Onceki deger 0.25 idi ve bu ~0.17 sigma demekti — artiklarin cogu bu esigi
# asiyordu. Isaret uyusmasi kosulu yarisini eliyordu ama kalan yarisi saf
# gurultuden dogan asilsiz duzeltmelerdi. Tekrar eden bir takvim olayindan
# soz edebilmek icin sapmanin olagan degiskenligin ACIKCA disinda olmasi
# gerekir; aksi halde "tatil" ile "gurultu" ayirt edilemez.
_HOLIDAY_MIN_EFFECT = 2.5
_HOLIDAY_MIN_AGREEMENT = 1.0 # birden fazla yil varsa TAMAMI ayni isarette olmali


def _learned_calendar_adjustment(
    history: np.ndarray,
    fitted: np.ndarray,
    periods: int,
    long_period: float,
) -> np.ndarray:
    """Ayni takvim konumunda her yil tekrar eden sapmayi ogrenir.

    Fourier harmonikleri yillik cevrimin GENEL seklini yakalar ama keskin,
    birkac gunluk takvim olaylarini yakalayamaz: 3. dereceden bir harmonigin
    cozunurlugu ~120 gundur, Noel cokusu ise 3 gunluktur. Olculdu
    (`benchmarks/`): `bike_total_winter` serisinde 24-26 Aralik degerleri
    241-558'e duserken model ~2950 tahmin ediyordu; tatil gunleri o penceredeki
    hatanin %34'unu olusturuyordu.

    Bu duzeltme takvim DOSYASI kullanmaz — hangi gunlerin tatil oldugunu
    bilmesi gerekmez. Yalnizca sunu sorar: gecmis yillarda bu takvim
    konumunda model sistematik olarak yaniliyor muydu? Eger evet ve sapma her
    yil AYNI yonde ise, ayni sapma tekrar beklenir.

    Bunun dogal siniri sudur: yalnizca KONUMU sabit olan olaylari yakalar.
    Noel, yilbasi, 23 Nisan, 29 Ekim boyledir. Ramazan ve Kurban her yil ~11
    gun kaydigi icin BOYLE DEGILDIR ve bu mekanizmayla yakalanamaz; onlar icin
    hicri takvimden turetilen acik bir takvim gerekir. Bu, bilinen ve kayitli
    bir sinirdir.
    """
    history = np.asarray(history, dtype=float)
    fitted = np.asarray(fitted, dtype=float)
    observation_count = len(history)
    period = int(round(long_period))
    if period < 2 or observation_count < period * _HOLIDAY_MIN_CYCLES:
        return np.zeros(periods, dtype=float)

    residuals = history - fitted
    scale = float(np.median(np.abs(residuals)))
    if scale <= 1e-12:
        return np.zeros(periods, dtype=float)

    adjustment = np.zeros(periods, dtype=float)
    for step in range(periods):
        future_position = observation_count + step
        gathered: list[float] = []
        year = 1
        while True:
            centre = future_position - year * period
            if centre - _HOLIDAY_WINDOW < 0:
                break
            window = residuals[
                max(0, centre - _HOLIDAY_WINDOW) : min(observation_count, centre + _HOLIDAY_WINDOW + 1)
            ]
            if len(window):
                # Penceredeki EN BUYUK sapma alinir: tatil etkisi keskindir ve
                # ortalama almak onu komsu normal gunlerle sulandirir.
                gathered.append(float(window[np.argmax(np.abs(window))]))
            year += 1
        if len(gathered) < _HOLIDAY_MIN_OBSERVATIONS:
            continue
        values = np.asarray(gathered, dtype=float)
        effect = float(np.median(values))
        agreement = float(np.mean(np.sign(values) == np.sign(effect)))
        if agreement >= _HOLIDAY_MIN_AGREEMENT and abs(effect) >= _HOLIDAY_MIN_EFFECT * scale:
            adjustment[step] = effect
    return adjustment


def _predict(spec: CandidateSpec, history: np.ndarray, periods: int) -> np.ndarray:
    """Adayi calistirir; `log_space` isaretliyse carpimsal uzayda calistirir.

    Donusum TEK bir yerde ele alinir. Once her aday kendi log varyantini
    icinde tasiyordu (`calendar_harmonic_log`); bu, her yeni aday icin ayni
    kodun tekrar yazilmasi demekti. Burasi tek mekanizma: gecmis log1p ile
    donusturulur, aday hicbir sey bilmeden calisir, sonuc expm1 ile geri
    alinir.

    Neden log1p/expm1 ve neden bias duzeltmesi yok: log uzayindaki bir
    tahminin tersi, orijinal uzayda MEDYANDIR. Ortalamaya cevirmek icin
    exp(sigma^2/2) carpani eklenebilirdi ama istemiyoruz — secim ve raporlama
    MAE tabanli ve MAE'yi minimize eden istatistik tam olarak medyandir.
    Duzeltme eklemek tahminleri sistematik olarak yukari kaydirip MAE'yi
    kotulestirirdi.
    """
    if periods < 1:
        return np.asarray([], dtype=float)
    if not spec.parameters.get("log_space"):
        return _predict_core(spec, history, periods)
    transformed = np.log1p(np.maximum(np.asarray(history, dtype=float), 0.0))
    return np.maximum(np.expm1(_predict_core(spec, transformed, periods)), 0.0)


def _base_name(spec: CandidateSpec) -> str:
    """`ses_log` -> `ses`. Rapordaki model adi ayri kalsin diye son ek adda tutulur."""
    return spec.name[:-4] if spec.name.endswith("_log") else spec.name


def _predict_core(spec: CandidateSpec, history: np.ndarray, periods: int) -> np.ndarray:
    """Aday dagitimi. `history` cagiran tarafindan zaten donusturulmus olabilir."""
    if spec.name == "naive_last_value":
        return np.full(periods, float(history[-1]), dtype=float)
    if _base_name(spec) == "moving_average_3":
        return _moving_average_prediction(history, periods, spec.parameters.get("window", 3))
    if spec.name == "seasonal_naive":
        return _seasonal_naive_prediction(history, periods, spec.parameters["lag"])
    if _base_name(spec) == "seasonal_mean":
        return _seasonal_mean_prediction(
            history,
            periods,
            spec.parameters["lag"],
            spec.parameters.get("cycles", 2),
        )
    if spec.name == "seasonal_growth":
        return _seasonal_growth_prediction(history, periods, spec.parameters["lag"])
    if _base_name(spec) == "linear_recent":
        return _linear_prediction(history, periods, int(spec.parameters.get("window", 90)))
    if _base_name(spec) == "huber_trend":
        return _huber_prediction(history, periods, None)
    if _base_name(spec) == "huber_recent":
        return _huber_prediction(history, periods, int(spec.parameters.get("window", 90)))
    if _base_name(spec) == "damped_drift":
        return _damped_drift_prediction(history, periods, float(spec.parameters.get("phi", 0.90)))
    if _base_name(spec) == "ses":
        return _ses_prediction(history, periods)
    if _base_name(spec) == "holt_damped":
        return _holt_prediction(history, periods, damped=True)
    if _base_name(spec) == "holt_linear":
        return _holt_prediction(history, periods, damped=False)
    if _base_name(spec) == "theta":
        return _theta_prediction(history, periods)
    if spec.name == "croston":
        return _croston_prediction(history, periods, float(spec.parameters.get("alpha", 0.10)))
    if spec.name == "tree_autoregression":
        return _tree_autoregression_prediction(history, periods, int(spec.parameters.get("lag", 14)))
    if spec.name == "combination":
        # Uyeler `_predict` uzerinden cagrilir, `_predict_core` degil: boylece
        # her uyenin kendi `log_space` donusumu korunur.
        member_forecasts = [_predict(member, history, periods) for member in spec.members]
        return np.mean(np.vstack(member_forecasts), axis=0)
    if spec.name.startswith("calendar_harmonic"):
        short_lag = int(spec.parameters.get("short_lag", 0))
        long_period = float(spec.parameters["long_period"])
        order = int(spec.parameters.get("order", 2))
        if not spec.parameters.get("learn_calendar"):
            return _calendar_harmonic_prediction(history, periods, short_lag, long_period, order)
        future, fitted = _calendar_harmonic_prediction(
            history, periods, short_lag, long_period, order, with_fitted=True
        )
        return future + _learned_calendar_adjustment(history, fitted, periods, long_period)
    return _linear_prediction(history, periods)


def _infer_frequency(date_series: pd.Series) -> tuple[str | None, float, str]:
    # Tarihler ortak `parse_dates` ile cozulur. Burada eskiden bayraksiz
    # `pd.to_datetime` cagriliyordu; pandas gg.aa.yyyy degerlerini ABD bicimi
    # okuyor, "20.01.2026" gibi gunu 12'den buyuk satirlar NaT oluyordu.
    # Olculdu: gunluk bir Turkce seride 6 tarihin 2'si dusuyor ve medyan aralik
    # 1 gun yerine 30,5 gun cikiyordu — gunluk veri "aylik" sanilip tahmin ufku
    # aylarca ileriye kayiyordu.
    dates = pd.DatetimeIndex(parse_dates(date_series)).dropna().sort_values().unique()
    if len(dates) < 2:
        return None, 1.0, "unknown"
    inferred: str | None = None
    if len(dates) >= 3:
        try:
            inferred = pd.infer_freq(dates)
        except ValueError:
            inferred = None
    # `asi8` birim bağımlıdır (pandas 3 ile nanosaniye varsayımı bozuluyor ve
    # aylık bir seri 0.03 günlük adım gibi görünüyordu). `timedelta64` ile
    # bölmek birimden bağımsız olarak gün farkını verir.
    differences = np.diff(dates.to_numpy()) / np.timedelta64(1, "D")
    differences = differences[differences > 0]
    median_days = float(np.median(differences)) if len(differences) else 1.0
    weekdays_only = bool(np.all(dates.weekday < 5))
    business_like = weekdays_only and len(differences) > 0 and float(
        np.mean(np.isin(np.round(differences).astype(int), [1, 3]))
    ) >= 0.80
    if business_like:
        return "B", 1.0, "business_day_pattern"
    tolerance = max(1.0, median_days * 0.15)
    regularity = float(np.mean(np.abs(differences - median_days) <= tolerance)) if len(differences) else 0.0
    if inferred:
        return inferred, median_days, "pandas_infer_freq"
    if regularity >= 0.95:
        if 0.75 <= median_days <= 1.5:
            return "D", median_days, "median_daily"
        if 5.5 <= median_days <= 8.5:
            return "7D", median_days, "median_weekly"
        if 25 <= median_days <= 35:
            return "MS", median_days, "median_monthly"
        if 75 <= median_days <= 105:
            return "QS", median_days, "median_quarterly"
    return None, max(median_days, 1.0), "irregular"


def _future_dates(date_series: pd.Series, periods: int, frequency: str | None, cadence_days: float) -> list[pd.Timestamp]:
    # Son gozlem tarihi, frekans hesabiyla ayni yorumla bulunmak zorunda;
    # aksi halde tahminin baslangic noktasi kayar. `parse_dates` cozulemeyen
    # degeri NaT yapar: eskiden `errors="coerce"` yoktu ve tek bir bozuk deger
    # tum istegi patlatirdi.
    parsed_dates = parse_dates(date_series).dropna()
    if parsed_dates.empty:
        return []
    last_date = pd.Timestamp(parsed_dates.max())
    if frequency:
        try:
            return list(pd.date_range(start=last_date, periods=periods + 1, freq=frequency)[1:])
        except (ValueError, TypeError):
            pass
    return [last_date + pd.Timedelta(days=cadence_days * step) for step in range(1, periods + 1)]


def _seasonal_spec(frequency: str | None, cadence_days: float, n: int) -> tuple[int, str] | None:
    # Seasonality is enabled only for a regular, explicitly inferred frequency.
    # A median gap by itself is not enough: missing/irregular dates would make a
    # positional seasonal lag refer to the wrong calendar period.
    if frequency is None:
        return None
    normalized = frequency.upper()
    lag: int | None = None
    label = ""
    if normalized.startswith("B"):
        lag, label = 5, "weekly cycle in business-day data"
    elif normalized.startswith("D"):
        lag, label = 7, "weekly cycle in daily data"
    elif normalized.startswith("W") or normalized == "7D":
        lag, label = 52, "annual cycle in weekly data"
    elif normalized.startswith("M"):
        lag, label = 12, "annual cycle in monthly data"
    elif normalized.startswith("Q"):
        lag, label = 4, "annual cycle in quarterly data"
    if lag is None or n < lag * 2:
        return None
    return lag, label


# Yıllık deseni güvenle kestirmek için gereken en az çevrim sayısı. Tam bir
# çevrimle harmonikler matematiksel olarak çözülebilir ama tekrar gözlenmediği
# için desenin gerçek mi rastlantı mı olduğu ayırt edilemez; 1.5 çevrim, en az
# bir kısmî tekrar görmeyi garanti eder.
_MIN_LONG_SEASONAL_CYCLES = 1.5


def _annual_period_positions(frequency: str | None) -> float | None:
    """Frekansa karsilik gelen yillik cevrimin KONUM cinsinden uzunlugu.

    Seri kusursuz duzenli oldugu icin (motor duzensiz seriyi reddediyor) konum
    ile takvim arasinda birebir eslesme vardir; yillik cevrim bu yuzden konum
    sayisi olarak ifade edilebilir.
    """
    if frequency is None:
        return None
    normalized = frequency.upper()
    if normalized.startswith("B"):
        return 261.0
    if normalized.startswith("D"):
        return 365.25
    if normalized.startswith("W") or normalized == "7D":
        return 52.0
    if normalized.startswith("M"):
        return 12.0
    if normalized.startswith("Q"):
        return 4.0
    return None


# Yil-yila normal dalgalanma payi. Bu esigin altindaki sapmalar bir seyin
# kacirildiginin degil, serinin dogal degiskenliginin isaretidir.
_ANALOGUE_TOLERANCE = 0.15
# Sapmanin guvene donusum katsayisi. Buyukluk bilincli bir yargidir: toleransin
# iki katina cikan bir sapma guvenin ~%20'sine mal olur, ve toplam indirim
# hicbir kosulda %45'i gecmez.
_ANALOGUE_SENSITIVITY = 1.2
_ANALOGUE_TRUST_FLOOR = 0.55
# Kullaniciya YAZILI uyari verme esigi, guven indiriminden ayridir. Indirim
# 0.15'ten itibaren yumusak baslar ve kucuk sapmalarda ihmal edilebilir
# (0.18 -> 0.96); ama bir uyari metni kesin bir iddiadir ve sinirdaki sinyalde
# konusmamalidir. 20 puan, bir is serisinin gecen yilki ayni donem davranisindan
# "belirgin sekilde ayrildi" demek icin savunulabilir bir esiktir; olcumden
# turetilmedi. Not: `bike_total_summer` 0.18 ile bu esigin hemen altinda kaliyor
# ve orada tahmin gercekten isabetliydi — yani ayrim dar, esik hassas.
_ANALOGUE_WARNING_THRESHOLD = 0.20


def _seasonal_analogue_divergence(
    values: np.ndarray,
    forecast: np.ndarray,
    period: float,
    horizon: int,
) -> float | None:
    """Gecen yil AYNI takvim penceresinde olan sey, tahminde tekrar ediyor mu?

    Olculdu (`benchmarks/`, forecasting_v7.6): `bike_total_winter` serisinde
    motor kendi hatasini %16.8 bildiriyordu, gerceklesen %79.6'ydi — 4.7 kat
    iyimser, ve notu "medium"du. Sebep yapisaldir: motorun nihai test penceresi
    2012-07-27..12-17 arasi (ortalama 3628, yuksek sezon), tahmin edilen pencere
    ise 12-18..12-31 (ortalama 1458, tatil cokusU). Motor kendini yuksek sezonda
    olcup dusuk sezonu tahmin ediyordu; %16.8 kendi penceresi icin durusttu ama
    transfer olmuyordu.

    Motor bunu takvim dosyasi olmadan bilebilir: gecen yil ayni konumda seri ne
    yaptiysa, bu yil da benzerini beklemek gerekir. Olcum modelden bagimsizdir —
    yalnizca serinin kendi gecmisini kullanir:

        gecen yil orani = ortalama(gecen yil ayni pencere) / ortalama(onceki h gun)
        tahmin orani    = ortalama(tahmin)                 / ortalama(son h gun)

    Ikisinin farki, tahminin tekrarlayan bir takvim olayini yeniden uretip
    uretmedigini soyler. Olculen degerler: kis pencerelerinde +0.25 ve +0.28
    (tahmin tekrarlayan dususu kacirmis), sonbaharda -0.03 ve yazda +0.18
    (yanlis alarm yok).

    Isaret anlamlidir ama her iki yon de onemlidir: tahmin tekrarlayan bir
    dususu de bir sicramayi da (or. yil sonu kampanyasi) kacirabilir.
    """
    values = np.asarray(values, dtype=float)
    forecast = np.asarray(forecast, dtype=float)
    observation_count = len(values)
    period_positions = int(round(period))
    if period_positions < 2 or horizon < 1:
        return None
    # Gecen yilki pencere VE onun oncesindeki taban, ikisi de gecmiste olmali.
    if observation_count < period_positions + 2 * horizon:
        return None
    start = observation_count - period_positions
    analogue_window = values[start : start + horizon]
    analogue_baseline = values[start - horizon : start]
    current_baseline = values[observation_count - horizon :]
    if len(analogue_window) < horizon or len(analogue_baseline) < horizon:
        return None

    def ratio(window: np.ndarray, baseline: np.ndarray) -> float | None:
        base = float(np.mean(np.abs(baseline)))
        if base <= 1e-9:
            return None
        return float(np.mean(window) / base)

    analogue_ratio = ratio(analogue_window, analogue_baseline)
    forecast_ratio = ratio(forecast, current_baseline)
    if analogue_ratio is None or forecast_ratio is None:
        return None
    if not (math.isfinite(analogue_ratio) and math.isfinite(forecast_ratio)):
        return None
    return forecast_ratio - analogue_ratio


def _analogue_trust(divergence: float | None) -> float:
    """Sapmayi yumusak bir guven carpanina cevirir; ucurum yok."""
    if divergence is None or not math.isfinite(divergence):
        return 1.0
    excess = max(0.0, abs(float(divergence)) - _ANALOGUE_TOLERANCE)
    return max(_ANALOGUE_TRUST_FLOOR, 1.0 - _ANALOGUE_SENSITIVITY * excess)


def _long_seasonal_period(frequency: str | None, observation_count: int) -> float | None:
    """Kısa mevsimsel lag'in üstünde AYRICA bir yıllık çevrim var mı?

    Yalnız günlük ve iş günü verisinde anlamlıdır: haftalık veride kısa lag
    zaten 52 (yıllık), aylıkta 12, çeyreklikte 4 — yani bu frekanslarda yıllık
    desen tek mevsimsel lag olarak halihazırda temsil ediliyor. İkinci bir
    periyot yalnız kısa lag'in haftalık olduğu yerde bilgi ekler.
    """
    if frequency is None:
        return None
    normalized = frequency.upper()
    if normalized.startswith("B"):
        period = 261.0  # yılda yaklaşık iş günü sayısı
    elif normalized.startswith("D"):
        period = 365.25
    else:
        return None
    if observation_count < period * _MIN_LONG_SEASONAL_CYCLES:
        return None
    return period


def _validation_horizons(
    frequency: str | None,
    primary_horizon: int,
    development_rows: int,
) -> list[int]:
    """Choose calendar-appropriate horizons without overwhelming short series."""
    primary = max(1, min(int(primary_horizon), max(1, development_rows // 4)))
    candidates = [primary]
    normalized = (frequency or "").upper()
    if normalized.startswith(("D", "B")):
        candidates.extend([7, 14, 28])
    elif normalized.startswith("W") or normalized == "7D":
        candidates.extend([4, 13, 26])
    elif normalized.startswith("M"):
        candidates.extend([3, 6, 12])
    elif normalized.startswith("Q"):
        candidates.extend([2, 4])
    # At least roughly three horizons must fit: two for training context and one
    # for validation. This avoids a single long, weakly supported fold.
    return sorted({h for h in candidates if h >= 1 and development_rows >= h * 3}) or [primary]


def _final_test_rows(observation_count: int, periods: int) -> int:
    """Reserve an untouched test without consuming most of seasonal history."""
    base = max(2, int(math.ceil(observation_count * 0.20)))
    requested_horizon = min(max(2, int(periods)), max(2, observation_count // 4))
    return min(max(base, requested_horizon), max(2, observation_count // 3))


def _infer_bounds(values: np.ndarray, target_column: str) -> tuple[float | None, float | None]:
    """Infer only defensible domain bounds from target semantics.

    Historical observations being non-negative is not enough to prove that the
    underlying variable can never be negative. Bounds are therefore applied only
    when the target name clearly denotes a non-negative business quantity.
    """
    del values  # Kept in the signature for API compatibility and future rules.
    name = _normalize(target_column)
    non_negative = bool(re.search(
        r"ciro|gelir|revenue|sales|satis|amount|tutar|adet|quantity|qty|miktar|count|stok|stock|price|fiyat|visitor|ziyaret|traffic|trafik|demand|talep",
        name,
    ))
    signed = bool(re.search(
        r"kar|profit|loss|zarar|margin|marj|growth|buyume|change|degisim|delta|fark|difference|variance|varyans|balance|bakiye|cash flow|nakit akis|temperature|sicaklik",
        name,
    ))
    if non_negative and not signed:
        return 0.0, None
    return None, None


def _clip(values: np.ndarray, lower: float | None, upper: float | None) -> np.ndarray:
    result = np.asarray(values, dtype=float)
    if lower is not None:
        result = np.maximum(result, lower)
    if upper is not None:
        result = np.minimum(result, upper)
    return result


def _candidate_specs(
    seasonal: tuple[int, str] | None,
    development_values: np.ndarray,
    long_period: float | None = None,
) -> list[CandidateSpec]:
    development_rows = len(development_values)
    specs = [
        CandidateSpec("naive_last_value", "Naive last value", {}, 0),
        CandidateSpec("moving_average_3", "3-point moving average", {"window": 3}, 1),
        CandidateSpec("damped_drift", "Damped robust drift", {"phi": 0.90}, 2),
        CandidateSpec("huber_trend", "Robust Huber trend", {}, 3),
        CandidateSpec("linear_trend", "Linear trend", {}, 5),
    ]
    # Ustel duzeltme ailesi. SES trendsiz seviye kaymasini, sonumlu Holt
    # yavaslayan trendi, Theta ise uzun donemli egimin yarisini tasiyan
    # saglam ara noktayi temsil eder. Sonumsuz Holt kasten YOK: sonsuza giden
    # trend zaten `linear_trend` tarafindan temsil ediliyor ve olculen sorun
    # tam olarak asiri ekstrapolasyondu.
    if development_rows >= 8:
        specs.append(CandidateSpec("ses", "Simple exponential smoothing", {}, 1))
    if development_rows >= 12:
        specs.append(CandidateSpec("holt_damped", "Damped Holt trend", {}, 2))
        specs.append(CandidateSpec("theta", "Theta method (half slope)", {}, 2))
    if development_rows >= 30:
        window = min(90, development_rows)
        specs.append(CandidateSpec("huber_recent", "Recent-window robust Huber trend", {"window": window}, 3))
        specs.append(CandidateSpec("linear_recent", "Recent-window linear trend", {"window": window}, 4))
    if development_rows >= 60:
        tree_lag = min(28, seasonal[0] if seasonal is not None else 14)
        specs.append(CandidateSpec(
            "tree_autoregression",
            f"Random forest lag autoregression (lag {tree_lag})",
            {"lag": tree_lag},
            6,
        ))
    if seasonal is not None:
        lag, _ = seasonal
        specs.extend([
            CandidateSpec("seasonal_naive", f"Seasonal naive (lag {lag})", {"lag": lag}, 2, min_history=lag * 2),
            CandidateSpec("seasonal_mean", f"Seasonal mean (lag {lag})", {"lag": lag, "cycles": 3}, 4, min_history=lag * 2),
        ])
        # Multiplicative seasonal growth is meaningful only for predominantly
        # positive, non-negative level series. Profit/loss and balance series can
        # cross zero, where ratios become unstable or economically meaningless.
        positive_share = float(np.mean(development_values > 1e-9))
        if np.all(development_values >= -1e-12) and positive_share >= 0.80:
            specs.append(CandidateSpec("seasonal_growth", f"Seasonal growth (lag {lag})", {"lag": lag}, 3, min_history=lag * 2))
    if development_rows >= 20 and np.all(development_values >= -1e-12):
        zero_fraction = float(np.mean(np.abs(development_values) <= 1e-12))
        if zero_fraction >= 0.20:
            specs.append(CandidateSpec("croston", "Croston intermittent-demand baseline", {"alpha": 0.10}, 3))
    if long_period is not None:
        # Harmonik derecesi veri uzunluğuna bağlanır: iki tam çevrimin altında
        # yüksek dereceli terimler tekrar gözlemlenmemiş dalgalanmalara uyar.
        order = 3 if development_rows >= long_period * 2 else 2
        short_lag = seasonal[0] if seasonal is not None else 0
        parameters = {"short_lag": short_lag, "long_period": long_period, "order": order}
        minimum = int(long_period * _MIN_LONG_SEASONAL_CYCLES)
        specs.append(CandidateSpec(
            "calendar_harmonic",
            f"Additive weekly + annual harmonic regression (period {long_period:.0f}, order {order})",
            parameters,
            3,
            min_history=minimum,
        ))
        # Öğrenilmiş takvim düzeltmeli varyant İKİ tam çevrim ister: aynı
        # takvim konumunda tekrar eden bir sapmadan söz edebilmek için o konumu
        # en az iki kez görmüş olmak gerekir.
        if development_rows >= long_period * _HOLIDAY_MIN_CYCLES:
            specs.append(CandidateSpec(
                "calendar_harmonic_holiday",
                f"Harmonic regression with learned calendar effects (period {long_period:.0f}, order {order})",
                {**parameters, "learn_calendar": True},
                4,
                min_history=int(long_period * _HOLIDAY_MIN_CYCLES),
            ))
            if np.all(development_values >= -1e-12):
                specs.append(CandidateSpec(
                    "calendar_harmonic_holiday_log",
                    f"Multiplicative harmonic regression with learned calendar effects (period {long_period:.0f})",
                    {**parameters, "learn_calendar": True, "log_space": True},
                    5,
                    min_history=int(long_period * _HOLIDAY_MIN_CYCLES),
                ))

        # Çarpımsal varyant yalnız negatif olmayan serilerde anlamlıdır;
        # kâr/zarar gibi sıfırı geçen serilerde log tanımsızdır.
        if np.all(development_values >= -1e-12):
            specs.append(CandidateSpec(
                "calendar_harmonic_log",
                f"Multiplicative weekly + annual harmonic regression (period {long_period:.0f}, order {order})",
                {**parameters, "log_space": True},
                4,
                min_history=minimum,
            ))

    # Carpimsal varyantlar. Bir serinin mevsimsel/trend etkisi toplamsal mi
    # yoksa oransal mi oldugu veriden bilinmez ve seriye gore degisir; talep ve
    # ciro serilerinde genellikle oransaldir (hafta sonu artisi yazin mutlak
    # olarak kisa gore cok daha buyuktur, varyans seviyeyle birlikte buyur).
    # Bu yuzden varsayimi biz secmiyoruz: iki uzayi da aday olarak sunup
    # secimi ayni rolling-origin dogrulamasina birakiyoruz.
    #
    # Havuz kasten dar tutuldu. Log altinda DEGISMEYEN adaylar disarida:
    # `naive_last_value` ve `seasonal_naive` gecmis degerleri oldugu gibi
    # kopyalar, log-exp turu geri getirir — ayni tahmin, bosa maliyet.
    # `seasonal_growth` zaten carpimsal kurulmus. `croston` disarida cunku
    # araliklinin sifirlarinda log1p'nin +1 kaymasi kucuk sayilari carpitir.
    # `tree_autoregression` disarida cunku maliyeti yuksek ve agac zaten
    # monoton donusumlere buyuk olcude duyarsiz.
    if np.all(development_values >= -1e-12):
        multiplicative_bases = {
            "ses", "holt_damped", "theta", "damped_drift",
            "linear_trend", "huber_trend", "moving_average_3", "seasonal_mean",
        }
        for spec in [item for item in specs if item.name in multiplicative_bases]:
            specs.append(CandidateSpec(
                f"{spec.name}_log",
                f"{spec.label} (multiplicative)",
                {**spec.parameters, "log_space": True},
                spec.priority + 1,
                min_history=spec.min_history,
            ))
    return specs

# Harmana kac aday girer. Literaturde 3-5 arasi tutarli sekilde iyi calisir;
# daha fazlasi zayif adaylari da katip kazanci seyreltir, daha azi harmanin
# asil faydasi olan "farkli hatalarin birbirini goturmesi" etkisini zayiflatir.
_COMBINATION_SIZE = 3
# Kazananin composite skorundan bu orandan fazla kotu olan aday harmana girmez.
_COMBINATION_TOLERANCE = 0.10


def _combination_spec(evaluations: list[dict[str, Any]]) -> CandidateSpec | None:
    """En iyi birkac adayi harmanlayan bir aday uretir — ya da uretmez.

    Tahmin literaturundeki en tutarli tek iyilestirme model KOMBINASYONUDUR:
    farkli modellerin hatalari tam olarak ortusmedigi icin ortalamalari, tek
    tek hepsinden daha kararli olma egilimindedir.

    Onemli olan bunu bir IDDIA olarak degil bir ADAY olarak eklemektir. Harman
    da diger herkes gibi ayni rolling-origin protokolunde yarisir; kazanip
    kazanmadigina dogrulama karar verir. Boylece harmanin yardim etmedigi
    serilerde (ornegin tek bir modelin acik ara dogru oldugu durumlarda)
    kendiliginden elenir.

    `min_history` uyelerin en buyugudur: harman ancak butun uyeleri
    kurulabildigi katlarda degerlendirilebilir.
    """
    ranked = sorted(
        evaluations,
        key=lambda item: (item["composite_score"], item["spec"].priority, item["spec"].name),
    )
    # Harman YALNIZ kazananla yarisabilecek kadar iyi adaylari alir.
    #
    # Olculdu (`benchmarks/`, forecasting_v8.0): kosulsuz harman motorun ZAYIF
    # oldugu ailelerde belirgin yardim ediyordu (`real_weekly_revenue` 2.037 ->
    # 1.772, `real_daily_demand` 0.983 -> 0.882, gercek veride tabani gecme
    # orani 0.318 -> 0.409) ama GUCLU oldugu ailelerde suluyordu
    # (`monthly_trend` 0.108 -> 0.114, `daily_weekend_retail` 0.915 -> 1.108).
    #
    # Teori de tam bunu soyler: harmanin faydasi, hangi modelin dogru oldugunu
    # bilememekten gelir. Adaylar birbirine yakinsa ortalama varyansi dusurur;
    # biri acik ara dogruysa, zayif adaylari ona karistirmak yalnizca bozar.
    # Bu yuzden esik bir "uyelik" kurali olarak yazildi: kazanandan belirgin
    # sekilde kotu olan aday harmana hic girmez, ve tek uye kalirsa harman
    # uretilmez. Yuzde, bir adayin "acik ara daha iyi" sayilmasi icin makul bir
    # yargidir; olcumden turetilmedi.
    best_score = float(ranked[0]["composite_score"])
    members = [
        item["spec"]
        for item in ranked[:_COMBINATION_SIZE]
        if best_score <= 1e-12
        or (float(item["composite_score"]) - best_score) / abs(best_score) <= _COMBINATION_TOLERANCE
    ]
    # Kendisi de bir harman olan adayi uye almayiz; ic ice harman, agirliklari
    # sessizce carpitir ve hangi modelin ne kadar katkida bulundugunu okunamaz
    # hale getirir.
    members = [member for member in members if member.name != "combination"]
    if len(members) < 2:
        return None
    return CandidateSpec(
        "combination",
        "Combination of " + ", ".join(member.name for member in members),
        {},
        max(member.priority for member in members) + 1,
        min_history=max(member.min_history for member in members),
        members=tuple(members),
    )


def _rolling_origins(n: int, horizon: int, minimum_train: int, max_folds: int = 8) -> list[int]:
    latest_origin = n - horizon
    if latest_origin < minimum_train:
        return []
    available = list(range(minimum_train, latest_origin + 1, horizon))
    if not available or available[-1] != latest_origin:
        available.append(latest_origin)
    if len(available) <= max_folds:
        return available
    indices = np.linspace(0, len(available) - 1, max_folds, dtype=int)
    return sorted({available[int(index)] for index in indices})


def _evaluate_candidate(
    spec: CandidateSpec,
    values: np.ndarray,
    origins: list[int],
    horizon: int,
    lower: float | None,
    upper: float | None,
    mase_lag: int | None,
) -> dict[str, Any] | None:
    actual_parts: list[np.ndarray] = []
    predicted_parts: list[np.ndarray] = []
    naive_prediction_parts: list[np.ndarray] = []
    scale_error_parts: list[np.ndarray] = []
    horizon_steps: list[int] = []
    # Kat basina TOPLAM hata (isaretli). Toplam ufuk araligi bundan uretilir:
    # adim adim araliklari toplamak yanlistir cunku adimlarin hatalari bagimsiz
    # degildir — model bir donemde yuksek tahmin ettiyse ertesi donemde de
    # yuksek tahmin etme egilimindedir. Kat toplamlarini dogrudan olcmek, o
    # bagimliligin yapisini varsayim yapmadan yakalar.
    aggregate_errors: list[float] = []
    used_origins = 0
    for origin in origins:
        history = values[:origin]
        if len(history) < 2:
            continue
        if len(history) < spec.min_history:
            continue
        if spec.name.startswith("seasonal") and len(history) < spec.parameters["lag"] * 2:
            continue
        actual = values[origin : origin + horizon]
        if len(actual) == 0:
            continue
        predicted = _clip(_predict(spec, history, len(actual)), lower, upper)
        naive = np.full(len(actual), float(history[-1]), dtype=float)
        actual_parts.append(actual)
        predicted_parts.append(predicted)
        naive_prediction_parts.append(naive)
        scale = _mase_scale_errors(history, mase_lag)
        if scale is not None:
            scale_error_parts.append(scale)
        horizon_steps.extend(range(1, len(actual) + 1))
        # Yalniz TAM kapanan katlar sayilir; eksik bir kat, farkli uzunlukta
        # bir toplami temsil eder ve ayni dagilimdan gelmez.
        if len(actual) == horizon:
            aggregate_errors.append(float(np.sum(actual) - np.sum(predicted)))
        used_origins += 1
    if not actual_parts:
        return None
    actual_all = np.concatenate(actual_parts)
    predicted_all = np.concatenate(predicted_parts)
    naive_predictions = np.concatenate(naive_prediction_parts)
    scale_errors = np.concatenate([part for part in scale_error_parts if len(part)]) if any(len(part) for part in scale_error_parts) else None
    metrics = _score(actual_all, predicted_all, scale_errors, naive_predictions)
    scale = max(float(np.mean(np.abs(actual_all))), 1e-9)
    wape_component = (metrics["wape"] or 0.0) / 100.0 if metrics["wape"] is not None else metrics["smape"] / 100.0
    baseline_ratio = metrics["mae_vs_naive_ratio"]
    baseline_penalty = min(float(baseline_ratio), 2.0) if baseline_ratio is not None else 2.0
    composite = (
        0.35 * min(metrics["smape"] / 100.0, 2.0)
        + 0.25 * min(wape_component, 2.0)
        + 0.20 * min(metrics["mae"] / scale, 2.0)
        + 0.10 * min(metrics["rmse"] / scale, 2.0)
        + 0.10 * baseline_penalty
    )
    return {
        "spec": spec,
        "actual": actual_all,
        "predicted": predicted_all,
        "naive_predictions": naive_predictions,
        "residuals": np.abs(actual_all - predicted_all),
        # Isaretli hata: aralik ASIMETRIK olabilsin diye. Mutlak degerler
        # metrikler icin kalir; isaret yalnizca bandin hangi tarafinin ne kadar
        # genis olmasi gerektigini soyler.
        "signed_residuals": actual_all - predicted_all,
        "horizon_steps": np.asarray(horizon_steps, dtype=int),
        "aggregate_errors": np.asarray(aggregate_errors, dtype=float),
        "composite_score": float(composite),
        "fold_count": used_origins,
        **metrics,
    }

def _evaluate_candidate_multi(
    spec: CandidateSpec,
    values: np.ndarray,
    horizons: list[int],
    minimum_train: int,
    lower: float | None,
    upper: float | None,
    primary_horizon: int,
    mase_lag: int | None,
) -> dict[str, Any] | None:
    evaluations: list[dict[str, Any]] = []
    for horizon in sorted(set(max(1, int(h)) for h in horizons)):
        # Başlangıç noktaları adayın kurulabildiği bölgeden seçilir. Aksi hâlde
        # linspace ile örneklenen 8 katın çoğu `min_history` altında kalıp
        # elenir ve uzun mevsimsel aday yalnız 1-2 kat üzerinden — yani
        # güvenilmez biçimde — değerlendirilir.
        origins = _rolling_origins(
            len(values), horizon, max(minimum_train, horizon * 2, spec.min_history), max_folds=8
        )
        result = _evaluate_candidate(spec, values, origins, horizon, lower, upper, mase_lag)
        if result is not None:
            result["validation_horizon"] = horizon
            evaluations.append(result)
    if not evaluations:
        return None
    if len(evaluations) == 1:
        weights = [1.0]
    else:
        secondary_weight = 0.40 / max(1, len(evaluations) - 1)
        weights = [0.60 if item["validation_horizon"] == primary_horizon else secondary_weight for item in evaluations]
        total_weight = sum(weights)
        weights = [weight / total_weight for weight in weights]
    composite_score = float(sum(weight * item["composite_score"] for weight, item in zip(weights, evaluations, strict=True)))
    actual = np.concatenate([item["actual"] for item in evaluations])
    predicted = np.concatenate([item["predicted"] for item in evaluations])
    naive_predictions = np.concatenate([item["naive_predictions"] for item in evaluations])
    residuals = np.concatenate([item["residuals"] for item in evaluations])
    signed_residuals = np.concatenate([item["signed_residuals"] for item in evaluations])
    horizon_steps = np.concatenate([item["horizon_steps"] for item in evaluations])
    aggregate = _score(actual, predicted, _mase_scale_errors(values, mase_lag), naive_predictions)
    primary = min(evaluations, key=lambda item: abs(item["validation_horizon"] - primary_horizon))
    return {
        "spec": spec,
        "actual": actual,
        "predicted": predicted,
        "residuals": residuals,
        "signed_residuals": signed_residuals,
        "horizon_steps": horizon_steps,
        "composite_score": composite_score,
        "per_horizon": [
            {
                "horizon": item["validation_horizon"],
                "weight": weights[index],
                "folds": item["fold_count"],
                "mae": item["mae"],
                "rmse": item["rmse"],
                "smape": item["smape"],
                "wape": item["wape"],
                "mase": item["mase"],
                "mae_vs_naive_ratio": item["mae_vs_naive_ratio"],
                "composite_score": item["composite_score"],
            }
            for index, item in enumerate(evaluations)
        ],
        "primary_residuals": primary["residuals"],
        "primary_signed_residuals": primary["signed_residuals"],
        "primary_horizon_steps": primary["horizon_steps"],
        "primary_aggregate_errors": primary["aggregate_errors"],
        **aggregate,
    }

def _walk_forward_test(
    spec: CandidateSpec,
    development_values: np.ndarray,
    test_values: np.ndarray,
    horizon: int,
    lower: float | None,
    upper: float | None,
    baseline_spec: CandidateSpec | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    history = [float(v) for v in development_values]
    predictions: list[float] = []
    naive_predictions: list[float] = []
    steps: list[int] = []
    cursor = 0
    reference = baseline_spec or CandidateSpec("naive_last_value", "Naive last value", {}, 0)
    while cursor < len(test_values):
        chunk_size = min(horizon, len(test_values) - cursor)
        history_array = np.asarray(history, dtype=float)
        chunk_prediction = _clip(_predict(spec, history_array, chunk_size), lower, upper)
        chunk_baseline = _clip(_predict(reference, history_array, chunk_size), lower, upper)
        predictions.extend(float(v) for v in chunk_prediction)
        naive_predictions.extend(float(v) for v in chunk_baseline)
        steps.extend(range(1, chunk_size + 1))
        actual_chunk = test_values[cursor : cursor + chunk_size]
        history.extend(float(v) for v in actual_chunk)
        cursor += chunk_size
    return (
        np.asarray(predictions, dtype=float),
        np.asarray(naive_predictions, dtype=float),
        np.asarray(steps, dtype=int),
    )

def _conformal_quantile(residuals: np.ndarray, coverage: float = 0.90) -> float:
    residuals = np.asarray(residuals, dtype=float)
    residuals = residuals[np.isfinite(residuals)]
    if len(residuals) == 0:
        return 0.0
    quantile_level = min(1.0, math.ceil((len(residuals) + 1) * coverage) / len(residuals))
    return float(np.quantile(residuals, quantile_level, method="higher"))


# Hata ufukla nasil buyur? 0 = ortalamaya donen seri (genislik sabit),
# 0.5 = rastgele yuruyus (genislik karekokle buyur). Aralik disina cikan
# degerler istatistiksel olarak savunulamaz: negatif us, uzak ufkun yakin
# ufuktan daha kesin oldugunu iddia ederdi; 0.5 ustu, birikimli hatanin
# rastgele yuruyusten hizli buyudugunu.
_MIN_HORIZON_EXPONENT = 0.0
_MAX_HORIZON_EXPONENT = 0.5


def _horizon_scaling_exponent(residuals: np.ndarray, steps: np.ndarray) -> float:
    """Genisligin ufukla buyume ussunu log-log egiminden kestirir.

    Adim basina AYRI quantile almak yerine tek bir us kestirmenin sebebi
    olculdu: 44 residuali 6 adima bolunce grup basina ~7 nokta kaliyor ve 7
    noktada %90'lik conformal quantile pratikte GRUBUN MAKSIMUMU demektir.
    Sonucta genislikler ufukla duzgun buyumek yerine sicriyordu (ornek:
    24111, 12768, 8495, 19801 — birinci adim en genis).
    """
    residuals = np.asarray(residuals, dtype=float)
    steps = np.asarray(steps, dtype=float)
    mask = np.isfinite(residuals) & np.isfinite(steps) & (steps >= 1) & (residuals > 0)
    if mask.sum() < 8:
        return _MIN_HORIZON_EXPONENT
    unique_steps = np.unique(steps[mask])
    if len(unique_steps) < 3:
        return _MIN_HORIZON_EXPONENT
    # Her adim icin MEDYAN mutlak hata; medyan, kucuk gruplarda tek bir aykiri
    # degerin egimi surukemesini engeller.
    step_values, step_medians = [], []
    for step in unique_steps:
        group = residuals[mask & (steps == step)]
        if len(group) >= 3:
            step_values.append(step)
            step_medians.append(float(np.median(group)))
    if len(step_values) < 3:
        return _MIN_HORIZON_EXPONENT
    log_steps = np.log(np.asarray(step_values, dtype=float))
    log_medians = np.log(np.maximum(np.asarray(step_medians, dtype=float), 1e-12))
    if np.ptp(log_steps) < 1e-9:
        return _MIN_HORIZON_EXPONENT
    slope = float(np.polyfit(log_steps, log_medians, 1)[0])
    if not math.isfinite(slope):
        return _MIN_HORIZON_EXPONENT
    return float(min(_MAX_HORIZON_EXPONENT, max(_MIN_HORIZON_EXPONENT, slope)))


def _signed_conformal_quantile(values: np.ndarray, level: float) -> float:
    """Tek tarafli conformal quantile; sonlu-orneklem duzeltmesi kuyruk yonunde.

    `_conformal_quantile` mutlak degerler icin tek tarafli calisir. Asimetrik
    bir bant iki AYRI kuyruk quantile'i ister ve duzeltme her kuyrukta kendi
    yonune dogru yapilmalidir: alt kuyrukta asagi, ust kuyrukta yukari. Aksi
    halde duzeltme bandin bir tarafini daraltip kapsama garantisini bozar.
    """
    values = np.asarray(values, dtype=float)
    values = values[np.isfinite(values)]
    count = len(values)
    if count == 0:
        return 0.0
    # Tek-tarafli conformal sisirme burada UYGULANMAZ ve bu bilincli.
    #
    # Olculdu: iki kuyrugun her birine ayri ayri tek-tarafli duzeltme uygulamak
    # bandi iki kat muhafazakar yapiyor — Winkler 5.13'ten 5.56'ya cikti,
    # genislik 3.82'den 4.34'e, ve kapsama zaten hedefin (0.90) uzerindeydi.
    # Duzeltme tek-tarafli bir SINIR icin tasarlanmistir; iki tarafli bir bantta
    # her iki uca birden uygulanmasi teorik olarak da gerekli degildir.
    #
    # Havuz burada tum artiklardan olustugu icin (adim basina degil) tipik
    # olarak yeterince buyuktur ve duz ampirik quantile hedefe daha yakin
    # oturur. Gercek kapsama zaten tezgahta olculuyor; muhafazakarligi
    # varsaymak yerine olcmeyi tercih ediyoruz.
    #
    # TEKRAR DENENDI VE TEKRAR REDDEDILDI (bu kez IKI korpusta birden).
    #
    # Gerekce: TR takvim korpusunda kapsama 0.786 ile hedefin (0.90) belirgin
    # altindaydi ve bu duzeltme teorik olarak gerekcelidir (uydurma katsayi
    # degildir), o yuzden yeniden olculdu. Iki kuyruga da uygulandiginda:
    #   TR korpusu  : kapsama 0.786 -> 0.847, Winkler 11.03 -> 10.73,
    #                 kapsama sapmasi 0.178 -> 0.144        (HEPSI IYI)
    #   ANA korpus  : kapsama 0.892 -> 0.922, Winkler 5.53 -> 6.32,
    #                 TEHLIKELI fazla iddia 0 -> 2,
    #                 kalib rho -0.585 -> -0.545            (HEPSI KOTU)
    # Nokta tahmini (MASE/sMAPE) iki korpusta da bit duzeyinde degismedi;
    # degisen yalnizca bandin genisligi.
    #
    # NEDEN REDDEDILDI: ana korpus birincil referanstir ve orada band ZATEN
    # dogru kalibre (0.892). Duzeltme oradaki bandi gereksiz genisletiyor,
    # Winkler'i %14 kotulestiriyor ve sifir olan tehlikeli fazla iddiayi ikiye
    # cikariyor.
    #
    # ASIL SEBEP BU DEGILMIS: TR'deki eksik kapsama sonlu-orneklem sorunu
    # degil, DAGILIM KAYMASI. Olculdu — kapsama ile egitim satiri arasinda
    # anlamli iliski yok (ana korpus r=-0.20, TR r=+0.13), ama aile bazinda
    # ayrim keskin:
    #   tr_control          kapsama ort 0.846   MASE med 0.594
    #   tr_shifting_holiday kapsama ort 0.733   MASE med 1.122
    # (Iki ailenin AYNI 6 sensorden geldigi dogrulandi.) Yani conformal
    # varsayimi kiriliyor: kalibrasyon penceresinde bayram yok, tahmin
    # penceresinde var. Bandi ne kadar genisletirsek genisletelim bu, gorulmemis
    # bir olayin belirsizligini olcmez — yalnizca uzerini orter.
    #
    # YAN BULGU (dogrulandi, bu dosyada satir ~1769): kalite skoru
    # `interval_trust` uzerinden olculen kapsamanin 0.90'a YAKINLIGINI odullendirir.
    # Band genisleyince kapsama hedefe yaklasir, not yukselir ve NOKTA TAHMINI
    # hic duzelmeden bir seri "medium" olup "tehlikeli fazla iddia" sayilabilir.
    # Ana korpustaki 0 -> 2 sicramasinin mekanizmasi budur.
    # Quantile DISA yuvarlanir: ust kuyrukta yukari, alt kuyrukta asagi. Boylece
    # sinir her zaman GERCEKTEN GOZLENMIS bir artiga oturur, iki gozlem arasinda
    # interpolasyonla uydurulmaz.
    #
    # Olculdu, uc secenek:
    #   her kuyruga ayri tek-tarafli conformal sisirme -> kapsama 0.928,
    #     Winkler 5.56, genislik 4.34  (fazla muhafazakar)
    #   duz interpolasyonlu quantile              -> kapsama 0.887,
    #     Winkler 4.74, genislik 3.02  (hedefin ALTINDA)
    #   disa yuvarlama, cift duzeltme yok         -> asagidaki
    #
    # Eksik kapsama, fazla kapsamadan daha kotudur: "%90 bant" deyip %88.7
    # teslim etmek, olcmedigimiz bir kesinligi iddia etmektir. Fazla kapsama
    # yalnizca bandi gereginden genis birakir.
    return float(np.quantile(values, level, method="higher" if level >= 0.5 else "lower"))


def _interval_offsets(
    signed_residuals: np.ndarray,
    steps: np.ndarray,
    periods: int,
    coverage: float = 0.90,
) -> tuple[np.ndarray, np.ndarray]:
    """Ufka gore olceklenen ASIMETRIK conformal ofsetler.

    Onceki surum mutlak hatanin tek bir quantile'ini alip tahminin iki yanina
    esit ekliyordu. Ciro ve talep serilerinin hata dagilimi genellikle simetrik
    degildir — yukari sapma asagi sapmadan buyuk olur — ve simetrik bir bant bu
    durumda bir tarafta gereksiz genis, diger tarafta yetersiz kalir.

    Isaretli artiklarin iki ayri kuyruk quantile'i bandi dogru tarafa yaslar.
    Ofsetler tahmine EKLENIR (alt ofset tipik olarak negatiftir).

    Ufuk olceklemesi ve tek-havuz mantigi degismedi: genislik, veriden
    kestirilen `[0, 0.5]` araligindaki bir usle ufka gore olceklenir ve
    quantile havuzun tamaminidan alinir. Adim basina ayri quantile, kucuk
    gruplarda "gorulen en buyuk hata"ya donusuyordu.
    """
    signed_residuals = np.asarray(signed_residuals, dtype=float)
    steps = np.asarray(steps, dtype=float)
    exponent = _horizon_scaling_exponent(np.abs(signed_residuals), steps)
    normalized = signed_residuals / np.power(np.maximum(steps, 1.0), exponent)
    tail = (1.0 - coverage) / 2.0
    lower_quantile = _signed_conformal_quantile(normalized, tail)
    upper_quantile = _signed_conformal_quantile(normalized, 1.0 - tail)
    horizon_scale = np.power(np.arange(1, periods + 1, dtype=float), exponent)
    return lower_quantile * horizon_scale, upper_quantile * horizon_scale


def _interval_widths(residuals: np.ndarray, steps: np.ndarray, periods: int, coverage: float = 0.90) -> np.ndarray:
    """Simetrik genislik: MUTLAK artiklarin tek quantile'i, ufka olceklenmis.

    Asimetri gerekmeyen (veya isaretli artigin bulunmadigi) yollarda kullanilir.
    Ufuk olceklemesi `_interval_offsets` ile aynidir.
    """
    residuals = np.asarray(residuals, dtype=float)
    steps = np.asarray(steps, dtype=float)
    exponent = _horizon_scaling_exponent(residuals, steps)
    normalized = residuals / np.power(np.maximum(steps, 1.0), exponent)
    quantile = _conformal_quantile(normalized, coverage)
    return quantile * np.power(np.arange(1, periods + 1, dtype=float), exponent)


def _metric_value(metrics: dict[str, float | None], key: str, default: float) -> float:
    value = metrics.get(key)
    return default if value is None or not math.isfinite(float(value)) else float(value)


# Doğruluk eğrisinin yarı noktası: tipik hatası bu yüzdede olan bir tahmin,
# doğruluk çarpanının ~0.5'ine oturur. İş anlamından türetildi, tezgâh üzerinde
# arama yapılarak DEĞİL: iş tahminlemesinde ~%35 tipik hata, bir sayının tek
# başına karar sürüklemeyi bıraktığı sınırdır. Keskinlik üssü, bu sınırın
# etrafındaki geçişi yumuşak ama belirgin tutar.
_ACCURACY_HALF_POINT_PERCENT = 35.0
_ACCURACY_SHARPNESS = 1.6


def _accuracy_factor(metrics: dict[str, float | None]) -> float:
    """Hata iş anlamında ne kadar küçük? [0, 1], yumuşak ve süreksizliksiz.

    sMAPE ve WAPE birlikte kullanılır: sMAPE küçük değerli noktalarda,
    WAPE ise toplamı büyük tek noktaların baskın olduğu serilerde yanılır;
    ikisinin ortalaması tek birinin kör noktasına düşmeyi engeller.
    """
    smape = _metric_value(metrics, "smape", 200.0)
    wape = metrics.get("wape")
    if wape is not None and math.isfinite(float(wape)):
        error = 0.5 * smape + 0.5 * float(wape)
    else:
        error = smape
    normalized = max(0.0, error) / _ACCURACY_HALF_POINT_PERCENT
    return 1.0 / (1.0 + normalized ** _ACCURACY_SHARPNESS)


def _trust_factor(
    metrics: dict[str, float | None],
    interval_coverage: float | None,
    train_rows: int,
    test_rows: int,
    has_date: bool,
    selected_equals_reference: bool,
) -> float:
    """O doğruluk ölçümünün geleceğe taşınacağına ne kadar güveniyoruz? [0, 1].

    Doğruluk "hata küçük mü" sorusunu; güven "bu ölçüm gerçeği temsil ediyor
    mu" sorusunu yanıtlar. İkisi çarpılır: birinin kötü olması diğerini
    kurtarmamalıdır — temiz görünen ama dayanaksız bir ölçüm "yüksek" not
    almamalı.
    """
    # Iki referans taban cizgisinin KOTU olani belirleyicidir: bir model hem
    # "son degeri tekrarla"yi hem "ortalamayi tekrarla"yi gecmelidir. Yalniz
    # birini gecmek, o tabanin o seride zaten zayif olmasindan kaynaklanabilir.
    naive_ratio = metrics.get("mae_vs_naive_ratio")
    mean_ratio = metrics.get("mae_vs_mean_ratio")
    candidates = [
        float(value)
        for value in (naive_ratio, mean_ratio)
        if value is not None and math.isfinite(float(value))
    ]
    baseline_ratio = max(candidates) if candidates else None
    if selected_equals_reference and mean_ratio is not None and math.isfinite(float(mean_ratio)):
        # Kazanan referansin kendisiyse naive orani tanimi geregi 1.0'dir ve
        # bilgi tasimaz; ortalama orani hala bilgi tasir.
        baseline_ratio = float(mean_ratio)
        selected_equals_reference = False
    if selected_equals_reference:
        # Kazanan modelin referans taban çizgisinin KENDİSİ olması, oranı
        # matematiksel olarak tam 1.0 yapar. Mükemmel periyodik bir seride
        # seasonal_naive'i seçmek doğru karardır; kendisiyle berabere kalmak
        # beceriksizlik kanıtı değildir.
        skill_trust = 1.0
    elif baseline_ratio is None or not math.isfinite(float(baseline_ratio)):
        # Taban çizgisiyle karşılaştıramamak başlı başına bir güven eksiğidir.
        skill_trust = 0.80
    else:
        # Yumuşak azalış. Eski sürümdeki `ratio >= 1 → skor tavanı 0.40` sert
        # kuralı, gürültülü bir tahmin üzerinde uçurum yaratıyordu: neredeyse
        # özdeş iki seri (monthly_trend#11 ve #47, sMAPE 1.74 vs 1.71) tavanın
        # iki yanına düşüp "low" ve "high" alıyordu. Süreklilik şart.
        skill_trust = max(0.40, min(1.0, 1.15 - 0.30 * float(baseline_ratio)))

    depth_trust = 0.60 + 0.25 * min(1.0, train_rows / 60.0) + 0.15 * min(1.0, test_rows / 20.0)

    interval_trust = 1.0
    if interval_coverage is not None and math.isfinite(float(interval_coverage)) and test_rows >= 8:
        interval_trust = max(0.70, min(1.0, 1.0 - abs(float(interval_coverage) - 0.90) / 0.80))

    factor = skill_trust * depth_trust * interval_trust
    if not has_date:
        factor *= 0.50
    return factor


def _validation_is_uninformative(test_values: np.ndarray, history_values: np.ndarray) -> bool:
    """Dogrulama penceresinde HICBIR SEY olmadiysa metrikler bilgi tasimaz.

    Olculdu (`benchmarks/`, forecasting_v7.5): `sku_weekly_P680` — 52 haftada
    toplam 1 adet satilan bir urun — motorun kendi test penceresi tamamen sifir
    oldugu icin sMAPE 0.0 raporluyor, "kusursuz" gorunuyor ve kalite notu
    "medium" (0.71) cikiyordu. Yani kullaniciya, hicbir sey satmayacagini
    soyleyen bir tahmin icin orta duzeyde guven bildiriliyordu.

    Sifir hata burada modelin iyi oldugunun kaniti degil, olcecek bir sey
    olmadiginin kanitidir. Duz VE serinin kendi olceğine gore ihmal edilebilir
    seviyedeki bir pencere iyi modeli kotuden ayiramaz.

    Sabit ama YUKSEK seviyeli seriler (or. surekli 500) bu kapiya takilmaz:
    pencere duzdur ama seviye ihmal edilebilir degildir. Onlar zaten ayri bir
    `is_constant` yolundan gecer.
    """
    test = np.asarray(test_values, dtype=float)
    history = np.asarray(history_values, dtype=float)
    if len(test) == 0:
        return True
    scale = float(np.mean(np.abs(history))) if len(history) else 0.0
    is_flat = float(np.ptp(test)) <= max(1e-12, scale * 0.01)
    is_negligible = float(np.mean(np.abs(test))) <= max(1e-12, scale * 0.05)
    return is_flat and is_negligible


def _aggregate_interval(
    total_forecast: float,
    aggregate_errors: np.ndarray,
    coverage: float = 0.90,
) -> tuple[float, float, str]:
    """Ufkun TOPLAMI icin aralik. Adim araliklarinin toplami DEGILDIR.

    "Onumuzdeki 6 ay toplam ciro ne olur?" sorusu, "her ay ayri ayri ne olur?"
    sorusundan farkli bir aralik ister. Adim adim alt sinirlari toplamak,
    butun donemlerde ayni anda en kotu senaryonun yasanacagini varsayar; bu,
    hatalar arasinda mukemmel korelasyon demektir ve gercekci degildir —
    sonucta kullanilamayacak kadar genis bir bant cikar.

    Dogru olcum katlardan gelir: her dogrulama katinda gercek toplam ile tahmin
    edilen toplamin farki zaten gozlenmistir. O farklarin conformal quantile'i,
    korelasyon yapisi ne olursa olsun dogru genisligi verir — hicbir bagimsizlik
    varsayimi yapmadan.

    Yeterli kat yoksa (en az 4) toplam aralik uretilmez ve bunu soyleyen bir
    etiket dondurulur; adim araliklarini toplayip uydurmak, olcemedigimiz bir
    seyi iddia etmek olurdu.
    """
    finite = np.asarray(aggregate_errors, dtype=float)
    finite = finite[np.isfinite(finite)]
    if len(finite) >= 4:
        width = _conformal_quantile(np.abs(finite), coverage)
        return total_forecast - width, total_forecast + width, "fold_aggregate_conformal"
    return float("nan"), float("nan"), "insufficient_folds_no_aggregate_interval"


# Syntetos-Boylan talep siniflandirmasinin standart esikleri.
# ADI  = ortalama talep araligi (kac donemde bir talep geliyor)
# CV^2 = sifir olmayan talep buyuklerinin degisim katsayisinin karesi
_ADI_INTERMITTENT = 1.32
_CV2_LUMPY = 0.49
# Servis seviyesi quantile'i icin gereken en az bagimsiz pencere sayisi.
# Ortusen pencereler korelelidir; ~n/horizon kadar bagimsiz bilgi tasirlar.
_MIN_INDEPENDENT_WINDOWS = 4


def _demand_pattern(values: np.ndarray) -> tuple[str, float | None, float | None]:
    """Talebin karakterini siniflandirir (Syntetos-Boylan).

    Aralikli ve duzensiz talepte per-donem NOKTA TAHMINI karar icin uygun bir
    cikti degildir. Sebebi matematiksel: MAE'yi minimize eden tahmin medyandir
    ve donemlerin cogu sifirsa medyan da sifirdir. Yani "her hafta 0 sat"
    tahmini MAE acisindan DOGRUDUR ama stok planlamasi icin ise yaramaz.

    Olculdu (`benchmarks/`): `sku_weekly_P655` — 52 haftada 6 adet satan bir
    urun — icin motor hepsi sifir tahmin ediyor ve bu, olculebilir anlamda en
    iyi nokta tahmini. Isletmenin sordugu soru ise farklidir: "onumuzdeki 8
    haftayi karsilamak icin kac adet stok tutmaliyim?"
    """
    values = np.asarray(values, dtype=float)
    nonzero_positions = np.flatnonzero(np.abs(values) > 1e-12)
    if len(nonzero_positions) < 2:
        return "insufficient_demand", None, None
    average_interval = len(values) / len(nonzero_positions)
    sizes = values[nonzero_positions]
    mean_size = float(np.mean(sizes))
    squared_variation = float((np.std(sizes) / mean_size) ** 2) if abs(mean_size) > 1e-12 else 0.0
    if average_interval > _ADI_INTERMITTENT:
        label = "lumpy" if squared_variation > _CV2_LUMPY else "intermittent"
    else:
        label = "erratic" if squared_variation > _CV2_LUMPY else "smooth"
    return label, float(average_interval), squared_variation


def _horizon_total_historical_coverage(
    values: np.ndarray,
    horizon: int,
    requested_level: float = 0.95,
) -> tuple[float | None, float | None, float | None, int]:
    """Ufuk boyunca toplam talebin ampirik dagiliminda ust kestirim.

    DIKKAT — bu bir servis seviyesi VAADI DEGILDIR. Dondurulen oran, gecmiste
    bu uzunluktaki pencerelerin ne kadarinin bu miktarin altinda kaldigini
    soyler; gelecegin ayni oranda kapsanacagini soylemez.

    Ayrim olculdu (811 urunluk gercek SKU verisi, son 8 hafta saklanarak):
    gecmis pencerelerin %83.3'unu kapsayan miktar, gelecek penceresinin ancak
    %69.5'ini kapsadi. Ortusmeyen pencere kullanmak farki %9.4'e indiriyor ama
    kapatmiyor — sebep quantile aritmetigi degil, gelecegin gecmis araligin
    disina cikmasi. Daha iyi matematikle kapanacak bir aciklik degil.

    Gecmisteki her `horizon` uzunluklu pencerenin toplami toplanir ve
    quantile'i alinir: "gecmiste herhangi bir 8 haftalik pencerede toplam talep
    vakalarin %X'inde en fazla Y oldu". Hicbir dagilim varsayimi yapilmaz.

    ISTENEN SEVIYE HER ZAMAN VERILMEZ. Ortusen pencereler koreledir; tasidiklari
    bagimsiz bilgi kabaca `n / horizon` kadardir. `k` bagimsiz gozlemden
    cikarilabilecek en yuksek seviye `k / (k+1)`'dir — bunun otesi veriden
    degil, ekstrapolasyondan gelir.

    Olculdu (`benchmarks/`): sabit %95 iddia edildiginde gerceklesen tutma orani
    %85.7 cikti (7 seride 6). Sebep tam olarak buydu — ~5 bagimsiz pencereden
    alinan "%95 quantile" pratikte maksimumdur ve maksimumun beklenen kapsamasi
    5/6 ~ %83'tur. Bu yuzden dondurulen seviye veriye gore kisilir ve KAC
    oldugu ayrica bildirilir; kullanici %95 sanip %83 almaz.
    """
    values = np.asarray(values, dtype=float)
    observation_count = len(values)
    horizon = max(1, int(horizon))
    if observation_count < horizon * _MIN_INDEPENDENT_WINDOWS:
        return None, None, None, 0
    totals = np.asarray(
        [float(np.sum(values[start : start + horizon])) for start in range(observation_count - horizon + 1)],
        dtype=float,
    )
    if not len(totals):
        return None, None, None, 0
    independent = int(observation_count // horizon)
    achievable_level = independent / (independent + 1.0)
    level = min(float(requested_level), achievable_level)
    return (
        float(np.mean(totals)),
        float(np.quantile(totals, level, method="higher")),
        float(level),
        independent,
    )


def _quality_grade(score: float, metrics: dict[str, float | None]) -> str:
    """Surekli skoru kullaniciya sunulan, nokta-becerisi kapili nota cevir.

    TERS TESVIK (forecasting_v8.3): interval_trust, kapsamanin 0.90'a
    yakinligini odullendiriyordu. Bandi genisletmek nokta tahminini hic
    degistirmeden skoru ve esik uzerinden quality_grade'i yukseltebiliyordu.
    Olculen conformal denemesinde ana korpusta bu nedenle iki zayif bike serisi
    low -> medium olup TEHLIKELI fazla iddiayi 0 -> 2 yapti.

    COZUM (forecasting_v8.4): surekli skor aralik kalibrasyonunu ayri bir sinyal
    olarak tasimaya devam eder; kullaniciya karar destegi veren kategori ise
    nokta tahmini MASE < 1 kanitini gostermeden medium/high OLAMAZ. 1.0,
    benchmark'a bakilarak secilmis bir sabit degil, MASE'in tanimidir:
    MASE >= 1 tahminin olcek naive'inden iyi olmadigini soyler.

    Zorunlu once/sonra olcumu (nokta tahminleri ve bantlar bit duzeyinde ayni):
      ANA 71: tehlikeli 0 -> 0, rho -0.5851 -> -0.5851,
        MASE med 0.6763 -> 0.6763, sMAPE 17.775 -> 17.775,
        kapsama 0.8923 -> 0.8923, Winkler 5.5269 -> 5.5269.
      TR 35: tehlikeli 1 -> 0, rho -0.3200 -> -0.3200,
        MASE med 0.7257 -> 0.7257, sMAPE 14.193 -> 14.193,
        kapsama 0.7857 -> 0.7857, Winkler 11.0287 -> 11.0287.

    REDDEDILEN VARYANTLAR:
      * interval_trust <= accuracy_factor: ana rho -0.5851 -> -0.6182 idi,
        ama TR rho -0.3200 -> -0.3130 kotulesti (tehlikeli de 1 kaldi).
      * interval_trust <= skill_trust: TR tehlikeli 1 -> 0 oldu, fakat rho
        -0.3200 -> -0.2987 kotulesti; gercekte iyi iki seri gereksiz dustu.
      * Araligi skordan ayirmak / final tavan yapmak: ana korpusta
        bike_total_winter ve bike_registered_winter low -> medium oldu,
        tehlikeli 0 -> 2; bu, duzeltilecek ters tesvigi yeniden uretti.

    Bu kapi gelecekteki dagilim kaymasini, bandin darligini veya gelecek
    isabetini OLCMEZ. Yalniz motorun gordugu kronolojik testteki nokta
    becerisinin medium/high iddiasini destekleyip desteklemedigini soyler.
    Dis gerceklesen hata benchmark'ta denetim icindir; uretim karari ona bakmaz.
    """
    if score >= 0.75:
        grade = "high"
    elif score >= 0.55:
        grade = "medium"
    elif score >= 0.35:
        grade = "low"
    else:
        grade = "very_low"

    validation_mase = metrics.get("mase")
    if (
        validation_mase is not None
        and math.isfinite(float(validation_mase))
        and float(validation_mase) >= 1.0
        and grade in {"high", "medium"}
    ):
        # MASE >= 1 tanimi geregi nokta tahmini, olcek olarak kullanilan naive
        # tahminden iyi degildir. Aralik kapsamasinin 0.90'a yaklasmasi surekli
        # skorda gorunmeye devam eder; ancak bu, kullaniciya sunulan nokta
        # tahmini icin medium/high guven iddiasina donusemez.
        grade = "low"
    return grade


def _quality_score(
    metrics: dict[str, float | None],
    interval_coverage: float | None,
    train_rows: int,
    test_rows: int,
    has_date: bool,
    *,
    selected_equals_reference: bool = False,
) -> tuple[float, str]:
    """Geçmiş doğrulama kalitesi; asla bir olasılık değil.

    Skor = doğruluk çarpanı × güven çarpanı.

    Ölçüldü (`benchmarks/`, 56 seri, forecasting_v7.1): eski ağırlıklı toplam
    sürümünde skorların yarısı tam 0.40 ve 0.45 değerlerinde yığılıyordu —
    bunlar `r2 <= 0` ve `baseline_ratio >= 1` sert tavanlarıydı. Sonuç,
    kullanıcıya yanlış sıralanmış bir güven sinyaliydi: "low" notlu serilerin
    gerçekleşen sMAPE medyanı %9.1 iken "medium" notluların %35.5'ti, ve
    iddia edilen skorun gerçekleşen MASE ile Spearman korelasyonu +0.08
    (yani ilişkisiz) çıkıyordu.

    İki yapısal kusur vardı:

    1. **Ağırlıkların %62'si seri zorluğuna bakıyordu** (sMAPE, WAPE,
       relative_mae), yalnız %18'i model becerisine. Not bu yüzden
       "bu tahmine güvenilir mi" yerine "bu seri temiz mi" sorusunu
       yanıtlıyordu.
    2. **Sert tavanlar süreksizlik yaratıyordu.** R² kısa tahmin
       pencerelerinde güvenilmez: test penceresi düz olduğunda gerçek hata
       sıfıra yakınken bile R² negatife düşer. `monthly_outliers#11` bu
       yüzden gerçekte MASE 0.096'lık kusursuz bir tahminle "low" aldı.

    R² artık skora hiç girmez — kısa ufuk değerlendirmesi için uygun bir
    ölçü değildir. Pozitif olmadığında kullanıcıya ayrıca uyarı verilmeye
    devam edilir; bu, notu çarpıtmadan bilgiyi korur.
    """
    score = _accuracy_factor(metrics) * _trust_factor(
        metrics, interval_coverage, train_rows, test_rows, has_date, selected_equals_reference
    )
    # Üst sınır 0.95: geçmiş doğrulama hiçbir zaman kesinlik iddiası olamaz.
    score = float(max(0.0, min(score, 0.95)))
    return score, _quality_grade(score, metrics)

def _regime_shift_score(values: np.ndarray, seasonal_lag: int | None = None) -> float:
    """Robust recent level/seasonal-pattern shift diagnostic.

    The maximum of the raw-level score and seasonally differenced score is used.
    Using only seasonal differences can hide a persistent step change once the
    shifted level has lasted longer than one seasonal cycle.
    """
    values = np.asarray(values, dtype=float)

    def score(series: np.ndarray) -> float:
        if len(series) < 12:
            return 0.0
        window = max(4, min(len(series) // 4, 30))
        recent = series[-window:]
        previous = series[-2 * window:-window]
        if len(previous) < 4:
            return 0.0
        center_delta = abs(float(np.median(recent) - np.median(previous)))
        mad = float(np.median(np.abs(previous - np.median(previous))))
        scale = max(1.4826 * mad, float(np.std(previous)), abs(float(np.mean(previous))) * 0.05, 1e-9)
        return center_delta / scale

    scores = [score(values)]
    if seasonal_lag and len(values) >= seasonal_lag * 3:
        scores.append(score(values[seasonal_lag:] - values[:-seasonal_lag]))
    return float(max(scores))


def _regularize_additive_series(
    series: pd.DataFrame,
    aggregation: str,
    frequency: str | None,
    warnings: list[str],
    transaction_like: bool,
) -> pd.DataFrame:
    """Fill absent periods only when zero is defensible from transaction rows.

    A single already-aggregated observation per date does not prove that a
    missing date means zero. In that case the gap is left untouched and the
    forecast is flagged as irregular instead of silently fabricating zeros.
    """
    if aggregation != "sum" or frequency not in {"D", "B", "7D"} or len(series) < 2:
        return series
    full_index = pd.date_range(series["date"].min(), series["date"].max(), freq=frequency)
    missing_count = len(full_index) - len(series)
    if missing_count <= 0:
        return series
    missing_ratio = missing_count / max(len(full_index), 1)
    if not transaction_like:
        warnings.append(
            f"{missing_count} eksik dönem korundu; çünkü veri zaten toplulaştırılmış görünüyor — eksik olması sıfır anlamına gelmek zorunda değildir."
        )
        return series
    if missing_ratio > 0.25:
        warnings.append(
            f"{missing_count} eksik dönem doldurulmadı; boşluk oranı (%{missing_ratio * 100:.1f}) çok yüksek olduğu için veri bütünlüğü kontrol edilmelidir."
        )
        return series
    regularized = series.set_index("date").reindex(full_index)
    regularized.index.name = "date"
    regularized["target"] = regularized["target"].fillna(0.0)
    warnings.append(
        f"{missing_count} eksik işlem dönemi, düzenli bir {frequency} serisi oluşturmak için 0 olarak eklendi."
    )
    return regularized.reset_index()

def build_regression_forecast_v7(
    frame: pd.DataFrame,
    target_column: str | None,
    date_columns: list[str],
    periods: int,
    envelope_factory: Callable[..., Any],
    target_aggregation: Callable[[str], tuple[str, str | None]],
) -> tuple[Any | None, list[str]]:
    warnings: list[str] = []
    if target_column is None:
        return None, ["Tahmin atlandı: belirsiz olmayan bir sayısal hedef kolon bulunamadı; target_column parametresini açıkça belirtin."]

    target_values = coerce_numeric_series(frame[target_column])
    target_missing_rows = int(target_values.isna().sum())
    if target_missing_rows:
        warnings.append(f"{target_missing_rows} satır, eksik veya geçersiz hedef değer içerdiği için analiz dışı bırakıldı.")

    if not date_columns:
        return None, warnings + [
            "Tahmin atlandı: kullanılabilir bir tarih kolonu yok; satır sırası güvenilir bir zaman ekseni sayılmaz."
        ]

    date_column: str | None = None
    invalid_date_rows = 0
    aggregation = "unknown"
    frequency: str | None = None
    frequency_method = "unknown"
    cadence_days = 1.0
    future_dates: list[pd.Timestamp] = []
    transaction_like = False

    if date_columns:
        parsed_candidates = [
            (column, parse_dates(frame[column]))
            for column in date_columns
        ]
        date_column, parsed_dates = max(parsed_candidates, key=lambda item: int(item[1].notna().sum()))
        invalid_date_rows = int(frame[date_column].notna().sum() - parsed_dates.notna().sum())
        if invalid_date_rows:
            warnings.append(f"{invalid_date_rows} satır, geçersiz tarih içerdiği için analiz dışı bırakıldı.")
        valid_dates = parsed_dates.dropna()
        if len(valid_dates) and float((valid_dates.dt.normalize() != valid_dates).mean()) > 0.05:
            return None, warnings + [
                "Tahmin atlandı: gün-altı (saatlik) zaman damgaları var; tahminden önce veri açıkça günlük veya daha uzun bir aralığa toplulaştırılmalıdır."
            ]
        work = pd.DataFrame({"date": parsed_dates.dt.normalize(), "target": target_values}).dropna()
        duplicate_date_rows = int(len(work) - work["date"].nunique())
        transaction_like = duplicate_date_rows > 0
        aggregation, aggregation_warning = target_aggregation(target_column)
        if aggregation_warning:
            warnings.append(aggregation_warning)
        if aggregation == "sum":
            series = work.groupby("date", as_index=False, sort=True)["target"].sum()
        else:
            series = work.groupby("date", as_index=False, sort=True)["target"].mean()
        series = series.sort_values("date").reset_index(drop=True)
        frequency, cadence_days, frequency_method = _infer_frequency(series["date"])
        series = _regularize_additive_series(series, aggregation, frequency, warnings, transaction_like)
        if frequency is not None and len(series) >= 3:
            try:
                remaining_frequency = pd.infer_freq(pd.DatetimeIndex(series["date"]))
            except ValueError:
                remaining_frequency = None
            # `pd.infer_freq` iş günü (B) serilerinde tatil boşlukları nedeniyle
    # sıkça None döner; bu, serinin düzensiz olduğu anlamına gelmez. Ölçüldü:
    # gerçek bir borsa dosyasında (757 işlem günü, tümü hafta içi) infer_freq
    # None döndüğü için frequency iptal edilip tahmin tamamen atlanıyordu.
    # business_day_pattern ile gelen frekans korunur.
            if remaining_frequency is None and frequency_method != "business_day_pattern":
                frequency = None
                frequency_method = f"{frequency_method}_irregular_gaps_preserved"
        if frequency is None:
            return None, warnings + [
                "Tahmin atlandı: tarihli gözlemler güvenilir, düzenli bir günlük, iş günü, haftalık, aylık veya üç aylık seri oluşturmuyor."
            ]
        future_dates = _future_dates(series["date"], periods, frequency, cadence_days)

    observation_count = len(series)
    if observation_count < 3:
        warnings.append("Tahmin atlandı: geçerli kronolojik gözlem sayısı 3'ün altında kaldı.")
        return None, warnings

    values = series["target"].to_numpy(dtype=float)
    lower_bound, upper_bound = _infer_bounds(values, target_column)
    is_constant = bool(np.ptp(values) <= max(1e-12, abs(float(np.mean(values))) * 1e-12))

    minimum_validated_rows = max(12, periods * 4)
    if observation_count < minimum_validated_rows:
        fallback_spec = CandidateSpec(
            "naive_last_value" if is_constant else "damped_drift",
            "Naive last value" if is_constant else "Damped robust drift",
            {"phi": 0.90} if not is_constant else {},
            0,
        )
        future_prediction = _clip(_predict(fallback_spec, values, periods), lower_bound, upper_bound)
        forecast_data = []
        for index, prediction in enumerate(future_prediction):
            point: dict[str, Any] = {"row": f"T+{index + 1}", "predicted": round(float(prediction), 4)}
            if future_dates:
                point["date"] = future_dates[index].date().isoformat()
            forecast_data.append(point)
        warnings.append(
            f"İç içe (nested) doğrulama için en az {minimum_validated_rows} gözlem gerekir; bu tahmin doğrulanmadı ve kalite 0 olarak işaretlendi."
        )
        if is_constant:
            warnings.append("Hedef sabit bir değer; yedek yöntem son değeri koruyor, ancak bu kısa seride tahmin gücü doğrulanamaz.")
        metrics = {
            "mae": None, "rmse": None, "r2": None, "smape": None, "wape": None, "mase": None,
            "mae_vs_naive_ratio": None, "relative_mae": None,
            "train_rows": observation_count, "test_rows": 0,
            "validation_method": "insufficient_data_no_holdout",
            "validation": {"method": "insufficient_data_no_holdout", "required_rows": minimum_validated_rows, "development_rows": observation_count, "test_rows": 0},
            "selection_metric": None, "selected_model": fallback_spec.name,
            "selected_model_parameters": fallback_spec.parameters, "candidate_metrics": [],
            "quality_score": 0.0, "quality_grade": "very_low",
            "decision_support": _decision_support_level("very_low"),
            "confidence_semantics": "historical_validation_quality_not_probability",
            "confidence_is_probability": False, "date_column": date_column,
            "aggregation": aggregation, "forecast_frequency": frequency,
            "frequency_detection_method": frequency_method, "interval_method": None,
            "interval_target_coverage": None, "interval_test_coverage": None,
            "interval_residual_count": 0, "domain_lower_bound": lower_bound,
            "domain_upper_bound": upper_bound, "target_missing_rows": target_missing_rows,
            "invalid_date_rows": invalid_date_rows, "transaction_like_input": transaction_like,
            "zero_fraction": round(float(np.mean(np.abs(values) <= 1e-12)), 4),
            "data_warnings": warnings, "engine_version": ENGINE_VERSION,
        }
        return envelope_factory(
            type="forecast", confidence=0.0,
            model=f"{fallback_spec.label} (unvalidated small-series fallback)",
            metrics=metrics, data=forecast_data,
        ), warnings

    test_rows = _final_test_rows(observation_count, periods)
    development_rows = observation_count - test_rows
    if development_rows < max(8, periods * 2):
        test_rows = max(2, observation_count - max(8, periods * 2))
        development_rows = observation_count - test_rows
    development_values = values[:development_rows]
    test_values = values[development_rows:]

    seasonal = _seasonal_spec(frequency, cadence_days, development_rows) if date_column else None
    long_period = _long_seasonal_period(frequency, development_rows) if date_column else None
    specs = _candidate_specs(seasonal, development_values, long_period)
    cv_horizon = max(1, min(periods, max(1, development_rows // 4)))
    validation_horizons = _validation_horizons(frequency, cv_horizon, development_rows)
    minimum_train = max(5, cv_horizon * 2)
    if seasonal is not None:
        minimum_train = max(minimum_train, min(seasonal[0] * 2, max(8, development_rows // 2)))

    evaluations: list[dict[str, Any]] = []
    for spec in specs:
        evaluated = _evaluate_candidate_multi(
            spec, development_values, validation_horizons, minimum_train, lower_bound, upper_bound, cv_horizon,
            seasonal[0] if seasonal else 1,
        )
        if evaluated is not None:
            evaluations.append(evaluated)
    if not evaluations:
        # Keep the API useful for tiny demo datasets, but make the lack of
        # validation explicit and never claim quality/confidence.
        fallback_spec = CandidateSpec(
            "naive_last_value" if is_constant else "linear_trend",
            "Naive last value" if is_constant else "Linear trend",
            {},
            0,
        )
        future_prediction = _clip(_predict(fallback_spec, values, periods), lower_bound, upper_bound)
        forecast_data = []
        for index, prediction in enumerate(future_prediction):
            point: dict[str, Any] = {"row": f"T+{index + 1}", "predicted": round(float(prediction), 4)}
            if future_dates:
                point["date"] = future_dates[index].date().isoformat()
            forecast_data.append(point)
        warnings.append(
            "Seri, iç içe (rolling-origin) doğrulama için çok kısa; tahmin kalitesi doğrulanmadı ve 0 olarak ayarlandı."
        )
        metrics = {
            "mae": None, "rmse": None, "r2": None, "smape": None, "wape": None, "mase": None,
            "mae_vs_naive_ratio": None, "relative_mae": None, "train_rows": observation_count, "test_rows": 0,
            "validation_method": "insufficient_data_no_holdout",
            "validation": {"method": "insufficient_data_no_holdout", "development_rows": observation_count, "test_rows": 0},
            "selection_metric": None, "selected_model": fallback_spec.name,
            "selected_model_parameters": {}, "candidate_metrics": [],
            "quality_score": 0.0, "quality_grade": "very_low",
            "decision_support": _decision_support_level("very_low"),
            "confidence_semantics": "historical_validation_quality_not_probability",
            "confidence_is_probability": False, "date_column": date_column,
            "aggregation": aggregation, "forecast_frequency": frequency,
            "frequency_detection_method": frequency_method, "interval_method": None,
            "interval_target_coverage": None, "interval_test_coverage": None,
            "interval_residual_count": 0, "domain_lower_bound": lower_bound,
            "domain_upper_bound": upper_bound, "target_missing_rows": target_missing_rows,
            "invalid_date_rows": invalid_date_rows, "data_warnings": warnings, "engine_version": ENGINE_VERSION,
        }
        return envelope_factory(
            type="forecast", confidence=0.0,
            model=f"{fallback_spec.label} (unvalidated small-series fallback)",
            metrics=metrics, data=forecast_data,
        ), warnings

    # `predict_history_v7` ile ayni: harman da bir aday olarak yarisir.
    combination = _combination_spec(evaluations)
    if combination is not None:
        combination_result = _evaluate_candidate_multi(
            combination, development_values, validation_horizons, minimum_train,
            lower_bound, upper_bound, cv_horizon, seasonal[0] if seasonal else 1,
        )
        if combination_result is not None:
            evaluations.append(combination_result)

    winner = min(evaluations, key=lambda item: (item["composite_score"], item["spec"].priority, item["spec"].name))
    selected_spec: CandidateSpec = winner["spec"]
    reference_candidates = [
        item for item in evaluations if item["spec"].name in {"naive_last_value", "seasonal_naive"}
    ]
    reference_winner = min(
        reference_candidates,
        key=lambda item: (item["composite_score"], item["spec"].priority, item["spec"].name),
    ) if reference_candidates else None
    reference_spec = reference_winner["spec"] if reference_winner else CandidateSpec(
        "naive_last_value", "Naive last value", {}, 0
    )

    test_prediction, test_naive_predictions, test_steps = _walk_forward_test(
        selected_spec,
        development_values,
        test_values,
        max(1, periods),
        lower_bound,
        upper_bound,
        reference_spec,
    )
    # Egitim ortalamasi, tahmin aninda bilinebilen ikinci referans taban.
    mean_baseline = np.full(len(test_values), float(np.mean(development_values)), dtype=float)
    test_metrics = _score(
        test_values, test_prediction,
        _mase_scale_errors(development_values, seasonal[0] if seasonal else 1),
        test_naive_predictions,
        mean_baseline,
    )

    cv_lower_for_test, cv_upper_for_test = _interval_offsets(
        winner["primary_signed_residuals"], winner["primary_horizon_steps"], max(1, periods), coverage=0.90
    )
    test_interval_lower = np.empty(len(test_values), dtype=float)
    test_interval_upper = np.empty(len(test_values), dtype=float)
    for index, (prediction, step) in enumerate(zip(test_prediction, test_steps, strict=True)):
        bounded = min(step, len(cv_lower_for_test)) - 1
        test_interval_lower[index] = prediction + cv_lower_for_test[bounded]
        test_interval_upper[index] = prediction + cv_upper_for_test[bounded]
    if lower_bound is not None:
        test_interval_lower = np.maximum(test_interval_lower, lower_bound)
    if upper_bound is not None:
        test_interval_upper = np.minimum(test_interval_upper, upper_bound)
    interval_coverage = float(np.mean((test_values >= test_interval_lower) & (test_values <= test_interval_upper)))

    combined_residuals = np.concatenate([winner["primary_residuals"], np.abs(test_values - test_prediction)])
    combined_signed = np.concatenate([winner["primary_signed_residuals"], test_values - test_prediction])
    combined_steps = np.concatenate([winner["primary_horizon_steps"], test_steps])
    future_lower_offsets, future_upper_offsets = _interval_offsets(
        combined_signed, combined_steps, periods, coverage=0.90
    )

    selected_equals_reference = selected_spec.name == reference_spec.name
    quality, quality_grade = _quality_score(
        test_metrics, interval_coverage, development_rows, test_rows, True,
        selected_equals_reference=selected_equals_reference,
    )
    if is_constant:
        quality = min(0.40, 0.25 + 0.15 * min(1.0, development_rows / 60.0))
        quality_grade = "low" if quality >= 0.35 else "very_low"
        warnings.append(
            "Hedef sabit bir değer; kararlılık gözlemlenebilir, ancak referans taban çizgisine üstünlük kanıtlanamaz."
        )
    elif _validation_is_uninformative(test_values, development_values):
        # Aynı koruma `predict_history_v7` yolunda da var; iki yol aynı veride
        # aynı kalite notunu vermeli.
        quality = min(quality, 0.20)
        quality_grade = "very_low"
        warnings.append(
            "Doğrulama penceresinde neredeyse hiç hareket yok; hatanın sıfıra yakın çıkması "
            "modelin isabetli olduğunu değil, ölçülecek bir şey bulunmadığını gösterir. "
            "Bu tahmin doğrulanmamış sayılmalıdır."
        )
    # Model, "gecmis ortalamayi tekrarla" tabanini anlamli sekilde gecemediyse
    # seride kullanilabilir bir egilim yok demektir. Not DUSURULMEZ — duragan
    # bir seriyi ortalamasinda tahmin etmek gercekten guvenilirdir — ama
    # kullanici modelin bir desen BULDUGUNU sanmamalidir.
    _mean_ratio = test_metrics.get("mae_vs_mean_ratio")
    if _mean_ratio is not None and float(_mean_ratio) >= 0.95:
        warnings.append(
            "Seride kullanılabilir bir eğilim bulunamadı; tahmin esasen geçmiş ortalamayı "
            "tekrarlıyor. Sayı bu seri için güvenilir olabilir, ancak bir desen keşfedildiği "
            "anlamına gelmez."
        )
    regime_shift = _regime_shift_score(values, seasonal[0] if seasonal else None)
    if regime_shift >= 3.0:
        quality = min(quality * 0.70, 0.45)
        quality_grade = "low" if quality >= 0.35 else "very_low"
        warnings.append(
            f"Yakın zamanda bir seviye/rejim değişikliği tespit edildi (sağlam skor {regime_shift:.2f}); geçmiş doğrulama sonraki dönemleri temsil etmeyebilir."
        )
    if test_metrics["r2"] is not None and test_metrics["r2"] <= 0:
        warnings.append("Örneklem dışı R² pozitif değil; bu tahmin güvenilir bir operasyonel öngörü değil, kaba bir referans olarak değerlendirilmelidir.")
    if test_metrics["smape"] >= 30:
        warnings.append(f"Örneklem dışı SMAPE yüksek (%{test_metrics['smape']:.1f}); stok veya personel kararlarında yalnızca nokta tahminine güvenmeyin.")
    if not selected_equals_reference and test_metrics["mae_vs_naive_ratio"] is not None and test_metrics["mae_vs_naive_ratio"] >= 1:
        warnings.append(
            f"Seçilen model, son walk-forward testinde referans taban çizgisini ({reference_spec.label}) geçemedi."
        )
    if len(combined_residuals) < 20:
        warnings.append("Tahmin aralıkları 20'den az artığa (residual) dayanıyor ve kararsız olabilir.")

    future_prediction = _clip(_predict(selected_spec, values, periods), lower_bound, upper_bound)

    # `predict_history_v7` ile ayni koruma: nihai test penceresi kronolojik
    # olarak en yakin veridir ama mevsimsel bir seride tahmin edilen doneme en
    # BENZER olan o degildir. Iki motor yolu ayni veride ayni uyariyi vermeli.
    analogue_divergence = _seasonal_analogue_divergence(
        values, future_prediction, _annual_period_positions(frequency) or 0.0, periods
    )
    analogue_trust = _analogue_trust(analogue_divergence)
    if analogue_trust < 1.0 and analogue_divergence is not None:
        quality = float(quality * analogue_trust)
        quality_grade = _quality_grade(quality, test_metrics)
    if analogue_divergence is not None and abs(analogue_divergence) >= _ANALOGUE_WARNING_THRESHOLD:
        direction = "düşüş" if analogue_divergence > 0 else "yükseliş"
        warnings.append(
            f"Geçen yıl aynı takvim penceresinde seri belirgin bir {direction} gösterdi; "
            f"bu tahmin benzer bir hareketi yeniden üretmiyor (sapma {abs(analogue_divergence):.0%}). "
            "Doğrulama hatası çoğunlukla farklı bir mevsimde ölçüldüğü için tahmin dönemine "
            "olduğu gibi taşınmayabilir."
        )
    forecast_data: list[dict[str, Any]] = []
    for index, prediction in enumerate(future_prediction):
        lower = float(prediction + future_lower_offsets[index])
        upper = float(prediction + future_upper_offsets[index])
        if lower_bound is not None:
            lower = max(lower_bound, lower)
        if upper_bound is not None:
            upper = min(upper_bound, upper)
        point: dict[str, Any] = {
            "row": f"T+{index + 1}",
            "predicted": round(float(prediction), 4),
            "lower": round(lower, 4),
            "upper": round(upper, 4),
        }
        if future_dates:
            point["date"] = future_dates[index].date().isoformat()
        forecast_data.append(point)

    ranked = sorted(evaluations, key=lambda item: (item["composite_score"], item["spec"].priority, item["spec"].name))
    candidate_metrics = []
    for rank, item in enumerate(ranked, start=1):
        candidate_metrics.append({
            "model": item["spec"].name,
            "label": item["spec"].label,
            "parameters": item["spec"].parameters,
            "mae": round(float(item["mae"]), 4),
            "rmse": round(float(item["rmse"]), 4),
            "r2": round(float(item["r2"]), 4) if item["r2"] is not None else None,
            "smape": round(float(item["smape"]), 4),
            "wape": round(float(item["wape"]), 4) if item["wape"] is not None else None,
            "mase": round(float(item["mase"]), 4) if item["mase"] is not None else None,
            "mae_vs_naive_ratio": round(float(item["mae_vs_naive_ratio"]), 4) if item["mae_vs_naive_ratio"] is not None else None,
            "composite_score": round(float(item["composite_score"]), 6),
            "rank": rank,
            "selected": item["spec"].name == selected_spec.name,
            "validation_scope": "development_multi_horizon_rolling_origin",
            "per_horizon": [
                {**entry, **{key: round(float(value), 4) for key, value in entry.items() if key not in {"horizon", "folds"} and value is not None}}
                for entry in item["per_horizon"]
            ],
        })

    metrics: dict[str, Any] = {
        "mae": round(float(test_metrics["mae"]), 4),
        "rmse": round(float(test_metrics["rmse"]), 4),
        "r2": round(float(test_metrics["r2"]), 4) if test_metrics["r2"] is not None else None,
        "smape": round(float(test_metrics["smape"]), 4),
        "wape": round(float(test_metrics["wape"]), 4) if test_metrics["wape"] is not None else None,
        "mase": round(float(test_metrics["mase"]), 4) if test_metrics["mase"] is not None else None,
        "mase_scale_lag": int(seasonal[0] if seasonal else 1),
        "mae_vs_naive_ratio": round(float(test_metrics["mae_vs_naive_ratio"]), 4) if test_metrics["mae_vs_naive_ratio"] is not None else None,
        "relative_mae": round(float(test_metrics["relative_mae"]), 4),
        "train_rows": development_rows,
        "test_rows": test_rows,
        "validation_method": "nested_time_series_validation",
        "validation": {
            "method": "nested_time_series_validation",
            "selection_strategy": "requested-horizon-weighted rolling-origin cross-validation on development rows",
            "final_test_strategy": f"walk-forward test in chunks of {max(1, periods)} period(s)",
            "cv_folds": sum(item["folds"] for item in winner["per_horizon"]),
            "cv_horizon": cv_horizon,
            "validation_horizons": validation_horizons,
            "development_rows": development_rows,
            "test_rows": test_rows,
        },
        "selection_metric": "requested_horizon_weighted_composite_smape_wape_mae_rmse_reference_skill",
        "reference_baseline_model": reference_spec.name,
        "selected_model": selected_spec.name,
        "selected_model_parameters": selected_spec.parameters,
        "candidate_metrics": candidate_metrics,
        "quality_score": round(quality, 4),
        "quality_grade": quality_grade,
        "decision_support": _decision_support_level(quality_grade),
        "confidence_semantics": "historical_validation_quality_not_probability",
        "confidence_is_probability": False,
        "date_column": date_column,
        "aggregation": aggregation,
        "forecast_frequency": frequency,
        "frequency_detection_method": frequency_method,
        "interval_method": "rolling_origin_conformal_absolute_residuals_90pct",
        "interval_target_coverage": 0.90,
        "interval_test_coverage": round(interval_coverage, 4),
        "interval_residual_count": int(len(combined_residuals)),
        "domain_lower_bound": lower_bound,
        "domain_upper_bound": upper_bound,
        "target_missing_rows": target_missing_rows,
        "invalid_date_rows": invalid_date_rows,
        "transaction_like_input": transaction_like,
        "zero_fraction": round(float(np.mean(np.abs(values) <= 1e-12)), 4),
        "regime_shift_score": round(float(regime_shift), 4),
        "data_warnings": warnings,
        "engine_version": ENGINE_VERSION,
    }

    time_basis = f"{aggregation} aggregation on {date_column}"
    model_label = (
        f"{selected_spec.label} selected with rolling-origin CV; evaluated on an untouched walk-forward test "
        f"({time_basis})"
    )
    return envelope_factory(
        type="forecast",
        confidence=round(quality, 4),
        model=model_label,
        metrics=metrics,
        data=forecast_data,
    ), warnings


def predict_history_v7(history: list[dict[str, Any]], periods: int) -> dict[str, Any]:
    """Production-oriented replacement for /predict while keeping its compact response shape.

    Metrics are out-of-sample walk-forward metrics, not training-fit metrics.
    """
    frame = pd.DataFrame(history)
    if "date" not in frame or "value" not in frame:
        raise ValueError("history must contain date and value fields")
    frame["date"] = parse_dates(frame["date"])
    frame["value"] = coerce_numeric_series(frame["value"])
    if frame[["date", "value"]].isna().any(axis=None):
        raise ValueError("history contains invalid date or value entries")
    if frame["date"].duplicated().any():
        raise ValueError("history contains duplicate dates; aggregate them explicitly before forecasting")
    if float((frame["date"].dt.normalize() != frame["date"]).mean()) > 0.05:
        raise ValueError("sub-daily timestamps are not supported; aggregate them explicitly before forecasting")
    frame["date"] = frame["date"].dt.normalize()
    if frame["date"].duplicated().any():
        raise ValueError("history contains multiple observations for the same calendar period; aggregate them explicitly before forecasting")
    frame = frame.sort_values("date").reset_index(drop=True)
    periods = max(1, int(periods))
    frequency, cadence_days, frequency_method = _infer_frequency(frame["date"])
    if frequency is None:
        raise ValueError("history dates are irregular; provide a regular daily, business-day, weekly, monthly or quarterly series")
    expected = pd.date_range(frame["date"].min(), frame["date"].max(), freq=frequency)
    frame_idx = pd.DatetimeIndex(frame["date"])
    if len(expected) != len(frame) or not np.array_equal(expected.values, frame_idx.values):
        # Reddedilen seri için EYLEME DONUK bilgi: hangi frekans algilandi,
        # kac donem eksik ve ilk bosluk nerede. "missing periods" alt dizesi
        # korunur (sozlesme + testler ona bakar).
        missing_idx = expected.difference(frame_idx)
        missing_count = int(len(missing_idx))
        first_gap = missing_idx.min().date().isoformat() if missing_count else "unknown"
        raise ValueError(
            "history contains missing periods; aggregate and regularize the series explicitly before forecasting "
            f"(detected frequency: {frequency}, missing {missing_count} period(s), first gap at {first_gap}; "
            "note that weekends and public holidays are gaps too — aggregate to weekly/monthly or fill calendar days explicitly)"
        )
    minimum_rows = max(12, periods * 4)
    values = frame["value"].to_numpy(dtype=float)
    if len(frame) < minimum_rows:
        lower, upper = _infer_bounds(values, "value")
        is_constant = bool(np.ptp(values) <= max(1e-12, abs(float(np.mean(values))) * 1e-12))
        spec = CandidateSpec(
            "naive_last_value" if is_constant else "damped_drift",
            "Naive last value" if is_constant else "Damped robust drift",
            {} if is_constant else {"phi": 0.90},
            0,
        )
        predicted = _clip(_predict(spec, values, periods), lower, upper)
        dates = _future_dates(frame["date"], periods, frequency, cadence_days)
        return {
            "forecast": [
                {"date": dates[i].date().isoformat(), "value": round(float(value), 2)}
                for i, value in enumerate(predicted)
            ],
            "mae": None,
            "rmse": None,
            "model": f"{spec.name}_unvalidated_small_series",
            "smape": None,
            "wape": None,
            "mase": None,
            "mae_vs_naive_ratio": None,
            "r2": None,
            "validation_method": "insufficient_data_no_holdout",
            "quality_score": 0.0,
            "quality_grade": "very_low",
            "decision_support": _decision_support_level("very_low"),
            "interval_test_coverage": None,
            "confidence_semantics": "historical_validation_quality_not_probability",
            "confidence_is_probability": False,
            "forecast_frequency": frequency,
            "frequency_detection_method": frequency_method,
            "engine_version": ENGINE_VERSION,
            "warnings": [f"At least {minimum_rows} observations are required for validated metrics; forecast is unvalidated."],
        }
    seasonal = _seasonal_spec(frequency, cadence_days, len(values))
    lower, upper = _infer_bounds(values, "value")
    test_rows = _final_test_rows(len(values), periods)
    dev = values[:-test_rows]
    test = values[-test_rows:]
    validation_horizons = _validation_horizons(frequency, max(1, periods), len(dev))
    evaluations = [
        result
        for spec in _candidate_specs(seasonal, dev, _long_seasonal_period(frequency, len(dev)))
        if (result := _evaluate_candidate_multi(
            spec, dev, validation_horizons, max(5, periods * 2), lower, upper, max(1, periods),
            seasonal[0] if seasonal else 1,
        )) is not None
    ]
    if not evaluations:
        raise ValueError("not enough history for rolling-origin validation")
    # Harman da bir aday: ayni protokolde yarisir, kazanip kazanmadigina
    # dogrulama karar verir.
    combination = _combination_spec(evaluations)
    if combination is not None:
        combination_result = _evaluate_candidate_multi(
            combination, dev, validation_horizons, max(5, periods * 2), lower, upper, max(1, periods),
            seasonal[0] if seasonal else 1,
        )
        if combination_result is not None:
            evaluations.append(combination_result)
    winner = min(evaluations, key=lambda item: (item["composite_score"], item["spec"].priority, item["spec"].name))
    spec: CandidateSpec = winner["spec"]
    reference_candidates = [
        item for item in evaluations if item["spec"].name in {"naive_last_value", "seasonal_naive"}
    ]
    reference_winner = min(
        reference_candidates,
        key=lambda item: (item["composite_score"], item["spec"].priority, item["spec"].name),
    ) if reference_candidates else None
    reference_spec = reference_winner["spec"] if reference_winner else CandidateSpec(
        "naive_last_value", "Naive last value", {}, 0
    )
    test_prediction, test_naive_predictions, test_steps = _walk_forward_test(
        spec, dev, test, max(1, periods), lower, upper, reference_spec
    )
    # Egitim ortalamasi, tahmin aninda bilinebilen ikinci referans taban.
    mean_baseline = np.full(len(test), float(np.mean(dev)), dtype=float)
    metrics = _score(
        test, test_prediction,
        _mase_scale_errors(dev, seasonal[0] if seasonal else 1),
        test_naive_predictions,
        mean_baseline,
    )
    cv_lower_offsets, cv_upper_offsets = _interval_offsets(
        winner["primary_signed_residuals"], winner["primary_horizon_steps"], max(1, periods), coverage=0.90
    )
    test_lower = np.asarray([
        prediction + cv_lower_offsets[min(int(step), len(cv_lower_offsets)) - 1]
        for prediction, step in zip(test_prediction, test_steps, strict=True)
    ])
    test_upper = np.asarray([
        prediction + cv_upper_offsets[min(int(step), len(cv_upper_offsets)) - 1]
        for prediction, step in zip(test_prediction, test_steps, strict=True)
    ])
    if lower is not None:
        test_lower = np.maximum(test_lower, lower)
    if upper is not None:
        test_upper = np.minimum(test_upper, upper)
    interval_coverage = float(np.mean((test >= test_lower) & (test <= test_upper)))
    selected_equals_reference = spec.name == reference_spec.name
    quality, quality_grade = _quality_score(
        metrics, interval_coverage, len(dev), len(test), True,
        selected_equals_reference=selected_equals_reference,
    )
    warnings: list[str] = []
    is_constant = bool(np.ptp(values) <= max(1e-12, abs(float(np.mean(values))) * 1e-12))
    if is_constant:
        quality = min(0.40, 0.25 + 0.15 * min(1.0, len(dev) / 60.0))
        quality_grade = "low" if quality >= 0.35 else "very_low"
        warnings.append("Hedef sabit bir değer; kalite notu taban çizgisine üstünlüğü değil, yalnızca kararlılığı yansıtır.")
    elif _validation_is_uninformative(test, dev):
        quality = min(quality, 0.20)
        quality_grade = "very_low"
        warnings.append(
            "Doğrulama penceresinde neredeyse hiç hareket yok; hatanın sıfıra yakın çıkması "
            "modelin isabetli olduğunu değil, ölçülecek bir şey bulunmadığını gösterir. "
            "Bu tahmin doğrulanmamış sayılmalıdır."
        )
    # Model, "gecmis ortalamayi tekrarla" tabanini anlamli sekilde gecemediyse
    # seride kullanilabilir bir egilim yok demektir. Not DUSURULMEZ — duragan
    # bir seriyi ortalamasinda tahmin etmek gercekten guvenilirdir — ama
    # kullanici modelin bir desen BULDUGUNU sanmamalidir.
    _mean_ratio = metrics.get("mae_vs_mean_ratio")
    if _mean_ratio is not None and float(_mean_ratio) >= 0.95:
        warnings.append(
            "Seride kullanılabilir bir eğilim bulunamadı; tahmin esasen geçmiş ortalamayı "
            "tekrarlıyor. Sayı bu seri için güvenilir olabilir, ancak bir desen keşfedildiği "
            "anlamına gelmez."
        )
    regime_shift = _regime_shift_score(values, seasonal[0] if seasonal else None)
    if regime_shift >= 3.0:
        quality = min(quality * 0.70, 0.45)
        quality_grade = "low" if quality >= 0.35 else "very_low"
        warnings.append(
            f"Yakın zamanda bir seviye/rejim değişikliği tespit edildi (sağlam skor {regime_shift:.2f}); geçmiş doğrulama sonraki dönemleri temsil etmeyebilir."
        )
    if metrics["r2"] is not None and metrics["r2"] <= 0:
        warnings.append("Örneklem dışı R² pozitif değil; bunu kaba bir referans olarak değerlendirin.")
    if metrics["smape"] >= 30:
        warnings.append(f"Örneklem dışı SMAPE yüksek (%{metrics['smape']:.1f}).")
    if not selected_equals_reference and metrics["mae_vs_naive_ratio"] is not None and metrics["mae_vs_naive_ratio"] >= 1:
        warnings.append(f"Seçilen model, son testte referans taban çizgisini ({reference_spec.label}) geçemedi.")

    signed = np.concatenate([winner["primary_signed_residuals"], test - test_prediction])
    steps = np.concatenate([winner["primary_horizon_steps"], test_steps])
    lower_offsets, upper_offsets = _interval_offsets(signed, steps, periods, coverage=0.90)
    predicted = _clip(_predict(spec, values, periods), lower, upper)

    # Nihai test penceresi kronolojik olarak en yakin veridir, ama mevsimsel bir
    # seride "en yakin" ile "tahmin edilen doneme en benzer" ayni sey degildir.
    # Gecen yil ayni takvim penceresinde ne olduguna bakmak, olculen hatanin
    # tahmin donemine transfer olup olmadigini soyler.
    analogue_divergence = _seasonal_analogue_divergence(
        values, predicted, _annual_period_positions(frequency) or 0.0, periods
    )
    analogue_trust = _analogue_trust(analogue_divergence)
    if analogue_trust < 1.0 and analogue_divergence is not None:
        quality = float(quality * analogue_trust)
        quality_grade = _quality_grade(quality, metrics)
    if analogue_divergence is not None and abs(analogue_divergence) >= _ANALOGUE_WARNING_THRESHOLD:
        direction = "düşüş" if analogue_divergence > 0 else "yükseliş"
        warnings.append(
            f"Geçen yıl aynı takvim penceresinde seri belirgin bir {direction} gösterdi; "
            f"bu tahmin benzer bir hareketi yeniden üretmiyor (sapma {abs(analogue_divergence):.0%}). "
            "Doğrulama hatası çoğunlukla farklı bir mevsimde ölçüldüğü için tahmin dönemine "
            "olduğu gibi taşınmayabilir."
        )
    dates = _future_dates(frame["date"], periods, frequency, cadence_days)
    forecast = []
    for i, value in enumerate(predicted):
        low = value + lower_offsets[i]
        high = value + upper_offsets[i]
        if lower is not None:
            low = max(lower, low)
        if upper is not None:
            high = min(upper, high)
        forecast.append({
            "date": dates[i].date().isoformat(),
            "value": round(float(value), 2),
            "lower": round(float(low), 2),
            "upper": round(float(high), 2),
        })
    total_forecast = float(np.sum([point["value"] for point in forecast]))
    total_lower, total_upper, total_method = _aggregate_interval(
        total_forecast, winner["primary_aggregate_errors"], coverage=0.90
    )
    if lower is not None and math.isfinite(total_lower):
        total_lower = max(total_lower, lower * periods)
    if upper is not None and math.isfinite(total_upper):
        total_upper = min(total_upper, upper * periods)
    if total_method.startswith("insufficient"):
        warnings.append(
            "Ufuk toplamı için aralık üretilemedi: doğrulama katı sayısı yetersiz. "
            "Adım adım aralıkları toplamayın — bu, tüm dönemlerde aynı anda en kötü "
            "senaryonun yaşanacağını varsayar ve gerçekte olduğundan çok daha geniş bir bant verir."
        )

    # Talep karakteri: aralikli/duzensiz seride per-donem nokta tahmini karar
    # icin uygun bir cikti degildir (bkz. `_demand_pattern`). Nokta tahmini
    # KALDIRILMAZ — sozlesme korunur — ama yanina planlama icin anlamli olan
    # sayilar konur ve durum acikca soylenir.
    demand_pattern, demand_interval, demand_variation = _demand_pattern(values)
    service_expected, service_quantile, service_level, independent_windows = (None, None, None, 0)
    if demand_pattern in {"intermittent", "lumpy"}:
        service_expected, service_quantile, service_level, independent_windows = _horizon_total_historical_coverage(
            values, periods, requested_level=0.95
        )
        warnings.append(
            f"Talep aralıklı ({periods} dönemde ortalama {demand_interval:.1f} dönemde bir hareket). "
            "Bu tür seride dönem başına nokta tahmini karar için uygun değildir: hataya göre en iyi "
            "tahmin sıfırdır ve bu doğrudur ama stok planlamasına yaramaz. Ufuk boyunca TOPLAM talep "
            "ve servis seviyesi rakamını kullanın."
        )
        if service_quantile is None:
            warnings.append(
                "Servis seviyesi rakamı üretilemedi: geçmişte bu ufuk uzunluğunda yeterli sayıda "
                "bağımsız pencere yok, quantile pratikte gözlenen maksimuma dönüşürdü."
            )

    return {
        "forecast": forecast,
        "demand_pattern": demand_pattern,
        "demand_average_interval": round(demand_interval, 3) if demand_interval is not None else None,
        "demand_size_variation": round(demand_variation, 3) if demand_variation is not None else None,
        # Aralikli talepte karar verilecek sayi budur: ufku %95 vakada
        # karsilayan toplam. Gecmis pencerelerin ampirik dagilimindan gelir.
        "horizon_total_expected": round(service_expected, 2) if service_expected is not None else None,
        "horizon_total_high_estimate": round(service_quantile, 2) if service_quantile is not None else None,
        # Iddia edilen seviye SABIT DEGILDIR: verinin destekledigi kadar.
        "horizon_total_historical_coverage": round(service_level, 3) if service_level is not None else None,
        "horizon_total_independent_windows": independent_windows,
        # Ufkun TOPLAMI: adim araliklarinin toplami degil, kat toplamlarindan
        # dogrudan olculmus aralik.
        "forecast_total": round(total_forecast, 2),
        "forecast_total_lower": round(total_lower, 2) if math.isfinite(total_lower) else None,
        "forecast_total_upper": round(total_upper, 2) if math.isfinite(total_upper) else None,
        "forecast_total_interval_method": total_method,
        "mae": round(float(metrics["mae"]), 4),
        "rmse": round(float(metrics["rmse"]), 4),
        "model": spec.name,
        "smape": round(float(metrics["smape"]), 4),
        "wape": round(float(metrics["wape"]), 4) if metrics["wape"] is not None else None,
        "mase": round(float(metrics["mase"]), 4) if metrics["mase"] is not None else None,
        "mase_scale_lag": int(seasonal[0] if seasonal else 1),
        "mae_vs_naive_ratio": round(float(metrics["mae_vs_naive_ratio"]), 4) if metrics["mae_vs_naive_ratio"] is not None else None,
        "mae_vs_mean_ratio": round(float(metrics["mae_vs_mean_ratio"]), 4) if metrics.get("mae_vs_mean_ratio") is not None else None,
        "r2": round(float(metrics["r2"]), 4) if metrics["r2"] is not None else None,
        "validation_method": "nested_time_series_validation",
        "reference_baseline_model": reference_spec.name,
        "quality_score": round(quality, 4),
        "quality_grade": quality_grade,
        "decision_support": _decision_support_level(quality_grade),
        "interval_test_coverage": round(interval_coverage, 4),
        "forecast_frequency": frequency,
        "frequency_detection_method": frequency_method,
        "regime_shift_score": round(float(regime_shift), 4),
        "engine_version": ENGINE_VERSION,
        "confidence_semantics": "historical_validation_quality_not_probability",
        "confidence_is_probability": False,
        "warnings": warnings,
    }
