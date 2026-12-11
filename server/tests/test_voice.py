import asyncio
import base64
import math
import struct
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

import buddy.ears as ears_module
from buddy.app import create_app
from buddy.ears import Ears, Hint, Listener, Segmenter, find_name, hosted, is_junk
from buddy.live import LiveTalk

KEY = "test-key-0123456789abcdefghij"
AUTH = {"Authorization": f"Bearer {KEY}"}


def tone(seconds, amp=4000, hz=220):
    n = int(16000 * seconds)
    return struct.pack(f"<{n}h", *(int(amp * math.sin(2 * math.pi * hz * i / 16000)) for i in range(n)))


def silence(seconds):
    return b"\0\0" * int(16000 * seconds)


def chunks(pcm, size=3200):
    return [pcm[i:i + size] for i in range(0, len(pcm), size)]


# ---- cutting speech out of the stream ------------------------------------------
def test_silence_is_not_a_sentence():
    seg = Segmenter()
    assert [s for c in chunks(silence(3)) for s in seg.feed(c)] == []


def test_a_sentence_ends_after_a_pause():
    seg = Segmenter()
    out = [s for c in chunks(silence(0.5) + tone(1.2) + silence(1)) for s in seg.feed(c)]
    assert len(out) == 1
    assert 1.2 <= len(out[0]) / 32000 <= 2.3  # the speech, a little before it, and the pause


def test_a_click_is_not_a_sentence():
    seg = Segmenter()
    assert [s for c in chunks(silence(0.5) + tone(0.1) + silence(1)) for s in seg.feed(c)] == []


def test_endless_noise_is_cut_into_pieces():
    seg = Segmenter()
    out = [s for c in chunks(tone(32)) for s in seg.feed(c)]
    assert len(out) == 2 and all(len(s) <= 15 * 32000 + 640 for s in out)


def test_odd_sized_chunks_still_line_up():
    seg = Segmenter()
    pcm = silence(0.3) + tone(1) + silence(1)
    out = [s for c in chunks(pcm, 777) for s in seg.feed(c)]
    assert len(out) == 1


# ---- the name ---------------------------------------------------------------------
@pytest.mark.parametrize("text,rest", [
    ("Buddy, open Spotify.", "open Spotify."),
    ("open spotify buddy", "open spotify"),
    ("Hey Buddy!", ""),
    ("Okay buddy what's the time?", "what's the time?"),
    ("Buddie, lights off", "lights off"),
    ("can you, buddy, check the disk", "can you, check the disk"),
])
def test_finds_the_name(text, rest):
    assert find_name(text, "buddy") == rest


@pytest.mark.parametrize("text", ["somebody help me", "my body hurts", "buddhist temple", "anybody home"])
def test_ignores_words_that_only_sound_close(text):
    assert find_name(text, "buddy") is None


def test_the_name_can_be_changed():
    assert find_name("Jarvis, lights", "jarvis") == "lights"
    assert find_name("Buddy, lights", "jarvis") is None


def test_noise_words_are_junk():
    assert is_junk("Thank you.") and is_junk(" you ") and not is_junk("thank you buddy")


# ---- deciding what goes back --------------------------------------------------------
def listener(ears=None, device="a"):
    ears = ears or Ears(lambda pcm: "")
    lst = Listener.__new__(Listener)  # no event loop needed for decide()
    lst.ears, lst.device_id, lst.open, lst.awake_until = ears, device, False, 0.0
    return lst


def test_only_sentences_with_the_name_go_back():
    lst = listener()
    assert lst.decide("let's get pizza tonight", now=0) is None
    h = lst.decide("Buddy, what's on my calendar", now=1)
    assert h.wake and h.text == "what's on my calendar"


def test_a_bare_name_waits_for_the_next_sentence():
    lst = listener()
    h = lst.decide("Hey Buddy.", now=0)
    assert h.wake and h.text == ""
    h = lst.decide("turn the heating on", now=4)
    assert h.wake and h.text == "turn the heating on"
    assert lst.decide("and then something else", now=5) is None  # the window closed


def test_the_follow_up_window_runs_out():
    lst = listener()
    lst.decide("buddy", now=0)
    assert lst.decide("too late now", now=20) is None


def test_in_a_conversation_everything_goes_back():
    lst = listener()
    lst.open = True
    h = lst.decide("approve forty seven", now=0)
    assert h and not h.wake and h.text == "approve forty seven"
    assert lst.decide("Thank you.", now=1) is None  # noise the model made up


