from __future__ import annotations

import json
import sqlite3
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any


SCHEMA = """
CREATE TABLE IF NOT EXISTS bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, level TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS opportunities (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, route TEXT NOT NULL, expected_profit_pct TEXT NOT NULL, expected_final TEXT NOT NULL, status TEXT NOT NULL, reason TEXT);
CREATE TABLE IF NOT EXISTS cycles (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, state TEXT NOT NULL, route TEXT NOT NULL, initial_amount TEXT NOT NULL, final_amount TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS cycles_experiment_idx ON cycles(created_at, state);
CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, cycle_id TEXT, client_order_id TEXT UNIQUE NOT NULL, exchange_order_id TEXT, symbol TEXT NOT NULL, side TEXT NOT NULL, state TEXT NOT NULL, requested_qty TEXT, executed_qty TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS capital_history (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, capital_usdt TEXT NOT NULL, reserve_usdt TEXT NOT NULL, realized_pnl_usdt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bot_commands (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, command TEXT NOT NULL, status TEXT NOT NULL, result TEXT);
CREATE TABLE IF NOT EXISTS process_locks (name TEXT PRIMARY KEY, owner TEXT NOT NULL, heartbeat REAL NOT NULL);
"""


class Database:
    def __init__(self, location: str) -> None:
        Path(location).parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(location, check_same_thread=False)
        self.connection.row_factory = sqlite3.Row
        self.connection.executescript(SCHEMA)
        self.connection.commit()

    @staticmethod
    def now() -> str:
        return datetime.now(UTC).isoformat()

    def set_state(self, key: str, value: Any) -> None:
        self.connection.execute(
            "INSERT INTO bot_state(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            (key, json.dumps(value, default=str), self.now()),
        )
        self.connection.commit()

    def get_state(self, key: str, default: Any = None) -> Any:
        row = self.connection.execute("SELECT value FROM bot_state WHERE key = ?", (key,)).fetchone()
        return json.loads(row["value"]) if row else default

    def event(self, level: str, kind: str, detail: str) -> None:
        self.connection.execute("INSERT INTO events(created_at, level, kind, detail) VALUES(?, ?, ?, ?)", (self.now(), level, kind, detail[:1000]))
        self.connection.commit()

    def claim_lock(self, name: str, owner: str, lease_seconds: int = 30) -> bool:
        now = time.time()
        row = self.connection.execute("SELECT owner, heartbeat FROM process_locks WHERE name = ?", (name,)).fetchone()
        if row and row["owner"] != owner and now - row["heartbeat"] < lease_seconds:
            return False
        self.connection.execute(
            "INSERT INTO process_locks(name, owner, heartbeat) VALUES(?, ?, ?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, heartbeat=excluded.heartbeat",
            (name, owner, now),
        )
        self.connection.commit()
        return True

    def touch_lock(self, name: str, owner: str) -> None:
        self.connection.execute("UPDATE process_locks SET heartbeat = ? WHERE name = ? AND owner = ?", (time.time(), name, owner))
        self.connection.commit()

    def release_lock(self, name: str, owner: str) -> None:
        self.connection.execute("DELETE FROM process_locks WHERE name = ? AND owner = ?", (name, owner))
        self.connection.commit()

    def opportunity(self, opportunity: dict[str, Any], status: str, reason: str | None = None) -> None:
        self.connection.execute(
            "INSERT INTO opportunities(created_at, route, expected_profit_pct, expected_final, status, reason) VALUES(?, ?, ?, ?, ?, ?)",
            (self.now(), " -> ".join(opportunity["assets"]), str(opportunity["profit_percent"]), str(opportunity["final_amount"]), status, reason),
        )
        self.connection.commit()

    def cycle(self, cycle_id: str, state: str, route: list[str], initial_amount: str, final_amount: str | None = None, error: str | None = None) -> None:
        self.connection.execute(
            "INSERT INTO cycles(id, created_at, state, route, initial_amount, final_amount, error) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, final_amount=excluded.final_amount, error=excluded.error",
            (cycle_id, self.now(), state, " -> ".join(route), initial_amount, final_amount, error),
        )
        self.connection.commit()

    def order(self, cycle_id: str, client_order_id: str, symbol: str, side: str, state: str, requested_qty: str, executed_qty: str | None = None, exchange_order_id: str | None = None) -> None:
        now = self.now()
        self.connection.execute(
            "INSERT INTO orders(cycle_id, client_order_id, exchange_order_id, symbol, side, state, requested_qty, executed_qty, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(client_order_id) DO UPDATE SET exchange_order_id=excluded.exchange_order_id, state=excluded.state, executed_qty=excluded.executed_qty, updated_at=excluded.updated_at",
            (cycle_id, client_order_id, exchange_order_id, symbol, side, state, requested_qty, executed_qty, now, now),
        )
        self.connection.commit()

    def recent(self, table: str, limit: int = 50) -> list[dict[str, Any]]:
        if table not in {"events", "opportunities", "cycles", "orders", "capital_history"}:
            raise ValueError("Tabla no permitida")
        order_column = "id" if table != "cycles" else "created_at"
        rows = self.connection.execute(f"SELECT * FROM {table} ORDER BY {order_column} DESC LIMIT ?", (min(limit, 200),)).fetchall()
        return [dict(row) for row in rows]

    def close(self) -> None:
        self.connection.close()
