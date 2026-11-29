from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from uuid import uuid4


class CycleState(StrEnum):
    PLANNED = "planned"
    FIRST_ORDER_SUBMITTED = "first_order_submitted"
    FIRST_ORDER_FILLED = "first_order_filled"
    SECOND_ORDER_SUBMITTED = "second_order_submitted"
    SECOND_ORDER_FILLED = "second_order_filled"
    THIRD_ORDER_SUBMITTED = "third_order_submitted"
    COMPLETED = "completed"
    RECONCILIATION_REQUIRED = "reconciliation_required"
    RESIDUAL_POSITION = "residual_position"
    FAILED = "failed"


@dataclass
class ExecutionCycle:
    route: tuple[str, ...]
    initial_amount: str
    id: str = ""
    state: CycleState = CycleState.PLANNED
    error: str | None = None

    def __post_init__(self) -> None:
        if not self.id:
            self.id = uuid4().hex

    def transition(self, next_state: CycleState) -> None:
        allowed = {
            CycleState.PLANNED: {CycleState.FIRST_ORDER_SUBMITTED, CycleState.FAILED},
            CycleState.FIRST_ORDER_SUBMITTED: {CycleState.FIRST_ORDER_FILLED, CycleState.RECONCILIATION_REQUIRED},
            CycleState.FIRST_ORDER_FILLED: {CycleState.SECOND_ORDER_SUBMITTED, CycleState.RESIDUAL_POSITION},
            CycleState.SECOND_ORDER_SUBMITTED: {CycleState.SECOND_ORDER_FILLED, CycleState.RECONCILIATION_REQUIRED},
            CycleState.SECOND_ORDER_FILLED: {CycleState.THIRD_ORDER_SUBMITTED, CycleState.RESIDUAL_POSITION},
            CycleState.THIRD_ORDER_SUBMITTED: {CycleState.COMPLETED, CycleState.RECONCILIATION_REQUIRED},
        }
        if next_state not in allowed.get(self.state, set()):
            raise ValueError(f"Transicion invalida: {self.state} -> {next_state}")
        self.state = next_state
