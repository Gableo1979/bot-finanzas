from __future__ import annotations

import asyncio
import resource
import time
import uuid
from datetime import UTC, datetime
from decimal import Decimal, ROUND_DOWN
from typing import Any

from .binance import BinanceSpotTestnet
from .config import Settings
from .database import Database
from .execution import CycleState, ExecutionCycle
from .scanner import MarketScanner
from .strategy import TriangularStrategy


RISK_PROFILES = {
    1: {"name": "Conservador", "min_profit": Decimal("0.20"), "max_exposure": Decimal("15")},
    2: {"name": "Moderado", "min_profit": Decimal("0.15"), "max_exposure": Decimal("25")},
    3: {"name": "Dinámico", "min_profit": Decimal("0.05"), "max_exposure": Decimal("35")},
    4: {"name": "Alto", "min_profit": Decimal("0.00"), "max_exposure": Decimal("45")},
    5: {"name": "Experimental Testnet", "min_profit": Decimal("-0.40"), "max_exposure": Decimal("50")},
}


class BotService:
    def __init__(self, settings: Settings, database: Database) -> None:
        self.settings = settings
        self.database = database
        self.exchange = BinanceSpotTestnet(settings)
        self.scanner = MarketScanner(settings, database)
        self.strategy = TriangularStrategy(settings.estimated_cost_rate)
        self.status = database.get_state("status", "stopped")
        self.emergency_stop = database.get_state("emergency_stop", False)
        self.started_at: str | None = database.get_state("started_at")
        self.balances: dict[str, dict[str, str]] = database.get_state("balances", {})
        self.commissions: dict[str, Any] | None = database.get_state("commissions")
        self.opportunities: list[dict[str, Any]] = []
        self.last_scan_at: float | None = None
        self.last_balance_at: str | None = database.get_state("last_balance_at")
        self.last_error: str | None = None
        stored_risk_level = database.get_state("risk_level", 2)
        self.risk_level = int(stored_risk_level) if str(stored_risk_level).isdigit() else 2
        if self.risk_level not in RISK_PROFILES:
            self.risk_level = 2
        self._supervisor: asyncio.Task | None = None
        self._stop = asyncio.Event()
        self._last_persisted_route: tuple[str, ...] | None = None
        self._execution_lock = asyncio.Lock()
        self.instance_id = uuid.uuid4().hex
        # A new, isolated 50,000 ARS experiment starts when this version first boots.
        # Older Testnet trades belong to the shared exchange account, not this budget.
        self.experiment_started_at = database.get_state("experiment_started_at")
        if not self.experiment_started_at:
            self.experiment_started_at = database.now()
            database.set_state("experiment_started_at", self.experiment_started_at)

    def experiment_result(self, since: str | None = None) -> dict[str, Any]:
        start = max(self.experiment_started_at, since or self.experiment_started_at)
        row = self.database.connection.execute(
            "SELECT COUNT(*) AS count, "
            "SUM(CAST(final_amount AS REAL) - CAST(initial_amount AS REAL)) AS pnl, "
            "SUM(CASE WHEN CAST(final_amount AS REAL) > CAST(initial_amount AS REAL) "
            "THEN CAST(final_amount AS REAL) - CAST(initial_amount AS REAL) ELSE 0 END) AS gains, "
            "SUM(CASE WHEN CAST(final_amount AS REAL) < CAST(initial_amount AS REAL) "
            "THEN CAST(initial_amount AS REAL) - CAST(final_amount AS REAL) ELSE 0 END) AS losses "
            "FROM cycles WHERE state = 'completed' AND final_amount IS NOT NULL AND created_at >= ?",
            (start,),
        ).fetchone()
        return {"count": row["count"], "pnl": Decimal(str(row["pnl"] or 0)),
                "gains": Decimal(str(row["gains"] or 0)), "losses": Decimal(str(row["losses"] or 0))}

    async def initialize(self) -> None:
        try:
            if not self.database.claim_lock("trade_executor", self.instance_id):
                raise RuntimeError("Otra instancia ejecutora mantiene el lease activo.")
            await self.exchange.synchronize_time()
            info = await self.exchange.exchange_info()
            self.strategy.load_symbols(info, self.settings.allowed_symbols)
            await self.scanner.start()
            if self.settings.trading_mode == "testnet":
                await self.refresh_balances()
                try:
                    self.commissions = await self.exchange.account_commission(self.settings.allowed_symbols[0])
                    self.database.set_state("commissions", self.commissions)
                except Exception:
                    self.commissions = None
            self._supervisor = asyncio.create_task(self._supervise(), name="supervisor")
            self.database.event("INFO", "startup", "Supervisor iniciado; ejecucion automatica deshabilitada." if not self.settings.auto_execute else "Supervisor iniciado.")
        except Exception as error:
            self.last_error = type(error).__name__
            self.database.event("ERROR", "startup", self.last_error)

    async def shutdown(self) -> None:
        self._stop.set()
        if self._supervisor:
            self._supervisor.cancel()
            try:
                await self._supervisor
            except asyncio.CancelledError:
                pass
        await self.scanner.stop()
        await self.exchange.close()
        self.database.release_lock("trade_executor", self.instance_id)
        self.database.close()

    async def _supervise(self) -> None:
        while not self._stop.is_set():
            try:
                self.database.touch_lock("trade_executor", self.instance_id)
                capital = self.authorized_capital_usdt() or Decimal("0")
                exposure = capital * RISK_PROFILES[self.risk_level]["max_exposure"] / Decimal("100")
                self.opportunities = self.strategy.evaluate(self.scanner.books, exposure)
                self.last_scan_at = time.monotonic()
                if self.opportunities:
                    best = self.opportunities[0]
                    accepted, reason = False, None
                    for candidate in self.opportunities:
                        candidate_accepted, candidate_reason = self.risk_decision(candidate)
                        if candidate_accepted:
                            best, accepted, reason = candidate, True, None
                            break
                        if candidate is best:
                            reason = candidate_reason
                    route = tuple(best["assets"])
                    if route != self._last_persisted_route:
                        self.database.opportunity(best, "accepted" if accepted else "rejected", reason)
                        self._last_persisted_route = route
                    if accepted and self.settings.auto_execute and not self._execution_lock.locked():
                        await self.execute_cycle(best)
                await asyncio.sleep(1)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                self.last_error = type(error).__name__
                self.database.event("ERROR", "supervisor", self.last_error)
                await asyncio.sleep(3)

    def authorized_capital_usdt(self) -> Decimal | None:
        configured = self.settings.operating_capital_usdt
        available = Decimal(self.balances.get("USDT", {}).get("free", "0"))
        if configured is None:
            return None
        virtual_balance = max(Decimal("0"), configured + self.experiment_result()["pnl"])
        return min(virtual_balance, available) if self.settings.trading_mode == "testnet" else virtual_balance

    def risk_profile(self) -> dict[str, Any]:
        profile = RISK_PROFILES[self.risk_level]
        return {
            "level": self.risk_level,
            "name": profile["name"],
            "min_net_profit_percent": str(max(Decimal("0"), profile["min_profit"])),
            "max_trade_exposure_percent": str(profile["max_exposure"]),
            "allows_estimated_loss": False,
        }

    def set_risk_level(self, level: int) -> dict[str, Any]:
        if self.settings.trading_mode != "testnet":
            raise ValueError("Los perfiles de riesgo solo se pueden cambiar en Testnet.")
        if level not in RISK_PROFILES:
            raise ValueError("El nivel de riesgo debe estar entre 1 y 5.")
        self.risk_level = level
        self.database.set_state("risk_level", level)
        self.database.event("WARNING", "risk_profile", f"Nivel {level}: {RISK_PROFILES[level]['name']}")
        return self.risk_profile()

    def risk_decision(self, opportunity: dict[str, Any]) -> tuple[bool, str | None]:
        if self.status != "running":
            return False, "bot_not_running"
        if self.emergency_stop:
            return False, "emergency_stop"
        initial = self.settings.operating_capital_usdt
        if initial is None:
            return False, "usdt_ars_rate_required"
        today = datetime.now(UTC).date().isoformat()
        if self.experiment_result(today)["pnl"] <= -(initial * self.settings.max_daily_loss_percent / Decimal("100")):
            return False, "daily_loss_limit"
        if opportunity["profit_percent"] <= 0:
            return False, "nonpositive_expected_result"
        if opportunity["book_age_ms"] > 3000:
            return False, "stale_quotes"
        profile = RISK_PROFILES[self.risk_level]
        capital = self.authorized_capital_usdt()
        if capital is None:
            return False, "usdt_ars_rate_required"
        exposure = capital * profile["max_exposure"] / Decimal("100")
        if exposure <= 0 or opportunity["liquidity_source_amount"] < exposure:
            return False, "insufficient_liquidity"
        final_amount, preview_error = self.strategy.preview_execution(opportunity, exposure, self.scanner.books)
        if final_amount is None:
            return False, preview_error
        estimated_percent = (final_amount / exposure - Decimal("1")) * Decimal("100")
        if estimated_percent <= 0 or estimated_percent < profile["min_profit"]:
            return False, "net_profit_below_threshold"
        opportunity["profit_percent"] = estimated_percent
        opportunity["final_amount"] = final_amount
        return True, None

    @staticmethod
    def _quantity_for_symbol(amount: Decimal, symbol: dict) -> Decimal:
        filters = {item["filterType"]: item for item in symbol.get("filters", [])}
        lot = filters.get("LOT_SIZE") or filters.get("MARKET_LOT_SIZE")
        if not lot:
            return amount
        step = Decimal(lot.get("stepSize", "0") or "0")
        minimum = Decimal(lot.get("minQty", "0") or "0")
        if step <= 0:
            return amount.quantize(Decimal("0.00000001"), rounding=ROUND_DOWN)
        quantity = (amount // step) * step
        if quantity < minimum:
            raise ValueError("Cantidad inferior al minimo del mercado")
        return quantity

    def _commission_usdt(self, asset: str, quantity: Decimal) -> Decimal:
        if asset == "USDT":
            return quantity
        book = self.scanner.books.get(f"{asset}USDT")
        if not book or book.bid <= 0 or time.monotonic() - book.received_at > 3:
            raise RuntimeError(f"No se puede valorar la comisión en {asset}.")
        return quantity * book.bid

    async def execute_cycle(self, opportunity: dict[str, Any]) -> None:
        """Submit a single sequential Testnet cycle; unknown outcomes always require reconciliation."""
        async with self._execution_lock:
            approved, reason = self.risk_decision(opportunity)
            if not approved:
                return
            capital = self.authorized_capital_usdt()
            assert capital is not None
            amount = capital * RISK_PROFILES[self.risk_level]["max_exposure"] / Decimal("100")
            cycle = ExecutionCycle(route=tuple(opportunity["assets"]), initial_amount=str(amount))
            self.database.cycle(cycle.id, cycle.state, list(cycle.route), str(amount))
            order_issue = None
            external_commissions_usdt = Decimal("0")
            try:
                for index, leg in enumerate(opportunity["legs"]):
                    symbol = self.strategy.symbols[leg["symbol"]]
                    side = leg["side"]
                    client_order_id = f"bfai_{cycle.id[:16]}_{index}"
                    submitted = (CycleState.FIRST_ORDER_SUBMITTED, CycleState.SECOND_ORDER_SUBMITTED, CycleState.THIRD_ORDER_SUBMITTED)[index]
                    filled = (CycleState.FIRST_ORDER_FILLED, CycleState.SECOND_ORDER_FILLED, CycleState.COMPLETED)[index]
                    cycle.transition(submitted)
                    self.database.cycle(cycle.id, cycle.state, list(cycle.route), cycle.initial_amount)
                    requested = amount if side == "BUY" else self._quantity_for_symbol(amount, symbol)
                    self.database.order(cycle.id, client_order_id, leg["symbol"], side, "submitted", str(requested))
                    if side == "BUY":
                        order = await self.exchange.market_buy(leg["symbol"], requested, client_order_id)
                    else:
                        order = await self.exchange.market_sell(leg["symbol"], requested, client_order_id)
                    status = order.get("status") or "UNKNOWN"
                    exchange_id = order.get("orderId")
                    self.database.order(cycle.id, client_order_id, leg["symbol"], side, status.lower(), str(requested), order.get("executedQty"), str(exchange_id) if exchange_id is not None else None)
                    if status != "FILLED":
                        order_issue = f"Orden {index + 1}: {side} {leg['symbol']} {status}; ejecutado: {order.get('executedQty', '?')}; referencia: {client_order_id}"
                        raise RuntimeError(order_issue)
                    amount = Decimal(order["executedQty"] if side == "BUY" else order["cummulativeQuoteQty"])
                    received_asset = symbol["baseAsset"] if side == "BUY" else symbol["quoteAsset"]
                    fills = order.get("fills")
                    if not isinstance(fills, list) or not fills:
                        raise RuntimeError("Orden confirmada sin detalle de comisiones; requiere conciliacion.")
                    for fill in fills:
                        fee = Decimal(str(fill.get("commission", "0")))
                        fee_asset = fill.get("commissionAsset")
                        if fee <= 0:
                            continue
                        if fee_asset == received_asset:
                            amount -= fee
                        else:
                            external_commissions_usdt += self._commission_usdt(fee_asset, fee)
                    if amount <= 0:
                        raise RuntimeError("Comisiones superiores al importe recibido.")
                    if index == 2:
                        amount -= external_commissions_usdt
                        if amount <= 0:
                            raise RuntimeError("El resultado neto de comisiones no es positivo.")
                    cycle.transition(filled)
                    self.database.cycle(cycle.id, cycle.state, list(cycle.route), cycle.initial_amount, str(amount))
                self.database.event("INFO", "cycle_completed", cycle.id)
                try:
                    await self.refresh_balances()
                except Exception as balance_error:
                    self.last_error = type(balance_error).__name__
                    self.database.event("WARNING", "cycle_balance_refresh_failed", self.last_error)
            except Exception as error:
                # No reversal is sent automatically: balances must be reconciled before handling a residual asset.
                cycle.state = CycleState.RECONCILIATION_REQUIRED
                cycle.error = order_issue or type(error).__name__
                self.status = "paused"
                self.database.set_state("status", self.status)
                self.database.cycle(cycle.id, cycle.state, list(cycle.route), cycle.initial_amount, str(amount), cycle.error)
                self.database.event("ERROR", "cycle_reconciliation_required", cycle.error)
                await self.refresh_balances()

    async def refresh_balances(self) -> None:
        if self.settings.trading_mode != "testnet":
            return
        account = await self.exchange.account()
        self.balances = {
            item["asset"]: {"free": item["free"], "locked": item["locked"]}
            for item in account["balances"]
            if Decimal(item["free"]) > 0 or Decimal(item["locked"]) > 0
        }
        self.last_balance_at = datetime.now(UTC).isoformat()
        self.database.set_state("balances", self.balances)
        self.database.set_state("last_balance_at", self.last_balance_at)

    def command(self, name: str) -> str:
        if name == "start":
            if self.emergency_stop:
                raise ValueError("La parada de emergencia debe restablecerse antes de iniciar.")
            self.status = "running"
            self.started_at = self.started_at or datetime.now(UTC).isoformat()
        elif name == "pause":
            self.status = "paused"
        elif name == "resume":
            if self.emergency_stop:
                raise ValueError("La parada de emergencia esta activa.")
            self.status = "running"
        elif name == "stop":
            self.status = "stopped"
        elif name == "emergency_stop":
            self.emergency_stop = True
            self.status = "emergency_stopped"
        elif name == "reset_emergency_stop":
            self.emergency_stop = False
            self.status = "paused"
        else:
            raise ValueError("Comando no permitido")
        self.database.set_state("status", self.status)
        self.database.set_state("emergency_stop", self.emergency_stop)
        self.database.set_state("started_at", self.started_at)
        self.database.event("WARNING" if "emergency" in name else "INFO", "command", name)
        return self.status

    async def test_order(self, symbol: str, quote_amount: Decimal) -> dict:
        if self.settings.trading_mode != "testnet":
            raise ValueError("La orden de prueba solo esta disponible en modo testnet.")
        if quote_amount <= 0 or quote_amount > Decimal("25"):
            raise ValueError("La orden de prueba debe ser mayor que cero y no superar 25 USDT.")
        result = await self.exchange.market_buy(symbol.upper(), quote_amount)
        await self.refresh_balances()
        self.database.event("WARNING", "test_order", f"{symbol.upper()} {result.get('orderId', 'unknown')}")
        return {key: result.get(key) for key in ("symbol", "orderId", "clientOrderId", "status", "executedQty", "cummulativeQuoteQty")}

    def state(self) -> dict[str, Any]:
        rss_kib = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        experiment = self.experiment_result()
        initial = self.settings.operating_capital_usdt
        virtual_balance = max(Decimal("0"), initial + experiment["pnl"]) if initial is not None else None
        relevant_assets = {"USDT", "BTC", "ETH", "BNB", "SOL", "USDC", "ARS"}
        balance_summary = {asset: balance for asset, balance in self.balances.items() if asset in relevant_assets}
        return {
            "mode": self.settings.trading_mode,
            "status": self.status,
            "emergency_stop": self.emergency_stop,
            "auto_execute": self.settings.auto_execute,
            "risk": self.risk_profile(),
            "live_trading": False,
            "started_at": self.started_at,
            "binance": {"connected": self.scanner.connected, "last_error": self.scanner.last_error, "symbols": len(self.strategy.symbols), "fresh_books": self.scanner.fresh_book_count()},
            "capital": {
                "initial_ars": str(self.settings.initial_capital_ars),
                "usdt_ars_rate": str(self.settings.usdt_ars_rate) if self.settings.usdt_ars_rate else None,
                "authorized_usdt": str(self.authorized_capital_usdt()) if self.authorized_capital_usdt() is not None else None,
                "available_usdt": str(virtual_balance) if virtual_balance is not None else None,
                "testnet_account_available_usdt": self.balances.get("USDT", {}).get("free"),
                "experiment_started_at": self.experiment_started_at,
                "experiment_initial_usdt": str(initial) if initial is not None else None,
                "virtual_capital": True,
                "reserve_usdt": "0",
                "realized_pnl_usdt": None,
                "gross_cycle_pnl_usdt": str(experiment["pnl"]),
                "gross_cycle_gains_usdt": str(experiment["gains"]),
                "gross_cycle_losses_usdt": str(experiment["losses"]),
                "completed_cycles": experiment["count"],
                "pnl_note": "Experimento de 50.000 ARS: importes ejecutados en Testnet con comisiones informadas por Binance; no incluye valor de saldos residuales.",
            },
            "balances": {"asset_count": len(self.balances), "relevant": balance_summary},
            "commission": self.commissions,
            "agents": {
                "market_scanner": "running" if self.scanner.connected else "reconnecting",
                "strategy_engine": "running" if self._supervisor and not self._supervisor.done() else "stopped",
                "risk_manager": "active",
                "trade_executor": "blocked" if not self.settings.auto_execute else "armed_testnet_only",
                "ai_analyst": "statistical_only",
                "financial_auditor": "active",
                "supervisor": "running" if self._supervisor and not self._supervisor.done() else "stopped",
            },
            "metrics": {"rss_kib": rss_kib, "last_balance_at": self.last_balance_at, "opportunities": len(self.opportunities)},
        }
