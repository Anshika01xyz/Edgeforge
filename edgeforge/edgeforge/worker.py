"""Child process that loads a user's edgeforge_test.py and runs scenarios sent as JSON lines.

Protocol (stdin/stdout, one JSON object per line):
  parent -> worker: {"scenario": {...}}
  worker -> parent: {"ok": true, "result": <whatever run() returned>}
The first message is {"ready": true} or {"ready": false, "error": "..."}.
"""
import importlib.util
import json
import os
import sys
import traceback


def main():
    project_dir = sys.argv[1]
    protocol = sys.stdout
    sys.stdout = sys.stderr  # user code may print; keep the protocol channel clean
    sys.path.insert(0, project_dir)
    os.chdir(project_dir)

    try:
        path = os.path.join(project_dir, "edgeforge_test.py")
        spec = importlib.util.spec_from_file_location("edgeforge_test", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        run = module.run
    except Exception:
        protocol.write(json.dumps({"ready": False, "error": traceback.format_exc()}) + "\n")
        protocol.flush()
        return

    protocol.write(json.dumps({"ready": True}) + "\n")
    protocol.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = json.loads(line)
        try:
            result = run(request["scenario"])
        except Exception as exc:  # the user's code raised: that is a finding
            result = {"failed": True, "cause": "exception", "error": f"{type(exc).__name__}: {exc}"}
        try:
            payload = json.dumps({"ok": True, "result": result}, default=str)
        except Exception as exc:
            payload = json.dumps({"ok": True, "result": {"failed": False, "_bad": str(exc)}})
        protocol.write(payload + "\n")
        protocol.flush()


if __name__ == "__main__":
    main()
