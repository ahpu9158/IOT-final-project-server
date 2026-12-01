"""Run: pip install -r api/requirements.txt pytest httpx && pytest -q"""
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))
from app.main import create_app  # noqa: E402
from app.sessions import Sessions  # noqa: E402
from app.store import MemoryStore, clean  # noqa: E402

TOKEN = "t0ken"


class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


@pytest.fixture
def env(tmp_path):
    clock = Clock()
    sessions = Sessions(str(tmp_path / "t.db"), clock=clock)
    app = create_app(store=MemoryStore(clock=clock), sessions=sessions, device_token=TOKEN)
    with TestClient(app) as c:
        yield c, clock


def send(c, **kw):
    reading = {"temp": 27.0, "hum": 60, "gas": 1500, "light": 2000, "dist": 50,
               "lid_closed": True, "locked": False, "state": "OK", **kw}
    return c.post(f"/api/data?token={TOKEN}", json=reading)


def test_token_required(env):
    c, _ = env
    assert c.get("/api/poll?token=nope").status_code == 401
    assert c.post("/api/data?token=", json={}).status_code == 401
    assert c.get(f"/api/poll?token={TOKEN}").json()["service"] == "ok"


def test_clean_drops_failed_reads():
    out = clean({"temp": -1, "hum": 55, "gas": "1600", "foo": 1, "state": "WARNING"})
    assert "temp" not in out["env"] and out["env"]["hum"] == 55.0 and out["env"]["gas"] == 1600
    assert out["state"] == {"state": "WARNING", "level": 1}


def test_motion_and_eyes_fields(env):
    c, clock = env
    r = send(c, tilt=24.5, roll=-80.1, pitch=57.0, shake=0.31, moving=True, tilted=True,
             mpu_ok=True, led="yellow", led_why="box tilted",
             eye_state="closed", perclos=0.3, drowsy=True).json()
    assert {"tilt", "shake", "led", "eye_state", "drowsy"} <= set(r["saved"])
    latest = c.get("/api/latest").json()
    assert latest["tilt"] == 24.5 and latest["led"] == "yellow" and latest["drowsy"] is True
    assert latest["motion_ts"] == latest["eyes_ts"] == clock.t
    clock.t += 30
    send(c)                                    # a reading without motion/eyes keeps their old stamp
    latest = c.get("/api/latest").json()
    assert latest["env_ts"] == clock.t and latest["motion_ts"] == clock.t - 30
    assert c.get("/api/history?field=tilt&range=1h").json()[-1]["v"] == 24.5


def test_failed_read_clears_latest_but_is_not_stored(env):
    c, clock = env
    send(c, temp=25.5, hum=60)
    clock.t += 3
    r = send(c, temp=-1, hum=-1).json()
    assert "temp" not in r["saved"] and "hum" not in r["saved"]
    latest = c.get("/api/latest").json()
    assert latest["temp"] is None and latest["hum"] is None   # web app shows "—", not the old 25.5
    assert [p["v"] for p in c.get("/api/history?field=temp&range=1h").json()] == [25.5]
    clock.t += 3
    send(c, temp=26.0)
    assert c.get("/api/latest").json()["temp"] == 26.0


