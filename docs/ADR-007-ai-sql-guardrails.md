# ADR-007 AI SQL Guardrails

## Decision
Allow only read-only SQL through the AI query path.

## Alternatives
Let the LLM execute arbitrary tool calls, rely only on prompts.

## Rationale
Prompt-only safety is insufficient. A deterministic SQL guard blocks write and DDL verbs before any query execution path can run.

## Status
Extended by ADR-013. The natural-language query path satisfies this decision structurally rather than by filtering: the model emits a closed-schema JSON query plan instead of SQL, so no SQL string exists to guard. This decision still governs any future path where a model output does reach a SQL engine.
