// DM Engine battle map (0.20). Pure grid logic: no SillyTavern, no engine state. index.js keeps the map in
// S.combat.map and calls these. Improve here: new terrain kinds, shapes, line of sight, cover.
//
// The map: { w, h, terrain: { "x,y": kind }, features: [{ name, kind, x, y, w, h }], pos: { name: [x, y] } }
// Squares are 5 ft. x runs west→east (columns A, B, C…), y north→south (rows 1, 2, 3…). A2 is the north-west corner area.
// Distance is 2024 rules: a diagonal step costs 5 ft like any other (Chebyshev). Reach 5 ft = the eight squares around.

export const FT = 5;

/** What each terrain kind does. block: can't enter. cost: feet per square. */
export const TERRAIN = {
    open: { cost: 5, label: 'open ground' },
    difficult: { cost: 10, label: 'difficult ground' },
    trees: { cost: 10, label: 'trees' },
    brush: { cost: 10, label: 'brush' },
    water: { cost: 10, label: 'shallow water' },
    fire: { cost: 10, label: 'fire', hazard: '1d10 fire on entering' },
    wall: { block: true, label: 'wall or solid' },
    rock: { block: true, label: 'rock' },
    pit: { block: true, label: 'pit' },
    deep: { block: true, label: 'deep water' },
    mark: { cost: 5, label: '' },
};
const kindOf = (k) => TERRAIN[k] ? k : (/tree|wood|forest/.test(k) ? 'trees' : /fire|flame|ember|brazier/.test(k) ? 'fire' : /wall|stack|timber|cart|wagon|log/.test(k) ? 'wall' : /rock|boulder|stone/.test(k) ? 'rock' : /pit|hole|chasm|trench/.test(k) ? 'pit' : /water|stream|ford|mud|marsh/.test(k) ? 'water' : /brush|bush|thicket|rubble|debris|bedroll/.test(k) ? 'difficult' : 'mark');

export const cellName = (x, y) => `${colName(x)}${y + 1}`;
function colName(x) { let s = ''; x += 1; while (x > 0) { const m = (x - 1) % 26; s = String.fromCharCode(65 + m) + s; x = Math.floor((x - 1) / 26); } return s; }
export function parseCell(s) {
    const m = String(s || '').trim().toUpperCase().match(/^([A-Z]{1,2})\s*(\d{1,3})$/);
    if (!m) return null;
    let x = 0; for (const ch of m[1]) x = x * 26 + (ch.charCodeAt(0) - 64);
    return [x - 1, Number(m[2]) - 1];
}
export const cheb = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
export const feet = (a, b) => cheb(a, b) * FT;
export const inside = (m, x, y) => x >= 0 && y >= 0 && x < m.w && y < m.h;
export const terrainAt = (m, x, y) => m.terrain[`${x},${y}`] || 'open';
const blocked = (m, x, y) => !inside(m, x, y) || TERRAIN[terrainAt(m, x, y)]?.block;
export const occupant = (m, x, y) => Object.keys(m.pos).find((n) => m.pos[n] && m.pos[n][0] === x && m.pos[n][1] === y) || null;

