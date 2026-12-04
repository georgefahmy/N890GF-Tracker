let globalFlights = [];
let sortKey = 'date';
let sortAsc = false;

document.addEventListener("DOMContentLoaded", () => {
    loadMultiFlightStats();

    const searchInput = document.getElementById("searchFlightInput");
    if (searchInput) {
        searchInput.addEventListener("input", filterAndRenderTable);
    }

    const calsSearchInput = document.getElementById("searchAirspeedCalsInput");
    if (calsSearchInput) {
        calsSearchInput.addEventListener("input", renderAirspeedCalsModalTable);
    }

    const chartsCollapseEl = document.getElementById("fleetChartsCollapse");
    if (chartsCollapseEl) {
        // On wide desktop screens (>= 1200px), expand charts by default; on mobile/tablet keep collapsed
        if (window.innerWidth >= 1200) {
            const bsCollapse = bootstrap.Collapse.getOrCreateInstance(chartsCollapseEl, { toggle: false });
            bsCollapse.show();
        }

        chartsCollapseEl.addEventListener("shown.bs.collapse", () => {
            ['chartEngineHealth', 'chartActivity', 'chartFuelEfficiency'].forEach(id => {
                const el = document.getElementById(id);
                if (el && typeof Plotly !== 'undefined') {
                    try {
                        Plotly.Plots.resize(el);
                    } catch (e) {
                        if (window.globalFlights && window.globalFlights.length) {
                            renderTrendCharts(window.globalFlights);
                        }
                    }
                }
            });
        });
    }
});

function loadMultiFlightStats() {
    const statusEl = document.getElementById("multiStatsStatus");
    if (statusEl) {
        statusEl.style.display = "block";
        statusEl.innerHTML = '<span class="spinner-border spinner-border-sm text-primary"></span> Loading multi-flight analytics...';
    }

    fetch("/api/multi_flight_stats")
        .then(r => r.json())
        .then(data => {
            if (statusEl) statusEl.style.display = "none";
            window.globalFlights = globalFlights = data.flights || [];

            try {
                renderFleetTotals(data.totals || {});
            } catch (e) {
                console.error("Error rendering totals:", e);
            }

            try {
                renderTrendCharts(globalFlights);
            } catch (e) {
                console.error("Error rendering trend charts:", e);
            }

            try {
                filterAndRenderTable();
            } catch (e) {
                console.error("Error rendering flight table:", e);
            }
        })
        .catch(err => {
            console.error("Multi-flight stats error:", err);
            if (statusEl) {
                statusEl.style.display = "block";
                statusEl.innerText = "Error loading flight statistics.";
            }
        });
}

function renderFleetTotals(totals) {
    const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.innerText = val;
    };

    setVal("totalFlightCount", totals.flight_count || 0);
    setVal("totalAirborneHours", (totals.total_airborne_hours || 0) + " hrs");
    setVal("totalMiles", (totals.total_distance_mi || 0).toLocaleString() + " mi");
    setVal("totalLandings", totals.total_landings || 0);
    setVal("fleetAvgFuelFlow", (totals.avg_fuel_flow || 0) + " GPH");
    setVal("fleetAvgMpg", (totals.avg_mpg || 0) + " MPG");
    setVal("fleetAvgSpeed", (totals.avg_speed_mph || 0) + " mph");
    setVal("fleetMonthlyHours", (totals.hours_per_month || 0) + " hrs");
    if (totals.hours_per_year_est) {
        setVal("fleetYearlyHoursSub", `(${totals.hours_per_year_est} yr)`);
    }

    // Operating costs: Total ($81) and Fuel only ($58 fuel)
    const totalCost = Math.round(totals.hourly_operating_cost || 0);
    const fuelCost = Math.round(totals.hourly_fuel_cost || 0);
    setVal("fleetHourlyOperating", "$" + totalCost);
    setVal("fleetHourlyFuelSub", "($" + fuelCost + " fuel)");

    // Total fuel spent & gallons
    const fuelSpent = (totals.total_fuel_cost || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const fuelGal = Math.round(totals.total_fuel_gal || 0).toLocaleString();
    setVal("fleetFuelSpent", "$" + fuelSpent);
    setVal("fleetFuelGalSub", "(" + fuelGal + " gal)");
}

function renderTrendCharts(flights) {
    if (!flights || flights.length === 0) return;
    if (typeof Plotly === "undefined") {
        console.warn("Plotly library is not loaded. Trend charts will be skipped.");
        return;
    }

    // Chronological order for trend charts (oldest -> newest, sorted by cum_total_hours ascending)
    const chronological = [...flights].sort((a, b) => {
        if (typeof a.cum_total_hours === 'number' && typeof b.cum_total_hours === 'number' && a.cum_total_hours !== b.cum_total_hours) {
            return a.cum_total_hours - b.cum_total_hours;
        }
        const keyA = `${a.date || ''}_${a.filename || ''}`;
        const keyB = `${b.date || ''}_${b.filename || ''}`;
        return keyA.localeCompare(keyB);
    });

    const dateCounts = {};
    chronological.forEach(f => {
        const d = (f.date && f.date.length >= 10) ? f.date.substring(0, 10) : (f.filename ? f.filename.substring(0, 10) : '2026-01-01');
        dateCounts[d] = (dateCounts[d] || 0) + 1;
    });

    const dateSeen = {};
    const dates = chronological.map(f => {
        const d = (f.date && f.date.length >= 10) ? f.date.substring(0, 10) : (f.filename ? f.filename.substring(0, 10) : '2026-01-01');
        if (dateCounts[d] > 1) {
            dateSeen[d] = (dateSeen[d] || 0) + 1;
            const hourOffset = String(6 + Math.min(dateSeen[d] * 2, 16)).padStart(2, '0');
            return `${d}T${hourOffset}:00:00`;
        }
        return d;
    });

    // 1. Engine Health Trend Chart (CHT Spread & Shock Cooling)
    const engineDiv = document.getElementById("chartEngineHealth");
    if (engineDiv) {
        const chtSpreadTrace = {
            x: dates,
            y: chronological.map(f => f.cht_spread !== undefined ? f.cht_spread : null),
            type: "scatter",
            mode: "lines+markers",
            name: "CHT Spread (°F)",
            line: { color: "#fd7e14", width: 2 }
        };

        const shockCoolingTrace = {
            x: dates,
            y: chronological.map(f => f.max_shock_cooling !== undefined ? f.max_shock_cooling : null),
            type: "scatter",
            mode: "lines+markers",
            name: "Max Shock Cooling (°F/min)",
            yaxis: "y2",
            line: { color: "#dc3545", width: 2, dash: "dot" }
        };

        const layoutEngine = {
            title: {
                text: "Engine Thermal Trends (CHT Spread & Shock Cooling)",
                font: { size: 14 },
                x: 0.5,
                xanchor: "center",
                y: 0.96,
                yanchor: "top"
            },
            xaxis: { title: { text: "Flight Date", standoff: 12 }, tickangle: -45 },
            yaxis: { title: "CHT Spread (°F)" },
            yaxis2: { title: "Max Shock Cooling (°F/min)", overlaying: "y", side: "right" },
            margin: { l: 55, r: 55, t: 60, b: 100 },
            legend: { orientation: "h", x: 0.5, xanchor: "center", y: -0.38, yanchor: "top" }
        };

        Plotly.newPlot(engineDiv, [chtSpreadTrace, shockCoolingTrace], layoutEngine);
    }

    // 2. Flight Activity & Cumulative Hours Chart
    const activityDiv = document.getElementById("chartActivity");
    if (activityDiv) {
        const durationTrace = {
            x: dates,
            y: chronological.map(f => f.duration_hours || 0),
            type: "bar",
            name: "Per-Flight Engine (hrs)",
            marker: { color: "#0d6efd" }
        };

        const cumHoursTrace = {
            x: dates,
            y: chronological.map(f => f.cum_total_hours || 0),
            type: "scatter",
            mode: "lines+markers",
            name: "Cum. Total Engine Hrs",
            yaxis: "y2",
            line: { color: "#198754", width: 2 }
        };

        const cumAirborneTrace = {
            x: dates,
            y: chronological.map(f => f.cum_airborne_hours || 0),
            type: "scatter",
            mode: "lines+markers",
            name: "Cum. Airborne Flight Time",
            yaxis: "y2",
            line: { color: "#20c997", width: 2, dash: "dot" }
        };

        const layoutActivity = {
            title: {
                text: "Flight Activity & Cumulative Hours",
                font: { size: 14 },
                x: 0.5,
                xanchor: "center",
                y: 0.96,
                yanchor: "top"
            },
            xaxis: { title: { text: "Flight Date", standoff: 12 }, tickangle: -45 },
            yaxis: { title: "Flight Duration (Hours)" },
            yaxis2: { title: "Cumulative Hours", overlaying: "y", side: "right" },
            margin: { l: 55, r: 55, t: 60, b: 100 },
            legend: { orientation: "h", x: 0.5, xanchor: "center", y: -0.38, yanchor: "top" }
        };

        Plotly.newPlot(activityDiv, [durationTrace, cumHoursTrace, cumAirborneTrace], layoutActivity);
    }

    // 3. Fuel & Efficiency Trend Chart
    const fuelDiv = document.getElementById("chartFuelEfficiency");
    if (fuelDiv) {
        const fuelFlowTrace = {
            x: dates,
            y: chronological.map(f => f.avg_fuel_flow || 0),
            type: "scatter",
            mode: "lines+markers",
            name: "Avg Flow (gal/hr)",
            line: { color: "#6f42c1", width: 2 }
        };

        const mpgTrace = {
            x: dates,
            y: chronological.map(f => typeof f.avg_mpg === "number" ? f.avg_mpg : null),
            type: "scatter",
            mode: "lines+markers",
            name: "Avg MPG (nm/gal)",
            yaxis: "y2",
            line: { color: "#20c997", width: 2 }
        };

        const layoutFuel = {
            title: {
                text: "Fuel Consumption & Speed Efficiency",
                font: { size: 14 },
                x: 0.5,
                xanchor: "center",
                y: 0.96,
                yanchor: "top"
            },
            xaxis: { title: { text: "Flight Date", standoff: 12 }, tickangle: -45 },
            yaxis: { title: "Avg Fuel Flow (GPH)" },
            yaxis2: { title: "Avg MPG (NM/gal)", overlaying: "y", side: "right" },
            margin: { l: 55, r: 55, t: 60, b: 100 },
            legend: { orientation: "h", x: 0.5, xanchor: "center", y: -0.38, yanchor: "top" }
        };

        Plotly.newPlot(fuelDiv, [fuelFlowTrace, mpgTrace], layoutFuel);
    }
}

function filterAndRenderTable() {
    const searchInput = document.getElementById("searchFlightInput");
    const query = searchInput ? searchInput.value.toLowerCase().trim() : "";

    let filtered = globalFlights.filter(f => {
        if (!query) return true;
        return (f.filename && f.filename.toLowerCase().includes(query)) ||
               (f.date && f.date.toLowerCase().includes(query)) ||
               (f.flight_id && f.flight_id.toLowerCase().includes(query));
    });

    // Sort table data
    filtered.sort((a, b) => {
        let valA = a[sortKey];
        let valB = b[sortKey];

        if (valA === undefined || valA === "N/A" || valA === null) valA = -999999;
        if (valB === undefined || valB === "N/A" || valB === null) valB = -999999;

        if (typeof valA === "string") {
            return sortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA);
        }
        return sortAsc ? valA - valB : valB - valA;
    });

    renderTableRows(filtered);
}

function sortBy(key) {
    if (sortKey === key) {
        sortAsc = !sortAsc;
    } else {
        sortKey = key;
        sortAsc = false;
    }
    filterAndRenderTable();
}

function renderTableRows(flights) {
    const tbody = document.getElementById("multiStatsTbody");
    if (!tbody) return;

    if (!flights || flights.length === 0) {
        tbody.innerHTML = '<tr><td colspan="13" class="text-center text-muted">No flight logs found.</td></tr>';
        return;
    }

    tbody.innerHTML = flights.map(f => {
        const shockBadge = f.max_shock_cooling > 50
            ? `<span class="badge bg-danger">${f.max_shock_cooling} °F/m</span>`
            : `<span class="badge bg-success">${f.max_shock_cooling || 0} °F/m</span>`;

        const chtColor = f.max_cht > 430 ? 'text-danger fw-bold' : (f.max_cht >= 410 ? 'text-warning fw-bold' : 'text-success');

        let calCell = `<span class="badge bg-light text-muted border">None</span>`;
        if (f.saved_calibrations && f.saved_calibrations.length > 0) {
            calCell = f.saved_calibrations.map((c) => {
                const res = c.results || {};
                const uncorr = res.uncorrected_average_true_airspeed_kts !== undefined ? res.uncorrected_average_true_airspeed_kts : '--';
                const corr = res.corrected_average_true_airspeed_kts !== undefined ? res.corrected_average_true_airspeed_kts : '--';
                const err = res.airspeed_error_kts !== undefined ? (res.airspeed_error_kts >= 0 ? '+' : '') + res.airspeed_error_kts : '';
                const errColor = (res.airspeed_error_kts !== undefined && res.airspeed_error_kts >= 0) ? 'text-success' : 'text-danger';
                return `
                    <div class="d-flex align-items-center gap-1" style="font-size: 0.85rem;">
                        <span><span class="text-muted" title="Uncorrected TAS">${uncorr}</span> &rarr; <span class="text-body-emphasis fw-bold" title="Corrected TAS">${corr} kts</span> ${err ? `<span class="${errColor} small">(${err})</span>` : ''}</span>
                        <button class="btn btn-link btn-sm p-0 text-danger ms-1" onclick="event.stopPropagation(); deleteAirspeedCalibration(${c.id})" title="Delete Calibration from Database">
                            <i class="bi bi-trash small"></i>
                        </button>
                    </div>
                `;
            }).join('');
        }

        return `
            <tr class="flight-row" onclick="openFlightDetailsModal('${f.filename}')" title="Click to view full flight details">
                <td>
                    <strong class="text-primary">${f.date}</strong>
                    <div class="d-md-none text-muted" style="font-size: 0.68rem;"><i class="bi bi-info-circle"></i> Details</div>
                </td>
                <td>
                    <span class="fw-semibold">${f.duration_hours || 0}h</span>
                    <span class="d-none d-md-inline"> (${f.duration_min || 0}m)</span>
                    <div class="small text-muted" style="font-size: 0.72rem;">Air: ${f.airborne_hours || 0}h</div>
                </td>
                <td class="d-none d-md-table-cell">${f.distance_traveled_mi || 0} mi</td>
                <td>
                    <span class="fw-semibold">${f.total_fuel || 0} gal</span>
                    <div class="small text-muted d-md-none" style="font-size: 0.72rem;">${f.avg_fuel_flow || 0} GPH</div>
                </td>
                <td class="d-none d-md-table-cell">${f.avg_fuel_flow || 0} GPH</td>
                <td class="d-none d-md-table-cell"><span class="text-success fw-bold">${f.avg_mpg || 'N/A'}</span></td>
                <td class="d-none d-md-table-cell">${(f.avg_speed_mph !== undefined && f.avg_speed_mph !== null && f.avg_speed_mph !== 'N/A') ? `${f.avg_speed_mph} mph` : 'N/A'}</td>
                <td class="d-none d-md-table-cell"><span class="${chtColor}">${f.max_cht || '--'} °F</span> / ${f.max_rpm || '--'}</td>
                <td class="d-none d-md-table-cell">${shockBadge}</td>
                <td class="d-none d-md-table-cell">${f.cht_spread !== undefined ? f.cht_spread + ' °F' : 'N/A'}</td>
                <td class="d-none d-md-table-cell"><span class="badge bg-info text-dark">${f.landing_count || 1}</span></td>
                <td class="d-none d-md-table-cell">${calCell}</td>
                <td class="text-end text-md-start">
                    <button class="btn btn-sm btn-outline-primary py-1 px-2" onclick="event.stopPropagation(); openFlightInAnalyzer('${f.filename}')" title="Analyze Flight">
                        <i class="bi bi-play-circle"></i> <span class="d-none d-sm-inline">Analyze</span>
                    </button>
                </td>
            </tr>
        `;
    }).join("");
}

