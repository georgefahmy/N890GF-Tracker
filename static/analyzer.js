// Centralized Application State
const AppState = {
    file: {
        currentName: "",
        signalsList: [],
    },
    ui: {
        plotCounter: 0,
        filters: {},      // { plotId: [filters] }
        xyFilters: [],
        xyOverlay: false
    },
    map: {
        followAircraft: true,
        colorMode: 'altitude',
        currentLayer: 'open-street-map',
        isMapPanning: false,
        lastRenderData: null,
        markerTraceIndex: 0,
        data: {
            lat: null, // Float32Array
            lon: null,
            alt: null,
            length: 0
        }
    },
    playback: {
        timer: null,
        index: 0,
        speed: 1,
        isScrubbing: false,
        tick: 0,
        fps: 30
    },
    calibration: {
        start: null,
        end: null,
        filename: null
    },
    currentPlotData: null,
    currentFlightStats: null
};
window.AppState = AppState;

function resetApp() {
    if (AppState.playback.timer && AppState.playback.timer !== true) {
        clearInterval(AppState.playback.timer);
    }
    AppState.file.currentName = "";
    AppState.file.signalsList = [];
    AppState.ui.filters = {};
    AppState.ui.plotCounter = 0;
    AppState.map.data = { lat: null, lon: null, alt: null, length: 0 };
    AppState.playback = { timer: null, index: 0, speed: 1, isScrubbing: false, tick: 0 };
    AppState.calibration = { start: null, end: null, filename: null };
    AppState.rawData = null;
    AppState.currentFlightStats = null;
    if (typeof clearActiveSelection === 'function') clearActiveSelection();

    const container = document.getElementById('plots-container');
    if (container) container.innerHTML = '';
}

const STORAGE_KEY = 'analyzer_selected_flight';

// --- 3D WORLD DATA ---
window._worldX = [];
window._worldY = [];
window._worldZ = [];

// --- MAP COLOR SCALE CONFIG (easy tuning point) ---
const COLOR_SCALES = {
    altitude: 'Rainbow',
    airspeed: 'Jet',
    groundspeed: 'Rainbow',
    vertical_speed: 'RdYlBu'
};

const COLOR_LABELS = {
    altitude: 'GPS Alt (ft)',
    airspeed: 'TAS (kt)',
    groundspeed: 'GS (kt)',
    vertical_speed: 'VS (fpm)'
};

function toggleFollowAircraft(state) {
    AppState.map.followAircraft = state;
    if (state && AppState.map.data?.lat && AppState.map.data?.lon) {
        const idx = AppState.playback.index || 0;
        const mapLat = AppState.map.data.lat[idx];
        const mapLon = AppState.map.data.lon[idx];
        if (mapLat !== undefined && mapLon !== undefined) {
            Plotly.relayout('mapGraph', {
                'mapbox.center.lat': mapLat,
                'mapbox.center.lon': mapLon
            }).catch(e => console.debug("Map pan error:", e));
        }
    }
}

const CARTO_API_KEY = window.CARTO_API_KEY || 'cb1_272f_1_6642cd2a2abfdf826cc7fc9c';

function getMapboxStyleConfig(layerKey) {
    if (layerKey === 'satellite') {
        return {
            style: 'white-bg',
            layers: [{
                sourcetype: 'raster',
                source: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
                below: 'traces'
            }]
        };
    }
    if (layerKey === 'carto-darkmatter' || layerKey === 'dark' || layerKey === 'aero-midnight') {
        return {
            style: 'white-bg',
            layers: [{
                sourcetype: 'raster',
                source: [
                    `https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png?key=${CARTO_API_KEY}`,
                    `https://b.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png?key=${CARTO_API_KEY}`,
                    `https://c.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png?key=${CARTO_API_KEY}`,
                    `https://d.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png?key=${CARTO_API_KEY}`
                ],
                below: 'traces'
            }]
        };
    }
    if (layerKey === 'carto-positron' || layerKey === 'voyager' || layerKey === 'light') {
        return {
            style: 'white-bg',
            layers: [{
                sourcetype: 'raster',
                source: [
                    `https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${CARTO_API_KEY}`,
                    `https://b.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${CARTO_API_KEY}`,
                    `https://c.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${CARTO_API_KEY}`,
                    `https://d.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${CARTO_API_KEY}`
                ],
                below: 'traces'
            }]
        };
    }
    return {
        style: layerKey || 'open-street-map',
        layers: []
    };
}

function changeMapLayer(layerKey) {
    AppState.map.currentLayer = layerKey || 'open-street-map';
    try {
        localStorage.setItem('analyzer_map_layer', AppState.map.currentLayer);
    } catch (e) {}
    const cfg = getMapboxStyleConfig(AppState.map.currentLayer);
    const mapDiv = document.getElementById('mapGraph');
    if (mapDiv && mapDiv.data) {
        Plotly.relayout('mapGraph', {
            'mapbox.style': cfg.style,
            'mapbox.layers': cfg.layers
        }).catch(e => console.debug("Map layer change error:", e));
    }
}
window.changeMapLayer = changeMapLayer;

function toggleXYTab() {
    const tab = document.getElementById('xyTab');
    if (!tab) return;
    const isNowVisible = tab.classList.toggle('d-none') === false;
    const btn = document.getElementById('xyTabToggleBtn');
    if (btn) btn.innerText = isNowVisible ? 'Hide XY Plot' : 'Show XY Plot';

    if (isNowVisible) {
        populateXYDropdowns();
        if (AppState.file.currentName) {
            plotXY();
        }
        setTimeout(() => {
            const graphDiv = document.getElementById('xyGraph');
            if (graphDiv && graphDiv.data) {
                Plotly.Plots.resize(graphDiv);
            }
        }, 150);
    }
}

function generateBandShapes(signalName, yAxisRef) {
    const cleanSignal = signalName;
    const bands = SIGNAL_BANDS[cleanSignal];

    if (!bands) return [];

    return bands.map(band => ({
        type: 'rect',
        xref: 'paper',
        x0: 0,
        x1: 1,
        yref: yAxisRef,
        // Default to extreme bounds if the user left the input blank
        y0: band.min !== undefined && band.min !== null ? band.min : -999999,
        y1: band.max !== undefined && band.max !== null ? band.max : 999999,
        fillcolor: band.color,
        opacity: 0.15,
        layer: 'below',
        line: { width: 0 },
        name: 'band'
    }));
}

function populateXYDropdowns() {
    const xSelect = document.getElementById('xyXSelect');
    const ySelect = document.getElementById('xyYSelect');

    if (!xSelect || !ySelect || !AppState.file.signalList || AppState.file.signalList.length === 0) return;

    // Filter out any remaining deg C signals (default to Fahrenheit)
    const filteredSignals = AppState.file.signalList.filter(sig => {
        if (sig === "CHT" || sig === "EGT") return true;
        return !sig.includes("(deg C)");
    });

    let optionsHtml = '';
    filteredSignals.forEach(sig => {
        optionsHtml += `<option value="${sig}">${sig}</option>`;
    });

    const currentX = xSelect.value;
    const currentY = ySelect.value;

    xSelect.innerHTML = optionsHtml;
    ySelect.innerHTML = optionsHtml;

    // Restore previous selections if possible, or choose intuitive defaults
    if (filteredSignals.includes(currentX)) {
        xSelect.value = currentX;
    } else if (filteredSignals.includes("RPM")) {
        xSelect.value = "RPM";
    } else {
        xSelect.value = filteredSignals[0] || "";
    }

    if (filteredSignals.includes(currentY)) {
        ySelect.value = currentY;
    } else if (filteredSignals.includes("Indicated Airspeed (knots)")) {
        ySelect.value = "Indicated Airspeed (knots)";
    } else if (filteredSignals.includes("Ground Speed (knots)")) {
        ySelect.value = "Ground Speed (knots)";
    } else if (filteredSignals.includes("Manifold Pressure (inHg)")) {
        ySelect.value = "Manifold Pressure (inHg)";
    } else {
        ySelect.value = filteredSignals.length > 1 ? filteredSignals[1] : (filteredSignals[0] || "");
    }

    // Populate XY filter dropdown
    const xySelect = document.getElementById('xyFilterSignal');
    if (xySelect) {
        let html = '';
        filteredSignals.forEach(sig => {
            html += `<option value="${sig}">${sig}</option>`;
        });
        xySelect.innerHTML = html;
    }
}

// 1. Initialize: Fetch saved flights on page load
document.addEventListener('DOMContentLoaded', function() {
    // Restore saved map layer preference if present
    try {
        const savedMapLayer = localStorage.getItem('analyzer_map_layer');
        if (savedMapLayer) {
            AppState.map.currentLayer = savedMapLayer;
            const mapSelect = document.getElementById('mapLayerSelect');
            if (mapSelect) mapSelect.value = savedMapLayer;
        }
    } catch (e) {}

    // --- ADD THIS BLOCK ---
    const scrubber = document.getElementById('mapScrubber');
    if (scrubber) {
        scrubber.addEventListener('mousedown', () => AppState.playback.isScrubbing = true);
        scrubber.addEventListener('touchstart', () => { AppState.playback.isScrubbing = true; }, {passive: true});
        scrubber.addEventListener('mouseup', () => AppState.playback.isScrubbing = false);
        scrubber.addEventListener('touchend', () => AppState.playback.isScrubbing = false);
        scrubber.addEventListener('change', () => AppState.playback.isScrubbing = false); // Failsafe if dropped outside
    }
    //
    fetch('/api/saved_flights')
        .then(res => res.json())
        .then(data => {
            const select = document.getElementById('savedFlights');

            // Sort flight list in reverse alphabetical order for easier browsing
            const sortedFiles = (data.files || []).slice().sort((a, b) => b.localeCompare(a));

            sortedFiles.forEach(f => {
                select.options.add(new Option(f, f));
            });

            // Restore previously selected flight from URL first, then LocalStorage
            const urlParams = new URLSearchParams(window.location.search);
            const urlFlight = urlParams.get('flight');
            const saved = urlFlight || localStorage.getItem(STORAGE_KEY);

            if (saved && sortedFiles.includes(saved)) {
                select.value = saved;

                // If it loaded from LocalStorage, push it to the URL so the link is immediately shareable
                if (!urlFlight) {
                    const newUrl = window.location.pathname + '?flight=' + encodeURIComponent(saved);
                    window.history.replaceState({ path: newUrl }, '', newUrl);
                }

                const formData = new FormData();
                formData.append('saved_filename', saved);
                loadSignals(formData);
            }
        });
});

// 2. Centralized function to request signals
function loadSignals(formData) {
    // Show temporary loading state
    document.getElementById('statsPlaceholder').innerHTML = '<div class="spinner-border text-primary spinner-border-sm"></div> Loading data...';
    AppState.map.lastRenderData = null;
    AppState.currentPlotData = null;
    AppState.lastAnalysisResponse = null;
    AppState.rawData = null;
    AppState.currentFlightStats = null;
    AppState.calibration = { start: null, end: null, filename: null };
    AppState.playback.index = 0;
    if (typeof clearActiveSelection === 'function') clearActiveSelection();

    fetch('/api/get_signals', { method: 'POST', body: formData })
    .then(response => response.json())
    .then(data => {
        if (data.error) {
            alert("Error: " + data.error);
            document.getElementById('statsPlaceholder').innerHTML = 'Error loading data.';
            return;
        }
        // console.log(data)
        AppState.file.currentName = data.saved_filename;
        if (data.saved_filename) {
            localStorage.setItem(STORAGE_KEY, data.saved_filename);
        }
        AppState.file.signalList = data.signals;
        populateXYDropdowns();
        const xyTab = document.getElementById('xyTab');
        if (xyTab && !xyTab.classList.contains('d-none')) {
            plotXY();
        }

        // Hide placeholders, show relevant UI
        document.getElementById('statsPlaceholder').classList.add('d-none');
        document.getElementById('statsCard').classList.remove('d-none');
        document.getElementById('plotHeader').classList.remove('d-none');
        document.getElementById('addPlotBtn').classList.remove('d-none');

        // If no plots exist, create the first one
        if (AppState.ui.plotCounter === 0) {
            addPlot();
        } else {
            // If plots already exist, update their dropdowns and re-trigger full flight analysis
            updateAllPlots(true);
        }
    })
    .catch(err => {
        console.error(err);
        alert("Failed to read file signals.");
    });
}

// 3. Handle File Upload
const csvFileInput = document.getElementById('csvFile');
if (csvFileInput) {
    csvFileInput.addEventListener('change', function(e) {
        if (e.target.files.length === 0) return;
        // Clear the URL parameter since we are uploading a new, unsaved file
        window.history.pushState({ path: window.location.pathname }, '', window.location.pathname);

        const savedSelect = document.getElementById('savedFlights');
        if (savedSelect) savedSelect.value = ""; // Reset dropdown
        localStorage.removeItem(STORAGE_KEY);
        const formData = new FormData();
        const urlParams = new URLSearchParams(window.location.search);
        const urlFlight = urlParams.get('flight');

        formData.append('saved_filename', e.target.files[0]);
        loadSignals(formData);

        if (!urlFlight) {
            const newUrl = window.location.pathname + '?flight=' + encodeURIComponent(AppState.file.currentName);
            window.history.replaceState({ path: newUrl }, '', newUrl);
        }
    });
}

// 4. Handle Saved Flight Selection
const savedFlightsSelect = document.getElementById('savedFlights');
if (savedFlightsSelect) {
    savedFlightsSelect.addEventListener('change', function(e) {
        if (!e.target.value) {
            // Clear URL if empty selection
            window.history.pushState({ path: window.location.pathname }, '', window.location.pathname);
            return;
        }

        // Update the URL dynamically
        const newUrl = window.location.pathname + '?flight=' + encodeURIComponent(e.target.value);
        window.history.pushState({ path: newUrl }, '', newUrl);

        localStorage.setItem(STORAGE_KEY, e.target.value);
        const csvInput = document.getElementById('csvFile');
        if (csvInput) csvInput.value = ""; // Reset file input
        const formData = new FormData();
        formData.append('saved_filename', e.target.value);
        loadSignals(formData);
    });
}

// 5. Handle Unit Toggle Change
document.querySelectorAll('input[name="tempUnit"]').forEach(radio => {
    radio.addEventListener('change', () => {
        updateAllPlots();
        populateXYDropdowns();
    });
});

