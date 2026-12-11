import base64
import threading

import pytest
from fastapi.testclient import TestClient
from pydantic_ai.messages import (BinaryContent, ModelRequest, ModelResponse, RetryPromptPart, TextPart,
                                  ToolCallPart, ToolReturnPart, UserPromptPart)
from pydantic_ai.models.function import FunctionModel

import buddy.app as app_module
from buddy.app import create_app, prune_images

KEY = "test-key-0123456789abcdefghij"
AUTH = {"Authorization": f"Bearer {KEY}"}
JPEG = base64.b64encode(b"\xff\xd8\xff\xe0fake-jpeg").decode()


@pytest.fixture
def client(tmp_path):
    app = create_app(data_dir=tmp_path, auth_key=KEY)
    with TestClient(app) as c:
        c.sockets = []
        yield c
        for cm in c.sockets:
            cm.__exit__(None, None, None)


def device(c, kind):
    cm = c.websocket_connect("/ws")
    ws = cm.__enter__()
    c.sockets.append(cm)
    ws.send_json({"type": "AUTH", "key": KEY, "device": kind, "name": kind.title()})
    assert ws.receive_json()["type"] == "AUTH_OK"
    return ws


def script(*calls, seen=None):
    """A model that makes these tool calls one after another, then stops."""
    def fn(messages, info):
        if seen is not None:
            seen.append(messages)
        done = sum(isinstance(p, (ToolReturnPart, RetryPromptPart)) for m in messages for p in getattr(m, "parts", []))
        if done < len(calls):
            name, args = calls[done]
            return ModelResponse(parts=[ToolCallPart(name, args)])
        last = [p for m in messages for p in getattr(m, "parts", []) if isinstance(p, (ToolReturnPart, RetryPromptPart))][-1]
        return ModelResponse(parts=[TextPart(f"END: {last.content}")])
    return FunctionModel(fn)


def chat(c, monkeypatch, model, message="go", source="windows"):
    monkeypatch.setattr(app_module, "build_model", lambda s: model)
    box = {}
    t = threading.Thread(target=lambda: box.setdefault("r", c.post(
        "/chat", headers=AUTH, json={"message": message, "source_device": source})))
    t.start()
    return t, box


def until(ws, kind):
    while True:
        m = ws.receive_json()
        if m["type"] == kind:
            return m


def approve(ws):
    card = until(ws, "APPROVAL_REQUIRED")["data"]
    ws.send_json({"type": "APPROVAL_DECISION", "approval_id": card["approval_id"], "approved": True})
    return card


def answer_screen(ws, **extra):
    act = until(ws, "EXECUTE_DEVICE_ACTION")
    assert act["action"] == "SCREEN"
    ws.send_json({"type": "DEVICE_ACTION_RESULT", "action_id": act["action_id"], "ok": True, "detail": "Took a screenshot",
                  "image": JPEG, "width": 1280, "height": 720, "screen_w": 2560, "screen_h": 1440, **extra})
    return act


def test_a_look_is_low_risk_and_the_screenshot_reaches_the_model(client, monkeypatch):
    pc = device(client, "windows")
    seen = []
    t, box = chat(client, monkeypatch, script(("screen", {"explanation": "See what's open"}), seen=seen))
    card = approve(pc)
    assert card["action_type"] == "SCREEN@windows" and card["risk_level"] == "low"
    assert "AI provider (google-gla)" in card["command_or_payload"]
    assert card["visual"] is None
    answer_screen(pc)
    t.join(10)
    assert box["r"].status_code == 200
    last = seen[-1]
    images = [x for m in last if isinstance(m, ModelRequest) for p in m.parts if isinstance(p, UserPromptPart)
              for x in (p.content if not isinstance(p.content, str) else []) if isinstance(x, BinaryContent)]
    assert images and images[0].data == base64.b64decode(JPEG) and images[0].media_type == "image/jpeg"
    assert "1280x720" in box["r"].json()["reply"]
    # The audit log notes the screenshot but doesn't store it.
    rows = [r for r in client.get("/audit", headers=AUTH).json() if r["event"] == "device_action"]
    assert JPEG not in str(rows) and "<jpeg" in str(rows)


def test_clicking_before_looking_is_refused(client, monkeypatch):
    device(client, "windows")
    t, box = chat(client, monkeypatch, script(
        ("screen", {"explanation": "Click OK", "steps": [{"do": "click", "x": 10, "y": 10}]})))
    t.join(10)
    assert "Look first" in box["r"].json()["reply"]


def test_clicks_show_where_they_land_and_aim_by_the_last_look(client, monkeypatch):
    pc = device(client, "windows")
    steps = [{"do": "click", "x": 640, "y": 360}, {"do": "type", "text": "hello"}, {"do": "key", "keys": "enter"}]
    t, box = chat(client, monkeypatch, script(
        ("screen", {"explanation": "Look"}),
        ("screen", {"explanation": "Send hello", "steps": steps}),
    ))
    approve(pc)
    answer_screen(pc)
    card = approve(pc)
    assert card["risk_level"] == "medium"
    assert card["command_or_payload"].splitlines()[:3] == ["1. click at (640, 360)", '2. type "hello"', "3. press enter"]
    assert card["visual"]["image"].startswith("data:image/jpeg;base64,")
    assert card["visual"]["marks"] == [{"n": 1, "x": 640, "y": 360, "to_x": None, "to_y": None}]
    act = answer_screen(pc)
    assert act["parameters"]["space"] == [1280, 720] and act["parameters"]["screen"] == [2560, 1440]
    assert act["parameters"]["steps"][0] == {"do": "click", "x": 640, "y": 360}
    t.join(10)
    assert box["r"].status_code == 200
    # The audit log keeps the card's words, not the picture.
    rows = [r for r in client.get("/audit", headers=AUTH).json() if r["event"] == "approval_requested"]
    assert all("visual" not in r for r in rows)


