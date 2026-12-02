"""EdgeForge adapter for the sample braking controller (controller.py)."""
import random

from controller import BrakeController

DT = 0.05
MAX_DECEL = 8.0


def run(scenario):
    rng = random.Random(scenario.get("seed", 0))

    latency = 0.08 + scenario["network_delay_ms"] / 1000 + 0.2 * scenario["cpu_load"]
    if scenario["gps_loss"]:
        latency += 0.15

    ranges = {
        "camera": 80.0 * scenario["visibility"],
        "lidar": 60.0 * (0.5 + 0.5 * scenario["visibility"]),
        "radar": 90.0,
    }
    ranges.pop(scenario["sensor_failure"], None)
    sensor_range = max(ranges.values()) if ranges else 0.0

    controller = BrakeController()
    x, v = 0.0, scenario["ego_speed"]
    ped_x, ped_y, ped_vy = scenario["ped_distance"], -6.0, scenario["ped_speed"]
    pending = []
    braking_at = None

    for step in range(240):
        t = step * DT
        if step % 2 == 0 and 0 < ped_x - x <= sensor_range and rng.random() >= scenario["packet_loss"]:
            pending.append((t + latency, t, ped_y))
        while pending and pending[0][0] <= t:
            _, captured, lateral = pending.pop(0)
            controller.observe(captured, lateral)
        if braking_at is None and controller.should_brake(t):
            braking_at = t + 0.2

        decel = MAX_DECEL if (braking_at is not None and t >= braking_at) else 0.0
        v_new = max(0.0, v - decel * DT)
        x += 0.5 * (v + v_new) * DT
        v = v_new
        ped_y += ped_vy * DT

        if x >= ped_x:
            if abs(ped_y) < 2.0:
                return {
                    "failed": True,
                    "cause": "braking_too_late" if braking_at is not None else "no_brake",
                    "error": "the pedestrian was hit",
                    "details": {"ego_x": round(x, 2), "braking_at": braking_at},
                }
            break
        if v == 0.0:
            break
    return {"failed": False}