// 6. Plot Management Functions
function addPlot() {
    const plotId = AppState.ui.plotCounter++;
    const container = document.getElementById('plotsContainer');

    const card = document.createElement('div');
    card.className = "card p-0 shadow-sm mb-4 plot-card border-1";
    card.id = `plotCard-${plotId}`;

    // Construct the HTML for the dynamic plot card
    card.innerHTML = `
        <div class="card-header border-bottom-0 pt-3 pb-0 px-3 px-md-4">
            <div class="row align-items-center g-2">
                <div class="col-md">
                    <label class="form-label text-primary fw-bold mb-1 small">Left Axis Signal</label>
                    <select class="form-select border-primary left-signal-select" data-plot-id="${plotId}"></select>
                </div>
                <div class="col-md">
                    <label class="form-label text-danger fw-bold mb-1 small">Right Axis Signal</label>
                    <select class="form-select border-danger right-signal-select" data-plot-id="${plotId}"></select>
                </div>
                <div class="col-md-auto mt-2 mt-md-0 d-flex justify-content-start justify-content-md-end align-items-end flex-wrap flex-md-nowrap gap-2">
                    <div class="plot-toggle-item me-1" title="Toggle selection mode to calculate math operations on selected region">
                        <label class="form-check-label text-nowrap" for="selectionMode-${plotId}">Selection Mode</label>
                        <div class="form-check form-switch">
                            <input class="form-check-input" type="checkbox" id="selectionMode-${plotId}" onchange="toggleSelectionMode(${plotId})">
                        </div>
                        <span class="d-none" id="selectionBadge-${plotId}"></span>
                    </div>
                    <div class="plot-toggle-item me-1" title="Show or hide parameter bands">
                        <label class="form-check-label" for="showBands-${plotId}">Bands</label>
                        <div class="form-check form-switch">
                            <input class="form-check-input" type="checkbox" id="showBands-${plotId}" checked onchange="onBandsToggleChanged(${plotId})">
                        </div>
                    </div>
                    <div class="plot-toggle-item me-1" title="Show or hide flight phase regions">
                        <label class="form-check-label" for="showPhases-${plotId}">Phases</label>
                        <div class="form-check form-switch">
                            <input class="form-check-input" type="checkbox" id="showPhases-${plotId}" onchange="onPhasesToggleChanged(${plotId})">
                        </div>
                    </div>
                    <div class="plot-toggle-item me-1" title="Split or combine Y axes">
                        <label class="form-check-label" for="splitAxis-${plotId}">Split</label>
                        <div class="form-check form-switch">
                            <input class="form-check-input" type="checkbox" id="splitAxis-${plotId}" onchange="triggerAnalysis(${plotId})">
                        </div>
                    </div>
                    <div class="plot-toggle-item me-1" title="Switch X-axis time unit between minutes and seconds">
                        <label class="form-check-label text-nowrap" for="timeUnitSec-${plotId}">Seconds</label>
                        <div class="form-check form-switch">
                            <input class="form-check-input" type="checkbox" id="timeUnitSec-${plotId}" ${AppState.ui.isSeconds ? 'checked' : ''} onchange="onTimeUnitToggleChanged(${plotId})">
                        </div>
                    </div>
                    <button class="btn btn-outline-secondary btn-sm text-nowrap mb-1" id="filter-btn-${plotId}" onclick="togglePlotFilters(${plotId})">
                        Show Filters
                    </button>
                    ${plotId > 0 ? `<button class="btn btn-outline-secondary btn-sm text-nowrap mb-1" onclick="removePlot(${plotId})">
                        ✖
                    </button>` : ''}
                </div>
            </div>
        </div>
        <div class="card-body px-3 px-md-4 pb-3 pb-md-4 pt-3">

            <div class="mb-3 p-2 border rounded filter-section d-none" id="filter-section-${plotId}">
                <div class="d-flex justify-content-between align-items-center mb-2">
                    <div class="small text-muted fw-bold" id="filter-label-${plotId}">
                        Filters
                    </div>
                </div>
                <div class="row g-2 align-items-end">
                    <div class="col-md-4">
                        <label class="form-label small">Filter Signal</label>
                        <select class="form-select form-select-sm filter-signal"></select>
                    </div>

                    <div class="col-md-2">
                        <label class="form-label small">Op</label>
                        <select class="form-select form-select-sm filter-op">
                            <option value=">">></option>
                            <option value="<"><</option>
                            <option value=">=">>=</option>
                            <option value="<="><=</option>
                            <option value="==">==</option>
                        </select>
                    </div>

                    <div class="col-md-3">
                        <label class="form-label small">Value</label>
                        <input type="number" class="form-control form-control-sm filter-value">
                    </div>

                    <div class="col-md-3">
                        <button class="btn btn-primary btn-sm w-100 add-filter-btn">Add Filter</button>
                    </div>
                </div>

                <div class="mt-2">
                    <div class="small text-muted">Active Filters</div>
                    <ul class="list-group mt-1 filter-list"></ul>
                    <button class="btn btn-outline-danger btn-sm mt-2 clear-filter-btn">
                        Clear Filters
                    </button>
                </div>
            </div>

            <div class="graph-wrapper position-relative w-100" style="height: 450px;">
                <div id="loader-${plotId}" class="plot-loader position-absolute top-50 start-50 translate-middle d-none text-center p-3 shadow-sm border">
                    <div class="spinner-border text-primary" role="status"></div>
                    <div class="mt-2 text-muted small">Loading Plot...</div>
                </div>
                <div id="flightGraph-${plotId}" class="w-100 h-100 plotly-graph"></div>
            </div>
        </div>
    `;

    container.appendChild(card);

    const cardEl = document.getElementById(`plotCard-${plotId}`);

    const signalSelect = cardEl.querySelector('.filter-signal');
    const filteredSignals = AppState.file.signalList.filter(sig => {
        if (sig === "CHT" || sig === "EGT") return true;
        return !sig.includes("(deg C)");
    });

    signalSelect.innerHTML = filteredSignals.map(s => `<option value="${s}">${s}</option>`).join('');

    // Add Filter
    cardEl.querySelector('.add-filter-btn').onclick = () => {
        const signal = cardEl.querySelector('.filter-signal').value;
        const op = cardEl.querySelector('.filter-op').value;
        const value = parseFloat(cardEl.querySelector('.filter-value').value);

        if (isNaN(value)) return;

        if (!AppState.ui.filters[plotId]) AppState.ui.filters[plotId] = [];
        AppState.ui.filters[plotId].push({ signal, op, value });

        renderPlotFilters(plotId);
        triggerAnalysis(plotId);
    };

    // Clear Filters
    cardEl.querySelector('.clear-filter-btn').onclick = () => {
        AppState.ui.filters[plotId] = [];
        renderPlotFilters(plotId);
        triggerAnalysis(plotId);
    };

    // Attach Event Listeners to the new dropdowns
    card.querySelector('.left-signal-select').addEventListener('change', () => triggerAnalysis(plotId));
    card.querySelector('.right-signal-select').addEventListener('change', () => triggerAnalysis(plotId));

    // Populate dropdowns and trigger the initial graph render
    populateDropdownsForPlot(plotId);
    if (AppState.file.currentName) triggerAnalysis(plotId);
    renderPlotFilters(plotId);
}

function removePlot(plotId) {
    const card = document.getElementById(`plotCard-${plotId}`);
    if (card) card.remove();

    // Clean up memory
    if (AppState.ui.filters[plotId]) {
        delete AppState.ui.filters[plotId];
    }
    if (AppState.ui.activeSelectionPlotId === plotId) {
        if (typeof closeSelectionMathPopup === 'function') closeSelectionMathPopup();
        AppState.ui.activeSelectionPlotId = null;
    }
}

function updateAllPlots(isInitialLoad = false) {
    document.querySelectorAll('.plot-card').forEach(card => {
        const id = parseInt(card.id.split('-')[1]);
        populateDropdownsForPlot(id);
        triggerAnalysis(id, isInitialLoad);
    });
}

function populateDropdownsForPlot(plotId) {
    if (AppState.file.signalList.length === 0) return;

    const leftSelect = document.querySelector(`.left-signal-select[data-plot-id="${plotId}"]`);
    const rightSelect = document.querySelector(`.right-signal-select[data-plot-id="${plotId}"]`);

    const currentLeft = leftSelect.value;
    const currentRight = rightSelect.value;

    let optionsHtml = '';

    // Filter out any remaining deg C signals
    const filteredSignals = AppState.file.signalList.filter(sig => {
        if (sig === "CHT" || sig === "EGT") return true;
        return !sig.includes("(deg C)");
    });

    filteredSignals.forEach(sig => {
        optionsHtml += `<option value="${sig}">${sig}</option>`;
    });

    leftSelect.innerHTML = optionsHtml;
    rightSelect.innerHTML = optionsHtml;

    // Restore previous selections, or apply intelligent defaults based on the plot number
    if (filteredSignals.includes(currentLeft)) {
        leftSelect.value = currentLeft;
    } else if (plotId === 0 && filteredSignals.includes("CHT")) {
        leftSelect.value = "CHT";
    } else {
        leftSelect.value = filteredSignals[0];
    }

    if (filteredSignals.includes(currentRight)) {
        rightSelect.value = currentRight;
    } else if (plotId === 0 && filteredSignals.includes("EGT")) {
        rightSelect.value = "EGT";
    } else {
        rightSelect.value = filteredSignals.length > 1 ? filteredSignals[1] : filteredSignals[0];
    }
}

// --- GLOBAL TOOLTIP & CROSSHAIR SYNC ---
function syncTooltips(xVal, sourceDivId) {
    const plots = document.querySelectorAll('[id^="flightGraph-"]');

    let targetX = xVal;
    if (typeof xVal === 'number' && Number.isInteger(xVal) && AppState.currentPlotData?.x?.[xVal] !== undefined) {
        targetX = AppState.currentPlotData.x[xVal];
    }

    plots.forEach(div => {
        // Skip the plot we are currently hovering on, and any hidden/empty plots
        if (!div || !div.data || div.id === sourceDivId) return;

        try {
            // Explicitly target both top (xy) and bottom (xy2) subplots
            Plotly.Fx.hover(div, { xval: targetX }, ['xy', 'xy2']);
        } catch (e) {
            console.error("Hover sync failed on", div.id, e);
        }
    });
}

function clearTooltips(sourceDivId) {
    const plots = document.querySelectorAll('[id^="flightGraph-"]');

    plots.forEach(div => {
        if (!div || !div.data || div.id === sourceDivId) return;

        try {
            Plotly.Fx.unhover(div);
        } catch (e) {
            // ignore
        }
    });
}

async function triggerAnalysis(plotId, isInitialLoad = false) {
    if (!AppState.file.currentName) return;

    const loader = document.getElementById(`loader-${plotId}`);
    window._isChartUpdating = true;
    if (loader) loader.classList.remove('d-none');

    try {
        const formData = new FormData();
        formData.append('saved_filename', AppState.file.currentName);
        formData.append('left_signal', document.querySelector(`.left-signal-select[data-plot-id="${plotId}"]`).value);
        formData.append('right_signal', document.querySelector(`.right-signal-select[data-plot-id="${plotId}"]`).value);
        formData.append('temp_unit', 'F');
        formData.append('filters', JSON.stringify(AppState.ui.filters[plotId] || []));

        // If map telemetry is already loaded, request ONLY the chart trace data!
        if (AppState.map.lastRenderData && !isInitialLoad) {
            formData.append('only_traces', 'true');
        }

        const response = await fetch('/api/analyze_flight', { method: 'POST', body: formData });
        const data = await response.json();

        if (loader) loader.classList.add('d-none');
        if (data.error) return alert("Error: " + data.error);

        // Merge traces into AppState.currentPlotData
        if (data.plot_data) {
            if (!AppState.currentPlotData) {
                AppState.currentPlotData = data.plot_data;
            } else {
                Object.assign(AppState.currentPlotData, data.plot_data);
            }
        }

        if (data.stats) {
            AppState.lastAnalysisResponse = data;
        }

        // 2. Specialized Plot Update (Fast Plotly.react)
        renderPlotlyChart(plotId, data);

        // 3. UI/Map Update (Only when full payload with latitude/map data is returned)
        if (data.plot_data && data.plot_data.latitude) {
            if (!data.rawData) {
                data.rawData = window.reconstructRawDataFromPlotData(data.plot_data);
            }
            AppState.rawData = data.rawData;
            updateGlobalUI(data);
        }

    } catch (err) {
        console.error(err);
        if (loader) loader.classList.add('d-none');
    }
    window._isChartUpdating = false;
}

window.reconstructRawDataFromPlotData = function(pd) {
    if (!pd) return [];
    const n = (pd.x_sec && pd.x_sec.length) || (pd.x && pd.x.length) || (pd.latitude && pd.latitude.length) || 0;
    if (!n) return [];
    const egtTraces = pd.egt_traces || [];
    const leftTraces = pd.left_traces || [];
    const rightTraces = pd.right_traces || [];
    const rows = new Array(n);
    for (let i = 0; i < n; i++) {
        const row = {
            "Session Time": pd.x_sec ? pd.x_sec[i] : (pd.x ? pd.x[i] * 60 : i),
            "time": pd.x ? pd.x[i] : i / 60,
            "Latitude (deg)": pd.latitude ? pd.latitude[i] : 0,
            "Longitude (deg)": pd.longitude ? pd.longitude[i] : 0,
            "GPS Altitude (feet)": pd.altitude ? pd.altitude[i] : 0,
            "Pressure Altitude (ft)": pd.press_alt ? pd.press_alt[i] : (pd.altitude ? pd.altitude[i] : 0),
            "True Airspeed (knots)": pd.airspeed ? pd.airspeed[i] : 0,
            "Indicated Airspeed (knots)": pd.ias ? pd.ias[i] : (pd.airspeed ? pd.airspeed[i] : 0),
            "Ground Speed (knots)": pd.groundspeed ? pd.groundspeed[i] : 0,
            "Vertical Speed (ft/min)": pd.vertical_speed ? pd.vertical_speed[i] : 0,
            "Pitch (deg)": pd.pitch ? pd.pitch[i] : 0,
            "Roll (deg)": pd.roll ? pd.roll[i] : 0,
            "Magnetic Heading (deg)": pd.heading ? pd.heading[i] : 0,
            "Mag Var (deg)": pd.mag_variance ? pd.mag_variance[i] : 0,
            "RPM": pd.rpm ? pd.rpm[i] : 0,
            "Manifold Pressure (inHg)": pd.map_data ? pd.map_data[i] : 0,
            "Percent Power": pd.percent_power ? pd.percent_power[i] : 0,
            "Total Fuel Flow (gal/hr)": pd.fuel_flow ? pd.fuel_flow[i] : 0,
            "Fuel Flow 1 (gal/hr)": pd.fuel_flow ? pd.fuel_flow[i] : 0,
            "MPG": pd.mpg ? pd.mpg[i] : 0,
        };
        for (let t = 0; t < egtTraces.length; t++) {
            const tr = egtTraces[t];
            if (tr && tr.name && tr.y) row[tr.name] = tr.y[i];
        }
        for (let t = 0; t < leftTraces.length; t++) {
            const tr = leftTraces[t];
            if (tr && tr.name && tr.y && !(tr.name in row)) row[tr.name] = tr.y[i];
        }
        for (let t = 0; t < rightTraces.length; t++) {
            const tr = rightTraces[t];
            if (tr && tr.name && tr.y && !(tr.name in row)) row[tr.name] = tr.y[i];
        }
        rows[i] = row;
    }
    return rows;
};

// --- LTTB (Largest-Triangle-Three-Buckets) Downsampling Algorithm ---
function downsampleLTTB(xData, yData, maxPoints = 2000) {
    if (!xData || !yData || xData.length <= maxPoints || maxPoints < 3) {
        const origIndices = new Array(xData.length);
        for (let i = 0; i < xData.length; i++) origIndices[i] = i;
        return { x: xData, y: yData, indices: origIndices };
    }

    const dataLength = xData.length;
    const sampledX = new Array(maxPoints);
    const sampledY = new Array(maxPoints);
    const sampledIndices = new Array(maxPoints);

    sampledX[0] = xData[0];
    sampledY[0] = yData[0];
    sampledIndices[0] = 0;

    const bucketSize = (dataLength - 2) / (maxPoints - 2);
    let a = 0;

    for (let i = 0; i < maxPoints - 2; i++) {
        let avgX = 0;
        let avgY = 0;
        const avgRangeStart = Math.floor((i + 1) * bucketSize) + 1;
        const avgRangeEnd = Math.min(Math.floor((i + 2) * bucketSize) + 1, dataLength);
        const avgRangeLength = avgRangeEnd - avgRangeStart;

        if (avgRangeLength > 0) {
            for (let j = avgRangeStart; j < avgRangeEnd; j++) {
                avgX += Number(xData[j]) || 0;
                avgY += Number(yData[j]) || 0;
            }
            avgX /= avgRangeLength;
            avgY /= avgRangeLength;
        }

        const rangeOffs = Math.floor(i * bucketSize) + 1;
        const rangeTo = Math.floor((i + 1) * bucketSize) + 1;

        const pointAX = Number(xData[a]) || 0;
        const pointAY = Number(yData[a]) || 0;

        let maxArea = -1;
        let maxAreaPoint = rangeOffs;

        for (let j = rangeOffs; j < rangeTo; j++) {
            const pointJX = Number(xData[j]) || 0;
            const pointJY = Number(yData[j]) || 0;

            const area = Math.abs(
                (pointAX - avgX) * (pointJY - pointAY) -
                (pointAX - pointJX) * (avgY - pointAY)
            ) * 0.5;

            if (area > maxArea) {
                maxArea = area;
                maxAreaPoint = j;
            }
        }

        sampledX[i + 1] = xData[maxAreaPoint];
        sampledY[i + 1] = yData[maxAreaPoint];
        sampledIndices[i + 1] = maxAreaPoint;
        a = maxAreaPoint;
    }

    sampledX[maxPoints - 1] = xData[dataLength - 1];
    sampledY[maxPoints - 1] = yData[dataLength - 1];
    sampledIndices[maxPoints - 1] = dataLength - 1;

    return { x: sampledX, y: sampledY, indices: sampledIndices };
}

function findClosestIndex(arr, val) {
    if (!arr || !arr.length) return 0;
    let low = 0, high = arr.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (arr[mid] === val) return mid;
        if (arr[mid] < val) low = mid + 1;
        else high = mid - 1;
    }
    if (low >= arr.length) return arr.length - 1;
    if (high < 0) return 0;
    return (Math.abs(arr[low] - val) < Math.abs(arr[high] - val)) ? low : high;
}

function onPhasesToggleChanged(plotId) {
    const phasesToggle = document.getElementById(`showPhases-${plotId}`);
    const bandsToggle = document.getElementById(`showBands-${plotId}`);
    if (phasesToggle && bandsToggle) {
        if (phasesToggle.checked) {
            bandsToggle.checked = false;
        } else {
            bandsToggle.checked = true;
        }
    }
    renderPlotlyChart(plotId, AppState.lastAnalysisResponse || {});
}

function onBandsToggleChanged(plotId) {
    const phasesToggle = document.getElementById(`showPhases-${plotId}`);
    const bandsToggle = document.getElementById(`showBands-${plotId}`);
    if (bandsToggle && phasesToggle) {
        if (bandsToggle.checked) {
            phasesToggle.checked = false;
        }
    }
    renderPlotlyChart(plotId, AppState.lastAnalysisResponse || {});
}

function onTimeUnitToggleChanged(plotId) {
    const isSeconds = !!document.getElementById(`timeUnitSec-${plotId}`)?.checked;
    AppState.ui.isSeconds = isSeconds;
    const graphDiv = document.getElementById(`flightGraph-${plotId}`);

    // If currently zoomed, convert the range between minutes and seconds
    if (graphDiv && graphDiv.layout && graphDiv.layout.xaxis && graphDiv.layout.xaxis.range) {
        const curRange = graphDiv.layout.xaxis.range;
        if (graphDiv.layout.xaxis.autorange !== true && Array.isArray(curRange) && curRange.length === 2) {
            if (isSeconds) {
                graphDiv._savedXRange = [curRange[0] * 60, curRange[1] * 60];
            } else {
                graphDiv._savedXRange = [curRange[0] / 60, curRange[1] / 60];
            }
        }
    }
    renderPlotlyChart(plotId, AppState.lastAnalysisResponse || {});
}

