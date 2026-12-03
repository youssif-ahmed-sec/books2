"""Role-specific physical count behavior without touching a database."""

import unittest
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException

from models.inventory import InventoryBalance, InventoryCount
from models.user import RoleEnum, User
from schemas.inventory import CountSessionLine
from services import count_service


class FakeResult:
    def scalar_one(self):
        return Decimal("5")


class FakeSession:
    def __init__(self):
        self.added = []
        self.commits = 0

    def add(self, value):
        self.added.append(value)

    async def flush(self):
        pass

    async def execute(self, _statement):
        return FakeResult()

    async def commit(self):
        self.commits += 1


class DirectCountApprovalTests(unittest.IsolatedAsyncioTestCase):
    async def check_role(self, role, expected_status, expected_stock, expected_notification):
        product_id, warehouse_id, user_id = uuid4(), uuid4(), uuid4()
        product = SimpleNamespace(id=product_id, name_ar="منتج", cost=Decimal("12"))
        balance = InventoryBalance(product_id=product_id, warehouse_id=warehouse_id,
                                   current_stock=Decimal("5"))
        movements = []

        def record_movement(_db, row, quantity, actor_id, *_args, **_kwargs):
            row.current_stock += quantity
            movements.append((quantity, actor_id))

        with (patch.object(count_service, "_locked_count_context", new_callable=AsyncMock,
                           return_value=({product_id: product}, {product_id: balance})),
              patch.object(count_service, "notify_roles", new_callable=AsyncMock) as notify_roles,
              patch.object(count_service, "notify_low_stock_crossing", new_callable=AsyncMock),
              patch.object(count_service.InventoryService, "record_movement", record_movement)):
            db = FakeSession()
            user = User(id=user_id, role=role)
            line = CountSessionLine(product_id=product_id, expected_quantity=5,
                                    observed_quantity=7, reason="تلف وحدة")
            counts = await count_service.submit_counts(db, user, warehouse_id, [line],
                                                       session_id=uuid4(), fingerprint="a" * 64)

        self.assertEqual(len(counts), 1)
        self.assertEqual(counts[0].status, expected_status)
        self.assertEqual(balance.current_stock, expected_stock)
        self.assertEqual(bool(movements), role == RoleEnum.ADMIN)
        self.assertEqual(bool(counts[0].reviewed_by), role == RoleEnum.ADMIN)
        self.assertEqual(notify_roles.await_count, int(expected_notification))
        self.assertEqual(db.commits, 1)
        self.assertEqual(len([item for item in db.added if isinstance(item, InventoryCount)]), 1)

    async def test_admin_difference_updates_stock_without_approval(self):
        await self.check_role(RoleEnum.ADMIN, "APPROVED", Decimal("7"), False)

    async def test_controller_difference_waits_for_approval(self):
        await self.check_role(RoleEnum.INVENTORY_CONTROLLER, "PENDING", Decimal("5"), True)

    async def test_admin_stale_expected_stock_is_rejected(self):
        product_id, warehouse_id = uuid4(), uuid4()
        product = SimpleNamespace(id=product_id, name_ar="منتج", cost=Decimal("12"))
        balance = InventoryBalance(product_id=product_id, warehouse_id=warehouse_id,
                                   current_stock=Decimal("5"))
        with patch.object(count_service, "_locked_count_context", new_callable=AsyncMock,
                          return_value=({product_id: product}, {product_id: balance})):
            db = FakeSession()
            line = CountSessionLine(product_id=product_id, expected_quantity=4,
                                    observed_quantity=7, reason="تلف وحدة")
            with self.assertRaises(HTTPException) as error:
                await count_service.submit_counts(db, User(id=uuid4(), role=RoleEnum.ADMIN),
                                                  warehouse_id, [line], session_id=uuid4(),
                                                  fingerprint="b" * 64)

        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(balance.current_stock, Decimal("5"))
        self.assertEqual(db.commits, 0)


if __name__ == "__main__":
    unittest.main()


import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.pool import StaticPool

from core.dependencies import get_current_user
from database import get_db
from main import app
from models.customer import Customer
from models.inventory import Warehouse
from models.notification import Notification
from models.order import Order, OrderStatusEnum
from models.product import Product
from models.user import AuditLog, Base


@compiles(JSONB, "sqlite")
def _jsonb_sqlite(_type, _compiler, **_kwargs):
    return "JSON"


