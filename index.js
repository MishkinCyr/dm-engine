// DM Engine — game state, DM tools, and paper-sheet popups for SillyTavern.
// State lives in the chat: each state change attaches a snapshot to a chat message,
// so swiping, deleting, or branching always matches what is in the story.

const MODULE = 'dm_engine';
const INJECT_NOW = 'dm_engine_now';
const INJECT_WORLD = 'dm_engine_world';
const VERSION = '0.1.1';
const LEDGER_KEEP = 80;
const WORLD_REFRESH_AFTER = 12; // pending changes before the world block is rebuilt

/** @type {any} live state for the open chat, or null if the chat has no campaign */
let S = null;
let dirty = false;

const ctx = () => SillyTavern.getContext();
const clone = (o) => (o === undefined || o === null ? o : structuredClone(o));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').trim().toLowerCase();

// ---------------------------------------------------------------- state basics

function blankState() {
    return {
        v: 1,
        meta: { seq: 0, worldSeq: 0, worldText: '', created: new Date().toISOString() },
        scene: { day: 1, watch: 1, location: '', danger: 1, mode: 'Settlement', chaos: 5, tension: 0, weapons: 'none', renown: 0, standing: 0, travel: '', encounter: '' },
        pc: { name: ctx().name1 || 'PC', hp: 1, hpMax: 1, temp: 0, conditions: [], exhaustion: 0, deathSaves: { s: 0, f: 0 } },
        res: {},          // key -> { label, cur, max, reset: 'short'|'long'|'none' }
        items: [],        // { name, qty, where, note, attuned }
        coin: { pp: 0, gp: 0, sp: 0, cp: 0 },
        spells: { book: [], prepared: [] },
        notes: { pursuits: [], debts: [], injuries: [] },
        people: {},       // name -> { attitude, bond, wants, notes, lastSeen, present, companion, hp, hpMax }
        fronts: [],       // { id, name, clock, max, status, region, scale, threat, publicFace, truth, stages, nextMove, hooks, branches, ending }
        clocks: [],       // { name, cur, max, stage, notes }
        threats: [],      // { text, seen }
        recent: { encounters: [], twists: [] },
        truths: [],       // { key, text, day } write-once
        log: [],          // { day, text } world history
        combat: null,     // { round, order: [{ name, init }], foes: [ {...} ], positions }
        ledger: [],       // { seq, day, t }
    };
}

function ledger(t) {
    if (!S) return;
    S.meta.seq += 1;
    S.ledger.push({ seq: S.meta.seq, day: S.scene.day, t });
    if (S.ledger.length > LEDGER_KEEP) S.ledger.splice(0, S.ledger.length - LEDGER_KEEP);
    dirty = true;
}

/** Find the newest snapshot in the chat and make it the live state. */
function loadStateFromChat({ excludeLast = false } = {}) {
    const chat = ctx().chat || [];
    const end = excludeLast ? chat.length - 2 : chat.length - 1;
    for (let i = end; i >= 0; i--) {
        const snap = chat[i]?.extra?.dme;
        if (snap) { S = clone(snap); dirty = false; return; }
    }
    const base = ctx().chatMetadata?.dme_base;
    S = base ? clone(base) : null;
    dirty = false;
}

/** Attach the live state to a chat message so it survives reloads and follows swipes. */
function stampMessage(mes) {
    if (!S || !mes) return;
    mes.extra = mes.extra || {};
    mes.extra.dme = clone(S);
    if (Array.isArray(mes.swipe_info) && typeof mes.swipe_id === 'number' && mes.swipe_info[mes.swipe_id]) {
        mes.swipe_info[mes.swipe_id].extra = mes.swipe_info[mes.swipe_id].extra || {};
        mes.swipe_info[mes.swipe_id].extra.dme = clone(S);
    }
    dirty = false;
}

/** Post a small note in the chat (hidden from the AI) that carries the new state. */
async function postNote(text) {
    const c = ctx();
    const message = {
        name: 'DM Engine',
        is_system: true,
        is_user: false,
        send_date: c.humanizedDateTime ? c.humanizedDateTime() : new Date().toISOString(),
        mes: text,
        extra: { isSmallSys: true },
    };
    stampMessage(message);
    c.chat.push(message);
    c.addOneMessage(message);
    await c.saveChat();
    updateInjections();
}

// ---------------------------------------------------------------- prompt injections

const fmtRes = (r) => `${r.label} ${r.cur}/${r.max}`;
const coinText = () => ['pp', 'gp', 'sp', 'cp'].filter((k) => S.coin[k]).map((k) => `${S.coin[k]} ${k}`).join(', ') || 'none';

function groupItems() {
    const groups = {};
    for (const it of S.items) {
        const w = it.where || 'carried';
        (groups[w] = groups[w] || []).push(it);
    }
    return groups;
}

function itemText(it) {
    return `${it.qty > 1 ? it.qty + '× ' : ''}${it.name}${it.attuned ? ' (attuned)' : ''}${it.note ? ' — ' + it.note : ''}`;
}

