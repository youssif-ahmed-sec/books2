from typing import List, Optional
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, status, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import String, cast, func, or_, select
from sqlalchemy.orm import aliased

from core.dependencies import require_admin, require_pos_orders_access, get_current_user
from core.idempotency import IdempotencyConflict
from database import get_db
from models.user import AuditLog, User, RoleEnum
from schemas.order import OrderCreate, OrderDraftCreate, OrderResponse, OrderStatusUpdate, QuotationResponse, OrderAssignmentUpdate, OrderPreparation, LeadCreate
from schemas.payment import OrderScanCollectCreate, OrderScanCollectResponse
from models.customer import Customer
from models.financial import Payment
from models.order import CustomerDebtAllocation, Order, OrderItem, OrderStatusEnum
from models.returns import SalesReturn, SalesReturnLine
from models.sale_cancellation import SaleCancellation
from models.sale_correction import SaleCorrection
from models.product import Product, ProductUnit
from services.order_service import OrderService

router = APIRouter(prefix="/orders", tags=["Orders"])


def _invoice_after_return(order: dict, returned_total: Decimal, net_total: Decimal) -> dict:
    cent = Decimal("0.01")
    original_subtotal = sum((Decimal(str(item["total_price"])) for item in order["items"]), Decimal("0"))
    original_discount = Decimal(str(order["discount_amount"]))
    discount_factor = (original_subtotal - min(original_discount, original_subtotal)) / original_subtotal if original_subtotal else Decimal("0")
    subtotal = Decimal("0")
    tax = Decimal("0")
    for item in order["items"]:
        quantity = Decimal(str(item["quantity_requested"])) - Decimal(str(item["returned_quantity"]))
        if quantity <= 0:
            continue
        subtotal += (quantity * Decimal(str(item["unit_price"]))).quantize(cent, rounding=ROUND_HALF_UP)
        sold_net = (Decimal(str(item["total_price"])) * discount_factor).quantize(cent, rounding=ROUND_HALF_UP)
        remaining_net = max(Decimal("0"), sold_net - Decimal(str(item["returned_amount"])))
        rate = Decimal(str(item["tax_rate"] or 0))
        tax += remaining_net * rate / (Decimal("100") + rate)

    # Shipping and the wallet fee stay on the sale. Returns reduce merchandise only.
    discount = subtotal - original_subtotal + original_discount + returned_total
    received = remaining = None
    if order["payment_method"] == "Deferred Payment":
        if order["deferred_remaining"] is not None:
            remaining = Decimal(str(order["deferred_remaining"]))
            received = max(Decimal("0"), net_total - remaining)
    elif Decimal(str(order["amount_received"])) >= Decimal(str(order["total_amount"])):
        received, remaining = net_total, Decimal("0")
    return {
        "subtotal": subtotal, "discount_amount": max(Decimal("0"), discount),
        "tax_amount": tax.quantize(cent, rounding=ROUND_HALF_UP),
        "amount_received": received, "remaining_amount": remaining,
    }