function openFlightDetailsModal(filename) {
    const flight = globalFlights.find(f => f.filename === filename);
    if (!flight) return;

    const modalEl = document.getElementById("flightDetailsModal");
    if (!modalEl) return;

    const labelEl = document.getElementById("flightDetailsModalLabel");
    if (labelEl) labelEl.innerText = `Flight Details: ${flight.date}`;

    const fnEl = document.getElementById("flightDetailsFilename");
    if (fnEl) fnEl.innerText = flight.filename;

    const analyzeBtn = document.getElementById("flightDetailsAnalyzeBtn");
    if (analyzeBtn) {
        analyzeBtn.onclick = () => {
            const modal = bootstrap.Modal.getInstance(modalEl);
            if (modal) modal.hide();
            openFlightInAnalyzer(flight.filename);
        };
    }

    const shockBadge = flight.max_shock_cooling > 50
        ? `<span class="badge bg-danger">${flight.max_shock_cooling} °F/min (High)</span>`
        : `<span class="badge bg-success">${flight.max_shock_cooling || 0} °F/min</span>`;

    const chtBadge = flight.max_cht > 430
        ? `<span class="badge bg-danger">${flight.max_cht} °F</span>`
        : (flight.max_cht >= 410 ? `<span class="badge bg-warning text-dark">${flight.max_cht} °F</span>` : `<span class="badge bg-success">${flight.max_cht || '--'} °F</span>`);

    let calSection = '';
    if (flight.saved_calibrations && flight.saved_calibrations.length > 0) {
        const calItems = flight.saved_calibrations.map((c, idx) => {
            const res = c.results || {};
            const uncorr = res.uncorrected_average_true_airspeed_kts !== undefined ? res.uncorrected_average_true_airspeed_kts : '--';
            const corr = res.corrected_average_true_airspeed_kts !== undefined ? res.corrected_average_true_airspeed_kts : '--';
            const err = res.airspeed_error_kts !== undefined ? (res.airspeed_error_kts >= 0 ? '+' : '') + res.airspeed_error_kts : '';
            const errColor = (res.airspeed_error_kts !== undefined && res.airspeed_error_kts >= 0) ? 'text-success' : 'text-danger';
            return `
                <div class="p-2 mb-2 rounded bg-light border">
                    <div class="d-flex justify-content-between align-items-center">
                        <strong>Segment ${idx + 1}: ${c.segment_name || 'Calibration'}</strong>
                        <span class="badge bg-primary">DA: ${res.density_altitude_ft || '--'} ft</span>
                    </div>
                    <div class="small mt-1">
                        <span>Uncorr TAS: <strong>${uncorr} kts</strong> &rarr; Corr TAS: <strong class="text-primary">${corr} kts</strong></span>
                        ${err ? `<span class="${errColor} ms-1 fw-bold">(${err} kts)</span>` : ''}
                    </div>
                    <div class="small text-muted mt-1">
                        Bias: ${res.heading_bias_deg !== undefined ? res.heading_bias_deg + '°' : '--'} |
                        Wind: ${res.wind_speed_kts !== undefined ? res.wind_speed_kts + ' kts @ ' + res.wind_direction_deg + '°' : '--'}
                    </div>
                </div>
            `;
        }).join('');

        calSection = `
            <!-- Airspeed Calibrations Section -->
            <div class="card border p-2 shadow-none bg-body-tertiary">
                <div class="d-flex justify-content-between align-items-center mb-2">
                    <div class="fw-bold small text-primary"><i class="bi bi-compass"></i> Airspeed Calibrations</div>
                </div>
                ${calItems}
            </div>
        `;
    }

    const bodyEl = document.getElementById("flightDetailsBody");
    if (bodyEl) {
        bodyEl.innerHTML = `
            <!-- Top Summary Badges -->
            <div class="d-flex flex-wrap gap-2 mb-3">
                <span class="badge bg-primary-subtle text-primary border border-primary-subtle px-2 py-1"><i class="bi bi-clock"></i> Engine: ${flight.duration_hours || 0} hrs</span>
                <span class="badge bg-info-subtle text-info-emphasis border border-info-subtle px-2 py-1"><i class="bi bi-geo-alt"></i> Distance: ${flight.distance_traveled_mi || 0} mi</span>
                <span class="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle px-2 py-1"><i class="bi bi-fuel-pump"></i> Fuel: ${flight.total_fuel || 0} gal</span>
                <span class="badge border px-2 py-1" style="background: rgba(111, 66, 193, 0.15); color: #6f42c1; border-color: rgba(111, 66, 193, 0.3) !important;"><i class="bi bi-pin-map"></i> Landings: ${flight.landing_count || 1}</span>
            </div>

            <!-- 4 Section Cards Grid -->
            <div class="row g-2 ${calSection ? 'mb-3' : ''}">
                <!-- Duration & Operations -->
                <div class="col-12 col-md-6">
                    <div class="card h-100 border p-2 shadow-none bg-body-tertiary">
                        <div class="fw-bold small text-primary mb-2"><i class="bi bi-stopwatch"></i> Duration & Times</div>
                        <div class="d-flex justify-content-between small py-1 border-bottom">
                            <span class="text-muted">Total Engine Time:</span>
                            <span class="fw-bold">${flight.duration_hours || 0} hrs (${flight.duration_min || 0}m)</span>
                        </div>
                        <div class="d-flex justify-content-between small py-1 border-bottom">
                            <span class="text-muted">Airborne Flight Time:</span>
                            <span class="fw-bold">${flight.airborne_hours || 0} hrs</span>
                        </div>
                        <div class="d-flex justify-content-between small py-1">
                            <span class="text-muted">Total Landings:</span>
                            <span class="fw-bold">${flight.landing_count || 1}</span>
                        </div>
                    </div>
                </div>

                <!-- Fuel & Economy -->
                <div class="col-12 col-md-6">
                    <div class="card h-100 border p-2 shadow-none bg-body-tertiary">
                        <div class="fw-bold small text-warning-emphasis mb-2"><i class="bi bi-fuel-pump"></i> Fuel & Efficiency</div>
                        <div class="d-flex justify-content-between small py-1 border-bottom">
                            <span class="text-muted">Total Fuel Burned:</span>
                            <span class="fw-bold">${flight.total_fuel || 0} gal</span>
                        </div>
                        <div class="d-flex justify-content-between small py-1 border-bottom">
                            <span class="text-muted">Avg Fuel Flow (GPH):</span>
                            <span class="fw-bold">${flight.avg_fuel_flow || 0} GPH</span>
                        </div>
                        <div class="d-flex justify-content-between small py-1">
                            <span class="text-muted">Avg Miles Per Gal:</span>
                            <span class="fw-bold text-success">${flight.avg_mpg || 'N/A'} MPG</span>
                        </div>
                    </div>
                </div>

                <!-- Performance & Navigation -->
                <div class="col-12 col-md-6">
                    <div class="card h-100 border p-2 shadow-none bg-body-tertiary">
                        <div class="fw-bold small text-info mb-2"><i class="bi bi-speedometer2"></i> Speed & Navigation</div>
                        <div class="d-flex justify-content-between small py-1 border-bottom">
                            <span class="text-muted">Distance Traveled:</span>
                            <span class="fw-bold">${flight.distance_traveled_mi || 0} mi</span>
                        </div>
                        <div class="d-flex justify-content-between small py-1 border-bottom">
                            <span class="text-muted">Avg Cruise Speed:</span>
                            <span class="fw-bold">${(flight.avg_speed_mph !== undefined && flight.avg_speed_mph !== null && flight.avg_speed_mph !== 'N/A') ? flight.avg_speed_mph + ' mph' : 'N/A'}</span>
                        </div>
                        <div class="d-flex justify-content-between small py-1">
                            <span class="text-muted">Wind Aloft:</span>
                            <span class="fw-bold">${flight.wind_speed_kts !== 'N/A' && flight.wind_speed_kts !== undefined ? `${flight.wind_speed_kts} kts @ ${flight.wind_dir_deg}°` : 'N/A'}</span>
                        </div>
                    </div>
                </div>

                <!-- Engine Health & Cooling -->
                <div class="col-12 col-md-6">
                    <div class="card h-100 border p-2 shadow-none bg-body-tertiary">
                        <div class="fw-bold small text-danger mb-2"><i class="bi bi-fire"></i> Thermal Health & RPM</div>
                        <div class="d-flex justify-content-between align-items-center small py-1 border-bottom">
                            <span class="text-muted">Max CHT:</span>
                            <span>${chtBadge}</span>
                        </div>
                        <div class="d-flex justify-content-between small py-1 border-bottom">
                            <span class="text-muted">Max Engine RPM:</span>
                            <span class="fw-bold">${flight.max_rpm || '--'} RPM</span>
                        </div>
                        <div class="d-flex justify-content-between align-items-center small py-1 border-bottom">
                            <span class="text-muted">Max Shock Cooling:</span>
                            <span>${shockBadge}</span>
                        </div>
                        <div class="d-flex justify-content-between small py-1">
                            <span class="text-muted">CHT Spread:</span>
                            <span class="fw-bold">${flight.cht_spread !== undefined ? flight.cht_spread + ' °F' : 'N/A'}</span>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Collapsible Flight Track Map Card -->
            <div class="card shadow-sm mb-3 border">
                <div class="card-header bg-dark text-white d-flex justify-content-between align-items-center py-2 px-3 cursor-pointer" role="button" data-bs-toggle="collapse" data-bs-target="#flightDetailsMapCollapse" aria-expanded="false" aria-controls="flightDetailsMapCollapse" id="flightDetailsMapToggle">
                    <div class="d-flex align-items-center gap-2">
                        <span class="fw-bold small">🗺️ Interactive Flight Track Map</span>
                        <span class="badge bg-secondary extra-small fw-normal d-none d-sm-inline" id="flightDetailsMapBadge">GPS Track & Position Cursor</span>
                    </div>
                    <div class="d-flex align-items-center gap-2">
                        <span class="badge bg-light text-dark extra-small">Click to toggle map</span>
                        <i class="bi bi-chevron-down chart-collapse-arrow" id="flightDetailsMapArrow"></i>
                    </div>
                </div>
                <div class="collapse" id="flightDetailsMapCollapse">
                    <div class="card-body p-2">
                        <div id="flightDetailsMapDiv" style="height: 320px; width: 100%;">
                            <div class="d-flex align-items-center justify-content-center h-100 text-muted small">
                                <span class="spinner-border spinner-border-sm text-primary me-2"></span> Loading GPS track...
                            </div>
                        </div>
                        <div class="d-flex align-items-center gap-2 mt-2 px-2 bg-light rounded py-1 border small">
                            <span class="text-muted text-nowrap extra-small fw-semibold">Timeline Scrub:</span>
                            <input type="range" class="form-range flex-grow-1" id="flightDetailsMapSlider" min="0" max="100" value="0" oninput="onFlightDetailsMapSliderChange(this.value)">
                            <span class="badge bg-dark extra-small text-nowrap" id="flightDetailsMapInfo">--</span>
                        </div>
                    </div>
                </div>
            </div>

            ${calSection}
        `;

        initFlightDetailsMapCollapse(flight.filename);
    }

    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    modal.show();
}

window.flightDetailsMapState = {
    activeFilename: null,
    telemetry: null,
    cursorIndex: 0
};

function initFlightDetailsMapCollapse(filename) {
    const collapseEl = document.getElementById("flightDetailsMapCollapse");
    if (!collapseEl) return;

    if (window.flightDetailsMapState.activeFilename !== filename) {
        window.flightDetailsMapState.activeFilename = filename;
        window.flightDetailsMapState.telemetry = null;
        window.flightDetailsMapState.cursorIndex = 0;
    }

    collapseEl.addEventListener("shown.bs.collapse", () => {
        loadAndRenderFlightDetailsMap(filename);
    });

    if (collapseEl.classList.contains("show")) {
        loadAndRenderFlightDetailsMap(filename);
    }
}

function loadAndRenderFlightDetailsMap(filename) {
    const div = document.getElementById("flightDetailsMapDiv");
    if (!div) return;

    if (window.flightDetailsMapState.telemetry && window.flightDetailsMapState.activeFilename === filename) {
        renderFlightDetailsMapPlot();
        return;
    }

    div.innerHTML = '<div class="d-flex align-items-center justify-content-center h-100 text-muted small"><span class="spinner-border spinner-border-sm text-primary me-2"></span> Loading GPS track...</div>';

    fetch(`/api/flight_map_telemetry?filename=${encodeURIComponent(filename)}`)
        .then(res => res.json())
        .then(data => {
            if (data.error) {
                div.innerHTML = `<div class="text-center text-muted p-4 small"><i class="bi bi-geo-alt-slash"></i> ${data.error}</div>`;
                return;
            }
            window.flightDetailsMapState.activeFilename = filename;
            window.flightDetailsMapState.telemetry = data;
            renderFlightDetailsMapPlot();
        })
        .catch(err => {
            console.error("Error loading map telemetry:", err);
            div.innerHTML = '<div class="text-center text-danger p-4 small">Failed to load GPS track data.</div>';
        });
}

