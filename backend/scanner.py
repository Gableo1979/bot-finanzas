from __future__ import annotations

import asyncio
import json
import time
from decimal import Decimal

import httpx
import websockets

from .config import Settings
from .database import Database
from .strategy import Book


class MarketScanner:
    def __init__(self, settings: Settings, database: Database) -> None:
        self.settings = settings
        self.database = database
        self.books: dict[str, Book] = {}
        self.connected = False
        self.last_error: str | None = None
        self.last_message_at: float | None = None
        self._task: asyncio.Task | None = None
        self._snapshot_task: asyncio.Task | None = None
        self._stop = asyncio.Event()
        self._use_rest = False
        self._http: httpx.AsyncClient | None = None

    async def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop.clear()
        self._http = httpx.AsyncClient(timeout=httpx.Timeout(8.0, connect=5.0))
        # Probar WebSocket primero; si falla, usar sondeo REST por HTTPS.
        streams = "/".join(f"{symbol.lower()}@bookTicker" for symbol in self.settings.allowed_symbols)
        endpoint = self.settings.ws_url[:-3] + "/stream" if self.settings.ws_url.endswith("/ws") else self.settings.ws_url + "/stream"
        self._task = asyncio.create_task(self._run(f"{endpoint}?streams={streams}"), name="market-scanner")
        self._snapshot_task = asyncio.create_task(self._refresh_snapshots(), name="market-snapshots")

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        if self._snapshot_task:
            self._snapshot_task.cancel()
            try:
                await self._snapshot_task
            except asyncio.CancelledError:
                pass
        if self._http:
            await self._http.aclose()

    def fresh_book_count(self) -> int:
        now = time.monotonic()
        return sum(1 for book in self.books.values() if now - book.received_at <= 3)

    async def _refresh_snapshots(self) -> None:
        # bookTicker WebSocket emits on changes only. Refresh quiet markets too so
        # a three-leg route can be checked against a coherent recent snapshot.
        while not self._stop.is_set():
            if not self._use_rest and self._http:
                try:
                    requested_at = time.monotonic()
                    response = await self._http.get(f"{self.settings.base_url}/api/v3/ticker/bookTicker")
                    response.raise_for_status()
                    data = response.json()
                    if not isinstance(data, list):
                        data = [data]
                    received_at = time.monotonic()
                    for item in data:
                        symbol = item.get("symbol")
                        if symbol not in self.settings.allowed_symbols:
                            continue
                        current = self.books.get(symbol)
                        if current and current.received_at > requested_at:
                            continue  # WebSocket delivered a newer quote during this REST call.
                        self.books[symbol] = Book(
                            symbol=symbol, bid=Decimal(item["bidPrice"]), ask=Decimal(item["askPrice"]),
                            bid_qty=Decimal(item["bidQty"]), ask_qty=Decimal(item["askQty"]), received_at=received_at,
                        )
                    self.last_message_at = received_at
                    self.last_error = None
                except asyncio.CancelledError:
                    raise
                except Exception as error:
                    self.last_error = type(error).__name__
            await asyncio.sleep(2)

    async def _run(self, url: str) -> None:
        backoff = 1
        while not self._stop.is_set():
            try:
                if self._use_rest:
                    await self._poll_rest()
                    backoff = 1
                    continue
                async with websockets.connect(url, ping_interval=20, ping_timeout=10, max_queue=128) as socket:
                    self.connected = True
                    self.last_error = None
                    self._use_rest = False
                    backoff = 1
                    async for raw in socket:
                        if self._stop.is_set():
                            break
                        message = json.loads(raw)
                        data = message.get("data", message)
                        symbol = data.get("s")
                        if symbol not in self.settings.allowed_symbols:
                            continue
                        self.books[symbol] = Book(
                            symbol=symbol, bid=Decimal(data["b"]), ask=Decimal(data["a"]),
                            bid_qty=Decimal(data["B"]), ask_qty=Decimal(data["A"]), received_at=time.monotonic(),
                        )
                        self.last_message_at = time.monotonic()
            except asyncio.CancelledError:
                raise
            except Exception as error:  # Fallar a REST si WebSocket no está permitido en el servidor.
                self.connected = False
                self.last_error = type(error).__name__
                self.database.event("WARNING", "scanner", f"{self.last_error}; intentando sondeo REST")
                self._use_rest = True
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 30)
            finally:
                if not self._use_rest:
                    self.connected = False

    async def _poll_rest(self) -> None:
        if not self._http:
            return
        try:
            response = await self._http.get(f"{self.settings.base_url}/api/v3/ticker/bookTicker")
            if response.is_error:
                raise RuntimeError(f"HTTP {response.status_code}")
            data = response.json()
            if isinstance(data, list):
                for item in data:
                    symbol = item.get("s")
                    if symbol not in self.settings.allowed_symbols:
                        continue
                    self.books[symbol] = Book(
                        symbol=symbol, bid=Decimal(item["bidPrice"]), ask=Decimal(item["askPrice"]),
                        bid_qty=Decimal(item["bidQty"]), ask_qty=Decimal(item["askQty"]), received_at=time.monotonic(),
                    )
            self.connected = True
            self.last_error = None
            self.last_message_at = time.monotonic()
        except Exception as error:
            self.connected = False
            self.last_error = type(error).__name__
        await asyncio.sleep(2)
