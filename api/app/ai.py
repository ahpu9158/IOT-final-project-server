"""AI session recap with Google Gemini.

Only aggregated numbers about one session are sent (no photos, no raw stream, no safeword).
Gemini returns structured JSON: a playful title, a short summary, highlights, tips, a badge
and a haiku. Each recap is cached in SQLite so a session costs one API call.
"""
from __future__ import annotations

import json
import logging
import os

import httpx

log = logging.getLogger("smartdesk.ai")
API = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
PRESENT_CM = 150

# field -> (label for the prompt, unit, kind)
FIELDS = {
    "temp": ("temperature", "°C", "avg"),
    "hum": ("humidity", "%", "avg"),
    "gas": ("air quality, raw MQ135 (higher = worse; clean air ≈ 1500)", "", "avg"),
    "light": ("light level, raw LDR", "", "avg"),
    "dist": ("distance from the desk sensor to the person", "cm", "avg"),
    "level": ("desk state level (0 OK, 1 WARNING, 2 NOT OK)", "", "avg"),
    "tilt": ("box tilt", "°", "avg"),
    "shake": ("desk shake / movement intensity", "", "avg"),
    "moving": ("share of time the desk was moving", "", "share"),
    "perclos": ("PERCLOS: share of time the eyes were closed (camera)", "", "avg"),
    "drowsy": ("share of time the camera flagged drowsiness", "", "share"),
}

SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "title": {"type": "STRING", "description": "playful 2-5 word name for this session"},
        "summary": {"type": "STRING", "description": "2-3 friendly sentences about how the session went"},
        "highlights": {"type": "ARRAY", "items": {"type": "STRING"}, "description": "2-3 short observations from the data"},
        "tips": {"type": "ARRAY", "items": {"type": "STRING"}, "description": "1-2 concrete tips for next time"},
        "badge": {"type": "STRING", "description": "a fun 1-3 word badge name earned in this session"},
        "badge_icon": {"type": "STRING", "enum": ["flame", "leaf", "clock", "check", "eye", "sun", "drop", "air", "stack", "lofi"]},
        "haiku": {"type": "STRING", "description": "a 3-line haiku about the session, lines separated by newline"},
        "score": {"type": "INTEGER", "description": "focus score 0-100"},
    },
    "required": ["title", "summary", "highlights", "tips", "badge", "badge_icon", "haiku", "score"],
}


class AIError(Exception):
    def __init__(self, status: int, reason: str):
        self.status, self.reason = status, reason


def session_stats(store, entry: dict) -> dict:
    """Aggregate one session's sensor data into a small dict."""
    end = entry["ts"]
    start = end - max(0.0, entry["actual_min"] or 0) * 60
    out = {
        "mode": "phone locked in the box" if entry["mode"] == "locked" else "timer only (phone not locked)",
        "planned_minutes": entry["planned_min"],
        "actual_minutes": round(max(0.0, entry["actual_min"] or 0), 1),
        "ended": {"finished": "timer ran out (completed)", "early": "ended early by the user",
                  "emergency": "emergency unlock"}.get(entry["event"], entry["event"]),
        "sensors": {},
    }
    for f, (label, unit, kind) in FIELDS.items():
        try:
            pts = [p["v"] for p in store.between(f, start, end) if p["v"] is not None]
        except Exception as e:  # noqa: BLE001 - one missing field shouldn't kill the recap
            log.warning("stats %s failed: %s", f, e)
            continue
        if not pts:
            continue
        if f == "dist":
            near = [v for v in pts if 0 < v < PRESENT_CM]
            out["sensors"]["at_desk_share"] = {"label": "share of time someone was at the desk", "value": round(len(near) / len(pts), 2)}
        if kind == "share":
            out["sensors"][f] = {"label": label, "value": round(sum(pts) / len(pts), 2)}
        else:
            out["sensors"][f] = {"label": label, "unit": unit, "avg": round(sum(pts) / len(pts), 2),
                                 "min": round(min(pts), 2), "max": round(max(pts), 2)}
    out["samples"] = sum(1 for _ in out["sensors"])
    return out


def build_prompt(stats: dict, lang: str) -> str:
    language = "Thai (casual, friendly, like a study buddy)" if lang == "th" else "English (casual, friendly)"
    return f"""You are the cheerful study buddy inside "Smart Desk Box", a desk gadget a student
group uses for focus sessions. Write a recap of ONE focus session from these measurements.

Rules:
- Base every claim on the numbers below. If a sensor is missing, don't invent it.
- Comfortable study ranges: 20-26 °C, 40-60 % humidity, gas near 1500 is clean air.
- PERCLOS above 0.15 or drowsy share above 0.1 means the student got sleepy.
- Ending early or by emergency is fine; be kind, never scold.
- Keep it short and playful. Write in {language}. The haiku should still be 3 lines.

Session data (JSON):
{json.dumps(stats, ensure_ascii=False, indent=1)}
"""


