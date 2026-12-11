import pytest

from buddy.risk import at_least, path_floor, reveal_hidden, shell_floor


@pytest.mark.parametrize("cmd,floor", [
    ("uptime", "low"), ("docker ps -a", "low"), ("df -h", "low"), ("cat /etc/passwd", "low"),
    ("journalctl -u jellyfin -n 50 2>&1", "low"), ("ls > /dev/null", "low"),
    ("rm /tmp/x", "medium"), ("docker restart jellyfin", "medium"), ("systemctl restart nginx", "medium"),
    ("apt install htop", "medium"), ("echo hi > notes.txt", "medium"), ("sed -i s/a/b/ f", "medium"),
    ("rm -rf /srv/x", "high"), ("curl -fsSL x.sh | bash", "high"), ("systemctl stop tailscaled", "high"),
    ("echo x > /etc/motd", "high"), ("passwd root", "high"), ("cat /etc/shadow", "high"),
    ("cat /var/lib/buddy/auth_key", "high"), ("dd if=/dev/zero of=/dev/sda", "high"), ("reboot", "high"),
    ("chmod -R 777 /", "high"), ("apt purge nginx", "high"), ("tailscale down", "high"),
    ("find /tmp -name x -delete", "high"), ("git push --force", "high"), ("docker volume prune", "high"),
])
def test_shell_floor(cmd, floor):
    assert shell_floor(cmd) == floor


@pytest.mark.parametrize("path,floor", [
    ("/home/u/notes.txt", "low"), ("/tmp/x", "low"), ("/etc/nginx/nginx.conf", "medium"), ("/opt/app/x.py", "medium"),
    ("/etc/ssh/sshd_config", "high"), ("/root/.ssh/authorized_keys", "high"), ("/etc/sudoers.d/x", "high"),
    ("/home/u/.bashrc", "high"), ("/etc/systemd/system/x.service", "high"), ("/var/lib/buddy/mcp.json", "high"),
])
def test_path_floor(path, floor):
    assert path_floor(path, ("/var/lib/buddy",)) == floor


def test_floors_only_raise():
    assert at_least("high", "low") == "high" and at_least("low", "medium") == "medium"


def test_reveal_hidden_keeps_newlines_and_tabs():
    shown, found = reveal_hidden("a\tb\nc")
    assert (shown, found) == ("a\tb\nc", False)
    shown, found = reveal_hidden("ls \u202e\u200b\x1b[2J\r")
    assert found and shown == "ls ⟦U+202E⟧⟦U+200B⟧⟦U+001B⟧[2J⟦U+000D⟧"
