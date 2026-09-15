#!/bin/sh
set -eu

umask 077
chmod 700 /app/data
find /app/data -maxdepth 1 -type f \
  \( -name 'reai.db' -o -name 'reai.db-wal' -o -name 'reai.db-shm' \) \
  -exec chmod 600 {} +

# Verilen komutu calistir; verilmemisse API sunucusuna dus.
#
# NEDEN `"$@"`: onceki hal `exec node server-dist/server.cjs` diye SABITLENMIS,
# argumanlari yok sayiyordu. Sonuc: `docker-compose.yml` icindeki
# `command: ["node", "server-dist/worker.cjs"]` SESSIZCE yutuldu ve worker
# servisi tam bir API sunucusu olarak acildi (log: "HTTP sunucusu hazir",
# saglik ucu 3020'de olmadigi icin konteyner `unhealthy` kaldi). Hicbir hata
# verilmedi; yalnizca yanlis surec calisti.
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

exec node server-dist/server.cjs