function renderFlightDetailsMapPlot() {
    const div = document.getElementById("flightDetailsMapDiv");
    const sliderEl = document.getElementById("flightDetailsMapSlider");
    const infoEl = document.getElementById("flightDetailsMapInfo");
    const data = window.flightDetailsMapState.telemetry;
    if (!div || !data) return;

    const lats = data.lat || [];
    const lons = data.lon || [];
    const times = data.time || [];
    const alts = data.alt || [];
    const iass = data.ias || [];
    const tass = data.tas || [];
    const hdgs = data.heading || [];

    if (lats.length === 0 || lons.length === 0) {
        div.innerHTML = '<div class="text-center text-muted p-4 small">No GPS coordinates recorded for this flight.</div>';
        return;
    }

    if (sliderEl) {
        sliderEl.min = 0;
        sliderEl.max = lats.length - 1;
        sliderEl.value = 0;
        window.flightDetailsMapState.cursorIndex = 0;
    }

    // 1. Full flight path line
    const fullPathTrace = {
        type: 'scattermapbox',
        mode: 'lines',
        lat: lats,
        lon: lons,
        line: { width: 4, color: '#0ea5e9' },
        name: 'Flight Track',
        text: times.map((t, i) =>
            `<b>Flight Position</b><br>` +
            `Time: ${formatMMSS(t)}<br>` +
            `Alt: ${Math.round(alts[i] || 0).toLocaleString()} ft<br>` +
            `IAS: ${Math.round(iass[i] || 0)} kt | TAS: ${Math.round(tass[i] || 0)} kt<br>` +
            `HDG: ${Math.round(hdgs[i] || 0)}°`
        ),
        hoverinfo: 'text'
    };

    // 2. Start & End Markers
    const startEndTrace = {
        type: 'scattermapbox',
        mode: 'markers+text',
        lat: [lats[0], lats[lats.length - 1]],
        lon: [lons[0], lons[lons.length - 1]],
        marker: { size: 12, color: ['#198754', '#dc3545'] },
        text: ['Start', 'End'],
        textposition: 'top right',
        name: 'Start / End',
        hoverinfo: 'text'
    };

    // 3. Position Cursor Marker
    const initIdx = 0;
    const cursorTrace = {
        type: 'scattermapbox',
        mode: 'markers',
        lat: [lats[initIdx]],
        lon: [lons[initIdx]],
        marker: { size: 15, color: '#ff0055', symbol: 'circle', opacity: 0.9 },
        name: 'Position Cursor',
        hoverinfo: 'text',
        text: [`<b>Current Cursor</b><br>Time: ${formatMMSS(times[initIdx])}<br>Alt: ${Math.round(alts[initIdx] || 0).toLocaleString()} ft`]
    };

    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);
    const minLon = Math.min(...lons);
    const maxLon = Math.max(...lons);

    const centerLat = (minLat + maxLat) / 2;
    const centerLon = (minLon + maxLon) / 2;
    const maxDiff = Math.max(Math.abs(maxLat - minLat), Math.abs(maxLon - minLon));

    let fitZoom = 10;
    if (maxDiff > 0.0001) {
        fitZoom = Math.min(13, Math.max(7, Math.log2(360 / maxDiff) - 2.6));
    }

    const layout = {
        mapbox: {
            style: 'open-street-map',
            center: { lat: centerLat, lon: centerLon },
            zoom: fitZoom
        },
        margin: { l: 0, r: 0, t: 0, b: 0 },
        showlegend: false,
        paper_bgcolor: 'transparent',
        plot_bgcolor: 'transparent'
    };

    Plotly.react(div, [fullPathTrace, startEndTrace, cursorTrace], layout, { responsive: true })
        .then(() => {
            div.on('plotly_hover', (eventData) => {
                if (!eventData || !eventData.points || !eventData.points.length) return;
                const pt = eventData.points[0];
                if (pt.curveNumber === 2) return;
                updateFlightDetailsMapCursor(pt.pointIndex);
            });
            updateFlightDetailsMapCursor(0);
        })
        .catch(e => console.debug("Map style loading notice:", e));
}

function onFlightDetailsMapSliderChange(val) {
    updateFlightDetailsMapCursor(parseInt(val, 10));
}

function updateFlightDetailsMapCursor(idx) {
    const data = window.flightDetailsMapState.telemetry;
    const div = document.getElementById("flightDetailsMapDiv");
    const sliderEl = document.getElementById("flightDetailsMapSlider");
    const infoEl = document.getElementById("flightDetailsMapInfo");

    if (!data || !div || idx < 0) return;
    const lats = data.lat || [];
    const lons = data.lon || [];
    const times = data.time || [];
    const alts = data.alt || [];
    const iass = data.ias || [];
    const tass = data.tas || [];
    const hdgs = data.heading || [];

    if (idx >= lats.length) return;

    window.flightDetailsMapState.cursorIndex = idx;
    if (sliderEl && parseInt(sliderEl.value, 10) !== idx) {
        sliderEl.value = idx;
    }

    const lat = lats[idx];
    const lon = lons[idx];
    const t = times[idx];
    const alt = alts[idx];
    const ias = iass[idx];
    const tas = tass[idx];
    const hdg = hdgs[idx];

    if (infoEl) {
        infoEl.innerText = `${formatMMSS(t)} | ${Math.round(alt || 0).toLocaleString()} ft | ${Math.round(tas || 0)} kts TAS | ${Math.round(hdg || 0)}°`;
    }

    if (div.data && div.data.length >= 3) {
        Plotly.restyle(div, {
            lat: [[lat]],
            lon: [[lon]],
            text: [[
                `<b>Position Cursor</b><br>` +
                `Time: ${formatMMSS(t)}<br>` +
                `Alt: ${Math.round(alt || 0).toLocaleString()} ft<br>` +
                `IAS: ${Math.round(ias || 0)} kt | TAS: ${Math.round(tas || 0)} kt<br>` +
                `HDG: ${Math.round(hdg || 0)}°`
            ]]
        }, [2]).catch(e => console.debug("Map cursor restyle notice:", e));
    }
}

function openFlightInAnalyzer(filename) {
    if (window.location.pathname === "/analyzer" || document.getElementById("gamiModal")) {
        const sel = document.getElementById("savedFlights");
        if (sel) {
            sel.value = filename;
            sel.dispatchEvent(new Event("change"));
        }
        const modal = bootstrap.Modal.getInstance(document.getElementById("multiStatsModal"));
        if (modal) modal.hide();
    } else {
        window.location.href = `/analyzer?flight=${encodeURIComponent(filename)}`;
    }
}

window.filterAndRenderTable = filterAndRenderTable;

// --- ALL AIRSPEED CALIBRATIONS COMPARATIVE MODAL & MULTI-ROW SELECTION ---
let airspeedCalsSortKey = 'date';
let airspeedCalsSortAsc = false;
window.selectedAirspeedCalKeys = window.selectedAirspeedCalKeys || new Set();

function getAirspeedCalKey(c) {
    if (c.id !== undefined && c.id !== null) {
        return String(c.id);
    }
    return `${c.filename || ''}_${c.start_time || 0}_${c.end_time || 0}`;
}

function openAirspeedCalibrationsModal() {
    renderAirspeedCalsModalTable();
    const modalEl = document.getElementById("allAirspeedCalsModal");
    if (modalEl) {
        const modal = new bootstrap.Modal(modalEl);
        modal.show();
    }
}