const DIRS = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0], ne: [1, -1], nw: [-1, -1], se: [1, 1], sw: [-1, 1] };
const DIR_WORDS = { north: 'n', south: 's', east: 'e', west: 'w', northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw', n: 'n', s: 's', e: 'e', w: 'w', ne: 'ne', nw: 'nw', se: 'se', sw: 'sw' };

/** A blank map. size [w, h] in squares (default 16 x 16 = 80 ft a side). ground "forest" scatters a few tree clumps at the edges. */
export function blankMap(size = [16, 16], ground = '', seed = 1) {
    const [w, h] = size.map((n) => Math.max(8, Math.min(30, Number(n) || 16)));
    const m = { w, h, terrain: {}, features: [], pos: {} };
    if (/forest|wood|tree/i.test(ground)) {
        let s = seed >>> 0 || 1; const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
        for (let i = 0; i < Math.round((w + h) * 0.9); i++) {
            const edge = Math.floor(rnd() * 4); const t = Math.floor(rnd() * (edge < 2 ? w : h));
            const x = edge === 0 ? t : edge === 1 ? t : edge === 2 ? Math.floor(rnd() * 2) : w - 1 - Math.floor(rnd() * 2);
            const y = edge === 0 ? Math.floor(rnd() * 2) : edge === 1 ? h - 1 - Math.floor(rnd() * 2) : t;
            m.terrain[`${x},${y}`] = 'trees';
        }
    }
    return m;
}

/** Where a spot named in words is: "center", "north", "east edge", "F7", "west of fire", "15 ft north of the bedrolls", a feature or someone's name. */
export function resolveSpot(m, spec) {
    const s = String(spec || '').trim().toLowerCase().replace(/\bthe\s+/g, '');
    if (!s) return null;
    const c = parseCell(s); if (c && inside(m, c[0], c[1])) return c;
    const cx = Math.floor(m.w / 2); const cy = Math.floor(m.h / 2);
    const rel = s.match(/^(?:(\d+)\s*(?:ft|feet|foot)\s+)?(north|south|east|west|northeast|northwest|southeast|southwest|n|s|e|w|ne|nw|se|sw)\s+of\s+(.+)$/);
    if (rel) {
        const base = resolveSpot(m, rel[3]); if (!base) return null;
        const f = m.features.find((x) => x.name.toLowerCase() === rel[3].trim());
        const d = DIRS[DIR_WORDS[rel[2]]]; const n = rel[1] ? Math.max(1, Math.round(Number(rel[1]) / FT)) : 3 + (f ? Math.ceil(Math.max(f.w, f.h) / 2) : 0);
        return clamp(m, [base[0] + d[0] * n, base[1] + d[1] * n]);
    }
    if (/^(center|centre|middle)$/.test(s)) return [cx, cy];
    const edge = s.match(/^(?:(north|south|east|west|northeast|northwest|southeast|southwest)\s*(edge|side)?|(edge|side)\s+(north|south|east|west))$/);
    if (edge) {
        const dir = DIRS[DIR_WORDS[edge[1] || edge[4]]]; const at = edge[2] || edge[3] ? 0 : 2;
        return clamp(m, [dir[0] < 0 ? at : dir[0] > 0 ? m.w - 1 - at : cx, dir[1] < 0 ? at : dir[1] > 0 ? m.h - 1 - at : cy]);
    }
    const f = m.features.find((x) => x.name.toLowerCase() === s) || m.features.find((x) => x.name.toLowerCase().includes(s) || s.includes(x.name.toLowerCase()));
    if (f) return [f.x + Math.floor(f.w / 2), f.y + Math.floor(f.h / 2)];
    const who = Object.keys(m.pos).find((n) => n.toLowerCase() === s) || Object.keys(m.pos).find((n) => n.toLowerCase().includes(s));
    if (who) return m.pos[who];
    return null;
}
const clamp = (m, [x, y]) => [Math.max(0, Math.min(m.w - 1, x)), Math.max(0, Math.min(m.h - 1, y))];

/** Put a feature on the map: { name, kind, at, size: [w, h] }. Its squares take the terrain its kind says. */
export function addFeature(m, f) {
    const kind = kindOf(String(f.kind || f.name || '').toLowerCase());
    const [fw, fh] = Array.isArray(f.size) ? f.size.map((n) => Math.max(1, Math.min(10, Number(n) || 1))) : [1, 1];
    const at = resolveSpot(m, f.at || 'center') || [Math.floor(m.w / 2), Math.floor(m.h / 2)];
    const x0 = Math.max(0, Math.min(m.w - fw, at[0] - Math.floor(fw / 2))); const y0 = Math.max(0, Math.min(m.h - fh, at[1] - Math.floor(fh / 2)));
    const feat = { name: String(f.name || kind), kind, x: x0, y: y0, w: fw, h: fh };
    m.features.push(feat);
    for (let x = x0; x < x0 + fw; x++) for (let y = y0; y < y0 + fh; y++) if (kind !== 'mark') m.terrain[`${x},${y}`] = kind;
    return feat;
}

/** The free square nearest to a spot (spiralling out), for placing someone. */
export function nearestFree(m, at, avoid = null) {
    let best = null;
    for (let r = 0; r < Math.max(m.w, m.h); r++) {
        for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
            const x = at[0] + dx; const y = at[1] + dy;
            if (!inside(m, x, y) || blocked(m, x, y) || occupant(m, x, y)) continue;
            if (TERRAIN[terrainAt(m, x, y)]?.hazard) continue;
            if (avoid && cheb([x, y], avoid) <= 1) continue;
            const score = Math.abs(dx) + Math.abs(dy);
            if (!best || score < best.score) best = { c: [x, y], score };
        }
        if (best) return best.c;
    }
    return null;
}

/** Place someone at a spot in words (or a square). Returns the square. */
export function place(m, name, spec) {
    const at = resolveSpot(m, spec) || [Math.floor(m.w / 2), Math.floor(m.h / 2)];
    delete m.pos[name];
    const c = nearestFree(m, at) || at;
    m.pos[name] = c;
    return c;
}

/**
 * Cheapest path for `who` to a goal, in feet. Hostiles' squares can't be crossed; friends' can, but not ended on.
 * goal: a square, or { adjacentTo: square } to stop next to someone. Returns { path: [squares from start], cost } or null.
 */
