"""Small live stats for the apps' header: CPU, RAM, disk, Docker."""

from __future__ import annotations

import asyncio
import shutil
import time

import psutil

_cache: dict = {"at": 0.0, "data": None}
psutil.cpu_percent(interval=None)  # prime it so the first real reading isn't 0


async def _docker_counts() -> tuple[int, int] | None:
    if not shutil.which("docker"):
        return None
    try:
        proc = await asyncio.create_subprocess_exec(
            "docker", "ps", "-a", "--format", "{{.State}}",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=3)
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    states = out.decode().split()
    return sum(s == "running" for s in states), len(states)


async def snapshot() -> dict:
    if _cache["data"] and time.monotonic() - _cache["at"] < 2:
        return _cache["data"]
    docker = await _docker_counts()
    disk = psutil.disk_usage("/")
    data = {
        "cpu": round(psutil.cpu_percent(interval=None)),
        "ram": round(psutil.virtual_memory().percent),
        "disk": round(disk.percent),
        "uptime_seconds": int(time.time() - psutil.boot_time()),
        "docker_running": docker[0] if docker else None,
        "docker_total": docker[1] if docker else None,
    }
    _cache.update(at=time.monotonic(), data=data)
    return data