function renderAirspeedCalsModalTable() {
    const tbody = document.getElementById("allAirspeedCalsTbody");
    if (!tbody) return;

    let allCals = [];
    const flights = window.globalFlights || [];
    flights.forEach(f => {
        if (f.saved_calibrations && f.saved_calibrations.length > 0) {
            f.saved_calibrations.forEach(c => {
                allCals.push({
                    ...c,
                    flight_date: f.date,
                    filename: f.filename
                });
            });
        }
    });

    const searchInput = document.getElementById("searchAirspeedCalsInput");
    const query = searchInput ? searchInput.value.trim().toLowerCase() : "";
    if (query) {
        allCals = allCals.filter(c =>
            (c.filename && c.filename.toLowerCase().includes(query)) ||
            (c.flight_date && c.flight_date.toLowerCase().includes(query))
        );
    }

    allCals.sort((a, b) => {
        let valA, valB;
        const resA = a.results || {};
        const resB = b.results || {};

        if (airspeedCalsSortKey === 'date') {
            valA = a.flight_date || a.filename;
            valB = b.flight_date || b.filename;
        } else if (airspeedCalsSortKey === 'ias') {
            valA = resA.average_indicated_airspeed_kts || 0;
            valB = resB.average_indicated_airspeed_kts || 0;
        } else if (airspeedCalsSortKey === 'cas') {
            valA = resA.average_calibrated_airspeed_kts || 0;
            valB = resB.average_calibrated_airspeed_kts || 0;
        } else if (airspeedCalsSortKey === 'uncorr_tas') {
            valA = resA.uncorrected_average_true_airspeed_kts || 0;
            valB = resB.uncorrected_average_true_airspeed_kts || 0;
        } else if (airspeedCalsSortKey === 'corr_tas') {
            valA = resA.corrected_average_true_airspeed_kts || 0;
            valB = resB.corrected_average_true_airspeed_kts || 0;
        } else if (airspeedCalsSortKey === 'error') {
            valA = resA.airspeed_error_kts || 0;
            valB = resB.airspeed_error_kts || 0;
        } else if (airspeedCalsSortKey === 'bias') {
            valA = resA.calibrated_heading_correction_deg || 0;
            valB = resB.calibrated_heading_correction_deg || 0;
        } else if (airspeedCalsSortKey === 'da') {
            valA = resA.density_altitude_ft || 0;
            valB = resB.density_altitude_ft || 0;
        } else {
            valA = a.id;
            valB = b.id;
        }

        if (typeof valA === 'string') {
            return airspeedCalsSortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA);
        }
        return airspeedCalsSortAsc ? valA - valB : valB - valA;
    });

    if (allCals.length === 0) {
        tbody.innerHTML = '<tr><td colspan="13" class="text-center text-muted p-4">No saved airspeed calibrations found.</td></tr>';
        updateAirspeedCalSelectionUI();
        return;
    }

    const selectedKeys = window.selectedAirspeedCalKeys || new Set();

    tbody.innerHTML = allCals.map(c => {
        const res = c.results || {};
        const eng = c.engine_settings || {};
        const errVal = res.airspeed_error_kts;
        const errStr = errVal !== undefined ? (errVal >= 0 ? '+' : '') + errVal + ' kts' : '--';
        const errColor = (errVal !== undefined && errVal >= 0) ? 'text-success fw-bold' : 'text-danger fw-bold';
        const da = res.density_altitude_ft !== undefined ? Number(res.density_altitude_ft).toLocaleString() + ' ft' : '--';

        const mapStr = eng.manifold_pressure_inhg !== null && eng.manifold_pressure_inhg !== undefined ? eng.manifold_pressure_inhg + '"' : '--';
        const rpmStr = eng.rpm !== null && eng.rpm !== undefined ? Math.round(eng.rpm) : '--';
        const ffStr = eng.fuel_flow_gph !== null && eng.fuel_flow_gph !== undefined ? eng.fuel_flow_gph + ' gph' : '--';
        const powerStr = eng.percent_power !== null && eng.percent_power !== undefined ? eng.percent_power + '%' : '--';

        const windStr = (res.wind_direction_deg !== undefined && res.wind_speed_kts !== undefined && res.wind_speed_kts > 0)
            ? `${res.wind_direction_deg}°@${res.wind_speed_kts}kt`
            : 'N/A';

        const calKey = getAirspeedCalKey(c);
        const isSelected = selectedKeys.has(calKey);

        return `
            <tr data-cal-key="${calKey}" class="${isSelected ? 'airspeed-cal-selected-row' : ''}" onclick="onAirspeedCalRowClick(event, '${calKey}')" onmouseenter="highlightAirspeedCalSegment('${c.filename}', ${c.start_time}, ${c.end_time})" style="cursor: pointer;">
                <td class="text-center cal-cell-check" onclick="event.stopPropagation()">
                    <input class="form-check-input airspeed-cal-checkbox" type="checkbox" data-cal-key="${calKey}" ${isSelected ? 'checked' : ''} onchange="toggleAirspeedCalSelection('${calKey}')">
                </td>
                <td class="text-nowrap cal-cell-date"><strong>${c.flight_date}</strong><br><span class="extra-small text-muted">${c.filename}</span></td>
                <td class="text-nowrap cal-cell-seg cal-kpi-cell" data-label="Seg">${formatMMSS(c.start_time)}-${formatMMSS(c.end_time)}</td>
                <td class="text-nowrap cal-cell-ias cal-kpi-cell" data-label="IAS">${res.average_indicated_airspeed_kts || '--'}</td>
                <td class="text-nowrap cal-cell-cas cal-kpi-cell" data-label="CAS">${res.average_calibrated_airspeed_kts || '--'}</td>
                <td class="text-nowrap cal-cell-uncorr cal-kpi-cell" data-label="Uncorr"><span class="text-muted">${res.uncorrected_average_true_airspeed_kts || '--'}</span></td>
                <td class="text-nowrap cal-cell-tas cal-kpi-cell" data-label="Corr TAS"><span class="text-body-emphasis fw-bold">${res.corrected_average_true_airspeed_kts || '--'} kt</span></td>
                <td class="text-nowrap cal-cell-err cal-kpi-cell" data-label="Err"><span class="${errColor}">${errStr}</span></td>
                <td class="text-nowrap cal-cell-hdg cal-kpi-cell" data-label="HDG">${res.calibrated_heading_correction_deg !== undefined ? (res.calibrated_heading_correction_deg >= 0 ? '+' : '') + res.calibrated_heading_correction_deg + '°' : '--'}</td>
                <td class="text-nowrap cal-cell-wind cal-kpi-cell" data-label="Wind">${windStr}</td>
                <td class="text-nowrap cal-cell-da cal-kpi-cell" data-label="DA">${da}</td>
                <td class="cal-cell-eng cal-kpi-cell" data-label="Eng"><span class="extra-small text-muted text-nowrap">${mapStr} | ${rpmStr} | ${ffStr} | ${powerStr}</span></td>
                <td class="text-nowrap cal-cell-actions" onclick="event.stopPropagation()">
                    <div class="btn-group btn-group-sm">
                        <button class="btn btn-outline-info py-0 px-1" onclick="viewCalOnMap('${c.filename}', ${c.start_time}, ${c.end_time})" title="View Maneuver Track on Map">
                            <i class="bi bi-geo-alt-fill"></i> <span class="d-none d-sm-inline">Map</span>
                        </button>
                        <button class="btn btn-outline-primary py-0 px-1" onclick="openFlightInAnalyzer('${c.filename}')" title="Analyze Flight">
                            <i class="bi bi-play-circle"></i>
                        </button>
                        <button class="btn btn-outline-danger py-0 px-1" onclick="deleteAirspeedCalibration(${c.id})" title="Delete Calibration">
                            <i class="bi bi-trash"></i>
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    updateAirspeedCalSelectionUI();
}

function onAirspeedCalRowClick(event, calKey) {
    if (event && (event.target.closest('button') || event.target.closest('a') || event.target.closest('input'))) {
        return;
    }
    toggleAirspeedCalSelection(calKey);
}

function toggleAirspeedCalSelection(calKey) {
    if (!window.selectedAirspeedCalKeys) {
        window.selectedAirspeedCalKeys = new Set();
    }
    if (window.selectedAirspeedCalKeys.has(calKey)) {
        window.selectedAirspeedCalKeys.delete(calKey);
    } else {
        window.selectedAirspeedCalKeys.add(calKey);
    }
    updateAirspeedCalSelectionUI();
    const card = document.getElementById("airspeedPowerPlotCard");
    if (card && !card.classList.contains("d-none")) {
        renderAirspeedPowerPlot();
    }
    const ratioCard = document.getElementById("airspeedPowerRatioPlotCard");
    if (ratioCard && !ratioCard.classList.contains("d-none")) {
        renderAirspeedPowerRatioPlot();
    }
}

function toggleSelectAllAirspeedCals(checked) {
    if (!window.selectedAirspeedCalKeys) {
        window.selectedAirspeedCalKeys = new Set();
    }
    const visibleCheckboxes = document.querySelectorAll("#allAirspeedCalsTbody .airspeed-cal-checkbox");
    visibleCheckboxes.forEach(cb => {
        const key = cb.getAttribute("data-cal-key");
        if (!key) return;
        if (checked) {
            window.selectedAirspeedCalKeys.add(key);
        } else {
            window.selectedAirspeedCalKeys.delete(key);
        }
    });
    updateAirspeedCalSelectionUI();
    const card = document.getElementById("airspeedPowerPlotCard");
    if (card && !card.classList.contains("d-none")) {
        renderAirspeedPowerPlot();
    }
    const ratioCard = document.getElementById("airspeedPowerRatioPlotCard");
    if (ratioCard && !ratioCard.classList.contains("d-none")) {
        renderAirspeedPowerRatioPlot();
    }
}

function clearAirspeedCalSelection() {
    if (window.selectedAirspeedCalKeys) {
        window.selectedAirspeedCalKeys.clear();
    }
    updateAirspeedCalSelectionUI();
    const card = document.getElementById("airspeedPowerPlotCard");
    if (card && !card.classList.contains("d-none")) {
        renderAirspeedPowerPlot();
    }
    const ratioCard = document.getElementById("airspeedPowerRatioPlotCard");
    if (ratioCard && !ratioCard.classList.contains("d-none")) {
        renderAirspeedPowerRatioPlot();
    }
}

function updateAirspeedCalSelectionUI() {
    const selectedKeys = window.selectedAirspeedCalKeys || new Set();
    const rows = document.querySelectorAll("#allAirspeedCalsTbody tr[data-cal-key]");
    let visibleSelected = 0;
    let visibleTotal = rows.length;

    rows.forEach(row => {
        const key = row.getAttribute("data-cal-key");
        const cb = row.querySelector(".airspeed-cal-checkbox");
        const isSel = selectedKeys.has(key);
        if (isSel) {
            row.classList.add("airspeed-cal-selected-row");
            if (cb) cb.checked = true;
            visibleSelected++;
        } else {
            row.classList.remove("airspeed-cal-selected-row");
            if (cb) cb.checked = false;
        }
    });

    const selectAllCb = document.getElementById("selectAllAirspeedCals");
    if (selectAllCb) {
        if (visibleTotal > 0 && visibleSelected === visibleTotal) {
            selectAllCb.checked = true;
            selectAllCb.indeterminate = false;
        } else if (visibleSelected > 0) {
            selectAllCb.checked = false;
            selectAllCb.indeterminate = true;
        } else {
            selectAllCb.checked = false;
            selectAllCb.indeterminate = false;
        }
    }

    const bar = document.getElementById("airspeedCalSelectionBar");
    const countBadge = document.getElementById("airspeedCalSelectedCount");
    if (bar && countBadge) {
        const totalCount = selectedKeys.size;
        if (totalCount > 0) {
            bar.classList.remove("d-none");
            bar.classList.add("d-flex");
            countBadge.textContent = `${totalCount} selected`;
        } else {
            bar.classList.remove("d-flex");
            bar.classList.add("d-none");
            countBadge.textContent = `0 selected`;
        }
    }
}

function sortAirspeedCalsTable(key) {
    if (airspeedCalsSortKey === key) {
        airspeedCalsSortAsc = !airspeedCalsSortAsc;
    } else {
        airspeedCalsSortKey = key;
        airspeedCalsSortAsc = false;
    }
    renderAirspeedCalsModalTable();
}

window.openAirspeedCalibrationsModal = openAirspeedCalibrationsModal;
window.renderAirspeedCalsModalTable = renderAirspeedCalsModalTable;
window.sortAirspeedCalsTable = sortAirspeedCalsTable;
window.getAirspeedCalKey = getAirspeedCalKey;
window.onAirspeedCalRowClick = onAirspeedCalRowClick;
window.toggleAirspeedCalSelection = toggleAirspeedCalSelection;
window.toggleSelectAllAirspeedCals = toggleSelectAllAirspeedCals;
window.clearAirspeedCalSelection = clearAirspeedCalSelection;
window.updateAirspeedCalSelectionUI = updateAirspeedCalSelectionUI;

// --- TAS VS % POWER (DENSITY ALTITUDE NORMALIZED) PLOT ---
function toggleAirspeedPowerPlot() {
    const card = document.getElementById("airspeedPowerPlotCard");
    if (!card) return;
    const isHidden = card.classList.contains("d-none");
    if (isHidden) {
        card.classList.remove("d-none");
        renderAirspeedPowerPlot();
    } else {
        card.classList.add("d-none");
    }
}

function renderAirspeedPowerPlot() {
    const div = document.getElementById("airspeedPowerPlotDiv");
    const statsDiv = document.getElementById("airspeedPowerPlotStats");
    if (!div) return;

    const flights = window.globalFlights || [];
    let dataPoints = [];

    flights.forEach(f => {
        if (f.saved_calibrations && f.saved_calibrations.length > 0) {
            f.saved_calibrations.forEach(c => {
                const res = c.results || {};
                const eng = c.engine_settings || {};

                const power = eng.percent_power;
                const corrTas = res.corrected_average_true_airspeed_kts;
                const da = res.density_altitude_ft !== undefined ? res.density_altitude_ft : 0;
                const ias = res.average_indicated_airspeed_kts;
                const cas = res.average_calibrated_airspeed_kts;

                if (power !== undefined && power !== null && power > 0 && corrTas !== undefined && corrTas !== null && corrTas > 0) {
                    const sigma = Math.pow(Math.max(0.1, 1 - 6.87559e-6 * da), 4.25588);
                    const normTas = corrTas * Math.sqrt(sigma);

                    const calKey = getAirspeedCalKey(c);

                    dataPoints.push({
                        calKey: calKey,
                        power: Number(power),
                        corrTas: Number(corrTas),
                        normTas: Number(normTas.toFixed(1)),
                        da: Number(da),
                        ias: ias,
                        cas: cas,
                        flight_date: f.date,
                        filename: f.filename,
                        id: c.id,
                        segment: `${formatMMSS(c.start_time)}-${formatMMSS(c.end_time)}`
                    });
                }
            });
        }
    });

    if (dataPoints.length === 0) {
        div.innerHTML = '<div class="text-center text-muted p-5">No saved calibrations with recorded % Power and TAS to plot.</div>';
        if (statsDiv) statsDiv.innerHTML = '';
        return;
    }

    const useNormalized = document.getElementById("normTasToggle")?.checked || false;

    dataPoints.sort((a, b) => a.power - b.power);

    const xVals = dataPoints.map(p => p.power);
    const yVals = dataPoints.map(p => useNormalized ? p.normTas : p.corrTas);
    const daVals = dataPoints.map(p => p.da);

    const minDA = Math.min(...daVals);
    const maxDA = Math.max(...daVals);

    // Fleet linear fit across all points
    let n = xVals.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0, sumYY = 0;
    for (let i = 0; i < n; i++) {
        sumX += xVals[i];
        sumY += yVals[i];
        sumXY += xVals[i] * yVals[i];
        sumXX += xVals[i] * xVals[i];
        sumYY += yVals[i] * yVals[i];
    }
    let slope = n > 1 && (n * sumXX - sumX * sumX) !== 0 ? (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX) : 0;
    let intercept = n > 1 ? (sumY - slope * sumX) / n : 0;

    let r2 = 0;
    let num = (n * sumXY - sumX * sumY);
    let den = Math.sqrt((n * sumXX - sumX * sumX) * (n * sumYY - sumY * sumY));
    if (den !== 0) r2 = Math.pow(num / den, 2);

    const minX = Math.min(...xVals) - 5;
    const maxX = Math.max(...xVals) + 5;
    const fitX = [minX, maxX];
    const fitY = [minX * slope + intercept, maxX * slope + intercept];

    const isDarkMode = document.body.classList.contains("dark-mode") || document.documentElement.getAttribute("data-bs-theme") === "dark";

    function makeHoverText(p, isSelected = false) {
        return `<b>${p.flight_date}</b> (${p.segment})${isSelected ? ' <b style="color:#ff1744;">★ SELECTED</b>' : ''}<br>` +
            `<b>% Power:</b> ${p.power}%<br>` +
            `<b>Corrected TAS:</b> ${p.corrTas} kts<br>` +
            `<b>Normalized TAS (Sea Level):</b> ${p.normTas} kts<br>` +
            `<b>Density Altitude:</b> ${p.da.toLocaleString()} ft<br>` +
            `<b>CAS / IAS:</b> ${p.cas || '--'} / ${p.ias || '--'} kts<br>` +
            `<span style="font-size:0.8em; color:#888;">(Click point to toggle selection)</span>`;
    }

    const selectedKeys = window.selectedAirspeedCalKeys || new Set();
    const hasSelection = selectedKeys.size > 0;
    const selectedPoints = hasSelection ? dataPoints.filter(p => selectedKeys.has(p.calKey)) : [];
    const unselectedPoints = hasSelection ? dataPoints.filter(p => !selectedKeys.has(p.calKey)) : dataPoints;
    const isHighlightActive = selectedPoints.length > 0;

    let traces = [];

    if (isHighlightActive) {
        // Trace for unselected/background points (dimmed)
        if (unselectedPoints.length > 0) {
            traces.push({
                x: unselectedPoints.map(p => p.power),
                y: unselectedPoints.map(p => useNormalized ? p.normTas : p.corrTas),
                mode: 'markers',
                type: 'scatter',
                name: `Other Calibrations (${unselectedPoints.length})`,
                text: unselectedPoints.map(p => makeHoverText(p, false)),
                hoverinfo: 'text',
                customdata: unselectedPoints.map(p => p.calKey),
                marker: {
                    size: 10,
                    color: unselectedPoints.map(p => p.da),
                    cmin: minDA,
                    cmax: maxDA,
                    colorscale: 'Viridis',
                    opacity: 0.35,
                    colorbar: {
                        title: 'Density Alt (ft)',
                        titleside: 'right',
                        len: 0.8
                    },
                    showscale: true,
                    line: { color: isDarkMode ? '#555555' : '#cccccc', width: 1 }
                }
            });
        }

        // Trace for highlighted selected points (prominent, bold crimson ring, full opacity)
        traces.push({
            x: selectedPoints.map(p => p.power),
            y: selectedPoints.map(p => useNormalized ? p.normTas : p.corrTas),
            mode: 'markers',
            type: 'scatter',
            name: `Selected (${selectedPoints.length})`,
            text: selectedPoints.map(p => makeHoverText(p, true)),
            hoverinfo: 'text',
            customdata: selectedPoints.map(p => p.calKey),
            marker: {
                size: 16,
                color: selectedPoints.map(p => p.da),
                cmin: minDA,
                cmax: maxDA,
                colorscale: 'Viridis',
                opacity: 1.0,
                showscale: unselectedPoints.length === 0,
                colorbar: unselectedPoints.length === 0 ? {
                    title: 'Density Alt (ft)',
                    titleside: 'right',
                    len: 0.8
                } : undefined,
                line: { color: '#ff1744', width: 3.5 }
            }
        });

        // Fleet trendline (subtler dashed line when selection is active)
        traces.push({
            x: fitX,
            y: fitY,
            mode: 'lines',
            type: 'scatter',
            name: `Fleet Trendline (R² = ${r2.toFixed(3)})`,
            line: { color: isDarkMode ? '#6c757d' : '#adb5bd', width: 1.5, dash: 'dash' }
        });

        // If >= 2 points selected, calculate and plot selected points trendline
        let selSlope = 0, selIntercept = 0, selR2 = null;
        if (selectedPoints.length >= 2) {
            const selX = selectedPoints.map(p => p.power);
            const selY = selectedPoints.map(p => useNormalized ? p.normTas : p.corrTas);
            const selN = selX.length;
            let sX = 0, sY = 0, sXY = 0, sXX = 0, sYY = 0;
            for (let i = 0; i < selN; i++) {
                sX += selX[i];
                sY += selY[i];
                sXY += selX[i] * selY[i];
                sXX += selX[i] * selX[i];
                sYY += selY[i] * selY[i];
            }
            selSlope = selN > 1 && (selN * sXX - sX * sX) !== 0 ? (selN * sXY - sX * sY) / (selN * sXX - sX * sX) : 0;
            selIntercept = selN > 1 ? (sY - selSlope * sX) / selN : 0;
            const sNum = (selN * sXY - sX * sY);
            const sDen = Math.sqrt((selN * sXX - sX * sX) * (selN * sYY - sY * sY));
            if (sDen !== 0) selR2 = Math.pow(sNum / sDen, 2);

            const selMinX = Math.min(...selX) - 3;
            const selMaxX = Math.max(...selX) + 3;
            traces.push({
                x: [selMinX, selMaxX],
                y: [selMinX * selSlope + selIntercept, selMaxX * selSlope + selIntercept],
                mode: 'lines',
                type: 'scatter',
                name: `Selected Fit ${selR2 !== null ? `(R² = ${selR2.toFixed(3)})` : ''}`,
                line: { color: '#0d6efd', width: 2.5 }
            });
        }

        if (statsDiv) {
            const avgSelPower = (selectedPoints.reduce((sum, p) => sum + p.power, 0) / selectedPoints.length).toFixed(1);
            const avgSelTAS = (selectedPoints.reduce((sum, p) => sum + (useNormalized ? p.normTas : p.corrTas), 0) / selectedPoints.length).toFixed(1);
            const avgSelDA = Math.round(selectedPoints.reduce((sum, p) => sum + p.da, 0) / selectedPoints.length);

            let selFitStr = '';
            if (selectedPoints.length >= 2 && selR2 !== null) {
                selFitStr = ` | <strong>Selected Fit:</strong> TAS = <strong>${selSlope.toFixed(2)}</strong> × (% Power) ${selIntercept >= 0 ? '+' : '-'} <strong>${Math.abs(selIntercept).toFixed(1)}</strong> kts (R²: <strong>${selR2.toFixed(3)}</strong>)`;
            }

            statsDiv.innerHTML = `
                <div class="d-flex align-items-center justify-content-center flex-wrap gap-2">
                    <span class="badge bg-primary px-2 py-1"><i class="bi bi-check2-circle"></i> ${selectedPoints.length} Selected</span>
                    <span><strong>Avg Power:</strong> ${avgSelPower}%</span> |
                    <span><strong>Avg TAS:</strong> ${avgSelTAS} kts</span> |
                    <span><strong>Avg DA:</strong> ${avgSelDA.toLocaleString()} ft</span>
                    ${selFitStr}
                    <span class="text-muted ms-1">(Fleet: TAS = ${slope.toFixed(2)} × Power ${intercept >= 0 ? '+' : '-'} ${Math.abs(intercept).toFixed(1)}, R²: ${r2.toFixed(3)}, ${n} total pts)</span>
                </div>
            `;
        }
    } else {
        // Standard plot when no calibrations are selected
        const hoverTexts = dataPoints.map(p => makeHoverText(p, false));

        const scatterTrace = {
            x: xVals,
            y: yVals,
            mode: 'markers',
            type: 'scatter',
            name: 'Calibration Points',
            text: hoverTexts,
            hoverinfo: 'text',
            customdata: dataPoints.map(p => p.calKey),
            marker: {
                size: 12,
                color: daVals,
                colorscale: 'Viridis',
                colorbar: {
                    title: 'Density Alt (ft)',
                    titleside: 'right',
                    len: 0.8
                },
                showscale: true,
                line: { color: '#ffffff', width: 1.5 }
            }
        };

        const fitTrace = {
            x: fitX,
            y: fitY,
            mode: 'lines',
            type: 'scatter',
            name: `Trendline (R² = ${r2.toFixed(3)})`,
            line: { color: '#dc3545', width: 2, dash: 'dash' }
        };

        traces = [scatterTrace, fitTrace];

        if (statsDiv) {
            const avgDA = Math.round(daVals.reduce((a, b) => a + b, 0) / n);
            statsDiv.innerHTML = `
                <strong>Performance Linear Fit:</strong>
                TAS = <strong>${slope.toFixed(2)}</strong> × (% Power) ${intercept >= 0 ? '+' : '-'} <strong>${Math.abs(intercept).toFixed(1)}</strong> kts
                | Correlation (R²): <strong>${r2.toFixed(3)}</strong>
                | Avg Density Alt: <strong>${avgDA.toLocaleString()} ft</strong>
                | Total Data Points: <strong>${n}</strong>
            `;
        }
    }

    const layout = {
        title: {
            text: useNormalized
                ? 'Sea-Level Normalized TAS vs. Engine % Power (Density Altitude Normalized)'
                : 'Corrected TAS vs. Engine % Power (Color-Coded by Density Altitude)',
            font: { size: 13, color: isDarkMode ? '#f8f9fa' : '#212529' },
            x: 0.5,
            xanchor: 'center',
            y: 0.97,
            yanchor: 'top'
        },
        xaxis: {
            title: 'Engine % Power (%)',
            gridcolor: isDarkMode ? '#343a40' : '#e9ecef',
            zerolinecolor: isDarkMode ? '#495057' : '#ced4da',
            color: isDarkMode ? '#f8f9fa' : '#212529'
        },
        yaxis: {
            title: useNormalized ? 'Normalized TAS @ Sea Level (kts)' : 'Corrected TAS (kts)',
            gridcolor: isDarkMode ? '#343a40' : '#e9ecef',
            zerolinecolor: isDarkMode ? '#495057' : '#ced4da',
            color: isDarkMode ? '#f8f9fa' : '#212529'
        },
        paper_bgcolor: 'transparent',
        plot_bgcolor: 'transparent',
        margin: { l: 60, r: 60, t: 80, b: 50 },
        showlegend: true,
        legend: {
            orientation: 'h',
            x: 0.5,
            xanchor: 'center',
            y: 1.04,
            yanchor: 'bottom',
            font: { size: 11, color: isDarkMode ? '#f8f9fa' : '#212529' }
        }
    };

    Plotly.react(div, traces, layout, { responsive: true });

    div.removeAllListeners && div.removeAllListeners('plotly_click');
    div.on('plotly_click', (eventData) => {
        if (eventData && eventData.points && eventData.points.length > 0) {
            const pt = eventData.points[0];
            const calKey = pt.customdata;
            if (calKey) {
                toggleAirspeedCalSelection(calKey);
            }
        }
    });
}

window.toggleAirspeedPowerPlot = toggleAirspeedPowerPlot;
window.renderAirspeedPowerPlot = renderAirspeedPowerPlot;

// --- TRUE AIRSPEED VS POWER RATIOS BY DATE PLOT ---
function toggleAirspeedPowerRatioPlot() {
    const card = document.getElementById("airspeedPowerRatioPlotCard");
    if (!card) return;
    const isHidden = card.classList.contains("d-none");
    if (isHidden) {
        card.classList.remove("d-none");
        renderAirspeedPowerRatioPlot();
    } else {
        card.classList.add("d-none");
    }
}

function renderAirspeedPowerRatioPlot() {
    const div = document.getElementById("airspeedPowerRatioPlotDiv");
    const statsDiv = document.getElementById("airspeedPowerRatioPlotStats");
    if (!div) return;

    const flights = window.globalFlights || [];
    let dataPoints = [];

    flights.forEach(f => {
        if (f.saved_calibrations && f.saved_calibrations.length > 0) {
            f.saved_calibrations.forEach(c => {
                const res = c.results || {};
                const eng = c.engine_settings || {};

                const power = eng.percent_power;
                const corrTas = res.corrected_average_true_airspeed_kts;
                const da = res.density_altitude_ft !== undefined ? res.density_altitude_ft : 0;
                const ias = res.average_indicated_airspeed_kts;
                const cas = res.average_calibrated_airspeed_kts;

                if (power !== undefined && power !== null && power > 0 && corrTas !== undefined && corrTas !== null && corrTas > 0) {
                    const sigma = Math.pow(Math.max(0.1, 1 - 6.87559e-6 * da), 4.25588);
                    const normTas = corrTas * Math.sqrt(sigma);

                    const hp = 180 * (power / 100);
                    const corrRatio = corrTas / power; // kts / % power
                    const normRatio = normTas / power; // Normalized kts / % power
                    const cubeCorrRatio = corrTas / Math.cbrt(hp); // kts / HP^(1/3)
                    const cubeNormRatio = normTas / Math.cbrt(hp); // Normalized kts / HP^(1/3)

                    const calKey = getAirspeedCalKey(c);
                    const rawDate = f.date || (f.filename ? f.filename.slice(0, 10) : 'Unknown');
                    const parsedTimestamp = Date.parse(rawDate) || 0;

                    dataPoints.push({
                        calKey: calKey,
                        power: Number(power),
                        hp: Number(hp.toFixed(1)),
                        powerBand: Math.round(Number(power) / 5) * 5,
                        corrTas: Number(corrTas),
                        normTas: Number(normTas.toFixed(1)),
                        corrRatio: Number(corrRatio.toFixed(3)),
                        normRatio: Number(normRatio.toFixed(3)),
                        cubeCorrRatio: Number(cubeCorrRatio.toFixed(2)),
                        cubeNormRatio: Number(cubeNormRatio.toFixed(2)),
                        da: Number(da),
                        ias: ias,
                        cas: cas,
                        flight_date: rawDate,
                        parsedTimestamp: parsedTimestamp,
                        filename: f.filename,
                        id: c.id,
                        start_time: c.start_time || 0,
                        end_time: c.end_time || 0,
                        segment: `${formatMMSS(c.start_time)}-${formatMMSS(c.end_time)}`,
                        map: eng.manifold_pressure_inhg,
                        rpm: eng.rpm,
                        ff: eng.fuel_flow_gph
                    });
                }
            });
        }
    });

    if (dataPoints.length === 0) {
        div.innerHTML = '<div class="text-center text-muted p-5">No saved calibrations with recorded % Power and TAS to plot.</div>';
        if (statsDiv) statsDiv.innerHTML = '';
        return;
    }

    const useNormalized = document.getElementById("ratioNormTasToggle")?.checked ?? true;
    const metric = document.getElementById("ratioMetricSelect")?.value || "ratio";

    // Sort chronologically by date and start time
    dataPoints.sort((a, b) => (a.parsedTimestamp - b.parsedTimestamp) || (a.start_time - b.start_time));

    // Dynamic population of Power Band selector with counts and average TAS
    const bandSelectEl = document.getElementById("ratioPowerBandSelect");
    const uniqueBands = Array.from(new Set(dataPoints.map(p => p.powerBand))).sort((a, b) => a - b);
    let selectedBand = bandSelectEl ? bandSelectEl.value : "all";

    if (bandSelectEl) {
        // Build option list preserving selection
        const prevVal = bandSelectEl.value || "all";
        let optHtml = `<option value="all">All Power (Combined) (${dataPoints.length} pts)</option>`;
        optHtml += `<option value="grouped_bands">Group by 5% Bands (Multi-Trace)</option>`;
        uniqueBands.forEach(b => {
            const bPts = dataPoints.filter(p => p.powerBand === b);
            const avgBandTas = (bPts.reduce((sum, p) => sum + (useNormalized ? p.normTas : p.corrTas), 0) / bPts.length).toFixed(1);
            optHtml += `<option value="${b}">${b}% Power Band (${bPts.length} pts, avg ${avgBandTas} kt)</option>`;
        });
        bandSelectEl.innerHTML = optHtml;

        if (prevVal === "all" || prevVal === "grouped_bands" || uniqueBands.includes(Number(prevVal))) {
            bandSelectEl.value = prevVal;
            selectedBand = prevVal;
        } else {
            bandSelectEl.value = "all";
            selectedBand = "all";
        }
    }

    function getYValue(p) {
        if (metric === "ratio") return useNormalized ? p.normRatio : p.corrRatio;
        if (metric === "cube_ratio") return useNormalized ? p.cubeNormRatio : p.cubeCorrRatio;
        if (metric === "tas") return useNormalized ? p.normTas : p.corrTas;
        if (metric === "power") return p.power;
        return useNormalized ? p.normRatio : p.corrRatio;
    }

    let yAxisTitle = 'TAS / % Power (kts / %)';
    let metricLabel = 'TAS / % Power Ratio';
    let metricUnit = 'kts / %';
    if (metric === "ratio") {
        yAxisTitle = useNormalized ? 'Normalized TAS / % Power (kts / % @ Sea Level)' : 'Corrected TAS / % Power (kts / %)';
        metricLabel = useNormalized ? 'Norm TAS / % Power' : 'Corr TAS / % Power';
        metricUnit = 'kts / %';
    } else if (metric === "cube_ratio") {
        yAxisTitle = useNormalized ? 'Normalized TAS / ∛(HP) [kts / HP⅓ @ Sea Level]' : 'Corrected TAS / ∛(HP) [kts / HP⅓]';
        metricLabel = useNormalized ? 'Norm TAS / ∛HP' : 'Corr TAS / ∛HP';
        metricUnit = 'kts/HP⅓';
    } else if (metric === "tas") {
        yAxisTitle = useNormalized ? 'Normalized TAS @ Sea Level (kts)' : 'Corrected TAS (kts)';
        metricLabel = useNormalized ? 'Norm TAS' : 'Corrected TAS';
        metricUnit = 'kts';
    } else if (metric === "power") {
        yAxisTitle = 'Engine % Power (%)';
        metricLabel = '% Power';
        metricUnit = '%';
    }

    const isDarkMode = document.body.classList.contains("dark-mode") || document.documentElement.getAttribute("data-bs-theme") === "dark";

    function makeHoverText(p, isSelected = false) {
        const ratioStr = useNormalized ? `${p.normRatio.toFixed(3)} kts/% (Norm)` : `${p.corrRatio.toFixed(3)} kts/%`;
        const cubeRatioStr = useNormalized ? `${p.cubeNormRatio.toFixed(2)} kts/HP⅓ (Norm)` : `${p.cubeCorrRatio.toFixed(2)} kts/HP⅓`;
        return `<b>${p.flight_date}</b> (${p.segment})${isSelected ? ' <b style="color:#ff1744;">★ SELECTED</b>' : ''}<br>` +
            `<b>Flight:</b> ${p.filename}<br>` +
            `<b>5% Power Band:</b> <strong>${p.powerBand}%</strong> (${p.power}% / ${p.hp} HP)<br>` +
            `<b>Aero Power Index:</b> <b style="color:#0d6efd;">${cubeRatioStr}</b><br>` +
            `<b>TAS / % Power:</b> ${ratioStr}<br>` +
            `<b>Corrected TAS:</b> ${p.corrTas} kt<br>` +
            `<b>Normalized TAS (Sea Level):</b> ${p.normTas} kt<br>` +
            `<b>Density Altitude:</b> ${p.da.toLocaleString()} ft<br>` +
            (p.map ? `<b>Engine:</b> ${p.map}" MAP, ${p.rpm ? Math.round(p.rpm) : '--'} RPM, ${p.ff || '--'} GPH<br>` : '') +
            `<span style="font-size:0.8em; color:#888;">(Click point to toggle selection)</span>`;
    }

    const selectedKeys = window.selectedAirspeedCalKeys || new Set();
    const hasSelection = selectedKeys.size > 0;

    // Distinct color palette for 5% power bands
    const bandColors = {
        50: '#00f0ff',
        55: '#20c997',
        60: '#198754',
        65: '#ffc107',
        70: '#fd7e14',
        75: '#dc3545',
        80: '#d63384',
        85: '#9d4edd',
        90: '#6610f2'
    };
    const paletteList = ['#00f0ff', '#20c997', '#198754', '#ffc107', '#fd7e14', '#dc3545', '#d63384', '#9d4edd', '#6610f2'];

    let traces = [];
    let plotTitleText = `True Airspeed vs. % Power Performance Over Time (${metricLabel})`;

    if (selectedBand === "grouped_bands") {
        // --- MODE 1: MULTI-TRACE 5% BANDS ---
        plotTitleText = `True Airspeed vs. Date Grouped by 5% Power Bands (${metricLabel})`;

        uniqueBands.forEach((b, idx) => {
            const bPts = dataPoints.filter(p => p.powerBand === b);
            if (bPts.length === 0) return;

            const color = bandColors[b] || paletteList[idx % paletteList.length];
            const avgBandTas = (bPts.reduce((sum, p) => sum + (useNormalized ? p.normTas : p.corrTas), 0) / bPts.length).toFixed(1);

            // Scatter trace for this band
            traces.push({
                x: bPts.map(p => p.flight_date),
                y: bPts.map(p => getYValue(p)),
                mode: 'markers',
                type: 'scatter',
                name: `${b}% Band (${bPts.length} pts, avg ${avgBandTas} kt)`,
                text: bPts.map(p => makeHoverText(p, selectedKeys.has(p.calKey))),
                hoverinfo: 'text',
                customdata: bPts.map(p => p.calKey),
                marker: {
                    size: hasSelection ? bPts.map(p => selectedKeys.has(p.calKey) ? 16 : 9) : 12,
                    color: color,
                    opacity: hasSelection ? bPts.map(p => selectedKeys.has(p.calKey) ? 1.0 : 0.35) : 0.9,
                    line: {
                        color: hasSelection ? bPts.map(p => selectedKeys.has(p.calKey) ? '#ff1744' : '#ffffff') : '#ffffff',
                        width: hasSelection ? bPts.map(p => selectedKeys.has(p.calKey) ? 3 : 1) : 1.5
                    }
                }
            });

            // Trendline for this band if >= 2 points with distinct timestamps
            const bMinT = bPts[0].parsedTimestamp;
            const bMaxT = bPts[bPts.length - 1].parsedTimestamp;
            if (bPts.length >= 2 && bMaxT > bMinT) {
                const bTVals = bPts.map(p => (p.parsedTimestamp - bMinT) / (1000 * 86400));
                const bYVals = bPts.map(p => getYValue(p));
                const bN = bPts.length;
                let sT = 0, sY = 0, sTY = 0, sTT = 0, sYY = 0;
                for (let i = 0; i < bN; i++) {
                    sT += bTVals[i];
                    sY += bYVals[i];
                    sTY += bTVals[i] * bYVals[i];
                    sTT += bTVals[i] * bTVals[i];
                    sYY += bYVals[i] * bYVals[i];
                }
                const bSlope = bN > 1 && (bN * sTT - sT * sT) !== 0 ? (bN * sTY - sT * sY) / (bN * sTT - sT * sT) : 0;
                const bIntercept = (sY - bSlope * sT) / bN;
                const bSpanDays = (bMaxT - bMinT) / (1000 * 86400);
                const bFitYStart = bIntercept;
                const bFitYEnd = bSlope * bSpanDays + bIntercept;
                const bDelta = bFitYEnd - bFitYStart;

                traces.push({
                    x: [bPts[0].flight_date, bPts[bPts.length - 1].flight_date],
                    y: [bFitYStart, bFitYEnd],
                    mode: 'lines',
                    type: 'scatter',
                    name: `${b}% Trend (${bDelta >= 0 ? '+' : ''}${bDelta.toFixed(2)} ${metricUnit})`,
                    line: { color: color, width: 2, dash: 'dot' }
                });
            }
        });

        if (statsDiv) {
            const summaryBadges = uniqueBands.map((b, idx) => {
                const bPts = dataPoints.filter(p => p.powerBand === b);
                const avgTas = (bPts.reduce((sum, p) => sum + (useNormalized ? p.normTas : p.corrTas), 0) / bPts.length).toFixed(1);
                const avgMetric = (bPts.reduce((sum, p) => sum + getYValue(p), 0) / bPts.length).toFixed(2);
                const color = bandColors[b] || paletteList[idx % paletteList.length];
                return `<span class="badge px-2 py-1" style="background-color:${color}; color:#000; font-weight:bold;">${b}% Band: ${avgTas} kt (${avgMetric} ${metricUnit}, N=${bPts.length})</span>`;
            }).join(' ');

            statsDiv.innerHTML = `
                <div class="d-flex align-items-center justify-content-center flex-wrap gap-2">
                    <span class="fw-bold">5% Power Band Summary:</span>
                    ${summaryBadges}
                </div>
            `;
        }

    } else if (selectedBand !== "all") {
        // --- MODE 2: SINGLE SPECIFIC 5% BAND ---
        const bandVal = Number(selectedBand);
        const bandPoints = dataPoints.filter(p => p.powerBand === bandVal);
        plotTitleText = `True Airspeed vs. Date — ${bandVal}% Power Band (${metricLabel})`;

        if (bandPoints.length === 0) {
            div.innerHTML = `<div class="text-center text-muted p-5">No calibrations found in the ${bandVal}% power band.</div>`;
            if (statsDiv) statsDiv.innerHTML = '';
            return;
        }

        const bColor = bandColors[bandVal] || '#0d6efd';
        const n = bandPoints.length;
        const minTimestamp = Math.min(...bandPoints.map(p => p.parsedTimestamp));
        const maxTimestamp = Math.max(...bandPoints.map(p => p.parsedTimestamp));
        const timeSpanDays = Math.max(1, (maxTimestamp - minTimestamp) / (1000 * 86400));

        const tVals = bandPoints.map(p => (p.parsedTimestamp - minTimestamp) / (1000 * 86400));
        const yVals = bandPoints.map(p => getYValue(p));

        let sumT = 0, sumY = 0, sumTY = 0, sumTT = 0, sumYY = 0;
        for (let i = 0; i < n; i++) {
            sumT += tVals[i];
            sumY += yVals[i];
            sumTY += tVals[i] * yVals[i];
            sumTT += tVals[i] * tVals[i];
            sumYY += yVals[i] * yVals[i];
        }
        const slope = n > 1 && (n * sumTT - sumT * sumT) !== 0 ? (n * sumTY - sumT * sumY) / (n * sumTT - sumT * sumT) : 0;
        const intercept = n > 1 ? (sumY - slope * sumT) / n : (yVals[0] || 0);

        let r2 = 0;
        const num = (n * sumTY - sumT * sumY);
        const den = Math.sqrt((n * sumTT - sumT * sumT) * (n * sumYY - sumY * sumY));
        if (den !== 0) r2 = Math.pow(num / den, 2);

        const minDateStr = bandPoints[0].flight_date;
        const maxDateStr = bandPoints[bandPoints.length - 1].flight_date;
        const fitDates = [minDateStr, maxDateStr];
        const fitY = [intercept, slope * timeSpanDays + intercept];
        const deltaOverall = (fitY[1] - fitY[0]);
        const deltaPercent = fitY[0] !== 0 ? ((deltaOverall / fitY[0]) * 100) : 0;

        const selInBand = bandPoints.filter(p => selectedKeys.has(p.calKey));
        const unselInBand = bandPoints.filter(p => !selectedKeys.has(p.calKey));

        if (hasSelection && selInBand.length > 0) {
            if (unselInBand.length > 0) {
                traces.push({
                    x: unselInBand.map(p => p.flight_date),
                    y: unselInBand.map(p => getYValue(p)),
                    mode: 'markers',
                    type: 'scatter',
                    name: `Other ${bandVal}% Calibrations (${unselInBand.length})`,
                    text: unselInBand.map(p => makeHoverText(p, false)),
                    hoverinfo: 'text',
                    customdata: unselInBand.map(p => p.calKey),
                    marker: {
                        size: 11,
                        color: bColor,
                        opacity: 0.35,
                        line: { color: isDarkMode ? '#555555' : '#cccccc', width: 1 }
                    }
                });
            }

            traces.push({
                x: selInBand.map(p => p.flight_date),
                y: selInBand.map(p => getYValue(p)),
                mode: 'markers',
                type: 'scatter',
                name: `Selected in Band (${selInBand.length})`,
                text: selInBand.map(p => makeHoverText(p, true)),
                hoverinfo: 'text',
                customdata: selInBand.map(p => p.calKey),
                marker: {
                    size: 16,
                    color: bColor,
                    opacity: 1.0,
                    line: { color: '#ff1744', width: 3.5 }
                }
            });
        } else {
            traces.push({
                x: bandPoints.map(p => p.flight_date),
                y: yVals,
                mode: 'markers',
                type: 'scatter',
                name: `${bandVal}% Power Calibrations (${n})`,
                text: bandPoints.map(p => makeHoverText(p, false)),
                hoverinfo: 'text',
                customdata: bandPoints.map(p => p.calKey),
                marker: {
                    size: 13,
                    color: bColor,
                    line: { color: '#ffffff', width: 1.5 }
                }
            });
        }

        if (n >= 2 && maxTimestamp > minTimestamp) {
            traces.push({
                x: fitDates,
                y: fitY,
                mode: 'lines',
                type: 'scatter',
                name: `${bandVal}% Trend (${deltaOverall >= 0 ? '+' : ''}${deltaOverall.toFixed(3)} ${metricUnit} / ${timeSpanDays.toFixed(0)}d, R²=${r2.toFixed(3)})`,
                line: { color: bColor, width: 2.5, dash: 'solid' }
            });
        }

        if (statsDiv) {
            const avgY = (yVals.reduce((a, b) => a + b, 0) / n).toFixed(3);
            const avgTAS = (bandPoints.reduce((sum, p) => sum + (useNormalized ? p.normTas : p.corrTas), 0) / n).toFixed(1);
            const avgPwr = (bandPoints.reduce((sum, p) => sum + p.power, 0) / n).toFixed(1);
            const deltaBadgeClass = deltaOverall >= 0 ? 'text-success fw-bold' : 'text-danger fw-bold';

            statsDiv.innerHTML = `
                <strong>${bandVal}% Power Band Analysis:</strong>
                Span: <strong>${minDateStr} → ${maxDateStr}</strong> (${Math.round(timeSpanDays)} days)
                | Trend Change: <span class="${deltaBadgeClass}">${deltaOverall >= 0 ? '+' : ''}${deltaOverall.toFixed(3)} ${metricUnit} (${deltaPercent >= 0 ? '+' : ''}${deltaPercent.toFixed(1)}%)</span>
                | Band Avg TAS: <strong>${avgTAS} kts</strong>
                | Band Avg Power: <strong>${avgPwr}%</strong>
                | Avg ${metricLabel}: <strong>${avgY} ${metricUnit}</strong>
                | Correlation (R²): <strong>${r2.toFixed(3)}</strong>
                | Calibrations: <strong>${n}</strong>
            `;
        }

    } else {
        // --- MODE 3: ALL POWER LEVELS (COMBINED) ---
        const n = dataPoints.length;
        const minTimestamp = Math.min(...dataPoints.map(p => p.parsedTimestamp));
        const maxTimestamp = Math.max(...dataPoints.map(p => p.parsedTimestamp));
        const timeSpanDays = Math.max(1, (maxTimestamp - minTimestamp) / (1000 * 86400));

        const tVals = dataPoints.map(p => (p.parsedTimestamp - minTimestamp) / (1000 * 86400));
        const yVals = dataPoints.map(p => getYValue(p));

        let sumT = 0, sumY = 0, sumTY = 0, sumTT = 0, sumYY = 0;
        for (let i = 0; i < n; i++) {
            sumT += tVals[i];
            sumY += yVals[i];
            sumTY += tVals[i] * yVals[i];
            sumTT += tVals[i] * tVals[i];
            sumYY += yVals[i] * yVals[i];
        }
        const slope = n > 1 && (n * sumTT - sumT * sumT) !== 0 ? (n * sumTY - sumT * sumY) / (n * sumTT - sumT * sumT) : 0;
        const intercept = n > 1 ? (sumY - slope * sumT) / n : (yVals[0] || 0);

        let r2 = 0;
        const num = (n * sumTY - sumT * sumY);
        const den = Math.sqrt((n * sumTT - sumT * sumT) * (n * sumYY - sumY * sumY));
        if (den !== 0) r2 = Math.pow(num / den, 2);

        const minDateStr = dataPoints[0].flight_date;
        const maxDateStr = dataPoints[dataPoints.length - 1].flight_date;
        const fitDates = [minDateStr, maxDateStr];
        const fitY = [intercept, slope * timeSpanDays + intercept];
        const deltaOverall = (fitY[1] - fitY[0]);
        const deltaPercent = fitY[0] !== 0 ? ((deltaOverall / fitY[0]) * 100) : 0;

        const selectedPoints = hasSelection ? dataPoints.filter(p => selectedKeys.has(p.calKey)) : [];
        const unselectedPoints = hasSelection ? dataPoints.filter(p => !selectedKeys.has(p.calKey)) : dataPoints;
        const isHighlightActive = selectedPoints.length > 0;

        const powerVals = dataPoints.map(p => p.power);
        const minPower = Math.min(...powerVals);
        const maxPower = Math.max(...powerVals);

        if (isHighlightActive) {
            if (unselectedPoints.length > 0) {
                traces.push({
                    x: unselectedPoints.map(p => p.flight_date),
                    y: unselectedPoints.map(p => getYValue(p)),
                    mode: 'markers',
                    type: 'scatter',
                    name: `Other Calibrations (${unselectedPoints.length})`,
                    text: unselectedPoints.map(p => makeHoverText(p, false)),
                    hoverinfo: 'text',
                    customdata: unselectedPoints.map(p => p.calKey),
                    marker: {
                        size: 11,
                        color: unselectedPoints.map(p => p.power),
                        cmin: minPower,
                        cmax: maxPower,
                        colorscale: 'Turbo',
                        opacity: 0.35,
                        colorbar: {
                            title: '% Power',
                            titleside: 'right',
                            len: 0.8
                        },
                        showscale: true,
                        line: { color: isDarkMode ? '#555555' : '#cccccc', width: 1 }
                    }
                });
            }

            traces.push({
                x: selectedPoints.map(p => p.flight_date),
                y: selectedPoints.map(p => getYValue(p)),
                mode: 'markers',
                type: 'scatter',
                name: `Selected (${selectedPoints.length})`,
                text: selectedPoints.map(p => makeHoverText(p, true)),
                hoverinfo: 'text',
                customdata: selectedPoints.map(p => p.calKey),
                marker: {
                    size: 16,
                    color: selectedPoints.map(p => p.power),
                    cmin: minPower,
                    cmax: maxPower,
                    colorscale: 'Turbo',
                    opacity: 1.0,
                    showscale: unselectedPoints.length === 0,
                    colorbar: unselectedPoints.length === 0 ? {
                        title: '% Power',
                        titleside: 'right',
                        len: 0.8
                    } : undefined,
                    line: { color: '#ff1744', width: 3.5 }
                }
            });

            traces.push({
                x: fitDates,
                y: fitY,
                mode: 'lines',
                type: 'scatter',
                name: `Fleet Trend (${deltaOverall >= 0 ? '+' : ''}${deltaOverall.toFixed(3)} ${metricUnit}, R²=${r2.toFixed(3)})`,
                line: { color: isDarkMode ? '#6c757d' : '#adb5bd', width: 1.5, dash: 'dash' }
            });

            if (selectedPoints.length >= 2) {
                const selT = selectedPoints.map(p => (p.parsedTimestamp - minTimestamp) / (1000 * 86400));
                const selY = selectedPoints.map(p => getYValue(p));
                const selN = selT.length;
                let sT = 0, sY = 0, sTY = 0, sTT = 0, sYY = 0;
                for (let i = 0; i < selN; i++) {
                    sT += selT[i];
                    sY += selY[i];
                    sTY += selT[i] * selY[i];
                    sTT += selT[i] * selT[i];
                    sYY += selY[i] * selY[i];
                }
                const selSlope = selN > 1 && (selN * sTT - sT * sT) !== 0 ? (selN * sTY - sT * sY) / (selN * sTT - sT * sT) : 0;
                const selIntercept = selN > 1 ? (sY - selSlope * sT) / selN : (selY[0] || 0);
                let selR2 = null;
                const sNum = (selN * sTY - sT * sY);
                const sDen = Math.sqrt((selN * sTT - sT * sT) * (selN * sYY - selY * selY));
                if (sDen !== 0) selR2 = Math.pow(sNum / sDen, 2);

                const selMinDate = selectedPoints[0].flight_date;
                const selMaxDate = selectedPoints[selectedPoints.length - 1].flight_date;
                const selTStart = selT[0];
                const selTEnd = selT[selN - 1];

                traces.push({
                    x: [selMinDate, selMaxDate],
                    y: [selTStart * selSlope + selIntercept, selTEnd * selSlope + selIntercept],
                    mode: 'lines',
                    type: 'scatter',
                    name: `Selected Fit ${selR2 !== null ? `(R²=${selR2.toFixed(3)})` : ''}`,
                    line: { color: '#0d6efd', width: 2.5 }
                });
            }

            if (statsDiv) {
                const avgSelY = (selectedPoints.reduce((sum, p) => sum + getYValue(p), 0) / selectedPoints.length).toFixed(3);
                const avgSelPower = (selectedPoints.reduce((sum, p) => sum + p.power, 0) / selectedPoints.length).toFixed(1);
                const avgSelTAS = (selectedPoints.reduce((sum, p) => sum + (useNormalized ? p.normTas : p.corrTas), 0) / selectedPoints.length).toFixed(1);

                statsDiv.innerHTML = `
                    <div class="d-flex align-items-center justify-content-center flex-wrap gap-2">
                        <span class="badge bg-primary px-2 py-1"><i class="bi bi-check2-circle"></i> ${selectedPoints.length} Selected</span>
                        <span><strong>Avg ${metricLabel}:</strong> ${avgSelY} ${metricUnit}</span> |
                        <span><strong>Avg TAS:</strong> ${avgSelTAS} kts</span> |
                        <span><strong>Avg Power:</strong> ${avgSelPower}%</span> |
                        <span class="text-muted ms-1">Fleet Trend: ${deltaOverall >= 0 ? '+' : ''}${deltaOverall.toFixed(3)} ${metricUnit} (${deltaPercent >= 0 ? '+' : ''}${deltaPercent.toFixed(1)}%) across ${n} calibrations</span>
                    </div>
                `;
            }
        } else {
            const hoverTexts = dataPoints.map(p => makeHoverText(p, false));

            const scatterTrace = {
                x: dataPoints.map(p => p.flight_date),
                y: yVals,
                mode: 'markers',
                type: 'scatter',
                name: 'Calibrations',
                text: hoverTexts,
                hoverinfo: 'text',
                customdata: dataPoints.map(p => p.calKey),
                marker: {
                    size: 13,
                    color: powerVals,
                    cmin: minPower,
                    cmax: maxPower,
                    colorscale: 'Turbo',
                    colorbar: {
                        title: '% Power',
                        titleside: 'right',
                        len: 0.8
                    },
                    showscale: true,
                    line: { color: '#ffffff', width: 1.5 }
                }
            };

            const fitTrace = {
                x: fitDates,
                y: fitY,
                mode: 'lines',
                type: 'scatter',
                name: `Trend (${deltaOverall >= 0 ? '+' : ''}${deltaOverall.toFixed(3)} ${metricUnit} / ${timeSpanDays.toFixed(0)}d, R²=${r2.toFixed(3)})`,
                line: { color: '#0d6efd', width: 2.5, dash: 'solid' }
            };

            traces = [scatterTrace, fitTrace];

            if (statsDiv) {
                const avgY = (yVals.reduce((a, b) => a + b, 0) / n).toFixed(3);
                const deltaBadgeClass = deltaOverall >= 0 ? 'text-success fw-bold' : 'text-danger fw-bold';
                statsDiv.innerHTML = `
                    <strong>Time Series Analysis:</strong>
                    Span: <strong>${minDateStr} → ${maxDateStr}</strong> (${Math.round(timeSpanDays)} days)
                    | Overall Trend Change: <span class="${deltaBadgeClass}">${deltaOverall >= 0 ? '+' : ''}${deltaOverall.toFixed(3)} ${metricUnit} (${deltaPercent >= 0 ? '+' : ''}${deltaPercent.toFixed(1)}%)</span>
                    | Fleet Avg ${metricLabel}: <strong>${avgY} ${metricUnit}</strong>
                    | Correlation (R²): <strong>${r2.toFixed(3)}</strong>
                    | Total Calibrations: <strong>${n}</strong>
                `;
            }
        }
    }

    const layout = {
        title: {
            text: plotTitleText,
            font: { size: 13, color: isDarkMode ? '#f8f9fa' : '#212529' },
            x: 0.5,
            xanchor: 'center',
            y: 0.97,
            yanchor: 'top'
        },
        xaxis: {
            title: 'Flight Date',
            type: 'date',
            gridcolor: isDarkMode ? '#343a40' : '#e9ecef',
            zerolinecolor: isDarkMode ? '#495057' : '#ced4da',
            color: isDarkMode ? '#f8f9fa' : '#212529'
        },
        yaxis: {
            title: yAxisTitle,
            gridcolor: isDarkMode ? '#343a40' : '#e9ecef',
            zerolinecolor: isDarkMode ? '#495057' : '#ced4da',
            color: isDarkMode ? '#f8f9fa' : '#212529'
        },
        paper_bgcolor: 'transparent',
        plot_bgcolor: 'transparent',
        margin: { l: 65, r: 60, t: 80, b: 50 },
        showlegend: true,
        legend: {
            orientation: 'h',
            x: 0.5,
            xanchor: 'center',
            y: 1.04,
            yanchor: 'bottom',
            font: { size: 11, color: isDarkMode ? '#f8f9fa' : '#212529' }
        }
    };

    Plotly.react(div, traces, layout, { responsive: true });

    div.removeAllListeners && div.removeAllListeners('plotly_click');
    div.on('plotly_click', (eventData) => {
        if (eventData && eventData.points && eventData.points.length > 0) {
            const pt = eventData.points[0];
            const calKey = pt.customdata;
            if (calKey) {
                toggleAirspeedCalSelection(calKey);
            }
        }
    });
}

