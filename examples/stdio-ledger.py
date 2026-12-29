#!/usr/bin/env python3
"""Minimal Python billing process for the LedgerProbe JSON Lines protocol.

Reads one JSON object per line and writes one JSON object per line.
This sample ledger charges a flat plan and records cash. It is not a production biller.

  npx tsx src/cli/index.ts run --stdio "python3 examples/stdio-ledger.py" --budget 8
"""
import json
import sys

CATALOG = {
    "id": "stdio-python",
    "name": "Python stdio sample",
    "summary": "Language-neutral sample ledger served by a Python process.",
    "sample": True,
    "settlementCurrency": "USD",
    "fxToCustomer": "1",
    "plans": [{"id": "starter", "name": "Starter", "priceMinor": 2000, "interval": "month"}],
    "coupons": [],
    "usageTiers": [],
    "taxRateBps": 0,
    "includedUnits": 0,
    "creditPackMinor": 0,
    "creditGrantMinor": 0,
    "dunningGraceDays": 3,
    "rules": {
        "proration": "daily",
        "couponStacking": "sequential",
        "capDiscountAtSubtotal": True,
        "trackRefunds": True,
        "idempotency": "strict",
        "tierBound": "inclusive",
        "resetUsageEachPeriod": True,
        "monthEndAnchor": "restore",
        "leapDay": "feb28",
        "fxRounding": "convert_total",
        "periodClock": "customer",
        "reaffirmRebills": False,
        "prorationCreditBasis": "amount_paid",
        "billAfterCancel": False,
        "taxBasis": "net",
        "taxExemptHonored": True,
        "meterIncluded": "subtract",
        "creditBurn": "before_cash",
        "dunningRetry": "settle_once",
        "concurrentPay": "serialize",
    },
}
CATALOG["intended"] = CATALOG["rules"]


def empty():
    return {
        "now": 0,
        "customer": None,
        "subscription": None,
        "invoices": [],
        "payments": [],
        "journal": [],
        "balances": {"cash": 0, "receivable": 0, "revenue": 0, "customer_credit": 0, "refunds": 0},
        "cash": 0,
        "seq": 0,
    }


STATE = empty()


def post(memo, debit, credit, amount):
    if amount <= 0:
        return
    STATE["seq"] += 1
    STATE["journal"].append({
        "id": f"j_{STATE['seq']}",
        "at": STATE["now"],
        "memo": memo,
        "debit": debit,
        "credit": credit,
        "amountMinor": amount,
        "currency": "USD",
    })
    STATE["balances"][debit] = STATE["balances"].get(debit, 0) + amount
    STATE["balances"][credit] = STATE["balances"].get(credit, 0) - amount


def apply(event):
    kind = event.get("type")
    at = int(event.get("at") or 0)
    if at >= STATE["now"]:
        STATE["now"] = at
    if kind == "signup" and STATE["customer"] is None:
        STATE["customer"] = {
            "id": "cus_py",
            "timezone": event.get("timezone") or "UTC",
            "currency": "USD",
            "creditMinor": 0,
            "prepaidMinor": 0,
            "taxExempt": False,
            "taxRegion": "US",
        }
    elif kind == "subscribe" and STATE["customer"] and STATE["subscription"] is None:
        STATE["seq"] += 1
        invoice = {
            "id": f"in_{STATE['seq']}",
            "kind": "subscription",
            "status": "open",
            "currency": "USD",
            "periodStart": STATE["now"],
            "periodEnd": STATE["now"] + 30 * 86400000,
            "lines": [{"description": "starter", "amountMinor": 2000, "kind": "plan"}],
            "subtotalMinor": 2000,
            "discountMinor": 0,
            "taxMinor": 0,
            "taxRateBps": 0,
            "totalMinor": 2000,
            "amountPaidMinor": 0,
            "amountRefundedMinor": 0,
            "prepaidAppliedMinor": 0,
            "coupons": [],
            "usageUnits": 0,
            "billableUnits": 0,
            "pastDue": False,
            "createdAt": STATE["now"],
        }
        STATE["invoices"].append(invoice)
        STATE["subscription"] = {
            "planId": "starter",
            "status": "active",
            "periodStart": invoice["periodStart"],
            "periodEnd": invoice["periodEnd"],
            "anchorDay": 15,
            "originalAnchorDay": 15,
            "coupons": [],
            "startedAt": STATE["now"],
            "interval": "month",
            "listPriceMinor": 2000,
            "amountPaidForPeriodMinor": 0,
            "graceUntil": 0,
            "dunningAttempts": 0,
        }
        post("invoice", "receivable", "revenue", 2000)
    elif kind in ("pay", "webhook_payment"):
        open_invoice = next((item for item in STATE["invoices"] if item["status"] == "open"), None)
        if not open_invoice:
            return
        due = open_invoice["totalMinor"] - open_invoice["amountPaidMinor"]
        if due <= 0:
            return
        open_invoice["amountPaidMinor"] += due
        open_invoice["status"] = "paid"
        STATE["cash"] += due
        STATE["payments"].append({
            "id": f"pay_{len(STATE['payments']) + 1}",
            "invoiceId": open_invoice["id"],
            "amountMinor": due,
            "idempotencyKey": event.get("idempotencyKey") or f"pay_{STATE['now']}",
            "at": STATE["now"],
            "source": "webhook" if kind == "webhook_payment" else "pay",
        })
        post("payment", "cash", "receivable", due)


def snapshot():
    return {
        "now": STATE["now"],
        "catalogId": CATALOG["id"],
        "customer": STATE["customer"],
        "subscription": STATE["subscription"],
        "invoices": STATE["invoices"],
        "payments": STATE["payments"],
        "journal": STATE["journal"],
        "balances": STATE["balances"],
        "usageUnits": 0,
        "cashCollectedMinor": STATE["cash"],
        "cashRefundedMinor": 0,
        "lastPlanChange": None,
        "reaffirmChargesMinor": 0,
        "renewalCountThisBoundary": 1,
        "prepaidPurchasedMinor": 0,
        "prepaidBurnedMinor": 0,
        "taxPostedMinor": 0,
        "notes": ["Python stdio sample"],
    }


def main():
    global STATE
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        message = json.loads(line)
        try:
            op = message.get("op")
            result = None
            if op == "catalog":
                result = CATALOG
            elif op == "reset":
                STATE = empty()
            elif op == "apply":
                apply(message.get("event") or {})
            elif op == "snapshot":
                result = snapshot()
            else:
                raise ValueError("unknown op")
            sys.stdout.write(json.dumps({"id": message.get("id"), "ok": True, "result": result}) + "\n")
            sys.stdout.flush()
        except Exception as error:
            sys.stdout.write(json.dumps({"id": message.get("id"), "ok": False, "error": str(error)}) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