export function findPath(m, who, goal, isHostile = () => false) {
    const start = m.pos[who]; if (!start) return null;
    const key = (c) => `${c[0]},${c[1]}`;
    const isGoal = (c) => (goal.adjacentTo ? cheb(c, goal.adjacentTo) === 1 : c[0] === goal[0] && c[1] === goal[1]);
    const canEnd = (c) => { const o = occupant(m, c[0], c[1]); return !o || o === who; };
    const dist = { [key(start)]: 0 }; const prev = {}; const open = [[0, start]];
    let found = null;
    while (open.length) {
        open.sort((a, b) => a[0] - b[0]);
        const [d, c] = open.shift();
        if (d > dist[key(c)]) continue;
        if (isGoal(c) && canEnd(c)) { found = c; break; }
        for (const [dx, dy] of Object.values(DIRS)) {
            const n = [c[0] + dx, c[1] + dy];
            if (!inside(m, n[0], n[1]) || blocked(m, n[0], n[1])) continue;
            const o = occupant(m, n[0], n[1]);
            if (o && o !== who && isHostile(o)) continue;
            const nd = d + (TERRAIN[terrainAt(m, n[0], n[1])]?.cost || FT);
            if (dist[key(n)] === undefined || nd < dist[key(n)]) { dist[key(n)] = nd; prev[key(n)] = c; open.push([nd, n]); }
        }
    }
    if (!found) return null;
    const path = [found]; let k = key(found);
    while (prev[k]) { path.unshift(prev[k]); k = key(prev[k]); }
    return { path, cost: dist[key(found)] };
}

/** Walk a path as far as `budget` feet allows, never stopping on someone else's square. Returns the squares actually walked. */
export function walk(m, who, path, budget) {
    const out = [path[0]]; let spent = 0;
    for (let i = 1; i < path.length; i++) {
        const c = path[i]; const cost = TERRAIN[terrainAt(m, c[0], c[1])]?.cost || FT;
        if (spent + cost > budget) break;
        spent += cost; out.push(c);
    }
    while (out.length > 1) { const last = out[out.length - 1]; const o = occupant(m, last[0], last[1]); if (!o || o === who) break; out.pop(); }
    let fee = 0; for (let i = 1; i < out.length; i++) fee += TERRAIN[terrainAt(m, out[i][0], out[i][1])]?.cost || FT;
    return { walked: out, spent: fee };
}

/** Who leaves whose reach along a walk: [[mover's hostile, step index]]. Used for opportunity attacks. */
export function reachLeft(m, walked, hostiles) {
    const out = [];
    for (const h of hostiles) {
        const hp = m.pos[h]; if (!hp) continue;
        for (let i = 1; i < walked.length; i++) {
            if (cheb(walked[i - 1], hp) === 1 && cheb(walked[i], hp) > 1) { out.push(h); break; }
        }
    }
    return out;
}

/** The squares an area covers. shape: sphere (radius), cube (side), line (length, 5 ft wide), cone (length), from a point or a caster toward a point. */
export function areaSquares(m, { shape = 'sphere', size = 20, at = null, from = null }) {
    const n = Math.max(1, Math.round(size / FT));
    const out = [];
    for (let x = 0; x < m.w; x++) for (let y = 0; y < m.h; y++) {
        const c = [x, y];
        if (shape === 'sphere' || shape === 'radius' || shape === 'emanation') { if (at && cheb(c, at) <= n) out.push(c); }
        else if (shape === 'cube') { if (at && Math.abs(x - at[0]) <= Math.floor(n / 2) && Math.abs(y - at[1]) <= Math.floor(n / 2)) out.push(c); }
        else if (shape === 'line' || shape === 'cone') {
            if (!from || !at) continue;
            const vx = at[0] - from[0]; const vy = at[1] - from[1]; const len = Math.hypot(vx, vy) || 1;
            const ux = vx / len; const uy = vy / len;
            const px = x - from[0]; const py = y - from[1];
            const along = px * ux + py * uy; const across = Math.abs(px * uy - py * ux);
            if (along <= 0 || along > n + 0.5) continue;
            if (shape === 'line' ? across <= 0.5 : across <= along * 0.5 + 0.5) out.push(c);
        }
    }
    return out;
}

