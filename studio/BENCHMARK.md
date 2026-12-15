# FORMA benchmark contract v1

Baseline 93272af on feature/figure-studio. Locked before product edits. This document operationalizes the active goal. No single aggregate score. Every gate is required to claim the full goal. Publish failures and missing evidence. Freeze the evaluation software and original numeric targets. If an evaluation bug is discovered, report it and rerun both versions, retaining v1 results.

## Two named multiplier claims

1. Self-crossings. At most 1 of the same 90 pose cases may have a detected self-intersection on the subdivided mesh, down from 11. No new affected case. Count each build and condition once, including any repeated-load frame. This is 11x fewer failing cases. Zero failures means zero observed in this suite.
2. Partner wrist contact. Mean absolute distance from the scaled 22 mm wrist sphere to the displayed abdomen, including positive air gaps, must fall from 15.6068 to <=1.5607 mm on six development cases and from 18.4211 to <=1.8421 mm on three validation cases. No individual error above 3 mm. Use unrounded thresholds. Report ratios separately. Keep pose, wrist input, effective radius, body dimensions and requested depth fixed. Measure a second time against baseline world-space wrist paths if the pose or target placement changes. Inspect the actual partner surface. A proxy sphere score alone cannot prove convincing contact.

No multiplier for total quality, throughput, scrubbing, solver residual, or any metric substituted later. Existing validation examples have been seen and are not blind.

## Reference match

Use the 62 existing synthetic character sheets via their frozen numeric measurements. Same dials, height, pose, camera normalization and landmarks. Show refitted dials in a separate secondary report. Score equal-weight per-character mean absolute errors in units per 500 units of standing height. Missing reference coordinates are omitted, never missing predictions. Front and back are width measurements, so also review actual rear shape visually.

Require at least 20% lower mean error separately on front chest half-width and 45-degree chest contour (22 each), profile chest and profile glutes (42 each). No worsening of 90th percentile on any of the four or mean and 90th percentile of front, side and rear body measures across 62. Report all characters, including the 16 male controls and worst regressions. The sheets were used in development. They are artistic targets, not human scans.

## External evidence and perception

- Use the 46 screened Remus abdominal profiles and matching S1 loads under their study geometry. Fit only on development data and report out-of-sample force and off-contact profile error against a prespecified baseline. Keep all records of each withheld participant together. Never fit on pooled profiles and then claim independence for those subjects. For the current system, which has no calibrated force channel, report force error as a new capability without a multiplier. For motion use matched external data with permission and report axis-specific travel, phase and recovery. Do not equate garment conditions to arbitrary slider percentages. Missing rights or missing comparable motion must be reported unverified.
- Retain the local Tissue-decision.md requirements. The independent nonlinear reference requires 70% of contour samples within 2 mm, all within 5 mm, final volume within 1% per side, and pre-correction volume error within 3% of inward sweep. Compare seeking and replay within 0.01 mm. Measure incremental p95 time including tick work within 1.5 ms on desktop and 6 ms on phone, with a complete phone frame within 33 ms. New cases include lateral arm sweeps, opposed press, side-lying contact, 70% and full support, running, jumping, falling and deep squats. Any new tear, severe fold, pose avoidance, material loss or hard clipping blocks release.
- Before revealing labels prepare randomized matched before/after comparisons with references, identical scale, light and camera, and synchronized motion. Preselect June, Imani, Faye, Eve, Storm, Sol, Vega, Cam, M01, M05, M11 and M16. Score each character once for shape and once for motion. Seek at least three independent raters, count a case as won only with a strict majority, ties and neither are nonwins. Require at least 9/12 wins separately on shape and motion with no control group majority loss. No reviewer access means pending, never a self-awarded pass.

## Reproduction

From the repository root run `node studio/tests/benchmark.mjs LABEL` with a fresh label. The local numerical pack is required. Keep `.local/dev-pose.json`, `.local/val-pose.json` and the files listed in `.local/forma-gates/hashes.json` on this machine. Missing data, altered hashes or changes to the profile or intersection measurement modules stop the run. The runner uses the original joint transforms and checks all 126 load samples across the 90 cases, including four additional samples per partner case. It rejects missing and duplicate check counts and exits unsuccessfully on any missed automatic target. Per-character results and both pose reports remain in `.local/forma-gates`. Record the source revision and failures. Recomputed poses are a separate regression test. A passing geometry run still leaves external measurements, visual review and device performance to verify.

# Numerical reference protocol v1

