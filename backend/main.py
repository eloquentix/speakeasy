import asyncio
import json
import logging
import os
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
from pydantic import BaseModel

from prompts import CUSTOM_SUFFIX, PERSONA_NAMES, PERSONAS

load_dotenv()

app = FastAPI()

GROK_API_KEY = os.getenv("GROK_API_KEY", "")
RATE_LIMIT_PER_HOUR = int(os.getenv("RATE_LIMIT_PER_HOUR", "10"))
CORS_ORIGINS = [o.strip() for o in os.getenv("API_CORS_ORIGINS", "").split(",") if o.strip()]

if CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=CORS_ORIGINS,
        allow_methods=["GET", "POST"],
        allow_headers=["Content-Type"],
    )

_rate_store: dict[str, list[float]] = defaultdict(list)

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


def check_rate_limit(ip: str):
    now = time.time()
    _rate_store[ip] = [t for t in _rate_store[ip] if now - t < 3600]
    if len(_rate_store[ip]) >= RATE_LIMIT_PER_HOUR:
        raise HTTPException(status_code=429, detail="Rate limit exceeded. Please wait before trying again.")
    _rate_store[ip].append(now)


def count_words(text: str) -> int:
    return len(text.split())


def sse(event: str, data: str) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


class TranslateRequest(BaseModel):
    text: str
    persona: str
    custom_prompt: Optional[str] = None


@app.post("/translate")
async def translate(req: TranslateRequest, request: Request):
    ip = request.client.host if request.client else "unknown"
    check_rate_limit(ip)

    text = req.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text cannot be empty.")

    if count_words(text) > 1000:
        raise HTTPException(status_code=400, detail="Text exceeds 1000 word limit.")

    persona = req.persona.lower()
    if persona not in PERSONAS and persona != "custom":
        raise HTTPException(status_code=400, detail=f"Unknown persona: {persona}")

    if persona == "custom":
        if not req.custom_prompt or not req.custom_prompt.strip():
            raise HTTPException(status_code=400, detail="Custom prompt is required for the custom persona.")
        system_prompt = req.custom_prompt.strip() + CUSTOM_SUFFIX
    else:
        system_prompt = PERSONAS[persona]

    if not GROK_API_KEY:
        raise HTTPException(status_code=500, detail="API key not configured.")

    persona_name = PERSONA_NAMES.get(persona, "Custom Persona")

    async def generate() -> AsyncIterator[str]:
        try:
            client = AsyncOpenAI(api_key=GROK_API_KEY, base_url="https://api.x.ai/v1")
            stream = await client.chat.completions.create(
                model="grok-3-fast",
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": text},
                ],
                max_tokens=4096,
                stream=True,
            )
            response_chunks = []
            async for chunk in stream:
                delta = chunk.choices[0].delta.content
                if delta:
                    response_chunks.append(delta)
                    yield sse("chunk", delta)
            response_text = "".join(response_chunks)
            entry = {
                "ts": datetime.now(timezone.utc).isoformat(),
                "ip": ip,
                "persona": persona,
                "persona_name": persona_name,
                "input_words": count_words(text),
                "input": text,
                "output": response_text,
            }
            with LOG_FILE.open("a") as f:
                f.write(json.dumps(entry) + "\n")
            await _increment_stats(persona)
            yield sse("done", persona_name)
        except Exception as e:
            yield sse("error", str(e))

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


class RefineRequest(BaseModel):
    original_input: str
    current_output: str
    persona: str
    custom_prompt: Optional[str] = None
    instruction: str
    history: list[dict] = []


@app.post("/refine")
async def refine(req: RefineRequest, request: Request):
    ip = request.client.host if request.client else "unknown"
    check_rate_limit(ip)

    persona = req.persona.lower()
    if persona not in PERSONAS and persona != "custom":
        raise HTTPException(status_code=400, detail=f"Unknown persona: {persona}")

    if persona == "custom":
        if not req.custom_prompt or not req.custom_prompt.strip():
            raise HTTPException(status_code=400, detail="Custom prompt is required for the custom persona.")
        base_prompt = req.custom_prompt.strip() + CUSTOM_SUFFIX
    else:
        base_prompt = PERSONAS[persona]

    if not GROK_API_KEY:
        raise HTTPException(status_code=500, detail="API key not configured.")

    if not req.instruction.strip():
        raise HTTPException(status_code=400, detail="Refinement instruction cannot be empty.")

    persona_name = PERSONA_NAMES.get(persona, "Custom Persona")

    system_prompt = f"""{base_prompt}

---

The user originally submitted this text:
{req.original_input}

You previously rephrased it as:
{req.current_output}

The user now wants to adjust the rephrasing with this instruction: {req.instruction}

Rephrase the original text again in your full persona style, incorporating the instruction. Do not acknowledge or mention the instruction — simply deliver the improved rephrasing directly."""

    messages = [{"role": "system", "content": system_prompt}]
    for h in req.history:
        if h.get("role") in ("user", "assistant") and h.get("content"):
            messages.append({"role": h["role"], "content": h["content"]})
    messages.append({"role": "user", "content": req.instruction})

    async def generate() -> AsyncIterator[str]:
        try:
            client = AsyncOpenAI(api_key=GROK_API_KEY, base_url="https://api.x.ai/v1")
            stream = await client.chat.completions.create(
                model="grok-3-fast",
                messages=messages,
                max_tokens=4096,
                stream=True,
            )
            response_chunks = []
            async for chunk in stream:
                delta = chunk.choices[0].delta.content
                if delta:
                    response_chunks.append(delta)
                    yield sse("chunk", delta)
            response_text = "".join(response_chunks)
            entry = {
                "ts": datetime.now(timezone.utc).isoformat(),
                "ip": ip,
                "type": "refinement",
                "persona": persona,
                "persona_name": persona_name,
                "instruction": req.instruction,
                "output": response_text,
            }
            with LOG_FILE.open("a") as f:
                f.write(json.dumps(entry) + "\n")
            yield sse("done", persona_name)
        except Exception as e:
            yield sse("error", str(e))

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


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
