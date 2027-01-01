
const Z = 12, TS = 256, R = Math.PI / 180;
const HALF = 45, AZ0 = -120, DAZ = 7.5, NAZ = 33;
const TILT = 25 * R, PR = 0.8;

const $ = i => document.getElementById(i);

const map = L.map('map').setView([30.41, 79.32], 12);

const sat = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    {
        maxZoom: 18,
        attribution: 'Imagery © Esri'
    }
).addTo(map);

const osm = L.tileLayer(
    'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    {
        maxZoom: 18,
        attribution: '© OpenStreetMap contributors'
    }
);

L.control.layers({
    Satellite: sat,
    Map: osm
}).addTo(map);

let S = null;
let layer = null;
let marks = [];
let picks = [];
let run = 0;
let bestMarkers = [];
let monthlyChart = null;

const lonX = lon => (lon + 180) / 360 * 2 ** Z * TS;

const latY = lat =>
    (1 - Math.asinh(Math.tan(lat * R)) / Math.PI)
    / 2 * 2 ** Z * TS;

const xLon = x => x / (2 ** Z * TS) * 360 - 180;

const yLat = y =>
    Math.atan(
        Math.sinh(Math.PI * (1 - 2 * y / (2 ** Z * TS)))
    ) / R;

const formatNumber = n =>
    Math.round(n).toLocaleString('en-IN');

function say(t, e) {
    $('status').textContent = t;
    $('status').className = e ? 'err' : '';
}

async function getJSON(u) {
    const r = await fetch(u);

    if (!r.ok) {
        throw Error('Service answered ' + r.status);
    }

    return r.json();
}


// ==========================================
// LOCATION SEARCH
// ==========================================

async function find(q) {

    try {

        const g = await getJSON(
            'https://geocoding-api.open-meteo.com/v1/search?count=10&countryCode=IN&name='
            + encodeURIComponent(q)
        );

        const l = g.results || [];

        const p =
            l.find(x => x.admin1 === 'Uttarakhand')
            || l[0];

        if (p) {

            return {
                lat: p.latitude,
                lon: p.longitude,
                name: [
                    p.name,
                    p.admin2,
                    p.admin1
                ].filter(Boolean).join(', ')
            };
        }

    } catch (e) {}

    const n = await getJSON(
        'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=in&q='
        + encodeURIComponent(q)
    );

    if (!n.length) {

        throw Error(
            'Village not found. Move the map there and use the button below the search box.'
        );
    }

    return {
        lat: +n[0].lat,
        lon: +n[0].lon,
        name: n[0].display_name
    };
}


// ==========================================
// TERRAIN ELEVATION
// ==========================================

function tile(x, y) {

    return new Promise((ok, no) => {

        const i = new Image();

        i.crossOrigin = 'anonymous';

        i.onload = () => ok(i);

        i.onerror = () => no(
            Error('The height map did not load. Check your internet.')
        );

        i.src =
            `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`;
    });
}

async function heights(lat, lon) {

    const cx = lonX(lon);
    const cy = latY(lat);

    const tx = Math.floor(cx / TS) - 1;
    const ty = Math.floor(cy / TS) - 1;

    const W = TS * 3;

    const c = document.createElement('canvas');

    c.width = c.height = W;

    const g = c.getContext('2d', {
        willReadFrequently: true
    });

    const jobs = [];

    for (let j = 0; j < 3; j++) {

        for (let i = 0; i < 3; i++) {

            jobs.push(
                tile(tx + i, ty + j).then(
                    m => g.drawImage(m, i * TS, j * TS)
                )
            );
        }
    }

    await Promise.all(jobs);

    const d = g.getImageData(0, 0, W, W).data;

    const h = new Float32Array(W * W);

    for (let k = 0; k < h.length; k++) {

        h[k] =
            d[4 * k] * 256
            + d[4 * k + 1]
            + d[4 * k + 2] / 256
            - 32768;
    }

    return {
        h,
        W,
        ox: tx * TS,
        oy: ty * TS,
        cx: Math.round(cx - tx * TS),
        cy: Math.round(cy - ty * TS),
        m: 156543.034 * Math.cos(lat * R) / 2 ** Z
    };
}


// ==========================================
// WEATHER DATA
// ==========================================

async function weather(lat, lon) {

    const y = new Date().getUTCFullYear() - 1;

    const w = await getJSON(
        `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}&start_date=${y}-01-01&end_date=${y}-12-31&hourly=direct_normal_irradiance,diffuse_radiation&timezone=GMT`
    );

    const D = new Float64Array(288);
    const F = new Float64Array(288);
    const N = new Float64Array(288);

    w.hourly.time.forEach((t, i) => {

        const a = w.hourly.direct_normal_irradiance[i];

        const b = w.hourly.diffuse_radiation[i];

        if (a == null || b == null) return;

        const k =
            (+t.slice(5, 7) - 1) * 24
            + +t.slice(11, 13);

        D[k] += a;
        F[k] += b;
        N[k]++;
    });

    if (!N.some(v => v)) {
        throw Error('No weather');
    }

    for (let k = 0; k < 288; k++) {

        if (N[k]) {

            D[k] /= N[k];
            F[k] /= N[k];
        }
    }

    return {
        D,
        F,
        year: y
    };
}


// ==========================================
// SOLAR POSITION
// ==========================================

const MD = [
    31, 28, 31, 30, 31, 30,
    31, 31, 30, 31, 30, 31
];

const MID = [
    17, 47, 75, 105, 135, 162,
    198, 228, 258, 288, 318, 344
];