window.onPhasesToggleChanged = onPhasesToggleChanged;
window.onBandsToggleChanged = onBandsToggleChanged;
window.onTimeUnitToggleChanged = onTimeUnitToggleChanged;

function renderPlotlyChart(plotId, data) {
    const graphDiv = document.getElementById(`flightGraph-${plotId}`);
    if (!graphDiv) return;

    const isSplit = document.getElementById(`splitAxis-${plotId}`)?.checked;
    const showBands = document.getElementById(`showBands-${plotId}`)?.checked;
    const showPhases = document.getElementById(`showPhases-${plotId}`)?.checked;
    const isSeconds = !!document.getElementById(`timeUnitSec-${plotId}`)?.checked;
    const leftSignal = document.querySelector(`.left-signal-select[data-plot-id="${plotId}"]`)?.value || '';
    const rightSignal = document.querySelector(`.right-signal-select[data-plot-id="${plotId}"]`)?.value || '';

    // Helper to add a 5% margin to the bounds so the lines don't hug the edges
    const padRange = (min, max) => {
        if (min === Infinity || max === -Infinity) return [0, 100]; // Safe fallback
        if (min === max) return [min - 10, max + 10]; // Flatline trace fallback
        const diff = max - min;
        return [min - (diff * 0.05), max + (diff * 0.05)];
    };

    const plotData = data?.plot_data || AppState.currentPlotData;
    if (!plotData || !plotData.left_traces || !plotData.right_traces) return;

    if (!AppState.currentPlotData) {
        AppState.currentPlotData = plotData;
    } else if (data?.plot_data) {
        Object.assign(AppState.currentPlotData, data.plot_data);
    }

    let effectiveX = plotData.x;
    if (isSeconds) {
        if (plotData.x_sec && plotData.x_sec.length === plotData.x.length) {
            effectiveX = plotData.x_sec;
        } else {
            if (!plotData._x_sec || plotData._x_sec.length !== plotData.x.length) {
                const raw = AppState.rawData;
                if (raw && raw.length === plotData.x.length && raw[0]['Session Time'] !== undefined) {
                    plotData._x_sec = raw.map(r => parseFloat(r['Session Time']) || 0);
                } else {
                    plotData._x_sec = plotData.x.map(m => Number((m * 60).toFixed(1)));
                }
            }
            effectiveX = plotData._x_sec;
        }
    }

    const traces = [];
    // Colors: Blues/Greens for the Left Axis, Reds/Oranges/Pinks for the Right Axis
    const colorsLeft = ['#0d6efd', '#0dcaf0', '#198754', '#20c997'];
    const colorsRight = ['#dc3545', '#fd7e14', '#ffc107', '#d63384'];

    // Map Left Traces
    let leftMin = Infinity, leftMax = -Infinity;
    (plotData.left_traces || []).forEach((traceData, idx) => {
        const yData = traceData.y || [];
        const len = yData.length;
        for (let i = 0; i < len; i++) {
            const val = parseFloat(yData[i]);
            if (val === val) {
                if (val < leftMin) leftMin = val;
                if (val > leftMax) leftMax = val;
            }
        }
        const sampled = downsampleLTTB(effectiveX, yData, 2000);
        traces.push({
            x: sampled.x, y: sampled.y, name: traceData.name,
            customdata: sampled.indices,
            hovertemplate: '%{fullData.name}: %{y:,}<extra></extra>',
            type: 'scattergl', mode: 'lines+markers',
            marker: { size: 1, opacity: 0 },
            line: { color: colorsLeft[idx % colorsLeft.length] }
        });
    });

    // Map Right Traces
    let rightMin = Infinity, rightMax = -Infinity;
    (plotData.right_traces || []).forEach((traceData, idx) => {
        const yData = traceData.y || [];
        const len = yData.length;
        for (let i = 0; i < len; i++) {
            const val = parseFloat(yData[i]);
            if (val === val) {
                if (val < rightMin) rightMin = val;
                if (val > rightMax) rightMax = val;
            }
        }
        const sampled = downsampleLTTB(effectiveX, yData, 2000);
        traces.push({
            x: sampled.x, y: sampled.y, name: traceData.name,
            customdata: sampled.indices,
            hovertemplate: '%{fullData.name}: %{y:,}<extra></extra>',
            type: 'scattergl', mode: 'lines+markers',
            marker: { size: 1, opacity: 0 },
            line: { color: colorsRight[idx % colorsRight.length] },
            yaxis: 'y2'
        });
    });

    const leftRange = padRange(leftMin, leftMax);
    const rightRange = padRange(rightMin, rightMax);

    let plotShapes = [];
    let plotAnnotations = [];

    let layout = {
            title: false,
            xaxis: {
                title: isSeconds ? 'Session Time (seconds)' : 'Session Time (minutes)',
                ticksuffix: isSeconds ? ' s' : ' min',
                gridcolor: '#f0f0f0',
                // Add native spikelines to ensure the vertical line ALWAYS draws
                showspikes: true,
                spikemode: 'across',
                spikedash: 'dot',
                spikethickness: 1,
                spikecolor: '#888',
                anchor: isSplit ? 'free' : 'y',
                position: 0
            },
            yaxis: {
                title: data.plot_data.left_name,
                titlefont: { color: '#0d6efd' }, tickfont: { color: '#0d6efd' },
                gridcolor: '#f0f0f0',
                // If split, top plot takes 55% to 100%. Otherwise, full height.
                domain: isSplit ? [0.55, 1] : [0, 1],
                range: leftRange,      // Assign strict data boundaries
                autorange: false
            },
            yaxis2: {
                title: data.plot_data.right_name,
                titlefont: { color: '#dc3545' }, tickfont: { color: '#dc3545' },

                // If split: bottom plot takes 0% to 45%. Side is left, no overlaying.
                // If combined: overlapping 'y', side is right.
                domain: isSplit ? [0, 0.45] : [0, 1],
                overlaying: isSplit ? undefined : 'y',
                side: isSplit ? 'left' : 'right',
                gridcolor: isSplit ? '#f0f0f0' : 'transparent',
                anchor: 'x', // Ensures it stays bound to the main time axis
                range: rightRange,     // Assign strict data boundaries
                autorange: false
            },
            hovermode: (document.getElementById(`selectionMode-${plotId}`)?.checked) ? false : 'x unified',
            dragmode: (document.getElementById(`selectionMode-${plotId}`)?.checked) ? 'select' : 'zoom',
            selectdirection: (document.getElementById(`selectionMode-${plotId}`)?.checked) ? 'h' : undefined,
            margin: { l: 60, r: 60, t: 30, b: 40 },
            legend: { orientation: "h", y: -0.15 },
            template: 'plotly_dark'
        };

    if (showPhases) {
        const phaseIntervals = AppState.lastAnalysisResponse?.stats?.phase_intervals || [];
        const PHASE_COLORS = {
            'Taxi': 'rgba(108, 117, 125, 0.22)',
            'Climb': 'rgba(13, 110, 253, 0.22)',
            'Cruise': 'rgba(25, 135, 84, 0.22)',
            'Descent': 'rgba(255, 193, 7, 0.25)'
        };
        const PHASE_BORDER_COLORS = {
            'Taxi': '#6c757d',
            'Climb': '#0d6efd',
            'Cruise': '#198754',
            'Descent': '#ffc107'
        };

        phaseIntervals.forEach(interval => {
            const fillColor = PHASE_COLORS[interval.phase] || 'rgba(108, 117, 125, 0.18)';
            const borderColor = PHASE_BORDER_COLORS[interval.phase] || '#6c757d';

            const startX = isSeconds ? interval.start * 60 : interval.start;
            const endX = isSeconds ? interval.end * 60 : interval.end;

            plotShapes.push({
                type: 'rect',
                xref: 'x',
                yref: 'paper',
                x0: startX,
                x1: endX,
                y0: 0,
                y1: 1,
                fillcolor: fillColor,
                line: { color: borderColor, width: 1, dash: 'dot' },
                layer: 'below'
            });

            const dur = endX - startX;
            const minDur = isSeconds ? 30 : 0.5;
            if (dur >= minDur) {
                plotAnnotations.push({
                    x: (startX + endX) / 2,
                    y: 0.98,
                    yref: 'paper',
                    text: interval.phase,
                    showarrow: false,
                    font: { size: 11, color: '#ffffff', weight: 'bold' },
                    bgcolor: borderColor,
                    bordercolor: borderColor,
                    borderwidth: 1,
                    borderpad: 3
                });
            }
        });
    } else if (showBands) {
        const leftShapes = generateBandShapes(leftSignal, 'y');
        const rightShapes = generateBandShapes(rightSignal, 'y2');
        plotShapes = [...leftShapes, ...rightShapes];
    }

    layout.shapes = plotShapes;
    if (plotAnnotations.length > 0) {
        layout.annotations = plotAnnotations;
    }

    if (graphDiv._savedXRange) {
        layout.xaxis.range = graphDiv._savedXRange;
        layout.xaxis.autorange = false;
        delete graphDiv._savedXRange;
    } else if (graphDiv._isSecondsMode !== undefined && graphDiv._isSecondsMode !== isSeconds) {
        if (graphDiv.layout?.xaxis?.range && graphDiv.layout.xaxis.autorange !== true) {
            const curR = graphDiv.layout.xaxis.range;
            layout.xaxis.range = isSeconds ? [curR[0] * 60, curR[1] * 60] : [curR[0] / 60, curR[1] / 60];
            layout.xaxis.autorange = false;
        }
    }
    graphDiv._isSecondsMode = isSeconds;

    // Use .react() for much faster updates than .newPlot()
    Plotly.react(graphDiv, traces, layout, {responsive: true, doubleClick: false});

    graphDiv._homeLeftRange = [...leftRange];
    graphDiv._homeRightRange = [...rightRange];
    graphDiv._isSplitMode = isSplit;

    // 1. Remove all previous listeners to prevent stacking
    graphDiv.removeAllListeners('plotly_doubleclick');
    graphDiv.removeAllListeners('plotly_selected');

    graphDiv.on('plotly_selected', function(eventData) {
        if (typeof handlePlotSelected === 'function') {
            handlePlotSelected(plotId, eventData);
        }
    });

    graphDiv.on('plotly_doubleclick', function() {
        console.log("Resetting chart to:", graphDiv._homeLeftRange, graphDiv._homeRightRange);
        if (document.getElementById(`selectionMode-${plotId}`)?.checked) {
            if (typeof clearActiveSelection === 'function') clearActiveSelection();
        }

        const resetUpdate = {
            'xaxis.autorange': true,
            'yaxis.range': graphDiv._homeLeftRange,
            'yaxis2.range': graphDiv._homeRightRange,
            'yaxis.autorange': false,
            'yaxis2.autorange': false
        };

        // Re-apply split logic if necessary
        if (graphDiv._isSplitMode) {
            resetUpdate['yaxis.domain'] = [0.55, 1];
            resetUpdate['yaxis2.domain'] = [0, 0.45];
        }

        Plotly.relayout(graphDiv, resetUpdate);
    });

    if (document.getElementById(`selectionMode-${plotId}`)?.checked) {
        setupPlotSelectionHandlers(plotId);
    }

    if (window._crosshairX !== null && window._crosshairX !== undefined) {
        updateCrosshairs(window._crosshairX);
    }

    graphDiv.on('plotly_hover', function(eventdata) {
        // CRITICAL FIX: If this event was triggered by our code (no mouse event), ignore it.
        if (window._isChartUpdating) return;

        // This prevents the infinite loop that breaks the tooltips.
        if (!eventdata || !eventdata.event) return;

        if (!eventdata.points || eventdata.points.length === 0) return;
        const pt = eventdata.points[0];

        // Resolve exact raw telemetry index from customdata or x-value lookup
        let idx = (pt.customdata !== undefined && pt.customdata !== null) ? pt.customdata : pt.pointIndex;
        if (typeof idx !== 'number' || idx >= (AppState.currentPlotData?.x?.length || 0)) {
            idx = findClosestIndex(AppState.currentPlotData?.x, pt.x);
        }

        const pitchArr = AppState.currentPlotData?.pitch || [];
        const rollArr = AppState.currentPlotData?.roll || [];
        const headingArr = AppState.currentPlotData?.heading || [];
        const airspeed = AppState.currentPlotData.airspeed || [];
        const altitude = AppState.currentPlotData.altitude || [];
        const verticalSpeed = AppState.currentPlotData.vertical_speed || [];
        const rpm = AppState.currentPlotData.rpm || [];
        const map = AppState.currentPlotData.map_data || [];
        const power = AppState.currentPlotData.percent_power || [];
        const fuelFlow = AppState.currentPlotData.fuel_flow || [];
        const mpg = AppState.currentPlotData.mpg || [];

        if (pitchArr.length && rollArr.length && headingArr.length && idx !== undefined) {
            document.getElementById('attPitch').innerText =
                (pitchArr[idx] !== undefined ? Number(pitchArr[idx]).toFixed(1) : '--') + ' °';
            document.getElementById('attRoll').innerText =
                (rollArr[idx] !== undefined ? Number(rollArr[idx]).toFixed(1) : '--') + ' °';
            document.getElementById('attHeading').innerText =
                (headingArr[idx] !== undefined ? Number(headingArr[idx]).toFixed(1) : '--') + ' °';
            document.getElementById('attAirspeed').innerText =
                (airspeed[idx] !== undefined ? Number(airspeed[idx]).toFixed(1) : '--')  + ' kts';
            document.getElementById('attAltitude').innerText =
                (altitude[idx] !== undefined ? Number(altitude[idx]).toFixed(0) : "--") + ' ft';
            document.getElementById('attVerticalSpeed').innerText =
                (verticalSpeed[idx] !== undefined ? Number(verticalSpeed[idx]).toFixed(0) : "--") + ' fpm';
            document.getElementById('attRpm').innerText =
                (rpm[idx] !== undefined ? Number(rpm[idx]).toFixed(1) : "--");
            document.getElementById('attMap').innerText =
                (map[idx] !== undefined ? Number(map[idx]).toFixed(1) : "--");
            document.getElementById('attPower').innerText =
                (power[idx] !== undefined ? Number(power[idx]).toFixed(1) : "--") + ' %';
            document.getElementById('attFuelFlow').innerText =
                (fuelFlow[idx] !== undefined ? Number(fuelFlow[idx]).toFixed(1) : "--") + ' gph';
            document.getElementById('attMpg').innerText =
                (mpg[idx] !== undefined ? Number(mpg[idx]).toFixed(1) : "--");
        }

        // --- Drive 3D Model Rotation and Position ---
        if (window.updateAircraft3D && idx !== undefined) {
            const pitchVal = pitchArr[idx] || 0;
            const rollVal = rollArr[idx] || 0;
            const headingVal = headingArr[idx] || 0;
            const magVar = AppState.currentPlotData.mag_variance?.[idx] || -13;
            const trueHeading = headingVal - magVar;

            const lat = AppState.map.data.lat ? AppState.map.data.lat[idx] : 0;
            const lon = AppState.map.data.lon ? AppState.map.data.lon[idx] : 0;
            const alt = AppState.map.data.alt ? AppState.map.data.alt[idx] : 0;

            window.updateAircraft3D(pitchVal, rollVal, trueHeading, lat, lon, alt);
        }

        // DIRECT INDEX MATCH FOR MAP MARKER
        if (idx !== undefined && AppState.map.data?.lat && AppState.map.data?.lon) {
            const mapLat = AppState.map.data.lat[idx];
            const mapLon = AppState.map.data.lon[idx];

            if (mapLat !== undefined && mapLon !== undefined) {
                const mapDiv = document.getElementById('mapGraph');

                if (mapDiv && mapDiv.data && mapDiv.data.length > 0) {
                    let aircraftIndex = window._mapMarkerTraceIndex || 0;

                    if (mapDiv.data[aircraftIndex]) {
                        Plotly.restyle('mapGraph', {
                            lat: [[mapLat]],
                            lon: [[mapLon]]
                        }, [aircraftIndex]).catch(e => {
                            console.debug("Async marker update skipped during transition.");
                        });
                    }

                    if (AppState.map.followAircraft && !AppState.map.isMapPanning) {
                        AppState.map.isMapPanning = true;

                        Plotly.relayout('mapGraph', {
                            'mapbox.center.lat': mapLat,
                            'mapbox.center.lon': mapLon
                        }).catch(e => {
                            console.debug("Async map pan skipped during transition.");
                        });

                        setTimeout(() => { AppState.map.isMapPanning = false; }, 50);
                    }
                }

                const scrubber = document.getElementById('mapScrubber');
                if (scrubber) scrubber.value = idx;
            }
        }

        // Sync other plots using exact x coordinate
        AppState.playback.index = idx;
        if (pt.x !== undefined) {
            syncTooltips(pt.x, graphDiv.id);
        }
    });
    graphDiv.on('plotly_unhover', function(eventdata) {
        // CRITICAL FIX: Ignore programmatic unhovers
        if (eventdata && !eventdata.event) return;

        clearTooltips(graphDiv.id);
    });
}