function buildWorldText() {
    const L = [];
    L.push('[DM ENGINE — CAMPAIGN RECORD. True as of the last refresh; anything newer is under "Changes since" in CURRENT STATE. DM-only facts included: never reveal them except through what the PC earns in play. Change any of this only with your dm_ tools.]');
    L.push('');
    L.push(`${S.pc.name.toUpperCase()}'S SHEET`);
    const groups = groupItems();
    for (const w of Object.keys(groups)) L.push(`${w}: ${groups[w].map(itemText).join('; ')}`);
    if (!S.items.length) L.push('Items: none');
    L.push(`Coin: ${coinText()}`);
    L.push(`Spellbook: ${S.spells.book.join(', ') || 'none'}`);
    L.push(`Prepared: ${S.spells.prepared.join(', ') || 'none'}`);
    if (S.notes.injuries.length) L.push(`Lasting injuries: ${S.notes.injuries.join('; ')}`);
    if (S.notes.debts.length) L.push(`Debts, favours, promises: ${S.notes.debts.join('; ')}`);
    if (S.notes.pursuits.length) L.push(`Pursuits: ${S.notes.pursuits.join('; ')}`);
    L.push('');
    const people = Object.entries(S.people);
    L.push('PEOPLE');
    if (!people.length) L.push('none yet');
    for (const [n, p] of people) {
        L.push(`${n}${p.companion ? ' (companion)' : ''} — ${p.attitude || 'unknown'}${p.bond ? ` — Bond ${p.bond}/5` : ''}${p.wants ? ` — wants: ${p.wants}` : ''}${p.notes ? ` — ${p.notes}` : ''}${p.lastSeen ? ` — last seen Day ${p.lastSeen}` : ''}`);
    }
    L.push('');
    const active = S.fronts.filter((f) => f.status !== 'closed');
    L.push('WORLD FRONTS');
    if (!active.length) L.push('none active');
    for (const f of active) {
        L.push(`#${f.id} ${f.name} ${f.clock}/${f.max || 8} (${f.status || 'active'}) | ${f.region || ''} | Threat ${f.threat || '?'}`);
        if (f.publicFace) L.push(`  Public face: ${f.publicFace}`);
        if (f.truth) L.push(`  TRUTH (hidden): ${f.truth}`);
        if (f.stages) L.push(`  Stages: ${f.stages}`);
        if (f.nextMove) L.push(`  Next move if ignored: ${f.nextMove}`);
        if (f.hooks) L.push(`  Hooks: ${f.hooks}`);
        if (f.branches) L.push(`  Branches: ${f.branches}`);
        if (f.ending) L.push(`  Ignored ending: ${f.ending}`);
    }
    const closed = S.fronts.filter((f) => f.status === 'closed');
    if (closed.length) L.push(`Closed fronts: ${closed.map((f) => f.name).join(', ')}`);
    L.push('');
    if (S.clocks.length) L.push(`CLOCKS: ${S.clocks.map((c) => `${c.name} ${c.cur}/${c.max}${c.stage ? ' (' + c.stage + ')' : ''}`).join(' | ')}`);
    if (S.threats.length) L.push(`OPEN THREATS: ${S.threats.map((t) => `${t.text} (seen ${t.seen}×)`).join(' | ')}`);
    L.push(`RECENT ENCOUNTERS: ${S.recent.encounters.join(' | ') || 'none'} | RECENT TWISTS: ${S.recent.twists.join(' | ') || 'none'}`);
    L.push('');
    L.push('TRUTHS (rolled once; never reroll or change)');
    if (!S.truths.length) L.push('none recorded');
    for (const t of S.truths) L.push(`${t.key}: ${t.text}`);
    if (S.log.length) {
        L.push('');
        L.push('WORLD LOG (recent)');
        for (const e of S.log.slice(-10)) L.push(`Day ${e.day}: ${e.text}`);
    }
    return L.join('\n');
}

function buildNowText() {
    const L = [];
    const sc = S.scene;
    L.push('[CURRENT STATE — live values from the DM Engine. They are true; do not contradict them. When something changes, call the matching dm_ tool.]');
    L.push(`Day ${sc.day}, Watch ${sc.watch}/6 | ${sc.location || 'location unset'} (Danger ${sc.danger}) | Mode: ${sc.mode} | Chaos ${sc.chaos} | Tension ${sc.tension}`);
    L.push(`Weapons drawn: ${sc.weapons || 'none'} | Renown ${sc.renown || 0} | Standing here ${sc.standing || 0}`);
    if (sc.mode === 'Wilderness' && sc.travel) L.push(`Travel: ${sc.travel}`);
    if (sc.encounter) L.push(`Encounter (built, not started): ${sc.encounter}`);
    const pc = S.pc;
    L.push(`${pc.name}: HP ${pc.hp}/${pc.hpMax}${pc.temp ? ` (+${pc.temp} temp)` : ''} | Conditions: ${pc.conditions.join(', ') || 'none'} | Exhaustion ${pc.exhaustion}${pc.hp <= 0 ? ` | Death saves ${pc.deathSaves.s}S/${pc.deathSaves.f}F` : ''}`);
    const res = Object.values(S.res);
    if (res.length) L.push(`Uses: ${res.map(fmtRes).join(' | ')}`);
    const present = Object.entries(S.people).filter(([, p]) => p.present);
    if (present.length) L.push(`Present: ${present.map(([n, p]) => `${n} (${p.attitude || '?'}${p.hp !== undefined ? `, HP ${p.hp}/${p.hpMax}` : ''})`).join(', ')}`);
    const comps = Object.entries(S.people).filter(([, p]) => p.companion);
    for (const [n, p] of comps) L.push(`Companion ${n}: HP ${p.hp ?? '?'}/${p.hpMax ?? '?'} | ${p.present ? 'present' : 'not present'}${p.mood ? ` | mood: ${p.mood}` : ''}${p.wants ? ` | wants: ${p.wants}` : ''}${p.position ? ` | ${p.position}` : ''}`);
    if (S.combat) {
        const c = S.combat;
        L.push(`COMBAT — Round ${c.round} | Initiative: ${(c.order || []).map((o) => `${o.name} ${o.init}`).join(', ')}`);
        for (const f of c.foes || []) L.push(`Foe: ${f.name} | ${f.role || ''} | HP ${f.hp}/${f.hpMax} | ${f.stats || ''}${f.conditions ? ' | ' + f.conditions : ''} | acted: ${f.acted ? 'yes' : 'no'}`);
        if (c.positions) L.push(`Positions: ${c.positions}`);
    }
    const since = S.ledger.filter((e) => e.seq > S.meta.worldSeq);
    if (since.length) {
        L.push('Changes since the campaign record was refreshed:');
        for (const e of since) L.push(`- ${e.t}`);
    }
    return L.join('\n');
}

function refreshWorld() {
    if (!S) return;
    S.meta.worldText = buildWorldText();
    S.meta.worldSeq = S.meta.seq;
}

function updateInjections() {
    const c = ctx();
    const IN_CHAT = 1;
    const SYSTEM = 0;
    if (!S) {
        c.setExtensionPrompt(INJECT_NOW, '', IN_CHAT, 1);
        c.setExtensionPrompt(INJECT_WORLD, '', IN_CHAT, 9999);
        return;
    }
    if (!S.meta.worldText || S.ledger.filter((e) => e.seq > S.meta.worldSeq).length > WORLD_REFRESH_AFTER) refreshWorld();
    // The record sits at the top of the chat history so it stays in the cached prefix.
    c.setExtensionPrompt(INJECT_WORLD, S.meta.worldText, IN_CHAT, 9999, false, SYSTEM);
    // The live values sit just before the newest message.
    c.setExtensionPrompt(INJECT_NOW, buildNowText(), IN_CHAT, 1, false, SYSTEM);
}

// ---------------------------------------------------------------- tool helpers

function needState() {
    if (!S) throw new Error('DM Engine has no campaign in this chat yet. The player must run Setup first.');
}

