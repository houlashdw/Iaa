#!/usr/bin/env python3
"""
Vision Chat cloud server: one OpenAI-compatible endpoint for a vision-language
chat model plus an image generator, on a single 16 GB GPU box (Kaggle / Colab / rented).

Endpoints (all but /health need  "Authorization: Bearer $API_KEY"):
  GET  /health
  GET  /v1/models
  POST /v1/chat/completions   (OpenAI format, image_url data URLs, stream:true -> SSE)
  POST /v1/images/generations (prompt, negative_prompt, width, height, steps, guidance, seed)

Engine choice (chat): llama.cpp `llama-server` with Qwen3-VL GGUF + mmproj.
  * Works on Turing/Pascal (T4 / P100): GGUF quants are fp16-compute, no bf16 needed.
    vLLM / transformers paths want bf16 or hit fp16 overflow issues on T4, and vLLM
    needs newer GPUs (compute capability >= 7.5 and recent wheels) plus a lot of VRAM.
  * Same GGUF family the Android app already uses, so behaviour matches the on-phone model.
  * Native vision support (--mmproj) and an OpenAI-compatible SSE API, which we proxy.
  * Separate process => the VRAM is really freed when we kill it (needed for the swap).
Engine choice (images): diffusers, switchable with IMAGE_MODEL (see IMAGE_MODELS below):
  klein  (default) FLUX.2 [klein] 4B, Apache 2.0, distilled (4 steps), natural-language prompts,
                   far fewer anatomy / duplicated-subject artifacts than SDXL; bf16 weights, run with
                   model CPU offload so it fits 16 GB.
  zimage Z-Image-Turbo 6B, Apache 2.0, 8 steps, strong photorealism and text; needs ~20 GB of RAM.
  sdxl   SDXL 1.0 base fp16 + fp16-fix VAE (tag-like prompts, <=77 tokens). Lightest (~7 GB),
                   works everywhere; "high" quality adds an upscale x1.5 + img2img refine pass.
  Any other value is treated as a Hugging Face repo id of an SDXL-format model.
Request field `quality`: "fast" (default) | "high" (more steps / hires refine, slower).

VRAM strategy (env GPU_MODE=auto|split|swap):
  split: >=2 GPUs. llama-server pinned to GPU 0, diffusers on GPU 1. Both stay resident.
  swap : 1 GPU. Only one model on the GPU at a time; switched automatically per request
         (chat model process is stopped for image requests and restarted for chat requests).
"""
import asyncio
import base64
import gc
import io
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
from contextlib import asynccontextmanager, nullcontext

import httpx
import uvicorn
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

# ---------------------------------------------------------------- config
API_KEY = os.environ.get("API_KEY", "").strip()
PORT = int(os.environ.get("PORT", "8000"))
LLAMA_PORT = int(os.environ.get("LLAMA_PORT", "8081"))
LLAMA_BIN = os.environ.get("LLAMA_SERVER_BIN", "llama-server")
CHAT_MODEL = os.environ.get("CHAT_MODEL", "")      # path to .gguf
CHAT_MMPROJ = os.environ.get("CHAT_MMPROJ", "")    # path to mmproj .gguf
CHAT_CTX = int(os.environ.get("CHAT_CTX", "8192"))
CHAT_NAME = os.environ.get("CHAT_NAME", "qwen3-vl")
LLAMA_EXTRA = os.environ.get("LLAMA_EXTRA_ARGS", "")  # e.g. "--image-max-tokens 1024"
IMAGE_MODEL = os.environ.get("IMAGE_MODEL", "klein").strip() or "klein"
IMAGE_DTYPE = os.environ.get("IMAGE_DTYPE", "auto").lower()  # auto | fp16 | bf16
IMAGE_VAE = os.environ.get("IMAGE_VAE", "madebyollin/sdxl-vae-fp16-fix")
IMAGE_KEEP_CPU = os.environ.get("IMAGE_KEEP_CPU", "0") == "1"  # swap mode: park pipe in RAM
GPU_MODE = os.environ.get("GPU_MODE", "auto")
LOG_DIR = os.environ.get("LOG_DIR", ".")
MAX_PIXELS = int(os.environ.get("MAX_IMAGE_PIXELS", str(1536 * 1536)))


def gpu_count() -> int:
    try:
        out = subprocess.run(["nvidia-smi", "-L"], capture_output=True, text=True, timeout=15).stdout
        return sum(1 for l in out.splitlines() if l.startswith("GPU "))
    except Exception:
        return 0


