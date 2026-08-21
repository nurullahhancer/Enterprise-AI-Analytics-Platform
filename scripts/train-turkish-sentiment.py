"""Train and export the compact offline Turkish review sentiment model.

The source files are kept outside the repository under ``_sync``.  Only the
TF-IDF vocabulary, IDF values and logistic-regression coefficients are
exported; customer reviews are never bundled with the application.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import accuracy_score, f1_score, precision_score, recall_score
from sklearn.model_selection import StratifiedKFold, cross_validate
from sklearn.pipeline import FeatureUnion, Pipeline


ROOT = Path(__file__).resolve().parents[1]
NEGATIVE = ROOT / "_sync" / "turkish-negative-raw.txt"
POSITIVE = ROOT / "_sync" / "turkish-positive-raw.txt"
OUTPUT = ROOT / "src" / "server" / "intelligence" / "models" / "turkish-sentiment-model.json"
OFFICIAL_CV = ROOT / "_sync" / "turkish-official-cv"


def read_reviews(path: Path) -> list[str]:
    return [line.strip() for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def build_features() -> FeatureUnion:
    return FeatureUnion([
        ("word", TfidfVectorizer(
            analyzer="word", ngram_range=(1, 2), min_df=2, max_features=6_000,
            sublinear_tf=True, strip_accents="unicode",
        )),
        ("char", TfidfVectorizer(
            analyzer="char_wb", ngram_range=(3, 5), min_df=2, max_features=8_000,
            sublinear_tf=True, strip_accents="unicode",
        )),
    ])


def build_pipeline() -> Pipeline:
    return Pipeline([
        ("features", build_features()),
        ("classifier", LogisticRegression(max_iter=2_000, C=3, random_state=42)),
    ])


def validation_metrics(texts: list[str], labels: np.ndarray) -> dict[str, object]:
    """Prefer the publisher's fixed 10 folds so review fragments cannot leak."""
    expected = [
        OFFICIAL_CV / f"fold-{fold}-{kind}_RAW.txt"
        for fold in range(1, 11)
        for kind in ("Train_Set_Negative", "Train_Set_Positive", "Test_Set_Negative", "Test_Set_Positive")
    ]
    if all(path.exists() for path in expected):
        truth: list[int] = []
        predictions: list[int] = []
        for fold in range(1, 11):
            train_negative = read_reviews(OFFICIAL_CV / f"fold-{fold}-Train_Set_Negative_RAW.txt")
            train_positive = read_reviews(OFFICIAL_CV / f"fold-{fold}-Train_Set_Positive_RAW.txt")
            test_negative = read_reviews(OFFICIAL_CV / f"fold-{fold}-Test_Set_Negative_RAW.txt")
            test_positive = read_reviews(OFFICIAL_CV / f"fold-{fold}-Test_Set_Positive_RAW.txt")
            pipeline = build_pipeline()
            pipeline.fit(train_negative + train_positive, [0] * len(train_negative) + [1] * len(train_positive))
            test_labels = [0] * len(test_negative) + [1] * len(test_positive)
            predictions.extend(pipeline.predict(test_negative + test_positive).tolist())
            truth.extend(test_labels)
        return {
            "validation": "publisher_official_10_fold",
            "crossValidationFolds": 10,
            "validationRows": len(truth),
            "accuracy": rounded(accuracy_score(truth, predictions)),
            "f1": rounded(f1_score(truth, predictions)),
            "precision": rounded(precision_score(truth, predictions)),
            "recall": rounded(recall_score(truth, predictions)),
        }

    pipeline = build_pipeline()
    cv = StratifiedKFold(n_splits=5, shuffle=True, random_state=42)
    scores = cross_validate(pipeline, texts, labels, cv=cv, scoring=["accuracy", "f1", "precision", "recall"])
    return {
        "validation": "stratified_5_fold_fallback",
        "crossValidationFolds": 5,
        "validationRows": len(texts),
        **{metric: rounded(scores[f"test_{metric}"].mean()) for metric in ("accuracy", "f1", "precision", "recall")},
    }


def rounded(value: float) -> float:
    return round(float(value), 7)


def export_block(vectorizer: TfidfVectorizer, weights: np.ndarray) -> dict[str, object]:
    names = vectorizer.get_feature_names_out()
    return {
        "features": [
            [str(name), rounded(idf), rounded(weight)]
            for name, idf, weight in zip(names, vectorizer.idf_, weights, strict=True)
        ]
    }


def main() -> None:
    negative = read_reviews(NEGATIVE)
    positive = read_reviews(POSITIVE)
    texts = negative + positive
    labels = np.array([0] * len(negative) + [1] * len(positive))

    metrics = validation_metrics(texts, labels)
    pipeline = build_pipeline()
    pipeline.fit(texts, labels)
    union: FeatureUnion = pipeline.named_steps["features"]
    classifier: LogisticRegression = pipeline.named_steps["classifier"]
    word: TfidfVectorizer = dict(union.transformer_list)["word"]
    char: TfidfVectorizer = dict(union.transformer_list)["char"]
    word_count = len(word.get_feature_names_out())
    coefficients = classifier.coef_[0]

    model = {
        "version": "turkish-review-tfidf-logreg-v1",
        "training": {
            "negativeRows": len(negative),
            "positiveRows": len(positive),
            **metrics,
            "source": "Turkish_Product_Reviews_by_Gozukara_and_Ozel_2016",
        },
        "intercept": rounded(classifier.intercept_[0]),
        "negativeThreshold": 0.44,
        "positiveThreshold": 0.56,
        "word": export_block(word, coefficients[:word_count]),
        "char": export_block(char, coefficients[word_count:]),
    }
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(model, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(json.dumps(model["training"], ensure_ascii=False, indent=2))
    print(f"model={OUTPUT} bytes={OUTPUT.stat().st_size}")


if __name__ == "__main__":
    main()
