"""Model choice and provider API keys, editable from the apps."""

from __future__ import annotations

import json
from pathlib import Path

from pydantic import BaseModel, Field

from .config import write_private

PROVIDER_KEYS = ("gemini_api_key", "openai_api_key", "anthropic_api_key", "huggingface_api_key")
WAKE_WORD = r"^[A-Za-z][A-Za-z' -]{1,29}$"


class Settings(BaseModel):
    provider_model: str = "google-gla:gemini-2.5-flash"
    gemini_api_key: str | None = None
    openai_api_key: str | None = None
    anthropic_api_key: str | None = None
    web_search: bool = False
    approval_timeout_seconds: int = Field(default=300, ge=15, le=3600)
    shell_timeout_seconds: int = Field(default=120, ge=5, le=3600)
    # Hearing "Buddy": a speech-recognition model from Hugging Face. With the
    # key it runs on Hugging Face; without it, on this server.
    huggingface_api_key: str | None = None
    voice_model: str | None = Field(default=None, max_length=300)
    wake_word: str = Field(default="buddy", pattern=WAKE_WORD)
    # Talking back: a Gemini Live conversation (uses the Gemini key).
    voice_live: bool = False
    voice_live_model: str = Field(default="gemini-3.1-flash-live-preview", max_length=120)
    voice_name: str | None = Field(default=None, max_length=40)

    def public_view(self) -> dict:
        """What the apps get back: keys are never sent out, only whether they're set."""
        data = self.model_dump(exclude=set(PROVIDER_KEYS))
        # Not a setting: every action waits for a person, always. Reported so
        # the apps can show it, and anything sent back for it is ignored.
        data["hitl_mandatory"] = True
        for name in PROVIDER_KEYS:
            value = getattr(self, name)
            data[name.replace("_api_key", "_key_set")] = bool(value)
            data[name.replace("_api_key", "_key_hint")] = f"…{value[-4:]}" if value else None
        return data


class SettingsUpdate(BaseModel):
    """Partial update. A key left out (or null) is kept; an empty string clears it."""

    provider_model: str | None = None
    gemini_api_key: str | None = None
    openai_api_key: str | None = None
    anthropic_api_key: str | None = None
    web_search: bool | None = None
    approval_timeout_seconds: int | None = Field(default=None, ge=15, le=3600)
    shell_timeout_seconds: int | None = Field(default=None, ge=5, le=3600)
    huggingface_api_key: str | None = None
    voice_model: str | None = Field(default=None, max_length=300)  # "" turns hearing off
    wake_word: str | None = Field(default=None, pattern=WAKE_WORD)
    voice_live: bool | None = None
    voice_live_model: str | None = Field(default=None, min_length=1, max_length=120)
    voice_name: str | None = Field(default=None, max_length=40)  # "" for the default voice


class SettingsStore:
    def __init__(self, path: Path):
        self.path = path
        self.current = self._load()

    def _load(self) -> Settings:
        if self.path.exists():
            return Settings.model_validate(json.loads(self.path.read_text()))
        return Settings()

    def update(self, patch: SettingsUpdate) -> Settings:
        data = self.current.model_dump()
        for field, value in patch.model_dump(exclude_unset=True).items():
            if value is None:
                continue
            if field in PROVIDER_KEYS or field in ("voice_model", "voice_name"):
                value = value.strip() or None
            data[field] = value
        self.current = Settings.model_validate(data)
        write_private(self.path, self.current.model_dump_json(indent=2))
        return self.current
