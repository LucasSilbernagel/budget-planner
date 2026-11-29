#!/usr/bin/env python3
# Vibe pre_tool guard: deny `danube db ...` / `danube deploy ...` commands that
# mention "prod" after the subcommand. Ported from the Claude Code autoMode
# soft_deny rules `Bash(danube db:*prod*)` and `Bash(danube deploy:*prod*)`.
# Exit 0 allows, exit 2 blocks with the reason on stderr.

import json
import re
import sys

_CMD_START = r"(?:^|[;|&()`{}'\"\s]|\$\()\s*"
_BINARY = r"(?:[^\s;|&()`'\"]*/)?\\?danube(?![\w.\-/])"


def main() -> None:
    raw = sys.stdin.read()
    try:
        command = json.loads(raw).get("tool_input", {}).get("command", "")
    except Exception:
        command = ""
    if not isinstance(command, str) or "danube" not in command:
        sys.exit(0)
    cmd = re.sub(r"\s+", " ", command.replace("\\\n", " "))
    for match in re.finditer(_CMD_START + _BINARY, cmd):
        rest = cmd[match.end():]
        rest = re.split(r"[;|&)`}]|\$\(", rest, maxsplit=1)[0]
        tokens = [t.strip("\"'") for t in rest.strip().split(" ") if t and not t.startswith("-")]
        if tokens and tokens[0] in ("db", "deploy") and "prod" in rest:
            sys.stderr.write(
                "BLOCKED: `danube {}` mentions prod - soft-deny ported from the Claude Code autoMode config.\n".format(
                    tokens[0]
                )
            )
            sys.exit(2)
    sys.exit(0)


if __name__ == "__main__":
    main()
