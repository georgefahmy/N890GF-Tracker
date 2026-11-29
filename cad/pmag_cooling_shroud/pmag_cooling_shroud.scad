// ============================================================================
// EMAG / P-MAG 114-Series Electronic Ignition Cooling Shroud (Parametric)
// ============================================================================
// Snap-on over-center C-collar shroud for the round finned nose section of
// EMAG / P-MAG 114-series electronic ignitions (Lycoming / Continental 4-cyl).
// Features a 3/4" (19.05 mm) ID corrugated / SCAT-3 male barbed inlet spigot,
// unobstructed annular cooling plenum, and dual-variant air delivery:
//   - "tangential" : curved aerospace scroll volute + cutoff baffle (~166° swirl)
//   - "radial"     : straight 90° crown inlet with bellmouth plenum diffuser
//
// IMPORTANT FOR EXPERIMENTAL AIRCRAFT INSTALLATION:
//   1. Measure your specific P-MAG finned nose OD and available axial length
//      with digital calipers and adjust `pmag_od_mm` / `shroud_height_mm`.
//   2. DO NOT fly PLA or PETG under the cowling (heat-soak after shutdown will
//      soften/deform them). Print in PA12-CF, PC-CF, ULTEM 9085, or high-temp
//      flame-retardant ASA.
//   3. Axially symmetric about Z = shroud_height_mm / 2: flip the tangential
//      shroud upside-down to mirror left- vs right-side swirl on dual P-MAGs.
// ============================================================================

/* [Variant Selection] */
// Air inlet geometry: "tangential" (swirl volute) or "radial" (straight 90 deg)
inlet_style = "tangential"; // [tangential, radial]

/* [P-MAG 114-Series Round Finned Section] */
// Outer diameter across cooling fin tips (mm) -- MEASURE YOUR UNIT WITH CALIPERS! (default 3.00" = 76.2 mm)
pmag_od_mm = 76.2;
// Axial shroud height (mm) -- sized to fit the finned barrel without fouling mounting clamps
shroud_height_mm = 40.0;
// Radial fit clearance at the top/bottom fin-tip contact bands (mm)
fit_clearance_mm = 0.4;

/* [Cooling Plenum & Airflow] */
// Radial plenum clearance outside fin tips (mm); 7.5 mm yields ~219 mm^2 annular cross-section
plenum_gap_mm = 7.5;
// Outer structural shell wall thickness (mm)
wall_thickness_mm = 2.6;
// Axial length of top & bottom contact sealing lips against fin tips (mm)
lip_axial_mm = 2.2;
// Axial height of internal self-supporting bevel from contact lip to plenum wall (mm)
lip_bevel_mm = 5.2;

/* [Snap-On C-Collar Retention] */
// Total wrap arc around P-MAG (deg); 220 deg = 20 deg over-center snap per side
wrap_angle_deg = 220;
// Flared pull-tab / diffuser ear extension beyond jaw tips (mm)
ear_length_mm = 9.0;
// Optional safety-wire / high-temp zip-tie hole diameter in each ear (mm; 0 disables)
safety_wire_hole_mm = 3.2;

/* [3/4" Corrugated Tube Male Spigot] */
// Nominal hose inner diameter (mm); 3/4" = 19.05 mm
tube_id_mm = 19.05;
// Diametral slip clearance for corrugated/SCAT wire helix (mm; spigot OD = 18.65 mm)
spigot_slip_clearance_mm = 0.40;
// Spigot structural wall thickness (mm; bore ID = 15.45 mm, area = 187.5 mm^2)
spigot_wall_mm = 1.6;
// Male spigot barrel length from scroll/boss root to tip (mm)
spigot_length_mm = 26.0;
// Gentle retention bead radial height (mm); low profile avoids fighting SCAT wire helix
bead_height_mm = 0.45;

/* [Visualization & Mesh Quality] */
// Render a translucent virtual finned P-MAG reference cylinder for clearance inspection
show_pmag_reference = false;
// Smooth curve resolution (use 96+ for production prints)
$fn = 96;

// ============================================================================
// Derived Geometry Constants (Do Not Edit Below Unless Customizing Internals)
// ============================================================================
r_pmag       = pmag_od_mm / 2;
r_contact    = r_pmag + fit_clearance_mm;          // 38.50 mm
r_plenum     = r_contact + plenum_gap_mm;          // 46.00 mm
r_outer      = r_plenum + wall_thickness_mm;       // 48.60 mm