def test_two_devices_hearing_one_call_answer_once():
    ears = Ears(lambda pcm: "")
    phone, laptop = listener(ears, "phone"), listener(ears, "laptop")
    assert phone.decide("Buddy, lights off", now=0)
    assert laptop.decide("Buddy, lights off", now=0) is None


# ---- the speech model -------------------------------------------------------------
def test_hosted_model_gets_a_wav_with_the_key(monkeypatch):
    seen = {}

    def handler(request):
        seen["url"], seen["auth"], seen["body"] = str(request.url), request.headers["authorization"], request.content
        return httpx.Response(200, json={"text": " Buddy, hello"})

    real = httpx.Client
    monkeypatch.setattr(ears_module.httpx, "Client", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    run = hosted("openai/whisper-large-v3-turbo", "hf_secret")
    assert run(tone(0.5), Hint()) == (" Buddy, hello", None)
    assert seen["url"] == "https://router.huggingface.co/hf-inference/models/openai/whisper-large-v3-turbo"
    assert seen["auth"] == "Bearer hf_secret"
    assert seen["body"][:4] == b"RIFF"


def test_your_own_endpoint_url_is_used_as_is(monkeypatch):
    seen = {}
    real = httpx.Client
    monkeypatch.setattr(ears_module.httpx, "Client", lambda **kw: real(transport=httpx.MockTransport(
        lambda r: seen.setdefault("url", str(r.url)) and httpx.Response(200, json=[{"text": "hi"}])), **kw))
    assert hosted("https://my-endpoint.example/asr", "k")(tone(0.3), Hint()) == ("hi", None)
    assert seen["url"] == "https://my-endpoint.example/asr"


def test_hosted_errors_are_reported(monkeypatch):
    real = httpx.Client
    monkeypatch.setattr(ears_module.httpx, "Client", lambda **kw: real(transport=httpx.MockTransport(
        lambda r: httpx.Response(401, text="bad token")), **kw))
    with pytest.raises(RuntimeError, match="401"):
        hosted("m", "k")(tone(0.3), Hint())


def test_no_engine_and_no_key_says_how_to_fix_it(monkeypatch):
    def missing(model):
        raise ImportError("no faster_whisper")

    monkeypatch.setattr(ears_module, "local", missing)
    ears = Ears()
    changed = []
    ears.on_change = lambda: changed.append(ears.state)
    ears.configure("Systran/faster-whisper-small", None, "buddy")
    for _ in range(100):
        if ears.state != "loading":
            break
        import time
        time.sleep(0.01)
    assert ears.state == "error" and "Hugging Face API key" in ears.error


# ---- over the socket ------------------------------------------------------------------
@pytest.fixture
def voice(tmp_path):
    said = {"text": "Hey Buddy, what's the time?"}
    talks = []

    class FakeTalk:
        def __init__(self, **kw):
            self.kw, self.fed, self.stopped = kw, [], False
            talks.append(self)

        def start(self, first_text=None):
            self.first_text = first_text

        def feed(self, pcm):
            self.fed.append(pcm)

        def stop(self):
            self.stopped = True

    app = create_app(data_dir=tmp_path, auth_key=KEY, transcriber=lambda pcm: said["text"], live_factory=FakeTalk)
    with TestClient(app) as c:
        c.said, c.talks = said, talks
        yield c


def ws_connect(c):
    cm = c.websocket_connect("/ws")
    ws = cm.__enter__()
    ws.send_json({"type": "AUTH", "key": KEY, "device": "android", "name": "Pixel"})
    ok = ws.receive_json()
    assert ok["type"] == "AUTH_OK" and ok["voice"]["state"] == "ready"
    return cm, ws


def speak(ws, seconds=1.0):
    for c in chunks(silence(0.3) + tone(seconds) + silence(1)):
        ws.send_json({"type": "AUDIO", "pcm": base64.b64encode(c).decode()})


def next_of(ws, kind):
    while True:
        m = ws.receive_json()
        if m["type"] == kind:
            return m


def test_saying_the_name_sends_the_request_back(voice):
    cm, ws = ws_connect(voice)
    ws.send_json({"type": "EARS", "on": True})
    assert next_of(ws, "VOICE_STATE")["wake_word"] == "buddy"
    speak(ws)
    assert next_of(ws, "HEARD") == {"type": "HEARD", "text": "what's the time?", "wake": True}
    cm.__exit__(None, None, None)


def test_talk_without_the_name_never_leaves_the_server(voice):
    voice.said["text"] = "we should repaint the kitchen"
    cm, ws = ws_connect(voice)
    ws.send_json({"type": "EARS", "on": True})
    next_of(ws, "VOICE_STATE")
    speak(ws)
    ws.send_json({"type": "AUDIO_END"})
    ws.send_json({"type": "PING"})
    import time
    time.sleep(0.3)
    ws.send_json({"type": "PING"})
    assert ws.receive_json()["type"] == "PONG"
    assert ws.receive_json()["type"] == "PONG"  # and no HEARD in between
    cm.__exit__(None, None, None)


def test_open_mic_sends_everything(voice):
    voice.said["text"] = "deny"
    cm, ws = ws_connect(voice)
    ws.send_json({"type": "EARS", "on": True, "open": True})
    next_of(ws, "VOICE_STATE")
    speak(ws)
    assert next_of(ws, "HEARD") == {"type": "HEARD", "text": "deny", "wake": False}
    cm.__exit__(None, None, None)


def test_audio_before_ears_on_is_ignored(voice):
    cm, ws = ws_connect(voice)
    speak(ws)
    ws.send_json({"type": "PING"})
    assert ws.receive_json()["type"] == "PONG"
    cm.__exit__(None, None, None)


def test_bad_audio_is_ignored(voice):
    cm, ws = ws_connect(voice)
    ws.send_json({"type": "EARS", "on": True})
    next_of(ws, "VOICE_STATE")
    ws.send_json({"type": "AUDIO", "pcm": "not base64!!"})
    ws.send_json({"type": "AUDIO", "pcm": base64.b64encode(b"\0" * 70_000).decode()})
    ws.send_json({"type": "PING"})
    assert ws.receive_json()["type"] == "PONG"
    cm.__exit__(None, None, None)


def test_the_name_starts_a_live_conversation_when_its_on(voice):
    r = voice.post("/settings", headers=AUTH, json={"voice_live": True, "gemini_api_key": "g-key"})
    assert r.status_code == 200
    cm, ws = ws_connect(voice)
    ws.send_json({"type": "EARS", "on": True})
    next_of(ws, "VOICE_STATE")
    speak(ws)
    for _ in range(100):
        if voice.talks:
            break
        import time
        time.sleep(0.02)
    talk = voice.talks[0]
    assert talk.first_text == "what's the time?"
    assert talk.kw["api_key"] == "g-key" and talk.kw["model"] == "gemini-3.1-flash-live-preview"
    # From now on the microphone goes to the conversation, not the name check.
    ws.send_json({"type": "AUDIO", "pcm": base64.b64encode(b"\1\0" * 100).decode()})
    ws.send_json({"type": "PING"})
    next_of(ws, "PONG")
    assert talk.fed
    ws.send_json({"type": "LIVE_STOP"})
    ws.send_json({"type": "PING"})
    next_of(ws, "PONG")
    assert talk.stopped
    cm.__exit__(None, None, None)


def test_live_needs_a_gemini_key(voice):
    voice.post("/settings", headers=AUTH, json={"voice_live": True})
    cm, ws = ws_connect(voice)
    ws.send_json({"type": "LIVE_START"})
    m = next_of(ws, "LIVE_STATE")
    assert m["state"] == "ended" and "Gemini API key" in m["error"]
    cm.__exit__(None, None, None)


def test_voice_settings_keep_the_key_secret(voice):
    r = voice.post("/settings", headers=AUTH, json={"huggingface_api_key": "hf_abcdef1234", "wake_word": "Jarvis",
                                                     "voice_model": "openai/whisper-large-v3-turbo"})
    body = r.json()
    assert body["huggingface_key_set"] and body["huggingface_key_hint"] == "…1234"
    assert "hf_abcdef1234" not in r.text
    assert body["wake_word"] == "Jarvis"
    assert voice.post("/settings", headers=AUTH, json={"wake_word": "rm -rf /"}).status_code == 422
    t = voice.get("/telemetry", headers=AUTH).json()
    assert t["voice"]["wake_word"] == "Jarvis"


def test_how_you_answered_goes_in_the_audit_log(voice, monkeypatch):
    import threading

    import buddy.app as app_module
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import FunctionModel

    def fn(messages, info):
        if any(isinstance(p, ToolReturnPart) for m in messages for p in getattr(m, "parts", [])):
            return ModelResponse(parts=[TextPart("ok")])
        return ModelResponse(parts=[ToolCallPart("run_shell", {"command": "uptime", "explanation": "x", "risk_level": "low"})])

    monkeypatch.setattr(app_module, "build_model", lambda s: FunctionModel(fn))
    cm, ws = ws_connect(voice)
    t = threading.Thread(target=lambda: voice.post("/chat", headers=AUTH, json={"message": "up?"}))
    t.start()
    card = next_of(ws, "APPROVAL_REQUIRED")["data"]
    r = voice.post("/approve", headers=AUTH, json={"approval_id": card["approval_id"], "approved": True, "via": "voice"})
    assert r.status_code == 200
    t.join(10)
    rows = [r for r in voice.get("/audit", headers=AUTH).json() if r["event"] == "approval_result"]
    assert rows and rows[0]["by"].endswith("by voice")
    cm.__exit__(None, None, None)


# ---- the live conversation itself, against a stand-in for Gemini ------------------
class FakeSession:
    def __init__(self, turns):
        self.turns = turns
        self.responses = []

    async def receive(self):
        if not self.turns:
            return
        for m in self.turns.pop(0):
            yield m

    async def send_tool_response(self, function_responses):
        self.responses.extend(function_responses)


def msg(**kw):
    sc = SimpleNamespace(interrupted=False, input_transcription=None, output_transcription=None,
                         model_turn=None, turn_complete=False)
    for k, v in kw.items():
        setattr(sc, k, v)
    return SimpleNamespace(tool_call=None, server_content=sc)


async def test_live_turns_become_audio_transcripts_and_requests():
    from google.genai import types

    sent, asked = [], []

    async def send(m):
        sent.append(m)

    async def ask(request):
        asked.append(request)
        return "Disk is 41% full."

    call = SimpleNamespace(id="c1", name="ask_buddy", args={"request": "how full is the disk"})
    session = FakeSession([
        [msg(input_transcription=SimpleNamespace(text="how full is ")),
         msg(input_transcription=SimpleNamespace(text="the disk")),
         SimpleNamespace(tool_call=SimpleNamespace(function_calls=[call]), server_content=None)],
        [msg(model_turn=SimpleNamespace(parts=[SimpleNamespace(inline_data=SimpleNamespace(data=b"\1\2"))]),
             output_transcription=SimpleNamespace(text="It's 41% full.")),
         msg(turn_complete=True)],
    ])
    talk = LiveTalk(api_key="k", model="m", voice=None, send=send, ask=ask)
    await talk._listen(session, types)
    await asyncio.sleep(0.05)
    assert asked == ["how full is the disk"]
    assert session.responses[0].response == {"answer": "Disk is 41% full."}
    kinds = [m["type"] for m in sent]
    assert {"type": "LIVE", "from": "me", "text": "how full is the disk"} in sent
    assert {"type": "HEARD", "text": "how full is the disk", "wake": False, "live": True} in sent
    assert {"type": "LIVE", "from": "buddy", "text": "It's 41% full."} in sent
    audio = next(m for m in sent if m["type"] == "AUDIO_OUT")
    assert base64.b64decode(audio["pcm"]) == b"\1\2" and audio["rate"] == 24000
    assert kinds.count("LIVE_STATE") >= 2


async def test_live_cut_in_flushes_playback_and_goodbye_hangs_up():
    from google.genai import types

    sent = []

    async def send(m):
        sent.append(m)

    bye = SimpleNamespace(id="c2", name="end_conversation", args={})
    session = FakeSession([
        [msg(interrupted=True), SimpleNamespace(tool_call=SimpleNamespace(function_calls=[bye]), server_content=None)],
        [msg(turn_complete=True)],
    ])
    talk = LiveTalk(api_key="k", model="m", voice=None, send=send, ask=None)
    talk.task = asyncio.create_task(asyncio.sleep(10))
    await talk._listen(session, types)
    assert {"type": "AUDIO_FLUSH"} in sent
    assert talk.ending and talk.task.cancelled() or talk.task.cancelling()


async def test_live_passes_on_what_you_said_while_buddy_waits_on_an_approval():
    # The model stays quiet while ask_buddy is waiting for a card, so the end
    # of your sentence has to be noticed from the pause.
    from google.genai import types

    sent = []

    async def send(m):
        sent.append(m)

    class Quiet(FakeSession):
        async def receive(self):
            if not self.turns:
                return
            for m in self.turns.pop(0):
                yield m
            await asyncio.sleep(1.5)

    session = Quiet([[msg(input_transcription=SimpleNamespace(text="approve 47"))]])
    talk = LiveTalk(api_key="k", model="m", voice=None, send=send, ask=None)
    await talk._listen(session, types)
    await asyncio.sleep(0.05)
    assert {"type": "HEARD", "text": "approve 47", "wake": False, "live": True} in sent
