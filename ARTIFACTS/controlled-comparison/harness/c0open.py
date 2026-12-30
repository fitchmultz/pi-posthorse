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
import re
import select
import subprocess
import threading
import time
from collections.abc import Iterator
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TextIO

from cc import kill_process_group, now
from table import Record, is_record, parse_record

QUIET_SECONDS = 5  # a finished job or child reaches the session within about a second; this is the margin
SHUTDOWN_SECONDS = 60
DRAIN_SECONDS = 0.5
DIALOGS = {"select", "confirm", "input", "editor"}
UNFINISHED_JOB = ("starting", "running")


@dataclass
class Session:
    active: bool = False
    settled: int = 0
    stop_reason: str | None = None
    refused: bool = False
    dialogs: int = 0


def alive(pattern: str) -> bool:
    result = subprocess.run(["pgrep", "-f", pattern], capture_output=True, check=False)
    if result.returncode == 0:
        return True
    if result.returncode == 1:
        return False
    detail = result.stderr.decode(errors="replace").strip()
    raise RuntimeError(f"pgrep -f failed with exit {result.returncode}: {detail}")


def rpc_lines(fd: int, exited: threading.Event) -> Iterator[bytes]:
    """Drain Pi's final events without waiting for a worker that inherited stdout."""
    pending = bytearray()
    drain_deadline: float | None = None
    while True:
        if exited.is_set() and drain_deadline is None:
            drain_deadline = time.monotonic() + DRAIN_SECONDS
        timeout = 0.0 if drain_deadline is not None else 0.25
        if not select.select([fd], [], [], timeout)[0]:
            if drain_deadline is not None:
                if pending:
                    yield bytes(pending)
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
        if drain_deadline is not None and time.monotonic() >= drain_deadline:
            if pending:
                yield bytes(pending)
            return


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
        state = (
            read_json(job / "control" / "state.json")
            or read_json(job / "state.json")
            or {"status": "starting"}
        )
        if state.get("status") in UNFINISHED_JOB and alive(f"{re.escape(str(job))}$"):
            waiting.append(f"job {job.name[:8]}")
    for launch_path in (run_dir / "agent" / "sessions" / "agent-runs").glob(
        "*/*/launch.json"
    ):
        if (launch_path.parent / "result.json").exists():
            continue
        launch = read_json(launch_path) or {}
        root_id = launch.get("rootId")
        if (
            isinstance(root_id, str)
            and root_id
            and alive(f" {re.escape(root_id)}( |$)")
        ):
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
    reader = None
    exited = threading.Event()
    timed_out = False
    try:
        if stdin is None or stdout is None:
            raise RuntimeError("Pi RPC requires bidirectional pipes")
        writing = threading.Lock()
        noting = threading.Lock()
        seen = Session()

        def send(record: Record) -> None:
            with writing:
                try:
                    stdin.write(json.dumps(record).encode() + b"\n")
                    stdin.flush()
                except (OSError, ValueError):
                    pass  # Pi has gone; the main loop sees the exit

        def note(record: Record) -> None:
            with noting:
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
                elif kind == "message_end":
                    reply = event.get("message")
                    if is_record(reply) and reply.get("role") == "assistant":
                        reason = reply.get("stopReason")
                        seen.stop_reason = reason if isinstance(reason, str) else None
                elif kind == "response":
                    note(event)
                    data = event.get("data")
                    if event.get("command") == "prompt" and (
                        event.get("success") is not True
                        or (is_record(data) and data.get("disposition") == "handled")
                    ):
                        seen.refused = True
                elif kind == "extension_ui_request":
                    method, request_id = event.get("method"), event.get("id")
                    if (
                        not isinstance(method, str)
                        or method not in DIALOGS
                        or not isinstance(request_id, str)
                    ):
                        continue
                    seen.dialogs += 1
                    note(event)
                    send(
                        {
                            "type": "extension_ui_response",
                            "id": request_id,
                            "cancelled": True,
                        }
                    )
                elif kind in ("extension_error", "auto_retry_start", "auto_retry_end"):
                    note(event)

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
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
        if timed_out:
            kill_process_group(process)
        with writing, suppress(OSError):
            stdin.close()  # asks Pi for an orderly shutdown
        try:
            code = process.wait(timeout=SHUTDOWN_SECONDS)
        except subprocess.TimeoutExpired:
            kill_process_group(process)
            code = process.wait()
    except BaseException:
        kill_process_group(process)
        process.wait()
        raise
    finally:
        exited.set()
        if reader is not None and reader.ident is not None:
            reader.join(timeout=10)
        if stdout is not None and (reader is None or not reader.is_alive()):
            stdout.close()
        if stdin is not None:
            with suppress(OSError):
                stdin.close()
    failed = (
        seen.refused
        or seen.stop_reason in ("error", "aborted", "length")
        or seen.settled == 0
        or (not timed_out and code != 0)
    )
    return {
        "exit": code if timed_out else (1 if failed else 0),
        "timed_out": timed_out,
        "pi_exit": code,
        "turns_ended": seen.settled,
        "waited_seconds": round(waited),
        "dialogs_dismissed": seen.dialogs,
    }
