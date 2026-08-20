#!/bin/sh
set -eu

# RAG doküman parçalarının vektör araması için pgvector uzantısı.
# CREATE EXTENSION süper kullanıcı gerektirir; bu yüzden uygulama rolü değil,
# init aşamasındaki yönetici rolü tarafından çalıştırılır.
# İsim sırası önemlidir: bu dosya 001-create-app-role.sh'ten önce çalışır.

if ! psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -c 'CREATE EXTENSION IF NOT EXISTS vector'; then
  echo "UYARI: pgvector uzantisi etkinlestirilemedi; uygulama ikili vektor saklamaya dusecek." >&2
fi
