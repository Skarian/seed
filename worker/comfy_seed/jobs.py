"""Session-checked native Comfy submission and terminal-history persistence."""

import asyncio
import hashlib
import json
import logging
import os
from collections import namedtuple
from pathlib import Path

import execution
import folder_paths
from aiohttp import web

from worker.profile import (
    hardware_capabilities,
    hardware_profile,
    identity,
    installed_loras,
    worker_class,
)

from .adapters import validate_adapters
from .spool import atomic, job_directory, read_record
from .telemetry import Measurement


def video_capabilities(profile):
    """The profile's model files and the native Kitchen and Sol attention."""
    if profile is None:
        return {
            "ready": False,
            "quality": {"high": False},
            "native_export": True,
            "profile_revision": "h3-quality-v1",
        }
    models = profile["models"]
    required = {
        "diffusion_models": [models["video"].format(route=route) for route in ("fl", "ref")],
        "text_encoders": [models["text_encoder"]],
        "vae": [models["video_vae"], models["audio_vae"]],
    }
    base = all(
        all(name in folder_paths.get_filename_list(category) for name in names)
        for category, names in required.items()
    )
    native = False
    try:
        import comfy_kitchen as ck
        import nodes
        import torch
        from comfy.ldm.modules import attention

        native = (
            all(
                name in nodes.NODE_CLASS_MAPPINGS
                for name in ("ModelAttentionBackend", "BlockSparseAttention", "MiniMaxH3SigmaShift")
            )
            and attention.COMFY_KITCHEN_INT8_ATTENTION_IS_AVAILABLE
            and torch.cuda.is_available()
            and ck.sol_attn_is_available(torch.device("cuda"))
        )
    except (ImportError, AttributeError, RuntimeError):
        pass
    return {
        "ready": base,
        "quality": {"high": bool(base and native)},
        "native_export": True,
        "profile_revision": "h3-quality-v1",
    }


def output_spec(graph, job_id):
    node = graph.get("14", {})
    kind = node.get("class_type")
    if kind == "SeedVideoSave":
        result, prefix = ("14", "videos", ".mp4", "video/mp4", 1), "/video"
    else:
        node = graph.get("9", {})
        if node.get("class_type") != "SaveImage":
            raise ValueError("Invalid output")
        result, prefix = ("9", "images", ".png", "image/png", 1), "/image"
    if node.get("inputs", {}).get("filename_prefix") != "seed/" + job_id + prefix:
        raise ValueError("Invalid output location")
    return result