Frozen before prediction. Remus, Sure, Selkmann, Uttich and Bender (2024), [article](https://doi.org/10.3389/fbioe.2024.1384062) and [S1](https://doi.org/10.3389/fbioe.2024.1384062.s001), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Changes include transcription, profile screening, evaluation of polynomial fits and derived errors. The cohort comprises ten men. No endorsement implied.

Force. Leave one participant out in turn. For each site and activation state compare the held-out polynomial against (a) a single linear spring through the origin fitted by least squares across the other people at 25%, 50%, 75% and 100% of the site-specific S1 rangeMean maximum, and (b) their pointwise median force at the same depths. Only evaluate within each individual fit interval. Require at least five contributors. The common depth grid uses protocol metadata only. Exclude summary rows from all force calculations. Use absolute error in newtons averaged within curve, within person, then across people. Report every person and missing comparison. Future model predictions must improve on the linear spring and match or beat the median overall with no increase in the worst person's error against the median. No multiplier since the old system has no force output. Keep these predictions separate from the profile benchmark.

Surface. Use all 46 screened pooled profiles only for descriptive comparisons. Sample 21 equally spaced radial positions in each reported interval, no extrapolation. Report mean absolute error in mm per profile, pooled mean and nearest-rank 90th percentile. The null displacement is zero. Use a second comparator with the existing wrist kernel at nominal height and softness 0.5, prescribed travel equal to measured depth, zero outside twice the kernel width. This analytic comparator excludes the mesh and volume correction. Future simulations must beat both on mean and 90th percentile under matching study geometry. Also report raw predictions. No participant-level surface claims. This cannot establish chest or glute behaviour.

## Experiment ledger

The evaluator and measurement files live in the separate local reference pack under .local/forma-gates. No source images are required to run the numerical comparisons. The baseline study inputs have SHA-256 7dbbb17fa8ad76f2aa5a96aad4e6a905f82b79eded73a870b491283409caab70. File hashes also guard the original score tables. Use the fixed pack for scoring. Never regenerate it from new fits.

- 93272af. The four regional errors in contract order were 1.9610, 1.9114, 1.6241 and 2.2614. The intersection test covers nonadjacent triangles in the pilot body region and excludes coplanar overlap. It cannot certify the entire surface.
- b6eabd9 (palm1). The mean sphere errors fell to 0.0466 and 0.0420 mm. All 62 standing score rows were unchanged. The same 11 crossing cases failed. A separate diagnostic sampled displayed hand and forearm vertices at original vertex indices within 180 mm of the wrist using nearest abdominal triangle normals. Worst estimated wrist penetration fell from 22 to 7 mm and forearm from 67 to 60 mm. This signed sample can miss overlaps. Hand contact remains unresolved.
- yield1. Rejected. A lateral separation field cleared the original cases but introduced seven seated crossings and excessive volume loss.
- radial1. Rejected. For a static probe on one synthetic supine build at approximate R1 through R4 landmarks, a depth-dependent footprint reduced mean profile error from 4.91 to 1.52 mm over 15 development profiles. This used the final abdominal contact stage in isolation, averaged in the two longitudinal directions, without the contact ring, feed rate or other apparatus. Worst estimated wrist and forearm penetrations increased to 10 and 64 mm. Do not count this as external validation.
- Force comparators. Run node .local/external.mjs. Across 433 eligible force predictions the mean errors were 3.5961 N for the linear spring and 2.7248 N for the median. 39 comparisons were out of range or lacked coverage. The pooled surface null and analytic kernel averaged 2.8606 and 5.7369 mm over all 46 profiles. No calibrated force, blinded visual or device result is claimed.

The first local audit pack includes the numerical references, evaluator scripts and trial data. Its manifest is .local/forma-gates/manifest.json with SHA-256 258d74e6ef1e3bb9ffe6a84c8247e36d36fced238a9459df9479f01ea9851a19. Extract the pack at the worktree root. A checkout without this pack cannot reproduce the reference comparisons.

## Lateral contact milestone (lateral5)

The 90 fixed pilot poses had zero detected crossings, down from 11. Pose hashes for all 90 matched 93272af. The numeric standing score file for all 62 fits was byte-identical to baseline. All four regional fit targets remain unmet. The wrist proxy results stayed at the palm1 level. This is a geometry milestone only.

A separate forward bend sweep used builds 15, 13, 16, 12 and 18 at 0%, 50%, 90% and 100% of the pilot bend with default settings. Crossings remained in three cases, build 16 at both intermediate levels and build 18 at full bend. The automated volume test covers 12 of the sweep cases. It checks total volume drift below 2 mL before subdivision and 0.1% after, plus exact wrist and finger positions on the base mesh. That cannot certify regional conservation.

The full bend on build 15 still produces a broad depression where fingers previously passed through the thigh. This fails visual review. In a separate arm sweep the correction changed by up to 7.33 mm in half a degree. A single desktop Node probe measured 9.36 ms p95 for the added step on that build across 57 samples, above budget. Phone evidence remains pending.

## Relief-aware contact (a15)

The new detection stage estimates muscle relief before subdivision. Search bins exclude separated skin, and the pressure bound propagates only from vertices changed on the previous pass. A slower onset (a14) reduced a jump on build 16 but restored a finger crossing on validation build 18. Rejected. The shorter a15 transition cleared all 90 original cases with identical pose hashes and standing scores. Wrist scores and the four outstanding reference misses were unchanged.

On a separate stress sweep of the same five builds at 5% intervals through the forward bend, d6292f8 had 15 crossing cases in 105 and a15 had zero. These cases were used in development. The automated geometry test now checks both volume bounds, hand positions and crossings in 30 cases across the five builds.

In the 57-sample arm sweep the maximum correction change on build 16 was 2.03 mm per half degree. Build 15 still reached 7.33 mm, with incremental p95 at 5.66 ms in one desktop Node run during testing. Mobile performance remains unverified. The comparison in .local/forma-gates/contact-a15.html still shows a deep hollow under the fingers on build 15. Retain this as a contact milestone only.

## Hip and thigh contours (lower7)

Ten finite-difference probes separately tested rib width, chest depth and lift, posterior depth at three levels and fold travel. A simultaneous linear fit to those responses predicted improvements that did not all survive a full mesh evaluation. Moving the calf and thigh together worsened mean rear error from 2.895 to 2.981. Applying a standing correction to all bodies broke 15 circumference checks, one seated case and a lineup proportion. Both variants were rejected.

The retained change grades the transition from pelvis to hamstring with lower fullness and fold height. It leaves both controls at zero unchanged. It narrows the mid-thigh across the fitted femur and increases depth with a reciprocal scale. This does not guarantee volume conservation across the transition. The new test sweeps both controls in tenths on male and female shapes, checking direction of travel and unchanged finger vertices.

- Mean glute profile error fell from 2.26135 to 1.79874 (20.46%), with p90 falling from 3.60943 to 3.19756. 38 of 42 improved. The exceptions were F50 (+0.22), F21 (+0.07), F14 (+0.02) and F41 (+0.01). These are development fits with frozen inputs. Eight builds are illustrated in .local/forma-gates/lower7.html with all 42 numeric comparisons.
- Across 62, front, side and rear mean errors fell to 2.68379, 2.35400 and 2.74986. All three p90 checks passed. The chest still misses all three mean targets. Front and side chest p90 increased by 0.0000021 and 0.00120. Bounding box normalization can change scores outside the edited region. These remain failures.
- Original 90 poses retained matching hashes and zero detected crossings. A supplemental test used the 42 profile builds in their fit pose and the pilot squat at delta zero. Both 7902ed4 and lower7 had zero detected standing crossings and the same 14 affected squats. The first crossing was near the arm and upper torso on 11 and near the arm and thigh on three. The added cases exercise controls that are neutral on the pilot. No motion or phone improvement is inferred from these scores.

## Squat contact (sq14)

Secondary stress test against 18e982a. These are development comparisons, ineligible for the primary multiplier. The local scripts audit-squats.mjs and audit-extra.mjs run the fixed builds through the pilot squat at zero perturbation with joint angles scaled to 25, 50, 75, 90 and 100 percent. Run with node, adding --import ./.local/old-contact.mjs for the prior volume.ts. The floor fitting change only affects reclined poses. Count one failure per sampled pose if assertClear detects any crossing of the subdivided body.

- Lateral separation alone required up to 83 mm of travel. Instead resolve forearm pressure over a raised leg along the trunk. Grade shoulder fold relaxation by reach and hinge reversal. Restrict hip smoothing away from the inner thigh. Earlier variants broke sprint strain checks or left two underarm crossings on the extra builds. Using deformed skin for reclined floor placement also changed nine original pose hashes. Using unloaded support restored all 90 hashes.
- Failures went from 34 to 0 across 210 samples of the 42 profile builds and from 10 to 0 across 100 samples of the other 20. Peak absolute whole-body volume change relative to unloaded skin after subdivision increased from 0.0082% or less to 0.0176% or less. This does not measure regional volume.
- The separate audit-board.mjs sweep repeats four builds at 25 steps from 40 to 100 percent. It overlaps the first test. Failures fell from 59 to 4 per 100. M15 still intersects at the thigh and abdomen at 65 and 67.5 percent and within the abdomen at 92.5 and 95 percent. Increasing hip relaxation to 21 passes raised the M15 count to five. Rejected. Review .local/forma-gates/squat.html for the matched pose sequence. In a six-build sweep at two percentage point intervals the contact correction changed by up to 9.92 mm at a vertex on M16. Real-time continuity remains open.
- All 200 studio tests passed. The original 90 cases stayed clear. Standing scores and the outstanding chest reference failures are unchanged from lower7.

## Bilateral abdominal compression (wall6)

Baseline 60b9e4c. The two late M15 failures were within the abdominal wall. In the 95% squat the vertical spacing of two front rows (coordinate offsets 12159 and 12414) reversed to -1.03 mm. Earlier failures involved the thigh. The new wall interpolates from the pelvis and rib margin along the skin chart, keeps lateral travel and gives the intervening surface a rounded return. The same rows now have 9.87 mm vertical separation. This is an approximation with a prescribed arc. It does not solve for tissue stress.

- A longer smoothing kernel cleared M15 but left two F44 rib crossings. A 61 mm arc cleared both but added up to 0.94% whole body volume versus the previous mesh at the same pose. The retained 41 mm arc reduced that peak to 0.70%. Extra spacing under a single raised leg failed build 48 sprint edge strain. Requiring both hips to flex cleared it.
- Run node .local/audit-allwall.mjs for all 15 affected fixed builds at 25 squat depths (40% through 100% inclusive). For the previous source add --import ./.local/old-wall.mjs. The split baseline runs audit-wall and audit-pluswall had six failures across 375 frames (four M15, two F44). The revision had zero. These are development samples. The four-build abdomen.html comparison uses the same angles and depths. The horizontal abdominal roll still looks exaggerated on some builds, particularly M13.
- The local volume-wall.mjs sweep measured enclosed display volume at 0, 65, 80, 90, 95 and 100 percent. Mean absolute deviation from each standing volume over all 90 samples, including standing, fell from 0.327% to 0.219%. Worst rose from 1.518% to 1.519%. This is not a regional volume test. The per-pose difference versus the previous mesh includes both wall and hip corrections.
- Automatic fitting changed six of the original 90 poses, indices 6 and 7 on builds 12, 13 and 15, up to 1.29 degrees. The local lock-pose.mjs import checks the original pose hashes and supplies those exact poses to the pilot before surface evaluation. All 90 remained clear with the same wrist scores. The six newly fitted poses also passed the crossing check. The studio suite passed 200 tests including the expanded squat regression, which failed on the previous source. Standing reference errors remain unchanged, including all five outstanding chest checks. No measured phone or continuous motion claim.

## Chest attachment and arm clearance (c3)

Signed errors on the 22 three-view builds showed a narrow lower front combined with too much reach at 45 degrees. Fifteen finite-difference probes tested width, projection and vertical displacement separately. Direct widening at the rim regressed hip profile error through the shared depth normalization. An unrestricted correction also failed the support sweep, the lower return chord and sprint strain. The retained correction widens the attachment while returning its outer surface towards the ribs. It fades as the compact suspension takes over. The front outline still reads somewhat square on compact builds.

The first protected version passed all 200 tests but introduced an upper arm crossing on F42. At 22.5 percent squat the vertex search estimated 0.78 mm of clearance when the displayed triangles already crossed. Lead the pressure ramp in forward arm swing. Disabling that change reproduces the failure in the expanded geometry regression. The retained version cleared all 17 F42 samples from 10 to 50 percent, the 310 five-depth samples, the overlapping 100 board samples and the original 90 pose cases with locked transforms. Nine automatic fits differ from the original poses and also passed a separate crossing check. Typecheck and all 200 tests passed.

| Region         | Baseline mean | Revised mean | Revised p90 | Mean reduction |
| -------------- | ------------: | -----------: | ----------: | -------------: |
| Front chest    |        1.9610 |       1.8000 |      3.0167 |          8.21% |
| Oblique chest  |        1.9114 |       1.7564 |      3.6665 |          8.11% |
| Profile chest  |        1.6241 |       1.5041 |      2.3162 |          7.39% |
| Profile glutes |        2.2614 |       1.8064 |      3.1976 |         20.12% |

All three chest means still fail. The other automatic gates passed. The glute score worsened from 1.7987 on 29729b2. Relative to 93272af the largest chest regressions were F51 front (+0.156), F40 oblique (+0.168) and F51 profile (+0.518). No motion improvement is claimed. The peak correction step at 2 percent intervals on F42 increased from 2.72 mm on sq14 to 3.03 mm and M16 remains at 9.92 mm.

Local evidence in .local/forma-gates includes contours.csv with all measured errors and contours.html with the 29729b2 and revised clay, plus 86 contour comparisons for the views with numerical targets. The 62 builds are development examples. The board is labelled and cannot stand in for blind review.

## Pose continuity (swing4)

Supplementary diagnostic against 2e28262. This measures abrupt changes during interpolation, not anatomical accuracy or real-time dynamics. Interpolate all joint angles in the geometry test's squatAt from standing to deep squat at 101 equally spaced samples with foot planting. For each displayed vertex compute the length of the difference between two consecutive displacement vectors. Report the maximum in mm over the mesh and 99 triples. The step size matters. Do not compare numbers across step sizes.

| Build | Before | Revised |
| ----- | -----: | ------: |
| F14   |  15.72 |    3.17 |
| F32   |  12.98 |    1.06 |
| F42   |  19.56 |    2.10 |
| F44   |  27.28 |    2.55 |
| F50   |  24.73 |    1.98 |
| M12   |   4.37 |    2.36 |
| M15   |  17.59 |    3.27 |
| M16   |   6.12 |    2.85 |

At 0.1 percentage point steps from 24% through 52%, the same metric fell from 4.49 to 0.42 mm on M16, 4.10 to 0.20 on M15, 4.60 to 0.35 on F42 and 4.93 to 0.41 on F44. The causes were an abrupt change of bend plane, lateral pressure cut off at the search radius, the rise of the abdominal rim at first contact, and instantaneous release of the arm wrap. Widening the lateral search radius offered little extra benefit. F44 still has a pronounced corner at the outer hip. M16 still exceeds 1 mm on 46 of 99 coarse triples.

A 0.12 flex ramp passed the 310 standard samples but failed the rounded large male control at 65% depth. Reducing it to 0.08 retained continuity and cleared that case. All 100 denser board samples and all 90 recomposed pilot poses passed the crossing check. The 62 fixed standing scores stayed unchanged from c3. No detected crossings in 310 sampled squats or the 90 pilot cases with locked poses. The latter use .local/lock-pose.mjs to separate the contact solver from changes in foot planting. Mean wrist proxy errors were 0.0468 mm development and 0.0420 mm validation. Local playback in .local/forma-gates/swing.html shows four short intervals against 2e28262 with matched joints, light and camera. The examples were selected during diagnosis. They do not qualify as independent motion review.

## Outer fullness control (sweep3)

On the 22 three-view builds, rows 10 through 39 tended to be too narrow from the front but too far forward at 45 degrees. In the frame of the fitted tip, widen the lateral base and reverse the displacement toward the front. Scale it by adipose and positive outer fullness. Keep this out of the pose solver.

- Sweep1 narrowed the oblique view too broadly, worsening 11 builds. At zero outer fullness it also pushed sprint edge strain over 2 on build 48. Sweep2 fixed that but the intermediate 45-degree silhouette shrank while the dial increased. Retain a linear dial response despite its higher mean oblique error (1.6501 vs 1.6156). The added creator test samples the positive half at 11 evenly spaced settings on each of three full builds. It checks monotonic front and diagonal maxima, peak height, crossings and predominantly lateral response. It fails on 22a08bf.
- Against 93272af the means are 1.7290 front (11.83% reduction), 1.6501 oblique (13.67%), 1.5027 profile (7.48%) and 1.7992 glutes (20.44%). All three chest targets remain unmet. Relative to 22a08bf the worst increases are 0.044 front and 0.079 oblique on F52, 0.069 profile on F44. Whole-body front and rear means increased by about 0.005 each but stayed within the original gates. All 16 male rows were unchanged.
- Run the fixed evaluator with label sweep3 and the locked pose import. The local review pack contains sweep3-scores.html, sweep3.csv and sweep3.html with 186 matched views and 86 numerical traces against 22a08bf. These are development comparisons. The improvement is concentrated in fuller builds and is small in profile.

## Thigh volume transfer (hp6)

Compared with a1b4bc7. The fitted upper thigh was already angular before contact. A 60-pass curvature fairing raised whole-body front error from 2.694 to 3.096. Fixed shape offsets lost up to 507 mL in one trial. The retained fit balances signed volume independently on each side and axis using projected triangle areas. A constant lateral transfer worsened M15's frontal turn from 9.99 to 15.79 degrees. Measuring the fitted prominence first limited that to 10.46 degrees. The depth transfer remains active on thick thighs. Total signed rest volume differed by less than 0.000001 mL over 62 fits. This is geometric conservation, not validation of tissue mechanics.

- Supplementary measure. Run .local/hip-all.ts with and without --import ./.local/base-hip.mjs on the fixed builds, with the upright squat inputs. On the subdivided mesh use one thigh, chart x between 20 and 240 mm and y between -430 and 130 mm. Measure maximum projection at 5 mm vertical intervals from the pelvis down 220 mm. Record the largest direction change between consecutive 30 mm chords centered 50 to 180 mm below the pelvis. The local bends.csv lists all results. This measure can include the transition into the abdomen. It is diagnostic and has no multiplier.
- Mean peak turns in degrees at 0, 20, 45, 70 and 90 degrees respectively went from 10.17, 14.99, 16.39, 16.53 and 23.56 to 9.59, 13.28, 14.46, 16.88 and 23.63. At 20 degrees F44 went from 36.61 to 28.53, F42 from 29.96 to 21.57. At 70 degrees F38 worsened by 2.62 degrees. The extreme shapes still show a corner.
- Whole-body side error improved from 2.3488 to 2.2661. F44 improved by 0.500 and F19 worsened by 0.287. Oblique chest error increased from 1.6501 to 1.6708, including +0.212 on F44. The framing bounds include the entire mesh. All three chest means remain above their targets. Original baseline comparisons are in hp6.csv.
- Sprint on build 48 exceeded the edge stretch bound after lateral separation. Changing the propagation gradient did not help because propagation stops at the arm boundary. Relax excessive stretch before volume recovery and reuse the edge queues between synchronous evaluations. No phone timing claim.
- All 202 studio tests and typecheck passed. No detected body crossings in the 90 locked poses, 90 recomposed pose checks, 310 standard squat samples, 100 denser board samples, 17 F42 checks or 100 displayed squat poses in hip.html. These sets overlap. The latter uses four builds at 25 evenly spaced joint fractions from zero to full depth. It illustrates pose deformation without timed dynamics.

## Frozen runner audit on 8f278aa

Runs locktest1 and locktest2 reproduced all three chest failures. The 62 rows matched hp6 byte for byte. Removing one CHECKED record from each replayed pilot output made the runner reject the incomplete data. The largest increases in front chest and side chest error occurred on F51 (+0.1558 and +0.5184). F52 had the largest increase at 45 degrees (+0.1827) and across the whole side (+0.7052). F50 worsened in glute profile (+0.2070) despite the 20.46% mean improvement. These are development comparisons.

## Clip contact clock against 2e9280b

Secondary timing diagnostic only. The offline Orbit viewer advanced anchors on every 120 Hz tick, but updated contact history only when drawing. Holding the exact pose stream fixed, compare every eighth displayed frame against drawing all frames. Include strides 2, 4 and 8, direct seeks, reverse scrubs and a deterministic irregular schedule. Measure maximum Euclidean distance across corresponding subdivided vertices in millimetres. On zero-based build 3 in the default five-body viewer, the two local probes path-probe.mjs and path-after.mjs used the same saved clip inputs.

| Motion | Compared frames per schedule | Worst prior drift (mm) | Revised drift (mm) |
| ------ | ---------------------------: | ---------------------: | -----------------: |
| Fall   |                           39 |               5.592536 |                  0 |
| Run    |                           18 |                      0 |                  0 |
| Jump   |                           39 |               0.154345 |                  0 |
| Squat  |                           38 |               4.334035 |                  0 |
| Leap   |                           38 |               0.826604 |                  0 |

The motion filter now samples loads at 120 Hz on the kinematic pose during export, keeping the full tick rate instead of estimating at 30 Hz. During playback, the delayed response is read once per displayed frame. The immediate force still depends on the current animated surface. The old history included feedback from dynamic offsets, so use this post-clock output as the reference for subsequent Orbit solver comparisons. Keep 93272af for the original contract. No change to the live editor clock. This result tests repeatability, not motion accuracy against humans. The synthetic regression in tests/lineup.ts separately checks a nonzero pressure response under loading and release and bit-identical displayed positions through repeated seeks.

Packaging check. The A5 review export contains ten clips for F51 and F52. At 70% support the midpoint mesh of each clip matched exactly between direct seek and skipping draws. Re-evaluating both complete fall histories after decoding rounded clip data gave maximum component errors below 0.000053 mm. The four levels added 25,021 gzip bytes and 248,976 decoded numbers. Desktop Node p95 for six history lookups and vector additions was 0.0012 ms in isolation. This excludes rendering, clip loading and the rest of the solver. No phone timing claim. All 203 studio tests and typecheck passed.

## Chest attachment and fold depth (wrap9)

The fixed comparison is against 93272af. The local .local/forma-gates/wrap9.html comparison shows 8f19877 versus wrap9 for 62 standing builds. Its 86 measured views include 22 frontal and oblique targets and 42 profiles. The 16 male controls produced identical rendered images at all three angles. This is a development comparison, with no blinded votes.

| Error          | 8f19877 |  wrap9 | Reduction vs 93272af |
| -------------- | ------: | -----: | -------------------: |
| Front chest    |  1.7290 | 1.6332 |               16.71% |
| Oblique chest  |  1.6708 | 1.4543 |               23.91% |
| Profile chest  |  1.5025 | 1.4139 |               12.94% |
| Profile glutes |  1.7987 | 1.7993 |               20.43% |

- Signed contour differences showed too little lateral width below the axilla combined with excess reach obliquely. Eight finite-difference trials isolated displacement directions. A uniform shear worsened F52 oblique error by 1.02 units versus the previous mesh. Driving the lateral return with the arc dial reversed oblique reach in six of twelve dial sweeps. The retained version follows attachment width and fades with lift. The expanded test includes the lowered, broad case.
- Removing the final suspension pass isolated an existing lower hollow on F41. A test hook accidentally limited radial tension as well as depth. Repeating them separately showed the two interact. Limiting both on low, wide-set forms preserves the original supported overhang check. A new synthetic section test measures bow over 60 mm at 95 mm either side of centre. Prior failed at 6.45 mm, revised lies between 10 and 20 mm. This is a sculpt regression guard, not human ground truth.
- F51 remains the largest front and profile regression against 93272af (+0.1570 and +0.5218). F52 regressed by 0.1753 at 45 degrees. Versus the preceding revision F14 profile worsened by 0.24. Whole-body front and rear errors rose slightly compared with 8f19877, remaining below the original baseline. Front and profile chest still fail.
- Typecheck passed. All 203 existing tests passed, including the expanded dial test. After adding the section guard, the seven impact tests passed separately. No detected crossings in the 90 frozen poses, 310 squat samples or 100 denser squat samples across F44, F42, M15 and F50. The sets overlap. No updated motion or phone verdict.

### Thorax and vertical fullness (thorax11)

Frozen inputs, 93272af to thorax11. Units per 500 standing height. Each improved count compares the same character and region.

| Region        | Baseline | Revised | Error reduction | Improved | Worst increase |
| ------------- | -------: | ------: | --------------: | -------: | -------------: |
| Chest front   |   1.9610 |  1.5575 |          20.57% |    18/22 |    F33 +0.1316 |
| Chest oblique |   1.9114 |  1.4508 |          24.10% |    18/22 |    F36 +0.3353 |
| Chest profile |   1.6241 |  1.2942 |          20.32% |    31/42 |    F24 +0.2544 |
| Glute profile |   2.2614 |  1.8041 |          20.22% |    40/42 |    F50 +0.2069 |

- All four means clear the target for the first time. Profile margins are small. All seven p90 checks pass. Whole-body front, side and back errors are 2.7217, 2.2901 and 2.7792. Each is better than 93272af but worse than c585a20. F52 side worsened by 0.6479 versus baseline. Only six male chest profiles have targets. These are development comparisons after repeated optimization on the sheets.
- The first combined candidate (thorax10) passed the frozen geometry checks but failed both attachment slider sweeps. Removing just the vertical axillary shift or just the collar adjustment did not fix them. Limit the high-lift adjustment to short torsos and fade the rib adjustment with forward projection. The revised sweeps pass. Vertical fullness previously moved the compact profile peak forward 3.77 and 3.76 units for two synthetic masses. The new test requires less than 2 while retaining more than 1 unit of upper slope change.
- Local comparisons baseline11.html (93272af) and thorax11.html (c585a20) use the same 62 dial sets and 186 angle pairs. Reconstructed mean errors on the 86 available chest traces match within 0.000022 units after display rounding. The F37 profile change is easier to see than the F32 change. Some bulky upper arms and hard lower contours remain. No blind verdict.
- Zero detected self-crossing cases in the frozen 90. Mean absolute wrist proxy errors are 0.0468 mm and 0.0422 mm. No new claim about actual hand clearance, motion response or phone cost.
- Typecheck and 205 studio tests passed. Peak travel measured 1.82 and 1.77 units. Zero crossings detected in the 310 squat samples and the overlapping 100 denser samples.

### Displayed arm load (arm9)

Run node studio/tests/pilot.ts --arm --frozen --crossings, then repeat with --validation. The diagnostic uses the same right wrist pose at half and full load, with unloaded start and release controls. It tests one-way contact against the partner's independently rendered arm. The actor body, wrist input and camera were unchanged from 6258517. Each sample uses ray parity against the whole receiving mesh and closest-triangle depth on that mesh. Forearm versus hand is assigned by the first dominant bone on the parent face. The cutoff is 180 mm from the wrist at 170 cm stature, scaled with height. The area-weighted depth integral is a quadrature diagnostic, not exact intersection volume. Between-vertex clipping, tangencies and rays through shared edges are limitations. No claim about the whole arm, backreaction or full actor collisions.

Mean of the per-load peak embedded depth, mm. Twelve development loads on six builds and six validation loads on three builds. The two loads per build are correlated. Numbers from this additional diagnostic do not enter the predeclared multiplier.

| Split and region    | 93272af | 6258517 |  arm9 |
| ------------------- | ------: | ------: | ----: |
| Development hand    |   14.02 |    2.65 |  1.74 |
| Development forearm |   33.77 |   30.64 | 21.77 |
| Validation hand     |   14.55 |    1.57 |  0.07 |
| Validation forearm  |   29.52 |   25.64 | 16.36 |

- The original approach sampled a cropped surface. Nearest normals flipped sign near its cut edge. Switched to the full closed mesh before selecting this version. The original source was replayed using the current diagnostic and frozen joint transforms. The local arm9.html compares the last two columns with matched cuts through the wrist and elbow. Partner curves were checked for equality.
- Extending every projection down the forearm overcorrected near the wrist. A wider first step alone lost up to 386 mL of displayed volume on build 16. Sharing return pressure across the abdomen restored the base mesh to within 1 mL there, yet display relief and subdivision still added about 50 mL. The retained solve integrates swept volume directly on the subdivided contact patch including relief and projects a smooth flank return through the subdivision stencil. Peak whole-body volume difference from the unloaded display is 8.21 mL development and 2.51 mL validation, including changes before this stage. Both exceed some prior results. The earlier wrist slide test still holds its 2 mL gate.
- All 18 forearm peaks decreased versus 6258517, but build 16 still embeds 52.7 mm at full load. The forearm enters the torso at a steep angle. The wrist sphere can clear even with severe clipping farther up the arm. A pressure field inferred from wrist tilt cannot independently resolve the elbow. Actual contact remains a blocking defect.
- The locked benchmark retained all four silhouette targets, zero crossing cases and development/validation mean wrist proxy error of 0.0018/0.0054 mm. All 205 studio tests passed and typecheck passed. After strengthening the slide test, that test passed again and failed against 6258517. The 60 mm forearm section yielded 14.6 mm versus 4.9 mm. The new bounds are a regression guard, not measured human tissue. Mobile timing and visual sign-off remain pending.

### Independent forearm and heel pass (arm40)

The shoulder and wrist on the nine frozen poses permit an elbow swivel in principle. The actual elbow is 113–166 mm behind the wrist along the press direction. The geometric maximum is 53–66 mm in front, ignoring joint limits. A swivel to that extreme would change the reference pose. All joints stay fixed. The new prepass samples a tapered forearm in the incoming tangent frame and sweeps the heel and forearm separately. A wrist correction follows. This only engages near the wrist. It does not cover independent elbow, finger or partner torso collisions.

Use the arm9 diagnostic command above. Same two loads per actor. Local viewer arm40.html compares 2957927 with this change. The arm cut was identical in all 18 pairs. The two full-load views isolate the partner arm, with a hide option for inspecting the receiving surface.

| Mean peak embedded depth (mm) | 93272af | 2957927 | arm40 |
| ----------------------------- | ------: | ------: | ----: |
| Development hand              |   14.02 |    1.74 |  1.32 |
| Development forearm           |   33.77 |   21.77 | 10.42 |
| Validation hand               |   14.55 |    0.07 |  0.00 |
| Validation forearm            |   29.52 |   16.36 |  6.67 |

- Forearm peaks improved at all 18 loads over 2957927. Worst peaks remain 35.15 mm (build 16) and 10.17 mm (build 12). No embedded hand vertex was detected on validation. That does not certify triangle clearance. Whole-body volume drift peaked at 8.28 and 2.81 mL, slightly up from 8.21 and 2.50. The one-way response still has visible overlap.
- A single strong displacement produced a diagonal crease on build 16. Five smaller steps and three passes smoothing displacement reduced the crease. A changing smoothing stencil produced 3.49 mm travel on a 1 mm slide. The final version uses fixed neighbours and fades near the wrist. No greater-than-90-degree normal changes were detected in sampled full-load abdominal triangles within 200 mm, but a local normal rotated nearly 80 degrees on build 22. Strong local strains remain a concern.
- Added a 115-depth approach sweep to the existing slide and release test. Maximum vertex travel on 1 mm steps was 1.37 mm (previous 1.06 mm), within the 1.5 mm limit. Enclosed volume drift stayed below 0.78 mL there. Typecheck and all 205 tests passed. The frozen benchmark retained the four shape gains, zero crossing cases, and wrist proxy errors of 0.0015 and 0.0012 mm. No device, independent material or blind visual verdict.

## arm45 · Both displayed figures

Run `node studio/tests/pilot.ts --arm --paired --frozen --crossings` and repeat with `--validation`. Without `--paired` the arm stays rigid for the one-way comparison. The local arm45.html board compares bd2056f with the paired result at the same 18 loads. This diagnostic was added after v1 and earns no multiplier. The v1 target remains unchanged.

| Mean of peak depth (mm) | 93272af | bd2056f | arm45 |
| ----------------------- | ------: | ------: | ----: |
| Development hand        |   14.02 |    1.32 |  0.05 |
| Development forearm     |   33.77 |   10.42 |  5.39 |
| Validation hand         |   14.55 |    0.00 |  0.00 |
| Validation forearm      |   29.52 |    6.67 |  1.86 |

Every loaded forearm peak decreased from bd2056f. Build 16 still clips by 29.21 mm at full load. The other 16 loads are below 3 mm. On bd2056f the torso came within 3 mm of that build's forearm centerline at a station 140 mm from the wrist. Crushing the arm alone to clear it would be implausible. The arm now samples pressure from the deformed abdomen and yields in cross-section while the pose remains fixed. The transverse map trades depth for breadth. Blending and subdivision still change volume. Maximum absolute source volume changes were 3.70 and 0.52 mL, receiving body changes 8.28 and 2.81 mL. This is a sequential geometric response. It has no calibrated force, independent finger contact or feedback to the receiving surface.

The more aggressive arm43 receiver reached 4.33 mm development mean but failed the 1.5 mm step limit. An early test also fed incomplete shape parameters to the arm and produced invalid coordinates. The updated sweep verifies finite source coordinates, exact unloaded release in the pilot, and relative deformation steps on the moving arm as well as absolute travel on the abdomen. The retained version passed the sweep. The v1 geometry run arm45 retained the shape scores, zero detected self-crossing cases and wrist errors 0.0008 and 0.0012 mm. In the paired renders the wrist edge is smoother on build 16, but from some angles the change is hard to see. No human motion, blind visual or device pass is implied.

## arm54 · Flank continuity under moving load

Repeat the arm45 commands, then run `node studio/tests/pilot.ts --arm --frozen --sweep` with and without `--validation`. The sweep checks 116 positions from −95 through 20 normalized mm. The step is height/170 mm (0.947–1.118 mm here). It requires convergence and caps both peak receiver vertex travel and peak arm deformation after subtracting rigid motion at 1.5 mm per step on the base surface. This is a new regression test, separate from the unscaled sliding wrist test. The validation cases informed refinement. They are no longer independent.

Build 16 exposed a mask edge near the lateral ribs. At full load a point 186 mm along the forearm lay within 6 mm of its axis and moved less than 1 mm. Extending the contact patch alone reduced full-load penetration to 6.23 mm but increased peak approach travel from 5.56 to 8.15 mm. The volume return was amplifying its own response on successive passes. Fixing that field relative to the incoming arm, broadening the onset of forearm contact and limiting the heel and wrist pressure overlap kept all nine sweeps below the cap. Maximum travel was 1.43 mm torso and 1.23 mm relative arm deformation.

| Mean peak penetration (mm) | 93272af | 549026d | arm54 |
| -------------------------- | ------: | ------: | ----: |
| Development forearm        |   33.77 |    5.39 |  1.92 |
| Validation forearm         |   29.52 |    1.86 |  1.46 |
| Development hand           |   14.02 |    0.05 |  0.05 |
| Validation hand            |   14.55 |    0.00 |  0.00 |

The local arm54.html comparison uses 549026d as previous. Worst forearm overlap is 4.66 mm on build 16 and 2.15 mm on validation. Some peaks rose slightly, including build 21 at full load. The wrist sphere means also rose to 0.0117 and 0.0102 mm. V1 passed all shape and geometry checks, including zero detected self-crossing cases. Maximum whole-body volume drift in the loaded tests was 7.90 mL for the receiver and 0.31 mL for the pressing figure.

The hidden-arm view shows a deeper rounded indentation on build 16 but a pronounced diagonal ridge below it. Within 230 mm of the wrist at full load no sampled receiver triangle normal turned more than 90 degrees from unloaded. Build 16 triangle areas range from 0.29 to 2.33 times unloaded. Material plausibility and contact clearance are unresolved.

## arm71 · Bending under pressure

Run the paired and sweep commands from arm54. STRAIN compares the angle between each pair of adjacent displayed receiver triangles before and after loading. Select triangles by unloaded centroid within 230 mm of the wrist scaled by height. Report the absolute change in unsigned angle and the loaded/unloaded area ratio. This measures sharp turns and stretch. It cannot distinguish a natural crease from an artifact. Baseline used the same pilot evaluator with surface.ts from 69fec4d. Compare both loads per actor in local arm71.html. The full-load pictures start with the partner arm hidden.

| Diagnostic                         | Development before | After | Validation before | After |
| ---------------------------------- | -----------------: | ----: | ----------------: | ----: |
| Maximum angle change (degrees)     |              43.58 | 12.53 |             27.43 | 10.90 |
| Mean case p99 (degrees)            |               7.50 |  5.33 |              7.35 |  5.13 |
| Minimum area ratio                 |              0.288 | 0.464 |             0.502 | 0.520 |
| Maximum area ratio                 |               2.33 |  1.92 |              2.04 |  1.87 |
| Mean peak forearm penetration (mm) |               1.92 |  0.96 |              1.46 |  0.57 |

- Broadening the return mask alone left a 27.75 degree bend on build 16. Diffusing recovery alone still allowed area collapse to 0.28. Applying the same graph stencil to displacement after the initial wrist solve reduced both. An unpinned variant opened a 3.56 mm gap on build 13. Pinning near the wrist and sharing the remaining pressure across the heel removed that gap. The exposed flank rounds into the torso more gradually. A diagonal band remains visible on 16.
- Both bend metrics improved in all 18 loaded comparisons. Peak embedded forearm depth reached 2.77 mm. No embedded hand vertices detected to two decimal places. The half-load wrist proxy opened by 0.95 mm on build 15. V1 full-load average wrist error reached 0.0231 and 0.0121 mm. Zero crossing cases detected. The largest development volume drift increased from 7.89 to 8.09 mL. All sweeps passed with maximum torso travel 1.43 mm rounded up and arm deformation 1.30 mm. Typecheck and all 205 tests passed.
- Performance remains a blocker. Local perf71.mjs times resolvePalm followed by yieldArm on copies of unloaded bodies under the frozen full-load transform, 20 warmup and 80 timed calls per build in Node. A single run measured median/p95 of 10.53/16.90 ms for 16 and 6.14/9.67 ms for 15 (previously 9.36/14.35 and 4.82/5.91). This excludes animation and rendering. It exceeds the 1.5 ms desktop target even in isolation. No phone timing.

## arm78 · Cost of paired correction

Run `node studio/tests/pilot.ts --arm --paired --frozen --timing` and repeat with `--validation`. TIMING measures resolvePalm plus yieldArm starting at fixed unloaded geometry under the full transform. 20 warmups then 80 calls per build, excluding copying and display audits. The inputs isolate these stages and differ from the complete pose pipeline. Local matched runs used the same evaluator with full load only, loading eff9190 with resolvePalm exposed for the baseline. Measurements vary with host load. These are single runs, in Node, with no device evidence.

| Time in ms                   | eff9190 | arm78 |
| ---------------------------- | ------: | ----: |
| Median of nine build medians |   10.20 |  2.84 |
| Median of nine build p95s    |   14.87 |  4.38 |
| Build 16 median              |   15.14 |  3.07 |
| Build 16 p95                 |   24.07 |  5.05 |
| Build 15 p95                 |   10.54 |  3.12 |

- First stage. Scalar normal and flux calculations, filtering the triangle search on all axes, caching the pressure direction, and longitudinal bins for the pressing skin reproduced the same SHA-256 hashes of the two base surfaces in all 1,044 sweep samples. An early cache mistake increased iterations on build 15 and was fixed before comparison.
- Second stage. A bounded secant estimate accelerates the narrow contact solve. Integrate volume after the broad press and again near convergence. Delaying all integration until the end took extra iterations on the isolated load and was rejected. The final version uses cached smoothing weights and bone membership. Run the arm54 sweeps and paired audits as usual. Across the sweeps the largest coordinate changes measured as Euclidean vertex distances versus eff9190 were 0.236 mm receiving and 0.172 mm pressing, both on build 16. The final version is not bit-exact.
- On the 18 original paired loads the largest difference in peak forearm penetration was under 0.004 mm. Peak bend stayed at 12.53 degrees or less. Maximum absolute receiver volume drift increased from 8.09 to 8.54 mL on development and 2.64 to 2.90 mL on validation. Full-load wrist proxy error means were 0.0034 and 0.0039 mm and v1 detected zero self-crossing cases. The 1.5 ms desktop p95 budget is still missed on all nine builds before tick work or rendering.

## Foot orientation against the motion source

Secondary diagnostic against 1559adf. Rebuild with `node studio/tools/build-orbit.ts A5 --review` using the isolated F51 and F52 numerical fits and CMU BVH files. The exporter now checks each foot after IK by undoing the clip heading and recorded ankle rotation, then comparing the rig toe and transverse axes in the BVH bind frame. Reject a toe direction error of 0.0001 in unit vector distance or a transverse dot product at or below 0.999999. This checks the orientation transfer convention. It does not establish anatomical ground truth.

| Maximum across both builds                     | Run before | Run after | Fall before | Fall after |
| ---------------------------------------------- | ---------: | --------: | ----------: | ---------: |
| Transverse axis error, degrees                 |     179.94 |     <0.01 |      179.97 |      <0.01 |
| Local ankle rotation per 120 Hz frame, degrees |      85.22 |      7.59 |       61.89 |      13.61 |
| Lower leg correction change per frame, mm      |      27.26 |      8.10 |       27.60 |       5.15 |

The former world-up cross product lost roll as the toes swung through vertical. The recorded rotation carries the bind frame continuously. All other exported joint rotations matched the earlier A5 pack. Floor estimates moved by up to about 3 mm. For each lower-leg, foot and toe vertex on the base mesh, subtract skinned from final world position and take the norm of the change in that vector between consecutive displayed ticks at zero support. Across 2,718 transitions including squat, jump and leap, none exceeded 10 mm after the change. This diagnostic also captures genuine movement and is excluded from multiplier claims.

On the new export, 18 sampled F51 run and 39 F52 fall display meshes agreed within 0.000001 mm across full replay, strides 2, 4 and 8, direct seeks, reverse and irregular replay. The separate F52 jump thigh correction at frame 107 still reached 31.62 mm. Motion realism and phone playback remain unverified.

## Knee and hand contact during the jump

Secondary development window selected after observing an error. Compare against d97190b on CMU 143_06 with A5, support off, displayed ticks 90 through 124 inclusive at 120 Hz. Reproduce the current check with `node studio/tools/build-orbit.ts A5 --review --check-jump`. It evaluates full precision poses and ticks before export. The comparison used the same seven-decimal exported inputs for both solvers. The independent variable is the mesh correction, with all joints fixed. Adjacent frames are correlated. The existing Body detector covers the chart from -0.46 to 0.625 and can miss crossings farther down the shin.

| Build | Frames with a detected crossing before | After | Peak frame change in correction before (mm) | After (mm) |
| ----- | -------------------------------------: | ----: | ------------------------------------------: | ---------: |
| F51   |                                   7/35 |  0/35 |                                       11.84 |      11.84 |
| F52   |                                  13/35 |  0/35 |                                       31.68 |      21.53 |

Use the same final-minus-skin change as the foot diagnostic over all base vertices. F52 tick 107 fell to 15.77 mm. The maximum moved to tick 106. The number of F52 changes above 10 mm rose from three to four and F51 above 5 mm rose from five to eight. The contact can still release quickly. A plane extended past the knees can overcompress a crossed shin. No claim of measured tissue fidelity.

The first surface-normal bound (ct82) restored an intersection in development case 2/2 and failed the forward bend test. Retaining half the original lateral travel in the bound (ct83) cleared both. All 205 tests, typecheck and the frozen geometry runner passed. The glute profile improvement eased from 20.22% to 20.14%. The four shape gates are close to their thresholds. The local motion83.png shows F52 run tick 48 compared with the previous A5 recording and jump tick 106 against d97190b.

## Probe experiment protocol

Secondary numerical comparisons only. Before running candidates, use the previously explored 15 relaxed R1–R4 profiles for development. Reserve the remaining 31 pooled profiles for transfer, reporting R5–6 separately from the active conditions. These are related measurements on the same cohort and previously available summary data. No blind or participant generalization claims for surface response. Compare a unilateral membrane under tension with a local restoring force against a Gaussian matched to the tip curvature and the two existing nulls. Set the membrane decay length once on development by minimizing equal-profile absolute error over integer lengths from 2 to 80 mm. No condition, depth or site-specific retuning. Use the 10 mm hemispherical obstacle and 110 mm domain in the published axial section. No measured preload or contact ring geometry available. Check the chosen length at half the radial step. Reject for transfer if either mean or p90 misses either existing comparator on the remaining 31. This tests a continuum response candidate prior to mesh integration.

For force use the original ten held-out-person folds. Compare the frozen linear and median responses to a symmetric trimmed mean dropping one highest and one lowest training observation at each eligible depth. Report every person and retain the original mean and worst-person rule. No person-specific adjustment.

### Probe results (ct87)

Run `node studio/tests/indentation.mjs` at the repository root with the local S1 and screened CSVs. The runner verifies SHA-256, reports participant errors and writes raw predictions to .local/forma-gates/indentation.json. Copy that file before rerunning. The paired curves are in the local Probe-review.html. To compare with 9b019c1 use the same runner and volume helper with that revision's surface.ts. The old analytic kernel in the contract differs from the actual old mesh.

- Force rejected. Among 433 eligible estimates and 39 omissions, trimmed mean error was 2.9317 N, ahead of the spring (3.5961) but behind the median (2.7248). Worst person error fell from the median's 5.5909 to 5.4114 N. No force prediction added to the product.
- Radial membrane. Minimize tension and a quadratic displacement cost outside the obstacle by eliminating annuli from the boundary inward. The recurrence assumes a contiguous contact disc. The evaluator verifies the equilibrium or contact inequality at each interior node. A fitted 30 mm decay length at 0.125 mm resolution gave 0.846 mm development mean error. Halving the step changed individual predictions by at most 0.00082 mm.

| Mean / p90 absolute error in mm |          Zero | Old analytic kernel |      Gaussian |      Membrane |
| ------------------------------- | ------------: | ------------------: | ------------: | ------------: |
| 31 transfer profiles            | 2.473 / 4.480 |       5.459 / 7.815 | 1.226 / 2.078 | 0.608 / 0.856 |
| All 46 pooled profiles          | 2.861 / 5.674 |       5.737 / 8.577 | 1.361 / 2.378 | 0.685 / 1.114 |

- Actual mesh. A broad membrane correction repeated until clearance gave 2.795 mm development mean. Retain the initial displacement and localize the remaining correction to the tip. Removing diffusion gave 1.431 mm but left the stability of pressure around a moving tip untested. Keep diffusion. Apply the response to near-normal loads and fade it out under a glancing forearm. Scaling length with stature and applying a 10 mm probe fit to a 22 mm wrist are engineering assumptions.
- Approximate R1 through R4 on one supine torso, measuring both directions longitudinally on the subdivided surface. The 15 relaxed profile errors fell from 6.331 / 10.453 to 1.681 / 2.569 mm mean / p90. Compared with 15 activated targets using the same relaxed model they fell from 5.400 / 7.721 to 1.428 / 1.928 mm. All 30 improved. Zero displacement still beat eight shallow profiles. Tip clearance error stayed below 0.012 mm but vertical depth missed by up to 2.754 mm on the curved surface. No matched preload, ring, activation, rate, side or back mesh, or independent human validation.
- A separate axial sweep with a standard wrist reached the upper thigh near chart (-0.082,-0.074,0.103). The prototype failed to settle on 82/91 approach and 91/91 angular samples compared with 83 and 91 previously. The abdominal influence there is only 0.06. This requires a separate thigh contact solution. Two abdominal sites settled throughout. The 18 paired loads still had up to 2.77 mm of forearm penetration. Frozen geometry passed with zero crossing cases. No multiplier claimed.

## Thigh contact protocol

Secondary contact experiment against 7dde885. Use the existing axial probe with a 22 mm radius. Sweep from 0 to 36 mm at 1 mm intervals on a supine neutral 170 cm male and builds 12 and 16. Repeat on builds 13, 15, 17, 18, 21 and 22 after development. Chart sites (-0.082,-0.074), (-0.12,-0.14), (0.13,-0.21), (0.10,-0.015), (0.095,0.045) include abdominal controls. Reuse the exact original off-axis site for the neutral first case. Measure signed closest triangle distance on the full displayed surface independently of the solver. Target at most 1 mm absolute clearance error from 9 through 36 mm travel, no failed solves, below 2 mL drift, maximum 1.5 mm vertex travel for a 1 mm step, and no new full-load crossings. Report motion beyond 150 mm. Keep the prior angular sweep, paired arm tests and frozen shape and contact gates. A geometric proxy cannot establish human tissue fidelity.

### Thigh results (ct91)

Run `node studio/tests/indentation.mjs --thigh` using the same local pack. This also runs the abdominal reference comparison. The measured section viewer is .local/forma-gates/Thigh-review.html. The comparison uses the same inputs at both revisions. The section shows the highest surface along a vertical line in a longitudinal slice. The signed gap uses closest triangles in 3D. The viewer was exercised over all 555 settings in Node, without browser or phone inspection.

- The original neutral hip site failed 33 of 37 solves. At 28 mm travel its signed gap changed from -10.612 to -0.014 mm and whole-mesh volume change from -18.07 to -0.47 mL. At the mid-thigh control 7dde885 reported success even when penetration reached 35.9 mm. The earlier search did not cover the loaded skin.
- Extending the contact patch alone closed the gap but sent the displaced volume to the abdomen. Weighting the recovery by the proportion of loaded thigh surface moved it closer to the load. A narrow residual at depth moved a vertex 2.03 mm between successive millimetres on build 16. The retained change broadens that residual up to 60% as the load moves down the thigh. These are empirical choices.
- Across 45 approaches, 1,665 solves succeeded. All 1,260 samples at depths 9–36 mm used an exhaustive signed closest-triangle check. Worst gap 0.176 mm, absolute volume drift 0.499 mL, maximum 1 mm step response 1.440 mm. Motion farther than 150 mm reached 5.73 mm. The existing Body detector found no full-load crossings within its bounds. No contact equivalence to human thigh tissue is claimed.
- At the original off-axis location, 0/91 approach and 0/91 angle solves failed versus 82 and 91 previously. Maximum motion at one-degree angular steps increased from 2.28 to 2.59 mm there and 2.63 to 2.83 mm at centre. Angular steps rotate a 280 mm arm. No angular speed gate was set. Supine sites alone leave seated and folded thighs unverified.
- All 205 studio tests and typecheck passed. Frozen geometry and the 18 paired loads remained clear of detected self-crossings. Mean wrist proxy error rose from 0.0034 to 0.0048 mm on development and fell from 0.0039 to 0.0037 mm on validation. Average R1–R4 relaxed mesh error shifted from 1.6806 to 1.6810 mm. A preliminary Node timing run of the isolated wrist solve for five neutral 22 mm presses measured 3.78–7.11 ms p95 (80 samples after 30 warmups per site). This excludes the pressing arm correction, tick work and rendering. The cost target remains unmet.

## Seated and squat extension after 855769d

Additional development diagnostics only. The v1 multipliers and blind gates remain unchanged. The local Shape-audit.html compares ct97 to 93272af on all seven numeric measurements with missing targets omitted. All 28 sort and view combinations returned the expected row counts under a Node DOM stub. Browser rendering is unverified.

- Reproduce the obstructed lap with the thigh command above. At chart (0.14, -0.29) in the seated pose, a 22 mm sphere tangent to the thigh already intersects a resting forearm by 9.30 to 20.27 mm. Isolating the 855769d surface solver with the same knee change, 160 of 333 steps were reported settled with over 1 mm residual. With local forearm compression, 260 steps settled, none of those exceeded 1 mm and 73 remained blocked. Worst residual across **all** steps fell from 20.27 to 11.78 mm. The 9 mm scaled tissue cap is empirical. The warning leaves joints fixed. This is a wrist proxy, with no guarantee for fingers, deep overlaps or the actual paired surface.
- An exploratory sweep used both seated and deep squat, the same nine builds, five thigh sites and 37 depths per path. Four additional squat paths started with more than 1 mm overlap. A broader load and local normal weighting kept peak vertex travel per millimetre at 1.357 mm across 90 paths. Absolute volume drift peaked at 0.809 mL. Earlier enforcement of knee fold ordering cleared a pre-existing crossing on seated build 15. No crossings detected in Body bounds at the 90 full loads. Only the nine seated forearm paths are added to the tracked regression test.
- Supine retest across 45 paths peaked at 0.081 mm absolute gap at depths 9 to 36 mm, 0.498 mL drift, 1.439 mm per step and 5.75 mm remote movement. The ct97 frozen geometry suite passed, including 0/90 crossing cases. All 205 studio tests and typecheck passed. No independent human or mobile validation is implied.

## Contact and subdivision cost after a1ba80b

Keep the original quality gates. Reject speedups that change vertex data in matched tests. Compare to a1ba80b using the same unloaded skin, rig, load and chart. Node timings exclude rendering and are sensitive to host load.

- Run the thigh command with --timing for the single-solver diagnostic. It times a 22 mm axial approach at each of the five existing sites on the neutral build and builds 16 and 15. Thirty warmups, 80 timed calls per site. Local paired99.mjs alternates old and new call order and compares every output byte. Across 15 sites the median of site p95s went from 6.182 to 4.463 ms. P95 improved at every site, by 21–32%. All 1,650 pairs matched. The earlier variant without cached relief measured 4.776 ms.
- Reuse the initial refinement when the broad contact pass did no work. Accumulate all three coordinates in one traversal of each neighbourhood. Cache signed relief by its five scalar coefficients, keeping normals pose-dependent. The cache is tested across in-place edits and actor changes. On five builds switching every ten calls, full figure subdivision with relief matched byte for byte in 450 alternating pairs. P95 after 50 warmups went from 1.507 to 1.007 ms. This excludes seating and rendering.
- On 150 seated and deep squat loads across builds 0, 15 and 16 (five sites, travel every 9 mm through 36 mm), concatenated base vertex SHA-256 matched a1ba80b. Frozen geometry perf100 passed, as did the supine and lap regressions and 35-frame A5 jump check.
- The arm78 paired timing command on development and validation measured 5.043 ms median of nine build p95s with a range of 3.484 to 8.477 ms. These are separate full partner loads. The 1.5 ms desktop target is unmet even before adding tick work. No phone, rendering or thermal measurements.

## Jump extension across all 62 builds

Development diagnostic against d06e53c. Same CMU 143_06 window and pose inputs as the earlier A5 diagnostic. No pose edits. Count frames with at least one detected Body intersection. Frames within a character are correlated. This is an extension chosen after seeing failures, outside the two locked multiplier claims.

Run node studio/tools/build-orbit.ts GROUP --review --check-jump for F1, F2, M1, M2, W1 through W4 and A1 through A5. The local review pack is required. The command now reports every character in the requested group before returning nonzero on any crossing. The 62-build runs used an isolated instrumented copy of the same check, recording every failed tick, first crossing per frame and peak correction by vertex. A5 passed and W1 returned failure as expected on F14 tick 105 and F15 tick 90 with the tracked command.

| Variant                         | Affected builds | Affected frames of 2,170 | Steps over 10 mm |
| ------------------------------- | --------------: | -----------------------: | ---------------: |
| d06e53c                         |              33 |                      355 |              288 |
| Reserve quadriceps relief       |              18 |                      122 |              288 |
| Also use a shared posed section |              18 |                       58 |              288 |

The final failed frame set is a subset of the original. F03 went from 15 to zero, M11 from 30 to three. The guard accounts for relief added after solving and compares opposing skin in a common section along the mean femur when the legs are close to parallel. A shared section alone left 12 failures on F03. Increasing fingertip pressure and spreading it farther reduced M16 peak travel from 62.95 to 48.46 mm but still left seven crossing frames and exposed other collisions. That experiment was excluded.

The local Jump-clearance.html shows all frames and synthetic sections at 77% along the femur for F03, M11 and F52. The smallest horizontal clearance at tick 106 changed from -5.78 to +3.68 mm on F03, -6.27 to +3.91 mm on M11, and +1.57 to +3.74 mm on F52. The extra gap on F52 can look like floating contact. A single slice is not a minimum 3D distance. Node checked 210 detail and overview combinations and 413 timeline marks, with no browser or device inspection.

The worst correction remains 62.95 mm on M16. Remaining crossings include fingers, the outer thigh folding into itself and the torso. Only the first pair per frame is known. The detector omits lower shins and feet. The leg109 frozen geometry run passed, as did typecheck, all 206 studio tests and the supine and obstructed lap regressions.

### Hip fold during a jump (thigh131)

Compare af6043a on the same CMU 143_06 ticks 90 through 124, all 62 builds. Reproduce with node studio/tools/build-orbit.ts GROUP --review --check-jump for F1–F2, M1–M2, W1–W4 and A1–A5. Collect all groups even when one reports crossings. The development run used four partitions of the same presets and captured the first detected pair at each tick.

The front hip crease can fold back onto itself under partial flexion. Compare the projected heights of two weighted rows of material. When their order collapses, release the lower row down the torso and return the swept volume away from that crease. The first version passed the 90 frozen cases but failed seven studio tests including Sprint and Lunge. Fade out in deep flexion where the crease wraps around the joint and vertical ordering loses meaning.

- Failed frames fell from 58 to 37 of 2,170, with no newly affected frames. Affected builds fell from 18 to 16. Frames cleared by build were M16 (3), M12 (3), F44 (3), M15 (2), M02 (2), M13 (3), M09 (3), F45 (2).
- Local Hip-sections.html cuts both display meshes through the midpoint of the original triangle intersection parallel to the sagittal plane of the hips. At M16 ticks 101, 102 and 103 the exported polylines have 1, 3 and 3 strict crossings before and zero after. The comparisons are diagnostic slices selected from known failures.
- Correction steps over 10 mm stayed at 288. Peak correction change was 62.94 mm versus 62.95 mm. M16 still intersects the hand at 104–107. Stronger pressure and wider propagation reduced this to one frame in a separate trial but raised peak movement on M14 from 38.48 to 44.57 mm and F52 from 21.53 to 26.46 mm. Excluded.
- All 206 studio tests, typecheck, A5, thigh indentation and frozen geometry passed. This result establishes neither contact realism nor a multiplier on the held reference comparisons.

### Local thigh recovery after contact (decay139)

Compare ec14395 to the same full jump window and 62 builds. Inputs held constant. On M16 at frame 107 the maximum right hand vertex travel was 48.5 mm, while the lateral stage at upper leg vertex 4461 changed from 70.8 to 7.6 mm displacement. The point-to-triangle estimate of maximum hand overlap before that stage fell from 63.9 to 31.1 mm. The discrepancy suggested the pressure footprint was leaving the surface too fast. These are different quantities on a retargeted skeleton and cannot be subtracted to estimate physical error.

Keep a decaying bound on the inward displacement per affected thigh vertex. It follows material coordinates, so the same patch can recover even when the finger moves away. The current obstruction always has priority. Return volume in the same frame. A 16.3 ms time constant retains about 60% at 120 Hz. This is an artistic choice. We lack matched measured high-speed tissue release. Stronger pressure with recovery cleared more hand crossings on M16 but increased peak displacement from 96.3 to 102.9 mm, and worsened M11 peak step from 42.27 to 44.73 mm. Excluded.

- Peak correction step fell from 62.95 to 47.71 mm overall. M16 fell to 42.55 mm, F44 from 51.05 to 36.58, F14 from 44.93 to 30.53, F52 from 21.53 to 17.41. M15 remains at 47.71. Nineteen builds improved by over 1 mm. The largest increase was below 0.004 mm. The existing count over 10 mm fell from 288 to 282. Exploratory count above 30 mm fell from 57 to 31.
- Detected crossing frames fell from 37 to 35 out of 2,170. No new frame failed. M14 and F15 each cleared one frame. Fifteen builds still have crossings. The sharp dent and finger clipping on M16 at peak contact remain.
- Clip export stores sparse residuals from the kinematic pass before applying new contact. Rebuild orbit clips with the new history format. Recorded playback on M16, F44, F14 and F52 reproduced the same peak steps to within 0.01 mm and the same failure counts. Full frame equality with live motion is not implied. Added compressed pressure data ranged from 2,163 to 81,664 bytes per support level through the measured window.
- Local Hand-recovery.html shows the two solver responses on identical pre-contact inputs at frames 99 through 114 for five builds. Replayed peak steps agreed with rounded full-run measurements within 0.005 mm. Node checked 320 WebP dimensions, synchronized frame selection, stepping and hand visibility. Recovery.html lists all builds. No physical phone or blind rater check. Typecheck, 207 studio tests and the frozen geometry checks passed.

### Oblique fingertip contact and display volume (palm155)

Same jump protocol, against 55f4952. The tracked --check-jump now reports the signed volume change in mL between the unloaded and loaded display meshes at each sampled tick, plus 34 unrounded step sizes in mm. This is whole-body drift across lateral contact, not independent per-region conservation. The 62-build pass used four partitions with the same pose inputs and an extra uncorrected display evaluation on a copy of the loaded base buffer.

- Refine after the first volume return. Find the nearest deformed outer-thigh triangle to each distal finger sample on a smoothed base mesh with relief allowance. Blend local normals, then return the newly displaced volume away from contact. The exact subdivided prototype cost too much in the all-pairs probe. Reducing the first pressure by 9% still increased M11 step size and lost clearance on M16 at the lower gain.
- Body crossing frames fell from 35 to 12 of 2,170 on six builds instead of 15. No new failed frames. M15 retains seven torso/hip crossings, M11 one inner fold, and F14, F44, F45 and M16 one upper-arm/torso crossing each, based on the first detected pair. A later pair can be hidden. Ticks 104 through 107 on M16, M11, M09, F14, F50 and F52 included 13 frames of positive estimated penetration from hand vertices against nearby thigh and pelvic triangles. All 13 became gaps, mean 1.74 mm and maximum 3.55 mm. Local Fingertips.html shows the sections through the original deepest sample. This is an overcorrection, especially at M16 tick 105.
- Step count over 10 mm stayed at 282 and maximum remained 47.71 mm to two decimals. Exploratory steps over 30 mm increased from 31 to 38. M11 rose 5.10 mm to 47.37 mm. No release claim.
- Display correction compares the same loaded geometry with and without the last lateral stage, including Loop subdivision and normal relief, then adjusts free skin on the loaded leg. Normal movement is limited to 1 mm. The association uses the original evaluated vertex buffer. Copying the buffer omits the adjustment. Partner scenes are excluded. Against the same new fingertip solve with display correction disabled, mean absolute drift fell from 1.1270 to 0.0813 mL, p95 from 5.101 to 0.443 mL and maximum from 24.93 to 9.51 mL. No sampled frame worsened by more than 0.1 mL. These diagnostic measures are outside the locked multiplier claims.
- Four synthetic standing presses on builds 3 and 6 that clipped on 55f4952 now pass Body clearance. Adding the display correction reduced drift on those presses from 17.75–44.13 mL to 0.04–0.25 mL. Track with a 1 mL limit. Typecheck, all 208 tests, the A5 jump group and frozen geometry passed.
- Performance fails the desktop incremental budget. On the deeper build 3 standing press, alternating original and copied buffers in Node for 30 warm-up and 60 timed pairs, display update p95 rose from 0.94 to 3.25 ms. The footprint search and tick cost are additional. No phone measurement or blinded visual verification.

## Display volume and reference checkpoint, efficient160

On the same contact inputs as 74b8701, evaluate the unloaded comparison only over the affected subdivision stencils, including the rings needed for relief normals and volume integration. Revert to full evaluation for loads outside the mask. Always compute the loaded display everywhere.

- Compared every displayed coordinate with full evaluation over 62 builds and 35 jump frames each. Zero differing coordinates, 938 partial evaluations and 1,232 bypasses. The same 12 frames failed clearance. The jump checks return failure on those groups. Four additional synthetic out-of-region perturbations took the full path and matched. A repeat after rendering a different mesh is covered in lineup.ts.
- Rotated copied-buffer bypass, full and regional updates for the four standing presses in lineup.ts, 100 warmups and 100 timed triplets per press in Node. Full p95 in ms was 1.862, 3.580, 3.556, 2.206 against regional 1.286, 2.038, 2.037, 1.292 and bypass 0.539, 0.833, 0.827, 0.546. Excludes contact search and clock work. Desktop and phone budgets remain unproven. Rejected a separate triangle box pruning experiment because the small, inconsistent timing improvement did not justify more contact code.
- Frozen benchmark against 93272af with unchanged dials passed the automatic geometry checks. Error reductions were 20.73% front chest, 24.10% oblique chest, 20.32% side chest and 20.14% side glutes. Whole-body front, side and rear improved 4.64%, 4.80% and 3.88%. Largest side regression was F52 (+0.6479 per 500 height). These are cumulative changes across the branch. The regional calculation itself provides no shape gain.
- Zero detected crossing cases of 90 against 11 originally. Mean absolute wrist sphere gap in mm went from 15.6068 to 0.0048 on development and 18.4211 to 0.0037 on validation. A sphere can be constrained exactly while the visible hand still floats or penetrates. Neither result establishes human contact accuracy. Motion, external reference, phone and blinded visual gates remain separate.

## Hip compression and rear arm swing, bridge173

Compare c5f5f2c to this revision using the existing jump protocol. Ran the 13 actual groups with --review --check-jump. All exited successfully. Verified the same 62 unique IDs, 35 ticks and 34 step measurements each, with unchanged pose inputs.

- Earlier detection found seven M15 and one M11 hip crossings plus four rear arm crossings. Simply enforcing vertical order displaced the fold deeper into the joint. Relaxing all three coordinates without a lateral bound made the thighs cross. Carrying the chart curvature in the pelvic frame with one-sided lateral movement cleared the central fold. A first attempt activated on one flexed leg and failed five Recline stretch tests, worst 3.079. Requiring femoral convergence restored the five worst stretch ratios to 1.35. Blend once after the iterations to control the onset.
- The restored hip exposed a second contact at the M15 abdomen. Extended fingertip sampling up the flank and faded the displacement below the ribs. Without the fade, the 106th tick jumped 51.50 mm. Started arm pressure on rear as well as forward swing so an edge between sparse samples can clear the ribs.
- Detected crossing frames fell from 12 to zero of 2,170. This is the existing torso and limb detector, excluding lower shins, feet and the top of the head. The window covers 35 ticks of one jump, not all motion. No additional multiplier claim. Local Jump-sections.html cuts through the original first crossing in each affected frame, with the identical plane on the revision and paired results for all builds. Verified the original intersection segments, the cut data and the controls in a Node DOM stub. Actual phone rendering is unverified.
- Maximum change in skin correction per tick went from 47.710 to 47.701 mm. Steps above 30 mm remained at 38. Steps above 10 mm rose from 282 to 283, with F44 at tick 97 moving from 9.99 to 10.08 mm. The largest individual step increase was 2.01 mm on M11 at tick 99. Across the 62 per-build peaks the largest increase was 0.243 mm on M10. Whole-body absolute display volume drift in mL went from 0.0813 to 0.0821 mean, 0.4426 to 0.4451 p95 and 9.51 to 9.51 maximum. The large steps and hand contact accuracy remain open.
- Typecheck, all 208 studio tests and the frozen bridge173 geometry comparison passed. External material, motion, performance and blind review gates remain open.

## Moving pressure and abdominal volume, spread186

Compared with e102eec on the same CMU jump window and hand paths. Used all 13 groups with --review --check-jump. Verified 62 matching unique build IDs, 35 frames and 34 inter-frame steps per build. This is a motion diagnostic outside the original multiplier claims.

- At peak load a right-hand vertex on M11 and M15 already moves laterally by about 31 and 32 mm per tick before the contact stage. Keep the incoming motion fixed. Test the change of the correction from skinned to final base vertices. Even perfect clearance can leave an abrupt response.
- Rejected a broad reduction of the propagation gradient that introduced inner hip and knee crossings. Restricting propagation to the anterior curve cut steps over 30 mm from 38 to 17 but still failed a forward bend volume check and a standing oblique press. In the next candidate, taper spread under deeper loads and allow the flank to recover with a shifted exponential. The 34 ms time constant and 4.5 mm offset at 170 cm are tuning choices, without a matched human recovery measurement. Check decay under uneven tick splits. Two hip crossings returned at tick 108. The final version excludes the compressed part of the fold from the volume return and lets abdominal contact activate a separate abdominal display mask. The display correction remains one net volume adjustment, limited to 1 mm. This does not guarantee local volume.
- All 2,170 frames passed the existing crossing detector in both versions. Steps above 10 mm fell from 283 to 262 and above 30 mm from 38 to 13. F14 peak fell from 30.97 to 18.21 mm, M11 from 47.41 to 36.87 mm, F44 from 36.68 to 28.16 mm. Maximum fell from 47.70 to 44.70 mm on M15. F52 had the largest peak regression at +0.136 mm. Whole-body absolute display volume drift under lateral contact fell from 0.0821 to 0.0552 mL mean, 0.4451 to 0.3753 mL p95 and 9.51 to 2.10 mL maximum.
- Secondary replay on M11, M15, M16, M09, F44, F14, F45, F36, F03, F52, F50 and M14 used fixed pre-contact geometry with pressure advanced from tick 94. Across ticks 97–115 and chart heights from -0.45 to 0.30, pooled RMS correction change fell 3.0% and RMS second difference fell 12.4%. The latter worsened on F03 and F52. Summed absolute contact displacement rose on 11 of 12 bodies. This is a broader and longer response. M16 still has up to 103 mm local movement from contact. Peak edge stretch on M15 is still 2.59 times rest in this replay.
- Node timing for ticks 94–115 including inertia, surface and display update, three warm-up clips then five timed clips, revised then previous process. M11 p95 went from 13.57 to 12.90 ms, M15 from 12.26 to 15.07 ms. M15 maximum pressure entries grew from 41 to 104. This is a small diagnostic excluding rendering and does not clear the incremental or device budget.
- Local Contact-replay.html shows matched display sections from 11 builds and paired results for all 62. The slice follows the unloaded vertex of the earlier peak, oriented from the nearby hand at that tick. Compared recorded steps with the group results and checked 836 view states in a Node DOM stub. No actual mobile rendering or blind visual sign-off. Typecheck, all 209 studio tests and frozen geometry passed. Rebuild older motion exports to include the new pressure history.

## Edge strain on jump 143_06

Correction to the previous entry. The 2.59 figure on M15 was relative to the padded constraint length, not rest. The reference here is the longer of the unposed fitted edge and the standing edge, before the allowance of 35% plus 0.6 mm. Count one event per base mesh edge per tick above twice that reference. This secondary diagnostic has no multiplier claim.

- Run build-orbit.ts with --review --check-jump across the same 13 groups. Compare e00fe89 with the same instrumentation and numeric inputs. For prior strain alone skip the expensive display check, verify every step against the earlier full run, and use that earlier run for display measurements. Discard the first mixed-version prior run. Separately recomputed the reference from both meshes at each prior peak and replayed those edges in both versions.
- The hip bridge reconstruction stretched M15 edge 4354 to 10961 at tick 106 from 3.99 mm before contact to 10.81 mm after. Reference 2.65 mm. Allowing inward displacement near the middle still left 26 events above twice even the padded constraint in the short replay. Instead tighten the late pre-contact edge pass and solve stretch again after bridge and fingertip contact, before remaining volume recovery. Do not skip that pass when initial flux cancels. Revised length at the same point 5.01 mm. M16 peak edge went from 11.78 to 5.83 mm at tick 104.
- 6,529 events on 62 builds fell to 20 on five. The worst ratio across all edges fell from 4.09 to 2.64. Peak ratios improved for all builds. F35, F36, F34, F37 and F18 still exceed twice reference at the chest. Zero crossings in 2,170 frames. Steps over 30 mm stayed at 13 with maximum 44.70 mm. Mean absolute display volume drift rose slightly from 0.0552 to 0.0558 mL, maximum 2.10 mL.
- Typecheck, 209 tests and strain188 frozen geometry passed. The local Stretch.html comparison includes every character, with 35 ticks on the prior peak edge and reference sheet errors against 93272af. Exercised all chart states in a DOM stub. No phone or perceptual verdict.

## Settled fold timing and full clips

- On the five remaining builds the settled chest correction came after relaxation. Moving the same pass after settling and adding a second pass both cleared the short replay. Kept the move. Across 62 builds, 143_06 ticks 90 through 124, peak stretch fell from 4.0865 (e00fe89) to 1.8956, 6,529 edge-tick events above twice reference to zero. All builds improved on peak ratio. No detected crossings in that window. Steps over 30 mm unchanged at 13. Mean absolute display volume drift 0.0551 mL, p95 0.3754 mL, max 2.0952 mL.
- The jump window alone misses real failures. Run node studio/tools/build-orbit.ts W4 --review --sample-motion=M15 and node studio/tools/build-orbit.ts A1 --review --sample-motion=F35. Sample crossings and display volume every twelfth frame from tick zero on all five clips. Measure strain and correction steps every frame. The command exits nonzero on any crossing. The detector omits parts of the head and lower legs. Keep pose, clips, physical settings and sampling fixed. Count each sampled frame once. Report failures for each clip and any new failed frames, even if the total improves.
- Compared with e00fe89, both versions failed on the same 54 of 228 sampled frames. F35 squat 0/25, fall 2/26, jump 3/26, run 4/12, leap 2/25. M15 squat 2/25, fall 20/26, jump 7/26, run 12/12, leap 2/25. First M15 run crossing is between fingers. Other first hits include thigh against thigh, thigh against torso and arm against torso. The ten jump failures are later than tick 124. These are two stress cases, not a population estimate. Keep this secondary suite separate from the frozen 90 cases.
- Local Stretch-audit.html reports matched traces, cumulative reference errors and full-clip results. Verified prior peak lengths independently against standing and fitted unposed coordinates, compared all secondary non-jump results to the diagnostic replay and exercised chart logic in a DOM stub. All 209 tests, typecheck and frozen strain190 geometry passed. The new sample commands correctly fail. Blind, phone and real material evidence pending.

## Staggered thigh contact

Compared against e53a98a with unchanged poses. Count failure once per frame as above. In a separate diagnostic collect all intersecting pairs. The first finger hit hid thigh-to-thigh intersections in nine of M15's twelve running samples. Replaying the saved pre-lateral surface still showed the thigh failures. These are development cases.

- A single separating plane could move skin by over 100 mm. Point proximity alone missed contact through the shared root. Project the inner thighs onto a common section of the posed femurs and relax the shared root within each pass. Run this before volume recovery. Blend back once from the original positions with a response that depends on load and knee convergence. No pose edits. The coefficients are tuning choices.
- A strong smoothstep response dropped sampled failures from 54 to 40 but over-separated the legs. With a staggered synthetic stride at weight 0.78 and turn -20 degrees the horizontal clearance at 46% of thigh length went from 11.5 mm overlap to 11.1 mm gap. A saturating response reduced the gap to 1.9 mm but gave up two jump frames. Blend toward the stronger response when knee spacing along the pelvic axis is closing. This retained the 1.9 mm gap and cleared both frames. Gap is calculated in the plane perpendicular to the mean thigh axis at equal projected depth with rows every 0.25 mm. There is no independent human target for this gap.
- The new lineup test checks 18 stride poses and bounds whole-mesh volume range at 65 mL. Confirmed that it fails before and passes after. In the denser 21-angle sweep per weight, 36/63 poses had crossings before and none after. Whole-mesh volume range at weights 0.55, 0.78, 1 fell from 92.4, 113.7, 135.0 to 8.9, 17.9, 25.4 mL. Whole-mesh volume does not prove local tissue conservation. This sweep was used for tuning.
- Sampled full clips went from 54 to 40 failed frames of 228 with zero new failed frames. In squat, fall, jump, run and leap order F35 went from 0/2/3/4/2 to 0/1/1/0/2. M15 went from 2/20/7/12/2 to 2/15/5/12/2. F35 running peak correction step improved from 10.84 to 8.25 mm but fall peak worsened from 13.64 to 13.69 mm. M15 still has a 67.09 mm jump step outside the short window and adjacent fingers crossing during the run.
- In the 62-build jump window all 2,170 frames remained clear and no edge doubled. Steps above 30 mm stayed at 13. M04 peak increased by 0.35 mm. Mean absolute display volume drift went from 0.0551 to 0.0550 mL, maximum 2.095 to 2.100 mL. Typecheck, 210 tests and frozen geometry legs210 passed. No new multiplier claim.
- On cached F35 and M15 unloaded vertices after 400 warm-ups the incremental projection block took 0.45 ms p95 active and 0.01 ms idle in Node. No device or full pipeline timing claim. Local Stride-3D.html stores paired cropped display meshes at 0.1 mm resolution and five sections. Stride.html contains just the sections and results. Verified data and controls with DOM and renderer stubs. Chrome helper unavailable. No human review.

## Grip clearance (5cf649b to legs226)

- Separate engineering diagnostic, with no human motion target or new multiplier. Reuse the fixed 62 dial records. From presetPose apply each named grip to both hands, then separately set fingers 2 through 5 to the same curl and the thumb to half. Run the Body intersection predicate on subdivided triangles in the distal arm region (absolute chart x above 0.34). Local reports hand211, hand2140 and hand226. The committed lineup regression checks the entire body on a synthetic high-weight build and fails before this change.
- At fixed angles, move adjacent finger pads away from the bisector of their posed centerlines. Blend the displacement to zero across the web. A tip-only separating plane introduced thumb crossings. Moving fingertips straight out from the palm in full curl added up to 13.16 mL and pushed the index into the thumb, so reject that approach. Resolving fingers before arm pressure raised the M15 run peak from 30.10 to 32.38 mm. Resolve after arm pressure on both loaded and unloaded surfaces instead.
- Of 310 named grips, M15 point and fist failed before and none after. The open, hanging and relaxed meshes had zero measured grip displacement. The pressure estimate is conservative and also moves clear fingers. Median peak movement in a fist was about 0.86 mm and maximum 2.18 mm. At 80% curl M02 and M15 failed before and none after. Maximum absolute net volume change through 80% was 0.59 mL. At 90% and 100% all 62 still fail with palm crossings.
- M15 run went from 12 to 2 sampled crossing frames (72 and 120). Combined F35 and M15 went from 40 to 30 of 228, no new failed frame or increase in peak step at 0.01 mm resolution. Both motion audits still exit unsuccessfully. The 67.09 mm M15 jump step is unresolved. In a separate M15 sweep at 1% curl increments the grip correction changed by at most 0.292 mm per step. One spread call after 200 warmups in Node took 0.11 to 0.28 ms p95 over 300 samples at 0, 75 and 100%. Loaded frames can call it twice. No device timing.
- Local Grip.html compares cropped M15 display meshes in four poses including the failing full curl. Verified buffers, camera and controls in a stubbed renderer only. No browser or independent visual sign-off.

## Wrist sweep at the ribs (ce7a5a9 to legs258)

- Trace the maximum single-tick change in the correction from skinned to final coordinates at 120 Hz. On M15 jump tick 182 the previous lateral response at vertex 4058 dropped from about 66 to 0.5 mm. The hand was crossing the front of the flank, while all displacement followed the shoulder axis. Earlier, at tick 175, the upper-arm direction disabled the entire right-hand check. A nearest-triangle probe on the pre-contact surface estimated 44 mm of intrusion. The probe used the local normal of an open patch and supplies a diagnostic only.
- Clamping lateral depth to surface normals introduced sampled run crossings. Extending pressure recovery alone still left a 64.9 mm jump step in a cached replay. A broad 85 mm neighborhood raised cost exposure and still left 46.5 mm. Keep the 50 mm neighborhood. Activate wrist contact independently as the wrist rises above the hip, tilt depth measurement and travel around the spine, share load through adjacent skin and carry the existing exponential recovery higher. The first version also rotated the load at hip level and failed two existing tests (forward-bend volume and oblique thigh clearance). Fade the rotation and load spread out at the hip. No changes to pose, timing, skin weights or tests of existing behavior.
- Added a full-mesh regression on twelve combinations of three body weights and four backward shoulder angles at fixed elbow bend. All twelve crossed before, none after. Tuned with these poses. M15 clip 143_06 at ticks 172 through 199 had eight frames with crossings involving the right hand, now zero. Counted pairs on the unrounded subdivided mesh, using a right wrist, metacarpal and finger vertex mask projected from the source faces. The other arm and hip can still cross. Local Hand-sweep.html contains both cropped mesh sequences quantized to 0.1 mm and exact per-frame counts. Checked both buffers, all 28 frame selections, stepping, playback and touch controls in a renderer stub. Browser appearance, device performance and independent review remain unverified.
- Reproduce the broader sample with build-orbit.ts W4 --review --sample-motion=M15 and A1 --review --sample-motion=F35. Compared with sample226, sample258 has 27 failed frames of 228 instead of 30 with no new frames. Both commands still report failures. M15 jump retains ticks 168 and 180. Maximum correction step fell from 67.09 to 50.80 mm in jump and from 30.10 to 21.06 mm in run. Across both characters and five motions, steps over 30 mm fell from 11 to 6. No edge doubled. Mean absolute display volume drift increased from 0.280 to 0.282 mL, maximum fell from 4.34 to 4.32 mL. No human reference for the contact path or new multiplier claim.
- In the separate 62-build jump window (jtrial210 to jtrial258) all 2,170 frames stayed clear, no edge doubled, and steps over 30 mm fell from 13 to 9. Largest increase in any build's peak step was below 0.001 mm. Mean absolute display volume drift went from 0.0550 to 0.0549 mL and maximum from 2.100 to 2.103 mL. This comparison spans the grip milestone as well. Frozen geometry legs258, typecheck and 212 studio tests passed. On the cached M15 sweep inputs in Node, 448 calls per implementation after 280 warm-ups in alternating order, lateral contact p95 rose from 2.82 to 3.49 ms. This isolates one stage, excluding oscillator tick work and rendering.