spigot_od    = tube_id_mm - spigot_slip_clearance_mm; // 18.65 mm
spigot_r_out = spigot_od / 2;                      //  9.325 mm
spigot_r_in  = spigot_r_out - spigot_wall_mm;      //  7.725 mm

H            = shroud_height_mm;                   // 40.00 mm
mid_plenum_h = H - 2 * (lip_axial_mm + lip_bevel_mm); // 25.20 mm

theta_right  = 90 - wrap_angle_deg / 2;            // -20 deg
theta_left   = 90 + wrap_angle_deg / 2;            // 200 deg
ear_flare_deg = 28.0;

// Chamfers
c_out_chamf  = 1.0;
c_in_chamf   = 0.8;

// Tangential volute station coordinates (smooth 4-station spiral + plenum merge)
tan_r_end    = (r_contact + r_plenum) / 2;         // 42.25 mm
tan_r_start  = r_outer + spigot_r_out + 5.275;     // 63.20 mm

tan_th_s0    = 0.0;
tan_th_s1    = 12.0;
tan_th_s2    = 24.0;
tan_th_s3    = 36.0;
tan_th_s4    = 44.0;

function tan_station_r(i) = tan_r_end + (tan_r_start - tan_r_end) * pow(1 - i / 3, 1.35);
function tan_station_w(i) = plenum_gap_mm + (2 * spigot_r_in - plenum_gap_mm) * pow(1 - i / 3, 1.15);
tan_h_end    = min(mid_plenum_h + 0.6, 25.8);
function tan_station_h(i) = tan_h_end + (2 * spigot_r_in - tan_h_end) * pow(1 - i / 3, 1.15);
function tan_station_rc(i) = 2.2 + (spigot_r_in - 2.2) * pow(1 - i / 3, 1.2);

tan_p0       = [tan_station_r(0) * cos(tan_th_s0), tan_station_r(0) * sin(tan_th_s0)];
tan_p1       = [tan_station_r(1) * cos(tan_th_s1), tan_station_r(1) * sin(tan_th_s1)];
tan_p2       = [tan_station_r(2) * cos(tan_th_s2), tan_station_r(2) * sin(tan_th_s2)];
tan_p3       = [tan_station_r(3) * cos(tan_th_s3), tan_station_r(3) * sin(tan_th_s3)];
tan_p4       = [tan_r_end        * cos(tan_th_s4), tan_r_end        * sin(tan_th_s4)];

tan_spigot_vec = tan_p0 - tan_p1;
tan_spigot_ang = atan2(tan_spigot_vec[1], tan_spigot_vec[0]); // ~ -48.4 deg
tan_ang_s1     = atan2(tan_p2[1] - tan_p0[1], tan_p2[0] - tan_p0[0]);
tan_ang_s2     = atan2(tan_p3[1] - tan_p1[1], tan_p3[0] - tan_p1[0]);
tan_ang_s3     = tan_th_s3 + 90;
tan_ang_s4     = tan_th_s4 + 90;

// Volute cutoff tongue arc (monolithic solid tongue between upstream pocket and scroll entry)
cutoff_start_deg      = 9.0;
main_plenum_start_deg = 34.0;

// Radial inlet station coordinates
rad_y_r0     = r_outer + 11.0;                     // 59.60 mm
rad_y_r1     = r_plenum - 0.5;                     // 45.50 mm

// ============================================================================
// Helper Primitives
// ============================================================================

// Thin 3D rounded-rectangle plate in local XY (extruded along Z), centered at origin
module rounded_rect_plate(w, h, r_c, thickness) {
    r_eff = min(r_c, w / 2 - 0.02, h / 2 - 0.02);
    linear_extrude(height = thickness, center = true)
        offset(r = r_eff)
            square([max(0.02, w - 2 * r_eff), max(0.02, h - 2 * r_eff)], center = true);
}

// Place a vertical rounded-rectangle station at XY = pt, Z = H/2,
// with plate thickness normal pointing along dir_deg, width w radial, height h axial (Z).
module placed_station(pt, dir_deg, w, h, r_c, thickness = 0.8) {
    translate([pt[0], pt[1], H / 2])
        rotate([0, 0, dir_deg + 90])
            rotate([90, 0, 0])
                rounded_rect_plate(w, h, r_c, thickness);
}

