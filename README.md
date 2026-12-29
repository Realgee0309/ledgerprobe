# LedgerProbe

LedgerProbe searches a billing ledger for customer-event sequences that break financial invariants. It shrinks each failure to a short sequence, explains the money impact, and writes a regression test.

The hosted app runs the same engine as the CLI. It interprets sample ledgers, uploaded specifications, and custom invariant documents. It does not execute uploaded code, load adapters, or call external billing APIs.

## What it does

- Generates seeded customer journeys: signup, subscribe, upgrade, downgrade, coupons, credits, usage, partial refunds, duplicate payment webhooks, month-end, leap day, timezone boundaries, tax, prepaid credit packs, dunning retries, and concurrent payments.
- Mixes ordinary customer behavior with a configurable rate of adversarial payment events.
- Checks invariants after every event, including ledger balance, journal replay, refund caps, payment idempotency, usage tiers, proration bounds, and no-op period splits.
- Uses coverage-guided search. Constructed schedules pin month-end, leap-day, upgrade, coupon, refund, webhook, and usage edges. Sequences that reach a new ledger state enter a corpus and are mutated. `--strategy random` keeps the older generator for comparison.
- Shrinks a failing sequence by dropping events, simplifying amounts, and pulling timestamps back, then replays the shrunk sequence.
- Deduplicates findings by the shrunk event shape and groups them by root cause.
- Replays a finding against the same catalog with the intended rules and shows the first cash divergence.
- Stores each hosted search for the signed-in viewer, and can diff two saved runs.
- Writes JUnit and SARIF from the CLI.
- Compares two pricing ledgers on the same journeys and reports cash deltas plus invariants that fail on only one side.
- Estimates revenue exposure by replaying the failing invariant across seeded journeys and scaling the hit rate to a customer count, with a Wilson interval.
- Emits a Vitest regression that fails while the invariant is broken.

## Setup

```bash
npm install
npm test
npm run dev
```

The web app listens on port 43123.

```bash
npx tsx src/cli/index.ts systems
npx tsx src/cli/index.ts run --system northstar --seed 11 --budget 160
npx tsx src/cli/index.ts run --spec ./examples/specs/stacked-coupons.json --constraint stacked_coupons
npx tsx src/cli/index.ts run --adapter ./examples/adapter.mjs
npx tsx src/cli/index.ts run --adapter ./examples/subscription-engine-adapter.mjs --invariants ./examples/invariants/renewal-period.json --budget 36
npx tsx examples/http-billing-server.mjs
npx tsx src/cli/index.ts run --http http://127.0.0.1:8791 --budget 24
npx tsx src/cli/index.ts run --stdio "python3 examples/stdio-ledger.py" --budget 8
npx tsx src/cli/index.ts benchmark --system northstar
npx tsx src/cli/index.ts benchmark --held-out
npx tsx src/cli/index.ts replay-history --system taxharbor --file ./examples/history/anonymized-events.json
npx tsx src/cli/index.ts run --system northstar --junit report.xml --sarif report.sarif
npx tsx src/cli/index.ts compare --a clearwater --b northstar
```

`run` exits 0 when no invariant fails, 1 when it finds a failure, and 2 on bad input. That is the CI contract.

To test your own code, export `createSystem()` from a local module. The returned object must provide `catalog`, `reset()`, `apply(event)`, and `snapshot()`. The contract, the HTTP form, and the custom-invariant document are in [docs/adapter.md](docs/adapter.md). Adapters and `--http` run only in the CLI, on your machine.

