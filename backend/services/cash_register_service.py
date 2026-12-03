from decimal import Decimal
from uuid import UUID

from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from models.financial import CashAdjustment, CashShift, Payment
from models.user import RoleEnum, User


async def open_shift(db: AsyncSession, user_id: UUID) -> CashShift:
    shift = (await db.execute(select(CashShift).where(
        CashShift.user_id == user_id, CashShift.status == "OPEN",
    ).with_for_update())).scalar_one_or_none()
    if shift is None:
        raise ValueError("Open a cash register shift before cash transactions.")
    return shift


async def resolve_cash_shift_id(db: AsyncSession, user_id: UUID) -> UUID:
    own = (await db.execute(select(CashShift.id).where(
        CashShift.user_id == user_id, CashShift.status == "OPEN",
    ).with_for_update())).scalar_one_or_none()
    if own is not None:
        return own
    role = (await db.execute(select(User.role).where(User.id == user_id))).scalar_one_or_none()
    if role == RoleEnum.CASHIER_ORDERS:
        shifts = (await db.execute(select(CashShift.id).join(
            User, User.id == CashShift.user_id,
        ).where(
            CashShift.status == "OPEN", User.role == RoleEnum.ADMIN,
            User.is_active.is_(True), User.is_deleted.is_(False),
        ).limit(2).with_for_update(of=CashShift))).scalars().all()
        if len(shifts) == 1:
            return shifts[0]
        if len(shifts) > 1:
            raise ValueError("توجد أكثر من وردية صندوق مفتوحة. راجع المدير قبل تسجيل مبلغ نقدي.")
    raise ValueError("Open a cash register shift before cash transactions.")


async def expected_cash(db: AsyncSession, shift: CashShift) -> Decimal:
    payment_total = (await db.execute(select(func.coalesce(func.sum(case(
        (Payment.kind.in_(("SALE", "COLLECTION")), Payment.amount),
        (Payment.kind == "REFUND", -Payment.amount),
        else_=0,
    )), 0)).where(Payment.shift_id == shift.id))).scalar_one()
    adjustment_total = (await db.execute(select(func.coalesce(func.sum(CashAdjustment.amount), 0)).where(
        CashAdjustment.shift_id == shift.id,
    ))).scalar_one()
    return Decimal(str(shift.opening_cash)) + Decimal(str(payment_total)) + Decimal(str(adjustment_total))
