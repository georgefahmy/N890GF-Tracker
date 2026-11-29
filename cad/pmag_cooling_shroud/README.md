# EMAG / P-MAG 114-Series Cooling Shroud (Parametric 3D Printable Design)

Parametric snap-on C-collar cooling shroud designed for the round finned nose section of **EMAG / P-MAG 114-series** electronic ignitions, featuring a barbed male inlet spigot for **3/4" (19.05 mm ID) corrugated or SCAT-3 cooling tubing**.

Two air-entry variants are generated from the single parametric source [`pmag_cooling_shroud.scad`](pmag_cooling_shroud.scad):

1. **Tangential Swirl (`pmag_shroud_tangential.stl` / `.3mf`)**: Smooth 4-station spiral scroll volute with an integrated cutoff tongue that directs incoming blast air in a ~166° swirling sweep around the cooling fins before exhausting out the open jaw mouth.
2. **Straight Radial (`pmag_shroud_radial.stl` / `.3mf`)**: Straight 90° crown inlet with a tapered bellmouth plenum diffuser that splits airflow evenly around both sides of the finned housing — ideal where cowling/baffle clearance favors a straight entry.

---

## 1. Measure Your Unit Before Your Final Flight Print

Hartzell / E-Mag Air does not publish formal housing CAD dimensions for the 114-series finned nose, so `pmag_od_mm = 76.2` (3.00") is an estimated starting default. Before printing your flight parts:

1. **Print a quick test collar** (even in cheap filament, or inspect fit only—never fly it) OR measure your specific unit directly with digital calipers:
   - **`pmag_od_mm`**: Outer diameter across the cooling fin tips (`76.2 mm` default). Add/adjust `fit_clearance_mm` (`0.4 mm` radial default) if you want a looser or tighter snap.
   - **`shroud_height_mm`**: Axial length along the finned barrel (`40.0 mm` default). Ensure clearance from the accessory-case mounting studs/clamps on one side and the rear ignition harness/body step on the other.
   - **`tube_id_mm`**: Inner diameter of your specific 3/4" corrugated hose or SCAT-3 duct (`19.05 mm` default; `spigot_slip_clearance_mm = 0.40` produces an `18.65 mm` barrel OD with `19.55 mm` gentle retention beads).
2. **Dual Left/Right P-MAG Note**: The shroud is **axially symmetric** about its mid-plane (`Z = shroud_height_mm / 2`). On twin P-MAG installations, flipping the tangential shroud upside-down mirrors left-side vs. right-side inlet orientation cleanly.

### Re-exporting Custom Dimensions

Edit the parameters at the top of `pmag_cooling_shroud.scad` (or open it in OpenSCAD Customizer), then run:

```bash
./cad/pmag_cooling_shroud/build_shrouds.sh
```

Or override parameters directly from the CLI:

```bash
openscad -D 'inlet_style="tangential"' -D 'pmag_od_mm=78.0' \
  --export-format binstl -o custom_tangential.stl \
  cad/pmag_cooling_shroud/pmag_cooling_shroud.scad
```

---

## 2. Firewall-Forward Material & Printing Guidance

> **CRITICAL SAFETY WARNING:** Do **NOT** use PLA or PETG inside an aircraft engine cowling. Post-shutdown heat soak easily exceeds their glass-transition temperatures (`~55–80 °C`), risking softened plastic falling onto hot exhaust or ignition components.

- **Recommended Materials:**
  - **Best (Professional / SLS / High-Temp FDM):** **ULTEM 9085** or **PA12-CF** (carbon-fiber reinforced Nylon 12, HDT ~175 °C, fuel/oil/solvent resistant).
  - **Good Alternatives:** **PC-CF** (Polycarbonate Carbon Fiber) or high-temp flame-retardant **ASA** (with careful post-flight inspection for heat-soak distortion near exhaust risers).
- **Print Orientation & Slicer Settings:**
  - Place **flat on the build plate (`Z = 0`)** with the C-collar axis vertical.
  - Enable **Build-Plate-Only Supports** (tree/organic supports touching build plate only) under the horizontal inlet spigot and volute underside. Do **not** generate internal supports inside the annular plenum — the internal bevels are angled to print self-supporting.
  - **4–5 perimeters / walls** with **100% infill** (or rectilinear 50%+ with thick perimeters so the flexible C-collar shell is solid walls for maximum fatigue life).
  - **Anneal** PA12-CF or PC parts per filament manufacturer specs before engine-run testing.

---

## 3. Installation & Flight Verification

1. **Pre-Assembly Check:** Confirm the shroud snaps firmly over-center onto the P-MAG finned nose with ~20° over-center grip per jaw and leaves the central exhaust window completely open.
2. **Hose Attachment:** Slip your 3/4" ID corrugated tube or SCAT-3 duct over the twin retention beads (`18.65 mm` barrel / `19.55 mm` beads) and secure with a lined constant-tension worm clamp, spring clamp, or safety wire in the central saddle groove (`12.2–17.5 mm` from spigot root).
3. **Optional Retention Tie:** Both flared snap ears include `3.2 mm` holes (`safety_wire_hole_mm`) if you wish to add safety wire or a high-temp Tefzel/stainless tie across the mouth or anchor to an Adel clamp.
4. **Verify Cooling Performance:** After installation, run ground/flight checks and read peak internal temperature logs via **EICAD** to verify the P-MAG stays well below its maximum temperature threshold.