@router.get("/invoices")
async def list_invoices(
    search: str = Query("", max_length=80),
    date_from: date | None = None,
    date_to: date | None = None,
    status: str | None = Query(None),
    payment_method: str | None = Query(None),
    payment_status: str | None = Query(None, pattern="^(paid|due|untracked)$"),
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(require_admin),
):
    if date_from and date_to and date_from > date_to:
        raise HTTPException(status_code=422, detail="تاريخ البداية بعد تاريخ النهاية")
    invoice_statuses = (
        OrderStatusEnum.DELIVERED.value,
        OrderStatusEnum.CLOSED.value,
        OrderStatusEnum.RETURNED.value,
        OrderStatusEnum.EXCHANGE.value,
    )
    original_order = aliased(Order)
    original_due = (select(original_order.deferred_remaining)
                    .join(SalesReturn, SalesReturn.order_id == original_order.id)
                    .where(SalesReturn.exchange_order_id == Order.id)
                    .scalar_subquery())
    effective_due = func.coalesce(original_due, Order.deferred_remaining)
    cancellation_status = (select(SaleCancellation.status).where(
        SaleCancellation.order_id == Order.id, SaleCancellation.status.in_(("PENDING", "AWAITING_SETTLEMENT", "APPROVED")),
    ).limit(1).scalar_subquery())
    returned_total = (
        select(func.coalesce(func.sum(SalesReturnLine.amount), 0))
        .select_from(OrderItem)
        .join(SalesReturnLine, SalesReturnLine.order_item_id == OrderItem.id)
        .where(OrderItem.order_id == Order.id)
        .correlate(Order)
        .scalar_subquery()
    )
    query = (
        select(Order, Customer.name, effective_due, cancellation_status, returned_total)
        .outerjoin(Customer, Customer.id == Order.customer_id)
        .where(Order.status.in_(invoice_statuses))
    )
    term = search.strip()
    if term:
        escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped}%"
        query = query.where(or_(
            cast(Order.public_number, String).ilike(pattern, escape="\\"),
            cast(Order.id, String).ilike(pattern, escape="\\"),
            Customer.name.ilike(pattern, escape="\\"),
            Customer.phone.ilike(pattern, escape="\\"),
        ))
    cairo = ZoneInfo("Africa/Cairo")
    if date_from:
        query = query.where(Order.created_at >= datetime.combine(date_from, datetime.min.time(), tzinfo=cairo))
    if date_to:
        query = query.where(Order.created_at <= datetime.combine(date_to, datetime.max.time(), tzinfo=cairo))
    if status:
        if status == OrderStatusEnum.EXCHANGE.value:
            query = query.where(or_(
                Order.status == OrderStatusEnum.EXCHANGE.value,
                Order.notes.ilike("Exchange for order%"),
            ))
        elif status == OrderStatusEnum.DELIVERED.value:
            query = query.where(
                Order.status == OrderStatusEnum.DELIVERED.value,
                or_(Order.notes.is_(None), ~Order.notes.ilike("Exchange for order%")),
            )
        elif status in (OrderStatusEnum.RETURNED.value, OrderStatusEnum.CLOSED.value):
            query = query.where(Order.status == status)
    if payment_method:
        query = query.where(Order.payment_method == payment_method)
    is_credit = Order.payment_method == "Deferred Payment"
    if payment_status == "paid":
        query = query.where(or_(~is_credit, effective_due == 0))
    elif payment_status == "due":
        query = query.where(is_credit, effective_due > 0)
    elif payment_status == "untracked":
        query = query.where(is_credit, effective_due.is_(None))
    rows = (await db.execute(query.order_by(Order.created_at.desc(), Order.id.desc()).limit(limit).offset(offset))).all()
    result = []
    for order, customer_name, remaining, cancellation, returned_total in rows:
        eff_status = OrderStatusEnum.EXCHANGE.value if (
            order.status == OrderStatusEnum.EXCHANGE.value or
            (order.notes and order.notes.startswith("Exchange for order"))
        ) else order.status
        returned_dec = Decimal(str(returned_total or 0))
        net_dec = max(Decimal("0"), Decimal(str(order.total_amount)) - returned_dec)
        result.append({
            "id": str(order.id),
            "cancellation_status": cancellation,
            "public_number": order.public_number,
            "customer_id": str(order.customer_id) if order.customer_id else None,
            "customer_name": customer_name or "عميل نقدي",
            "status": eff_status,
            "total_amount": order.total_amount,
            "returned_total": float(returned_dec),
            "net_total": float(net_dec),
            "payment_method": order.payment_method,
            "cashier_collected": order.cashier_collected,
            "cashier_expected_amount": order.cashier_expected_amount,
            "deferred_remaining": remaining,
            "payment_status": "paid" if order.payment_method != "Deferred Payment" or remaining == 0
                else "untracked" if remaining is None else "due",
            "created_at": order.created_at,
        })
    return result


