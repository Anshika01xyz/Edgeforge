"""Runs scenarios against a target.

A target is either a built-in demo version ("builtin:v1.2") or a project the user uploaded
("project:3"). Uploaded projects run in a worker process (worker.py). A scenario that takes
too long, or crashes the project, is recorded as a failure and the campaign carries on.
"""
import atexit
import collections
import json
import os
import queue
import subprocess
import sys
import threading

from . import scenario as sc
from .scenario import seed_for
from .simulator import VERSIONS as BUILTIN_VERSIONS
from .simulator import simulate

WORKER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "worker.py")
STARTUP_TIMEOUT = 60


def _result(failed, cause, note=None):
    return {
        "outcome": "failed" if failed else "pass", "failed": failed, "cause": cause,
        "detect_time": None, "brake_time": None, "latency_ms": None, "dropped_frames": 0,
        "note": note, "details": None, "trace": None,
    }


def normalize(raw):
    """Turn whatever a target returned into one common result shape."""
    if not isinstance(raw, dict) or not isinstance(raw.get("failed"), bool):
        return _result(True, "invalid_result", "run() must return a dict with a boolean 'failed' key")
    failed = raw["failed"]
    return {
        "outcome": raw.get("outcome") or ("failed" if failed else "pass"),
        "failed": failed,
        "cause": (raw.get("cause") or "unspecified") if failed else None,
        "detect_time": raw.get("detect_time"),
        "brake_time": raw.get("brake_time"),
        "latency_ms": raw.get("latency_ms"),
        "dropped_frames": raw.get("dropped_frames") or 0,
        "note": raw.get("error") or raw.get("note"),
        "details": raw.get("details"),
        "trace": raw.get("trace"),
    }


class ProjectWorker:
    """One long-running child process for one uploaded project."""

    def __init__(self, project_dir):
        self.lines = queue.Queue()
        self.errors = collections.deque(maxlen=40)
        self.lock = threading.Lock()
        self.proc = subprocess.Popen(
            [sys.executable, WORKER, project_dir],
            cwd=project_dir, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
        )
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()
        try:
            ready = self._next(STARTUP_TIMEOUT)
        except (TimeoutError, EOFError):
            ready = {"ready": False, "error": self.tail()}
        if not ready.get("ready"):
            self.close()
            raise RuntimeError(ready.get("error") or "edgeforge_test.py could not be loaded")

    def _read_stdout(self):
        for line in self.proc.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def _read_stderr(self):
        for line in self.proc.stderr:
            self.errors.append(line.rstrip())

    def _next(self, timeout):
        try:
            line = self.lines.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError()
        if line is None:
            raise EOFError()
        return json.loads(line)

    def tail(self):
        return "\n".join(list(self.errors)[-15:])

    def call(self, scenario, timeout):
        with self.lock:
            self.proc.stdin.write(json.dumps({"scenario": scenario}) + "\n")
            self.proc.stdin.flush()
            msg = self._next(timeout)
        return msg.get("result")

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()


class Runner:
    def __init__(self, store, timeout=10.0):
        self.store = store
        self.timeout = timeout
        self.workers = {}
        self.lock = threading.Lock()
        atexit.register(self.close_all)

    # ---------------------------------------------------------- targets
    def targets(self):
        out = [{"key": f"builtin:{v}", "label": f"Built-in demo · {v}", "kind": "builtin", "version": v}
               for v in BUILTIN_VERSIONS]
        for p in self.store.list_projects():
            out.append({"key": f"project:{p['id']}", "label": f"{p['name']} · {p['label']}",
                        "kind": "project", "version": p["label"]})
        return out

    def validate_key(self, key):
        kind, _, ident = str(key).partition(":")
        if kind == "builtin" and ident in BUILTIN_VERSIONS:
            return key
        if kind == "project" and ident.isdigit() and self.store.get_project(int(ident)):
            return key
        raise ValueError(f"unknown target '{key}'")

    def version_label(self, key):
        kind, _, ident = key.partition(":")
        if kind == "builtin":
            return ident
        return self.store.get_project(int(ident))["label"]

    # ---------------------------------------------------------- workers
    def _worker(self, pid):
        with self.lock:
            worker = self.workers.get(pid)
            if worker is None:
                project = self.store.get_project(pid)
                if not project:
                    raise ValueError("project not found")
                try:
                    worker = ProjectWorker(project["path"])
                except RuntimeError as exc:
                    raise ValueError(f"the project did not start: {exc}")
                self.workers[pid] = worker
            return worker

    def drop(self, pid):
        with self.lock:
            worker = self.workers.pop(pid, None)
        if worker:
            worker.close()

    def close_all(self):
        with self.lock:
            workers, self.workers = list(self.workers.values()), {}
        for w in workers:
            w.close()

    # ---------------------------------------------------------- running
    def run(self, key, scenario, trace=False):
        kind, _, ident = key.partition(":")
        scenario = sc.normalize(scenario)
        if kind == "builtin":
            return normalize(simulate(scenario, ident, trace=trace))

        pid = int(ident)
        worker = self._worker(pid)
        payload = {**scenario, "seed": seed_for(scenario)}
        try:
            raw = worker.call(payload, self.timeout)
        except TimeoutError:
            self.drop(pid)
            return _result(True, "timeout", f"no result within {self.timeout:g} seconds")
        except (EOFError, OSError, ValueError):
            tail = worker.tail()
            self.drop(pid)
            return _result(True, "crash", tail or "the project process exited unexpectedly")
        return normalize(raw)