function updateGlobalUI(data) {
    // Render Map
    renderMap(data);

    window._isShockCoolingHighlighted = false;

    // Update Text Stats
    document.getElementById('statFlightId').innerText = `Flight: ${data.stats.flight_id}`;
    
    const s = data.stats || {};
    AppState.currentFlightStats = s;
    const shockCooling = s.max_shock_cooling !== undefined ? s.max_shock_cooling : 0;
    const peakCyl = s.shock_cooling_cyl && s.shock_cooling_cyl !== 'N/A' ? s.shock_cooling_cyl : '';
    const shockText = `${shockCooling} °F/min${peakCyl ? ' (' + peakCyl + ')' : ''}`;
    const shockBadge = shockCooling > 50 
        ? `<span class="badge bg-danger shadow-sm" style="cursor: pointer;" onclick="highlightShockCoolingPeak()" title="Click to zoom & highlight peak on chart">${shockText} 🔍</span>`
        : `<span class="badge bg-success shadow-sm" style="cursor: pointer;" onclick="highlightShockCoolingPeak()" title="Click to zoom & highlight peak on chart">${shockText} 🔍</span>`;

    const windAloft = (s.wind_speed_kts !== "N/A" && s.wind_speed_kts !== undefined)
        ? `${s.wind_speed_kts} kts @ ${s.wind_dir_deg}° (<span class="fw-bold text-body-emphasis">Headwind:</span> ${s.headwind_kts} kts, <span class="fw-bold text-body-emphasis">X-Wind:</span> ${s.crosswind_kts} kts)`
        : 'N/A';

    const costVal = typeof s.actual_cost_per_hour === 'number' ? s.actual_cost_per_hour.toFixed(2) : '0.00';
    const fuelCostVal = typeof s.total_fuel === 'number' && typeof s.current_fuel_price === 'number' ? (s.total_fuel * s.current_fuel_price).toFixed(2) : '0.00';
    const distVal = typeof s.distance_traveled === 'number' ? s.distance_traveled.toFixed(1) : '0.0';
    const distNmVal = typeof s.distance_traveled === 'number' ? (s.distance_traveled / 1.15078).toFixed(1) : '0.0';

    document.getElementById('statsList').innerHTML = `
        <!-- General & Fuel Performance -->
        <div class="col-12"><div class="fw-bold text-primary border-bottom pb-1 mb-2 small"><i class="bi bi-speedometer2"></i> Flight & Fuel Performance</div></div>
        <div class="col-12 mb-2">
            <div class="row g-2">
                <div class="col-6 col-sm-4 col-md-3 col-xl mb-1">
                    <div class="analyzer-stat-box" title="Duration (Trip Cost)">
                        <div class="analyzer-stat-label">Duration (Cost)</div>
                        <div class="analyzer-stat-value">${s.duration_min || 0}m <span class="text-muted fw-normal" style="font-size: 0.75rem;">($${costVal})</span></div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-3 col-xl mb-1">
                    <div class="analyzer-stat-box" title="Total Fuel">
                        <div class="analyzer-stat-label">Total Fuel</div>
                        <div class="analyzer-stat-value">${s.total_fuel || 0} gal <span class="text-muted fw-normal" style="font-size: 0.75rem;">($${fuelCostVal})</span></div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-3 col-xl mb-1">
                    <div class="analyzer-stat-box" title="Avg Fuel Flow">
                        <div class="analyzer-stat-label">Avg Fuel Flow</div>
                        <div class="analyzer-stat-value">${s.avg_fuel_flow || 0} GPH</div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-3 col-xl mb-1">
                    <div class="analyzer-stat-box" title="Overall Average MPG = total distance (nm) / total fuel">
                        <div class="analyzer-stat-label">Avg MPG</div>
                        <div class="analyzer-stat-value text-success">${s.avg_mpg || 'N/A'} <span class="text-body-secondary fw-normal" style="font-size: 0.72rem;">nm/g</span></div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-3 col-xl mb-1">
                    <div class="analyzer-stat-box" title="Average MPG during climb, cruise, and descent combined (excluding taxi)">
                        <div class="analyzer-stat-label">Climb/Crz/Dsc</div>
                        <div class="analyzer-stat-value text-success">${s.avg_climb_cruise_descent_mpg !== undefined && s.avg_climb_cruise_descent_mpg !== 0 ? s.avg_climb_cruise_descent_mpg : (s.avg_flight_mpg || 'N/A')} <span class="text-body-secondary fw-normal" style="font-size: 0.72rem;">nm/g</span></div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-3 col-xl mb-1">
                    <div class="analyzer-stat-box" title="Distance Traveled">
                        <div class="analyzer-stat-label">Distance</div>
                        <div class="analyzer-stat-value">${distVal} mi <span class="text-muted fw-normal" style="font-size: 0.75rem;">(${distNmVal} nm)</span></div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-3 col-xl mb-1">
                    <div class="analyzer-stat-box" title="Avg Speed">
                        <div class="analyzer-stat-label">Avg Speed</div>
                        <div class="analyzer-stat-value text-success">${s.avg_speed_mph || 0} mph</div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-3 col-xl mb-1">
                    <div class="analyzer-stat-box" title="Average ground speed during cruise (${s.avg_cruise_speed_mph || 0} mph) and descent (${s.avg_descent_speed_mph || 0} mph)">
                        <div class="analyzer-stat-label">Cruise &amp; Descent</div>
                        <div class="analyzer-stat-value text-success">${s.avg_cruise_descent_speed_mph !== undefined ? s.avg_cruise_descent_speed_mph : 0} mph</div>
                    </div>
                </div>
            </div>
        </div>

        <!-- Engine Thermal & Health -->
        <div class="col-12 mt-1"><div class="fw-bold text-danger border-bottom pb-1 mb-2 small"><i class="bi bi-thermometer-high"></i> Engine Thermal Health</div></div>
        <div class="col-12 mb-2">
            <div class="row g-2">
                <div class="col-6 col-sm-4 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box" title="Max Shock Cooling">
                        <div class="analyzer-stat-label">Shock Cooling</div>
                        <div class="analyzer-stat-value">${shockBadge}</div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box" title="Cruise CHT Spread">
                        <div class="analyzer-stat-label">Cruise CHT Spread</div>
                        <div class="analyzer-stat-value">${s.cht_spread !== undefined ? s.cht_spread + ' °F' : 'N/A'}</div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box" title="Max CHT / RPM">
                        <div class="analyzer-stat-label">Max CHT / RPM</div>
                        <div class="analyzer-stat-value">
                            <span style="${s.max_cht > 430 ? 'color: red; font-weight: bold;' : s.max_cht >= 410 ? 'color: orange; font-weight: bold;' : 'color: green;'}">${s.max_cht || '--'}°F</span> / 
                            <span style="${s.max_rpm > 2700 ? 'color: red; font-weight: bold;' : s.max_rpm >= 2600 ? 'color: orange;' : 'color: green;'}">${s.max_rpm || '--'}</span>
                        </div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box" title="Time CHT > 410°F">
                        <div class="analyzer-stat-label">Time CHT &gt; 410°F</div>
                        <div class="analyzer-stat-value">${s.above_410_min !== undefined ? s.above_410_min + ' min' : '0 min'}</div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box" title="Max Oil Temp">
                        <div class="analyzer-stat-label">Max Oil Temp</div>
                        <div class="analyzer-stat-value">${(s.max_oil_temp !== undefined && s.max_oil_temp !== 'N/A') ? (s.max_oil_temp + ' °F' + (s.avg_oil_temp !== undefined && s.avg_oil_temp !== 'N/A' ? ' (' + s.avg_oil_temp + '°)' : '')) : 'N/A'}</div>
                    </div>
                </div>
                <div class="col-6 col-sm-4 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box" title="Min Oil Pressure">
                        <div class="analyzer-stat-label">Min Oil Press</div>
                        <div class="analyzer-stat-value">${s.min_oil_press !== undefined && s.min_oil_press !== 'N/A' ? s.min_oil_press + ' PSI' : 'N/A'}</div>
                    </div>
                </div>
            </div>
        </div>

        <!-- Flight Phases & Dynamics -->
        <div class="col-12 mt-1"><div class="fw-bold text-info border-bottom pb-1 mb-2 small"><i class="bi bi-compass"></i> Flight Phases & Dynamics</div></div>
        <div class="col-12 mb-2">
            <div class="row g-2">
                <div class="col-6 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box">
                        <div class="analyzer-stat-label">Phase Breakdown</div>
                        <div class="analyzer-stat-value" style="font-size: 0.8rem; line-height: 1.35; font-weight: normal;">
                            <div><span class="fw-bold text-body-emphasis">Taxi:</span> ${s.taxi_min || 0}m</div>
                            <div><span class="fw-bold text-body-emphasis">Climb:</span> ${s.climb_min || 0}m</div>
                            <div><span class="fw-bold text-body-emphasis">Cruise:</span> ${s.cruise_min || 0}m${s.avg_cruise_speed_mph ? ` <span class="text-muted extra-small">(${s.avg_cruise_speed_mph} mph)</span>` : ''}</div>
                            <div><span class="fw-bold text-body-emphasis">Descent:</span> ${s.descent_min || 0}m${s.avg_descent_speed_mph ? ` <span class="text-muted extra-small">(${s.avg_descent_speed_mph} mph)</span>` : ''}</div>
                            ${s.avg_climb_cruise_descent_mpg ? `<div><span class="fw-bold text-body-emphasis">Flight MPG:</span> ${s.avg_climb_cruise_descent_mpg} <span class="text-muted extra-small">nm/g</span></div>` : ''}
                        </div>
                    </div>
                </div>
                <div class="col-6 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box">
                        <div class="analyzer-stat-label">Landings Detected</div>
                        <div class="analyzer-stat-value mt-1">
                            <span class="badge bg-info text-dark">${s.landing_count || 1} Landings</span>
                        </div>
                    </div>
                </div>
                <div class="col-6 col-md-4 col-xl-2 mb-1">
                    <div class="analyzer-stat-box">
                        <div class="analyzer-stat-label">Climb Gradient</div>
                        <div class="analyzer-stat-value mt-1">
                            ${s.climb_gradient_ft_nm ? s.climb_gradient_ft_nm + ' ft/NM' : 'N/A'}
                        </div>
                    </div>
                </div>
                <div class="col-6 col-md-4 col-xl-3 mb-1">
                    <div class="analyzer-stat-box">
                        <div class="analyzer-stat-label">Wind Aloft (Cruise)</div>
                        <div class="analyzer-stat-value" style="font-size: 0.8rem; line-height: 1.35; font-weight: normal;">
                            <div>${s.wind_speed_kts !== "N/A" && s.wind_speed_kts !== undefined ? `${s.wind_speed_kts} kts @ ${s.wind_dir_deg}°` : 'N/A'}</div>
                            ${s.wind_speed_kts !== "N/A" && s.wind_speed_kts !== undefined ? `
                            <div><span class="fw-bold text-body-emphasis">${s.headwind_kts < 0 ? 'Tailwind:' : 'Headwind:'}</span> ${Math.abs(s.headwind_kts)} kts</div>
                            <div><span class="fw-bold text-body-emphasis">X-Wind:</span> ${s.crosswind_kts} kts</div>
                            ` : ''}
                        </div>
                    </div>
                </div>
                <div class="col-6 col-md-4 col-xl-3 mb-1">
                    <div class="analyzer-stat-box">
                        <div class="analyzer-stat-label">G-Load / Max Bank</div>
                        <div class="analyzer-stat-value" style="font-size: 0.8rem; line-height: 1.35; font-weight: normal;">
                            <div><span class="fw-bold text-body-emphasis">G-Load:</span> ${s.peak_pos_g !== 'N/A' && s.peak_pos_g !== undefined ? '+' + s.peak_pos_g + 'G / ' + s.peak_neg_g + 'G' : 'N/A'}</div>
                            <div><span class="fw-bold text-body-emphasis">Max Bank:</span> ${s.max_bank_deg !== 'N/A' && s.max_bank_deg !== undefined ? s.max_bank_deg + '°' : 'N/A'}</div>
                            ${s.max_bank_deg !== 'N/A' && s.max_bank_deg !== undefined ? `
                            <div><span class="fw-bold text-body-emphasis">Left Bank:</span> ${s.max_left_bank_deg || '--'}°</div>
                            <div><span class="fw-bold text-body-emphasis">Right Bank:</span> ${s.max_right_bank_deg || '--'}°</div>
                            ` : ''}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;

    window.lastSavedCalibrations = s.saved_calibrations || [];
    if (window.renderSavedAirspeedCalibrations) {
        window.renderSavedAirspeedCalibrations(window.lastSavedCalibrations);
    }

    // Always show the aircraft card once analysis runs
    document.getElementById('aircraftDataCard').classList.remove('d-none');
    document.getElementById('aircraftDataPlaceholder').classList.add('d-none');

    const pitch = data.plot_data?.pitch || [];
    const roll = data.plot_data?.roll || [];
    const heading = data.plot_data?.heading || [];

    const idx = Math.max(0, pitch.length - 1);

    document.getElementById('attPitch').innerText =
        (pitch[idx] !== undefined ? Number(pitch[idx]).toFixed(1) : '--') + ' °';

    document.getElementById('attRoll').innerText =
        (roll[idx] !== undefined ? Number(roll[idx]).toFixed(1) : '--') + ' °';

    document.getElementById('attHeading').innerText =
        (heading[idx] !== undefined ? Number(heading[idx]).toFixed(1) : '--') + ' °';

    // --- ALWAYS initialize 3D viewer if not already initialized ---
    if (window.init3DViewer) {
        window.init3DViewer();
    }

    document.getElementById('aircraftDataCard').classList.remove('d-none');
}

function renderPlotFilters(plotId) {
    const card = document.getElementById(`plotCard-${plotId}`);
    if (!card) return;

    const list = card.querySelector('.filter-list');
    list.innerHTML = '';

    const filters = AppState.ui.filters[plotId] || [];

    filters.forEach((f, idx) => {
        const li = document.createElement('li');
        li.className = "list-group-item d-flex justify-content-between align-items-center p-1";
        li.innerHTML = `
            <span>${f.signal} ${f.op} ${f.value}</span>
            <button class="btn btn-sm btn-outline-danger" onclick="removePlotFilter(${plotId}, ${idx})">✖</button>
        `;
        list.appendChild(li);
    });
}

function removePlotFilter(plotId, index) {
    AppState.ui.filters[plotId].splice(index, 1);
    renderPlotFilters(plotId);
    triggerAnalysis(plotId);
}

function plotXY() {
    const graphDiv = document.getElementById('xyGraph');
    const loader = document.getElementById('xyLoader');
    const hideLoader = () => {
        if (loader) loader.classList.add('d-none');
    };

    if (!AppState.file.currentName) {
        hideLoader();
        if (graphDiv) {
            graphDiv.innerHTML = '<div class="d-flex align-items-center justify-content-center h-100 text-muted small">Please select or load a flight to view XY plot.</div>';
        }
        return;
    }

    const xSelect = document.getElementById('xyXSelect');
    const ySelect = document.getElementById('xyYSelect');
    if (!xSelect || !ySelect) {
        hideLoader();
        return;
    }

    const xSignal = xSelect.value;
    const ySignal = ySelect.value;
    if (!xSignal || !ySignal) {
        hideLoader();
        return;
    }

    const tempUnit = 'F';
    const overlay = document.getElementById('xyOverlayToggle')?.checked;

    if (loader) {
        loader.classList.remove('d-none');
    }

    const requestData = (filters) => {
        const formData = new FormData();
        formData.append('saved_filename', AppState.file.currentName);
        formData.append('left_signal', xSignal);
        formData.append('right_signal', ySignal);
        formData.append('temp_unit', tempUnit);
        formData.append('only_traces', 'true');
        formData.append('filters', JSON.stringify(filters || []));

        return fetch('/api/analyze_flight', { method: 'POST', body: formData })
            .then(r => r.json());
    };

    const renderPlot = (rawData, filteredData) => {
        const traces = [];

        const getSeries = (traceObj) => {
            if (!traceObj || !Array.isArray(traceObj.y)) return [];
            return traceObj.y;
        };

        const leftFiltered = filteredData?.plot_data?.left_traces || [];
        const rightFiltered = filteredData?.plot_data?.right_traces || [];

        if (leftFiltered.length === 0 || rightFiltered.length === 0) {
            hideLoader();
            if (graphDiv) {
                graphDiv.innerHTML = `<div class="d-flex align-items-center justify-content-center h-100 text-muted small">No data available for "${xSignal}" vs "${ySignal}".</div>`;
            }
            return;
        }

        if (overlay && rawData) {
            const leftRaw = rawData?.plot_data?.left_traces || [];
            const rightRaw = rawData?.plot_data?.right_traces || [];

            const rx = getSeries(leftRaw[0]);
            const ry = getSeries(rightRaw[0]);

            if (rx.length > 0 && ry.length > 0) {
                traces.push({
                    x: rx,
                    y: ry,
                    mode: 'markers',
                    type: 'scatter',
                    name: 'Raw (' + (leftRaw[0]?.name || xSignal) + ')',
                    marker: { size: 4, color: 'rgba(150,150,150,0.45)' }
                });
            }

            const fx = getSeries(leftFiltered[0]);
            const fy = getSeries(rightFiltered[0]);

            if (fx.length > 0 && fy.length > 0) {
                traces.push({
                    x: fx,
                    y: fy,
                    mode: 'markers',
                    type: 'scatter',
                    name: 'Filtered (' + (leftFiltered[0]?.name || xSignal) + ')',
                    marker: { size: 5, color: '#0d6efd' }
                });
            }
        } else {
            const fx = getSeries(leftFiltered[0]);
            const fy = getSeries(rightFiltered[0]);

            if (fx.length > 0 && fy.length > 0) {
                traces.push({
                    x: fx,
                    y: fy,
                    mode: 'markers',
                    type: 'scatter',
                    name: `${leftFiltered[0]?.name || xSignal} vs ${rightFiltered[0]?.name || ySignal}`,
                    marker: { size: 5, color: '#0d6efd' }
                });
            }
        }

        if (traces.length === 0) {
            hideLoader();
            if (graphDiv) {
                graphDiv.innerHTML = '<div class="d-flex align-items-center justify-content-center h-100 text-muted small">No data points match the active filters.</div>';
            }
            return;
        }

        const isDark = document.body.classList.contains('dark-theme') || document.documentElement.getAttribute('data-bs-theme') === 'dark';

        const layout = {
            xaxis: {
                title: { text: xSignal, font: { color: isDark ? '#adb5bd' : '#495057' } },
                gridcolor: isDark ? '#343a40' : '#e9ecef',
                zerolinecolor: isDark ? '#495057' : '#ced4da'
            },
            yaxis: {
                title: { text: ySignal, font: { color: isDark ? '#adb5bd' : '#495057' } },
                gridcolor: isDark ? '#343a40' : '#e9ecef',
                zerolinecolor: isDark ? '#495057' : '#ced4da'
            },
            margin: { l: 65, r: 30, t: 25, b: 45 },
            legend: { orientation: "h", y: -0.2 },
            template: isDark ? 'plotly_dark' : 'plotly_white',
            paper_bgcolor: 'transparent',
            plot_bgcolor: 'transparent',
        };

        if (graphDiv && !graphDiv.data) {
            graphDiv.innerHTML = '';
        }
        Plotly.newPlot('xyGraph', traces, layout, { responsive: true, displayModeBar: true });
        hideLoader();
    };

    if (!overlay) {
        requestData(AppState.ui.xyFilters)
            .then(data => {
                if (data.error) {
                    hideLoader();
                    alert("Analysis Error: " + data.error);
                    return;
                }
                renderPlot(null, data);
            })
            .catch(err => {
                hideLoader();
                console.error("XY Plot Error:", err);
                if (graphDiv) graphDiv.innerHTML = '<div class="d-flex align-items-center justify-content-center h-100 text-danger small">Error plotting data.</div>';
            });
    } else {
        Promise.all([
            requestData([]),
            requestData(AppState.ui.xyFilters)
        ]).then(([rawData, filteredData]) => {
            if (rawData.error || filteredData.error) {
                hideLoader();
                alert("Error: " + (rawData.error || filteredData.error || "Error generating overlay plot."));
                return;
            }
            renderPlot(rawData, filteredData);
        }).catch(err => {
            hideLoader();
            console.error("XY Plot Error:", err);
            if (graphDiv) graphDiv.innerHTML = '<div class="d-flex align-items-center justify-content-center h-100 text-danger small">Error plotting data.</div>';
        });
    }
}

function swapXY() {
    const xSelect = document.getElementById('xyXSelect');
    const ySelect = document.getElementById('xyYSelect');

    const temp = xSelect.value;
    xSelect.value = ySelect.value;
    ySelect.value = temp;

    plotXY();
}

function addXYFilter() {
    const signal = document.getElementById('xyFilterSignal').value;
    const op = document.getElementById('xyFilterOp').value;
    const value = parseFloat(document.getElementById('xyFilterValue').value);

    if (isNaN(value)) return;

    AppState.ui.xyFilters.push({ signal, op, value });
    renderXYFilters();
    plotXY();
}

function removeXYFilter(index) {
    AppState.ui.xyFilters.splice(index, 1);
    renderXYFilters();
    plotXY();
}

function clearXYFilters() {
    AppState.ui.xyFilters = [];
    renderXYFilters();
    plotXY();
}

function renderXYFilters() {
    const list = document.getElementById('xyFilterList');
    if (!list) return;

    list.innerHTML = '';

    AppState.ui.xyFilters.forEach((f, idx) => {
        const li = document.createElement('li');
        li.className = "list-group-item d-flex justify-content-between align-items-center p-1";
        li.innerHTML = `
            <span>${f.signal} ${f.op} ${f.value}</span>
            <button class="btn btn-sm btn-outline-danger" onclick="removeXYFilter(${idx})">✖</button>
        `;
        list.appendChild(li);
    });
}

// --- SIGNAL BANDS EDITOR LOGIC ---
let editingBands = {};
let currentBandSignal = "";

function populateAvailableSignalsDropdown() {
    const select = document.getElementById('newBandSignalSelect');
    if (!select) return;

    select.innerHTML = '';

    if (!AppState.file.signalList || AppState.file.signalList.length === 0) {
        select.options.add(new Option("Load a flight first", ""));
        select.disabled = true;
        return;
    }

    select.disabled = false;

    // Sort them alphabetically to make them easier to find
    const sortedSignals = [...AppState.file.signalList].sort();
    sortedSignals.forEach(sig => {
        select.options.add(new Option(sig, sig));
    });
}

// Helper to convert named colors (like "red") to hex so the HTML color picker works
function normalizeColor(c) {
    const map = { "white": "#ffffff", "yellow": "#ffff00", "green": "#00ff00", "red": "#ff0000" };
    return map[c?.toLowerCase()] || c || "#ffffff";
}

function openSignalBandsModal() {
    // 1. Create a deep working copy of the live bands
    editingBands = JSON.parse(JSON.stringify(SIGNAL_BANDS));

    // Normalize colors for the UI
    for (let sig in editingBands) {
        editingBands[sig].forEach(b => {
            if (b.color) b.color = normalizeColor(b.color);
        });
    }

    populateBandSignalSelect();
    populateAvailableSignalsDropdown(); // <--- ADD THIS LINE

    const el = document.getElementById('signalBandsModal');
    const modal = new bootstrap.Modal(el);
    modal.show();
}

function populateBandSignalSelect() {
    const select = document.getElementById('bandSignalSelect');
    select.innerHTML = '';
    const signals = Object.keys(editingBands).sort();

    signals.forEach(sig => {
        select.options.add(new Option(sig, sig));
    });

    if (signals.length > 0) {
        // Default to the current selection or the first one available
        if (!signals.includes(currentBandSignal)) {
            currentBandSignal = signals[0];
        }
        select.value = currentBandSignal;
        renderBands();
    } else {
        currentBandSignal = "";
        document.getElementById('bandRowsContainer').innerHTML = '<div class="text-muted small p-2">No signals found. Add one above.</div>';
        document.getElementById('currentSignalLabel').innerText = "None Selected";
    }
}

function switchBandSignal() {
    currentBandSignal = document.getElementById('bandSignalSelect').value;
    renderBands();
}

function addNewBandSignal() {
    const select = document.getElementById('newBandSignalSelect');
    const newSig = select.value;

    if (!newSig) return;

    // Create an empty array for the new signal if it doesn't exist
    if (!editingBands[newSig]) {
        editingBands[newSig] = [];
    }

    currentBandSignal = newSig;
    populateBandSignalSelect();
}

function renderBands() {
    const container = document.getElementById('bandRowsContainer');
    document.getElementById('currentSignalLabel').innerText = currentBandSignal;

    const bands = editingBands[currentBandSignal] || [];
    container.innerHTML = '';

    if (bands.length === 0) {
        container.innerHTML = '<div class="text-muted small text-center my-3">No bands configured for this signal yet.</div>';
        return;
    }

    // Inject a row for every configured band
    bands.forEach((b, idx) => {
        const row = document.createElement('div');
        row.className = "row g-2 mb-2 pb-2 border-bottom border-secondary align-items-end";
        row.innerHTML = `
            <div class="col-3">
                <label class="small text-muted mb-1">Min (Leave blank for -∞</label>
                <input type="number" step="any" class="form-control form-control-sm bg-dark text-light border-secondary"
                       value="${b.min !== undefined ? b.min : ''}"
                       onchange="updateBandData(${idx}, 'min', this.value)">
            </div>
            <div class="col-3">
                <label class="small text-muted mb-1">Max (Leave blank for +∞</label>
                <input type="number" step="any" class="form-control form-control-sm bg-dark text-light border-secondary"
                       value="${b.max !== undefined ? b.max : ''}"
                       onchange="updateBandData(${idx}, 'max', this.value)">
            </div>
            <div class="col-4">
                <label class="small text-muted mb-1">Band Color</label>
                <div class="d-flex gap-1">
                    <!-- Visual Color Picker -->
                    <input type="color" class="form-control form-control-sm form-control-color bg-dark border-secondary p-0"
                           style="width: 35px;" value="${b.color || '#ffffff'}"
                           onchange="updateBandData(${idx}, 'color', this.value); this.nextElementSibling.value = this.value;">
                    <!-- Hex Text Input (Synced) -->
                    <input type="text" class="form-control form-control-sm bg-dark text-light border-secondary font-monospace"
                           value="${b.color || '#ffffff'}"
                           onchange="updateBandData(${idx}, 'color', this.value); this.previousElementSibling.value = this.value;">
                </div>
            </div>
            <div class="col-2">
                <button class="btn btn-sm btn-outline-danger w-100" onclick="removeBandRow(${idx})">Remove</button>
            </div>
        `;
        container.appendChild(row);
    });
}

// Live update the working JSON object when an input changes
function updateBandData(idx, field, value) {
    if (!editingBands[currentBandSignal]) return;

    if (field === 'min' || field === 'max') {
        if (value === "") {
            // If the user clears the box, delete the limit entirely
            delete editingBands[currentBandSignal][idx][field];
        } else {
            editingBands[currentBandSignal][idx][field] = parseFloat(value);
        }
    } else {
        editingBands[currentBandSignal][idx][field] = value;
    }
}

function addBandRow() {
    if (!currentBandSignal) return;
    if (!editingBands[currentBandSignal]) editingBands[currentBandSignal] = [];

    // Add a default green band
    editingBands[currentBandSignal].push({ color: '#00ff00' });
    renderBands();
}

function removeBandRow(idx) {
    if (!editingBands[currentBandSignal]) return;
    editingBands[currentBandSignal].splice(idx, 1);
    renderBands();
}

function saveSignalBands() {
    const errorDiv = document.getElementById('signalBandsError');
    errorDiv.classList.add('d-none');

    // Filter out completely empty signals from the final save
    const cleanedBands = {};
    for (let sig in editingBands) {
        if (editingBands[sig].length > 0) {
            cleanedBands[sig] = editingBands[sig];
        }
    }

    // 1. Update the live graph variables
    SIGNAL_BANDS = cleanedBands;
    updateAllPlots();

    // 2. Transmit to Python backend to overwrite signal_bands.js
    fetch('/api/save_signal_bands', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(SIGNAL_BANDS)
    })
    .then(res => res.json())
    .then(data => {
        if (data.error) {
            alert("Error saving file to server: " + data.error);
        } else {
            const el = document.getElementById('signalBandsModal');
            const modal = bootstrap.Modal.getInstance(el);
            if (modal) modal.hide();
        }
    })
    .catch(err => {
        console.error(err);
        alert("Network error while trying to save bands.");
    });
}

// Airspeed Calibration is handled by static/airspeed_calibration.js

function formatMMSS(seconds) {
    if (seconds === null || seconds === undefined || isNaN(seconds)) return "--:--";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function computeHeading(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const toDeg = 180 / Math.PI;

    const dLon = (lon2 - lon1) * toRad;
    const y = Math.sin(dLon) * Math.cos(lat2 * toRad);
    const x = Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad) -
              Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos(dLon);

    let brng = Math.atan2(y, x) * toDeg;
    return (brng + 360) % 360;
}

function computeDistance(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = Math.PI / 180;

    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;

    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function renderMap(data) {
    if (!data) return;
    let lat = null;
    let lon = null;
    AppState.map.lastRenderData = data;

    if (data.plot_data) {
        const keys = Object.keys(data.plot_data);
        const latKey = keys.find(k => k.toLowerCase().includes("latitude"));
        const lonKey = keys.find(k => k.toLowerCase().includes("longitude"));

        if (latKey && lonKey) {
            lat = data.plot_data[latKey];
            lon = data.plot_data[lonKey];
        }
    }

    if ((!lat || !lon) && data.lat && data.lon) {
        lat = data.lat;
        lon = data.lon;
    }

    if (!lat || !lon) return;

    // --- SAFE PARSE + ALIGN LAT/LON/ALT BY INDEX (CRITICAL FIX) ---

    const latRaw = new Float32Array(lat);
    const lonRaw = new Float32Array(lon);
    AppState.map.data.lat = latRaw;
    AppState.map.data.lon = lonRaw;

    // --- GLOBAL MAP STATE (needed for hover + sync) ---
    AppState.map.data.length = latRaw.length;
    window._mapTime = (data.plot_data?.time || data.plot_data?.session_time || data.time || null);

    if (window._mapTime && Array.isArray(window._mapTime)) {
        window._mapTime = window._mapTime.map(v => parseFloat(v));
    }

    let altRaw = null;

    if (data.plot_data) {
        const keys = Object.keys(data.plot_data);
        const altKey = keys.find(k => k.toLowerCase().includes("altitude"));
        if (altKey) altRaw = data.plot_data[altKey];
    }

    if (!altRaw && data.alt) altRaw = data.alt;

    if (altRaw) {
        if (!Array.isArray(altRaw)) {
            // Handle case where backend sends single value or object
            altRaw = Object.values(altRaw);
        }
        altRaw = altRaw.map(v => parseFloat(v));
    }

    // Ensure altitude always matches lat length for heatmap modes
    // --- CONVERT LAT/LON/ALT TO 3D WORLD ---
    const originLat = latRaw[0];
    const originLon = lonRaw[0];

    const scale = 111320; // meters per degree approx

    const len = latRaw.length;
    window._worldX = new Float32Array(len);
    window._worldY = new Float32Array(len);
    window._worldZ = new Float32Array(len);
    const cleanAlt = new Float32Array(len);

    for (let i = 0; i < len; i++) {
        const dLat = (latRaw[i] - originLat);
        const dLon = (lonRaw[i] - originLon);
        const a = (altRaw && Array.isArray(altRaw)) ? altRaw[i] : null;
        const x = dLon * scale * Math.cos(originLat * Math.PI / 180);
        const z = dLat * scale;
        const y = cleanAlt[i] || 0;
        window._worldX[i] = x;
        window._worldY[i] = y;
        window._worldZ[i] = z;
        cleanAlt[i] = a; // direct index assignment is much faster than .push()
    }
    AppState.map.data.alt = cleanAlt;
    window._mapAirspeed = data.plot_data?.airspeed || null;
    window._mapGroundspeed = data.plot_data?.groundspeed || null;
    window._mapVerticalSpeed = data.plot_data?.vertical_speed || null;

    // --- COLOR MODE RESOLVER ---
    const getColorValues = () => {
        if (AppState.map.colorMode === 'altitude') return AppState.map.data.alt;
        if (AppState.map.colorMode === 'airspeed' && window._mapAirspeed) return window._mapAirspeed;
        if (AppState.map.colorMode === 'groundspeed' && window._mapGroundspeed) return window._mapGroundspeed;
        if (AppState.map.colorMode === 'vertical_speed' && window._mapVerticalSpeed) return window._mapVerticalSpeed;

        // fallback
        return AppState.map.data.alt;
    };

    const metricsDiv = document.getElementById('mapMetrics');
    if (metricsDiv) {
        // metricsDiv.innerHTML = `
        //     <div class="d-flex justify-content-between align-items-center">
        //         <div class="small text-muted">Color Mode</div>
        //         <select id="mapColorModeSelect" class="form-select form-select-sm w-auto">
        //             <option value="altitude">Altitude</option>
        //             <option value="airspeed">Airspeed</option>
        //             <option value="groundspeed">Ground Speed</option>
        //             <option value="vertical_speed">Vertical Speed</option>
        //         </select>
        //     </div>
        // `;

        const sel = document.getElementById('mapColorModeSelect');
        if (sel) {
            sel.value = AppState.map.colorMode;
            sel.onchange = () => {
                AppState.map.colorMode = sel.value;
                if (AppState.map.lastRenderData) {
                    renderMap(AppState.map.lastRenderData);
                }
            };
        }
    }

    // --- Dual-layer heatmap (Option 2: aviation-style) ---

    // 1) Base black outline (slightly thicker)
    const pathLineBaseTrace = {
        type: 'scattermapbox',
        mode: 'lines',
        lat: lat,
        lon: lon,
        line: { width: 5, color: '#000000' },
        name: 'Flight Path Outline',
        showlegend: false
    };

    // 2) Top visible flight path (main line)
    const pathLineTrace = {
        type: 'scattermapbox',
        mode: 'lines',
        lat: lat,
        lon: lon,
        line: { width: 3, color: '#b0b0b0' },
        name: 'Flight Path',
        showlegend: false
    };

    // 2) Heatmap overlay using colored points (altitude-based)
    let heatTrace = null;

    const colorValues = getColorValues();
    // console.log("DEBUG COLOR VALUES:");
    // console.log("mapColorMode:", mapColorMode);
    // console.log("colorValues length:", colorValues ? colorValues.length : null);
    // console.log("colorValues sample:", colorValues ? colorValues.slice(0, 10) : null);

    if (!colorValues || !colorValues.length) {
        AppState.map.colorMode = 'altitude';
    }

    if (colorValues && colorValues.length === lat.length) {
        // SAFER color mapping to prevent NaN/black rendering
        const safeColors = (colorValues || []).map(v => {
            const num = parseFloat(v);
            return isNaN(num) ? NaN : num;
        });

        // Fallback to altitude if selected mode is invalid or empty
        let validVals = safeColors.filter(v => !isNaN(v));
        if (!validVals.length && AppState.map.data.alt) {
            validVals = AppState.map.data.alt.filter(v => !isNaN(v));
        }

        // Final safety fallback to avoid black map
        let cmin = Infinity, cmax = -Infinity;

        if (AppState.map.colorMode === 'altitude' && AppState.map.data.alt && AppState.map.data.alt.length) {
            const altVals = AppState.map.data.alt;
            for (let i = 0; i < altVals.length; i++) {
                const v = altVals[i];
                if (!isNaN(v)) {
                    if (v < cmin) cmin = v;
                    if (v > cmax) cmax = v;
                }
            }
            if (cmin === Infinity) { cmin = 0; cmax = 15000; }
        } else {
            for (let i = 0; i < validVals.length; i++) {
                const v = validVals[i];
                if (v < cmin) cmin = v;
                if (v > cmax) cmax = v;
            }
            if (cmin === Infinity) { cmin = 0; cmax = 1; }
        }

        heatTrace = {
            type: 'scattermapbox',
            mode: 'markers',
            lat: lat,
            lon: lon,
            marker: {
                size: 4,
                color: (AppState.map.colorMode === 'altitude')
                    ? AppState.map.data.alt.map(v => isNaN(v) ? NaN : v)
                    : safeColors,
                colorscale: COLOR_SCALES[AppState.map.colorMode] || 'Turbo',
                reversescale: AppState.map.colorMode === 'altitude',
                showscale: true,
                cmin: (AppState.map.colorMode === 'altitude') ? 0 : cmin,
                cmax: (AppState.map.colorMode === 'altitude') ? 15000 : cmax,
                colorbar: {
                    title: {
                        text: COLOR_LABELS[AppState.map.colorMode] || 'Value'
                    },
                    orientation: 'h',
                    x: 0.5,
                    xanchor: 'center',
                    y: -0.25
                }
            },
            hoverinfo: 'skip',
            name: 'Altitude Heat',
            showlegend: false
        };
    }

    // Invisible interaction layer (ensures hover always triggers)
    const interactionTrace = {
        type: 'scattermapbox',
        mode: 'markers',
        lat: lat,
        lon: lon,
        marker: {
            size: 20,
            color: 'rgba(0,0,0,0)',
        },
        hoverinfo: 'none',
        showlegend: false
    };

    // Highlight calibration segment, if present
    let highlightTrace = null;
    var startTrace = null;
    var endTrace = null;

    if (
        AppState.calibration.start !== null &&
        AppState.calibration.end !== null &&
        (!AppState.calibration.filename || AppState.calibration.filename === AppState.file.currentName) &&
        window._mapTime
    ) {
        const highlightLat = [];
        const highlightLon = [];

        for (let i = 0; i < window._mapTime.length; i++) {
            const t = Number(window._mapTime[i]);

            if (isNaN(t)) continue;

            let start = AppState.calibration.start;
            let end = AppState.calibration.end;

            // safety swap if user reversed inputs
            if (start > end) {
                const tmp = start;
                start = end;
                end = tmp;
            }

            if (t >= start && t <= end) {
                highlightLat.push(lat[i]);
                highlightLon.push(lon[i]);
            }
        }

        if (highlightLat.length > 1) {
            highlightTrace = {
                type: 'scattermapbox',
                mode: 'lines',
                lat: highlightLat,
                lon: highlightLon,
                line: { width: 4, color: '#66b2ff' },
                name: 'Calibration Segment',
                showlegend: false
            };

            // Compute headings for start and end arrows
            const startHeading = computeHeading(
                highlightLat[0],
                highlightLon[0],
                highlightLat[1],
                highlightLon[1]
            );

            const endHeading = computeHeading(
                highlightLat[highlightLat.length - 2],
                highlightLon[highlightLon.length - 2],
                highlightLat[highlightLat.length - 1],
                highlightLon[highlightLon.length - 1]
            );

            startTrace = {
                type: 'scattermapbox',
                mode: 'markers',
                lat: [highlightLat[0]],
                lon: [highlightLon[0]],
                marker: { size: 12, color: 'lightgreen' },
                name: 'Start',
                showlegend: false
            };

            endTrace = {
                type: 'scattermapbox',
                mode: 'markers',
                lat: [highlightLat[highlightLat.length - 1]],
                lon: [highlightLon[highlightLon.length - 1]],
                marker: { size: 12, color: 'purple' },
                name: 'End',
                showlegend: false
            };
        }
    }

    // aircraft marker
    const markerTrace = {
        type: 'scattermapbox',
        mode: 'markers',
        lat: [lat[0]],
        lon: [lon[0]],
        marker: { size: 10, color: 'black' },
        name: 'Aircraft',
        meta: { role: 'aircraft_marker' },
        showlegend: false
    };

    // Calculate bounding box and optimal center & zoom to show entire flight track on load
    let minLat = Infinity, maxLat = -Infinity;
    let minLon = Infinity, maxLon = -Infinity;
    for (let i = 0; i < lat.length; i++) {
        const la = Number(lat[i]);
        const lo = Number(lon[i]);
        if (!isNaN(la) && Math.abs(la) > 1.0) {
            if (la < minLat) minLat = la;
            if (la > maxLat) maxLat = la;
        }
        if (!isNaN(lo) && Math.abs(lo) > 1.0) {
            if (lo < minLon) minLon = lo;
            if (lo > maxLon) maxLon = lo;
        }
    }

    if (minLat === Infinity) {
        minLat = Number(lat[0]) || 0;
        maxLat = Number(lat[0]) || 0;
        minLon = Number(lon[0]) || 0;
        maxLon = Number(lon[0]) || 0;
    }

    const centerLat = (minLat + maxLat) / 2;
    const centerLon = (minLon + maxLon) / 2;

    const latSpan = Math.abs(maxLat - minLat);
    const lonSpan = Math.abs(maxLon - minLon) * Math.cos(centerLat * Math.PI / 180);
    const maxSpan = Math.max(latSpan, lonSpan);

    let calculatedZoom = 9;
    if (maxSpan > 0) {
        // Fits entire flight track comfortably inside map container with margin around borders
        calculatedZoom = Math.floor(Math.log2(360 / maxSpan)) - 2;
        calculatedZoom = Math.max(2, Math.min(14, calculatedZoom));
    }

    const activeLayer = document.getElementById('mapLayerSelect')?.value || AppState.map.currentLayer || 'open-street-map';
    const styleCfg = getMapboxStyleConfig(activeLayer);

    const layout = {
        mapbox: {
            style: styleCfg.style,
            layers: styleCfg.layers,
            center: { lat: centerLat, lon: centerLon },
            zoom: calculatedZoom
        },
        margin: { t: 0, b: 0, l: 0, r: 0 },
        showlegend: false
    };

    // --- SAFE TRACE BUILD (prevents Plotly null crashes) ---
    const traces = [];

    // Base flight path with outline effect
    if (pathLineBaseTrace) traces.push(pathLineBaseTrace);
    if (pathLineTrace) traces.push(pathLineTrace);

    // Heat overlay
    if (heatTrace) traces.push(heatTrace);

    // Invisible interaction layer (must be above visuals)
    if (interactionTrace) traces.push(interactionTrace);

    // Calibration highlight
    if (highlightTrace) traces.push(highlightTrace);

    // Start / End markers
    if (typeof startTrace !== 'undefined' && startTrace) traces.push(startTrace);
    if (typeof endTrace !== 'undefined' && endTrace) traces.push(endTrace);

    // Aircraft marker ALWAYS LAST (on top)
    if (markerTrace) traces.push(markerTrace);

    // --- STORE MARKER TRACE INDEX FOR LIVE SYNC ---
    window._mapMarkerTraceIndex = traces.findIndex(
        t => t && t.meta && t.meta.role === 'aircraft_marker'
    );
    if (window._mapMarkerTraceIndex === -1) {
        window._mapMarkerTraceIndex = traces.length - 1;
    }
    if (window._mapMarkerTraceIndex < 0) window._mapMarkerTraceIndex = 0;


    Plotly.newPlot('mapGraph', traces, layout, { responsive: true, scrollZoom: true });

    // --- MAP HOVER SYNC (cursor -> aircraft position) ---
    const mapDiv = document.getElementById('mapGraph');

    // Set up scrubber max and value
    if (AppState.map.data.length) {
        syncScrubberUI(0, AppState.map.data.length - 1);
    }
}

function syncScrubberUI(idx, max) {
    const s1 = document.getElementById('mapScrubber');
    const s2 = document.getElementById('mobileMapScrubber');
    if (max !== undefined) {
        if (s1) s1.max = max;
        if (s2) s2.max = max;
    }
    if (idx !== undefined) {
        if (s1) s1.value = idx;
        if (s2) s2.value = idx;
    }
}

function syncPlayPauseBtnUI(text) {
    const b1 = document.getElementById('playPauseBtn');
    const b2 = document.getElementById('mobileMapPlayPauseBtn');
    if (b1) b1.innerText = text;
    if (b2) b2.innerText = text;
}

function syncAircraftToTime(t) {
    if (!window._mapTime || !AppState.map.data.lat || !AppState.map.data.lon) return;

    let bestIndex = 0;
    let bestDiff = Infinity;

    for (let i = 0; i < window._mapTime.length; i++) {
        const diff = Math.abs(window._mapTime[i] - t);
        if (diff < bestDiff) {
            bestDiff = diff;
            bestIndex = i;
        }
    }

    scrubMap(bestIndex);
    syncScrubberUI(bestIndex);
}

let pendingScrubIndex = null;
let scrubAnimationFrame = null;
let lastMapRelayoutTime = 0;

function scrubMap(idx) {
    idx = parseInt(idx);
    AppState.playback.index = idx;
    AppState.playback.tick = 0;
    syncScrubberUI(idx);

    pendingScrubIndex = idx;
    if (!scrubAnimationFrame) {
        scrubAnimationFrame = requestAnimationFrame(() => {
            const targetIdx = pendingScrubIndex;
            scrubAnimationFrame = null;
            executeScrub(targetIdx);
        });
    }
}

function executeScrub(idx) {
    if (!AppState.map.data.lat || !AppState.map.data.lon) return;

    const lat = AppState.map.data.lat[idx];
    const lon = AppState.map.data.lon[idx];

    const mapDiv = document.getElementById('mapGraph');
    if (mapDiv) {
        let aircraftIndex = window._mapMarkerTraceIndex;
        if (mapDiv.data && mapDiv.data.length) {
            const foundIdx = mapDiv.data.findIndex(t => t && t.meta && t.meta.role === 'aircraft_marker');
            if (foundIdx !== -1) aircraftIndex = foundIdx;
        }
        if (aircraftIndex === undefined || aircraftIndex === null || aircraftIndex < 0) {
            aircraftIndex = window._mapMarkerTraceIndex || 0;
        }

        try {
            Plotly.restyle('mapGraph', {
                lat: [[lat]],
                lon: [[lon]]
            }, [aircraftIndex]);
        } catch (e) {
            console.error("Scrubber update failed:", e);
        }

        const now = Date.now();
        if (AppState.map.followAircraft && (now - lastMapRelayoutTime > 150 || !AppState.playback.isScrubbing)) {
            lastMapRelayoutTime = now;
            Plotly.relayout('mapGraph', {
                'mapbox.center.lat': lat,
                'mapbox.center.lon': lon
            });
        }
    }

    if (AppState.currentPlotData) {
        const pitch = AppState.currentPlotData.pitch?.[idx] || 0;
        const roll = AppState.currentPlotData.roll?.[idx] || 0;
        const heading = AppState.currentPlotData.heading?.[idx] || 0;
        const magVar = AppState.currentPlotData.mag_variance?.[idx] || -13;
        const trueHeading = heading - magVar;
        const airspeed = AppState.currentPlotData.airspeed?.[idx] || 0;
        const altitude = AppState.currentPlotData.altitude?.[idx] || 0;
        const verticalSpeed = AppState.currentPlotData.vertical_speed?.[idx] || 0;
        const rpm = AppState.currentPlotData.rpm?.[idx] || 0;
        const map = AppState.currentPlotData.map_data?.[idx] || 0;
        const power = AppState.currentPlotData.percent_power?.[idx] || 0;
        const fuelFlow = AppState.currentPlotData.fuel_flow?.[idx] || 0;
        const mpg = AppState.currentPlotData.mpg?.[idx] || 0;

        const updateVal = (id, text) => {
            const el = document.getElementById(id);
            if (el) el.innerText = text;
        };

        updateVal('attPitch', pitch.toFixed(1) + ' °');
        updateVal('attRoll', roll.toFixed(1) + ' °');
        updateVal('attHeading', heading.toFixed(1) + ' °');
        updateVal('attAirspeed', airspeed.toFixed(1) + ' kts');
        updateVal('attAltitude', altitude.toFixed(0) + ' ft');
        updateVal('attVerticalSpeed', verticalSpeed.toFixed(0) + ' fpm');
        updateVal('attRpm', rpm.toFixed(1));
        updateVal('attMap', map.toFixed(1));
        updateVal('attPower', power.toFixed(1) + ' %');
        updateVal('attFuelFlow', fuelFlow.toFixed(1) + ' gph');
        updateVal('attMpg', mpg.toFixed(1));

        if (window.updateAircraft3D) {
            const alt = AppState.map.data.alt ? AppState.map.data.alt[idx] : 0;
            window.updateAircraft3D(pitch, roll, trueHeading, lat, lon, alt);
        }
    }
    syncTooltips(idx);
}

function togglePlayback() {
    if (AppState.playback.timer) {
        clearInterval(AppState.playback.timer);
        AppState.playback.timer = null;
        syncPlayPauseBtnUI('▶');
    } else {
        syncPlayPauseBtnUI('⏸');
        const scrubber = document.getElementById('mapScrubber') || document.getElementById('mobileMapScrubber');
        AppState.playback.index = parseInt(scrubber?.value) || 0;

        // Temporarily set this so the speed function knows it is allowed to start
        AppState.playback.timer = true;

        // Start the loop!
        setPlaybackSpeed(AppState.playback.speed);
        syncTooltips(AppState.playback.index);
    }
}

function setPlaybackSpeed(val) {
    AppState.playback.speed = parseInt(val);
    const speedSelect = document.getElementById('playbackSpeedSelect');
    const mobileSpeedSelect = document.getElementById('mobileMapPlaybackSpeedSelect');
    if (speedSelect && speedSelect.value != val) speedSelect.value = val;
    if (mobileSpeedSelect && mobileSpeedSelect.value != val) mobileSpeedSelect.value = val;

    // Only run if we are actively playing
    if (!AppState.playback.timer) return;

    // Clear existing timer if one is already running
    if (AppState.playback.timer !== true) {
        clearInterval(AppState.playback.timer);
    }

    // ALWAYS run the timer at a safe ~33ms (30 Frames Per Second)
    const baseInterval = 1000 / AppState.playback.fps;

    AppState.playback.timer = setInterval(() => {
        if (!AppState.map.data.lat || AppState.playback.index >= AppState.map.data.lat.length - 1) {
            clearInterval(AppState.playback.timer);
            AppState.playback.timer = null;
            syncPlayPauseBtnUI('▶');
            return;
        }

        // Pause the clock if the user is dragging the slider
        if (AppState.playback.isScrubbing) return;

        // 1. Calculate how far we are between the current second and the next
        let t = AppState.playback.tick / AppState.playback.fps;

        // 2. Linear Interpolation (lerp) function
        const lerp = (start, end, amt) => (1 - amt) * start + amt * end;

        // Safely determine the next index to prevent array out-of-bounds errors
        const nextIdx = Math.min(AppState.playback.index + 1, AppState.map.data.lat.length - 1);

        // 3. Interpolate all values
        const currentLat = (
            lerp(
                AppState.map.data.lat[AppState.playback.index],
                AppState.map.data.lat[nextIdx],
                t
            )
        );
        const currentLon = (
            lerp(
                AppState.map.data.lon[AppState.playback.index],
                AppState.map.data.lon[nextIdx],
                t
            )
        );
        const currentAlt = (
            lerp(
                AppState.map.data.alt[AppState.playback.index],
                AppState.map.data.alt[nextIdx],
                t
            )
        );

        const lerpAngle = (a, b, t) => {
            if (a === undefined || b === undefined || isNaN(a) || isNaN(b)) return a || 0;
            let d = (b - a) % 360;
            if (d > 180) d -= 360;
            if (d < -180) d += 360;
            return a + d * t;
        };

        const normalizeHeading = (angle) => {
            if (angle === undefined || isNaN(angle)) return 0;
            return (angle % 360 + 360) % 360;
        };

        const normalizeRoll = (angle) => {
            if (angle === undefined || isNaN(angle)) return 0;
            let r = (angle % 360 + 360) % 360;
            if (r > 180) r -= 360;
            return r;
        };

        const magVar = AppState.currentPlotData?.mag_variance?.[AppState.playback.index] || -13;
        const currentHeading = (
            lerpAngle(
                AppState.currentPlotData?.heading[AppState.playback.index],
                AppState.currentPlotData?.heading[nextIdx],
                t
            )
        );
        const trueHeading = normalizeHeading(currentHeading - magVar);
        const currentPitch = (
            lerp(
                AppState.currentPlotData?.pitch[AppState.playback.index],
                AppState.currentPlotData?.pitch[nextIdx],
                t
            )
        );
        const rawRoll = (
            lerpAngle(
                AppState.currentPlotData?.roll[AppState.playback.index],
                AppState.currentPlotData?.roll[nextIdx],
                t
            )
        );
        const currentRoll = normalizeRoll(rawRoll);
        const currentAirspeed = (
            lerp(
                AppState.currentPlotData?.airspeed[AppState.playback.index],
                AppState.currentPlotData?.airspeed[nextIdx],
                t
            )
        );
        const currentAltitude = (
            lerp(
                AppState.currentPlotData?.altitude[AppState.playback.index],
                AppState.currentPlotData?.altitude[nextIdx],
                t
            )
        );
        const currentVerticalSpeed = (
            lerp(
                AppState.currentPlotData?.vertical_speed[AppState.playback.index],
                AppState.currentPlotData?.vertical_speed[nextIdx],
                t
            )
        );
        const currentRpm = (
            lerp(
                AppState.currentPlotData?.rpm[AppState.playback.index],
                AppState.currentPlotData?.rpm[nextIdx],
                t
            )
        );
        const currentMap = (
            lerp(
                AppState.currentPlotData?.map_data[AppState.playback.index],
                AppState.currentPlotData?.map_data[nextIdx],
                t
            )
        );
        const currentPower = (
            lerp(
                AppState.currentPlotData?.percent_power[AppState.playback.index],
                AppState.currentPlotData?.percent_power[nextIdx],
                t
            )
        );
        const currentFuelFlow = (
            lerp(
                AppState.currentPlotData?.fuel_flow[AppState.playback.index],
                AppState.currentPlotData?.fuel_flow[nextIdx],
                t
            )
        );
        const currentMpg = (
            lerp(
                AppState.currentPlotData?.mpg[AppState.playback.index],
                AppState.currentPlotData?.mpg[nextIdx],
                t
            )
        );

        // 4. Send the SMOOTH data to the 3D model
        if (window.updateAircraft3D) {
            window.updateAircraft3D(currentPitch, currentRoll, trueHeading, currentLat, currentLon, currentAlt);
        }

        document.getElementById('attPitch').innerText = currentPitch.toFixed(1) + ' °';
        document.getElementById('attRoll').innerText = currentRoll.toFixed(1) + ' °';
        document.getElementById('attHeading').innerText = normalizeHeading(currentHeading).toFixed(1) + ' °';
        document.getElementById('attAirspeed').innerText = currentAirspeed.toFixed(1) + ' kts';
        document.getElementById('attAltitude').innerText = currentAltitude.toFixed(0) + ' ft';
        document.getElementById('attVerticalSpeed').innerText = currentVerticalSpeed.toFixed(0) + ' fpm';
        document.getElementById('attRpm').innerText = currentRpm.toFixed(1);
        document.getElementById('attMap').innerText = currentMap.toFixed(1);
        document.getElementById('attPower').innerText = currentPower.toFixed(1) + ' %';
        document.getElementById('attFuelFlow').innerText = currentFuelFlow.toFixed(1) + ' gph';
        document.getElementById('attMpg').innerText = currentMpg.toFixed(1);

        // 4.5 Smoothly update the 2D Map Marker
        const mapDiv = document.getElementById('mapGraph');
        if (mapDiv) {
            let aircraftIndex = window._mapMarkerTraceIndex || 0;
            try {
                Plotly.restyle('mapGraph', {
                    lat: [[currentLat]],
                    lon: [[currentLon]]
                }, [aircraftIndex]);
            } catch (e) {}

            // Throttle map camera panning to prevent browser lag (updates every ~5th frame)
            if (AppState.map.followAircraft && Math.floor(AppState.playback.tick) % 6 === 0) {
                Plotly.relayout('mapGraph', {
                    'mapbox.center.lat': currentLat,
                    'mapbox.center.lon': currentLon
                });
            }
        }

        // 5. Advance the clock by the playback speed multiplier!
        AppState.playback.tick += AppState.playback.speed;

        // If we have accrued enough ticks to move forward one (or more) full seconds
        if (AppState.playback.tick >= AppState.playback.fps) {
            const secondsToAdvance = Math.floor(AppState.playback.tick / AppState.playback.fps);
            AppState.playback.index += secondsToAdvance;

            // Keep the remainder for smooth interpolation on the next frame
            AppState.playback.tick = AppState.playback.tick % AppState.playback.fps;

            // Sync the scrubber UI
            syncScrubberUI(AppState.playback.index);

            syncTooltips(AppState.playback.index);
        }

    }, baseInterval);
}

function toggleXYFilters() {
    const section = document.getElementById('xy-filter-section');
    if (!section) return;
    const btn = document.getElementById('xy-filter-btn');
    const isHidden = section.classList.toggle('d-none');
    if (btn) btn.innerText = isHidden ? 'Show Filters' : 'Hide Filters';
}

function togglePlotFilters(plotId) {
    const section = document.getElementById(`filter-section-${plotId}`);
    if (!section) return;
    const btn = document.getElementById(`filter-btn-${plotId}`);
    const isHidden = section.classList.toggle('d-none');
    if (btn) btn.innerText = isHidden ? 'Show Filters' : 'Hide Filters';
}

function toggleSidebar() {
    document.body.classList.toggle('sidebar-collapsed');

    // Fire resize events multiple times during the transition
    // for a "live" resizing effect, or once at the end.
    const resizeInterval = setInterval(() => {
        window.dispatchEvent(new Event('resize'));
    }, 50);

    // Stop resizing once the 400ms transition is complete
    setTimeout(() => {
        clearInterval(resizeInterval);
        window.dispatchEvent(new Event('resize'));
    }, 450);
}

window.highlightShockCoolingPeak = function() {
    const plotDivs = document.querySelectorAll("[id^='flightGraph-']");

    if (window._isShockCoolingHighlighted) {
        // Toggle OFF: Reset zoom and clear highlight shapes & annotations
        window._isShockCoolingHighlighted = false;
        plotDivs.forEach(div => {
            Plotly.relayout(div, {
                'xaxis.autorange': true,
                'yaxis.autorange': true,
                'yaxis2.autorange': true,
                'shapes': [],
                'annotations': []
            }).catch(e => console.debug("Plotly relayout error:", e));
        });
        return;
    }

    const stats = AppState.lastAnalysisResponse?.stats || {};
    const tStart = stats.shock_cooling_t_start;
    const tEnd = stats.shock_cooling_t_end;
    const rate = stats.max_shock_cooling;
    const cyl = stats.shock_cooling_cyl || 'CHT';

    if (tStart === undefined || tStart === null || tEnd === undefined || tEnd === null) {
        return alert("Shock cooling peak timestamp is not available for this flight.");
    }

    // Toggle ON: Highlight and zoom horizontally + vertically to peak region
    window._isShockCoolingHighlighted = true;
    const tStartMin = tStart / 60.0;
    const tEndMin = tEnd / 60.0;
    const xMin = Math.max(0, tStartMin - 0.5);
    const xMax = tEndMin + 0.5;

    plotDivs.forEach(div => {
        // Calculate vertical Y-bounds for signals displayed on this graph in the [xMin, xMax] window
        let yMin = Infinity, yMax = -Infinity;
        let y2Min = Infinity, y2Max = -Infinity;

        if (div.data && Array.isArray(div.data)) {
            div.data.forEach(trace => {
                if (trace.x && trace.y && Array.isArray(trace.x) && Array.isArray(trace.y)) {
                    const isRightAxis = trace.yaxis === 'y2';
                    for (let i = 0; i < trace.x.length; i++) {
                        const tx = Number(trace.x[i]);
                        const ty = Number(trace.y[i]);
                        if (!isNaN(tx) && tx >= xMin && tx <= xMax && !isNaN(ty)) {
                            if (isRightAxis) {
                                if (ty < y2Min) y2Min = ty;
                                if (ty > y2Max) y2Max = ty;
                            } else {
                                if (ty < yMin) yMin = ty;
                                if (ty > yMax) yMax = ty;
                            }
                        }
                    }
                }
            });
        }

        const updateObj = {
            'xaxis.range': [xMin, xMax],
            'shapes': [{
                type: 'rect',
                xref: 'x',
                yref: 'paper',
                x0: tStartMin,
                x1: tEndMin,
                y0: 0,
                y1: 1,
                fillcolor: 'rgba(255, 0, 0, 0.25)',
                line: { color: '#dc3545', width: 2, dash: 'dot' }
            }],
            'annotations': [{
                x: (tStartMin + tEndMin) / 2,
                y: 0.98,
                yref: 'paper',
                text: `⚡ Peak Shock Cooling: ${rate} °F/min (${cyl})`,
                showarrow: true,
                arrowhead: 2,
                ax: 0,
                ay: 30,
                bgcolor: '#dc3545',
                font: { color: '#ffffff', size: 11, weight: 'bold' }
            }]
        };

        // Apply vertical zoom with 10% padding if valid bounds were found
        if (yMin !== Infinity && yMax !== -Infinity) {
            const yPad = Math.max((yMax - yMin) * 0.1, 5);
            updateObj['yaxis.range'] = [yMin - yPad, yMax + yPad];
            updateObj['yaxis.autorange'] = false;
        }

        if (y2Min !== Infinity && y2Max !== -Infinity) {
            const y2Pad = Math.max((y2Max - y2Min) * 0.1, 5);
            updateObj['yaxis2.range'] = [y2Min - y2Pad, y2Max + y2Pad];
            updateObj['yaxis2.autorange'] = false;
        }

        Plotly.relayout(div, updateObj).catch(e => console.debug("Plotly relayout error:", e));
    });
};

// ============================================================================
// 10. PLOT SELECTION & MATHEMATICAL OPERATIONS MODULE
// ============================================================================

/**
 * Format numerical metric values cleanly with commas and appropriate precision.
 */
function formatMetricValue(val) {
    if (val === null || val === undefined || isNaN(val) || !isFinite(val)) return '--';
    const absVal = Math.abs(val);
    if (absVal >= 1000) {
        return val.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    } else if (absVal >= 100) {
        return val.toFixed(1);
    } else if (absVal >= 10) {
        return val.toFixed(1);
    } else if (absVal >= 1) {
        return val.toFixed(2);
    } else {
        return val.toFixed(3);
    }
}

/**
 * Toggle selection mode on/off for a specific plot.
 */
function toggleSelectionMode(plotId) {
    const checkbox = document.getElementById(`selectionMode-${plotId}`);
    const isEnabled = checkbox ? checkbox.checked : false;
    const graphDiv = document.getElementById(`flightGraph-${plotId}`);
    const badge = document.getElementById(`selectionBadge-${plotId}`);
    if (!graphDiv) return;

    if (isEnabled) {
        // Disable hover completely so hover tooltip does not obstruct or trigger during selection
        Plotly.relayout(graphDiv, {
            dragmode: 'select',
            selectdirection: 'h',
            hovermode: false
        }).catch(e => console.debug("Plotly relayout error:", e));

        // Untoggle selection mode on all other plots
        document.querySelectorAll('input[id^="selectionMode-"]').forEach(otherCb => {
            if (otherCb !== checkbox && otherCb.checked) {
                otherCb.checked = false;
                const otherId = otherCb.id.replace('selectionMode-', '');
                const otherDiv = document.getElementById(`flightGraph-${otherId}`);
                if (otherDiv) {
                    cleanupPlotSelectionHandlers(otherId);
                    Plotly.relayout(otherDiv, { dragmode: 'zoom', hovermode: 'x unified' }).catch(() => {});
                }
            }
        });

        // Setup handlers on graphDiv
        setupPlotSelectionHandlers(plotId);
    } else {
        cleanupPlotSelectionHandlers(plotId);

        Plotly.relayout(graphDiv, {
            dragmode: 'zoom',
            hovermode: 'x unified'
        }).catch(e => console.debug("Plotly relayout error:", e));

        clearActiveSelection();
    }
}

/**
 * Setup handlers for a plot container.
 * Driven natively by Plotly's box selection engine to allow native moving, resizing, and dragging.
 */
function setupPlotSelectionHandlers(plotId) {
    cleanupPlotSelectionHandlers(plotId);
}

/**
 * Remove any leftover overlay elements from a plot container.
 */
function cleanupPlotSelectionHandlers(plotId) {
    const graphDiv = document.getElementById(`flightGraph-${plotId}`);
    if (graphDiv) {
        if (graphDiv._customSelectionCleanup) {
            graphDiv._customSelectionCleanup();
            graphDiv._customSelectionCleanup = null;
        }
        const wrapper = graphDiv.closest('.card-body') || graphDiv.parentElement || graphDiv;
        wrapper.querySelectorAll('.plot-selection-overlay-box').forEach(el => el.remove());
    }
}

/**
 * Handle Plotly's native plotly_selected event when a region is created, moved, or resized.
 */
function handlePlotSelected(plotId, eventData) {
    const graphDiv = document.getElementById(`flightGraph-${plotId}`);
    if (!graphDiv) return;

    if (!eventData || (!eventData.range && (!eventData.points || eventData.points.length === 0))) {
        // Selection cleared by clicking outside in Plotly
        clearActiveSelection();
        return;
    }

    let xMin, xMax;
    if (eventData.range && eventData.range.x) {
        xMin = Math.min(eventData.range.x[0], eventData.range.x[1]);
        xMax = Math.max(eventData.range.x[0], eventData.range.x[1]);
    } else if (eventData.points && eventData.points.length > 0) {
        const validXs = eventData.points.map(p => p.x).filter(x => typeof x === 'number');
        if (!validXs.length) return;
        xMin = Math.min(...validXs);
        xMax = Math.max(...validXs);
    } else {
        return;
    }

    if (xMin >= xMax || isNaN(xMin) || isNaN(xMax)) return;

    // Deduplicate identical triggers within 300ms
    if (graphDiv._lastHandledSelection &&
        Math.abs(graphDiv._lastHandledSelection.xMin - xMin) < 0.005 &&
        Math.abs(graphDiv._lastHandledSelection.xMax - xMax) < 0.005 &&
        (Date.now() - graphDiv._lastHandledSelection.time) < 300) {
        return;
    }
    graphDiv._lastHandledSelection = { xMin: xMin, xMax: xMax, time: Date.now() };

    // Compute all mathematical operations for active traces
    const results = calculateSelectionMath(plotId, xMin, xMax);
    if (!results || !results.signals || results.signals.length === 0) return;

    AppState.ui.activeSelectionPlotId = plotId;
    AppState.ui.activeSelectionResults = results;

    // Display in floating popup
    showSelectionMathPopup(plotId, xMin, xMax, results);
}

/**
 * Kept for interface compatibility.
 * Plotly's native box selection visual is used exclusively, with zero second highlighted visual.
 */
function highlightSelectionShape(graphDiv, xMin, xMax, isSingleMarker = false) {
    // Intentionally no-op to avoid double-highlighting; relying purely on Plotly native box selection.
}

/**
 * Remove any selection shapes and Plotly native selection boxes from the plot.
 */
function removeSelectionShape(graphDiv) {
    if (!graphDiv) return;
    // Remove lingering SVG selection outlines and handles
    graphDiv.querySelectorAll('.select-outline, .select-outline-handle, .selection-box, .plot-selection-overlay-box').forEach(el => el.remove());
    if (graphDiv.layout) {
        const remainingShapes = (graphDiv.layout.shapes || []).filter(s => s._isSelectionShape !== true);
        Plotly.relayout(graphDiv, {
            selections: [],
            shapes: remainingShapes
        }).catch(() => {});
        Plotly.restyle(graphDiv, { selectedpoints: null }).catch(() => {});
    }
    graphDiv._lastHandledSelection = null;
}

/**
 * Calculate mathematical operations (Average, Min, Max, Delta, StdDev, Rate, etc.)
 * across the selected range for all signals currently on the plot.
 */
function calculateSelectionMath(plotId, xMin, xMax) {
    const graphDiv = document.getElementById(`flightGraph-${plotId}`);
    if (!graphDiv) return null;

    const traces = graphDiv.data || [];
    const plotData = AppState.currentPlotData;
    const allRawTraces = [
        ...(plotData?.left_traces || []),
        ...(plotData?.right_traces || [])
    ];

    const isSeconds = !!document.getElementById(`timeUnitSec-${plotId}`)?.checked;
    const durationMin = isSeconds ? (xMax - xMin) / 60 : (xMax - xMin);
    const durationSec = isSeconds ? Math.round(xMax - xMin) : Math.round((xMax - xMin) * 60);

    const results = {
        plotId: plotId,
        xMin: xMin,
        xMax: xMax,
        durationMin: durationMin,
        durationSec: durationSec,
        signals: [],
        cylinderSpreads: {}
    };

    traces.forEach(trace => {
        if (!trace.name) return;

        // Prefer full raw data arrays if available to avoid downsampling loss
        const rawMatch = allRawTraces.find(rt => rt.name === trace.name);
        const effectiveRawX = (isSeconds && (plotData?.x_sec || plotData?._x_sec))
            ? (plotData.x_sec || plotData._x_sec)
            : (isSeconds ? (plotData?.x?.map(m => m * 60)) : plotData?.x);
        const xArr = (rawMatch && effectiveRawX) ? effectiveRawX : trace.x;
        const yArr = (rawMatch && effectiveRawX) ? rawMatch.y : trace.y;

        if (!xArr || !yArr || !xArr.length) return;

        const pts = [];
        let firstVal = null, lastVal = null;
        let firstX = null, lastX = null;

        const minLen = Math.min(xArr.length, yArr.length);
        for (let i = 0; i < minLen; i++) {
            const x = xArr[i];
            if (x >= xMin && x <= xMax) {
                const y = parseFloat(yArr[i]);
                if (y === y && !isNaN(y) && isFinite(y)) {
                    pts.push(y);
                    if (firstVal === null) {
                        firstVal = y;
                        firstX = x;
                    }
                    lastVal = y;
                    lastX = x;
                }
            }
        }

        if (pts.length === 0) return;

        const count = pts.length;
        let sum = 0;
        let min = Infinity;
        let max = -Infinity;

        for (let i = 0; i < count; i++) {
            const v = pts[i];
            sum += v;
            if (v < min) min = v;
            if (v > max) max = v;
        }

        const avg = sum / count;
        const delta = max - min;

        // Standard Deviation
        let sumSq = 0;
        for (let i = 0; i < count; i++) {
            sumSq += (pts[i] - avg) * (pts[i] - avg);
        }
        const stdDev = Math.sqrt(sumSq / count);

        // Median
        const sorted = [...pts].sort((a, b) => a - b);
        const midIdx = Math.floor(count / 2);
        const median = (count % 2 !== 0) ? sorted[midIdx] : (sorted[midIdx - 1] + sorted[midIdx]) / 2;

        // Rate of Change (per minute)
        const timeSpan = (lastX !== null && firstX !== null && lastX > firstX) ? (lastX - firstX) : (xMax - xMin);
        const netChange = (lastVal !== null && firstVal !== null) ? (lastVal - firstVal) : 0;
        const ratePerMin = timeSpan > 0 ? (netChange / timeSpan) : 0;

        results.signals.push({
            name: trace.name,
            axis: trace.yaxis === 'y2' ? 'Right' : 'Left',
            color: trace.line?.color || (trace.yaxis === 'y2' ? '#dc3545' : '#0d6efd'),
            count: count,
            avg: avg,
            min: min,
            max: max,
            delta: delta,
            stdDev: stdDev,
            median: median,
            start: firstVal,
            end: lastVal,
            netChange: netChange,
            ratePerMin: ratePerMin,
            values: pts
        });
    });

    // Compute CHT cylinder spread if 2 or more CHTs present
    const chtSignals = results.signals.filter(s => /CHT\s*\d/i.test(s.name));
    if (chtSignals.length >= 2) {
        const minLen = Math.min(...chtSignals.map(s => s.values.length));
        let maxSpread = 0, sumSpread = 0;
        for (let i = 0; i < minLen; i++) {
            const vals = chtSignals.map(s => s.values[i]);
            const spread = Math.max(...vals) - Math.min(...vals);
            if (spread > maxSpread) maxSpread = spread;
            sumSpread += spread;
        }
        results.cylinderSpreads['CHT'] = {
            count: chtSignals.length,
            maxSpread: maxSpread,
            avgSpread: sumSpread / minLen
        };
    }

    // Compute EGT cylinder spread if 2 or more EGTs present
    const egtSignals = results.signals.filter(s => /EGT\s*\d/i.test(s.name));
    if (egtSignals.length >= 2) {
        const minLen = Math.min(...egtSignals.map(s => s.values.length));
        let maxSpread = 0, sumSpread = 0;
        for (let i = 0; i < minLen; i++) {
            const vals = egtSignals.map(s => s.values[i]);
            const spread = Math.max(...vals) - Math.min(...vals);
            if (spread > maxSpread) maxSpread = spread;
            sumSpread += spread;
        }
        results.cylinderSpreads['EGT'] = {
            count: egtSignals.length,
            maxSpread: maxSpread,
            avgSpread: sumSpread / minLen
        };
    }

    return results;
}

/**
 * Display the mathematical operations popup in the top right.
 */
function showSelectionMathPopup(plotId, xMin, xMax, results) {
    const popup = document.getElementById('plotSelectionMathPopup');
    if (!popup) return;

    popup.classList.remove('d-none');
    popup.style.display = 'flex';
    popup.classList.remove('collapsed');
    const collapseIcon = document.getElementById('selectionMathCollapseIcon');
    if (collapseIcon) collapseIcon.className = 'bi bi-dash-lg';

    // Header badges
    const plotBadge = document.getElementById('selectionMathPlotBadge');
    if (plotBadge) plotBadge.innerText = `Plot ${plotId + 1}`;

    const isSeconds = !!document.getElementById(`timeUnitSec-${plotId}`)?.checked;
    const timeRangeEl = document.getElementById('selectionMathTimeRange');
    if (timeRangeEl) {
        timeRangeEl.innerText = isSeconds
            ? `${xMin.toFixed(1)} – ${xMax.toFixed(1)} s`
            : `${xMin.toFixed(2)} – ${xMax.toFixed(2)} min`;
    }

    const maxPts = results.signals.length ? Math.max(...results.signals.map(s => s.count)) : 0;
    const durationEl = document.getElementById('selectionMathDuration');
    if (durationEl) durationEl.innerText = `Δ ${results.durationMin.toFixed(2)}m (${results.durationSec}s) • ${maxPts} pts`;

    // Render signals table
    const tbody = document.getElementById('selectionMathTableBody');
    if (tbody) {
        tbody.innerHTML = results.signals.map(s => {
            const rateSign = s.ratePerMin > 0 ? '+' : '';
            return `
                <tr>
                    <td class="text-start text-nowrap">
                        <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background-color:${s.color}; margin-right:4px;"></span>
                        <strong>${s.name}</strong>
                        <span class="badge ${s.axis === 'Left' ? 'bg-primary-subtle text-primary' : 'bg-danger-subtle text-danger'} extra-small ms-1">${s.axis[0]}</span>
                    </td>
                    <td class="col-avg fw-bold">${formatMetricValue(s.avg)}</td>
                    <td class="col-min text-success">${formatMetricValue(s.min)}</td>
                    <td class="col-max text-danger">${formatMetricValue(s.max)}</td>
                    <td class="col-delta text-info">${formatMetricValue(s.delta)}</td>
                    <td class="col-stddev text-muted">${formatMetricValue(s.stdDev)}</td>
                    <td class="col-rate ${s.ratePerMin >= 0 ? 'text-danger' : 'text-primary'}">${rateSign}${formatMetricValue(s.ratePerMin)}</td>
                </tr>
            `;
        }).join('');
    }

    // Cylinder spread summary
    const spreadSection = document.getElementById('selectionMathSpreadSection');
    const spreadContent = document.getElementById('selectionMathSpreadContent');
    if (spreadSection && spreadContent) {
        const spreads = results.cylinderSpreads || {};
        const spreadKeys = Object.keys(spreads);
        if (spreadKeys.length > 0) {
            spreadSection.classList.remove('d-none');
            spreadContent.innerHTML = spreadKeys.map(k => {
                const sp = spreads[k];
                const badgeClass = k === 'CHT' ? 'bg-danger-subtle text-danger border-danger-subtle' : 'bg-warning-subtle text-warning border-warning-subtle';
                return `
                    <div class="badge ${badgeClass} border p-1 text-wrap text-start">
                        <strong>${k} Spread (${sp.count} Cyl):</strong>
                        Max ${sp.maxSpread.toFixed(1)}° &bull; Avg ${sp.avgSpread.toFixed(1)}°
                    </div>
                `;
            }).join('');
        } else {
            spreadSection.classList.add('d-none');
        }
    }

    // Populate pairwise dropdowns
    const selectA = document.getElementById('pairwiseSignalA');
    const selectB = document.getElementById('pairwiseSignalB');
    if (selectA && selectB) {
        const curA = selectA.value;
        const curB = selectB.value;
        const opts = results.signals.map(s => `<option value="${s.name}">${s.name}</option>`).join('');
        selectA.innerHTML = opts;
        selectB.innerHTML = opts;

        if (results.signals.length >= 2) {
            selectA.value = (curA && results.signals.some(s => s.name === curA)) ? curA : results.signals[0].name;
            selectB.value = (curB && results.signals.some(s => s.name === curB)) ? curB : results.signals[1].name;
        } else if (results.signals.length === 1) {
            selectA.value = results.signals[0].name;
            selectB.value = results.signals[0].name;
        }
        computePairwiseMath();
    }
}

/**
 * Filter/highlight mathematical operations columns in the popup table.
 */
function setSelectionMathOpFilter(op) {
    document.querySelectorAll('#selectionMathOpPills .selection-math-pill-btn').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-op') === op);
    });

    const cols = ['avg', 'min', 'max', 'delta', 'stddev', 'rate'];
    const table = document.querySelector('.selection-math-table');
    if (!table) return;

    if (op === 'all') {
        cols.forEach(c => {
            table.querySelectorAll(`.col-${c}`).forEach(el => {
                el.classList.remove('table-primary', 'table-warning', 'fw-bolder');
            });
        });
    } else if (op === 'minmax') {
        cols.forEach(c => {
            const isMinMax = (c === 'min' || c === 'max');
            table.querySelectorAll(`.col-${c}`).forEach(el => {
                el.classList.toggle('table-warning', isMinMax);
                el.classList.toggle('fw-bolder', isMinMax);
                if (!isMinMax) el.classList.remove('table-primary');
            });
        });
    } else {
        cols.forEach(c => {
            const isTarget = (c === op);
            table.querySelectorAll(`.col-${c}`).forEach(el => {
                el.classList.toggle('table-primary', isTarget);
                el.classList.toggle('fw-bolder', isTarget);
                if (!isTarget) el.classList.remove('table-warning');
            });
        });
    }
}

