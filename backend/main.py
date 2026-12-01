from __future__ import annotations

import asyncio
import csv
import io
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from decimal import Decimal
from typing import Annotated

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .config import load_settings
from .database import Database
from .service import BotService

settings = load_settings()
database = Database(settings.db_path)
service = BotService(settings, database)
requests_by_ip: dict[str, deque[float]] = defaultdict(deque)


@asynccontextmanager
async def lifespan(_: FastAPI):
    await service.initialize()
    yield
    await service.shutdown()


app = FastAPI(title="BOT FINANZAS AI", version="2.0.0", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=list(settings.frontend_urls), allow_credentials=False, allow_methods=["GET", "POST"], allow_headers=["Authorization", "Content-Type"])


@app.middleware("http")
async def rate_limit(request: Request, call_next):
    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    bucket = requests_by_ip[ip]
    while bucket and now - bucket[0] > 60:
        bucket.popleft()
    if len(bucket) >= 120:
        return Response(status_code=429, content="Too many requests")
    bucket.append(now)
    return await call_next(request)


async def require_admin(authorization: Annotated[str | None, Header()] = None) -> None:
    expected = settings.backend_auth_token
    if not expected or authorization != f"Bearer {expected}":
        raise HTTPException(status_code=401, detail="Autenticacion requerida")


class CommandRequest(BaseModel):
    command: str = Field(pattern="^(start|pause|resume|stop|emergency_stop|reset_emergency_stop)$")


class TestOrderRequest(BaseModel):
    symbol: str = Field(pattern="^[A-Za-z0-9]{5,20}$")
    quote_amount: Decimal = Field(gt=0, le=25)


class RiskProfileRequest(BaseModel):
    level: int = Field(ge=1, le=5)


@app.get("/health")
async def health() -> dict:
    return {"ok": True, "mode": settings.trading_mode, "live_trading": False, "scanner_connected": service.scanner.connected, "fresh_books": service.scanner.fresh_book_count()}


@app.get("/api/state", dependencies=[Depends(require_admin)])
async def state() -> dict:
    return service.state()


@app.get("/api/opportunities", dependencies=[Depends(require_admin)])
async def opportunities() -> dict:
    return {"items": service.opportunities[:50]}


@app.get("/api/history", dependencies=[Depends(require_admin)])
async def history(limit: int = 50) -> dict:
    return {"events": database.recent("events", limit), "opportunities": database.recent("opportunities", limit), "orders": database.recent("orders", limit)}


@app.get("/api/history.csv", dependencies=[Depends(require_admin)])
async def history_csv() -> Response:
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=["created_at", "level", "kind", "detail"])
    writer.writeheader()
    writer.writerows(
        {key: event[key] for key in ("created_at", "level", "kind", "detail")}
        for event in reversed(database.recent("events", 200))
    )
    return Response(output.getvalue(), media_type="text/csv", headers={"Content-Disposition": "attachment; filename=bot-finanzas-events.csv"})


@app.post("/api/control", dependencies=[Depends(require_admin)])
async def control(body: CommandRequest) -> dict:
    try:
        return {"status": service.command(body.command)}
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@app.post("/api/risk-profile", dependencies=[Depends(require_admin)])
async def risk_profile(body: RiskProfileRequest) -> dict:
    try:
        return {"risk": service.set_risk_level(body.level)}
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@app.post("/api/refresh-balance", dependencies=[Depends(require_admin)])
async def refresh_balance() -> dict:
    try:
        await service.refresh_balances()
        relevant = {asset: value for asset, value in service.balances.items() if asset in {"USDT", "BTC", "ETH", "BNB", "SOL", "USDC", "ARS"}}
        return {"ok": True, "asset_count": len(service.balances), "balances": relevant}
    except Exception as error:
        raise HTTPException(status_code=502, detail="No se pudo actualizar el saldo de Testnet.") from error


@app.post("/api/test-order", dependencies=[Depends(require_admin)])
async def test_order(body: TestOrderRequest) -> dict:
    try:
        return {"order": await service.test_order(body.symbol, body.quote_amount)}
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except Exception as error:
        raise HTTPException(status_code=502, detail="La orden de prueba no fue confirmada; consulte el historial de Binance antes de reintentar.") from error


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("backend.main:app", host="0.0.0.0", port=settings.port, workers=1)
