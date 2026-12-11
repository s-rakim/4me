"""Dictation: what you say, typed where your cursor is. English and Swahili.

You start it by hand (a hotkey on the desktop, the accessibility button on
Android) and the device streams the mic as usual. Each sentence comes back as
typing steps instead of going to Buddy: the words are typed into whatever app
has your cursor, and nothing you dictate reaches the AI model or the audit log.

Spoken commands become keys and edits here, in either language:
  comma / koma, full stop / kituo kikuu, question mark / alama ya kuuliza,
  new line / mstari mpya, scratch that / futa hiyo, press enter / bonyeza enter,
  stop typing / acha kuandika, ...

It learns as you go. "correct Sara to Sarah" (sahihisha ... kuwa ...) fixes
what was just typed and remembers the fix; "spell N Y O K A B I" types a name
and remembers it; the speech model is nudged towards your words and towards
the language you speak most.
"""

from __future__ import annotations

import json
import os
import re
import threading
import unicodedata
from pathlib import Path

LANGS = ("en", "sw")

# ---- which language is this? -----------------------------------------------------
_EN = set("""
the a an and or but is are was were be been am to of in on at for with from by that this these those it its
you your i me my we our us they them their he him his she her not no yes do does did have has had what when
where who how why which can could will would should shall may might must please thanks thank hello hi okay
there here just about into over after before then than so if because also very really going want need
""".split())
_SW = set("""
na ya wa la za cha vya kwa ni si katika kwenye hii huu hiyo huyo hayo hao hizi hapa pale huko sasa leo jana
kesho bado pia tu sana kama lakini au kwamba mimi wewe yeye sisi ninyi nyinyi wao nini gani wapi lini vipi
ndiyo ndio hapana asante tafadhali habari sawa nzuri mzuri vizuri kuna hakuna nataka unataka anataka tunataka
nina una ana tuna mna wana rafiki nyumbani kazi saa siku wiki mwezi mwaka mtu watu kitu vitu mahali wakati
nimefika nakuja naenda twende njoo karibu pole poa shikamoo mambo
""".split())


def guess_lang(text: str) -> str | None:
    """"en" or "sw"; "other" when the text isn't even in the Latin alphabet (so it
    can't be either: a misheard sentence); None when there's too little to tell."""
    letters = [c for c in text if c.isalpha()]
    if not letters:
        return None
    latin = sum(1 for c in letters if c.isascii() or "LATIN" in unicodedata.name(c, ""))
    if latin / len(letters) < 0.6:
        return "other"
    words = re.findall(r"[a-z']+", text.lower())
    if not words:
        return None
    en = sum(w in _EN for w in words)
    sw = sum(w in _SW for w in words)
    longer = [w for w in words if len(w) > 2]
    if longer:
        # Swahili words end in a vowel almost without exception; English ones often don't.
        vowels = sum(w[-1] in "aeiou" for w in longer) / len(longer)
        if vowels >= 0.85 and len(longer) >= 2:
            sw += 1.5
        elif vowels <= 0.5:
            en += 1.5
    if en == sw:
        return None
    return "en" if en > sw else "sw"


# ---- what Buddy has learned ----------------------------------------------------------
_WORD = re.compile(r"^[\w][\w' .-]{0,39}$")


def clean_word(text: str) -> str | None:
    """A name or phrase worth remembering: letters, digits, spaces, ' . -; at most
    four words and 40 characters. Anything else (instructions, say) is refused,
    since these words end up in what the speech model and Buddy are told."""
    t = re.sub(r"\s+", " ", text).strip(" .,;:!?\"")
    if not t or not _WORD.match(t) or len(t.split()) > 4 or "_" in t:
        return None
    return t


