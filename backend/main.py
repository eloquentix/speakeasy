import asyncio
import hashlib
import json
import logging
import os
import secrets
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import AsyncIterator, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from openai import AsyncOpenAI
from pydantic import BaseModel, Field

from prompts import CUSTOM_SUFFIX, PERSONA_NAMES, PERSONAS, REFINE_SUFFIX

load_dotenv()

app = FastAPI()

GROK_API_KEY = os.getenv("GROK_API_KEY", "")
GROK_MODEL = os.getenv("GROK_MODEL", "grok-4.7")
GROK_REASONING_EFFORT = os.getenv("GROK_REASONING_EFFORT", "low")  # empty = model default
RATE_LIMIT_PER_HOUR = int(os.getenv("RATE_LIMIT_PER_HOUR", "10"))
CORS_ORIGINS = [o.strip() for o in os.getenv("API_CORS_ORIGINS", "").split(",") if o.strip()]
LOG_SALT = os.getenv("LOG_SALT") or secrets.token_hex(16)  # unset: hashes rotate per restart

MAX_WORDS = 1000
MAX_TEXT_CHARS = 12000
MAX_OUTPUT_CHARS = 20000
MAX_CUSTOM_PROMPT_CHARS = 2000
MAX_INSTRUCTION_CHARS = 1000
MAX_PREVIOUS_INSTRUCTIONS = 10

if CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=CORS_ORIGINS,
        allow_methods=["GET", "POST"],
        allow_headers=["Content-Type"],
    )

client = AsyncOpenAI(api_key=GROK_API_KEY, base_url="https://api.x.ai/v1") if GROK_API_KEY else None

_rate_store: dict[str, list[float]] = defaultdict(list)
_last_sweep = time.time()

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
log = logging.getLogger("speakeasy")

STATS_FILE = Path(__file__).parent / "stats.json"
LOG_FILE = Path(__file__).parent / "translations.log"
_stats_lock = asyncio.Lock()


def _load_stats() -> dict:
    if STATS_FILE.exists():
        try:
            return json.loads(STATS_FILE.read_text())
        except Exception:
            pass
    return {"total": 0, "by_persona": {}}


async def _increment_stats(persona: str):
    async with _stats_lock:
        stats = await asyncio.to_thread(_load_stats)
        stats["total"] = stats.get("total", 0) + 1
        stats.setdefault("by_persona", {})[persona] = stats["by_persona"].get(persona, 0) + 1
        tmp = STATS_FILE.with_suffix(".tmp")
        await asyncio.to_thread(tmp.write_text, json.dumps(stats, indent=2))
        await asyncio.to_thread(tmp.replace, STATS_FILE)


def client_ip(request: Request) -> str:
    # nginx proxies from loopback and sets X-Real-IP; only trust it from there
    peer = request.client.host if request.client else "unknown"
    if peer in ("127.0.0.1", "::1"):
        return request.headers.get("x-real-ip", peer)
    return peer


def anonymize_ip(ip: str) -> str:
    return hashlib.sha256((LOG_SALT + ip).encode()).hexdigest()[:12]


def check_rate_limit(ip: str):
    global _last_sweep
    now = time.time()
    if now - _last_sweep > 3600:
        for key in [k for k, ts in _rate_store.items() if not ts or now - ts[-1] >= 3600]:
            del _rate_store[key]
        _last_sweep = now
    _rate_store[ip] = [t for t in _rate_store[ip] if now - t < 3600]
    if len(_rate_store[ip]) >= RATE_LIMIT_PER_HOUR:
        raise HTTPException(status_code=429, detail="Rate limit exceeded. Please wait before trying again.")
    _rate_store[ip].append(now)


def count_words(text: str) -> int:
    return len(text.split())


def validate_text(text: str) -> str:
    text = text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text cannot be empty.")
    if count_words(text) > MAX_WORDS or len(text) > MAX_TEXT_CHARS:
        raise HTTPException(status_code=400, detail=f"Text is too long (max {MAX_WORDS} words).")
    return text


def resolve_persona(persona: str, custom_prompt: Optional[str]) -> tuple[str, str]:
    """Return (persona key, system prompt)."""
    persona = persona.lower()
    if persona == "custom":
        if not custom_prompt or not custom_prompt.strip():
            raise HTTPException(status_code=400, detail="Custom prompt is required for the custom persona.")
        return persona, custom_prompt.strip() + CUSTOM_SUFFIX
    if persona not in PERSONAS:
        raise HTTPException(status_code=400, detail=f"Unknown persona: {persona}")
    return persona, PERSONAS[persona]