def install(server, workspace, workspace_id, engine_id):
    lock = asyncio.Lock()
    server.seed_terminal_error = None
    original_done = server.prompt_queue.task_done
    measurements = {}
    original_send = getattr(server, "send_sync", None)
    if original_send:

        def send(event, data, sid=None):
            if event == "execution_start" and isinstance(data, dict):
                job_id = data.get("prompt_id")
                try:
                    directory = job_directory(workspace, job_id)
                    if read_record(directory) and job_id not in measurements:
                        measurements[job_id] = Measurement(directory)
                except Exception:
                    logging.exception("seed telemetry unavailable")
            return original_send(event, data, sid)

        server.send_sync = send

    @server.routes.get("/studio/capabilities")
    async def capabilities(request):
        required = {
            "diffusion_models": "krea2_turbo_int8_convrot.safetensors",
            "text_encoders": "qwen3vl_4b_fp8_scaled.safetensors",
            "vae": "qwen_image_vae.safetensors",
        }
        image_ready = all(
            name in folder_paths.get_filename_list(category) for category, name in required.items()
        )
        role = worker_class()
        hardware = hardware_capabilities(role)
        video = video_capabilities(
            hardware_profile(hardware["devices"][0]["name"]) if hardware["devices"] else None
        )
        images, videos = role in ("image", "all"), role in ("video", "all")
        video_ready = video["ready"] and video["quality"]["high"]
        model_ready = image_ready if images else video_ready if videos else False
        import nodes

        qwen_ready = (
            images
            and all(
                name in folder_paths.get_filename_list(category)
                for category, name in {
                    "diffusion_models": "qwen_image_2.1_int8_convrot.safetensors",
                    "text_encoders": "qwen3vl_8b_int8_convrot.safetensors",
                    "vae": "qwen_image_2.1_vae_bf16.safetensors",
                }.items()
            )
            and all(
                n in nodes.NODE_CLASS_MAPPINGS
                for n in ("TextEncodeQwenImage21", "QwenImage21Cache", "SeedLoadEditImage")
            )
        )
        workflows = (
            (["text-to-image"] + (["image-to-image"] if qwen_ready else [])) if images else []
        )
        if role == "video" or role == "all" and video_ready:
            workflows += ["text-to-video", "reference-to-video"]
        return web.json_response(
            {
                **identity(),
                "workspace_id": workspace_id,
                "engine_session_id": engine_id,
                "workflows": workflows,
                "ready": bool(hardware["ready"] and model_ready and not server.seed_terminal_error),
                "hardware": hardware,
                "terminal_error": server.seed_terminal_error,
                "installed_loras": installed_loras(workspace),
                "video": {
                    "ready": hardware["ready"] and videos and video["ready"],
                    "quality": {"high": hardware["ready"] and videos and video["quality"]["high"]},
                    "native_export": True,
                    "profile_revision": "h3-quality-v1",
                },
                "revision": "seed-pool-v1",
            }
        )

    def terminal(item_id, history_result, status, process_item=None):
        # Capture the job while native execution still owns it.
        with server.prompt_queue.mutex:
            prompt = server.prompt_queue.currently_running[item_id]
            job_id = prompt[3].get("seed_job_id")
        measurement = measurements.pop(job_id, None)
        if measurement:
            try:
                measurement.finish(getattr(status, "messages", []) or [])
            except Exception:
                logging.exception("seed telemetry finalization unavailable")
        if not job_id:
            return original_done(item_id, history_result, status, process_item)
        try:
            directory = job_directory(workspace, job_id)
            record = read_record(directory)
            if not record or record["submission"]["engine_session_id"] != engine_id:
                raise ValueError("Terminal submission identity is missing or changed")
            success = (
                status is not None
                and status.status_str == "success"
                and status.completed
                and not (directory / "cancel.json").exists()
            )
            outputs = []
            if success:
                root = Path(folder_paths.get_output_directory()).resolve()
                expected = root / "seed" / job_id
                node_id, field, suffix, mime, count = output_spec(
                    record["submission"]["graph"], job_id
                )
                seen = set()
                for entry in history_result.get("outputs", {}).get(node_id, {}).get(field, []):
                    file = (root / entry.get("subfolder", "") / entry["filename"]).resolve()
                    if (
                        entry.get("type") != "output"
                        or not file.is_relative_to(expected)
                        or file.suffix != suffix
                        or file in seen
                    ):
                        raise ValueError("Unexpected output")
                    seen.add(file)
                    with open(file, "r+b") as handle:
                        os.fsync(handle.fileno())
                        digest = hashlib.file_digest(handle, "sha256").hexdigest()
                    if os.name != "nt":
                        fd = os.open(file.parent, os.O_RDONLY)
                        try:
                            os.fsync(fd)
                        finally:
                            os.close(fd)
                    outputs.append(
                        {
                            "id": str(len(outputs)),
                            "path": str(file.relative_to(root)),
                            "size": file.stat().st_size,
                            "sha256": digest,
                            "mime_type": mime,
                        }
                    )
                if len(outputs) != count:
                    raise ValueError("Incomplete output set")
            atomic(
                directory / "manifest.json",
                {
                    "job_id": job_id,
                    "workspace_id": workspace_id,
                    "engine_session_id": engine_id,
                    "prompt_id": job_id,
                    "state": "completed"
                    if success
                    else "cancelled"
                    if (directory / "cancel.json").exists()
                    else "failed",
                    "outputs": outputs,
                    "error": None
                    if success
                    else "Generation stopped before producing a complete output.",
                },
            )
        except Exception:
            # A missing terminal record is ambiguous, never falsely successful.
            server.seed_terminal_error = {
                "job_id": job_id,
                "message": (
                    "The engine could not persist the terminal output record. "
                    "Output recovery needs attention."
                ),
            }
            status = namedtuple("ExecutionStatus", "status_str completed messages")(
                "error", False, [["seed_persistence_error", server.seed_terminal_error]]
            )
            logging.exception("seed could not persist terminal output record")
        finally:
            # Native queue completion is observable by the coordinator. Publish it
            # only after the output manifest is durable or persistence is faulted.
            original_done(item_id, history_result, status, process_item)

    server.prompt_queue.task_done = terminal

    def guard(request):
        if request.headers.get("X-Studio-Engine-Session") != engine_id:
            raise web.HTTPConflict(
                text=json.dumps(
                    {"error": "Engine session changed before acceptance", "accepted": False}
                ),
                content_type="application/json",
            )

    @server.routes.post("/studio/prompt")
    async def submit(request):
        guard(request)
        if server.seed_terminal_error:
            return web.json_response(
                {"error": server.seed_terminal_error["message"], "accepted": False}, status=503
            )
        if getattr(server, "seed_stopping", False):
            return web.json_response(
                {"error": "The engine is stopping", "accepted": False}, status=409
            )
        body = await request.json()
        job_id = body["prompt_id"]
        graph = body["prompt"]
        directory = job_directory(workspace, job_id)
        digest = hashlib.sha256(
            json.dumps(
                {"graph": graph, "route": body.get("route"), "loras": body.get("loras", [])},
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        async with lock:
            existing = read_record(directory)
            if existing:
                if existing["submission"]["graph_digest"] != digest:
                    raise web.HTTPConflict()
                return web.json_response({"prompt_id": job_id, "already_recorded": True})
            try:
                route = body.get("route", "fl" if "14" in graph else "image")
                if (route in ("image", "image-edit")) != ("14" not in graph):
                    raise ValueError("Workflow route does not match output graph")
                if "preset" in body:
                    raise ValueError("Legacy presets are not supported")
                validate_adapters(workspace, graph, body.get("loras", []), route)
            except (ValueError, OSError, TypeError, KeyError):
                return web.json_response(
                    {
                        "error": "Selected adapters or workflow inputs are unavailable or changed",
                        "accepted": False,
                    },
                    status=422,
                )
            # Use native validation/queue, with the second readiness check after validation awaits.
            execution_graph = {
                key: {**node, "class_type": "SeedUNETLoader"}
                if isinstance(node, dict) and node.get("class_type") == "UNETLoader"
                else node
                for key, node in graph.items()
            }
            valid = await execution.validate_prompt(job_id, execution_graph, None)
            if getattr(server, "seed_stopping", False):
                return web.json_response(
                    {"error": "The engine is stopping", "accepted": False}, status=409
                )
            if not valid[0]:
                return web.json_response(
                    {
                        "error": "Workflow validation failed",
                        "accepted": False,
                        "node_errors": valid[3],
                    },
                    status=422,
                )
            running, pending = server.prompt_queue.get_current_queue()
            if running or pending:
                return web.json_response(
                    {"error": "Engine queue is not empty", "accepted": False}, status=409
                )
            try:
                output_spec(graph, job_id)
            except (ValueError, KeyError, TypeError):
                raise web.HTTPBadRequest() from None
            atomic(
                directory / "submission.json",
                {
                    "job_id": job_id,
                    "workspace_id": workspace_id,
                    "engine_session_id": engine_id,
                    "graph_digest": digest,
                    "graph": graph,
                    "route": route,
                    "loras": body.get("loras", []),
                },
            )
            number = server.number
            server.number += 1
            server.prompt_queue.put(
                (
                    number,
                    job_id,
                    execution_graph,
                    {"seed_job_id": job_id, "client_id": job_id},
                    valid[2],
                    {},
                )
            )
            return web.json_response({"prompt_id": job_id})

    @server.routes.post("/studio/cancel")
    async def cancel(request):
        guard(request)
        job_id = (await request.json())["job_id"]
        directory = job_directory(workspace, job_id)
        record = read_record(directory)
        if not record or record["submission"]["engine_session_id"] != engine_id:
            raise web.HTTPConflict()
        if "manifest" in record:
            return web.json_response({"cancel_requested": False})
        atomic(directory / "cancel.json", {"requested": True})
        queue = server.prompt_queue
        removed = queue.delete_queue_item(lambda item: item[1] == job_id)
        if removed:
            atomic(
                directory / "manifest.json",
                {
                    "job_id": job_id,
                    "workspace_id": workspace_id,
                    "engine_session_id": engine_id,
                    "prompt_id": job_id,
                    "state": "cancelled",
                    "outputs": [],
                    "error": None,
                },
            )
        else:
            queue.interrupt_if_running(job_id)
        return web.json_response({"cancel_requested": True})
