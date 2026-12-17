"""Enterprise ledger reconciliation & logistics dispatch engine.

Features:
- Exact Decimal currency arithmetic (no binary float rounding drift)
- Voucher deduplication to prevent double-crediting deposits
- Unique invoice references using date, quantity, and UUID suffix
- Dynamic Due / Settled / Surplus/Advance balance & SAP lock states
- Explicit Enum-based lock control (no string-substring checks)
- Atomic JSON state persistence across runs
"""

from __future__ import annotations

import argparse
import json
import os
import uuid
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from enum import Enum
from pathlib import Path
from typing import Any

TWO_PLACES = Decimal("0.01")


def to_decimal(value: Decimal | int | float | str, field_name: str = "amount") -> Decimal:
    """Convert a numeric value to a two-decimal Decimal safely."""
    try:
        cleaned = str(value).replace(",", "").strip()
        return Decimal(cleaned).quantize(TWO_PLACES)
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"Invalid {field_name}: {value!r}") from exc


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class SapLockState(str, Enum):
    LOCKED = "LOCKED"
    CLEARED_UNLOCKED = "CLEARED & UNLOCKED"
    SURPLUS_UNLOCKED = "CLEARED & UNLOCKED (SURPLUS ACTIVE)"


class EnterpriseSyncEngine:
    """Manages dealer ledger reconciliation, SAP lock controls, and dispatches."""

    def __init__(
        self,
        dealer_id: str,
        company_name: str,
        previous_outstanding: Decimal | int | float | str = Decimal("0.00"),
        state_file: Path | str | None = None,
    ) -> None:
        if not dealer_id.strip():
            raise ValueError("dealer_id must be a non-empty string.")
        if not company_name.strip():
            raise ValueError("company_name must be a non-empty string.")

        opening = to_decimal(previous_outstanding, "previous_outstanding")
        if opening < Decimal("0.00"):
            raise ValueError("previous_outstanding must be non-negative.")

        self.dealer_id = dealer_id.strip()
        self.company_name = company_name.strip()
        self.previous_outstanding = opening
        self.credit_deposits = Decimal("0.00")
        self.deposit_log: list[dict[str, Any]] = []
        self.dispatch_log: list[dict[str, Any]] = []
        self.state_file = Path(state_file) if state_file else None
        self._update_financial_state()

    @property
    def net_balance(self) -> Decimal:
        """Positive = Due, Zero = Settled, Negative = Surplus/Advance."""
        return (self.previous_outstanding - self.credit_deposits).quantize(TWO_PLACES)

    @property
    def is_unlocked(self) -> bool:
        return self.sap_lock_state in (
            SapLockState.CLEARED_UNLOCKED,
            SapLockState.SURPLUS_UNLOCKED,
        )

    def _update_financial_state(self) -> None:
        balance = self.net_balance
        if balance > Decimal("0.00"):
            self.sap_lock_state = SapLockState.LOCKED
        elif balance == Decimal("0.00"):
            self.sap_lock_state = SapLockState.CLEARED_UNLOCKED
        else:
            self.sap_lock_state = SapLockState.SURPLUS_UNLOCKED

    def format_balance_label(self) -> str:
        balance = self.net_balance
        if balance > Decimal("0.00"):
            return f"BDT {balance:,.2f} (Due)"
        if balance == Decimal("0.00"):
            return "BDT 0.00 (Settled)"
        return f"BDT {abs(balance):,.2f} (Surplus/Advance)"

    def verify_and_reconcile_bank_deposit(
        self,
        deposit_amount: Decimal | int | float | str,
        source_bank: str,
        voucher_ref: str,
    ) -> dict[str, Any]:
        """Audit and reconcile an incoming bank credit against ledger liabilities."""
        amount = to_decimal(deposit_amount, "deposit_amount")
        if amount <= Decimal("0.00"):
            raise ValueError(f"deposit_amount must be positive, got {amount}")

        bank = source_bank.strip()
        voucher = voucher_ref.strip()
        if not bank:
            raise ValueError("source_bank must be a non-empty string.")
        if not voucher:
            raise ValueError("voucher_ref must be a non-empty string.")

        existing_vouchers = {entry["voucher_ref"].upper() for entry in self.deposit_log}
        if voucher.upper() in existing_vouchers:
            raise ValueError(f"Duplicate voucher_ref rejected: {voucher}")

        self.credit_deposits = (self.credit_deposits + amount).quantize(TWO_PLACES)
        self._update_financial_state()

        record = {
            "timestamp_utc": utc_now_iso(),
            "source_bank": bank,
            "voucher_ref": voucher,
            "credit_applied_bdt": f"{amount:.2f}",
            "adjusted_ledger_balance_bdt": f"{self.net_balance:.2f}",
            "balance_summary": self.format_balance_label(),
            "sap_status": self.sap_lock_state.value,
        }
        self.deposit_log.append(record)

        if self.state_file:
            self.save_state()

        return record

    def execute_logistics_dispatch(
        self,
        item_name: str,
        quantity: int,
        origin: str,
        destination: str,
    ) -> dict[str, Any]:
        """Authorize and queue a physical dispatch once SAP lock is cleared."""
        if not self.is_unlocked:
            raise PermissionError(
                f"Dispatch rejected: SAP status is {self.sap_lock_state.value} "
                f"with balance {self.format_balance_label()}."
            )

        if not item_name.strip():
            raise ValueError("item_name must be a non-empty string.")
        if not isinstance(quantity, int) or isinstance(quantity, bool) or quantity <= 0:
            raise ValueError(f"quantity must be a positive integer, got {quantity!r}")
        if not origin.strip() or not destination.strip():
            raise ValueError("origin and destination must be non-empty strings.")

        date_part = datetime.now(timezone.utc).strftime("%Y%m%d")
        unique_suffix = uuid.uuid4().hex[:6].upper()
        invoice_ref = f"INV/{date_part}-{quantity}-{unique_suffix}"

        dispatch_record = {
            "invoice_ref": invoice_ref,
            "item_name": item_name.strip(),
            "quantity": quantity,
            "origin": origin.strip(),
            "destination": destination.strip(),
            "gate_pass_status": "ISSUED & VERIFIED",
            "logistics_status": "EN_ROUTE TO SHOWROOM",
            "timestamp_utc": utc_now_iso(),
        }
        self.dispatch_log.append(dispatch_record)

        if self.state_file:
            self.save_state()

        return dispatch_record

    def generate_status_report(self) -> dict[str, Any]:
        """Compile current enterprise financial and dispatch status."""
        return {
            "entity": self.company_name,
            "dealer_code": self.dealer_id,
            "previous_outstanding_bdt": f"{self.previous_outstanding:.2f}",
            "total_credit_deposits_bdt": f"{self.credit_deposits:.2f}",
            "net_balance_bdt": f"{self.net_balance:.2f}",
            "net_financial_position": self.format_balance_label(),
            "sap_lock_compliance": self.sap_lock_state.value,
            "is_unlocked": self.is_unlocked,
            "total_deposits_recorded": len(self.deposit_log),
            "total_dispatches_queued": len(self.dispatch_log),
            "timestamp_utc": utc_now_iso(),
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "dealer_id": self.dealer_id,
            "company_name": self.company_name,
            "previous_outstanding_bdt": f"{self.previous_outstanding:.2f}",
            "credit_deposits_bdt": f"{self.credit_deposits:.2f}",
            "sap_lock_state": self.sap_lock_state.value,
            "deposit_log": self.deposit_log,
            "dispatch_log": self.dispatch_log,
            "updated_at_utc": utc_now_iso(),
        }

    def save_state(self, path: Path | str | None = None) -> Path:
        target = Path(path) if path else self.state_file
        if not target:
            raise ValueError("No state_file path configured.")

        target.parent.mkdir(parents=True, exist_ok=True)
        temp_path = target.with_suffix(f"{target.suffix}.{uuid.uuid4().hex[:6]}.tmp")
        temp_path.write_text(json.dumps(self.to_dict(), indent=2) + "\n", encoding="utf-8")
        os.replace(temp_path, target)
        return target

    @classmethod
    def load_state(cls, path: Path | str) -> EnterpriseSyncEngine:
        source = Path(path)
        if not source.exists():
            raise FileNotFoundError(f"State file not found: {source}")

        data = json.loads(source.read_text(encoding="utf-8"))
        engine = cls(
            dealer_id=data["dealer_id"],
            company_name=data["company_name"],
            previous_outstanding=data["previous_outstanding_bdt"],
            state_file=source,
        )
        engine.deposit_log = list(data.get("deposit_log", []))
        engine.dispatch_log = list(data.get("dispatch_log", []))
        engine.credit_deposits = to_decimal(
            data.get("credit_deposits_bdt", "0.00"), "credit_deposits_bdt"
        )
        engine._update_financial_state()
        return engine


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run the EnterpriseSyncEngine ledger & dispatch pipeline."
    )
    parser.add_argument(
        "--state-file",
        type=Path,
        default=Path("data/enterprise_sync_state.json"),
        help="Path to the JSON persistence file.",
    )
    parser.add_argument(
        "--dealer-id",
        default=os.getenv("DEALER_CODE", "DEAL002905"),
        help="Dealer code (or set DEALER_CODE env var).",
    )
    parser.add_argument(
        "--company-name",
        default=os.getenv("BENEFICIARY_NAME", "S.R. Electronics Park / Salsabilah Amin Limited"),
        help="Company/entity name (or set BENEFICIARY_NAME env var).",
    )
    parser.add_argument(
        "--opening-balance",
        default=os.getenv("PREVIOUS_OUTSTANDING_BDT", "2583248.00"),
        help="Opening outstanding balance in BDT (used only when creating new state).",
    )
    parser.add_argument(
        "--demo",
        action="store_true",
        help="Run a sample deposit + dispatch cycle and print the JSON status report.",
    )
    return parser


def main() -> int:
    args = build_parser().parse_args()

    if args.state_file.exists():
        engine = EnterpriseSyncEngine.load_state(args.state_file)
    else:
        engine = EnterpriseSyncEngine(
            dealer_id=args.dealer_id,
            company_name=args.company_name,
            previous_outstanding=args.opening_balance,
            state_file=args.state_file,
        )
        engine.save_state()

    if args.demo:
        reconciliation = engine.verify_and_reconcile_bank_deposit(
            deposit_amount="2900000.00",
            source_bank="Dutch-Bangla Bank (DBBL)",
            voucher_ref="MINISTER-GROUP-DEPOSIT-2026",
        )
        dispatch = engine.execute_logistics_dispatch(
            item_name="Minister Refrigerator (Assorted Models)",
            quantity=450,
            origin="Trishal Central Warehouse",
            destination="S.R. Electronics Park Showroom, Chuadanga",
        )
        output = {
            "reconciliation": reconciliation,
            "dispatch": dispatch,
            "status_report": engine.generate_status_report(),
        }
    else:
        output = engine.generate_status_report()

    print(json.dumps(output, indent=4))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
