"""Which shell commands count as harmless look-ups.

Only used when you switch "HITL approval mandatory" off. Then these run without
asking; everything else still waits for you. The model's own risk rating is
never trusted for this: the command has to pass the rules below.

The list is deliberately short. Nothing that prints file contents, touches the
network, or can change state with the right flag is on it.
"""

from __future__ import annotations

import re
import shlex

# Anything that chains, redirects, substitutes or expands is out.
_SHELL_META = re.compile(r"[;&|<>`$(){}\\\n\r*?\[\]~!#]")

_ANY_ARGS = {"uptime", "df", "du", "free", "lsblk", "lscpu", "nproc", "id", "uname", "w", "who", "ps", "ls", "ss", "sensors", "vmstat"}
_NO_ARGS = {"whoami", "nvidia-smi"}

_DOCKER = {"ps", "images", "version", "info", "top"}
_DOCKER_COMPOSE = {"ps", "ls"}
_SYSTEMCTL = {"status", "is-active", "is-enabled", "is-failed", "list-units", "list-timers", "list-unit-files", "--failed"}
_JOURNAL_BANNED = ("--vacuum", "--rotate", "--flush", "--sync", "--relinquish", "--setup-keys", "--update-catalog", "-f", "--follow")
_IP_OBJECTS = {"addr", "a", "address", "route", "r", "link", "l", "neigh", "n"}
_IP_VERBS_BANNED = {"add", "del", "delete", "set", "flush", "change", "replace", "append", "exec", "save", "restore"}


def is_read_only(command: str) -> bool:
    if not command or _SHELL_META.search(command):
        return False
    try:
        argv = shlex.split(command)
    except ValueError:
        return False
    if not argv:
        return False
    if argv[0] == "sudo":
        argv = argv[1:]
        if not argv or argv[0].startswith("-"):
            return False
    cmd, args = argv[0], argv[1:]

    if cmd in _ANY_ARGS:
        return True
    if cmd in _NO_ARGS:
        return not args
    if cmd == "hostname":
        return all(a in ("-I", "-i", "-f", "-s", "-A") for a in args)
    if cmd == "date":
        return all(a.startswith("+") for a in args)
    if cmd == "docker":
        if not args:
            return False
        if args[0] == "stats":
            return "--no-stream" in args
        if args[0] == "compose":
            sub = [a for a in args[1:] if not a.startswith("-")]
            return bool(sub) and sub[0] in _DOCKER_COMPOSE
        if args[0] == "container":
            return args[1:2] == ["ls"]
        return args[0] in _DOCKER
    if cmd == "systemctl":
        sub = [a for a in args if not a.startswith("-") or a == "--failed"]
        return bool(sub) and sub[0] in _SYSTEMCTL
    if cmd == "journalctl":
        return not any(a.startswith(_JOURNAL_BANNED) for a in args)
    if cmd == "tailscale":
        return args[:1] in (["status"], ["ip"], ["version"])
    if cmd == "ip":
        words = [a for a in args if not a.startswith("-")]
        return bool(words) and words[0] in _IP_OBJECTS and not (set(words) & _IP_VERBS_BANNED)
    return False