function sun(lat, lon, n, utc) {

    const B = 2 * Math.PI * (n - 81) / 364;

    const eot =
        9.87 * Math.sin(2 * B)
        - 7.53 * Math.cos(B)
        - 1.5 * Math.sin(B);

    const dec =
        23.45 * R *
        Math.sin(2 * Math.PI * (284 + n) / 365);

    const w =
        15 * (utc + lon / 15 + eot / 60 - 12) * R;

    const s =
        Math.sin(lat * R) * Math.sin(dec)
        + Math.cos(lat * R) * Math.cos(dec) * Math.cos(w);

    return {

        alt: Math.asin(
            Math.max(-1, Math.min(1, s))
        ),

        az: Math.atan2(
            Math.sin(w),
            Math.cos(w) * Math.sin(lat * R)
            - Math.tan(dec) * Math.cos(lat * R)
        )
    };
}

function sunList(lat, lon, wx) {

    const out = [];

    for (let m = 0; m < 12; m++) {

        for (let h = 0; h < 24; h++) {

            for (let k = 0; k < 3; k++) {

                const s = sun(
                    lat,
                    lon,
                    MID[m],
                    (h - 1 + (k + 0.5) / 3 + 24) % 24
                );

                if (s.alt <= 0.01) continue;

                let dni, dif;

                if (wx) {

                    dni = wx.D[m * 24 + h];
                    dif = wx.F[m * 24 + h];

                } else {

                    const a = 1 / Math.sin(s.alt);

                    dni = 1353 * 0.7 ** (a ** 0.678);

                    dif =
                        0.1 * dni
                        + 40 * Math.sin(s.alt);
                }

                const ci = Math.max(

                    Math.sin(s.alt) * Math.cos(TILT)

                    + Math.cos(s.alt)
                    * Math.sin(TILT)
                    * Math.cos(s.az),

                    0
                );

                const u = MD[m] / 3 / 1000 * PR;

                out.push({

                    m,

                    alt: s.alt,

                    b: (s.az / R - AZ0) / DAZ,

                    beam: dni * ci * u,

                    dif:
                        dif *
                        (1 + Math.cos(TILT)) / 2 * u
                });
            }
        }
    }

    return out;
}


// ==========================================
// MOUNTAIN HORIZON
// ==========================================

function horizon(T, x, y, out) {

    const W = T.W;
    const h = T.h;

    const h0 = h[y * W + x] + 2;

    for (let a = 0; a < NAZ; a++) {

        const az = (AZ0 + a * DAZ) * R;

        const dx = -Math.sin(az);
        const dy = Math.cos(az);

        let best = 0;

        for (let r = 1.5; ; r *= 1.06) {

            const px = x + dx * r;
            const py = y + dy * r;

            const ix = px | 0;
            const iy = py | 0;

            if (
                px < 0 ||
                py < 0 ||
                ix >= W - 1 ||
                iy >= W - 1 ||
                r > 330
            ) break;

            const fx = px - ix;
            const fy = py - iy;

            const k = iy * W + ix;

            const z =
                (
                    h[k] * (1 - fx)
                    + h[k + 1] * fx
                ) * (1 - fy)

                + (
                    h[k + W] * (1 - fx)
                    + h[k + W + 1] * fx
                ) * fy;

            const d = r * T.m;

            const t =
                (z - h0 - 0.87 * d * d / 12742000)
                / d;

            if (t > best) best = t;
        }

        out[a] = Math.atan(best);
    }
}


// ==========================================
// ENERGY AND SHADE CALCULATIONS
// ==========================================

function cell(T, x, y, suns, H) {

    horizon(T, x, y, H);

    let tot = 0;
    let lost = 0;
    let dt = 0;
    let dl = 0;

    const monthlyTotal = new Array(12).fill(0);

    const monthlyLost = new Array(12).fill(0);

    for (const s of suns) {

        const b = Math.min(
            Math.max(s.b, 0),
            NAZ - 1
        );

        const i = Math.min(b | 0, NAZ - 2);

        const e =
            H[i] + (H[i + 1] - H[i]) * (b - i);

        const f = s.beam + s.dif;

        tot += f;

        monthlyTotal[s.m] += f;

        if (s.m === 11) dt += f;

        if (s.alt < e) {

            lost += s.beam;

            monthlyLost[s.m] += s.beam;

            if (s.m === 11) dl += s.beam;
        }
    }

    const W = T.W;
    const h = T.h;
    const k = y * W + x;

    const sl = Math.atan(

        Math.hypot(
            h[k + 1] - h[k - 1],
            h[k + W] - h[k - W]
        ) / (2 * T.m)

    ) / R;

    return {

        units: tot - lost,

        totalEnergy: tot,

        lostEnergy: lost,

        loss: tot > 0 ? 100 * lost / tot : 0,

        dec: dt > 0 ? 100 * dl / dt : 0,

        slope: sl,

        height: h[k],

        monthlyTotal,

        monthlyLost,

        monthlyEnergy: monthlyTotal.map(
            (value, i) => value - monthlyLost[i]
        ),

        // Data required for sunlight timings

        horizonAngles: new Float32Array(H),

        latitude: yLat(T.oy + y + 0.5),

        longitude: xLon(T.ox + x + 0.5)
    };
}


// ==========================================
// AREA ANALYSIS AND HEATMAP
// ==========================================

