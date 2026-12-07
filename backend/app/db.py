from __future__ import annotations

from collections.abc import Iterator

from sqlalchemy import inspect, text
from sqlmodel import Session, SQLModel, create_engine

from .config import DB_URL

engine = create_engine(DB_URL, connect_args={"check_same_thread": False})


def _add_missing_columns() -> None:
    """极简迁移：模型新增字段时，给已有表补列（SQLite 只支持 ADD COLUMN）。"""
    insp = inspect(engine)
    with engine.begin() as conn:
        for table in SQLModel.metadata.sorted_tables:
            if not insp.has_table(table.name):
                continue
            existing = {c["name"] for c in insp.get_columns(table.name)}
            for col in table.columns:
                if col.name in existing:
                    continue
                ddl_type = col.type.compile(engine.dialect)
                default = ""
                if col.default is not None and getattr(col.default, "is_scalar", False):
                    v = col.default.arg
                    default = f" DEFAULT {int(v) if isinstance(v, bool) else repr(v.value if hasattr(v, 'value') else v)}"
                elif not col.nullable:
                    default = " DEFAULT ''" if "CHAR" in ddl_type.upper() else " DEFAULT 0"
                conn.execute(text(f'ALTER TABLE "{table.name}" ADD COLUMN "{col.name}" {ddl_type}{default}'))


def init_db() -> None:
    from . import models  # noqa: F401  注册表结构

    SQLModel.metadata.create_all(engine)
    _add_missing_columns()


def get_session() -> Iterator[Session]:
    with Session(engine) as session:
        yield session
