from __future__ import annotations

import asyncio
import json
import time
from decimal import Decimal

import websockets

from .config import Settings
from .strategy import Book


class MarketScanner:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.books: dict[str, Book] = {}
        self.connected = False
        self.last_error: str | None = None
        self.last_message_at: float | None = None
        self._task: asyncio.Task | None = None
        self._stop = asyncio.Event()

    async def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop.clear()
        streams = "/".join(f"{symbol.lower()}@bookTicker" for symbol in self.settings.allowed_symbols)
        # Binance separates raw streams (/ws) from combined streams (/stream).
        endpoint = self.settings.ws_url[:-3] + "/stream" if self.settings.ws_url.endswith("/ws") else self.settings.ws_url + "/stream"
        self._task = asyncio.create_task(self._run(f"{endpoint}?streams={streams}"), name="market-scanner")

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass

    async def _run(self, url: str) -> None:
        backoff = 1
        while not self._stop.is_set():
            try:
                async with websockets.connect(url, ping_interval=20, ping_timeout=10, max_queue=128) as socket:
                    self.connected = True
                    self.last_error = None
                    backoff = 1
                    async for raw in socket:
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
            except Exception as error:  # Network errors are retried with bounded exponential backoff.
                self.connected = False
                self.last_error = type(error).__name__
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 30)
            finally:
                self.connected = False