async function analyse(p) {

    bestMarkers.forEach(marker => marker.remove());

    bestMarkers = [];

    const id = ++run;

    picks = [];

    marks.forEach(m => m.remove());

    marks = [];

    if (layer) {

        layer.remove();

        layer = null;
    }

    S = null;

    show();

    map.setView([p.lat, p.lon], 14);

    say(
        'Loading mountains and weather for '
        + p.name + ' …'
    );

    const [T, wx] = await Promise.all([

        heights(p.lat, p.lon),

        weather(p.lat, p.lon).catch(() => null)
    ]);

    if (id !== run) return;

    say('Calculating the sun for every point …');

    await new Promise(r => setTimeout(r, 30));

    if (id !== run) return;

    const suns = sunList(p.lat, p.lon, wx);

    const N = 2 * HALF + 1;

    const cells = [];

    const H = new Float32Array(NAZ);

    for (let j = 0; j < N; j++) {

        for (let i = 0; i < N; i++) {

            cells.push(

                cell(
                    T,
                    T.cx - HALF + i,
                    T.cy - HALF + j,
                    suns,
                    H
                )
            );
        }

        if (j % 10 === 9) {

            await new Promise(r => setTimeout(r));

            if (id !== run) return;
        }
    }

    const v = cells.map(c => c.units)
        .sort((a, b) => a - b);

    const lo = v[(v.length * .02) | 0];

    const hi = v[(v.length * .98) | 0];

    const c = document.createElement('canvas');

    c.width = c.height = N;

    const g = c.getContext('2d');

    const im = g.createImageData(N, N);

    cells.forEach((q, k) => {

        const t = Math.min(

            Math.max(
                (q.units - lo) / Math.max(hi - lo, 1),
                0
            ),

            1
        );

        const A = [192, 57, 43];
        const B = [242, 210, 75];
        const C = [46, 158, 79];

        const u = t < .5

            ? A.map(
                (a, i) => a + (B[i] - a) * t * 2
            )

            : B.map(
                (a, i) => a + (C[i] - a) * (t * 2 - 1)
            );

        const col =
            q.slope > 30 ? [120, 120, 120] : u;

        im.data.set(

            [...col, q.slope > 30 ? 120 : 165],

            4 * k
        );
    });

    g.putImageData(im, 0, 0);

    const X = T.ox + T.cx - HALF;

    const Y = T.oy + T.cy - HALF;

    layer = L.imageOverlay(

        c.toDataURL(),

        [
            [yLat(Y + N), xLon(X)],
            [yLat(Y), xLon(X + N)]
        ]

    ).addTo(map);

    map.fitBounds(layer.getBounds());

    S = {
        cells,
        N,
        X,
        Y,
        name: p.name
    };

    recommendBestLocation();

    $('src').textContent = wx

        ? `Sunshine: Open-Meteo weather records for ${wx.year}. Heights: AWS Terrain Tiles.`

        : 'Weather records did not load, so this uses clear-sky sunshine. Units and income may be too high. Shade is still calculated.';

    say(p.name + '. Tap two places to compare.');

    return S;
}


// ==========================================
// SOLAR SUITABILITY SCORE
// ==========================================

function calculateSolarScore(cell, maxEnergy) {

    if (cell.slope > 30 || maxEnergy <= 0) {
        return 0;
    }

    const energyScore =
        (cell.units / maxEnergy) * 70;

    const slopeScore =
        (1 - cell.slope / 30) * 30;

    return energyScore + slopeScore;
}


// ==========================================
// TOP 3 RECOMMENDATIONS
// ==========================================

function recommendBestLocation() {

    bestMarkers.forEach(marker => marker.remove());

    bestMarkers = [];

    if (!S) return;

    const eligible = S.cells.filter(cell =>

        Number.isFinite(cell.units) &&

        Number.isFinite(cell.slope) &&

        cell.units > 0 &&

        cell.slope >= 0 &&

        cell.slope <= 30
    );

    if (!eligible.length) return;

    const maxEnergy = Math.max(
        ...eligible.map(cell => cell.units)
    );

    const candidates = eligible.map(cell => ({

        cell,

        score: calculateSolarScore(cell, maxEnergy),

        lat: cell.latitude,

        lon: cell.longitude
    }));

    candidates.sort((a, b) => b.score - a.score);

    const selected = [];

    for (const candidate of candidates) {

        const farEnough = selected.every(place =>

            map.distance(

                [candidate.lat, candidate.lon],

                [place.lat, place.lon]

            ) >= 150
        );

        if (farEnough) {

            selected.push(candidate);
        }

        if (selected.length === 3) break;
    }

    const kw = +$('kw').value;

    const rate = +$('rate').value || 0;

    selected.forEach((place, index) => {

        const rank = index + 1;

        const best = place.cell;

        const marker = L.marker([

            place.lat,

            place.lon

        ]).addTo(map);

        marker.bindPopup(`

            <strong>Recommended Location ${rank}</strong><br>

            Suitability Score:
            ${place.score.toFixed(1)}/100<br>

            Annual Energy:
            ${formatNumber(best.units * kw)} kWh<br>

            Slope:
            ${best.slope.toFixed(1)}°<br>

            Mountain Shade Loss:
            ${best.loss.toFixed(1)}%<br>

            Energy Without Shade:
            ${formatNumber(best.totalEnergy * kw)} kWh<br>

            Annual Energy Lost:
            ${formatNumber(best.lostEnergy * kw)} kWh<br>

            Annual Revenue Lost:
            ₹${formatNumber(best.lostEnergy * kw * rate)}<br>

            Latitude:
            ${place.lat.toFixed(5)}<br>

            Longitude:
                ${place.lon.toFixed(5)}<br><br>

                <a href="https://www.google.com/maps/search/?api=1&query=${place.lat},${place.lon}"
                target="_blank"
                rel="noopener noreferrer"
                class="maps-btn">
                View on Google Maps
                </a>

                <a href="https://www.google.com/maps/dir/?api=1&destination=${place.lat},${place.lon}"
                target="_blank"
                rel="noopener noreferrer"
                class="maps-btn">
                Get Directions
                </a>

        `);

        marker.bindTooltip(`Rank ${rank}`, {

            permanent: true,

            direction: 'top'
        });

        bestMarkers.push(marker);
    });
}


