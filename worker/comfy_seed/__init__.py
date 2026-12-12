"""Small ComfyUI hook: identity belongs to this engine process, not the proxy."""

import json
import math
import os
import uuid
from functools import wraps
from pathlib import Path

from aiohttp import web
from comfy.model_patcher import CoreModelPatcher, ModelPatcherDynamic
from comfy.samplers import KSAMPLER

from server import PromptServer

from .image import NODE_CLASS_MAPPINGS as IMAGE_NODES
from .jobs import install
from .stop import install as install_stop
from .video import NODE_CLASS_MAPPINGS

ENGINE_SESSION_ID = str(uuid.uuid4())
WORKSPACE_ID = json.loads(
    (Path(os.environ["SEED_WORKSPACE"]) / ".seed/workspace.json").read_text()
)["workspace_id"]

# Loader nodes read weights from storage. Later, Comfy may move weights to the
# device inside a sampler, encoder or decoder, including after an idle unload.
LOADERS = {"UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly"}
SAMPLERS = frozenset({"KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced"})
SAMPLING_PROGRESS = None
EXECUTION_ACTIVITY = None
_RUNNING = {"prompt_id": None, "classes": {}}
_send_sync = PromptServer.instance.send_sync


def during(operation, phase):
    """Report the actual operation, restoring the enclosing node's phase on exit."""

    @wraps(operation)
    def run(*args, **kwargs):
        global EXECUTION_ACTIVITY
        previous = EXECUTION_ACTIVITY
        if not previous:
            return operation(*args, **kwargs)
        prompt_id = previous["prompt_id"]
        EXECUTION_ACTIVITY = {"prompt_id": prompt_id, "phase": phase}
        try:
            return operation(*args, **kwargs)
        finally:
            if EXECUTION_ACTIVITY and EXECUTION_ACTIVITY["prompt_id"] == prompt_id:
                EXECUTION_ACTIVITY = previous

    return run


# Resident weights bypass the patcher's load. CFGGuider calls sampler.sample
# after prepare_sampling and process_conds, before the first completed step.
CoreModelPatcher.load = during(CoreModelPatcher.load, "loading")
ModelPatcherDynamic.load = during(ModelPatcherDynamic.load, "loading")
KSAMPLER.sample = during(KSAMPLER.sample, "generating")


def node_classes(prompt_id):
    """Map node IDs to class names for the running prompt. Reads ComfyUI's own queue copy."""
    try:
        running, _ = PromptServer.instance.prompt_queue.get_current_queue_volatile()
        for item in running:
            if item[1] == prompt_id and isinstance(item[2], dict):
                return {
                    str(key): str(node.get("class_type", ""))
                    for key, node in item[2].items()
                    if isinstance(node, dict)
                }
    except Exception:
        pass
    return {}


def finishing_class(name):
    return "Decode" in name or name.startswith("Save") or name in ("SeedVideoSave", "CreateVideo")


def node_class(data):
    classes = _RUNNING["classes"]
    for key in (data.get("node"), data.get("display_node")):
        if key is None:
            continue
        key = str(key)
        if key in classes:
            return classes[key]
        if key.split(".")[0] in classes:
            return classes[key.split(".")[0]]
    return ""


def send_with_progress(event, data, sid=None):
    global SAMPLING_PROGRESS, EXECUTION_ACTIVITY
    try:
        if event == "execution_start" and isinstance(data, dict):
            prompt_id = data.get("prompt_id")
            _RUNNING.update(prompt_id=prompt_id, classes=node_classes(prompt_id))
            SAMPLING_PROGRESS = None
            EXECUTION_ACTIVITY = None
        elif event == "executing" and isinstance(data, dict):
            prompt_id = data.get("prompt_id")
            if data.get("node") is None:
                EXECUTION_ACTIVITY = None
            else:
                if prompt_id != _RUNNING["prompt_id"]:
                    _RUNNING.update(prompt_id=prompt_id, classes=node_classes(prompt_id))
                name = node_class(data)
                if name in SAMPLERS:
                    SAMPLING_PROGRESS = None
                if finishing_class(name):
                    phase = "finishing"
                else:
                    phase = "loading" if name in LOADERS else None
                EXECUTION_ACTIVITY = {"prompt_id": prompt_id, "phase": phase}
        elif event == "progress" and isinstance(data, dict):
            value, total = data.get("value"), data.get("max")
            if (
                node_class(data) in SAMPLERS
                and isinstance(value, (int, float))
                and isinstance(total, (int, float))
                and math.isfinite(value)
                and math.isfinite(total)
                and total > 0
                and 0 <= value <= total
            ):
                EXECUTION_ACTIVITY = {"prompt_id": data.get("prompt_id"), "phase": "generating"}
                SAMPLING_PROGRESS = {
                    "prompt_id": data.get("prompt_id"),
                    "node": str(data.get("node")),
                    "percent": int(100 * value / total),
                }
    except Exception:
        pass  # Progress is advisory; never interfere with ComfyUI's own events.
    return _send_sync(event, data, sid)


PromptServer.instance.send_sync = send_with_progress


@PromptServer.instance.routes.get("/studio/session")
async def studio_session(request):
    return web.json_response(
        {
            "protocol_version": 2,
            "workspace_id": WORKSPACE_ID,
            "engine_session_id": ENGINE_SESSION_ID,
            "sampling_progress": SAMPLING_PROGRESS,
            "execution_activity": EXECUTION_ACTIVITY,
            "pid": os.getpid(),
            "terminal_error": getattr(PromptServer.instance, "seed_terminal_error", None),
        }
    )


NODE_CLASS_MAPPINGS.update(IMAGE_NODES)
NODE_DISPLAY_NAME_MAPPINGS = {}

install(PromptServer.instance, os.environ["SEED_WORKSPACE"], WORKSPACE_ID, ENGINE_SESSION_ID)
install_stop(PromptServer.instance, os.environ["SEED_WORKSPACE"], WORKSPACE_ID, ENGINE_SESSION_ID)
