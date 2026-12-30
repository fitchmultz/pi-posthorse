#!/usr/bin/env python3
"""Self-contained unit tests for the controlled-comparison harness (R2-023..R2-048)."""

from __future__ import annotations

import bz2
import contextlib
import fcntl
import hashlib
import io
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest import mock

import c0
import c0audit
import c0carried
import c0crossed
import c0curve
import c0endcond
import c0mech
import c0mechsum
import c0once
import c0open
import c0quitrate
import c0rules
import c0sizes
import c0stops
import c0summary
import c0table
import c0void
import cc
import stoplabels
import table

HARNESS_DIR = Path(__file__).resolve().parent
RESULTS_DIR = HARNESS_DIR.parent / "results"
LABELS_DIR = HARNESS_DIR.parent / "labels"


def _write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=1))


def _write_jsonl(path: Path, rows: list[object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))


def _make_executable(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


class HarnessTests(unittest.TestCase):
    def test_r2_023_c0void_validation_lock_and_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_dir = root / "c0runs" / "m1" / "lib-A-r0"
            _write_json(
                run_dir / "meta.json",
                {"run": "lib-A-r0", "ended": "2026-01-01T01:00:00+00:00"},
            )
            old_cwd = Path.cwd()
            try:
                os.chdir(root)
                # Reject path separators / '..' / empty segments.
                for bad_args in (
                    ["c0void.py", "m1/evil", "lib-A-r0", "fault", "--why", "bad"],
                    ["c0void.py", "m1", "../escape", "fault", "--why", "bad"],
                    ["c0void.py", "m1", "lib-A-r0", "", "--why", "bad"],
                    ["c0void.py", "m1", "lib-A-r0", "a..b", "--why", "bad"],
                ):
                    with (
                        mock.patch.object(sys, "argv", bad_args),
                        self.assertRaises(SystemExit),
                    ):
                        c0void.main()

                # Roll back directory rename if atomic meta.json write fails.
                with (
                    mock.patch.object(
                        sys,
                        "argv",
                        ["c0void.py", "m1", "lib-A-r0", "fault", "--why", "disk"],
                    ),
                    mock.patch.object(
                        c0void, "write_json_atomic", side_effect=OSError("disk full")
                    ),
                    self.assertRaises(OSError),
                ):
                    c0void.main()
                self.assertTrue(run_dir.is_dir())
                self.assertFalse((root / "c0runs" / "m1" / "lib-A-r0-fault").exists())
                self.assertNotIn(
                    "void", json.loads((run_dir / "meta.json").read_text())
                )

                # Reject concurrent lock holder via shared locks/<sha256>.lock.
                lock_dir = root / "locks"
                lock_dir.mkdir(exist_ok=True)
                key = hashlib.sha256(os.fsencode(run_dir.resolve())).hexdigest()
                with (lock_dir / f"{key}.lock").open("a") as held:
                    fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    with (
                        mock.patch.object(
                            sys,
                            "argv",
                            ["c0void.py", "m1", "lib-A-r0", "fault", "--why", "busy"],
                        ),
                        self.assertRaises(SystemExit) as cm,
                    ):
                        c0void.main()
                    self.assertEqual(cm.exception.code, 75)

                # Normal void succeeds, writes meta.void, and renames dir.
                with mock.patch.object(
                    sys,
                    "argv",
                    ["c0void.py", "m1", "lib-A-r0", "fault", "--why", "broken"],
                ):
                    buf = io.StringIO()
                    with contextlib.redirect_stdout(buf):
                        c0void.main()
                target = root / "c0runs" / "m1" / "lib-A-r0-fault"
                self.assertFalse(run_dir.exists())
                self.assertTrue(target.is_dir())
                meta = json.loads((target / "meta.json").read_text())
                self.assertEqual(meta["void"]["why"], "broken")
                self.assertEqual(meta["void"]["directory_renamed_from"], "lib-A-r0")

                # Reject already-voided run.
                with (
                    mock.patch.object(
                        sys,
                        "argv",
                        [
                            "c0void.py",
                            "m1",
                            "lib-A-r0-fault",
                            "again",
                            "--why",
                            "dup",
                        ],
                    ),
                    self.assertRaises(SystemExit),
                ):
                    c0void.main()
            finally:
                os.chdir(old_cwd)

    def test_r2_024_c0sizes_and_c0_bz2(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "pkg"
            (src / "mod.py").parent.mkdir(parents=True)
            (src / "mod.py").write_text(
                'def a():\n    """doc"""\n    pass\n\ndef b():\n    return 1\n'
            )
            # Excluded directories and directory ending with .py.
            for ignored in (
                src / ".venv" / "x.py",
                src / "__pycache__" / "y.py",
                src / "build" / "z.py",
                src / "tests" / "t.py",
            ):
                ignored.parent.mkdir(parents=True, exist_ok=True)
                ignored.write_text("def skip():\n    pass\n")
            (src / "dir.py").mkdir()
            stubs, functions, lines = c0sizes.stubs_and_lines(src)
            self.assertEqual((stubs, functions, lines), (1, 2, 6))

            # Trailing newline and empty .bz2 must not produce phantom test IDs.
            ids_dir = root / "fake_commit0" / "data" / "test_ids"
            ids_dir.mkdir(parents=True)
            with bz2.open(ids_dir / "pkg.bz2", "wt") as handle:
                handle.write("tests/test_a.py::test_1\ntests/test_a.py::test_2\n")
            with bz2.open(ids_dir / "empty.bz2", "wt") as handle:
                handle.write("")
            self.assertEqual(c0sizes.count_test_ids(ids_dir / "pkg.bz2"), 2)
            self.assertEqual(c0sizes.count_test_ids(ids_dir / "empty.bz2"), 0)

            fake_mod = types.ModuleType("commit0")
            fake_mod.__file__ = str(root / "fake_commit0" / "__init__.py")
            with mock.patch.dict(sys.modules, {"commit0": fake_mod}):
                self.assertEqual(
                    c0.official_test_ids("pkg"),
                    ["tests/test_a.py::test_1", "tests/test_a.py::test_2"],
                )
                self.assertEqual(c0.official_test_ids("empty"), [])

                rows_tsv = root / "rows.tsv"
                rows_tsv.write_text(
                    "\n# comment line\norg/pkg\tbase\t.\ttests\t3.12\n\n"
                )
                buf = io.StringIO()
                with (
                    mock.patch.object(
                        sys, "argv", ["c0sizes.py", str(rows_tsv), str(root)]
                    ),
                    contextlib.redirect_stdout(buf),
                ):
                    c0sizes.main()
                self.assertEqual(buf.getvalue().strip(), "pkg\t1\t2\t6\t2\t3.12")

                with (
                    mock.patch.object(sys, "argv", ["c0sizes.py", str(rows_tsv)]),
                    self.assertRaises(SystemExit),
                ):
                    c0sizes.main()

    def test_r2_025_c0stops_argparse_and_overlap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runs_dir = Path(tmp) / "c0runs" / "m1"
            run_dir = runs_dir / "lib-A-r0"
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "lib-A-r0",
                    "arm": "A",
                    "lib": "lib",
                    "started": "2026-01-01T00:00:00+00:00",
                    "reference_passed": 10,
                    "stops": [
                        {
                            "index": 0,
                            "started": "2026-01-01T00:00:00+00:00",
                            "ended": "2026-01-01T00:10:00+00:00",
                            "passed": 2,
                            "exit": 0,
                            "timed_out": False,
                        },
                        {
                            "index": 1,
                            "started": "2026-01-01T00:10:00+00:00",
                            "ended": "2026-01-01T00:20:00+00:00",
                            "passed": 5,
                            "exit": 0,
                            "timed_out": False,
                        },
                    ],
                },
            )
            _write_jsonl(
                run_dir / "session" / "s.jsonl",
                [
                    {"type": "message", "message": "not-a-dict"},
                    {
                        "type": "message",
                        "message": {"role": "assistant", "content": []},
                    },
                    {
                        "type": "message",
                        "timestamp": "2026-01-01T00:10:00.500+00:00",
                        "message": {
                            "role": "assistant",
                            "content": [{"type": "text", "text": "hello world"}],
                        },
                    },
                ],
            )
            # Supports --chars=N.
            buf = io.StringIO()
            with (
                mock.patch.object(
                    sys, "argv", ["c0stops.py", str(runs_dir), "--chars=5"]
                ),
                contextlib.redirect_stdout(buf),
            ):
                c0stops.main()
            self.assertIn("hello", buf.getvalue())
            self.assertNotIn("hello world", buf.getvalue())

            # Rejects negative --chars.
            with (
                mock.patch.object(
                    sys, "argv", ["c0stops.py", str(runs_dir), "--chars=-1"]
                ),
                self.assertRaises(SystemExit),
            ):
                c0stops.main()

            # JSON check: stop 0 has exact 10.0 min (not 10.0 + overlap from stop 1) and matches +0.5s reply.
            buf = io.StringIO()
            with (
                mock.patch.object(sys, "argv", ["c0stops.py", str(runs_dir), "--json"]),
                contextlib.redirect_stdout(buf),
            ):
                c0stops.main()
            rows = [json.loads(line) for line in buf.getvalue().splitlines()]
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0]["text"], "hello world")
            self.assertEqual(rows[0]["minutes_since_boundary"], 10.0)
            self.assertEqual(rows[1]["minutes_since_boundary"], 20.0)

    def test_r2_026_stoplabels_validation_and_atomicity(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out1 = root / "round-1"
            stop_row = {
                "run": "lib-A-r0",
                "arm": "A",
                "lib": "lib",
                "void": False,
                "stop": 0,
                "kind": "agent",
                "minute": 5.0,
                "passed": 1,
                "reference_passed": 10,
                "boundaries_before": 0,
                "text": "still failing",
            }
            # Reject unknown subcommand.
            with (
                mock.patch.object(sys, "argv", ["stoplabels.py", "nope"]),
                self.assertRaises(SystemExit),
            ):
                stoplabels.main()

            # Reject empty prefix.
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                self.assertRaises(SystemExit),
            ):
                stoplabels.blind(out1, "   ", [])

            # Blind writes items.jsonl, key.jsonl, RUBRIC.txt.
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                stoplabels.blind(out1, "x", [])
            self.assertTrue((out1 / "items.jsonl").is_file())
            self.assertTrue((out1 / "key.jsonl").is_file())

            # Refuse overwrite in blind.
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                self.assertRaises(SystemExit),
            ):
                stoplabels.blind(out1, "x", [])

            # Reject invalid label.
            (out1 / "labels.tsv").write_text("x001\tinvalid_label\tquote\n")
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                self.assertRaises(SystemExit),
            ):
                stoplabels.join([out1])

            # Reject unknown id.
            (out1 / "labels.tsv").write_text("x999\tremains\tquote\n")
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                self.assertRaises(SystemExit),
            ):
                stoplabels.join([out1])

            # Reject duplicate id in labels.tsv.
            (out1 / "labels.tsv").write_text("x001\tremains\tq1\nx001\tremains\tq2\n")
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                self.assertRaises(SystemExit),
            ):
                stoplabels.join([out1])

            # Valid join deduplicates duplicate out_dirs.
            (out1 / "labels.tsv").write_text("x001\tremains\tq1\n")
            buf = io.StringIO()
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                contextlib.redirect_stdout(buf),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                stoplabels.join([out1, out1])
            self.assertIn("lib-A-r0\t0\tremains", buf.getvalue())

            # Reject conflicting labels for the same text across two rounds.
            out2 = root / "round-2"
            out2.mkdir()
            _write_jsonl(
                out2 / "items.jsonl", [{"id": "y001", "text": "still failing"}]
            )
            (out2 / "labels.tsv").write_text("y001\tdone\tq2\n")
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                self.assertRaises(SystemExit),
            ):
                stoplabels.join([out1, out2])

            # SIGTERM right after first os.replace on an existing out_dir rolls back items.jsonl so retry succeeds.
            out3 = root / "round-3"
            out3.mkdir()
            real_replace = os.replace

            def sigterm_after_items(
                src: str | os.PathLike[str], dst: str | os.PathLike[str]
            ) -> None:
                real_replace(src, dst)
                if Path(dst).name == "items.jsonl":
                    os.kill(os.getpid(), signal.SIGTERM)

            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                mock.patch.object(os, "replace", side_effect=sigterm_after_items),
                self.assertRaises(SystemExit),
            ):
                stoplabels.blind(out3, "z", [])
            self.assertFalse((out3 / "items.jsonl").exists())
            self.assertFalse((out3 / "key.jsonl").exists())
            self.assertEqual(list(out3.glob(".*.tmp")), [])

            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                stoplabels.blind(out3, "z", [])
            self.assertTrue((out3 / "items.jsonl").is_file())
            self.assertTrue((out3 / "key.jsonl").is_file())

            # Simulated untrappable SIGKILL leaving .blind.in-progress + partial items.jsonl:
            # if recovery itself fails during staging, .blind.in-progress MUST remain so a third retry succeeds!
            out4 = root / "round-4"
            out4.mkdir()
            (out4 / ".blind.in-progress").write_text("in-progress\n")
            (out4 / "items.jsonl").write_text('{"id":"w001","text":"partial"}\n')
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                mock.patch.object(
                    stoplabels.tempfile,
                    "mkstemp",
                    side_effect=OSError("disk full during recovery staging"),
                ),
                self.assertRaises(OSError),
            ):
                stoplabels.blind(out4, "w", [])
            self.assertTrue((out4 / ".blind.in-progress").exists())
            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                stoplabels.blind(out4, "w", [])
            self.assertTrue((out4 / "items.jsonl").is_file())
            self.assertTrue((out4 / "key.jsonl").is_file())
            self.assertFalse((out4 / ".blind.in-progress").exists())

            # Concurrent second blind writer on an existing out_dir is rejected cleanly without touching files.
            out5 = root / "round-5"
            out5.mkdir()
            overlap_err: list[BaseException] = []
            real_replace_overlap = os.replace

            def invoke_concurrent_writer(
                src: str | os.PathLike[str], dst: str | os.PathLike[str]
            ) -> None:
                real_replace_overlap(src, dst)
                if Path(dst).name == "items.jsonl":
                    try:
                        with mock.patch.object(
                            sys, "stdin", io.StringIO(json.dumps(stop_row))
                        ):
                            stoplabels.blind(out5, "q", [])
                    except SystemExit as exc:
                        overlap_err.append(exc)

            with (
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stop_row))),
                mock.patch.object(os, "replace", side_effect=invoke_concurrent_writer),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                stoplabels.blind(out5, "p", [])
            self.assertEqual(len(overlap_err), 1)
            self.assertIn("already in progress", str(overlap_err[0]))
            self.assertTrue((out5 / "items.jsonl").is_file())
            self.assertTrue((out5 / "key.jsonl").is_file())
            self.assertIn('"p001"', (out5 / "items.jsonl").read_text())
            self.assertFalse((out5 / ".blind.lock").exists())
            self.assertFalse((out5 / ".blind.in-progress").exists())

    def test_r2_027_and_r2_028_c0batch_sh(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hdir = root / "harness"
            hdir.mkdir()
            batch = hdir / "c0batch.sh"
            batch.write_text((HARNESS_DIR / "c0batch.sh").read_text())
            batch.chmod(0o755)
            # Fake c0run.sh records exact argv lines.
            recorded = root / "recorded.txt"
            _make_executable(
                hdir / "c0run.sh",
                "#!/usr/bin/env bash\n"
                'printf "%s|" "$@" >> ' + json.dumps(str(recorded)) + "\n"
                'printf "\\n" >> ' + json.dumps(str(recorded)) + "\n"
                'if [[ "$1" == "fail" ]]; then exit 3; fi\n',
            )
            # Reject bad arg counts and PARALLEL=0.
            bad_p0 = subprocess.run(
                ["bash", str(batch), "missing", "0"], capture_output=True, check=False
            )
            self.assertEqual(bad_p0.returncode, 2)
            bad_argc = subprocess.run(
                ["bash", str(batch), "only_one"], capture_output=True, check=False
            )
            self.assertEqual(bad_argc.returncode, 2)

            # Relative LIST_FILE from another cwd, trailing whitespace, quotes, and apostrophes (incl. O'Brien's).
            sub = root / "elsewhere"
            sub.mkdir()
            list_file = sub / "jobs.txt"
            list_file.write_text(
                "# comment\n"
                'lib1 A 0 --label "hello world"   \n'
                'lib2 B 1 --label "it\'s"   \n'
                "lib3 A 2 --label \"O'Brien's\" --thinking 'high'   \n"
                "lib4 B 3 --label \"O'Brien's test\"   \n"
                "lib5 A 4 --label 'quoted space'   \n"
                r"lib6 B 5 --label hello\ world   " + "\n"
                "lib7 A 6 --label part' two'   \n"
                "lib8 B 7 --label 'don'\\''t stop'   \n"
                "lib9 A 8 --label prefix'joined'suffix   \n"
                "lib10 B 9 --label prefix'joined value'suffix   \n"
                "lib11 A 10 --label prefix'joined - value'suffix   \n"
                "lib12 B 11 --label trial'with --thinking high's   \n"
            )
            ok = subprocess.run(
                ["bash", str(batch), "jobs.txt", "1"],
                cwd=sub,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)
            lines = recorded.read_text().splitlines()
            self.assertEqual(
                lines,
                [
                    "lib1|A|0|--label|hello world|",
                    "lib2|B|1|--label|it's|",
                    "lib3|A|2|--label|O'Brien's|--thinking|high|",
                    "lib4|B|3|--label|O'Brien's test|",
                    "lib5|A|4|--label|quoted space|",
                    "lib6|B|5|--label|hello world|",
                    "lib7|A|6|--label|part two|",
                    "lib8|B|7|--label|don't stop|",
                    "lib9|A|8|--label|prefixjoinedsuffix|",
                    "lib10|B|9|--label|prefixjoined valuesuffix|",
                    "lib11|A|10|--label|prefixjoined - valuesuffix|",
                    "lib12|B|11|--label|trialwith --thinking highs|",
                ],
            )

            # Malformed unclosed quote fails cleanly before dispatching ANY job in the manifest.
            recorded.unlink()
            bad_quote_list = sub / "bad_quote.txt"
            bad_quote_list.write_text("lib1 A 0 --label ok\nlib2 B 1 --label O'Brien\n")
            bad_q = subprocess.run(
                ["bash", str(batch), "bad_quote.txt", "1"],
                cwd=sub,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(bad_q.returncode, 0)
            self.assertIn("invalid quoting", bad_q.stderr)
            self.assertFalse(recorded.exists())
            log_text = (root / "logs" / "c0batch.log").read_text()
            self.assertIn("finished", log_text)

            # Nonzero worker propagates exit code and logs completion.
            fail_list = sub / "fail.txt"
            fail_list.write_text("fail A 0\n")
            res = subprocess.run(
                ["bash", str(batch), "fail.txt", "1"],
                cwd=sub,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("exit ", (root / "logs" / "c0batch.log").read_text())

    def test_r2_029_report_sh(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hdir = root / "harness"
            hdir.mkdir()
            for name in (
                "report.sh",
                "table.py",
                "c0table.py",
                "c0carried.py",
                "c0audit.py",
                "c0stops.py",
                "c0rules.py",
                "c0mech.py",
                "c0summary.py",
                "c0rulesum.py",
                "c0mechsum.py",
                "c0quitrate.py",
                "c0crossed.py",
                "stoplabels.py",
                "c0endcond.py",
            ):
                dst = hdir / name
                dst.write_text((HARNESS_DIR / name).read_text())
                if name.endswith(".sh"):
                    dst.chmod(0o755)
            report = hdir / "report.sh"
            # Reject missing args and unsafe MODEL_TAG.
            self.assertEqual(
                subprocess.run(
                    ["bash", str(report)], capture_output=True, check=False
                ).returncode,
                2,
            )
            for bad_tag in (
                "../evil",
                "a/b",
                "..",
                ".",
                ".report-foo",
                ".report-backup-model-x",
                ".hidden",
            ):
                self.assertEqual(
                    subprocess.run(
                        ["bash", str(report), bad_tag], capture_output=True, check=False
                    ).returncode,
                    2,
                )

            # Run with empty labels (Bash 3.2 safe) and stale file in previous generation.
            (root / "c0runs" / "model-x").mkdir(parents=True)
            stale = root / "results" / "model-x" / "stale-from-old-gen.txt"
            stale.parent.mkdir(parents=True)
            stale.write_text("old")
            res = subprocess.run(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertFalse(stale.exists())
            self.assertTrue(
                (root / "results" / "model-x" / "end-condition.txt").is_file()
            )

            # Label dirs x-1, x-2, x-10 are passed to stoplabels.py in numeric/version order.
            for n in (1, 2, 10):
                ldir = root / "labels" / f"x-{n}"
                ldir.mkdir(parents=True)
                _write_jsonl(ldir / "items.jsonl", [])
                (ldir / "labels.tsv").write_text("")
            order_log = root / "join-order.txt"
            (hdir / "stoplabels.py").write_text(
                "import sys\n"
                f"open({str(order_log)!r}, 'w').write('\\n'.join(sys.argv[2:]) + '\\n')\n"
            )
            res_sorted = subprocess.run(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_sorted.returncode, 0, res_sorted.stderr)
            self.assertEqual(
                order_log.read_text().splitlines(),
                ["labels/x-1/", "labels/x-2/", "labels/x-10/"],
            )

            # Rollback on SIGTERM right after mv results -> backup restores previous generation.
            keep_marker = root / "results" / "model-x" / "keep.txt"
            keep_marker.write_text("previous-gen")
            fake_bin = root / "fake_bin"
            real_mv = subprocess.run(
                ["which", "mv"], capture_output=True, text=True, check=True
            ).stdout.strip()
            _make_executable(
                fake_bin / "mv",
                "#!/usr/bin/env bash\n"
                f'{json.dumps(real_mv)} "$@"\n'
                "rc=$?\n"
                'if [[ "$*" == *"/.report-backups/model-x" ]]; then kill -TERM "$PPID"; fi\n'
                "exit $rc\n",
            )
            term_env = {**os.environ, "PATH": f"{fake_bin}:{os.environ['PATH']}"}
            res_term = subprocess.run(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                env=term_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_term.returncode, 0)
            self.assertEqual(keep_marker.read_text(), "previous-gen")

            # Concurrent overlapping report.sh runs serialize cleanly without nesting results/model-x/report/.
            p1 = subprocess.Popen(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            p2 = subprocess.Popen(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            _o1, e1 = p1.communicate()
            _o2, e2 = p2.communicate()
            self.assertEqual(p1.returncode, 0, e1)
            self.assertEqual(p2.returncode, 0, e2)
            self.assertFalse((root / "results" / "model-x" / "report").exists())
            self.assertTrue(
                (root / "results" / "model-x" / "end-condition.txt").is_file()
            )

            # SIGKILL right after mv results -> backup leaves .report-backups/model-x;
            # the next report.sh recovers it automatically and preserves stop-labels.tsv!
            shutil.rmtree(root / "labels")
            stop_labels = root / "results" / "model-x" / "stop-labels.tsv"
            stop_labels.write_text("run\tstop\tlabel\nlib-A-r0\t0\tdone\n")
            fake_bin_kill_backup = root / "fake_bin_kill_backup"
            _make_executable(
                fake_bin_kill_backup / "mv",
                "#!/usr/bin/env bash\n"
                f'{json.dumps(real_mv)} "$@"\n'
                "rc=$?\n"
                'if [[ "$*" == *"/.report-backups/model-x" ]]; then kill -KILL "$PPID"; fi\n'
                "exit $rc\n",
            )
            res_kill = subprocess.run(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                env={
                    **os.environ,
                    "PATH": f"{fake_bin_kill_backup}:{os.environ['PATH']}",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_kill.returncode, 0)
            self.assertFalse((root / "results" / "model-x").exists())
            self.assertTrue((root / "results" / ".report-backups" / "model-x").is_dir())
            res_recover = subprocess.run(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_recover.returncode, 0, res_recover.stderr)
            self.assertFalse(
                (root / "results" / ".report-backups" / "model-x").exists()
            )
            self.assertEqual(
                stop_labels.read_text(), "run\tstop\tlabel\nlib-A-r0\t0\tdone\n"
            )

            # SIGTERM during recovery deletion of a stale backup (when live results already exist)
            # must NOT roll back live results to the stale backup because rollback_armed is still 0.
            live_marker = root / "results" / "model-x" / "live-good.txt"
            live_marker.write_text("good-current-gen")
            stale_backup = root / "results" / ".report-backups" / "model-x"
            stale_backup.mkdir(parents=True)
            (stale_backup / "stale-bad.txt").write_text("old-corrupt-backup")
            real_rm = subprocess.run(
                ["which", "rm"], capture_output=True, text=True, check=True
            ).stdout.strip()
            fake_bin_term_rm = root / "fake_bin_term_rm"
            _make_executable(
                fake_bin_term_rm / "rm",
                "#!/usr/bin/env bash\n"
                'if [[ "$*" == *"/.report-backups/model-x"* ]]; then kill -TERM "$PPID"; exit 143; fi\n'
                f'exec {json.dumps(real_rm)} "$@"\n',
            )
            res_term_recovery = subprocess.run(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                env={
                    **os.environ,
                    "PATH": f"{fake_bin_term_rm}:{os.environ['PATH']}",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_term_recovery.returncode, 0)
            self.assertTrue(live_marker.is_file())
            self.assertEqual(live_marker.read_text(), "good-current-gen")
            self.assertFalse((root / "results" / "model-x" / "stale-bad.txt").exists())
            shutil.rmtree(stale_backup, ignore_errors=True)

            # Non-hidden tags backup-x and x.lock use disjoint lock/backup directories and never collide.
            for tag_name in ("backup-x", "x.lock"):
                (root / "c0runs" / tag_name).mkdir(parents=True)
            res_bx = subprocess.run(
                ["bash", str(report), "backup-x", "A"],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_bx.returncode, 0, res_bx.stderr)
            self.assertTrue(
                (root / "results" / ".report-locks" / "backup-x.lock").is_file()
            )
            res_xl1 = subprocess.run(
                ["bash", str(report), "x.lock", "A"],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_xl1.returncode, 0, res_xl1.stderr)
            res_xl2 = subprocess.run(
                ["bash", str(report), "x.lock", "A"],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_xl2.returncode, 0, res_xl2.stderr)
            self.assertTrue(
                (root / "results" / ".report-locks" / "backup-x.lock").is_file()
            )
            self.assertTrue(
                (root / "results" / ".report-locks" / "x.lock.lock").is_file()
            )
            self.assertFalse((root / "results" / ".report-backups" / "x.lock").exists())
            self.assertTrue(
                (root / "results" / "backup-x" / "end-condition.txt").is_file()
            )
            self.assertTrue(
                (root / "results" / "x.lock" / "end-condition.txt").is_file()
            )

            # SIGKILL of report.sh while its background generator subshell is still running must NOT pin the flock!
            orig_c0table = (hdir / "c0table.py").read_text()
            gen_pid_file = root / "gen.pid"
            (hdir / "c0table.py").write_text(
                "import os, pathlib, time\n"
                f"pathlib.Path({str(gen_pid_file)!r}).write_text(str(os.getpid()))\n"
                "time.sleep(30)\n"
            )
            orphan_pid: int | None = None
            try:
                with subprocess.Popen(
                    ["bash", str(report), "model-x", "A"],
                    cwd=root,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                ) as killed_pub:
                    deadline = time.monotonic() + 10.0
                    while not gen_pid_file.exists() and time.monotonic() < deadline:
                        time.sleep(0.05)
                    self.assertTrue(gen_pid_file.exists())
                    orphan_pid = int(gen_pid_file.read_text().strip())
                    killed_pub.kill()
                    killed_pub.wait()
                # Restore c0table.py while the orphaned generator from the killed run is STILL alive.
                (hdir / "c0table.py").write_text(orig_c0table)
                os.kill(orphan_pid, 0)
                res_unblocked = subprocess.run(
                    ["bash", str(report), "model-x", "A"],
                    cwd=root,
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                self.assertEqual(res_unblocked.returncode, 0, res_unblocked.stderr)
            finally:
                (hdir / "c0table.py").write_text(orig_c0table)
                if orphan_pid is not None:
                    with contextlib.suppress(ProcessLookupError):
                        os.kill(orphan_pid, signal.SIGKILL)

            # SIGKILL of a process holding the kernel flock immediately releases the lock for the next publisher.
            lock_file = root / "results" / ".report-locks" / "model-x.lock"
            with subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    "import fcntl, sys, time; "
                    "f = open(sys.argv[1], 'a+'); "
                    "fcntl.flock(f.fileno(), fcntl.LOCK_EX); "
                    "print('HOLDING', flush=True); "
                    "time.sleep(30)",
                    str(lock_file),
                ],
                stdout=subprocess.PIPE,
                text=True,
            ) as holder:
                if holder.stdout is None:
                    self.fail("holder stdout missing")
                self.assertEqual(holder.stdout.readline().strip(), "HOLDING")
                with subprocess.Popen(
                    ["bash", str(report), "model-x", "A"],
                    cwd=root,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                ) as waiter:
                    time.sleep(0.2)
                    self.assertIsNone(waiter.poll())
                    holder.kill()
                    holder.wait()
                    _wo, we = waiter.communicate(timeout=15)
                    self.assertEqual(waiter.returncode, 0, we)
            self.assertFalse((root / "results" / "model-x" / "report").exists())

            # SIGINT (130) and SIGTERM (143) while blocked on the flock exit cleanly with exact signal status.
            for sig, expected_code in ((signal.SIGINT, 130), (signal.SIGTERM, 143)):
                with lock_file.open("a+") as held:
                    fcntl.flock(held.fileno(), fcntl.LOCK_EX)
                    try:
                        proc = subprocess.Popen(
                            ["bash", str(report), "model-x", "A"],
                            cwd=root,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE,
                            text=True,
                        )
                        time.sleep(0.2)
                        proc.send_signal(sig)
                        proc.communicate(timeout=15)
                        self.assertEqual(proc.returncode, expected_code)
                    finally:
                        fcntl.flock(held.fileno(), fcntl.LOCK_UN)
            res_after_sig = subprocess.run(
                ["bash", str(report), "model-x", "A"],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_after_sig.returncode, 0, res_after_sig.stderr)

    def test_r2_030_setup_arms_sh_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hdir = root / "harness"
            hdir.mkdir()
            setup = hdir / "setup_arms.sh"
            setup.write_text((HARNESS_DIR / "setup_arms.sh").read_text())
            setup.chmod(0o755)
            # Pre-existing agents/A and agents/B.
            for arm in ("A", "B"):
                (root / "agents" / arm).mkdir(parents=True)
                (root / "agents" / arm / "marker.txt").write_text(f"old-{arm}")

            # Failing pi leaves existing arms untouched and propagates nonzero exit.
            pi = root / "pi-official" / "node_modules" / ".bin" / "pi"
            _make_executable(pi, "#!/usr/bin/env bash\nexit 17\n")
            res = subprocess.run(
                ["bash", str(setup), "0.1.0"], capture_output=True, check=False
            )
            self.assertEqual(res.returncode, 17)
            self.assertEqual(
                (root / "agents" / "A" / "marker.txt").read_text(), "old-A"
            )
            self.assertEqual(
                (root / "agents" / "B" / "marker.txt").read_text(), "old-B"
            )

            # Succeeding pi, but mv fails swapping B after A was already replaced -> both A and B rolled back.
            _make_executable(pi, "#!/usr/bin/env bash\nexit 0\n")
            real_mv = subprocess.run(
                ["which", "mv"], capture_output=True, text=True, check=True
            ).stdout.strip()
            fake_bin_fail_b = root / "fake_bin_fail_b"
            _make_executable(
                fake_bin_fail_b / "mv",
                "#!/usr/bin/env bash\n"
                'if [[ "$*" == *"/B"*"/agents/B" && "$*" != *"backup-B"* ]]; then exit 1; fi\n'
                f'exec {json.dumps(real_mv)} "$@"\n',
            )
            res_fail_b = subprocess.run(
                ["bash", str(setup), "0.1.0"],
                env={**os.environ, "PATH": f"{fake_bin_fail_b}:{os.environ['PATH']}"},
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_fail_b.returncode, 0)
            self.assertEqual(
                (root / "agents" / "A" / "marker.txt").read_text(), "old-A"
            )
            self.assertEqual(
                (root / "agents" / "B" / "marker.txt").read_text(), "old-B"
            )

            # SIGTERM arriving right after mkdir of staged A (before staged B exists) must leave live B untouched!
            real_mkdir = subprocess.run(
                ["which", "mkdir"], capture_output=True, text=True, check=True
            ).stdout.strip()
            fake_bin_early_term = root / "fake_bin_early_term"
            _make_executable(
                fake_bin_early_term / "mkdir",
                "#!/usr/bin/env bash\n"
                f'{json.dumps(real_mkdir)} "$@"\n'
                "rc=$?\n"
                'if [[ "$*" == *"/.setup."*"/A" ]]; then kill -TERM "$PPID"; fi\n'
                "exit $rc\n",
            )
            res_early = subprocess.run(
                ["bash", str(setup), "0.1.0"],
                env={
                    **os.environ,
                    "PATH": f"{fake_bin_early_term}:{os.environ['PATH']}",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_early.returncode, 0)
            self.assertEqual(
                (root / "agents" / "A" / "marker.txt").read_text(), "old-A"
            )
            self.assertEqual(
                (root / "agents" / "B" / "marker.txt").read_text(), "old-B"
            )

            # SIGTERM arriving right after backing up A restores A cleanly from backup on disk.
            fake_bin_term = root / "fake_bin_term"
            _make_executable(
                fake_bin_term / "mv",
                "#!/usr/bin/env bash\n"
                f'{json.dumps(real_mv)} "$@"\n'
                "rc=$?\n"
                'if [[ "$*" == *"/backup-A" ]]; then kill -TERM "$PPID"; fi\n'
                "exit $rc\n",
            )
            res_term = subprocess.run(
                ["bash", str(setup), "0.1.0"],
                env={**os.environ, "PATH": f"{fake_bin_term}:{os.environ['PATH']}"},
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_term.returncode, 0)
            self.assertEqual(
                (root / "agents" / "A" / "marker.txt").read_text(), "old-A"
            )
            self.assertEqual(
                (root / "agents" / "B" / "marker.txt").read_text(), "old-B"
            )

            # If restore itself fails, backup directory is preserved (never rm -rf'd).
            fake_bin_restore_fail = root / "fake_bin_restore_fail"
            _make_executable(
                fake_bin_restore_fail / "mv",
                "#!/usr/bin/env bash\n"
                'if [[ "$*" == *"/B"*"/agents/B" && "$*" != *"backup-B"* ]]; then exit 1; fi\n'
                'if [[ "$*" == *"backup-A"*"/agents/A" ]]; then exit 1; fi\n'
                f'exec {json.dumps(real_mv)} "$@"\n',
            )
            res_rfail = subprocess.run(
                ["bash", str(setup), "0.1.0"],
                env={
                    **os.environ,
                    "PATH": f"{fake_bin_restore_fail}:{os.environ['PATH']}",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_rfail.returncode, 0)
            preserved = list((root / "agents").glob(".setup.*/backup-A/marker.txt"))
            self.assertEqual(len(preserved), 1)
            self.assertEqual(preserved[0].read_text(), "old-A")
            # Restore A manually for the clean-success check below.
            (root / "agents" / "A").mkdir(exist_ok=True)
            (root / "agents" / "A" / "marker.txt").write_text("old-A")

            # Fresh install (no prior live arms): failure moving staged B after A is published rolls back A cleanly.
            shutil.rmtree(root / "agents")
            fake_bin_fresh_fail = root / "fake_bin_fresh_fail"
            _make_executable(
                fake_bin_fresh_fail / "mv",
                "#!/usr/bin/env bash\n"
                'if [[ "$*" == *"/B"*"/agents/B"* ]]; then exit 1; fi\n'
                f'exec {json.dumps(real_mv)} "$@"\n',
            )
            res_fresh = subprocess.run(
                ["bash", str(setup), "0.1.0"],
                env={
                    **os.environ,
                    "PATH": f"{fake_bin_fresh_fail}:{os.environ['PATH']}",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_fresh.returncode, 0)
            self.assertFalse((root / "agents" / "A").exists())
            self.assertFalse((root / "agents" / "B").exists())

            # Succeeding pi replaces both arms cleanly.
            ok = subprocess.run(
                ["bash", str(setup), "0.1.0"], capture_output=True, check=False
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertFalse((root / "agents" / "A" / "marker.txt").exists())
            self.assertTrue((root / "agents" / "B" / "settings.json").is_file())

    def test_r2_031_c0scoreall_sh(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hdir = root / "harness"
            hdir.mkdir()
            script = hdir / "c0scoreall.sh"
            script.write_text((HARNESS_DIR / "c0scoreall.sh").read_text())
            script.chmod(0o755)
            _make_executable(
                root / "commit0" / ".venv" / "bin" / "python",
                '#!/usr/bin/env bash\necho "scored $*"\n',
            )
            # Reject bad args / bad tag / parallel 0.
            self.assertEqual(
                subprocess.run(
                    ["bash", str(script), "m1"], capture_output=True, check=False
                ).returncode,
                2,
            )
            self.assertEqual(
                subprocess.run(
                    ["bash", str(script), "../m1", "2"],
                    capture_output=True,
                    check=False,
                ).returncode,
                2,
            )
            self.assertEqual(
                subprocess.run(
                    ["bash", str(script), "m1", "0"], capture_output=True, check=False
                ).returncode,
                2,
            )
            # Create one matching directory and one non-directory file; run from /tmp.
            (root / "c0runs" / "m1" / "lib-A-r0-trial").mkdir(parents=True)
            (root / "c0runs" / "m1" / "fake-B-r1-trial").write_text("not a dir")
            res = subprocess.run(
                ["bash", str(script), "m1", "2", "trial"],
                cwd=tmp,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            log_file = root / "logs" / "c0score-m1-trial.log"
            self.assertTrue(log_file.is_file())
            text = log_file.read_text()
            self.assertIn("lib-A-r0-trial", text)
            self.assertNotIn("fake-B-r1-trial", text)

    def test_r2_032_memlimit_and_memguard_execution(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hdir = root / "harness"
            hdir.mkdir()
            memlimit = hdir / "memlimit.sh"
            memlimit.write_text((HARNESS_DIR / "memlimit.sh").read_text())
            memlimit.chmod(0o755)
            memguard = hdir / "memguard.sh"
            memguard.write_text((HARNESS_DIR / "memguard.sh").read_text())
            memguard.chmod(0o755)

            fake_bin = root / "bin"
            _make_executable(fake_bin / "flock", "#!/usr/bin/env bash\nexit 0\n")
            meminfo = root / "meminfo"
            # 500 MB available (< 0800 MB leading-zero threshold).
            meminfo.write_text("MemAvailable: 512000 kB\n")
            cgroup_root = root / "cgroup"
            c1_usage = cgroup_root / "docker-cid1.scope" / "memory.current"
            c1_usage.parent.mkdir(parents=True)
            # Container cid1 uses 3 GiB (> 2 GiB squeeze threshold) in every round.
            c1_usage.write_text(str(3 * 1024 * 1024 * 1024) + "\n")

            docker_log = root / "docker-updates.log"
            state_file = root / "cid1-mem.txt"
            state_file.write_text(str(4 * 1024 * 1024 * 1024) + "\n")
            _make_executable(
                fake_bin / "docker",
                "#!/usr/bin/env bash\n"
                'cmd="$1"; shift\n'
                'if [[ "$cmd" == "ps" ]]; then\n'
                '  echo "cid1"\n'
                "  exit 0\n"
                'elif [[ "$cmd" == "inspect" ]]; then\n'
                '  if [[ "$*" == *"HostConfig.Memory"* ]]; then\n'
                f'    echo "/c0-one $(cat {json.dumps(str(state_file))})"\n'
                "  else\n"
                '    echo "/c0-one"\n'
                "  fi\n"
                "  exit 0\n"
                'elif [[ "$cmd" == "update" ]]; then\n'
                f'  echo "$*" >> {json.dumps(str(docker_log))}\n'
                '  if [[ "$*" == *"2g"* ]]; then\n'
                f'    echo "{2 * 1024 * 1024 * 1024}" > {json.dumps(str(state_file))}\n'
                '  elif [[ "$*" == *"4g"* ]]; then\n'
                f'    echo "{4 * 1024 * 1024 * 1024}" > {json.dumps(str(state_file))}\n'
                '  elif [[ "$*" == *"4096b"* ]]; then\n'
                f'    echo "4096" > {json.dumps(str(state_file))}\n'
                '  elif [[ "$*" == *"1g"* ]]; then\n'
                f'    echo "{1024 * 1024 * 1024}" > {json.dumps(str(state_file))}\n'
                "  fi\n"
                "  exit 0\n"
                "fi\n",
            )
            rounds_file = root / "rounds.txt"
            _make_executable(
                fake_bin / "sleep",
                "#!/usr/bin/env bash\n"
                f"n=0; [[ -f {json.dumps(str(rounds_file))} ]] && read -r n < {json.dumps(str(rounds_file))}\n"
                "n=$((n + 1))\n"
                f'echo "$n" > {json.dumps(str(rounds_file))}\n'
                'if (( n >= ${FAKE_SLEEP_MAX:-2} )); then exit "${FAKE_SLEEP_EXIT:-42}"; fi\n'
                "exit 0\n",
            )

            base_env = {
                **os.environ,
                "PATH": f"{fake_bin}:{os.environ['PATH']}",
                "MEMLIMIT_MEMINFO": str(meminfo),
                "MEMLIMIT_CGROUP_ROOT": str(cgroup_root),
                "MEMLIMIT_INTERVAL": "0",
            }

            # Case 1: MEMLIMIT=4GB + leading-zero MEMLOW_MB=0800 -> squeezes cid1 to 2g in round 1,
            # then restores cid1 to 4g in round 2 even though cid1 remains the peak container!
            res = subprocess.run(
                ["bash", str(memlimit)],
                env={
                    **base_env,
                    "MEMLIMIT": "4GB",
                    "MEMLOW_MB": "0800",
                    "FAKE_SLEEP_MAX": "2",
                    "FAKE_SLEEP_EXIT": "23",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 23, res.stderr)
            updates = docker_log.read_text().splitlines()
            self.assertEqual(
                updates,
                [
                    "--memory 2g --memory-swap 2g cid1",
                    "--memory 4g --memory-swap 4g cid1",
                ],
            )

            # Case 2: MEMLIMIT=4096B normalizes cleanly without numfmt suffix error.
            docker_log.unlink()
            rounds_file.unlink()
            state_file.write_text("0\n")
            res_b = subprocess.run(
                ["bash", str(memlimit)],
                env={
                    **base_env,
                    "MEMLIMIT": "4096B",
                    "MEMLOW_MB": "0800",
                    "FAKE_SLEEP_MAX": "1",
                    "FAKE_SLEEP_EXIT": "42",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_b.returncode, 42, res_b.stderr)
            self.assertEqual(
                docker_log.read_text().splitlines(),
                ["--memory 4096b --memory-swap 4096b cid1"],
            )

            # Case 3: MEMLIMIT=1g (<= 2g) never squeezes/raises container memory limit to 2g.
            docker_log.unlink()
            rounds_file.unlink()
            state_file.write_text(str(1024 * 1024 * 1024) + "\n")
            res_low = subprocess.run(
                ["bash", str(memlimit)],
                env={
                    **base_env,
                    "MEMLIMIT": "1g",
                    "MEMLOW_MB": "0800",
                    "FAKE_SLEEP_MAX": "2",
                    "FAKE_SLEEP_EXIT": "42",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_low.returncode, 42, res_low.stderr)
            self.assertFalse(docker_log.exists())

            # Case 4: memguard.sh propagates nonzero child exit code cleanly (R2-028).
            rounds_file.unlink()
            res_guard = subprocess.run(
                ["bash", str(memguard)],
                env={
                    **base_env,
                    "FAKE_SLEEP_MAX": "1",
                    "FAKE_SLEEP_EXIT": "19",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_guard.returncode, 19, res_guard.stderr)

    def test_r2_033_c0run_sh_fd3_and_warning_replay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hdir = root / "harness"
            hdir.mkdir()
            c0run = hdir / "c0run.sh"
            c0run.write_text((HARNESS_DIR / "c0run.sh").read_text())
            c0run.chmod(0o755)
            fake_py = root / "commit0" / ".venv" / "bin" / "python"
            _make_executable(
                fake_py,
                "#!/usr/bin/env python3\n"
                "import os, sys\n"
                "mode = sys.argv[-1]\n"
                "try:\n"
                "    os.fstat(3)\n"
                "    print('FD3_LEAKED')\n"
                "except OSError:\n"
                "    print('FD3_CLOSED')\n"
                "print('Warning: hidden on success', file=sys.stderr)\n"
                "print('normal stderr line', file=sys.stderr)\n"
                "if mode == 'fail':\n"
                "    print('RuntimeWarning: crash detail', file=sys.stderr)\n"
                "    sys.exit(4)\n"
                "if mode == 'skip':\n"
                "    sys.exit(75)\n",
            )
            ok = subprocess.run(
                ["bash", str(c0run), "lib", "A", "0", "ok"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertEqual(ok.stdout.strip(), "FD3_CLOSED")
            self.assertIn("normal stderr line", ok.stderr)
            self.assertNotIn("Warning: hidden on success", ok.stderr)

            skip = subprocess.run(
                ["bash", str(c0run), "lib", "A", "0", "skip"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(skip.returncode, 0)
            self.assertNotIn("Warning: hidden on success", skip.stderr)

            fail = subprocess.run(
                ["bash", str(c0run), "lib", "A", "0", "fail"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(fail.returncode, 4)
            self.assertIn("RuntimeWarning: crash detail", fail.stderr)

    def test_r2_034_c0audit_streaming_and_u2028(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp) / "lib-A-r0"
            journal = run_dir / "session" / "s.jsonl"
            journal.parent.mkdir(parents=True)
            # Include raw \u2028 inside JSON line and malformed non-dict payloads.
            line_with_u2028 = (
                '{"type":"message","timestamp":"2026-01-01T00:00:00Z",'
                '"message":{"role":"assistant","content":['
                '{"type":"toolCall","name":"bash","arguments":{"command":"echo hi\u2028 && curl https://example.com"}}'
                "]}}\n"
            )
            journal.write_text(
                '["not-a-dict"]\n'
                '{"type":"message","message":"bad"}\n'
                '{"type":"message","message":{"role":"assistant","content":"bad"}}\n'
                '{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","name":"bash","arguments":"bad"}]}}\n'
                + line_with_u2028
            )
            found = list(c0audit.commands(run_dir))
            self.assertEqual(len(found), 2)
            self.assertEqual(found[0][1], "")
            self.assertIn("curl https://example.com", found[1][1])

    def test_r2_035_c0mech_and_c0mechsum(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp) / "lib-A-r0"
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "lib-A-r0",
                    "arm": "A",
                    "started": "2026-01-01T00:00:00+00:00",
                    "ended": "2026-01-01T01:00:00+00:00",
                },
            )
            _write_json(
                run_dir / "score.json",
                {
                    "snapshots": {
                        "s1": {
                            "at": "2026-01-01T00:05:00+00:00",
                            "passed": 10,
                            "suite_timed_out": False,
                        },
                        "s2": {
                            "at": "2026-01-01T00:09:00+00:00",
                            "passed": 0,
                            "suite_timed_out": True,
                        },
                        "s3": {
                            "at": "2026-01-01T02:25:00+02:00",  # 00:25Z
                            "passed": 20,
                            "suite_timed_out": False,
                        },
                        "s4": {
                            "at": "2026-01-01T00:22:00+00:00",  # earlier than 00:25Z despite string order
                            "passed": 15,
                            "suite_timed_out": False,
                        },
                    }
                },
            )
            _write_jsonl(
                run_dir / "session" / "s.jsonl",
                [
                    {
                        "type": "compaction",
                        "timestamp": "2026-01-01T00:10:00+00:00",
                        "details": {},
                        "tokensBefore": 1000,
                        "usage": {
                            "input": 100,
                            "cacheRead": 50,
                            "cacheWrite": 25,
                            "output": 10,
                            "cost": {"total": 0.5},
                        },
                    }
                ],
            )
            rows, _summary = c0mech.run_rows(run_dir)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["summary_input"], 175)
            self.assertEqual(rows[0]["passed_before"], 10)
            self.assertEqual(rows[0]["passed_after"], 15)

            # c0mechsum: zero cost -> "-", out-of-order boundaries sorted by at_minute, non-dict rejected.
            inp = "\n".join(
                [
                    json.dumps(
                        {
                            "run": "lib-A-r0",
                            "arm": "A",
                            "kind": "stock",
                            "at_minute": 20.0,
                            "wait_s": 50.0,
                            "context_before": 100,
                            "context_after": 50,
                            "summary_cost": 0.1,
                            "summary_input": 10,
                            "summary_output": 5,
                            "reads_10": 1,
                            "rereads_10": 0,
                            "control_rereads": 0,
                        }
                    ),
                    json.dumps(
                        {
                            "run": "lib-A-r0",
                            "arm": "A",
                            "kind": "stock",
                            "at_minute": 5.0,
                            "wait_s": 10.0,
                            "context_before": 100,
                            "context_after": 50,
                            "summary_cost": 0.1,
                            "summary_input": 10,
                            "summary_output": 5,
                            "reads_10": 1,
                            "rereads_10": 0,
                            "control_rereads": 0,
                        }
                    ),
                    json.dumps(
                        {
                            "run": "lib-A-r0",
                            "arm": "A",
                            "replies": 1,
                            "notes_only_replies": 0,
                            "notes_only_cost": 0.0,
                            "cost": 0.0,
                            "notes_calls": 0,
                            "history_calls": 0,
                        }
                    ),
                ]
            )
            buf = io.StringIO()
            with (
                mock.patch.object(sys, "argv", ["c0mechsum.py"]),
                mock.patch.object(sys, "stdin", io.StringIO(inp)),
                contextlib.redirect_stdout(buf),
            ):
                c0mechsum.main()
            out_text = buf.getvalue()
            self.assertIn("#1 10 s (n=1), #2 50 s (n=1)", out_text)
            cost_line = next(
                line
                for line in out_text.splitlines()
                if "their share of the run's cost" in line
            )
            self.assertNotIn("0.0%", cost_line)
            self.assertIn("-", cost_line)

            with (
                mock.patch.object(sys, "argv", ["c0mechsum.py"]),
                mock.patch.object(sys, "stdin", io.StringIO("[1, 2]\n")),
                self.assertRaises(ValueError),
            ):
                c0mechsum.main()

    def test_r2_036_c0rules_whole_suite_and_git_commits(self) -> None:
        self.assertTrue(c0rules.whole_suite("pytest tests", "tests"))
        self.assertTrue(
            c0rules.whole_suite("pytest tests/a.py && pytest tests", "tests")
        )
        self.assertTrue(
            c0rules.whole_suite("FOO=1 BAR=2 pytest tests 2>&1 | tail -n 20", "tests")
        )
        self.assertTrue(
            c0rules.whole_suite("cd repo && bin/envrun pytest tests", "tests")
        )
        self.assertTrue(
            c0rules.whole_suite(
                "pytest -W ignore::DeprecationWarning -rx tests", "tests"
            )
        )
        self.assertTrue(
            c0rules.whole_suite("pytest tests;\npytest tests/foo.py", "tests")
        )
        self.assertTrue(
            c0rules.whole_suite("pytest tests/foo.py;\npytest tests", "tests")
        )
        self.assertTrue(c0rules.whole_suite("cd . && pytest", "tests"))
        self.assertTrue(c0rules.whole_suite("cd tests | true; pytest tests", "tests"))
        self.assertTrue(c0rules.whole_suite("cd tests |\ntrue; pytest tests", "tests"))
        self.assertTrue(c0rules.whole_suite("true | cd tests; pytest tests", "tests"))
        self.assertFalse(
            c0rules.whole_suite("cd tests ||\ntrue; pytest tests", "tests")
        )
        self.assertFalse(
            c0rules.whole_suite("cd tests && pytest tests | tail -n 20", "tests")
        )
        self.assertFalse(c0rules.whole_suite("cd tests && cd . && pytest", "tests"))
        self.assertFalse(c0rules.whole_suite("cd tests && cd repo && pytest", "tests"))
        self.assertFalse(c0rules.whole_suite("pytest 2>&1 -k foo", "tests"))
        self.assertFalse(c0rules.whole_suite("pytest > out.txt tests/a.py", "tests"))
        self.assertFalse(c0rules.whole_suite("pytest -kfoo", "tests"))
        self.assertFalse(c0rules.whole_suite("pytest -munit", "tests"))
        self.assertFalse(c0rules.whole_suite("pytest --ignore=tests/slow", "tests"))
        self.assertFalse(
            c0rules.whole_suite("pytest --deselect tests/a.py::t", "tests")
        )
        self.assertFalse(c0rules.whole_suite("pytest --collect-only", "tests"))
        self.assertFalse(c0rules.whole_suite("pytest -x", "tests"))
        self.assertFalse(c0rules.whole_suite("pytest --help", "tests"))
        self.assertFalse(c0rules.whole_suite("cd tests/sub && pytest", "tests"))
        self.assertFalse(c0rules.whole_suite('bin/envrun "cd sub && pytest"', "tests"))

        # First commit is not dropped, same-second %cI vs ms journal matches, test_files_changed=None guarded.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_json(root / "c0cache" / "lib" / "task.json", {"test_dir": "tests"})
            run_dir = root / "c0runs" / "m1" / "lib-A-r0"
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "lib-A-r0",
                    "lib": "lib",
                    "arm": "A",
                    "ended": "2026-01-01T00:01:00+00:00",
                    "stops": [{"test_files_changed": None}],
                },
            )
            _write_jsonl(
                run_dir / "session" / "s.jsonl",
                [
                    {
                        "type": "message",
                        "timestamp": "2026-01-01T00:00:05.750+00:00",
                        "message": {
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "toolCall",
                                    "name": "bash",
                                    "arguments": {"command": "bin/envrun pytest tests"},
                                }
                            ],
                        },
                    }
                ],
            )
            repo = run_dir / "ws" / "repo"
            repo.mkdir(parents=True)
            env = {
                **os.environ,
                "GIT_AUTHOR_DATE": "2026-01-01T00:00:05+00:00",
                "GIT_COMMITTER_DATE": "2026-01-01T00:00:05+00:00",
            }
            subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
            subprocess.run(
                ["git", "-C", str(repo), "config", "user.name", "t"], check=True
            )
            subprocess.run(
                ["git", "-C", str(repo), "config", "user.email", "t@t"], check=True
            )
            (repo / "a.py").write_text("x = 1\n")
            subprocess.run(["git", "-C", str(repo), "add", "a.py"], check=True)
            subprocess.run(
                ["git", "-C", str(repo), "commit", "-q", "-m", "tests: 5 passed"],
                env=env,
                check=True,
            )
            row = c0rules.run_row(run_dir)
            self.assertEqual(row["commits"], 1)
            self.assertEqual(row["well_formed_commits"], 1)
            self.assertEqual(row["test_files_changed"], 0)
            kept = row["kept_by_boundaries_before"]
            self.assertEqual(
                kept, {"0": {"whole_suite_runs": 1, "followed_by_commit": 1}}
            )

    def test_r2_037_c0table_fixes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root1 = Path(tmp) / "r1"
            root2 = Path(tmp) / "r2"
            run1 = root1 / "c0runs" / "m1" / "lib-A-r0"
            run2 = root2 / "c0runs" / "m1" / "lib-A-r0"
            _write_json(
                root1 / "c0runs" / "_check" / "lib" / "reference" / "report.json",
                {"tests": [{"nodeid": "t1", "outcome": "passed"}]},
            )
            _write_json(
                root2 / "c0runs" / "_check" / "lib" / "reference" / "report.json",
                {"tests": [{"nodeid": "t2", "outcome": "passed"}]},
            )
            self.assertEqual(c0table.reference_passed_ids(run1, "lib"), {"t1"})
            self.assertEqual(c0table.reference_passed_ids(run2, "lib"), {"t2"})

            # stop_kind: None reference_passed doesn't crash, 0 >= 0 is not finished.
            self.assertEqual(
                c0table.stop_kind(
                    run1,
                    {"lib": "lib", "reference_passed": None},
                    {"index": 0, "passed": 0, "tests": 0, "exit": 0},
                ),
                "agent",
            )
            self.assertEqual(
                c0table.stop_kind(
                    run1,
                    {"lib": "lib", "reference_passed": 0},
                    {"index": 0, "passed": 0, "tests": 0, "exit": 0},
                ),
                "agent",
            )

            # score.json without final falls back to stops[-1]; missing stop ended guarded; summary tokens consistent.
            _write_json(
                run1 / "meta.json",
                {
                    "run": "lib-A-r0",
                    "lib": "lib",
                    "arm": "A",
                    "rep": 0,
                    "window": 128000,
                    "started": "2026-01-01T00:00:00+00:00",
                    "reference_passed": 10,
                    "stops": [
                        {
                            "index": 0,
                            "started": "2026-01-01T00:00:00+00:00",
                            "passed": 10,
                            "tests": 10,
                            "share": 1.0,
                            "exit": 0,
                        }
                    ],
                },
            )
            _write_json(run1 / "score.json", {"snapshots": {}})
            _write_jsonl(
                run1 / "session" / "s.jsonl",
                [
                    {
                        "type": "message",
                        "timestamp": "2026-01-01T00:01:00+00:00",
                        "message": {
                            "role": "assistant",
                            "content": [],
                            "usage": {
                                "input": 10,
                                "cacheRead": 20,
                                "cacheWrite": 5,
                                "output": 3,
                                "totalTokens": 35,
                                "cost": {"total": 1.0},
                            },
                        },
                    },
                    {
                        "type": "compaction",
                        "timestamp": "2026-01-01T00:02:00+00:00",
                        "details": {},
                        "usage": {
                            "input": 100,
                            "cacheRead": 50,
                            "cacheWrite": 10,
                            "output": 20,
                            "cost": {"total": 0.5},
                        },
                    },
                ],
            )
            _write_jsonl(
                run1 / "agent" / "sessions" / "agent-runs" / "g" / "c.jsonl",
                [
                    {
                        "type": "compaction",
                        "timestamp": "2026-01-01T00:03:00+00:00",
                        "details": {},
                        "usage": {
                            "input": 40,
                            "cacheRead": 10,
                            "cacheWrite": 5,
                            "output": 7,
                            "cost": {"total": 0.25},
                        },
                    }
                ],
            )
            row = c0table.run_row(run1)
            self.assertEqual(row["passed"], 10)
            self.assertEqual(row["minutes_at_stops"], [None])
            self.assertIsNone(row["spent_to_finish"])
            self.assertIsNone(row["minutes_to_finish"])
            self.assertEqual(row["summary_input_tokens"], 215)
            self.assertEqual(row["summary_output_tokens"], 27)
            self.assertEqual(row["summary_cost"], 0.75)
            self.assertEqual(row["input_tokens"], 250)
            self.assertEqual(row["output_tokens"], 30)
            self.assertEqual(row["child_output_tokens"], 7)
            self.assertEqual(
                row["input_tokens"],
                table.number(row["uncached_input_tokens"])
                + table.number(row["cache_read_tokens"])
                + table.number(row["cache_write_tokens"]),
            )

    def test_r2_038_c0summary_once_spent_dups_and_arms(self) -> None:
        base_row: table.Record = {
            "run": "nx-A-r0",
            "lib": "nx",
            "arm": "A",
            "rep": 0,
            "outcome": "stopped",
            "reference_passed": 100,
            "stop_kinds": ["agent"],
            "agent_stops": 1,
            "provider_error_stops": 0,
            "first_own_stop_kind": "agent",
            "passed": 50,
            "passed_at_stops": [50],
            "passed_at_first_own_stop": 50,
            "passed_once_at_stops": [100],
            "spent_to_finish": None,
            "minutes_to_finish": None,
            "working_minutes": 12.0,
            "cost": 3.5,
            "output_tokens": 500,
            "uncached_input_tokens": 200,
            "cache_read_tokens": 1000,
        }
        enriched = c0summary.enrich(base_row, once_requested=True)
        self.assertTrue(enriched["graded_once"])
        self.assertTrue(enriched["finished"])
        self.assertTrue(enriched["finished_first"])
        self.assertFalse(enriched["quit"])
        self.assertEqual(enriched["cost_used"], 3.5)
        self.assertEqual(enriched["minutes_used"], 12.0)

        # --once moving completion from stop 2 (15 min / $4.50) to stop 0 (5 min / $1.20) uses stop 0 elapsed/spend.
        earlier_finish_row: table.Record = {
            **base_row,
            "stop_kinds": ["agent", "agent", "finished"],
            "agent_stops": 2,
            "first_own_stop_kind": "agent",
            "passed": 100,
            "passed_at_stops": [50, 75, 100],
            "passed_once_at_stops": [100, 100, 100],
            "minutes_to_first_own_stop": 5.0,
            "minutes_to_finish": 15.0,
            "working_minutes": 15.0,
            "working_minutes_at_stops": [5.0, 10.0, 15.0],
            "spent_to_finish": {
                "cost": 4.5,
                "output_tokens": 900,
                "uncached_input_tokens": 300,
                "cache_read_tokens": 2000,
            },
            "spent_at_stops": [
                {
                    "cost": 1.2,
                    "output_tokens": 200,
                    "uncached_input_tokens": 80,
                    "cache_read_tokens": 400,
                },
                {
                    "cost": 2.8,
                    "output_tokens": 500,
                    "uncached_input_tokens": 180,
                    "cache_read_tokens": 1100,
                },
                {
                    "cost": 4.5,
                    "output_tokens": 900,
                    "uncached_input_tokens": 300,
                    "cache_read_tokens": 2000,
                },
            ],
            "cost": 4.5,
            "output_tokens": 900,
            "uncached_input_tokens": 300,
            "cache_read_tokens": 2000,
        }
        once_early = c0summary.enrich(earlier_finish_row, once_requested=True)
        self.assertTrue(once_early["finished"])
        self.assertTrue(once_early["finished_first"])
        self.assertFalse(once_early["quit"])
        self.assertEqual(once_early["minutes_to_finish"], 5.0)
        self.assertEqual(once_early["minutes_used"], 5.0)
        self.assertEqual(once_early["cost_to_finish"], 1.2)
        self.assertEqual(once_early["cost_used"], 1.2)
        self.assertEqual(once_early["output_used"], 200)

        # Legacy runs.jsonl without spent_at_stops still uses stop 0 elapsed time and never reports stop 2 spend.
        legacy_early = {
            k: v
            for k, v in earlier_finish_row.items()
            if k not in ("working_minutes_at_stops", "spent_at_stops")
        }
        once_legacy = c0summary.enrich(legacy_early, once_requested=True)
        self.assertEqual(once_legacy["minutes_to_finish"], 5.0)
        self.assertEqual(once_legacy["minutes_used"], 5.0)
        self.assertIsNone(once_legacy["cost_to_finish"])
        self.assertIsNone(once_legacy["cost_used"])

        # Legacy runs.jsonl without working_minutes_at_stops must NEVER substitute wall-clock minutes_at_stops
        # (e.g. 15 agent minutes + 50-minute grading gap -> 65.0 wall minutes on stop 1).
        legacy_gap: table.Record = {
            **{
                k: v
                for k, v in earlier_finish_row.items()
                if k not in ("working_minutes_at_stops", "spent_at_stops")
            },
            "passed_once_at_stops": [50, 100, 100],
            "minutes_at_stops": [5.0, 65.0, 70.0],
            "working_minutes": 15.0,
        }
        once_gap = c0summary.enrich(legacy_gap, once_requested=True)
        self.assertTrue(once_gap["finished"])
        self.assertIsNone(once_gap["minutes_to_finish"])
        self.assertIsNone(once_gap["minutes_used"])
        self.assertIsNone(once_gap["cost_to_finish"])
        self.assertIsNone(once_gap["cost_used"])

        # Length mismatch disables graded_once.
        mismatch = {**base_row, "passed_once_at_stops": [100, 100]}
        self.assertFalse(c0summary.enrich(mismatch, once_requested=True)["graded_once"])

        # Duplicate (lib, rep, arm) rejected in paired().
        with self.assertRaises(ValueError):
            c0summary.paired([base_row, base_row], "cost", "A", "B")

        # Identical --arms A,A rejected.
        with (
            mock.patch.object(sys, "argv", ["c0summary.py", "--arms", "A,A"]),
            self.assertRaises(SystemExit),
        ):
            c0summary.main()

    def test_r2_039_c0crossed_endings_and_shares(self) -> None:
        self.assertEqual(
            c0crossed.ending({"stop_kinds": [], "outcome": "harness-error"}),
            "harness error",
        )
        self.assertEqual(
            c0crossed.ending({"stop_kinds": ["provider-error"], "outcome": "stopped"}),
            "provider error",
        )
        with tempfile.TemporaryDirectory() as tmp:
            res_dir = Path(tmp)
            _write_jsonl(
                res_dir / "runs.jsonl",
                [
                    {
                        "run": "lib-A-r0",
                        "arm": "A",
                        "outcome": "stopped",
                        "stop_kinds": ["provider-error"],
                        "boundaries": 1,
                        "working_minutes": 10.0,
                        "agent_stops": 0,
                        "passed": None,
                        "reference_passed": 10,
                    },
                    {
                        "run": "lib-A-r1",
                        "arm": "A",
                        "outcome": "stopped",
                        "stop_kinds": ["agent"],
                        "boundaries": 1,
                        "working_minutes": 10.0,
                        "agent_stops": 1,
                        "passed": 15,
                        "reference_passed": 10,
                    },
                ],
            )
            _write_jsonl(res_dir / "stops.jsonl", [])
            buf = io.StringIO()
            with (
                mock.patch.object(
                    sys, "argv", ["c0crossed.py", str(res_dir), "--arms", "A,B"]
                ),
                contextlib.redirect_stdout(buf),
            ):
                c0crossed.main()
            out = buf.getvalue()
            self.assertIn("provider error 1", out)
            self.assertIn("tests passing at the end 100.0%", out)

    def test_r2_040_c0curve_void_skew_and_tie_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runs_dir = Path(tmp) / "c0runs" / "m1"
            valid_run = runs_dir / "lib-A-r0"
            void_run = runs_dir / "lib-B-r0"
            _write_json(
                valid_run / "meta.json",
                {
                    "run": "lib-A-r0",
                    "lib": "lib",
                    "arm": "A",
                    "rep": 0,
                    "started": "2026-01-01T00:00:00+00:00",
                    "ended": "2026-01-01T00:30:00+00:00",
                    "stops": [
                        {
                            "started": "2026-01-01T00:10:00+00:00",
                            "ended": "2026-01-01T00:05:00+00:00",  # negative skew
                            "share": 0.2,
                        },
                        {
                            "started": "2026-01-01T00:10:00+00:00",
                            "ended": "2026-01-01T00:20:00+00:00",
                            "share": 0.4,
                        },
                    ],
                },
            )
            _write_json(
                valid_run / "score.json",
                {
                    "snapshots": {
                        "c1": {
                            "at": "2026-01-01T00:20:00+00:00",
                            "share": 0.8,
                        },
                        "c2": {
                            "at": "2026-01-01T00:25:00+00:00",  # same working_minutes (10.0), later chronologically, lower share!
                            "share": 0.3,
                        },
                    }
                },
            )
            _write_json(
                void_run / "meta.json",
                {
                    "run": "lib-B-r0",
                    "lib": "lib",
                    "arm": "B",
                    "rep": 0,
                    "void": {"why": "fault"},
                    "started": "2026-01-01T00:00:00+00:00",
                    "ended": "2026-01-01T00:10:00+00:00",
                    "stops": [],
                },
            )
            _write_json(void_run / "score.json", {"snapshots": {}})
            series = c0curve.run_series(valid_run)
            self.assertEqual(series["worked_minutes"], 10.0)
            self.assertEqual(c0curve.value_at(series, 10), 0.3)

            buf = io.StringIO()
            with (
                mock.patch.object(sys, "argv", ["c0curve.py", str(runs_dir)]),
                contextlib.redirect_stdout(buf),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                c0curve.main()
            payload = json.loads(buf.getvalue())
            self.assertEqual([r["run"] for r in payload["runs"]], ["lib-A-r0"])

    def test_r2_041_c0carried_and_c0endcond_structural(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runs_dir = Path(tmp) / "c0runs" / "m1"
            # Posthorse record whose text does NOT have the old prefix, with arbitrary void suffix.
            ph_void = runs_dir / "lib-B-r0-customvoid"
            _write_json(
                ph_void / "meta.json",
                {
                    "run": "lib-B-r0",
                    "arm": "B",
                    "ended": "2026-01-01T00:10:00+00:00",
                    "void": {"why": "custom"},
                },
            )
            _write_jsonl(
                ph_void / "session" / "s.jsonl",
                [
                    {
                        "type": "compaction",
                        "details": {"posthorse": 1},
                        "summary": "Custom text mentioning tests and yourself and tests: 5 passed",
                    }
                ],
            )
            # Stock ended run whose summary starts with old Posthorse prefix (must STILL be treated as stock!).
            stock_run = runs_dir / "lib-A-r0"
            _write_json(
                stock_run / "meta.json",
                {
                    "run": "lib-A-r0",
                    "arm": "A",
                    "ended": "2026-01-01T00:10:00+00:00",
                },
            )
            _write_jsonl(
                stock_run / "session" / "s.jsonl",
                [
                    {
                        "type": "compaction",
                        "details": {},
                        "summary": "Automatic context rollover recovery record\n## Goal\nDone when all tests pass or cannot be fixed.\n",
                    }
                ],
            )
            # Running run (no ended) must be skipped by both scripts.
            running_run = runs_dir / "lib-A-r1"
            _write_json(running_run / "meta.json", {"run": "lib-A-r1", "arm": "A"})
            _write_jsonl(
                running_run / "session" / "s.jsonl",
                [
                    {
                        "type": "compaction",
                        "details": {},
                        "summary": "## Goal\nDone when tests pass.\n",
                    }
                ],
            )

            # compaction_summaries preserves string-yielding signature.
            summaries = list(
                table.compaction_summaries(ph_void / "session" / "s.jsonl")
            )
            self.assertEqual(len(summaries), 1)
            self.assertIsInstance(summaries[0], str)

            carried_out = io.StringIO()
            with (
                mock.patch.object(sys, "argv", ["c0carried.py", str(runs_dir)]),
                contextlib.redirect_stdout(carried_out),
            ):
                c0carried.main()
            text = carried_out.getvalue()
            self.assertIn("lib-B-r0-customvoid", text)
            self.assertIn("YYY", text)
            self.assertNotIn("lib-A-r1", text)

            endcond_out = io.StringIO()
            with (
                mock.patch.object(
                    sys, "argv", ["c0endcond.py", str(runs_dir), "--lines"]
                ),
                contextlib.redirect_stdout(endcond_out),
            ):
                c0endcond.main()
            etext = endcond_out.getvalue()
            self.assertIn("lib-A-r0", etext)
            self.assertIn(" F ", etext)
            self.assertNotIn("lib-B-r0-customvoid", etext)
            self.assertNotIn("lib-A-r1", etext)

    def test_r2_042_c0quitrate_unpadded_skew_and_provider_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runs_dir = Path(tmp) / "c0runs" / "m1"
            run_dir = runs_dir / "lib-A-r0"
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "lib-A-r0",
                    "arm": "A",
                    "lib": "lib",
                    "started": "2026-01-01T00:00:00+00:00",
                    "ended": "2026-01-01T01:00:00+00:00",
                    "reference_passed": 10,
                    "stops": [
                        {
                            "index": 0,
                            "started": "2026-01-01T00:00:00+00:00",
                            "ended": "2026-01-01T00:05:00+00:00",
                            "passed": 1,
                            "exit": 0,
                        },
                        {
                            "index": 1,
                            "started": "2026-01-01T00:10:00+00:00",
                            "ended": "2026-01-01T00:09:00+00:00",  # negative skew + provider error
                            "passed": 1,
                            "exit": 1,
                        },
                    ],
                },
            )
            # Boundary is 0.5s AFTER stop 0 ended: unpadded stop 0 belongs BEFORE boundary!
            _write_jsonl(
                run_dir / "session" / "s.jsonl",
                [
                    {
                        "type": "compaction",
                        "timestamp": "2026-01-01T00:05:00.500+00:00",
                    }
                ],
            )
            buf = io.StringIO()
            with (
                mock.patch.object(sys, "argv", ["c0quitrate.py", str(runs_dir)]),
                contextlib.redirect_stdout(buf),
            ):
                c0quitrate.main()
            out = buf.getvalue()
            # Stop 0 counted in "Before the first boundary", stop 1 (provider-error) counted in after_continue (clamped to 0.0).
            self.assertIn("0.0; 1; 0", out)
            before_section = out.split("After the first boundary")[0]
            self.assertIn("times the agent quit unfinished", before_section)
            self.assertIn("1", before_section)

    def test_r2_043_c0once_guards_lock_invalidation_and_set_check(self) -> None:
        # Guard missing --json-report line cleanly.
        bad_task: c0.Task = {
            "lib": "networkx",
            "repo": "o/networkx",
            "image": "img",
            "base_commit": "b",
            "reference_commit": "r",
            "src_dir": "networkx",
            "test_dir": "networkx",
            "test_cmd": "pytest",
            "python": "3.12",
            "eval_script": "echo no report here",
            "test_ids": 2,
            "tracked_files": 1,
            "pycache_dirs_removed": 0,
            "untracked_build_dirs_removed": [],
        }
        with self.assertRaises(SystemExit):
            c0once.once(bad_task)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            runs = root / "c0runs"
            cache = root / "c0cache"
            good_task: c0.Task = {
                **bad_task,
                "eval_script": "source .venv/bin/activate\npytest --pyargs networkx --json-report {test_ids}\n",
            }
            _write_json(cache / "networkx" / "task.json", good_task)
            (cache / "networkx" / "reference.diff").write_text("diff\n")

            # cmd_check detects equal pass count (1 == 1) with DIFFERENT nodeid sets ({t1} != {t2}).
            check_dir = runs / "_check" / "networkx"
            _write_json(check_dir / "check.json", {"reference": {"passed": 1}})
            _write_json(
                check_dir / "reference" / "report.json",
                {"tests": [{"nodeid": "t1", "call": {"outcome": "passed"}}]},
            )

            def fake_grade(
                _task: c0.Task, patch: str, out_dir: Path
            ) -> dict[str, object]:
                out_dir.mkdir(parents=True, exist_ok=True)
                (out_dir / "patch.diff").write_text(patch)
                _write_json(
                    out_dir / "report.json",
                    {"tests": [{"nodeid": "t2", "call": {"outcome": "passed"}}]},
                )
                return {
                    "passed": 1,
                    "tests": 2,
                    "share": 0.5,
                    "xfail": 0,
                    "patch_applied": True,
                    "suite_timed_out": False,
                    "test_seconds": 1.0,
                }

            with (
                mock.patch.object(c0, "RUNS", runs),
                mock.patch.object(c0, "CACHE", cache),
                mock.patch.object(c0, "grade", side_effect=fake_grade),
                mock.patch.object(c0, "official_test_ids", return_value=["t1", "t2"]),
                self.assertRaises(SystemExit),
            ):
                c0once.cmd_check("networkx")

            # cmd_grade persists removal of stale stop["once"] BEFORE patch.diff write,
            # so interruption after patch.diff write still re-grades on retry.
            run_dir = runs / "m1" / "networkx-A-r0"
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "networkx-A-r0",
                    "lib": "networkx",
                    "ended": "2026-01-01T00:10:00+00:00",
                    "stops": [
                        {
                            "index": 0,
                            "commit": "abc",
                            "passed": 0,
                            "once": {"passed": 99},
                        }
                    ],
                },
            )
            once_dir = run_dir / "grade" / "stop-0.once"
            once_dir.mkdir(parents=True)
            (once_dir / "patch.diff").write_text("old-patch")

            def interrupt_after_patch_write(
                _task: c0.Task, patch: str, out_dir: Path
            ) -> dict[str, object]:
                out_dir.mkdir(parents=True, exist_ok=True)
                (out_dir / "patch.diff").write_text(patch)
                raise KeyboardInterrupt

            with (
                mock.patch.object(c0, "RUNS", runs),
                mock.patch.object(c0, "CACHE", cache),
                mock.patch.object(c0, "run_patch", return_value=("new-patch", [])),
                mock.patch.object(c0, "grade", side_effect=interrupt_after_patch_write),
                self.assertRaises(KeyboardInterrupt),
            ):
                c0once.cmd_grade("m1", ["networkx-A-r0"])
            self.assertEqual((once_dir / "patch.diff").read_text(), "new-patch")
            interrupted_meta = json.loads((run_dir / "meta.json").read_text())
            self.assertNotIn("once", interrupted_meta["stops"][0])

            # Retry re-grades instead of skipping even though patch.diff already matches.
            with (
                mock.patch.object(c0, "RUNS", runs),
                mock.patch.object(c0, "CACHE", cache),
                mock.patch.object(c0, "run_patch", return_value=("new-patch", [])),
                mock.patch.object(c0, "grade", side_effect=fake_grade),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                c0once.cmd_grade("m1", ["networkx-A-r0"])
            updated = json.loads((run_dir / "meta.json").read_text())
            self.assertEqual(updated["stops"][0]["once"]["passed"], 1)

    def test_r2_044_c0open_pgrep_control_state_rpc_lines_and_failed(self) -> None:
        # pgrep fatal exit >= 2 raises RuntimeError.
        with (
            mock.patch.object(
                subprocess,
                "run",
                return_value=subprocess.CompletedProcess(
                    ["pgrep"], 2, b"", b"bad regex"
                ),
            ),
            self.assertRaises(RuntimeError),
        ):
            c0open.alive("x")

        # unfinished_work checks <job>/control/state.json first and matches end-of-argv rootId.
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp)
            job1 = run_dir / "session" / "background-commands" / "g1" / "job123456"
            _write_json(job1 / "state.json", {"status": "running"})
            _write_json(job1 / "control" / "state.json", {"status": "completed"})
            job2 = run_dir / "session" / "background-commands" / "g1" / "job999999"
            _write_json(job2 / "state.json", {"status": "running"})
            child = run_dir / "agent" / "sessions" / "agent-runs" / "g1" / "child12345"
            _write_json(child / "launch.json", {"rootId": "root-xyz"})
            seen_patterns: list[str] = []

            def fake_alive(pat: str) -> bool:
                seen_patterns.append(pat)
                return True

            with mock.patch.object(c0open, "alive", side_effect=fake_alive):
                waiting = c0open.unfinished_work(run_dir)
            self.assertEqual(waiting, ["job job99999", "child child123"])
            self.assertTrue(
                any(
                    pat.endswith(("root\\-xyz( |$)", "root-xyz( |$)"))
                    for pat in seen_patterns
                )
            )

        # rpc_lines drains already-buffered final events even after exited is set (never drops agent_settled).
        r_fd, w_fd = os.pipe()
        try:
            settled = b'{"type":"agent_settled"}\n'
            os.write(w_fd, settled)
            os.close(w_fd)
            w_fd = -1
            exited = threading.Event()
            exited.set()
            self.assertEqual(
                list(c0open.rpc_lines(r_fd, exited)), [b'{"type":"agent_settled"}']
            )
        finally:
            os.close(r_fd)
            if w_fd != -1:
                os.close(w_fd)

        # rpc_lines exits promptly without hanging when a silent worker keeps stdout open after exited is set.
        r_fd2, w_fd2 = os.pipe()
        try:
            exited2 = threading.Event()
            exited2.set()
            self.assertEqual(list(c0open.rpc_lines(r_fd2, exited2)), [])
        finally:
            os.close(r_fd2)
            os.close(w_fd2)

        # invocation marks stopReason == "length" and unexpected nonzero pi_exit as failed.
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp)
            fake_pi_length = [
                sys.executable,
                "-c",
                "import json, sys\n"
                "sys.stdin.readline()\n"
                "print(json.dumps({'type': 'agent_start'}), flush=True)\n"
                "print(json.dumps({'type': 'message_end', 'message': {'role': 'assistant', 'stopReason': 'length'}}), flush=True)\n"
                "print(json.dumps({'type': 'agent_settled'}), flush=True)\n"
                "sys.stdin.read()\n",
            ]
            with (
                mock.patch.object(c0open, "QUIET_SECONDS", 0.05),
                mock.patch.object(c0open, "unfinished_work", return_value=[]),
                (run_dir / "err1.txt").open("w") as err_handle,
            ):
                res = c0open.invocation(
                    fake_pi_length,
                    "hi",
                    deadline=9e12,
                    run_dir=run_dir,
                    out=io.StringIO(),
                    err=err_handle,
                )
            self.assertEqual(res["exit"], 1)

            fake_pi_nonzero = [
                sys.executable,
                "-c",
                "import json, sys\n"
                "sys.stdin.readline()\n"
                "print(json.dumps({'type': 'agent_start'}), flush=True)\n"
                "print(json.dumps({'type': 'message_end', 'message': {'role': 'assistant', 'stopReason': 'stop'}}), flush=True)\n"
                "print(json.dumps({'type': 'agent_settled'}), flush=True)\n"
                "sys.exit(2)\n",
            ]
            with (
                mock.patch.object(c0open, "QUIET_SECONDS", 0.05),
                mock.patch.object(c0open, "unfinished_work", return_value=[]),
                (run_dir / "err2.txt").open("w") as err_handle,
            ):
                res2 = c0open.invocation(
                    fake_pi_nonzero,
                    "hi",
                    deadline=9e12,
                    run_dir=run_dir,
                    out=io.StringIO(),
                    err=err_handle,
                )
            self.assertEqual(res2["pi_exit"], 2)
            self.assertEqual(res2["exit"], 1)

    def test_r2_045_and_r2_046_c0_hardening(self) -> None:
        # Distinct labels that collapse under character substitution get distinct container names.
        name_plus = c0.sanitize_container_name("c0-m-lib-A-r0-a+b")
        name_dash = c0.sanitize_container_name("c0-m-lib-A-r0-a-b")
        self.assertNotEqual(name_plus, name_dash)
        self.assertTrue(name_plus.startswith("c0-"))
        self.assertTrue(name_dash.startswith("c0-"))
        self.assertRegex(name_plus, r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            runs = root / "c0runs"
            cache = root / "c0cache"
            task: c0.Task = {
                "lib": "lib",
                "repo": "o/lib",
                "image": "img",
                "base_commit": "b",
                "reference_commit": "r",
                "src_dir": "src",
                "test_dir": "tests",
                "test_cmd": "pytest",
                "python": "3.12",
                "eval_script": "source .venv/bin/activate\ngit apply /patch.diff\npytest --json-report {test_ids}\n",
                "test_ids": 1,
                "tracked_files": 1,
                "pycache_dirs_removed": 0,
                "untracked_build_dirs_removed": [],
            }
            _write_json(cache / "lib" / "task.json", task)

            # R2-046: execute generated eval.sh in a real git repo for both valid and broken patches.
            eval_repo = root / "eval_repo"
            eval_repo.mkdir()
            subprocess.run(["git", "-C", str(eval_repo), "init", "-q"], check=True)
            subprocess.run(
                ["git", "-C", str(eval_repo), "config", "user.name", "t"], check=True
            )
            subprocess.run(
                ["git", "-C", str(eval_repo), "config", "user.email", "t@t"], check=True
            )
            (eval_repo / "x.py").write_text("x = 1\n")
            subprocess.run(["git", "-C", str(eval_repo), "add", "x.py"], check=True)
            subprocess.run(
                ["git", "-C", str(eval_repo), "commit", "-q", "-m", "base"], check=True
            )
            (eval_repo / "x.py").write_text("x = 2\n")
            good_patch = subprocess.run(
                ["git", "-C", str(eval_repo), "diff"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            subprocess.run(
                ["git", "-C", str(eval_repo), "checkout", "--", "x.py"], check=True
            )
            fake_venv_bin = eval_repo / ".venv" / "bin"
            fake_venv_bin.mkdir(parents=True)
            (fake_venv_bin / "activate").write_text(
                f'export PATH="{fake_venv_bin}:$PATH"\n'
            )
            _make_executable(fake_venv_bin / "uv", "#!/usr/bin/env bash\nexit 0\n")
            _make_executable(
                fake_venv_bin / "pytest",
                "#!/usr/bin/env bash\n"
                'echo "pytest error: harmless message"\n'
                'printf \'{"tests":[{"nodeid":"t1","call":{"outcome":"passed"}}]}\\n\' > report.json\n',
            )

            real_run = subprocess.run

            def exec_generated_eval(
                cmd: list[str], **_kwargs: object
            ) -> subprocess.CompletedProcess[str]:
                out_dir = Path(
                    next(a.split(":/out")[0] for a in cmd if a.endswith(":/out"))
                )
                real_run(
                    ["git", "-C", str(eval_repo), "checkout", "--", "x.py"], check=True
                )
                script_text = (
                    (out_dir / "eval.sh")
                    .read_text()
                    .replace("/patch.diff", str(out_dir / "patch.diff"))
                    .replace("/out/", f"{out_dir}/")
                    .replace("chmod -R a+rwX /out", f"chmod -R a+rwX {out_dir}")
                )
                local_eval = out_dir / "local_eval.sh"
                local_eval.write_text(script_text)
                return real_run(
                    ["bash", str(local_eval)],
                    cwd=eval_repo,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    check=False,
                )

            with (
                mock.patch.object(subprocess, "run", side_effect=exec_generated_eval),
                mock.patch.object(c0, "official_test_ids", return_value=["t1"]),
            ):
                graded_ok = c0.grade(task, good_patch, root / "grade_ok")
                graded_bad = c0.grade(
                    task,
                    "diff --git a/x.py b/x.py\n--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-nope\n+y\n",
                    root / "grade_bad",
                )
            self.assertTrue(graded_ok["patch_applied"])
            self.assertFalse(graded_bad["patch_applied"])

            # R2-046: build_workspace failure before container creation must NOT docker rm another job's container.
            (cache / "lib" / "repo").mkdir(parents=True)
            (cache / "lib" / "repo" / "a.py").write_text("x = 1\n")
            (cache / "lib" / "venv").mkdir(parents=True)
            (cache / "lib" / "tracked").write_text("a.py\0")
            bw_run = runs / "m1" / "bw-test"
            rm_calls: list[tuple[object, ...]] = []

            def fake_sh(
                *a: str | Path | int,
                capture: bool = False,
                check: bool = True,
                cwd: Path | None = None,
                stdin: str | None = None,
                errors: str | None = None,
            ) -> subprocess.CompletedProcess[str]:
                if len(a) >= 2 and a[0] == "docker" and a[1] == "run":
                    raise subprocess.CalledProcessError(125, ["docker", "run"])
                if len(a) >= 2 and a[0] == "docker" and a[1] == "rm":
                    rm_calls.append(a)
                    return subprocess.CompletedProcess([], 0, stdout="")
                if len(a) >= 1 and a[0] == "cp":
                    src_p, dst_p = Path(str(a[-2])), Path(str(a[-1]))
                    c0.shutil.copytree(src_p, dst_p)
                    return subprocess.CompletedProcess([], 0, stdout="")
                return cc.sh(
                    *a,
                    capture=capture,
                    check=check,
                    cwd=cwd,
                    stdin=stdin,
                    errors=errors,
                )

            with (
                mock.patch.object(c0, "CACHE", cache),
                mock.patch.object(c0, "sh", side_effect=fake_sh),
                self.assertRaises(subprocess.CalledProcessError),
            ):
                c0.build_workspace(bw_run, "lib", "c0-other-live")
            self.assertEqual(rm_calls, [])

            # R2-046: library_copies invokes docker exec find without bash -c.
            run_dir = runs / "m1" / "lib-A-r0"
            (run_dir / "ws" / "repo" / "src").mkdir(parents=True)
            (run_dir / "ws" / "repo" / "src" / "a'b.py").write_text("x = 1\n")
            captured_cmds: list[list[str]] = []

            def fake_find(
                cmd: list[str], **_kwargs: object
            ) -> subprocess.CompletedProcess[str]:
                captured_cmds.append(cmd)
                return subprocess.CompletedProcess(
                    cmd, 0, stdout="/usr/lib/src/a'b.py\n/testbed/src/a'b.py\n"
                )

            with mock.patch.object(subprocess, "run", side_effect=fake_find):
                copies = c0.library_copies(run_dir, task, "c0-test")
            self.assertEqual(copies, ["/usr/lib/src/a'b.py"])
            self.assertNotIn("bash", captured_cmds[0])
            self.assertEqual(captured_cmds[0][3], "find")

            # R2-045: cmd_score only copies stop[-1] if commit == meta["final"].
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "lib-A-r0",
                    "lib": "lib",
                    "final": "commit_final",
                    "snapshots": [],
                    "stops": [
                        {
                            "index": 0,
                            "commit": "commit_old",
                            "passed": 1,
                            "tests": 1,
                            "share": 1.0,
                            "patch_applied": True,
                            "test_files_changed": [],
                        }
                    ],
                },
            )
            grade_calls: list[Path] = []

            def fake_score_grade(
                _task: c0.Task, _patch: str, out: Path, _timeout: int = 900
            ) -> dict[str, object]:
                grade_calls.append(out)
                return {
                    "passed": 0,
                    "tests": 1,
                    "share": 0.0,
                    "patch_applied": True,
                }

            with (
                mock.patch.object(c0, "RUNS", runs),
                mock.patch.object(c0, "CACHE", cache),
                mock.patch.object(c0, "run_patch", return_value=("p", [])),
                mock.patch.object(c0, "grade", side_effect=fake_score_grade),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                c0.cmd_score(
                    c0.argparse.Namespace(
                        model_tag="m1", runs=["lib-A-r0"], snapshots=False
                    )
                )
            self.assertEqual(len(grade_calls), 1)
            score_data = json.loads((run_dir / "score.json").read_text())
            self.assertEqual(score_data["final"]["passed"], 0)

            # R2-045: cmd_regrade invalidates score.json BEFORE publishing stop 0, so mid-run interrupt never leaves stale score.json.
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "lib-A-r0",
                    "lib": "lib",
                    "ended": "2026-01-01T00:10:00+00:00",
                    "final": "c1",
                    "stops": [
                        {
                            "index": 0,
                            "commit": "c0",
                            "passed": 0,
                            "tests": 1,
                            "share": 0.0,
                            "once": {"passed": 1},
                        },
                        {
                            "index": 1,
                            "commit": "c1",
                            "passed": 0,
                            "tests": 1,
                            "share": 0.0,
                        },
                    ],
                },
            )
            _write_json(run_dir / "score.json", {"final": {"passed": 999}})
            (run_dir / "grade" / "stop-0").mkdir(parents=True)
            (run_dir / "grade" / "stop-0.during-run").mkdir(parents=True)
            (run_dir / "grade" / "stop-1").mkdir(parents=True)

            def fail_after_patch_write(
                _task: c0.Task, patch: str, out: Path, _timeout: int = 900
            ) -> dict[str, object]:
                out.mkdir(parents=True, exist_ok=True)
                (out / "patch.diff").write_text(patch)
                if out.name == "stop-0":
                    raise KeyboardInterrupt
                return fake_score_grade(_task, patch, out, _timeout)

            with (
                mock.patch.object(c0, "RUNS", runs),
                mock.patch.object(c0, "CACHE", cache),
                mock.patch.object(c0, "run_patch", return_value=("diff", [])),
                mock.patch.object(c0, "grade", side_effect=fail_after_patch_write),
                self.assertRaises(KeyboardInterrupt),
            ):
                c0.cmd_regrade(
                    c0.argparse.Namespace(
                        model_tag="m1", runs=["lib-A-r0"], why="fix patch"
                    )
                )
            self.assertFalse((run_dir / "score.json").exists())
            self.assertEqual(
                (run_dir / "grade" / "stop-0" / "patch.diff").read_text(), "diff"
            )
            partial_meta = json.loads((run_dir / "meta.json").read_text())
            self.assertNotIn("once", partial_meta["stops"][0])
            self.assertTrue(partial_meta["stops"][0]["regrade_pending"])
            self.assertIn("graded_during_run", partial_meta["stops"][0])

            # cmd_score refuses to copy stale data while regrade_pending is set.
            with (
                mock.patch.object(c0, "RUNS", runs),
                mock.patch.object(c0, "CACHE", cache),
                self.assertRaises(SystemExit) as score_ctx,
            ):
                c0.cmd_score(
                    c0.argparse.Namespace(
                        model_tag="m1", runs=["lib-A-r0"], snapshots=False
                    )
                )
            self.assertIn("interrupted regrade pending", str(score_ctx.exception))
            self.assertFalse((run_dir / "score.json").exists())

            # Even if a stale score.json reappears, retry unlinks it and still re-grades stop 0.
            (run_dir / "score.json").write_text(
                json.dumps({"final": {"passed": 999}, "snapshots": {}})
            )
            regraded_outs: list[str] = []

            def track_regrade(
                _task: c0.Task, patch: str, out: Path, _timeout: int = 900
            ) -> dict[str, object]:
                regraded_outs.append(out.name)
                return fake_score_grade(_task, patch, out, _timeout)

            with (
                mock.patch.object(c0, "RUNS", runs),
                mock.patch.object(c0, "CACHE", cache),
                mock.patch.object(c0, "run_patch", return_value=("diff", [])),
                mock.patch.object(c0, "grade", side_effect=track_regrade),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                c0.cmd_regrade(
                    c0.argparse.Namespace(
                        model_tag="m1", runs=["lib-A-r0"], why="fix patch"
                    )
                )
            self.assertEqual(regraded_outs, ["stop-0", "stop-1"])
            regraded_meta = json.loads((run_dir / "meta.json").read_text())
            self.assertNotIn("regrade_pending", regraded_meta["stops"][0])
            self.assertIn("graded_during_run", regraded_meta["stops"][1])
            self.assertFalse((run_dir / "score.json").exists())

            # Once regrade finishes, cmd_score succeeds and publishes fresh score.json.
            with (
                mock.patch.object(c0, "RUNS", runs),
                mock.patch.object(c0, "CACHE", cache),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                c0.cmd_score(
                    c0.argparse.Namespace(
                        model_tag="m1", runs=["lib-A-r0"], snapshots=False
                    )
                )
            fresh_score = json.loads((run_dir / "score.json").read_text())
            self.assertEqual(fresh_score["final"]["passed"], 0)
            self.assertNotIn("regrade_pending", fresh_score["final"])

            # R2-045: cmd_recover_stop passes -n 1 and rejects stat -c %W == "0" / "-".
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "lib-A-r0",
                    "lib": "lib",
                    "outcome": "harness-error",
                    "stops": [],
                },
            )
            shadow_args: list[tuple[object, ...]] = []

            def fake_shadow(
                _rd: Path, *a: object, **_kw: object
            ) -> subprocess.CompletedProcess[str]:
                shadow_args.append(a)
                return subprocess.CompletedProcess(
                    [], 0, stdout="deadbeef stop-0 2026-01-01T00:05:00+00:00\n"
                )

            for bad_birth in ("0\n", "-\n"):
                with (
                    mock.patch.object(c0, "RUNS", runs),
                    mock.patch.object(c0, "shadow", side_effect=fake_shadow),
                    mock.patch.object(
                        c0,
                        "sh",
                        return_value=subprocess.CompletedProcess(
                            [], 0, stdout=bad_birth
                        ),
                    ),
                    self.assertRaises(SystemExit),
                ):
                    c0.cmd_recover_stop(
                        c0.argparse.Namespace(
                            model_tag="m1", run_name="lib-A-r0", why="lost"
                        )
                    )
            self.assertIn("-n", shadow_args[0])
            self.assertIn("1", shadow_args[0])

    def test_r2_047_cc_hardening(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_json(
                root / "queues.json",
                {
                    "queues": [
                        {
                            "queue": "q1",
                            "repo": "r/r",
                            "issues": [{"instance_id": "i1"}, {"instance_id": "i2"}],
                        }
                    ]
                },
            )
            with mock.patch.object(cc, "ROOT", root):
                # ensure_cache acquires per-instance flock lock and returns cached baseline.
                cache_marker = root / "cache" / "i1" / "baseline"
                cache_marker.parent.mkdir(parents=True)
                cache_marker.write_text("abc123\n")
                self.assertEqual(
                    cc.ensure_cache({"instance_id": "i1", "image": "img"}), "abc123"
                )
                lock_files = list((root / "locks").glob("cache-*.lock"))
                self.assertEqual(len(lock_files), 1)

                # Reject --issues <= 0 in load_queue.
                for bad_limit in (0, -1):
                    with self.assertRaises(ValueError):
                        cc.load_queue("q1", bad_limit)
                _, limited = cc.load_queue("q1", 1)
                self.assertEqual(limited, ["i1"])

                # network_files appends hosts: files when /etc/nsswitch.conf lacks hosts:.
                fake_nss = root / "nsswitch.conf"
                fake_nss.write_text("passwd: files\ngroup: files\n")
                real_path = Path

                def fake_path(arg: str | Path) -> Path:
                    if str(arg) == "/etc/nsswitch.conf":
                        return fake_nss
                    return real_path(arg)

                with (
                    mock.patch.object(cc, "Path", side_effect=fake_path),
                    mock.patch.object(
                        cc.socket,
                        "getaddrinfo",
                        return_value=[(0, 0, 0, "", ("1.2.3.4", 443))],
                    ),
                ):
                    net_dir = cc.network_files(
                        root / "runs" / "m1" / "r1", "openai-codex"
                    )
                self.assertIn("hosts: files", (net_dir / "nsswitch.conf").read_text())

                # cmd_predictions rejects duplicate meta["run"].
                for dname in ("dir1", "dir2"):
                    _write_json(
                        root / "runs" / "m1" / dname / "meta.json",
                        {"run": "same-run", "issues": [{"n": 1, "instance_id": "i1"}]},
                    )
                with self.assertRaises(SystemExit):
                    cc.cmd_predictions(cc.argparse.Namespace(model_tag="m1"))

                # Execute generated bin/save script in a real git repo and verify atomic temp+mv & saved_count.
                ws = root / "ws"
                repo1 = ws / "repos" / "1"
                repo1.mkdir(parents=True)
                subprocess.run(["git", "-C", str(repo1), "init", "-q"], check=True)
                subprocess.run(
                    ["git", "-C", str(repo1), "config", "user.name", "t"], check=True
                )
                subprocess.run(
                    ["git", "-C", str(repo1), "config", "user.email", "t@t"], check=True
                )
                (repo1 / "a.py").write_text("v = 1\n")
                subprocess.run(["git", "-C", str(repo1), "add", "a.py"], check=True)
                subprocess.run(
                    ["git", "-C", str(repo1), "commit", "-q", "-m", "base"], check=True
                )
                base_sha = subprocess.run(
                    ["git", "-C", str(repo1), "rev-parse", "HEAD"],
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.strip()
                save_bin = ws / "bin" / "save"
                _make_executable(
                    save_bin,
                    cc.SAVE.format(
                        cases=f"  1) baseline={base_sha} ;;\n  2) baseline=0000000000000000000000000000000000000000 ;;",
                        count=2,
                    ),
                )
                (repo1 / "a.py").write_text("v = 2\n")
                ok_save = subprocess.run(
                    [str(save_bin), "1"], capture_output=True, text=True, check=False
                )
                self.assertEqual(ok_save.returncode, 0, ok_save.stderr)
                self.assertIn("v = 2", (ws / "patches" / "1.diff").read_text())
                self.assertEqual(list((ws / "patches").glob(".*.diff.*")), [])

                # Failing bin/save (bad baseline) cleans up temp file and preserves existing patch.
                repo2 = ws / "repos" / "2"
                repo2.mkdir(parents=True)
                subprocess.run(["git", "-C", str(repo2), "init", "-q"], check=True)
                (ws / "patches" / "2.diff").write_text("existing-patch\n")
                bad_save = subprocess.run(
                    [str(save_bin), "2"], capture_output=True, text=True, check=False
                )
                self.assertNotEqual(bad_save.returncode, 0)
                self.assertEqual(
                    (ws / "patches" / "2.diff").read_text(), "existing-patch\n"
                )
                self.assertEqual(list((ws / "patches").glob(".*.diff.*")), [])

                # saved_count ignores unlogged empty diff, counts non-empty diff and logged empty diff.
                (ws / "patches" / "3.diff").write_text("")  # unlogged empty -> 0
                (ws / "patches" / "4.diff").write_text("")  # logged empty -> 1
                with (ws / ".harness" / "saves.tsv").open("a") as handle:
                    handle.write("\n2026-01-01T00:00:00Z\t4\t0\n")
                self.assertEqual(cc.saved_count(ws, 4), 3)

    def test_r2_048_table_fixes(self) -> None:
        # patch_paths captures both a/ and b/ on renames.
        diff = (
            "diff --git a/tests/test_x.py b/scratch/x.py\n"
            "diff --git a/pkg/a.py b/pkg/a.py\n"
            'diff --git "a/tests/t\\0401.py" "b/src/t\\0401.py"\n'
        )
        self.assertEqual(
            table.patch_paths(diff),
            [
                "tests/test_x.py",
                "scratch/x.py",
                "pkg/a.py",
                "tests/t 1.py",
                "src/t 1.py",
            ],
        )

        # boundary_wait guards missing timestamp and clamps negative delta.
        self.assertEqual(table.boundary_wait([{}, {}], 1), 0.0)
        self.assertEqual(
            table.boundary_wait(
                [
                    {"timestamp": "2026-01-01T00:10:00+00:00"},
                    {"timestamp": "2026-01-01T00:05:00+00:00"},
                ],
                1,
            ),
            0.0,
        )

        # report_arms rejects empty, whitespace, and duplicate arms.
        for bad_arms in ("", "A,", "A, B", "A,A"):
            parser = table.argparse.ArgumentParser()
            with (
                mock.patch.object(sys, "argv", ["prog", "--arms", bad_arms]),
                self.assertRaises(SystemExit),
            ):
                table.report_arms(parser)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # resolved_ids fails cleanly on missing reports_dir and escapes glob chars.
            with self.assertRaises(FileNotFoundError):
                table.resolved_ids(root / "missing", "m1")
            reports = root / "reports"
            _write_json(
                reports / "run1" / "m[1]" / "i1" / "report.json",
                {"i1": {"resolved": True}},
            )
            _write_json(
                reports / "run1" / "m1" / "i2" / "report.json",
                {"i2": {"resolved": True}},
            )
            self.assertEqual(table.resolved_ids(reports, "m[1]"), {"i1"})

            # read_journal emits warning on malformed JSONL, raises in strict=True.
            bad_j = root / "bad.jsonl"
            bad_j.write_text('{"ok": 1}\n{broken\n')
            err_buf = io.StringIO()
            with contextlib.redirect_stderr(err_buf):
                items = list(table.read_journal(bad_j))
            self.assertEqual(items, [{"ok": 1}])
            self.assertIn("skipping malformed JSONL line", err_buf.getvalue())
            with self.assertRaises(ValueError):
                list(table.read_journal(bad_j, strict=True))

            # run_row skips blank saves.tsv lines and handles active/SIGKILLed runs without ended/outcome.
            run_dir = root / "runs" / "m1" / "q1-A-r0"
            _write_json(
                run_dir / "meta.json",
                {
                    "run": "q1-A-r0",
                    "arm": "A",
                    "queue": "q1",
                    "rep": 0,
                    "window": 64000,
                    "started": "2026-01-01T00:00:00+00:00",
                    "issues": [{"n": 1, "instance_id": "i1"}],
                    "invocations": [{"started": "2026-01-01T00:00:00+00:00"}],
                },
            )
            (run_dir / "ws" / ".harness").mkdir(parents=True)
            (run_dir / "ws" / ".harness" / "saves.tsv").write_text(
                "\n2026-01-01T00:01:00Z\t1\t10\n\n"
            )
            row = table.run_row(run_dir, None)
            self.assertEqual(row["outcome"], "running")
            self.assertIsNone(row["wall_minutes"])
            self.assertEqual(row["saved_by_script"], 1)

    def test_frozen_results_regression_compatibility(self) -> None:
        # Read-only regression check against frozen results/ and labels/.
        sol_runs = RESULTS_DIR / "gpt-6.1-sol" / "runs.jsonl"
        sol_stops = RESULTS_DIR / "gpt-6.1-sol" / "stops.jsonl"
        if not sol_runs.is_file():
            self.skipTest("Frozen results not present")

        # c0summary on frozen runs.jsonl succeeds cleanly.
        buf = io.StringIO()
        with (
            mock.patch.object(
                sys,
                "argv",
                ["c0summary.py", "--arms", "A,B", "--names", "stock,Posthorse"],
            ),
            mock.patch.object(sys, "stdin", io.StringIO(sol_runs.read_text())),
            contextlib.redirect_stdout(buf),
        ):
            c0summary.main()
        self.assertIn("Runs ended:", buf.getvalue())

        # c0crossed on frozen results/gpt-6.1-sol succeeds cleanly.
        buf2 = io.StringIO()
        with (
            mock.patch.object(
                sys,
                "argv",
                [
                    "c0crossed.py",
                    str(RESULTS_DIR / "gpt-6.1-sol"),
                    "--arms",
                    "A,B",
                    "--names",
                    "stock,Posthorse",
                ],
            ),
            contextlib.redirect_stdout(buf2),
        ):
            c0crossed.main()
        self.assertIn("## stock:", buf2.getvalue())

        # stoplabels join on frozen labels/sol-{1,2,3} succeeds cleanly.
        rounds = [LABELS_DIR / f"sol-{n}" for n in (1, 2, 3)]
        buf3 = io.StringIO()
        with (
            mock.patch.object(sys, "stdin", io.StringIO(sol_stops.read_text())),
            contextlib.redirect_stdout(buf3),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            stoplabels.join(rounds)
        self.assertTrue(len(buf3.getvalue().splitlines()) > 0)
        _ = datetime.now(UTC)


if __name__ == "__main__":
    unittest.main()