def test_live_camera(tmp_path):
    from app.camera import LiveCamera

    clock = Clock()
    app = create_app(store=MemoryStore(clock=clock), sessions=Sessions(str(tmp_path / "c.db"), clock=clock),
                     device_token=TOKEN, camera=LiveCamera(clock=clock))
    jpeg = b"\xff\xd8" + b"x" * 100 + b"\xff\xd9"
    with TestClient(app) as c:
        assert c.get("/api/camera.jpg").status_code == 404                     # nothing yet = offline
        assert c.post("/api/camera?token=nope", content=jpeg).status_code == 401
        assert c.post(f"/api/camera?token={TOKEN}", content=b"not a jpeg").status_code == 400
        assert c.post(f"/api/camera?token={TOKEN}", content=b"\xff\xd8" + b"x" * 500_000).status_code == 413
        clock.t += 60                                                           # nobody watched for a minute
        r = c.post(f"/api/camera?token={TOKEN}", content=jpeg)
        assert r.json() == {"ok": True, "wanted": False}
        img = c.get("/api/camera.jpg")                                          # a viewer asks...
        assert img.status_code == 200 and img.content == jpeg and img.headers["content-type"] == "image/jpeg"
        assert c.post(f"/api/camera?token={TOKEN}", content=jpeg).json()["wanted"] is True   # ...so the Pi speeds up
        clock.t += 11
        assert c.post(f"/api/camera?token={TOKEN}", content=jpeg).json()["wanted"] is False  # viewer left
        clock.t += 6
        assert c.get("/api/camera.jpg").status_code == 404                     # frame too old = offline
        assert c.get("/api/camera/status").json()["online"] is False

        for _ in range(5):                                                      # 4 frames per second
            c.post(f"/api/camera?token={TOKEN}&ai_fps=15.2", content=jpeg)
            clock.t += 0.25
        st = c.get("/api/camera/status").json()
        assert st["online"] is True and st["fps"] == 4.0 and st["ai_fps"] == 15.2

        s = c.get("/api/camera/stream?frames=1")                               # MJPEG for <img>
        assert s.headers["content-type"].startswith("multipart/x-mixed-replace")
        assert s.content.startswith(b"--frame\r\nContent-Type: image/jpeg") and jpeg in s.content


def test_data_latest_history(env):
    c, _ = env
    assert send(c, temp=25.5).json()["ok"]
    assert c.get("/api/latest").json()["temp"] == 25.5
    h = c.get("/api/history?field=temp&range=1h").json()
    assert h and h[-1]["v"] == 25.5
    assert c.get("/api/history?field=bogus").status_code == 400


def test_locked_session_full_flow(env):
    c, clock = env
    send(c, lid_closed=True)
    r = c.post("/api/session/start", json={"mode": "locked", "minutes": 25, "safeword": "banana"})
    assert r.status_code == 200 and r.json()["phase"] == "locking"
    assert c.get(f"/api/poll?token={TOKEN}").json()["locked"] is True
    # countdown starts only once the Pi reports the servo locked
    assert c.get("/api/session").json()["until"] is None
    clock.t += 3
    send(c, locked=True)
    s = c.get("/api/session").json()
    assert s["phase"] == "running" and s["until"] == clock.t + 25 * 60
    # wrong then right safeword
    assert c.post("/api/session/unlock", json={"safeword": "apple"}).status_code == 401
    assert c.post("/api/session/unlock", json={"safeword": "banana"}).status_code == 200
    assert c.get(f"/api/poll?token={TOKEN}").json()["locked"] is False
    events = [e["event"] for e in c.get("/api/session/log").json()]
    assert events == ["early", "wrong_safeword", "start"]


def test_lid_open_and_offline_block_start(env):
    c, clock = env
    body = {"mode": "locked", "minutes": 10, "safeword": "abc"}
    r = c.post("/api/session/start", json=body)
    assert r.status_code == 409 and r.json()["reason"] == "box_offline"
    send(c, lid_closed=False)
    r = c.post("/api/session/start", json=body)
    assert r.status_code == 409 and r.json()["reason"] == "lid_open"
    send(c, lid_closed=True)
    assert c.post("/api/session/start", json=body).status_code == 200


def test_timer_runs_out_and_lock_timeout(env):
    c, clock = env
    send(c)
    c.post("/api/session/start", json={"mode": "locked", "minutes": 1, "safeword": "abc"})
    clock.t += 31
    send(c)  # Pi still reports unlocked -> start_failed
    assert c.get("/api/session").json()["phase"] == "idle"
    c.post("/api/session/start", json={"mode": "locked", "minutes": 1, "safeword": "abc"})
    send(c, locked=True)
    clock.t += 61
    assert c.get(f"/api/poll?token={TOKEN}").json()["locked"] is False
    events = [e["event"] for e in c.get("/api/session/log").json()]
    assert events[:3] == ["finished", "start", "start_failed"]