function findRes(name) {
    const n = norm(name);
    if (S.res[n]) return n;
    const hit = Object.keys(S.res).find((k) => norm(S.res[k].label) === n) || Object.keys(S.res).find((k) => norm(S.res[k].label).includes(n));
    return hit || null;
}

function findItem(name, where) {
    const n = norm(name);
    const pool = S.items.filter((i) => !where || norm(i.where) === norm(where));
    return pool.find((i) => norm(i.name) === n) || pool.find((i) => norm(i.name).includes(n)) || null;
}

function findPerson(name) {
    const n = norm(name);
    return Object.keys(S.people).find((k) => norm(k) === n) || Object.keys(S.people).find((k) => norm(k).includes(n) || n.includes(norm(k))) || null;
}

function findFront(idOrName) {
    const n = norm(idOrName);
    return S.fronts.find((f) => String(f.id) === n.replace('#', '')) || S.fronts.find((f) => norm(f.name) === n) || S.fronts.find((f) => norm(f.name).includes(n)) || null;
}

function asList(v) {
    if (Array.isArray(v)) return v.map(String).filter(Boolean);
    if (typeof v === 'string' && v.trim()) return v.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    return [];
}

// ---------------------------------------------------------------- tools (called by the DM)

const TOOLS = [
    {
        name: 'dm_scene',
        displayName: 'Scene',
        description: 'Update the scene: day, watch (1-6), location, danger (1-5), mode (Settlement or Wilderness), chaos (3-9), tension (0-6), weapons (what the PC has drawn), renown and standing (standing = with the people of the current place), travel (Wilderness only: destination and miles, pace, weather, rations, water), encounter (a built but not yet started encounter: name | Threat | composition | Edge | goal; empty string to clear). Call when the party moves, time passes, or these values change. Send only the fields that change.',
        properties: {
            day: { type: 'integer' }, watch: { type: 'integer' }, location: { type: 'string' }, danger: { type: 'integer' },
            mode: { type: 'string', enum: ['Settlement', 'Wilderness'] }, chaos: { type: 'integer' }, tension: { type: 'integer' },
            weapons: { type: 'string' }, renown: { type: 'integer' }, standing: { type: 'integer' }, travel: { type: 'string' }, encounter: { type: 'string' },
        },
        required: [],
        action: (a) => {
            needState();
            const changed = [];
            const prevLoc = S.scene.location; const prevDay = S.scene.day;
            for (const k of ['day', 'watch', 'location', 'danger', 'mode', 'chaos', 'tension', 'weapons', 'renown', 'standing', 'travel', 'encounter']) {
                const clearable = k === 'travel' || k === 'encounter';
                if (a[k] !== undefined && a[k] !== null && (a[k] !== '' || clearable)) { S.scene[k] = a[k]; changed.push(`${k} ${a[k] === '' ? '(cleared)' : a[k]}`); }
            }
            if (!changed.length) return 'No change.';
            ledger(`Scene: ${changed.join(', ')}`);
            if (S.scene.location !== prevLoc || S.scene.day !== prevDay) refreshWorld();
            return `Scene now: Day ${S.scene.day}, Watch ${S.scene.watch}/6, ${S.scene.location} (Danger ${S.scene.danger}), ${S.scene.mode}, Chaos ${S.scene.chaos}, Tension ${S.scene.tension}.`;
        },
    },
    {
        name: 'dm_status',
        displayName: 'Health & conditions',
        description: 'Change hit points or conditions for the PC (target "pc") or a companion/NPC by name. hp_change: negative for damage, positive for healing. set_hp sets it exactly. temp sets temporary HP. Add or remove conditions. death_save: "success" or "failure" while at 0 HP. exhaustion_change adjusts exhaustion levels. Always give a short reason.',
        properties: {
            target: { type: 'string', description: '"pc" or a name' },
            hp_change: { type: 'integer' }, set_hp: { type: 'integer' }, temp: { type: 'integer' },
            add_conditions: { type: 'array', items: { type: 'string' } }, remove_conditions: { type: 'array', items: { type: 'string' } },
            death_save: { type: 'string', enum: ['success', 'failure'] }, exhaustion_change: { type: 'integer' },
            reason: { type: 'string' },
        },
        required: ['target'],
        action: (a) => {
            needState();
            const isPc = !a.target || norm(a.target) === 'pc' || norm(a.target) === norm(S.pc.name);
            let who; let label;
            if (isPc) { who = S.pc; label = S.pc.name; } else {
                const key = findPerson(a.target);
                if (!key) throw new Error(`No person named "${a.target}". Add them with dm_person first.`);
                who = S.people[key]; label = key;
                if (who.hp === undefined) { who.hp = 0; who.hpMax = 0; }
            }
            const out = [];
            if (a.temp !== undefined) { who.temp = Math.max(0, a.temp); out.push(`temp HP ${who.temp}`); }
            if (a.set_hp !== undefined) { who.hp = Math.max(0, Math.min(a.set_hp, who.hpMax || a.set_hp)); out.push(`HP set to ${who.hp}`); }
            if (a.hp_change) {
                let d = a.hp_change;
                if (d < 0 && who.temp) { const absorbed = Math.min(who.temp, -d); who.temp -= absorbed; d += absorbed; if (absorbed) out.push(`${absorbed} absorbed by temp HP`); }
                who.hp = Math.max(0, Math.min((who.hp || 0) + d, who.hpMax || 9999));
                out.push(`HP ${a.hp_change > 0 ? '+' : ''}${a.hp_change} → ${who.hp}/${who.hpMax}`);
                if (isPc && who.hp > 0) who.deathSaves = { s: 0, f: 0 };
            }
            if (isPc && a.exhaustion_change) { who.exhaustion = Math.max(0, Math.min(6, who.exhaustion + a.exhaustion_change)); out.push(`exhaustion ${who.exhaustion}`); }
            if (isPc && a.death_save) {
                if (a.death_save === 'success') who.deathSaves.s++; else who.deathSaves.f++;
                out.push(`death saves ${who.deathSaves.s}S/${who.deathSaves.f}F`);
            }
            const conds = who.conditions = Array.isArray(who.conditions) ? who.conditions : asList(who.conditions);
            for (const c of asList(a.add_conditions)) if (!conds.map(norm).includes(norm(c))) { conds.push(c); out.push(`+${c}`); }
            for (const c of asList(a.remove_conditions)) {
                const i = conds.findIndex((x) => norm(x) === norm(c)); if (i >= 0) { conds.splice(i, 1); out.push(`-${c}`); }
            }
            if (!out.length) return 'No change.';
            ledger(`${label}: ${out.join(', ')}${a.reason ? ` (${a.reason})` : ''}`);
            return `${label}: ${out.join(', ')}.`;
        },
    },
    {
        name: 'dm_resource',
        displayName: 'Use or restore',
        description: 'Spend or restore a limited use: spell slots ("1st slots"), Lucky, Counterspell/Dispel, the reservoir, once-per-rest powers, a companion\'s uses ("Drizzle: Sleep Dust"). change is negative to spend, positive to restore or store. Use the names shown under Uses in CURRENT STATE.',
        properties: { name: { type: 'string' }, change: { type: 'integer' }, reason: { type: 'string' } },
        required: ['name', 'change'],
        action: (a) => {
            needState();
            const key = findRes(a.name);
            if (!key) throw new Error(`No use named "${a.name}". Known: ${Object.values(S.res).map((r) => r.label).join(', ')}`);
            const r = S.res[key];
            const before = r.cur;
            r.cur = Math.max(0, Math.min(r.max, r.cur + a.change));
            if (r.cur === before) return `${r.label} unchanged at ${r.cur}/${r.max}${a.change < 0 ? ' (none left to spend)' : ' (already full)'}.`;
            ledger(`${r.label} ${before}→${r.cur}/${r.max}${a.reason ? ` (${a.reason})` : ''}`);
            return `${r.label} now ${r.cur}/${r.max}.`;
        },
    },
    {
        name: 'dm_item',
        displayName: 'Inventory',
        description: 'Change the PC\'s possessions. action: add, remove, move (change where it is), or edit (note/attuned). where: "worn", "carried", "Bag of Holding", or a place such as "held by House Baenre (vault)". coin: change money, e.g. {"gp": 50} or {"sp": -12}. Record every item gained, lost, given, stolen, or moved.',
        properties: {
            action: { type: 'string', enum: ['add', 'remove', 'move', 'edit', 'coin'] },
            name: { type: 'string' }, qty: { type: 'integer' }, where: { type: 'string' }, new_where: { type: 'string' },
            note: { type: 'string' }, attuned: { type: 'boolean' },
            coin: { type: 'object', properties: { pp: { type: 'integer' }, gp: { type: 'integer' }, sp: { type: 'integer' }, cp: { type: 'integer' } } },
            reason: { type: 'string' },
        },
        required: ['action'],
        action: (a) => {
            needState();
            const why = a.reason ? ` (${a.reason})` : '';
            if (a.action === 'coin' || (a.coin && !a.name)) {
                const parts = [];
                for (const k of ['pp', 'gp', 'sp', 'cp']) {
                    const d = a.coin?.[k]; if (!d) continue;
                    if (S.coin[k] + d < 0) throw new Error(`Not enough ${k}: has ${S.coin[k]}.`);
                    S.coin[k] += d; parts.push(`${d > 0 ? '+' : ''}${d} ${k}`);
                }
                if (!parts.length) return 'No change.';
                ledger(`Coin ${parts.join(', ')}${why}`);
                return `Coin now ${coinText()}.`;
            }
            if (!a.name) throw new Error('name is required.');
            if (a.action === 'add') {
                const where = a.where || 'carried';
                const ex = S.items.find((i) => norm(i.name) === norm(a.name) && norm(i.where) === norm(where));
                if (ex) ex.qty = (ex.qty || 1) + (a.qty || 1);
                else S.items.push({ name: a.name, qty: a.qty || 1, where, note: a.note || '', attuned: !!a.attuned });
                ledger(`Gained ${a.qty > 1 ? a.qty + '× ' : ''}${a.name} → ${where}${why}`);
                return `Added ${a.name} (${where}).`;
            }
            const it = findItem(a.name, a.where);
            if (!it) throw new Error(`No item "${a.name}"${a.where ? ' in ' + a.where : ''}.`);
            if (a.action === 'remove') {
                const q = a.qty || it.qty || 1;
                it.qty = (it.qty || 1) - q;
                if (it.qty <= 0) S.items.splice(S.items.indexOf(it), 1);
                ledger(`Lost ${q > 1 ? q + '× ' : ''}${it.name}${why}`);
                return `Removed ${it.name}.`;
            }
            if (a.action === 'move') {
                const to = a.new_where || a.where;
                if (!to) throw new Error('new_where is required for move.');
                const from = it.where; it.where = to;
                ledger(`${it.name}: ${from} → ${to}${why}`);
                return `${it.name} is now: ${to}.`;
            }
            if (a.action === 'edit') {
                if (a.note !== undefined) it.note = a.note;
                if (a.attuned !== undefined) it.attuned = a.attuned;
                ledger(`${it.name} updated${a.note ? ': ' + a.note : ''}${a.attuned !== undefined ? (a.attuned ? ' (attuned)' : ' (unattuned)') : ''}${why}`);
                return `${it.name} updated.`;
            }
            throw new Error('Unknown action.');
        },
    },
    {
        name: 'dm_spell',
        displayName: 'Spells',
        description: 'Change the spellbook or prepared spells. action: prepare, unprepare, learn (add to spellbook), forget.',
        properties: { action: { type: 'string', enum: ['prepare', 'unprepare', 'learn', 'forget'] }, name: { type: 'string' }, reason: { type: 'string' } },
        required: ['action', 'name'],
        action: (a) => {
            needState();
            const list = a.action === 'learn' || a.action === 'forget' ? S.spells.book : S.spells.prepared;
            const has = list.findIndex((x) => norm(x) === norm(a.name));
            if (a.action === 'learn' || a.action === 'prepare') { if (has < 0) list.push(a.name); }
            else if (has >= 0) list.splice(has, 1);
            ledger(`Spell ${a.action}: ${a.name}${a.reason ? ` (${a.reason})` : ''}`);
            return `Prepared: ${S.spells.prepared.join(', ') || 'none'}.`;
        },
    },
    {
        name: 'dm_person',
        displayName: 'People',
        description: 'Add or update a person the PC has met (or a companion). Set attitude (Hostile, Unfriendly, Indifferent, Friendly, Helpful), bond_change (+1/-1, 0-5), wants, notes, present (true when in the scene, false when they leave), mood/position for companions. Call when someone new is met, attitudes shift, or people arrive or leave.',
        properties: {
            name: { type: 'string' }, attitude: { type: 'string' }, bond_change: { type: 'integer' }, wants: { type: 'string' },
            notes: { type: 'string' }, present: { type: 'boolean' }, mood: { type: 'string' }, position: { type: 'string' },
            reason: { type: 'string' },
        },
        required: ['name'],
        action: (a) => {
            needState();
            let key = findPerson(a.name);
            const isNew = !key;
            if (isNew) { key = a.name; S.people[key] = { attitude: '', bond: 0, wants: '', notes: '', present: true }; }
            const p = S.people[key];
            const out = [];
            if (a.attitude) { p.attitude = a.attitude; out.push(a.attitude); }
            if (a.bond_change) { p.bond = Math.max(0, Math.min(5, (p.bond || 0) + a.bond_change)); out.push(`Bond ${p.bond}/5`); }
            for (const k of ['wants', 'notes', 'mood', 'position']) if (a[k] !== undefined) { p[k] = a[k]; out.push(`${k}: ${a[k]}`); }
            if (a.present !== undefined) { p.present = a.present; out.push(a.present ? 'present' : 'left'); }
            p.lastSeen = S.scene.day;
            ledger(`${isNew ? 'Met' : 'Person'} ${key}: ${out.join(', ') || 'noted'}${a.reason ? ` (${a.reason})` : ''}`);
            return `${key}: ${p.attitude || '?'}, Bond ${p.bond || 0}/5.`;
        },
    },
    {
        name: 'dm_world',
        displayName: 'World',
        description: 'Record world changes. action: clock (set or change a clock: name, change or set, max, stage), front (push a World Front by a deed: name or id, change ±1/±2), threat (add a threat, or mark one seen again with seen:true, or resolve with resolved:true), encounter (record WHO of a new encounter), twist (record a twist), log (one-line world history entry). Never use this to create a World Front.',
        properties: {
            action: { type: 'string', enum: ['clock', 'front', 'threat', 'encounter', 'twist', 'log'] },
            name: { type: 'string' }, text: { type: 'string' }, change: { type: 'integer' }, set: { type: 'integer' }, max: { type: 'integer' },
            stage: { type: 'string' }, seen: { type: 'boolean' }, resolved: { type: 'boolean' }, reason: { type: 'string' },
        },
        required: ['action'],
        action: (a) => {
            needState();
            const why = a.reason ? ` (${a.reason})` : '';
            switch (a.action) {
                case 'clock': {
                    if (!a.name) throw new Error('name is required.');
                    let c = S.clocks.find((x) => norm(x.name) === norm(a.name)) || S.clocks.find((x) => norm(x.name).includes(norm(a.name)));
                    if (!c) { c = { name: a.name, cur: 0, max: a.max || 6, stage: '' }; S.clocks.push(c); }
                    if (a.max) c.max = a.max;
                    if (a.set !== undefined) c.cur = a.set; else if (a.change) c.cur += a.change;
                    c.cur = Math.max(0, Math.min(c.max, c.cur));
                    if (a.stage) c.stage = a.stage;
                    ledger(`Clock ${c.name} ${c.cur}/${c.max}${c.stage ? ' (' + c.stage + ')' : ''}${why}`);
                    return `${c.name} ${c.cur}/${c.max}${c.cur >= c.max ? ' — FULL: its consequence lands now.' : ''}`;
                }
                case 'front': {
                    const f = findFront(a.name || a.text || '');
                    if (!f) throw new Error(`No World Front "${a.name}". Fronts are created only by the New Day engine.`);
                    f.clock = Math.max(0, Math.min(f.max || 8, f.clock + (a.change || 0)));
                    ledger(`Front ${f.name} ${f.clock}/${f.max || 8}${why}`);
                    return `${f.name} ${f.clock}/${f.max || 8}.`;
                }
                case 'threat': {
                    const text = a.text || a.name; if (!text) throw new Error('text is required.');
                    let t = S.threats.find((x) => norm(x.text) === norm(text)) || S.threats.find((x) => norm(x.text).includes(norm(text)));
                    if (a.resolved) { if (t) S.threats.splice(S.threats.indexOf(t), 1); ledger(`Threat resolved: ${text}${why}`); return 'Resolved.'; }
                    if (!t) { t = { text, seen: 1 }; S.threats.push(t); } else if (a.seen) t.seen += 1;
                    ledger(`Threat: ${t.text} (seen ${t.seen}×)${why}`);
                    return `${t.text}: seen ${t.seen}×${t.seen >= 3 ? ' — third sighting: it acts now (hard move).' : ''}`;
                }
                case 'encounter': case 'twist': {
                    const text = a.text || a.name; if (!text) throw new Error('text is required.');
                    const list = a.action === 'encounter' ? S.recent.encounters : S.recent.twists;
                    list.unshift(text); list.splice(3);
                    ledger(`Recent ${a.action}: ${text}`);
                    return 'Recorded.';
                }
                case 'log': {
                    const text = a.text || a.name; if (!text) throw new Error('text is required.');
                    S.log.push({ day: S.scene.day, text }); if (S.log.length > 200) S.log.shift();
                    ledger(`World log: ${text}`);
                    return 'Logged.';
                }
            }
            throw new Error('Unknown action.');
        },
    },
    {
        name: 'dm_truth',
        displayName: 'Record a hidden truth',
        description: 'Record a hidden fact the moment you decide or roll it (a secret table result, a person\'s true motive, what is really behind something). Write-once: a key that already exists can never be changed. Use a short key, e.g. "Raid: raiders" or "Narcelia: truth".',
        properties: { key: { type: 'string' }, text: { type: 'string' } },
        required: ['key', 'text'],
        action: (a) => {
            needState();
            const ex = S.truths.find((t) => norm(t.key) === norm(a.key));
            if (ex) throw new Error(`"${ex.key}" is already recorded and cannot change: ${ex.text}`);
            S.truths.push({ key: a.key, text: a.text, day: S.scene.day });
            ledger(`Truth recorded: ${a.key}`);
            refreshWorld();
            return `Recorded "${a.key}".`;
        },
    },
    {
        name: 'dm_combat',
        displayName: 'Combat',
        description: 'Track a fight. action: start (order: [{name, init}], foes: [{name, role, hp, hpMax, stats}] where stats is the foe\'s row: AC, init, attacks, DC, CON, PP, morale), foe (update one foe: name, hp_change, conditions, acted), round (advance the round; clears acted), positions (text), end (fight over). Use dm_status for the PC\'s and companions\' HP.',
        properties: {
            action: { type: 'string', enum: ['start', 'foe', 'round', 'positions', 'end'] },
            order: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, init: { type: 'integer' } } } },
            foes: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string' }, hp: { type: 'integer' }, hpMax: { type: 'integer' }, stats: { type: 'string' } } } },
            name: { type: 'string' }, hp_change: { type: 'integer' }, conditions: { type: 'string' }, acted: { type: 'boolean' }, positions: { type: 'string' },
        },
        required: ['action'],
        action: (a) => {
            needState();
            if (a.action === 'start') {
                S.combat = { round: 1, order: (a.order || []).sort((x, y) => (y.init || 0) - (x.init || 0)), foes: (a.foes || []).map((f) => ({ ...f, hpMax: f.hpMax || f.hp, acted: false })), positions: a.positions || '' };
                ledger(`Combat started: ${S.combat.foes.map((f) => f.name).join(', ')}`);
                return 'Combat started.';
            }
            if (!S.combat) throw new Error('No combat in progress.');
            if (a.action === 'foe') {
                const f = S.combat.foes.find((x) => norm(x.name) === norm(a.name)) || S.combat.foes.find((x) => norm(x.name).includes(norm(a.name)));
                if (!f) throw new Error(`No foe "${a.name}".`);
                if (a.hp_change) f.hp = Math.max(0, Math.min(f.hpMax, f.hp + a.hp_change));
                if (a.conditions !== undefined) f.conditions = a.conditions;
                if (a.acted !== undefined) f.acted = a.acted;
                ledger(`${f.name}: HP ${f.hp}/${f.hpMax}${f.conditions ? ', ' + f.conditions : ''}${f.hp === 0 ? ' — down' : ''}`);
                return `${f.name} HP ${f.hp}/${f.hpMax}.`;
            }
            if (a.action === 'round') { S.combat.round += 1; S.combat.foes.forEach((f) => (f.acted = false)); ledger(`Round ${S.combat.round}`); return `Round ${S.combat.round}.`; }
            if (a.action === 'positions') { S.combat.positions = a.positions || ''; ledger('Positions updated'); return 'Positions updated.'; }
            if (a.action === 'end') { ledger(`Combat ended (round ${S.combat.round})`); S.combat = null; return 'Combat over.'; }
            throw new Error('Unknown action.');
        },
    },
];