// ==========================================
// GRAPH POPUP
// ==========================================

const graphModal = document.createElement('dialog');

graphModal.id = 'graphModal';

graphModal.innerHTML = `

    <div class="graph-modal-header">

        <strong>Solar Energy Analysis</strong>

        <button type="button" id="closeGraphModal">
            &times;
        </button>

    </div>

    <div id="popupGraphContent"></div>
`;

document.body.appendChild(graphModal);

function destroyMonthlyGraph() {

    if (monthlyChart) {

        monthlyChart.destroy();

        monthlyChart = null;
    }
}


function showMonthlyGraph() {

    if (!picks.length) return;

    destroyMonthlyGraph();

    const area = $('popupGraphContent');
    area.innerHTML = '';

    if (!graphModal.open) {
        graphModal.showModal();
    }

    if (typeof Chart === 'undefined') {
        area.textContent = 'Chart library could not load.';
        return;
    }

    const kw = +$('kw').value;

    const months = [
        'Jan', 'Feb', 'Mar', 'Apr',
        'May', 'Jun', 'Jul', 'Aug',
        'Sep', 'Oct', 'Nov', 'Dec'
    ];

    const colors = ['#26965b', '#d97706'];

    const charts = [];

    // Allow both charts to be destroyed safely
    monthlyChart = {
        destroy() {
            charts.forEach(chart => chart.destroy());
        }
    };

    function createGraph(title, description, datasets, unit) {

        const section = document.createElement('div');
        section.className = 'solar-chart-section';

        const heading = document.createElement('h3');
        heading.textContent = title;

        const note = document.createElement('p');
        note.className = 'solar-chart-note';
        note.textContent = description;

        const wrapper = document.createElement('div');
        wrapper.className = 'solar-chart-wrapper';

        const canvas = document.createElement('canvas');

        wrapper.appendChild(canvas);

        section.appendChild(heading);
        section.appendChild(note);
        section.appendChild(wrapper);

        area.appendChild(section);

        const chart = new Chart(canvas, {

            type: 'bar',

            data: {
                labels: months,
                datasets: datasets
            },

            options: {

                responsive: true,
                maintainAspectRatio: false,

                interaction: {
                    mode: 'index',
                    intersect: false
                },

                plugins: {

                    legend: {
                        position: 'bottom',
                        labels: {
                            boxWidth: 15,
                            padding: 18,
                            font: {
                                size: 13
                            }
                        }
                    },

                    tooltip: {
                        callbacks: {
                            label: context => {

                                const value = context.parsed.y;

                                if (value === null) {
                                    return context.dataset.label
                                        + ': Not available';
                                }

                                return context.dataset.label
                                    + ': '
                                    + value.toLocaleString('en-IN')
                                    + (unit === '%' ? '%' : ' kWh');
                            }
                        }
                    }
                },

                scales: {

                    x: {
                        grid: {
                            display: false
                        },

                        ticks: {
                            autoSkip: false,
                            maxRotation: 45,
                            font: {
                                size: 11
                            }
                        }
                    },

                    y: {
                        beginAtZero: true,

                        ...(unit === '%' ? { max: 100 } : {}),

                        ticks: {
                            maxTicksLimit: 7,

                            callback: value =>
                                value.toLocaleString('en-IN')
                                + (unit === '%' ? '%' : '')
                        },

                        title: {
                            display: true,
                            text: unit === '%'
                                ? 'Mountain Shade Loss (%)'
                                : 'Electricity Generation (kWh)'
                        }
                    }
                }
            }
        });

        charts.push(chart);
    }


    // =====================================
    // GRAPH 1: ELECTRICITY GENERATION
    // =====================================

    const energyDatasets = picks.map((place, index) => ({

        label: 'Place ' + 'AB'[index],

        data: place.monthlyEnergy.map(
            value => Math.round(value * kw)
        ),

        backgroundColor: colors[index],

        borderRadius: 4,

        maxBarThickness: 35
    }));

    createGraph(

        'Monthly Electricity Generation',

        'Estimated electricity generated after mountain shading. Higher is better.',

        energyDatasets,

        'kWh'
    );


    // =====================================
    // GRAPH 2: MOUNTAIN SHADE LOSS
    // =====================================

    const shadeDatasets = picks.map((place, index) => ({

        label: 'Place ' + 'AB'[index],

        data: place.monthlyLost.map((lost, month) => {

            const total = place.monthlyTotal[month];

            return total > 0

                ? Number(
                    (lost / total * 100).toFixed(1)
                )

                : null;
        }),

        backgroundColor: colors[index],

        borderRadius: 4,

        maxBarThickness: 35
    }));

    createGraph(

        'Monthly Mountain Shade Loss',

        'Percentage of potential electricity lost due to surrounding mountains. Lower is better.',

        shadeDatasets,

        '%'
    );


    // =====================================
    // AUTOMATIC ANALYSIS SUMMARY
    // =====================================

    const summary = document.createElement('div');

    summary.className = 'solar-analysis-summary';

    let html = '<h3>Analysis Summary</h3>';

    picks.forEach((place, index) => {

        const percentages = place.monthlyLost.map(
            (lost, month) => {

                const total = place.monthlyTotal[month];

                return total > 0
                    ? lost / total * 100
                    : null;
            }
        );

        let worstMonth = -1;

        percentages.forEach((value, month) => {
            if (
                value !== null &&
                (worstMonth === -1 ||
                 value > percentages[worstMonth])
            ) {
                worstMonth = month;
            }
        });

        html += `
            <h4 style="color:${colors[index]}">
                Place ${'AB'[index]}
            </h4>

            <p>
                Annual electricity generation:
                <strong>
                    ${formatNumber(place.units * kw)} kWh
                </strong>
            </p>

            <p>
                Annual mountain shade loss:
                <strong>
                    ${place.loss.toFixed(1)}%
                </strong>
            </p>

            <p>
                Most affected month:
                <strong>
                    ${worstMonth === -1
                        ? 'Not available'
                        : percentages[worstMonth] === 0
                            ? 'No estimated shade loss'
                            : months[worstMonth] + ' (' +
                              percentages[worstMonth].toFixed(1) +
                              '%)'}
                </strong>
            </p>
        `;
    });

    if (picks.length === 2) {

        const difference =
            (picks[0].units - picks[1].units) * kw;

        const shadeDifference =
            picks[0].loss - picks[1].loss;

        html += '<hr>';

        if (Math.abs(difference) < 1) {

            html += `
                <p>
                    <strong>
                        Both locations have approximately
                        equal estimated annual generation.
                    </strong>
                </p>
            `;

        } else {

            const winner = difference > 0 ? 'A' : 'B';

            html += `
                <p>
                    <strong>
                        Place ${winner} generates
                        approximately
                        ${formatNumber(Math.abs(difference))}
                        kWh more electricity per year.
                    </strong>
                </p>
            `;
        }

        if (Math.abs(shadeDifference) < 0.05) {

            html += `
                <p>
                    Both locations have approximately
                    equal annual mountain shade loss.
                </p>
            `;

        } else {

            const winner = shadeDifference < 0 ? 'A' : 'B';

            html += `
                <p>
                    Place ${winner} has lower estimated
                    annual mountain shade loss.
                </p>
            `;
        }
    }

    html += `
        <p class="solar-chart-note">
            Results are estimates based on terrain
            and solar radiation data.
        </p>
    `;

    summary.innerHTML = html;

    area.appendChild(summary);
}
$('closeGraphModal').onclick = () => {

    graphModal.close();
};

