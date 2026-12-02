"""Campaign engine: adaptive search, failure minimisation, clustering, analysis and regression.

Works on any target: the built-in demo or a project the user uploaded.
"""
import json
import random
import time

from . import scenario as sc
from .scenario import seed_for

CAUSE_TEXT = {
    "no_detection": "The pedestrian is never inside a range that the remaining sensors can cover, so the controller has nothing to react to.",
    "track_lost": "Perception results arrive later than the track timeout, so the tracker drops the pedestrian before a braking decision is made.",
    "stale_estimate": "The controller reasons about where the pedestrian was rather than where it is now, so it treats the pedestrian as a threat too late.",
    "controller_fallback": "Under heavy load with noisy input, the controller switches to a fallback path that never issues a braking command.",
    "braking_too_late": "The controller detects the threat, but the distance left is shorter than the stopping distance it needs.",
    "no_brake": "The software never issued the braking action in this scenario.",
    "crash": "The software process crashed while handling this scenario.",
    "timeout": "The software did not produce a result in time, which often means it hangs or waits forever under these conditions.",
    "exception": "The software raised an unhandled exception under these conditions.",
    "invalid_result": "The adapter did not return a valid result, so the outcome could not be judged.",
}

SUGGESTION = {
    "no_detection": "Add redundancy for the sensor that covers this range, or reduce speed when visibility is poor.",
    "track_lost": "Make the track timeout longer than the worst expected end-to-end latency, or predict tracks forward during delays.",
    "stale_estimate": "Compensate for perception latency with motion prediction before evaluating threats.",
    "controller_fallback": "Make the fallback path still brake whenever a threat is tracked.",
    "braking_too_late": "Start braking earlier when a threat first appears, or limit speed in areas with pedestrians.",
    "no_brake": "Check the decision logic for the conditions in this cluster, and add a test for them.",
    "crash": "Reproduce the crash with this scenario's values, then fix the exception path that handles them.",
    "timeout": "Find the blocking call under these conditions and add a time limit to it.",
    "exception": "Reproduce the exception with this scenario's values and handle the missing or invalid case.",
}

RESULT_FIELDS = ("outcome", "failed", "cause", "detect_time", "brake_time", "latency_ms", "dropped_frames", "note")


def pick(res):
    return {k: res.get(k) for k in RESULT_FIELDS}


def minimize(runner, target, scen):
    """Greedy delta debugging: reset each condition to nominal and keep the reset
    whenever the failure still reproduces. What remains is the cause."""
    cur = sc.normalize(scen)
    for key, p in sc.PARAMS.items():
        if cur[key] == p["nominal"]:
            continue
        cand = sc.normalize({**cur, key: p["nominal"]})
        if runner.run(target, cand)["failed"]:
            cur = cand
    return cur


def _join(items):
    if len(items) <= 1:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


def explain(cause, conditions, count, total):
    share = 100.0 * count / total if total else 0.0
    when = f"only appears when {_join(conditions)}" if conditions else "appears across the default conditions"
    cause_text = CAUSE_TEXT.get(cause, f"The software failed with the cause '{cause}'.")
    suggestion = SUGGESTION.get(cause, "Open a scenario from this cluster in the Replay tab and check the details the project reports.")
    return (f"{count} failing scenarios ({share:.0f}% of failures) share this pattern: the failure {when}. "
            f"{cause_text} {suggestion}").strip()


def _edges(p, n):
    return [round(p["min"] + (p["max"] - p["min"]) * i / n, 2) for i in range(n + 1)]


