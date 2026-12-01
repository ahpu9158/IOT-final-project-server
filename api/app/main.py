"""Smart Desk Box server.

Pi API (the Raspberry Pi calls these; we never call the Pi):
  POST /api/data?token=...   sensor reading (JSON)
  GET  /api/poll?token=...   -> {"service":"ok","locked":bool,"until":epoch|null,
                                 "session":bool,"mode":"locked"|"timer"|null}
  POST /api/camera?token=... one JPEG frame (raw body) -> {"ok":true,"wanted":bool}

Web API (our own web app):
  GET  /api/latest, /api/history, /api/session, /api/session/log, /api/stats/week
  POST /api/session/start, /unlock, /emergency, /stop
  POST /api/session/{log_id}/recap   AI recap via Google Gemini (needs GEMINI_API_KEY)
  GET  /api/camera.jpg       latest camera frame (404 = camera offline); asking marks someone as watching
  GET  /api/camera/stream    MJPEG video of the frames as they arrive; GET /api/camera/status -> fps
"""
from __future__ import annotations

import asyncio
import logging
import os
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .ai import AIError, Recaps
from .camera import MAX_BYTES as CAMERA_MAX_BYTES, LiveCamera
from .clock import now as clock_now
from .sessions import SessionError, Sessions
from .store import MEASUREMENTS, NUMERIC_FIELDS, RANGES, InfluxStore, MemoryStore, clean

log = logging.getLogger("smartdesk")
STATIC = Path(__file__).resolve().parent.parent / "static"


class StartBody(BaseModel):
    mode: str
    minutes: int
    safeword: str | None = None


class SafewordBody(BaseModel):
    safeword: str


class RecapBody(BaseModel):
    lang: str = "en"
    refresh: bool = False


def make_store():
    url = os.environ.get("INFLUX_URL")
    if not url:
        log.warning("INFLUX_URL not set: using in-memory storage (data is lost on restart)")
        return MemoryStore()
    store = InfluxStore(
        url,
        os.environ["INFLUX_TOKEN"],
        os.environ.get("INFLUX_ORG", "cedt"),
        os.environ.get("INFLUX_BUCKET", "desk_raw"),
        os.environ.get("INFLUX_BUCKET_1M", "desk_1m"),
    )
    for attempt in range(30):  # InfluxDB may still be starting
        try:
            store.setup()
            break
        except Exception as e:  # noqa: BLE001
            log.warning("InfluxDB not ready (%s), retrying", e)
            time.sleep(2)
    return store