window.toggleAirspeedPowerRatioPlot = toggleAirspeedPowerRatioPlot;
window.renderAirspeedPowerRatioPlot = renderAirspeedPowerRatioPlot;

// --- INTERACTIVE AIRSPEED CALIBRATION FLIGHT TRACK MAP WITH CURSOR FOLLOW ---
window.calMapState = {
    activeFilename: null,
    telemetry: null,
    segStart: 0,
    segEnd: 0,
    cursorIndex: 0
};

function toggleAirspeedCalMap() {
    const card = document.getElementById("airspeedCalMapCard");
    if (!card) return;
    const isHidden = card.classList.contains("d-none");
    if (isHidden) {
        card.classList.remove("d-none");
        if (!window.calMapState.telemetry) {
            // Find first available calibration to display by default
            const flights = window.globalFlights || [];
            for (let f of flights) {
                if (f.saved_calibrations && f.saved_calibrations.length > 0) {
                    const c = f.saved_calibrations[0];
                    viewCalOnMap(c.filename, c.start_time, c.end_time);
                    break;
                }
            }
        }
    } else {
        card.classList.add("d-none");
    }
}

function viewCalOnMap(filename, startTime, endTime) {
    const card = document.getElementById("airspeedCalMapCard");
    if (card && card.classList.contains("d-none")) {
        card.classList.remove("d-none");
    }
    highlightAirspeedCalSegment(filename, startTime, endTime, true);
}

