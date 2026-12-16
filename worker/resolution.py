"""The checked-in resolution catalog and bounds for prepared worker inputs."""

import json
import os
from pathlib import Path

CATALOG = json.loads(Path(__file__).with_name("resolutions.json").read_text())


def size_choices(family):
    candidates = os.environ.get("SEED_QUALIFY_RESOLUTIONS") == "1"
    return [entry for entry in CATALOG[family] if entry["released"] or candidates]


def validate_canvas(family, width, height):
    if type(width) is int and type(height) is int:
        if family == "edit":
            area = max(p["area"] for p in size_choices(family))
            short, long = sorted((width, height))
            if (
                short >= 32
                and not (width % 32 or height % 32)
                and long <= 4 * (short + 32)
                and (width - 16) * (height - 16) <= area
            ):
                return
            raise ValueError("Unsupported edit canvas dimensions")
        for entry in size_choices(family):
            if (width, height) in (
                (entry["width"], entry["height"]),
                (entry["height"], entry["width"]),
            ):
                return
    raise ValueError("Unsupported canvas dimensions")
