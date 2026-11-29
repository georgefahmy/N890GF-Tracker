#!/usr/bin/env python3
"""Sync and parse N890GF wiring schematics, pinouts, and PMAG timing map.

Converts the three Google Drive sources (or local exports) into clean,
self-hosted static assets under ``static/wiring/data/``:
  1. ``N890GF_Wiring_Schematics.drawio`` (all 5 schematic pages, validated XML)
  2. ``wiring_pinouts.json`` (ONLY the ``Wiring Pinout`` tab; excludes all
     cost, BOM, operating estimate, and waypoint tabs)
  3. ``pmag_advance_map.json`` (installed/base/A/B/shifted/rescaled curves)

Usage:
  python3 scripts/sync_wiring_docs.py
  python3 scripts/sync_wiring_docs.py --pinouts-xlsx ... --pmag-xlsx ... --drawio ...
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from typing import Any, Dict, List, Optional, Tuple

PINOUTS_SHEET_ID = "1FqGL4j9fFMLDZvGMLFH9e0Dj70eB4hlqS-x2RomK0u0"
DRAWIO_FILE_ID = "1JV4OLnBIEv3oUGYCgCcBTsAO_wHbixvj"
PMAG_SHEET_ID = "1ntZ1eWY6-R2Uza0lARjoJu3wsyjPJtGU_WuLpK2Mrvk"

NS = {
    "s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
}

WIRE_COLOR_PATTERNS: List[Tuple[str, re.Pattern[str]]] = [
    ("red", re.compile(r"\bred\b", re.IGNORECASE)),
    ("black", re.compile(r"\b(?:black|blk)\b", re.IGNORECASE)),
    ("white", re.compile(r"\b(?:white|wht)\b", re.IGNORECASE)),
    ("blue", re.compile(r"\b(?:blue|blu)\b", re.IGNORECASE)),
    ("green", re.compile(r"\b(?:green|grn)\b", re.IGNORECASE)),
    ("yellow", re.compile(r"\b(?:yellow|yel)\b", re.IGNORECASE)),
    ("orange", re.compile(r"\b(?:orange|org)\b", re.IGNORECASE)),
    ("purple", re.compile(r"\b(?:purple|violet|prp)\b", re.IGNORECASE)),
    ("brown", re.compile(r"\b(?:brown|brn)\b", re.IGNORECASE)),
    ("grey", re.compile(r"\b(?:gr[ae]y|gry)\b", re.IGNORECASE)),
    ("pink", re.compile(r"\bpink\b", re.IGNORECASE)),
    ("tan", re.compile(r"\btan\b", re.IGNORECASE)),
    ("shielded", re.compile(r"\bshield(?:ed)?\b", re.IGNORECASE)),
]


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "item"


def _normalize_numeric_str(raw: str) -> str:
    """Format integer-valued floats like '20.0' as '20', keeping non-integers."""
    val = raw.strip()
    if not val:
        return ""
    try:
        num = float(val)
    except ValueError:
        return val
    if num.is_integer():
        return str(int(num))
    return f"{num:g}"


def _parse_float(raw: str) -> Optional[float]:
    val = raw.strip()
    if not val:
        return None
    try:
        return float(val)
    except ValueError:
        return None


def _extract_wire_colors(text: str) -> List[str]:
    """Return up to 3 ordered aviation wire color names detected in text."""
    if not text:
        return []
    hits: List[Tuple[int, str]] = []
    for color_name, pat in WIRE_COLOR_PATTERNS:
        match = pat.search(text)
        if match:
            hits.append((match.start(), color_name))
    hits.sort(key=lambda item: item[0])
    seen: List[str] = []
    for _, color_name in hits:
        if color_name not in seen:
            seen.append(color_name)
        if len(seen) >= 3:
            break
    return seen


def _read_xlsx_shared_strings(zf: zipfile.ZipFile) -> List[str]:
    if "xl/sharedStrings.xml" not in zf.namelist():
        return []
    root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
    strings: List[str] = []
    for si in root.findall("s:si", NS):
        strings.append("".join(t.text or "" for t in si.findall(".//s:t", NS)))
    return strings


def _read_xlsx_sheet_map(zf: zipfile.ZipFile) -> Dict[str, str]:
    wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
    rels_root = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
    rel_map = {el.attrib["Id"]: el.attrib["Target"] for el in rels_root}
    sheets: Dict[str, str] = {}
    rel_attr = f"{{{NS['r']}}}id"
    for sh in wb_root.findall(".//s:sheet", NS):
        name = sh.attrib["name"]
        rid = sh.attrib[rel_attr]
        target = "xl/" + rel_map[rid].lstrip("/")
        if target.startswith("xl/xl/"):
            target = target[3:]
        sheets[name] = target
    return sheets


def _read_xlsx_bold_xfs(zf: zipfile.ZipFile) -> List[bool]:
    if "xl/styles.xml" not in zf.namelist():
        return []
    styles = ET.fromstring(zf.read("xl/styles.xml"))
    fonts = [f.find("s:b", NS) is not None for f in styles.findall(".//s:fonts/s:font", NS)]
    xfs: List[bool] = []
    for xf in styles.findall(".//s:cellXfs/s:xf", NS):
        font_id = int(xf.attrib.get("fontId", 0))
        xfs.append(fonts[font_id] if font_id < len(fonts) else False)
    return xfs


def _cell_value(cell: ET.Element, shared: List[str]) -> str:
    cell_type = cell.attrib.get("t", "")
    v_el = cell.find("s:v", NS)
    if v_el is not None and v_el.text is not None:
        if cell_type == "s":
            idx = int(v_el.text)
            return shared[idx] if 0 <= idx < len(shared) else ""
        return v_el.text
    is_el = cell.find("s:is", NS)
    if is_el is not None:
        return "".join(t.text or "" for t in is_el.findall(".//s:t", NS))
    return ""


def _split_cell_ref(ref: str) -> Tuple[str, int]:
    match = re.match(r"^([A-Z]+)(\d+)$", ref)
    if not match:
        return "", 0
    return match.group(1), int(match.group(2))


def parse_wiring_pinouts_xlsx(xlsx_path: str) -> Dict[str, Any]:
    """Parse ONLY the 'Wiring Pinout' tab into structured JSON."""
    with zipfile.ZipFile(xlsx_path) as zf:
        sheet_map = _read_xlsx_sheet_map(zf)
        if "Wiring Pinout" not in sheet_map:
            raise ValueError(
                f"Sheet 'Wiring Pinout' not found in {xlsx_path}. Available: {list(sheet_map)}"
            )
        shared = _read_xlsx_shared_strings(zf)
        bold_xfs = _read_xlsx_bold_xfs(zf)
        ws_root = ET.fromstring(zf.read(sheet_map["Wiring Pinout"]))

    sections: List[Dict[str, Any]] = []
    current_section: Optional[Dict[str, Any]] = None
    current_connector: Optional[Dict[str, Any]] = None
    diagram_status = ""
    used_ids: Dict[str, int] = {}

    def unique_id(prefix: str, label: str) -> str:
        base = f"{prefix}-{_slugify(label)}"
        count = used_ids.get(base, 0) + 1
        used_ids[base] = count
        return base if count == 1 else f"{base}-{count}"

    def ensure_section(name: str = "General") -> Dict[str, Any]:
        nonlocal current_section
        if current_section is None:
            current_section = {
                "id": unique_id("sec", name),
                "name": name,
                "description": "",
                "status": "",
                "notes": "",
                "suggestions": "",
                "connectors": [],
            }
            sections.append(current_section)
        return current_section

    def start_connector(
        name: str,
        description: str = "",
        status: str = "",
        notes: str = "",
        suggestions: str = "",
        kind: str = "pins",
    ) -> Dict[str, Any]:
        nonlocal current_connector
        sec = ensure_section(name)
        conn = {
            "id": unique_id("conn", name),
            "name": name,
            "description": description,
            "status": status,
            "notes": notes,
            "suggestions": suggestions,
            "kind": kind,
            "pins": [],
        }
        sec["connectors"].append(conn)
        current_connector = conn
        return conn

    for row in ws_root.findall(".//s:sheetData/s:row", NS):
        rnum = int(row.attrib.get("r", "0"))
        if rnum <= 1:
            continue

        ol = int(row.attrib.get("outlineLevel", "0"))
        cells: Dict[str, str] = {}
        bold_a = False
        for cell in row.findall("s:c", NS):
            col, _ = _split_cell_ref(cell.attrib.get("r", ""))
            if not col:
                continue
            val = _cell_value(cell, shared).strip()
            if col == "A":
                s_idx = int(cell.attrib.get("s", 0))
                if 0 <= s_idx < len(bold_xfs):
                    bold_a = bold_xfs[s_idx]
            if val != "":
                cells[col] = val

        if not cells:
            continue

        col_a = cells.get("A", "")
        col_b = cells.get("B", "")
        col_c = cells.get("C", "")
        col_d = cells.get("D", "")
        col_e = cells.get("E", "")
        col_f = cells.get("F", "")
        col_g = cells.get("G", "")
        col_h = cells.get("H", "")
        col_i = cells.get("I", "")
        col_j = cells.get("J", "")
        col_k = cells.get("K", "")

        if rnum == 2 and col_a == "Wiring Diagram" and not col_d:
            diagram_status = col_c
            continue

        is_group_header = not col_d and (ol == 0 or (ol == 1 and bold_a))
        if is_group_header and ol == 0 and bold_a:
            current_section = {
                "id": unique_id("sec", col_a),
                "name": col_a,
                "description": col_b,
                "status": col_c,
                "notes": col_j,
                "suggestions": col_k,
                "connectors": [],
            }
            sections.append(current_section)
            current_connector = None
            continue

        if is_group_header and ol == 1 and bold_a:
            kind = "cable_list" if col_a == "SV-NET List" else "pins"
            start_connector(
                name=col_a,
                description=col_b,
                status=col_c,
                notes=col_j,
                suggestions=col_k,
                kind=kind,
            )
            continue

        # Entry row: either a pin row (has col D) or a non-bold cable_list child row
        sec = ensure_section()
        if current_connector is None:
            start_connector(
                name=sec["name"],
                description=sec["description"],
                status=sec["status"],
                notes=sec["notes"],
                suggestions=sec["suggestions"],
                kind="pins",
            )

        assert current_connector is not None

        if current_connector["kind"] == "cable_list" and not col_d:
            entry = {
                "row": rnum,
                "connector_pin": col_a,
                "pin": "",
                "name": col_a,
                "length": col_b,
                "status": col_c,
                "current_draw": "",
                "current_draw_a": None,
                "wire_size": "",
                "circuit_breaker": "",
                "switch": "",
                "fault_detect": "",
                "notes": col_j,
                "suggestions": col_k,
                "wire_colors": _extract_wire_colors(col_j),
                "is_unused": False,
            }
            current_connector["pins"].append(entry)
            continue

        current_a = _parse_float(col_e)
        name_lower = col_b.lower()
        is_unused = (
            name_lower == "unused"
            or name_lower.startswith("unused")
            or "unused " in name_lower
            or "not connected" in name_lower
            or "do not connect" in name_lower
        )
        color_source = f"{col_j} {col_b}".strip()
        entry = {
            "row": rnum,
            "connector_pin": col_a,
            "pin": col_d,
            "name": col_b,
            "status": col_c,
            "current_draw": _normalize_numeric_str(col_e) if col_e else "",
            "current_draw_a": current_a,
            "wire_size": _normalize_numeric_str(col_f) if col_f else "",
            "circuit_breaker": _normalize_numeric_str(col_g) if col_g else "",
            "switch": col_h,
            "fault_detect": col_i,
            "notes": col_j,
            "suggestions": col_k,
            "wire_colors": _extract_wire_colors(color_source),
            "is_unused": is_unused,
        }
        current_connector["pins"].append(entry)

    status_counts = {"Done": 0, "In Progress": 0, "Not Started": 0, "Other": 0}
    switches_set = set()
    breakers_set = set()
    total_connectors = 0
    total_pins = 0
    total_current_a = 0.0

    for sec in sections:
        sec_pins = 0
        sec_done = 0
        sec_current = 0.0
        for conn in sec["connectors"]:
            total_connectors += 1
            pins = conn["pins"]
            done_cnt = sum(1 for p in pins if p["status"] == "Done")
            in_prog_cnt = sum(1 for p in pins if p["status"] == "In Progress")
            not_started_cnt = sum(1 for p in pins if p["status"] == "Not Started")
            conn_current = round(
                sum(p["current_draw_a"] for p in pins if p["current_draw_a"] is not None), 2
            )
            conn["pin_count"] = len(pins)
            conn["done_count"] = done_cnt
            conn["in_progress_count"] = in_prog_cnt
            conn["not_started_count"] = not_started_cnt
            conn["total_current_a"] = conn_current

            sec_pins += len(pins)
            sec_done += done_cnt
            sec_current += conn_current

            for p in pins:
                total_pins += 1
                st = p["status"]
                if st in status_counts:
                    status_counts[st] += 1
                else:
                    status_counts["Other"] += 1
                if p["switch"]:
                    switches_set.add(p["switch"])
                if p["circuit_breaker"]:
                    breakers_set.add(p["circuit_breaker"])
                if p["current_draw_a"] is not None:
                    total_current_a += p["current_draw_a"]

        sec["connector_count"] = len(sec["connectors"])
        sec["pin_count"] = sec_pins
        sec["done_count"] = sec_done
        sec["total_current_a"] = round(sec_current, 2)

    def _breaker_sort_key(val: str) -> Tuple[int, float, str]:
        num = _parse_float(val)
        return (0, num, val) if num is not None else (1, 0.0, val)

    return {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "source_sheet_id": PINOUTS_SHEET_ID,
        "source_tab": "Wiring Pinout",
        "diagram_status": diagram_status,
        "summary": {
            "total_sections": len(sections),
            "total_connectors": total_connectors,
            "total_pins": total_pins,
            "status_counts": status_counts,
            "total_current_draw_a": round(total_current_a, 2),
            "switches": sorted(switches_set),
            "breakers": sorted(breakers_set, key=_breaker_sort_key),
            "section_names": [s["name"] for s in sections],
        },
        "sections": sections,
    }


def _col_to_index(col: str) -> int:
    idx = 0
    for ch in col:
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx


def _index_to_col(idx: int) -> str:
    chars: List[str] = []
    while idx > 0:
        idx, rem = divmod(idx - 1, 26)
        chars.append(chr(ord("A") + rem))
    return "".join(reversed(chars))


def _round_deg(val: Optional[float]) -> Optional[float]:
    if val is None:
        return None
    return round(val, 1)


def parse_pmag_xlsx(xlsx_path: str) -> Dict[str, Any]:
    """Parse Sheet1 of PMAG Advance Map into structured curve tables."""
    with zipfile.ZipFile(xlsx_path) as zf:
        sheet_map = _read_xlsx_sheet_map(zf)
        first_sheet = next(iter(sheet_map.values()))
        shared = _read_xlsx_shared_strings(zf)
        ws_root = ET.fromstring(zf.read(first_sheet))

    cells: Dict[Tuple[int, str], str] = {}
    for row in ws_root.findall(".//s:sheetData/s:row", NS):
        for cell in row.findall("s:c", NS):
            col, rnum = _split_cell_ref(cell.attrib.get("r", ""))
            if not col or rnum <= 0:
                continue
            val = _cell_value(cell, shared).strip()
            if val != "":
                cells[(rnum, col)] = val

    def get_num(row: int, col: str) -> Optional[float]:
        raw = cells.get((row, col), "")
        return _parse_float(raw)

    def read_grid(
        curve_id: str,
        label: str,
        subtitle: str,
        description: str,
        rpm_rows: List[int],
        rpm_col: str,
        map_cols: List[str],
        map_header_row: int,
    ) -> Dict[str, Any]:
        rpms: List[int] = []
        for r in rpm_rows:
            val = get_num(r, rpm_col)
            if val is None:
                raise ValueError(f"Missing RPM at {rpm_col}{r} for curve {curve_id}")
            rpms.append(int(round(val)))

        maps: List[float] = []
        for c in map_cols:
            val = get_num(map_header_row, c)
            if val is None:
                raise ValueError(f"Missing MAP at {c}{map_header_row} for curve {curve_id}")
            maps.append(round(val, 1) if not val.is_integer() else int(val))

        grid: List[List[Optional[float]]] = []
        flat_vals: List[float] = []
        for r in rpm_rows:
            row_vals: List[Optional[float]] = []
            for c in map_cols:
                v = _round_deg(get_num(r, c))
                row_vals.append(v)
                if v is not None:
                    flat_vals.append(v)
            grid.append(row_vals)

        return {
            "id": curve_id,
            "label": label,
            "subtitle": subtitle,
            "description": description,
            "rpms": rpms,
            "maps": maps,
            "grid": grid,
            "min_deg": min(flat_vals),
            "max_deg": max(flat_vals),
        }

    cols_q_to_ah = [_index_to_col(i) for i in range(_col_to_index("Q"), _col_to_index("AH") + 1)]
    cols_ak_to_au = [_index_to_col(i) for i in range(_col_to_index("AK"), _col_to_index("AU") + 1)]
    cols_ay_to_bi = [_index_to_col(i) for i in range(_col_to_index("AY"), _col_to_index("BI") + 1)]
    cols_e_to_k = [_index_to_col(i) for i in range(_col_to_index("E"), _col_to_index("K") + 1)]

    # Curve 1: N890GF Installed Map (rows O6:O12 RPM, cols Q2:AH2 MAP, Q6:AH12 values)
    n890gf_installed = read_grid(
        curve_id="n890gf_installed",
        label="N890GF Installed (−1.4°)",
        subtitle="Installed timing map (−1.4° shift from measured base)",
        description="Active N890GF ignition advance map across 13–30 inHg MAP and 2100–2700 RPM.",
        rpm_rows=list(range(6, 13)),
        rpm_col="O",
        map_cols=cols_q_to_ah,
        map_header_row=2,
    )

    # Curve 2: Measured / Base Table (A3:A20 MAP, E1:K1 RPM -> transposed to [rpm][map])
    base_rpms = [int(round(get_num(1, c))) for c in cols_e_to_k]
    base_maps = [int(round(get_num(r, "A"))) for r in range(3, 21)]
    base_grid: List[List[Optional[float]]] = []
    base_flat: List[float] = []
    for c in cols_e_to_k:
        row_vals: List[Optional[float]] = []
        for r in range(3, 21):
            v = _round_deg(get_num(r, c))
            row_vals.append(v)
            if v is not None:
                base_flat.append(v)
        base_grid.append(row_vals)
    n890gf_base = {
        "id": "n890gf_base",
        "label": "Measured Base (0°)",
        "subtitle": "Unshifted base advance table",
        "description": "Original measured N890GF advance table prior to the −1.4° static shift.",
        "rpms": base_rpms,
        "maps": base_maps,
        "grid": base_grid,
        "min_deg": min(base_flat),
        "max_deg": max(base_flat),
    }

    # Curve 3: Standard A-Curve
    a_curve = read_grid(
        curve_id="a_curve",
        label="Standard A-Curve",
        subtitle="Factory PMAG A-Curve (26.6°–35.0°)",
        description="Reference E-MAG/P-MAG factory A-Curve spanning 1800–2700 RPM and 18–28 inHg.",
        rpm_rows=list(range(14, 24)),
        rpm_col="AI",
        map_cols=cols_ak_to_au,
        map_header_row=13,
    )

    # Curve 4: A-Curve w/ 2 teeth retard (-4.8 deg on 149-tooth gear)
    a_curve_2_teeth_retard = read_grid(
        curve_id="a_curve_2_teeth_retard",
        label="A-Curve (−2 Teeth / −4.8°)",
        subtitle="149-tooth gear (360° ÷ 149 ≈ 2.4°/tooth) · −2 teeth = −4.8°",
        description="Factory A-Curve mechanically retarded by 2 teeth on the 149-tooth gear (360° / 149 ≈ 2.4° per tooth → −4.8°).",
        rpm_rows=list(range(3, 13)),
        rpm_col="AI",
        map_cols=cols_ak_to_au,
        map_header_row=2,
    )

    # Curve 5: Standard B-Curve
    b_curve = read_grid(
        curve_id="b_curve",
        label="Standard B-Curve",
        subtitle="Factory PMAG B-Curve (30.8°–39.2°)",
        description="Reference E-MAG/P-MAG factory B-Curve spanning 1800–2700 RPM and 18–28 inHg.",
        rpm_rows=list(range(25, 35)),
        rpm_col="AI",
        map_cols=cols_ak_to_au,
        map_header_row=24,
    )

    # Curve 6: A-Curve Shifted (-4.2 deg)
    custom_shift_deg = _round_deg(get_num(12, "AY")) or -4.2
    a_curve_shifted = read_grid(
        curve_id="a_curve_shifted",
        label=f"A-Curve Shifted ({custom_shift_deg:+.1f}°)",
        subtitle=f"A-Curve + {custom_shift_deg:+.1f}° static timing shift",
        description="Factory A-Curve with a uniform timing shift applied across all RPM/MAP cells.",
        rpm_rows=list(range(14, 24)),
        rpm_col="AX",
        map_cols=cols_ay_to_bi,
        map_header_row=13,
    )

    # Curve 7: A-Curve Clamped / Rescaled
    scaled_max_adv = _round_deg(get_num(25, "AY")) or 30.8
    scaled_min_adv = _round_deg(get_num(26, "AY")) or 22.4
    a_curve_scaled = read_grid(
        curve_id="a_curve_scaled",
        label=f"A-Curve Rescaled ({scaled_min_adv:.1f}°–{scaled_max_adv:.1f}°)",
        subtitle=f"A-Curve linearly rescaled to {scaled_min_adv:.1f}°–{scaled_max_adv:.1f}°",
        description="Linearly rescaled A-Curve preserving curve shape while bounding min/max advance.",
        rpm_rows=list(range(28, 38)),
        rpm_col="AX",
        map_cols=cols_ay_to_bi,
        map_header_row=27,
    )

    # Validate installed map at lookup (RPM 2300, MAP 22 -> 29.4)
    rpm_idx = n890gf_installed["rpms"].index(2300)
    map_idx = n890gf_installed["maps"].index(22)
    installed_2300_22 = n890gf_installed["grid"][rpm_idx][map_idx]
    if installed_2300_22 != 29.4:
        raise ValueError(
            f"Expected n890gf_installed[2300][22] == 29.4, got {installed_2300_22}"
        )

    return {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "source_sheet_id": PMAG_SHEET_ID,
        "isa_ref_inhg": round(get_num(2, "N") or 29.88, 2),
        "controller_step_deg": 1.4,
        "gear_teeth": 149,
        "deg_per_tooth": 2.4,
        "installed_shift_deg": _round_deg(get_num(1, "O")) or -1.4,
        "custom_shift_deg": custom_shift_deg,
        "scaled_max_adv": scaled_max_adv,
        "scaled_min_adv": scaled_min_adv,
        "default_lookup": {
            "map_inhg": get_num(23, "E") or 22.0,
            "rpm": int(round(get_num(24, "E") or 2300)),
            "expected_adv": _round_deg(get_num(26, "E")) or 29.4,
            "alt_map_inhg": round(get_num(25, "O") or 26.2, 1),
        },
        "curves": [
            n890gf_installed,
            n890gf_base,
            a_curve,
            a_curve_2_teeth_retard,
            b_curve,
            a_curve_shifted,
            a_curve_scaled,
        ],
    }


def copy_and_validate_drawio(drawio_path: str, out_path: str) -> List[Dict[str, Any]]:
    """Validate <mxfile> XML structure and copy to output path."""
    tree = ET.parse(drawio_path)
    root = tree.getroot()
    if root.tag != "mxfile":
        raise ValueError(f"Expected <mxfile> root in {drawio_path}, got <{root.tag}>")
    diagrams = root.findall("diagram")
    if not diagrams:
        raise ValueError(f"No <diagram> pages found in {drawio_path}")

    pages: List[Dict[str, Any]] = []
    for idx, diag in enumerate(diagrams):
        cells = diag.findall(".//mxCell")
        pages.append(
            {
                "index": idx,
                "id": diag.attrib.get("id", ""),
                "name": diag.attrib.get("name", f"Page {idx + 1}"),
                "cell_count": len(cells),
            }
        )

    shutil.copyfile(drawio_path, out_path)
    return pages


def _download_with_gdrive_or_http(
    kind: str, file_id: str, dest_path: str
) -> None:
    """Fetch a Drive file using `gdrive` CLI if available, else public HTTP."""
    gdrive_bin = shutil.which("gdrive")
    if gdrive_bin:
        if kind == "sheet":
            cmd = [gdrive_bin, "readonly", "export", file_id, dest_path, "--format", "xlsx"]
        else:
            cmd = [gdrive_bin, "readonly", "download", file_id, "--out", dest_path]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode == 0 and os.path.exists(dest_path) and os.path.getsize(dest_path) > 0:
            return
        print(
            f"[sync_wiring_docs] gdrive CLI failed ({proc.returncode}): {proc.stderr.strip()}",
            file=sys.stderr,
        )

    if kind == "sheet":
        url = f"https://docs.google.com/spreadsheets/d/{file_id}/export?format=xlsx"
    else:
        url = f"https://drive.google.com/uc?export=download&id={file_id}"

    req = urllib.request.Request(url, headers={"User-Agent": "n890gf-sync/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = resp.read()
    except urllib.error.HTTPError as exc:
        raise RuntimeError(
            f"Failed to download Drive ID {file_id} (HTTP {exc.code}). "
            f"If the sheet is private, ensure `gdrive` is authenticated or pass a local export path."
        ) from exc

    if data[:10].lstrip().startswith(b"<!DOCTYPE") or b"<html" in data[:300].lower():
        raise RuntimeError(
            f"Drive ID {file_id} returned HTML login/interstitial instead of file bytes. "
            f"Authenticate `gdrive` CLI or pass a local exported file flag."
        )
    with open(dest_path, "wb") as fh:
        fh.write(data)


def main(argv: Optional[List[str]] = None) -> int:
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    default_out = os.path.join(repo_root, "static", "wiring", "data")

    parser = argparse.ArgumentParser(description="Sync N890GF wiring & PMAG data from Drive or local files.")
    parser.add_argument("--pinouts-xlsx", help="Local path to Wiring Pinouts .xlsx export")
    parser.add_argument("--pmag-xlsx", help="Local path to PMAG Advance Map .xlsx export")
    parser.add_argument("--drawio", help="Local path to N890GF Wiring Schematics .drawio file")
    parser.add_argument("--out-dir", default=default_out, help="Output directory (default: static/wiring/data)")
    args = parser.parse_args(argv)

    os.makedirs(args.out_dir, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="n890gf_sync_") as tmpdir:
        pinouts_src = args.pinouts_xlsx
        if not pinouts_src:
            pinouts_src = os.path.join(tmpdir, "wiring_pinouts.xlsx")
            _download_with_gdrive_or_http("sheet", PINOUTS_SHEET_ID, pinouts_src)

        pmag_src = args.pmag_xlsx
        if not pmag_src:
            pmag_src = os.path.join(tmpdir, "pmag_advance_map.xlsx")
            _download_with_gdrive_or_http("sheet", PMAG_SHEET_ID, pmag_src)

        drawio_src = args.drawio
        if not drawio_src:
            drawio_src = os.path.join(tmpdir, "N890GF_Wiring_Schematics.drawio")
            _download_with_gdrive_or_http("file", DRAWIO_FILE_ID, drawio_src)

        pinouts_data = parse_wiring_pinouts_xlsx(pinouts_src)
        pmag_data = parse_pmag_xlsx(pmag_src)
        drawio_out = os.path.join(args.out_dir, "N890GF_Wiring_Schematics.drawio")
        drawio_pages = copy_and_validate_drawio(drawio_src, drawio_out)

    pinouts_out = os.path.join(args.out_dir, "wiring_pinouts.json")
    pmag_out = os.path.join(args.out_dir, "pmag_advance_map.json")

    with open(pinouts_out, "w", encoding="utf-8") as fh:
        json.dump(pinouts_data, fh, indent=2, ensure_ascii=False)
    with open(pmag_out, "w", encoding="utf-8") as fh:
        json.dump(pmag_data, fh, indent=2, ensure_ascii=False)

    s = pinouts_data["summary"]
    print(
        f"Synced wiring_pinouts.json: {s['total_sections']} sections, "
        f"{s['total_connectors']} connectors, {s['total_pins']} entries "
        f"({s['status_counts']})"
    )
    print(f"Synced pmag_advance_map.json: {len(pmag_data['curves'])} curves")
    print(f"Synced N890GF_Wiring_Schematics.drawio: {len(drawio_pages)} pages -> {[p['name'] for p in drawio_pages]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
