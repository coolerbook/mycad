#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Convert SOLIDWORKS-supported CAD formats to cached STEP AP214 via a remote Windows SOLIDWORKS host.

Host settings are read from ~/.config/mycad/sw-converter.json (not stored in the repo)
or MYCAD_SW_* environment variables.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path

CACHE_VERSION = "v1"
SCRIPT_DIR = Path(__file__).resolve().parent
PS1_LOCAL = SCRIPT_DIR / "sw_to_step.ps1"


def load_config() -> dict:
    cfg_path = Path(os.environ.get("MYCAD_SW_CONFIG", Path.home() / ".config/mycad/sw-converter.json"))
    cfg: dict = {}
    if cfg_path.exists():
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    return {
        "sshHost": os.environ.get("MYCAD_SW_HOST", cfg.get("sshHost", "")),
        "users": (
            [u.strip() for u in os.environ["MYCAD_SW_USERS"].split(",") if u.strip()]
            if "MYCAD_SW_USERS" in os.environ
            else cfg.get("users", [])
        ),
        "wakeCmd": cfg.get("wakeCmd", []),
        "localWorkspace": os.environ.get("MYCAD_SW_LOCAL_WORKSPACE", cfg.get("localWorkspace", "")),
        "remoteWorkspace": os.environ.get("MYCAD_SW_REMOTE_WORKSPACE", cfg.get("remoteWorkspace", "")),
        "remoteStage": os.environ.get("MYCAD_SW_REMOTE_STAGE", cfg.get("remoteStage", r"C:\Temp\mycad_conv")),
        "swGuardDir": os.environ.get("MYCAD_SW_GUARD_DIR", cfg.get("swGuardDir", r"C:\ProgramData\sw-guard")),
        "cacheDir": os.environ.get(
            "MYCAD_SW_CACHE_DIR",
            cfg.get("cacheDir", str(Path.home() / "Library/Caches/mycad/sw-step")),
        ),
    }


def cache_path_for(abs_path: Path, cache_dir: Path) -> Path:
    st = abs_path.stat()
    key_src = f"{CACHE_VERSION}|{abs_path.resolve()}|{st.st_size}|{st.st_mtime_ns}".encode("utf-8")
    digest = hashlib.sha256(key_src).hexdigest()[:24]
    return cache_dir / f"{digest}.step"


def alongside_step(abs_path: Path) -> Path | None:
    """A STEP kept beside the source (`part.x_t` -> `part.x_t.step`), if it is valid and not older than it."""
    p = Path(str(abs_path) + ".step")
    try:
        if is_valid_step(p) and p.stat().st_mtime_ns >= abs_path.stat().st_mtime_ns:
            return p
    except OSError:
        pass
    return None


def is_valid_step(p: Path) -> bool:
    if not p.exists() or p.stat().st_size < 64:
        return False
    try:
        with p.open("rb") as f:
            head = f.read(64)
        return b"ISO-10303-21" in head
    except OSError:
        return False


def set_status(status_file: Path | None, msg: str) -> None:
    print(f"[sw_to_step] {msg}", file=sys.stderr, flush=True)
    if status_file:
        try:
            tmp = status_file.with_suffix(".tmp")
            tmp.write_text(msg, encoding="utf-8")
            os.replace(tmp, status_file)
        except OSError:
            pass