@pytest.mark.asyncio
async def test_employee_edit_resubmit_and_delete_counts_and_permissions():
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    admin_id, ctrl_id, other_ctrl_id, cashier_id = uuid4(), uuid4(), uuid4(), uuid4()
    warehouse_id, product_id = uuid4(), uuid4()
    pending_id, rejected_id, approved_id, other_pending_id = uuid4(), uuid4(), uuid4(), uuid4()

    users = {
        "admin": User(id=admin_id, username="admin1", full_name="Admin", role=RoleEnum.ADMIN, is_active=True, is_deleted=False),
        "ctrl": User(id=ctrl_id, username="ctrl1", full_name="Controller", role=RoleEnum.INVENTORY_CONTROLLER, is_active=True, is_deleted=False),
        "other": User(id=other_ctrl_id, username="ctrl2", full_name="Other", role=RoleEnum.INVENTORY_CONTROLLER, is_active=True, is_deleted=False),
        "cashier": User(id=cashier_id, username="cash1", full_name="Cashier", role=RoleEnum.CASHIER_ORDERS, is_active=True, is_deleted=False),
    }

    async with factory() as db:
        db.add_all(users.values())
        db.add_all([
            Warehouse(id=warehouse_id, name="Main", is_active=True),
            Product(id=product_id, sku="CNT-1", name_en="Item", name_ar="صنف جرد", base_unit="Piece", cost=Decimal("12"), is_bundle=False, is_active=True, is_deleted=False),
        ])
        await db.flush()
        db.add(InventoryBalance(product_id=product_id, warehouse_id=warehouse_id, current_stock=Decimal("5")))
        db.add_all([
            InventoryCount(id=pending_id, product_id=product_id, warehouse_id=warehouse_id, user_id=ctrl_id,
                           expected_quantity=Decimal("5"), observed_quantity=Decimal("7"), difference=Decimal("2"),
                           reason="فرق أولي", status="PENDING", unit_cost=Decimal("12")),
            InventoryCount(id=rejected_id, product_id=product_id, warehouse_id=warehouse_id, user_id=ctrl_id,
                           expected_quantity=Decimal("5"), observed_quantity=Decimal("3"), difference=Decimal("-2"),
                           reason="مرفوض سابقا", status="REJECTED", unit_cost=Decimal("12"),
                           reviewed_by=admin_id, reviewed_at=count_service.datetime.now(count_service.timezone.utc),
                           rejection_reason="أعد العد"),
            InventoryCount(id=approved_id, product_id=product_id, warehouse_id=warehouse_id, user_id=ctrl_id,
                           expected_quantity=Decimal("5"), observed_quantity=Decimal("5"), difference=Decimal("0"),
                           status="APPROVED", unit_cost=Decimal("12"), reviewed_by=admin_id),
            InventoryCount(id=other_pending_id, product_id=product_id, warehouse_id=warehouse_id, user_id=other_ctrl_id,
                           expected_quantity=Decimal("5"), observed_quantity=Decimal("4"), difference=Decimal("-1"),
                           reason="فرق آخر", status="PENDING", unit_cost=Decimal("12")),
        ])
        await db.commit()

    active_user = users["ctrl"]

    async def override_db():
        async with factory() as db:
            yield db

    async def override_user():
        return active_user

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            history_res = await client.get("/api/v1/inventory/counts/history")
            assert history_res.status_code == 200
            assert all("user_id" in item for item in history_res.json()["items"])

            active_user = users["admin"]
            stale = await client.patch(f"/api/v1/inventory/counts/{pending_id}", json={
                "expected_quantity": 4, "observed_quantity": 8, "reason": "إعادة عد مؤكدة",
            })
            assert stale.status_code == 409, stale.text
            assert "Stock changed after counting" in stale.json()["detail"]
            active_user = users["ctrl"]

            missing_reason = await client.patch(f"/api/v1/inventory/counts/{pending_id}", json={
                "expected_quantity": 5, "observed_quantity": 8,
            })
            assert missing_reason.status_code == 422
            assert "Reason is required" in missing_reason.json()["detail"]

            edited_pending = await client.patch(
                f"/api/v1/inventory/counts/{pending_id}",
                json={"expected_quantity": 5, "observed_quantity": 8, "reason": "تلف إضافي"},
            )
            assert edited_pending.status_code == 200
            assert edited_pending.json()["status"] == "PENDING"
            assert Decimal(str(edited_pending.json()["difference"])) == Decimal("3")

            edited_rejected = await client.patch(
                f"/api/v1/inventory/counts/{rejected_id}",
                json={"expected_quantity": 5, "observed_quantity": 6, "reason": "إعادة عد مؤكدة"},
            )
            assert edited_rejected.status_code == 200
            body = edited_rejected.json()
            assert body["status"] == "PENDING"
            assert body["rejection_reason"] is None
            assert body["reviewed_by"] is None
            assert body["reviewed_at"] is None
            assert Decimal(str(body["difference"])) == Decimal("1")

            edit_payload = {"expected_quantity": 5, "observed_quantity": 6, "reason": "تعديل"}
            assert (await client.patch(f"/api/v1/inventory/counts/{other_pending_id}", json=edit_payload)).status_code == 403
            assert (await client.patch(f"/api/v1/inventory/counts/{approved_id}", json=edit_payload)).status_code == 409

            assert (await client.delete(f"/api/v1/inventory/counts/{other_pending_id}")).status_code == 403
            assert (await client.delete(f"/api/v1/inventory/counts/{approved_id}")).status_code == 409

            assert (await client.delete(f"/api/v1/inventory/counts/{pending_id}")).status_code == 204
            assert (await client.delete(f"/api/v1/inventory/counts/{rejected_id}")).status_code == 204

            active_user = users["cashier"]
            assert (await client.patch(f"/api/v1/inventory/counts/{other_pending_id}", json=edit_payload)).status_code == 403
            assert (await client.delete(f"/api/v1/inventory/counts/{other_pending_id}")).status_code == 403

        async with factory() as db:
            remaining_ids = set((await db.execute(select(InventoryCount.id))).scalars().all())
            assert remaining_ids == {approved_id, other_pending_id}
            balance = (await db.execute(select(InventoryBalance).where(InventoryBalance.product_id == product_id))).scalar_one()
            assert Decimal(str(balance.current_stock)) == Decimal("5")
            notifications = (await db.execute(select(Notification).where(Notification.user_id == admin_id, Notification.kind == "count_approval"))).scalars().all()
            assert len(notifications) == 2
            actions = (await db.execute(select(AuditLog.action).where(AuditLog.entity_type == "InventoryCount"))).scalars().all()
            assert actions.count("UPDATE_RESUBMIT_COUNT") == 2
            assert actions.count("DELETE_COUNT") == 2
    finally:
        app.dependency_overrides.pop(get_db, None)
        app.dependency_overrides.pop(get_current_user, None)
        await engine.dispose()


