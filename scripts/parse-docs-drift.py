#!/usr/bin/env python3
"""Validate and extract the structured verdict from `fx ask --json` output.

Usage:
    python3 scripts/parse-docs-drift.py <fx-result.json> <drift-body-out.md>

Exits 0 and prints a JSON summary (`{"status": "clean" | "drift", "truncated": bool}`)
to stdout when valid. Exits non-zero with an explanation on stderr otherwise.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

MAX_BODY_CHARS = 32_000
TRUNCATION_NOTE = "\n\n_(Truncated to 32,000 characters.)_"


def extract_text(payload: object) -> str:
    if not isinstance(payload, dict):
        raise ValueError("fx JSON output must be a JSON object")

    status = payload.get("status")
    if status is not None and status not in ("completed", "ok", "success"):
        raise ValueError(f"fx run did not complete cleanly (status={status!r})")

    error = payload.get("error")
    if error:
        raise ValueError(f"fx run reported an error: {error!r}")

    for field in ("final_output", "output"):
        value = payload.get(field)
        if isinstance(value, str) and value.strip():
            return value

    raise ValueError("fx JSON output contained no non-empty final_output or output")


def parse_verdict(raw_text: str) -> tuple[str, str, bool]:
    normalized = raw_text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")

    first_idx: int | None = None
    for idx, line in enumerate(lines):
        if line.strip():
            first_idx = idx
            break

    if first_idx is None:
        raise ValueError("audit output was empty")

    header = lines[first_idx].strip()
    remainder = "\n".join(lines[first_idx + 1 :]).strip()

    if header == "STATUS: CLEAN":
        if remainder:
            raise ValueError("STATUS: CLEAN must not be followed by extra output")
        return ("clean", "", False)

    if header == "STATUS: DRIFT":
        if not remainder:
            raise ValueError("STATUS: DRIFT must include a non-empty list of findings")
        truncated = False
        body = remainder
        if len(body) > MAX_BODY_CHARS:
            body = body[:MAX_BODY_CHARS].rstrip() + TRUNCATION_NOTE
            truncated = True
        return ("drift", body, truncated)

    raise ValueError(f"unexpected first non-empty line: {header!r}")


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print(f"usage: {argv[0]} <fx-result.json> <drift-body-out.md>", file=sys.stderr)
        return 2

    in_path = Path(argv[1])
    out_path = Path(argv[2])

    try:
        payload = json.loads(in_path.read_text(encoding="utf-8"))
        text = extract_text(payload)
        verdict, body, truncated = parse_verdict(text)
    except Exception as exc:
        print(f"docs-drift parser error: {exc}", file=sys.stderr)
        return 1

    if verdict == "drift":
        out_path.write_text(body + "\n", encoding="utf-8")
    elif out_path.exists():
        out_path.unlink()

    print(json.dumps({"status": verdict, "truncated": truncated}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
