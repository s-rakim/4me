"""HTTP + WebSocket API that the Android and desktop apps talk to."""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import os
import uuid
from collections import OrderedDict
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, StrictBool
from pydantic_ai.capabilities import WebSearch
from pydantic_ai.messages import ModelMessage, ModelRequest, UserPromptPart

from . import config, telemetry
from .agent import BuddyDeps, ModelConfigError, buddy, build_model, load_mcp
from .audit import AuditLog
from .hub import Client, DeviceKind, Hub
from .settings import SettingsStore, SettingsUpdate
from .workspace import Workspace

log = logging.getLogger("buddy")

AUTH_TIMEOUT = 10
HISTORY_LIMIT = 60
MAX_SESSIONS = 50

# Tailscale's address ranges plus loopback. Anything else is turned away even
# with the right key, unless you add it to BUDDY_TRUSTED_NETWORKS (comma-separated CIDRs,
# e.g. a ZeroTier subnet).
DEFAULT_NETWORKS = ["100.64.0.0/10", "fd7a:115c:a1e0::/48", "127.0.0.0/8", "::1/128"]


# The desktop app's web view loads from these origins and calls the API cross-origin.
DESKTOP_ORIGINS = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]


def trusted_networks() -> list[ipaddress._BaseNetwork]:
    extra = [n.strip() for n in os.environ.get("BUDDY_TRUSTED_NETWORKS", "").split(",") if n.strip()]
    return [ipaddress.ip_network(n) for n in DEFAULT_NETWORKS + extra]


@dataclass
class Session:
    messages: list[ModelMessage] = field(default_factory=list)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


def trim_history(messages: list[ModelMessage], limit: int = HISTORY_LIMIT) -> list[ModelMessage]:
    """Keep the tail of the conversation, starting on a user turn so tool calls stay paired."""
    if len(messages) <= limit:
        return messages
    for i in range(len(messages) - limit, len(messages)):
        m = messages[i]
        if isinstance(m, ModelRequest) and any(isinstance(p, UserPromptPart) for p in m.parts):
            return messages[i:]
    return []


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=20_000)
    source_device: DeviceKind = "android"
    device_name: str = Field(default="", max_length=60)
    session_id: str | None = Field(default=None, max_length=64)


class ApprovalDecision(BaseModel):
    approval_id: str
    approved: StrictBool  # JSON true/false only; "yes", 1 or "true" are refused


class AuthMessage(BaseModel):
    type: Literal["AUTH"]
    key: str
    device: DeviceKind
    name: str = Field(default="", max_length=60)