N_GPUS = gpu_count()
MODE = GPU_MODE if GPU_MODE in ("split", "swap") else ("split" if N_GPUS >= 2 else "swap")
IMG_DEVICE = "cuda:1" if MODE == "split" else "cuda:0"


# ---------------------------------------------------------------- image model registry
# kind: sdxl | flux2 | zimage.  offload: weights live in RAM and move to the GPU per component
# (needed to fit 16 GB). distilled: guidance is fixed, client steps/guidance are clamped.
# steps/high_steps: default step counts for quality fast/high. refine: hires img2img pass in "high".
IMAGE_MODELS = {
    "klein": dict(
        repo="black-forest-labs/FLUX.2-klein-4B", kind="flux2", dtype="bf16", offload=True,
        distilled=True, steps=4, high_steps=8, guidance=1.0, max_steps=12, max_pixels=1280 * 1280,
        refine=False, prompt_style="natural", max_prompt_words=120,
        label="FLUX.2 klein 4B (Apache 2.0)"),
    "zimage": dict(
        repo="Tongyi-MAI/Z-Image-Turbo", kind="zimage", dtype="bf16", offload=True,
        distilled=True, steps=8, high_steps=10, guidance=0.0, max_steps=12, max_pixels=1280 * 1280,
        refine=False, prompt_style="natural", max_prompt_words=100,
        label="Z-Image Turbo 6B (Apache 2.0)"),
    "sdxl": dict(
        repo="stabilityai/stable-diffusion-xl-base-1.0", kind="sdxl", dtype="fp16", offload=False,
        distilled=False, steps=28, high_steps=32, guidance=5.5, max_steps=60, max_pixels=1536 * 1536,
        refine=True, prompt_style="tags", max_prompt_words=55,
        label="SDXL 1.0 base (OpenRAIL++-M)"),
}
IMAGE_MODELS["flux2-klein"] = IMAGE_MODELS["klein"]
IMAGE_MODELS["z-image"] = IMAGE_MODELS["zimage"]


def resolve_image_model(name: str) -> dict:
    spec = IMAGE_MODELS.get(name.lower())
    if spec is None:  # custom SDXL-format repo id
        spec = dict(IMAGE_MODELS["sdxl"], repo=name, label=name)
    return spec


IMG = resolve_image_model(IMAGE_MODEL)
IMG_ID = IMAGE_MODEL if IMAGE_MODEL.lower() in IMAGE_MODELS else "custom"


