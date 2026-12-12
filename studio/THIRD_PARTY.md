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

Forma fixes the adult age at the upstream 2/3 anchor, samples 18 skeletal builds and stores 81 sparse adult chest deltas separately. The browser combines those deltas with the selected build and uses the authored regional targets, including vertical volume. It adds surface shaping, tissue and contact approximations, conversion to Y-up, height normalization and floor placement. Skinning retains every upstream influence. The native 104-bone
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