@router.post("/collect-scan", response_model=OrderScanCollectResponse, status_code=status.HTTP_201_CREATED)
async def collect_order_by_scan(
    payload: OrderScanCollectCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    raw_query = payload.query.strip()
    if not raw_query:
        raise HTTPException(status_code=422, detail="أدخل رقم الفاتورة أو امسح الباركود")
    statement = select(Order)
    if raw_query.isdigit():
        number = int(raw_query)
        if number > 9223372036854775807:
            raise HTTPException(status_code=422, detail="رقم الفاتورة غير صالح")
        statement = statement.where(Order.public_number == number)
    else:
        try:
            statement = statement.where(Order.id == UUID(raw_query))
        except ValueError:
            raise HTTPException(status_code=404, detail="لم يتم العثور على فاتورة بهذا الرقم")

    order = (await db.execute(statement.with_for_update())).scalar_one_or_none()
    if order is None:
        raise HTTPException(status_code=404, detail="لم يتم العثور على الفاتورة")
    if order.status not in (OrderStatusEnum.DELIVERED.value, OrderStatusEnum.CLOSED.value):
        raise HTTPException(status_code=400, detail="لا يمكن تأكيد التحصيل لهذه الفاتورة")
    if order.cashier_collected is None:
        raise HTTPException(status_code=400, detail="هذه الفاتورة لا تدخل في متابعة التحصيل الجديدة")

    already_collected = order.cashier_collected
    if not already_collected:
        order.cashier_collected = True
        order.cashier_collected_by_id = current_user.id
        order.cashier_collected_at = datetime.now(timezone.utc)
        db.add(AuditLog(user_id=current_user.id, action="CONFIRM_CASHIER_COLLECTION",
                        entity_type="Order", entity_id=str(order.id),
                        new_value={"order_public_number": order.public_number, "amount": str(order.cashier_expected_amount)}))
        await db.commit()
    customer = (await db.execute(select(Customer.name).where(Customer.id == order.customer_id))).scalar_one_or_none() if order.customer_id else None
    return OrderScanCollectResponse(
        order_id=order.id, public_number=order.public_number,
        customer_name=customer or "عميل نقدي", already_collected=already_collected,
        confirmed_amount=order.cashier_expected_amount,
    )


@router.get("/{order_id}/activity")
async def invoice_activity(
    order_id: UUID,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(require_admin),
):
    order = (await db.execute(select(Order).where(Order.id == order_id))).scalar_one_or_none()
    if order is None or order.status not in (
        OrderStatusEnum.DELIVERED.value,
        OrderStatusEnum.CLOSED.value,
        OrderStatusEnum.RETURNED.value,
        OrderStatusEnum.EXCHANGE.value,
    ):
        raise HTTPException(status_code=404, detail="الفاتورة غير موجودة")
    direct_payments = (await db.execute(select(Payment).where(Payment.order_id == order_id)
                                        .order_by(Payment.created_at, Payment.id))).scalars().all()
    allocations = (await db.execute(select(Payment, CustomerDebtAllocation.amount).join(
        CustomerDebtAllocation, CustomerDebtAllocation.payment_id == Payment.id,
    ).where(CustomerDebtAllocation.order_id == order_id).order_by(Payment.created_at, Payment.id))).all()
    returns = (await db.execute(select(SalesReturn).where(or_(
        SalesReturn.order_id == order_id, SalesReturn.exchange_order_id == order_id,
    )).order_by(SalesReturn.created_at, SalesReturn.id))).scalars().all()
    correction_ids = set((await db.execute(select(SaleCorrection.id).where(
        SaleCorrection.id.in_([record.id for record in returns]), SaleCorrection.status == "APPLIED",
    ))).scalars().all()) if returns else set()
    events = [{"id": str(payment.id), "kind": payment.kind.lower(), "at": payment.created_at,
               "amount": payment.amount, "method": payment.method, "related_invoice": None}
              for payment in direct_payments]
    events.extend({"id": str(payment.id), "kind": "collection", "at": payment.created_at,
                   "amount": amount, "method": payment.method, "related_invoice": None}
                  for payment, amount in allocations)
    events.extend({"id": str(record.id), "kind": ("correction" if record.order_id == order_id else "correction_invoice") if record.id in correction_ids else (("exchange" if record.kind == "EXCHANGE" else "return") if record.order_id == order_id else "exchange_invoice"),
                   "at": record.created_at, "amount": record.returned_value if record.order_id == order_id else record.replacement_value,
                   "method": record.payment_method,
                   "related_invoice": str(record.exchange_order_id) if record.order_id == order_id and record.exchange_order_id else None}
                  for record in returns)
    events.sort(key=lambda event: (event["at"], event["id"]))
    return {"remaining": order.deferred_remaining, "events": events}


@router.get("/preparation-alerts")
async def preparation_alerts(
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(require_pos_orders_access),
):
    now = datetime.now(timezone.utc)
    rows = (await db.execute(select(Order).where(
        Order.status == "Preparing", Order.preparing_started_at < now - timedelta(hours=2),
    ))).scalars().all()
    return [{"id": order.id, "assigned_to_id": order.assigned_to_id,
             "hours": round((now - order.preparing_started_at).total_seconds() / 3600, 1),
             "escalate_to_admin": order.preparing_started_at < now - timedelta(hours=4)} for order in rows]


@router.post("/leads", response_model=OrderResponse, status_code=status.HTTP_201_CREATED)
async def create_manual_lead(
    payload: LeadCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_pos_orders_access),
):
    try:
        return await OrderService.create_lead(db, payload, current_user.id)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))