def create_app(store=None, sessions: Sessions | None = None, device_token: str | None = None,
               ai_caller=None, camera: LiveCamera | None = None) -> FastAPI:
    token = device_token or os.environ.get("DEVICE_TOKEN", "")
    live_camera = camera or LiveCamera()
    if not token or token == "change-me":
        log.warning("DEVICE_TOKEN is not set to a real value")

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.store = store or make_store()
        app.state.sessions = sessions or Sessions(os.environ.get("SQLITE_PATH", "/data/app.db"))
        app.state.recaps = Recaps(app.state.sessions, app.state.store, **({"caller": ai_caller} if ai_caller else {}))
        yield
        app.state.store.close()

    app = FastAPI(title="Smart Desk Box server", lifespan=lifespan)

    @app.middleware("http")
    async def no_stale_files(request: Request, call_next):
        # make browsers revalidate the web app files so updates show up on the next reload
        resp = await call_next(request)
        if not request.url.path.startswith("/models/"):
            resp.headers["Cache-Control"] = "no-cache"
        return resp

    @app.exception_handler(AIError)
    async def _ai_error(_, e: AIError):
        return JSONResponse({"ok": False, "reason": e.reason}, status_code=e.status)

    @app.exception_handler(SessionError)
    async def _session_error(_, e: SessionError):
        return JSONResponse({"ok": False, "reason": e.reason}, status_code=e.status)

    def check(t: str):
        if not token or not secrets.compare_digest(t.encode(), token.encode()):
            raise HTTPException(401, "bad token")

    # ---------------- Pi API ----------------
    @app.post("/api/data")
    async def data(req: Request, token: str = Query("")):
        check(token)
        try:
            body = await req.json()
        except ValueError:
            raise HTTPException(400, "body must be JSON")
        if not isinstance(body, dict):
            raise HTTPException(400, "body must be a JSON object")
        parts = clean(body)
        now = app.state.sessions.clock()
        flat = {k: v for vals in parts.values() for k, v in vals.items()}
        # when each group last arrived, so the web app can tell fresh values from stale ones
        stamps = {f"{meas}_ts": now for meas in parts}
        # a sensor that sent -1 (read failed) is not stored, but its last good value must not
        # stay on screen either: clear it in /api/latest so the web app shows "—"
        failed = {k: None for k, v in body.items() if k in NUMERIC_FIELDS and v == -1 and k not in flat}
        try:
            app.state.store.write(now, parts)
        except Exception as e:  # noqa: BLE001 - keep the Pi's lock loop alive even if the DB hiccups
            log.error("write failed: %s", e)
        app.state.sessions.on_data({**failed, **flat, **stamps})
        return {"ok": True, "saved": sorted(flat)}

    @app.get("/api/poll")
    def poll(token: str = Query("")):
        check(token)
        return app.state.sessions.poll()

    # ---------------- Web API ----------------
    @app.get("/api/latest")
    def latest():
        s = app.state.sessions
        return {**s.latest, "pi_online": s.pi_online(), "now": s.clock()}

    @app.get("/api/history")
    def history(field: str, range: str = "24h", start: float | None = None, end: float | None = None):
        """Either a preset range, or an explicit window (start/end, epoch seconds) e.g. one session."""
        if field not in NUMERIC_FIELDS and field not in ("lid_closed", "locked"):
            raise HTTPException(400, "unknown field")
        if start is not None:
            end = end or app.state.sessions.clock()
            if not 0 < end - start <= 31 * 86400:
                raise HTTPException(400, "window must be between 0 and 31 days")
            return app.state.store.between(field, start, end)
        if range not in RANGES:
            raise HTTPException(400, f"range must be one of {list(RANGES)}")
        return app.state.store.history(field, range)

    @app.get("/api/fields")
    def fields():
        return {m: list(f) for m, f in MEASUREMENTS.items()}

    @app.get("/api/session")
    def session():
        return app.state.sessions.state()

    @app.post("/api/session/start")
    def start(b: StartBody):
        app.state.sessions.start(b.mode, b.minutes, b.safeword)
        return {"ok": True, **app.state.sessions.state()}

    @app.post("/api/session/unlock")
    def unlock(b: SafewordBody):
        app.state.sessions.unlock(b.safeword)
        return {"ok": True}

    @app.post("/api/session/emergency")
    def emergency():
        app.state.sessions.emergency()
        return {"ok": True}

    @app.post("/api/session/stop")
    def stop():
        app.state.sessions.stop()
        return {"ok": True}

    @app.get("/api/stats/week")
    def week(tz_offset_min: int = 0):
        """tz_offset_min: minutes east of UTC (Bangkok = 420) so days split at local midnight."""
        return app.state.sessions.week(max(-840, min(840, tz_offset_min)))

    @app.get("/api/session/log")
    def session_log(limit: int = 30):
        badges = app.state.recaps.badges()
        return [{**e, **({"recap": badges[e["id"]]} if e["id"] in badges else {})}
                for e in app.state.sessions.log(min(limit, 200))]

    # ---------------- AI recap (Google Gemini) ----------------
    @app.get("/api/ai/status")
    def ai_status():
        r = app.state.recaps
        return {"enabled": r.enabled, "model": r.model}

    @app.get("/api/session/{log_id}/recap")
    def get_recap(log_id: int, lang: str = "en"):
        hit = app.state.recaps.cached(log_id, "th" if lang == "th" else "en")
        if not hit:
            raise HTTPException(404, "no recap yet")
        return {**hit, "cached": True}

    @app.post("/api/session/{log_id}/recap")
    def make_recap(log_id: int, b: RecapBody):
        return app.state.recaps.make(log_id, b.lang, b.refresh)

    # ---------------- live camera preview (latest frame only, in memory) ----------------
    @app.post("/api/camera")
    async def camera_push(req: Request, token: str = Query(""), ai_fps: float | None = Query(None)):
        """The Pi posts one JPEG (raw body). Reply tells it whether anyone is watching."""
        check(token)
        body = await req.body()
        if not body.startswith(b"\xff\xd8"):
            raise HTTPException(400, "body must be a JPEG")
        if len(body) > CAMERA_MAX_BYTES:
            raise HTTPException(413, "frame too large")
        live_camera.put(body, ai_fps)
        return {"ok": True, "wanted": live_camera.wanted()}

    @app.get("/api/camera/status")
    def camera_status():
        return live_camera.status()

    @app.get("/api/camera/stream")
    async def camera_stream(request: Request, frames: int = 0):
        """MJPEG: each new frame is pushed to the browser as soon as the Pi sends it (<img src=...>).
        frames > 0 stops after that many frames (tests)."""
        async def gen():
            sent_id, n = -1, 0
            while not await request.is_disconnected():
                hit = live_camera.newer_than(sent_id)
                if hit is None:
                    await asyncio.sleep(0.02)
                    continue
                sent_id, jpeg = hit
                yield (b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                       + str(len(jpeg)).encode() + b"\r\n\r\n" + jpeg + b"\r\n")
                n += 1
                if frames and n >= frames:
                    return
        return StreamingResponse(gen(), media_type="multipart/x-mixed-replace; boundary=frame",
                                 headers={"Cache-Control": "no-store"})

    @app.get("/api/camera.jpg")
    def camera_frame():
        hit = live_camera.view()
        if not hit:
            raise HTTPException(404, "camera offline")
        jpeg, ts = hit
        return Response(jpeg, media_type="image/jpeg",
                        headers={"Cache-Control": "no-store", "X-Frame-Time": f"{ts:.3f}"})

    app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
    return app


app = create_app()
