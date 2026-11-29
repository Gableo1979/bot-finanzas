import time
import unittest
from decimal import Decimal

from backend.strategy import Book, TriangularStrategy
from backend.execution import CycleState, ExecutionCycle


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


if __name__ == "__main__":
    unittest.main()