graphModal.addEventListener('close', () => {

    destroyMonthlyGraph();

    $('popupGraphContent').innerHTML = '';
});


// ==========================================
// SUNLIGHT TIMING CALCULATIONS
// ==========================================

function getDayNumber(dateString) {

    const date = new Date(
        dateString + 'T00:00:00Z'
    );

    const start = Date.UTC(
        date.getUTCFullYear(),
        0,
        1
    );

    return Math.floor(

        (date.getTime() - start) / 86400000

    ) + 1;
}

function formatSunTime(minutes) {

    if (minutes === null) {
        return 'Not available';
    }

    const hours = Math.floor(minutes / 60) % 24;

    const mins = minutes % 60;

    const period = hours >= 12 ? 'PM' : 'AM';

    return (hours % 12 || 12)

        + ':'

        + String(mins).padStart(2, '0')

        + ' '

        + period;
}

function formatSunDuration(minutes) {

    const hours = Math.floor(minutes / 60);

    const mins = minutes % 60;

    return hours + 'h ' + mins + 'm';
}

function calculateSunlightTimings(place, dateString) {

    const day = getDayNumber(dateString);

    const H = place.horizonAngles;

    let sunrise = null;

    let sunset = null;

    let firstSunlight = null;

    let lastSunlight = null;

    let daylightMinutes = 0;

    let directMinutes = 0;

    let uncertainMinutes = 0;

    const timeline = [];

    for (let minute = 0; minute < 1440; minute++) {

        // Convert IST to UTC

        const utc = (minute + 0.5) / 60 - 5.5;

        const solar = sun(

            place.latitude,

            place.longitude,

            day,

            utc
        );

        // Geometric sunrise and sunset

        if (solar.alt <= 0) {

            timeline.push('night');

            continue;
        }

        if (sunrise === null) {

            sunrise = minute;
        }

        sunset = minute + 1;

        daylightMinutes++;

        // Check available terrain directions

        const rawB = (solar.az / R - AZ0) / DAZ;

        if (rawB < 0 || rawB > NAZ - 1) {

            uncertainMinutes++;

            timeline.push('unknown');

            continue;
        }

        const b = rawB;

        const i = Math.min(
            Math.floor(b),
            NAZ - 2
        );

        const mountainAngle =

            H[i] + (H[i + 1] - H[i]) * (b - i);

        if (solar.alt > mountainAngle) {

            if (firstSunlight === null) {

                firstSunlight = minute;
            }

            lastSunlight = minute + 1;

            directMinutes++;

            timeline.push('sunlight');

        } else {

            timeline.push('shade');
        }
    }

    return {

        sunrise,

        sunset,

        firstSunlight,

        lastSunlight,

        daylightMinutes,

        directMinutes,

        uncertainMinutes,

        lostMinutes:

            daylightMinutes

            - directMinutes

            - uncertainMinutes,

        timeline
    };
}


// ==========================================
// SUNLIGHT TIMELINE
// ==========================================

function createSunlightTimeline(result) {

    const colors = {

        night: '#334155',

        shade: '#94a3b8',

        sunlight: '#eab308',

        unknown: '#a78bfa'
    };

    let html = '<div class="sun-timeline">';

    let current = result.timeline[0];

    let count = 0;

    function segment(type, length) {

        return `

            <div style="

                width:${length / 1440 * 100}%;

                background:${colors[type]};

            "></div>
        `;
    }

    result.timeline.forEach(type => {

        if (type === current) {

            count++;

        } else {

            html += segment(current, count);

            current = type;

            count = 1;
        }
    });

    html += segment(current, count);

    html += '</div>';

    html += `

        <div class="sun-time-labels">

            <span>12 AM</span>

            <span>6 AM</span>

            <span>12 PM</span>

            <span>6 PM</span>

            <span>12 AM</span>

        </div>
    `;

    return html;
}


