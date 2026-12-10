"""Append-only record of everything Buddy asked to do and what you decided."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from pathlib import Path


class AuditLog:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._db = sqlite3.connect(path, check_same_thread=False)
        os.chmod(path, 0o600)
        self._db.execute(
            """CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts REAL NOT NULL,
                event TEXT NOT NULL,
                ref TEXT,
                detail TEXT NOT NULL
            )"""
        )
        self._db.commit()

    def write(self, event: str, ref: str | None = None, **detail) -> None:
        with self._lock:
            self._db.execute(
                "INSERT INTO events (ts, event, ref, detail) VALUES (?, ?, ?, ?)",
                (time.time(), event, ref, json.dumps(detail, default=str)),
            )
            self._db.commit()

    def recent(self, limit: int = 100) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                "SELECT ts, event, ref, detail FROM events ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
        return [{"ts": ts, "event": ev, "ref": ref, **json.loads(d)} for ts, ev, ref, d in rows]