// Place a circular disk station at XY = pt, Z = H/2, normal pointing along dir_deg
module placed_disk_station(pt, dir_deg, r_disk, thickness = 0.8) {
    translate([pt[0], pt[1], H / 2])
        rotate([0, 0, dir_deg])
            rotate([0, 90, 0])
                cylinder(r = r_disk, h = thickness, center = true);
}

// 2D cross-section polygon for the solid C-collar shell (cavity cut separately for zero coplanar seams)
module collar_solid_profile_2d() {
    z0 = 0;
    z5 = H;
    polygon(points = [
        [r_contact + c_in_chamf, z0],
        [r_outer - c_out_chamf,  z0],
        [r_outer,                z0 + c_out_chamf],
        [r_outer,                z5 - c_out_chamf],
        [r_outer - c_out_chamf,  z5],
        [r_contact + c_in_chamf, z5],
        [r_contact,              z5 - c_in_chamf],
        [r_contact,              z0 + c_in_chamf]
    ]);
}

// 2D cross-section polygon for hollowing the annular plenum interior
module plenum_cavity_2d() {
    z1 = lip_axial_mm;
    z2 = lip_axial_mm + lip_bevel_mm;
    z3 = H - lip_axial_mm - lip_bevel_mm;
    z4 = H - lip_axial_mm;
    polygon(points = [
        [r_contact - 0.6, z1],
        [r_plenum,        z2],
        [r_plenum,        z3],
        [r_contact - 0.6, z4]
    ]);
}

// ============================================================================
// Solid Components
// ============================================================================

module c_collar_shell() {
    rotate([0, 0, theta_right])
        rotate_extrude(angle = wrap_angle_deg)
            collar_solid_profile_2d();
}

// Smooth chamfered right snap ear + flared lip lead-in ramps (without blocking central exhaust slot)
module right_snap_ear_3d() {
    c_ear = 0.85;
    th_ovl = theta_right + 1.8; // overlaps cleanly into C-collar shell
    th1 = theta_right;
    dir_deg = theta_right - 90 + ear_flare_deg;
    dir_v = [cos(dir_deg), sin(dir_deg)];
    n_perp = [-dir_v[1], dir_v[0]];

    r_mid = r_plenum + wall_thickness_mm / 2;
    p_ovl_mid  = [r_mid * cos(th_ovl), r_mid * sin(th_ovl)];
    p_root_mid = [r_mid * cos(th1), r_mid * sin(th1)];
    p_root_in  = [r_plenum * cos(th1), r_plenum * sin(th1)];
    p_tip_in   = p_root_in + ear_length_mm * dir_v;
    bead_c     = p_tip_in + (wall_thickness_mm / 2) * n_perp;

    r_root = wall_thickness_mm / 2;
    r_bead = wall_thickness_mm * 0.72;

    p_contact  = [r_contact * cos(th1), r_contact * sin(th1)];
    p_ovl_con  = [(r_contact + 0.05) * cos(th_ovl), (r_contact + 0.05) * sin(th_ovl)];
    p_ovl_pl   = [r_plenum * cos(th_ovl), r_plenum * sin(th_ovl)];
    p_ramp     = p_root_in + 4.5 * dir_v;

    // 2D points shifted radially outward by c_in_chamf at bottom/top chamfer edge
    p_con_ch   = [(r_contact + c_in_chamf) * cos(th1), (r_contact + c_in_chamf) * sin(th1)];
    p_ovl_ch   = [(r_contact + c_in_chamf) * cos(th_ovl), (r_contact + c_in_chamf) * sin(th_ovl)];

    union() {
        // Capsule 1: Collar-to-ear root bridge (exact analytic bevel, zero tangent-circle slivers)
        hull() {
            translate([p_ovl_mid[0], p_ovl_mid[1], 0]) cylinder(r = r_root - c_ear, h = 0.02);
            translate([p_root_mid[0], p_root_mid[1], 0]) cylinder(r = r_root - c_ear, h = 0.02);
            translate([p_ovl_mid[0], p_ovl_mid[1], c_ear]) cylinder(r = r_root, h = H - 2 * c_ear);
            translate([p_root_mid[0], p_root_mid[1], c_ear]) cylinder(r = r_root, h = H - 2 * c_ear);
            translate([p_ovl_mid[0], p_ovl_mid[1], H - 0.02]) cylinder(r = r_root - c_ear, h = 0.02);
            translate([p_root_mid[0], p_root_mid[1], H - 0.02]) cylinder(r = r_root - c_ear, h = 0.02);
        }