function highlightAirspeedCalSegment(filename, startTime, endTime, forceRecenter = false) {
    const card = document.getElementById("airspeedCalMapCard");
    if (!card || card.classList.contains("d-none")) return;

    if (window.calMapState.activeFilename !== filename) {
        // Fetch new flight map telemetry
        fetch(`/api/flight_map_telemetry?filename=${encodeURIComponent(filename)}`)
            .then(res => res.json())
            .then(data => {
                if (data.error) {
                    console.warn("Map telemetry fetch error:", data.error);
                    return;
                }
                window.calMapState.activeFilename = filename;
                window.calMapState.telemetry = data;
                renderAirspeedCalMapPlot(startTime, endTime, forceRecenter);
            })
            .catch(err => console.error("Error fetching map telemetry:", err));
    } else {
        renderAirspeedCalMapPlot(startTime, endTime, forceRecenter);
    }
}

function renderAirspeedCalMapPlot(startTime, endTime, forceRecenter = false) {
    const div = document.getElementById("airspeedCalMapDiv");
    const titleEl = document.getElementById("airspeedCalMapTitle");
    const badgeEl = document.getElementById("airspeedCalMapSegmentBadge");
    const sliderEl = document.getElementById("airspeedCalMapSlider");
    if (!div || !window.calMapState.telemetry) return;

    const data = window.calMapState.telemetry;
    const lats = data.lat || [];
    const lons = data.lon || [];
    const times = data.time || [];
    const alts = data.alt || [];
    const iass = data.ias || [];
    const tass = data.tas || [];
    const hdgs = data.heading || [];

    if (lats.length === 0 || lons.length === 0) {
        div.innerHTML = '<div class="text-center text-muted p-5">No GPS coordinate track logged for this flight file.</div>';
        return;
    }

    window.calMapState.segStart = startTime;
    window.calMapState.segEnd = endTime;

    // Filter segment indices
    let segIndices = [];
    for (let i = 0; i < times.length; i++) {
        if (times[i] >= startTime && times[i] <= endTime) {
            segIndices.push(i);
        }
    }
    if (segIndices.length === 0) {
        segIndices = [0];
    }

    const segLats = segIndices.map(i => lats[i]);
    const segLons = segIndices.map(i => lons[i]);
    const segTimes = segIndices.map(i => times[i]);
    const segAlts = segIndices.map(i => alts[i]);
    const segIass = segIndices.map(i => iass[i]);
    const segTass = segIndices.map(i => tass[i]);

    // Update Slider
    if (sliderEl) {
        sliderEl.min = 0;
        sliderEl.max = lats.length - 1;
        // Default cursor to start of maneuver segment
        const initCursorIdx = segIndices[0] || 0;
        sliderEl.value = initCursorIdx;
        window.calMapState.cursorIndex = initCursorIdx;
    }

    if (titleEl) {
        titleEl.innerHTML = `🗺️ Flight Track: <strong>${data.filename}</strong>`;
    }
    if (badgeEl) {
        badgeEl.innerHTML = `Maneuver Segment: ${formatMMSS(startTime)} - ${formatMMSS(endTime)}`;
    }

    // Traces:
    // 1. Full flight path line
    const fullPathTrace = {
        type: 'scattermapbox',
        mode: 'lines',
        lat: lats,
        lon: lons,
        line: { width: 3, color: '#6c757d' },
        name: 'Full Flight Track',
        hoverinfo: 'none'
    };

    // 2. Maneuver segment track line (bright cyan with yellow point markers)
    const segmentTrace = {
        type: 'scattermapbox',
        mode: 'lines+markers',
        lat: segLats,
        lon: segLons,
        line: { width: 6, color: '#00f0ff' },
        marker: { size: 7, color: '#ffc107' },
        name: 'Maneuver Segment',
        text: segTimes.map((t, idx) =>
            `<b>Calibration Segment</b><br>` +
            `Time: ${formatMMSS(t)}<br>` +
            `Alt: ${Math.round(segAlts[idx] || 0).toLocaleString()} ft<br>` +
            `IAS: ${Math.round(segIass[idx] || 0)} kt | TAS: ${Math.round(segTass[idx] || 0)} kt`
        ),
        hoverinfo: 'text'
    };

    // 3. Cursor Follow Marker (Red Target Circle)
    const initIdx = window.calMapState.cursorIndex || segIndices[0] || 0;
    const cursorTrace = {
        type: 'scattermapbox',
        mode: 'markers',
        lat: [lats[initIdx]],
        lon: [lons[initIdx]],
        marker: {
            size: 16,
            color: '#ff0055',
            symbol: 'circle',
            opacity: 0.9
        },
        name: 'Position Cursor',
        text: [`<b>Cursor Position</b><br>Time: ${formatMMSS(times[initIdx])}`],
        hoverinfo: 'text'
    };

    const isMapInitialized = div.data && div.data.length > 0;

    let centerLat, centerLon, fitZoom;

    if (isMapInitialized && !forceRecenter && div.layout && div.layout.mapbox) {
        centerLat = div.layout.mapbox.center ? div.layout.mapbox.center.lat : 0;
        centerLon = div.layout.mapbox.center ? div.layout.mapbox.center.lon : 0;
        fitZoom = div.layout.mapbox.zoom || 11;
    } else {
        const calcLats = segLats.length > 1 ? segLats : lats;
        const calcLons = segLons.length > 1 ? segLons : lons;

        const minLat = Math.min(...calcLats);
        const maxLat = Math.max(...calcLats);
        const minLon = Math.min(...calcLons);
        const maxLon = Math.max(...calcLons);

        centerLat = (minLat + maxLat) / 2;
        centerLon = (minLon + maxLon) / 2;
        const maxDiff = Math.max(Math.abs(maxLat - minLat), Math.abs(maxLon - minLon));

        fitZoom = 11;
        if (maxDiff > 0.0001) {
            fitZoom = Math.min(13, Math.max(8, Math.log2(360 / maxDiff) - 2.8));
        }
    }

    const layout = {
        mapbox: {
            style: 'open-street-map',
            center: { lat: centerLat, lon: centerLon },
            zoom: fitZoom
        },
        margin: { l: 0, r: 0, t: 0, b: 0 },
        showlegend: false,
        paper_bgcolor: 'transparent',
        plot_bgcolor: 'transparent'
    };

    Plotly.react(div, [fullPathTrace, segmentTrace, cursorTrace], layout, {
        responsive: true,
        displayModeBar: window.innerWidth >= 640
    });

    if (!isMapInitialized) {
        div.on('plotly_hover', (eventData) => {
            if (!eventData || !eventData.points || !eventData.points.length) return;
            const pt = eventData.points[0];
            if (pt.curveNumber === 2) return;
            updateAirspeedCalMapCursor(pt.pointIndex);
        });
    }

    updateAirspeedCalMapCursor(initIdx);
}