/** The map as SVG: terrain, features, tokens. tokens: { name: { color, label, ring } }. highlight: squares to tint (reach, move range). */
export function renderSVG(m, tokens = {}, { cell = 32, highlight = [], hlColor = 'rgba(80,160,255,0.18)', selected = '' } = {}) {
    const W = m.w * cell; const H = m.h * cell; const pad = 18;
    const fill = { trees: '#2f5b34', difficult: '#7a6a45', brush: '#5c7040', water: '#3a6f9a', fire: '#c2551f', wall: '#5a4a3a', rock: '#6b6b6b', pit: '#151515', deep: '#1f3f66' };
    let s = `<svg class="dme-bm-svg" xmlns="http://www.w3.org/2000/svg" viewBox="${-pad} ${-pad} ${W + pad} ${H + pad}" width="100%" style="max-width:${W + pad}px;touch-action:manipulation;user-select:none">`;
    s += `<rect x="0" y="0" width="${W}" height="${H}" fill="#3d4a33"/>`;
    for (const [k, kind] of Object.entries(m.terrain)) { const [x, y] = k.split(',').map(Number); s += `<rect x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}" fill="${fill[kind] || '#555'}" opacity="0.85"/>`; }
    for (const c of highlight) s += `<rect x="${c[0] * cell}" y="${c[1] * cell}" width="${cell}" height="${cell}" fill="${hlColor}"/>`;
    for (let x = 0; x <= m.w; x++) s += `<line x1="${x * cell}" y1="0" x2="${x * cell}" y2="${H}" stroke="rgba(0,0,0,0.25)" stroke-width="1"/>`;
    for (let y = 0; y <= m.h; y++) s += `<line x1="0" y1="${y * cell}" x2="${W}" y2="${y * cell}" stroke="rgba(0,0,0,0.25)" stroke-width="1"/>`;
    for (let x = 0; x < m.w; x++) s += `<text x="${x * cell + cell / 2}" y="-5" font-size="11" text-anchor="middle" fill="#ccc">${colName(x)}</text>`;
    for (let y = 0; y < m.h; y++) s += `<text x="-5" y="${y * cell + cell / 2 + 4}" font-size="11" text-anchor="end" fill="#ccc">${y + 1}</text>`;
    for (const f of m.features) s += `<rect x="${f.x * cell + 1}" y="${f.y * cell + 1}" width="${f.w * cell - 2}" height="${f.h * cell - 2}" fill="none" stroke="rgba(255,255,255,0.55)" stroke-dasharray="4 3" stroke-width="1.5"/>`;
    for (let x = 0; x < m.w; x++) for (let y = 0; y < m.h; y++) s += `<rect data-cell="${x},${y}" x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}" fill="transparent"/>`;
    for (const [n, c] of Object.entries(m.pos)) {
        if (!c) continue;
        const t = tokens[n] || {}; const cx = c[0] * cell + cell / 2; const cy = c[1] * cell + cell / 2;
        s += `<g data-token="${esc(n)}" style="cursor:pointer"><circle cx="${cx}" cy="${cy}" r="${cell * 0.4}" fill="${t.color || '#888'}" stroke="${n === selected ? '#fff' : t.ring || '#000'}" stroke-width="${n === selected ? 3 : 1.5}" opacity="${t.dim ? 0.45 : 1}"/><text x="${cx}" y="${cy + 4}" font-size="${cell * 0.32}" font-weight="bold" text-anchor="middle" fill="#fff" pointer-events="none">${esc(t.label || n.slice(0, 2))}</text></g>`;
    }
    for (const f of m.features) s += `<text x="${(f.x + f.w / 2) * cell}" y="${f.y * cell - 3}" font-size="11" text-anchor="middle" fill="#fff" stroke="#000" stroke-width="2.5" paint-order="stroke" pointer-events="none">${esc(f.name)}</text>`;
    return s + '</svg>';
}
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** The squares someone can reach with `budget` feet (for shading the move range). */
export function reachable(m, who, budget, isHostile = () => false) {
    const start = m.pos[who]; if (!start) return [];
    const key = (c) => `${c[0]},${c[1]}`;
    const dist = { [key(start)]: 0 }; const open = [[0, start]]; const out = [];
    while (open.length) {
        open.sort((a, b) => a[0] - b[0]);
        const [d, c] = open.shift();
        if (d > dist[key(c)]) continue;
        const o = occupant(m, c[0], c[1]);
        if (d > 0 && !o) out.push(c);
        for (const [dx, dy] of Object.values(DIRS)) {
            const n = [c[0] + dx, c[1] + dy];
            if (!inside(m, n[0], n[1]) || blocked(m, n[0], n[1])) continue;
            const on = occupant(m, n[0], n[1]);
            if (on && on !== who && isHostile(on)) continue;
            const nd = d + (TERRAIN[terrainAt(m, n[0], n[1])]?.cost || FT);
            if (nd > budget) continue;
            if (dist[key(n)] === undefined || nd < dist[key(n)]) { dist[key(n)] = nd; open.push([nd, n]); }
        }
    }
    return out;
}