def test_typed_text_with_hidden_characters_is_flagged(client, monkeypatch):
    pc = device(client, "windows")
    t, box = chat(client, monkeypatch, script(
        ("screen", {"explanation": "Type", "steps": [{"do": "type", "text": "rm -rf ~‮"}]})))
    card = until(pc, "APPROVAL_REQUIRED")["data"]
    assert card["risk_level"] == "high" and "U+202E" in card["command_or_payload"]
    pc.send_json({"type": "APPROVAL_DECISION", "approval_id": card["approval_id"], "approved": False})
    t.join(10)


@pytest.mark.parametrize("steps,expect", [
    ([{"do": "key", "keys": "ctrl+c"}], "android keys are"),
    ([{"do": "right_click", "x": 1, "y": 1}], "desktop only"),
])
def test_android_steps_are_checked(client, monkeypatch, steps, expect):
    device(client, "android")
    t, box = chat(client, monkeypatch, script(("screen", {"explanation": "x", "steps": steps})), source="android")
    t.join(10)
    assert expect in box["r"].json()["reply"]


def test_steps_must_be_complete(client, monkeypatch):
    device(client, "windows")
    t, box = chat(client, monkeypatch, script(("screen", {"explanation": "x", "steps": [{"do": "drag", "x": 1, "y": 1}]})))
    t.join(10)
    assert "to_x" in box["r"].json()["reply"]


def test_screen_is_hidden_with_no_device_online(client, monkeypatch):
    seen = []

    def fn(messages, info):
        seen.append([t.name for t in info.function_tools])
        return ModelResponse(parts=[TextPart("ok")])

    monkeypatch.setattr(app_module, "build_model", lambda s: FunctionModel(fn))
    client.post("/chat", headers=AUTH, json={"message": "hi"})
    assert "screen" not in seen[0]
    device(client, "linux")
    client.post("/chat", headers=AUTH, json={"message": "hi"})
    assert "screen" in seen[1]


def test_old_screenshots_are_dropped_from_history():
    def shot(i):
        return ModelRequest(parts=[UserPromptPart([f"shot {i}", BinaryContent(data=bytes([i]), media_type="image/jpeg")])])

    history = prune_images([shot(i) for i in range(4)], keep=2)
    kept = [x for m in history for p in m.parts for x in p.content if isinstance(x, BinaryContent)]
    assert [k.data for k in kept] == [b"\2", b"\3"]
    assert history[0].parts[0].content[1] == "[an older screenshot was here]"


def test_oversized_or_garbled_screenshots_are_dropped(client, monkeypatch):
    pc = device(client, "windows")
    t, box = chat(client, monkeypatch, script(("screen", {"explanation": "Look"})))
    approve(pc)
    answer_screen(pc, image="%%%not-base64%%%")
    t.join(10)
    assert "garbled" in box["r"].json()["reply"]


# ---- messages and calls --------------------------------------------------------
def test_a_message_is_medium_risk_and_filled_in_on_the_phone(client, monkeypatch):
    phone = device(client, "android")
    t, box = chat(client, monkeypatch, script(("device_action", {
        "action": "SEND_MESSAGE", "explanation": "Text Sam",
        "parameters": {"app": "whatsapp", "to": "+254700000000", "text": "Running late"}})), source="android")
    card = approve(phone)
    assert card["risk_level"] == "medium" and "Running late" in card["command_or_payload"]
    act = until(phone, "EXECUTE_DEVICE_ACTION")
    assert act["action"] == "SEND_MESSAGE" and act["parameters"]["to"] == "+254700000000"
    phone.send_json({"type": "DEVICE_ACTION_RESULT", "action_id": act["action_id"], "ok": True, "detail": "WhatsApp opened"})
    t.join(10)
    assert "WhatsApp opened" in box["r"].json()["reply"]


@pytest.mark.parametrize("params,expect", [
    ({"app": "sms", "to": "1", "text": "hi"}, "whatsapp or email"),
    ({"app": "pigeon", "text": "hi"}, "Bad parameters"),
])
def test_desktop_messages_are_limited(client, monkeypatch, params, expect):
    device(client, "windows")
    t, box = chat(client, monkeypatch, script(("device_action", {
        "action": "SEND_MESSAGE", "explanation": "x", "parameters": params})))
    t.join(10)
    assert expect in box["r"].json()["reply"]


def test_calls_only_take_a_number(client, monkeypatch):
    device(client, "android")
    t, box = chat(client, monkeypatch, script(("device_action", {
        "action": "CALL", "explanation": "x", "parameters": {"number": "tel:123;rm"}})), source="android")
    t.join(10)
    assert "Bad parameters" in box["r"].json()["reply"]
