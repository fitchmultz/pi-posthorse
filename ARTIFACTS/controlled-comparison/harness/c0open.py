"""One Pi invocation that stays open (`pi --mode rpc`), for a setup whose agent ends a turn to wait for work it started.

Print mode exits when the agent's turn ends. A setup with background jobs and child agents ends a
turn on purpose and is woken by the completion notice, so in print mode that exit kills the work
the turn was waiting for. Here the process stays up, as a terminal session does, and the
invocation ends when nothing can wake the session without new input: the session has settled and,
for QUIET_SECONDS, none of its background jobs and none of its child agents is unfinished.

Nobody is at the keyboard: a dialog an extension opens is answered as dismissed.
"""

import json
import os
import select
import signal
import subprocess
import threading
import time
from collections.abc import Iterator
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TextIO

from cc import now
from table import Record, as_record, parse_record

QUIET_SECONDS = 5  # a finished job or child reaches the session within about a second; this is the margin
SHUTDOWN_SECONDS = 60
DIALOGS = {"select", "confirm", "input", "editor"}
UNFINISHED_JOB = {"starting", "running"}


@dataclass
class Session:
    active: bool = False
    settled: int = 0
    stop_reason: str | None = None
    refused: bool = False
    dialogs: int = 0


def alive(pattern: str) -> bool:
    return (
        subprocess.run(
            ["pgrep", "-f", pattern], capture_output=True, check=False
        ).returncode
        == 0
    )


def rpc_lines(fd: int, exited: threading.Event) -> Iterator[bytes]:
    """Drain Pi's final events without waiting for a worker that inherited stdout."""
    pending = bytearray()
    while True:
        if not select.select([fd], [], [], 0.25)[0]:
            if exited.is_set():
                return
            continue
        chunk = os.read(fd, 65536)
        if not chunk:
            if pending:
                yield bytes(pending)
            return
        pending.extend(chunk)
        *lines, pending = pending.split(b"\n")
        for line in lines:
            yield bytes(line)


def read_json(path: Path) -> Record | None:
    try:
        return parse_record(path.read_text())
    except (OSError, ValueError):
        return None


def unfinished_work(run_dir: Path) -> list[str]:
    """Work that messages the session when it ends: its `background_command` jobs and its child agents.

    Both keep their state in files. A job is unfinished while its state says so and its worker process
    lives (the job directory is the worker's last argument). A child run is unfinished while it has no
    result and the process of its conversation lives (the conversation's first run id is an argument of
    the runner; a continued conversation gets a new run directory but keeps that id).
    """
    waiting = []
    for job in (run_dir / "session").glob("background-commands/*/*"):
        state = read_json(job / "state.json") or {"status": "starting"}
        if state.get("status") in UNFINISHED_JOB and alive(f"{job}$"):
            waiting.append(f"job {job.name[:8]}")
    for launch_path in (run_dir / "agent" / "sessions" / "agent-runs").glob(
        "*/*/launch.json"
    ):
        if (launch_path.parent / "result.json").exists():
            continue
        launch = read_json(launch_path)
        if launch and alive(f" {launch['rootId']} "):
            waiting.append(f"child {launch_path.parent.name[:8]}")
    return waiting


def invocation(
    command: list[str],
    message: str,
    deadline: float,
    run_dir: Path,
    out: TextIO,
    err: TextIO,
) -> dict[str, int | bool]:
    """Send one message, keep Pi open until the session can no longer wake by itself, then close it.

    `out` receives a short line per session event (not the token stream; the journal has the content).
    Returns the fields of a stop record: exit (1 when the last reply ended in a provider error, as print
    mode exits), timed_out, turns_ended (times the agent ended a turn), waited_seconds (idle time spent
    waiting for background work), dialogs_dismissed.
    """
    process = subprocess.Popen(
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=err,
        start_new_session=True,
    )
    stdin, stdout = process.stdin, process.stdout
    if stdin is None or stdout is None:
        process.kill()
        process.wait()
        raise RuntimeError("Pi RPC requires bidirectional pipes")
    writing = threading.Lock()
    seen = Session()
    exited = threading.Event()

    def send(record: Record) -> None:
        with writing:
            try:
                stdin.write(json.dumps(record).encode() + b"\n")
                stdin.flush()
            except (OSError, ValueError):
                pass  # Pi has gone; the main loop sees the exit

    def note(record: Record) -> None:
        out.write(json.dumps({"at": now(), **record}) + "\n")
        out.flush()

    def read() -> None:
        for line in rpc_lines(stdout.fileno(), exited):
            try:
                event = parse_record(line)
            except ValueError:
                continue
            kind = event.get("type")
            if kind == "agent_start":
                seen.active = True
                note({"type": kind})
            elif kind == "agent_settled":
                seen.active = False
                seen.settled += 1
                note({"type": kind, "aborted": event.get("aborted")})
            elif (
                kind == "message_end"
                and as_record(event.get("message", {})).get("role") == "assistant"
            ):
                reason = as_record(event["message"]).get("stopReason")
                seen.stop_reason = reason if isinstance(reason, str) else None
            elif kind == "response":
                note(event)
                if event.get("command") == "prompt" and (
                    not event.get("success")
                    or as_record(event.get("data") or {}).get("disposition")
                    == "handled"
                ):
                    seen.refused = True
            elif kind == "extension_ui_request" and event.get("method") in DIALOGS:
                seen.dialogs += 1
                note(event)
                send(
                    {
                        "type": "extension_ui_response",
                        "id": event["id"],
                        "cancelled": True,
                    }
                )
            elif kind in ("extension_error", "auto_retry_start", "auto_retry_end"):
                note(event)

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    timed_out = False
    try:
        send({"id": "message", "type": "prompt", "message": message})
        quiet_since = None
        waited = 0.0
        waiting_on = []
        while process.poll() is None:
            if time.time() >= deadline:
                timed_out = True
                break
            if seen.refused:
                break
            idle = seen.settled > 0 and not seen.active
            work = unfinished_work(run_dir) if idle else []
            if idle and work != waiting_on:
                note({"type": "harness_waits", "for": work})
            waiting_on = work if idle else []
            if idle and not work:
                quiet_since = quiet_since or time.time()
                if time.time() - quiet_since >= QUIET_SECONDS:
                    break
            else:
                quiet_since = None
                waited += 1 if idle else 0
            time.sleep(1)
    finally:
        if timed_out:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
        with writing, suppress(OSError):
            stdin.close()  # asks Pi for an orderly shutdown
        try:
            code = process.wait(timeout=SHUTDOWN_SECONDS)
        except subprocess.TimeoutExpired:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            code = process.wait()
        exited.set()
        reader.join(timeout=10)
        if not reader.is_alive():
            stdout.close()
    failed = (
        seen.refused or seen.stop_reason in ("error", "aborted") or seen.settled == 0
    )
    return {
        "exit": code if timed_out else (1 if failed else 0),
        "timed_out": timed_out,
        "pi_exit": code,
        "turns_ended": seen.settled,
        "waited_seconds": round(waited),
        "dialogs_dismissed": seen.dialogs,
    }
