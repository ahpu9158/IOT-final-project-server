"""Live camera preview: the Pi pushes JPEG frames, the web app shows them as a video stream.

Only the newest frame is kept, in memory: nothing is written to disk or the database.
The Pi sends frames often only while someone is watching (`wanted`), otherwise just an
occasional heartbeat frame, so faces are not streamed to the server for nobody.
"""
from __future__ import annotations

import threading
from collections import deque

from .clock import now as clock_now

MAX_BYTES = 400_000      # a 480x360 JPEG is ~20-40 KB
STALE_AFTER = 5.0        # s: older frame = camera offline
WATCH_HOLD = 10.0        # s: a viewer counts as watching this long after its last request
FPS_WINDOW = 3.0         # s of frame arrivals used for the fps figure


class LiveCamera:
    def __init__(self, clock=clock_now):
        self.clock = clock
        self.lock = threading.Lock()
        self.frame: bytes | None = None
        self.frame_ts = 0.0
        self.frame_id = 0
        self.arrivals: deque[float] = deque()
        self.ai_fps: float | None = None
        self.last_view = -1e9

    def put(self, jpeg: bytes, ai_fps: float | None = None) -> None:
        with self.lock:
            now = self.clock()
            self.frame, self.frame_ts = jpeg, now
            self.frame_id += 1
            self.arrivals.append(now)
            while self.arrivals and now - self.arrivals[0] > FPS_WINDOW:
                self.arrivals.popleft()
            if ai_fps is not None:
                self.ai_fps = ai_fps

    def wanted(self) -> bool:
        with self.lock:
            return self.clock() - self.last_view < WATCH_HOLD

    def touch(self) -> None:
        """A viewer is still watching (keeps the Pi sending fast)."""
        with self.lock:
            self.last_view = self.clock()

    def _fresh(self, now: float) -> bool:
        return self.frame is not None and now - self.frame_ts <= STALE_AFTER

    def view(self) -> tuple[bytes, float] | None:
        """Latest frame for a viewer (marks someone as watching), None if the camera is offline."""
        with self.lock:
            now = self.clock()
            self.last_view = now
            return (self.frame, self.frame_ts) if self._fresh(now) else None

    def newer_than(self, frame_id: int) -> tuple[int, bytes] | None:
        """Next frame for a stream that has already sent `frame_id`; marks the viewer as watching."""
        with self.lock:
            now = self.clock()
            self.last_view = now
            if self.frame_id != frame_id and self._fresh(now):
                return self.frame_id, self.frame
            return None

    def status(self) -> dict:
        with self.lock:
            now = self.clock()
            recent = [t for t in self.arrivals if now - t <= FPS_WINDOW]
            fps = (len(recent) - 1) / (recent[-1] - recent[0]) if len(recent) >= 2 and recent[-1] > recent[0] else 0.0
            online = self._fresh(now)
            return {"online": online, "fps": round(fps, 1) if online else 0.0,
                    "ai_fps": self.ai_fps if online else None,
                    "age": round(now - self.frame_ts, 2) if self.frame is not None else None}
