"""Small ComfyUI hook: identity belongs to this engine process, not the proxy."""

import json
import math
import os
import uuid
from contextlib import suppress
from functools import wraps
from pathlib import Path

from aiohttp import web
from comfy.model_patcher import CoreModelPatcher, ModelPatcherDynamic
from comfy.patcher_extension import WrappersMP
from nodes import UNETLoader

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
LOADERS = {"SeedUNETLoader", "UNETLoader", "CLIPLoader", "VAELoader", "LoraLoaderModelOnly"}
SAMPLERS = frozenset({"KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced"})
SAMPLING_PROGRESS = None
EXECUTION_ACTIVITY = None
_RUNNING = {"prompt_id": None, "classes": {}}
_send_sync = PromptServer.instance.send_sync


OPERATION = None


def during(operation, phase):
    """Only the operation can raise. Both telemetry writes are plain assignments."""

    @wraps(operation)
    def run(*args, **kwargs):
        global OPERATION
        previous = OPERATION
        OPERATION = phase
        try:
            return operation(*args, **kwargs)
        finally:
            OPERATION = previous

    return run


# Comfy's ON_LOAD fires after load returns its weights. Neither patcher exposes
# a before-load callback. Resident weights bypass load entirely.
CoreModelPatcher.load = during(CoreModelPatcher.load, "loading")
ModelPatcherDynamic.load = during(ModelPatcherDynamic.load, "loading")


def sample(executor, *args, **kwargs):
    return executor(*args, **kwargs)


class SeedUNETLoader(UNETLoader):
    def load_unet(self, *args, **kwargs):
        result = super().load_unet(*args, **kwargs)
        # Native step events still report progress if registration fails.
        with suppress(Exception):
            result[0].add_wrapper_with_key(
                WrappersMP.SAMPLER_SAMPLE, "seed_progress", during(sample, "generating")
            )
        return result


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
    activity, operation = EXECUTION_ACTIVITY, OPERATION
    if activity and operation:
        activity = {**activity, "phase": operation}
    return web.json_response(
        {
            "protocol_version": 2,
            "workspace_id": WORKSPACE_ID,
            "engine_session_id": ENGINE_SESSION_ID,
            "sampling_progress": SAMPLING_PROGRESS,
            "execution_activity": activity,
            "pid": os.getpid(),
            "terminal_error": getattr(PromptServer.instance, "seed_terminal_error", None),
        }
    )


NODE_CLASS_MAPPINGS.update(IMAGE_NODES, SeedUNETLoader=SeedUNETLoader)
NODE_DISPLAY_NAME_MAPPINGS = {}

install(PromptServer.instance, os.environ["SEED_WORKSPACE"], WORKSPACE_ID, ENGINE_SESSION_ID)
install_stop(PromptServer.instance, os.environ["SEED_WORKSPACE"], WORKSPACE_ID, ENGINE_SESSION_ID)
