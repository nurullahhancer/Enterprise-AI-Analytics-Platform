# Turkish sentiment model

`turkish-sentiment-model.json` is a compact, offline TF-IDF + logistic
regression model. It contains feature weights only; no raw customer review is
bundled.

Training/evaluation source: `Turkish_Product_Reviews_by_Gozukara_and_Ozel_2016`
from Furkan Gözükara and Selma Ayşe Özel, “Türkçe ve İngilizce Yorumların Duygu
Analizinde Doküman Vektörü Hesaplama Yöntemleri için Bir Deneysel İnceleme”
(2016), DOI: `10.21605/cukurovaummfd.310341`.

Regenerate with `ml-service/venv/Scripts/python.exe
scripts/train-turkish-sentiment.py` after placing the raw and official
cross-validation files under `_sync/` as described by the script.
