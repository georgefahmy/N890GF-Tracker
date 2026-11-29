"""Tests for the self-hosted Wiring Schematics, Pinouts & PMAG Timing Map page."""

import json
import os
import xml.etree.ElementTree as ET


REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
WIRING_DIR = os.path.join(REPO_ROOT, "static", "wiring")


def test_wiring_route_public(app, client):
    resp = client.get("/wiring")
    assert resp.status_code == 200
    html = resp.get_data(as_text=True)
    assert "wiringAppRoot" in html
    assert "/static/wiring/wiring.js" in html
    assert "tools-nav-wrapper" in html


def test_wiring_standalone_bundle_assets(app, client):
    paths = [
        "/static/wiring/index.html",
        "/static/wiring/wiring.css",
        "/static/wiring/wiring.js",
        "/static/wiring/vendor/viewer-static.min.js",
        "/static/wiring/data/wiring_pinouts.json",
        "/static/wiring/data/pmag_advance_map.json",
        "/static/wiring/data/N890GF_Wiring_Schematics.drawio",
    ]
    for path in paths:
        resp = client.get(path)
        assert resp.status_code == 200, f"Asset failed: {path}"
        assert len(resp.data) > 100, f"Asset unexpectedly small: {path}"


def test_wiring_pinouts_data_integrity_and_privacy():
    json_path = os.path.join(WIRING_DIR, "data", "wiring_pinouts.json")
    with open(json_path, "r", encoding="utf-8") as fh:
        raw_text = fh.read()
    data = json.loads(raw_text)

    section_names = [s["name"] for s in data["sections"]]
    for expected in [
        "VPX - PRO",
        "SERIAL HUB",
        "SKYVIEW NETWORK",
        "Interface Board",
        "PMAG EI Controller D15",
        "Landing Height System 5",
    ]:
        assert expected in section_names

    assert data["summary"]["total_pins"] > 750

    vpx_pro = next(s for s in data["sections"] if s["name"] == "VPX - PRO")
    j8 = next(c for c in vpx_pro["connectors"] if c["name"] == "VPX - J8")
    j8_1 = next(p for p in j8["pins"] if p["connector_pin"] == "VPX - J8.1")
    assert j8_1["name"] == "Boost Pump power"
    assert j8_1["current_draw"] == "3.8"
    assert j8_1["wire_size"] == "20"
    assert j8_1["circuit_breaker"] == "5"
    assert j8_1["switch"] == "Boost Pump"

    for forbidden in [
        "Cost Breakdown",
        "Operating Cost Estimates",
        "Aircraft Spruce",
        "159616",
        "Hangar",
        "Insurance",
        "Interface Board BOM",
    ]:
        assert forbidden not in raw_text, f"Unexpected private data found: {forbidden}"


def test_pmag_data_integrity():
    json_path = os.path.join(WIRING_DIR, "data", "pmag_advance_map.json")
    with open(json_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)

    assert len(data["curves"]) == 7
    assert data["isa_ref_inhg"] == 29.88
    assert data["controller_step_deg"] == 1.4
    assert data["gear_teeth"] == 149
    assert data["deg_per_tooth"] == 2.4

    by_id = {c["id"]: c for c in data["curves"]}
    installed = by_id["n890gf_installed"]
    r_idx = installed["rpms"].index(2300)
    m_idx = installed["maps"].index(22)
    assert installed["grid"][r_idx][m_idx] == 29.4

    assert by_id["a_curve"]["min_deg"] == 26.6
    assert by_id["a_curve"]["max_deg"] == 35.0
    assert by_id["b_curve"]["min_deg"] == 30.8
    assert by_id["b_curve"]["max_deg"] == 39.2
    assert "149-tooth" in by_id["a_curve_2_teeth_retard"]["subtitle"]
    assert "149-tooth" in by_id["a_curve_2_teeth_retard"]["description"]


def test_pmag_controller_step_and_gear_logic_in_js():
    js_path = os.path.join(WIRING_DIR, "wiring.js")
    with open(js_path, "r", encoding="utf-8") as fh:
        js = fh.read()

    assert "PMAG_STEP_DEG = 1.4" in js
    assert "GEAR_TEETH = 149" in js
    assert "DEG_PER_TOOTH = 2.4" in js
    assert "Base Shift (1.4° steps)" in js
    assert "Max Advance (1.4° steps)" in js


def test_drawio_data_integrity():
    drawio_path = os.path.join(WIRING_DIR, "data", "N890GF_Wiring_Schematics.drawio")
    tree = ET.parse(drawio_path)
    diagrams = tree.getroot().findall("diagram")
    names = [d.attrib.get("name") for d in diagrams]
    ids = [d.attrib.get("id") for d in diagrams]

    assert names == [
        "Overall System Diagram",
        "Full Wire Harness",
        "Interface Board",
        "Dual Radio Setup",
        "Fuel System",
    ]
    assert "LtSaRp_t-uqw4zKOcQ71" in ids


def test_tools_nav_includes_wiring(app, client):
    resp = client.get("/multi_flight_stats")
    assert resp.status_code == 200
    assert 'href="/wiring"' in resp.get_data(as_text=True)
