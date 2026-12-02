"""Integration fixture: hold one call across an operator-requested generation change."""
import json
import os
from pathlib import Path
import sys
import time

state = Path(os.environ["RHARNESS_STATE_DIR"])
for line in sys.stdin:
    request = json.loads(line)
    if request["method"] == "describe":
        value = {"protocol": 1, "id": "assistant.events", "methods": ["events.recent"]}
    else:
        if (state / "crash-once").exists():
            (state / "crash-once").unlink()
            sys.exit(2)
        (state / "entered").touch()
        while not (state / "finish").exists():
            time.sleep(0.03)
        value = {"generation": "python-3"}
    print(json.dumps({"result": value}), flush=True)
