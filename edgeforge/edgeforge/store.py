"""SQLite persistence for projects, campaign runs, results, the regression suite and checks."""
import json
import sqlite3
import threading
import time

SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT, label TEXT, path TEXT, folder TEXT, created_at REAL
);
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT, target TEXT, version TEXT, strategy TEXT, budget INTEGER, seed INTEGER,
    evaluated INTEGER, failures INTEGER, pass_rate REAL, duration_ms INTEGER, created_at REAL
);
CREATE TABLE IF NOT EXISTS results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL,
    scenario_id TEXT, scenario TEXT, outcome TEXT, cause TEXT, failed INTEGER,
    detect_time REAL, brake_time REAL, latency_ms INTEGER, dropped INTEGER, note TEXT,
    minimal TEXT, causal TEXT, signature TEXT
);
CREATE INDEX IF NOT EXISTS idx_results_run ON results(run_id);
CREATE TABLE IF NOT EXISTS suite (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scenario_id TEXT UNIQUE, scenario TEXT, source_version TEXT,
    cause TEXT, note TEXT, created_at REAL
);
CREATE TABLE IF NOT EXISTS checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target TEXT, version TEXT, total INTEGER, failed INTEGER, pass_rate REAL,
    detail TEXT, created_at REAL
);
"""


class Store:
    def __init__(self, path):
        self.lock = threading.Lock()
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        with self.lock:
            self.conn.executescript(SCHEMA)
            self.conn.commit()

    def _query(self, sql, args=()):
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, args).fetchall()]

    def _one(self, sql, args=()):
        rows = self._query(sql, args)
        return rows[0] if rows else None

    def _write(self, sql, args=()):
        with self.lock:
            cur = self.conn.execute(sql, args)
            self.conn.commit()
            return cur.rowcount, cur.lastrowid

    # projects
    def add_project(self, name, label, path, folder):
        _, pid = self._write(
            "INSERT INTO projects (name, label, path, folder, created_at) VALUES (?,?,?,?,?)",
            (name, label, path, folder, time.time()),
        )
        return pid

    def list_projects(self):
        return self._query("SELECT id, name, label, path, folder, created_at FROM projects ORDER BY id")

    def get_project(self, pid):
        return self._one("SELECT * FROM projects WHERE id=?", (pid,))

    def delete_project(self, pid):
        self._write("DELETE FROM projects WHERE id=?", (pid,))

    # runs and results
    def create_run(self, r):
        _, run_id = self._write(
            "INSERT INTO runs (name, target, version, strategy, budget, seed, evaluated, failures, "
            "pass_rate, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (r["name"], r["target"], r["version"], r["strategy"], r["budget"], r["seed"], r["evaluated"],
             r["failures"], r["pass_rate"], r["duration_ms"], time.time()),
        )
        return run_id

    def save_results(self, run_id, records):
        rows = []
        for r in records:
            f = bool(r["failed"])
            rows.append((
                run_id, r["scenario_id"], json.dumps(r["scenario"]), r["outcome"], r["cause"], int(f),
                r["detect_time"], r["brake_time"], r["latency_ms"], r["dropped_frames"], r.get("note"),
                json.dumps(r["minimal"]) if f else None,
                json.dumps(r["causal"]) if f else None,
                r["signature"] if f else None,
            ))
        with self.lock:
            self.conn.executemany(
                "INSERT INTO results (run_id, scenario_id, scenario, outcome, cause, failed, detect_time, "
                "brake_time, latency_ms, dropped, note, minimal, causal, signature) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                rows,
            )
            self.conn.commit()

    def get_run(self, run_id):
        return self._one("SELECT * FROM runs WHERE id=?", (run_id,))

    def list_runs(self):
        return self._query("SELECT * FROM runs ORDER BY id DESC")

    def delete_run(self, run_id):
        self._write("DELETE FROM results WHERE run_id=?", (run_id,))
        self._write("DELETE FROM runs WHERE id=?", (run_id,))

    def get_results(self, run_id):
        return self._query("SELECT scenario, failed FROM results WHERE run_id=?", (run_id,))

    def get_failures(self, run_id):
        return self._query("SELECT * FROM results WHERE run_id=? AND failed=1 ORDER BY id", (run_id,))

    # regression suite
    def add_suite(self, scenario_id, scenario_json, version, cause, note):
        rc, _ = self._write(
            "INSERT OR IGNORE INTO suite (scenario_id, scenario, source_version, cause, note, created_at) "
            "VALUES (?,?,?,?,?,?)",
            (scenario_id, scenario_json, version, cause, note, time.time()),
        )
        return rc

    def list_suite(self):
        return self._query("SELECT * FROM suite ORDER BY id")

    def delete_suite(self, item_id):
        rc, _ = self._write("DELETE FROM suite WHERE id=?", (item_id,))
        return rc

    def add_check(self, target, version, total, failed, pass_rate, detail):
        self._write(
            "INSERT INTO checks (target, version, total, failed, pass_rate, detail, created_at) "
            "VALUES (?,?,?,?,?,?,?)",
            (target, version, total, failed, pass_rate, json.dumps(detail), time.time()),
        )

    def performance(self):
        runs = self._query(
            "SELECT id, name, target, version, evaluated, failures, pass_rate, created_at "
            "FROM runs ORDER BY id"
        )
        checks = self._query(
            "SELECT id, target, version, total, failed, pass_rate, created_at FROM checks ORDER BY id"
        )
        return {"runs": runs, "checks": checks}
