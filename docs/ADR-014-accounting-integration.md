# ADR-014 Accounting Integration by Mapping, Not by Vendor Client

## Decision

Accounting systems are integrated through a **canonical document model plus a data-driven field mapping**, not through one hand-written client per vendor. Every source — a Paraşüt export, a Mikro report, a Logo query result, an e-invoice summary — is mapped onto the same `CanonicalDocument` shape and materialised into a fixed-header canonical CSV that the existing analytics stack already understands.

Vendor support therefore lives in `src/server/accounting/profiles.ts` as **data**: adding a program means adding a mapping template, not writing code.

## Alternatives

- **One connector per vendor** (a Paraşüt client, a Logo client, a Mikro client …).
- **A single "universal" REST connector** that customers configure themselves.
- **Direct database connections** into the customer's accounting database.

## Why This Was Chosen

1. **The product is sold to many customers with different programs.** A per-vendor client means the roadmap is a queue: every new customer's program blocks on engineering. A mapping template can be produced from one sample export, by support rather than engineering, and a customer with an unlisted program is still not blocked — auto-detection plus manual correction covers them on day one.

2. **Vendor clients cannot be built or verified without vendor credentials.** Paraşüt, Logo İşbaşı and integrator APIs each require an account, sandbox and OAuth registration. Shipping untested clients for programs nobody has credentials for would be worse than shipping nothing.

3. **Direct database access is architecturally closed.** On-premise programs (Logo Tiger/GO, Mikro, Netsis, Zirve) keep data in MSSQL on the customer's LAN. The platform ships only a PostgreSQL driver, and both the REST and SQL connectors deliberately refuse private network addresses (SSRF defence). Reaching into a customer's LAN from the cloud would mean weakening that boundary — the wrong trade for a reporting feature. On-premise sources are served by an outbound agent instead (see Consequences).

4. **Field-level ambiguity is the real integration problem, not transport.** The hard part is knowing that "Ara Toplam" is `matrah`, that "KDV" here is an amount and there a rate, and that a purchase invoice's VAT is recoverable rather than a cost. That knowledge belongs in one reviewable place, not scattered across per-vendor clients.

5. **The canonical CSV keeps accounting data inside the existing product.** Because its headers match what the financial engine, KPI engine, dashboards and the natural-language query path already read, accounting data is not a separate island; no downstream feature changes.

## Consequences

- Import is a two-step flow — `POST /api/accounting/preview` then `POST /api/accounting/import` — because a silent mapping error would make every later analysis silently wrong. The preview reports resolved columns, unmapped columns, rejected rows, duplicate document numbers and amount inconsistencies before anything is stored.
- A row is rejected rather than defaulted when it has no amount or no date. Writing zeros would inject facts that do not exist into the analytics layer.
- Amounts are derived only through the identity `matrah + KDV = genel toplam` (any two give the third); nothing else is inferred, and a mismatch beyond 1% raises `TUTAR_TUTARSIZ`.
- Purchase and expense documents write to the cost column **excluding VAT**, with input VAT carried separately in `indirilecek_kdv`; payments write to their own columns so cash movement is never counted as revenue.
- Re-importing the same source replaces the previous dataset (`replaceExistingSource`) instead of accumulating duplicates.
- The mapping UI ships as the "Muhasebe Aktar" screen; its mapping and validation logic lives in a tested module (`src/lib/accountingImport.ts`) rather than in the component, since the project has no DOM test setup.
- The authenticated REST connector (`rest_auth`) closes the transport gap for cloud accounting APIs: bearer, custom header, basic and OAuth2 client-credentials, with page/offset/cursor pagination. It reuses `safeFetch`, so the host allowlist and private-address refusal still apply — a cloud accounting API must be added to `REST_CONNECTOR_ALLOWED_HOSTS` before it is reachable.
- Still open: an outbound agent plus machine credentials for on-premise MSSQL sources (Logo Tiger/GO, Mikro, Netsis), and vendor-specific endpoint profiles layered on top of the generic REST connector.
