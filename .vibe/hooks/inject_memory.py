#!/usr/bin/env python3
# Vibe session_start hook: inject the project memory index as additional
# context. Prints a Vibe structured-response JSON object on stdout, exit 0.

import json
import os
import sys

MEMORY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "memory", "MEMORY.md")
PREFIX = (
    "Project memory index for this repo. Read the topic file from .vibe/memory/ "
    "before acting on a line; [[name]] links resolve to .vibe/memory/<name>.md:\n\n"
)


def main() -> None:
    try:
        with open(MEMORY, encoding="utf-8") as fh:
            text = fh.read()
    except OSError:
        sys.exit(0)
    print(json.dumps({"hook_specific_output": {"additional_context": PREFIX + text}}))


if __name__ == "__main__":
    main()
