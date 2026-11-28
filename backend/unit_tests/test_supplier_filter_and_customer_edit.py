import asyncio
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, text

from api.v1 import customers as customers_route
from api.v1 import products as products_route
from models.customer import CustomerTypeEnum
from models.product import PriceLevelEnum
from models.user import RoleEnum
from schemas.customer import CustomerUpdate


class Result:
    def __init__(self, value):
        self.value = value

    def scalar_one_or_none(self):
        return self.value

    def scalar(self):
        return self.value

    def scalars(self):
        return self

    def unique(self):
        return self

    def all(self):
        return self.value


class SQLiteDb:
    def get_bind(self):
        return SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))


def test_get_products_supplier_filter_includes_primary_and_linked_suppliers():
    supplier_id = uuid4()
    queries = []

    class Db:
        async def execute(self, query):
            queries.append(str(query))
            if len(queries) == 1:
                return Result(0)
            return Result([])

    user = SimpleNamespace(id=uuid4(), role=RoleEnum.ADMIN)
    res = asyncio.run(products_route.get_products(supplier_id=supplier_id, db=Db(), current_user=user))
    assert res == {"data": [], "total": 0}
    sql = queries[0]
    assert "products.supplier_id" in sql
    assert "product_supplier_links.supplier_id" in sql


def test_update_customer_updates_name_phone_and_address(monkeypatch):
    customer_id = uuid4()
    customer = SimpleNamespace(
        id=customer_id,
        name="أحمد القديم",
        phone="01012345678",
        whatsapp_number=None,
        email=None,
        address="شارع قديم",
        addresses=[],
        city=None,
        customer_type=CustomerTypeEnum.RETAIL,
        price_level=PriceLevelEnum.RETAIL,
        tags=[],
        notes=None,
        favorite_categories=[],
        balance=0,
        credit_limit=0,
        purchase_count=0,
        total_purchases=0,
        average_purchase=0,
        last_purchase_date=None,
        is_active=True,
        created_at="2026-01-01T00:00:00Z",
        updated_at=None,
    )

    class Db(SQLiteDb):
        def __init__(self):
            self.results = [Result(customer), Result(None)]
            self.added = []
            self.committed = False
            self.refreshed = False

        async def execute(self, query):
            return self.results.pop(0)

        def add(self, row):
            self.added.append(row)

        async def commit(self):
            self.committed = True

        async def refresh(self, row):
            self.refreshed = True

    monkeypatch.setattr(customers_route, "visible_customer", lambda row, role: row)
    db = Db()
    updated = asyncio.run(customers_route.update_customer(
        customer_id,
        CustomerUpdate(name="  محمد علي  ", phone="01099998888", address="  شارع جديد  "),
        db=db,
        current_user=SimpleNamespace(id=uuid4(), role=RoleEnum.ADMIN),
    ))
    assert updated.name == "محمد علي"
    assert updated.phone == "01099998888"
    assert updated.address == "شارع جديد"
    assert "شارع قديم" in updated.addresses
    assert db.committed and db.refreshed


def test_update_customer_rejects_short_name_and_duplicate_phone():
    customer_id = uuid4()
    customer = SimpleNamespace(
        id=customer_id,
        name="اسم حالي",
        phone="01012345678",
        address=None,
        addresses=[],
        customer_type=CustomerTypeEnum.RETAIL,
        price_level=PriceLevelEnum.RETAIL,
    )

    class Db(SQLiteDb):
        def __init__(self, results):
            self.results = list(results)

        async def execute(self, query):
            return self.results.pop(0)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(customers_route.update_customer(
            customer_id,
            CustomerUpdate(name="  أ "),
            db=Db([Result(customer)]),
            current_user=SimpleNamespace(id=uuid4(), role=RoleEnum.ADMIN),
        ))
    assert exc.value.status_code == 422

    with pytest.raises(HTTPException) as dup_exc:
        asyncio.run(customers_route.update_customer(
            customer_id,
            CustomerUpdate(phone="01122223333"),
            db=Db([Result(customer), Result(uuid4())]),
            current_user=SimpleNamespace(id=uuid4(), role=RoleEnum.ADMIN),
        ))
    assert dup_exc.value.status_code == 409


def test_update_customer_rejects_phone_already_shared_by_multiple_customers():
    customer_id = uuid4()
    customer = SimpleNamespace(phone="01012345678")
    duplicate_phone = "01122223333"

    with create_engine("sqlite://").begin() as connection:
        connection.execute(text("CREATE TABLE customers (id TEXT, phone TEXT, is_deleted BOOLEAN)"))
        connection.execute(
            text("INSERT INTO customers VALUES (:id, :phone, FALSE)"),
            [{"id": uuid4().hex, "phone": duplicate_phone} for _ in range(2)],
        )

        class Db(SQLiteDb):
            async def execute(self, query):
                if query.column_descriptions[0]["expr"] is customers_route.Customer:
                    return Result(customer)
                return connection.execute(query)

        with pytest.raises(HTTPException) as exc:
            asyncio.run(customers_route.update_customer(
                customer_id,
                CustomerUpdate(phone=duplicate_phone),
                db=Db(),
                current_user=SimpleNamespace(id=uuid4(), role=RoleEnum.ADMIN),
            ))

    assert exc.value.status_code == 409
    assert customer.phone == "01012345678"


def test_update_customer_cashier_preserves_price_level_when_type_unchanged(monkeypatch):
    customer_id = uuid4()
    customer = SimpleNamespace(
        id=customer_id,
        name="عميل خاص",
        phone="01012345678",
        address=None,
        addresses=[],
        customer_type=CustomerTypeEnum.RETAIL,
        price_level=PriceLevelEnum.VIP,
    )

    class Db:
        def __init__(self):
            self.results = [Result(customer)]
            self.added = []
            self.committed = False

        async def execute(self, query):
            return self.results.pop(0)

        def add(self, row):
            self.added.append(row)

        async def commit(self):
            self.committed = True

        async def refresh(self, row):
            pass

    monkeypatch.setattr(customers_route, "visible_customer", lambda row, role: row)
    db = Db()
    updated = asyncio.run(customers_route.update_customer(
        customer_id,
        CustomerUpdate(name="عميل خاص محدث", customer_type=CustomerTypeEnum.RETAIL),
        db=db,
        current_user=SimpleNamespace(id=uuid4(), role=RoleEnum.CASHIER_ORDERS),
    ))
    assert updated.name == "عميل خاص محدث"
    assert updated.price_level == PriceLevelEnum.VIP

    db2 = Db()
    db2.results = [Result(customer)]
    updated2 = asyncio.run(customers_route.update_customer(
        customer_id,
        CustomerUpdate(customer_type=CustomerTypeEnum.WHOLESALE),
        db=db2,
        current_user=SimpleNamespace(id=uuid4(), role=RoleEnum.CASHIER_ORDERS),
    ))
    assert updated2.price_level == PriceLevelEnum.WHOLESALE
