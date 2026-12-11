"""HTTP + WebSocket API that the Android and desktop apps talk to."""

from __future__ import annotations

import asyncio
import base64
import binascii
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
from pydantic_ai.messages import BinaryContent, ModelMessage, ModelRequest, UserPromptPart

from . import config, telemetry
from .agent import BuddyDeps, ModelConfigError, buddy, build_model, load_mcp
from .audit import AuditLog
from .dictation import Vocab, clean_word
from .ears import Ears, Heard, Listener, Transcribe, Typed
from .hub import Client, DeviceKind, Hub
from .live import LiveTalk
from .settings import SettingsStore, SettingsUpdate
from .workspace import Workspace

log = logging.getLogger("buddy")

AUTH_TIMEOUT = 10
HISTORY_LIMIT = 60
MAX_SESSIONS = 50
KEEP_SCREENSHOTS = 2  # older ones in a conversation are dropped: they're big and stale
MAX_AUDIO_CHUNK = 64_000
MAX_IMAGE = 8_000_000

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


def prune_images(messages: list[ModelMessage], keep: int = KEEP_SCREENSHOTS) -> list[ModelMessage]:
    """Keep only the newest few screenshots in the history sent to the model."""
    seen = 0
    for m in reversed(messages):
        if not isinstance(m, ModelRequest):
            continue
        for part in m.parts:
            if not isinstance(part, UserPromptPart) or isinstance(part.content, str):
                continue
            items = list(part.content)
            for i in range(len(items) - 1, -1, -1):
                if isinstance(items[i], BinaryContent) and items[i].is_image:
                    seen += 1
                    if seen > keep:
                        items[i] = "[an older screenshot was here]"
            part.content = items
    return messages


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=20_000)
    source_device: DeviceKind = "android"
    device_name: str = Field(default="", max_length=60)
    session_id: str | None = Field(default=None, max_length=64)


class ApprovalDecision(BaseModel):
    approval_id: str
    approved: StrictBool  # JSON true/false only; "yes", 1 or "true" are refused
    via: Literal["tap", "hold", "voice"] | None = None  # how you answered, for the audit log