// ==========================================
// SUNLIGHT POPUP
// ==========================================

const sunlightModal = document.createElement('dialog');

sunlightModal.id = 'sunlightModal';

sunlightModal.innerHTML = `

    <div class="sun-modal-header">

        <strong>Terrain-Aware Sunlight Analysis</strong>

        <button type="button" id="closeSunlightModal">

            &times;

        </button>

    </div>

    <div class="sun-date-section">

        <label for="sunlightDate">

            Select date:

        </label>

        <input type="date" id="sunlightDate">

        <button type="button" id="calculateSunlightBtn">

            Calculate

        </button>

    </div>

    <p class="sun-note">

        Estimated terrain-based sunlight availability.
        All timings are in IST.

    </p>

    <div id="sunlightResults"></div>
`;

document.body.appendChild(sunlightModal);

function displaySunlightResults() {

    const date = $('sunlightDate').value;

    if (!date || !picks.length) return;

    const results = picks.map(place =>

        calculateSunlightTimings(place, date)
    );

    const row = (label, fn) => `

        <tr>

            <td>${label}</td>

            ${results.map(r =>

                `<td>${fn(r)}</td>`

            ).join('')}

        </tr>
    `;

    let html = `

        <table class="sun-result-table">

            <tr>

                <th>Parameter</th>

                ${results.map((_, i) =>

                    `<th>Place ${'AB'[i]}</th>`

                ).join('')}

            </tr>
    `;

    html += row(

        'Sunrise without mountain obstruction',

        r => formatSunTime(r.sunrise)
    );

    html += row(

        'First confirmed direct sunlight',

        r => formatSunTime(r.firstSunlight)
    );

    html += row(

        'Last confirmed direct sunlight',

        r => formatSunTime(r.lastSunlight)
    );

    html += row(

        'Sunset without mountain obstruction',

        r => formatSunTime(r.sunset)
    );

    html += row(

        'Total daylight duration',

        r => formatSunDuration(r.daylightMinutes)
    );

    html += row(

        'Estimated direct sunlight available',

        r => formatSunDuration(r.directMinutes)
    );

    html += row(

        'Estimated daylight lost to mountains',

        r => formatSunDuration(r.lostMinutes)
    );

    html += row(

        'Unassessed daylight duration',

        r => formatSunDuration(r.uncertainMinutes)
    );

    html += row(

        'Daylight lost to mountains (%)',

        r => r.uncertainMinutes > 0

            ? 'Incomplete terrain coverage'

            : r.daylightMinutes > 0

                ? (
                    r.lostMinutes /
                    r.daylightMinutes * 100
                ).toFixed(1) + '%'

                : 'Not available'
    );

    html += '</table>';

    results.forEach((result, index) => {

        html += `

            <h3>Place ${'AB'[index]} - Daily Sunlight</h3>
        `;

        html += createSunlightTimeline(result);
    });

    html += `

        <div class="sun-legend">

            <span>

                <i style="background:#334155"></i>

                Night

            </span>

            <span>

                <i style="background:#94a3b8"></i>

                Mountain shade

            </span>

            <span>

                <i style="background:#eab308"></i>

                Direct sunlight

            </span>

            <span>

                <i style="background:#a78bfa"></i>

                Unassessed

            </span>

        </div>
    `;

    if (

        results.length === 2 &&

        results.every(r => r.uncertainMinutes === 0)

    ) {

        const difference =

            results[0].directMinutes

            - results[1].directMinutes;

        if (difference === 0) {

            html += `

                <p class="sun-summary">

                    Both locations have approximately
                    the same direct sunlight duration.

                </p>
            `;

        } else {

            const winner = difference > 0 ? 'A' : 'B';

            html += `

                <p class="sun-summary">

                    Place ${winner} receives an estimated

                    ${formatSunDuration(Math.abs(difference))}

                    more direct sunlight on this date.

                </p>
            `;
        }
    }

    if (results.some(r => r.uncertainMinutes > 0)) {

        html += `

            <p class="sun-note">

                Some sunlight directions fall outside the
                existing terrain horizon model. Direct
                sunlight duration and shade loss may
                therefore be incomplete.

            </p>
        `;
    }

    html += `

        <p class="sun-note">

            These are terrain-based estimates, not a
            weather forecast. Clouds, trees and buildings
            are not considered. Sunrise and sunset use
            the geometric horizon. Actual observed
            timings may differ.

        </p>
    `;

    $('sunlightResults').innerHTML = html;
}

function openSunlightModal() {

    if (!picks.length) return;

    if (!$('sunlightDate').value) {

        const parts = new Intl.DateTimeFormat('en-GB', {

            timeZone: 'Asia/Kolkata',

            year: 'numeric',

            month: '2-digit',

            day: '2-digit'

        }).formatToParts(new Date());

        const get = type =>

            parts.find(p => p.type === type).value;

        $('sunlightDate').value =

            `${get('year')}-${get('month')}-${get('day')}`;
    }

    if (!sunlightModal.open) {

        sunlightModal.showModal();
    }

    displaySunlightResults();
}

$('closeSunlightModal').onclick = () => {

    sunlightModal.close();
};

$('calculateSunlightBtn').onclick = () => {

    displaySunlightResults();
};

