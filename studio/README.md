# Forma

A standalone pose and camera study for producing image references. The browser runs the rig, skin deformation and lighting locally. No account, GPU service, Seed process or generation API is required.

## Run

Use Node 26 and a WebGL 2 browser. From the repository root, run

```sh
npm ci --prefix studio
npm run demo --prefix studio
```

Open [Forma](http://127.0.0.1:4338/), the [anatomy study](http://127.0.0.1:4338/?study=anatomy), the [composition comparison](http://127.0.0.1:4338/?study=composition), the [anime proportion study](http://127.0.0.1:4338/?study=anime) or the [two-figure demo](http://127.0.0.1:4338/?study=duet) on this computer. Each has its own autosave. For a phone on a trusted LAN, build with `npm run build --prefix studio` and serve **only** the static `studio/dist` folder, for example with `python -m http.server 4339 --directory studio/dist`. Open port 4339 at the computer's LAN address in the phone's browser. Stop the static server after the session. Keep this unauthenticated server off the public internet. Use an editable study file to transfer work between devices.

## Anatomy comparison

Open the [seated pilot](http://127.0.0.1:4338/?study=pilot) or add `&pilot` to an example link. Switch between Combined, Baseline, Joints and Contact without moving the camera. Pick Studio, Reverse or Silhouette to inspect the outline. The third control previews intermediate geometry on the active figure. Return to Final before exporting. These inspection settings are session-only. Reopen saved studies in the same mode to reproduce the surface. The [pilot report](./PILOT.md) explains the measurements and limitations.

## Try a shot

1. Pick Seated. Orbit by dragging empty space. Drag a hand to reach, then drag its elbow to change the bend. Drag the pelvis with both feet pinned. Select the hand in Adjust to curl individual fingers or change depth in Position.
2. In Body, switch builds and try the three Soft tissue sliders. Build blend provides a continuous starting point. All controls remain available across the range. Changing proportions recalculates the skeleton. Edited poses retain their rotations, and pinned limbs try to preserve world targets.
3. Choose **+ Figure**, open Stage and choose **Palm to palm**. Choose Front, Arcade, and a 4:5 frame. The A and B buttons select actors independently. The paired pose replaces both poses and is undoable. To align them again after changing proportions, reapply the paired pose.
4. Lock the camera and export a Studio image, Figure colors and Depth map. Use different swatches for each figure. The flat export isolates the figures on black. The depth image includes set geometry, uses brighter values for nearer surfaces and normalizes to the shot. It is an 8-bit visual reference, not metric depth. Transparent figure includes both actors without the set.
5. Save an editable study before starting another shot. Each demo keeps one local autosave and up to 80 undo steps in memory. Undo and redo also support Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z.

On small screens, Poses and Adjust toggle the lower drawer. Drag the background to orbit, pinch to zoom, and use two fingers to pan. Hide joint handles to inspect the surface freely. Fit restores full-figure framing when the camera is unlocked.

## Compare body shapes

Drag the pelvis or rotate the torso to compare how the chest, abdomen and glutes settle. Softer regions travel farther and take longer to settle. Try **At ease** to place a hand on the abdomen, then drag it away. Turn on **Torso contact** to let a second figure's hands and forearms press on the first. Pressure and recovery are tracked separately on each side of the chest, abdomen and glutes. Reduced motion in the operating system disables the transient response. Image export uses the settled pose.

Physique starts with 62 people, from very lean to very heavy, including bodybuilders and figures with implants. Each is a set of values for the same controls, so any of them can be reshaped. Mix bodies takes the arms, torso, bust, midsection, hips or legs from any of them.

The anatomy study opens in Body with the Open pose. The 28 artist builds preserve the current build blend, height, bust volume, adult aging and facial features. Designed builds deliberately exaggerate selected regions. The 16 survey builds also set height, build blend and adult aging. In Bust, Midsection, Hips & glutes, Muscle volume and Face, choose one of 23 regional profiles or Reset region. Asymmetry remains independent. Face has its own close-up and sliders for chin, jaw, nose, mouth, ears, eyes and cheeks.

### Fit by measurement

Set height first, then enter waist, hip and upper-arm circumferences in centimeters. Keep the current composition or choose a softer or more muscular starting point. Fitting uses a bounded, damped least-squares search over body fat and eleven regional controls. The resulting values above the form show what the mesh achieved. The controls have finite ranges and a requested combination can be unreachable. Undo restores the previous figure.

The [composition comparison](http://127.0.0.1:4338/?study=composition) fits the same three targets on two figures at 174.7 cm. Select A and B to compare. Both use porcelain to isolate shape differences. Change one swatch before exporting Figure colors if the figures should have different masks.

The neutral mesh is measured before posing, smoothing and final relief. A virtual tape estimates the convex perimeter of a plane section using 64 directions. The waist plane is about 10.4 cm above the pelvis origin at 170 cm. Hip uses the largest of six lower sections. The arm plane crosses the midpoint of the right upper arm, perpendicular to the bone. These are approximate surface measurements. They do not measure mass, body fat percentage or clinical landmarks. Head scale can alter final stature.

### Survey reference

The US adult builds use aggregate targets from [NHANES 2021-2023 body measures](https://wwwn.cdc.gov/Nchs/Data/Nhanes/Public/2021/DataFiles/BMX_L.htm) joined by SEQN to [demographics and examination weights](https://wwwn.cdc.gov/Nchs/Data/Nhanes/Public/2021/DataFiles/DEMO_L.htm). The calculation retained 5,641 examined adults aged 20 or older with positive WTMEC2YR, complete standing height, waist, hip and arm circumference and no recorded current pregnancy. Each group uses the weighted mean of each dimension among the same participants, rounded to 0.1 cm. Only aggregate targets and fitted settings ship with the studio.

Within each survey sex category, Lean, Middle, Full and Very full use waist-to-height percentile bands 0-5, 40-60, 76-86 and 95-100. Hip dominant and Waist dominant use the bottom and top 7% of waist-to-hip ratio. Short and Tall use the bottom and top 5% of stature. Groups overlap. The names describe starting shapes. These are illustrative estimates from one US survey, with no claim to worldwide coverage or survey precision. The muscle, tissue distribution, face and age settings are artistic choices. Circumferences cannot uniquely determine them.

A separate fitting check formed 128 additional targets using the same survey records. Within each sex, split records into weighted quartiles by height, then into weighted eighths of waist-to-height ratio within each quartile. Repeat using waist-to-hip ratio for the quartiles. Fit each group's mean measurements starting from Balanced at the group's mean height. Every target was within 0.3 cm per tape in this check. This measures reachability on the virtual tape. There was no independent scan comparison.

### Stylization

The anime study opens with **Anime - Tall** in Rest. Compare Tall (about 8.4 heads), Athletic (7.5) and Compact (6.3). These are editable proportions on the same adult figure. Use the Stylized face profile to change facial proportions independently. **Standing proportion** divides the neutral figure's height by its crown-to-chin length, including head scaling. It stays stable when you pose or move the camera.

Use the focus icon next to a region menu, then Front, three-quarter, Side and Back to compare the same area. Adjusting regional sliders preserves the camera. Use Fit to return to full-body framing. On a phone, tap Body to open the inspector and Adjust to collapse it.

- In Bust, compare Natural slope, Close set and Enhanced round with the same ribcage. Firmness changes the resting shape and resists motion. Softness changes how far the tissue moves under gravity and contact. Raise an arm or recline to check the attachment and contact. Width, spacing, lift and projection affect different parts of the contour.
- In Midsection, Overall fullness redistributes mass across the torso and limbs. Lower fullness and Round volume target the abdomen. Try Seated and Lunge after making a change.
- In Definition, Muscle detail carves or softens the muscles on the final surface. The upper arms also respond to elbow flexion. Try the Bodybuilder and Titan builds in Sprint.

## Character Lab

This standalone experiment uses the studio mesh and exports editable Forma studies. Extract the local reference pack into `.local/creator/` at the repository root. It contains twenty synthetic adult turnaround PNGs (`F01` through `F10` and `M01` through `M10`) plus `targets.json`. No reference images or generated pages are bundled with Seed.

```sh
node studio/tools/fit.ts
node studio/tools/build-creator.ts
```

Open `.local/Forma-Creator.html`. Compare each fit to the neutral starting shape, review the overlay in three views, and drag the mesh to orbit. Edits persist while switching models in the open page. Export downloads the selected character as a JSON study for the pose studio.

The same thirteen controls drive every body. Height is an artistic estimate in centimetres. Each plate supplies three bounding boxes in pixels and widths divided by standing height. Front and rear samples cover the shoulders, upper arm, five torso and hip levels, and four leg levels. The profile supplies ten depths. A null sample indicates an obscured section. The front ankle and wrist spans register the stance for both the neutral and fitted mesh. The front view also supplies five pairs of outer widths and mean underarm gaps at 25, 28, 31, 34 and 37 percent of height below the crown. The side view adds the midpoint of each depth relative to the bounding box center, positive toward the toes. These extra values in the corresponding `extra` array guide the solver. The rear array is empty. Relative muscle and body fat estimates from the synthetic art direction guide the first starting point. The solver tries that and a muscular starting point and minimizes a regularized residual over front and profile measurements. The back is reserved for comparison. The on-screen errors are mean absolute section differences as a percentage of standing height, before subdivision. They cannot establish body composition, joint positions, depth behind clothing or identity. The views of one generated person can disagree.

## Live body

**Go live** turns the figure into a physical body. Choose Hold pose, Squat, Run, Jump, Leap or Fall, drag any part of the body to pull it, throw a ball at it, or let it go limp. Library poses, joint sliders and every Body slider keep working while it moves. **Keep pose** copies the simulated pose into the editor. A second figure is hidden while live.

- `sim/ragdoll.ts` runs 16 rigid segments fitted to the built body, with torque-limited muscles, joint limits, floor friction and self collision. Motion capture gives the muscles a target. Balance adds an external force that helps the body follow it, so this is assisted tracking and not autonomous balance. At 0 the body only has its own muscles.
- `sim/flesh.ts` fills the space between skin and bone with two layers of tissue. Thickness, mass and stiffness come from the sculpted build and the softness controls. `sim/solver.ts` solves them as compressible neo-Hookean solids with XPBD. `sim/contact.ts` handles skin against skin, the floor, the seat and thrown objects.
- `sim/director.ts` chooses the target pose, reacts to impacts and gets the body back up. `sim/worker.ts` runs it all off the main thread. `play.ts` draws it.

The finished standing sculpt is the stress-free rest shape, so an upright figure does not sag when it goes live. A device that cannot keep up drops from eight to five solver steps per frame, then plays slower.

`public/character/motion.json` holds five retargeted clips. To rebuild it, place the [CMU BVH conversions](https://github.com/una-dinosauria/cmu-mocap) named `09_01.bvh`, `13_30.bvh`, `90_17.bvh`, `118_20.bvh` and `143_06.bvh` under `.local/` and run `node studio/tools/bake-motion.ts` from the repository root.

## Validation

```sh
npm run typecheck --prefix studio
npm test --prefix studio
npm run stress --prefix studio
npm run build --prefix studio
npm exec --prefix studio -- playwright install chromium webkit
npm run test:e2e --prefix studio
```

The geometry tests verify the asset digest and opposite winding across every shared edge of the base and subdivided meshes. They exercise 13 poses on 73 body configurations, standing, seated and reclined contacts, mirror round trips, joint targets, pin drift, singular reaches, localized tissue response and file validation. The stress run adds 56 older adult builds, 46 regional profile cases, 44 endpoint cases and 72 seeded combinations, bringing coverage to 3,783 pose and shape combinations. Every combination checks the depth of the navel against opposing points on the subdivided abdominal surface. It also sweeps ten bust controls through 101 values each and tests 52 posed meshes for nonadjacent triangle crossings near the chest. Four additional seated cases check the hip and abdominal surface. Another 24 cases check the arms, fingers, torso and upper legs together, including the hand resting near the kneecap. Each crossing test checks a material-space region against a subset of the mesh. It excludes coplanar overlaps and cannot certify the rest of the mesh. The browser test uses fresh synthetic sessions. It checks dragging, undo, pins, mobile touch, layout, two-actor editing, browser storage, file round trips and decoded PNGs. WebKit also checks the rendered viewport after resizing. Emulation cannot measure physical-device thermals, GPU memory pressure or touch latency.

## Model and limits

The bundled shape basis uses the Anny adult rig with 13,718 vertices, 104 bones and nine influence slots. The 7.5 MB compressed data combines 36 skeletal build samples across two adult age anchors with 81 sparse adult chest samples spanning muscle, weight, size and firmness. Forma adds regional sculpting before dual-quaternion skinning. Gravity offsets, iterative surface constraints, crease corrections, seat contact, shared-edge Loop subdivision and surface relief follow. After posing, a quadratic fit to the abdominal wall sets the local direction and depth of the navel. The seated hand uses the same kneecap and thigh contours as the final surface. A contact shadow on the bench follows the seated figure. The final surface has 109,680 triangles per actor.

`character/form.ts` adds the body form learned from 62 generated reference sheets. A mean and a 24-component response follow the body composition sliders. Another 114 regional values and Muscle detail cover what those miss. Coarse offsets move the resting skin. Relief moves the subdivided surface along its normals. The values for each person are in `character/people.json`.

The generated basis is checked in. To rebuild it, install Anny at the revision in [the attribution notes](THIRD_PARTY.md) with its Python dependencies, run `python studio/tools/export_model.py` and format the generated metadata with Prettier.

This is a pose study. The 95 to 265 cm range scales an adult skeleton. Head scale and stylization can change the final standing height. The presets are artistic approximations and do not cover every anatomy, disability, surgical outcome or pattern of fat distribution. Soft tissue uses a damped spring for each region during pose changes. The seated solver samples the thigh surface, and the arms and hands use tapered contact volumes. Local pressure can move surrounding tissue. This approximation does not conserve tissue volume exactly or model internal anatomy. There is no general collision solver or automatic balance. The hands in the paired pose meet at setup without a persistent inter-actor constraint. The seat follows its figure and the architectural sets are staging aids. Deep folds, extreme body combinations, tightly curled fingers, crossed limbs and conflicting pins can still intersect or miss their targets. Closed topology alone cannot rule out intersections. The character sheets, environment image binding and image generation step remain outside this demo.
