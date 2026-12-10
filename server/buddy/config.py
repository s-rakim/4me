"""Where Buddy keeps its files, and how the auth key is loaded."""

from __future__ import annotations

import hmac
import os
import secrets
from pathlib import Path

DATA_DIR = Path(os.environ.get("BUDDY_DATA_DIR", Path(__file__).resolve().parent.parent / "data"))
SETTINGS_FILE = DATA_DIR / "settings.json"
AUTH_KEY_FILE = DATA_DIR / "auth_key"
AUDIT_DB = DATA_DIR / "audit.sqlite3"


def write_private(path: Path, text: str) -> None:
    """Write a file only the owner can read (keys live in these)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.chmod(path, 0o600)


def load_auth_key() -> tuple[str, bool]:
    """Return (key, created_now).

    BUDDY_AUTH_KEY wins if set. Otherwise the key is read from data/auth_key,
    and generated there on first start.
    """
    env_key = os.environ.get("BUDDY_AUTH_KEY", "").strip()
    if env_key:
        if len(env_key) < 24:
            raise SystemExit("BUDDY_AUTH_KEY is too short, use at least 24 characters.")
        return env_key, False
    if AUTH_KEY_FILE.exists():
        return AUTH_KEY_FILE.read_text().strip(), False
    key = secrets.token_urlsafe(32)
    write_private(AUTH_KEY_FILE, key + "\n")
    return key, True


def key_matches(given: str | None, expected: str) -> bool:
    if not given:
        return False
    return hmac.compare_digest(given.encode(), expected.encode())