class Vocab:
    """Your names, spellings and fixes, plus which language you speak more.
    Kept in vocab.json next to the settings; editable in the app."""

    MAX = 500

    def __init__(self, path: Path):
        self.path = path
        self.words: dict[str, int] = {}
        self.fixes: dict[str, str] = {}
        self.langs: dict[str, int] = {"en": 0, "sw": 0}
        self._lock = threading.Lock()
        self._pattern: re.Pattern[str] | None = None
        self._load()

    # -- storage
    def _load(self) -> None:
        try:
            data = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        for w, n in (data.get("words") or {}).items():
            if isinstance(w, str) and isinstance(n, int) and clean_word(w) == w:
                self.words[w] = max(1, n)
        for h, w in (data.get("fixes") or {}).items():
            if isinstance(h, str) and isinstance(w, str) and clean_word(h) and clean_word(w) == w:
                self.fixes[_key(h)] = w
        for lang in LANGS:
            n = (data.get("langs") or {}).get(lang)
            if isinstance(n, int) and n >= 0:
                self.langs[lang] = n
        self._pattern = None

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"words": self.words, "fixes": self.fixes, "langs": self.langs},
                                  ensure_ascii=False, indent=1))
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    # -- reading
    def snapshot(self) -> dict:
        with self._lock:
            return {
                "words": [w for w, _ in sorted(self.words.items(), key=lambda kv: -kv[1])],
                "fixes": [{"heard": h, "write": w} for h, w in self.fixes.items()],
                "langs": dict(self.langs),
            }

    def top_words(self, n: int = 40) -> list[str]:
        with self._lock:
            return [w for w, _ in sorted(self.words.items(), key=lambda kv: -kv[1])[:n]]

    def prefer(self) -> str | None:
        """The language you've used more, once there's enough to go on."""
        en, sw = self.langs["en"], self.langs["sw"]
        if en + sw < 5 or en == sw:
            return None
        return "en" if en > sw else "sw"

    def prompt(self, context: str = "") -> str:
        """What the speech model is told to expect: your words, then what came just before."""
        words = ", ".join(self.top_words(30))
        text = (words + ". " if words else "") + context[-160:]
        return text.strip()

    def apply(self, text: str) -> str:
        """Swaps what the speech model keeps getting wrong for what you taught it."""
        with self._lock:
            if not self.fixes:
                return text
            if self._pattern is None:
                alts = sorted(self.fixes, key=len, reverse=True)
                self._pattern = re.compile(
                    r"(?<![\w'])(?:" + "|".join(re.escape(a).replace(r"\ ", r"\s+") for a in alts) + r")(?![\w'])",
                    re.IGNORECASE)
            fixes, pattern = dict(self.fixes), self._pattern
        return pattern.sub(lambda m: fixes.get(_key(m.group(0)), m.group(0)), text)

    # -- learning
    def note_lang(self, lang: str | None) -> None:
        if lang not in LANGS:
            return
        with self._lock:
            self.langs[lang] += 1
            if sum(self.langs.values()) % 5 == 0:
                self._save()

    def learn_word(self, word: str) -> str | None:
        w = clean_word(word)
        if not w:
            return None
        with self._lock:
            self.words[w] = self.words.pop(w, 0) + 1
            while len(self.words) > self.MAX:
                self.words.pop(min(self.words, key=self.words.__getitem__))
            self._save()
        return w

    def learn_fix(self, heard: str, write: str) -> tuple[str, str] | None:
        h, w = clean_word(heard), clean_word(write)
        if not h or not w or h == w:
            return None
        with self._lock:
            self.fixes.pop(_key(h), None)
            self.fixes[_key(h)] = w
            while len(self.fixes) > self.MAX:
                self.fixes.pop(next(iter(self.fixes)))
            self.words[w] = self.words.pop(w, 0) + 1
            self._pattern = None
            self._save()
        return h, w

    def forget(self, word: str | None = None, heard: str | None = None) -> bool:
        with self._lock:
            gone = False
            if word and word in self.words:
                del self.words[word]
                gone = True
            if heard and _key(heard) in self.fixes:
                del self.fixes[_key(heard)]
                self._pattern = None
                gone = True
            if gone:
                self._save()
            return gone


