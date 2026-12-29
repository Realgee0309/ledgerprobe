# Adapter interface

LedgerProbe searches any billing implementation that can answer four calls. The CLI loads that implementation on your machine. The hosted app does not load adapters, does not execute uploaded code, and does not call a URL you supply.

## In-process adapter

Export `createSystem()` from a local module. Each call must return a fresh object:

```ts
interface BillingSystem {
  readonly catalog: BillingCatalog;
  reset(): void;
  apply(event: BillingEvent): void;
  snapshot(): Snapshot;
}
```

- `catalog` names the plans and the rules the checker should treat as intended.
- `reset()` returns the system to an empty ledger.
- `apply(event)` applies one customer event. Event types are `signup`, `subscribe`, `change_plan`, `apply_coupon`, `record_usage`, `advance`, `pay`, `webhook_payment`, `refund`, `issue_credit`, `cancel`, `reaffirm`, `buy_credits`, `fail_payment`, `retry_payment`, and `concurrent`. A concurrent event carries nested `events`. Money fields are integer minor units. `at` is a Unix timestamp in milliseconds. Signup may set `taxExempt` and `taxRegion`.
- `snapshot()` returns the ledger the invariants read: customer, subscription, invoices, payments, journal, balances, and cash totals.

A worked adapter around the MIT library `subscription-engine` is `examples/subscription-engine-adapter.mjs`. It sets `billingAnchor`, stores the period `decide` returns, and books the invoice the library emits.

```bash
npx tsx src/cli/index.ts run --adapter ./examples/subscription-engine-adapter.mjs --seed 3 --budget 40
npx tsx src/cli/index.ts run --adapter ./examples/subscription-engine-adapter.mjs --invariants ./examples/invariants/renewal-period.json --budget 36
```

## HTTP adapter

If the billing code already runs in a test environment, expose the same four calls over HTTP and point the CLI at that server:

```bash
npx tsx examples/http-billing-server.mjs
npx tsx src/cli/index.ts run --http http://127.0.0.1:8791 --budget 24
```

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| GET | `/catalog` | | catalog JSON |
| POST | `/reset` | | `{ "ok": true }` |
| POST | `/apply` | one billing event | `{ "ok": true }` |
| GET | `/snapshot` | | snapshot JSON |

The example server binds `127.0.0.1` and serves the subscription-engine adapter. The CLI calls only the origin you pass to `--http`. It does not follow a URL found inside a specification.

## JSON Lines protocol

Any language can host the same four calls. The process reads one JSON object per line and writes one JSON object per line:

```json
{"id":1,"op":"catalog"}
{"id":2,"op":"reset"}
{"id":3,"op":"apply","event":{"type":"signup","at":1705320000000}}
{"id":4,"op":"snapshot"}
```

Each response is `{"id":1,"ok":true,"result":...}` or `{"id":1,"ok":false,"error":"..."}`.

```bash
npx tsx src/cli/index.ts run --stdio "node examples/stdio-ledger.mjs" --budget 12
npx tsx src/cli/index.ts run --stdio "python3 examples/stdio-ledger.py" --budget 8
```

## Test-mode stacks

`examples/fossbilling-adapter.mjs` talks to a local FOSSBilling install. Set `FOSSBILLING_URL` and `FOSSBILLING_API_KEY`.

`examples/stripe-test-adapter.mjs` talks to Stripe only when `STRIPE_SECRET_KEY` starts with `sk_test_`. Live keys are refused. It creates a test customer and a draft invoice, then maps the invoice total into a snapshot. Payment confirmation stays local; the adapter does not confirm a PaymentIntent. Core search does not need a Stripe key.

Both adapters run only in the CLI.

## Custom invariants

A custom invariant is data, not code. `require` must hold after every event. Paths read the snapshot. `derived.periodMismatchCount`, `derived.openDueMinor`, and `derived.invoiceCount` are computed fields. `everyInvoice` evaluates a predicate against each invoice, using invoice fields such as `totalMinor`.

```json
{
  "id": "renewal_period_matches",
  "title": "A renewal invoice covers the same period the subscription stores",
  "direction": "books_unbalanced",
  "require": { "path": "derived.periodMismatchCount", "eq": 0 }
}
```

Pass the file with `--invariants`. The hosted app accepts the same document and rejects anything that names a URL, adapter, or command.
