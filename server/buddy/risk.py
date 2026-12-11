"""Server-side checks on what an approval card shows.

The model rates the risk of its own calls. Normally that's fine, but a model
that has been talked into something by a web page, an email or command output
could label `rm -rf /` as low risk, which would turn a press-and-hold into a
single tap. The floors here only ever raise a rating, never lower it, so the
hold is there for the obviously dangerous cases whatever the model says.

The same goes for text that doesn't look like what it is: right-to-left
overrides and zero-width characters can make a command read differently from
how it runs. Those are made visible on the card.
"""

from __future__ import annotations

import re
import unicodedata
from pathlib import PurePosixPath

from .hub import Risk

_ORDER = {"low": 0, "medium": 1, "high": 2}


def at_least(risk: Risk, floor: Risk) -> Risk:
    return risk if _ORDER[risk] >= _ORDER[floor] else floor


def _rx(*patterns: str) -> re.Pattern:
    return re.compile("|".join(f"(?:{p})" for p in patterns), re.IGNORECASE)


# Destructive, security-related, or able to cut Buddy off from you.
_HIGH_SHELL = _rx(
    r"\brm\s+(?:[^|;&]*\s)?-[a-z]*[rf]",                  # rm -r / -f / -rf
    r"\brm\s+(?:[^|;&]*\s)?--(?:recursive|force)\b",
    r"\b(?:mkfs(?:\.\w+)?|fdisk|sfdisk|parted|wipefs|shred|blkdiscard)\b",
    r"\bdd\b[^|;&]*\bof=",
    r">\s*/dev/(?:sd|nvme|vd|mmcblk|hd)",
    r"\b(?:shutdown|reboot|poweroff|halt)\b",
    r"\binit\s+[06]\b",
    r"\bsystemctl\s+(?:reboot|poweroff|halt|kexec|isolate)\b",
    r"\bsystemctl\s+(?:stop|disable|mask|kill)\s+[^|;&]*\b(?:sshd?|tailscaled|buddy|networking|NetworkManager|systemd-networkd|docker)\b",
    r"(?<![/\w.-])(?:userdel|useradd|usermod|groupdel|passwd|chpasswd|visudo)\b",  # the commands, not /etc/passwd
    r"\b(?:chmod|chown|chgrp)\s+(?:[^|;&]*\s)?-[a-z]*R",
    r"\bchmod\s+(?:[^|;&]*\s)?[0-7]?777\b",
    r"\b(?:curl|wget)\b[^|;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b",
    r"\b(?:bash|sh)\s+<\s*\(\s*(?:curl|wget)\b",
    r"\bcrontab\s+(?:[^|;&]*\s)?-r\b",
    r"\b(?:apt(?:-get)?|aptitude)\s+(?:[^|;&]*\s)?(?:remove|purge|autoremove)\b",
    r"\b(?:dnf|yum)\s+(?:remove|erase)\b",
    r"\bpacman\s+-R",
    r"\b(?:docker|podman)\s+(?:system\s+prune|volume\s+(?:rm|prune)|image\s+prune\s+[^|;&]*-a)",
    r"\b(?:docker|podman)\s+compose\s+down\b[^|;&]*\s-v\b",
    r"\bgit\s+(?:push\b[^|;&]*\s(?:-f|--force)\b|reset\s+--hard|clean\s+-[a-z]*f)",
    r"\bfind\b[^|;&]*\s-delete\b",
    r"\btailscale\s+(?:down|logout)\b",
    r"\b(?:iptables|ip6tables|nft)\s+(?:[^|;&]*\s)?(?:-F|--flush|flush|-X|delete|-P\s+\w+\s+DROP)",
    r"\bufw\s+(?:disable|reset|delete|deny)\b",
    r"(?:>|\btee\b(?:\s+-a)?)\s*/(?:etc|boot|root/\.ssh)/",
    r"/etc/(?:sudoers|shadow|gshadow)",                    # reading these sends secrets to the model provider
    r"/etc/ssh/ssh_host_[\w-]+_key(?!\.pub)",
    r"\.ssh/(?:authorized_keys|id_[\w-]+)(?!\.pub)",
    r"\b(?:auth_key|google_token\.json|mcp\.json)\b",   # Buddy's own secrets and powers
)