def test_timer_mode_and_emergency(env):
    c, clock = env
    poll = lambda: c.get(f"/api/poll?token={TOKEN}").json()  # noqa: E731
    assert poll()["session"] is False and poll()["mode"] is None
    r = c.post("/api/session/start", json={"mode": "timer", "minutes": 5})
    assert r.status_code == 200 and r.json()["phase"] == "running"
    p = poll()
    assert p["locked"] is False and p["session"] is True and p["mode"] == "timer"
    assert c.post("/api/session/emergency").status_code == 409
    assert c.post("/api/session/stop").status_code == 200
    assert poll()["session"] is False
    send(c)
    c.post("/api/session/start", json={"mode": "locked", "minutes": 5, "safeword": "abc"})
    assert c.post("/api/session/emergency").status_code == 200
    assert c.get("/api/session/log").json()[0]["event"] == "emergency"


def test_concurrent_requests_dont_crash(env):
    from concurrent.futures import ThreadPoolExecutor

    c, _ = env
    send(c)
    calls = [lambda: c.get("/api/latest"), lambda: c.get("/api/session"),
             lambda: c.get(f"/api/poll?token={TOKEN}"), lambda: send(c),
             lambda: c.get("/api/session/log")] * 60
    with ThreadPoolExecutor(8) as ex:
        codes = list(ex.map(lambda f: f().status_code, calls))
    assert set(codes) == {200}


def test_history_window_for_a_session(env):
    c, clock = env
    send(c, temp=24.0)
    now = clock.t
    h = c.get(f"/api/history?field=temp&start={now - 60}&end={now + 1}").json()
    assert h and h[-1]["v"] == 24.0
    assert c.get(f"/api/history?field=temp&start={now}&end={now - 5}").status_code == 400


def test_weekly_stats(env):
    c, clock = env
    c.post("/api/session/start", json={"mode": "timer", "minutes": 30})
    clock.t += 30 * 60 + 1
    c.get("/api/session")  # timer runs out -> finished
    c.post("/api/session/start", json={"mode": "timer", "minutes": 30})
    clock.t += 10 * 60
    c.post("/api/session/stop")
    w = c.get("/api/stats/week?tz_offset_min=420").json()
    assert len(w["days"]) == 7
    assert w["sessions"] == 2 and w["finished"] == 1 and w["early"] == 1
    assert abs(w["total_min"] - 40) < 0.2 and w["streak_days"] == 1 and w["completion_rate"] == 0.5