$('sunlightDate').onchange = () => {

    displaySunlightResults();
};


// ==========================================
// POPUP BACKDROP EVENTS
// ==========================================

function enableBackdropClose(dialog) {

    dialog.addEventListener('click', event => {

        if (event.target !== dialog) return;

        const rect = dialog.getBoundingClientRect();

        if (

            event.clientX < rect.left ||

            event.clientX > rect.right ||

            event.clientY < rect.top ||

            event.clientY > rect.bottom

        ) {

            dialog.close();
        }
    });
}

enableBackdropClose(graphModal);

enableBackdropClose(sunlightModal);


// ==========================================
// LOCATION COMPARISON
// ==========================================

function show() {

    if (!picks.length) {

        if (graphModal.open) {

            graphModal.close();
        }

        if (sunlightModal.open) {

            sunlightModal.close();
        }

        destroyMonthlyGraph();

        $('out').innerHTML =

            '<p>Tap two places on the coloured area to compare them.</p>';

        return;
    }

    const kw = +$('kw').value;

    const r = +$('rate').value || 0;

    const row = (t, fn) => `

        <tr>

            <td>${t}</td>

            ${picks.map(p =>

                `<td>${fn(p)}</td>`

            ).join('')}

        </tr>
    `;

    let s = `

        <table>

            <tr>

                <th></th>

                ${picks.map((_, i) =>

                    `<th>Place ${'AB'[i]}</th>`

                ).join('')}

            </tr>
    `;

    s += row(

        'Energy without mountain shade',

        p => formatNumber(p.totalEnergy * kw) + ' kWh'
    );

    s += row(

        'Energy with mountain shade',

        p => formatNumber(p.units * kw) + ' kWh'
    );

    s += row(

        'Annual energy lost',

        p => formatNumber(p.lostEnergy * kw) + ' kWh'
    );

    s += row(

        'Annual revenue lost',

        p => '₹' + formatNumber(p.lostEnergy * kw * r)
    );

    s += row(

        'Income per year',

        p => '₹' + formatNumber(p.units * kw * r)
    );

    s += row(

        'Lost to mountain shade',

        p => p.loss.toFixed(1) + '%'
    );

    s += row(

        'Lost in December',

        p => p.dec.toFixed(0) + '%'
    );

    s += row(

        'Slope',

        p => p.slope.toFixed(0) + '°'
    );

    s += row(

        'Height',

        p => formatNumber(p.height) + ' m'
    );
    
    s += row(
        'Google Maps',
        p => `
            <a href="https://www.google.com/maps/search/?api=1&query=${p.latitude},${p.longitude}"
            target="_blank"
            rel="noopener noreferrer"
            class="maps-link">
                View Location
            </a>
        `
    );

    s += row(
        'Navigation',
        p => `
            <a href="https://www.google.com/maps/dir/?api=1&destination=${p.latitude},${p.longitude}"
            target="_blank"
            rel="noopener noreferrer"
            class="maps-link">
                Get Directions
            </a>
        `
    );

    s += '</table>';

    if (picks.length === 2) {

        const d =

            (picks[0].units - picks[1].units)

            * kw * r;

        const w = d >= 0 ? 'A' : 'B';

        const near =

            Math.abs(d) <= .01 * picks[0].units * kw * r;

        s += near

            ? '<p><strong>Both places earn about the same.</strong></p>'

            : `<p><strong>Place ${w} earns about ₹${formatNumber(Math.abs(d))} more each year.</strong></p>`;

        if (

            !near &&

            picks[w === 'A' ? 0 : 1].slope > 30

        ) {

            s +=

                '<p class="err">But it is very steep, so building there would be hard.</p>';
        }
    }

    s += `

        <button

            type="button"

            id="graphBtn"

            class="graph-btn"

        >

            Show Monthly Graph

        </button>

        <button

            type="button"

            id="sunlightBtn"

            class="graph-btn"

        >

            Check Sunlight Timings

        </button>
    `;

    $('out').innerHTML = s;

    $('graphBtn').onclick = showMonthlyGraph;

    $('sunlightBtn').onclick = openSunlightModal;

    if (graphModal.open) {

        showMonthlyGraph();
    }

    if (sunlightModal.open) {

        displaySunlightResults();
    }
}


// ==========================================
// MAP CLICK EVENT
// ==========================================

map.on('click', e => {

    if (!S) return;

    const i = Math.floor(

        lonX(e.latlng.lng) - S.X
    );

    const j = Math.floor(

        latY(e.latlng.lat) - S.Y
    );

    if (

        i < 0 ||

        j < 0 ||

        i >= S.N ||

        j >= S.N

    ) {

        say('Tap inside the coloured area.', 1);

        return;
    }

    if (picks.length === 2) {

        picks = [];

        marks.forEach(m => m.remove());

        marks = [];
    }

    picks.push(S.cells[j * S.N + i]);

    marks.push(

        L.circleMarker(e.latlng, {

            radius: 8,

            color: '#fff',

            weight: 2,

            fillColor: '#17402f',

            fillOpacity: 1

        }).addTo(map).bindTooltip(

            'AB'[picks.length - 1],

            {
                permanent: true
            }
        )
    );

    say(S.name);

    show();
});


// ==========================================
// CAPACITY AND ELECTRICITY RATE
// ==========================================

$('kw').onchange = () => {

    show();

    recommendBestLocation();
};

$('rate').oninput = () => {

    show();

    recommendBestLocation();
};


// ==========================================
// SEARCH EVENTS
// ==========================================

const go = async f => {

    try {

        await analyse(await f());

    } catch (e) {

        console.error(e);

        say(
            e.message || 'Something went wrong.',
            1
        );
    }
};

