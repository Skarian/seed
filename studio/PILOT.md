# Anatomy pilot

Incumbent 4207c8ded4c004c32a6062ca50e830556b814413. This is an engineering screen. The release holdout is reserved until there are real device measurements and an independent panel.

## Freeze before tuning

Run npm run pilot --prefix studio for development. The generator uses six development builds (four adult variations, one enhanced and one long-limbed stylization), three fresh validation builds and three fresh sealed builds. Each later split has one build of each family, with different joint angles, pressure and viewing azimuth. Maintain the chosen height, limb ratios, tissue distribution, age and enhancements. Use a readable, continuous shoulder cap, a supported lower abdomen, a stable navel, distinct upper and lower limbs, and no abrupt contour changes. Enhanced and stylized cases retain deliberate projection, waist taper and head scale.

Use untextured clay, fixed light, silhouette and a second light. Check neutral, raised arm, forward bend, squat, twist, recline, seated, seated twist, self-contact and partner pressure. Stage samples are synchronous snapshots before downstream edits. Compare every stage to the same build at rest. Inspect shape and lighting first. Reset the baseline if either dominates.

For the engineering score, count a region with more than 2% of sampled triangles under one quarter of their neutral area as one collapse warning. Count a seat gap over 5 mm, penetration beyond 3 mm, or final skin more than 3 mm inside a wrist pressure probe as contact warnings. Score twice for over double the threshold. A navel recess outside 0.5 to 16 mm normalized to 170 cm is a landmark warning. These are proposed visual defect indicators, not anatomical standards. Reject nonfinite geometry and any new severe defects. Repeat baseline twice. Require 20% of warnings or a repeatable severe defect to start a track. No build-specific overrides.

Joint corrections must halve the weighted target score. The contact solver must converge and strictly reduce contact score. Both must exceed repeat variation and preserve each family. Cap effort at five engineering days or two validation looks, whichever comes first. Use a single predeclared validated candidate for the sealed comparison. Generate a fresh split before any retest. Do not open the sealed split for tuning.

Before promotion, require sustained five-minute tests on Pixel 7a and iPhone 13, measuring p95 whole-frame time under 33/50 ms and owned buffers under 128/192 MiB for one/two figures, and p95 settle time under 1.5 s. PC experiments remain provisional pending device profiling. Allow three engineering days for a mobile port. Use five independent artists, randomized comparisons against rights-cleared references and style sheets, equal weighting per build, majority of all ratings with ties and neither as non-wins, and report uncertainty. Review stylized intent separately. The sealed pilot only decides whether to continue. Require a larger fresh sample for generalization claims.

## Engineering results, December 12

The combined candidate stays experimental. [Open comparison](http://127.0.0.1:4338/?study=pilot) starts with a full seated build. To compare either solver in isolation, change Combined to Joints or Contact. Controls affect the live view. They do not persist in exported study files. Stage inspection shows the active figure with its usual lighting and surface relief.

From the repository root, these commands replay **development** only.

```sh
npm run pilot --prefix studio -- --crossings
npm run pilot --prefix studio -- --joints --contact --crossings
npm run stress --prefix studio -- --candidate
```

The first validation look used the original thigh and pressure arithmetic. Repeated WebKit edits exposed nonfinite positions. The second look used the same arithmetic rewrite on both sides. Development baseline runs on that revision returned identical per-case metrics. Both validation looks are spent. The three reserved builds have not been run. Do not use the validation fixtures to tune further candidates.

| Weighted events                                       | Development baseline | Development combined | Validation baseline | Validation joints | Validation contact | Validation combined |
| ----------------------------------------------------- | -------------------: | -------------------: | ------------------: | ----------------: | -----------------: | ------------------: |
| Hip collapse                                          |                    4 |                    0 |                   1 |                 0 |                  1 |                   0 |
| Wrist overlap                                         |                   12 |                    0 |                   6 |                 6 |                  0 |                   0 |
| Shoulder collapse, displayed seat gap and navel depth |                    0 |                    0 |                   0 |                 0 |                  0 |                   0 |

Each arm used the same incumbent pose and wrist trajectory. The per-case final array records shoulder, hip, displayed seat, wrist and navel in order. A score of zero means within the screen thresholds. Only one validation hip case triggered the collapse detector. There was no shoulder failure to demonstrate an improvement on. The hand probe held steady and released back to the starting surface. No validation hand solve hit the iteration cap. Contact still approximates the fingers and forearm.

Two supplemental measurements guard against false positives from sparse samples and a moving bench. On the final subdivided abdominal triangles, maximum validation wrist penetration went from 20.19 to 1.95 mm. With the support displaced up and down at fixed pose, maximum absolute error relative to the requested support went from 32.55 to 1.79 mm. The original bench followed the lowest skin vertex, concealing that error. A low wrist error alone does not guarantee fingertip contact.

The separate crossing check still found intersections in three of 60 development cases and three of 30 validation cases, at the same first intersecting faces as the baseline. In development these include a forearm at the pelvis and fingertips against thighs during forward bending. It checks the central body and reports only the first crossing per case. Shape fidelity remains unscored. In particular the heavy seated abdominal fold can form an abrupt shelf, and the resting hand can hover. Results do not establish the visual quality of every anatomical landmark or population coverage.

The fixtures perturb existing forms. They are correlated synthetic probes. There is no matched body scan panel, independently rated reference set, or physical device evidence. The planned similar-measurement distribution comparison is available separately in the composition study. The seated study and other examples allow manual lighting and stage review. The CLI records camera azimuth for repeatability but does not rate images. These limits block promotion and a sealed comparison.
