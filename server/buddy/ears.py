"""Hearing "Buddy".

Devices stream their microphone here (16 kHz mono 16-bit PCM, only while
someone is talking). The server cuts the stream into sentences, turns each one
into text with a speech model from Hugging Face, and checks it for Buddy's
name. A sentence with the name in it goes back to that device as a request; a
sentence without it is thrown away on the spot, unless the device said it's in
a conversation with Buddy or waiting on a spoken yes/no.

Languages: English and Swahili, and nothing else. Where the model can be told
(running locally), it picks between the two, leaning on the one you speak
most; a sentence that comes back in another script is treated as misheard.

Where the model runs:
- with a Hugging Face API key: on Hugging Face's hosted inference (or a URL of
  your own Inference Endpoint), so the audio of every sentence leaves the house;
- without one: on this server, with faster-whisper or transformers, if installed
  (`uv sync --extra voice`).
"""

from __future__ import annotations

import asyncio
import inspect
import io
import logging
import math
import re
import threading
import time
import wave
from array import array
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Literal

import httpx

from .dictation import LANGS, STOP, Dictation, normalize, guess_lang

if TYPE_CHECKING:
    from .dictation import Vocab

log = logging.getLogger("buddy.ears")

RATE = 16_000
FRAME = 320  # 20 ms
FRAME_BYTES = FRAME * 2
HF_URL = "https://router.huggingface.co/hf-inference/models/{model}"

# Things speech models are known to "hear" in noise. Never a request.
JUNK = {"", "you", "thank you", "thanks", "thank you very much", "thanks for watching", "bye", "okay", "uh", "um", "hmm"}

@dataclass
class Hint:
    """What helps the model hear you: your words and what you said just before,
    and the language you speak more."""
    prompt: str = ""
    prefer: str | None = None


# PCM in, text out (blocking). Engines here also take a Hint and say which
# language they heard: (pcm, hint) -> (text, lang).
Transcribe = Callable[..., "str | tuple[str, str | None]"]
State = Literal["off", "loading", "ready", "error"]


# ---- cutting the stream into sentences --------------------------------------
class Segmenter:
    """Finds where speech starts and stops by loudness against a moving noise floor."""

    def __init__(self, start_frames: int = 3, end_ms: int = 700, max_s: float = 15.0,
                 preroll_ms: int = 300, min_rms: float = 220.0):
        self.start_frames = start_frames
        self.end_frames = end_ms // 20
        self.max_frames = int(max_s * 50)
        self.min_rms = min_rms
        self.noise = 120.0
        self.pre: deque[bytes] = deque(maxlen=preroll_ms // 20)
        self.buf = bytearray()
        self.loud = 0
        self.quiet = 0
        self.frames = 0
        self.voiced = 0
        self.talking = False
        self.rest = b""

    @staticmethod
    def rms(frame: bytes) -> float:
        s = array("h")
        s.frombytes(frame)
        return math.sqrt(sum(x * x for x in s) / len(s)) if len(s) else 0.0

    def feed(self, pcm: bytes) -> list[bytes]:
        """Returns the sentences this chunk finished, if any."""
        out: list[bytes] = []
        data = self.rest + pcm
        whole = len(data) - len(data) % FRAME_BYTES
        self.rest = data[whole:]
        for i in range(0, whole, FRAME_BYTES):
            frame = data[i:i + FRAME_BYTES]
            level = self.rms(frame)
            speech = level > max(self.min_rms, self.noise * 3)
            if not self.talking:
                if not speech:
                    self.noise = self.noise * 0.95 + level * 0.05
                    self.loud = 0
                    self.pre.append(frame)
                    continue
                self.loud += 1
                self.pre.append(frame)
                if self.loud >= self.start_frames:
                    self.talking = True
                    self.buf = bytearray(b"".join(self.pre))
                    self.pre.clear()
                    self.frames = len(self.buf) // FRAME_BYTES
                    self.voiced = self.loud
                    self.quiet = 0
                continue
            self.buf += frame
            self.frames += 1
            self.voiced += speech
            self.quiet = 0 if speech else self.quiet + 1
            if self.quiet >= self.end_frames or self.frames >= self.max_frames:
                if done := self._finish():
                    out.append(done)
        return out

    def flush(self) -> bytes | None:
        return self._finish() if self.talking else None

    def _finish(self) -> bytes | None:
        pcm, voiced = bytes(self.buf), self.voiced
        self.buf = bytearray()
        self.talking = False
        self.loud = self.quiet = self.frames = self.voiced = 0
        # Under a quarter of a second of actual sound is a click or a cough.
        return pcm if voiced >= 13 else None


# ---- the name -----------------------------------------------------------------
def name_pattern(word: str) -> re.Pattern[str]:
    w = re.escape(word.strip().lower())
    alts = {w}
    if w.endswith("y"):
        alts.add(w[:-1] + "ie")  # buddie
    return re.compile(
        rf"(?:\b(?:hey|hi|hello|ok|okay|yo|oi)\b[\s,]*)?\b(?:{'|'.join(sorted(alts))})(?:'s)?\b[\s,.!?:;-]*",
        re.IGNORECASE,
    )


def find_name(text: str, word: str) -> str | None:
    """None if Buddy's name isn't in the sentence; otherwise what's left once
    the name (and a "hey" before it) is taken out, which may be ""."""
    pat = name_pattern(word)
    if not pat.search(text):
        return None
    rest = pat.sub(" ", text)
    rest = re.sub(r"\s+([,.!?;:])", r"\1", rest)
    rest = re.sub(r"\s{2,}", " ", rest).strip(" ,;:-")
    return "" if not re.search(r"\w", rest) else rest


def is_junk(text: str) -> bool:
    return re.sub(r"[^\w\s']", "", text).strip().lower() in JUNK


# ---- the speech model ----------------------------------------------------------
def to_wav(pcm: bytes) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm)
    return out.getvalue()


