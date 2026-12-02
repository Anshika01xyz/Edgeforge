"""Scenario space: the conditions EdgeForge can combine, random generation,
mutation, and a learning model that focuses sampling on risky conditions."""
import hashlib
import json
import random

BINS = 5

PARAMS = {
    "visibility": {"kind": "float", "min": 0.0, "max": 1.0, "nominal": 1.0, "label": "Visibility"},
    "network_delay_ms": {"kind": "float", "min": 0.0, "max": 800.0, "nominal": 20.0, "label": "Network delay (ms)"},
    "packet_loss": {"kind": "float", "min": 0.0, "max": 0.5, "nominal": 0.0, "label": "Packet loss"},
    "sensor_failure": {"kind": "choice", "choices": ["none", "lidar", "camera", "radar"], "nominal": "none", "label": "Failed sensor"},
    "gps_loss": {"kind": "bool", "nominal": False, "label": "GPS lost"},
    "ped_speed": {"kind": "float", "min": 0.0, "max": 3.0, "nominal": 1.2, "label": "Pedestrian speed (m/s)"},
    "ped_distance": {"kind": "float", "min": 20.0, "max": 90.0, "nominal": 70.0, "label": "Pedestrian distance (m)"},
    "ego_speed": {"kind": "float", "min": 5.0, "max": 30.0, "nominal": 14.0, "label": "Ego speed (m/s)"},
    "cpu_load": {"kind": "float", "min": 0.0, "max": 1.0, "nominal": 0.3, "label": "CPU load"},
    "input_noise": {"kind": "float", "min": 0.0, "max": 1.0, "nominal": 0.0, "label": "Input noise"},
}

NUMERIC = [k for k, p in PARAMS.items() if p["kind"] == "float"]


def nominal():
    return {k: p["nominal"] for k, p in PARAMS.items()}


def normalize(s):
    """Clamp and type-check a scenario so every scenario has one canonical form."""
    out = {}
    for k, p in PARAMS.items():
        v = s.get(k, p["nominal"])
        if p["kind"] == "float":
            v = round(min(p["max"], max(p["min"], float(v))), 3)
        elif p["kind"] == "bool":
            v = bool(v)
        elif v not in p["choices"]:
            v = p["nominal"]
        out[k] = v
    return out


def _digest(s):
    return hashlib.sha256(json.dumps(normalize(s), sort_keys=True).encode()).hexdigest()


def scenario_id(s):
    return _digest(s)[:12]


def seed_for(s):
    """Simulation seed derived from the scenario, so every scenario replays identically."""
    return int(_digest(s)[:12], 16)


def describe(k, v):
    """Human-readable condition, or None when the value is the nominal one."""
    p = PARAMS[k]
    if v == p["nominal"]:
        return None
    if k == "sensor_failure":
        return f"{v} sensor failed"
    if k == "gps_loss":
        return "GPS lost"
    return f"{p['label'].lower()} {round(v, 2):g}"


def conditions_of(s):
    return [d for d in (describe(k, s[k]) for k in PARAMS) if d]


def _uniform(p, rng):
    if p["kind"] == "float":
        return rng.uniform(p["min"], p["max"])
    if p["kind"] == "bool":
        return rng.random() < 0.5
    return rng.choice(p["choices"])


def _extreme(p, rng):
    if p["kind"] == "float":
        return rng.choice([p["min"], p["max"]])
    if p["kind"] == "bool":
        return not p["nominal"]
    return rng.choice([c for c in p["choices"] if c != p["nominal"]])


def random_scenario(rng, edge_bias=0.12):
    """Uniform sampling with occasional extreme values (edge-case bias)."""
    s = {}
    for k, p in PARAMS.items():
        s[k] = _extreme(p, rng) if rng.random() < edge_bias else _uniform(p, rng)
    return normalize(s)


def mutate(rng, scen, n=2):
    """Local perturbation of an existing scenario (used around known failures)."""
    out = dict(scen)
    for k in rng.sample(list(PARAMS), n):
        p = PARAMS[k]
        if p["kind"] == "float":
            out[k] = out[k] + rng.gauss(0.0, 0.12 * (p["max"] - p["min"]))
        else:
            out[k] = _uniform(p, rng)
    return normalize(out)


def float_bin(p, v, n=BINS):
    b = int((v - p["min"]) / (p["max"] - p["min"]) * n)
    return min(n - 1, max(0, b))


def bin_of(k, v, n=BINS):
    p = PARAMS[k]
    if p["kind"] == "float":
        return float_bin(p, v, n)
    if p["kind"] == "bool":
        return int(bool(v))
    return p["choices"].index(v)


def bin_count(k):
    p = PARAMS[k]
    if p["kind"] == "float":
        return BINS
    if p["kind"] == "bool":
        return 2
    return len(p["choices"])


def bin_label(k, b, n=BINS):
    p = PARAMS[k]
    if p["kind"] == "float":
        lo = p["min"] + (p["max"] - p["min"]) * b / n
        hi = p["min"] + (p["max"] - p["min"]) * (b + 1) / n
        return f"{round(lo, 2):g} to {round(hi, 2):g}"
    if p["kind"] == "bool":
        return "yes" if b else "no"
    return p["choices"][b]


def bin_value(k, b, rng):
    p = PARAMS[k]
    if p["kind"] == "float":
        lo = p["min"] + (p["max"] - p["min"]) * b / BINS
        hi = p["min"] + (p["max"] - p["min"]) * (b + 1) / BINS
        return rng.uniform(lo, hi)
    if p["kind"] == "bool":
        return bool(b)
    return p["choices"][b]


class FailureModel:
    """Learns, per parameter range, how often scenarios fail.

    Sampling favours ranges with high observed failure rates, so the campaign
    spends its budget where failures actually happen."""

    def __init__(self):
        self.stats = {k: [[0, 0] for _ in range(bin_count(k))] for k in PARAMS}

    def update(self, s, failed):
        for k in PARAMS:
            cell = self.stats[k][bin_of(k, s[k])]
            cell[0] += 1
            if failed:
                cell[1] += 1

    def weights(self, k):
        return [((f + 1) / (t + 2)) ** 2 + 0.02 for t, f in self.stats[k]]

    def sample(self, rng):
        s = {}
        for k in PARAMS:
            b = rng.choices(range(bin_count(k)), weights=self.weights(k))[0]
            s[k] = bin_value(k, b, rng)
        return normalize(s)