        // Capsule 2: Main flared ear arm + tip grip bead
        hull() {
            translate([p_root_mid[0], p_root_mid[1], 0]) cylinder(r = r_root - c_ear, h = 0.02);
            translate([bead_c[0], bead_c[1], 0]) cylinder(r = r_bead - c_ear, h = 0.02);
            translate([p_root_mid[0], p_root_mid[1], c_ear]) cylinder(r = r_root, h = H - 2 * c_ear);
            translate([bead_c[0], bead_c[1], c_ear]) cylinder(r = r_bead, h = H - 2 * c_ear);
            translate([p_root_mid[0], p_root_mid[1], H - 0.02]) cylinder(r = r_root - c_ear, h = 0.02);
            translate([bead_c[0], bead_c[1], H - 0.02]) cylinder(r = r_bead - c_ear, h = 0.02);
        }

        // Bottom inner lip lead-in ramp (keeps central mid_plenum_h exhaust completely open)
        hull() {
            linear_extrude(height = 0.02)
                polygon(points = [p_ovl_ch, p_ovl_pl, p_ramp, p_con_ch]);
            translate([0, 0, c_in_chamf])
                linear_extrude(height = lip_axial_mm - c_in_chamf)
                    polygon(points = [p_ovl_con, p_ovl_pl, p_ramp, p_contact]);
            translate([0, 0, lip_axial_mm + lip_bevel_mm])
                linear_extrude(height = 0.02)
                    polygon(points = [p_ovl_pl, p_ramp, p_root_in]);
        }

        // Top inner lip lead-in ramp (exact mirror about Z = H/2)
        translate([0, 0, H])
            mirror([0, 0, 1])
                hull() {
                    linear_extrude(height = 0.02)
                        polygon(points = [p_ovl_ch, p_ovl_pl, p_ramp, p_con_ch]);
                    translate([0, 0, c_in_chamf])
                        linear_extrude(height = lip_axial_mm - c_in_chamf)
                            polygon(points = [p_ovl_con, p_ovl_pl, p_ramp, p_contact]);
                    translate([0, 0, lip_axial_mm + lip_bevel_mm])
                        linear_extrude(height = 0.02)
                            polygon(points = [p_ovl_pl, p_ramp, p_root_in]);
                }
    }
}

module snap_ears() {
    right_snap_ear_3d();
    mirror([1, 0, 0]) right_snap_ear_3d();
}

// Male barbed spigot outer body along +Z (from s = -1.0 to s = spigot_length_mm)
module male_spigot_outer_profile() {
    r_root = spigot_r_out + 1.2;
    r_bar  = spigot_r_out;
    r_bead = spigot_r_out + bead_height_mm;
    L      = spigot_length_mm;

    rotate_extrude(angle = 360)
        polygon(points = [
            [0,          -1.0],
            [r_root,     -1.0],
            [r_root,      0.5],
            [r_bar,       3.5],
            [r_bar,       8.0],
            [r_bead,      9.0],
            [r_bead,     11.2],
            [r_bar,      12.2],
            [r_bar,      17.5],
            [r_bead,     18.5],
            [r_bead,     20.7],
            [r_bar,      21.7],
            [r_bar,      L - 1.5],
            [r_bar - 1.0, L],
            [0,           L]
        ]);
}

// Male spigot inner bore cutter along +Z (with entrance chamfer at tip)
module male_spigot_bore_cutter() {
    L = spigot_length_mm;
    rotate_extrude(angle = 360)
        polygon(points = [
            [0,                  -1.5],
            [spigot_r_in,        -1.5],
            [spigot_r_in,         L - 0.8],
            [spigot_r_in + 0.7,   L + 0.8],
            [0,                   L + 0.8]
        ]);
}

// ============================================================================
// Tangential Swirl Inlet Variant
// ============================================================================

module tangential_volute_outer() {
    r_s0_out = spigot_r_out + 1.2;
    w1 = tan_station_w(1); h1 = tan_station_h(1); rc1 = tan_station_rc(1);
    w2 = tan_station_w(2); h2 = tan_station_h(2); rc2 = tan_station_rc(2);
    w3 = tan_station_w(3); h3 = tan_station_h(3); rc3 = tan_station_rc(3);

