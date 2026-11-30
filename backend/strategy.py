from __future__ import annotations

import time
from dataclasses import dataclass
from decimal import Decimal, getcontext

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