class Engine:
    def __init__(self, store, runner):
        self.store = store
        self.runner = runner

    # ------------------------------------------------------------ campaigns
    def run_campaign(self, name, target, budget=300, strategy="adaptive", seed=1):
        target = self.runner.validate_key(target)
        label = self.runner.version_label(target)
        if strategy not in ("adaptive", "random"):
            raise ValueError("strategy must be 'adaptive' or 'random'")
        budget = max(20, min(int(budget), 3000))
        rng = random.Random(int(seed))
        model = sc.FailureModel()
        explore = int(budget * 0.3)
        seen, records, failures = set(), [], []
        started = time.time()
        attempts = 0

        while len(records) < budget and attempts < budget * 4:
            attempts += 1
            if strategy == "random" or len(records) < explore:
                s = sc.random_scenario(rng)
            else:
                r = rng.random()
                if failures and r < 0.35:
                    s = sc.mutate(rng, rng.choice(failures)["scenario"], n=rng.choice([1, 2, 3]))
                elif r < 0.85:
                    s = model.sample(rng)
                else:
                    s = sc.random_scenario(rng)

            sid = sc.scenario_id(s)
            if sid in seen:
                continue
            seen.add(sid)
            res = pick(self.runner.run(target, s))
            model.update(s, res["failed"])
            rec = {"scenario_id": sid, "scenario": s, **res}
            records.append(rec)
            if res["failed"]:
                failures.append(rec)

        for rec in failures:
            if rec["cause"] in ("timeout", "crash"):
                # Re-running a hanging or crashing scenario is slow; keep it as recorded.
                m = rec["scenario"]
                mres = rec
            else:
                m = minimize(self.runner, target, rec["scenario"])
                mres = pick(self.runner.run(target, m))
            rec["minimal"] = m
            rec["cause"] = mres["cause"]
            rec["note"] = mres["note"]
            rec["causal"] = [k for k, p in sc.PARAMS.items() if m[k] != p["nominal"]]
            rec["signature"] = f"{rec['cause']}|{','.join(rec['causal'])}"

        total, nfail = len(records), len(failures)
        run_id = self.store.create_run({
            "name": name or "Campaign", "target": target, "version": label, "strategy": strategy,
            "budget": budget, "seed": int(seed), "evaluated": total, "failures": nfail,
            "pass_rate": (total - nfail) / total if total else None,
            "duration_ms": int((time.time() - started) * 1000),
        })
        self.store.save_results(run_id, records)
        return self.get_run(run_id)

    def get_run(self, run_id):
        return self.store.get_run(run_id)

    # ------------------------------------------------------------ analysis
    def failures(self, run_id):
        out = []
        for r in self.store.get_failures(run_id):
            minimal = json.loads(r["minimal"])
            out.append({
                "id": r["id"], "scenario_id": r["scenario_id"], "cause": r["cause"],
                "detect_time": r["detect_time"], "brake_time": r["brake_time"],
                "latency_ms": r["latency_ms"], "dropped": r["dropped"], "note": r["note"],
                "signature": r["signature"], "minimal": minimal,
                "conditions": sc.conditions_of(minimal), "scenario": json.loads(r["scenario"]),
            })
        return out

    def clusters(self, run_id):
        fails = self.failures(run_id)
        total = len(fails)
        groups = {}
        for f in fails:
            groups.setdefault(f["signature"], []).append(f)
        out = []
        for sig, items in groups.items():
            rep = items[0]
            conds = sc.conditions_of(rep["minimal"])
            cluster = {
                "signature": sig,
                "cause": rep["cause"],
                "count": len(items),
                "share": round(len(items) / total, 3) if total else 0,
                "conditions": conds,
                "note": next((i["note"] for i in items if i["note"]), None),
                "explanation": explain(rep["cause"], conds, len(items), total),
                "representative": rep["minimal"],
                "scenario_ids": [i["scenario_id"] for i in items][:50],
            }
            out.append(cluster)
        out.sort(key=lambda c: -c["count"])
        return out

    def insights(self, run_id):
        rows = self.store.get_results(run_id)
        if not rows:
            return {"baseline": 0, "items": []}
        base = sum(r["failed"] for r in rows) / len(rows)
        parsed = [(json.loads(r["scenario"]), r["failed"]) for r in rows]
        items = []
        for k, p in sc.PARAMS.items():
            counts = [[0, 0] for _ in range(sc.bin_count(k))]
            for s, failed in parsed:
                b = sc.bin_of(k, s[k])
                counts[b][0] += 1
                counts[b][1] += failed
            for b, (total, fails) in enumerate(counts):
                if total < 5 or fails == 0:
                    continue
                rate = fails / total
                if rate >= base * 1.25 and rate - base >= 0.08:
                    items.append({
                        "param": k, "label": p["label"], "bin": sc.bin_label(k, b),
                        "rate": round(rate, 3), "count": total, "failures": fails,
                        "lift": round(rate / base, 2) if base else None,
                    })
        items.sort(key=lambda x: -x["rate"])
        return {"baseline": round(base, 3), "items": items[:12]}

    def risk_map(self, run_id, px, py, bins=8):
        if px not in sc.NUMERIC or py not in sc.NUMERIC:
            raise ValueError("risk map axes must be numeric conditions")
        bins = max(3, min(int(bins), 14))
        P, Q = sc.PARAMS[px], sc.PARAMS[py]
        grid = [[[0, 0] for _ in range(bins)] for _ in range(bins)]
        for r in self.store.get_results(run_id):
            s = json.loads(r["scenario"])
            bx = sc.float_bin(P, s[px], bins)
            by = sc.float_bin(Q, s[py], bins)
            grid[by][bx][0] += 1
            grid[by][bx][1] += r["failed"]
        cells = [[(f / t if t else None) for t, f in row] for row in grid]
        counts = [[t for t, _ in row] for row in grid]
        return {
            "x": {"key": px, "label": P["label"], "edges": _edges(P, bins)},
            "y": {"key": py, "label": Q["label"], "edges": _edges(Q, bins)},
            "cells": cells,
            "counts": counts,
        }

    def performance(self):
        return self.store.performance()

    # ------------------------------------------------------------ regression suite
    def suite(self):
        out = []
        for it in self.store.list_suite():
            s = json.loads(it["scenario"])
            out.append({
                "id": it["id"], "scenario_id": it["scenario_id"], "scenario": s,
                "conditions": sc.conditions_of(s), "cause": it["cause"],
                "source_version": it["source_version"], "note": it["note"],
                "created_at": it["created_at"],
            })
        return out

    def add_scenario(self, scenario, label, cause=None, note=""):
        s = sc.normalize(scenario)
        sid = sc.scenario_id(s)
        added = self.store.add_suite(sid, json.dumps(s), label or "", cause, note or "")
        return {"added": added, "scenario_id": sid}

    def add_run_failures(self, run_id):
        run = self.store.get_run(run_id)
        if not run:
            raise ValueError("run not found")
        added = 0
        for f in self.failures(run_id):
            added += self.store.add_suite(
                sc.scenario_id(f["minimal"]), json.dumps(f["minimal"]),
                run["version"], f["cause"], f"minimal failure from run #{run_id}",
            )
        return {"added": added}

    def delete_suite_item(self, item_id):
        return {"deleted": self.store.delete_suite(item_id)}

    def check(self, target):
        """Re-run the whole regression suite against one target."""
        target = self.runner.validate_key(target)
        label = self.runner.version_label(target)
        items = self.suite()
        detail, failed = [], 0
        for it in items:
            res = pick(self.runner.run(target, it["scenario"]))
            failed += res["failed"]
            detail.append({"id": it["id"], "scenario_id": it["scenario_id"], "outcome": res["outcome"],
                           "cause": res["cause"], "failed": res["failed"], "note": res["note"]})
        total = len(items)
        rate = (total - failed) / total if total else None
        self.store.add_check(target, label, total, failed, rate, detail)
        return {"target": target, "version": label, "total": total, "failed": failed,
                "pass_rate": rate, "details": detail}

    def compare(self, a, b):
        """Compare two targets (for example two uploaded versions) on the regression suite."""
        a = self.runner.validate_key(a)
        b = self.runner.validate_key(b)
        items = self.suite()
        cats = {"fixed": [], "regressed": [], "still_failing": [], "always_passing": []}
        pass_a = pass_b = 0
        for it in items:
            ra = pick(self.runner.run(a, it["scenario"]))
            rb = pick(self.runner.run(b, it["scenario"]))
            pass_a += not ra["failed"]
            pass_b += not rb["failed"]
            entry = {"scenario_id": it["scenario_id"], "cause_a": ra["cause"], "cause_b": rb["cause"],
                     "outcome_a": ra["outcome"], "outcome_b": rb["outcome"]}
            if ra["failed"] and not rb["failed"]:
                cats["fixed"].append(entry)
            elif not ra["failed"] and rb["failed"]:
                cats["regressed"].append(entry)
            elif ra["failed"]:
                cats["still_failing"].append(entry)
            else:
                cats["always_passing"].append(entry)
        total = len(items)
        return {
            "a": a, "b": b, "label_a": self.runner.version_label(a), "label_b": self.runner.version_label(b),
            "total": total,
            "pass_rate_a": pass_a / total if total else None,
            "pass_rate_b": pass_b / total if total else None,
            "summary": {k: len(v) for k, v in cats.items()},
            "categories": cats,
        }

    def export_pytest(self):
        """Generate a pytest file for the user's project: it calls their edgeforge_test.run()
        with every scenario in the regression suite. Save it next to edgeforge_test.py."""
        lines = [
            '"""Regression tests generated by EdgeForge.',
            "",
            "Save this file in your project folder (next to edgeforge_test.py) and run:  pytest",
            "Every scenario here was a failure found by EdgeForge. The test passes once the fix works.",
            '"""',
            "import pytest",
            "",
            "from edgeforge_test import run",
            "",
            "SCENARIOS = [",
        ]
        for it in self.suite():
            s = dict(it["scenario"])
            s["seed"] = seed_for(it["scenario"])
            lines.append(f"    ({it['scenario_id']!r}, {s!r}),")
        lines.append("]")
        lines.append(
            '''

@pytest.mark.parametrize("scenario_id,scenario", SCENARIOS)
def test_no_failure_under_scenario(scenario_id, scenario):
    result = run(dict(scenario))
    assert not result.get("failed"), f"{scenario_id} failed with cause: {result.get('cause')}"
'''
        )
        return "\n".join(lines)