function registerTools() {
    const c = ctx();
    if (typeof c.registerFunctionTool !== 'function') return;
    for (const t of TOOLS) {
        c.registerFunctionTool({
            name: t.name,
            displayName: t.displayName,
            description: t.description,
            parameters: { $schema: 'http://json-schema.org/draft-04/schema#', type: 'object', properties: t.properties, required: t.required },
            action: async (args) => {
                const result = t.action(args || {});
                updateInjections();
                return result;
            },
            formatMessage: () => '',
            shouldRegister: () => !!S,
        });
    }
}

// ---------------------------------------------------------------- popups (the paper sheet)

function popup(html, opts = {}) {
    const c = ctx();
    return c.callGenericPopup(`<div class="dme-wrap">${html}</div>`, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: 'Close', leftAlign: true, ...opts });
}

function noCampaign() {
    return popup('<h3>No campaign in this chat</h3><p>Open <b>DM Engine → Setup</b> to start one.</p>');
}

function pills(list) { return list.length ? list.map((x) => `<span class="dme-pill">${esc(x)}</span>`).join('') : '<span class="dme-muted">none</span>'; }

async function showSheet() {
    if (!S) return noCampaign();
    const pc = S.pc;
    let h = `<h3>${esc(pc.name)}</h3>`;
    h += `<p>HP <b>${pc.hp}/${pc.hpMax}</b>${pc.temp ? ` (+${pc.temp} temp)` : ''} · Conditions: ${esc(pc.conditions.join(', ') || 'none')} · Exhaustion ${pc.exhaustion}</p>`;
    const groups = groupItems();
    for (const w of Object.keys(groups)) {
        h += `<h3>${esc(w)}</h3><table>`;
        for (const it of groups[w]) h += `<tr><td>${it.qty > 1 ? it.qty + '× ' : ''}<b>${esc(it.name)}</b>${it.attuned ? ' <span class="dme-pill">attuned</span>' : ''}</td><td class="dme-muted">${esc(it.note)}</td></tr>`;
        h += '</table>';
    }
    if (!S.items.length) h += '<p class="dme-muted">No items.</p>';
    h += `<h3>Coin</h3><p>${esc(coinText())}</p>`;
    if (S.notes.injuries.length) h += `<h3>Lasting injuries</h3><p>${esc(S.notes.injuries.join('; '))}</p>`;
    if (S.notes.debts.length) h += `<h3>Debts, favours, promises</h3><ul>${S.notes.debts.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>`;
    if (S.notes.pursuits.length) h += `<h3>Pursuits</h3><ul>${S.notes.pursuits.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>`;
    return popup(h);
}

