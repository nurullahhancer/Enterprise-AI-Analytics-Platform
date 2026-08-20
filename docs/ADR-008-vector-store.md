# ADR-008 Vector Store

> **Superseded by ADR-012.** Qdrant was never deployed; RAG vectors live in PostgreSQL with pgvector so that forced RLS covers them.

## Decision
Use Qdrant for RAG vector search in the local stack.

## Alternatives
pgvector, Elasticsearch vector fields.

## Rationale
Qdrant is simple to run locally, has a clear HTTP API, and keeps vector workload separate from transactional PostgreSQL during early development.