@router.get("/assigned", response_model=List[OrderResponse])
async def assigned_orders(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if current_user.role not in (RoleEnum.ADMIN, RoleEnum.CASHIER_ORDERS):
        raise HTTPException(status_code=403, detail="Preparation access required")
    visible = await OrderService.get_orders(
        db, status="Preparing",
        assigned_to_id=current_user.id if current_user.role != RoleEnum.ADMIN else None,
    )
    product_ids = {item["product_id"] for order in visible for item in order["items"]}
    names = dict((await db.execute(select(Product.id, Product.name_ar).where(Product.id.in_(product_ids)))).all()) if product_ids else {}
    for order in visible:
        for item in order["items"]:
            item["product_name"] = names.get(item["product_id"])
    return visible


@router.get("/preparers")
async def list_preparers(
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(require_pos_orders_access),
):
    rows = (await db.execute(select(User).where(
        User.role == RoleEnum.CASHIER_ORDERS,
        User.is_active == True, User.is_deleted == False,
    ))).scalars().all()
    return [{"id": user.id, "full_name": user.full_name, "username": user.username, "email": user.email, "role": user.role.value} for user in rows]


@router.patch("/{order_id}/assign", response_model=OrderResponse)
async def assign_order(
    order_id: UUID,
    payload: OrderAssignmentUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_pos_orders_access),
):
    try:
        order = await OrderService.assign_preparer(db, order_id, payload.user_id, current_user.id)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))
    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")
    return order


@router.post("/{order_id}/prepare", response_model=OrderResponse)
async def finish_order_preparation(
    order_id: UUID,
    payload: OrderPreparation,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if current_user.role not in (RoleEnum.ADMIN, RoleEnum.CASHIER_ORDERS):
        raise HTTPException(status_code=403, detail="Preparation access required")
    try:
        order = await OrderService.complete_preparation(db, order_id, payload, current_user)
    except PermissionError as error:
        raise HTTPException(status_code=403, detail=str(error))
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))
    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")
    return order

# ─────────────────────────────────────────────────────────────────────────────
# POST /orders — POS Checkout (Instant Deduction)
# ─────────────────────────────────────────────────────────────────────────────

@router.get("/checkout-attempt/{request_id}")
async def get_checkout_attempt(
    request_id: UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_pos_orders_access),
):
    """Read the result of this cashier's checkout without creating another sale."""
    order = (await db.execute(select(Order).where(
        Order.request_id == request_id,
        Order.user_id == current_user.id,
    ))).scalar_one_or_none()
    if order is None:
        return {"found": False, "order": None}
    return {"found": True, "order": await OrderService.get_order(db, order.id)}

@router.post(
    "",
    response_model=OrderResponse,
    status_code=status.HTTP_201_CREATED,
    summary="🛒 Create a new POS order (Instant Deduction)",
)
async def create_order(
    order_in: OrderCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_pos_orders_access),
):
    try:
        return await OrderService.create_order(db, order_in, current_user.id)
    except IdempotencyConflict as e:
        raise HTTPException(status_code=409, detail=str(e))
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