async function showSpells() {
    if (!S) return noCampaign();
    let h = '<h3>Uses left</h3><p>';
    for (const r of Object.values(S.res)) h += `<span class="dme-pill${r.cur === 0 ? ' spent' : ''}">${esc(r.label)} ${r.cur}/${r.max}</span>`;
    h += '</p>';
    h += `<h3>Prepared</h3><p>${pills(S.spells.prepared)}</p>`;
    h += `<h3>Spellbook</h3><p>${pills(S.spells.book)}</p>`;
    return popup(h);
}

async function showPeople() {
    if (!S) return noCampaign();
    const rows = Object.entries(S.people);
    let h = '<h3>People</h3>';
    if (!rows.length) h += '<p class="dme-muted">Nobody yet.</p>';
    else {
        h += '<table><tr><th>Name</th><th>Attitude</th><th>Bond</th><th>Wants</th><th>Last seen</th></tr>';
        for (const [n, p] of rows) h += `<tr><td><b>${esc(n)}</b>${p.companion ? ' <span class="dme-pill">companion</span>' : ''}${p.present ? ' <span class="dme-pill">here</span>' : ''}<div class="dme-muted">${esc(p.notes)}</div></td><td>${esc(p.attitude)}</td><td>${p.bond || 0}/5</td><td>${esc(p.wants)}</td><td>${p.lastSeen ? 'Day ' + p.lastSeen : ''}</td></tr>`;
        h += '</table>';
    }
    return popup(h);
}