def hosted(model: str, api_key: str) -> Transcribe:
    """Hugging Face hosted inference, or your own Inference Endpoint if `model` is a URL."""
    url = model if model.startswith("https://") else HF_URL.format(model=model)
    client = httpx.Client(timeout=30, headers={"Authorization": f"Bearer {api_key}", "Content-Type": "audio/wav"})

    # The hosted API has no way to name the language (its documented parameters
    # are timestamps and generation settings), so the text is checked afterwards.
    def run(pcm: bytes, hint: Hint) -> tuple[str, str | None]:
        r = client.post(url, content=to_wav(pcm))
        if r.status_code >= 400:
            raise RuntimeError(f"Hugging Face said {r.status_code}: {r.text[:200]}")
        body = r.json()
        if isinstance(body, list):
            body = body[0] if body else {}
        return (str(body.get("text", "")) if isinstance(body, dict) else ""), None

    return run


def local(model: str) -> Transcribe:
    """Runs the model on this machine. faster-whisper for Whisper models in its
    format (Systran/faster-whisper-*, or a size like "small.en"); transformers
    for anything else that does speech recognition."""
    import numpy as np  # comes with either engine

    def audio(pcm: bytes):
        return np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0

    sizes = {"tiny", "base", "small", "medium", "large", "turbo", "distil"}
    wants_fw = (
        "faster-whisper" in model.lower() or "ct2" in model.lower()
        or model.split(".")[0].split("-")[0] in sizes
    )
    if wants_fw:
        from faster_whisper import WhisperModel

        fw = WhisperModel(model, device="auto", compute_type="default")

        def run_fw(pcm: bytes, hint: Hint) -> tuple[str, str | None]:
            a = audio(pcm)
            opts = {"beam_size": 1, "condition_on_previous_text": False, "initial_prompt": hint.prompt or None}
            segments, info = fw.transcribe(a, **opts)
            lang = pick_language(info.language, info.language_probability,
                                 dict(info.all_language_probs or []), hint.prefer)
            if lang != info.language:  # heard as something else: decode again as English or Swahili
                segments, info = fw.transcribe(a, language=lang, **opts)
            return "".join(s.text for s in segments), lang

        return run_fw

    from transformers import pipeline

    asr = pipeline("automatic-speech-recognition", model=model)

    whisper = "whisper" in model.lower()
    names = {"en": "english", "sw": "swahili"}

    def run_tf(pcm: bytes, hint: Hint) -> tuple[str, str | None]:
        text = str(asr({"raw": audio(pcm), "sampling_rate": RATE}).get("text", ""))
        lang = guess_lang(text)
        if lang == "other" and whisper:
            lang = hint.prefer or "en"
            kw = {"generate_kwargs": {"language": names[lang], "task": "transcribe"}}
            text = str(asr({"raw": audio(pcm), "sampling_rate": RATE}, **kw).get("text", ""))
        return text, lang

    return run_tf