    difference() {
        union() {
            // Segment 1: Spigot root S0 -> S1
            hull() {
                placed_disk_station(tan_p0, tan_spigot_ang, r_s0_out, 0.8);
                placed_station(tan_p1, tan_ang_s1, w1 + 2 * wall_thickness_mm, h1 + 2 * wall_thickness_mm, rc1 + wall_thickness_mm, 0.8);
            }
            // Segment 2: S1 -> S2
            hull() {
                placed_station(tan_p1, tan_ang_s1, w1 + 2 * wall_thickness_mm, h1 + 2 * wall_thickness_mm, rc1 + wall_thickness_mm, 0.8);
                placed_station(tan_p2, tan_ang_s2, w2 + 2 * wall_thickness_mm, h2 + 2 * wall_thickness_mm, rc2 + wall_thickness_mm, 0.8);
            }
            // Segment 3: S2 -> S3 (lands flush with r_outer = 48.60 mm)
            hull() {
                placed_station(tan_p2, tan_ang_s2, w2 + 2 * wall_thickness_mm, h2 + 2 * wall_thickness_mm, rc2 + wall_thickness_mm, 0.8);
                placed_station(tan_p3, tan_ang_s3, w3 + 2 * wall_thickness_mm, h3 + 2 * wall_thickness_mm, rc3 + wall_thickness_mm, 0.8);
            }
            // Male barbed spigot at S0 pointing upstream along tan_spigot_ang
            translate([tan_p0[0], tan_p0[1], H / 2])
                rotate([0, 0, tan_spigot_ang])
                    rotate([0, 90, 0])
                        male_spigot_outer_profile();
        }
        // Trim any volute overhang cleanly outside r_contact (no coplanar overlap with C-collar)
        translate([0, 0, -1.0])
            cylinder(r = r_contact + 0.05, h = H + 2.0);
    }
}

module tangential_volute_bore() {
    w1 = tan_station_w(1); h1 = tan_station_h(1); rc1 = tan_station_rc(1);
    w2 = tan_station_w(2); h2 = tan_station_h(2); rc2 = tan_station_rc(2);
    w3 = tan_station_w(3); h3 = tan_station_h(3); rc3 = tan_station_rc(3);

    union() {
        // Segment 1: S0 -> S1
        hull() {
            placed_disk_station(tan_p0, tan_spigot_ang, spigot_r_in, 0.8);
            placed_station(tan_p1, tan_ang_s1, w1, h1, rc1, 0.8);
        }
        // Segment 2: S1 -> S2
        hull() {
            placed_station(tan_p1, tan_ang_s1, w1, h1, rc1, 0.8);
            placed_station(tan_p2, tan_ang_s2, w2, h2, rc2, 0.8);
        }
        // Segment 3: S2 -> S3
        hull() {
            placed_station(tan_p2, tan_ang_s2, w2, h2, rc2, 0.8);
            placed_station(tan_p3, tan_ang_s3, w3, h3, rc3, 0.8);
        }
        // Segment 4: S3 -> S4 (merges passage seamlessly into swirling annular plenum)
        hull() {
            placed_station(tan_p3, tan_ang_s3, w3, h3, rc3, 0.8);
            placed_station(tan_p4, tan_ang_s4, w3, h3, rc3, 0.8);
        }
        // Spigot bore
        translate([tan_p0[0], tan_p0[1], H / 2])
            rotate([0, 0, tan_spigot_ang])
                rotate([0, 90, 0])
                    male_spigot_bore_cutter();
    }
}

// ============================================================================
// Straight Radial Inlet Variant
// ============================================================================

module radial_boss_outer() {
    r1_h = min(mid_plenum_h - 0.8, 24.4);
    r1_w = 2 * spigot_r_in;
    boss_pad = wall_thickness_mm + 1.4;
    r_r0_out = spigot_r_out + 1.2;

    union() {
        // Bellmouth diffuser boss from spigot root R0 to crown throat R1
        hull() {
            placed_disk_station([0, rad_y_r0], 90, r_r0_out, 0.8);
            placed_station([0, rad_y_r1], 90, r1_w + 2 * boss_pad, r1_h + 2 * boss_pad, 4.0 + boss_pad, 0.8);
        }
        // Straight radial male spigot pointing along +Y
        translate([0, rad_y_r0, H / 2])
            rotate([0, 0, 90])
                rotate([0, 90, 0])
                    male_spigot_outer_profile();
    }
}