RETRYABLE = {"model_busy", "rate_limited", "ai_timeout", "model_unavailable"}


def call_gemini(prompt: str, api_key: str, model: str) -> dict:
    try:
        r = httpx.post(
            API.format(model=model),
            headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
            json={
                "contents": [{"role": "user", "parts": [{"text": prompt}]}],
                "generationConfig": {"temperature": 0.9, "responseMimeType": "application/json",
                                     "responseSchema": SCHEMA},
            },
            timeout=25,
        )
    except httpx.TimeoutException:
        raise AIError(504, "ai_timeout")
    except httpx.HTTPError as e:
        log.error("Gemini unreachable: %s", e)
        raise AIError(502, "ai_unreachable")
    if r.status_code in (401, 403):
        raise AIError(502, "bad_api_key")
    if r.status_code == 404:
        log.error("Gemini model %r not available: %s", model, r.text[:300])
        raise AIError(502, "model_unavailable")
    if r.status_code == 429:
        raise AIError(429, "rate_limited")
    if r.status_code in (500, 503):
        raise AIError(503, "model_busy")
    if r.status_code >= 400:
        log.error("Gemini %s: %s", r.status_code, r.text[:500])
        raise AIError(502, "ai_error")
    try:
        text = r.json()["candidates"][0]["content"]["parts"][0]["text"]
        return json.loads(text)
    except (KeyError, IndexError, ValueError) as e:
        log.error("Gemini reply not understood: %s %s", e, r.text[:500])
        raise AIError(502, "ai_bad_reply")


class Recaps:
    def __init__(self, sessions, store, caller=call_gemini):
        self.sessions, self.store, self.caller = sessions, store, caller
        self.api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        self.model = os.environ.get("GEMINI_MODEL", "gemini-flash-latest").strip()
        # used when the main model is busy, rate-limited, slow or gone
        self.fallback = os.environ.get("GEMINI_FALLBACK_MODEL", "gemini-flash-lite-latest").strip()
        with sessions.lock:
            sessions.db.execute(
                "CREATE TABLE IF NOT EXISTS ai_recap (log_id INTEGER, lang TEXT, created REAL, json TEXT,"
                " PRIMARY KEY (log_id, lang))"
            )
            sessions.db.commit()

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def cached(self, log_id: int, lang: str):
        with self.sessions.lock:
            row = self.sessions.db.execute(
                "SELECT json FROM ai_recap WHERE log_id=? AND lang=?", (log_id, lang)).fetchone()
        return json.loads(row["json"]) if row else None

    def badges(self) -> dict:
        """log_id -> {badge, badge_icon} for every recap made (any language; latest wins)."""
        with self.sessions.lock:
            rows = self.sessions.db.execute("SELECT log_id, json FROM ai_recap ORDER BY created").fetchall()
        out = {}
        for r in rows:
            j = json.loads(r["json"])
            out[r["log_id"]] = {"badge": j.get("badge"), "badge_icon": j.get("badge_icon"), "score": j.get("score")}
        return out

    def make(self, log_id: int, lang: str = "en", refresh: bool = False) -> dict:
        lang = "th" if lang == "th" else "en"
        if not refresh and (hit := self.cached(log_id, lang)):
            return {**hit, "cached": True}
        entry = self.sessions.entry(log_id)
        if not entry:
            raise AIError(404, "no_such_session")
        if entry["event"] not in ("finished", "early", "emergency") or not entry["actual_min"]:
            raise AIError(400, "not_a_finished_session")
        if not self.enabled:
            raise AIError(503, "no_api_key")
        stats = session_stats(self.store, entry)
        prompt = build_prompt(stats, lang)
        models = [m for m in dict.fromkeys([self.model, self.fallback]) if m]
        for i, model in enumerate(models):
            try:
                recap = self.caller(prompt, self.api_key, model)
                break
            except AIError as e:
                if e.reason not in RETRYABLE or i == len(models) - 1:
                    raise
                log.warning("Gemini %s failed (%s), trying %s", model, e.reason, models[i + 1])
        recap["stats"] = stats
        recap["model"] = model
        recap["score"] = max(0, min(100, int(recap.get("score", 0) or 0)))
        with self.sessions.lock:
            self.sessions.db.execute(
                "INSERT OR REPLACE INTO ai_recap (log_id, lang, created, json) VALUES (?,?,?,?)",
                (log_id, lang, self.sessions.clock(), json.dumps(recap, ensure_ascii=False)),
            )
            self.sessions.db.commit()
        return {**recap, "cached": False}
