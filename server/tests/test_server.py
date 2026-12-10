import json
import threading

import pytest
from fastapi.testclient import TestClient
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel

import buddy.app as app_module
from buddy.app import create_app

KEY = "test-key-0123456789abcdefghij"
AUTH = {"Authorization": f"Bearer {KEY}"}


def scripted(tool_name: str, args: dict):
    """A fake model: calls one tool, then echoes what the tool returned."""

    def fn(messages, info):
        returns = [p for m in messages for p in getattr(m, "parts", []) if isinstance(p, ToolReturnPart)]
        if returns:
            return ModelResponse(parts=[TextPart(f"RESULT: {returns[-1].content}")])
        return ModelResponse(parts=[ToolCallPart(tool_name, args)])

    return FunctionModel(fn)


@pytest.fixture
def client(tmp_path, monkeypatch):
    app = create_app(data_dir=tmp_path, auth_key=KEY)
    with TestClient(app) as c:
        c.open_sockets = []
        yield c
        for cm in c.open_sockets:
            cm.__exit__(None, None, None)


def use_model(monkeypatch, model):
    monkeypatch.setattr(app_module, "build_model", lambda settings: model)


def connect(client, device="android", name="Pixel"):
    cm = client.websocket_connect("/ws")
    ws = cm.__enter__()
    client.open_sockets.append(cm)
    ws.send_json({"type": "AUTH", "key": KEY, "device": device, "name": name})
    hello = ws.receive_json()
    assert hello["type"] == "AUTH_OK"
    return ws


def chat_in_background(client, message, **extra):
    box = {}

    def run():
        box["resp"] = client.post("/chat", headers=AUTH, json={"message": message, **extra})

    t = threading.Thread(target=run)
    t.start()
    return t, box


def test_health_is_open_but_everything_else_needs_the_key(client):
    assert client.get("/health").json()["ok"] is True
    assert client.get("/settings").status_code == 401
    assert client.get("/settings", headers={"Authorization": "Bearer nope"}).status_code == 401
    assert client.get("/settings", headers=AUTH).status_code == 200


def test_api_keys_are_never_sent_back(client):
    r = client.post("/settings", headers=AUTH, json={"gemini_api_key": "AIzaSECRETVALUE1234"})
    body = r.json()
    assert "AIzaSECRETVALUE1234" not in json.dumps(body)
    assert body["gemini_key_set"] is True and body["gemini_key_hint"] == "…1234"
    assert body["model_ready"] is True
    # empty string clears it
    body = client.post("/settings", headers=AUTH, json={"gemini_api_key": ""}).json()
    assert body["gemini_key_set"] is False and body["model_ready"] is False


def test_chat_without_a_key_says_so(client):
    r = client.post("/chat", headers=AUTH, json={"message": "hi"})
    assert r.status_code == 400 and "API key" in r.json()["detail"]


def test_websocket_rejects_wrong_key(client):
    with client.websocket_connect("/ws") as ws:
        ws.send_json({"type": "AUTH", "key": "wrong", "device": "android"})
        with pytest.raises(Exception):
            ws.receive_json()


def test_shell_runs_only_after_approval(client, monkeypatch, tmp_path):
    marker = tmp_path / "ran"
    use_model(monkeypatch, scripted("run_shell", {
        "command": f"echo hello && touch {marker}", "explanation": "say hi", "risk_level": "low"}))
    ws = connect(client)
    t, box = chat_in_background(client, "say hi")

    card = ws.receive_json()
    assert card["type"] == "APPROVAL_REQUIRED"
    assert card["data"]["command_or_payload"] == f"echo hello && touch {marker}"
    assert not marker.exists()  # nothing ran yet

    ws.send_json({"type": "APPROVAL_DECISION", "approval_id": card["data"]["approval_id"], "approved": True})
    assert ws.receive_json()["type"] == "APPROVAL_RESOLVED"
    t.join(10)
    reply = box["resp"].json()["reply"]
    assert "exit code 0" in reply and "hello" in reply
    assert marker.exists()

    events = [e["event"] for e in client.get("/audit", headers=AUTH).json()]
    assert "approval_requested" in events and "approval_result" in events