async function showWorld() {
    if (!S) return noCampaign();
    const sc = S.scene;
    let h = `<h3>Now</h3><p>Day ${sc.day}, Watch ${sc.watch}/6 · ${esc(sc.location)} (Danger ${sc.danger}) · ${esc(sc.mode)}<br>Renown ${sc.renown || 0} · Standing here ${sc.standing || 0}${sc.mode === 'Wilderness' && sc.travel ? '<br>' + esc(sc.travel) : ''}</p>`;
    h += '<h3>What the city knows</h3>';
    const active = S.fronts.filter((f) => f.status !== 'closed' && f.clock > 0);
    if (!active.length) h += '<p class="dme-muted">Nothing stirring that anyone talks about yet.</p>';
    for (const f of active) h += `<p><b>${esc(f.name)}</b> <span class="dme-pill">${f.clock}/${f.max || 8}</span><br>${esc(f.publicFace)}</p>`;
    if (S.clocks.length) h += `<h3>Clocks</h3><p>${S.clocks.map((c) => `<span class="dme-pill">${esc(c.name)} ${c.cur}/${c.max}${c.stage ? ' · ' + esc(c.stage) : ''}</span>`).join('')}</p>`;
    if (S.threats.length) h += `<h3>Open threats</h3><ul>${S.threats.map((t) => `<li>${esc(t.text)} <span class="dme-muted">(seen ${t.seen}×)</span></li>`).join('')}</ul>`;
    h += '<h3>World log</h3>';
    h += S.log.length ? `<ul>${S.log.slice(-25).reverse().map((e) => `<li><b>Day ${e.day}</b> — ${esc(e.text)}</li>`).join('')}</ul>` : '<p class="dme-muted">Empty.</p>';
    h += `<h3>Recent changes</h3><ul>${S.ledger.slice(-15).reverse().map((e) => `<li><span class="dme-muted">Day ${e.day}</span> ${esc(e.t)}</li>`).join('')}</ul>`;
    return popup(h);
}

