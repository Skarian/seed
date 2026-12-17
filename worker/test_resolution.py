"""Offline resolution guards: catalog gating, graph acceptance and loader bounds."""

import importlib.util
import sys
import types
from pathlib import Path

import pytest

from worker.resolution import (
    size_choices,
    validate_canvas,
)


def module_at(name, filename):
    spec = importlib.util.spec_from_file_location(
        name, Path(__file__).parent / "comfy_seed" / filename
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("flag", ["", "0", "true", "1"])
def test_approved_and_legacy_sizes_work_without_qualification(monkeypatch, flag):
    monkeypatch.setenv("SEED_QUALIFY_RESOLUTIONS", flag)
    assert [entry["id"] for entry in size_choices("image")] == [
        "image-480",
        "image-768",
        "2mp",
        "image-1440",
        "0.5mp",
        "1mp",
    ]
    assert [entry["id"] for entry in size_choices("video")] == ["480p", "768p"]
    assert [entry["id"] for entry in size_choices("edit")] == ["edit-4mp", "edit-9mp", "edit-16mp"]


@pytest.mark.parametrize(
    "family,width,height",
    [
        ("image", 1280, 720),
        ("image", 1920, 1080),
        ("image", 864, 480),
        ("image", 1344, 768),
        ("image", 2560, 1440),
        ("video", 864, 480),
        ("video", 1344, 768),
    ],
)
def test_catalog_canvases_and_transposes(monkeypatch, family, width, height):
    for flag in ("0", "1"):
        monkeypatch.setenv("SEED_QUALIFY_RESOLUTIONS", flag)
        for dimensions in ((width, height), (height, width)):
            validate_canvas(family, *dimensions)
    for dimensions in (
        (width + 32, height),
        (True, height),
        (float(width), height),
        (None, height),
    ):
        with pytest.raises(ValueError):
            validate_canvas(family, *dimensions)


@pytest.mark.parametrize("count", [0, 1, 2, 10, 16, 17])
def test_edit_inputs(tmp_path, monkeypatch, count):
    adapters = module_at("seed_resolution_adapters", "adapters.py")
    monkeypatch.setenv("SEED_WORKER_CLASS", "image")
    inputs = {"width": 2048, "height": 2048}
    graph = {"4": {"class_type": "MiniMaxH3ImageConditioning", "inputs": inputs}}
    for i in range(count):
        graph[str(100 + i)] = {"class_type": "LoadImage"}
        inputs[f"images.image_{i + 1}"] = [str(100 + i), 0]
    if 1 <= count <= 16:
        from worker.test_engine_jobs import install_adapters

        root = tmp_path / "volume"
        selections = install_adapters(tmp_path, routes=["edit"])
        graph["30"] = {
            "class_type": "LoraLoaderModelOnly",
            "inputs": {"lora_name": selections[0]["filename"], "strength_model": 0},
        }
        adapters.validate_adapters(root, graph, selections, "edit")
        with pytest.raises(ValueError, match="chain"):
            adapters.validate_adapters(root, graph, [], "edit")
        del graph["30"]
        inputs["images.image_1"] = ["999", 0]
    with pytest.raises(ValueError):
        adapters.validate_adapters(tmp_path, graph, [], "edit")


def test_edit_canvas(monkeypatch):
    monkeypatch.setenv("SEED_QUALIFY_RESOLUTIONS", "0")
    validate_canvas("edit", 2912, 1440)
    validate_canvas("edit", 3072, 3072)
    validate_canvas("edit", 4096, 4096)
    for dims in [(4160, 4160), (512, 513), (32, 512), (0, 0)]:
        with pytest.raises(ValueError):
            validate_canvas("edit", *dims)


@pytest.mark.asyncio
@pytest.mark.parametrize("flag", ["", "1"])
@pytest.mark.parametrize(
    "route,kind,width,height",
    [
        ("image", "EmptyLatentImage", 1920, 1080),
        ("fl", "MiniMaxH3ImageToVideo", 864, 480),
        ("ref", "MiniMaxH3ReferenceToVideo", 480, 864),
    ],
)
async def test_worker_accepts_approved_but_rejects_arbitrary_canvases_before_acceptance(
    tmp_path, monkeypatch, route, kind, width, height, flag
):
    import uuid

    from worker import spool
    from worker.test_engine_jobs import HEADERS, engine, high_graph, request_for

    monkeypatch.setenv("SEED_WORKER_CLASS", "")
    client, queue, _, _ = await engine(tmp_path, monkeypatch)
    try:
        for changed, accepted in [(True, False), (False, True)]:
            monkeypatch.setenv("SEED_QUALIFY_RESOLUTIONS", flag)
            job_id = str(uuid.uuid4())
            body = (
                request_for(job_id)
                if route == "image"
                else {"prompt_id": job_id, "prompt": high_graph(job_id, [])}
            )
            body["route"] = route
            body["prompt"]["6"] = {
                "class_type": kind,
                "inputs": {"width": width + (32 if changed else 0), "height": height},
            }
            response = await client.post("/studio/prompt", json=body, headers=HEADERS)
            assert response.status == (200 if accepted else 422)
            record = spool.read_record(spool.job_directory(tmp_path / "volume", job_id))
            assert (record is not None) == accepted
        assert queue.put_count == 1
    finally:
        await client.close()


@pytest.mark.parametrize(
    "width,height,flag", [(1920, 1080, "0"), (2560, 1440, "0"), (1280, 720, "1"), (896, 480, "1")]
)
def test_native_export_rejects_image_only_and_unknown_dimensions(
    tmp_path, monkeypatch, width, height, flag
):
    from worker.test_video_export import Pixels

    monkeypatch.setenv("SEED_QUALIFY_RESOLUTIONS", flag)
    utils = types.ModuleType("comfy.utils")
    for name, value in {
        "folder_paths": types.SimpleNamespace(get_output_directory=lambda: str(tmp_path)),
        "numpy": types.ModuleType("numpy"),
        "torch": types.ModuleType("torch"),
        "comfy": types.SimpleNamespace(utils=utils),
        "comfy.utils": utils,
    }.items():
        monkeypatch.setitem(sys.modules, name, value)
    module = module_at("seed_resolution_video", "video.py")
    with pytest.raises(ValueError, match="canvas dimensions"):
        module.SeedVideoSave().save(
            Pixels(124, height, width),
            {},
            5,
            "seed/job/video",
            "silent",
            export_version="native-v1",
        )
    assert not (tmp_path / "seed").exists()