def _key(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip().lower()


# ---- spoken commands ---------------------------------------------------------------
def normalize(text: str) -> str:
    """Lowercase words only: how a whole-sentence command is recognised."""
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s']", " ", text.lower())).strip()


STOP = {"stop typing", "stop dictation", "stop dictating", "stop listening",
        "acha kuandika", "simamisha kuandika", "maliza kuandika", "acha imla"}
SCRATCH = {"scratch that", "delete that", "undo that", "remove that",
           "futa hiyo", "futa hilo", "futa hicho", "futa hayo", "futa hii", "futa"}
UPPER = {"uppercase that", "capitalize that", "capitalise that", "caps that", "all caps that", "herufi kubwa"}
LOWER = {"lowercase that", "no caps that", "herufi ndogo"}
NEW_LINE = {"new line", "next line", "mstari mpya"}
NEW_PARAGRAPH = {"new paragraph", "aya mpya"}

_CORRECT = re.compile(
    r"^(?:correct|sahihisha|rekebisha)\s+(.+?)\s+(?:to|into|kuwa|iwe|liwe|kwa)\s+(.+)$",
    re.IGNORECASE)
_SPELL = re.compile(r"^(?:spell|spelling|herufi|andika herufi)\s+(.+)$", re.IGNORECASE)
_ADD = re.compile(r"^(?:add word|add the word|remember the word|ongeza neno|kumbuka neno)\s+(.+)$", re.IGNORECASE)
_PRESS = re.compile(r"^(?:press|hit|bonyeza|bofya)\s+(.+)$", re.IGNORECASE)

# Things you can say after "press". Keys go through as keys; symbols are typed.
_SHORTCUTS = {
    "undo": "ctrl+z", "redo": "ctrl+y", "copy": "ctrl+c", "paste": "ctrl+v", "cut": "ctrl+x",
    "select all": "ctrl+a", "save": "ctrl+s", "new tab": "ctrl+t", "print": "ctrl+p", "find": "ctrl+f",
}
_KEYS = {
    "enter": "enter", "return": "enter", "ingiza": "enter",
    "tab": "tab", "backspace": "backspace", "back space": "backspace", "delete": "delete", "del": "delete",
    "escape": "escape", "esc": "escape", "space": "space", "nafasi": "space",
    "up": "up", "down": "down", "left": "left", "right": "right",
    "juu": "up", "chini": "down", "kushoto": "left", "kulia": "right",
    "home": "home", "end": "end", "page up": "pageup", "page down": "pagedown",
    **{f"f{i}": f"f{i}" for i in range(1, 13)},
}
_MODS = {"control": "ctrl", "ctrl": "ctrl", "kontroli": "ctrl", "shift": "shift", "alt": "alt",
         "windows": "win", "window": "win", "win": "win", "super": "win", "command": "win"}
_SYMBOLS = {
    "colon": ":", "semicolon": ";", "semi colon": ";", "at": "@", "at sign": "@", "hash": "#", "hashtag": "#",
    "pound": "#", "dollar": "$", "percent": "%", "caret": "^", "ampersand": "&", "and sign": "&",
    "star": "*", "asterisk": "*", "underscore": "_", "plus": "+", "equals": "=", "slash": "/",
    "forward slash": "/", "backslash": "\\", "back slash": "\\", "tilde": "~", "pipe": "|", "dash": "-",
    "hyphen": "-", "em dash": "—", "quote": '"', "apostrophe": "'", "question mark": "?",
    "exclamation mark": "!", "comma": ",", "period": ".", "full stop": ".",
}


def key_combo(phrase: str) -> dict | None:
    """'control shift t' -> key ctrl+shift+t; 'colon' -> type ':'; anything else None."""
    p = normalize(phrase)
    if p in _SHORTCUTS:
        return {"t": "key", "keys": _SHORTCUTS[p]}
    if p in _SYMBOLS:
        return {"t": "type", "text": _SYMBOLS[p], "raw": True}
    for multi in ("page up", "page down", "back space", "select all", "new tab", "semi colon"):
        p = p.replace(multi, multi.replace(" ", "_"))
    mods: list[str] = []
    words = p.split()
    for i, w in enumerate(words):
        w = w.replace("_", " ")
        if w in _MODS:
            if _MODS[w] not in mods:
                mods.append(_MODS[w])
            continue
        if i != len(words) - 1:
            return None
        key = _KEYS.get(w) or (w if re.fullmatch(r"[a-z0-9]", w) else None)
        if not key or (len(key) == 1 and not mods):
            return None  # "press a" alone is just dictation
        return {"t": "key", "keys": "+".join([*mods, key])}
    return None


# Spoken punctuation inside a sentence. Whisper often adds its own commas and
# full stops around these words, so those are swallowed with them.
_AROUND = r"[\s,.;:!?]*"
_INLINE: list[tuple[str, str]] = [
    (r"question mark|alama ya kuuliza", "\x10?"),
    (r"exclamation (?:mark|point)|alama ya mshangao", "\x10!"),
    (r"full stop|kituo kikuu", "\x10."),
    (r"semi ?colon|nukta mkato", "\x10;"),
    (r"nukta mbili", "\x10:"),
    (r"comma|koma", "\x10,"),
    (r"new paragraph|aya mpya", "\x11\n\n"),
    (r"new line|next line|mstari mpya", "\x11\n"),
    (r"open quote|fungua nukuu", "\x12\""),
    (r"close quote|funga nukuu", "\x13\""),
    (r"open (?:bracket|paren(?:thesis)?)|fungua mabano", "\x12("),
    (r"close (?:bracket|paren(?:thesis)?)|funga mabano", "\x13)"),
    (r"hyphen|kistari", "\x14-"),
]
# Swahili "nukta" is an ordinary word too ("subiri nukta moja"), so it only counts
# as a full stop at the very end of what you said. English "period" never does
# ("the trial period"): say "full stop".
_END_STOP = re.compile(r"[\s,.;:!?]*\bnukta[\s.!?]*$", re.IGNORECASE)


def punctuate(text: str) -> str:
    text = _END_STOP.sub("\x10.", text)
    for words, mark in _INLINE:
        text = re.sub(rf"{_AROUND}\b(?:{words})\b{_AROUND}", f" {mark} ", text, flags=re.IGNORECASE)
    text = re.sub(r"\s*\x10(.)\s*", r"\1 ", text)        # attaches to the word before
    text = re.sub(r"[ \t]*\x11(\n+)[ \t]*", r"\1", text)   # line breaks swallow the spaces round them
    text = re.sub(r"\s*\x12(.)\s*", r" \1", text)          # opening: space before, none after
    text = re.sub(r"\s*\x13(.)\s*", r"\1 ", text)          # closing: none before, space after
    text = re.sub(r"\s*\x14(.)\s*", r"\1", text)           # hyphen: joins the words
    text = re.sub(r"([,;:])\s*([.?!])", r"\2", text)       # ", ." left over from Whisper
    text = re.sub(r"([.?!])\s*\1+", r"\1", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"[ \t]+\n", "\n", text)
    return text.strip(" \t")


def _capitalize_sentences(text: str, at_start: bool) -> str:
    def up(m: re.Match[str]) -> str:
        return m.group(1) + m.group(2).upper()
    text = re.sub(r"([.?!]\s+|\n)(\w)", up, text)
    if at_start:
        text = re.sub(r"^(\W*)(\w)", up, text)
    return text


class Dictation:
    """One device's dictation: turns sentences into typing steps and keeps what
    it typed, so "scratch that" and "correct X to Y" know what to change."""

    MAX_HISTORY = 30

    def __init__(self, vocab: Vocab | None):
        self.vocab = vocab
        self.history: list[str] = []  # each chunk exactly as typed, with its leading space

    @property
    def tail(self) -> str:
        """What's just before the cursor, as far as Buddy knows ("" at the start)."""
        for chunk in reversed(self.history):
            if chunk:
                return chunk[-1]
        return ""

    def context(self) -> str:
        return "".join(self.history)[-200:].strip()

    def _push(self, chunk: str) -> dict:
        self.history.append(chunk)
        del self.history[:-self.MAX_HISTORY]
        return {"t": "type", "text": chunk}

    def _chunk(self, words: str) -> str:
        tail = self.tail
        start = tail in ("", "\n") or tail in ".?!"
        text = _capitalize_sentences(punctuate(words), at_start=start)
        if not text:
            return ""
        joins = tail in ("", "\n", " ", "(", '"', "-") or text[0] in ",.;:?!)\n"
        return text if joins else " " + text

    def handle(self, text: str) -> tuple[list[dict], str | None]:
        """Steps for the device, and a short note to show (what was learned, say)."""
        text = text.strip()
        cmd = normalize(text)
        if not cmd:
            return [], None
        light = re.sub(r"\s+", " ", re.sub(r"[.,!?;:\"]+", " ", text)).strip()

        if cmd in STOP:
            return [{"t": "stop"}], None
        if cmd in SCRATCH:
            if not self.history:
                return [], "Nothing to scratch"
            self.history.pop()
            return [{"t": "undo"}], None
        if cmd in UPPER or cmd in LOWER:
            if not self.history:
                return [], None
            last = self.history[-1]
            self.history[-1] = last.upper() if cmd in UPPER else last.lower()
            return [{"t": "redo", "text": self.history[-1]}], None
        if cmd in NEW_LINE or cmd in NEW_PARAGRAPH:
            return [self._push("\n" if cmd in NEW_LINE else "\n\n")], None
        if m := _CORRECT.match(light):
            return self._correct(m.group(1), m.group(2))
        if m := _SPELL.match(light):
            letters = re.findall(r"[^\W\d_]+|\d+", m.group(1))
            if letters and all(len(x) == 1 for x in letters) and len(letters) > 1:
                word = "".join(letters)
            elif len(letters) == 1:
                word = letters[0]
            else:
                word = ""
            if word:
                if word.isupper() and len(word) > 1:
                    word = word.capitalize()
                learned = self.vocab.learn_word(word) if self.vocab else None
                chunk = self._chunk(word)
                return [self._push(chunk)], (f"Learned {learned}" if learned else None)
        if m := _ADD.match(light):
            learned = self.vocab.learn_word(m.group(1)) if self.vocab else None
            return [], (f"Learned {learned}" if learned else "Couldn't learn that one")
        if m := _PRESS.match(light):
            op = key_combo(m.group(1))
            if op:
                if op["t"] == "type":
                    return [self._push(op["text"])], None
                if op["keys"] == "enter":
                    self.history.append("\n")
                elif op["keys"] == "backspace" and self.history:
                    last = self.history[-1][:-1]
                    self.history[-1:] = [last] if last else []
                return [op], None

        chunk = self._chunk(text)
        if not chunk:
            return [], None
        return [self._push(chunk)], None

    def _correct(self, heard: str, write: str) -> tuple[list[dict], str | None]:
        learned = self.vocab.learn_fix(heard, write) if self.vocab else None
        if not learned:
            return [], "Couldn't learn that correction"
        h, w = learned
        note = f"Learned: {h} → {w}"
        if not self.history:
            return [], note
        last = self.history[-1]
        pattern = re.compile(r"(?<![\w'])" + re.escape(h).replace(r"\ ", r"\s+") + r"(?![\w'])", re.IGNORECASE)
        if not pattern.search(last):
            return [], note
        self.history[-1] = pattern.sub(lambda _: w, last)
        return [{"t": "redo", "text": self.history[-1]}], note
