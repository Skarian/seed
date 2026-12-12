# Forma

A standalone pose and camera study for producing image references. The browser runs the rig, skin deformation and lighting locally. No account, GPU service, Seed process or generation API is required.

## Run

Use Node 26 and a WebGL 2 browser. From the repository root, run

```sh
npm ci --prefix studio
npm run demo --prefix studio
```

Open [Forma](http://127.0.0.1:4338/) or the [two-figure demo](http://127.0.0.1:4338/?study=duet) on this computer. Each has its own autosave. For a phone on a trusted LAN, build with `npm run build --prefix studio` and serve **only** the static `studio/dist` folder, for example with `python -m http.server 4339 --directory studio/dist`. Open port 4339 at the computer's LAN address in the phone's browser. Stop the static server after the session. Keep this unauthenticated server off the public internet. Use an editable study file to transfer work between devices.

## Try a shot

1. Pick Seated. Orbit by dragging empty space. Drag a hand to reach, then drag its elbow to change the bend. Drag the pelvis with both feet pinned. Select the hand in Adjust to curl individual fingers or change depth in Position.
2. In Body, switch builds and try the three Soft tissue sliders. Build blend provides a continuous starting point. All controls remain available across the range. Changing proportions recalculates the skeleton. Edited poses retain their rotations, and pinned limbs try to preserve world targets.
3. Choose **+ Figure**, open Stage and choose **Palm to palm**. Choose Front, Arcade, and a 4:5 frame. The A and B buttons select actors independently. The paired pose replaces both poses and is undoable. To align them again after changing proportions, reapply the paired pose.
4. Lock the camera and export a Studio image, Figure colors and Depth map. Use different swatches for each figure. The flat export isolates the figures on black. The depth image includes set geometry, uses brighter values for nearer surfaces and normalizes to the shot. It is an 8-bit visual reference, not metric depth. Transparent figure includes both actors without the set.
5. Save an editable study before starting another shot. Each demo keeps one local autosave and up to 80 undo steps in memory. Undo and redo also support Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z.

On small screens, Poses and Adjust toggle the lower drawer. Drag the background to orbit, pinch to zoom, and use two fingers to pan. Hide joint handles to inspect the surface freely. Fit restores full-figure framing when the camera is unlocked.

## Validation

```sh
npm run typecheck --prefix studio
npm test --prefix studio
npm run stress --prefix studio
npm run build --prefix studio
npm exec --prefix studio -- playwright install chromium webkit
npm run test:e2e --prefix studio
```

The geometry tests verify the asset digest and opposite winding across every shared edge of the base and subdivided meshes. They exercise 12 poses on 21 body configurations, standing and seated contacts, mirror round trips, joint targets, pin drift, singular reaches, localized tissue response and file validation. The stress run adds 72 deterministic combinations of all available proportions, bringing coverage to 1,116 pose and shape combinations. The browser test uses fresh synthetic sessions. It checks dragging, undo, pins, mobile touch, layout, two-actor editing, browser storage, file round trips and decoded PNGs. WebKit also checks the rendered viewport after resizing. Emulation cannot measure physical-device thermals, GPU memory pressure or touch latency.

## Model and limits

The bundled shape basis uses the Anny adult rig with 13,718 vertices, 104 bones and nine influence slots. Dual-quaternion skinning is followed by regional gravity offsets, iterative surface constraints, crease corrections, a seat contact approximation and shared-edge Loop subdivision. The final surface has 109,680 triangles per actor. The generated basis is checked in. To rebuild it, install Anny at the revision in [the attribution notes](THIRD_PARTY.md) with its Python dependencies, run `python studio/tools/export_model.py` and format the generated metadata with Prettier.

This is a pose study. Soft tissue settles to a static shape. There is no time-dependent jiggle, full collision solver or automatic balance. The hands in the paired pose meet at setup without a persistent inter-actor constraint. The seat follows its figure and the architectural sets are staging aids. Deep folds, extreme body combinations, tightly curled fingers, crossed limbs and conflicting pins can still intersect or miss their targets. Closed topology alone cannot rule out intersections. The character sheets, environment image binding and image generation step remain outside this demo.