def test_ai_recap_cached_and_uses_session_numbers(tmp_path, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    clock = Clock()
    seen = []

    def fake_gemini(prompt, key, model):
        seen.append(prompt)
        return {"title": "Caramel Comeback", "summary": "Nice.", "highlights": ["a"], "tips": ["b"],
                "badge": "Steady Bean", "badge_icon": "leaf", "haiku": "x\ny\nz", "score": 140}

    sessions = Sessions(str(tmp_path / "t.db"), clock=clock)
    app = create_app(store=MemoryStore(clock=clock), sessions=sessions, device_token=TOKEN, ai_caller=fake_gemini)
    with TestClient(app) as c:
        assert c.get("/api/ai/status").json()["enabled"] is True
        c.post("/api/session/start", json={"mode": "timer", "minutes": 10})
        for i in range(5):
            clock.t += 60
            send(c, temp=24 + i, perclos=0.3, drowsy=True, dist=50)
        clock.t += 10 * 60
        c.get("/api/session")  # finished
        end = [e for e in c.get("/api/session/log").json() if e["event"] == "finished"][0]
        r = c.post(f"/api/session/{end['id']}/recap", json={"lang": "th"}).json()
        assert r["title"] == "Caramel Comeback" and r["score"] == 100 and r["cached"] is False
        assert r["stats"]["sensors"]["temp"]["max"] == 28 and r["stats"]["sensors"]["drowsy"]["value"] == 1.0
        assert "Thai" in seen[0] and "safeword" not in seen[0].lower()
        assert c.post(f"/api/session/{end['id']}/recap", json={"lang": "th"}).json()["cached"] is True
        assert len(seen) == 1
        assert c.get("/api/session/log").json()[0]["recap"]["badge"] == "Steady Bean"
        start = [e for e in c.get("/api/session/log").json() if e["event"] == "start"][0]
        assert c.post(f"/api/session/{start['id']}/recap", json={}).status_code == 400


def test_ai_recap_without_key(tmp_path, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    clock = Clock()
    app = create_app(store=MemoryStore(clock=clock), sessions=Sessions(str(tmp_path / "t.db"), clock=clock),
                     device_token=TOKEN)
    with TestClient(app) as c:
        _no_key_flow(c, clock)


def _no_key_flow(c, clock):
    c.post("/api/session/start", json={"mode": "timer", "minutes": 1})
    clock.t += 61
    c.get("/api/session")
    log_id = c.get("/api/session/log").json()[0]["id"]
    r = c.post(f"/api/session/{log_id}/recap", json={})
    assert r.status_code == 503 and r.json()["reason"] == "no_api_key"


def test_recap_right_after_session_ends(tmp_path, monkeypatch):
    """The web app opens the newest ending in the log and asks for a recap at once."""
    monkeypatch.setenv("GEMINI_API_KEY", "k")
    clock = Clock()
    app = create_app(store=MemoryStore(clock=clock), sessions=Sessions(str(tmp_path / "t.db"), clock=clock),
                     device_token=TOKEN,
                     ai_caller=lambda p, k, m: {"title": "t", "summary": "s", "highlights": [], "tips": [],
                                                "badge": "b", "badge_icon": "leaf", "haiku": "h", "score": 50})
    with TestClient(app) as c:
        c.post("/api/session/start", json={"mode": "timer", "minutes": 25})
        clock.t += 90
        send(c)
        assert c.post("/api/session/stop").status_code == 200
        newest = c.get("/api/session/log").json()[0]
        assert newest["event"] == "early" and newest["actual_min"] == 1.5
        assert clock.t - newest["ts"] < 120           # the web app's "just ended" window
        assert c.post(f"/api/session/{newest['id']}/recap", json={}).status_code == 200


def test_ai_falls_back_when_main_model_busy(tmp_path, monkeypatch):
    from app.ai import AIError

    monkeypatch.setenv("GEMINI_API_KEY", "k")
    monkeypatch.setenv("GEMINI_MODEL", "main-model")
    monkeypatch.setenv("GEMINI_FALLBACK_MODEL", "lite-model")
    tried = []

    def flaky(prompt, key, model):
        tried.append(model)
        if model == "main-model":
            raise AIError(503, "model_busy")
        return {"title": "t", "summary": "s", "highlights": [], "tips": [], "badge": "b",
                "badge_icon": "leaf", "haiku": "h", "score": 60}

    clock = Clock()
    app = create_app(store=MemoryStore(clock=clock), sessions=Sessions(str(tmp_path / "t.db"), clock=clock),
                     device_token=TOKEN, ai_caller=flaky)
    with TestClient(app) as c:
        c.post("/api/session/start", json={"mode": "timer", "minutes": 5})
        clock.t += 60
        c.post("/api/session/stop")
        log_id = c.get("/api/session/log").json()[0]["id"]
        r = c.post(f"/api/session/{log_id}/recap", json={}).json()
        assert tried == ["main-model", "lite-model"] and r["model"] == "lite-model"
