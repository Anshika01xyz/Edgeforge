"""Sample user code: a pedestrian-braking controller.

The bug to find: the controller drops a pedestrian track when perception results arrive
later than 0.3 s. Under high network delay it never brakes.
"""


class BrakeController:
    def __init__(self, track_timeout=0.3):
        self.track_timeout = track_timeout
        self.last = None  # (captured_at, lateral_position)

    def observe(self, captured_at, lateral):
        self.last = (captured_at, lateral)

    def should_brake(self, now):
        if self.last is None:
            return False
        captured_at, lateral = self.last
        if now - captured_at > self.track_timeout:
            return False  # track considered lost
        return abs(lateral) <= 2.5  # pedestrian is in or near our lane