def test_denied_shell_does_not_run(client, monkeypatch, tmp_path):
    marker = tmp_path / "ran"
    use_model(monkeypatch, scripted("run_shell", {
        "command": f"touch {marker}", "explanation": "x", "risk_level": "high"}))
    ws = connect(client)
    t, box = chat_in_background(client, "do it")
    card = ws.receive_json()
    ws.send_json({"type": "APPROVAL_DECISION", "approval_id": card["data"]["approval_id"], "approved": False})
    t.join(10)
    assert "DENIED" in box["resp"].json()["reply"]
    assert not marker.exists()


def test_no_device_connected_refuses_immediately(client, monkeypatch, tmp_path):
    marker = tmp_path / "ran"
    use_model(monkeypatch, scripted("run_shell", {
        "command": f"touch {marker}", "explanation": "x", "risk_level": "low"}))
    r = client.post("/chat", headers=AUTH, json={"message": "go"})
    assert "No device is connected" in r.json()["reply"]
    assert not marker.exists()


def test_approval_card_goes_to_every_device_and_first_answer_wins(client, monkeypatch):
    use_model(monkeypatch, scripted("run_shell", {"command": "true", "explanation": "x", "risk_level": "low"}))
    phone = connect(client, "android", "Pixel")
    pc = connect(client, "windows", "Desk")
    t, box = chat_in_background(client, "go")
    card_phone = phone.receive_json()
    card_pc = pc.receive_json()
    assert card_phone["data"]["approval_id"] == card_pc["data"]["approval_id"]
    pc.send_json({"type": "APPROVAL_DECISION", "approval_id": card_pc["data"]["approval_id"], "approved": True})
    resolved = phone.receive_json()  # phone is told to dismiss its card
    assert resolved["type"] == "APPROVAL_RESOLVED" and resolved["by"] == "Desk (windows)"
    t.join(10)
    assert "exit code 0" in box["resp"].json()["reply"]


def test_alarm_goes_to_the_phone_and_reports_back(client, monkeypatch):
    use_model(monkeypatch, scripted("device_action", {
        "action": "SET_ALARM", "parameters": {"hour": 6, "minute": 30, "label": "Gym"},
        "explanation": "alarm for gym"}))
    phone = connect(client, "android")
    t, box = chat_in_background(client, "alarm 6:30 gym", source_device="android")
    card = phone.receive_json()
    assert card["data"]["action_type"] == "DEVICE:SET_ALARM@android"
    phone.send_json({"type": "APPROVAL_DECISION", "approval_id": card["data"]["approval_id"], "approved": True})
    assert phone.receive_json()["type"] == "APPROVAL_RESOLVED"
    action = phone.receive_json()
    assert action["type"] == "EXECUTE_DEVICE_ACTION"
    assert action["parameters"] == {"hour": 6, "minute": 30, "label": "Gym"}
    phone.send_json({"type": "DEVICE_ACTION_RESULT", "action_id": action["action_id"], "ok": True, "detail": "set"})
    t.join(10)
    assert '"ok": true' in box["resp"].json()["reply"]


def test_bad_alarm_parameters_are_rejected_before_asking(client, monkeypatch):
    calls = {"n": 0}

    def fn(messages, info):
        calls["n"] += 1
        if calls["n"] == 1:
            return ModelResponse(parts=[ToolCallPart("device_action", {
                "action": "SET_ALARM", "parameters": {"hour": 99, "minute": 0}, "explanation": "x"})])
        return ModelResponse(parts=[TextPart("gave up")])

    use_model(monkeypatch, FunctionModel(fn))
    phone = connect(client)
    r = client.post("/chat", headers=AUTH, json={"message": "alarm"})
    assert r.json()["reply"] == "gave up"
    assert client.get("/approvals", headers=AUTH).json() == []


def test_conversation_history_carries_over(client, monkeypatch):
    seen = []

    def fn(messages, info):
        seen.append(len(messages))
        return ModelResponse(parts=[TextPart("ok")])

    use_model(monkeypatch, FunctionModel(fn))
    sid = client.post("/chat", headers=AUTH, json={"message": "one"}).json()["session_id"]
    client.post("/chat", headers=AUTH, json={"message": "two", "session_id": sid})
    assert seen[1] > seen[0]


def test_outside_ips_are_refused():
    from buddy.app import trusted_networks
    import ipaddress
    nets = trusted_networks()
    assert any(ipaddress.ip_address("100.101.102.103") in n for n in nets)
    assert not any(ipaddress.ip_address("8.8.8.8") in n for n in nets)
    assert not any(ipaddress.ip_address("192.168.1.10") in n for n in nets)