class VocabUpdate(BaseModel):
    """Teach or unteach a word in Settings. One thing at a time is plenty."""
    word: str | None = Field(default=None, max_length=60)
    heard: str | None = Field(default=None, max_length=60)
    write: str | None = Field(default=None, max_length=60)
    forget_word: str | None = Field(default=None, max_length=60)
    forget_heard: str | None = Field(default=None, max_length=60)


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
    transcriber: Transcribe | None = None,
    live_factory=LiveTalk,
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
    ears = Ears(transcriber)
    vocab = Vocab(data_dir / "vocab.json")
    listeners: dict[str, Listener] = {}
    talks: dict[str, LiveTalk] = {}

    if toolsets is None:
        try:
            toolsets = load_mcp(data_dir / "mcp.json")
        except (OSError, ValueError) as e:
            log.error("mcp.json couldn't be loaded, carrying on without MCP: %s", e)
            audit.write("mcp_error", None, error=str(e))
            toolsets = []

    def mcp_name(ts) -> str:
        return getattr(getattr(ts, "wrapped", None), "prefix", None) or ts.label

    def voice_status() -> dict:
        s = store.current
        return {**ears.status(), "live": s.voice_live, "live_model": s.voice_live_model,
                "live_ready": bool(s.voice_live and s.gemini_api_key)}

    def configure_voice() -> None:
        s = store.current
        ears.configure(s.voice_model, s.huggingface_api_key, s.wake_word)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        audit.write("server_started")
        loop = asyncio.get_running_loop()
        # The model loads on a thread; tell every device when it's ready (or not).
        ears.on_change = lambda: loop.call_soon_threadsafe(
            lambda: asyncio.ensure_future(hub.broadcast({"type": "VOICE_STATE", **voice_status()})))
        configure_voice()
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
        configure_voice()
        await hub.broadcast({"type": "VOICE_STATE", **voice_status()})
        return {"status": "saved", "model_ready": model_ok, "model_error": model_error, **new.public_view()}

    async def run_chat(message: str, device: DeviceKind, name: str, session_id: str | None) -> tuple[str, str]:
        settings = store.current
        try:
            model = build_model(settings)
        except ModelConfigError as e:
            raise HTTPException(400, str(e))
        session_id = session_id or uuid.uuid4().hex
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
            source_device=device,
            source_name=name or device,
            workspace=google,
            protected_paths=protected,
            vocab=vocab,
        )
        caps = [WebSearch()] if settings.web_search else None
        async with session.lock:
            try:
                result = await buddy.run(
                    message, model=model, deps=deps,
                    message_history=session.messages or None, capabilities=caps,
                    toolsets=mcp_live or None,
                )
            except Exception as e:  # provider/network errors: report, don't crash
                audit.write("chat_error", session_id, error=repr(e))
                raise HTTPException(502, f"The model call failed: {e}")
            session.messages = prune_images(trim_history(result.all_messages()))
        return result.output, session_id

    @app.post("/chat", dependencies=authed)
    async def chat(req: ChatRequest):
        reply, session_id = await run_chat(req.message, req.source_device, req.device_name, req.session_id)
        return {"reply": reply, "session_id": session_id}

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
        if decision.via:
            by += f" by {decision.via}"
        if not await hub.resolve(decision.approval_id, decision.approved, by=by):
            raise HTTPException(404, "That approval has expired or was already answered")
        return {"status": "resolved", "approved": decision.approved}

    @app.get("/telemetry", dependencies=authed)
    async def get_telemetry():
        return {**await telemetry.snapshot(), "devices": len(hub.clients), "google_connected": google.connected,
                "pending_approvals": len(hub.pending), "mcp_servers": [mcp_name(t) for t in mcp_live],
                "voice": voice_status()}

    @app.get("/devices", dependencies=authed)
    async def devices():
        return hub.online_devices()

    @app.get("/vocab", dependencies=authed)
    async def get_vocab():
        return vocab.snapshot()

    @app.post("/vocab", dependencies=authed)
    async def update_vocab(u: VocabUpdate):
        if u.word is not None and not vocab.learn_word(u.word):
            raise HTTPException(400, "Words are letters and numbers, up to four words.")
        if (u.heard is None) != (u.write is None):
            raise HTTPException(400, "Give both what it hears and what to write.")
        if u.heard is not None and not vocab.learn_fix(u.heard, u.write or ""):
            raise HTTPException(400, "Both sides are plain words, up to four, and must differ.")
        if u.forget_word or u.forget_heard:
            vocab.forget(word=u.forget_word, heard=u.forget_heard)
        audit.write("vocab_changed", None, fields=sorted(u.model_dump(exclude_none=True)))
        return vocab.snapshot()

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
            "voice": voice_status(),
        })
        cid = client.client_id
        voice_session = f"voice-{client.device}-{client.name}"[:64]

        async def ask(request: str) -> str:
            try:
                reply, _ = await run_chat(request, client.device, client.name, voice_session)
                return reply
            except HTTPException as e:
                return f"Buddy couldn't do that: {e.detail}"

        def start_live(first_text: str | None) -> str | None:
            s = store.current
            if not s.voice_live:
                return "Live voice is turned off in Settings."
            if not s.gemini_api_key:
                return "Live voice needs a Gemini API key in Settings."
            if cid in talks:
                return None
            talk = live_factory(api_key=s.gemini_api_key, model=s.voice_live_model, voice=s.voice_name,
                                send=ws.send_json, ask=ask, on_end=lambda: talks.pop(cid, None),
                                words=vocab.top_words(60))
            talks[cid] = talk
            talk.start(first_text)
            audit.write("voice_live_started", cid, device=client.name)
            return None

        async def heard(h: Heard) -> None:
            dictating = cid in listeners and listeners[cid].dictating
            if h.wake and not dictating and store.current.voice_live and store.current.gemini_api_key and cid not in talks:
                start_live(h.text or None)
                return
            await ws.send_json({"type": "HEARD", "text": h.text, "wake": h.wake})

        def listener() -> Listener:
            if cid not in listeners:
                listeners[cid] = Listener(ears, cid, heard, vocab=vocab, on_typed=typed)
            return listeners[cid]

        async def typed(t: Typed) -> None:
            on = cid in listeners and listeners[cid].dictating
            if not on:
                audit.write("dictation_stopped", cid, device=client.name, by="voice")
            # The words go to this device only, and are never logged.
            await ws.send_json({"type": "DICTATION", "on": on, "ops": t.ops, "note": t.note, "lang": t.lang})

        try:
            while True:
                try:
                    msg = await ws.receive_json()
                except (ValueError, KeyError):  # not JSON, or a binary frame: ignore it, keep the line open
                    continue
                kind = msg.get("type") if isinstance(msg, dict) else None
                if kind == "APPROVAL_DECISION":
                    via = msg.get("via") if msg.get("via") in ("tap", "hold", "voice") else None
                    await hub.resolve(str(msg.get("approval_id")), msg.get("approved") is True,
                                      by=f"{client.name} ({client.device})" + (f" by {via}" if via else ""))
                elif kind == "DEVICE_ACTION_RESULT":
                    result = {"ok": msg.get("ok") is True, "detail": str(msg.get("detail", ""))[:2000]}
                    image = msg.get("image")
                    if isinstance(image, str) and 0 < len(image) <= MAX_IMAGE:
                        result["image"] = image
                        for k in ("width", "height", "screen_w", "screen_h"):
                            v = msg.get(k)
                            result[k] = v if isinstance(v, int) and 0 < v <= 20_000 else 0
                    hub.action_result(str(msg.get("action_id")), result, sender=client)
                elif kind == "AUDIO":
                    try:
                        pcm = base64.b64decode(str(msg.get("pcm", "")), validate=True)
                    except (binascii.Error, ValueError):
                        continue
                    if not pcm or len(pcm) > MAX_AUDIO_CHUNK:
                        continue
                    if cid in talks:
                        talks[cid].feed(pcm)
                    elif cid in listeners:
                        listeners[cid].feed(pcm)
                elif kind == "AUDIO_END":
                    if cid in listeners and cid not in talks:
                        listeners[cid].flush()
                elif kind == "EARS":
                    if msg.get("on") is True:
                        listener().open = msg.get("open") is True
                    elif cid in listeners and not listeners[cid].dictating:
                        listeners.pop(cid).close()
                    await ws.send_json({"type": "VOICE_STATE", **voice_status()})
                elif kind == "DICTATE":
                    # Started by hand on the device (hotkey, accessibility button, a tap).
                    on = msg.get("on") is True
                    if on and ears.state != "ready":
                        await ws.send_json({"type": "DICTATION", "on": False, "ops": [],
                                            "note": "Dictation needs a speech model: Settings → Voice."})
                        continue
                    if on:
                        if cid in talks:
                            talks.pop(cid).stop()
                        if not listener().dictating:
                            listener().dictate(True)
                            audit.write("dictation_started", cid, device=client.name)
                    elif cid in listeners and listeners[cid].dictating:
                        listeners[cid].dictate(False)
                        audit.write("dictation_stopped", cid, device=client.name, by="hand")
                    await ws.send_json({"type": "DICTATION", "on": on, "ops": [], "note": None})
                elif kind == "LIVE_START":
                    text = msg.get("text")
                    if error := start_live(text.strip()[:2000] if isinstance(text, str) and text.strip() else None):
                        await ws.send_json({"type": "LIVE_STATE", "state": "ended", "error": error})
                elif kind == "LIVE_STOP":
                    if cid in talks:
                        talks.pop(cid).stop()
                elif kind == "PING":
                    await ws.send_json({"type": "PONG"})
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            if cid in listeners:
                listeners.pop(cid).close()
            if cid in talks:
                talks.pop(cid).stop()
            hub.remove(client)

    return app
