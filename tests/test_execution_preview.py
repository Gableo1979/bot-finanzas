import time
import unittest
from decimal import Decimal

from backend.strategy import Book, TriangularStrategy


class ExecutionPreviewTests(unittest.TestCase):
    def setUp(self):
        self.strategy = TriangularStrategy(Decimal("0.001"))
        self.strategy.symbols = {
            "BTCUSDT": {"baseAsset": "BTC", "quoteAsset": "USDT", "filters": [{"filterType": "MIN_NOTIONAL", "minNotional": "5"}]},
            "ETHBTC": {"baseAsset": "ETH", "quoteAsset": "BTC", "filters": []},
            "ETHUSDT": {"baseAsset": "ETH", "quoteAsset": "USDT", "filters": [{"filterType": "LOT_SIZE", "stepSize": "0.01", "minQty": "0.01"}]},
        }
        now = time.monotonic()
        self.books = {
            "BTCUSDT": Book("BTCUSDT", Decimal("99"), Decimal("100"), Decimal("10"), Decimal("10"), now),
            "ETHBTC": Book("ETHBTC", Decimal("1.9"), Decimal("2"), Decimal("10"), Decimal("10"), now),
            "ETHUSDT": Book("ETHUSDT", Decimal("210"), Decimal("211"), Decimal("10"), Decimal("10"), now),
        }
        self.route = {"legs": [
            {"symbol": "BTCUSDT", "side": "BUY"},
            {"symbol": "ETHBTC", "side": "BUY"},
            {"symbol": "ETHUSDT", "side": "SELL"},
        ]}

    def test_accounts_for_rounding_of_the_last_market_order(self):
        final, reason = self.strategy.preview_execution(self.route, Decimal("20"), self.books)
        self.assertIsNone(reason)
        self.assertLess(final, Decimal("20"))

    def test_smaller_step_preserves_a_positive_estimate(self):
        self.strategy.symbols["ETHUSDT"]["filters"][0]["stepSize"] = "0.0001"
        final, reason = self.strategy.preview_execution(self.route, Decimal("20"), self.books)
        self.assertIsNone(reason)
        self.assertGreater(final, Decimal("20"))

    def test_rejects_order_below_minimum_notional(self):
        final, reason = self.strategy.preview_execution(self.route, Decimal("4"), self.books)
        self.assertIsNone(final)
        self.assertEqual(reason, "minimum_notional")

    def test_limits_use_of_visible_top_of_book(self):
        book = self.books["BTCUSDT"]
        self.books["BTCUSDT"] = Book(book.symbol, book.bid, book.ask, book.bid_qty, Decimal("0.5"), book.received_at)
        final, reason = self.strategy.preview_execution(self.route, Decimal("20"), self.books)
        self.assertIsNone(final)
        self.assertEqual(reason, "top_book_liquidity")


if __name__ == "__main__":
    unittest.main()