# Changes things, but usually recoverable.
_MEDIUM_SHELL = _rx(
    r"\brm\b",
    r"\b(?:mv|cp|ln|install|truncate|tee)\b",
    r"\bsed\s+(?:[^|;&]*\s)?-i",
    r"(?<![<>0-9&])>{1,2}\s*(?!/dev/null\b|&)[\w/~.$\"']",  # redirect into a file
    r"\bsystemctl\s+(?:start|stop|restart|reload|enable|disable|daemon-reload|edit|set-property)\b",
    r"\b(?:service)\s+\S+\s+(?:start|stop|restart|reload)\b",
    r"\b(?:docker|podman)\s+(?:run|exec|start|stop|restart|kill|rm|rmi|pull|build|update|network|volume|compose\s+(?:up|down|restart|pull|build|rm))\b",
    r"\b(?:apt(?:-get)?|dnf|yum|pacman|snap|flatpak|pip3?|npm|pnpm|yarn|cargo|gem)\s+(?:[^|;&]*\s)?(?:install|upgrade|update|add|-S)\b",
    r"\b(?:kill|killall|pkill)\b",
    r"\b(?:mount|umount|swapoff|swapon|sysctl\s+-w|modprobe|rmmod|insmod)\b",
    r"\bip\s+(?:-\w+\s+)*(?:link|addr|address|route|rule|neigh)\s+(?:set|add|del|delete|change|replace|flush)\b",
    r"\b(?:iptables|ip6tables|nft|ufw|firewall-cmd)\b",
    r"\btailscale\s+(?:up|set|serve|funnel|switch)\b",
    r"\bgit\s+(?:commit|push|pull|merge|rebase|checkout|reset|stash|tag)\b",
    r"\bcrontab\b",
    r"\b(?:chmod|chown|chgrp|setfacl|chattr)\b",
    r"\bnohup\b|\bsetsid\b|&\s*$",
)


def shell_floor(command: str) -> Risk:
    if _HIGH_SHELL.search(command):
        return "high"
    if _MEDIUM_SHELL.search(command):
        return "medium"
    return "low"


_HIGH_PATHS = (
    "/etc/sudoers", "/etc/shadow", "/etc/gshadow", "/etc/passwd", "/etc/group", "/etc/ssh/", "/etc/pam.d/",
    "/etc/fstab", "/etc/crypttab", "/etc/systemd/", "/lib/systemd/", "/usr/lib/systemd/", "/etc/cron",
    "/var/spool/cron/", "/etc/profile", "/etc/environment", "/etc/ld.so.", "/etc/resolv.conf", "/etc/hosts",
    "/etc/apt/sources.list", "/etc/sysctl", "/etc/modprobe.d/", "/etc/docker/daemon.json", "/boot/",
)
_HIGH_NAMES = {"authorized_keys", ".bashrc", ".profile", ".bash_profile", ".zshrc", "crontab"}
_MEDIUM_PREFIXES = ("/etc/", "/usr/", "/opt/", "/var/", "/root/", "/srv/", "/bin/", "/sbin/", "/lib/", "/lib64/")


def path_floor(path: str, protected: list[str] = ()) -> Risk:
    """Floor for writing a file. `protected` holds Buddy's own folders (code and
    data): changing those changes what Buddy itself can do."""
    p = str(PurePosixPath(path))
    name = PurePosixPath(p).name
    if any(p == d or p.startswith(d.rstrip("/") + "/") for d in protected):
        return "high"
    if p.startswith(_HIGH_PATHS) or name in _HIGH_NAMES or "/.ssh/" in p:
        return "high"
    if p.startswith(_MEDIUM_PREFIXES):
        return "medium"
    return "low"


_KEEP = {"\n", "\t"}


def reveal_hidden(text: str) -> tuple[str, bool]:
    """Make invisible and control characters visible as ⟦U+XXXX⟧.

    Covers bidi overrides and isolates, zero-width characters, BOMs, soft
    hyphens, line/paragraph separators and control characters such as ESC and
    a lone carriage return. Newlines and tabs are left alone.
    """
    found = False
    out = []
    for ch in text:
        if ch not in _KEEP and unicodedata.category(ch) in ("Cc", "Cf", "Zl", "Zp", "Co", "Cs"):
            out.append(f"⟦U+{ord(ch):04X}⟧")
            found = True
        else:
            out.append(ch)
    return "".join(out), found
