import time
import unittest
from decimal import Decimal
from types import SimpleNamespace

from backend.strategy import Book, TriangularStrategy
from backend.binance import BinanceSpotTestnet
from backend.execution import CycleState, ExecutionCycle
from backend.service import BotService


class TriangularStrategyTests(unittest.TestCase):
    def test_uses_bid_ask_and_costs_for_cycle(self):
        strategy = TriangularStrategy(Decimal("0.001"))
        strategy.symbols = {
            "BTCUSDT": {"symbol": "BTCUSDT", "baseAsset": "BTC", "quoteAsset": "USDT"},
            "ETHBTC": {"symbol": "ETHBTC", "baseAsset": "ETH", "quoteAsset": "BTC"},
            "ETHUSDT": {"symbol": "ETHUSDT", "baseAsset": "ETH", "quoteAsset": "USDT"},
        }
        now = time.monotonic()
        books = {
            "BTCUSDT": Book("BTCUSDT", Decimal("100"), Decimal("101"), Decimal("10"), Decimal("10"), now),
            "ETHBTC": Book("ETHBTC", Decimal("2"), Decimal("2.1"), Decimal("10"), Decimal("10"), now),
            "ETHUSDT": Book("ETHUSDT", Decimal("205"), Decimal("206"), Decimal("10"), Decimal("10"), now),
        }
        opportunities = strategy.evaluate(books, Decimal("1000"))
        self.assertTrue(opportunities)
        route = next(item for item in opportunities if item["assets"] == ("USDT", "BTC", "ETH", "USDT"))
        self.assertEqual(route["legs"][0]["side"], "BUY")
        self.assertGreater(route["cost_percent"], 0)
        self.assertLess(route["final_amount"], Decimal("1000") * Decimal("205") / Decimal("101") / Decimal("2.1"))

    def test_cycle_rejects_skipping_order_states(self):
        cycle = ExecutionCycle(("USDT", "BTC", "ETH", "USDT"), "10")
        with self.assertRaises(ValueError):
            cycle.transition(CycleState.COMPLETED)
        cycle.transition(CycleState.FIRST_ORDER_SUBMITTED)
        cycle.transition(CycleState.FIRST_ORDER_FILLED)
        self.assertEqual(cycle.state, CycleState.FIRST_ORDER_FILLED)

    def test_risk_level_five_is_testnet_experimental(self):
        database = SimpleNamespace(set_state=lambda *_: None, event=lambda *_: None)
        service = BotService.__new__(BotService)
        service.database = database
        service.settings = SimpleNamespace(trading_mode="testnet")
        service.risk_level = 2

        profile = service.set_risk_level(5)

        self.assertEqual(profile["level"], 5)
        self.assertTrue(profile["allows_estimated_loss"])
        self.assertEqual(profile["min_net_profit_percent"], "-0.40")

    def test_quantity_for_symbol_handles_zero_step(self):
        symbol = {"filters": [{"filterType": "MARKET_LOT_SIZE", "stepSize": "0.00000000", "minQty": "0.00000000"}]}

        quantity = BotService._quantity_for_symbol(Decimal("10.123456789"), symbol)

        self.assertEqual(quantity, Decimal("10.12345678"))

    def test_quantity_for_symbol_floors_to_step(self):
        symbol = {"filters": [{"filterType": "LOT_SIZE", "stepSize": "0.00000100", "minQty": "0.00000100"}]}

        quantity = BotService._quantity_for_symbol(Decimal("0.00025925"), symbol)

        self.assertEqual(quantity, Decimal("0.00025900"))

    def test_liquidity_is_converted_to_usdt(self):
        strategy = TriangularStrategy(Decimal("0.001"))
        strategy.symbols = {
            "BTCUSDT": {"symbol": "BTCUSDT", "baseAsset": "BTC", "quoteAsset": "USDT"},
            "ETHBTC": {"symbol": "ETHBTC", "baseAsset": "ETH", "quoteAsset": "BTC"},
            "ETHUSDT": {"symbol": "ETHUSDT", "baseAsset": "ETH", "quoteAsset": "USDT"},
        }
        now = time.monotonic()
        books = {
            "BTCUSDT": Book("BTCUSDT", Decimal("100"), Decimal("100"), Decimal("10"), Decimal("10"), now),
            "ETHBTC": Book("ETHBTC", Decimal("2"), Decimal("2"), Decimal("0.5"), Decimal("0.5"), now),
            "ETHUSDT": Book("ETHUSDT", Decimal("205"), Decimal("205"), Decimal("10"), Decimal("10"), now),
        }
        opportunities = strategy.evaluate(books, Decimal("1000"))
        self.assertTrue(opportunities)
        route = next(item for item in opportunities if item["assets"] == ("USDT", "BTC", "ETH", "USDT"))
        self.assertGreater(route["liquidity_source_amount"], Decimal("50"))
        self.assertLess(route["liquidity_source_amount"], Decimal("200"))


class BinanceOrderFormattingTests(unittest.IsolatedAsyncioTestCase):
    async def test_market_orders_quantize_decimal_amounts(self):
        exchange = BinanceSpotTestnet.__new__(BinanceSpotTestnet)
        captured = []

        async def fake_request(method, endpoint, params=None, signed=False):
            captured.append(params)
            return {}

        exchange._request = fake_request
        await exchange.market_buy("BNBUSDT", Decimal("15.64680773828523504634584452"), "buy")
        await exchange.market_sell("BNBUSDT", Decimal("0.123456789123"), "sell")

        self.assertEqual(captured[0]["quoteOrderQty"], "15.64680773")
        self.assertEqual(captured[1]["quantity"], "0.12345678")


if __name__ == "__main__":
    unittest.main()