def log(*a):
    print(time.strftime("[%H:%M:%S]"), *a, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- auth
def require_key(request: Request):
    h = request.headers.get("authorization", "")
    tok = h[7:].strip() if h.lower().startswith("bearer ") else ""
    if not API_KEY or not secrets.compare_digest(tok.encode(), API_KEY.encode()):
        raise HTTPException(status_code=401, detail="invalid api key")


# ---------------------------------------------------------------- GPU manager
class Gpu:
    def __init__(self):
        self.proc = None            # llama-server subprocess
        self.pipe = None            # diffusers pipeline
        self.pipe_on_gpu = False
        self.refiner = None
        self.offloaded = False
        self.state_lock = asyncio.Lock()   # guards load/unload transitions
        # swap mode: one request at a time uses the GPU (held for the whole stream)
        self.gpu_lock = asyncio.Lock()
        self.img_lock = asyncio.Lock()
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(600.0, connect=10.0))

    # ---- chat model process
    def llama_alive(self):
        return self.proc is not None and self.proc.poll() is None

    async def start_llama(self):
        if self.llama_alive():
            return
        if not CHAT_MODEL or not os.path.exists(CHAT_MODEL):
            raise HTTPException(500, f"CHAT_MODEL not found: {CHAT_MODEL!r}")
        cmd = [LLAMA_BIN, "-m", CHAT_MODEL, "-c", str(CHAT_CTX), "-ngl", "99",
               "--host", "127.0.0.1", "--port", str(LLAMA_PORT), "-np", "1", "--jinja",
               "--alias", CHAT_NAME]
        if CHAT_MMPROJ and os.path.exists(CHAT_MMPROJ):
            cmd += ["--mmproj", CHAT_MMPROJ]
        if LLAMA_EXTRA:
            cmd += LLAMA_EXTRA.split()
        env = dict(os.environ)
        if MODE == "split":
            env["CUDA_VISIBLE_DEVICES"] = "0"
        log("starting llama-server:", " ".join(cmd))
        logf = open(os.path.join(LOG_DIR, "llama-server.log"), "ab")
        self.proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT, env=env)
        t0 = time.time()
        while time.time() - t0 < 600:
            if self.proc.poll() is not None:
                raise HTTPException(500, "llama-server exited, see llama-server.log")
            try:
                r = await self.http.get(f"http://127.0.0.1:{LLAMA_PORT}/health", timeout=5)
                if r.status_code == 200:
                    log(f"llama-server ready in {time.time()-t0:.0f}s")
                    return
            except Exception:
                pass
            await asyncio.sleep(1.5)
        self.stop_llama()
        raise HTTPException(500, "llama-server start timeout")

    def stop_llama(self):
        if self.proc is not None:
            log("stopping llama-server")
            try:
                self.proc.terminate()
                self.proc.wait(timeout=20)
            except Exception:
                self.proc.kill()
                self.proc.wait()
            self.proc = None

    # ---- image pipeline
    def _dtype(self):
        import torch
        want = IMAGE_DTYPE if IMAGE_DTYPE in ("fp16", "bf16") else IMG["dtype"]
        # T4/P100 have no native bf16: PyTorch emulates it (slower but numerically safe)
        return torch.float16 if want == "fp16" else torch.bfloat16

    def _load_pipe_sync(self):
        import torch
        dtype = self._dtype()
        repo = IMG["repo"]
        log("loading image model", repo, "kind", IMG["kind"], "dtype", dtype)
        if IMG["kind"] == "sdxl":
            from diffusers import AutoencoderKL, DPMSolverMultistepScheduler, StableDiffusionXLPipeline
            kw = dict(torch_dtype=dtype, use_safetensors=True)
            try:  # stock SDXL VAE gives black images in fp16: use the fp16-fix VAE
                kw["vae"] = AutoencoderKL.from_pretrained(IMAGE_VAE, torch_dtype=dtype)
            except Exception as e:
                log("VAE load failed, using the model's own VAE:", e)
            try:
                pipe = StableDiffusionXLPipeline.from_pretrained(repo, variant="fp16", **kw)
            except Exception:
                pipe = StableDiffusionXLPipeline.from_pretrained(repo, **kw)
            pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                pipe.scheduler.config, algorithm_type="sde-dpmsolver++", use_karras_sigmas=True)
        else:
            from diffusers import DiffusionPipeline
            pipe = DiffusionPipeline.from_pretrained(repo, torch_dtype=dtype)
        pipe.set_progress_bar_config(disable=True)
        try:
            pipe.vae.enable_tiling()  # keeps VAE decode memory low for big images
        except Exception:
            pass
        self.pipe = pipe
        self.refiner = None

    def _refiner_sync(self):
        """img2img pipeline sharing all weights with the base pipe (SDXL only)."""
        if self.refiner is None:
            from diffusers import StableDiffusionXLImg2ImgPipeline
            self.refiner = StableDiffusionXLImg2ImgPipeline.from_pipe(self.pipe)
            self.refiner.set_progress_bar_config(disable=True)
        return self.refiner

    def _enable_offload(self):
        try:
            self.pipe.enable_model_cpu_offload(device=IMG_DEVICE)
        except TypeError:
            self.pipe.enable_model_cpu_offload(gpu_id=int(IMG_DEVICE.split(":")[1]))

    def _pipe_to_gpu_sync(self):
        if self.pipe is None:
            self._load_pipe_sync()
            self.offloaded = False
        if IMG["offload"]:
            if not self.offloaded:
                self._enable_offload()
                self.offloaded = True
            self.pipe_on_gpu = True  # components visit the GPU only while running
        elif not self.pipe_on_gpu:
            self.pipe.to(IMG_DEVICE)
            self.pipe_on_gpu = True

    def _free_pipe_sync(self):
        import torch
        if self.pipe is not None:
            if IMG["offload"]:
                try:
                    self.pipe.maybe_free_model_hooks()  # weights stay in RAM, VRAM is released
                except Exception:
                    pass
            elif IMAGE_KEEP_CPU and MODE == "swap":
                self.pipe.to("cpu")
            else:
                self.pipe = None
                self.refiner = None
            self.pipe_on_gpu = False
        gc.collect()
        torch.cuda.empty_cache()

    async def ensure_chat(self):
        async with self.state_lock:
            if MODE == "swap" and self.pipe_on_gpu:
                await asyncio.to_thread(self._free_pipe_sync)
            await self.start_llama()

    async def ensure_image(self):
        async with self.state_lock:
            if MODE == "swap" and self.llama_alive():
                await asyncio.to_thread(self.stop_llama)
                await asyncio.sleep(2)  # let the driver release VRAM
            await asyncio.to_thread(self._pipe_to_gpu_sync)

    def chat_guard(self):
        return self.gpu_lock if MODE == "swap" else nullcontext()

    def image_guard(self):
        return self.gpu_lock if MODE == "swap" else self.img_lock


