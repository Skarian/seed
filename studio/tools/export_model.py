"""Export the pinned, unmodified Anny model into a compact browser basis.

Install NAVER/anny at the commit in character/config.json, then run this script.
Macro interpolation is piecewise multilinear. Sampling every knot for the exposed
axes uses both adult age anchors. A sparse size and firmness basis lets the artist
change chest shape independently of skeletal build. Local targets, joint locations,
orientation covariance matrices,
and ALL nine skin influences come from upstream. No optional SMPL assets.
"""

import gzip
import hashlib
import itertools
import json
from pathlib import Path

import anny
import numpy as np
import torch

torch.set_num_threads(4)
ROOT = Path(__file__).resolve().parents[1]
CFG = json.loads((ROOT / "character/config.json").read_text())
OUT = ROOT / "public/character"
OUT.mkdir(parents=True, exist_ok=True)
labels = list(dict.fromkeys(t for r in CFG["regions"] for t in r["targets"]))
model = anny.Anny(local_changes=labels, phenotypes="all", skinning_method="dqs")
sections, chunks, offset = {}, [], 0


def add(name, value, dtype="<f4"):
    global offset
    if isinstance(value, torch.Tensor):
        value = value.detach().cpu().numpy()
    a = np.asarray(value, dtype=dtype)
    b = a.tobytes()
    sections[name] = {"offset": offset, "shape": list(a.shape), "type": dtype, "length": a.size}
    chunks.append(b)
    offset += len(b)


levels = [0.0, 0.5, 1.0]
knots = [
    (*shape, age)
    for age in CFG["adultAges"]
    for shape in itertools.product([0.0, 1.0], levels, levels, [0.5])
]
coeff = model.get_phenotype_blendshape_coefficients(
    **{
        name: torch.tensor([k[i] for k in knots], dtype=model.dtype)
        for i, name in enumerate(["gender", "muscle", "weight", "cupsize", "age"])
    },
    **CFG["fixedPhenotypes"],
)
base = model.get_rest_vertices(coeff)
add("vertices", base)
chest = list(itertools.product(levels, repeat=4))
samples = model.get_phenotype_blendshape_coefficients(
    gender=1.0,
    age=CFG["adultAges"][0],
    **{
        name: torch.tensor([k[i] for k in chest], dtype=model.dtype)
        for i, name in enumerate(["muscle", "weight", "cupsize", "firmness"])
    },
    **CFG["fixedPhenotypes"],
)
delta = (model.get_rest_vertices(samples) - base[9:18].repeat_interleave(9, dim=0)).flatten(1)
indices = torch.nonzero(delta.abs().amax(dim=0) > 1e-6).flatten()
add("chestIndices", indices, "<u4")
add("chestOffsets", delta[:, indices])
add(
    "heads",
    model.template_bone_heads[None]
    + torch.einsum("bc,ckd->bkd", coeff, model.bone_heads_blendshapes),
)
add(
    "covariance",
    model.bone_template_orientation_matrices[None]
    + torch.einsum("bc,ckij->bkij", coeff, model.bone_orientation_blendshapes),
)
local_count = len(labels) * 2
add("localVertices", model.blendshapes[-local_count:])
add("localHeads", model.bone_heads_blendshapes[-local_count:])
add("localCovariance", model.bone_orientation_blendshapes[-local_count:])
add("referenceOrientations", model.reference_bone_orientations)
add("weights", model.vertex_bone_weights)
add("boneIndices", model.vertex_bone_indices, "<u4")
add("triangles", model.get_triangular_faces(), "<u4")
blob = b"".join(chunks)
(OUT / "anny.bin.gz").write_bytes(gzip.compress(blob, compresslevel=9, mtime=0))
meta = {
    "version": CFG["version"],
    "fixedPhenotypes": CFG["fixedPhenotypes"],
    "source": "https://github.com/naver/anny",
    "commit": CFG["sourceCommit"],
    "vertexCount": len(model.template_vertices),
    "boneCount": model.bone_count,
    "influences": model.vertex_bone_weights.shape[1],
    "boneLabels": model.bone_labels,
    "parents": model.bone_parents,
    "localLabels": model.local_change_labels,
    "knots": knots,
    "chest": chest,
    "sections": sections,
    "byteLength": len(blob),
    "sha256": hashlib.sha256(blob).hexdigest(),
}
(ROOT / "character/anny.json").write_text(json.dumps(meta, separators=(",", ":")))
