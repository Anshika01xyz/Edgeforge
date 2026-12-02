"""Built-in system under test: a pedestrian-braking controller for an autonomous vehicle.

It is a deterministic physics model with a few deliberately realistic weaknesses
(track timeouts, stale position estimates, a fallback path under load). It lets
EdgeForge work out of the box. To test your own software, see sut.py and the README.
"""
import random

from .scenario import normalize, seed_for

DT = 0.05                # physics step (s)
FRAME_EVERY = 2          # perception runs at 10 Hz
MAX_DECEL = 8.0          # hard braking (m/s^2)
T_MAX = 12.0             # scenario duration (s)
LANE_HALF_WIDTH = 2.0    # metres
THREAT_BAND = 2.5        # pedestrian within this lateral band is a threat

VERSIONS = {
    "v1.0": {
        "track_timeout": 0.30, "extrapolate": False, "cpu_threshold": 1.01, "noise_tolerance": 1.0,
        "description": "Initial release: short track timeout, no motion prediction",
    },
    "v1.1": {
        "track_timeout": 0.60, "extrapolate": True, "cpu_threshold": 0.85, "noise_tolerance": 0.6,
        "description": "Fixed track drops and stale estimates; new fallback path (has a load bug)",
    },
    "v1.2": {
        "track_timeout": 0.60, "extrapolate": True, "cpu_threshold": 0.95, "noise_tolerance": 0.8,
        "description": "Tuned fallback thresholds",
    },
}


def _sensor_range(sensors, visibility):
    ranges = []
    if sensors["camera"]:
        ranges.append(80.0 * visibility)
    if sensors["lidar"]:
        ranges.append(60.0 * (0.5 + 0.5 * visibility))
    if sensors["radar"]:
        ranges.append(90.0)
    return max(ranges) if ranges else 0.0


def simulate(scenario, version="v1.2", trace=False):
    """Run one scenario against one software version. Deterministic for a given scenario."""
    if version not in VERSIONS:
        raise ValueError(f"unknown version '{version}'")
    cfg = VERSIONS[version]
    s = normalize(scenario)
    rng = random.Random(seed_for(s))

    sensors = {"camera": True, "lidar": True, "radar": True}
    if s["sensor_failure"] != "none":
        sensors[s["sensor_failure"]] = False
    det_range = _sensor_range(sensors, s["visibility"])

    latency = 0.08 + s["network_delay_ms"] / 1000 + 0.2 * s["cpu_load"] + (0.15 if s["gps_loss"] else 0.0)
    reaction = 0.2 + 0.1 * s["cpu_load"]
    cpu_drop_p = max(0.0, s["cpu_load"] - 0.8) * 2.5

    x, v = 0.0, s["ego_speed"]
    ped_x, ped_y, ped_vy = s["ped_distance"], -6.0, s["ped_speed"]
    pending, last_obs = [], None
    brake_at, detect_t = None, None
    track_lost = suppressed = False
    dropped = 0
    frames = []
    outcome, collision_t = "pass", None

    for k in range(int(round(T_MAX / DT))):
        t = k * DT

        # Perception: a frame is captured at 10 Hz while the pedestrian is in sensor range.
        if k % FRAME_EVERY == 0 and 0 < ped_x - x <= det_range:
            lost = (rng.random() < s["packet_loss"]
                    or rng.random() < 0.25 * s["input_noise"]
                    or rng.random() < cpu_drop_p)
            if lost:
                dropped += 1
            else:
                noise = rng.gauss(0.0, 0.6 * s["input_noise"])
                pending.append((t + latency, t, ped_y + noise))

        # Observations become available only after the end-to-end latency.
        while pending and pending[0][0] <= t + 1e-9:
            _, cap_t, y_obs = pending.pop(0)
            last_obs = (cap_t, y_obs)
            if detect_t is None:
                detect_t = t

        # Controller decision.
        if brake_at is None and not suppressed and last_obs is not None:
            age = t - last_obs[0]
            if age > cfg["track_timeout"]:
                track_lost = True
            else:
                est_y = last_obs[1] + (ped_vy * age if cfg["extrapolate"] else 0.0)
                if abs(est_y) <= THREAT_BAND and x < ped_x:
                    if s["input_noise"] > cfg["noise_tolerance"] and s["cpu_load"] > cfg["cpu_threshold"]:
                        suppressed = True
                    else:
                        brake_at = t + reaction

        # Vehicle and pedestrian dynamics.
        accel = -MAX_DECEL if (brake_at is not None and t >= brake_at) else 0.0
        v_new = max(0.0, v + accel * DT)
        x += 0.5 * (v + v_new) * DT
        v = v_new
        ped_y += ped_vy * DT

        if trace and k % FRAME_EVERY == 0:
            frames.append({
                "t": round(t, 2),
                "ego_x": round(x, 2),
                "ego_v": round(v, 2),
                "ped_y": round(ped_y, 2),
                "braking": brake_at is not None and t >= brake_at,
                "track": last_obs is not None and (t - last_obs[0]) <= cfg["track_timeout"],
            })

        if x >= ped_x:
            if abs(ped_y) < LANE_HALF_WIDTH:
                outcome, collision_t = "collision", t
            break
        if v == 0.0:
            break

    cause = None
    if outcome == "collision":
        if detect_t is None:
            cause = "no_detection"
        elif suppressed:
            cause = "controller_fallback"
        elif brake_at is None:
            cause = "track_lost" if track_lost else "stale_estimate"
        else:
            cause = "braking_too_late"

    result = {
        "outcome": outcome,
        "failed": outcome != "pass",
        "cause": cause,
        "detect_time": None if detect_t is None else round(detect_t, 2),
        "brake_time": None if brake_at is None else round(brake_at, 2),
        "latency_ms": round(latency * 1000),
        "dropped_frames": dropped,
        "time_to_collision": None if collision_t is None else round(collision_t, 2),
    }
    if trace:
        result["trace"] = frames
    return result
