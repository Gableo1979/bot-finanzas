from __future__ import annotations

import os
from dataclasses import dataclass
from decimal import Decimal

from dotenv import load_dotenv


def decimal_env(name: str, default: str) -> Decimal:
    return Decimal(os.getenv(name, default))


@dataclass(frozen=True)
class Settings:
    binance_api_key: str
    binance_api_secret: str
    base_url: str
    ws_url: str
    trading_mode: str
    live_trading: bool
    initial_capital_ars: Decimal
    usdt_ars_rate: Decimal | None
    min_net_profit_percent: Decimal
    max_daily_loss_percent: Decimal
    max_trade_exposure_percent: Decimal
    profit_reinvest_percent: Decimal
    profit_reserve_percent: Decimal
    simulated_fee_percent: Decimal
    slippage_percent: Decimal
    auto_execute: bool
    backend_auth_token: str
    frontend_urls: tuple[str, ...]
    port: int
    db_path: str
    allowed_symbols: tuple[str, ...]

    @property
    def operating_capital_usdt(self) -> Decimal | None:
        if not self.usdt_ars_rate or self.usdt_ars_rate <= 0:
            return None
        return self.initial_capital_ars / self.usdt_ars_rate

    @property
    def estimated_cost_rate(self) -> Decimal:
        return (self.simulated_fee_percent + self.slippage_percent) / Decimal("100")

    def validate(self) -> None:
        if self.live_trading or self.trading_mode == "live":
            raise RuntimeError("LIVE_TRADING no esta soportado por esta version.")
        if self.trading_mode not in {"paper", "testnet"}:
            raise RuntimeError("TRADING_MODE debe ser paper o testnet.")
        if self.trading_mode == "testnet" and "testnet.binance.vision" not in self.base_url:
            raise RuntimeError("El modo testnet exige el host oficial de Binance Testnet.")
        if self.profit_reinvest_percent + self.profit_reserve_percent != Decimal("100"):
            raise RuntimeError("Los porcentajes de reinversion y reserva deben sumar 100.")


def load_settings() -> Settings:
    load_dotenv(os.getenv("ENV_FILE", ".env"))
    rate_value = os.getenv("USDT_ARS_RATE", "").strip()
    settings = Settings(
        binance_api_key=os.getenv("BINANCE_API_KEY", ""),
        binance_api_secret=os.getenv("BINANCE_API_SECRET", ""),
        base_url=os.getenv("BINANCE_BASE_URL", "https://testnet.binance.vision").rstrip("/"),
        ws_url=os.getenv("BINANCE_WS_URL", "wss://stream.testnet.binance.vision/ws").rstrip("/"),
        trading_mode=os.getenv("TRADING_MODE", "paper").lower(),
        live_trading=os.getenv("LIVE_TRADING", "false").lower() == "true",
        initial_capital_ars=decimal_env("INITIAL_CAPITAL_ARS", "50000"),
        usdt_ars_rate=Decimal(rate_value) if rate_value else None,
        min_net_profit_percent=decimal_env("MIN_NET_PROFIT_PERCENT", "0.15"),
        max_daily_loss_percent=decimal_env("MAX_DAILY_LOSS_PERCENT", "1"),
        max_trade_exposure_percent=decimal_env("MAX_TRADE_EXPOSURE_PERCENT", "25"),
        profit_reinvest_percent=decimal_env("PROFIT_REINVEST_PERCENT", "70"),
        profit_reserve_percent=decimal_env("PROFIT_RESERVE_PERCENT", "30"),
        simulated_fee_percent=decimal_env("SIMULATED_FEE_PERCENT", "0.10"),
        slippage_percent=decimal_env("SLIPPAGE_PERCENT", "0.02"),
        auto_execute=os.getenv("AUTO_EXECUTE", "false").lower() == "true",
        backend_auth_token=os.getenv("BACKEND_AUTH_TOKEN", ""),
        frontend_urls=tuple(url.strip() for url in os.getenv("FRONTEND_URL", "http://localhost:3000").split(",") if url.strip()),
        port=int(os.getenv("PORT", os.getenv("SERVER_PORT", "8000"))),
        db_path=os.getenv("DATABASE_PATH", "data/bot_finanzas.sqlite3"),
        allowed_symbols=tuple(symbol.strip().upper() for symbol in os.getenv(
            "ALLOWED_SYMBOLS", "BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,ETHBTC,BNBBTC,SOLBTC,BNBETH,SOLETH"
        ).split(",") if symbol.strip()),
    )
    settings.validate()
    return settings
