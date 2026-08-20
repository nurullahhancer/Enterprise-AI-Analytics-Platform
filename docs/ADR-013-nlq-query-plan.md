# ADR-013 Natural Language Query via a Validated JSON Plan

Implements ADR-007 for the natural-language query ("Veriye Sor") path.

## Decision

The LLM never produces SQL. It produces a JSON **query plan** — a closed schema of `select`, `filters`, `groupBy`, `aggregate`, `having`, `orderBy`, `limit`, `timeGrain` and `timeColumn` — which is validated against a column catalog derived from the tenant's own dataset before anything executes. Execution is a deterministic in-process engine (`src/server/nlq/executor.ts`) running over the already-materialised combined CSV. No query reaches the database on this path.

## Alternatives

- **Text-to-SQL with a read-only guard.** The ADR-007 baseline: let the model emit SQL, then parse and reject write/DDL verbs.
- **DuckDB.** Register the CSV as a table and run real SQL against an embedded engine.
- **Migrate datasets into real relational tables**, then query them with parameterised SQL.

## Why This Was Chosen

1. **The injection surface is structural, not filtered.** A plan cannot express a table name, a subquery, a `UNION`, a comment or a function call — those symbols have nowhere to live in the schema. Sanitisation asks "did I catch every dangerous string?"; a closed schema makes the question meaningless. `validateQueryPlan` is the single gate, and `executeQueryPlan` only ever sees a plan that passed it.

2. **Column-level authorisation comes for free.** Every column name in the plan must appear in a catalog built from *this tenant's* dataset in *this request*. An unknown name is `UNKNOWN_COLUMN`, not a query against something the tenant cannot see.

3. **Datasets are not relational tables.** They are CSV text in `user_datasets`. Text-to-SQL and parameterised SQL both presuppose a schema that does not exist; migrating to one would touch ETL, dashboards, KPIs and ML, and would break the SQLite-backed test suite.

4. **DuckDB was rejected on dependency weight, not capability.** It is a native module in a deployment that currently ships without one, and it would reintroduce a SQL string as the model's output — the exact thing this design removes.

5. **The plan is explainable.** `explain.ts` turns the validated plan into a Turkish sentence shown above the result, so the user sees how the question was interpreted before reading any number. A SQL string is not a usable explanation for the intended audience.

## Consequences

- Expressiveness is bounded by the schema: no joins, no window functions, no arbitrary expressions. Multi-source questions rely on the existing dataset-combination step, not on joins.
- Every bound is configurable and clamped: `MAX_NLQ_ROWS`, `MAX_NLQ_GROUP_BY`, `MAX_NLQ_AGGREGATE`, `MAX_NLQ_FILTERS`, `MAX_NLQ_HAVING`, `MAX_NLQ_SELECT`, `MAX_NLQ_ORDER_BY`, `MAX_NLQ_IN_VALUES`, `MAX_NLQ_EXECUTION_MS`.
- Execution is synchronous JavaScript and cannot be hard-preempted, so the engine checks a soft time budget inside its hot loops and fails with `EXECUTION_TIMEOUT` rather than blocking the event loop indefinitely.
- An invalid plan gets exactly **one** repair attempt, with the validator's error list fed back to the model. A second failure is rejected — unbounded self-correction is unacceptable for both latency and quota.
- What leaves the deployment is the question text and the column names, never row data. The path is still behind `ALLOW_EXTERNAL_AI_DATA`, the AI rate limit and the `ai_requests` quota, and each query is written to `audit_logs` with its generated plan.
- ADR-007 stands: no SQL string is produced on this path, so there is nothing left for a SQL guard to catch.