def sse(event: str, data: str) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


def stream_response(messages: list[dict], persona: str, log_entry: dict, count_stats: bool) -> StreamingResponse:
    if client is None:
        raise HTTPException(status_code=500, detail="API key not configured.")

    persona_name = PERSONA_NAMES.get(persona, "Custom Persona")
    extra = {"reasoning_effort": GROK_REASONING_EFFORT} if GROK_REASONING_EFFORT else {}

    async def generate() -> AsyncIterator[str]:
        try:
            stream = await client.chat.completions.create(
                model=GROK_MODEL,
                messages=messages,
                max_tokens=4096,
                stream=True,
                **extra,
            )
            response_chunks = []
            async for chunk in stream:
                if not chunk.choices:
                    continue
                delta = chunk.choices[0].delta.content
                if delta:
                    response_chunks.append(delta)
                    yield sse("chunk", delta)
            entry = {
                "ts": datetime.now(timezone.utc).isoformat(),
                **log_entry,
                "persona": persona,
                "persona_name": persona_name,
                "model": GROK_MODEL,
                "output": "".join(response_chunks),
            }
            with LOG_FILE.open("a", encoding="utf-8") as f:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")
            if count_stats:
                await _increment_stats(persona)
            yield sse("done", persona_name)
        except Exception:
            log.exception("Upstream model error (persona=%s)", persona)
            yield sse("error", "The model failed to respond. Please try again.")

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


class TranslateRequest(BaseModel):
    text: str
    persona: str
    custom_prompt: Optional[str] = Field(default=None, max_length=MAX_CUSTOM_PROMPT_CHARS)


@app.post("/translate")
async def translate(req: TranslateRequest, request: Request):
    ip = client_ip(request)
    check_rate_limit(ip)

    text = validate_text(req.text)
    persona, system_prompt = resolve_persona(req.persona, req.custom_prompt)

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": text},
    ]
    log_entry = {"ip": anonymize_ip(ip), "input_words": count_words(text), "input": text}
    return stream_response(messages, persona, log_entry, count_stats=True)


class RefineRequest(BaseModel):
    original_input: str
    current_output: str = Field(max_length=MAX_OUTPUT_CHARS)
    persona: str
    custom_prompt: Optional[str] = Field(default=None, max_length=MAX_CUSTOM_PROMPT_CHARS)
    instruction: str = Field(max_length=MAX_INSTRUCTION_CHARS)
    previous_instructions: list[str] = Field(default_factory=list)


@app.post("/refine")
async def refine(req: RefineRequest, request: Request):
    ip = client_ip(request)
    check_rate_limit(ip)

    original = validate_text(req.original_input)
    persona, base_prompt = resolve_persona(req.persona, req.custom_prompt)

    instruction = req.instruction.strip()
    if not instruction:
        raise HTTPException(status_code=400, detail="Refinement instruction cannot be empty.")

    previous = [p.strip()[:MAX_INSTRUCTION_CHARS] for p in req.previous_instructions if p.strip()]
    previous = previous[-MAX_PREVIOUS_INSTRUCTIONS:]

    adjustment = f"Adjustment instruction: {instruction}"
    if previous:
        adjustment += "\n\nEarlier adjustments (keep honoring them):\n" + "\n".join(f"- {p}" for p in previous)

    # The model refines its latest output; earlier instructions travel as a short list
    # instead of replaying every past output, which keeps the request small.
    messages = [
        {"role": "system", "content": base_prompt + REFINE_SUFFIX},
        {"role": "user", "content": original},
        {"role": "assistant", "content": req.current_output},
        {"role": "user", "content": adjustment},
    ]
    log_entry = {"ip": anonymize_ip(ip), "type": "refinement", "instruction": instruction}
    return stream_response(messages, persona, log_entry, count_stats=False)


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.get("/stats")
async def stats():
    return _load_stats()


# Serve frontend — must be last
frontend_path = os.path.join(os.path.dirname(__file__), "..", "frontend")
if os.path.isdir(frontend_path):
    app.mount("/", StaticFiles(directory=frontend_path, html=True), name="frontend")
