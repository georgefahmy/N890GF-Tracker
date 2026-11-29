#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCAD_FILE="$SCRIPT_DIR/pmag_cooling_shroud.scad"

if command -v openscad >/dev/null 2>&1; then
    OPENSCAD_BIN="openscad"
elif [[ -x "/opt/homebrew/bin/openscad" ]]; then
    OPENSCAD_BIN="/opt/homebrew/bin/openscad"
else
    echo "Error: openscad binary not found in PATH or /opt/homebrew/bin/openscad" >&2
    exit 1
fi

export_variant() {
    local style="$1"
    local prefix="$SCRIPT_DIR/pmag_shroud_${style}"
    echo "=== Exporting inlet_style=\"${style}\" ==="
    "$OPENSCAD_BIN" -D "inlet_style=\"${style}\"" -D "show_pmag_reference=false" \
        --export-format binstl -o "${prefix}.stl" "$SCAD_FILE"
    "$OPENSCAD_BIN" -D "inlet_style=\"${style}\"" -D "show_pmag_reference=false" \
        -o "${prefix}.3mf" "$SCAD_FILE"
    ls -lh "${prefix}.stl" "${prefix}.3mf"
}

export_variant "tangential"
export_variant "radial"
echo "Done."