def pick_language(heard: str | None, prob: float | None, probs: dict[str, float], prefer: str | None) -> str:
    """English or Swahili, whatever the model thinks it heard. A confident en/sw
    stands; otherwise the likelier of the two, and on a near tie the one you use more."""
    if heard in LANGS and (prob or 0) >= 0.5:
        return heard
    en, sw = probs.get("en", 0.0), probs.get("sw", 0.0)
    if abs(en - sw) < 0.1:
        return prefer or (heard if heard in LANGS else "en")
    return "en" if en > sw else "sw"


class Ears:
    """The speech model, shared by every device. One sentence at a time."""

    def __init__(self, transcriber: Transcribe | None = None):
        self.state: State = "ready" if transcriber else "off"
        self.model: str | None = "test" if transcriber else None
        self.hosted = False
        self.error: str | None = None
        self.wake_word = "buddy"
        self._run = _with_hint(transcriber) if transcriber else None
        self._lock = asyncio.Lock()
        self._fixed = transcriber is not None
        self._generation = 0
        self.on_change: Callable[[], None] | None = None
        self._last_wake: tuple[float, str] | None = None

    def status(self) -> dict:
        return {"state": self.state, "model": self.model, "hosted": self.hosted,
                "wake_word": self.wake_word, "error": self.error}

    def configure(self, model: str | None, api_key: str | None, wake_word: str) -> None:
        self.wake_word = wake_word
        if self._fixed:
            return
        model = (model or "").strip() or None
        if model == self.model and bool(api_key) == self.hosted and self.state in ("ready", "loading"):
            self._changed()
            return
        self._generation += 1
        gen = self._generation
        self.model, self.hosted, self.error, self._run = model, bool(api_key), None, None
        if not model:
            self.state = "off"
            self._changed()
            return
        self.state = "loading"
        self._changed()

        def load() -> None:
            try:
                run = hosted(model, api_key) if api_key else local(model)
                run = _with_hint(run)
                state, error = "ready", None
            except ImportError:
                run, state = None, "error"
                error = ("No speech engine on the server. Add a Hugging Face API key, "
                         "or install one: uv sync --extra voice")
            except Exception as e:
                run, state, error = None, "error", f"Couldn't load {model}: {e}"
            if gen != self._generation:
                return  # the setting changed again while this loaded
            self._run, self.state, self.error = run, state, error
            if error:
                log.error("voice: %s", error)
            self._changed()

        threading.Thread(target=load, name="buddy-ears-load", daemon=True).start()

    def _changed(self) -> None:
        if self.on_change:
            self.on_change()

    async def hear(self, pcm: bytes, hint: Hint | None = None) -> tuple[str, str | None]:
        """The text and its language ("en"/"sw", or None when it can't tell).
        Anything in another language or script comes back empty."""
        run = self._run
        if run is None:
            return "", None
        async with self._lock:
            try:
                text, lang = await asyncio.to_thread(run, pcm, hint or Hint())
            except Exception as e:
                log.warning("voice: transcription failed: %s", e)
                self.error = str(e)[:300]
                return "", None
        text = (text or "").strip()
        guessed = guess_lang(text)
        if guessed == "other":
            return "", "other"
        return text, lang if lang in LANGS else guessed

    async def transcribe(self, pcm: bytes) -> str:
        return (await self.hear(pcm))[0]

    def claim_wake(self, device: str) -> bool:
        """Two devices in one room both hear "Buddy": only the first answers."""
        now = time.monotonic()
        last = self._last_wake
        if last and now - last[0] < 2.5 and last[1] != device:
            return False
        self._last_wake = (now, device)
        return True


def _with_hint(run: Transcribe) -> Callable[[bytes, Hint], tuple[str, str | None]]:
    """Engines take (pcm, hint) and say the language; a plain pcm -> text
    function (tests, or your own) is wrapped to look the same."""
    try:
        takes_hint = len(inspect.signature(run).parameters) >= 2
    except (TypeError, ValueError):
        takes_hint = False

    def call(pcm: bytes, hint: Hint) -> tuple[str, str | None]:
        out = run(pcm, hint) if takes_hint else run(pcm)
        return out if isinstance(out, tuple) else (out, None)

    return call


# ---- one device's microphone ----------------------------------------------------
@dataclass
class Heard:
    text: str
    wake: bool


@dataclass
class Typed:
    """Dictation: steps for the device to type, and what to show."""
    ops: list[dict] = field(default_factory=list)
    note: str | None = None
    lang: str | None = None


