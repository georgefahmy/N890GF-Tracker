(function () {
    "use strict";

    const DATA_BASE = (window.WIRING_DATA_BASE || ".").replace(/\/+$/, "");
    const DEFAULT_DIAGRAM_ID = "LtSaRp_t-uqw4zKOcQ71";
    const PMAG_STEP_DEG = 1.4;
    const GEAR_TEETH = 149;
    const DEG_PER_TOOTH = 2.4;

    function round1(val) {
        return Math.round(val * 10) / 10;
    }

    const WIRE_COLOR_HEX = {
        red: "#ef4444",
        black: "#1e293b",
        white: "#f8fafc",
        blue: "#2563eb",
        green: "#16a34a",
        yellow: "#facc15",
        orange: "#f97316",
        purple: "#9333ea",
        brown: "#854d0e",
        grey: "#64748b",
        pink: "#ec4899",
        tan: "#d2b48c",
        shielded: "linear-gradient(135deg, #cbd5e1 45%, #475569 55%)",
    };

    const MAP_COLORS = [
        "#2563eb", "#0891b2", "#059669", "#65a30d", "#ca8a04",
        "#ea580c", "#dc2626", "#db2777", "#7c3aed", "#4f46e5",
        "#0284c7", "#0d9488", "#16a34a", "#eab308", "#f97316",
        "#e11d48", "#9333ea", "#6366f1",
    ];

    const state = {
        activeTab: "schematics",
        drawio: {
            loaded: false,
            pages: [],
            activePageId: DEFAULT_DIAGRAM_ID,
            blueprintInvert: false,
            fullscreen: false,
            renderedKey: null,
        },
        pinouts: {
            loaded: false,
            data: null,
            search: "",
            section: "ALL",
            switchFilter: "ALL",
            status: "ALL",
            hideUnused: false,
            openConnectors: new Set(),
        },
        pmag: {
            loaded: false,
            data: null,
            activeCurveId: "n890gf_installed",
            rpm: 2300,
            mapInhg: 22.0,
            showDelta: false,
            customBaseId: "a_curve",
            customShiftSteps: -3,
            customMaxOffsetSteps: 0,
            customToothOffset: 0,
            visibleMaps: new Set(),
        },
    };

    function el(tag, attrs, children) {
        const node = document.createElement(tag);
        if (attrs) {
            for (const [k, v] of Object.entries(attrs)) {
                if (v === undefined || v === null) continue;
                if (k === "className") {
                    node.className = v;
                } else if (k === "textContent") {
                    node.textContent = v;
                } else if (k === "style" && typeof v === "object") {
                    Object.assign(node.style, v);
                } else if (k.startsWith("on") && typeof v === "function") {
                    node.addEventListener(k.slice(2).toLowerCase(), v);
                } else if (k === "checked" || k === "disabled" || k === "hidden" || k === "selected") {
                    node[k] = Boolean(v);
                } else {
                    node.setAttribute(k, String(v));
                }
            }
        }
        if (children !== undefined && children !== null) {
            const arr = Array.isArray(children) ? children : [children];
            for (const ch of arr) {
                if (ch === null || ch === undefined || ch === false) continue;
                if (typeof ch === "string" || typeof ch === "number") {
                    node.appendChild(document.createTextNode(String(ch)));
                } else {
                    node.appendChild(ch);
                }
            }
        }
        return node;
    }

    function appendHighlightedText(parent, text, query) {
        const str = String(text || "");
        if (!query) {
            parent.appendChild(document.createTextNode(str));
            return;
        }
        const lower = str.toLowerCase();
        const q = query.toLowerCase();
        let pos = 0;
        while (pos < str.length) {
            const idx = lower.indexOf(q, pos);
            if (idx === -1) {
                parent.appendChild(document.createTextNode(str.slice(pos)));
                break;
            }
            if (idx > pos) {
                parent.appendChild(document.createTextNode(str.slice(pos, idx)));
            }
            parent.appendChild(el("mark", { className: "wiring-mark", textContent: str.slice(idx, idx + q.length) }));
            pos = idx + q.length;
        }
    }

    function statusBadge(status) {
        const cls =
            status === "Done"
                ? "wiring-status-done"
                : status === "In Progress"
                ? "wiring-status-progress"
                : "wiring-status-todo";
        return el("span", { className: `wiring-badge ${cls}`, textContent: status || "Unspecified" });
    }

    function mapToAltFt(mapInhg, refInhg) {
        if (!Number.isFinite(mapInhg) || mapInhg <= 0) return 0;
        const ref = refInhg || 29.88;
        return Math.round(44330.77 * (1 - Math.pow(mapInhg / ref, 0.190284)) * 3.28084);
    }

    function altFtToMap(altFt, refInhg) {
        const ref = refInhg || 29.88;
        const term = 1 - (altFt / 3.28084) / 44330.77;
        if (term <= 0) return 10.0;
        return Math.round(ref * Math.pow(term, 1 / 0.190284) * 10) / 10;
    }

    function heatmapColor(deg) {
        if (deg === null || deg === undefined || !Number.isFinite(deg)) {
            return { bg: "var(--w-surface-alt)", fg: "var(--w-text-muted)" };
        }
        const clamped = Math.max(20, Math.min(40, deg));
        const t = (clamped - 20) / 20; // 0 -> 1
        // Smooth ramp: cool blue (210) -> teal (170) -> amber (42) -> warm red (8)
        let hue;
        let sat = 78;
        let light;
        if (t < 0.35) {
            const k = t / 0.35;
            hue = 215 - k * 40;
            light = 86 - k * 8;
        } else if (t < 0.65) {
            const k = (t - 0.35) / 0.3;
            hue = 175 - k * 128;
            light = 78 - k * 4;
        } else {
            const k = (t - 0.65) / 0.35;
            hue = 47 - k * 39;
            light = 74 - k * 14;
        }
        return {
            bg: `hsl(${Math.round(hue)}, ${sat}%, ${Math.round(light)}%)`,
            fg: light < 63 ? "#ffffff" : "#0f172a",
        };
    }

    function deltaColor(delta) {
        if (delta === null || delta === undefined || !Number.isFinite(delta)) {
            return { bg: "var(--w-surface-alt)", fg: "var(--w-text-muted)" };
        }
        if (Math.abs(delta) < 0.05) {
            return { bg: "#e2e8f0", fg: "#0f172a" };
        }
        if (delta < 0) {
            const k = Math.min(1, Math.abs(delta) / 6);
            const light = 88 - k * 24;
            return { bg: `hsl(206, 82%, ${Math.round(light)}%)`, fg: light < 66 ? "#ffffff" : "#0f172a" };
        }
        const k = Math.min(1, delta / 6);
        const light = 88 - k * 24;
        return { bg: `hsl(18, 86%, ${Math.round(light)}%)`, fg: light < 66 ? "#ffffff" : "#0f172a" };
    }

    // =========================================================================
    // TAB 1: SCHEMATICS (draw.io)
    // =========================================================================
    async function loadDrawio() {
        const stage = document.getElementById("wiringSchematicStage");
        if (!state.drawio.loaded) {
            try {
                const resp = await fetch(`${DATA_BASE}/data/N890GF_Wiring_Schematics.drawio`);
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const xmlText = await resp.text();
                const doc = new DOMParser().parseFromString(xmlText, "application/xml");
                const parserErr = doc.querySelector("parsererror");
                if (parserErr) throw new Error("Invalid draw.io XML");

                const mxfile = doc.documentElement;
                const diagrams = Array.from(mxfile.querySelectorAll(":scope > diagram"));
                const serializer = new XMLSerializer();

                state.drawio.pages = diagrams.map((diag, idx) => {
                    const wrapper = doc.implementation.createDocument(null, "mxfile", null);
                    const rootClone = wrapper.documentElement;
                    for (const attr of Array.from(mxfile.attributes)) {
                        rootClone.setAttribute(attr.name, attr.value);
                    }
                    rootClone.setAttribute("pages", "1");
                    rootClone.appendChild(wrapper.importNode(diag, true));
                    const cells = diag.querySelectorAll("mxCell").length;
                    return {
                        index: idx,
                        id: diag.getAttribute("id") || `page-${idx}`,
                        name: diag.getAttribute("name") || `Page ${idx + 1}`,
                        cells,
                        singleXml: serializer.serializeToString(wrapper),
                    };
                });

                const hasDefault = state.drawio.pages.some((p) => p.id === DEFAULT_DIAGRAM_ID);
                if (!hasDefault && state.drawio.pages.length > 0) {
                    state.drawio.activePageId = state.drawio.pages[0].id;
                }
                state.drawio.loaded = true;
                renderDrawioPagePills();
            } catch (err) {
                if (stage) {
                    stage.replaceChildren(
                        el("div", { className: "wiring-stage-status" }, [
                            el("span", { textContent: `Failed to load wiring schematics: ${err.message}` }),
                        ])
                    );
                }
                return;
            }
        }
        renderActiveDiagram();
    }

    function renderDrawioPagePills() {
        const pillsHost = document.getElementById("wiringPagePills");
        if (!pillsHost) return;
        pillsHost.replaceChildren(
            ...state.drawio.pages.map((p) =>
                el(
                    "button",
                    {
                        type: "button",
                        className: `wiring-page-pill ${p.id === state.drawio.activePageId ? "active" : ""}`,
                        onClick: () => {
                            state.drawio.activePageId = p.id;
                            state.drawio.renderedKey = null;
                            renderDrawioPagePills();
                            renderActiveDiagram();
                        },
                    },
                    [
                        el("span", { textContent: p.name }),
                        el("span", { className: "wiring-pill-count", textContent: `${p.cells}` }),
                    ]
                )
            )
        );
    }

    function waitForGraphViewer(attemptsLeft) {
        return new Promise((resolve, reject) => {
            if (window.GraphViewer && typeof window.GraphViewer.createViewerForElement === "function") {
                resolve(window.GraphViewer);
                return;
            }
            if (attemptsLeft <= 0) {
                reject(new Error("Local draw.io GraphViewer script did not initialize."));
                return;
            }
            setTimeout(() => waitForGraphViewer(attemptsLeft - 1).then(resolve, reject), 100);
        });
    }

    async function renderActiveDiagram() {
        if (state.activeTab !== "schematics" || !state.drawio.loaded) return;
        const page = state.drawio.pages.find((p) => p.id === state.drawio.activePageId) || state.drawio.pages[0];
        if (!page) return;

        const renderKey = `${page.id}:${state.drawio.fullscreen ? 1 : 0}`;
        if (state.drawio.renderedKey === renderKey) return;

        const stage = document.getElementById("wiringSchematicStage");
        if (!stage) return;

        stage.replaceChildren(
            el("div", { className: "wiring-stage-status" }, [
                el("span", { textContent: `Rendering "${page.name}" (${page.cells} elements)...` }),
            ])
        );

        try {
            const GV = await waitForGraphViewer(50);
            const mxDiv = el("div", { className: "mxgraph" });
            mxDiv.setAttribute(
                "data-mxgraph",
                JSON.stringify({
                    highlight: "#38bdf8",
                    nav: true,
                    resize: false,
                    toolbar: "zoom layers lightbox",
                    lightbox: true,
                    zoom: 1,
                    xml: page.singleXml,
                })
            );
            stage.replaceChildren(mxDiv);
            GV.createViewerForElement(mxDiv);
            state.drawio.renderedKey = renderKey;
        } catch (err) {
            stage.replaceChildren(
                el("div", { className: "wiring-stage-status" }, [
                    el("span", { textContent: `Schematic viewer error: ${err.message}` }),
                ])
            );
        }
    }

    // =========================================================================
    // TAB 2: WIRING PINOUTS
    // =========================================================================
    async function loadPinouts() {
        const host = document.getElementById("wiringPinoutsBody");
        if (!state.pinouts.loaded) {
            try {
                const resp = await fetch(`${DATA_BASE}/data/wiring_pinouts.json`);
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                state.pinouts.data = await resp.json();
                state.pinouts.loaded = true;
                populatePinoutSelectors();
                // Open first section's connectors by default for immediate utility
                const firstSec = state.pinouts.data.sections[0];
                if (firstSec) {
                    firstSec.connectors.slice(0, 2).forEach((c) => state.pinouts.openConnectors.add(c.id));
                }
            } catch (err) {
                if (host) {
                    host.replaceChildren(el("div", { className: "wiring-card p-3", textContent: `Failed to load pinouts: ${err.message}` }));
                }
                return;
            }
        }
        renderPinouts();
    }

    function populatePinoutSelectors() {
        const data = state.pinouts.data;
        if (!data) return;
        const secSel = document.getElementById("pinoutSectionSelect");
        const swSel = document.getElementById("pinoutSwitchSelect");
        if (secSel) {
            secSel.replaceChildren(
                el("option", { value: "ALL", textContent: `All Sections (${data.sections.length})` }),
                ...data.sections.map((s) =>
                    el("option", { value: s.id, textContent: `${s.name} (${s.pin_count})` })
                )
            );
        }
        if (swSel) {
            swSel.replaceChildren(
                el("option", { value: "ALL", textContent: "All Switches / Buses" }),
                ...data.summary.switches.map((sw) => el("option", { value: sw, textContent: sw }))
            );
        }
    }

    function getFilteredPinouts() {
        const data = state.pinouts.data;
        const q = state.pinouts.search.trim().toLowerCase();
        const secFilter = state.pinouts.section;
        const swFilter = state.pinouts.switchFilter;
        const stFilter = state.pinouts.status;
        const hideUnused = state.pinouts.hideUnused;
        const hasActiveFilter = Boolean(q || secFilter !== "ALL" || swFilter !== "ALL" || stFilter !== "ALL" || hideUnused);

        let matchedPins = 0;
        let matchedConnectors = 0;
        const filteredSections = [];

        for (const sec of data.sections) {
            if (secFilter !== "ALL" && sec.id !== secFilter) continue;
            const secConnectors = [];
            for (const conn of sec.connectors) {
                const connMetaMatch =
                    q &&
                    (`${conn.name} ${conn.description} ${conn.notes} ${sec.name}`.toLowerCase().includes(q));

                const pins = conn.pins.filter((p) => {
                    if (hideUnused && p.is_unused) return false;
                    if (stFilter !== "ALL" && p.status !== stFilter) return false;
                    if (swFilter !== "ALL" && p.switch !== swFilter) return false;
                    if (q && !connMetaMatch) {
                        const hay = `${p.connector_pin} ${p.pin} ${p.name} ${p.length || ""} ${p.switch} ${p.circuit_breaker} ${p.wire_size} ${p.notes} ${p.suggestions}`.toLowerCase();
                        if (!hay.includes(q)) return false;
                    }
                    return true;
                });

                if (pins.length > 0 || (connMetaMatch && stFilter === "ALL" && swFilter === "ALL" && !hideUnused)) {
                    matchedConnectors += 1;
                    matchedPins += pins.length;
                    secConnectors.push({ ...conn, filteredPins: pins });
                }
            }
            if (secConnectors.length > 0) {
                filteredSections.push({ ...sec, filteredConnectors: secConnectors });
            }
        }

        return { filteredSections, matchedPins, matchedConnectors, hasActiveFilter, q };
    }

    function renderPinouts() {
        const data = state.pinouts.data;
        if (!data) return;
        const { filteredSections, matchedPins, matchedConnectors, hasActiveFilter, q } = getFilteredPinouts();

        // Update KPI strip
        const kpiHost = document.getElementById("wiringKpiGrid");
        if (kpiHost) {
            const s = data.summary;
            const done = s.status_counts.Done || 0;
            const prog = s.status_counts["In Progress"] || 0;
            const todo = s.status_counts["Not Started"] || 0;
            const total = s.total_pins || 1;

            kpiHost.replaceChildren(
                el("div", { className: "wiring-kpi-card" }, [
                    el("div", { className: "wiring-kpi-label", textContent: "Connectors & Harnesses" }),
                    el("div", { className: "wiring-kpi-value", textContent: `${s.total_connectors}` }),
                    el("div", { className: "wiring-kpi-sub", textContent: `Across ${s.total_sections} system groups` }),
                ]),
                el("div", { className: "wiring-kpi-card" }, [
                    el("div", { className: "wiring-kpi-label", textContent: "Pin & Cable Completion" }),
                    el("div", { className: "wiring-kpi-value", textContent: `${done} / ${s.total_pins}` }),
                    el("div", { className: "wiring-kpi-sub", textContent: `${prog} in progress · ${todo} not started` }),
                    el("div", { className: "wiring-progress-track" }, [
                        el("div", { className: "wiring-progress-done", style: { width: `${(done / total) * 100}%` } }),
                        el("div", { className: "wiring-progress-prog", style: { width: `${(prog / total) * 100}%` } }),
                        el("div", { className: "wiring-progress-todo", style: { width: `${(todo / total) * 100}%` } }),
                    ]),
                ]),
                el("div", { className: "wiring-kpi-card" }, [
                    el("div", { className: "wiring-kpi-label", textContent: "Nominal Load & Protection" }),
                    el("div", { className: "wiring-kpi-value", textContent: `${s.total_current_draw_a.toFixed(1)} A` }),
                    el("div", { className: "wiring-kpi-sub", textContent: `${s.switches.length} switches/buses · Breakers ${s.breakers.join(", ")}A` }),
                ]),
                el("div", { className: "wiring-kpi-card" }, [
                    el("div", { className: "wiring-kpi-label", textContent: "Showing Now" }),
                    el("div", { className: "wiring-kpi-value", textContent: `${matchedPins}` }),
                    el("div", { className: "wiring-kpi-sub", textContent: `Pins/runs in ${matchedConnectors} connectors` }),
                ])
            );
        }

        const body = document.getElementById("wiringPinoutsBody");
        if (!body) return;

        if (filteredSections.length === 0) {
            body.replaceChildren(
                el("div", { className: "wiring-card", style: { padding: "2rem", textAlign: "center" } }, [
                    el("p", { style: { margin: 0, fontWeight: 700 }, textContent: "No matching pins or connectors." }),
                    el("p", { style: { margin: "0.4rem 0 0", color: "var(--w-text-muted)" }, textContent: "Try clearing one of your filters or search terms." }),
                ])
            );
            return;
        }

        const nodes = filteredSections.map((sec) => {
            const connNodes = sec.filteredConnectors.map((conn) => {
                const isOpen = hasActiveFilter || state.pinouts.openConnectors.has(conn.id);
                const headerBtn = el(
                    "button",
                    {
                        type: "button",
                        className: "wiring-connector-summary",
                        "aria-expanded": isOpen ? "true" : "false",
                        onClick: () => {
                            if (state.pinouts.openConnectors.has(conn.id)) {
                                state.pinouts.openConnectors.delete(conn.id);
                            } else {
                                state.pinouts.openConnectors.add(conn.id);
                            }
                            card.classList.toggle("is-open");
                            const expanded = card.classList.contains("is-open");
                            headerBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
                            if (expanded && !tableWrap.hasChildNodes()) {
                                tableWrap.appendChild(buildConnectorTable(conn, q));
                            }
                            tableWrap.hidden = !expanded;
                        },
                    },
                    [
                        el("div", { className: "wiring-connector-left" }, [
                            el("span", { className: "wiring-chevron", textContent: "▶" }),
                            el("span", { className: "wiring-connector-name", textContent: conn.name }),
                            conn.description ? el("span", { className: "wiring-connector-desc", textContent: conn.description }) : null,
                        ]),
                        el("div", { className: "wiring-connector-meta" }, [
                            conn.total_current_a > 0
                                ? el("span", { className: "wiring-badge wiring-status-todo", textContent: `${conn.total_current_a} A` })
                                : null,
                            el("span", {
                                className: "wiring-badge wiring-status-todo",
                                textContent: `${conn.filteredPins.length} / ${conn.pin_count} shown · ${conn.done_count} done`,
                            }),
                            conn.status ? statusBadge(conn.status) : null,
                        ]),
                    ]
                );

                const tableWrap = el("div", { className: "wiring-table-wrap", hidden: !isOpen });
                if (isOpen) {
                    tableWrap.appendChild(buildConnectorTable(conn, q));
                }

                const card = el("div", { className: `wiring-connector-card ${isOpen ? "is-open" : ""}` }, [headerBtn, tableWrap]);
                return card;
            });

            return el("section", { className: "wiring-section-block" }, [
                el("div", { className: "wiring-section-banner" }, [
                    el("h3", { className: "wiring-section-title" }, [
                        el("span", { textContent: sec.name }),
                        sec.description ? el("span", { className: "wiring-connector-desc", textContent: `— ${sec.description}` }) : null,
                    ]),
                    el("div", { className: "wiring-connector-meta" }, [
                        sec.total_current_a > 0
                            ? el("span", { className: "wiring-badge wiring-status-todo", textContent: `${sec.total_current_a} A total` })
                            : null,
                        el("span", { className: "wiring-badge wiring-status-todo", textContent: `${sec.filteredConnectors.length} connectors` }),
                        sec.status ? statusBadge(sec.status) : null,
                    ]),
                ]),
                ...connNodes,
            ]);
        });

        body.replaceChildren(...nodes);
    }

    function buildConnectorTable(conn, q) {
        if (conn.kind === "cable_list") {
            const rows = conn.filteredPins.map((p) => {
                const nameTd = el("td");
                appendHighlightedText(nameTd, p.name, q);
                const noteTd = el("td");
                appendHighlightedText(noteTd, p.notes, q);
                return el("tr", null, [
                    nameTd,
                    el("td", { textContent: p.length || "—" }),
                    el("td", null, statusBadge(p.status)),
                    noteTd,
                ]);
            });
            return el("table", { className: "wiring-table" }, [
                el("thead", null, el("tr", null, [
                    el("th", { textContent: "Cable Run" }),
                    el("th", { textContent: "Length" }),
                    el("th", { textContent: "Status" }),
                    el("th", { textContent: "Notes" }),
                ])),
                el("tbody", null, rows),
            ]);
        }

        const rows = conn.filteredPins.map((p) => {
            const copyBtn = el("button", {
                type: "button",
                className: "wiring-pin-copy",
                title: "Click to copy connector & pin ID",
                textContent: p.connector_pin || p.pin,
                onClick: () => {
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        navigator.clipboard.writeText(p.connector_pin || p.pin).catch(() => {});
                    }
                    const orig = copyBtn.textContent;
                    copyBtn.classList.add("copied");
                    copyBtn.textContent = "Copied!";
                    setTimeout(() => {
                        copyBtn.classList.remove("copied");
                        copyBtn.textContent = orig;
                    }, 900);
                },
            });

            const nameTd = el("td");
            appendHighlightedText(nameTd, p.name || "—", q);

            const switchTd = el("td");
            appendHighlightedText(switchTd, p.switch || "—", q);

            const notesTd = el("td");
            if (p.wire_colors && p.wire_colors.length > 0) {
                const dots = el(
                    "span",
                    { className: "wiring-wire-dots", title: `Wire color(s): ${p.wire_colors.join(", ")}` },
                    p.wire_colors.map((c) =>
                        el("span", {
                            className: "wiring-wire-dot",
                            style: { background: WIRE_COLOR_HEX[c] || "#94a3b8" },
                        })
                    )
                );
                notesTd.appendChild(dots);
            }
            if (p.notes) {
                appendHighlightedText(notesTd, p.notes, q);
            }
            if (p.suggestions) {
                notesTd.appendChild(
                    el("div", {
                        style: { fontSize: "0.75rem", color: "var(--w-text-muted)", marginTop: "2px" },
                        textContent: `Tip: ${p.suggestions}`,
                    })
                );
            }

            return el("tr", { className: p.is_unused ? "wiring-row-unused" : "" }, [
                el("td", null, copyBtn),
                nameTd,
                el("td", null, statusBadge(p.status)),
                el("td", { textContent: p.wire_size ? `${p.wire_size} AWG` : "—" }),
                el("td", { textContent: p.current_draw ? `${p.current_draw} A` : "—" }),
                el("td", { textContent: p.circuit_breaker ? `${p.circuit_breaker} A` : "—" }),
                switchTd,
                el("td", { textContent: p.fault_detect || "—" }),
                notesTd,
            ]);
        });

        return el("table", { className: "wiring-table" }, [
            el("thead", null, el("tr", null, [
                el("th", { textContent: "Pin" }),
                el("th", { textContent: "Function / Signal" }),
                el("th", { textContent: "Status" }),
                el("th", { textContent: "AWG" }),
                el("th", { textContent: "Draw" }),
                el("th", { textContent: "Breaker" }),
                el("th", { textContent: "Switch / Bus" }),
                el("th", { textContent: "Fault Det." }),
                el("th", { textContent: "Wire Color & Notes" }),
            ])),
            el("tbody", null, rows),
        ]);
    }

    function exportFilteredPinoutsCsv() {
        if (!state.pinouts.data) return;
        const { filteredSections } = getFilteredPinouts();
        const header = ["Section", "Connector", "Pin ID", "Pin", "Name", "Status", "AWG", "Current Draw (A)", "Breaker (A)", "Switch", "Fault Detect", "Notes", "Suggestions"];
        const lines = [header.join(",")];
        const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;

        for (const sec of filteredSections) {
            for (const conn of sec.filteredConnectors) {
                for (const p of conn.filteredPins) {
                    lines.push(
                        [
                            sec.name,
                            conn.name,
                            p.connector_pin,
                            p.pin,
                            p.name,
                            p.status,
                            p.wire_size,
                            p.current_draw,
                            p.circuit_breaker,
                            p.switch,
                            p.fault_detect,
                            p.notes,
                            p.suggestions,
                        ].map(esc).join(",")
                    );
                }
            }
        }
        const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = el("a", { href: url, download: "n890gf_wiring_pinouts_filtered.csv" });
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    }

    // =========================================================================
    // TAB 3: PMAG TIMING MAP
    // =========================================================================
    async function loadPmag() {
        const host = document.getElementById("wiringPmagRoot");
        if (!state.pmag.loaded) {
            try {
                const resp = await fetch(`${DATA_BASE}/data/pmag_advance_map.json`);
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                state.pmag.data = await resp.json();
                state.pmag.loaded = true;
                const def = state.pmag.data.default_lookup || {};
                state.pmag.rpm = def.rpm || 2300;
                state.pmag.mapInhg = def.map_inhg || 22.0;
                const firstCurve = state.pmag.data.curves[0];
                if (firstCurve) {
                    state.pmag.activeCurveId = firstCurve.id;
                    state.pmag.visibleMaps = new Set(firstCurve.maps);
                }
            } catch (err) {
                if (host) {
                    host.replaceChildren(el("div", { className: "wiring-card p-3", textContent: `Failed to load PMAG timing map: ${err.message}` }));
                }
                return;
            }
        }
        renderPmag();
    }

    function getActivePmagCurve() {
        const data = state.pmag.data;
        if (state.pmag.activeCurveId !== "custom") {
            return data.curves.find((c) => c.id === state.pmag.activeCurveId) || data.curves[0];
        }
        const base = data.curves.find((c) => c.id === state.pmag.customBaseId) || data.curves[2];
        const minB = base.min_deg;
        const maxB = base.max_deg;
        const baseShift = round1(state.pmag.customShiftSteps * PMAG_STEP_DEG);
        const toothShift = round1(state.pmag.customToothOffset * DEG_PER_TOOTH);
        const controllerMin = round1(minB + baseShift);
        const rawControllerMax = round1(maxB + baseShift + state.pmag.customMaxOffsetSteps * PMAG_STEP_DEG);
        const controllerMax = Math.max(controllerMin, rawControllerMax);

        const grid = base.grid.map((row) =>
            row.map((val) => {
                if (val === null || val === undefined) return null;
                if (state.pmag.customMaxOffsetSteps === 0 || maxB <= minB) {
                    return round1(val + baseShift + toothShift);
                }
                const scaled = ((val - minB) / (maxB - minB)) * (controllerMax - controllerMin) + controllerMin;
                return round1(scaled + toothShift);
            })
        );
        const flat = grid.flat().filter((v) => v !== null);
        const shiftSign = baseShift >= 0 ? "+" : "";
        const stepsSign = state.pmag.customShiftSteps >= 0 ? "+" : "";
        const gearNote = state.pmag.customToothOffset !== 0
            ? ` · Gear: ${state.pmag.customToothOffset > 0 ? "+" : ""}${state.pmag.customToothOffset}T (${toothShift >= 0 ? "+" : ""}${toothShift.toFixed(1)}° on ${GEAR_TEETH}T)`
            : "";

        return {
            id: "custom",
            label: "EI Controller Simulator",
            subtitle: `Base: ${base.label} · Base Shift ${shiftSign}${baseShift.toFixed(1)}° (${stepsSign}${state.pmag.customShiftSteps} × ${PMAG_STEP_DEG}°) · Max Adv ${controllerMax.toFixed(1)}° (Min ${controllerMin.toFixed(1)}°)${gearNote}`,
            description: `Electronic EI controller adjusts both Base Shift and Max Advance in ${PMAG_STEP_DEG}° jumps; mechanical ${GEAR_TEETH}-tooth gear offset changes timing by ${DEG_PER_TOOTH}° per tooth.`,
            rpms: base.rpms,
            maps: base.maps,
            grid,
            min_deg: Math.min(...flat),
            max_deg: Math.max(...flat),
        };
    }

    function nearestIndex(arr, target) {
        let bestIdx = 0;
        let bestDiff = Infinity;
        for (let i = 0; i < arr.length; i++) {
            const d = Math.abs(arr[i] - target);
            if (d < bestDiff) {
                bestDiff = d;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    function lookupExactOrNearest(curve, rpm, mapInhg) {
        const rIdx = nearestIndex(curve.rpms, rpm);
        const mIdx = nearestIndex(curve.maps, mapInhg);
        return {
            rIdx,
            mIdx,
            nearestRpm: curve.rpms[rIdx],
            nearestMap: curve.maps[mIdx],
            val: curve.grid[rIdx][mIdx],
        };
    }

    function renderPmag() {
        const data = state.pmag.data;
        if (!data) return;

        const curve = getActivePmagCurve();
        const aCurve = data.curves.find((c) => c.id === "a_curve");

        // Ensure visibleMaps stays synced when curve MAP domain changes
        const validMaps = new Set(curve.maps);
        const kept = [...state.pmag.visibleMaps].filter((m) => validMaps.has(m));
        if (kept.length === 0) {
            state.pmag.visibleMaps = new Set(curve.maps);
        } else {
            state.pmag.visibleMaps = new Set(kept);
        }

        const pillHost = document.getElementById("pmagCurvePills");
        if (pillHost) {
            const allOptions = [
                ...data.curves.map((c) => ({ id: c.id, label: c.label })),
                { id: "custom", label: "🎛️ EI Controller (1.4° steps)" },
            ];
            pillHost.replaceChildren(
                ...allOptions.map((opt) =>
                    el("button", {
                        type: "button",
                        className: `wiring-page-pill ${state.pmag.activeCurveId === opt.id ? "active" : ""}`,
                        textContent: opt.label,
                        onClick: () => {
                            state.pmag.activeCurveId = opt.id;
                            const nextCurve = getActivePmagCurve();
                            state.pmag.visibleMaps = new Set(nextCurve.maps);
                            renderPmag();
                        },
                    })
                )
            );
        }

        const customBar = document.getElementById("pmagCustomBar");
        if (customBar) {
            customBar.hidden = state.pmag.activeCurveId !== "custom";
            if (!customBar.hidden) {
                const base = data.curves.find((c) => c.id === state.pmag.customBaseId) || data.curves[2];
                const baseShift = round1(state.pmag.customShiftSteps * PMAG_STEP_DEG);
                const controllerMin = round1(base.min_deg + baseShift);
                const minMaxOffsetSteps = -Math.floor((base.max_deg - base.min_deg) / PMAG_STEP_DEG);
                const maxMaxOffsetSteps = 3 - state.pmag.customShiftSteps;
                state.pmag.customMaxOffsetSteps = Math.max(
                    minMaxOffsetSteps,
                    Math.min(maxMaxOffsetSteps, state.pmag.customMaxOffsetSteps)
                );
                const controllerMax = round1(
                    Math.max(controllerMin, base.max_deg + baseShift + state.pmag.customMaxOffsetSteps * PMAG_STEP_DEG)
                );
                const toothShift = round1(state.pmag.customToothOffset * DEG_PER_TOOTH);

                const baseSelect = el(
                    "select",
                    {
                        className: "wiring-select",
                        onChange: (e) => {
                            state.pmag.customBaseId = e.target.value;
                            state.pmag.customMaxOffsetSteps = 0;
                            const nextCurve = getActivePmagCurve();
                            state.pmag.visibleMaps = new Set(nextCurve.maps);
                            renderPmag();
                        },
                    },
                    data.curves
                        .filter((c) => ["a_curve", "b_curve", "n890gf_base"].includes(c.id))
                        .map((c) => el("option", { value: c.id, textContent: `Base: ${c.label}`, selected: c.id === state.pmag.customBaseId }))
                );

                const baseShiftGroup = el("div", { className: "pmag-sim-group" }, [
                    el("div", { className: "pmag-sim-header" }, [
                        el("span", { className: "pmag-sim-label", textContent: "Base Shift (1.4° steps)" }),
                        el("span", {
                            className: "pmag-sim-badge",
                            textContent: `${baseShift >= 0 ? "+" : ""}${baseShift.toFixed(1)}° (${state.pmag.customShiftSteps >= 0 ? "+" : ""}${state.pmag.customShiftSteps}×1.4° · Min ${controllerMin.toFixed(1)}°)`,
                        }),
                    ]),
                    el("div", { className: "pmag-stepper" }, [
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "−1.4°",
                            disabled: state.pmag.customShiftSteps <= -5,
                            onClick: () => {
                                state.pmag.customShiftSteps = Math.max(-5, state.pmag.customShiftSteps - 1);
                                renderPmag();
                            },
                        }),
                        el("input", {
                            type: "range",
                            min: "-5",
                            max: "3",
                            step: "1",
                            value: String(state.pmag.customShiftSteps),
                            onInput: (e) => {
                                state.pmag.customShiftSteps = parseInt(e.target.value, 10);
                                renderPmag();
                            },
                        }),
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "+1.4°",
                            disabled: state.pmag.customShiftSteps >= 3,
                            onClick: () => {
                                state.pmag.customShiftSteps = Math.min(3, state.pmag.customShiftSteps + 1);
                                renderPmag();
                            },
                        }),
                    ]),
                ]);

                const maxAdvGroup = el("div", { className: "pmag-sim-group" }, [
                    el("div", { className: "pmag-sim-header" }, [
                        el("span", { className: "pmag-sim-label", textContent: "Max Advance (1.4° steps)" }),
                        el("span", {
                            className: "pmag-sim-badge",
                            textContent: `${controllerMax.toFixed(1)}°${state.pmag.customMaxOffsetSteps !== 0 ? ` (${state.pmag.customMaxOffsetSteps > 0 ? "+" : ""}${state.pmag.customMaxOffsetSteps}×1.4°)` : " (matched)"}`,
                        }),
                    ]),
                    el("div", { className: "pmag-stepper" }, [
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "−1.4°",
                            disabled: state.pmag.customMaxOffsetSteps <= minMaxOffsetSteps,
                            onClick: () => {
                                state.pmag.customMaxOffsetSteps = Math.max(minMaxOffsetSteps, state.pmag.customMaxOffsetSteps - 1);
                                renderPmag();
                            },
                        }),
                        el("input", {
                            type: "range",
                            min: String(minMaxOffsetSteps),
                            max: String(maxMaxOffsetSteps),
                            step: "1",
                            value: String(state.pmag.customMaxOffsetSteps),
                            onInput: (e) => {
                                state.pmag.customMaxOffsetSteps = parseInt(e.target.value, 10);
                                renderPmag();
                            },
                        }),
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "+1.4°",
                            disabled: state.pmag.customMaxOffsetSteps >= maxMaxOffsetSteps,
                            onClick: () => {
                                state.pmag.customMaxOffsetSteps = Math.min(maxMaxOffsetSteps, state.pmag.customMaxOffsetSteps + 1);
                                renderPmag();
                            },
                        }),
                        state.pmag.customMaxOffsetSteps !== 0
                            ? el("button", {
                                type: "button",
                                className: "wiring-btn",
                                textContent: "Match Shift",
                                onClick: () => {
                                    state.pmag.customMaxOffsetSteps = 0;
                                    renderPmag();
                                },
                            })
                            : null,
                    ]),
                ]);

                const gearGroup = el("div", {
                    className: "pmag-sim-group",
                    title: `${GEAR_TEETH}-tooth gear: 360° ÷ ${GEAR_TEETH} ≈ ${DEG_PER_TOOTH}° per tooth`,
                }, [
                    el("div", { className: "pmag-sim-header" }, [
                        el("span", { className: "pmag-sim-label", textContent: `Gear Offset (${GEAR_TEETH}T · ${DEG_PER_TOOTH}°/tooth)` }),
                        el("span", {
                            className: "pmag-sim-badge",
                            textContent: `${state.pmag.customToothOffset > 0 ? "+" : ""}${state.pmag.customToothOffset} teeth (${toothShift >= 0 ? "+" : ""}${toothShift.toFixed(1)}°)`,
                        }),
                    ]),
                    el("div", { className: "pmag-stepper" }, [
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "−1T",
                            disabled: state.pmag.customToothOffset <= -3,
                            onClick: () => {
                                state.pmag.customToothOffset = Math.max(-3, state.pmag.customToothOffset - 1);
                                renderPmag();
                            },
                        }),
                        el("input", {
                            type: "range",
                            min: "-3",
                            max: "2",
                            step: "1",
                            value: String(state.pmag.customToothOffset),
                            onInput: (e) => {
                                state.pmag.customToothOffset = parseInt(e.target.value, 10);
                                renderPmag();
                            },
                        }),
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "+1T",
                            disabled: state.pmag.customToothOffset >= 2,
                            onClick: () => {
                                state.pmag.customToothOffset = Math.min(2, state.pmag.customToothOffset + 1);
                                renderPmag();
                            },
                        }),
                    ]),
                ]);

                customBar.replaceChildren(
                    el("div", { className: "pmag-sim-group" }, [
                        el("div", { className: "pmag-sim-header" }, [
                            el("span", { className: "pmag-sim-label", textContent: "Base Curve" }),
                        ]),
                        baseSelect,
                    ]),
                    baseShiftGroup,
                    maxAdvGroup,
                    gearGroup
                );
            }
        }

        // Lookup & Readout
        const lookup = lookupExactOrNearest(curve, state.pmag.rpm, state.pmag.mapInhg);
        const isaAlt = mapToAltFt(state.pmag.mapInhg, data.isa_ref_inhg);

        let deltaStr = "Outside A-Curve MAP";
        if (aCurve && aCurve.maps.includes(lookup.nearestMap) && aCurve.rpms.includes(lookup.nearestRpm)) {
            const ar = aCurve.rpms.indexOf(lookup.nearestRpm);
            const am = aCurve.maps.indexOf(lookup.nearestMap);
            const av = aCurve.grid[ar][am];
            if (av !== null && lookup.val !== null) {
                const d = Math.round((lookup.val - av) * 10) / 10;
                deltaStr = `${d >= 0 ? "+" : ""}${d.toFixed(1)}° vs A-Curve`;
            }
        }

        const rpmNum = document.getElementById("pmagRpmInput");
        const rpmRange = document.getElementById("pmagRpmRange");
        const mapNum = document.getElementById("pmagMapInput");
        const mapRange = document.getElementById("pmagMapRange");
        const altNum = document.getElementById("pmagAltInput");
        if (rpmNum) rpmNum.value = String(state.pmag.rpm);
        if (rpmRange) rpmRange.value = String(state.pmag.rpm);
        if (mapNum) mapNum.value = String(state.pmag.mapInhg);
        if (mapRange) mapRange.value = String(state.pmag.mapInhg);
        if (altNum && document.activeElement !== altNum) altNum.value = String(isaAlt);

        const readoutHost = document.getElementById("pmagReadoutCard");
        if (readoutHost) {
            readoutHost.replaceChildren(
                el("div", { className: "wiring-kpi-label", textContent: curve.label }),
                el("div", {
                    className: "pmag-readout-main",
                    textContent: lookup.val !== null ? `${lookup.val.toFixed(1)}° BTDC` : "—",
                }),
                el("div", { className: "pmag-readout-meta" }, [
                    el("span", { textContent: `Cell: ${lookup.nearestRpm} RPM @ ${lookup.nearestMap} inHg` }),
                    el("span", { textContent: `ISA Altitude: ${isaAlt.toLocaleString()} ft` }),
                    el("span", { textContent: deltaStr }),
                ])
            );
        }

        const curveSubtitle = document.getElementById("pmagCurveSubtitle");
        if (curveSubtitle) {
            curveSubtitle.textContent = `${curve.subtitle} · Range ${curve.min_deg.toFixed(1)}° – ${curve.max_deg.toFixed(1)}° BTDC`;
        }
        const curveDesc = document.getElementById("pmagCurveDescription");
        if (curveDesc) {
            curveDesc.textContent = curve.description || "";
        }

        // Heatmap table
        const heatmapHost = document.getElementById("pmagHeatmapWrap");
        if (heatmapHost) {
            const mapHeaders = curve.maps.map((m) =>
                el("th", null, [
                    el("span", { textContent: `${m}"` }),
                    el("span", { className: "pmag-alt-sub", textContent: `${mapToAltFt(m, data.isa_ref_inhg).toLocaleString()}ft` }),
                ])
            );

            const bodyRows = curve.rpms.map((rpmVal, rIdx) => {
                const cells = curve.maps.map((mapVal, mIdx) => {
                    const deg = curve.grid[rIdx][mIdx];
                    let displayVal = deg !== null ? deg.toFixed(1) : "—";
                    let colors = heatmapColor(deg);

                    if (state.pmag.showDelta && aCurve) {
                        const ar = aCurve.rpms.indexOf(rpmVal);
                        const am = aCurve.maps.indexOf(mapVal);
                        if (ar !== -1 && am !== -1 && aCurve.grid[ar][am] !== null && deg !== null) {
                            const d = Math.round((deg - aCurve.grid[ar][am]) * 10) / 10;
                            displayVal = `${d >= 0 ? "+" : ""}${d.toFixed(1)}`;
                            colors = deltaColor(d);
                        } else {
                            displayVal = "·";
                            colors = { bg: "var(--w-surface-alt)", fg: "var(--w-text-muted)" };
                        }
                    }

                    const isSelected = rIdx === lookup.rIdx && mIdx === lookup.mIdx;
                    const isCrosshair = !isSelected && (rIdx === lookup.rIdx || mIdx === lookup.mIdx);

                    return el("td", {
                        className: `pmag-cell ${isSelected ? "is-selected" : ""} ${isCrosshair ? "is-crosshair" : ""}`,
                        style: { backgroundColor: colors.bg, color: `${colors.fg}` },
                        title: `${rpmVal} RPM @ ${mapVal} inHg (${mapToAltFt(mapVal, data.isa_ref_inhg).toLocaleString()} ft): ${deg !== null ? deg.toFixed(1) + "° BTDC" : "N/A"}`,
                        textContent: displayVal,
                        onClick: () => {
                            state.pmag.rpm = rpmVal;
                            state.pmag.mapInhg = mapVal;
                            renderPmag();
                        },
                    });
                });

                return el("tr", null, [
                    el("th", { className: "pmag-rpm-th", textContent: `${rpmVal}` }),
                    ...cells,
                ]);
            });

            heatmapHost.replaceChildren(
                el("table", { className: "pmag-heatmap-table" }, [
                    el("thead", null, el("tr", null, [
                        el("th", { className: "pmag-rpm-th", textContent: "RPM \\ MAP" }),
                        ...mapHeaders,
                    ])),
                    el("tbody", null, bodyRows),
                ])
            );
        }

        renderPmagSvgChart(curve, lookup);
    }

    function renderPmagSvgChart(curve, lookup) {
        const legendHost = document.getElementById("pmagLegendChips");
        const chartWrap = document.getElementById("pmagChartWrap");
        if (!legendHost || !chartWrap) return;

        legendHost.replaceChildren(
            el("button", {
                type: "button",
                className: "pmag-legend-chip",
                textContent: "All",
                onClick: () => {
                    state.pmag.visibleMaps = new Set(curve.maps);
                    renderPmagSvgChart(curve, lookup);
                },
            }),
            el("button", {
                type: "button",
                className: "pmag-legend-chip",
                textContent: "Cruise (18–24\")",
                onClick: () => {
                    state.pmag.visibleMaps = new Set(curve.maps.filter((m) => m >= 18 && m <= 24));
                    renderPmagSvgChart(curve, lookup);
                },
            }),
            ...curve.maps.map((m, idx) => {
                const color = MAP_COLORS[idx % MAP_COLORS.length];
                const active = state.pmag.visibleMaps.has(m);
                return el(
                    "button",
                    {
                        type: "button",
                        className: `pmag-legend-chip ${active ? "" : "inactive"}`,
                        onClick: () => {
                            if (state.pmag.visibleMaps.has(m)) {
                                if (state.pmag.visibleMaps.size > 1) state.pmag.visibleMaps.delete(m);
                            } else {
                                state.pmag.visibleMaps.add(m);
                            }
                            renderPmagSvgChart(curve, lookup);
                        },
                    },
                    [
                        el("span", { style: { width: "8px", height: "8px", borderRadius: "50%", background: color, display: "inline-block" } }),
                        el("span", { textContent: `${m}"` }),
                    ]
                );
            })
        );

        const W = 820;
        const H = 310;
        const padL = 50;
        const padR = 24;
        const padT = 18;
        const padB = 36;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;

        const minY = Math.floor((curve.min_deg - 1) / 2) * 2;
        const maxY = Math.ceil((curve.max_deg + 1) / 2) * 2;
        const rpms = curve.rpms;
        const xForIdx = (i) => (rpms.length <= 1 ? padL + plotW / 2 : padL + (i / (rpms.length - 1)) * plotW);
        const yForDeg = (deg) => padT + plotH - ((deg - minY) / Math.max(1, maxY - minY)) * plotH;

        const svgNS = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(svgNS, "svg");
        svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
        svg.style.width = "100%";
        svg.style.maxHeight = "330px";
        svg.style.display = "block";

        const isDark = document.body.classList.contains("dark-mode");
        const gridStroke = isDark ? "#2d313a" : "#e2e8f0";
        const textFill = isDark ? "#cbd5e1" : "#475569";

        // Y gridlines
        for (let yVal = minY; yVal <= maxY; yVal += 2) {
            const y = yForDeg(yVal);
            const line = document.createElementNS(svgNS, "line");
            line.setAttribute("x1", padL);
            line.setAttribute("x2", W - padR);
            line.setAttribute("y1", y);
            line.setAttribute("y2", y);
            line.setAttribute("stroke", gridStroke);
            line.setAttribute("stroke-width", "1");
            svg.appendChild(line);

            const lbl = document.createElementNS(svgNS, "text");
            lbl.setAttribute("x", padL - 8);
            lbl.setAttribute("y", y + 4);
            lbl.setAttribute("text-anchor", "end");
            lbl.setAttribute("font-size", "11");
            lbl.setAttribute("fill", textFill);
            lbl.textContent = `${yVal}°`;
            svg.appendChild(lbl);
        }

        // X gridlines & labels
        rpms.forEach((rpmVal, i) => {
            const x = xForIdx(i);
            const line = document.createElementNS(svgNS, "line");
            line.setAttribute("x1", x);
            line.setAttribute("x2", x);
            line.setAttribute("y1", padT);
            line.setAttribute("y2", H - padB);
            line.setAttribute("stroke", gridStroke);
            line.setAttribute("stroke-dasharray", "3 3");
            svg.appendChild(line);

            const lbl = document.createElementNS(svgNS, "text");
            lbl.setAttribute("x", x);
            lbl.setAttribute("y", H - padB + 18);
            lbl.setAttribute("text-anchor", "middle");
            lbl.setAttribute("font-size", "11");
            lbl.setAttribute("fill", textFill);
            lbl.textContent = `${rpmVal}`;
            svg.appendChild(lbl);
        });

        // Polylines per visible MAP
        curve.maps.forEach((m, mIdx) => {
            if (!state.pmag.visibleMaps.has(m)) return;
            const color = MAP_COLORS[mIdx % MAP_COLORS.length];
            const pts = [];
            rpms.forEach((_, rIdx) => {
                const v = curve.grid[rIdx][mIdx];
                if (v !== null && v !== undefined) {
                    pts.push(`${xForIdx(rIdx).toFixed(1)},${yForDeg(v).toFixed(1)}`);
                }
            });
            if (pts.length > 0) {
                const poly = document.createElementNS(svgNS, "polyline");
                poly.setAttribute("fill", "none");
                poly.setAttribute("stroke", color);
                poly.setAttribute("stroke-width", m === lookup.nearestMap ? "3.2" : "1.8");
                poly.setAttribute("opacity", m === lookup.nearestMap ? "1" : "0.8");
                poly.setAttribute("points", pts.join(" "));
                svg.appendChild(poly);

                rpms.forEach((_, rIdx) => {
                    const v = curve.grid[rIdx][mIdx];
                    if (v === null || v === undefined) return;
                    const dot = document.createElementNS(svgNS, "circle");
                    dot.setAttribute("cx", xForIdx(rIdx));
                    dot.setAttribute("cy", yForDeg(v));
                    dot.setAttribute("r", m === lookup.nearestMap && rIdx === lookup.rIdx ? "6" : "3");
                    dot.setAttribute("fill", color);
                    if (m === lookup.nearestMap && rIdx === lookup.rIdx) {
                        dot.setAttribute("stroke", isDark ? "#ffffff" : "#0f172a");
                        dot.setAttribute("stroke-width", "2");
                    }
                    svg.appendChild(dot);
                });
            }
        });

        // Hover crosshair + tooltip
        const hoverLine = document.createElementNS(svgNS, "line");
        hoverLine.setAttribute("y1", padT);
        hoverLine.setAttribute("y2", H - padB);
        hoverLine.setAttribute("stroke", "#38bdf8");
        hoverLine.setAttribute("stroke-width", "1.5");
        hoverLine.setAttribute("visibility", "hidden");
        svg.appendChild(hoverLine);

        const tooltip = el("div", { className: "pmag-chart-tooltip", hidden: true });

        svg.addEventListener("mousemove", (ev) => {
            const rect = svg.getBoundingClientRect();
            const relX = ((ev.clientX - rect.left) / rect.width) * W;
            let bestR = 0;
            let bestD = Infinity;
            rpms.forEach((_, i) => {
                const d = Math.abs(xForIdx(i) - relX);
                if (d < bestD) {
                    bestD = d;
                    bestR = i;
                }
            });
            const hx = xForIdx(bestR);
            hoverLine.setAttribute("x1", hx);
            hoverLine.setAttribute("x2", hx);
            hoverLine.setAttribute("visibility", "visible");

            const items = [];
            curve.maps.forEach((m, mIdx) => {
                if (!state.pmag.visibleMaps.has(m)) return;
                const v = curve.grid[bestR][mIdx];
                if (v !== null) {
                    items.push(
                        el("div", { style: { display: "flex", justifyContent: "space-between", gap: "0.8rem" } }, [
                            el("span", { style: { color: MAP_COLORS[mIdx % MAP_COLORS.length], fontWeight: 700 }, textContent: `${m}"` }),
                            el("span", { textContent: `${v.toFixed(1)}°` }),
                        ])
                    );
                }
            });
            tooltip.replaceChildren(
                el("div", { style: { fontWeight: 800, marginBottom: "0.2rem" }, textContent: `${rpms[bestR]} RPM` }),
                ...items.slice(0, 10),
                items.length > 10 ? el("div", { style: { fontSize: "0.7rem", color: "var(--w-text-muted)" }, textContent: `+${items.length - 10} more MAPs` }) : null
            );
            tooltip.hidden = false;
            tooltip.style.left = `${Math.min(rect.width - 150, Math.max(8, ev.clientX - rect.left + 12))}px`;
            tooltip.style.top = "10px";
        });

        svg.addEventListener("mouseleave", () => {
            hoverLine.setAttribute("visibility", "hidden");
            tooltip.hidden = true;
        });

        chartWrap.replaceChildren(svg, tooltip);
    }

    // =========================================================================
    // APP MOUNT & TAB ROUTING
    // =========================================================================
    function switchTab(tabId) {
        state.activeTab = tabId;
        if (window.location.hash !== `#${tabId}`) {
            history.replaceState(null, "", `#${tabId}`);
        }
        document.querySelectorAll(".wiring-tab-btn").forEach((btn) => {
            btn.setAttribute("aria-selected", btn.dataset.tab === tabId ? "true" : "false");
        });
        document.querySelectorAll(".wiring-tab-panel").forEach((panel) => {
            panel.hidden = panel.dataset.tab !== tabId;
        });

        if (tabId === "schematics") {
            loadDrawio();
        } else if (tabId === "pinouts") {
            loadPinouts();
        } else if (tabId === "pmag") {
            loadPmag();
        }
    }

    function mountApp() {
        const root = document.getElementById("wiringAppRoot");
        if (!root) return;

        // Build shell
        const schematicsPanel = el("section", { className: "wiring-tab-panel", role: "tabpanel", "data-tab": "schematics" }, [
            el("div", { id: "wiringSchematicCard", className: "wiring-card wiring-schematic-card" }, [
                el("div", { className: "wiring-schematic-toolbar" }, [
                    el("div", { id: "wiringPagePills", className: "wiring-page-pills" }),
                    el("div", { className: "wiring-schematic-actions" }, [
                        el("button", {
                            type: "button",
                            id: "wiringBlueprintBtn",
                            className: "wiring-btn",
                            textContent: "🌓 Blueprint Invert",
                            onClick: () => {
                                state.drawio.blueprintInvert = !state.drawio.blueprintInvert;
                                document.getElementById("wiringSchematicStage").classList.toggle("blueprint-invert", state.drawio.blueprintInvert);
                                document.getElementById("wiringBlueprintBtn").classList.toggle("active", state.drawio.blueprintInvert);
                            },
                        }),
                        el("button", {
                            type: "button",
                            id: "wiringFullscreenBtn",
                            className: "wiring-btn",
                            textContent: "⛶ Fullscreen",
                            onClick: () => {
                                state.drawio.fullscreen = !state.drawio.fullscreen;
                                document.getElementById("wiringSchematicCard").classList.toggle("is-fullscreen", state.drawio.fullscreen);
                                document.getElementById("wiringFullscreenBtn").textContent = state.drawio.fullscreen ? "✕ Exit Fullscreen" : "⛶ Fullscreen";
                                state.drawio.renderedKey = null;
                                renderActiveDiagram();
                            },
                        }),
                        el("a", {
                            className: "wiring-btn",
                            href: `${DATA_BASE}/data/N890GF_Wiring_Schematics.drawio`,
                            download: "N890GF_Wiring_Schematics.drawio",
                            textContent: "⬇ Download .drawio",
                        }),
                    ]),
                ]),
                el("div", { className: "wiring-schematic-hint" }, [
                    el("span", { textContent: "All 5 schematic pages self-hosted via local draw.io vector engine." }),
                    el("span", { textContent: "Tip: Use zoom controls, scroll, or Fullscreen when inspecting Full Wire Harness." }),
                ]),
                el("div", { id: "wiringSchematicStage", className: "wiring-schematic-stage" }),
            ]),
        ]);

        let searchTimer = null;
        const pinoutsPanel = el("section", { className: "wiring-tab-panel", role: "tabpanel", "data-tab": "pinouts", hidden: true }, [
            el("div", { id: "wiringKpiGrid", className: "wiring-kpi-grid" }),
            el("div", { className: "wiring-filter-bar" }, [
                el("div", { className: "wiring-filter-row" }, [
                    el("input", {
                        type: "search",
                        className: "wiring-input wiring-search-input",
                        placeholder: "Search pin, connector, wire color, switch, breaker, or note...",
                        onInput: (e) => {
                            const val = e.target.value;
                            clearTimeout(searchTimer);
                            searchTimer = setTimeout(() => {
                                state.pinouts.search = val;
                                renderPinouts();
                            }, 80);
                        },
                    }),
                    el("select", {
                        id: "pinoutSectionSelect",
                        className: "wiring-select",
                        onChange: (e) => {
                            state.pinouts.section = e.target.value;
                            renderPinouts();
                        },
                    }),
                    el("select", {
                        id: "pinoutSwitchSelect",
                        className: "wiring-select",
                        onChange: (e) => {
                            state.pinouts.switchFilter = e.target.value;
                            renderPinouts();
                        },
                    }),
                ]),
                el("div", { className: "wiring-filter-row", style: { justifyContent: "space-between" } }, [
                    el("div", { className: "wiring-filter-row" }, [
                        ...["ALL", "Done", "In Progress", "Not Started"].map((st) =>
                            el("button", {
                                type: "button",
                                className: `wiring-btn pinout-status-btn ${st === "ALL" ? "active" : ""}`,
                                textContent: st === "ALL" ? "All Statuses" : st,
                                onClick: (e) => {
                                    state.pinouts.status = st;
                                    document.querySelectorAll(".pinout-status-btn").forEach((b) => b.classList.remove("active"));
                                    e.currentTarget.classList.add("active");
                                    renderPinouts();
                                },
                            })
                        ),
                        el("label", { className: "wiring-checkbox-label" }, [
                            el("input", {
                                type: "checkbox",
                                onChange: (e) => {
                                    state.pinouts.hideUnused = e.target.checked;
                                    renderPinouts();
                                },
                            }),
                            el("span", { textContent: "Hide Unused Pins" }),
                        ]),
                    ]),
                    el("div", { className: "wiring-filter-row" }, [
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "Expand All",
                            onClick: () => {
                                state.pinouts.data.sections.forEach((s) => s.connectors.forEach((c) => state.pinouts.openConnectors.add(c.id)));
                                renderPinouts();
                            },
                        }),
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "Collapse All",
                            onClick: () => {
                                state.pinouts.openConnectors.clear();
                                renderPinouts();
                            },
                        }),
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "⬇ Export CSV",
                            onClick: exportFilteredPinoutsCsv,
                        }),
                        el("button", {
                            type: "button",
                            className: "wiring-btn",
                            textContent: "🖨 Print",
                            onClick: () => window.print(),
                        }),
                    ]),
                ]),
            ]),
            el("div", { id: "wiringPinoutsBody" }),
        ]);

        const pmagPanel = el("section", { className: "wiring-tab-panel", role: "tabpanel", "data-tab": "pmag", hidden: true }, [
            el("div", { className: "pmag-layout" }, [
                el("div", { className: "wiring-card" }, [
                    el("div", { style: { padding: "0.85rem 1rem", display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: "0.7rem" } }, [
                        el("div", { id: "pmagCurvePills", className: "pmag-curve-pills" }),
                        el("label", { className: "wiring-checkbox-label" }, [
                            el("input", {
                                type: "checkbox",
                                onChange: (e) => {
                                    state.pmag.showDelta = e.target.checked;
                                    renderPmag();
                                },
                            }),
                            el("span", { textContent: "Show Δ vs A-Curve" }),
                        ]),
                    ]),
                    el("div", { id: "pmagCustomBar", className: "pmag-custom-bar", hidden: true }),
                ]),
                el("div", { className: "pmag-controls-grid" }, [
                    el("div", { className: "wiring-card pmag-lookup-box" }, [
                        el("div", { className: "pmag-field" }, [
                            el("label", { for: "pmagRpmInput", textContent: "Target RPM" }),
                            el("input", {
                                id: "pmagRpmInput",
                                type: "number",
                                className: "wiring-input",
                                min: "1800",
                                max: "2700",
                                step: "100",
                                onInput: (e) => {
                                    const v = parseFloat(e.target.value);
                                    if (Number.isFinite(v)) {
                                        state.pmag.rpm = Math.max(1800, Math.min(2700, v));
                                        renderPmag();
                                    }
                                },
                            }),
                            el("input", {
                                id: "pmagRpmRange",
                                type: "range",
                                min: "1800",
                                max: "2700",
                                step: "100",
                                onInput: (e) => {
                                    state.pmag.rpm = parseFloat(e.target.value);
                                    renderPmag();
                                },
                            }),
                        ]),
                        el("div", { className: "pmag-field" }, [
                            el("label", { for: "pmagMapInput", textContent: "MAP (inHg)" }),
                            el("input", {
                                id: "pmagMapInput",
                                type: "number",
                                className: "wiring-input",
                                min: "13",
                                max: "30",
                                step: "0.5",
                                onInput: (e) => {
                                    const v = parseFloat(e.target.value);
                                    if (Number.isFinite(v)) {
                                        state.pmag.mapInhg = Math.max(13, Math.min(30, v));
                                        renderPmag();
                                    }
                                },
                            }),
                            el("input", {
                                id: "pmagMapRange",
                                type: "range",
                                min: "13",
                                max: "30",
                                step: "0.5",
                                onInput: (e) => {
                                    state.pmag.mapInhg = parseFloat(e.target.value);
                                    renderPmag();
                                },
                            }),
                        ]),
                        el("div", { className: "pmag-field" }, [
                            el("label", { for: "pmagAltInput", textContent: "ISA Altitude (ft)" }),
                            el("input", {
                                id: "pmagAltInput",
                                type: "number",
                                className: "wiring-input",
                                min: "-500",
                                max: "22000",
                                step: "500",
                                onInput: (e) => {
                                    const alt = parseFloat(e.target.value);
                                    if (Number.isFinite(alt) && state.pmag.data) {
                                        state.pmag.mapInhg = Math.max(13, Math.min(30, altFtToMap(alt, state.pmag.data.isa_ref_inhg)));
                                        renderPmag();
                                    }
                                },
                            }),
                            el("span", { style: { fontSize: "0.74rem", color: "var(--w-text-muted)" }, textContent: "2-way synced w/ MAP" }),
                        ]),
                    ]),
                    el("div", { id: "pmagReadoutCard", className: "wiring-card pmag-readout-card" }),
                ]),
                el("div", { className: "wiring-card" }, [
                    el("div", { style: { padding: "0.75rem 1rem 0", display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: "0.5rem" } }, [
                        el("strong", { textContent: "Ignition Advance Heatmap (° BTDC)" }),
                        el("span", { id: "pmagCurveSubtitle", style: { fontSize: "0.8rem", color: "var(--w-text-muted)" } }),
                    ]),
                    el("div", { id: "pmagCurveDescription", style: { padding: "0.2rem 1rem 0", fontSize: "0.78rem", color: "var(--w-text-muted)" } }),
                    el("div", { id: "pmagHeatmapWrap", className: "pmag-heatmap-wrap" }),
                ]),
                el("div", { className: "wiring-card pmag-chart-card" }, [
                    el("div", { className: "pmag-chart-header" }, [
                        el("strong", { textContent: "Advance vs RPM (by MAP)" }),
                        el("div", { id: "pmagLegendChips", className: "pmag-legend-chips" }),
                    ]),
                    el("div", { id: "pmagChartWrap", className: "pmag-chart-svg-wrap" }),
                ]),
            ]),
        ]);

        const header = el("div", { className: "wiring-hero" }, [
            el("div", null, [
                el("h1", { className: "wiring-hero-title", textContent: "⚡ N890GF Electrical, Wiring & PMAG Reference" }),
                el("p", { className: "wiring-hero-subtitle", textContent: "Self-hosted schematics (5 pages), connector pinouts, and ignition timing advance curves." }),
            ]),
            el("div", { className: "wiring-tablist", role: "tablist" }, [
                el("button", { type: "button", role: "tab", className: "wiring-tab-btn", "data-tab": "schematics", "aria-selected": "true", textContent: "📐 Wiring Schematics", onClick: () => switchTab("schematics") }),
                el("button", { type: "button", role: "tab", className: "wiring-tab-btn", "data-tab": "pinouts", "aria-selected": "false", textContent: "🔌 Wiring Pinouts", onClick: () => switchTab("pinouts") }),
                el("button", { type: "button", role: "tab", className: "wiring-tab-btn", "data-tab": "pmag", "aria-selected": "false", textContent: "🔥 PMAG Timing Map", onClick: () => switchTab("pmag") }),
            ]),
        ]);

        root.replaceChildren(el("div", { className: "wiring-shell" }, [header, schematicsPanel, pinoutsPanel, pmagPanel]));

        document.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape" && state.drawio.fullscreen) {
                state.drawio.fullscreen = false;
                document.getElementById("wiringSchematicCard").classList.remove("is-fullscreen");
                document.getElementById("wiringFullscreenBtn").textContent = "⛶ Fullscreen";
                state.drawio.renderedKey = null;
                renderActiveDiagram();
            }
        });

        window.addEventListener("resize", () => {
            if (state.activeTab === "schematics" && state.drawio.loaded) {
                state.drawio.renderedKey = null;
                renderActiveDiagram();
            }
        });

        const hash = (window.location.hash || "").replace("#", "");
        const initialTab = ["schematics", "pinouts", "pmag"].includes(hash) ? hash : "schematics";
        switchTab(initialTab);
    }

    window.WiringApp = {
        switchTab,
        refreshTheme: () => {
            if (state.activeTab === "pmag" && state.pmag.loaded) {
                renderPmag();
            }
        },
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", mountApp);
    } else {
        mountApp();
    }
})();