@pytest.mark.asyncio
async def test_collection_invoices_and_returns_endpoints_are_admin_only():
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    admin_id, cashier_id, ctrl_id, customer_id, order_id = uuid4(), uuid4(), uuid4(), uuid4(), uuid4()
    admin = User(id=admin_id, username="admin_col", full_name="Admin", role=RoleEnum.ADMIN, is_active=True, is_deleted=False)
    cashier = User(id=cashier_id, username="cashier_col", full_name="Cashier", role=RoleEnum.CASHIER_ORDERS, is_active=True, is_deleted=False)
    controller = User(id=ctrl_id, username="ctrl_col", full_name="Controller", role=RoleEnum.INVENTORY_CONTROLLER, is_active=True, is_deleted=False)

    async with factory() as db:
        db.add_all([admin, cashier, controller])
        db.add(Customer(id=customer_id, name="عميل آجل", phone="01012345678", balance=Decimal("100"), credit_limit=Decimal("500"), is_active=True, is_deleted=False))
        db.add(Order(id=order_id, public_number=701, customer_id=customer_id, user_id=cashier_id,
                     status=OrderStatusEnum.DELIVERED.value, total_amount=Decimal("50"),
                     payment_method="Cash", cashier_collected=False, cashier_expected_amount=Decimal("50")))
        await db.commit()

    active_user = cashier

    async def override_db():
        async with factory() as db:
            yield db

    async def override_user():
        return active_user

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            for denied_user in (cashier, controller):
                active_user = denied_user
                assert (await client.post("/api/v1/orders/collect-scan", json={"request_id": str(uuid4()), "query": "701"})).status_code == 403
                assert (await client.get("/api/v1/orders/invoices")).status_code == 403
                assert (await client.get(f"/api/v1/customers/{customer_id}/dues")).status_code == 403
                assert (await client.post(f"/api/v1/customers/{customer_id}/payments", json={"request_id": str(uuid4()), "amount": 10, "method": "Instapay"})).status_code == 403
                assert (await client.get(f"/api/v1/customers/{customer_id}/payments")).status_code == 403
                assert (await client.get("/api/v1/returns/search")).status_code == 403
                assert (await client.post("/api/v1/returns", json={
                    "request_id": str(uuid4()), "order_id": str(order_id), "warehouse_id": str(uuid4()),
                    "kind": "REFUND", "settlement_confirmed": True,
                    "lines": [{"order_item_id": str(uuid4()), "quantity": 1}],
                    "expected_refund_amount": 0, "expected_charge_amount": 0,
                })).status_code == 403

            active_user = admin
            scan_res = await client.post("/api/v1/orders/collect-scan", json={"request_id": str(uuid4()), "query": "701"})
            assert scan_res.status_code == 201
            assert scan_res.json()["already_collected"] is False
            assert (await client.get("/api/v1/orders/invoices")).status_code == 200
            dues_res = await client.get(f"/api/v1/customers/{customer_id}/dues")
            assert dues_res.status_code == 200 and dues_res.json()["balance"] == 100.0
            pay_res = await client.post(
                f"/api/v1/customers/{customer_id}/payments",
                json={"request_id": str(uuid4()), "amount": 40, "method": "Instapay"},
            )
            assert pay_res.status_code == 201
            assert (await client.get("/api/v1/returns/search")).status_code == 200
    finally:
        app.dependency_overrides.pop(get_db, None)
        app.dependency_overrides.pop(get_current_user, None)
        await engine.dispose()