class Listener:
    """Follows one device's stream and decides what of it goes back."""

    FOLLOW_UP_S = 8.0  # after a bare "Buddy", the next sentence counts
    MAX_QUEUE = 3

    def __init__(self, ears: Ears, device_id: str, on_heard: Callable[[Heard], Awaitable[None]],
                 vocab: Vocab | None = None, on_typed: Callable[[Typed], Awaitable[None]] | None = None):
        self.ears = ears
        self.device_id = device_id
        self.on_heard = on_heard
        self.on_typed = on_typed
        self.vocab = vocab
        self.open = False  # in a conversation, or waiting on a spoken yes/no
        self.awake_until = 0.0
        self.dictation: Dictation | None = None  # typing what you say, instead of listening for Buddy
        self.seg = Segmenter()
        self.queue: asyncio.Queue[bytes] = asyncio.Queue()
        self.task = asyncio.create_task(self._work())

    @property
    def dictating(self) -> bool:
        return self.dictation is not None

    def dictate(self, on: bool) -> None:
        if on and self.dictation is None:
            self.dictation = Dictation(self.vocab)
            # Dictation can run longer than a request: let a sentence run on.
            self.seg.max_frames = 30 * 50
        elif not on:
            self.dictation = None
            self.seg.max_frames = int(15.0 * 50)

    def feed(self, pcm: bytes) -> None:
        for sentence in self.seg.feed(pcm):
            self._queue(sentence)

    def flush(self) -> None:
        if sentence := self.seg.flush():
            self._queue(sentence)

    def _queue(self, sentence: bytes) -> None:
        if self.queue.qsize() >= self.MAX_QUEUE and not self.dictating:
            return  # falling behind: drop rather than answer late (but never drop dictation)
        self.queue.put_nowait(sentence)

    def hint(self) -> Hint:
        if not self.vocab:
            return Hint(prompt=self.ears.wake_word.capitalize() + "." if not self.dictating else "")
        context = self.dictation.context() if self.dictation else ""
        prompt = self.vocab.prompt(context)
        if not self.dictating:
            prompt = (self.ears.wake_word.capitalize() + ", " + prompt).strip(", ")
        return Hint(prompt=prompt, prefer=self.vocab.prefer())

    async def _work(self) -> None:
        while True:
            pcm = await self.queue.get()
            text, lang = await self.ears.hear(pcm, self.hint())
            if self.vocab and text:
                text = self.vocab.apply(text)
                self.vocab.note_lang(lang)
            try:
                if self.dictation is not None:
                    out = self.type(text, lang)
                    if isinstance(out, Heard):
                        await self.on_heard(out)
                    elif out and self.on_typed:
                        await self.on_typed(out)
                elif heard := self.decide(text):
                    await self.on_heard(heard)
            except Exception:
                return

    def type(self, text: str, lang: str | None = None) -> Typed | Heard | None:
        """Dictation: a sentence becomes typing, unless it starts with Buddy's name
        ("Buddy, what's the time?"), which goes to Buddy as usual."""
        if self.dictation is None or is_junk(text):
            return None
        now = time.monotonic()
        rest = find_name(text, self.ears.wake_word)
        for_buddy: str | None = None
        if rest is not None:
            if not self.ears.claim_wake(self.device_id):
                return None
            if not rest:  # a bare "Buddy": the next sentence is for him, not the page
                self.awake_until = now + self.FOLLOW_UP_S
                return None
            for_buddy = rest
        elif now < self.awake_until:
            self.awake_until = 0.0
            for_buddy = text
        if for_buddy is not None:
            if normalize(for_buddy) in STOP:
                self.dictate(False)
                return Typed([{"t": "stop"}], None, lang)
            return Heard(for_buddy, True)
        ops, note = self.dictation.handle(text)
        if ops and ops[0]["t"] == "stop":
            self.dictate(False)
        return Typed(ops, note, lang) if ops or note else None

    def decide(self, text: str, now: float | None = None) -> Heard | None:
        now = time.monotonic() if now is None else now
        text = text.strip()
        if is_junk(text):
            return None
        rest = find_name(text, self.ears.wake_word)
        if rest is not None:
            if not self.ears.claim_wake(self.device_id):
                return None
            if not rest:
                self.awake_until = now + self.FOLLOW_UP_S
            return Heard(rest, True)
        if now < self.awake_until:
            self.awake_until = 0.0
            return Heard(text, True)
        if self.open:
            return Heard(text, False)
        return None  # not for Buddy: dropped, never stored

    def close(self) -> None:
        self.task.cancel()