/**
 * Compute pairwise mathematical operation (difference, sum, ratio) between two selected signals.
 */
function computePairwiseMath() {
    if (!AppState.ui.activeSelectionResults) return;
    const signals = AppState.ui.activeSelectionResults.signals || [];
    const selectA = document.getElementById('pairwiseSignalA');
    const selectB = document.getElementById('pairwiseSignalB');
    const opSelect = document.getElementById('pairwiseOp');
    const resultBox = document.getElementById('pairwiseResultText');
    if (!selectA || !selectB || !resultBox) return;

    const sigA = signals.find(s => s.name === selectA.value);
    const sigB = signals.find(s => s.name === selectB.value);
    const op = opSelect ? opSelect.value : 'diff';

    if (!sigA || !sigB) {
        resultBox.innerText = 'Select 2 signals';
        return;
    }

    const minLen = Math.min(sigA.values.length, sigB.values.length);
    if (minLen === 0) {
        resultBox.innerText = 'No points';
        return;
    }

    const resVals = [];
    for (let i = 0; i < minLen; i++) {
        const a = sigA.values[i];
        const b = sigB.values[i];
        let val = null;
        if (op === 'diff') val = a - b;
        else if (op === 'sum') val = a + b;
        else if (op === 'ratio') val = b !== 0 ? a / b : null;
        if (val !== null && !isNaN(val) && isFinite(val)) resVals.push(val);
    }

    if (!resVals.length) {
        resultBox.innerText = '--';
        return;
    }

    const count = resVals.length;
    const sum = resVals.reduce((acc, v) => acc + v, 0);
    const avg = sum / count;
    const min = Math.min(...resVals);
    const max = Math.max(...resVals);

    resultBox.innerHTML = `Avg: <strong>${formatMetricValue(avg)}</strong> &nbsp;|&nbsp; Min: <strong>${formatMetricValue(min)}</strong> &nbsp;|&nbsp; Max: <strong>${formatMetricValue(max)}</strong>`;
}

