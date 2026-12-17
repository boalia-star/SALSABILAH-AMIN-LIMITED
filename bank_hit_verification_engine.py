"""Bank fund-hit & clearance reconciliation engine.

Reads transaction records from a JSON or CSV export, validates statuses and
duplicates using exact Decimal arithmetic, and outputs a JSON clearance report.

Environment variables (optional overrides for CLI flags):
    DEALER_CODE              Dealer identifier
    BENEFICIARY_NAME         Entity / beneficiary name
    BANK_NAME                Bank name
    BANK_ACCOUNT_NUMBER      Account number (masked in output by default)
    EXPECTED_TOTAL_FUND_BDT  Expected total cleared amount in BDT

Usage:
    python3 bank_hit_verification.py --input transactions.json
    python3 bank_hit_verification.py --input statement.csv --expected 1920000.00 --output report.json
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import sys
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

REQUIRED_FIELDS = ("date", "tx_id", "sap_lid", "amount", "hit_status")
CLEARED_STATUS = "CREDITED_TO_BANK"
TWO_PLACES = Decimal("0.01")


def parse_amount(raw: Any, row_index: int) -> Decimal:
    """Parse a currency amount strictly as a positive two-decimal Decimal."""
    try:
        cleaned = str(raw).replace(",", "").strip()
        value = Decimal(cleaned).quantize(TWO_PLACES)
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"Row {row_index}: invalid amount {raw!r}") from exc

    if value <= Decimal("0.00"):
        raise ValueError(f"Row {row_index}: amount must be positive, got {value}")
    return value


def mask_account(account_number: str) -> str:
    """Return a masked account number showing only the last 4 characters."""
    cleaned = account_number.strip()
    if len(cleaned) <= 4:
        return "*" * len(cleaned)
    return f"{'*' * (len(cleaned) - 4)}{cleaned[-4:]}"


def load_transactions(input_path: Path) -> list[dict[str, Any]]:
    """Load transaction records from a JSON array file or CSV file."""
    if not input_path.exists():
        raise FileNotFoundError(f"Input file not found: {input_path}")

    suffix = input_path.suffix.lower()
    if suffix == ".json":
        data = json.loads(input_path.read_text(encoding="utf-8"))
        if not isinstance(data, list):
            raise ValueError("JSON input must be a list of transaction objects.")
        return data

    if suffix == ".csv":
        with input_path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            return [dict(row) for row in reader]

    raise ValueError(f"Unsupported input format {suffix!r}. Use .json or .csv.")


class BankHitVerificationEngine:
    """Reconciles bank credit records against an expected settlement total."""

    def __init__(
        self,
        dealer_code: str,
        beneficiary: str,
        bank_name: str,
        account_number: str,
        expected_total_fund: Decimal,
        cleared_status: str = CLEARED_STATUS,
    ) -> None:
        if expected_total_fund < Decimal("0.00"):
            raise ValueError("expected_total_fund must be non-negative.")

        self.dealer_code = dealer_code.strip()
        self.beneficiary = beneficiary.strip()
        self.bank_name = bank_name.strip()
        self.account_number = account_number.strip()
        self.expected_total_fund = expected_total_fund.quantize(TWO_PLACES)
        self.cleared_status = cleared_status.strip().upper()

    def verify_transactions(
        self,
        transactions: list[dict[str, Any]],
        *,
        show_full_account: bool = False,
    ) -> dict[str, Any]:
        """Validate, deduplicate, and sum cleared transactions."""
        seen_tx_ids: set[str] = set()
        seen_sap_lids: set[str] = set()

        cleared_records: list[dict[str, Any]] = []
        non_cleared_records: list[dict[str, Any]] = []
        duplicate_records: list[dict[str, Any]] = []
        validation_errors: list[str] = []

        total_hit_amount = Decimal("0.00")

        for idx, raw_tx in enumerate(transactions, start=1):
            if not isinstance(raw_tx, dict):
                validation_errors.append(f"Row {idx}: record must be an object/dict")
                continue

            missing = [f for f in REQUIRED_FIELDS if not str(raw_tx.get(f, "")).strip()]
            if missing:
                validation_errors.append(f"Row {idx}: missing required field(s): {', '.join(missing)}")
                continue

            tx_id = str(raw_tx["tx_id"]).strip()
            sap_lid = str(raw_tx["sap_lid"]).strip()
            status = str(raw_tx["hit_status"]).strip().upper()
            date_str = str(raw_tx["date"]).strip()

            try:
                amount = parse_amount(raw_tx["amount"], idx)
            except ValueError as exc:
                validation_errors.append(str(exc))
                continue

            if tx_id in seen_tx_ids or sap_lid in seen_sap_lids:
                duplicate_records.append(
                    {
                        "row": idx,
                        "date": date_str,
                        "tx_id": tx_id,
                        "sap_lid": sap_lid,
                        "amount_bdt": str(amount),
                        "reason": "duplicate tx_id or sap_lid",
                    }
                )
                continue

            seen_tx_ids.add(tx_id)
            seen_sap_lids.add(sap_lid)

            normalized = {
                "date": date_str,
                "tx_id": tx_id,
                "sap_lid": sap_lid,
                "amount_bdt": str(amount),
                "hit_status": status,
            }

            if status == self.cleared_status:
                cleared_records.append(normalized)
                total_hit_amount += amount
            else:
                non_cleared_records.append(normalized)

        total_hit_amount = total_hit_amount.quantize(TWO_PLACES)
        variance = (total_hit_amount - self.expected_total_fund).quantize(TWO_PLACES)

        if validation_errors or duplicate_records:
            reconciliation_status = "REVIEW_REQUIRED"
        elif variance == Decimal("0.00"):
            reconciliation_status = "SUCCESS - FUNDS HIT COMPANY ACCOUNT"
        elif variance < Decimal("0.00"):
            reconciliation_status = "PENDING_CLEARANCE - SHORTFALL"
        else:
            reconciliation_status = "REVIEW_REQUIRED - OVERPAYMENT"

        account_display = (
            self.account_number if show_full_account else mask_account(self.account_number)
        )

        return {
            "dealer_code": self.dealer_code,
            "entity": self.beneficiary,
            "bank": self.bank_name,
            "account": account_display,
            "total_input_records": len(transactions),
            "total_cleared_records": len(cleared_records),
            "total_non_cleared_records": len(non_cleared_records),
            "total_duplicate_records": len(duplicate_records),
            "total_validation_errors": len(validation_errors),
            "total_fund_hit_bdt": f"{total_hit_amount:.2f}",
            "expected_fund_bdt": f"{self.expected_total_fund:.2f}",
            "variance_bdt": f"{variance:.2f}",
            "bank_hit_confirmation": reconciliation_status,
            "non_cleared_records": non_cleared_records,
            "duplicate_records": duplicate_records,
            "validation_errors": validation_errors,
            "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        }


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Reconcile bank credit transactions against an expected BDT total."
    )
    parser.add_argument(
        "--input",
        "-i",
        required=True,
        type=Path,
        help="Path to transactions .json or .csv file.",
    )
    parser.add_argument(
        "--output",
        "-o",
        type=Path,
        default=None,
        help="Optional path to save the JSON clearance report.",
    )
    parser.add_argument(
        "--dealer-code",
        default=os.getenv("DEALER_CODE", "DEAL002905"),
        help="Dealer code (or set DEALER_CODE env var).",
    )
    parser.add_argument(
        "--entity",
        default=os.getenv(
            "BENEFICIARY_NAME",
            "SR Electronics Park / Salsabilah Amin Limited",
        ),
        help="Beneficiary name (or set BENEFICIARY_NAME env var).",
    )
    parser.add_argument(
        "--bank",
        default=os.getenv("BANK_NAME", "Dutch-Bangla Bank PLC"),
        help="Bank name (or set BANK_NAME env var).",
    )
    parser.add_argument(
        "--account",
        default=os.getenv("BANK_ACCOUNT_NUMBER", ""),
        help="Bank account number (or set BANK_ACCOUNT_NUMBER env var).",
    )
    parser.add_argument(
        "--expected",
        default=os.getenv("EXPECTED_TOTAL_FUND_BDT", "1920000.00"),
        help="Expected total cleared fund in BDT (or set EXPECTED_TOTAL_FUND_BDT env var).",
    )
    parser.add_argument(
        "--cleared-status",
        default=os.getenv("CLEARED_STATUS", CLEARED_STATUS),
        help="Status value treated as cleared (default: CREDITED_TO_BANK, e.g. RECONCILED).",
    )
    parser.add_argument(
        "--show-full-account",
        action="store_true",
        help="Print the unmasked account number in the report output.",
    )
    return parser


def main() -> int:
    parser = build_arg_parser()
    args = parser.parse_args()

    try:
        expected_fund = Decimal(str(args.expected).replace(",", "").strip()).quantize(TWO_PLACES)
        transactions = load_transactions(args.input)
        engine = BankHitVerificationEngine(
            dealer_code=args.dealer_code,
            beneficiary=args.entity,
            bank_name=args.bank,
            account_number=args.account,
            expected_total_fund=expected_fund,
            cleared_status=args.cleared_status,
        )
        report = engine.verify_transactions(
            transactions,
            show_full_account=args.show_full_account,
        )
    except (FileNotFoundError, ValueError, InvalidOperation, json.JSONDecodeError) as exc:
        print(json.dumps({"status": "error", "message": str(exc)}, indent=2), file=sys.stderr)
        return 1

    output_text = json.dumps(report, indent=4)
    print(output_text)

    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(output_text + "\n", encoding="utf-8")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
