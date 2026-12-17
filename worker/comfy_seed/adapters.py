"""Validate job inputs that come from outside the graph builder."""

import json
import math
from pathlib import Path

from worker.profile import installed_loras, worker_class
from worker.resolution import validate_canvas


def validate_adapters(workspace, graph, selections, route):
    if route not in ("image", "image-edit", "fl", "ref"):
        raise ValueError("Unknown workflow route")
    role = worker_class()
    if role in ("image", "video") and (role == "image") != (route in ("image", "image-edit")):
        raise ValueError("Workflow does not belong to this worker class")
    if not isinstance(selections, list) or len(selections) > 3:
        raise ValueError("Select up to three installed adapters")
    chain = {
        node["inputs"].get("lora_name"): node["inputs"].get("strength_model")
        for node in graph.values()
        if node.get("class_type", "").startswith("LoraLoader")
    }
    if route == "image-edit" and (selections or chain):
        raise ValueError("Image editing does not support adapters in this release")
    canvas = graph.get("4" if route == "image-edit" else "6", {})
    kind = {
        "image": "EmptyLatentImage",
        "image-edit": "MiniMaxH3ImageConditioning",
        "fl": "MiniMaxH3ImageToVideo",
        "ref": "MiniMaxH3ReferenceToVideo",
    }[route]
    if canvas.get("class_type") != kind:
        raise ValueError("Invalid workflow canvas node")
    inputs = canvas.get("inputs", {})
    if route == "image-edit":
        images = {k: v for k, v in inputs.items() if k.startswith("images.")}
        if not 1 <= len(images) <= 16 or any(
            images.get(f"images.image_{i + 1}") != [str(i + 100), 0]
            or graph.get(str(i + 100), {}).get("class_type") != "LoadImage"
            for i in range(len(images))
        ):
            raise ValueError("Choose one to sixteen input images")
    validate_canvas(
        {"image": "image", "image-edit": "edit"}.get(route, "video"),
        inputs.get("width"),
        inputs.get("height"),
    )
    inventory = {entry["sha256"]: entry for entry in installed_loras(workspace)}
    root = Path(workspace).resolve()
    selected = {}
    for selection in selections:
        digest = selection.get("sha256")
        entry = inventory.get(digest)
        strength = selection.get("strength_model")
        if (
            not entry
            or entry["filename"] in selected
            or route not in entry["routes"]
            or selection.get("filename") != entry["filename"]
            or type(strength) not in (int, float)
            or not math.isfinite(strength)
            or not 0 <= strength <= 4
        ):
            raise ValueError("Adapter selection does not match this worker inventory")
        file = root / "ComfyUI/models/loras" / entry["filename"]
        if file.is_symlink() or not file.resolve().is_relative_to(root / "ComfyUI/models/loras"):
            raise ValueError("Adapter path changed")
        stat = file.stat()
        proof = json.loads((root / ".seed/adapters/assets" / (digest + ".json")).read_text())
        if proof != {"sha256": digest, "size": stat.st_size, "mtime_ns": stat.st_mtime_ns}:
            raise ValueError("Adapter file changed")
        selected[entry["filename"]] = strength
    if chain != selected:
        raise ValueError("Adapter chain does not match selected adapters")