gpu = Gpu()


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not API_KEY:
        raise RuntimeError("Set the API_KEY environment variable")
    log(f"GPUs={N_GPUS} mode={MODE} image_device={IMG_DEVICE}")

    async def prewarm():
        try:
            await gpu.ensure_chat()
        except Exception as e:
            log("prewarm failed:", e)
    asyncio.create_task(prewarm())
    yield
    gpu.stop_llama()
    await gpu.http.aclose()


app = FastAPI(title="Vision Chat cloud", lifespan=lifespan)


# ---------------------------------------------------------------- routes
@app.get("/health")
async def health():
    state = "image" if gpu.pipe_on_gpu else ("chat" if gpu.llama_alive() else "idle")
    return {"status": "ok", "mode": MODE, "gpus": N_GPUS, "gpu_state": state,
            "chat_model": CHAT_NAME, "image_model": IMG_ID, "image_repo": IMG["repo"]}


def image_info(key: str, spec: dict) -> dict:
    return {"id": key, "label": spec["label"], "repo": spec["repo"], "kind": spec["kind"],
            "prompt_style": spec["prompt_style"], "max_prompt_words": spec["max_prompt_words"],
            "default_steps": spec["steps"], "high_steps": spec["high_steps"],
            "default_guidance": spec["guidance"], "distilled": spec["distilled"],
            "supports_negative_prompt": spec["kind"] == "sdxl",
            "max_pixels": min(spec["max_pixels"], MAX_PIXELS),
            "qualities": ["fast", "high"], "high_refine": spec["refine"]}


@app.get("/v1/models", dependencies=[Depends(require_key)])
async def models():
    img = image_info(IMG_ID, IMG)
    return {"object": "list", "data": [
        {"id": CHAT_NAME, "object": "model", "owned_by": "local"},
        {"id": "image", "object": "model", "owned_by": "local", **img}],
        "image": img,
        "available_image_models": [k for k in IMAGE_MODELS if "-" not in k]}


def _err(status, msg):
    return JSONResponse({"error": {"message": msg, "type": "server_error"}}, status_code=status)


@app.post("/v1/chat/completions", dependencies=[Depends(require_key)])
async def chat(request: Request):
    try:
        body = await request.json()
    except Exception:
        return _err(400, "invalid JSON")
    body["model"] = CHAT_NAME
    stream = bool(body.get("stream"))
    url = f"http://127.0.0.1:{LLAMA_PORT}/v1/chat/completions"

    if not stream:
        async with gpu.chat_guard():
            try:
                await gpu.ensure_chat()
                r = await gpu.http.post(url, json=body)
            except HTTPException as e:
                return _err(e.status_code, str(e.detail))
            except Exception as e:
                return _err(502, f"chat backend error: {e}")
        return JSONResponse(r.json() if r.content else {}, status_code=r.status_code)

    async def gen():
        async with gpu.chat_guard():
            try:
                await gpu.ensure_chat()
                async with gpu.http.stream("POST", url, json=body) as r:
                    if r.status_code != 200:
                        msg = (await r.aread()).decode("utf-8", "replace")[:500]
                        yield f"data: {json.dumps({'error': {'message': msg}})}\n\n".encode()
                        yield b"data: [DONE]\n\n"
                        return
                    async for chunk in r.aiter_raw():
                        yield chunk
            except HTTPException as e:
                yield f"data: {json.dumps({'error': {'message': str(e.detail)}})}\n\n".encode()
                yield b"data: [DONE]\n\n"
            except Exception as e:
                yield f"data: {json.dumps({'error': {'message': str(e)}})}\n\n".encode()
                yield b"data: [DONE]\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


class ImageReq(BaseModel):
    prompt: str
    negative_prompt: str = ""
    width: int = 1024
    height: int = 1024
    steps: int | None = Field(None, ge=1, le=60)       # None = model default
    guidance: float | None = Field(None, ge=0.0, le=20.0)  # None = model default
    seed: int = -1          # explicit int; -1 = random
    n: int = Field(1, ge=1, le=4)
    quality: str = "fast"   # "fast" | "high" (optional, old clients omit it)
    model: str | None = None
    response_format: str | None = None  # ignored: always b64_json


