# Character workbench attribution

Forma adapts the earlier Still Lab rig and exporter. The character model and deformation adapter use **Anny**, NAVER Corporation,
copyright 2025, https://github.com/naver/anny at commit
`8f35dc2df1c4062fd2fae86734f9705de50c0c2b`.

- Anny code, authored rig, and derived model data: Apache License 2.0.
  Full notice: `public/licenses/anny-apache-2.0.txt`.
- MakeHuman / MPFB2 base mesh and morph targets distributed within Anny:
  CC0 1.0 Universal. Full notice: `public/licenses/makehuman-cc0.txt`.
- `character/kernel.ts` is an adapted TypeScript implementation of Anny's
  phenotype interpolation, cached rest orientations, reference-pose forward
  kinematics, and dual-quaternion skinning. The adapter uses ml-matrix's SVD
  implementation (MIT), and Three.js matrix/quaternion operations (MIT).

Changes: fixed young-adult age at the upstream 2/3 anchor (corrected from 0.5
in the initial workbench); compiled multilinear basis over gender,
muscle, weight, and bust size; 37 regional and proportion controls; authored pose
presets; browser-side Float32 storage; Y-up conversion; height normalization and
floor placement. Skinning retains every upstream influence. The native 104-bone
Anny rig and topology are used. No SMPL, SMPL-X, SOMA, textures, or external avatar
assets are included.

Anny and MakeHuman are upstream projects, not endorsers of Forma.

## Posing reference and solver

Posing interactions and the rig-adapter boundary were informed by three.ws,
https://github.com/nirholas/three.ws, commit
`19f84e6fd39af1fc43ca65eba214fca278ff1672` (Apache-2.0).
`character/vendor/two-bone-ik.ts` is adapted from its
`src/procedural/two-bone-ik.js`. Modifications add antiparallel-target handling.
Full license: `public/licenses/three-ws-apache-2.0.txt`.
The adapter uses Anny's native 104 bones and DQS; it does not import three.ws's
avatar assets, GLB rig, application, or timeline. The analytic limb solver is
from its procedural system, not its CCD-based pose-studio solver.
