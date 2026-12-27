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

Forma samples 36 skeletal builds at the upstream adult age anchors of 2/3 and 1. It stores 81 sparse chest deltas from the 2/3 anchor separately. The browser combines those deltas with the selected build and uses the authored regional targets, including vertical volume. It adds surface shaping, tissue and contact approximations, conversion to Y-up, height normalization and floor placement. Finger weights are redistributed across phalanges while retaining the nine influence slots. The native 104-bone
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

## Body measurements

The survey builds in `character/config.json` use weighted group averages calculated from the National Center for Health Statistics, National Health and Nutrition Examination Survey, August 2021 to August 2023. See the [body measures](https://wwwn.cdc.gov/Nchs/Data/Nhanes/Public/2021/DataFiles/BMX_L.htm) and [demographics](https://wwwn.cdc.gov/Nchs/Data/Nhanes/Public/2021/DataFiles/DEMO_L.htm) documentation. The studio includes aggregate dimensions and fitted model parameters only. The groupings and model fits are Forma's own approximations.