module radial_boss_bore() {
    r1_h = min(mid_plenum_h - 0.8, 24.4);
    r1_w = 2 * spigot_r_in;

    union() {
        // Bellmouth bore from R0 to R1
        hull() {
            placed_disk_station([0, rad_y_r0], 90, spigot_r_in, 0.8);
            placed_station([0, rad_y_r1], 90, r1_w, r1_h, 4.0, 0.8);
        }
        // Clean throat breakthrough into annular plenum
        hull() {
            placed_station([0, rad_y_r1], 90, r1_w, r1_h, 4.0, 0.8);
            placed_station([0, rad_y_r1 - 2.0], 90, r1_w, r1_h, 4.0, 0.8);
        }
        // Spigot bore
        translate([0, rad_y_r0, H / 2])
            rotate([0, 0, 90])
                rotate([0, 90, 0])
                    male_spigot_bore_cutter();
    }
}

// ============================================================================
// Interior & Hole Cutters
// ============================================================================

module plenum_cavity_cutters() {
    if (inlet_style == "tangential") {
        // Upstream pocket (open at -20 deg jaw mouth, sealed by solid cutoff tongue starting at 9.0 deg)
        rotate([0, 0, theta_right - 0.4])
            rotate_extrude(angle = cutoff_start_deg - (theta_right - 0.4))
                plenum_cavity_2d();
        // Main swirling annular plenum (from 34.0 deg volute entry to +200.4 deg exhaust mouth)
        rotate([0, 0, main_plenum_start_deg])
            rotate_extrude(angle = (theta_left + 0.4) - main_plenum_start_deg)
                plenum_cavity_2d();
    } else {
        // Full unobstructed bidirectional annular plenum
        rotate([0, 0, theta_right - 0.4])
            rotate_extrude(angle = wrap_angle_deg + 0.8)
                plenum_cavity_2d();
    }
}

module safety_wire_hole_right() {
    if (safety_wire_hole_mm > 0) {
        th1 = theta_right;
        dir_deg = theta_right - 90 + ear_flare_deg;
        dir_v = [cos(dir_deg), sin(dir_deg)];
        n_perp = [-dir_v[1], dir_v[0]];
        p_root_in = [r_plenum * cos(th1), r_plenum * sin(th1)];
        hole_pos = p_root_in + (ear_length_mm * 0.55) * dir_v + (wall_thickness_mm / 2) * n_perp;

        // Axis aligned cleanly with n_perp (perpendicular through the 2.6 mm ear wall)
        translate([hole_pos[0], hole_pos[1], H / 2])
            rotate([0, 0, dir_deg + 90])
                rotate([0, 90, 0])
                    cylinder(d = safety_wire_hole_mm, h = wall_thickness_mm * 3, center = true);
    }
}

module safety_wire_holes() {
    safety_wire_hole_right();
    mirror([1, 0, 0]) safety_wire_hole_right();
}

// ============================================================================
// Optional Reference Finned P-MAG Model (Visualization Only)
// ============================================================================

module pmag_reference_model() {
    n_fins = 7;
    fin_pitch = H / n_fins;
    r_root = r_pmag - 5.0;
    color([0.35, 0.42, 0.55, 0.35])
    union() {
        translate([0, 0, -6.0])
            cylinder(r = r_root, h = H + 12.0);
        for (i = [0 : n_fins - 1]) {
            translate([0, 0, i * fin_pitch + 0.6])
                cylinder(r = r_pmag, h = fin_pitch * 0.55);
        }
    }
}

// ============================================================================
// Top-Level Shroud Assembly
// ============================================================================

module pmag_cooling_shroud() {
    difference() {
        union() {
            c_collar_shell();
            snap_ears();
            if (inlet_style == "tangential") {
                tangential_volute_outer();
            } else {
                radial_boss_outer();
            }
        }

        // 1. Annular plenum interior cavity (leaves 10.5..16.0 deg cutoff baffle solid in tangential)
        plenum_cavity_cutters();

        // 2. Inlet volute/boss air passage + spigot bore
        if (inlet_style == "tangential") {
            tangential_volute_bore();
        } else {
            radial_boss_bore();
        }

        // 3. Optional safety-wire / tie holes in snap ears
        safety_wire_holes();
    }
}

pmag_cooling_shroud();

if (show_pmag_reference) {
    %pmag_reference_model();
}
