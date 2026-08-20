# ADR-012 RAG Vector Store

Supersedes the storage choice in ADR-008.

## Decision

Store RAG document chunks and their embeddings in PostgreSQL using the `pgvector` extension, in a `document_chunks` table that is covered by the same forced row level security as every other tenant data-plane table.

When the extension is unavailable — or when the deployment runs on SQLite for local development and tests — the same table stores vectors as binary (`BYTEA`/`BLOB`) and similarity is computed in the application over organization-scoped rows. Behaviour is identical; only the performance profile changes.

## Alternatives

- **Qdrant** (the ADR-008 decision). Never deployed: no Qdrant service exists in `docker-compose.yml`.
- **Elasticsearch vector fields.**
- **No vector store**, keeping the previous per-request keyword scan.

## Why This Was Chosen

ADR-008 chose Qdrant for local simplicity during early development, before tenant isolation was hardened. That trade-off no longer holds.

1. **Tenant isolation is the platform's strongest property.** Forced RLS covers 24 data-plane tables and is verified by tests. A separate vector service would require re-implementing tenant isolation from scratch in a system with a different security model — the highest-risk possible place to duplicate that logic. `document_chunks` inherits the existing guarantee unchanged.

2. **Operational surface.** Qdrant means another container, another port, another backup target and another restore drill. The encrypted `pg_dump` pipeline already covers everything in PostgreSQL, including vectors, with no change.

3. **The decision was never implemented**, so nothing is being migrated away from — only the written record is being corrected.

4. **Graceful degradation is cheap.** Because a binary fallback exists for SQLite anyway, a deployment without the extension is a supported configuration rather than a failure.

## Consequences

- `docker-compose.yml` uses `pgvector/pgvector:pg17` instead of `postgres:17-alpine`. This is a Debian-based image, so image size grows and the Trivy gate must be re-run for the PostgreSQL image.
- `deploy/postgres/init/000-enable-vector.sh` creates the extension during first initialization, as the admin role. The application role stays `NOSUPERUSER`/`NOBYPASSRLS`.
- The vector column dimension is fixed at table creation from `EMBEDDING_DIM`. Changing the embedding provider, model or dimension does not corrupt data: each chunk records the model identity it was produced with, stale chunks are excluded from search, and `scripts/backfill-document-embeddings.ts --force` rebuilds them.
- Existing installations already running `postgres:17-alpine` keep working without the extension; they use the binary path until the image is switched and documents are re-indexed.
- ADR-008 remains in the record as the superseded decision.
