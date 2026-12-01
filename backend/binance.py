from __future__ import annotations

import hashlib
import hmac
import time
import uuid
from decimal import ROUND_DOWN, Decimal
from urllib.parse import urlencode

import httpx

from .config import Settings

AMOUNT_QUANTUM = Decimal("0.00000001")


def format_amount(amount: Decimal) -> str:
    return format(amount.quantize(AMOUNT_QUANTUM, rounding=ROUND_DOWN), "f")


class BinanceError(RuntimeError):
    pass


class BinanceSpotTestnet:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=5.0))
        self.offset_ms = 0

    async def close(self) -> None:
        await self.client.aclose()

    async def _request(self, method: str, endpoint: str, params: dict | None = None, signed: bool = False) -> dict | list:
        query = dict(params or {})
        headers = {}
        if signed:
            if not self.settings.binance_api_key or not self.settings.binance_api_secret:
                raise BinanceError("Faltan credenciales de Binance Testnet.")
            query["timestamp"] = int(time.time() * 1000) + self.offset_ms
            query["recvWindow"] = 5000
            payload = urlencode(query)
            query["signature"] = hmac.new(self.settings.binance_api_secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
            headers["X-MBX-APIKEY"] = self.settings.binance_api_key
        response = await self.client.request(method, f"{self.settings.base_url}/api{endpoint}", params=query, headers=headers)
        if response.is_error:
            try:
                error = response.json()
                message = error.get("msg", "Error de Binance")
            except ValueError:
                message = "Respuesta no JSON de Binance"
            raise BinanceError(f"HTTP {response.status_code}: {message}")
        return response.json()

    async def synchronize_time(self) -> int:
        start = int(time.time() * 1000)
        body = await self._request("GET", "/v3/time")
        end = int(time.time() * 1000)
        self.offset_ms = int(body["serverTime"]) - ((start + end) // 2)
        return self.offset_ms

    async def exchange_info(self) -> dict:
        return await self._request("GET", "/v3/exchangeInfo")

    async def account(self) -> dict:
        return await self._request("GET", "/v3/account", signed=True)

    async def account_commission(self, symbol: str) -> dict:
        return await self._request("GET", "/v3/account/commission", {"symbol": symbol}, signed=True)

    async def book_tickers(self) -> list[dict]:
        response = await self._request("GET", "/v3/ticker/bookTicker")
        return response if isinstance(response, list) else [response]

    async def market_buy(self, symbol: str, quote_amount: Decimal, client_order_id: str | None = None) -> dict:
        order_id = client_order_id or f"bfai_{uuid.uuid4().hex[:24]}"
        try:
            return await self._request("POST", "/v3/order", {
                "symbol": symbol, "side": "BUY", "type": "MARKET", "quoteOrderQty": format_amount(quote_amount), "newClientOrderId": order_id,
                "newOrderRespType": "FULL",
            }, signed=True)
        except (httpx.TimeoutException, httpx.NetworkError):
            # Never blindly retry an uncertain submission: query its client id first.
            return await self.order_status(symbol, client_order_id=order_id)

    async def market_sell(self, symbol: str, quantity: Decimal, client_order_id: str | None = None) -> dict:
        order_id = client_order_id or f"bfai_{uuid.uuid4().hex[:24]}"
        try:
            return await self._request("POST", "/v3/order", {
                "symbol": symbol, "side": "SELL", "type": "MARKET", "quantity": format_amount(quantity), "newClientOrderId": order_id,
                "newOrderRespType": "FULL",
            }, signed=True)
        except (httpx.TimeoutException, httpx.NetworkError):
            return await self.order_status(symbol, client_order_id=order_id)

    async def order_status(self, symbol: str, order_id: int | None = None, client_order_id: str | None = None) -> dict:
        params: dict[str, str | int] = {"symbol": symbol}
        if order_id is not None:
            params["orderId"] = order_id
        if client_order_id is not None:
            params["origClientOrderId"] = client_order_id
        return await self._request("GET", "/v3/order", params, signed=True)