# ─────────────────────────────────────────────────────────────────────────────
# POST /orders/draft — OMS Create Draft Order (Deferred Deduction)
# ─────────────────────────────────────────────────────────────────────────────

@router.post(
    "/draft",
    response_model=OrderResponse,
    status_code=status.HTTP_201_CREATED,
    summary="📝 Create Draft Order (OMS)",
)
async def create_draft_order(
    order_in: OrderDraftCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_pos_orders_access),
):
    try:
        return await OrderService.create_draft_order(db, order_in, current_user.id)
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


# ─────────────────────────────────────────────────────────────────────────────
# PATCH /orders/{id}/status — OMS Status Transitions
# ─────────────────────────────────────────────────────────────────────────────

@router.patch(
    "/{order_id}/status",
    response_model=OrderResponse,
    summary="🔄 Advance Order Status & Deduct Stock",
)
async def update_order_status(
    order_id: UUID,
    status_update: OrderStatusUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_pos_orders_access),
):
    try:
        order = await OrderService.update_order_status(db, order_id, status_update, current_user.id)
        if not order:
            raise HTTPException(status_code=404, detail="Order not found")
        return order
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


# ─────────────────────────────────────────────────────────────────────────────
# GET /orders — Cashiers see only orders requiring action.
# ─────────────────────────────────────────────────────────────────────────────

@router.get(
    "",
    response_model=List[OrderResponse],
    summary="📋 List visible orders",
)
async def get_orders(
    status: Optional[str] = Query(None),
    source: Optional[str] = Query(None),
    customer_id: Optional[UUID] = Query(None),
    group: Optional[str] = Query(None, pattern="^(inbox|returnable)$"),
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_pos_orders_access),
):
    actionable = (
        OrderStatusEnum.NEW_LEAD.value, OrderStatusEnum.DRAFT.value,
        OrderStatusEnum.WAITING_QUOTATION.value, OrderStatusEnum.QUOTATION_SENT.value,
        OrderStatusEnum.WAITING_APPROVAL.value, OrderStatusEnum.APPROVED.value,
        OrderStatusEnum.PREPARING.value, OrderStatusEnum.READY.value,
    )
    groups = {
        "inbox": (
            OrderStatusEnum.NEW_LEAD.value, OrderStatusEnum.DRAFT.value,
            OrderStatusEnum.WAITING_QUOTATION.value, OrderStatusEnum.QUOTATION_SENT.value,
            OrderStatusEnum.WAITING_APPROVAL.value,
        ),
        "returnable": (
            OrderStatusEnum.DELIVERED.value, OrderStatusEnum.CLOSED.value,
            OrderStatusEnum.RETURNED.value, OrderStatusEnum.EXCHANGE.value,
        ),
    }
    if group == "returnable" and current_user.role != RoleEnum.ADMIN:
        raise HTTPException(status_code=403, detail="Admin access required")
    allowed_statuses = groups[group] if group else (actionable if current_user.role == RoleEnum.CASHIER_ORDERS else None)
    return await OrderService.get_orders(db, status, source, customer_id, allowed_statuses, limit=limit, offset=offset)

# ─────────────────────────────────────────────────────────────────────────────
# GET /orders/{order_id}/quotation — Generate Quotation Data
# ─────────────────────────────────────────────────────────────────────────────

