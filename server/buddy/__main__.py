"""Start Buddy: `buddy-server` or `python -m buddy`."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys

import uvicorn

from . import config
from .app import create_app


def tailscale_ip() -> str | None:
    if not shutil.which("tailscale"):
        return None
    try:
        out = subprocess.run(["tailscale", "ip", "-4"], capture_output=True, text=True, timeout=5)
    except Exception:
        return None
    ip = out.stdout.strip().splitlines()
    return ip[0] if out.returncode == 0 and ip else None


def main() -> None:
    parser = argparse.ArgumentParser(prog="buddy-server")
    parser.add_argument("--host", help="Address to listen on (default: this machine's Tailscale IP)")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--show-key", action="store_true", help="Print the auth key and exit")
    parser.add_argument("--google-login", metavar="CLIENT_SECRET_JSON",
                        help="Connect Gmail/Calendar using an OAuth client file from Google Cloud, then exit")
    args = parser.parse_args()

    if args.google_login:
        from pathlib import Path

        from .workspace import login
        login(Path(args.google_login), config.DATA_DIR / "google_token.json")
        return

    key, created = config.load_auth_key()
    if args.show_key:
        print(key)
        return

    host = args.host or tailscale_ip()
    if host is None:
        sys.exit("Couldn't find a Tailscale IP. Is Tailscale up? Or pass --host explicitly.")
    if host in ("0.0.0.0", "::"):
        print("Warning: listening on every interface. Only tailnet addresses will be let in, "
              "but binding to the Tailscale IP is safer.", file=sys.stderr)

    if hasattr(os, "geteuid") and os.geteuid() != 0:
        print("Note: not running as root, so Buddy can only do what this user can. "
              "The systemd unit in deploy/ runs it as root.", file=sys.stderr)
    mcp = config.DATA_DIR / "mcp.json"
    if mcp.exists():
        print(f"Loading MCP servers from {mcp}. Every call they make waits for your approval.")

    if created:
        print(f"\nNew auth key created in {config.AUTH_KEY_FILE}:\n\n    {key}\n\n"
              "Enter it in the Buddy app. Show it again with: buddy-server --show-key\n")
    print(f"Buddy listening on http://{host}:{args.port}")
    uvicorn.run(create_app(auth_key=key), host=host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