def create_app(
    data_dir: Path | None = None,
    auth_key: str | None = None,
    workspace: Workspace | None = None,
    toolsets: list | None = None,
) -> FastAPI:
    data_dir = data_dir or config.DATA_DIR
    key = auth_key or config.load_auth_key()[0]
    networks = trusted_networks()
    store = SettingsStore(data_dir / "settings.json")
    audit = AuditLog(data_dir / "audit.sqlite3")
    hub = Hub(audit)
    google = workspace or Workspace(data_dir / "google_token.json")
    sessions: OrderedDict[str, Session] = OrderedDict()
    code_dir = str(Path(__file__).resolve().parent.parent)
    protected = (str(data_dir.resolve()), code_dir)
    mcp_live: list = []

    if toolsets is None:
        try:
            toolsets = load_mcp(data_dir / "mcp.json")
        except (OSError, ValueError) as e:
            log.error("mcp.json couldn't be loaded, carrying on without MCP: %s", e)
            audit.write("mcp_error", None, error=str(e))
            toolsets = []

    def mcp_name(ts) -> str:
        return getattr(getattr(ts, "wrapped", None), "prefix", None) or ts.label

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        audit.write("server_started")
        async with AsyncExitStack() as stack:
            # Start each MCP server once and keep it running. One that won't
            # start is left out rather than taking Buddy down with it.
            for ts in toolsets:
                try:
                    await stack.enter_async_context(ts)
                    mcp_live.append(ts)
                except Exception as e:
                    log.error("MCP server %s didn't start: %s", mcp_name(ts), e)
                    audit.write("mcp_error", mcp_name(ts), error=repr(e))
            yield

    app = FastAPI(title="Buddy", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None)
    extra_origins = [o.strip() for o in os.environ.get("BUDDY_CORS_ORIGINS", "").split(",") if o.strip()]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=DESKTOP_ORIGINS + extra_origins,
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type"],
    )
    app.state.hub = hub
    app.state.store = store
    app.state.audit = audit

    def allowed_ip(host: str | None) -> bool:
        if host in (None, "testclient"):
            return host == "testclient"
        try:
            ip = ipaddress.ip_address(host)
        except ValueError:
            return False
        return any(ip in n for n in networks)

    async def require_key(request: Request) -> None:
        if not allowed_ip(request.client.host if request.client else None):
            raise HTTPException(403, "Not on the tailnet")
        header = request.headers.get("authorization", "")
        token = header[7:] if header.lower().startswith("bearer ") else None
        if not config.key_matches(token, key):
            raise HTTPException(401, "Wrong or missing auth key", headers={"WWW-Authenticate": "Bearer"})

    authed = [Depends(require_key)]

    @app.get("/health")
    async def health():
        return {"ok": True, "name": "Buddy"}

    @app.get("/settings", dependencies=authed)
    async def get_settings():
        return store.current.public_view()

    @app.post("/settings", dependencies=authed)
    async def update_settings(patch: SettingsUpdate):
        new = store.update(patch)
        try:
            build_model(new)
            model_ok, model_error = True, None
        except ModelConfigError as e:
            model_ok, model_error = False, str(e)
        audit.write("settings_changed", None, fields=sorted(patch.model_dump(exclude_unset=True)))
        return {"status": "saved", "model_ready": model_ok, "model_error": model_error, **new.public_view()}

    @app.post("/chat", dependencies=authed)
    async def chat(req: ChatRequest):
        settings = store.current
        try:
            model = build_model(settings)
        except ModelConfigError as e:
            raise HTTPException(400, str(e))
        session_id = req.session_id or uuid.uuid4().hex
        session = sessions.setdefault(session_id, Session())
        sessions.move_to_end(session_id)
        while len(sessions) > MAX_SESSIONS:  # forget the oldest idle conversation
            oldest = next((k for k, v in sessions.items() if not v.lock.locked() and k != session_id), None)
            if oldest is None:
                break
            sessions.pop(oldest)
        deps = BuddyDeps(
            hub=hub,
            settings=settings,
            source_device=req.source_device,
            source_name=req.device_name or req.source_device,
            workspace=google,
            protected_paths=protected,
        )
        caps = [WebSearch()] if settings.web_search else None
        async with session.lock:
            try:
                result = await buddy.run(
                    req.message, model=model, deps=deps,
                    message_history=session.messages or None, capabilities=caps,
                    toolsets=mcp_live or None,
                )
            except Exception as e:  # provider/network errors: report, don't crash
                audit.write("chat_error", session_id, error=repr(e))
                raise HTTPException(502, f"The model call failed: {e}")
            session.messages = trim_history(result.all_messages())
        return {"reply": result.output, "session_id": session_id}

    @app.post("/chat/reset", dependencies=authed)
    async def reset_chat(session_id: str):
        sessions.pop(session_id, None)
        return {"status": "cleared"}

    @app.get("/approvals", dependencies=authed)
    async def list_approvals():
        return [p.model_dump() for p in hub.pending.values()]

    @app.post("/approve", dependencies=authed)
    async def approve(decision: ApprovalDecision, request: Request):
        by = f"http:{request.client.host if request.client else '?'}"
        if not await hub.resolve(decision.approval_id, decision.approved, by=by):
            raise HTTPException(404, "That approval has expired or was already answered")
        return {"status": "resolved", "approved": decision.approved}

    @app.get("/telemetry", dependencies=authed)
    async def get_telemetry():
        return {**await telemetry.snapshot(), "devices": len(hub.clients), "google_connected": google.connected,
                "pending_approvals": len(hub.pending), "mcp_servers": [mcp_name(t) for t in mcp_live]}

    @app.get("/devices", dependencies=authed)
    async def devices():
        return hub.online_devices()

    @app.get("/audit", dependencies=authed)
    async def audit_log(limit: int = 100):
        return audit.recent(min(max(limit, 1), 1000))

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket):
        if not allowed_ip(ws.client.host if ws.client else None):
            await ws.close(code=4403)
            return
        await ws.accept()
        # The key goes in the first message, not the URL, so it never lands in logs.
        try:
            raw = await asyncio.wait_for(ws.receive_json(), timeout=AUTH_TIMEOUT)
            auth = AuthMessage.model_validate(raw)
        except Exception:
            await ws.close(code=4401, reason="Send AUTH first")
            return
        if not config.key_matches(auth.key, key):
            audit.write("auth_failed", None, host=ws.client.host if ws.client else None)
            await ws.close(code=4401, reason="Wrong auth key")
            return

        client = Client(ws=ws, device=auth.device, name=auth.name or auth.device)
        await hub.add(client)
        await ws.send_json({
            "type": "AUTH_OK",
            "client_id": client.client_id,
            "pending": [p.model_dump() for p in hub.pending.values()],
        })
        try:
            while True:
                try:
                    msg = await ws.receive_json()
                except (ValueError, KeyError):  # not JSON, or a binary frame: ignore it, keep the line open
                    continue
                kind = msg.get("type") if isinstance(msg, dict) else None
                if kind == "APPROVAL_DECISION":
                    await hub.resolve(str(msg.get("approval_id")), msg.get("approved") is True,
                                      by=f"{client.name} ({client.device})")
                elif kind == "DEVICE_ACTION_RESULT":
                    hub.action_result(str(msg.get("action_id")), {
                        "ok": msg.get("ok") is True,
                        "detail": str(msg.get("detail", ""))[:2000],
                    }, sender=client)
                elif kind == "PING":
                    await ws.send_json({"type": "PONG"})
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            hub.remove(client)

    return app