function updateAirspeedCalMapCursor(index) {
    if (!window.calMapState.telemetry) return;
    const data = window.calMapState.telemetry;
    const idx = Math.min(Math.max(0, parseInt(index)), (data.lat || []).length - 1);
    if (window.calMapState.cursorIndex === idx && document.getElementById("airspeedCalMapDiv")?.data?.[2]?.lat?.[0] === data.lat[idx]) return;
    window.calMapState.cursorIndex = idx;

    const lat = data.lat[idx];
    const lon = data.lon[idx];
    const t = data.time[idx];
    const alt = data.alt[idx];
    const ias = data.ias[idx];
    const tas = data.tas[idx];
    const hdg = data.heading[idx];

    // Update position marker trace on Plotly map
    const div = document.getElementById("airspeedCalMapDiv");
    if (div && div.data && div.data.length >= 3) {
        Plotly.restyle(div, {
            lat: [[lat]],
            lon: [[lon]],
            text: [[
                `<b>Position Cursor</b><br>` +
                `Time: ${formatMMSS(t)}<br>` +
                `Alt: ${Math.round(alt || 0).toLocaleString()} ft<br>` +
                `IAS: ${Math.round(ias || 0)} kt | TAS: ${Math.round(tas || 0)} kt<br>` +
                `HDG: ${Math.round(hdg || 0)}°`
            ]]
        }, [2]).catch(e => console.debug("Map cursor update notice:", e));
    }
}