$('f').onsubmit = e => {

    e.preventDefault();

    say('Searching …');

    go(() => find($('q').value.trim()));
};

$('here').onclick = () => go(async () => {

    const c = map.getCenter();

    return {

        lat: c.lat,

        lon: c.lng,

        name: 'Chosen place'
    };
});

// ==========================================
// SEASONAL SOLAR HEATMAP
// ==========================================

const solarPeriods = {
    annual: {
        name: 'Annual',
        months: [0,1,2,3,4,5,6,7,8,9,10,11]
    },
    summer: {
        name: 'Summer (Mar-Jun)',
        months: [2,3,4,5]
    },
    monsoon: {
        name: 'Monsoon (Jul-Sep)',
        months: [6,7,8]
    },
    autumn: {
        name: 'Autumn (Oct-Nov)',
        months: [9,10]
    },
    winter: {
        name: 'Winter (Dec-Feb)',
        months: [11,0,1]
    }
};

const solarMonthNames = [
    'January', 'February', 'March',
    'April', 'May', 'June',
    'July', 'August', 'September',
    'October', 'November', 'December'
];

solarMonthNames.forEach((name, index) => {
    solarPeriods['month' + index] = {
        name: name,
        months: [index]
    };
});


// Create heatmap control

const seasonalControl = L.control({
    position: 'topright'
});

seasonalControl.onAdd = function() {

    const container = L.DomUtil.create(
        'div',
        'seasonal-map-control'
    );

    container.innerHTML = `
        <label for="solarPeriod">
            Solar Potential Map
        </label>

        <select id="solarPeriod">

            <optgroup label="Annual">
                <option value="annual">
                    Annual
                </option>
            </optgroup>

            <optgroup label="Seasons">
                <option value="summer">Summer</option>
                <option value="monsoon">Monsoon</option>
                <option value="autumn">Autumn</option>
                <option value="winter">Winter</option>
            </optgroup>

            <optgroup label="Individual Months">
                ${solarMonthNames.map((name, i) =>
                    `<option value="month${i}">
                        ${name}
                    </option>`
                ).join('')}
            </optgroup>

        </select>

        <div class="seasonal-gradient"></div>

        <div class="seasonal-scale">
            <span id="seasonalMin">0</span>
            <span id="seasonalMax">--</span>
        </div>

        <div class="seasonal-unit">
            kWh/kW/day
        </div>

        <div id="seasonalInfo">
            Search for a location first.
        </div>
    `;

    L.DomEvent.disableClickPropagation(container);
    L.DomEvent.disableScrollPropagation(container);

    return container;
};

seasonalControl.addTo(map);


// Calculate average daily generation

function getPeriodEnergy(place, period) {

    let energy = 0;
    let days = 0;

    period.months.forEach(month => {

        energy += place.monthlyEnergy[month];

        days += MD[month];
    });

    return days > 0 ? energy / days : 0;
}


// Common colour scale for all periods

function getSeasonalMaximum() {

    let maximum = 0;

    S.cells.forEach(place => {

        if (place.slope > 30) return;

        place.monthlyEnergy.forEach((energy, month) => {

            const dailyEnergy = energy / MD[month];

            if (Number.isFinite(dailyEnergy)) {

                maximum = Math.max(
                    maximum,
                    dailyEnergy
                );
            }
        });
    });

    return Math.max(
        1,
        Math.ceil(maximum)
    );
}


// Convert energy value into heatmap colour

function seasonalColor(value, maximum) {

    const t = Math.min(
        Math.max(value / maximum, 0),
        1
    );

    const red = [192, 57, 43];
    const yellow = [242, 210, 75];
    const green = [46, 158, 79];

    if (t < 0.5) {

        return red.map((v, i) =>
            Math.round(
                v + (yellow[i] - v) * t * 2
            )
        );
    }

    return yellow.map((v, i) =>
        Math.round(
            v + (green[i] - v) * (t * 2 - 1)
        )
    );
}


// Generate the selected seasonal heatmap

function updateSeasonalHeatmap() {

    if (!S || !layer) return;

    const periodKey = $('solarPeriod').value;

    const period = solarPeriods[periodKey];

    if (!period) return;

    const maximum = getSeasonalMaximum();

    const canvas = document.createElement('canvas');

    canvas.width = S.N;
    canvas.height = S.N;

    const ctx = canvas.getContext('2d');

    const image = ctx.createImageData(
        S.N,
        S.N
    );

    S.cells.forEach((place, index) => {

        const energy = getPeriodEnergy(
            place,
            period
        );

        const unsuitable =
            place.slope > 30 ||
            !Number.isFinite(energy);

        const color = unsuitable

            ? [120, 120, 120]

            : seasonalColor(
                energy,
                maximum
            );

        image.data.set(
            [
                ...color,
                unsuitable ? 120 : 165
            ],
            index * 4
        );
    });

    ctx.putImageData(image, 0, 0);

    // Update the existing overlay
    layer.setUrl(canvas.toDataURL());

    $('seasonalMin').textContent = '0';

    $('seasonalMax').textContent =
        maximum.toFixed(1);

    $('seasonalInfo').textContent =
        period.name + ' - Average daily generation';
}


// Update map when the period changes

$('solarPeriod').onchange = () => {

    updateSeasonalHeatmap();
};


// Connect seasonal heatmap to village search

const analyseBeforeSeasonal = analyse;

analyse = async function(p) {

    const result = await analyseBeforeSeasonal(p);

    if (result && result === S) {

        $('solarPeriod').value = 'annual';

        updateSeasonalHeatmap();
    }

    return result;
};
