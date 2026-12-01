from __future__ import annotations

import time
from dataclasses import dataclass
from decimal import Decimal, ROUND_DOWN, getcontext

getcontext().prec = 28


@dataclass(frozen=True)
class Book:
    symbol: str
    bid: Decimal
    ask: Decimal
    bid_qty: Decimal
    ask_qty: Decimal
    received_at: float


@dataclass(frozen=True)
class Edge:
    source: str
    target: str
    symbol: str
    side: str
    rate: Decimal
    available_source: Decimal


class TriangularStrategy:
    def __init__(self, fee_and_slippage_rate: Decimal) -> None:
        self.cost = fee_and_slippage_rate
        self.symbols: dict[str, dict] = {}

    def load_symbols(self, exchange_info: dict, allowed_symbols: tuple[str, ...]) -> None:
        self.symbols = {
            item["symbol"]: item for item in exchange_info["symbols"]
            if item["status"] == "TRADING" and item["symbol"] in allowed_symbols
        }

    def _edges(self, books: dict[str, Book]) -> list[Edge]:
        edges: list[Edge] = []
        cost_multiplier = Decimal("1") - self.cost
        for symbol, metadata in self.symbols.items():
            book = books.get(symbol)
            if not book or book.bid <= 0 or book.ask <= 0:
                continue
            base, quote = metadata["baseAsset"], metadata["quoteAsset"]
            edges.append(Edge(base, quote, symbol, "SELL", book.bid * cost_multiplier, book.bid_qty))
            edges.append(Edge(quote, base, symbol, "BUY", cost_multiplier / book.ask, book.ask_qty * book.ask))
        return edges

    def preview_execution(self, opportunity: dict, capital: Decimal, books: dict[str, Book]) -> tuple[Decimal | None, str | None]:
        """Conservative top-of-book check at the size that would actually be ordered.

        This is a pre-trade estimate, not a promise of a fill or real-world profit.
        """
        if capital <= 0 or not Decimal("0") <= self.cost < Decimal("1"):
            return None, "invalid_trade_size_or_cost"
        amount = capital
        now = time.monotonic()
        for leg in opportunity["legs"]:
            metadata = self.symbols.get(leg["symbol"])
            book = books.get(leg["symbol"])
            if not metadata or not book or now - book.received_at > 3:
                return None, "missing_or_stale_book"
            filters = {item["filterType"]: item for item in metadata.get("filters", [])}
            lot = filters.get("LOT_SIZE") or filters.get("MARKET_LOT_SIZE") or {}
            step = Decimal(lot.get("stepSize", "0") or "0")
            min_qty = Decimal(lot.get("minQty", "0") or "0")
            min_notional = max(
                Decimal(filters.get("MIN_NOTIONAL", {}).get("minNotional", "0") or "0"),
                Decimal(filters.get("NOTIONAL", {}).get("minNotional", "0") or "0"),
            )
            if leg["side"] == "BUY":
                if book.ask <= 0 or book.ask_qty <= 0:
                    return None, "invalid_ask"
                quantity = amount / book.ask
                if quantity > book.ask_qty / 4:
                    return None, "top_book_liquidity"
                notional = amount
                next_amount = quantity * (Decimal("1") - self.cost)
            else:
                if book.bid <= 0 or book.bid_qty <= 0:
                    return None, "invalid_bid"
                quantity = (amount // step) * step if step > 0 else amount.quantize(Decimal("0.00000001"), rounding=ROUND_DOWN)
                if quantity > book.bid_qty / 4:
                    return None, "top_book_liquidity"
                notional = quantity * book.bid
                next_amount = notional * (Decimal("1") - self.cost)
            if quantity < min_qty or quantity <= 0:
                return None, "minimum_quantity"
            if notional < min_notional:
                return None, "minimum_notional"
            amount = next_amount
        return amount, None

    def evaluate(self, books: dict[str, Book], capital: Decimal, base_asset: str = "USDT") -> list[dict]:
        if capital <= 0:
            return []
        now = time.monotonic()
        edges = self._edges(books)
        by_source: dict[str, list[Edge]] = {}
        for edge in edges:
            if now - books[edge.symbol].received_at <= 3:
                by_source.setdefault(edge.source, []).append(edge)
        results: list[dict] = []
        seen: set[tuple[str, ...]] = set()
        for first in by_source.get(base_asset, []):
            for second in by_source.get(first.target, []):
                if second.target == base_asset:
                    continue
                for third in by_source.get(second.target, []):
                    if third.target != base_asset:
                        continue
                    assets = (base_asset, first.target, second.target, base_asset)
                    if assets in seen or len(set(assets[:-1])) != 3:
                        continue
                    seen.add(assets)
                    amount_one = capital * first.rate
                    amount_two = amount_one * second.rate
                    final = amount_two * third.rate
                    profit_pct = ((final / capital) - Decimal("1")) * Decimal("100")
                    if first.rate <= 0 or second.rate <= 0:
                        continue
                    liquidity = min(
                        first.available_source,
                        second.available_source / first.rate,
                        third.available_source / (first.rate * second.rate),
                    )
                    results.append({
                        "assets": assets,
                        "legs": [edge.__dict__ for edge in (first, second, third)],
                        "initial_amount": capital,
                        "final_amount": final,
                        "profit_percent": profit_pct,
                        "liquidity_source_amount": liquidity,
                        "book_age_ms": max((now - books[edge.symbol].received_at) * 1000 for edge in (first, second, third)),
                        "cost_percent": self.cost * Decimal("300"),
                    })
        return sorted(results, key=lambda item: item["profit_percent"], reverse=True)