/**
 * Collapse/expand the selection math popup body.
 */
function toggleSelectionMathCollapse() {
    const popup = document.getElementById('plotSelectionMathPopup');
    const icon = document.getElementById('selectionMathCollapseIcon');
    if (!popup) return;
    const isCollapsed = popup.classList.toggle('collapsed');
    if (icon) {
        icon.className = isCollapsed ? 'bi bi-plus-lg' : 'bi bi-dash-lg';
    }
}

/**
 * Close the selection math popup and clear all plot selections.
 */
function closeSelectionMathPopup() {
    clearActiveSelection();
}

/**
 * Clear the active selection on all plots, remove all selection outlines/shapes,
 * reset toggles, and hide the popup.
 */
function clearActiveSelection() {
    document.querySelectorAll('.plotly-graph').forEach(div => {
        removeSelectionShape(div);
    });

    // Reset any active Selection Mode switches and styles
    document.querySelectorAll('input[id^="selectionMode-"]').forEach(cb => {
        if (cb.checked) {
            cb.checked = false;
            const plotId = cb.id.replace('selectionMode-', '');
            cleanupPlotSelectionHandlers(plotId);
            const graphDiv = document.getElementById(`flightGraph-${plotId}`);
            if (graphDiv) {
                Plotly.relayout(graphDiv, { dragmode: 'zoom', hovermode: 'x unified' }).catch(() => {});
            }
        }
    });

    AppState.ui.activeSelectionPlotId = null;
    AppState.ui.activeSelectionResults = null;

    const popup = document.getElementById('plotSelectionMathPopup');
    if (popup) {
        popup.classList.add('d-none');
        popup.style.display = 'none';
    }
}

