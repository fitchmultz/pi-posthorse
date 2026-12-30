#!/usr/bin/env python3
"""Size of every Commit0 library skeleton: stubbed functions, source lines, official test count.

Usage: c0sizes.py ROWS_TSV REPOS_DIR   (ROWS_TSV: repo, base_commit, src_dir, test_dir, python per line)
A stub is a function or method whose body is only `pass` (after an optional docstring).
"""

import argparse
import ast
import bz2
import sys
from pathlib import Path

SKIP_DIRS = {"tests", "test", "testing", ".venv", "__pycache__", "build"}


def stubs_and_lines(src: Path) -> tuple[int, int, int]:
    stubs = functions = lines = 0
    for path in src.rglob("*.py"):
        if not path.is_file():
            continue
        if any(part in SKIP_DIRS for part in path.relative_to(src).parts):
            continue
        text = path.read_text(errors="replace")
        lines += text.count("\n")
        try:
            tree = ast.parse(text)
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                functions += 1
                body = node.body
                if (
                    body
                    and isinstance(body[0], ast.Expr)
                    and isinstance(body[0].value, ast.Constant)
                    and isinstance(body[0].value.value, str)
                ):
                    body = body[1:]
                stubs += len(body) == 1 and isinstance(body[0], ast.Pass)
    return stubs, functions, lines


def count_test_ids(ids_file: Path) -> int:
    if not ids_file.exists():
        return -1
    with bz2.open(ids_file, "rt") as ids:
        return sum(1 for item in ids.read().splitlines() if item)


def main() -> None:
    import commit0  # ty: ignore[import-not-found] -- test IDs ship in the external Commit0 benchmark venv

    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("rows_tsv", type=Path)
    parser.add_argument("repos_dir", type=Path)
    args = parser.parse_args()
    ids_dir = Path(commit0.__file__).parent / "data" / "test_ids"
    for line_number, line in enumerate(args.rows_tsv.read_text().splitlines(), 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) != 5:
            sys.exit(
                f"{args.rows_tsv}:{line_number}: expected 5 tab-separated fields, got {len(parts)}"
            )
        repo, _, src_dir, _test_dir, python = parts
        name = repo.split("/")[-1]
        stubs, functions, lines = stubs_and_lines(args.repos_dir / name / src_dir)
        ids_file = ids_dir / f"{name.lower().replace('.', '-')}.bz2"
        tests = count_test_ids(ids_file)
        print(name, stubs, functions, lines, tests, python, sep="\t")


if __name__ == "__main__":
    main()