def ssh_run(host: str, ps_cmd: str, timeout: int = 20) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["ssh", "-o", f"ConnectTimeout={min(timeout, 10)}", "-o", "BatchMode=yes", host, ps_cmd],
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def scp_to_remote(host: str, local_path: Path, remote_win_path: str, timeout: int = 180) -> None:
    remote_scp = remote_win_path.replace("\\", "/")
    r = subprocess.run(
        ["scp", "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", str(local_path), f"{host}:{remote_scp}"],
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if r.returncode != 0:
        raise RuntimeError(f"Transfer to SolidWorks host failed: {r.stderr.strip() or r.stdout.strip()}")


def scp_from_remote(host: str, remote_win_path: str, local_path: Path, timeout: int = 300) -> None:
    remote_scp = remote_win_path.replace("\\", "/")
    r = subprocess.run(
        ["scp", "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", f"{host}:{remote_scp}", str(local_path)],
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if r.returncode != 0:
        raise RuntimeError(f"Transfer from SolidWorks host failed: {r.stderr.strip() or r.stdout.strip()}")


def ps_quote(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def parse_quser(out: str) -> list[tuple[str, str]]:
    """Return list of (username_lower, state_lower) from Windows `quser` output."""
    sessions: list[tuple[str, str]] = []
    for line in out.splitlines():
        line = line.strip()
        if not line or line.upper().startswith("USERNAME") or "NO USER EXISTS" in line.upper():
            continue
        line = line.lstrip(">")
        parts = re.split(r"\s+", line)
        if len(parts) >= 4:
            user = parts[0].lower()
            # State is Active or Disc (column 3 or 4 depending on whether SESSIONNAME is blank)
            state = next((p.lower() for p in parts[1:5] if p.lower() in ("active", "disc")), "")
            if state:
                sessions.append((user, state))
    return sessions


def ensure_host_awake(cfg: dict, status_file: Path | None) -> None:
    host = cfg["sshHost"]
    set_status(status_file, "Connecting to SolidWorks host…")
    try:
        r = ssh_run(host, "hostname", timeout=8)
        if r.returncode == 0 and r.stdout.strip():
            return
    except subprocess.TimeoutExpired:
        pass

    wake_cmd = cfg.get("wakeCmd") or []
    if not wake_cmd:
        raise RuntimeError("SolidWorks host is unreachable and no wake command is configured.")

    set_status(status_file, "Waking SolidWorks host…")
    subprocess.run(wake_cmd, capture_output=True, text=True, timeout=15)

    deadline = time.monotonic() + 80
    while time.monotonic() < deadline:
        time.sleep(5)
        try:
            r = ssh_run(host, "hostname", timeout=8)
            if r.returncode == 0 and r.stdout.strip():
                return
        except subprocess.TimeoutExpired:
            pass
    raise RuntimeError("SolidWorks host did not wake up within 80 seconds.")


def pick_desktop_user(cfg: dict, status_file: Path | None) -> tuple[str, str]:
    """Return (hostname, username) for an authorized signed-in desktop user."""
    host = cfg["sshHost"]
    allowed = [u.lower() for u in (cfg.get("users") or [])]
    r = ssh_run(host, "hostname; Write-Host '---QUSER---'; quser", timeout=15)
    text = r.stdout + "\n" + r.stderr
    parts = text.split("---QUSER---", 1)
    comp = parts[0].strip().splitlines()[-1].strip() if parts[0].strip() else ""
    quser_out = parts[1] if len(parts) > 1 else ""
    sessions = parse_quser(quser_out)

    if not sessions:
        hint = " or ".join(cfg.get("users") or ["an authorized user"])
        raise RuntimeError(
            f"SolidWorks host is awake but at the Windows login screen. Sign in as {hint} to convert this file."
        )

    if allowed:
        for pref in allowed:
            for u, _state in sessions:
                if u == pref:
                    return comp, u
        others = ", ".join(sorted({u for u, _ in sessions}))
        raise RuntimeError(
            f"SolidWorks host is currently signed in as {others} (not interrupting their session)."
        )

    return comp, sessions[0][0]


def resolve_remote_input(cfg: dict, abs_path: Path, job_id: str, status_file: Path | None) -> tuple[str, bool]:
    """Return (remote_input_win_path, should_delete_after)."""
    host = cfg["sshHost"]
    local_ws = cfg.get("localWorkspace")
    remote_ws = cfg.get("remoteWorkspace")
    if local_ws and remote_ws:
        try:
            rel = abs_path.resolve().relative_to(Path(local_ws).resolve())
            cand = remote_ws.rstrip("\\") + "\\" + "\\".join(rel.parts)
            expected_size = abs_path.stat().st_size
            chk = ssh_run(
                host,
                f"if (Test-Path {ps_quote(cand)}) {{ (Get-Item {ps_quote(cand)}).Length }} else {{ -1 }}",
                timeout=15,
            )
            remote_sz = int(chk.stdout.strip().splitlines()[-1]) if chk.stdout.strip() else -1
            if remote_sz == expected_size:
                return cand, False
        except Exception:
            pass

    set_status(status_file, f"Sending {abs_path.name} to SolidWorks host…")
    stage = cfg["remoteStage"].rstrip("\\")
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", abs_path.name)
    stage_in = stage + "\\in"
    remote_in = f"{stage_in}\\{job_id}_{safe_name}"
    ssh_run(host, f"New-Item -ItemType Directory -Force -Path {ps_quote(stage_in)} | Out-Null", timeout=15)
    scp_to_remote(host, abs_path, remote_in)
    return remote_in, True


def ensure_remote_script(cfg: dict) -> str:
    host = cfg["sshHost"]
    stage = cfg["remoteStage"].rstrip("\\")
    remote_ps1 = f"{stage}\\sw_to_step.ps1"
    local_hash = hashlib.sha256(PS1_LOCAL.read_bytes()).hexdigest().upper()
    stage_out = stage + "\\out"
    chk = ssh_run(
        host,
        f"New-Item -ItemType Directory -Force -Path {ps_quote(stage)},{ps_quote(stage_out)} | Out-Null; "
        f"if (Test-Path {ps_quote(remote_ps1)}) {{ (Get-FileHash {ps_quote(remote_ps1)} -Algorithm SHA256).Hash }}",
        timeout=15,
    )
    remote_hash = chk.stdout.strip().splitlines()[-1].strip().upper() if chk.stdout.strip() else ""
    if remote_hash != local_hash:
        scp_to_remote(host, PS1_LOCAL, remote_ps1, timeout=30)
    return remote_ps1


def stage_label(log_text: str, ext: str) -> str:
    label = f"Converting {ext} via SolidWorks…"
    for line in log_text.splitlines():
        if "STAGE:starting_sw" in line:
            label = "Starting SolidWorks on remote host…"
        elif "STAGE:importing" in line:
            label = f"Importing {ext} in SolidWorks…"
        elif "STAGE:exporting" in line:
            label = "Exporting STEP AP214 in SolidWorks…"
    return label


def convert(abs_path: Path, cfg: dict, status_file: Path | None) -> Path:
    cache_dir = Path(cfg["cacheDir"])
    cache_dir.mkdir(parents=True, exist_ok=True)
    beside = alongside_step(abs_path)
    if beside:
        return beside
    out_step = cache_path_for(abs_path, cache_dir)
    if is_valid_step(out_step):
        return out_step

    if not cfg.get("sshHost"):
        raise RuntimeError(
            "SolidWorks converter is not configured (~/.config/mycad/sw-converter.json missing sshHost)."
        )

    lock_path = out_step.with_suffix(".lock")
    with lock_path.open("w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        if is_valid_step(out_step):
            return out_step

        ensure_host_awake(cfg, status_file)
        comp, user = pick_desktop_user(cfg, status_file)
        host = cfg["sshHost"]
        stage = cfg["remoteStage"].rstrip("\\")
        job_id = secrets.token_hex(6)
        task_name = f"MyCadConv_{job_id}"
        remote_ps1 = ensure_remote_script(cfg)
        remote_in, delete_in = resolve_remote_input(cfg, abs_path, job_id, status_file)
        remote_out = f"{stage}\\out\\{job_id}.step"
        remote_log = f"{stage}\\out\\{job_id}.log"
        remote_run = f"{stage}\\out\\{job_id}_run.ps1"
        guard_dir = cfg.get("swGuardDir", "")

        run_user = f"{comp}\\{user}" if comp else user
        runner_body = (
            f"& {ps_quote(remote_ps1)} "
            f"-InputPath {ps_quote(remote_in)} "
            f"-OutputStep {ps_quote(remote_out)} "
            f"-LogPath {ps_quote(remote_log)} "
            f"-SwGuardDir {ps_quote(guard_dir)}"
        )
        tr_cmd = f"powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File {remote_run}"
        create_ps = (
            f"Set-Content -Path {ps_quote(remote_run)} -Value {ps_quote(runner_body)} -Encoding utf8; "
            f"schtasks /create /f /tn {ps_quote(task_name)} /sc ONCE /st 23:59 /it "
            f"/ru {ps_quote(run_user)} /tr {ps_quote(tr_cmd)}; "
            f"if ($LASTEXITCODE -ne 0) {{ exit $LASTEXITCODE }}; "
            f"schtasks /run /tn {ps_quote(task_name)}"
        )

        set_status(status_file, f"Starting SolidWorks conversion ({abs_path.suffix.lower()})…")
        r = ssh_run(host, create_ps, timeout=20)
        if r.returncode != 0:
            raise RuntimeError(f"Could not start conversion task: {r.stderr.strip() or r.stdout.strip()}")

        ext = abs_path.suffix.lower()
        try:
            deadline = time.monotonic() + 900  # 15 min max for huge assemblies
            last_log = ""
            empty_polls = 0
            while time.monotonic() < deadline:
                time.sleep(4)
                mcp_flag = guard_dir + "\\mcp.flag" if guard_dir else ""
                poll_ps = (
                    (f"if (Test-Path {ps_quote(guard_dir)}) {{ Set-Content {ps_quote(mcp_flag)} (Get-Date -Format o) -EA SilentlyContinue }}; " if guard_dir else "")
                    + f"if (Test-Path {ps_quote(remote_log)}) {{ Get-Content {ps_quote(remote_log)} -Raw }} else {{ '' }}"
                )
                pr = ssh_run(host, poll_ps, timeout=20)
                last_log = pr.stdout or ""
                if last_log:
                    empty_polls = 0
                    set_status(status_file, stage_label(last_log, ext))
                    if "DONE rc=" in last_log:
                        break
                else:
                    empty_polls += 1
                    if empty_polls >= 8:
                        stq = ssh_run(host, f"schtasks /query /tn {ps_quote(task_name)} /fo LIST", timeout=15)
                        if "Running" not in (stq.stdout or ""):
                            raise RuntimeError("SolidWorks conversion task stopped before starting (check Windows desktop session).")
            else:
                raise RuntimeError("SolidWorks conversion timed out after 15 minutes.")

            res_line = ""
            for line in last_log.splitlines():
                if "RESULT:" in line:
                    res_line = line.split("RESULT:", 1)[1].strip()
            if not res_line.startswith("OK"):
                err_msg = res_line.removeprefix("ERROR").lstrip(": ").strip() or "SolidWorks conversion failed"
                raise RuntimeError(err_msg)

            set_status(status_file, "Transferring converted STEP back…")
            tmp_local = out_step.with_suffix(".step.tmp." + job_id)
            try:
                scp_from_remote(host, remote_out, tmp_local)
                if not is_valid_step(tmp_local):
                    raise RuntimeError("Converted file is not a valid STEP document.")
                os.replace(tmp_local, out_step)
            finally:
                if tmp_local.exists():
                    tmp_local.unlink(missing_ok=True)
            return out_step
        finally:
            cleanup = [f"schtasks /delete /tn {ps_quote(task_name)} /f 2>$null"]
            cleanup.append(
                f"Remove-Item {ps_quote(remote_out)},{ps_quote(remote_log)},{ps_quote(remote_run)} -Force -EA SilentlyContinue"
            )
            if delete_in:
                cleanup.append(f"Remove-Item {ps_quote(remote_in)} -Force -EA SilentlyContinue")
            try:
                ssh_run(host, "; ".join(cleanup), timeout=20)
            except Exception:
                pass


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("path", help="Absolute path to source CAD file")
    ap.add_argument("--check-cache", action="store_true", help="Return cached STEP path if present, else exit 1")
    ap.add_argument("--status-file", default="", help="Write live human-readable status updates here")
    args = ap.parse_args()

    abs_path = Path(args.path)
    if not abs_path.exists():
        print(f"File not found: {abs_path}", file=sys.stderr)
        return 2

    cfg = load_config()
    cache_dir = Path(cfg["cacheDir"])
    if args.check_cache:
        beside = alongside_step(abs_path)
        if beside:
            print(str(beside))
            return 0
        p = cache_path_for(abs_path, cache_dir)
        if is_valid_step(p):
            print(str(p))
            return 0
        return 1

    status_file = Path(args.status_file) if args.status_file else None
    try:
        out = convert(abs_path, cfg, status_file)
        print(str(out))
        return 0
    except Exception as e:
        print(str(e), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