function onAirspeedCalMapSliderChange(val) {
    updateAirspeedCalMapCursor(val);
}

window.toggleAirspeedCalMap = toggleAirspeedCalMap;
window.viewCalOnMap = viewCalOnMap;
window.highlightAirspeedCalSegment = highlightAirspeedCalSegment;
window.onAirspeedCalMapSliderChange = onAirspeedCalMapSliderChange;

// --- FLEET ENGINE HEALTH & COOLING TRENDS MODAL ---
window.engineHealthData = null;
window.activeEngineHealthTab = 'thermal';

function openEngineHealthModal() {
    const modalEl = document.getElementById("engineHealthModal");
    if (!modalEl) return;

    if (!modalEl._hasShownListener) {
        modalEl._hasShownListener = true;
        modalEl.addEventListener('shown.bs.modal', () => {
            if (window.engineHealthData) {
                renderEngineHealthTab(window.activeEngineHealthTab || 'thermal');
            }
        });
    }

    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    modal.show();

    if (!window.engineHealthData) {
        fetchEngineHealthData();
    } else {
        renderEngineHealthTab(window.activeEngineHealthTab || 'thermal');
    }
}

function fetchEngineHealthData() {
    fetch('/api/engine_health_trends')
        .then(res => res.json())
        .then(data => {
            if (data.error) {
                console.error("Engine health fetch error:", data.error);
                return;
            }
            window.engineHealthData = data;
            renderEngineHealthTab(window.activeEngineHealthTab || 'thermal');
        })
        .catch(err => console.error("Error fetching engine health trends:", err));
}

function renderEngineHealthTab(tabKey) {
    window.activeEngineHealthTab = tabKey;
    if (!window.engineHealthData || !window.engineHealthData.flights) return;

    const flights = window.engineHealthData.flights;
    const summary = window.engineHealthData.summary || {};
    const isDarkMode = document.body.classList.contains("dark-mode") || document.documentElement.getAttribute("data-bs-theme") === "dark";
    const textColor = isDarkMode ? '#f8f9fa' : '#212529';
    const gridColor = isDarkMode ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.08)';
    const isCompact = window.innerWidth < 640;
    const plotConfig = { responsive: true, displayModeBar: !isCompact };
    const buildEngineLayout = (desktopTitle, compactTitle, xTitle, yTitle) => ({
        title: {
            text: isCompact ? compactTitle : desktopTitle,
            y: isCompact ? 0.97 : 0.96,
            x: 0.5,
            xanchor: 'center',
            font: { color: textColor, size: isCompact ? 12 : 15 }
        },
        xaxis: { title: xTitle, gridcolor: gridColor, font: { color: textColor } },
        yaxis: { title: yTitle, gridcolor: gridColor, font: { color: textColor } },
        paper_bgcolor: 'transparent',
        plot_bgcolor: 'transparent',
        margin: { l: isCompact ? 46 : 60, r: isCompact ? 14 : 40, t: isCompact ? 88 : 80, b: 48 },
        legend: {
            orientation: 'h',
            x: 0.5,
            xanchor: 'center',
            y: isCompact ? 1.14 : 1.15,
            font: { color: textColor, size: isCompact ? 10 : 12 }
        }
    });

    if (tabKey === 'thermal') {
        // --- TAB 1: Thermal Efficiency & OAT ---
        const div = document.getElementById("enginePlotDiv1");
        if (!div) return;

        const validOat = flights.filter(f => f.oat_f !== null && f.max_cht !== null);
        const oats = validOat.map(f => f.oat_f);
        const chts = validOat.map(f => f.max_cht);
        const oils = validOat.map(f => f.oil_temp).filter(v => v !== null);
        const oilOats = validOat.filter(f => f.oil_temp !== null).map(f => f.oat_f);

        // Linear fit CHT vs OAT
        let slope = 0, intercept = 0, r2 = 0;
        if (oats.length > 2) {
            const n = oats.length;
            const sumX = oats.reduce((a, b) => a + b, 0);
            const sumY = chts.reduce((a, b) => a + b, 0);
            const sumXY = oats.reduce((a, b, i) => a + b * chts[i], 0);
            const sumXX = oats.reduce((a, b) => a + b * b, 0);
            const sumYY = chts.reduce((a, b) => a + b * b, 0);

            const denom = (n * sumXX - sumX * sumX);
            if (denom !== 0) {
                slope = (n * sumXY - sumX * sumY) / denom;
                intercept = (sumY - slope * sumX) / n;
                const rNum = (n * sumXY - sumX * sumY);
                const rDen = Math.sqrt((n * sumXX - sumX * sumX) * (n * sumYY - sumY * sumY));
                r2 = rDen !== 0 ? Math.pow(rNum / rDen, 2) : 0;
            }
        }

        const minOat = Math.min(...oats, 30);
        const maxOat = Math.max(...oats, 100);
        const fitX = [minOat, maxOat];
        const fitY = [slope * minOat + intercept, slope * maxOat + intercept];

        const traceCHT = {
            x: oats,
            y: chts,
            mode: 'markers',
            name: 'Max CHT (°F)',
            marker: { size: 9, color: '#dc3545', opacity: 0.85 },
            text: validOat.map(f => `Date: ${f.date}<br>OAT: ${f.oat_f}°F<br>Max CHT: ${f.max_cht}°F<br>TAS: ${f.tas || '--'} kt`),
            hoverinfo: 'text'
        };

        const traceFit = {
            x: fitX,
            y: fitY,
            mode: 'lines',
            name: `Linear Fit: +${slope.toFixed(2)}°F CHT / +1°F OAT (R²=${r2.toFixed(2)})`,
            line: { color: '#dc3545', width: 2, dash: 'dash' }
        };

        const traceOil = {
            x: oilOats,
            y: oils,
            mode: 'markers',
            name: 'Max Oil Temp (°F)',
            marker: { size: 8, color: '#ffc107', symbol: 'diamond', opacity: 0.85 },
            text: validOat.filter(f => f.oil_temp !== null).map(f => `Date: ${f.date}<br>OAT: ${f.oat_f}°F<br>Max Oil Temp: ${f.max_oil_temp || f.oil_temp}°F${f.avg_oil_temp ? ` (${f.avg_oil_temp}°F avg)` : ''}`),
            hoverinfo: 'text'
        };

        const layout = buildEngineLayout(
            'Engine Thermal Load (Max CHT & Oil Temp) vs. Outside Air Temp (OAT)',
            'Thermal Load<br>(Max CHT & Oil Temp vs OAT)',
            'Outside Air Temperature (°F)',
            'Temperature (°F)'
        );

        Plotly.newPlot(div, [traceCHT, traceFit, traceOil], layout, plotConfig);

    } else if (tabKey === 'altitude') {
        // --- TAB 2: Density Altitude & TAS ---
        const div = document.getElementById("enginePlotDiv2");
        if (!div) return;

        const validDA = flights.filter(f => f.density_alt !== null && f.max_cht !== null);
        const das = validDA.map(f => f.density_alt);
        const chts = validDA.map(f => f.max_cht);
        const tass = validDA.map(f => f.tas || 120);

        const traceDA = {
            x: das,
            y: chts,
            mode: 'markers',
            name: 'Flight Density Alt vs CHT',
            marker: {
                size: 10,
                color: tass,
                colorscale: 'Viridis',
                colorbar: { title: { text: 'TAS (kt)', font: { color: textColor } }, tickfont: { color: textColor } },
                showscale: true,
                opacity: 0.9
            },
            text: validDA.map(f => `Date: ${f.date}<br>Density Alt: ${Math.round(f.density_alt).toLocaleString()} ft<br>Max CHT: ${f.max_cht}°F<br>TAS: ${f.tas || '--'} kt`),
            hoverinfo: 'text'
        };

        const layout = buildEngineLayout(
            'Max CHT vs. Density Altitude (Color-Coded by True Airspeed)',
            'Max CHT vs. Density Altitude<br>(Color: True Airspeed)',
            'Density Altitude (feet)',
            'Max CHT (°F)'
        );

        Plotly.newPlot(div, [traceDA], layout, plotConfig);

    } else if (tabKey === 'cylinders') {
        // --- TAB 3: Individual Cylinder Balance (CHT 1-4) ---
        const div = document.getElementById("enginePlotDiv3");
        if (!div) return;

        const dates = flights.map(f => f.date);
        const c1 = flights.map(f => f.cht1);
        const c2 = flights.map(f => f.cht2);
        const c3 = flights.map(f => f.cht3);
        const c4 = flights.map(f => f.cht4);

        const traceC1 = { x: dates, y: c1, mode: 'lines+markers', name: 'CHT 1', line: { color: '#00f0ff', width: 2 }, marker: { size: 6 } };
        const traceC2 = { x: dates, y: c2, mode: 'lines+markers', name: 'CHT 2', line: { color: '#198754', width: 2 }, marker: { size: 6 } };
        const traceC3 = { x: dates, y: c3, mode: 'lines+markers', name: 'CHT 3', line: { color: '#ff5500', width: 2 }, marker: { size: 6 } };
        const traceC4 = { x: dates, y: c4, mode: 'lines+markers', name: 'CHT 4', line: { color: '#9d4edd', width: 2 }, marker: { size: 6 } };

        const layout = buildEngineLayout(
            'Individual Cylinder Head Temperatures (CHT 1, 2, 3, 4) Across Flights',
            'Cylinder Head Temps<br>(CHT 1–4 Across Flights)',
            'Flight Date',
            'Temperature (°F)'
        );

        Plotly.newPlot(div, [traceC1, traceC2, traceC3, traceC4], layout, plotConfig);

    } else if (tabKey === 'power') {
        // --- TAB 4: Engine Power & Fuel Flow ---
        const div = document.getElementById("enginePlotDiv4");
        if (!div) return;

        const validPwr = flights.filter(f => f.percent_power !== null && f.max_cht !== null);
        const pwrs = validPwr.map(f => f.percent_power);
        const chts = validPwr.map(f => f.max_cht);
        const oils = validPwr.map(f => f.oil_temp).filter(v => v !== null);
        const oilPwrs = validPwr.filter(f => f.oil_temp !== null).map(f => f.percent_power);

        const traceCHT = {
            x: pwrs,
            y: chts,
            mode: 'markers',
            name: 'Max CHT vs % Power',
            marker: { size: 9, color: '#e63946' },
            text: validPwr.map(f => `Date: ${f.date}<br>Power: ${f.percent_power}%<br>Max CHT: ${f.max_cht}°F`),
            hoverinfo: 'text'
        };

        const traceOil = {
            x: oilPwrs,
            y: oils,
            mode: 'markers',
            name: 'Max Oil Temp vs % Power',
            marker: { size: 8, color: '#f4a261', symbol: 'square' },
            text: validPwr.filter(f => f.oil_temp !== null).map(f => `Date: ${f.date}<br>Power: ${f.percent_power}%<br>Max Oil Temp: ${f.max_oil_temp || f.oil_temp}°F${f.avg_oil_temp ? ` (${f.avg_oil_temp}°F avg)` : ''}`),
            hoverinfo: 'text'
        };

        const layout = buildEngineLayout(
            'Cylinder Head & Oil Temperature vs. Engine Percent Power (%)',
            'CHT & Oil Temp vs.<br>Engine Percent Power (%)',
            'Percent Power (%)',
            'Temperature (°F)'
        );

        Plotly.newPlot(div, [traceCHT, traceOil], layout, plotConfig);

    } else if (tabKey === 'summary') {
        // --- TAB 5: Diagnostic Summary Cards ---
        const container = document.getElementById("engineSummaryCards");
        if (!container) return;

        const validOat = flights.filter(f => f.oat_f !== null && f.max_cht !== null);
        let slopeStr = "--";
        if (validOat.length > 2) {
            const oats = validOat.map(f => f.oat_f);
            const chts = validOat.map(f => f.max_cht);
            const n = oats.length;
            const sumX = oats.reduce((a, b) => a + b, 0);
            const sumY = chts.reduce((a, b) => a + b, 0);
            const sumXY = oats.reduce((a, b, i) => a + b * chts[i], 0);
            const sumXX = oats.reduce((a, b) => a + b * b, 0);
            const denom = (n * sumXX - sumX * sumX);
            if (denom !== 0) {
                const slope = (n * sumXY - sumX * sumY) / denom;
                slopeStr = `+${(slope * 10).toFixed(1)}°F CHT per +10°F OAT`;
            }
        }

        const spreads = flights.map(f => f.cht_spread).filter(v => v !== null);
        const avgSpread = spreads.length ? (spreads.reduce((a, b) => a + b, 0) / spreads.length).toFixed(1) : "--";

        container.innerHTML = `
            <div class="col-md-4">
                <div class="card p-2 p-md-3 border-danger shadow-sm h-100">
                    <h6 class="text-danger fw-bold small mb-1"><i class="bi bi-thermometer-high"></i> Ambient Thermal Sensitivity</h6>
                    <div class="fs-5 fs-md-4 fw-bold my-1 my-md-2 text-danger text-break">${slopeStr}</div>
                    <div class="extra-small text-muted"><span class="d-none d-md-inline">Linear regression rate of cylinder head temperature rise per degree of ambient temperature increase.</span><span class="d-md-none">CHT rise rate vs ambient OAT.</span></div>
                </div>
            </div>
            <div class="col-md-4">
                <div class="card p-2 p-md-3 border-warning shadow-sm h-100">
                    <h6 class="text-warning text-dark fw-bold small mb-1"><i class="bi bi-fire"></i> Hottest Running Cylinder</h6>
                    <div class="fs-5 fs-md-4 fw-bold my-1 my-md-2 text-warning text-dark text-break">${summary.hottest_cylinder || 'N/A'}</div>
                    <div class="extra-small text-muted"><span class="d-none d-md-inline">Identified as peak operating CHT across ${summary.total_flights || 0} fleet flights.</span><span class="d-md-none">Peak CHT across ${summary.total_flights || 0} flights.</span></div>
                </div>
            </div>
            <div class="col-md-4">
                <div class="card p-2 p-md-3 border-info shadow-sm h-100">
                    <h6 class="text-info fw-bold small mb-1"><i class="bi bi-arrows-expand"></i> Average Cylinder Spread</h6>
                    <div class="fs-5 fs-md-4 fw-bold my-1 my-md-2 text-info text-break">${avgSpread}°F</div>
                    <div class="extra-small text-muted"><span class="d-none d-md-inline">Mean temperature delta across all 4 cylinders during cruise flight.</span><span class="d-md-none">Mean cruise CHT spread (4 cyl).</span></div>
                </div>
            </div>
        `;
    }
}

window.openEngineHealthModal = openEngineHealthModal;
window.renderEngineHealthTab = renderEngineHealthTab;


