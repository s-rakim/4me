"""Gmail and Google Calendar, through your own Google account.

Connect once with `buddy-server google-login --client-secret client_secret.json`.
Until then the Gmail/Calendar tools are hidden from the model.
"""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
from pathlib import Path
from typing import Any

SCOPES = [
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/calendar.events",
]
MAX_BODY = 6000


class Workspace:
    def __init__(self, token_path: Path, services: dict[str, Any] | None = None):
        self.token_path = token_path
        self._services = services or {}  # tests inject fakes here

    @property
    def connected(self) -> bool:
        return bool(self._services) or self.token_path.exists()

    def _service(self, name: str, version: str):
        if name in self._services:
            return self._services[name]
        from google.auth.transport.requests import Request
        from google.oauth2.credentials import Credentials
        from googleapiclient.discovery import build

        from .config import write_private

        creds = Credentials.from_authorized_user_file(str(self.token_path), SCOPES)
        if not creds.valid and creds.expired and creds.refresh_token:
            creds.refresh(Request())
            write_private(self.token_path, creds.to_json())
        svc = build(name, version, credentials=creds, cache_discovery=False)
        self._services[name] = svc
        return svc

    # ---- calendar -----------------------------------------------------
    async def upcoming_events(self, days: int) -> list[dict]:
        def go():
            now = dt.datetime.now(dt.timezone.utc)
            res = self._service("calendar", "v3").events().list(
                calendarId="primary",
                timeMin=now.isoformat(),
                timeMax=(now + dt.timedelta(days=days)).isoformat(),
                singleEvents=True,
                orderBy="startTime",
                maxResults=50,
            ).execute()
            return [
                {
                    "id": e.get("id"),
                    "title": e.get("summary", "(no title)"),
                    "start": e.get("start", {}).get("dateTime") or e.get("start", {}).get("date"),
                    "end": e.get("end", {}).get("dateTime") or e.get("end", {}).get("date"),
                    "location": e.get("location"),
                }
                for e in res.get("items", [])
            ]

        return await asyncio.to_thread(go)

    async def add_event(self, title: str, start: str, end: str, description: str = "", location: str = "") -> dict:
        def go():
            body = {"summary": title, "start": _when(start), "end": _when(end)}
            if description:
                body["description"] = description
            if location:
                body["location"] = location
            e = self._service("calendar", "v3").events().insert(calendarId="primary", body=body).execute()
            return {"id": e.get("id"), "link": e.get("htmlLink")}

        return await asyncio.to_thread(go)

    # ---- gmail --------------------------------------------------------
    async def search_mail(self, query: str, limit: int) -> list[dict]:
        def go():
            gm = self._service("gmail", "v1").users().messages()
            ids = gm.list(userId="me", q=query, maxResults=limit).execute().get("messages", [])
            out = []
            for m in ids:
                msg = gm.get(userId="me", id=m["id"], format="metadata",
                             metadataHeaders=["From", "Subject", "Date"]).execute()
                h = {x["name"]: x["value"] for x in msg.get("payload", {}).get("headers", [])}
                out.append({
                    "id": m["id"],
                    "from": h.get("From"),
                    "subject": h.get("Subject"),
                    "date": h.get("Date"),
                    "snippet": msg.get("snippet", ""),
                    "unread": "UNREAD" in msg.get("labelIds", []),
                })
            return out

        return await asyncio.to_thread(go)

    async def read_mail(self, message_id: str) -> dict:
        def go():
            msg = self._service("gmail", "v1").users().messages().get(userId="me", id=message_id, format="full").execute()
            payload = msg.get("payload", {})
            h = {x["name"]: x["value"] for x in payload.get("headers", [])}
            body = _plain_text(payload)
            if len(body) > MAX_BODY:
                body = body[:MAX_BODY] + "\n…[cut]"
            return {"id": message_id, "from": h.get("From"), "subject": h.get("Subject"), "date": h.get("Date"), "body": body}

        return await asyncio.to_thread(go)

    async def archive(self, message_ids: list[str]) -> int:
        def go():
            self._service("gmail", "v1").users().messages().batchModify(
                userId="me", body={"ids": message_ids, "removeLabelIds": ["INBOX"]}
            ).execute()
            return len(message_ids)

        return await asyncio.to_thread(go)


def _when(value: str) -> dict:
    """'2026-12-11' -> all-day; anything with a time -> dateTime."""
    return {"date": value} if len(value) == 10 else {"dateTime": value}


def _plain_text(part: dict) -> str:
    if part.get("mimeType") == "text/plain" and part.get("body", {}).get("data"):
        return base64.urlsafe_b64decode(part["body"]["data"]).decode(errors="replace")
    for sub in part.get("parts", []) or []:
        text = _plain_text(sub)
        if text:
            return text
    return ""


def login(client_secret: Path, token_path: Path, port: int = 8765) -> None:
    """One-time Google sign-in. Open the printed link in a browser."""
    from google_auth_oauthlib.flow import InstalledAppFlow

    from .config import write_private

    flow = InstalledAppFlow.from_client_secrets_file(str(client_secret), SCOPES)
    print(f"If this is a headless server, first run on your PC:  ssh -L {port}:localhost:{port} <server>")
    creds = flow.run_local_server(host="localhost", port=port, open_browser=False,
                                  authorization_prompt_message="Open this link to connect Google:\n{url}\n")
    write_private(token_path, creds.to_json())
    print(f"Connected. Token saved to {token_path}")