The worked example wraps [subscription-engine](https://github.com/lifetose/subscription-engine) 0.1.1, an MIT library that runs locally with no database and no payment provider. The example server binds `127.0.0.1`. Search output from that library is whatever the invariants report on your machine.

## Sample data

Every built-in ledger is synthetic sample data.

| Id | Role |
| --- | --- |
| `clearwater` | Sample reference. A clean search is expected. |
| `northstar` | Sample SaaS ledger with a full-price mid-cycle upgrade and a sticky month-end anchor. |
| `stackcart` | Sample coupon ledger that stacks discounts independently and does not record partial refunds. |
| `meterline` | Sample usage ledger with an exclusive tier ceiling and usage that is not reset at renewal. |
| `hookledger` | Sample payment ledger that applies a repeated webhook again. |
| `globrate` | Sample multi-currency ledger with per-line FX rounding, a double leap-day renewal, and a reaffirmation that rebills the period. |
| `taxharbor` | Sample tax ledger that taxes the pre-discount price and ignores tax exemption. |
| `creditwell` | Sample credit and meter ledger that bills included units and does not burn prepaid credits. |
| `dunnhold` | Sample dunning ledger that retries a paid invoice and lets concurrent payments both collect the amount due. |

## Specification

Upload a JSON document with plans, coupons, usage tiers, `intended` rules, and `rules` for the implementation under test. The checker judges the implementation against the intended rules and the universal money invariants. Fields that name a URL, adapter, webhook, or command are rejected.

## Known limitations

- The engine tests the ledger model it is given. It does not call Stripe, and it does not prove a production integration correct.
- A clean run means no generated sequence failed. It is not a proof.
- Shrinking is a search. It usually shortens the sequence, but it does not guarantee the globally smallest one.
- Exposure figures come from generated journeys, not from a customer's live revenue.
- The hosted search is capped at 360 sequences. The CLI allows a larger budget.
- Month-end impact is an estimate of the shifted days, not a cash posting.
- Time zones use the host `Intl` database. The sample clock starts in January 2024 so leap day is reachable.
- The hosted app stores search results for the signed-in viewer. It keeps at most 30 runs. Preview hosts are stored separately from the published app.
- The HTTP adapter calls only the origin passed to `--http`. It is not available in the hosted app.
- Custom invariants are predicates over a snapshot. They cannot run code.
- The subscription-engine adapter judges that library through a journal this project writes. It does not cover coupons, usage tiers, or tax, because the library does not implement them.
- Guided search is faster than random search on the seeded sample bugs in `ledgerprobe benchmark`. That comparison is not a claim about every billing system.
- `benchmark --held-out` mutates the reference ledger without changing its catalog rules, so guided search cannot see a rule diff. The result is a measurement, not a proof that guided search wins on every bug.
- The FOSSBilling and Stripe adapters run only in the CLI, against a local install or a Stripe test key. The hosted app does not call them.
- Historical replay accepts event JSON, strips identifying fields, and runs the sample ledger. It does not import a production database.
- A published database is required for history to survive a restart. Local development uses PGlite.

## Ideas taken from other work

These are feature ideas only. No code was copied from these projects.

- Check invariants after every step, and shrink a long history to a short counterexample, then pin that sequence as a plain regression test. Inspired by Hypothesis stateful testing and by the property-based ledger tests in [MahyarNemati/ledger](https://github.com/MahyarNemati/ledger). See also [Hypothesis stateful testing](https://github.com/HypothesisWorks/hypothesis/blob/master/hypothesis/docs/stateful.rst).
- Replay the journal and require cached balances to match. Inspired by [MahyarNemati/ledger](https://github.com/MahyarNemati/ledger) and [themusashimaru/ledgerkit](https://github.com/themusashimaru/ledgerkit).
- Treat a repeated payment key as a single application. Inspired by the idempotency rules described in [ledgerkit](https://github.com/themusashimaru/ledgerkit) and [learnercys/ledger](https://github.com/learnercys/ledger).
- A no-op split of a billing period must not change the amount billed, because per-line rounding can leak cents. Inspired by [arielb57/centdrift](https://github.com/arielb57/centdrift).
- Proration credit must not exceed the old plan price, and a plan-change charge must not exceed the new plan price. Inspired by the property tests in [gameguild-gg/gameguild#1299](https://github.com/gameguild-gg/gameguild/pull/1299).
- Proration after a fully discounted period is easy to get wrong, because the credit can be based on list price or on the amount actually paid. Inspired by [stripe/stripe-dotnet#3103](https://github.com/stripe/stripe-dotnet/issues/3103) and the gift-credit report in [anthropics/claude-code#41499](https://github.com/anthropics/claude-code/issues/41499).
- Month-end anchors, leap days, webhook reordering, and partial refunds that must not exceed the charge. Inspired by [Stripe test clock limits](https://docs.stripe.com/billing/testing/test-clocks/api-advanced-usage) and the billing cases collected by [DeployOpen](https://deployopen.com/formal-verification/systems/business-logic/ledgers-and-billing/billing-system-testing-checklist).
- Automatic multi-journey search, rather than advancing one test clock by hand. The manual limits are documented in [Stripe test clocks](https://docs.stripe.com/billing/testing/test-clocks).

X search was not available on the connected account (`developer.billing.write` was missing). Public discussion was checked through web search instead. The useful requests that showed up were about unexpected plan-change charges, missing proration credit, and renewals that do not match the original billing date. Those cases are covered by the proration, discount, and month-end invariants.

## Libraries

Runtime and tooling dependencies are Next.js, React, TypeScript, Vitest, tsx, `pg`, `@electric-sql/pglite`, and `subscription-engine`. Their licenses are the ones published with those packages. LedgerProbe does not vendor their source. The subscription-engine adapter is original code written against that library's public API.
