"""Coordinate customer phone assignments while keeping legacy records usable."""
from hashlib import blake2b

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from models.customer import Customer


async def lock_customer_phone(db: AsyncSession, phone: str) -> None:
    if db.get_bind().dialect.name == "postgresql":
        key = int.from_bytes(blake2b(phone.encode(), digest_size=8, person=b"customer-phone").digest(),
                             byteorder="big", signed=True)
        await db.execute(select(func.pg_advisory_xact_lock(key)))


async def find_customer_by_phone(db: AsyncSession, phone: str):
    matches = (await db.execute(select(
        Customer.id, Customer.name, Customer.phone, Customer.address, Customer.addresses, Customer.is_active,
    ).where(Customer.phone == phone, Customer.is_deleted == False).limit(2))).all()
    if len(matches) > 1:
        raise ValueError("More than one customer uses this phone.")
    if not matches:
        return None
    if not matches[0].is_active:
        raise ValueError("This phone belongs to an inactive customer.")
    return matches[0]