def _fit(w, h, max_pixels):
    w = max(256, min(2048, w)) // 8 * 8
    h = max(256, min(2048, h)) // 8 * 8
    while w * h > max_pixels:  # keep memory/time bounded, preserve aspect
        w, h = max(256, (w * 9 // 10) // 8 * 8), max(256, (h * 9 // 10) // 8 * 8)
    return w, h


def _is_blank(img) -> bool:
    ex = img.convert("RGB").getextrema()
    return all(hi - lo < 2 for lo, hi in ex)


def _generate_sync(req: ImageReq):
    import torch
    from PIL import Image
    high = req.quality.lower() == "high"
    kind = IMG["kind"]
    max_px = min(IMG["max_pixels"], MAX_PIXELS)
    refine = high and IMG["refine"]
    # hires fix: render the base at <=1024-ish, then upscale x1.5 and refine at the final size
    w, h = _fit(req.width, req.height, max_px)
    if refine:
        scale = 1.5
        bw, bh = _fit(int(w / scale), int(h / scale), 1024 * 1024)
        bw, bh = _fit(bw, bh, 1024 * 1024)
        if bw * bh < 640 * 640:  # tiny request: no point refining, just render at that size
            refine = False
        else:
            fw, fh = _fit(int(bw * scale), int(bh * scale), max_px)
            fw, fh = fw // 8 * 8, fh // 8 * 8
            w, h = bw, bh
    steps = req.steps or (IMG["high_steps"] if high else IMG["steps"])
    guidance = req.guidance if req.guidance is not None else IMG["guidance"]
    if IMG["distilled"]:  # distilled models break with CFG / many steps: ignore client values
        steps = min(max(steps, 1), IMG["max_steps"])
        guidance = IMG["guidance"]
        if req.steps is None or req.steps > IMG["max_steps"]:
            steps = IMG["high_steps"] if high else IMG["steps"]
    seed = req.seed if req.seed >= 0 else int.from_bytes(os.urandom(4), "little")
    gdev = IMG_DEVICE if not IMG["offload"] else "cpu"
    out, seeds = [], []
    for i in range(req.n):
        s = (seed + i) % (2**32)
        g = torch.Generator(device=gdev).manual_seed(s)
        kw = dict(prompt=req.prompt, width=w, height=h, num_inference_steps=steps,
                  guidance_scale=guidance, generator=g)
        if kind == "sdxl":
            kw["negative_prompt"] = req.negative_prompt or None
        img = gpu.pipe(**kw).images[0]
        if _is_blank(img):
            raise RuntimeError("the model returned a blank image (fp16 overflow?). "
                               "Try IMAGE_DTYPE=bf16 or IMAGE_MODEL=sdxl")
        if refine:
            ref = gpu._refiner_sync()
            up = img.resize((fw, fh), Image.LANCZOS)
            g2 = torch.Generator(device=gdev).manual_seed(s)
            # strength 0.35: keeps the composition, repaints fine detail (hands, faces, texture)
            img = ref(prompt=req.prompt, negative_prompt=req.negative_prompt or None, image=up,
                      strength=0.35, num_inference_steps=max(steps, 24),
                      guidance_scale=guidance, generator=g2).images[0]
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        out.append(base64.b64encode(buf.getvalue()).decode())
        seeds.append(s)
    return out, seeds, img.width, img.height, steps, refine


@app.post("/v1/images/generations", dependencies=[Depends(require_key)])
async def images(req: ImageReq):
    async with gpu.image_guard():
        try:
            await gpu.ensure_image()
            b64s, seeds, w, h, steps, refined = await asyncio.to_thread(_generate_sync, req)
        except HTTPException as e:
            return _err(e.status_code, str(e.detail))
        except Exception as e:
            log("image error:", repr(e))
            return _err(500, f"image generation failed: {e}")
    return {"created": int(time.time()),
            "data": [{"b64_json": b, "seed": s} for b, s in zip(b64s, seeds)],
            "width": w, "height": h, "model": IMG_ID, "steps": steps,
            "quality": "high" if req.quality.lower() == "high" else "fast", "refined": refined}


if __name__ == "__main__":
    if not API_KEY:
        sys.exit("Set the API_KEY environment variable")
    if shutil.which(LLAMA_BIN) is None and not os.path.exists(LLAMA_BIN):
        log("WARNING: llama-server binary not found:", LLAMA_BIN)
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="info", timeout_keep_alive=120)
