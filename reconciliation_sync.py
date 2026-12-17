from decimal import Decimal
from bank_hit_verification import BankHitVerificationEngine

engine = BankHitVerificationEngine(
    dealer_code="DEAL002905",
    beneficiary="SR Electronics Park / Salsabilah Amin Limited",
    bank_name="Dutch-Bangla Bank PLC",
    account_number="****4560",  # load real value from BANK_ACCOUNT_NUMBER env var
    expected_total_fund=Decimal("1920000.00"),
    cleared_status="RECONCILED",
)
