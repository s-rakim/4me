"""Connected devices, the approval gate, and device-action dispatch.

Every action Buddy wants to take goes through `request_approval`. The card is
pushed to every connected device; the first Approve/Deny wins and the other
devices are told to dismiss their copy. If no device is connected the request
is refused straight away instead of hanging.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Literal, Protocol

from pydantic import BaseModel

from .audit import AuditLog

DeviceKind = Literal["android", "windows", "linux"]
Risk = Literal["low", "medium", "high"]


class Sendable(Protocol):
    async def send_json(self, data: Any) -> None: ...


@dataclass(eq=False)
class Client:
    ws: Sendable
    device: DeviceKind
    name: str
    client_id: str = field(default_factory=lambda: uuid.uuid4().hex[:8])


class PendingApproval(BaseModel):
    approval_id: str
    action_type: str
    summary: str
    command_or_payload: str
    risk_level: Risk
    requested_from: str
    created_at: float
    expires_at: float
    # Screen control: the screenshot Buddy is aiming at, with numbered marks
    # where each click will land. Shown on the card, kept out of the audit log.
    visual: dict | None = None


class Decision(str, Enum):
    APPROVED = "approved"
    DENIED = "denied"
    TIMED_OUT = "timed_out"
    NO_DEVICE = "no_device"


class Hub:
    def __init__(self, audit: AuditLog):
        self.audit = audit
        self.clients: list[Client] = []
        self.pending: dict[str, PendingApproval] = {}
        self._approval_futures: dict[str, asyncio.Future[bool]] = {}
        self._action_futures: dict[str, tuple[asyncio.Future[dict], Client]] = {}
        # The last screenshot from each kind of device: what Buddy aims by.
        self.screens: dict[str, dict] = {}

    # ---- connections -------------------------------------------------
    async def add(self, client: Client) -> None:
        self.clients.append(client)
        self.audit.write("device_connected", client.client_id, device=client.device, name=client.name)

    def remove(self, client: Client) -> None:
        if client in self.clients:
            self.clients.remove(client)
            self.audit.write("device_disconnected", client.client_id, device=client.device, name=client.name)

    def online_devices(self) -> list[dict]:
        return [{"client_id": c.client_id, "device": c.device, "name": c.name} for c in self.clients]

    async def _send(self, clients: list[Client], message: dict) -> int:
        delivered = 0
        for c in list(clients):
            try:
                await c.ws.send_json(message)
                delivered += 1
            except Exception:
                self.remove(c)
        return delivered

    async def broadcast(self, message: dict) -> int:
        return await self._send(self.clients, message)

    # ---- approvals ---------------------------------------------------
    async def request_approval(
        self,
        action_type: str,
        summary: str,
        payload: str,
        risk: Risk,
        requested_from: str,
        timeout: float,
        visual: dict | None = None,
    ) -> Decision:
        approval_id = uuid.uuid4().hex[:12]
        now = time.time()
        item = PendingApproval(
            approval_id=approval_id,
            action_type=action_type,
            summary=summary,
            command_or_payload=payload,
            risk_level=risk,
            requested_from=requested_from,
            created_at=now,
            expires_at=now + timeout,
            visual=visual,
        )
        self.audit.write("approval_requested", approval_id, **item.model_dump(exclude={"visual"}))

        if not self.clients:
            self.audit.write("approval_result", approval_id, decision=Decision.NO_DEVICE.value)
            return Decision.NO_DEVICE

        fut: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
        self.pending[approval_id] = item
        self._approval_futures[approval_id] = fut
        await self.broadcast({"type": "APPROVAL_REQUIRED", "data": item.model_dump()})

        try:
            approved = await asyncio.wait_for(fut, timeout=timeout)
            decision = Decision.APPROVED if approved else Decision.DENIED
        except asyncio.CancelledError:
            # The request went away (server shutting down, say). Take the card
            # off everyone's screen so nobody approves something that won't run.
            self.audit.write("approval_result", approval_id, decision="cancelled")
            try:
                await self.broadcast(
                    {"type": "APPROVAL_RESOLVED", "approval_id": approval_id, "approved": False, "reason": "cancelled"}
                )
            finally:
                raise
        except asyncio.TimeoutError:
            decision = Decision.TIMED_OUT
            await self.broadcast(
                {"type": "APPROVAL_RESOLVED", "approval_id": approval_id, "approved": False, "reason": "timed_out"}
            )
            self.audit.write("approval_result", approval_id, decision=decision.value)
        finally:
            self.pending.pop(approval_id, None)
            self._approval_futures.pop(approval_id, None)
        return decision

    async def resolve(self, approval_id: str, approved: bool, by: str) -> bool:
        """Only a real `True` approves. Anything else (including the string
        "false", which Python would call truthy) is a denial."""
        approved = approved is True
        fut = self._approval_futures.get(approval_id)
        if fut is None or fut.done():
            return False
        fut.set_result(approved)
        decision = Decision.APPROVED if approved else Decision.DENIED
        self.audit.write("approval_result", approval_id, decision=decision.value, by=by)
        await self.broadcast(
            {"type": "APPROVAL_RESOLVED", "approval_id": approval_id, "approved": bool(approved), "by": by}
        )
        return True

    # ---- device actions ----------------------------------------------
    def devices_of(self, kind: DeviceKind) -> list[Client]:
        return [c for c in self.clients if c.device == kind]

    async def dispatch_action(
        self, target: DeviceKind, action: str, parameters: dict, wait: float = 20.0
    ) -> dict:
        """Send an action to the newest connected device of that kind and wait for its result."""
        targets = self.devices_of(target)
        if not targets:
            return {"ok": False, "error": f"no {target} device is connected"}
        client = targets[-1]
        action_id = uuid.uuid4().hex[:12]
        fut: asyncio.Future[dict] = asyncio.get_running_loop().create_future()
        self._action_futures[action_id] = (fut, client)
        message = {
            "type": "EXECUTE_DEVICE_ACTION",
            "action_id": action_id,
            "target_device": target,
            "action": action,
            "parameters": parameters,
        }
        try:
            if not await self._send([client], message):
                return {"ok": False, "error": f"could not reach the {target} device"}
            try:
                result = await asyncio.wait_for(fut, timeout=wait)
            except asyncio.TimeoutError:
                result = {"ok": None, "error": "sent, but the device didn't report back in time"}
        finally:
            self._action_futures.pop(action_id, None)
        logged = {k: v for k, v in result.items() if k != "image"}
        if "image" in result:
            logged["image"] = f"<jpeg, {len(result['image'] or '') * 3 // 4} bytes>"
        self.audit.write("device_action", action_id, target=target, device=client.name, action=action,
                         parameters=parameters, result=logged)
        return result

    def action_result(self, action_id: str, result: dict, sender: Client | None = None) -> None:
        """Accept a result only from the device the action was sent to."""
        entry = self._action_futures.get(action_id)
        if entry is None:
            return
        fut, client = entry
        if sender is not None and sender is not client:
            self.audit.write("device_action_result_ignored", action_id, sender=sender.name, expected=client.name)
            return
        if not fut.done():
            fut.set_result(result)