async function showTruths() {
    if (!S) return noCampaign();
    const c = ctx();
    const ok = await c.callGenericPopup('<div class="dme-wrap"><div class="dme-warn"><b>Spoilers.</b> These are the DM\'s hidden truths: secret rolls, true motives, and what is really behind the World Fronts. Open anyway?</div></div>', c.POPUP_TYPE.CONFIRM, '', { okButton: 'Show me', cancelButton: 'No' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
    let h = '<h3>Truths</h3>';
    h += S.truths.length ? `<table>${S.truths.map((t) => `<tr><td><b>${esc(t.key)}</b><div class="dme-muted">Day ${t.day}</div></td><td>${esc(t.text)}</td></tr>`).join('')}</table>` : '<p class="dme-muted">None recorded.</p>';
    const fr = S.fronts.filter((f) => f.truth);
    if (fr.length) h += `<h3>Behind the Fronts</h3>${fr.map((f) => `<p><b>${esc(f.name)}</b> (${f.clock}/${f.max || 8}, ${esc(f.status || 'active')})<br>${esc(f.truth)}</p>`).join('')}`;
    return popup(h);
}

async function doRest() {
    if (!S) return noCampaign();
    const c = ctx();
    const r = await c.callGenericPopup('<div class="dme-wrap"><h3>Rest</h3><p>Short rest (1 hour) restores short-rest uses. Long rest (8 hours) restores short- and long-rest uses and removes one level of exhaustion.</p><p class="dme-muted">Hit points follow your gritty healing rules: tell Sasha where and how you rested, and she applies the HP.</p></div>', c.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Cancel', customButtons: [{ text: 'Short rest', result: 1001 }, { text: 'Long rest', result: 1002 }] });
    if (r !== 1001 && r !== 1002) return;
    const long = r === 1002;
    const restored = [];
    for (const res of Object.values(S.res)) {
        if (res.reset === 'short' || (long && res.reset === 'long')) {
            if (res.cur !== res.max) { restored.push(`${res.label} ${res.cur}→${res.max}`); res.cur = res.max; }
        }
    }
    if (long && S.pc.exhaustion > 0) { S.pc.exhaustion -= 1; restored.push(`exhaustion ${S.pc.exhaustion}`); }
    if (long) S.pc.deathSaves = { s: 0, f: 0 };
    ledger(`${long ? 'Long' : 'Short'} rest: ${restored.join(', ') || 'nothing to restore'}`);
    refreshWorld();
    await postNote(`🛏️ <b>${long ? 'Long' : 'Short'} rest.</b> ${esc(restored.join(', ') || 'Nothing to restore.')}`);
}

// ---------------------------------------------------------------- setup

async function loadPreset(file) {
    const url = new URL(`./presets/${file}`, import.meta.url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not load preset ${file}`);
    return res.json();
}

function hydrate(obj) {
    const base = blankState();
    const s = { ...base, ...obj };
    s.meta = { ...base.meta, ...(obj.meta || {}) };
    s.scene = { ...base.scene, ...(obj.scene || {}) };
    s.pc = { ...base.pc, ...(obj.pc || {}) };
    s.coin = { ...base.coin, ...(obj.coin || {}) };
    s.spells = { ...base.spells, ...(obj.spells || {}) };
    s.notes = { ...base.notes, ...(obj.notes || {}) };
    s.recent = { ...base.recent, ...(obj.recent || {}) };
    for (const [k, r] of Object.entries(s.res)) { delete s.res[k]; s.res[norm(r.label || k)] = { label: r.label || k, cur: r.cur ?? r.max ?? 0, max: r.max ?? 0, reset: r.reset || 'long' }; }
    return s;
}

async function startCampaign(obj, label) {
    const c = ctx();
    S = hydrate(obj);
    S.meta.worldText = '';
    refreshWorld();
    c.chatMetadata.dme_base = clone(S);
    await c.saveMetadata();
    await postNote(`🆕 <b>Campaign started</b> — ${esc(label)}. Open the ✨ wand menu → DM Engine for the sheet, spells, people, world, and rests.`);
}

async function showSetup() {
    const c = ctx();
    const r = await c.callGenericPopup(`<div class="dme-wrap"><h3>DM Engine setup</h3>
        <p>${S ? 'This chat already has a campaign. Starting a new one replaces its state from this point on.' : 'This chat has no campaign yet.'}</p>
        <p><b>Start Askyl</b> loads Askyl's opening state (Day 1, wounded, her gear held by her captors; World Fronts empty so the world builds itself).</p>
        <p><b>Edit raw state</b> lets you correct anything by hand (JSON).</p>
        <p class="dme-muted">DM Engine ${VERSION}</p></div>`,
    c.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Close', customButtons: [{ text: 'Start Askyl', result: 1001 }, { text: 'Edit raw state', result: 1002 }, { text: 'Clear this chat\'s campaign', result: 1003 }] });
    if (r === 1001) {
        if (S) {
            const ok = await c.callGenericPopup('Replace this chat\'s campaign with a fresh Askyl start?', c.POPUP_TYPE.CONFIRM);
            if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
        }
        try { await startCampaign(await loadPreset('askyl.json'), 'Askyl in Menzoberranzan'); } catch (e) { toastr.error(e.message, 'DM Engine'); }
    } else if (r === 1002) {
        const text = await c.callGenericPopup('Edit the state (JSON). Be careful: invalid JSON is rejected.', c.POPUP_TYPE.INPUT, JSON.stringify(S || blankState(), null, 2), { rows: 30, wide: true, large: true, okButton: 'Save' });
        if (typeof text !== 'string' || !text.trim()) return;
        let obj;
        try { obj = JSON.parse(text); } catch (e) { toastr.error('That is not valid JSON. Nothing was changed.', 'DM Engine'); return; }
        const wasEmpty = !S;
        S = hydrate(obj);
        if (wasEmpty) { c.chatMetadata.dme_base = clone(S); await c.saveMetadata(); }
        ledger('State edited by the player');
        refreshWorld();
        await postNote('✏️ <b>State edited by the player.</b>');
    } else if (r === 1003) {
        const ok = await c.callGenericPopup('Remove the DM Engine campaign from this chat? Old snapshots stay in past messages but the engine will treat this chat as empty from now on.', c.POPUP_TYPE.CONFIRM);
        if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
        delete c.chatMetadata.dme_base;
        await c.saveMetadata();
        for (const m of c.chat) if (m?.extra?.dme) delete m.extra.dme;
        await c.saveChat();
        S = null; updateInjections();
        toastr.info('Campaign removed from this chat.', 'DM Engine');
    }
}

// ---------------------------------------------------------------- menu

async function openHub() {
    const c = ctx();
    const buttons = [
        ['📜 Sheet', showSheet], ['✨ Spells & uses', showSpells], ['👥 People', showPeople], ['🌍 World', showWorld],
        ['🛏️ Rest', doRest], ['🔒 Truths', showTruths], ['⚙️ Setup', showSetup],
    ];
    const id = `dme_hub_${Date.now()}`;
    const html = `<div class="dme-wrap"><h3>DM Engine</h3>${S ? `<p class="dme-muted">${esc(S.pc.name)} · Day ${S.scene.day}, Watch ${S.scene.watch}/6 · HP ${S.pc.hp}/${S.pc.hpMax}</p>` : '<p class="dme-muted">No campaign in this chat.</p>'}<div class="dme-hub" id="${id}">${buttons.map((b, i) => `<div class="menu_button" data-i="${i}">${b[0]}</div>`).join('')}</div></div>`;
    let hub;
    const p = c.callGenericPopup(html, c.POPUP_TYPE.DISPLAY, '', {
        wide: false, large: false, onOpen: (pp) => {
            hub = pp;
            pp.dlg.querySelectorAll(`#${id} .menu_button`).forEach((el) => el.addEventListener('click', async () => {
                const fn = buttons[Number(el.getAttribute('data-i'))][1];
                await hub.complete(c.POPUP_RESULT.CANCELLED);
                await fn();
            }));
        },
    });
    await p;
}