@router.get(
    "/{order_id}/quotation",
    response_model=QuotationResponse,
    summary="📄 Get Quotation Data",
)
async def get_order_quotation(
    order_id: UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_pos_orders_access),
):
    order = await OrderService.get_order(db, order_id)
    if not order:
        raise HTTPException(status_code=404, detail="Order not found")
    if (current_user.role != RoleEnum.ADMIN and order["status"] in (
        OrderStatusEnum.DELIVERED.value, OrderStatusEnum.CLOSED.value,
        OrderStatusEnum.RETURNED.value, OrderStatusEnum.EXCHANGE.value,
    ) and order["user_id"] != current_user.id and order.get("cashier_collected_by_id") != current_user.id):
        raise HTTPException(status_code=404, detail="Order not found")
    if order["customer_id"]:
        customer = (await db.execute(select(Customer.name, Customer.phone, Customer.address).where(
            Customer.id == order["customer_id"],
        ))).one_or_none()
        if customer:
            order["customer_name"], order["customer_phone"], customer_address = customer
            order["customer_address"] = order["customer_address"] if order.get("customer_address") is not None else customer_address
    if order["user_id"]:
        employee = (await db.execute(select(User.full_name, User.username, User.email).where(User.id == order["user_id"]))).one_or_none()
        order["employee_name"] = next((name for name in employee if name), "") if employee else ""
    order["amount_received"] = (await db.execute(select(func.coalesce(func.sum(Payment.amount), 0)).where(
        Payment.order_id == order_id, Payment.kind == "SALE",
    ))).scalar_one()
    order["received_method"] = (await db.execute(select(Payment.method).where(
        Payment.order_id == order_id, Payment.kind == "SALE",
    ).order_by(Payment.created_at.asc()).limit(1))).scalar_one_or_none()
    correction = (await db.execute(select(SaleCorrection).where(
        SaleCorrection.corrected_order_id == order_id, SaleCorrection.status == "APPLIED",
    ).limit(1))).scalar_one_or_none()
    if correction:
        # The unchanged portion of the payment remains on the original invoice;
        # correction payment entries only record the settlement difference.
        order["amount_received"] = Decimal(str(correction.proposed_quote["collected"]))
        order["received_method"] = (correction.proposal.get("received_method") if order["payment_method"] == "Deferred Payment"
                                    else order["payment_method"])
    if order["status"] == OrderStatusEnum.RETURNED.value:
        replacement = select(Order.id).join(SaleCorrection, SaleCorrection.corrected_order_id == Order.id).where(
            SaleCorrection.order_id == order_id, SaleCorrection.status == "APPLIED",
        )
        if current_user.role != RoleEnum.ADMIN:
            replacement = replacement.where(or_(
                Order.user_id == current_user.id, Order.cashier_collected_by_id == current_user.id,
            ))
        order["corrected_invoice_id"] = (await db.execute(replacement.limit(1))).scalar_one_or_none()
    product_ids = {item["product_id"] for item in order["items"]}
    names = dict((await db.execute(select(Product.id, Product.name_ar).where(Product.id.in_(product_ids)))).all()) if product_ids else {}
    unit_ids = {item["unit_id"] for item in order["items"]}
    units = dict((await db.execute(select(ProductUnit.id, ProductUnit.unit_name).where(ProductUnit.id.in_(unit_ids)))).all()) if unit_ids else {}
    item_ids = [item["id"] for item in order["items"]]
    returned_map = {
        row[0]: (Decimal(str(row[1])), Decimal(str(row[2])))
        for row in (await db.execute(select(
            SalesReturnLine.order_item_id,
            func.coalesce(func.sum(SalesReturnLine.quantity), 0),
            func.coalesce(func.sum(SalesReturnLine.amount), 0),
        ).where(SalesReturnLine.order_item_id.in_(item_ids)).group_by(SalesReturnLine.order_item_id))).all()
    } if item_ids else {}
    for item in order["items"]:
        item["product_name"] = names.get(item["product_id"], "منتج غير متاح")
        item["unit_name"] = units.get(item["unit_id"], "")
        returned_qty, returned_amt = returned_map.get(item["id"], (Decimal("0"), Decimal("0")))
        item["returned_quantity"] = float(returned_qty)
        item["returned_amount"] = float(returned_amt)
    returned_total = sum((returned_amt for _, returned_amt in returned_map.values()), Decimal("0"))
    order["returned_total"] = float(returned_total)
    net_total = max(Decimal("0"), Decimal(str(order["total_amount"])) - returned_total)
    order["net_total"] = float(net_total)
    if any(item["returned_quantity"] > 0 for item in order["items"]):
        order["after_return"] = _invoice_after_return(order, returned_total, net_total)
    return order