/**
 * Enable dragging on a floating popup element.
 */
function makeElementDraggable(headerEl, containerEl) {
    if (!headerEl || !containerEl) return;
    let isDragging = false;
    let startX = 0, startY = 0;
    let initialLeft = 0, initialTop = 0;

    headerEl.addEventListener('mousedown', function(e) {
        if (e.target.tagName === 'BUTTON' || e.target.closest('button')) return;
        isDragging = true;
        const rect = containerEl.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        initialLeft = rect.left;
        initialTop = rect.top;

        containerEl.style.left = initialLeft + 'px';
        containerEl.style.top = initialTop + 'px';
        containerEl.style.right = 'auto';

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
        e.preventDefault();
    });

    function onMouseMove(e) {
        if (!isDragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        const newLeft = Math.max(10, Math.min(window.innerWidth - containerEl.offsetWidth - 10, initialLeft + dx));
        const newTop = Math.max(10, Math.min(window.innerHeight - containerEl.offsetHeight - 10, initialTop + dy));
        containerEl.style.left = newLeft + 'px';
        containerEl.style.top = newTop + 'px';
    }

    function onMouseUp() {
        isDragging = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
    }
}

// Initialize popup dragging when DOM is ready
document.addEventListener('DOMContentLoaded', function() {
    const headerEl = document.getElementById('selectionMathHeader');
    const popupEl = document.getElementById('plotSelectionMathPopup');
    if (headerEl && popupEl) {
        makeElementDraggable(headerEl, popupEl);
    }
});

// Expose module functions globally
window.formatMetricValue = formatMetricValue;
window.toggleSelectionMode = toggleSelectionMode;
window.handlePlotSelected = handlePlotSelected;
window.highlightSelectionShape = highlightSelectionShape;
window.removeSelectionShape = removeSelectionShape;
window.calculateSelectionMath = calculateSelectionMath;
window.showSelectionMathPopup = showSelectionMathPopup;
window.setSelectionMathOpFilter = setSelectionMathOpFilter;
window.computePairwiseMath = computePairwiseMath;
window.toggleSelectionMathCollapse = toggleSelectionMathCollapse;
window.closeSelectionMathPopup = closeSelectionMathPopup;
window.clearActiveSelection = clearActiveSelection;
window.setupPlotSelectionHandlers = setupPlotSelectionHandlers;
window.cleanupPlotSelectionHandlers = cleanupPlotSelectionHandlers;