function addMenuButton() {
    if (document.getElementById('dme_menu_button')) return;
    const el = document.createElement('div');
    el.id = 'dme_menu_button';
    el.className = 'list-group-item flex-container flexGap5';
    el.innerHTML = '<div class="fa-solid fa-dice-d20 extensionsMenuExtensionButton"></div><span>DM Engine</span>';
    el.addEventListener('click', openHub);
    const menu = document.getElementById('extensionsMenu');
    if (menu) menu.appendChild(el);
}

function addQuickIcons() {
    const host = document.getElementById('leftSendForm');
    if (!host || document.getElementById('dme_quick_sheet')) return;
    const icons = [
        ['dme_quick_sheet', 'fa-scroll', 'Character sheet', showSheet],
        ['dme_quick_spells', 'fa-wand-sparkles', 'Spells & uses', showSpells],
        ['dme_quick_people', 'fa-users', 'People', showPeople],
        ['dme_quick_world', 'fa-earth-americas', 'World', showWorld],
        ['dme_quick_menu', 'fa-dice-d20', 'DM Engine menu', openHub],
    ];
    for (const [id, icon, title, fn] of icons) {
        const el = document.createElement('div');
        el.id = id;
        el.className = `fa-solid ${icon} interactable dme-quick`;
        el.title = title;
        el.tabIndex = 0;
        el.addEventListener('click', () => fn());
        host.appendChild(el);
    }
}

function registerCommands() {
    const c = ctx();
    if (!c.SlashCommandParser || !c.SlashCommand) return;
    const cmd = (name, fn, help) => c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({ name, callback: async () => { await fn(); return ''; }, helpString: help }));
    cmd('dm', openHub, 'Open the DM Engine menu.');
    cmd('dm-sheet', showSheet, 'Show the character sheet.');
    cmd('dm-spells', showSpells, 'Show spells and uses.');
    cmd('dm-people', showPeople, 'Show people met.');
    cmd('dm-world', showWorld, 'Show the world.');
    cmd('dm-rest', doRest, 'Take a short or long rest.');
    cmd('dm-setup', showSetup, 'DM Engine setup.');
}

// ---------------------------------------------------------------- events

function onChatChanged() { loadStateFromChat(); updateInjections(); }

function onGenerationStarted(type) {
    // On a swipe the last message is being replaced: use the state from before it.
    loadStateFromChat({ excludeLast: type === 'swipe' });
    updateInjections();
}

function onToolCallsPerformed() {
    const chat = ctx().chat;
    stampMessage(chat[chat.length - 1]);
    updateInjections();
}

async function onMessageReceived() {
    if (dirty && S) {
        // A tool changed state but no tool message carried it (should be rare): stamp the reply.
        const chat = ctx().chat;
        stampMessage(chat[chat.length - 1]);
        await ctx().saveChat();
    }
    updateInjections();
}

jQuery(async () => {
    const c = ctx();
    const ev = c.eventTypes || c.event_types;
    registerTools();
    registerCommands();
    addMenuButton();
    addQuickIcons();
    c.eventSource.on(ev.CHAT_CHANGED, onChatChanged);
    c.eventSource.on(ev.MESSAGE_DELETED, onChatChanged);
    c.eventSource.on(ev.MESSAGE_SWIPED, onChatChanged);
    c.eventSource.on(ev.GENERATION_STARTED, onGenerationStarted);
    c.eventSource.on(ev.TOOL_CALLS_PERFORMED, onToolCallsPerformed);
    c.eventSource.on(ev.MESSAGE_RECEIVED, onMessageReceived);
    onChatChanged();
    console.log(`[DM Engine] ${VERSION} loaded`);
});
