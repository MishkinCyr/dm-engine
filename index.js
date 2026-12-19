// DM Engine — game state, DM tools, paper-sheet popups, and a world that moves, for SillyTavern.
// State lives in the chat: each change attaches a snapshot to a chat message,
// so swiping, deleting, or branching always matches what is in the story.

import * as BM from './battlemap.js';

const VERSION = '0.20.0';
const INJECT_NOW = 'dm_engine_now';
const INJECT_WORLD = 'dm_engine_world';
const LEDGER_KEEP = 80;
const WORLD_REFRESH_AFTER = 12;   // pending changes before the campaign record is rebuilt
const FRONT_TARGET = 5;           // the world grows new Fronts until this many are active
const SYNC_MESSAGES = 12;

/** @type {any} live state for the open chat, or null if the chat has no campaign */
let S = null;
let dirty = false;
let busy = false;                 // a background AI job (front spawn, sync, setup) is running

const ctx = () => SillyTavern.getContext();
const clone = (o) => (o === undefined || o === null ? o : structuredClone(o));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').trim().toLowerCase();
/** A fair die from the browser's crypto source (no modulo bias). Tests may swap it via DMEngine.setRng. */
let rng = (n) => {
    const cr = globalThis.crypto;
    if (!cr?.getRandomValues) return Math.floor(Math.random() * n) + 1;
    const lim = Math.floor(0x100000000 / n) * n;
    const a = new Uint32Array(1);
    do cr.getRandomValues(a); while (a[0] >= lim);
    return (a[0] % n) + 1;
};
const d = (n) => rng(n);
const pick = (arr) => arr[d(arr.length) - 1];
const toast = (msg, kind = 'info') => (globalThis.toastr ? toastr[kind](msg, 'DM Engine') : console.log('[DM Engine]', msg));

// ---------------------------------------------------------------- spell library

/** lowercase name -> spell { n, l, s, t, r, c, d, conc, rit, cl, desc, hi } */
let LIB = new Map();
const SPELL_ALIASES = { "leomund's tiny hut": 'tiny hut', "tenser's floating disk": 'floating disk', "mordenkainen's sword": 'arcane sword', "otiluke's resilient sphere": 'resilient sphere', "bigby's hand": 'arcane hand', "rary's telepathic bond": 'telepathic bond', "evard's black tentacles": 'black tentacles', "melf's acid arrow": 'acid arrow', "tasha's hideous laughter": 'hideous laughter', "nystul's magic aura": "arcanist's magic aura", "leomund's secret chest": 'secret chest', "mordenkainen's private sanctum": 'private sanctum', "mordenkainen's faithful hound": 'faithful hound', "drawmij's instant summons": 'instant summons', "otto's irresistible dance": 'irresistible dance' };

function cleanSpellName(name) {
    return String(name ?? '').replace(/\*/g, '').replace(/\s*\((R|ritual)\)\s*$/i, '').trim();
}
function spellKey(name) {
    const k = norm(cleanSpellName(name));
    return SPELL_ALIASES[k] || k;
}
/** Custom entries (including house-ruled overrides) win over the library. */
function findSpell(name, custom = S?.spells?.custom) {
    const k = spellKey(name);
    return (custom && custom[k]) || LIB.get(k) || null;
}
function canonicalSpellName(name, custom) {
    return findSpell(name, custom)?.n || cleanSpellName(name);
}
async function loadLibrary() {
    try {
        const res = await fetch(new URL('./data/spells-srd52.json', import.meta.url));
        const json = await res.json();
        LIB = new Map(json.spells.map((s) => [norm(s.n), s]));
    } catch (e) {
        console.error('[DM Engine] spell library failed to load', e);
    }
}
const levelName = (l) => (l === 0 ? 'Cantrip' : `${l}${['th', 'st', 'nd', 'rd'][l] || 'th'}-level`);
function spellLine(name, brief = false) {
    const sp = findSpell(name);
    if (!sp) return `${cleanSpellName(name)} (no text on file)`;
    const tags = [sp.conc ? 'Concentration' : '', sp.rit ? 'Ritual' : ''].filter(Boolean).join(', ');
    const head = `${sp.n} (${levelName(sp.l)} ${sp.s}; ${sp.t}; ${sp.r}; ${sp.c}; ${sp.d}${tags ? '; ' + tags : ''})`;
    return brief ? head : `${head}: ${sp.desc}${sp.hi ? ' Higher levels: ' + sp.hi : ''}`;
}
function makeCustom(v) {
    return { n: String(v.n || '').trim(), l: Number(v.l) || 0, s: v.s || '', t: v.t || '', r: v.r || '', c: v.c || '', d: v.d || '', conc: !!v.conc, rit: !!v.rit, desc: v.desc || '', hi: v.hi || '', custom: true };
}

// ---------------------------------------------------------------- state basics

const isBook = (sp) => !sp.cls || sp.cls === 'Wizard';

// Battle Master-style maneuvers (2024 list), in our own words. One superiority die per maneuver, at most one per attack, unless the text says otherwise.
const MANEUVERS = {
    'Ambush': 'When she makes a Stealth check or rolls Initiative, spend a die and add it to the roll (not while Incapacitated).',
    'Bait and Switch': 'On her turn, spend a die and 5 ft of movement to swap places with a willing creature within 5 ft (no opportunity attacks). One of them adds the die to AC until the start of her next turn.',
    "Commander's Strike": 'When she takes the Attack action, give up one attack and use a bonus action: an ally who can see or hear her uses its reaction to make one weapon attack, adding the die to the damage.',
    'Commanding Presence': 'When she makes an Intimidation, Performance or Persuasion check, spend a die and add it to the roll.',
    'Disarming Attack': 'On a hit, add the die to the damage; the target makes a Strength save or drops one item it holds.',
    'Distracting Strike': 'On a hit, add the die to the damage; the next attack against the target by someone other than her, before her next turn, has advantage.',
    'Evasive Footwork': 'When she moves, spend a die: until she stops moving, she adds the die to her AC.',
    'Feinting Attack': 'Bonus action, feint at a creature within 5 ft: advantage on her next attack against it this turn; if it hits, add the die to the damage.',
    'Goading Attack': 'On a hit, add the die to the damage; the target makes a Wisdom save or has disadvantage on attacks against anyone but her until the end of her next turn.',
    'Lunging Attack': 'As a bonus action, spend a die and Dash; if she then moves at least 5 ft in a straight line and hits with a melee attack this turn, add the die to the damage.',
    'Maneuvering Attack': 'On a hit, add the die to the damage; an ally who can see or hear her uses its reaction to move up to half its speed without provoking from the target.',
    'Menacing Attack': 'On a hit, add the die to the damage; the target makes a Wisdom save or is Frightened of her until the end of her next turn.',
    'Parry': 'When a creature damages her with a melee attack, reaction: reduce the damage by the die + her Dexterity modifier.',
    'Precision Attack': 'When she misses with an attack roll, spend a die and add it to the roll, possibly turning the miss into a hit.',
    'Pushing Attack': 'On a hit, add the die to the damage; a Large or smaller target makes a Strength save or is pushed up to 15 ft away.',
    'Rally': 'Bonus action: an ally who can see or hear her gains temporary HP equal to the die + half her level.',
    'Riposte': 'When a creature misses her with a melee attack, reaction: make one melee attack against it; if it hits, add the die to the damage.',
    'Sweeping Attack': 'On a melee hit, spend a die: another creature within 5 ft of the first, and in her reach, takes damage equal to the die if her original roll would hit it.',
    'Tactical Assessment': 'When she makes a History, Insight or Investigation check, spend a die and add it to the roll.',
    'Trip Attack': 'On a hit, add the die to the damage; a Large or smaller target makes a Strength save or falls Prone.',
};
const MIND_RULES = [
    'MIND: Scars and Strain (the DM tracks them with dm_mind; they are part of the character, played with weight, never as a gimmick).',
    '- STRAIN 0-6. +1 for a hard moment: a Scar\'s trigger met, cruelty or humiliation, helplessness, a kill or a place that echoes the past. At 3+ she is frayed: disadvantage on Wisdom saves. At 6 she BREAKS: roll d4 (1 freeze, 2 rage, 3 flee, 4 dissociate), play it as a short episode, then Strain drops to 3.',
    '- SCAR SAVES: when a Scar\'s trigger is met, ask for its Wisdom save with dm_check and a severity set by the scene: mild (a hint of it, nothing holds her, people she can trust are near) | moderate (a real echo) | severe (she is bound, caged, held down, examined or cornered) | extreme (it is as the cabal did it). The engine sets the DC (6, 10, 14 or 16, plus her Strain). Waking free among people who do not restrain her is not a trigger at all.',
    '- Strain falls by 1 after a long rest in safety with no flashback, after a scene of real comfort with someone she has come to trust, or after a victory over what was done to her.',
    '- MENDING: each Scar has a clock. +1 when she meets its trigger and comes through it, confides in someone who earned it, or makes a real free choice that breaks the old pattern. Full once: the Scar softens (its save DC drops by 4, its response eases); reset the clock. Full again: it heals into its strength.',
    '- Magic can calm an episode (Calm Emotions, Greater Restoration) but never moves a clock. Healing is a story. Show a Scar in small things far more often than in breaks.',
];
const breakTable = () => (S?.mind?.breaks?.length ? S.mind.breaks : ['freeze', 'rage', 'flee', 'dissociate']).map((b, i) => `${i + 1} ${b}`).join(', ');
const fmtScale = (x) => `${x.name}: ${x.left} ${x.min}…${x.max} ${x.right}, now ${x.value > 0 ? '+' : ''}${x.value}${x.value <= x.min ? ` (reached ${x.left})` : x.value >= x.max ? ` (reached ${x.right})` : ''}`;
const fmtScar = (x) => `${x.name} (${x.stage || 'raw'}${x.stage === 'healed' ? '' : `, mending ${x.mend || 0}/${x.mendMax || 6}`})`;
const maneuverText = (n) => S?.maneuvers?.custom?.[n] || MANEUVERS[n] || '';

function blankState() {
    return {
        v: 2,
        meta: { seq: 0, worldSeq: 0, worldText: '', created: new Date().toISOString(), label: '', setting: '', frontTarget: FRONT_TARGET, nextFrontId: 1, newDay: null, spawnPending: false },
        scene: { day: 1, watch: 1, location: '', danger: 1, mode: 'Settlement', chaos: 5, tension: 0, weapons: 'none', renown: 0, standing: 0, travel: '', encounter: '' },
        pc: { name: ctx().name1 || 'PC', hp: 1, hpMax: 1, temp: 0, conditions: [], exhaustion: 0, deathSaves: { s: 0, f: 0 } },
        res: {},          // key -> { label, cur, max, reset: 'short'|'long'|'none' }
        items: [],        // { name, qty, where, note }
        coin: { pp: 0, gp: 0, sp: 0, cp: 0 },
        spells: { cantrips: [], book: [], prepared: [], innate: [], prepMax: 0, cls: 'Wizard', custom: {} },
        maneuvers: { known: [], die: 'd8', dc: 0, maxKnown: 0, custom: {} },
        mind: { strain: 0, strainMax: 6, scars: [] },
        notes: { pursuits: [], debts: [], injuries: [] },
        people: {},       // name -> { attitude, bond, wants, notes, lastSeen, present, companion, hp, hpMax, mood, position }
        fronts: [],       // { id, name, clock, max, status, region, scale, threat, publicFace, truth, stages, nextMove, hooks, branches, ending, born, seed }
        clocks: [],       // { name, cur, max, stage }
        scales: [],       // { name, left, right, value, min, max, note } moves only with the player's agreement
        threats: [],      // { text, seen }
        recent: { encounters: [], twists: [] },
        truths: [],       // { key, text, day } write-once
        log: [],          // { day, text } public world history
        combat: null,
        ledger: [],       // { seq, day, t }
        rs: null,         // roll sheet: the PC's bonuses, attacks and roll features (0.11)
        tables: null,     // campaign encounter tables, for dm_encounter (0.11)
        pending: [],      // rolls the DM has asked the player for, not yet made
        rolls: [],        // recent engine rolls; fresh = made since the DM's last reply
        npcRolls: [],     // recent NPC rolls made by dm_roll
    };
}

function hydrate(obj) {
    const base = blankState();
    const s = { ...base, ...obj };
    for (const k of ['meta', 'scene', 'pc', 'coin', 'spells', 'maneuvers', 'mind', 'notes', 'recent']) s[k] = { ...base[k], ...(obj[k] || {}) };
    s.pc.deathSaves = { s: 0, f: 0, ...(s.pc.deathSaves || {}) };
    s.pc.conditions = Array.isArray(s.pc.conditions) ? s.pc.conditions : [];
    const res = {};
    const srcRes = Array.isArray(s.res) ? Object.fromEntries(s.res.map((r, i) => [i, r])) : (s.res || {});
    for (const [k, r] of Object.entries(srcRes)) {
        const label = r.label || k;
        res[norm(label)] = { label, cur: Number(r.cur ?? r.max ?? 0), max: Number(r.max ?? 0), reset: ['short', 'long', 'none'].includes(r.reset) ? r.reset : 'long' };
    }
    s.res = res;
    s.items = (s.items || []).map((i) => ({ name: String(i.name || '?'), qty: Number(i.qty || 1), where: String(i.where || 'carried'), note: String(i.note || '') }));
    const sp = s.spells;
    const custom = {};
    for (const [k, v] of Object.entries(sp.custom || {})) { const c = makeCustom({ n: k, ...v }); custom[spellKey(c.n)] = c; }
    sp.custom = custom;
    // 0.3.1: Askyl's Counterspell/Dispel house rule: 3rd level or lower is automatic.
    if (custom.counterspell?.desc?.startsWith('HOUSE RULE (Accident, from her shared Counterspell/Dispel uses): roll d20')) custom.counterspell.desc = "HOUSE RULE (Accident, from her shared Counterspell/Dispel uses): a spell of 3rd level or lower fails automatically. A spell of 4th level or higher: roll d20 + 9 vs DC 10 + the spell's level; on a success it fails. Either way, when it fails she stores its level in the reservoir.";
    // 0.4.2: her Accident Counterspell/Dispel need no components.
    for (const k of ['counterspell', 'dispel magic']) if (custom[k]?.desc?.startsWith('HOUSE RULE (Accident') && custom[k].c !== 'None (Accident)') custom[k].c = 'None (Accident)';
    if (custom['dispel magic']?.desc?.includes('For each spell on it, roll d20')) custom['dispel magic'].desc = "HOUSE RULE (Accident, from her shared Counterspell/Dispel uses): choose a creature, object, or magical effect. Each spell of 3rd level or lower on it ends automatically. For each spell of 4th level or higher, roll d20 + 9 vs DC 10 + that spell's level; on a success it ends. She stores the level of every spell that ends in the reservoir.";
    for (const k of ['cantrips', 'book', 'prepared', 'innate']) sp[k] = [...new Set((Array.isArray(sp[k]) ? sp[k] : []).map((n) => canonicalSpellName(n, custom)))];
    for (const n of [...sp.book]) { const f = findSpell(n, custom); if (f && f.l === 0) { sp.book.splice(sp.book.indexOf(n), 1); if (!sp.cantrips.includes(n)) sp.cantrips.push(n); } }
    s.maneuvers.known = Array.isArray(s.maneuvers.known) ? s.maneuvers.known : [];
    s.maneuvers.custom = s.maneuvers.custom || {};
    s.mind.scars = Array.isArray(s.mind.scars) ? s.mind.scars : [];
    s.scales = Array.isArray(s.scales) ? s.scales : [];
    s.people = s.people || {};
    s.fronts = (s.fronts || []).map((f, i) => ({ id: f.id ?? i + 1, clock: 0, max: 8, status: 'active', ...f }));
    s.meta.nextFrontId = Math.max(s.meta.nextFrontId || 1, ...s.fronts.map((f) => Number(f.id) + 1));
    s.pending = Array.isArray(s.pending) ? s.pending : [];
    s.rolls = Array.isArray(s.rolls) ? s.rolls : [];
    s.npcRolls = Array.isArray(s.npcRolls) ? s.npcRolls : [];
    s.rs = s.rs ? normRollSheet(s.rs) : null;
    s.bg = s.bg ? normBg(s.bg) : null;
    return s;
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
        if (snap) { S = hydrate(clone(snap)); dirty = false; return; }
    }
    const base = ctx().chatMetadata?.dme_base;
    S = base ? hydrate(clone(base)) : null;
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

/** Save the state onto the last message without posting a note (small UI changes like a pinned background). */
async function saveStateQuietly() {
    const c = ctx();
    const last = c.chat?.[c.chat.length - 1];
    if (!S || !last) return;
    stampMessage(last);
    try { await c.saveChat?.(); } catch (e) { console.warn('[DM Engine] save', e); }
}

/** Post a small note in the chat (hidden from the AI) that carries the new state. */
async function postNote(html) {
    const c = ctx();
    const message = {
        name: 'DM Engine',
        is_system: true,
        is_user: false,
        send_date: c.humanizedDateTime ? c.humanizedDateTime() : new Date().toISOString(),
        mes: html,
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
const activeFronts = () => S.fronts.filter((f) => f.status !== 'closed');

function groupItems() {
    const groups = {};
    for (const it of S.items) (groups[it.where || 'carried'] = groups[it.where || 'carried'] || []).push(it);
    return groups;
}
const itemText = (it) => `${it.qty > 1 ? it.qty + '× ' : ''}${it.name}${it.note ? ' — ' + it.note : ''}`;

function buildWorldText() {
    const L = [];
    L.push('[DM ENGINE — CAMPAIGN RECORD. True as of the last refresh; anything newer is under "Changes since" in CURRENT STATE. Includes DM-only facts: never reveal them except through what the PC earns in play. Change any of this only with your dm_ tools.]');
    if (S.meta.setting) L.push(`Setting: ${S.meta.setting}`);
    L.push('');
    L.push(`${S.pc.name.toUpperCase()}'S POSSESSIONS`);
    const groups = groupItems();
    for (const w of Object.keys(groups)) L.push(`${w}: ${groups[w].map(itemText).join('; ')}`);
    if (!S.items.length) L.push('Items: none');
    L.push(`Coin: ${coinText()}`);
    if (S.notes.injuries.length) L.push(`Lasting injuries: ${S.notes.injuries.join('; ')}`);
    if (S.notes.debts.length) L.push(`Debts, favours, promises: ${S.notes.debts.join('; ')}`);
    if (S.notes.pursuits.length) L.push(`Pursuits: ${S.notes.pursuits.join('; ')}`);
    const sp = S.spells;
    if (sp.cantrips.length || sp.book.length || sp.innate.length) {
        L.push('');
        L.push(`SPELLS (prepared: ${sp.prepared.length}${sp.prepMax ? '/' + sp.prepMax : ''}). Every spell ${S.pc.name} can cast, with its rules. These texts are the rules in this campaign:`);
        if (sp.cantrips.length) { L.push('Cantrips:'); for (const n of sp.cantrips) L.push(`- ${spellLine(n)}`); }
        if (sp.innate.length) { L.push('Innate (their uses are under Uses):'); for (const n of sp.innate) L.push(`- ${spellLine(n)}`); }
        if (sp.book.length) {
            L.push(isBook(sp)
                ? 'Spellbook ([P] = prepared today, full rules; rituals can be cast from the book unprepared, full rules; others listed briefly until prepared):'
                : `${sp.cls} spells ${S.pc.name} can prepare ([P] = prepared today, full rules; the rest listed briefly until prepared; rituals only if prepared):`);
            const sorted = [...sp.book].sort((a, b) => (findSpell(a)?.l ?? 9) - (findSpell(b)?.l ?? 9));
            for (const n of sorted) { const p = sp.prepared.includes(n); L.push(`- ${p ? '[P] ' : ''}${spellLine(n, !p && !(isBook(sp) && findSpell(n)?.rit))}`); }
        }
    }
    if (S.scales.length) {
        L.push('');
        L.push('SCALES: slow, two-way measures of a relationship or a journey (see the campaign lorebook for what each end means). They move only with {{user}}\'s agreement: when a scene has truly earned a step, end your reply with one bracketed line, e.g. [Thalindra: 1 step toward Trust? yes/no], and call dm_scale only after {{user}} says yes. Never more than one step per scene. Never propose steps to hurry a resolution.');
        for (const x of S.scales) L.push(`- ${fmtScale(x)}${x.note ? ` | ${x.note}` : ''}`);
    }
    if (S.mind.scars.length) {
        L.push('');
        for (const l of MIND_RULES) L.push(l.replace('roll d4 (1 freeze, 2 rage, 3 flee, 4 dissociate)', `roll d${(S.mind.breaks || []).length || 4} (${breakTable()})`));
        for (const x of S.mind.scars) L.push(`- SCAR ${x.name} [${x.stage || 'raw'}]: trigger: ${x.trigger} | response: ${x.response}${x.strength ? ` | healed, it becomes: ${x.strength}` : ''}`);
    }
    const mv = S.maneuvers;
    if (mv.known.length) {
        L.push('');
        L.push(`MANEUVERS (spend Superiority Dice from Uses; die ${mv.die}${mv.dc ? `; save DC ${mv.dc}` : ''}; one die per maneuver, at most one per attack). These texts are the rules:`);
        for (const n of mv.known) L.push(`- ${n}: ${maneuverText(n)}`);
    }
    L.push('');
    const people = Object.entries(S.people);
    L.push('PEOPLE');
    if (!people.length) L.push('none yet');
    for (const [n, p] of people) {
        L.push(`${n}${p.companion ? ' (companion)' : ''} — ${p.attitude || 'unknown'}${p.bond ? ` — Bond ${p.bond}/5` : ''}${p.wants ? ` — wants: ${p.wants}` : ''}${p.notes ? ` — ${p.notes}` : ''}${p.build ? ` — BUILD: ${buildLine(p.build)}` : ''}${p.lastSeen ? ` — last seen Day ${p.lastSeen}` : ''}`);
        const al = attLine(n, p.att); if (al) L.push(`  ATTRACTION (hidden): ${al}`);
    }
    L.push(ATT_RULES);
    L.push('');
    L.push('WORLD FRONTS (run by the engine; you push them only by the PC\'s deeds)');
    if (!activeFronts().length) L.push('none active yet');
    for (const f of activeFronts()) {
        L.push(`#${f.id} ${f.name} ${f.clock}/${f.max || 8} | ${f.region || ''} | ${f.scale || ''} | Threat ${f.threat || '?'}`);
        if (f.publicFace) L.push(`  Public face: ${f.publicFace}`);
        if (f.truth) L.push(`  TRUTH (hidden): ${f.truth}`);
        if (f.stages) L.push(`  Stages: ${f.stages}`);
        if (f.nextMove) L.push(`  Next move if ignored: ${f.nextMove}`);
        if (f.hooks) L.push(`  Hooks: ${f.hooks}`);
        if (f.branches) L.push(`  Branches: ${f.branches}`);
        if (f.ending) L.push(`  Ending if ignored: ${f.ending}`);
    }
    const closed = S.fronts.filter((f) => f.status === 'closed');
    if (closed.length) L.push(`Ended fronts (their endings stand): ${closed.map((f) => `${f.name} — ${f.outcome || f.ending || 'ended'}`).join(' | ')}`);
    L.push('');
    if (S.scales.length) L.push(`SCALES (move only with {{user}}'s agreement): ${S.scales.map(fmtScale).join(' | ')}`);
    if (S.clocks.length) L.push(`CLOCKS: ${S.clocks.map((c) => `${c.name} ${c.cur}/${c.max}${c.stage ? ' (' + c.stage + ')' : ''}`).join(' | ')}`);
    if (S.threats.length) L.push(`OPEN THREATS: ${S.threats.map((t) => `${t.text} (seen ${t.seen}×)`).join(' | ')}`);
    L.push(`RECENT ENCOUNTERS: ${S.recent.encounters.join(' | ') || 'none'} | RECENT TWISTS: ${S.recent.twists.join(' | ') || 'none'}`);
    L.push('');
    L.push('TRUTHS (rolled or decided once; never reroll or change)');
    if (!S.truths.length) L.push('none recorded');
    for (const t of S.truths) L.push(`${t.key}: ${t.text}`);
    if (S.log.length) {
        L.push('');
        L.push('WORLD LOG (recent)');
        for (const e of S.log.slice(-12)) L.push(`Day ${e.day}: ${e.text}`);
    }
    return L.join('\n');
}

function buildNowText() {
    const L = [];
    const sc = S.scene;
    L.push('[CURRENT STATE — live values from the DM Engine. They are true; do not contradict them. When something changes, call the matching dm_ tool.]');
    L.push(`Day ${sc.day}, Watch ${sc.watch}/6 | ${sc.location || 'location unset'} (Danger ${sc.danger}) | Mode: ${sc.mode} | Chaos ${sc.chaos} | Tension ${sc.tension}${sc.moment && sc.moment !== 'none' ? ` | Moment: ${sc.moment} (set dm_scene moment "none" when it ends)` : ''}`);
    L.push(`Weapons drawn: ${sc.weapons || 'none'} | Renown ${sc.renown || 0} | Standing here ${sc.standing || 0}${sc.safety && sc.safety !== 'ordinary' ? ` | Safety here: ${sc.safety}` : ''}`);
    if (sc.mode === 'Wilderness' && sc.travel) L.push(`Travel: ${sc.travel}`);
    { const mp = mapNowText(); if (mp) L.push(mp); }
    if (sc.encounter) L.push(`Encounter (built, not started): ${sc.encounter}`);
    const pc = S.pc;
    L.push(`${pc.name}: HP ${pc.hp}/${pc.hpMax}${pc.temp ? ` (+${pc.temp} temp)` : ''} | Conditions: ${pc.conditions.join(', ') || 'none'} | Exhaustion ${pc.exhaustion}${pc.hp <= 0 ? ` | Death saves ${pc.deathSaves.s}S/${pc.deathSaves.f}F` : ''}`);
    const res = Object.values(S.res);
    if (res.length) L.push(`Uses: ${res.map(fmtRes).join(' | ')}`);
    if (S.spells.prepared.length) L.push(`Prepared: ${S.spells.prepared.join(', ')}`);
    if (S.scales.length) L.push(`Scales: ${S.scales.map((x) => `${x.name} ${x.value > 0 ? '+' : ''}${x.value} (${x.left} ${x.min}…${x.max} ${x.right})`).join(' | ')}`);
    if (S.mind.scars.length || S.mind.strain) L.push(`Mind: Strain ${S.mind.strain}/${S.mind.strainMax}${S.mind.strain >= S.mind.strainMax ? ' (BREAK)' : S.mind.strain >= 3 ? ' (frayed)' : ''} | Scars: ${S.mind.scars.map(fmtScar).join(', ') || 'none'}`);
    const present = Object.entries(S.people).filter(([, p]) => p.present && !p.companion);
    if (present.length) L.push(`Present: ${present.map(([n, p]) => `${n} (${p.attitude || '?'}${p.hp !== undefined && p.hpMax ? `, HP ${p.hp}/${p.hpMax}` : ''})`).join(', ')}`);
    const attHere = present.map(([n, p]) => attLine(n, p.att)).filter(Boolean);
    if (attHere.length) L.push(`ATTRACTION here (hidden, engine-rolled; play it exactly, never mirror the player): ${attHere.join(' | ')}`);
    for (const [n, p] of Object.entries(S.people).filter(([, p]) => p.companion)) {
        L.push(`Companion ${n}: HP ${p.hp ?? '?'}/${p.hpMax ?? '?'} | ${p.present ? 'present' : 'not present'}${p.mood ? ` | mood: ${p.mood}` : ''}${p.position ? ` | ${p.position}` : ''}`);
    }
    if (S.combat) {
        L.push(...combatNowText());
        if (S.combat.positions) L.push(`Positions: ${S.combat.positions}`);
    }
    if (S.rs) {
        const pv = Object.entries(S.rs.passive).map(([k, v]) => `${k} ${v}`).join(', ');
        const agm = S.rs.againstMe.filter(rowOn);
        if (pv || agm.length) L.push(`${pc.name}'s passives: ${pv || 'none on record'}${agm.length ? ` | against her: ${agm.map((x) => `${x.on}: ${x.why}`).join('; ')}` : ''}`);
        const fresh = S.rolls.filter((r) => r.fresh);
        if (fresh.length) {
            L.push(`${pc.name.toUpperCase()}'S ROLLS since your last reply (made by the engine and locked; these are the only valid rolls for ${pc.name}):`);
            for (const r of fresh) { L.push(`- ${rollText(r)}`); const sw = swingText(r); if (sw) L.push(`  ${sw}`); }
            if (fresh.some((r) => !r.asked)) L.push('UNASKED ROLLS: the player rolled these without a request. Set each DC from the world first, as you would have before seeing the total, and say it; if the attempt was not possible or needs a different skill, say so and the roll doesn\'t count. Extra dice must be named and legal (Guidance: an action to cast, concentration up to 1 minute, one chosen skill; an unnamed or illegal die doesn\'t count).');
            for (const r of fresh) {
                if (r.kind !== 'save' || r.dc === null) continue;
                const scar = S.mind?.scars?.find((x) => norm(r.reason || '').includes(norm(x.name)));
                if (scar && r.results.some((x) => x.total < r.dc)) L.push(SCAR_FAIL_NOTE(scar.name));
            }
        }
        if (S.pending.length) L.push(`ALREADY ASKED, WAITING FOR ${pc.name.toUpperCase()}'S ROLL (the player taps 🎲): ${S.pending.map(pendingText).join('; ')}. These are asked: never call dm_check for them again. Resolve nothing they gate; end your reply at the request.`);
        L.push(S.meta.allowTyped
            ? `PC ROLLS: engine rolls are preferred; this table also accepts a total the player types (treat it as unverified, and ask for the engine roll when it matters).`
            : `PC ROLLS: only engine rolls count. A number the player types is not a roll: call dm_check for that roll and stop.`);
    }
    if (S.meta.watchTurn === undefined) S.meta.watchTurn = userTurns();
    const sinceWatch = userTurns() - S.meta.watchTurn;
    if (sinceWatch >= 5) L.push(`TIME: ${sinceWatch} player turns since the watch last changed (still Day ${S.scene.day}, Watch ${S.scene.watch}). Count the hours this has taken (TRAVEL & TIME). If four have passed, advance it now with dm_scene watch, then run the encounter check it asks for.`);
    const pace = paceNowText();
    if (pace) L.push(pace);
    if (S.meta.enginePool !== false) {
        const pool = dicePool();
        if (pool) L.push(`DM DICE POOL for this turn (for NPCs and tables when not using dm_roll; each type left to right; out of a type, use its average): ${Object.entries(pool.dice).map(([k, v]) => `${k}: ${v.join(' ')}`).join(' | ')}`);
    }
    if (S.meta.opening?.pending) {
        L.push('OPENING — the engine has rolled the campaign\'s opening and set the place. Don\'t roll it again:');
        for (const l of S.meta.opening.lines) L.push(`- ${l}`);
    }
    const nd = S.meta.newDay;
    if (nd && nd.day === sc.day) {
        L.push(`NEW DAY — Day ${nd.day}: the engine has made today's world rolls. Use them; don't reroll:`);
        for (const l of nd.lines) L.push(`- ${l}`);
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
    try { applyBackground(); } catch (e) { console.warn('[DM Engine] background', e); }
    if (!S) {
        updateRollIcon();
        c.setExtensionPrompt(INJECT_NOW, '', IN_CHAT, 1);
        c.setExtensionPrompt(INJECT_WORLD, '', IN_CHAT, 9999);
        c.setExtensionPrompt(INJECT_STORY, '', IN_CHAT, 9998);
        return;
    }
    if (!S.meta.worldText || S.ledger.filter((e) => e.seq > S.meta.worldSeq).length > WORLD_REFRESH_AFTER) refreshWorld();
    c.setExtensionPrompt(INJECT_WORLD, S.meta.worldText, IN_CHAT, 9999, false, SYSTEM);
    c.setExtensionPrompt(INJECT_STORY, buildStoryText(), IN_CHAT, 9998, false, SYSTEM);
    c.setExtensionPrompt(INJECT_NOW, buildNowText(), IN_CHAT, 1, false, SYSTEM);
    updateRollIcon();
}

// ---------------------------------------------------------------- the world: new day and fronts

const KNOCK = { 1: 'want #1', 2: 'want #1', 3: 'want #2', 4: 'want #2', 5: 'want #3', 6: 'want #4 or #5', 7: 'a Cast member reaches out', 8: 'a Cast member reaches out', 9: 'a Front, as a person', 10: 'two at once' };

function rollKnock() {
    const r = d(10);
    if (r === 6) { const x = d(6); return `6 (${x % 2 ? 'want #4' : 'want #5'})`; }
    if (r === 10) {
        let a = d(10); while (a === 10) a = d(10);
        let b = d(10); while (b === 10) b = d(10);
        return `10 (two at once, pulling in different directions: ${a} = ${KNOCK[a]}, ${b} = ${KNOCK[b]})`;
    }
    return `${r} (${KNOCK[r]})`;
}

/** Advance one day: the script rolls the world's dice. Returns lines for the DM. */
function advanceDay() {
    S.scene.day += 1;
    S.scene.watch = 1;
    S.scene.chaos = Math.min(9, (S.scene.chaos || 5) + 1);
    const lines = [`Chaos +1 → ${S.scene.chaos}.`];
    const act = activeFronts();
    if (act.length) {
        const r = d(12);
        if (r <= act.length) {
            const f = act[r - 1];
            f.clock = Math.min(f.max || 8, f.clock + 1);
            lines.push(`World Front tick (d12 ${r}): ${f.name} → ${f.clock}/${f.max || 8}. Its next move lands today: ${f.nextMove || 'per its stages'}. Then write its following move with dm_world front (next_move).`);
            S.log.push({ day: S.scene.day, text: `${f.name} grows (${f.clock}/${f.max || 8}).` });
            if (f.clock >= (f.max || 8)) {
                f.status = 'closed';
                f.outcome = f.ending || 'its ending lands';
                lines.push(`${f.name} is FULL: its ending lands today and the world stays changed: ${f.ending || 'as its stages imply'}.`);
                S.log.push({ day: S.scene.day, text: `${f.name}: it is done, and the world lives with what it became.` });
            }
        } else {
            const f = pick(act);
            lines.push(`World Front tick (d12 ${r}): no Front moves. Show one small sign of ${f.name}.`);
        }
    }
    lines.push(`Town Event: d12 = ${d(12)} (in a settlement, if the campaign has a Town Event table).`);
    lines.push(`The World Knocks: d10 = ${rollKnock()}.`);
    const every = S.meta.frontEvery ?? 3;
    if (activeFronts().length < (S.meta.frontTarget || FRONT_TARGET) && (!S.meta.lastFrontDay || S.scene.day - S.meta.lastFrontDay >= every)) S.meta.spawnPending = true;
    S.meta.newDay = { day: S.scene.day, lines };
    ledger(`Day ${S.scene.day} begins`);
    return lines;
}

const SEED = {
    who: ['a great house or ruling family', 'a minor house or family on the rise', 'a temple faction', 'a circle of mages or scholars', 'a merchant cabal', 'a mercenary company', 'the slaves, servants, or underclass', 'a foreign power or envoy', 'a criminal guild', 'the cult of a forbidden god', 'a monster or apex predator', 'one ambitious individual', 'an exile who has come back', 'something dead that will not stay dead', 'the city\'s own works (water, food, light, walls)', 'a phenomenon of the land itself', 'an outsider: demon, devil, fey, or stranger', 'a family torn in two', 'a guild of artisans', 'a ring of informers'],
    wants: ['power', 'revenge', 'survival', 'wealth', 'purity or faith', 'freedom', 'knowledge', 'to protect someone they love', 'a legacy', 'territory', 'to bury a secret', 'to undo something they did'],
    means: ['murder', 'blackmail', 'law or decree', 'a marriage or alliance', 'a monopoly', 'a ritual', 'raids and open force', 'prophecy and sermon', 'theft', 'sabotage', 'debt', 'a census, a list, or a record'],
    scale: ['a street or quarter', 'a street or quarter', 'the whole city', 'the whole city', 'the region', 'the wider world'],
    threat: ['1-5', '1-5', '3-9', '3-9', '7-15', '12-23'],
    words: ['abandon', 'betray', 'debt', 'mask', 'hunger', 'inheritance', 'silence', 'mirror', 'oath', 'plague', 'flood', 'ash', 'seed', 'key', 'crown', 'chains', 'song', 'rot', 'glass', 'bargain', 'heir', 'exile', 'threshold', 'ember', 'tide', 'web', 'spore', 'bone', 'ink', 'coin', 'veil', 'salt', 'iron', 'root', 'echo', 'hollow', 'twin', 'ledger', 'gift', 'wound', 'map', 'lamp', 'thorn', 'feast', 'bell', 'door', 'stair', 'ghost', 'fever', 'harvest', 'wager', 'letter', 'portrait', 'lock', 'scale', 'crack', 'idol', 'water', 'milk', 'candle', 'hound', 'name', 'silver', 'fungus', 'egg', 'cage', 'thread'],
};

function rollSeed() {
    const s = d(6) - 1;
    const w1 = pick(SEED.words); let w2 = pick(SEED.words); while (w2 === w1) w2 = pick(SEED.words);
    return { who: pick(SEED.who), wants: pick(SEED.wants), means: pick(SEED.means), scale: SEED.scale[s], threat: SEED.threat[s], words: [w1, w2] };
}

function extractJson(text) {
    const s = String(text || '');
    let start = s.indexOf('{');
    while (start >= 0) {
        let depth = 0; let inStr = false; let escp = false;
        for (let i = start; i < s.length; i++) {
            const ch = s[i];
            if (inStr) { if (escp) escp = false; else if (ch === '\\') escp = true; else if (ch === '"') inStr = false; continue; }
            if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { break; } } }
        }
        start = s.indexOf('{', start + 1);
    }
    return null;
}

/**
 * A side request to the AI. Thinking models spend their thinking out of the same token budget,
 * so the budget is generous, and an empty answer is retried once with more room.
 */
const AI_TIMEOUT_MS = 6 * 60 * 1000;
function withTimeout(p) {
    let timer;
    const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error('the AI took too long to answer')), AI_TIMEOUT_MS); });
    return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

async function askAI(system, prompt, length = 6000) {
    let lastErr;
    for (const len of [length, length * 2]) {
        try {
            const c = ctx();
            let text = '';
            if (typeof c.generateRawData === 'function') {
                // Read the answer ourselves: the chat clean-up (regex scripts, sentence trimming) can empty a JSON answer.
                const data = await withTimeout(c.generateRawData({ systemPrompt: system, prompt, responseLength: len }));
                const choice = data?.choices?.[0];
                text = choice?.message?.content ?? choice?.text ?? (typeof c.extractMessageFromData === 'function' ? c.extractMessageFromData(data) : '') ?? '';
                if (!String(text).trim()) {
                    console.warn('[DM Engine] empty AI answer', data);
                    const thought = choice?.message?.reasoning_content || choice?.message?.reasoning;
                    lastErr = new Error(choice?.finish_reason === 'length' || thought ? 'the AI used its whole budget thinking' : `the AI returned an empty answer${choice?.finish_reason ? ' (' + choice.finish_reason + ')' : ''}`);
                    continue;
                }
            } else {
                const out = await withTimeout(c.generateRaw({ systemPrompt: system, prompt, responseLength: len }));
                text = typeof out === 'string' ? out : String(out ?? '');
            }
            if (String(text).trim()) return String(text);
            lastErr = new Error('the AI returned an empty answer');
        } catch (e) { lastErr = e; }
    }
    throw lastErr;
}

async function spawnFront() {
    if (!S) return null;
    const seed = rollSeed();
    const existing = S.fronts.map((f) => `${f.name}${f.status === 'closed' ? ' (ended)' : ''}: ${f.publicFace || ''}`).join('\n') || 'none yet';
    const system = 'You are a veteran game master and novelist designing a World Front for a long-running tabletop campaign: a situation in the world that develops on its own whether the player character engages or not. You answer with one JSON object and nothing else.';
    const prompt = `SETTING: ${S.meta.setting || 'the campaign\'s setting'}
THE PLAYER CHARACTER: ${S.pc.name}. Renown ${S.scene.renown || 0}. Currently: ${S.scene.location || 'unknown'}.
FRONTS THAT ALREADY EXIST (don't repeat their ideas, factions, or shapes):
${existing}
RECENT WORLD LOG:
${S.log.slice(-8).map((e) => `Day ${e.day}: ${e.text}`).join('\n') || 'none'}

RANDOM SEED (build from it; interpret freely, but it must be recognisable):
Who drives it: ${seed.who}. What they want: ${seed.wants}. Their means: ${seed.means}. Scale: ${seed.scale}. Two words to colour it: "${seed.words[0]}", "${seed.words[1]}".

RULES
- Specific and concrete: named people with faces and wants, named places, a real mechanism. Grounded in this setting's politics, gods, and daily life.
- Avoid stock fantasy: no ancient evil awakening, no chosen one, no plague-as-metaphor, no cult summoning a demon lord, no mysterious cloaked stranger. If the seed points at a trope, find the angle that makes it surprising.
- The public face is what ordinary people can see or hear. The truth is what is really going on, and it should recast the public face.
- It must never be secretly about the player character, their past, their secrets, or their own allies. It can brush against them through people, work, places, and prices.
- Stages are what the world looks like as the 8-segment clock fills; each concrete enough to show in a scene.

Return exactly this JSON (strings only, all fields filled):
{"name":"2-4 words","region":"where it lives","publicFace":"1-2 sentences","truth":"2-3 sentences, hidden","stages":"1-2: ... | 3-4: ... | 5-6: ... | 7-8: ...","nextMove":"what happens at its next tick if no one interferes","hooks":"2-3 ways it can reach the PC through people, work, or places","branches":"how engagement could change its ending, 2-3 options","ending":"what the world becomes if it is ignored to 8/8"}`;
    const j = extractJson(await askAI(system, prompt));
    if (!j || !j.name) throw new Error('The AI did not return a usable World Front.');
    const f = {
        id: S.meta.nextFrontId++, name: String(j.name), clock: 1, max: 8, status: 'active', region: String(j.region || ''), scale: seed.scale, threat: seed.threat,
        publicFace: String(j.publicFace || ''), truth: String(j.truth || ''), stages: String(j.stages || ''), nextMove: String(j.nextMove || ''), hooks: String(j.hooks || ''),
        branches: String(j.branches || ''), ending: String(j.ending || ''), born: S.scene.day, seed: `${seed.who} | wants ${seed.wants} | by ${seed.means} | ${seed.scale} | "${seed.words.join('", "')}"`,
    };
    S.fronts.push(f);
    S.meta.lastFrontDay = S.scene.day;
    S.log.push({ day: S.scene.day, text: `Something new stirs: ${f.name}. ${f.publicFace}` });
    ledger(`New World Front: #${f.id} ${f.name} (1/8)`);
    refreshWorld();
    return f;
}

async function runSpawnIfPending() {
    if (!S || !S.meta.spawnPending || busy) return;
    if (activeFronts().length >= (S.meta.frontTarget || FRONT_TARGET)) { S.meta.spawnPending = false; return; }
    busy = true;
    try {
        toast('The world turns… (building a new World Front)');
        const f = await spawnFront();
        S.meta.spawnPending = false;
        await postNote(`🌍 <b>Something new stirs:</b> ${esc(f.name)}. <i>${esc(f.publicFace)}</i>`);
    } catch (e) {
        console.error('[DM Engine] front spawn failed', e);
        toast(`Could not build a new World Front: ${e.message}. It will try again on the next new day.`, 'warning');
    } finally { busy = false; }
}

// ---------------------------------------------------------------- tool helpers

function needState() {
    if (!S) throw new Error('DM Engine has no campaign in this chat yet. The player must run Setup first.');
}
function findRes(name) {
    const n = norm(name);
    if (S.res[n]) return n;
    return Object.keys(S.res).find((k) => norm(S.res[k].label) === n) || Object.keys(S.res).find((k) => norm(S.res[k].label).includes(n)) || Object.keys(S.res).find((k) => n.includes(norm(S.res[k].label))) || null;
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
    const n = norm(idOrName).replace('#', '');
    return S.fronts.find((f) => String(f.id) === n) || S.fronts.find((f) => norm(f.name) === n) || S.fronts.find((f) => norm(f.name).includes(n)) || null;
}
function asList(v) {
    if (Array.isArray(v)) return v.map(String).filter(Boolean);
    if (typeof v === 'string' && v.trim()) return v.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    return [];
}

// ---------------------------------------------------------------- rolls (0.11)
// The player's rolls are made here, from a roll sheet, and locked: a roll already made for a request
// (or, unasked, for the same thing before the DM's next reply) is never made again. The log lives in the
// chat's metadata, so deleting a roll note doesn't free a reroll. NPC rolls (dm_roll) use bonuses on record.

const ABIL = ['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA'];
const ABIL_NAMES = { strength: 'STR', dexterity: 'DEX', constitution: 'CON', intelligence: 'INT', wisdom: 'WIS', charisma: 'CHA' };
const SKILL_ABIL = { Acrobatics: 'DEX', 'Animal Handling': 'WIS', Arcana: 'INT', Athletics: 'STR', Deception: 'CHA', History: 'INT', Insight: 'WIS', Intimidation: 'CHA', Investigation: 'INT', Medicine: 'WIS', Nature: 'INT', Perception: 'WIS', Performance: 'CHA', Persuasion: 'CHA', Religion: 'INT', 'Sleight of Hand': 'DEX', Stealth: 'DEX', Survival: 'WIS' };
const EA_ABIL = ['DEX', 'INT', 'WIS', 'CHA'];
const ROLL_LOG_KEEP = 500;
const sgn = (n) => (Number(n) < 0 ? `−${Math.abs(n)}` : `+${Number(n) || 0}`);
let publicRolls = [];   // lines for the next tool-round note, so the player sees the NPC dice
let askSeq = 0;
/** Chances (in %) that a check brings a complication or a windfall, apart from its result. */
const SWING = { wrong: 15, luck: 10 };
function swingText(r) {
    if (!r.swing?.kind) return '';
    return r.swing.kind === 'wrong'
        ? `SWING (hidden d100 ${r.swing.roll}): SOMETHING GOES WRONG around this ${r.label} check, whatever its result. Pick what fits the place and the people (someone wakes or walks in, a thing breaks or is missing, a witness, a cost, a delay, the take is less than it looked). It can sit on a success. Never say it was rolled.`
        : `SWING (hidden d100 ${r.swing.roll}): SOMETHING GOES ${String(S.pc?.name || "the PC").toUpperCase()}'S WAY around this ${r.label} check, whatever its result. Pick what fits (a guard distracted, an extra find, an open window, a useful overheard word, a lucky break). It can soften a failure. Never say it was rolled.`;
}
const userTurns = () => (ctx().chat || []).filter((m) => m?.is_user).length;
// Scar save DC by how hard the scene hits: base + current Strain.
const SCAR_SEV = { mild: 6, moderate: 10, severe: 14, extreme: 16 };
const SCAR_FAIL_NOTE = (name) => `SCAR SAVE FAILED: ${name}. Its response takes the wheel now: open this reply by narrating the PC doing it, as an action (the one time you write her actions), marked [${name}: failed save]. Keep it to one or two sentences: what she does, not what it does to anyone else. If she touches, strikes or shoves a person, that is a roll (dm_check attack or dm_roll); never narrate an injury or a hit as done. Don't soften it or leave it as a mood.`;

function normRollSheet(r) {
    const o = { abil: {}, saves: {}, skills: {}, tools: {}, init: 0, passive: {}, attacks: [], sneak: '', critMin: 20, elvenAccuracy: false, luckyRes: 'Lucky', autoAdv: [], autoDis: [], againstMe: [], ...(r || {}) };
    for (const k of ['abil', 'saves', 'skills', 'tools', 'passive']) o[k] = Object.fromEntries(Object.entries(o[k] || {}).filter(([a]) => String(a).trim()).map(([a, b]) => [String(a).trim(), Number(b) || 0]));
    o.attacks = (Array.isArray(o.attacks) ? o.attacks : []).filter((a) => a && String(a.name || '').trim()).map((a) => ({ name: String(a.name).trim(), bonus: Number(a.bonus) || 0, ability: String(a.ability || 'DEX').toUpperCase().slice(0, 3), dmg: String(a.dmg || '').trim(), type: String(a.type || ''), sneak: !!a.sneak, note: String(a.note || ''), item: String(a.item || '').trim(), mastery: String(a.mastery || '').trim().toLowerCase(), onHit: String(a.onHit || '').trim().toLowerCase(), ranged: !!a.ranged }));
    o.ac = Number(o.ac) || 0;
    o.speed = Number(o.speed) || 0;
    o.maxAttacks = Number(o.maxAttacks) || 0;
    o.bonusAttack = !!o.bonusAttack;
    o.resist = (Array.isArray(o.resist) ? o.resist : String(o.resist || '').split(/[,;]/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    o.reactions = (Array.isArray(o.reactions) ? o.reactions : []).filter((x) => x && String(x.name || '').trim()).map((x) => ({ name: String(x.name).trim(), kind: ['halve', 'ac', 'reduce', 'counter'].includes(x.kind) ? x.kind : 'halve', value: Number(x.value) || 0, dice: String(x.dice || ''), res: String(x.res || ''), item: String(x.item || ''), maneuver: String(x.maneuver || ''), melee: !!x.melee, auto: x.auto === undefined ? 3 : Number(x.auto), bonus: Number(x.bonus) || 0, store: String(x.store || '') }));
    for (const k of ['autoAdv', 'autoDis', 'againstMe']) o[k] = (Array.isArray(o[k]) ? o[k] : []).filter((x) => x && String(x.on || '').trim()).map((x) => ({ on: String(x.on).trim(), why: String(x.why || ''), item: String(x.item || '').trim() }));
    o.init = Number(o.init) || 0;
    o.critMin = Number(o.critMin) || 20;
    o.elvenAccuracy = !!o.elvenAccuracy;
    o.sneak = String(o.sneak || '').trim();
    o.luckyRes = String(o.luckyRes || 'Lucky');
    return o;
}

function abilKey(name) {
    const n = norm(name).replace(/\s*(save|saving throw|check)$/, '').trim();
    if (ABIL.includes(n.toUpperCase())) return n.toUpperCase();
    return ABIL_NAMES[n] || null;
}

/** What a roll is: { kind, key, label, mod, ability, attack?, untrained? } */
/** A sheet row tied to an item (a cloak, a blade) counts only while that item is worn or carried. Returns [ok, where]. */
function itemWith(name) {
    if (!name) return [true, ''];
    const n = norm(name);
    const it = S.items.find((i) => norm(i.name) === n) || S.items.find((i) => norm(i.name).includes(n) || n.includes(norm(i.name)));
    if (!it) return [false, 'not in her possessions'];
    const w = norm(it.where || '');
    if (w === 'worn' || w === 'carried') return [true, it.where];
    const box = S.items.find((i) => norm(i.name) === w);
    if (box && ['worn', 'carried'].includes(norm(box.where || ''))) return [true, it.where];
    return [false, it.where || 'not with her'];
}
const rowOn = (x) => itemWith(x.item)[0];

function rollTarget(kind, name) {
    const rs = S.rs;
    const n = norm(name);
    const find = (obj) => Object.keys(obj).find((k) => norm(k) === n) || Object.keys(obj).find((k) => n && (norm(k).startsWith(n) || n.startsWith(norm(k))));
    if (kind === 'initiative') return { kind, key: 'init', label: 'Initiative', mod: rs.init, ability: 'DEX' };
    if (kind === 'save') {
        if (/^death/.test(n)) return { kind, key: 'save:death', label: 'Death save', mod: 0, ability: '' };
        const a = abilKey(name);
        if (!a) throw new Error(`"${name}" is not an ability. Saves are STR, DEX, CON, INT, WIS or CHA.`);
        return { kind, key: `save:${a}`, label: `${a} save`, mod: rs.saves[a] ?? rs.abil[a] ?? 0, ability: a };
    }
    if (kind === 'attack') {
        const at = rs.attacks.find((x) => norm(x.name) === n) || rs.attacks.find((x) => n && (norm(x.name).includes(n) || n.includes(norm(x.name))));
        if (!at) throw new Error(`No attack "${name}" on the roll sheet. Attacks: ${rs.attacks.map((x) => x.name).join(', ') || 'none'}.`);
        const [okIt, whereIt] = itemWith(at.item);
        if (!okIt) throw new Error(norm(at.item) === norm(at.name) ? `${at.name} isn't with her (${whereIt}).` : `${at.name} needs ${at.item}, and it isn't with her (${whereIt}).`);
        return { kind, key: `attack:${at.name}`, label: at.name, mod: at.bonus, ability: at.ability, attack: at };
    }
    const sk = find(rs.skills);
    if (sk) return { kind: 'check', key: sk, label: sk, mod: rs.skills[sk], ability: SKILL_ABIL[sk] || '' };
    const a = abilKey(name);
    if (a) return { kind: 'check', key: `check:${a}`, label: `${a} check`, mod: rs.abil[a] ?? 0, ability: a };
    const tl = find(rs.tools);
    if (tl) return { kind: 'check', key: `tool:${tl}`, label: tl, mod: rs.tools[tl], ability: '' };
    const std = Object.keys(SKILL_ABIL).find((x) => norm(x) === n);
    if (std) { const ab = SKILL_ABIL[std]; return { kind: 'check', key: std, label: std, mod: rs.abil[ab] ?? 0, ability: ab, untrained: true }; }
    throw new Error(`"${name}" is not a skill, tool or ability on the roll sheet.`);
}

function parseDice(f) {
    const s = String(f || '').replace(/\s+/g, '').toLowerCase().replace(/−/g, '-');
    const terms = []; let flat = 0; let used = 0;
    if (!s) return { terms, flat };
    const re = /([+-]?)(\d*)d(\d+)|([+-]?)(\d+)/g;
    let m;
    while ((m = re.exec(s))) {
        if (m.index !== used) break;
        used += m[0].length;
        if (m[3]) terms.push({ n: Math.min(100, Number(m[2] || 1)), s: Number(m[3]), sign: m[1] === '-' ? -1 : 1 });
        else flat += (m[4] === '-' ? -1 : 1) * Number(m[5]);
    }
    if (used !== s.length) throw new Error(`Can't read the dice "${f}". Write them like 1d4, 2d6+3 or 1d8+1d4.`);
    return { terms, flat };
}
function rollDice(f) {
    const p = parseDice(f);
    const dice = []; let total = p.flat;
    for (const t of p.terms) {
        const r = Array.from({ length: t.n }, () => d(t.s));
        total += t.sign * r.reduce((a, b) => a + b, 0);
        dice.push({ f: `${t.n}d${t.s}`, sign: t.sign, r });
    }
    const text = [...dice.map((x, i) => `${x.sign < 0 ? '−' : i ? '+' : ''}${x.f}[${x.r.join(',')}]`), ...(p.flat ? [sgn(p.flat)] : [])].join(' ');
    return { total, dice, flat: p.flat, text };
}

/** Extra dice the player adds, with what they are: "Guidance 1d4" → label Guidance. Unnamed dice are flagged for the DM. */
function rollNamed(f) {
    const m = String(f).trim().match(/^(.*?)([+-]?\s*\d*d\d+.*)$/i);
    if (!m) throw new Error(`Can't read "${f}". Write what it is and the dice, like "Guidance 1d4".`);
    const label = m[1].replace(/[:(\[]+$/, '').trim();
    const r = rollDice(m[2].replace(/[)\]]+$/, ''));
    return { ...r, label: label || (/^\s*\+?1d4\s*$/i.test(m[2]) ? '(unnamed d4, probably Guidance: ask)' : '(unnamed extra die: ask what it is)') };
}

/** Advantage and disadvantage from the sheet, the PC's state, the request and Lucky. Any of each cancel out. */
function advFor(t, req, lucky) {
    const A = []; const D = [];
    const hit = (on) => { const o = norm(on); return o === norm(t.key) || o === norm(t.label) || o === t.kind || (t.kind === 'attack' && o === 'attacks'); };
    for (const x of S.rs.autoAdv) if (hit(x.on) && rowOn(x)) A.push(x.why || x.on);
    for (const x of S.rs.autoDis) if (hit(x.on) && rowOn(x)) D.push(x.why || x.on);
    const conds = S.pc.conditions.map(norm);
    const has = (c) => conds.some((x) => x.startsWith(c));
    if (has('poisoned') && (t.kind === 'attack' || t.kind === 'check')) D.push('Poisoned');
    if (has('blinded') && t.kind === 'attack') D.push('Blinded');
    if (has('restrained') && (t.kind === 'attack' || (t.kind === 'save' && t.ability === 'DEX'))) D.push('Restrained');
    if (has('frightened') && (t.kind === 'attack' || t.kind === 'check')) D.push('Frightened (if the source is in sight)');
    if (t.kind === 'save' && t.ability === 'WIS' && S.mind.scars.length && S.mind.strain >= 3) D.push(`frayed (Strain ${S.mind.strain})`);
    const by = req.id ? 'the DM' : 'the player';
    const known = (list) => !!req.adv_why && list.some((x) => { const a = norm(x).slice(0, 8); const b = norm(req.adv_why).slice(0, 8); return a && b && (norm(req.adv_why).includes(a) || norm(x).includes(b)); });
    if (req.adv === 'advantage' && !known(A)) A.push(req.adv_why ? `${req.adv_why} (${by})` : `called by ${by}`);
    if (req.adv === 'disadvantage' && !known(D)) D.push(req.adv_why ? `${req.adv_why} (${by})` : `called by ${by}`);
    if (lucky) A.push('Lucky');
    return { net: A.length && D.length ? 'none' : A.length ? 'adv' : D.length ? 'dis' : 'none', A, D };
}

function rollDamage(at, req, opts, net) {
    if (!at?.dmg) return null;
    const base = rollDice(at.dmg);
    const ex = opts.dmgExtra ? rollNamed(opts.dmgExtra) : null;
    // Sneak Attack: advantage, or an ally next to the target (the DM's sneak:true, or the player's box when unasked); never with disadvantage.
    const qualifies = at.sneak && S.rs.sneak && net !== 'dis' && (net === 'adv' || req.sneak === true || (!req.id && opts.sneak));
    let sn = null;
    const cs = Math.max(0, Number(opts.cs) || 0);
    if (qualifies) {
        const p = parseDice(S.rs.sneak);
        const t0 = p.terms[0];
        const n = Math.max(0, (t0?.n || 0) - cs);
        if (t0 && n) sn = rollDice(`${n}d${t0.s}`);
    }
    const core = base.total + (ex ? ex.total : 0);
    return {
        text: `${base.text}${ex ? ` + ${ex.label} ${ex.text}` : ''}${sn ? ` + Sneak ${sn.text}` : ''}${qualifies && cs ? ` (${cs} Sneak die spent on Cunning Strike)` : ''}`,
        normal: core + (sn ? sn.total : 0), crit: core * 2 + (sn ? sn.total : 0), type: at.type, sneak: !!sn, sneakNote: at.sneak && S.rs.sneak && !qualifies ? (net === 'dis' ? 'no Sneak Attack (disadvantage)' : 'no Sneak Attack (no advantage or adjacent ally)') : '',
    };
}

function rollLog() {
    const md = ctx().chatMetadata;
    if (!md) return {};
    md.dme_rolllog = md.dme_rolllog && typeof md.dme_rolllog === 'object' ? md.dme_rolllog : {};
    return md.dme_rolllog;
}
function pruneRollLog() {
    const log = rollLog(); const keys = Object.keys(log);
    if (keys.length > ROLL_LOG_KEEP) for (const k of keys.slice(0, keys.length - ROLL_LOG_KEEP)) delete log[k];
}

/** The DM's latest reply: unasked rolls of the same thing before the next reply share one result. */
function anchorKey() {
    const chat = ctx().chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system && String(m.mes || '').trim()) return `${i}|${m.send_date}`;
    }
    return 'start';
}

const dcOutcome = (total, dc) => (total >= dc ? `success${total - dc >= 10 ? ' (by 10+: exceptional)' : ''}` : `failure${dc - total >= 10 ? ' (by 10+: costly)' : ''}`);

/** Make one roll (or a set of attacks). Returns the record; a locked earlier record comes back with locked: true. */
function performRoll(req, opts = {}) {
    needState();
    if (!S.rs) throw new Error('No roll sheet yet: open 🎲 → ✏️ Roll sheet.');
    const t = rollTarget(req.kind, req.name);
    let key = req.id ? `ask:${req.id}` : `free:${anchorKey()}:${t.key}`;
    const log = rollLog();
    // In a fight her blades swing more than once a turn: unasked attacks at a target each get their own number (at most 5 a turn).
    if (!req.id && t.kind === 'attack' && S.combat && (opts.targets || []).some(Boolean)) {
        const n = Object.keys(log).filter((k) => k.startsWith(`${key}#`)).length;
        if (n >= 5) throw new Error('Five unasked attacks already this turn. Send your turn to the DM.');
        key = `${key}#${n + 1}`;
    }
    if (log[key]) return { ...log[key], locked: true };
    const lk = opts.lucky ? findRes(S.rs.luckyRes || 'Lucky') : null;
    if (opts.lucky && (!lk || S.res[lk].cur <= 0)) throw new Error('No Luck Points left.');
    const av = advFor(t, req, !!opts.lucky);
    const exh0 = 2 * (S.pc.exhaustion || 0);
    if (t.kind === 'attack' && S.combat && ((opts.targets || []).some(Boolean) || req.target || (req.targets || []).length)) {
        const { results, notes } = resolveAttacks(t, req, opts, { A: av.A, D: av.D, exh: exh0 });
        if (lk) S.res[lk].cur -= 1;
        const rec = { key, id: req.id || '', kind: 'attack', label: t.label, mod: t.mod, exh: exh0, adv: 'per', A: [], D: [], ea: false, lucky: !!lk, untrained: false, dc: null, hiddenDc: false, vs: '', reason: req.reason || '', asked: !!req.id, at: new Date().toISOString(), day: S.scene.day, results, targeted: true, notes };
        log[key] = rec; pruneRollLog(); acceptRoll(rec);
        return rec;
    }
    const ea = av.net === 'adv' && t.kind === 'attack' && S.rs.elvenAccuracy && EA_ABIL.includes(t.ability);
    const count = t.kind === 'attack' ? Math.max(1, Math.min(4, Number(req.count) || 1)) : 1;
    const exh = 2 * (S.pc.exhaustion || 0);
    const results = [];
    for (let i = 0; i < count; i++) {
        const dice = Array.from({ length: av.net === 'none' ? 1 : ea ? 3 : 2 }, () => d(20));
        const kept = av.net === 'adv' ? Math.max(...dice) : av.net === 'dis' ? Math.min(...dice) : dice[0];
        const ex = opts.extra ? rollNamed(opts.extra) : null;
        const r = { dice, kept, total: kept + t.mod - exh + (ex ? ex.total : 0), extra: ex ? `${ex.label} ${ex.text} = ${sgn(ex.total)}` : '' };
        if (t.kind === 'attack') { r.crit = kept >= (S.rs.critMin || 20); r.fumble = kept === 1; r.dmg = rollDamage(t.attack, req, opts, av.net); }
        results.push(r);
    }
    if (lk) S.res[lk].cur -= 1;
    const rec = {
        key, id: req.id || '', kind: t.kind, label: t.label, mod: t.mod, exh, adv: av.net, A: av.A, D: av.D, ea, lucky: !!lk, untrained: !!t.untrained,
        dc: Number.isFinite(Number(req.dc)) && req.dc !== null && req.dc !== '' ? Number(req.dc) : null, hiddenDc: !!req.hidden_dc, vs: req.vs || '', reason: req.reason || '',
        asked: !!req.id, at: new Date().toISOString(), day: S.scene.day, results,
    };
    // The swing: a hidden d100 on every check. Something goes wrong, or goes her way, whatever the check's result. Locked with the roll.
    if (t.kind === 'check') {
        const sw = d(100);
        rec.swing = { roll: sw, kind: sw <= SWING.wrong ? 'wrong' : sw > 100 - SWING.luck ? 'luck' : '' };
    }
    log[key] = rec;
    pruneRollLog();
    acceptRoll(rec);
    return rec;
}

/** Put a roll into the live state: the request is answered and the DM sees it next turn. */
function acceptRoll(rec) {
    S.pending = S.pending.filter((p) => !rec.id || p.id !== rec.id);
    S.rolls = S.rolls.filter((r) => r.key !== rec.key);
    S.rolls.push({ ...rec, fresh: true });
    if (rec.kind === 'initiative' && S.combat && !S.combat.order.some((o) => norm(o.name) === norm(S.pc.name))) {
        S.combat.order.push({ name: S.pc.name, init: rec.results[0].total });
        S.combat.order.sort((x, y) => (y.init || 0) - (x.init || 0));
    }
    if (S.rolls.length > 16) S.rolls.splice(0, S.rolls.length - 16);
    ledger(`Roll: ${rollText(rec)}`);
}

function rollText(r, forPlayer = false) {
    if (r.kind === 'note') return `${r.label}: ${r.text}`;
    if (r.targeted) {
        const parts = r.results.map((a, i) => {
            const adv = a.adv === 'adv' ? ` (advantage${a.ea ? ' + Elven Accuracy' : ''}: ${a.A.join(', ')})` : a.adv === 'dis' ? ` (disadvantage: ${a.D.join(', ')})` : a.A?.length && a.D?.length ? ' (advantage and disadvantage cancel)' : '';
            let s = `#${i + 1} → ${a.target}${adv}: ${a.dice.length > 1 ? `[${a.dice.join(', ')}] → ${a.kept}` : a.kept} ${sgn(r.mod)}${r.exh ? ` −${r.exh} exhaustion` : ''}${a.extra ? ` ${a.extra}` : ''} = ${a.total}${forPlayer ? '' : ` vs AC ${a.ac}`} — `;
            if (a.shield) s += `${forPlayer ? 'it throws up a shimmering ward: MISS' : `${a.shield}: MISS`}`;
            else if (!a.hit) s += a.fumble ? 'natural 1: MISS' : 'MISS';
            else s += `${a.crit ? 'CRIT' : 'HIT'}, ${a.applied} ${a.dmg?.type || ''} (${a.dmg?.text || ''}${a.crit ? '; dice and modifiers doubled, Sneak dice once' : ''})${a.dmg?.sneakNote && !a.crit ? `; ${a.dmg.sneakNote}` : ''} → ${forPlayer ? a.after : a.harm}`;
            return s;
        });
        return `${r.label}${r.lucky ? ' [Luck Point spent]' : ''}: ${parts.join(' · ')}${!forPlayer && r.notes?.length ? `\n  ${r.notes.join('\n  ')}` : ''}${r.asked ? '' : ' [the player rolled it unasked]'}`;
    }
    const advTag = r.adv === 'adv' ? ` (advantage${r.ea ? ' + Elven Accuracy' : ''}: ${r.A.join(', ')})` : r.adv === 'dis' ? ` (disadvantage: ${r.D.join(', ')})` : r.A.length && r.D.length ? ` (advantage and disadvantage cancel: ${[...r.A, ...r.D].join(', ')})` : '';
    const parts = r.results.map((a, i) => {
        let s = `${r.results.length > 1 ? `#${i + 1}: ` : ''}${a.dice.length > 1 ? `[${a.dice.join(', ')}] → ${a.kept}` : a.kept} ${sgn(r.mod)}${r.exh ? ` −${r.exh} exhaustion` : ''}${a.extra ? ` ${a.extra}` : ''} = ${a.total}`;
        if (r.kind === 'attack') {
            if (a.crit) s += ' — NATURAL 20: CRIT';
            else if (a.fumble) s += ' — natural 1: misses';
            if (a.dmg) {
                s += a.crit
                    ? ` | crit damage ${a.dmg.crit} ${a.dmg.type} (${a.dmg.text}; dice and modifiers doubled, Sneak Attack dice once)`
                    : ` | damage if it hits ${a.dmg.normal} ${a.dmg.type} (${a.dmg.text}); if the hit is a crit by rule (e.g. Unconscious target): ${a.dmg.crit}`;
                if (a.dmg.sneakNote) s += `; ${a.dmg.sneakNote}`;
            }
        } else if (r.dc !== null && !(forPlayer && r.hiddenDc)) s += ` vs DC ${r.dc} — ${dcOutcome(a.total, r.dc)}`;
        return s;
    });
    return `${r.label}${advTag}${r.lucky ? ' [Luck Point spent]' : ''}${r.untrained ? ' [untrained]' : ''}: ${parts.join(' · ')}${r.vs && !forPlayer ? ` | vs ${r.vs}` : ''}${r.asked ? '' : ' [the player rolled it unasked]'}`;
}

const pendingText = (p) => `${p.kind === 'initiative' ? 'Initiative' : p.kind === 'save' ? (abilKey(p.name) ? `${abilKey(p.name)} save` : p.name) : p.name}${p.kind === 'attack' ? ` attack${(p.count || 1) > 1 ? ` ×${p.count}` : ''}${p.targets?.length ? ` on ${p.targets.join(', ')}` : p.target ? ` on ${p.target}` : ''}` : ''}${p.adv && p.adv !== 'none' ? ` (${p.adv}${p.adv_why ? ': ' + p.adv_why : ''})` : ''}${p.dc && !p.hidden_dc ? ` DC ${p.dc}` : ''}${p.vs ? ` vs ${p.vs}` : ''}`;

// The DM's dice: one pool per player message, made by the engine and kept, so a swipe gets the same dice
// and every NPC roll can be checked afterwards.
const POOL_SPEC = [[20, 12], [12, 4], [10, 6], [8, 8], [6, 24], [4, 8], [100, 3]];
function turnKey() {
    const chat = ctx().chat || [];
    let i = chat.length - 1;
    while (i >= 0 && !chat[i]?.is_user) i--;
    return i >= 0 ? `${i}|${chat[i].send_date}` : 'start';
}
function dicePool() {
    const c = ctx(); const md = c.chatMetadata;
    if (!md) return null;
    md.dme_pools = md.dme_pools && typeof md.dme_pools === 'object' ? md.dme_pools : {};
    const k = turnKey();
    if (!md.dme_pools[k]) {
        md.dme_pools[k] = { at: new Date().toISOString(), dice: Object.fromEntries(POOL_SPEC.map(([s, n]) => [`d${s}`, Array.from({ length: n }, () => d(s))])) };
        const keys = Object.keys(md.dme_pools);
        if (keys.length > 60) for (const x of keys.slice(0, keys.length - 60)) delete md.dme_pools[x];
        if (typeof c.saveMetadataDebounced === 'function') c.saveMetadataDebounced();
    }
    return md.dme_pools[k];
}

// ---------------------------------------------------------------- NPC builds and encounters (0.11)

// [CR, AC, HP, Atk, Attacks, DC, Init (= DEX save), CON save, Passive Perception]
const CR_TABLE = [
    ['0', 10, 4, 2, '1x 1d4', 10, 0, 0, 10], ['1/8', 12, 9, 3, '1x 1d4+1', 10, 1, 0, 10], ['1/4', 12, 13, 3, '1x 1d6+1', 11, 1, 0, 10], ['1/2', 13, 22, 4, '1x 1d8+2', 12, 2, 1, 11],
    ['1', 13, 30, 4, '2x 1d6+2', 12, 2, 1, 12], ['2', 13, 45, 4, '2x 1d8+3', 13, 2, 1, 12], ['3', 13, 60, 5, '2x 2d6+3', 13, 2, 2, 13], ['4', 14, 80, 5, '3x 1d8+3', 14, 3, 2, 13],
    ['5', 15, 105, 6, '3x 2d6+4', 15, 3, 2, 14], ['6', 15, 120, 6, '3x 2d6+5', 15, 3, 3, 14], ['7', 15, 135, 6, '3x 2d8+4', 15, 3, 3, 15], ['8', 16, 150, 7, '3x 2d8+5', 16, 4, 3, 15],
    ['9', 16, 165, 7, '3x 2d10+5', 16, 4, 4, 16], ['10', 17, 180, 7, '3x 2d10+6', 16, 4, 4, 16], ['11', 17, 195, 8, '4x 2d8+5', 17, 4, 4, 16], ['12', 17, 210, 8, '4x 2d8+6', 17, 5, 5, 17],
    ['13', 18, 225, 8, '4x 2d10+5', 18, 5, 5, 17], ['14', 18, 240, 8, '4x 2d10+6', 18, 5, 5, 18], ['15', 18, 255, 8, '4x 3d8+6', 18, 5, 6, 18], ['16', 18, 270, 9, '4x 3d8+7', 18, 6, 6, 19],
    ['17', 19, 290, 10, '4x 3d10+7', 19, 6, 6, 19], ['18', 19, 310, 10, '4x 3d10+8', 19, 6, 7, 20], ['19', 19, 330, 10, '4x 4d8+8', 19, 6, 7, 20], ['20', 19, 350, 10, '4x 4d8+9', 19, 7, 7, 21],
    ['21', 19, 375, 11, '4x 4d10+8', 20, 7, 8, 21], ['22', 19, 400, 11, '4x 4d10+9', 20, 7, 8, 22], ['23', 20, 430, 12, '4x 4d12+9', 21, 8, 9, 22], ['24', 20, 460, 12, '4x 4d12+10', 21, 8, 9, 23],
];
const crNum = (cr) => { const s = String(cr).trim(); if (s.includes('/')) { const [a, b] = s.split('/').map(Number); return a / b; } return Number(s); };
const crPB = (n) => (n < 5 ? 2 : n < 9 ? 3 : n < 13 ? 4 : n < 17 ? 5 : n < 21 ? 6 : 7);
/** A trained NPC skill bonus by CR: PB plus a good ability. Expertise adds PB again. */
const crTrained = (n) => crPB(n) + (n < 1 ? 1 : n < 5 ? 2 : n < 11 ? 3 : n < 17 ? 4 : 5);
function crRow(cr) {
    const n = crNum(cr);
    if (!Number.isFinite(n)) return null;
    const row = CR_TABLE.find((r) => crNum(r[0]) === n) || [...CR_TABLE].reverse().find((r) => crNum(r[0]) <= n) || CR_TABLE[0];
    return { cr: row[0], ac: row[1], hp: row[2], atk: row[3], attacks: row[4], dc: row[5], init: row[6], con: row[7], pp: row[8], trained: crTrained(n), expert: crTrained(n) + crPB(n) };
}
function buildFromCr(cr) {
    const r = crRow(cr);
    if (!r) return null;
    return { cr: r.cr, ac: r.ac, hp: r.hp, init: r.init, atk: r.atk, attacks: r.attacks, dc: r.dc, saves: { DEX: r.init, CON: r.con }, skills: { Perception: r.pp - 10 } };
}
function buildLine(b) {
    if (!b) return '';
    const sk = Object.entries(b.skills || {}).map(([k, v]) => `${k} ${sgn(v)}`).join(', ');
    const sv = Object.entries(b.saves || {}).map(([k, v]) => `${k} ${sgn(v)}`).join(', ');
    return [b.cr !== undefined && b.cr !== '' ? `CR ${b.cr}` : '', b.ac ? `AC ${b.ac}` : '', b.hp ? `HP ${b.hp}` : '', b.init !== undefined ? `init ${sgn(b.init)}` : '',
        b.atk !== undefined ? `atk ${sgn(b.atk)}${b.attacks ? ' ' + b.attacks : ''}` : '', b.dc ? `DC ${b.dc}` : '', sv ? `saves ${sv}` : '', sk ? `skills ${sk} (passive Perception ${10 + Number(b.skills?.Perception ?? 0)})` : '', b.note || ''].filter(Boolean).join(' | ');
}

const THREAT_BANDS = [[15, 1, 'Trivial'], [30, 3, 'Easy'], [45, 5, 'Moderate'], [60, 7, 'Moderate'], [72, 9, 'Hard'], [82, 12, 'Hard'], [90, 15, 'Deadly'], [96, 19, 'Deadly'], [Infinity, 23, 'Suicide']];
const COMP_NAMES = ['Solo', 'Pair', 'Champion+2', 'Leader+4', 'Warband', 'Swarm'];
const COMPS = {
    1: ['1', '2x1/2', '1/2+2x1/4', '1/2+4x1/8', '1/4+2x1/8+4x1/8', '1/4+8x1/8'], 3: ['3', '2x2', '2+2x1/2', '1+4x1/2', '1+2x1/2+4x1/4', '1+8x1/4'],
    5: ['5', '2x3', '4+2x2', '3+4x1', '2+2x1+4x1', '2+8x1'], 7: ['7', '2x4', '5+2x3', '4+4x2', '3+2x2+4x1', '3+8x1'], 9: ['9', '2x6', '7+2x4', '5+4x3', '5+2x3+4x2', '4+8x2'],
    12: ['12', '2x8', '9+2x5', '7+4x4', '6+2x5+4x3', '6+8x3'], 15: ['15', '2x10', '11+2x6', '9+4x5', '8+2x6+4x4', '7+8x4'], 19: ['19', '2x14', '15+2x8', '12+4x7', '11+2x8+4x5', '10+8x6'],
    23: ['23', '2x20', '21+2x13', '18+4x11', '16+2x12+4x8', '15+8x9'],
};
const EDGES = ['Alert: a lookout or the leader can\'t be Surprised', 'Reserves: as many again as the smallest tier arrive in 1d4 rounds, from a direction that matters', 'Denied reach: the leader or caster is behind something the PC can\'t cross in one turn', 'Range and height: the archer tier holds elevation or cover, out of melee reach', 'Prepared: one counter to the PC\'s most obvious answer', 'Leverage: a hostage, a witness, or something the PC wants is in play; winning fast destroys it', 'Time: they only need to hold the PC N rounds', 'Numbers in the dark: composition one step larger, same Threat\'s CRs'];
const ENC_THRESH = { 1: 20, 2: 19, 3: 18, 4: 16, 5: 14 };

function fromRanges(ranges, roll) {
    for (const [lo, hi, label] of ranges || []) if (roll >= lo && roll <= hi) return label;
    return '';
}

/** Roll a whole encounter per the Encounter Engine. Never chosen. */
function buildEncounter(a = {}) {
    const tb = S.tables || {};
    const regions = tb.regions || {};
    const reg = String(a.region || regionFor() || Object.keys(regions)[0] || '').toUpperCase();
    const R = regions[reg] || null;
    const dg = Math.max(1, Math.min(5, Number(a.danger) || S.scene.danger || 3));
    const out = [];
    let type = a.type_known || '';
    if (!type) {
        const r = d(100);
        type = R?.type ? fromRanges(R.type, r) : '';
        out.push(`TYPE d100 ${r}${type ? ` = ${type}` : ' (read it on the region\'s column of the campaign\'s encounter tables)'}`);
        if (type === 'Front' && !activeFronts().length) { type = 'Social'; out.push('  (Front, but no Front is active: Social)'); }
        if (a.safe && type === 'Combat') { type = 'Social'; out.push('  (a safe place: Combat becomes Social: a confrontation, a threat, someone with a grievance; not a fight unless the player starts one)'); }
    } else out.push(`TYPE: ${type} (already violent, not rolled)`);
    let wr = d(20); let who = '';
    if (R?.who?.length) {
        const recent = S.recent.encounters.map(norm).join(' || ');
        for (let i = 0; i < 20 && recent.includes(norm(R.who[wr - 1])); i++) wr = (wr % R.who.length) + 1;
        who = R.who[wr - 1] || '';
    }
    out.push(`WHO d20 ${wr}${who ? ` = ${who}` : ' (read it on the region\'s list)'}${a.who_hint ? ` | an active Front or open thread that fits uses its people: ${a.who_hint}` : ''}`);
    const tr = d(100);
    const tv = tr >= 96 ? tr : tr + (dg - 3) * 10;
    const band = THREAT_BANDS.find((b) => tv <= b[0]);
    const threat = band[1];
    out.push(`THREAT d100 ${tr}${tr >= 96 ? ' (96-00: Danger ignored)' : ` ${sgn((dg - 3) * 10)} (Danger ${dg}) = ${tv}`} → Threat ${threat} ${band[2]}`);
    const cr = d(6);
    const comps = COMPS[threat];
    out.push(`COMPOSITION d6 ${cr} = ${COMP_NAMES[cr - 1]}: ${comps[cr - 1]} (use the shape that fits WHO if it's plain; options at this Threat: ${COMP_NAMES.map((n, i) => `${n} ${comps[i]}`).join(' | ')})`);
    let edges = [];
    if (threat >= 5) {
        const e1 = d(8); edges.push(`d8 ${e1}: ${EDGES[e1 - 1]}`);
        if (threat >= 12) { let e2 = d(8); while (e2 === e1) e2 = d(8); edges.push(`d8 ${e2}: ${EDGES[e2 - 1]}`); }
    }
    out.push(`EDGE: ${edges.join(' + ') || 'none (Threat 1-3)'}`);
    const dr = d(12); const doing = tb.doing?.[dr - 1] || '';
    out.push(`DOING d12 ${dr}${doing ? ` = ${doing}` : ''}`);
    let tw = d(12);
    if (tb.twist?.length) for (let i = 0; i < 12 && S.recent.twists.map(norm).includes(norm(tb.twist[tw - 1])); i++) tw = (tw % 12) + 1;
    const twist = tb.twist?.[tw - 1] || '';
    out.push(`TWIST d12 ${tw}${twist ? ` = ${twist}` : ''}`);
    const crs = [...new Set(comps.join('+').split('+').map((x) => x.split('x').pop()))].sort((x, y) => crNum(x) - crNum(y));
    out.push('STAT ROWS for this Threat (use the composition\'s): ' + crs.map((c) => { const r = crRow(c); return `CR ${c}: AC ${r.ac} HP ${r.hp} atk +${r.atk} ${r.attacks} DC ${r.dc} init +${r.init} CON +${r.con} PP ${r.pp}, trained skill +${r.trained} (expert +${r.expert})`; }).join(' || '));
    // Casters: a real chance that one of them works magic. A WHO that is plainly a caster always is.
    const whoText = `${who} ${a.who_hint || ''}`;
    const cChance = CASTER_WORDS.test(whoText) ? 100 : 30 + (threat >= 9 ? 15 : 0);
    const cRoll = d(100);
    let casterType = '';
    if (cRoll <= cChance) {
        const ct = d(6); casterType = ct <= 2 ? 'arcane' : ct <= 4 ? 'divine' : ct === 5 ? 'primal' : 'occult';
        if (/\b(priest|cleric|cult|acolyte|oracle)/i.test(whoText)) casterType = 'divine';
        else if (/\b(shaman|druid|hag)/i.test(whoText)) casterType = 'primal';
        else if (/\b(warlock|witch)/i.test(whoText)) casterType = 'occult';
        else if (/\b(mage|wizard|brotherhood|apprentice|diviner|necromancer|sorcer)/i.test(whoText)) casterType = 'arcane';
        const topCr = crs[crs.length - 1];
        out.push(`CASTER d100 ${cRoll} vs ${cChance}: YES, one of them is a ${CASTER_TYPES[casterType].label}. Give that role to the leader or the strongest (dm_combat start foes[].caster "${casterType}"); the engine gives the spells by its CR (at CR ${topCr}: ${kitText(casterKit(casterType, topCr))}). Show it in how they look and act before the fight if she can see them.`);
    } else out.push(`CASTER d100 ${cRoll} vs ${cChance}: no spellcaster among them.`);
    S.meta.encCaster = casterType;
    const summary = `${who || `WHO ${wr}`} | ${type || 'type ?'} | Threat ${threat} ${band[2]} | ${COMP_NAMES[cr - 1]} ${comps[cr - 1]}${casterType ? ` | caster: ${casterType}` : ''} | Edge: ${edges.map((e) => e.replace(/^d8 \d+: /, '').split(':')[0]).join(', ') || 'none'} | ${doing || `doing ${dr}`} | twist: ${twist || tw}`;
    S.scene.encounter = summary;
    S.recent.encounters.unshift(who || summary); S.recent.encounters.splice(3);
    if (twist) { S.recent.twists.unshift(twist); S.recent.twists.splice(3); }
    S.meta.encounterBuilt = { day: S.scene.day, summary };
    ledger(`Encounter built: ${summary}`);
    return { lines: out, summary, type, threat };
}

/** The encounter check for n watches spent out: d20 + Tension vs the Danger threshold, once per watch. Stops at the first hit and builds it. */
function watchChecks(n, dg, a = {}, firstWatch = 1) {
    const sc = S.scene;
    const thr = ENC_THRESH[dg];
    const lines = [];
    for (let i = 0; i < n; i++) {
        const w = firstWatch + i;
        const r = d(20); const tot = r + (sc.tension || 0);
        const met = r === 20 || (r !== 1 && tot >= thr);
        lines.push(`Watch ${w}: d20 ${r} + Tension ${sc.tension || 0} = ${tot} vs ${thr} (Danger ${dg})${r === 20 ? ' — natural 20' : r === 1 ? ' — natural 1' : ''} — ${met ? 'MET' : 'miss'}`);
        if (met) {
            sc.tension = 0;
            return { lines, hit: { watch: w, build: buildEncounter({ ...a, danger: dg }) } };
        }
        sc.tension = Math.min(6, (sc.tension || 0) + 1);
    }
    return { lines, hit: null };
}

function npcBuildOf(name) {
    const f = S.combat?.foes?.find((x) => norm(x.name) === norm(name)) || S.combat?.foes?.find((x) => norm(x.name).includes(norm(name)));
    if (f?.build) return { label: f.name, b: f.build };
    const key = findPerson(name);
    if (key && S.people[key].build) return { label: key, b: S.people[key].build };
    return { label: key || f?.name || name, b: null };
}

function npcRoll(a) {
    const { label, b } = npcBuildOf(a.who);
    const kind = a.kind || 'check';
    if (!b) throw new Error(`${label} has no build on record. Record it first with dm_person build (at least cr and the bonus you need), or start the fight with dm_combat so foes get their rows; then roll.`);
    let bonus; let what = a.what || '';
    if (kind === 'initiative') { bonus = b.init; what = 'Initiative'; }
    else if (kind === 'save') { const ab = abilKey(what); bonus = ab ? b.saves?.[ab] : undefined; what = `${ab || what} save`; if (bonus === undefined) throw new Error(`${label} has no ${what} on record. Add it with dm_person build.saves (CR row: DEX = init, CON = the CON column; others +0, or +PB if proficient), then roll.`); }
    else if (kind === 'attack') { bonus = b.atk; what = what || 'attack'; if (bonus === undefined) throw new Error(`${label} has no attack bonus on record.`); }
    else {
        const sk = Object.keys(b.skills || {}).find((k) => norm(k) === norm(what));
        bonus = sk ? b.skills[sk] : undefined;
        if (bonus === undefined) { const row = b.cr !== undefined ? crRow(b.cr) : null; throw new Error(`${label} has no ${what} on record. Decide it once and record it with dm_person build.skills${row ? ` (CR ${b.cr}: trained +${row.trained}, expert +${row.expert}, untrained +0 to +2 by the ability that fits)` : ''}, then roll.`); }
        what = sk;
    }
    if (kind === 'passive') return { text: `${label} passive ${what} ${10 + bonus}${a.vs !== undefined ? ` vs ${a.vs} — ${10 + bonus >= a.vs ? 'meets it' : 'falls short'}` : ''}` };
    const A = []; const D = [];
    if (a.adv === 'advantage') A.push('situation');
    if (a.adv === 'disadvantage') D.push('situation');
    if (a.against_pc && S.rs) for (const x of S.rs.againstMe) if (rowOn(x) && norm(x.on) === norm(what) || (kind === 'attack' && norm(x.on) === 'attacks')) D.push(x.why || x.on);
    const net = A.length && D.length ? 'none' : A.length ? 'adv' : D.length ? 'dis' : 'none';
    const dice = net === 'none' ? [d(20)] : [d(20), d(20)];
    const kept = net === 'adv' ? Math.max(...dice) : net === 'dis' ? Math.min(...dice) : dice[0];
    const total = kept + bonus;
    let text = `${label} ${what}${net !== 'none' ? ` (${net === 'adv' ? 'advantage' : 'disadvantage'}: ${(net === 'adv' ? A : D).join(', ')})` : ''}: ${dice.length > 1 ? `[${dice.join(', ')}] → ${kept}` : kept} ${sgn(bonus)} = ${total}`;
    if (kind === 'attack') {
        const crit = kept === 20; const miss = kept === 1;
        const hit = !miss && (crit || (a.vs !== undefined && total >= a.vs));
        if (a.vs !== undefined) text += ` vs AC ${a.vs} — ${crit ? 'CRIT' : hit ? 'hits' : 'misses'}`;
        else if (crit) text += ' — NATURAL 20: CRIT';
        const f = a.damage || (b.attacks ? String(b.attacks).replace(/^\d+x\s*/, '') : '');
        if (f && (hit || a.vs === undefined)) {
            const dm = rollDice(f);
            const sn = a.sneak_dice ? rollDice(a.sneak_dice) : null;
            const dmg = (crit ? dm.total * 2 : dm.total) + (sn ? sn.total : 0);
            text += ` | damage ${dmg} (${dm.text}${crit ? ', doubled' : ''}${sn ? ` + Sneak ${sn.text}` : ''})`;
        }
    } else if (a.vs !== undefined) text += ` vs ${a.vs} — ${total >= a.vs ? 'meets it' : 'falls short'}`;
    return { text };
}


/** Merge a build into what is on record. New numbers fill blanks; a changed number is a conflict unless corrected. */
function mergeBuild(cur, inc, correct) {
    const base = cur ? clone(cur) : (inc.cr !== undefined && inc.cr !== '' ? buildFromCr(inc.cr) || {} : {});
    const conflicts = [];
    const fromCr = !cur;
    for (const k of ['cr', 'ac', 'hp', 'init', 'atk', 'attacks', 'dc', 'note']) {
        if (inc[k] === undefined || inc[k] === null || inc[k] === '') continue;
        const v = ['cr', 'attacks', 'note'].includes(k) ? String(inc[k]) : Number(inc[k]);
        if (!fromCr && base[k] !== undefined && String(base[k]) !== String(v) && k !== 'note' && !correct) conflicts.push(`${k} ${base[k]}`);
        else base[k] = v;
    }
    for (const g of ['skills', 'saves']) {
        base[g] = base[g] || {};
        for (const [k0, v0] of Object.entries(inc[g] || {})) {
            const k = g === 'saves' ? (abilKey(k0) || k0) : (Object.keys(base[g]).find((x) => norm(x) === norm(k0)) || Object.keys(SKILL_ABIL).find((x) => norm(x) === norm(k0)) || k0);
            const v = Number(v0) || 0;
            if (!fromCr && base[g][k] !== undefined && base[g][k] !== v && !correct) conflicts.push(`${k} ${sgn(base[g][k])}`);
            else base[g][k] = v;
        }
    }
    return { build: base, conflicts };
}

// ---------------------------------------------------------------- the map (0.16)
// data/map-north.json: places as nodes (name, kind, region, danger, lore, x/y in miles from Waterdeep), roads and trails as links.
// The party's position lives in scene.map = { path: [node ids], i, mi }: at path[i], and mi miles along the way to path[i+1].
// The engine measures; the DM reads the position and the points passed, and narrates. Distances are estimates until checked against a map.

let MAP = null;
async function loadMap() {
    try {
        MAP = await (await fetch(new URL('./data/map-north.json', import.meta.url))).json();
        MAP.adj = null;
    } catch (e) { console.warn('[DM Engine] map failed to load', e); MAP = null; }
}
const mapKey = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’]/g, "'").trim().toLowerCase();
const MAP_PACE = { slow: 8, normal: 12, fast: 16 };
const MAP_SETTLED = new Set(['city', 'town', 'village', 'inn', 'fort', 'dwarfhold']);

function mapFind(q) {
    if (!MAP || !q) return null;
    const k = mapKey(q);
    const all = Object.entries(MAP.nodes);
    const hit = all.find(([id]) => id === k) || all.find(([, v]) => mapKey(v.n) === k) || all.find(([, v]) => mapKey(v.n).startsWith(k)) || all.find(([, v]) => mapKey(v.n).includes(k));
    return hit ? hit[0] : null;
}
const mapNode = (id) => MAP.nodes[id];
function linkMi(l) { const a = MAP.nodes[l[0]]; const b = MAP.nodes[l[1]]; return l[4] ?? Math.max(1, Math.round(Math.hypot(a.x - b.x, a.y - b.y) * (MAP.meta.wind[l[2]] ?? 1.3))); }
function mapAdj() {
    if (MAP.adj) return MAP.adj;
    const adj = {};
    for (const l of MAP.links) {
        const mi = linkMi(l);
        (adj[l[0]] = adj[l[0]] || []).push({ to: l[1], mi, t: l[2], name: l[3] || '' });
        (adj[l[1]] = adj[l[1]] || []).push({ to: l[0], mi, t: l[2], name: l[3] || '' });
    }
    return (MAP.adj = adj);
}
const segOf = (a, b) => { const e = mapAdj()[a]?.find((x) => x.to === b); return e ? { mi: e.mi, t: e.t, name: e.name } : null; };
/** Shortest way along the roads and trails: a list of node ids, or null. */
function mapPath(from, to) {
    const adj = mapAdj();
    const dist = { [from]: 0 }; const prev = {}; const todo = new Set([from]); const done = new Set();
    while (todo.size) {
        let u = null; for (const x of todo) if (u === null || dist[x] < dist[u]) u = x;
        todo.delete(u); done.add(u);
        if (u === to) break;
        for (const e of adj[u] || []) {
            if (done.has(e.to)) continue;
            const nd = dist[u] + e.mi;
            if (dist[e.to] === undefined || nd < dist[e.to]) { dist[e.to] = nd; prev[e.to] = u; todo.add(e.to); }
        }
    }
    if (dist[to] === undefined) return null;
    const path = [to]; while (path[0] !== from) path.unshift(prev[path[0]]);
    return path;
}
const legDanger = (a, b) => Math.max(mapNode(a).danger, mapNode(b).danger);
function tableFor(t) { return t === 'road' ? 'ROAD' : 'WILD'; }
const compass = (dx, dy) => ['east', 'north-east', 'north', 'north-west', 'west', 'south-west', 'south', 'south-east'][Math.round(Math.atan2(dy, dx) / (Math.PI / 4) + 8) % 8];
const round1 = (x) => Math.round(x * 10) / 10;

/** Where the party is: { at } on a place, or { between: [a, b], mi, left, seg, dest }. */
function mapPos() {
    const m = S?.scene?.map;
    if (!MAP || !m?.path?.length) return null;
    if (!m.mi || m.i >= m.path.length - 1) return { at: m.path[Math.min(m.i, m.path.length - 1)], dest: m.path[m.path.length - 1] };
    const a = m.path[m.i]; const b = m.path[m.i + 1]; const seg = segOf(a, b);
    return { between: [a, b], mi: m.mi, left: round1(seg.mi - m.mi), seg, dest: m.path[m.path.length - 1] };
}
function mapNowText() {
    const p = mapPos();
    if (!p) return '';
    if (p.at) {
        const nd = mapNode(p.at);
        const nxt = S.scene.map.path[S.scene.map.i + 1];
        return `MAP: at ${nd.n} (${nd.kind}, ${nd.region}). ${nd.lore}${nxt ? ` Bound for ${mapNode(S.scene.map.path.at(-1)).n}: next point ${mapNode(nxt).n}, ${segOf(p.at, nxt).mi} mi.` : ''}`;
    }
    const [a, b] = p.between;
    return `MAP: ${round1(p.mi)} mi along ${p.seg.name || p.seg.t} from ${mapNode(a).n} toward ${mapNode(b).n} (${p.left} mi to go${p.dest !== b ? `; bound for ${mapNode(p.dest).n}` : ''}), ${p.seg.t} terrain.`;
}
/** Put the party on a place (clears any route). */
function mapSet(id) {
    S.scene.map = { path: [id], i: 0, mi: 0 };
    mapApplyScene();
}
/** The scene's place, danger, mode and table column follow the position. */
function mapApplyScene() {
    const p = mapPos(); if (!p) return;
    const sc = S.scene;
    delete sc.safety;
    if (p.at) {
        const nd = mapNode(p.at);
        sc.location = `${nd.n}, ${nd.region}`;
        sc.danger = nd.danger;
        sc.mode = MAP_SETTLED.has(nd.kind) ? 'Settlement' : 'Wilderness';
        sc.region = MAP_SETTLED.has(nd.kind) ? 'CITY' : 'WILD';
    } else {
        const [a, b] = p.between;
        sc.location = `${p.seg.name || `the ${p.seg.t}`} between ${mapNode(a).n} and ${mapNode(b).n}`;
        sc.danger = legDanger(a, b);
        sc.mode = 'Wilderness';
        sc.region = tableFor(p.seg.t);
    }
}
/** Walk the route by watches and/or miles. Returns what was covered and every point passed, in order. */
function mapAdvance({ watches, miles, pace }) {
    const m = S.scene.map;
    const per = MAP_PACE[pace] || 12;
    let wLeft = watches ?? Infinity; let mLeft = miles ?? Infinity;
    let used = 0; let covered = 0; const passed = []; const legs = [];
    while (m.i < m.path.length - 1 && wLeft > 1e-9 && mLeft > 1e-9) {
        const a = m.path[m.i]; const b = m.path[m.i + 1];
        const sg = segOf(a, b); const sp = per * (MAP.meta.speed[sg.t] ?? 1);
        const step = Math.min(sg.mi - m.mi, wLeft * sp, mLeft);
        if (!legs.length || legs.at(-1).a !== a) legs.push({ a, b, t: sg.t, name: sg.name, from: m.mi, to: m.mi + step });
        else legs.at(-1).to = m.mi + step;
        m.mi += step; covered += step; used += step / sp; wLeft -= step / sp; mLeft -= step;
        if (m.mi >= sg.mi - 1e-6) { m.i += 1; m.mi = 0; passed.push(m.path[m.i]); }
    }
    return { used, covered, passed, legs, arrived: m.i >= m.path.length - 1 };
}
function routeLines(path, pace) {
    const per = MAP_PACE[pace] || 12; let tot = 0; let watches = 0; const out = [];
    for (let i = 0; i < path.length - 1; i++) {
        const sg = segOf(path[i], path[i + 1]); tot += sg.mi; watches += sg.mi / (per * (MAP.meta.speed[sg.t] ?? 1));
        out.push(`${mapNode(path[i]).n} → ${mapNode(path[i + 1]).n}: ${sg.mi} mi ${sg.name || sg.t} (${sg.t}), Danger ${legDanger(path[i], path[i + 1])} | running ${tot} mi | ${mapNode(path[i + 1]).lore}`);
    }
    return { out, tot, watches };
}
const mapNeeds = () => { if (!MAP) throw new Error('The map did not load (data/map-north.json). Reload the page.'); };

// ---------------------------------------------------------------- tools (called by the DM)

const TOOLS = [
    {
        name: 'dm_scene',
        displayName: 'Scene',
        description: 'Update the scene: day, watch (1-6), location, danger (1-5), mode (Settlement or Wilderness), chaos (3-9), tension (0-6), weapons (what the PC has drawn), renown and standing (standing = with the people of the current place), travel (Wilderness only: destination and miles, pace, weather, rations, water), encounter (a built but not yet started encounter: name | Threat | composition | Edge | goal; empty string to clear), safety (how safe the exact spot is, apart from the region Danger: locked = a barred room in a safe house; safe = home ground, a guarded hall; ordinary; exposed = open street, a camp in the open; hostile = enemy ground; set it when the place changes, it resets to ordinary when the location changes), region (the encounter-table column for this place, e.g. CITY, TUNNELS, WILD, DEEP; the engine uses it when the world moves on while the player waits). Advancing the day makes the engine roll that day\'s world dice (Chaos, World Fronts, Town Event, World Knocks); the tool returns them: use those results. Send only the fields that change.',
        properties: {
            day: { type: 'integer' }, watch: { type: 'integer' }, location: { type: 'string' }, danger: { type: 'integer' },
            mode: { type: 'string', enum: ['Settlement', 'Wilderness'] }, chaos: { type: 'integer' }, tension: { type: 'integer' },
            weapons: { type: 'string' }, renown: { type: 'integer' }, standing: { type: 'integer' }, travel: { type: 'string' }, encounter: { type: 'string' },
            safety: { type: 'string', enum: ['locked', 'safe', 'ordinary', 'exposed', 'hostile'] }, region: { type: 'string' },
            moment: { type: 'string', enum: ['none', 'romance', 'intimate'], description: 'What the scene is now, for the chat picture: romance when the PC kisses or is held romantically, intimate when it becomes sexual, none when it ends. A new place or day clears it.' },
        },
        required: [],
        action: (a) => {
            needState();
            const out = [];
            const prevLoc = S.scene.location;
            const prevWatch = S.scene.watch;
            let dayLines = [];
            if (Number.isInteger(a.day) && a.day > S.scene.day) {
                const target = Math.min(a.day, S.scene.day + 7);
                while (S.scene.day < target) dayLines = dayLines.concat([`Day ${S.scene.day + 1}:`], advanceDay());
                out.push(`day ${S.scene.day}`);
            }
            if (a.location !== undefined && a.location !== '' && a.location !== prevLoc) { delete S.scene.safety; delete S.scene.region; }
            for (const k of ['watch', 'location', 'danger', 'mode', 'chaos', 'tension', 'weapons', 'renown', 'standing', 'travel', 'encounter', 'safety', 'region']) {
                const clearable = k === 'travel' || k === 'encounter';
                if (a[k] !== undefined && a[k] !== null && (a[k] !== '' || clearable)) { S.scene[k] = a[k]; out.push(`${k} ${a[k] === '' ? '(cleared)' : a[k]}`); }
            }
            if ((S.scene.location !== prevLoc || dayLines.length) && S.scene.moment && S.scene.moment !== 'none') S.scene.moment = 'none';
            if (['none', 'romance', 'intimate'].includes(a.moment) && a.moment !== (S.scene.moment || 'none')) { S.scene.moment = a.moment; out.push(`moment ${a.moment}`); }
            if (!out.length) return 'No change.';
            ledger(`Scene: ${out.join(', ')}`);
            if (S.scene.location !== prevLoc || dayLines.length) refreshWorld();
            const sc = S.scene;
            let due = '';
            const watchMoved = dayLines.length || (Number.isInteger(a.watch) && a.watch !== prevWatch);
            if (watchMoved) {
                S.meta.watchTurn = userTurns();
                const spent = dayLines.length ? 1 : Math.max(1, ((a.watch - prevWatch) + 6) % 6 || 1);
                if (!/\b(nest|sump|home)\b/i.test(prevLoc || '')) due = `\nENCOUNTER CHECK DUE: ${spent} watch${spent > 1 ? 'es' : ''} spent out. Call dm_encounter check (watches: ${spent}) now, unless that time was spent at home.`;
            }
            return `Scene now: Day ${sc.day}, Watch ${sc.watch}/6, ${sc.location} (Danger ${sc.danger}), ${sc.mode}, Chaos ${sc.chaos}, Tension ${sc.tension}.${dayLines.length ? '\nTHE ENGINE ROLLED THE NEW DAY:\n' + dayLines.join('\n') : ''}${due}`;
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
                if (!who.hpMax && (a.hp_change || a.set_hp !== undefined)) {
                    const note = a.hp_change ? `${a.hp_change < 0 ? 'took ' + -a.hp_change + ' damage' : 'healed ' + a.hp_change}` : `HP set to ${a.set_hp}`;
                    ledger(`${label}: ${note}${a.reason ? ` (${a.reason})` : ''} (no HP on record)`);
                    return `${label}: ${note}. No HP is on record for them; for a foe in a fight use dm_combat, or set hp_max with dm_person to track it.`;
                }
                if (who.hp === undefined) { who.hp = 0; who.hpMax = 0; }
            }
            const out = [];
            if (a.temp !== undefined) { who.temp = Math.max(0, a.temp); out.push(`temp HP ${who.temp}`); }
            if (a.set_hp !== undefined) { who.hp = Math.max(0, Math.min(a.set_hp, who.hpMax || a.set_hp)); out.push(`HP set to ${who.hp}`); }
            if (a.hp_change) {
                let dd = a.hp_change;
                if (dd < 0 && who.temp) { const absorbed = Math.min(who.temp, -dd); who.temp -= absorbed; dd += absorbed; if (absorbed) out.push(`${absorbed} absorbed by temp HP`); }
                who.hp = Math.max(0, Math.min((who.hp || 0) + dd, who.hpMax || 9999));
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
        name: 'dm_scale',
        displayName: 'Scale',
        description: 'Move a two-way scale (see SCALES in the campaign record) by one step. Only after {{user}} has agreed to that exact step in their reply: set player_agreed true. Never on your own judgement alone.',
        properties: { name: { type: 'string' }, change: { type: 'integer', description: '+1 toward the right end, -1 toward the left' }, player_agreed: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['name', 'change', 'player_agreed'],
        action: (a) => {
            needState();
            if (a.player_agreed !== true) throw new Error('Not moved. Propose the step to the player in one bracketed line and wait for their yes.');
            const x = S.scales.find((y) => norm(y.name) === norm(a.name)) || S.scales.find((y) => norm(y.name).includes(norm(a.name)));
            if (!x) throw new Error(`No scale named "${a.name}". Scales: ${S.scales.map((y) => y.name).join(', ') || 'none'}.`);
            const step = Math.sign(a.change) || 0;
            if (!step) return 'No change.';
            const before = x.value;
            x.value = Math.max(x.min, Math.min(x.max, x.value + step));
            ledger(`Scale ${x.name}: ${before}→${x.value}${a.reason ? ` (${a.reason})` : ''}`);
            const end = x.value <= x.min ? x.left : x.value >= x.max ? x.right : '';
            return `${x.name} ${before}→${x.value} (${x.left} ${x.min}…${x.max} ${x.right}).${end ? ` It has reached ${end}: play the resolution per the campaign lorebook.` : ''}`;
        },
    },
    {
        name: 'dm_mind',
        displayName: 'Mind',
        description: 'The PC\'s Scars and Strain (see MIND in the campaign record). strain_change: +1 for a hard moment, -1 for relief; at the max she breaks. scar + mend_change moves that Scar\'s mending clock; scar + stage sets "raw", "softened" or "healed". add_scar records a new Scar (name, trigger, response, strength). Always give a short reason.',
        properties: {
            strain_change: { type: 'integer' }, scar: { type: 'string' }, mend_change: { type: 'integer' },
            stage: { type: 'string', enum: ['raw', 'softened', 'healed'] },
            add_scar: { type: 'object', properties: { name: { type: 'string' }, trigger: { type: 'string' }, response: { type: 'string' }, strength: { type: 'string' } } },
            reason: { type: 'string' },
        },
        required: [],
        action: (a) => {
            needState();
            const m = S.mind; const out = [];
            if (a.add_scar?.name) {
                m.scars.push({ name: a.add_scar.name, trigger: a.add_scar.trigger || '', response: a.add_scar.response || '', strength: a.add_scar.strength || '', mend: 0, mendMax: 6, stage: 'raw' });
                out.push(`new Scar: ${a.add_scar.name}`);
            }
            if (a.strain_change) {
                const before = m.strain;
                m.strain = Math.max(0, Math.min(m.strainMax, m.strain + a.strain_change));
                out.push(`Strain ${before}→${m.strain}/${m.strainMax}`);
                if (m.strain >= m.strainMax && before < m.strainMax) out.push(`BREAK: roll d${(m.breaks || []).length || 4} (${breakTable()}) and play it; afterwards set Strain to 3 (strain_change ${3 - m.strainMax})`);
                else if (m.strain >= 3 && before < 3) out.push('frayed: disadvantage on Wisdom saves');
            }
            if (a.scar) {
                const x = m.scars.find((y) => norm(y.name) === norm(a.scar));
                if (!x) throw new Error(`No Scar named "${a.scar}". Scars: ${m.scars.map((y) => y.name).join(', ') || 'none'}.`);
                if (a.mend_change) {
                    x.mend = Math.max(0, (x.mend || 0) + a.mend_change);
                    out.push(`${x.name} mending ${x.mend}/${x.mendMax || 6}`);
                    if (x.mend >= (x.mendMax || 6) && x.stage !== 'healed') {
                        x.stage = x.stage === 'softened' ? 'healed' : 'softened'; x.mend = 0;
                        out.push(x.stage === 'healed' ? `${x.name} HEALED: it becomes ${x.strength || 'a strength'}` : `${x.name} SOFTENED: its save DC drops by 4 and its response eases`);
                    }
                }
                if (a.stage) { x.stage = a.stage; out.push(`${x.name} is ${a.stage}`); }
            }
            if (!out.length) return 'No change.';
            ledger(`Mind: ${out.join('; ')}${a.reason ? ` (${a.reason})` : ''}`);
            return `${out.join('; ')}.`;
        },
    },
    {
        name: 'dm_resource',
        displayName: 'Use or restore',
        description: 'Spend or restore a limited use: spell slots ("1st-level slots"), Lucky, Counterspell/Dispel, the reservoir, once-per-rest powers, a companion\'s uses ("Drizzle: Sleep Dust"). change is negative to spend, positive to restore or store. Use the names shown under Uses in CURRENT STATE.',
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
        description: 'Change the PC\'s possessions. action: add, remove, move (change where it is), edit (note), or coin. where: "worn", "carried", "Bag of Holding", or a place such as "held by House Baenre (vault)". coin: change money, e.g. {"gp": 50} or {"sp": -12}. Record every item gained, lost, given, stolen, used up, or moved.',
        properties: {
            action: { type: 'string', enum: ['add', 'remove', 'move', 'edit', 'coin'] },
            name: { type: 'string' }, qty: { type: 'integer' }, where: { type: 'string' }, new_where: { type: 'string' },
            note: { type: 'string' },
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
                    const dd = a.coin?.[k]; if (!dd) continue;
                    if (S.coin[k] + dd < 0) throw new Error(`Not enough ${k}: has ${S.coin[k]}.`);
                    S.coin[k] += dd; parts.push(`${dd > 0 ? '+' : ''}${dd} ${k}`);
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
                else S.items.push({ name: a.name, qty: a.qty || 1, where, note: a.note || '' });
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
                ledger(`${it.name} updated${a.note ? ': ' + a.note : ''}${why}`);
                return `${it.name} updated.`;
            }
            throw new Error('Unknown action.');
        },
    },
    {
        name: 'dm_spell',
        displayName: 'Spells',
        description: 'Change what the PC knows or has prepared. action: prepare, unprepare, learn (add to the spellbook; cantrips go to cantrips), forget. Spells are looked up in the engine\'s library by name. If a learned spell is not in the library (homebrew or from another book), also send level, school, casting_time, range, components, duration, concentration, ritual, and description, so its rules are on file.',
        properties: {
            action: { type: 'string', enum: ['prepare', 'unprepare', 'learn', 'forget'] }, name: { type: 'string' }, reason: { type: 'string' },
            level: { type: 'integer' }, school: { type: 'string' }, casting_time: { type: 'string' }, range: { type: 'string' }, components: { type: 'string' }, duration: { type: 'string' }, concentration: { type: 'boolean' }, ritual: { type: 'boolean' }, description: { type: 'string' },
        },
        required: ['action', 'name'],
        action: (a) => {
            needState();
            const sp = S.spells;
            if (a.action === 'learn' && !findSpell(a.name) && a.description) {
                const c = makeCustom({ n: cleanSpellName(a.name), l: a.level, s: a.school, t: a.casting_time, r: a.range, c: a.components, d: a.duration, conc: a.concentration, rit: a.ritual, desc: a.description });
                sp.custom[spellKey(c.n)] = c;
            }
            const name = canonicalSpellName(a.name);
            const info = findSpell(name);
            const isCantrip = info ? info.l === 0 : a.level === 0;
            const list = a.action === 'learn' || a.action === 'forget' ? (isCantrip ? sp.cantrips : sp.book) : sp.prepared;
            const has = list.findIndex((x) => norm(x) === norm(name));
            if (a.action === 'prepare' && !sp.book.some((x) => norm(x) === norm(name))) throw new Error(`${name} is not among the spells ${S.pc.name} can prepare: ${sp.book.join(', ')}`);
            if (a.action === 'learn' || a.action === 'prepare') { if (has < 0) list.push(name); } else if (has >= 0) list.splice(has, 1);
            if (a.action === 'forget') { const p = sp.prepared.findIndex((x) => norm(x) === norm(name)); if (p >= 0) sp.prepared.splice(p, 1); }
            ledger(`Spell ${a.action}: ${name}${a.reason ? ` (${a.reason})` : ''}`);
            refreshWorld();
            const warn = !info ? ' (No rules on file for it: send its details with learn.)' : '';
            const over = sp.prepMax && sp.prepared.length > sp.prepMax ? ` Over the limit: ${sp.prepared.length}/${sp.prepMax} prepared.` : '';
            return `Prepared (${sp.prepared.length}${sp.prepMax ? '/' + sp.prepMax : ''}): ${sp.prepared.join(', ') || 'none'}.${warn}${over}`;
        },
    },
    {
        name: 'dm_person',
        displayName: 'People',
        description: 'Add or update a person the PC has met (or a companion). Set attitude (Hostile, Unfriendly, Indifferent, Friendly, Helpful), bond_change (+1/-1, 0-5), wants, notes, knows (what they have learned about the PC or her business: it is added to their notes, and they use it), present (true when in the scene, false when they leave), mood/position for companions. build: their numbers, recorded the first time anything needs one (a contest, a lie, a fight): cr fills AC, HP, init, attack, saves and Perception from the stat table; add the skills you use (Insight, Deception, Stealth...). Once recorded, a number never changes unless correct_build is true. Call when someone new is met, attitudes shift, or people arrive or leave. The first time anyone is met the engine rolls their hidden attraction to the PC (returned to you only); pass no_attraction true for anyone under 18 or childlike, a beast or the mindless. attraction_event reports what just happened between them and the PC (time: a real scene together; shared_risk; kindness: she was kind to them or they shared a moment; saw_her_power: they saw her fight, work magic or excel; flirt: she flirted or made a move; intimacy: a kiss or a night, freely; cruelty; slight: she embarrassed, dismissed or ignored them; absence: long apart; rival: they see someone else in her life; betrayal): the engine moves their meter. Report events as they happen; never to steer a romance.',
        properties: {
            name: { type: 'string' }, attitude: { type: 'string' }, bond_change: { type: 'integer' }, wants: { type: 'string' },
            notes: { type: 'string' }, present: { type: 'boolean' }, mood: { type: 'string' }, position: { type: 'string' },
            hp_max: { type: 'integer', description: 'only for someone whose HP should be tracked outside combat' },
            knows: { type: 'string' },
            build: {
                type: 'object',
                properties: {
                    cr: { type: 'string' }, ac: { type: 'integer' }, hp: { type: 'integer' }, init: { type: 'integer' }, atk: { type: 'integer' }, attacks: { type: 'string', description: 'e.g. "2x 1d8+3 slashing"' }, dc: { type: 'integer' },
                    skills: { type: 'object', additionalProperties: { type: 'integer' }, description: 'e.g. {"Perception": 4, "Insight": 2, "Deception": 5}' },
                    saves: { type: 'object', additionalProperties: { type: 'integer' }, description: 'e.g. {"DEX": 2, "WIS": 1}' }, note: { type: 'string', description: 'class and level, key features' },
                },
            },
            correct_build: { type: 'boolean' },
            attraction_event: { type: 'string', enum: ['time', 'shared_risk', 'kindness', 'saw_her_power', 'flirt', 'intimacy', 'cruelty', 'slight', 'absence', 'rival', 'betrayal'] },
            no_attraction: { type: 'boolean', description: 'true for anyone under 18 or childlike, beasts and the mindless: never rolled' },
            adult: { type: 'boolean', description: 'true only to confirm an adult the engine took for a child by a word like "lad" or "daughter"' },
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
            if (a.hp_max) { p.hpMax = a.hp_max; if (p.hp === undefined || p.hp > p.hpMax || !p.hp) p.hp = a.hp_max; out.push(`HP ${p.hp}/${p.hpMax}`); }
            if (a.knows) { p.notes = `${p.notes ? p.notes + ' ' : ''}Knows: ${a.knows}`; out.push(`knows: ${a.knows}`); }
            let buildMsg = '';
            if (a.build && typeof a.build === 'object' && Object.keys(a.build).length) {
                const res = mergeBuild(p.build, a.build, !!a.correct_build);
                if (res.conflicts.length) {
                    if (isNew) delete S.people[key];
                    throw new Error(`${key} already has these on record: ${res.conflicts.join('; ')}. Use the recorded numbers. Only to fix a real mistake, send correct_build true with a reason.`);
                }
                p.build = res.build;
                out.push(`build: ${buildLine(p.build)}`);
                const row = p.build.cr !== undefined ? crRow(p.build.cr) : null;
                buildMsg = ` Build: ${buildLine(p.build)}.${row ? ` Skills for CR ${p.build.cr}: trained +${row.trained}, expert +${row.expert}; record any other skill the first time you need it.` : ''}`;
            }
            p.lastSeen = S.scene.day;
            const att = [];
            if (a.no_attraction && p.att && !p.att.none) p.att = { none: 'not rolled (the DM marked them no_attraction)' };
            if (!p.att || (p.att.none && a.adult === true && !a.no_attraction && !p.companion)) {
                p.att = rollAttraction(key, p, a);
                if (!p.att.none) att.push(`ATTRACTION ROLLED (hidden; never tell the player): ${attLine(key, p.att)}`);
            }
            if (a.bond_change) { const b = attBondCheck(key, p); if (b) att.push(`ATTRACTION (hidden): ${b}`); }
            if (a.attraction_event) att.push(`ATTRACTION (hidden): ${attEvent(key, p, a.attraction_event)}`);
            ledger(`${isNew ? 'Met' : 'Person'} ${key}: ${out.join(', ') || 'noted'}${a.reason ? ` (${a.reason})` : ''}`);
            if (isNew || a.build) refreshWorld();
            return `${key}: ${p.attitude || '?'}, Bond ${p.bond || 0}/5.${buildMsg}${att.length ? `\n${att.join('\n')}` : ''}`;
        },
    },
    {
        name: 'dm_world',
        displayName: 'World',
        description: 'Record world changes. action: clock (set or change a clock: name, change or set, max, stage), front (a World Front, by name or id: change ±1/±2 for the PC\'s deeds, and/or next_move to write its next move after one lands), threat (add a threat, or mark one seen again with seen:true, or resolve with resolved:true), encounter (record the WHO of a new encounter), twist (record a twist), log (one-line public world history entry). Never use this to create a World Front: the engine builds them.',
        properties: {
            action: { type: 'string', enum: ['clock', 'front', 'threat', 'encounter', 'twist', 'log'] },
            name: { type: 'string' }, text: { type: 'string' }, change: { type: 'integer' }, set: { type: 'integer' }, max: { type: 'integer' },
            stage: { type: 'string' }, next_move: { type: 'string' }, seen: { type: 'boolean' }, resolved: { type: 'boolean' }, reason: { type: 'string' },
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
                    if (!f) throw new Error(`No World Front "${a.name}". Fronts: ${S.fronts.map((x) => `#${x.id} ${x.name}`).join(', ') || 'none'}. The engine creates them.`);
                    if (a.change) f.clock = Math.max(0, Math.min(f.max || 8, f.clock + a.change));
                    if (a.next_move) f.nextMove = a.next_move;
                    ledger(`Front ${f.name} ${f.clock}/${f.max || 8}${a.next_move ? ' — next move set' : ''}${why}`);
                    refreshWorld();
                    return `${f.name} ${f.clock}/${f.max || 8}.${f.clock >= (f.max || 8) ? ' FULL: its ending lands now.' : ''}`;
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
        description: 'Record a hidden fact the moment you decide or roll it (a secret table result, a person\'s true motive and sender, what is really behind something, a recurring foe\'s build). Write-once: a key that already exists can never be changed. Use a short key, e.g. "Raid: raiders" or "Narcelia: truth".',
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
        description: 'Run a fight on a battle map. The engine does the arithmetic and the measuring: positions, movement, reach, opportunity attacks, hits, damage, HP, who is down, morale, reactions. You decide what everyone tries and tell the story. start also takes map (the layout in words; see map). move: a foe or companion moves (name, to, dash, disengage); leaving someone\'s reach draws their opportunity attack. attack moves the attacker toward a melee target on its own if it can reach this turn. action start: foes [{name, role, cr, morale, caster, surprised, asleep, alert}]; repeated names are numbered (Orc 1, Orc 2...), each rolls its own initiative; caster (arcane|divine|primal|occult) gives a foe spells by its CR; surprised/asleep/alert set surprise by hand, otherwise her fresh Stealth roll is compared to each passive Perception. Needs a built encounter (dm_encounter), foes with builds, or unbuilt_reason. attack: a foe or companion attacks (name, target: the PC by default, a companion or a foe; count defaults to its row; adv/adv_why; reach melee|ranged; weapon; type; damage to override). cast: a caster foe casts (name, spell, targets). area: a save effect on several (source, what, targets, save, dc, damage, half, type, condition; use: a limited use to spend, e.g. "Drizzle: Nexus Lightning"; spell_level if she could Counterspell it). foe: change one foe by hand (name; hp_change, conditions, fled, acted, note) for what the engine does not do. round: next round. positions: text. end: fight over. Her own attacks are never here: ask with dm_check attack (with target).',
        properties: {
            action: { type: 'string', enum: ['start', 'move', 'attack', 'cast', 'area', 'foe', 'map', 'round', 'positions', 'end'] },
            map: { type: 'object', description: 'start (or action map): the battlefield in words. size [w,h] squares (default 16x16, 5 ft each); ground "forest" for scattered trees; features [{name, kind (trees, brush, water, fire, wall, rock, pit, mark), at ("center", "north", "west of fire", "15 ft east of the timber stack", or a square like F7), size [w,h]}]; place {name: spot} for anyone (foes, the PC, companions). Unplaced foes go to the middle, the PC 30 ft south of the first foe, companions beside her.', properties: { size: { type: 'array', items: { type: 'integer' } }, ground: { type: 'string' }, features: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, kind: { type: 'string' }, at: { type: 'string' }, size: { type: 'array', items: { type: 'integer' } } } } }, place: { type: 'object', additionalProperties: { type: 'string' } } } },
            to: { type: 'string', description: 'move: where (a person: stops next to them; a square F7; a feature; "away from X"; "north of X")' }, dash: { type: 'boolean' }, disengage: { type: 'boolean' }, at: { type: 'string', description: 'cast/area: where the area is centred (a person, square or feature); the engine finds who is inside' }, shape: { type: 'string', enum: ['sphere', 'cube', 'line', 'cone', 'emanation'] }, size: { type: 'integer', description: 'area size in feet (radius, side or length)' },
            order: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, init: { type: 'integer' } } } },
            foes: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string' }, cr: { type: 'string' }, hp: { type: 'integer' }, morale: { type: 'integer' }, stats: { type: 'string', description: 'extra notes: features, Edge, "resist fire"' }, caster: { type: 'string', enum: ['arcane', 'divine', 'primal', 'occult'] }, surprised: { type: 'boolean' }, asleep: { type: 'boolean' }, alert: { type: 'boolean' } } } },
            name: { type: 'string' }, target: { type: 'string' }, targets: { type: 'array', items: { type: 'string' } }, count: { type: 'integer' },
            adv: { type: 'string', enum: ['advantage', 'disadvantage', 'none'] }, adv_why: { type: 'string' }, reach: { type: 'string', enum: ['melee', 'ranged'] }, weapon: { type: 'string' }, damage: { type: 'string' }, type: { type: 'string' },
            spell: { type: 'string' }, source: { type: 'string' }, what: { type: 'string' }, save: { type: 'string' }, dc: { type: 'integer' }, half: { type: 'boolean' }, condition: { type: 'string' }, use: { type: 'string' }, spell_level: { type: 'integer' },
            hp_change: { type: 'integer' }, conditions: { type: 'string' }, acted: { type: 'boolean' }, fled: { type: 'boolean' }, note: { type: 'string' }, positions: { type: 'string' }, unbuilt_reason: { type: 'string' },
        },
        required: ['action'],
        action: (a) => {
            needState();
            if (a.action === 'start') {
                const specs = uniqueNames((Array.isArray(a.foes) ? a.foes : []).filter((f) => f && f.name));
                if (!specs.length) throw new Error('No foes given.');
                const foes = []; const missing = [];
                for (const f of specs) {
                    const key = findPerson(f.name || '');
                    let b = key && S.people[key].build ? clone(S.people[key].build) : null;
                    if (!b && f.cr !== undefined && f.cr !== '') b = buildFromCr(f.cr);
                    if (!b) { missing.push(f.name); continue; }
                    const hp = Number(f.hp) || b.hp || 1;
                    const foe = { name: f.name, role: f.role || '', hp, hpMax: hp, ac: b.ac || 10, build: b, morale: f.morale ?? null, stats: `${buildLine(b)}${f.morale ? ` | morale ${f.morale}` : ''}${f.stats ? ` | ${f.stats}` : ''}`, note: f.stats || '', acted: false, conditions: '' };
                    if (f.caster) { foe.kit = casterKit(f.caster, b.cr ?? f.cr ?? 1); const sv = CASTER_TYPES[f.caster].save; foe.build.saves = { ...(foe.build.saves || {}), [sv]: Math.max(foe.build.saves?.[sv] ?? 0, crPB(crNum(b.cr ?? 1)) + 2) }; }
                    foes.push(foe);
                }
                if (missing.length) throw new Error(`No numbers for: ${missing.join(', ')}. Give each foe a cr from the built encounter's composition, or record their build with dm_person first.`);
                const known = specs.every((f) => { const k = findPerson(f.name || ''); return k && S.people[k].build; });
                if (!S.scene.encounter && !known && !a.unbuilt_reason) throw new Error('No encounter is built. Violence is rolled, never chosen: call dm_encounter build first, then start the fight with its foes. Only if the fight cannot wait for that (the PC attacks someone already in the scene), pass unbuilt_reason.');
                const extra = [];
                // the encounter rolled a caster and none was named: the strongest foe gets the spells
                const ec = S.meta.encCaster;
                if (ec && !foes.some((f) => f.kit)) {
                    const top = [...foes].sort((x, y) => crNum(y.build.cr || 0) - crNum(x.build.cr || 0))[0];
                    top.kit = casterKit(ec, top.build.cr ?? 1);
                    extra.push(`The encounter rolled a caster: ${top.name} has the spells.`);
                }
                S.meta.encCaster = '';
                const order = (a.order || []).filter((o) => o && o.name).map((o) => ({ name: o.name, init: Number(o.init) || 0 }));
                const lines = [];
                for (const f of foes) if (!order.some((o) => norm(o.name) === norm(f.name))) { const r = d(20); order.push({ name: f.name, init: r + (f.build.init || 0) }); lines.push(`${f.name} d20 ${r} ${sgn(f.build.init || 0)} = ${r + (f.build.init || 0)}`); }
                const pcInit = [...S.rolls].reverse().find((r) => r.kind === 'initiative' && r.fresh) || [...S.rolls].reverse().find((r) => r.kind === 'initiative');
                const pcName = S.pc.name;
                if (pcInit && !order.some((o) => norm(o.name) === norm(pcName))) order.push({ name: pcName, init: pcInit.results[0].total });
                for (const [n, p] of Object.entries(S.people)) if (p.companion && p.present && p.build?.init !== undefined && !order.some((o) => norm(o.name) === norm(n))) { const r = d(20); order.push({ name: n, init: r + p.build.init }); lines.push(`${n} d20 ${r} ${sgn(p.build.init)} = ${r + p.build.init}`); }
                const pcIn = order.some((o) => norm(o.name) === norm(pcName));
                S.combat = { round: 1, order: order.sort((x, y) => (y.init || 0) - (x.init || 0)), foes, positions: a.positions || '', incoming: [], morale: {}, vex: '', hidden: false, pcAttacked: false };
                S.combat.map = setupMap(a.map, foes);
                const sur = surpriseFor(foes, specs);
                if (sur.stealth !== null && foes.some((f) => f.surprised)) S.combat.hidden = true;
                S.scene.encounter = '';
                ledger(`Combat started: ${foes.map((f) => f.name).join(', ')}${a.unbuilt_reason ? ` (unbuilt: ${a.unbuilt_reason})` : ''}`);
                return [`Combat started. Order: ${S.combat.order.map((o) => `${o.name} ${o.init}`).join(', ')}.`, lines.length ? `Initiative rolled by the engine: ${lines.join('; ')}.` : '', pcIn ? '' : `${pcName} has no initiative yet: ask for it with dm_check (initiative). The engine puts it into the order when it is rolled.`, sur.lines.length ? `Surprise: ${sur.lines.join('; ')}.` : 'Surprise: nobody marked; if she struck from hiding, give surprised/asleep per foe next time, or ask her Stealth before starting.', ...extra, `Foes: ${foes.map((f) => `${f.name} [${f.stats}${f.hp !== f.build.hp ? ` | HP ${f.hp}` : ''}${f.kit ? ` | ${kitText(f.kit)}` : ''}]`).join(' || ')}`, ...mapNowLines(), 'The player can open the map and fix the layout before anyone acts. Her moves and attacks: she makes them (dm_check attack with a target she can reach). Foes and companions: dm_combat move / attack / cast / area. The engine applies the results.'].filter(Boolean).join('\n');
            }
            if (!S.combat) throw new Error('No combat in progress.');
            if (a.action === 'move') {
                const who = combatant(a.name);
                if (who.kind === 'pc') throw new Error(`${S.pc.name} moves herself (the player, with the map or 🎲). Describe where she could go instead.`);
                if (who.kind === 'foe' && who.ref.surprised && S.combat.round === 1) throw new Error(`${who.label} is Surprised and loses its first turn.`);
                if (who.kind === 'foe' && !standing(who.label)) throw new Error(`${who.label} is ${foeState(who.ref)}.`);
                const r = moveOne(who.label, a.to, { dash: !!a.dash, disengage: !!a.disengage });
                const lines = [r.text, ...opportunities(who.label, r.oas)];
                if (who.kind === 'foe' && a.dash) who.ref.acted = true;
                ledger(`Move: ${lines.join(' | ')}`);
                return lines.join('\n');
            }
            if (a.action === 'map') {
                const m = bm(); if (!m) throw new Error('No battle map in this fight.');
                for (const f of Array.isArray(a.map?.features) ? a.map.features : []) BM.addFeature(m, f);
                for (const [n, spot] of Object.entries(a.map?.place || {})) BM.place(m, combatant(n).label, spot);
                ledger('Map changed');
                return mapNowLines().join('\n');
            }
            if (a.action === 'attack') return attackFrom(a);
            if (a.action === 'cast') return castFrom(a);
            if (a.action === 'area') return areaEffect(a);
            if (a.action === 'foe') {
                const f = findFoe(a.name);
                if (a.hp_change) f.hp = Math.max(0, Math.min(f.hpMax, f.hp + a.hp_change));
                if (a.conditions !== undefined) f.conditions = a.conditions;
                if (a.acted !== undefined) f.acted = a.acted;
                if (a.fled !== undefined) f.fled = a.fled;
                if (a.note) f.note = a.note;
                ledger(`${f.name}: HP ${f.hp}/${f.hpMax}${f.conditions ? ', ' + f.conditions : ''}${f.fled ? ' — fled' : f.hp === 0 ? ' — down' : ''}`);
                const mo = moraleCheck();
                return [`${f.name} HP ${f.hp}/${f.hpMax} (${foeState(f)})${f.conditions ? `, ${f.conditions}` : ''}.`, ...mo].join('\n');
            }
            if (a.action === 'round') {
                const c = S.combat;
                if (c.incoming?.length) throw new Error(`${S.pc.name} hasn't answered: ${c.incoming.map((x) => x.text).join(' | ')}. End your reply there; the round moves on after.`);
                c.round += 1; c.foes.forEach((f) => { f.acted = false; if (c.round >= 2) f.surprised = false; }); c.hidden = false; c.offers = [];
                ledger(`Round ${c.round}`);
                const waiting = c.foes.filter((f) => !foeOut(f)).map((f) => f.name);
                return `Round ${c.round}. Order: ${c.order.map((o) => o.name).join(' → ')}. Still fighting: ${waiting.join(', ') || 'nobody'}.`;
            }
            if (a.action === 'positions') { S.combat.positions = a.positions || ''; ledger('Positions updated'); return 'Positions updated.'; }
            if (a.action === 'end') { const left = settleIncoming(); ledger(`Combat ended (round ${S.combat.round})`); S.combat = null; return `Combat over.${left.length ? ` ${left.join(' ')}` : ''}`; }
            throw new Error('Unknown action.');
        },
    },
    {
        name: 'dm_check',
        displayName: 'Ask for a roll',
        description: 'Ask the player for their roll. The engine shows a 🎲 button; the player taps it and the engine rolls with their roll sheet (bonuses, the sheet\'s own advantage, Elven Accuracy, Lucky, conditions, exhaustion), locks the result, and you get it in CURRENT STATE next turn. Never resolve a PC roll any other way. kind: check (a skill, tool or ability: name "Stealth", "Thieves\' tools", "DEX"), save (name the ability), attack (name the attack on her sheet; count = how many attacks; sneak true if an ally is next to the target: advantage already counts), initiative. adv: advantage or disadvantage from the situation (the engine adds the sheet\'s sources itself). dc for a flat check (shown to the player unless hidden_dc); vs for a contest (what it is against: "the brothers\' passive Perception 14"). After this call, end your reply at the request: nothing it gates is resolved until the roll comes back.',
        properties: {
            rolls: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        kind: { type: 'string', enum: ['check', 'save', 'attack', 'initiative'] }, name: { type: 'string' },
                        adv: { type: 'string', enum: ['advantage', 'disadvantage', 'none'] }, adv_why: { type: 'string' },
                        target: { type: 'string', description: 'attack in a fight: the foe she goes for (exact name); the player may change it' }, targets: { type: 'array', items: { type: 'string' }, description: 'attack with count > 1: a target for each' }, dc: { type: 'integer' }, severity: { type: 'string', enum: ['mild', 'moderate', 'severe', 'extreme'], description: 'For a Scar save only (name the Scar in reason): how hard the scene hits. The engine sets the DC to 6/10/14/16 + current Strain; leave dc out.' }, hidden_dc: { type: 'boolean' }, vs: { type: 'string' }, count: { type: 'integer' }, sneak: { type: 'boolean' }, reason: { type: 'string' },
                    },
                    required: ['kind'],
                },
            },
        },
        required: ['rolls'],
        action: (a) => {
            needState();
            if (!S.rs) throw new Error('The PC has no roll sheet in the engine yet. Ask the player in one line to set it up (🎲 → ✏️ Roll sheet), and for now name the check and DC and take their typed total.');
            const out = []; const dup = [];
            for (const r of Array.isArray(a.rolls) ? a.rolls : []) {
                const kind = r.kind || 'check';
                if (r.severity && kind === 'save' && S.mind?.scars?.length) {
                    if (!SCAR_SEV[r.severity]) throw new Error('severity is mild, moderate, severe or extreme.');
                    const scar = S.mind.scars.find((x) => norm(r.reason || '').includes(norm(x.name)));
                    const soft = scar?.stage === 'softened' ? 4 : 0;
                    r.dc = Math.max(1, SCAR_SEV[r.severity] + (S.mind.strain || 0) - soft);
                    r.reason = `${r.reason || ''} [${r.severity} trigger: DC ${r.dc}]`.trim();
                }
                const t = rollTarget(kind, kind === 'initiative' ? 'init' : r.name || '');
                const already = S.pending.find((x) => !x.thisCall && x.kind === kind && norm(x.name) === norm(kind === 'initiative' ? 'Initiative' : t.label) && (x.dc ?? null) === (Number.isInteger(r.dc) ? r.dc : null));
                if (already) { dup.push(pendingText(already)); continue; }
                if (/luck/i.test(r.adv_why || '')) { r.adv = 'none'; r.adv_why = ''; }
                const p = { id: `${Date.now().toString(36)}-${(++askSeq).toString(36)}-${Math.random().toString(36).slice(2, 6)}`, kind, name: kind === 'initiative' ? 'Initiative' : t.label, adv: r.adv || 'none', adv_why: r.adv_why || '', dc: Number.isInteger(r.dc) ? r.dc : null, hidden_dc: !!r.hidden_dc, vs: r.vs || '', count: kind === 'attack' ? Math.max(1, Math.min(4, r.count || 1)) : 1, sneak: r.sneak, reason: r.reason || '', target: r.target || '', targets: Array.isArray(r.targets) ? r.targets : [] };
                if (kind === 'attack' && S.combat) for (const tn of [p.target, ...p.targets].filter(Boolean)) findFoe(tn, { living: true });
                S.pending.push({ ...p, thisCall: true });
                out.push(pendingText(p));
            }
            for (const x of S.pending) delete x.thisCall;
            if (!out.length && dup.length) {
                return `Already asked for: ${dup.join('; ')}. Nothing new was asked. Do not call dm_check again for it. If you have already written your reply, you are done; otherwise write it now and end it at the request.`;
            }
            if (!out.length) throw new Error('No rolls given.');
            ledger(`Asked the player for: ${out.join('; ')}`);
            publicRolls.push(`asks for: ${out.join('; ')}`);
            return `Asked: ${out.join('; ')}${dup.length ? ` (already asked: ${dup.join('; ')})` : ''}. The player rolls it with 🎲 and the result arrives with their next message. Now write your reply and end it at the request. Don't call dm_check again this turn.`;
        },
    },
    {
        name: 'dm_roll',
        displayName: 'NPC dice',
        description: 'Roll for NPCs and foes, from the bonuses on record (dm_person build, or a combat foe\'s row). The engine rolls and logs it, so numbers never drift. kind: check (what = the skill), save (what = the ability), attack (vs = target AC; damage = dice like "1d8+3", defaults to their row; sneak_dice for an NPC rogue: added once, never doubled), initiative, passive (no die: 10 + bonus). adv: advantage/disadvantage from the situation. vs: the number it is against (the PC\'s Stealth total, AC, a DC). against_pc true when the roll is to perceive, read or hit the PC: the PC\'s own effects that hinder it apply. secret true for rolls the PC must not see (a lie\'s Deception, a hidden Perception): logged for the DM only. If a bonus is not on record you get an error: record it once with dm_person build, then roll.',
        properties: {
            rolls: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        who: { type: 'string' }, kind: { type: 'string', enum: ['check', 'save', 'attack', 'initiative', 'passive'] }, what: { type: 'string' },
                        adv: { type: 'string', enum: ['advantage', 'disadvantage', 'none'] }, vs: { type: 'integer' }, damage: { type: 'string' }, sneak_dice: { type: 'string' },
                        against_pc: { type: 'boolean' }, secret: { type: 'boolean' }, reason: { type: 'string' },
                    },
                    required: ['who', 'kind'],
                },
            },
        },
        required: ['rolls'],
        action: (a) => {
            needState();
            const out = [];
            for (const r of Array.isArray(a.rolls) ? a.rolls : []) {
                let res;
                try { res = npcRoll(r); } catch (e) { out.push(`Error (${r.who}): ${e.message}`); continue; }
                out.push(res.text);
                S.npcRolls.push({ day: S.scene.day, text: res.text, secret: !!r.secret, reason: r.reason || '' });
                if (S.npcRolls.length > 40) S.npcRolls.splice(0, S.npcRolls.length - 40);
                if (!r.secret) publicRolls.push(res.text);
                ledger(`NPC roll${r.secret ? ' (secret)' : ''}: ${res.text}`);
            }
            if (!out.length) throw new Error('No rolls given.');
            return out.join('\n');
        },
    },
    {
        name: 'dm_encounter',
        displayName: 'Encounter',
        description: 'Encounters are rolled, never chosen. action check: the encounter check for each watch spent out (travel, a stakeout, walking the city, resting in the wild): watches = how many; the engine rolls d20 + Tension vs the Danger threshold, moves Tension, and on a hit builds the encounter at once. action build: roll a new encounter now (violence about to start with no built encounter, a Scene Check that calls for one, a place first scouted). region: the encounter-table column (e.g. CITY, TUNNELS, WILD, DEEP). type_known: give it only when the scene is already violent (skips TYPE). who_hint: an active Front or open thread that fits. A met check or a built encounter must reach the scene; it can be a conversation if TYPE says so, but it can\'t be folded into scenery.',
        properties: {
            action: { type: 'string', enum: ['check', 'build'] }, watches: { type: 'integer' }, region: { type: 'string' }, danger: { type: 'integer' },
            type_known: { type: 'string' }, who_hint: { type: 'string' }, reason: { type: 'string' },
        },
        required: ['action'],
        action: (a) => {
            needState();
            const sc = S.scene;
            if (a.action === 'build') {
                const b = buildEncounter(a);
                return `ENCOUNTER (rolled by the engine; use it):\n${b.lines.join('\n')}\nRecorded as the pending encounter. Build any classed NPC per the Encounter Engine and record them with dm_person build; start the fight with dm_combat when violence starts.`;
            }
            const n = Math.max(1, Math.min(6, Number(a.watches) || 1));
            const dg = Math.max(1, Math.min(5, Number(a.danger) || sc.danger || 1));
            const { lines, hit } = watchChecks(n, dg, a);
            if (hit) {
                ledger(`Encounter check met (watch ${hit.watch} of ${n})`);
                return `${lines.join('\n')}\nTension → 0. The encounter happens in watch ${hit.watch}; stop any time skip there.\n${hit.build.lines.join('\n')}\nIt must reach the scene now (TYPE decides whether it is a fight). Record the time with dm_scene watch.`;
            }
            ledger(`Encounter check ×${n}: no encounter; Tension ${sc.tension}`);
            return `${lines.join('\n')}\nNo encounter. Tension now ${sc.tension}. Record the time with dm_scene watch.`;
        },
    },
    {
        name: 'dm_map',
        displayName: 'Map',
        description: 'The engine\'s map of the Sword Coast, the North, the Silver Marches, the Sword Mountains and Icewind Dale: places, roads and trails with distances. It tracks where the party is, so never invent a distance, a road or a stop between places: ask the map. action where: the position now, and the places within radius miles (default 40) with direction, distance and lore. action set: put the party on a place (place). action route: the whole way from the current place (or from) to a place (to): every point passed, miles, terrain, Danger and watches at a pace (slow 8 | normal 12 | fast 16 miles per watch, difficult terrain halves). action travel: walk the route toward to (keep going on the current route if omitted) for watches or miles at a pace; returns every point passed in order, where the party now is, the Danger and table column for the stretch, and how many watches to record with dm_scene and check with dm_encounter. Changing position sets the scene\'s location, Danger, mode and region itself. Distances are estimates (the map notes how sure each place is); places listed as "unplaced" exist but have no spot yet: put them where the story needs them without contradicting the map.',
        properties: {
            action: { type: 'string', enum: ['where', 'set', 'route', 'travel'] }, place: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
            watches: { type: 'number' }, miles: { type: 'number' }, pace: { type: 'string', enum: ['slow', 'normal', 'fast'] }, radius: { type: 'number' },
        },
        required: ['action'],
        action: (a) => {
            needState(); mapNeeds();
            const sc = S.scene;
            const need = (q, what) => { const id = mapFind(q); if (!id) throw new Error(`No place called "${q}" on the map (${what}). Unplaced places can't be routed to; use dm_scene location for them.`); return id; };
            if (a.action === 'set') {
                const id = need(a.place || a.to, 'place');
                mapSet(id); ledger(`Map: the party is at ${mapNode(id).n}`);
                return `${mapNowText()}\nScene set: ${sc.location}, Danger ${sc.danger}, ${sc.mode}.`;
            }
            if (a.action === 'where') {
                const p = mapPos();
                if (!p) return 'The party has no place on the map yet. Call dm_map set with where they are.';
                const here = p.at ? mapNode(p.at) : (() => { const [x, y] = p.between.map(mapNode); const f = p.mi / p.seg.mi; return { x: x.x + (y.x - x.x) * f, y: x.y + (y.y - x.y) * f, region: x.region }; })();
                const r = Math.max(5, Number(a.radius) || 40);
                const near = Object.entries(MAP.nodes).filter(([id]) => id !== p.at).map(([id, v]) => ({ id, v, d: Math.hypot(v.x - here.x, v.y - here.y) })).filter((x) => x.d <= r).sort((x, y) => x.d - y.d);
                const lines = near.map((x) => `- ${x.v.n} (${x.v.kind}): about ${Math.round(x.d)} mi ${compass(x.v.x - here.x, x.v.y - here.y)}. ${x.v.lore}`);
                const unp = (MAP.unplaced || []).filter((u) => u[2] === here.region).map((u) => `${u[0]} (${u[1]})`);
                return `${mapNowText()}\nWithin ${r} mi:\n${lines.join('\n') || '- nothing on the map'}${unp.length ? `\nUnplaced in ${here.region} (exist, no spot yet): ${unp.join(', ')}` : ''}`;
            }
            const from = a.from ? need(a.from, 'from') : (mapPos()?.at || (mapPos() ? S.scene.map.path[S.scene.map.i] : null));
            if (a.action === 'route') {
                const to = need(a.to, 'to');
                if (!from) throw new Error('No starting place: give from, or set the party on the map first.');
                const path = mapPath(from, to);
                if (!path) throw new Error(`No road or trail joins ${mapNode(from).n} and ${mapNode(to).n} on the map (a sea crossing, a pass with no road, or an unplaced stretch). Decide it by the story.`);
                const r = routeLines(path, a.pace);
                return `ROUTE ${mapNode(from).n} → ${mapNode(to).n}: ${r.tot} mi, about ${round1(r.watches)} watches at ${a.pace || 'normal'} pace (${round1(r.watches / 2)} days at the two safe travel watches a day; more watches a day need the CON saves).\n${r.out.join('\n')}\nDistances are estimates.`;
            }
            if (a.action === 'travel') {
                if (a.to) {
                    const to = need(a.to, 'to');
                    const cur = sc.map;
                    if (!cur?.path?.length) { if (!from) throw new Error('The party has no place on the map yet. Call dm_map set first.'); }
                    const here = cur?.path?.length ? (mapPos().at || null) : from;
                    if (!here) throw new Error('The party is between places: continue the current route with dm_map travel (no "to"), or set a place first.');
                    const path = mapPath(here, to);
                    if (!path) throw new Error(`No road or trail joins ${mapNode(here).n} and ${mapNode(to).n} on the map. Decide it by the story.`);
                    sc.map = { path, i: 0, mi: 0 };
                }
                const m = sc.map;
                if (!m?.path?.length || m.i >= m.path.length - 1) throw new Error('No route to follow: give "to".');
                if (!(a.watches > 0) && !(a.miles > 0)) throw new Error('Give watches or miles to travel.');
                const r = mapAdvance({ watches: a.watches > 0 ? a.watches : undefined, miles: a.miles > 0 ? a.miles : undefined, pace: a.pace });
                mapApplyScene();
                const w = Math.max(1, Math.ceil(r.used - 1e-6));
                const legsTxt = r.legs.map((l) => `${mapNode(l.a).n} → ${mapNode(l.b).n} (${l.name || l.t}, ${l.t}) ${round1(l.from)}-${round1(l.to)} mi of ${segOf(l.a, l.b).mi}`).join('; ');
                ledger(`Map: travelled ${round1(r.covered)} mi (${w} watches); now ${sc.location}`);
                return `TRAVELLED ${round1(r.covered)} mi in about ${round1(r.used)} watches (${a.pace || 'normal'} pace): ${legsTxt}.\nPoints passed, in order: ${r.passed.length ? r.passed.map((id) => `${mapNode(id).n} (${mapNode(id).lore})`).join(' | ') : 'none (between two places the whole way)'}.\n${mapNowText()}\n${r.arrived ? 'ARRIVED.' : `Still bound for ${mapNode(m.path.at(-1)).n}.`}\nNOW RECORD THE TIME: dm_scene watch +${w}, then dm_encounter check (watches: ${w}, region: ${sc.region}, danger: ${sc.danger}); the encounter, if any, lands in the watch the check names. The scene is now ${sc.location} (Danger ${sc.danger}, ${sc.mode}).`;
            }
            throw new Error('Unknown action.');
        },
    },
];
const TOOL = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

function registerTools() {
    const c = ctx();
    if (typeof c.registerFunctionTool !== 'function') return;
    for (const t of TOOLS) {
        c.registerFunctionTool({
            name: t.name,
            displayName: t.displayName,
            description: t.description,
            parameters: { $schema: 'http://json-schema.org/draft-04/schema#', type: 'object', properties: t.properties, required: t.required },
            action: async (args) => runTool(t, args),
            formatMessage: () => '',
            shouldRegister: () => !!S,
        });
    }
}

/** Run one DM tool call. Errors go back to the DM as the tool's answer, so it can fix the call at once. */
function runTool(t, args) {
    if (S?.meta.opening?.pending) S.meta.opening.pending = false;
    let result;
    try {
        result = t.action(args || {});
    } catch (e) {
        result = `Error: ${e.message}`;
    }
    updateInjections();
    return result;
}

// ---------------------------------------------------------------- popup helpers

function popup(html, opts = {}) {
    const c = ctx();
    return c.callGenericPopup(`<div class="dme-wrap">${html}</div>`, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: 'Close', leftAlign: true, ...opts });
}
const noCampaign = () => popup('<h3>No campaign in this chat</h3><p>Open <b>DM Engine → Setup</b> to start one.</p>');
const pills = (list) => (list.length ? list.map((x) => `<span class="dme-pill">${esc(x)}</span>`).join('') : '<span class="dme-muted">none</span>');

/**
 * A form popup. `html` may contain inputs with data-f="key" and editable tables
 * (<table data-ed="name">, rows <tr data-row>, cells with data-k).
 * Returns { fields, tables } on Save, or null.
 */
async function formPopup(html, { okText = 'Save', wide = true } = {}) {
    const c = ctx();
    let captured = null;
    const result = await c.callGenericPopup(`<div class="dme-wrap dme-form">${html}</div>`, c.POPUP_TYPE.CONFIRM, '', {
        okButton: okText, cancelButton: 'Cancel', wide, large: true, allowVerticalScrolling: true, leftAlign: true,
        onOpen: (p) => {
            p.dlg.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', () => {
                const table = p.dlg.querySelector(`table[data-ed="${btn.getAttribute('data-add')}"]`);
                const row = table.querySelector('tr[data-tpl]').cloneNode(true);
                row.removeAttribute('data-tpl'); row.setAttribute('data-row', ''); row.style.display = '';
                table.querySelector('tbody').appendChild(row);
                bindRow(row);
            }));
            p.dlg.querySelectorAll('tr[data-row]').forEach(bindRow);
        },
        onClosing: (p) => {
            const fields = {};
            p.dlg.querySelectorAll('[data-f]').forEach((el) => { fields[el.getAttribute('data-f')] = readEl(el); });
            const tables = {};
            p.dlg.querySelectorAll('table[data-ed]').forEach((t) => {
                tables[t.getAttribute('data-ed')] = [...t.querySelectorAll('tr[data-row]')].filter((r) => !r.classList.contains('dme-deleted')).map((r) => {
                    const o = {}; r.querySelectorAll('[data-k]').forEach((el) => { o[el.getAttribute('data-k')] = readEl(el); }); return o;
                });
            });
            captured = { fields, tables };
            return true;
        },
    });
    return result === c.POPUP_RESULT.AFFIRMATIVE ? captured : null;
}
function bindRow(row) {
    row.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => row.classList.toggle('dme-deleted')));
}
function readEl(el) {
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'number') return el.value === '' ? 0 : Number(el.value);
    return el.value;
}
function inputFor(col, val) {
    const k = `data-k="${col.k}"`;
    if (col.type === 'check') return `<input type="checkbox" ${k} ${val ? 'checked' : ''}>`;
    if (col.type === 'number') return `<input type="number" ${k} value="${esc(val ?? 0)}" class="text_pole dme-num">`;
    if (col.type === 'select') return `<select ${k} class="text_pole">${col.options.map((o) => `<option ${o === val ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
    return `<input type="text" ${k} value="${esc(val ?? '')}" class="text_pole"${col.list ? ` list="${col.list}"` : ''}>`;
}
function editTable(name, cols, rows, addLabel = '+ Add') {
    const head = `<tr>${cols.map((c) => `<th>${esc(c.label)}</th>`).join('')}<th></th></tr>`;
    const row = (r, tpl = false) => `<tr ${tpl ? 'data-tpl style="display:none"' : 'data-row'}>${cols.map((c) => `<td>${inputFor(c, tpl ? c.def : r[c.k])}</td>`).join('')}<td><span class="menu_button dme-del" data-del title="Delete or restore">🗑</span></td></tr>`;
    return `<table class="dme-edit" data-ed="${name}"><thead>${head}</thead><tbody>${row({}, true)}${rows.map((r) => row(r)).join('')}</tbody></table><div class="menu_button dme-add" data-add="${name}">${esc(addLabel)}</div>`;
}
const field = (label, key, val, type = 'text') => {
    if (type === 'textarea') return `<label class="dme-field"><span>${esc(label)}</span><textarea class="text_pole" rows="3" data-f="${key}">${esc(val)}</textarea></label>`;
    if (type === 'check') return `<label class="dme-field dme-check"><input type="checkbox" data-f="${key}" ${val ? 'checked' : ''}><span>${esc(label)}</span></label>`;
    return `<label class="dme-field"><span>${esc(label)}</span><input class="text_pole${type === 'number' ? ' dme-num' : ''}" type="${type}" data-f="${key}" value="${esc(val ?? '')}"></label>`;
};

async function commitEdit(summary) {
    if (!summary.length) { toast('Nothing changed.'); return; }
    ledger(`Player edit: ${summary.join('; ')}`);
    refreshWorld();
    await postNote(`✏️ <b>Sheet edited:</b> ${esc(summary.join('; '))}`);
}

// ---------------------------------------------------------------- sheet

async function showSheet() {
    if (!S) return noCampaign();
    const pc = S.pc;
    let h = `<h3>${esc(pc.name)}</h3>`;
    h += `<p>HP <b>${pc.hp}/${pc.hpMax}</b>${pc.temp ? ` (+${pc.temp} temp)` : ''} · Conditions: ${esc(pc.conditions.join(', ') || 'none')} · Exhaustion ${pc.exhaustion}</p>`;
    const groups = groupItems();
    for (const w of Object.keys(groups)) {
        h += `<h3>${esc(w)}</h3><table>`;
        for (const it of groups[w]) h += `<tr><td>${it.qty > 1 ? it.qty + '× ' : ''}<b>${esc(it.name)}</b></td><td class="dme-muted">${esc(it.note)}</td></tr>`;
        h += '</table>';
    }
    if (!S.items.length) h += '<p class="dme-muted">No items.</p>';
    h += `<h3>Coin</h3><p>${esc(coinText())}</p>`;
    const m = S.mind;
    if (m.scars.length || m.strain) {
        h += `<h3>Mind</h3><p><span class="dme-pill${m.strain >= 3 ? ' spent' : ''}">Strain ${m.strain}/${m.strainMax}${m.strain >= m.strainMax ? ' · BREAK' : m.strain >= 3 ? ' · frayed' : ''}</span></p>`;
        h += m.scars.map((x) => `<details class="dme-spell"><summary><b>${esc(x.name)}</b> <span class="dme-muted">${esc(x.stage || 'raw')}${x.stage === 'healed' ? '' : ` · mending ${x.mend || 0}/${x.mendMax || 6}`}</span></summary><p><i>Trigger.</i> ${esc(x.trigger)}</p><p><i>Response.</i> ${esc(x.response)}</p>${x.strength ? `<p class="dme-muted">Healed, it becomes: ${esc(x.strength)}</p>` : ''}</details>`).join('');
    }
    if (S.notes.injuries.length) h += `<h3>Lasting injuries</h3><ul>${S.notes.injuries.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
    if (S.notes.debts.length) h += `<h3>Debts, favours, promises</h3><ul>${S.notes.debts.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
    if (S.notes.pursuits.length) h += `<h3>Pursuits</h3><ul>${S.notes.pursuits.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
    const r = await popup(h, { customButtons: [{ text: '✏️ Edit', result: 1001 }] });
    if (r === 1001) await editSheet();
}

async function editSheet() {
    const pc = S.pc;
    const wheres = [...new Set(['worn', 'carried', ...S.items.map((i) => i.where)])];
    let h = '<h3>Health</h3><div class="dme-row">';
    h += field('HP', 'hp', pc.hp, 'number') + field('Max HP', 'hpMax', pc.hpMax, 'number') + field('Temp HP', 'temp', pc.temp, 'number') + field('Exhaustion', 'exhaustion', pc.exhaustion, 'number');
    h += `</div>${field('Conditions (comma-separated)', 'conditions', pc.conditions.join(', '))}`;
    h += `<h3>Items</h3><datalist id="dme_wheres">${wheres.map((w) => `<option value="${esc(w)}">`).join('')}</datalist>`;
    h += editTable('items', [{ k: 'qty', label: 'Qty', type: 'number', def: 1 }, { k: 'name', label: 'Item' }, { k: 'where', label: 'Where', list: 'dme_wheres', def: 'carried' }, { k: 'note', label: 'Note' }], S.items, '+ Add item');
    h += '<h3>Coin</h3><div class="dme-row">' + ['pp', 'gp', 'sp', 'cp'].map((k) => field(k, `coin_${k}`, S.coin[k], 'number')).join('') + '</div>';
    h += `<h3>Mind</h3><div class="dme-row">${field('Strain', 'strain', S.mind.strain, 'number')}${field('Strain max', 'strainMax', S.mind.strainMax, 'number')}</div>`;
    h += editTable('scars', [{ k: 'name', label: 'Scar' }, { k: 'trigger', label: 'Trigger' }, { k: 'response', label: 'Response' }, { k: 'mend', label: 'Mend', type: 'number', def: 0 }, { k: 'mendMax', label: 'of', type: 'number', def: 6 }, { k: 'stage', label: 'Stage', type: 'select', options: ['raw', 'softened', 'healed'], def: 'raw' }, { k: 'strength', label: 'Healed into' }], S.mind.scars, '+ Add scar');
    h += '<h3>Notes (one per line)</h3>';
    h += field('Pursuits', 'pursuits', S.notes.pursuits.join('\n'), 'textarea') + field('Debts, favours, promises', 'debts', S.notes.debts.join('\n'), 'textarea') + field('Lasting injuries', 'injuries', S.notes.injuries.join('\n'), 'textarea');
    const out = await formPopup(h);
    if (!out) return;
    const f = out.fields; const sum = [];
    for (const k of ['hp', 'hpMax', 'temp', 'exhaustion']) if (Number(f[k]) !== pc[k]) { sum.push(`${k} ${pc[k]}→${f[k]}`); pc[k] = Number(f[k]); }
    const conds = asList(f.conditions);
    if (conds.join('|') !== pc.conditions.join('|')) { pc.conditions = conds; sum.push(`conditions: ${conds.join(', ') || 'none'}`); }
    const newItems = out.tables.items.filter((i) => String(i.name).trim()).map((i) => ({ name: i.name.trim(), qty: Math.max(1, Number(i.qty) || 1), where: (i.where || 'carried').trim(), note: i.note || '' }));
    const key = (i) => `${i.qty}|${i.name}|${i.where}|${i.note}`;
    const oldK = S.items.map(key); const newK = newItems.map(key);
    const changed = [...newItems.filter((i) => !oldK.includes(key(i))), ...S.items.filter((i) => !newK.includes(key(i)))].map((i) => i.name);
    if (changed.length || oldK.length !== newK.length) { S.items = newItems; sum.push(`items: ${[...new Set(changed)].join(', ') || 'reordered'}`); }
    for (const k of ['pp', 'gp', 'sp', 'cp']) { const v = Number(f[`coin_${k}`]) || 0; if (v !== S.coin[k]) { sum.push(`${k} ${S.coin[k]}→${v}`); S.coin[k] = v; } }
    for (const k of ['strain', 'strainMax']) { const v = Math.max(0, Number(f[k]) || 0); if (v !== S.mind[k]) { sum.push(`${k} ${S.mind[k]}→${v}`); S.mind[k] = v; } }
    const scars = out.tables.scars.filter((x) => String(x.name).trim()).map((x) => ({ name: x.name.trim(), trigger: x.trigger || '', response: x.response || '', mend: Math.max(0, Number(x.mend) || 0), mendMax: Math.max(1, Number(x.mendMax) || 6), stage: x.stage || 'raw', strength: x.strength || '' }));
    if (JSON.stringify(scars) !== JSON.stringify(S.mind.scars.map((x) => ({ name: x.name, trigger: x.trigger || '', response: x.response || '', mend: x.mend || 0, mendMax: x.mendMax || 6, stage: x.stage || 'raw', strength: x.strength || '' })))) { S.mind.scars = scars; sum.push('scars updated'); }
    for (const k of ['pursuits', 'debts', 'injuries']) {
        const lines = String(f[k] || '').split('\n').map((x) => x.trim()).filter(Boolean);
        if (lines.join('|') !== S.notes[k].join('|')) { S.notes[k] = lines; sum.push(`${k} updated`); }
    }
    await commitEdit(sum);
}

// ---------------------------------------------------------------- spells & uses

function spellDetails(name) {
    const sp = findSpell(name);
    const meta = sp ? `${levelName(sp.l)} ${esc(sp.s)} · ${esc(sp.t)} · ${esc(sp.r)} · ${esc(sp.d)}${sp.conc ? ' · C' : ''}${sp.rit ? ' · Ritual' : ''}` : 'no text on file';
    return `<details class="dme-spell"><summary><b>${esc(cleanSpellName(name))}</b> <span class="dme-muted">${meta}</span></summary>${sp ? `<p>${esc(sp.desc)}</p>${sp.hi ? `<p><i>Higher levels.</i> ${esc(sp.hi)}</p>` : ''}<p class="dme-muted">Components: ${esc(sp.c)}${sp.custom ? ' · your own entry' : ''}</p>` : '<p class="dme-muted">Add its text in Manage spells → ✏️.</p>'}</details>`;
}

async function showSpells() {
    if (!S) return noCampaign();
    const sp = S.spells;
    let h = '<h3>Uses left</h3><p>';
    for (const r of Object.values(S.res)) h += `<span class="dme-pill${r.cur === 0 ? ' spent' : ''}">${esc(r.label)} ${r.cur}/${r.max}</span>`;
    if (!Object.keys(S.res).length) h += '<span class="dme-muted">none</span>';
    h += '</p>';
    const byLevel = (list) => [...list].sort((a, b) => (findSpell(a)?.l ?? 9) - (findSpell(b)?.l ?? 9) || a.localeCompare(b));
    h += `<h3>Prepared (${sp.prepared.length}${sp.prepMax ? '/' + sp.prepMax : ''})</h3>${byLevel(sp.prepared).map(spellDetails).join('') || '<p class="dme-muted">none</p>'}`;
    const rest = sp.book.filter((n) => !sp.prepared.includes(n));
    if (rest.length) h += `<h3>${isBook(sp) ? 'Rest of the spellbook' : 'Can prepare'}</h3>${byLevel(rest).map(spellDetails).join('')}`;
    if (sp.cantrips.length) h += `<h3>Cantrips</h3>${sp.cantrips.map(spellDetails).join('')}`;
    if (sp.innate.length) h += `<h3>Innate</h3>${sp.innate.map(spellDetails).join('')}`;
    const mv = S.maneuvers;
    if (mv.known.length || mv.maxKnown) h += `<h3>Maneuvers (${mv.known.length}${mv.maxKnown ? '/' + mv.maxKnown : ''}) · ${esc(mv.die)}${mv.dc ? ` · DC ${mv.dc}` : ''}</h3>${mv.known.map((n) => `<details class="dme-spell"><summary><b>${esc(n)}</b></summary><p>${esc(maneuverText(n))}</p></details>`).join('') || '<p class="dme-muted">none</p>'}`;
    const r = await popup(h, { customButtons: [{ text: '📚 Manage spells', result: 1001 }, { text: '⚔️ Maneuvers', result: 1003 }, { text: '✏️ Edit uses', result: 1002 }] });
    if (r === 1001) await manageSpells();
    if (r === 1002) await editUses();
    if (r === 1003) await manageManeuvers();
}

async function editUses() {
    const h = '<h3>Uses</h3><p class="dme-muted">Reset: what restores it (short rest, long rest, or none).</p>' + editTable('res', [{ k: 'label', label: 'Name' }, { k: 'cur', label: 'Left', type: 'number', def: 1 }, { k: 'max', label: 'Max', type: 'number', def: 1 }, { k: 'reset', label: 'Reset', type: 'select', options: ['long', 'short', 'none'], def: 'long' }], Object.values(S.res), '+ Add use');
    const out = await formPopup(h);
    if (!out) return;
    const next = {};
    for (const r of out.tables.res) if (String(r.label).trim()) next[norm(r.label)] = { label: r.label.trim(), cur: Math.max(0, Number(r.cur) || 0), max: Math.max(0, Number(r.max) || 0), reset: r.reset };
    const sum = [];
    for (const [k, r] of Object.entries(next)) { const o = S.res[k]; if (!o) sum.push(`+${r.label}`); else if (o.cur !== r.cur || o.max !== r.max || o.reset !== r.reset) sum.push(`${r.label} ${r.cur}/${r.max}`); }
    for (const [k, o] of Object.entries(S.res)) if (!next[k]) sum.push(`-${o.label}`);
    S.res = next;
    await commitEdit(sum);
}

async function manageManeuvers() {
    const mv = S.maneuvers;
    const names = [...new Set([...Object.keys(MANEUVERS), ...Object.keys(mv.custom)])].sort();
    let h = `<h3>Maneuvers</h3><p class="dme-muted">Tick what ${esc(S.pc.name)} knows. Superiority dice themselves are a use (✏️ Edit uses), so rests restore them.</p>`;
    h += `<div class="dme-row">${field('Die', 'die', mv.die)}${field('Save DC', 'dc', mv.dc, 'number')}${field('Max known (0 = no limit)', 'maxKnown', mv.maxKnown, 'number')}</div>`;
    h += names.map((n, i) => `<label class="dme-field dme-check"><input type="checkbox" data-f="m_${i}" ${mv.known.includes(n) ? 'checked' : ''}><span><b>${esc(n)}</b>${mv.custom[n] ? ' (your own)' : ''}: <span class="dme-muted">${esc(maneuverText(n))}</span></span></label>`).join('');
    h += '<h3>Your own maneuvers or house-ruled texts</h3><p class="dme-muted">Same name as a library maneuver = your version replaces its text.</p>';
    h += editTable('custom', [{ k: 'n', label: 'Name' }, { k: 'd', label: 'Rules' }], Object.entries(mv.custom).map(([n, d]) => ({ n, d })), '+ Add maneuver');
    const out = await formPopup(h);
    if (!out) return;
    const f = out.fields; const sum = [];
    const custom = {};
    for (const r of out.tables.custom) if (String(r.n).trim() && String(r.d).trim()) custom[r.n.trim()] = r.d.trim();
    const known = names.filter((n, i) => f[`m_${i}`] && (MANEUVERS[n] || custom[n]));
    for (const n of Object.keys(custom)) if (!names.includes(n)) known.push(n);
    if (known.join('|') !== mv.known.join('|')) sum.push(`maneuvers: ${known.join(', ') || 'none'}`);
    if (JSON.stringify(custom) !== JSON.stringify(mv.custom)) sum.push('maneuver texts edited');
    for (const k of ['die', 'dc', 'maxKnown']) { const v = k === 'die' ? String(f[k] || 'd8').trim() : Number(f[k]) || 0; if (v !== mv[k]) { sum.push(`${k} ${mv[k]}→${v}`); mv[k] = v; } }
    mv.known = known; mv.custom = custom;
    if (mv.maxKnown && known.length > mv.maxKnown) toast(`${known.length} maneuvers known; the max is ${mv.maxKnown}.`, 'warning');
    await commitEdit(sum);
}

/** The spell picker. Edits a draft; Save applies it. */
async function manageSpells(draftIn = null, filters = null) {
    const c = ctx();
    const sp = S.spells;
    const draft = draftIn || { cantrips: [...sp.cantrips], book: [...sp.book], prepared: [...sp.prepared], innate: [...sp.innate], prepMax: sp.prepMax || 0 };
    const flt = filters || { q: '', lvl: '', cls: sp.cls || 'Wizard', mine: (sp.book.length + sp.cantrips.length + sp.innate.length) > 0 };
    const all = () => {
        const m = new Map(LIB);
        for (const [k, v] of Object.entries(sp.custom)) m.set(k, v);
        return [...m.values()].sort((a, b) => a.l - b.l || a.n.localeCompare(b.n));
    };
    const classes = [...new Set([...LIB.values()].flatMap((s) => s.cl || []))].sort();
    const has = (list, n) => list.some((x) => norm(x) === norm(n));
    const toggle = (list, n, on) => { const i = list.findIndex((x) => norm(x) === norm(n)); if (on && i < 0) list.push(n); if (!on && i >= 0) list.splice(i, 1); };
    let editTarget = null;
    const html = `<div class="dme-wrap dme-form"><h3>Manage spells</h3>
        <div class="dme-row">
          <input class="text_pole" id="dme_sp_q" placeholder="Search…" value="${esc(flt.q)}">
          <select class="text_pole" id="dme_sp_lvl"><option value="">Any level</option><option value="0">Cantrip</option>${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((l) => `<option value="${l}" ${String(l) === flt.lvl ? 'selected' : ''}>${levelName(l)}</option>`).join('')}</select>
          <select class="text_pole" id="dme_sp_cls"><option value="">Any class</option><option value="__custom" ${flt.cls === '__custom' ? 'selected' : ''}>My own entries</option>${classes.map((x) => `<option ${x === flt.cls ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>
        </div>
        <label class="dme-toggle"><input type="checkbox" id="dme_sp_mine" ${flt.mine ? 'checked' : ''}> <b>Only spells ${esc(S.pc.name)} knows</b> <span class="dme-muted">(untick to browse the library and learn new ones)</span></label>
        <div class="dme-row">${field('Max prepared (0 = no limit)', 'prepMax', draft.prepMax, 'number')}<span class="dme-muted" id="dme_sp_count"></span></div>
        <p class="dme-muted">Known = in the spellbook, or on the class list she can prepare from (for cantrips: known). Prepared needs Known. Innate = cast without slots. ✏️ edits a spell's rules: on a library spell it makes your own house-ruled version, which the DM uses instead.</p>
        <div id="dme_sp_list" class="dme-splist"></div></div>`;
    const result = await c.callGenericPopup(html, c.POPUP_TYPE.CONFIRM, '', {
        okButton: 'Save', cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true,
        customButtons: [{ text: '+ New custom spell', result: 1001 }],
        onOpen: (p) => {
            const q = p.dlg.querySelector('#dme_sp_q'); const lv = p.dlg.querySelector('#dme_sp_lvl'); const cl = p.dlg.querySelector('#dme_sp_cls'); const mine = p.dlg.querySelector('#dme_sp_mine');
            const list = p.dlg.querySelector('#dme_sp_list'); const count = p.dlg.querySelector('#dme_sp_count');
            const render = () => {
                flt.q = q.value; flt.lvl = lv.value; flt.cls = cl.value; flt.mine = mine.checked;
                cl.disabled = flt.mine;
                const qq = norm(q.value);
                const isMine = (s) => has(draft.book, s.n) || has(draft.cantrips, s.n) || has(draft.innate, s.n);
                const rows = all().filter((s) => (!qq || norm(s.n).includes(qq)) && (flt.lvl === '' || String(s.l) === flt.lvl)
                    && (flt.mine ? isMine(s) : (flt.cls === '' || (flt.cls === '__custom' ? s.custom : (s.custom || (s.cl || []).includes(flt.cls))))))
                    .sort((a, b) => flt.mine ? (Number(has(draft.prepared, b.n)) - Number(has(draft.prepared, a.n)) || a.l - b.l || a.n.localeCompare(b.n)) : 0).slice(0, 250);
                list.innerHTML = rows.map((s) => {
                    const known = s.l === 0 ? has(draft.cantrips, s.n) : has(draft.book, s.n);
                    return `<div class="dme-sprow" data-n="${esc(s.n)}">
                      <label><input type="checkbox" data-t="known" ${known ? 'checked' : ''}> Known</label>
                      ${s.l === 0 ? '<span class="dme-pad"></span>' : `<label><input type="checkbox" data-t="prep" ${has(draft.prepared, s.n) ? 'checked' : ''} ${known ? '' : 'disabled'}> Prepared</label>`}
                      <label><input type="checkbox" data-t="innate" ${has(draft.innate, s.n) ? 'checked' : ''}> Innate</label>
                      <span class="menu_button dme-mini" data-edit title="Edit this spell's rules">✏️</span>
                      <details><summary><b>${esc(s.n)}</b> <span class="dme-muted">${levelName(s.l)} ${esc(s.s)}${s.rit ? ' · Ritual' : ''}${s.custom ? ' · your own' : ''}</span></summary><p>${esc(s.desc)}</p>${s.hi ? `<p><i>Higher levels.</i> ${esc(s.hi)}</p>` : ''}</details></div>`;
                }).join('') || '<p class="dme-muted">No spells match.</p>';
                count.textContent = `Known: ${draft.book.length} spells, ${draft.cantrips.length} cantrips · Prepared: ${draft.prepared.length}${draft.prepMax ? '/' + draft.prepMax : ''}`;
            };
            list.addEventListener('change', (e) => {
                const el = e.target; const row = el.closest('.dme-sprow'); if (!row) return;
                const n = row.getAttribute('data-n'); const s = all().find((x) => x.n === n); const t = el.getAttribute('data-t');
                if (t === 'known') { toggle(s.l === 0 ? draft.cantrips : draft.book, n, el.checked); if (!el.checked) toggle(draft.prepared, n, false); }
                if (t === 'prep') toggle(draft.prepared, n, el.checked);
                if (t === 'innate') toggle(draft.innate, n, el.checked);
                render();
            });
            list.addEventListener('click', (e) => {
                const b = e.target.closest('[data-edit]'); if (!b) return;
                editTarget = b.closest('.dme-sprow').getAttribute('data-n');
                draft.prepMax = Number(p.dlg.querySelector('[data-f="prepMax"]').value) || 0;
                p.complete(1002);
            });
            [q, lv, cl].forEach((el) => el.addEventListener('input', render));
            mine.addEventListener('change', render);
            render();
        },
        onClosing: (p) => { draft.prepMax = Number(p.dlg.querySelector('[data-f="prepMax"]').value) || 0; return true; },
    });
    if (result === 1001) { await editSpellRules(null); return manageSpells(draft, flt); }
    if (result === 1002 && editTarget) { await editSpellRules(editTarget, draft); return manageSpells(draft, flt); }
    if (result !== c.POPUP_RESULT.AFFIRMATIVE) return;
    const sum = [];
    const diff = (label, a, b) => { const plus = b.filter((x) => !a.includes(x)); const minus = a.filter((x) => !b.includes(x)); if (plus.length) sum.push(`${label} +${plus.join(', +')}`); if (minus.length) sum.push(`${label} -${minus.join(', -')}`); };
    diff('cantrips', sp.cantrips, draft.cantrips); diff('spellbook', sp.book, draft.book); diff('prepared', sp.prepared, draft.prepared); diff('innate', sp.innate, draft.innate);
    if (draft.prepMax !== (sp.prepMax || 0)) sum.push(`max prepared ${draft.prepMax}`);
    Object.assign(sp, draft);
    await commitEdit(sum);
}

/**
 * Create or edit a spell's rules. On a library spell, saving makes a house-ruled
 * copy that overrides it. On your own entry you can also delete it (or, for an
 * override, go back to the library text).
 */
async function editSpellRules(name, draft = null) {
    const c = ctx();
    const cur = name ? findSpell(name) : null;
    const isOwn = !!cur?.custom;
    const lib = name ? LIB.get(spellKey(name)) : null;
    const v = cur || { n: '', l: 1, s: '', t: 'Action', r: '', c: 'V, S', d: 'Instantaneous', conc: false, rit: false, desc: '', hi: '' };
    let h = `<h3>${name ? `Edit: ${esc(v.n)}` : 'New custom spell'}</h3>`;
    h += `<p class="dme-muted">${!name ? 'For homebrew, or spells from books outside the free 2024 rules (SRD 5.2).' : isOwn ? (lib ? 'This is your house-ruled version of a library spell.' : 'This is your own entry.') : 'Saving makes your own house-ruled version. The library text stays underneath; you can go back to it later.'}</p>`;
    h += '<div class="dme-row">' + field('Name', 'n', v.n) + field('Level (0 = cantrip)', 'l', v.l, 'number') + field('School', 's', v.s) + '</div>';
    h += '<div class="dme-row">' + field('Casting time', 't', v.t) + field('Range', 'r', v.r) + field('Components', 'c', v.c) + field('Duration', 'd', v.d) + '</div>';
    h += '<div class="dme-row">' + field('Concentration', 'conc', v.conc, 'check') + field('Ritual', 'rit', v.rit, 'check') + '</div>';
    h += field('What it does', 'desc', v.desc, 'textarea') + field('At higher levels', 'hi', v.hi || '', 'textarea');
    let captured = null;
    const buttons = isOwn ? [{ text: lib ? '↩ Back to library text' : '🗑 Delete this spell', result: 1001 }] : [];
    const r = await c.callGenericPopup(`<div class="dme-wrap dme-form">${h}</div>`, c.POPUP_TYPE.CONFIRM, '', {
        okButton: 'Save', cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true, customButtons: buttons,
        onClosing: (p) => { captured = {}; p.dlg.querySelectorAll('[data-f]').forEach((el) => { captured[el.getAttribute('data-f')] = readEl(el); }); return true; },
    });
    const sp = S.spells;
    if (r === 1001 && isOwn) {
        delete sp.custom[spellKey(v.n)];
        if (!lib) for (const list of [sp.cantrips, sp.book, sp.prepared, sp.innate, ...(draft ? [draft.cantrips, draft.book, draft.prepared, draft.innate] : [])]) { const i = list.findIndex((x) => norm(x) === norm(v.n)); if (i >= 0) list.splice(i, 1); }
        await commitEdit([lib ? `${v.n}: back to the library text` : `custom spell deleted: ${v.n}`]);
        return;
    }
    if (r !== c.POPUP_RESULT.AFFIRMATIVE || !captured || !String(captured.n).trim()) return;
    const entry = makeCustom(captured);
    const oldKey = name ? spellKey(v.n) : null;
    if (oldKey && oldKey !== spellKey(entry.n) && isOwn) {
        delete sp.custom[oldKey];
        for (const list of [sp.cantrips, sp.book, sp.prepared, sp.innate, ...(draft ? [draft.cantrips, draft.book, draft.prepared, draft.innate] : [])]) { const i = list.findIndex((x) => norm(x) === norm(v.n)); if (i >= 0) list[i] = entry.n; }
    }
    sp.custom[spellKey(entry.n)] = entry;
    await commitEdit([`${name ? 'spell rules edited' : 'custom spell added'}: ${entry.n}`]);
}

// ---------------------------------------------------------------- rolls: the 🎲 popup and the roll sheet (0.11)

function rollTargetsForSelect() {
    const rs = S.rs; const o = [];
    o.push(['Skills', [...new Set([...Object.keys(rs.skills), ...Object.keys(SKILL_ABIL)])].sort().map((k) => [`check|${k}`, `${k} ${sgn(rollTargetSafe('check', k)?.mod ?? 0)}`])]);
    o.push(['Saves', ABIL.map((a) => [`save|${a}`, `${a} save ${sgn(rs.saves[a] ?? rs.abil[a] ?? 0)}`])]);
    o.push(['Ability checks', ABIL.map((a) => [`check|${a}`, `${a} ${sgn(rs.abil[a] ?? 0)}`])]);
    if (Object.keys(rs.tools).length) o.push(['Tools', Object.entries(rs.tools).map(([k, v]) => [`check|${k}`, `${k} ${sgn(v)}`])]);
    if (rs.attacks.length) o.push(['Attacks', rs.attacks.map((x) => [`attack|${x.name}`, `${x.name} ${sgn(x.bonus)} (${x.dmg}${x.sneak && rs.sneak ? ` + Sneak ${rs.sneak}` : ''})`])]);
    o.push(['Other', [['initiative|Initiative', `Initiative ${sgn(rs.init)}`]]]);
    return o;
}
function rollTargetSafe(kind, name) { try { return rollTarget(kind, name); } catch { return null; } }

async function showRolls() {
    if (!S) return noCampaign();
    const c = ctx();
    if (!S.rs) {
        const r = await popup('<h3>🎲 Rolls</h3><p>This campaign has no roll sheet yet. The roll sheet holds your bonuses and attacks, so the engine can make your rolls for you and lock them.</p><p class="dme-muted">Load it from the campaign\'s preset if it has one, or make it by hand (or have the AI read your persona).</p>', { customButtons: [{ text: '📦 Load from preset', result: 1001 }, { text: '✏️ Make roll sheet', result: 1002 }] });
        if (r === 1001) return loadRollsFromPreset();
        if (r === 1002) return editRollSheet();
        return;
    }
    const lk = findRes(S.rs.luckyRes || 'Lucky');
    const luck = lk ? S.res[lk].cur : 0;
    const id = `dme_roll_${Date.now()}`;
    let h = `<h3>🎲 Rolls</h3><div id="${id}">`;
    const foeOpts = (sel, weapon = '') => {
        const wAt = S.rs.attacks.find((x) => norm(x.name) === norm(weapon));
        const ranged = wAt ? (MELEE_RANGED.test(`${wAt.name} ${wAt.note || ''}`) || wAt.ranged) : false;
        const list = livingFoes().filter((f) => ranged || !bm() || canStrike(S.pc.name, f.name));
        if (!list.length) return '<option value="">— nobody within reach: move first —</option>';
        return list.map((f) => `<option value="${esc(f.name)}" ${norm(sel) === norm(f.name) ? 'selected' : ''}>${esc(f.name)} (${foeState(f)}${f.conditions ? `, ${esc(f.conditions)}` : ''}${bm() ? `, ${distFt(S.pc.name, f.name)} ft` : ''})</option>`).join('');
    };
    const incoming = S.combat?.incoming || [];
    if (incoming.length) {
        h += '<h4>⚠️ Coming at you</h4>';
        for (const inc of incoming) {
            const rx = reactionsFor(inc);
            const base = inc.kind === 'hit' ? 'Take it' : inc.attack || !inc.sp?.save ? 'Let it land' : `Roll the ${inc.sp.save} save (DC ${inc.dc})`;
            h += `<div class="dme-req"><div>${esc(inc.kind === 'hit' ? `${inc.from}'s ${inc.crit ? 'critical ' : ''}hit: ${inc.dmg}${inc.type ? ' ' + inc.type : ''} damage` : inc.text)}</div><div class="dme-row">${rx.map((r) => `<div class="menu_button" data-inc="${esc(inc.id)}" data-rx="${esc(r.name)}">🛡️ ${esc(r.name)}${r.kind === 'halve' ? ' (half damage)' : r.kind === 'ac' ? ` (+${r.value} AC)` : r.kind === 'reduce' ? ` (−${esc(r.dice)})` : ''}</div>`).join('')}<div class="menu_button" data-inc="${esc(inc.id)}" data-rx="${inc.kind === 'hit' || inc.attack ? 'take' : 'save'}">${esc(base)}</div></div>${reactionUsed() ? '<span class="dme-muted">Your reaction is spent this round.</span>' : ''}</div>`;
        }
    }
    if (S.combat?.offers?.length && !reactionUsed()) {
        h += '<h4>⚔️ Opportunity attack</h4>';
        for (const o of S.combat.offers) h += `<div class="dme-req"><span>${esc(o.foe)} is leaving your reach.</span> <select class="text_pole" data-ow="${esc(o.id)}">${S.rs.attacks.filter((x) => rowOn({ item: x.item })).map((x) => `<option>${esc(x.name)}</option>`).join('')}</select> <div class="menu_button" data-op="${esc(o.id)}">⚔️ Strike</div> <div class="menu_button" data-op="${esc(o.id)}" data-skip>Let it go</div></div>`;
    }
    if (bm() && S.pc.hp > 0) {
        const t = turnOf(S.pc.name); const left = speedOf(S.pc.name) * (t.dash ? 2 : 1) - t.moved;
        const dests = [...livingFoes().filter((f) => !canStrike(S.pc.name, f.name)).map((f) => [f.name, `next to ${f.name} (${distFt(S.pc.name, f.name)} ft)`]), ...bm().features.map((f) => [f.name, `to the ${f.name}`])];
        h += `<h4>🏃 Move <span class="dme-muted">(${S.pc.name} at ${sq(S.pc.name)}; ${Math.max(0, left)} ft left)</span></h4><div class="dme-row"><select class="text_pole" data-o="moveto"><option value="">— stay —</option>${dests.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select><label class="dme-field dme-check"><input type="checkbox" data-o="dash"><span>Dash</span></label><label class="dme-field dme-check"><input type="checkbox" data-o="disengage"><span>Disengage</span></label><div class="menu_button" data-move>🏃 Move</div><div class="menu_button" data-map>🗺️ Map</div></div><p class="dme-muted">Dash or Disengage uses your bonus action: one attack fewer. Leaving a foe's reach without Disengage draws its opportunity attack.</p>`;
    }
    if (S.pending.length) {
        h += '<h4>The DM asks for</h4>';
        for (const p of S.pending) {
            const t = rollTargetSafe(p.kind, p.kind === 'initiative' ? 'init' : p.name);
            let tg = '';
            if (p.kind === 'attack' && S.combat && livingFoes().length) {
                const n = Math.max(1, Math.min(4, p.count || 1));
                tg = '<div class="dme-row">' + Array.from({ length: n }, (_, i) => `<label class="dme-field"><span>Attack ${i + 1} target</span><select class="text_pole" data-tg="${esc(p.id)}">${foeOpts(p.targets?.[i] || p.target || '', p.name)}</select></label>`).join('') + '</div>';
            }
            h += `<div class="dme-req"><div class="menu_button dme-rollbtn" data-pid="${esc(p.id)}">🎲 ${esc(pendingText(p))}</div>${t ? `<span class="dme-muted">${sgn(t.mod)}${p.reason ? ' · ' + esc(p.reason) : ''}</span>` : ''}${tg}</div>`;
        }
    } else if (!incoming.length) h += '<p class="dme-muted">The DM hasn\'t asked for a roll. You can still roll something below; the DM sees it marked as yours.</p>';
    const draft = String(document.getElementById('send_textarea')?.value || '');
    h += `<label class="dme-field"><span>What she does or says (sent to the DM with the roll; optional)</span><textarea class="text_pole" rows="2" data-o="msg" placeholder="e.g. She slips past the boy and heads for the stair.">${esc(draft)}</textarea></label>`;
    h += `<label class="dme-field dme-check"><input type="checkbox" data-o="autosend" ${autoSendOn() ? 'checked' : ''}><span>Send to the DM after rolling (no need to type "roll is in")</span></label>`;
    h += '<h4>Options</h4><div class="dme-row">';
    h += `<label class="dme-field dme-check"><input type="checkbox" data-o="lucky" ${luck ? '' : 'disabled'}><span>Spend a Luck Point: advantage (${luck} left)</span></label>`;
    h += `<label class="dme-field"><span>Add to the roll (Guidance 1d4, a maneuver die…)</span><input class="text_pole" data-o="extra" list="dme-extras" placeholder="name it: Guidance 1d4"><datalist id="dme-extras"><option value="Guidance 1d4"><option value="Bless 1d4"><option value="Bane -1d4"><option value="Bardic Inspiration 1d6"></datalist></label>`;
    h += '</div><div class="dme-row">';
    h += `<label class="dme-field"><span>Add to damage (a maneuver die…)</span><input class="text_pole" data-o="dmgExtra" placeholder="name it: Precision 1d8"></label>`;
    h += `<label class="dme-field"><span>Sneak Attack dice spent on Cunning Strike</span><input class="text_pole dme-num" type="number" min="0" max="10" data-o="cs" value="0"></label>`;
    h += '</div>';
    if (S.combat) h += '<div class="dme-row"><label class="dme-field dme-check"><input type="checkbox" data-o="ally"><span>An ally is next to my target (Sneak Attack without advantage)</span></label><label class="dme-field dme-check"><input type="checkbox" data-o="ko"><span>Knock out instead of kill (melee)</span></label></div>';
    h += S.pending.length ? '<details class="dme-free"><summary>Roll something else (unasked)</summary><div class="dme-row">' : '<h4>Roll something unasked</h4><div class="dme-row">';
    h += `<select class="text_pole" data-o="what"><option value="">— choose what to roll —</option>${rollTargetsForSelect().map(([g, opts]) => `<optgroup label="${esc(g)}">${opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</optgroup>`).join('')}</select>`;
    h += '<select class="text_pole" data-o="adv"><option value="none">straight</option><option value="advantage">advantage (you claim it)</option><option value="disadvantage">disadvantage</option></select>';
    h += '<input class="text_pole dme-num" type="number" min="1" max="4" value="1" data-o="count" title="Attacks">';
    if (S.combat && livingFoes().length) h += `<select class="text_pole" data-o="target" title="Target (attacks)"><option value="">— target (attacks) —</option>${foeOpts('')}</select>`;
    else h += '<label class="dme-field dme-check"><input type="checkbox" data-o="sneak"><span>Ally next to the target (Sneak Attack)</span></label>';
    h += `<div class="menu_button" data-free>🎲 Roll</div></div>${S.pending.length ? '</details>' : ''}`;
    const recent = [...S.rolls].reverse().slice(0, 6);
    if (recent.length) h += `<h4>Recent rolls</h4><ul>${recent.map((r) => `<li>${r.fresh ? '<b>new</b> ' : ''}${esc(rollText(r, true))}</li>`).join('')}</ul>`;
    h += `<label class="dme-field dme-check"><input type="checkbox" data-o="allowTyped" ${S.meta.allowTyped ? 'checked' : ''}><span>Let the DM accept totals I type (from another roller). Off = only engine rolls count.</span></label>`;
    h += '</div>';
    let action = null;
    let typedChanged = false;
    const readOpts = (dlg) => {
        const v = (k) => dlg.querySelector(`[data-o="${k}"]`);
        return { moveto: v('moveto')?.value || '', dash: !!v('dash')?.checked, disengage: !!v('disengage')?.checked, lucky: !!v('lucky')?.checked, extra: v('extra')?.value.trim(), dmgExtra: v('dmgExtra')?.value.trim(), cs: Number(v('cs')?.value) || 0, sneak: !!v('sneak')?.checked || !!v('ally')?.checked, ally: !!v('ally')?.checked, ko: !!v('ko')?.checked, target: v('target')?.value || '', what: v('what')?.value, adv: v('adv')?.value, count: Number(v('count')?.value) || 1, allowTyped: !!v('allowTyped')?.checked, msg: v('msg')?.value ?? '', autosend: !!v('autosend')?.checked };
    };
    const r = await c.callGenericPopup(`<div class="dme-wrap dme-form">${h}</div>`, c.POPUP_TYPE.TEXT, '', {
        wide: true, large: true, allowVerticalScrolling: true, leftAlign: true, okButton: 'Close', customButtons: [{ text: '✏️ Roll sheet', result: 1001 }],
        onOpen: (pp) => {
            const root = pp.dlg.querySelector(`#${id}`);
            root.addEventListener('click', (e) => {
                const b = e.target.closest('[data-pid],[data-free],[data-inc],[data-move],[data-map],[data-op]');
                if (!b) return;
                if (b.hasAttribute('data-map')) { action = { map: true }; pp.complete(4001); return; }
                if (b.hasAttribute('data-move')) { const o = readOpts(pp.dlg); if (!o.moveto) { toast('Choose where to move.', 'warning'); return; } action = { move: true, o }; pp.complete(4001); return; }
                if (b.hasAttribute('data-op')) { const id0 = b.getAttribute('data-op'); action = { op: id0, skip: b.hasAttribute('data-skip'), weapon: pp.dlg.querySelector(`[data-ow="${id0}"]`)?.value, o: readOpts(pp.dlg) }; pp.complete(4001); return; }
                if (b.hasAttribute('data-inc')) { action = { inc: b.getAttribute('data-inc'), rx: b.getAttribute('data-rx'), o: readOpts(pp.dlg) }; pp.complete(4001); return; }
                if (b.hasAttribute('data-free') && !pp.dlg.querySelector('[data-o="what"]')?.value) { toast('Choose what to roll first.', 'warning'); return; }
                if (b.hasAttribute('data-free') && S.combat && livingFoes().length && /^attack\|/.test(pp.dlg.querySelector('[data-o="what"]').value) && !pp.dlg.querySelector('[data-o="target"]')?.value) { toast('Pick a target for the attack.', 'warning'); return; }
                const pid = b.getAttribute('data-pid');
                const o = readOpts(pp.dlg);
                o.targets = pid ? [...pp.dlg.querySelectorAll(`[data-tg="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(pid) : pid}"]`)].map((x) => x.value) : (o.target ? [o.target] : []);
                action = { pid, free: b.hasAttribute('data-free'), o };
                pp.complete(4001);
            });
        },
        onClosing: (pp) => { const o = readOpts(pp.dlg); setAutoSend(o.autosend); if (o.allowTyped !== !!S.meta.allowTyped) { S.meta.allowTyped = o.allowTyped; typedChanged = true; } return true; },
    });
    if (r === 1001) return editRollSheet();
    if (typedChanged) { ledger(`Typed totals ${S.meta.allowTyped ? 'allowed' : 'not allowed'}`); await postNote(`⚙️ Typed totals are ${S.meta.allowTyped ? 'now accepted as unverified' : 'no longer accepted: only engine rolls count'}.`); }
    if (!action) return;
    if (action.map) return showBattleMap().then(() => showRolls());
    if (action.move) {
        try { const txt = movePC(action.o.moveto, { dash: action.o.dash, disengage: action.o.disengage }); await postNote(`🏃 ${esc(txt).replace(/\n/g, '<br>')}`); } catch (e) { toast(e.message, 'error'); }
        setSendDraft(action.o.msg); return showRolls();
    }
    if (action.op) {
        const o = (S.combat?.offers || []).find((x) => x.id === action.op);
        S.combat.offers = (S.combat.offers || []).filter((x) => x.id !== action.op);
        if (o && !action.skip) {
            try {
                const rec = performRoll({ kind: 'attack', name: action.weapon, count: 1, reason: `opportunity attack on ${o.foe}` }, { targets: [o.foe], opportunity: true });
                await postNote(`⚔️ ${esc(rollText(rec, true))}`);
            } catch (e) { toast(e.message, 'error'); }
        }
        return showRolls();
    }
    if (action.inc) {
        try {
            const txt = answerIncoming(action.inc, action.rx);
            await postNote(`🛡️ ${esc(txt).replace(/\n/g, '<br>')}`);
            if (S.combat?.incoming?.length || S.pending.length) { setSendDraft(action.o.msg); return showRolls(); }
            if (action.o.autosend) await sendToDm(action.o.msg); else setSendDraft(action.o.msg);
        } catch (e) { toast(e.message, 'error'); }
        return;
    }
    try {
        let req;
        if (action.pid) req = { ...(S.pending.find((p) => p.id === action.pid) || {}) };
        else { const [kind, ...rest] = String(action.o.what).split('|'); req = { kind, name: rest.join('|'), adv: action.o.adv, count: action.o.count }; }
        if (!req.kind) throw new Error('That request is gone.');
        const rec = performRoll(req, action.o);
        if (rec.locked) {
            // Already rolled: rolls are locked. If the note was deleted, bring the same result back.
            const inState = S.rolls.some((x) => x.key === rec.key);
            if (!inState) { delete rec.locked; acceptRoll(rec); await postNote(`🔒 <b>Locked roll</b> (already made; rolls are never made twice): ${esc(rollText(rec, true))}`); }
            else toast(`Already rolled, and rolls are locked: ${rollText(rec, true)}`, 'warning');
            return;
        }
        await postNote(`🎲 ${esc(rollText(rec, true))}`);
        // More rolls asked for: go straight to the next one, carrying the message along.
        if (S.pending.length) { setSendDraft(action.o.msg); return showRolls(); }
        if (action.o.autosend) await sendToDm(action.o.msg);
        else setSendDraft(action.o.msg);
    } catch (e) { toast(e.message, 'error'); }
}

const autoSendOn = () => { try { return localStorage.getItem('dme_autosend') !== '0'; } catch { return true; } };
const setAutoSend = (on) => { try { localStorage.setItem('dme_autosend', on ? '1' : '0'); } catch { /* storage off */ } };
function setSendDraft(text) {
    const ta = document.getElementById('send_textarea');
    if (ta && text !== undefined) { ta.value = text; ta.dispatchEvent(new Event('input', { bubbles: true })); }
}
/** Send the player's message (or a bare 🎲) through SillyTavern's own send button, so the DM answers the roll. */
async function sendToDm(text) {
    const ta = document.getElementById('send_textarea');
    const btn = document.getElementById('send_but');
    if (!ta || !btn) return;
    setSendDraft(String(text || '').trim() || '🎲');
    await new Promise((r) => setTimeout(r, 50));
    btn.click();
}

async function editRollSheet(draftIn = null) {
    const rs = normRollSheet(draftIn || S.rs || {});
    let h = '<h3>✏️ Roll sheet</h3><p class="dme-muted">The numbers the engine rolls with. Totals already include proficiency, expertise and magic. "Applies to" for advantage rows: a skill (Stealth), save:DEX, check:DEX, attack:Pow-Pow, attacks (all), or init.</p>';
    h += '<div class="dme-row">' + field('Armour Class', 'ac', rs.ac, 'number') + field('Speed (ft)', 'speed', rs.speed || 30, 'number') + field('Attacks per turn (0 = no limit)', 'maxAttacks', rs.maxAttacks, 'number') + field('Resists (damage types, comma)', 'resist', rs.resist.join(', ')) + '</div>';
    h += '<div class="dme-row">' + field('Initiative bonus', 'init', rs.init, 'number') + field('Sneak Attack dice (e.g. 3d6, blank if none)', 'sneak', rs.sneak) + field('Crits on (natural)', 'critMin', rs.critMin, 'number') + field('Lucky use name', 'luckyRes', rs.luckyRes) + '</div>';
    h += field('Elven Accuracy: with advantage on a DEX, INT, WIS or CHA attack, roll three d20s', 'elvenAccuracy', rs.elvenAccuracy, 'check');
    h += '<h3>Ability modifiers</h3>' + editTable('abil', [{ k: 'k', label: 'Ability' }, { k: 'v', label: 'Mod', type: 'number', def: 0 }], ABIL.map((a) => ({ k: a, v: rs.abil[a] ?? 0 })), '+ Add');
    h += '<h3>Saves</h3>' + editTable('saves', [{ k: 'k', label: 'Save' }, { k: 'v', label: 'Bonus', type: 'number', def: 0 }], ABIL.map((a) => ({ k: a, v: rs.saves[a] ?? rs.abil[a] ?? 0 })), '+ Add');
    h += '<h3>Skills <span class="dme-muted">(any skill not listed rolls with its ability modifier)</span></h3>' + editTable('skills', [{ k: 'k', label: 'Skill' }, { k: 'v', label: 'Bonus', type: 'number', def: 0 }], Object.entries(rs.skills).map(([k, v]) => ({ k, v })), '+ Add skill');
    h += '<h3>Tools</h3>' + editTable('tools', [{ k: 'k', label: 'Tool' }, { k: 'v', label: 'Bonus', type: 'number', def: 0 }], Object.entries(rs.tools).map(([k, v]) => ({ k, v })), '+ Add tool');
    h += '<h3>Passives</h3>' + editTable('passive', [{ k: 'k', label: 'Passive' }, { k: 'v', label: 'Value', type: 'number', def: 10 }], Object.entries(rs.passive).map(([k, v]) => ({ k, v })), '+ Add passive');
    h += '<h3>Attacks</h3>' + editTable('attacks', [{ k: 'name', label: 'Attack' }, { k: 'bonus', label: 'To hit', type: 'number', def: 0 }, { k: 'ability', label: 'Ability', type: 'select', options: ABIL, def: 'DEX' }, { k: 'dmg', label: 'Damage', def: '1d6' }, { k: 'type', label: 'Type' }, { k: 'sneak', label: 'Sneak', type: 'check' }, { k: 'item', label: 'Needs item' }, { k: 'mastery', label: 'Mastery (vex…)' }, { k: 'onHit', label: 'On hit (prone)' }], rs.attacks, '+ Add attack');
    h += '<h3>Always advantage on</h3>' + editTable('autoAdv', [{ k: 'on', label: 'Applies to' }, { k: 'why', label: 'Why' }, { k: 'item', label: 'Only with item' }], rs.autoAdv, '+ Add');
    h += '<h3>Always disadvantage on</h3>' + editTable('autoDis', [{ k: 'on', label: 'Applies to' }, { k: 'why', label: 'Why' }, { k: 'item', label: 'Only with item' }], rs.autoDis, '+ Add');
    h += '<h3>Others have disadvantage against her</h3><p class="dme-muted">Their roll (Perception, attacks) when it is against her: e.g. Perception, Cloak of Elvenkind.</p>' + editTable('againstMe', [{ k: 'on', label: 'Their roll' }, { k: 'why', label: 'Why' }, { k: 'item', label: 'Only with item' }], rs.againstMe, '+ Add');
    const c = ctx();
    let captured = null;
    const r = await c.callGenericPopup(`<div class="dme-wrap dme-form">${h}</div>`, c.POPUP_TYPE.CONFIRM, '', {
        okButton: 'Save', cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true,
        customButtons: [{ text: '🧠 Read my persona (AI)', result: 1001 }, { text: '📦 Load from preset', result: 1002 }],
        onOpen: (p) => {
            p.dlg.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', () => {
                const table = p.dlg.querySelector(`table[data-ed="${btn.getAttribute('data-add')}"]`);
                const row = table.querySelector('tr[data-tpl]').cloneNode(true);
                row.removeAttribute('data-tpl'); row.setAttribute('data-row', ''); row.style.display = '';
                table.querySelector('tbody').appendChild(row); bindRow(row);
            }));
            p.dlg.querySelectorAll('tr[data-row]').forEach(bindRow);
        },
        onClosing: (p) => {
            const fields = {}; p.dlg.querySelectorAll('[data-f]').forEach((el) => { fields[el.getAttribute('data-f')] = readEl(el); });
            const tables = {};
            p.dlg.querySelectorAll('table[data-ed]').forEach((t) => { tables[t.getAttribute('data-ed')] = [...t.querySelectorAll('tr[data-row]')].filter((x) => !x.classList.contains('dme-deleted')).map((x) => { const o = {}; x.querySelectorAll('[data-k]').forEach((el) => { o[el.getAttribute('data-k')] = readEl(el); }); return o; }); });
            captured = { fields, tables }; return true;
        },
    });
    if (r === 1001) return rollSheetFromPersona();
    if (r === 1002) return loadRollsFromPreset();
    if (r !== c.POPUP_RESULT.AFFIRMATIVE || !captured) return;
    const f = captured.fields; const t = captured.tables;
    const kv = (rows) => Object.fromEntries((rows || []).filter((x) => String(x.k).trim()).map((x) => [String(x.k).trim(), Number(x.v) || 0]));
    const next = normRollSheet({
        ac: f.ac, resist: f.resist, reactions: S.rs?.reactions || [], speed: f.speed, maxAttacks: f.maxAttacks, bonusAttack: S.rs?.bonusAttack,
        init: f.init, sneak: f.sneak, critMin: f.critMin, luckyRes: f.luckyRes, elvenAccuracy: f.elvenAccuracy,
        abil: Object.fromEntries(Object.entries(kv(t.abil)).map(([k, v]) => [abilKey(k) || k.toUpperCase(), v])),
        saves: Object.fromEntries(Object.entries(kv(t.saves)).map(([k, v]) => [abilKey(k) || k.toUpperCase(), v])),
        skills: kv(t.skills), tools: kv(t.tools), passive: kv(t.passive), attacks: t.attacks, autoAdv: t.autoAdv, autoDis: t.autoDis, againstMe: t.againstMe,
    });
    const changed = JSON.stringify(next) !== JSON.stringify(S.rs);
    S.rs = next;
    await commitEdit(changed ? ['roll sheet updated'] : []);
}

async function rollSheetFromPersona() {
    const c = ctx();
    const persona = c.powerUserSettings?.persona_description || '';
    if (!persona) return toast('No persona found to read.', 'warning');
    if (busy) return toast('Busy with another job; try again in a moment.', 'warning');
    busy = true;
    let rs;
    try {
        toast('Reading the persona for the roll sheet…');
        const system = 'You turn a D&D 2024 character sheet into a roll sheet for a dice engine. You answer with one JSON object and nothing else.';
        const prompt = `CHARACTER SHEET:\n${persona}\n\nReturn the bonuses exactly as the sheet states them (totals including proficiency, expertise, magic and homebrew; never recompute what the sheet gives). Skills: only those the sheet lists with a bonus. A skill that uses another ability on this sheet keeps the sheet's number. autoAdv: what always gives advantage ("Stealth" for a cloak, "save:DEX" for a feature). againstMe: what others roll with disadvantage against her ("Perception" if she is hard to see). Attacks: every attack she makes, with ability (STR/DEX/...), damage dice with the flat modifier ("1d10+8"), damage type, and sneak true if Sneak Attack can apply.\nReturn: {"abil":{"STR":0,"DEX":0,"CON":0,"INT":0,"WIS":0,"CHA":0},"saves":{"STR":0,...},"skills":{"Stealth":0},"tools":{"Thieves' tools":0},"init":0,"passive":{"Perception":10,"Investigation":10,"Insight":10},"attacks":[{"name":"","bonus":0,"ability":"DEX","dmg":"1d6+3","type":"","sneak":false}],"sneak":"3d6 or empty","critMin":20,"elvenAccuracy":false,"luckyRes":"Lucky","autoAdv":[{"on":"Stealth","why":""}],"autoDis":[],"againstMe":[{"on":"Perception","why":""}]}`;
        const j = extractJson(await askAI(system, prompt));
        if (!j || !j.abil) throw new Error('The AI did not return a usable roll sheet.');
        rs = normRollSheet(j);
    } catch (e) { busy = false; return toast(`Could not read the persona: ${e.message}`, 'error'); }
    busy = false;
    toast('Check every number before saving.', 'info');
    return editRollSheet(rs);
}

/** Load the roll sheet and encounter tables from a preset into this campaign, leaving everything else alone. */
async function loadRollsFromPreset() {
    if (!S) return noCampaign();
    const c = ctx();
    let starts = [];
    try { starts = await (await fetch(new URL('./presets/index.json', import.meta.url))).json(); } catch { starts = []; }
    if (!starts.length) return toast('No presets found.', 'warning');
    const match = starts.findIndex((p) => norm(p.label) === norm(S.meta.label));
    const r = await c.callGenericPopup(`<div class="dme-wrap"><h3>📦 Load from a preset</h3><p>Copies the preset's <b>roll sheet</b>, <b>encounter tables</b> and <b>backgrounds</b> into this campaign. Nothing else changes: not the sheet, the gear, the people or the story.</p>${match >= 0 ? `<p class="dme-muted">This campaign looks like <b>${esc(starts[match].label)}</b>.</p>` : ''}</div>`, c.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Cancel', customButtons: starts.map((p, i) => ({ text: p.label, result: 2000 + i })) });
    if (!(r >= 2000 && starts[r - 2000])) return;
    try {
        const p = await loadPreset(starts[r - 2000].file);
        const sum = [];
        if (p.rs) { S.rs = normRollSheet(p.rs); sum.push(`roll sheet from ${starts[r - 2000].label}`); }
        if (p.tables) { S.tables = clone(p.tables); sum.push('encounter tables'); }
        if (p.bg) { S.bg = normBg(p.bg); sum.push('backgrounds'); }
        if (!sum.length) return toast('That preset has no roll sheet or tables.', 'warning');
        await commitEdit(sum);
        toast('Loaded. Check it under 🎲 → ✏️ Roll sheet.', 'success');
    } catch (e) { toast(e.message, 'error'); }
}

function updateRollIcon() {
    const el = document.getElementById('dme_quick_roll');
    if (!el) return;
    const n = S?.pending?.length || 0;
    el.classList.toggle('dme-pending', n > 0);
    el.title = n ? `Roll: the DM asks for ${S.pending.map(pendingText).join('; ')}` : 'Roll dice';
}

// ---------------------------------------------------------------- combat engine (0.19)
// The engine runs the arithmetic of a fight: who is hit, for how much, who is down, morale, reactions.
// The DM decides what everyone tries and tells the story. Foes have unique names; her attacks name a target.

const MELEE_RANGED = /\b(bow|crossbow|sling|dart|javelin|thrown|blast|bolt|ray|missile)\b/i;
const foeCond = (f) => norm(f.conditions || '');
const hasCond = (f, w) => new RegExp(`\\b${w}`).test(foeCond(f));
const addCond = (f, w) => { if (!hasCond(f, w)) f.conditions = [f.conditions, w].filter(Boolean).join(', '); };
const dropCond = (f, w) => { f.conditions = String(f.conditions || '').split(/,\s*/).filter((x) => x && !new RegExp(`^${w}`, 'i').test(x.trim())).join(', '); };
const foeOut = (f) => f.hp <= 0 || f.fled;
const livingFoes = () => (S.combat?.foes || []).filter((f) => !foeOut(f));

function foeState(f) {
    if (f.fled) return 'gone';
    if (f.hp <= 0) return 'down';
    if (hasCond(f, 'unconscious')) return 'unconscious';
    const p = f.hp / (f.hpMax || 1);
    return p >= 1 ? 'unhurt' : p > 0.75 ? 'scratched' : p > 0.5 ? 'hurt' : p > 0.25 ? 'bloodied' : 'badly hurt';
}

/** One foe by name. Exact first; otherwise a single match. Several matches is an error that lists them. */
function findFoe(name, { living = false } = {}) {
    const all = (S.combat?.foes || []).filter((f) => !living || !foeOut(f));
    const n = norm(name);
    if (!n) throw new Error(`Name a foe: ${all.map((f) => f.name).join(', ')}.`);
    const exact = all.find((f) => norm(f.name) === n);
    if (exact) return exact;
    const hits = all.filter((f) => norm(f.name).includes(n) || n.includes(norm(f.name)));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new Error(`"${name}" could be ${hits.map((f) => f.name).join(', ')}. Use the exact name.`);
    throw new Error(`No foe "${name}"${living ? ' still standing' : ''}. Foes: ${all.map((f) => f.name).join(', ') || 'none'}.`);
}

/** Give repeated names a number: four "Orc woodcutter" become Orc woodcutter 1-4. */
function uniqueNames(specs) {
    const count = {};
    for (const f of specs) count[norm(f.name)] = (count[norm(f.name)] || 0) + 1;
    const seen = {};
    return specs.map((f) => {
        const k = norm(f.name);
        if (count[k] < 2) return f;
        seen[k] = (seen[k] || 0) + 1;
        return { ...f, name: `${String(f.name).trim()} ${seen[k]}` };
    });
}

/** Anyone in the fight: the PC, a companion, or a foe. */
function combatant(name) {
    const n = norm(name || '');
    if (!n || n === norm(S.pc.name) || n === 'pc' || n === 'her' || n === 'him') {
        return { kind: 'pc', label: S.pc.name, ac: S.rs?.ac || 10, get hp() { return S.pc.hp; } };
    }
    const key = findPerson(name);
    if (key && S.people[key].companion) {
        const p = S.people[key];
        return { kind: 'companion', label: key, ref: p, ac: p.build?.ac || 10, build: p.build || null, get hp() { return p.hp; } };
    }
    const f = findFoe(name);
    return { kind: 'foe', label: f.name, ref: f, ac: f.ac || f.build?.ac || 10, build: f.build, get hp() { return f.hp; } };
}

/** Damage after resistances. The PC's come from the roll sheet; a foe's from its notes ("resist fire"). */
function afterResist(c, n, type) {
    const t = norm(type || '');
    if (!t || !n) return { n, note: '' };
    const list = c.kind === 'pc' ? (S.rs?.resist || []) : String(c.ref?.build?.note || c.ref?.stats || '').toLowerCase().match(/resist(?:ance)?s?\s*(?:to\s*)?([a-z ,]+)/)?.[1]?.split(/,|\band\b/).map((x) => x.trim()) || [];
    if (list.some((r) => r && t.includes(norm(r)))) return { n: Math.floor(n / 2), note: ` (halved: resists ${type})` };
    return { n, note: '' };
}

/** Put damage on anyone. Returns a short line. A foe at 0 is down; the PC at 0 falls unconscious. */
function applyHarm(c, n, { ko = false, type = '' } = {}) {
    const r = afterResist(c, n, type);
    n = r.n;
    if (c.kind === 'pc') {
        const pc = S.pc;
        let left = n;
        if (pc.temp) { const t = Math.min(pc.temp, left); pc.temp -= t; left -= t; }
        pc.hp = Math.max(0, pc.hp - left);
        let s = `${pc.name} takes ${n}${r.note} → HP ${pc.hp}/${pc.hpMax}`;
        if (pc.hp === 0) { if (!pc.conditions.some((x) => /^unconscious/i.test(x))) pc.conditions.push('Unconscious'); s += ' — DOWN: Unconscious; death saves start (dm_check save "death")'; }
        return s;
    }
    if (c.kind === 'companion') {
        const p = c.ref;
        p.hp = Math.max(0, (p.hp ?? p.hpMax ?? 0) - n);
        return `${c.label} takes ${n}${r.note} → HP ${p.hp}/${p.hpMax ?? '?'}${p.hp === 0 ? ' — down' : ''}`;
    }
    const f = c.ref;
    const before = f.hp;
    f.hp = Math.max(0, f.hp - n);
    if (f.hp === 0 && before > 0 && ko) { f.hp = 1; dropCond(f, 'asleep'); addCond(f, 'unconscious (knocked out)'); return `${f.name} takes ${n}${r.note} → knocked out at 1 HP`; }
    if (f.hp > 0 && hasCond(f, 'asleep')) { dropCond(f, 'asleep'); return `${f.name} takes ${n}${r.note} → HP ${f.hp}/${f.hpMax}, and wakes`; }
    return `${f.name} takes ${n}${r.note} → HP ${f.hp}/${f.hpMax}${f.hp === 0 ? ' — DOWN' : ''}`;
}

/** Morale, rolled once per trigger: the first foe falls, half are down, the leader falls. 2d6 above morale breaks them. */
function moraleCheck() {
    const c = S.combat; if (!c) return [];
    c.morale = c.morale || {};
    const foes = c.foes;
    const fallen = (f) => f.hp <= 0 || f.fled || /knocked out/.test(foeCond(f));
    const down = foes.filter(fallen).length;
    const leader = foes.find((f) => /leader|chief|boss|captain|champion|alpha|matriarch|patriarch/i.test(f.role || '')) || [...foes].sort((a, b) => crNum(b.build?.cr || 0) - crNum(a.build?.cr || 0))[0];
    const triggers = [];
    if (down >= 1 && !c.morale.first && foes.length > 1) { c.morale.first = true; triggers.push('the first of them falls'); }
    if (down >= Math.ceil(foes.length / 2) && !c.morale.half && foes.length > 2) { c.morale.half = true; triggers.push('half of them are down'); }
    if (leader && fallen(leader) && !c.morale.leader && foes.length > 1) { c.morale.leader = true; triggers.push(`${leader.name}, their leader, falls`); }
    const out = [];
    for (const tr of triggers) {
        for (const f of foes) {
            if (foeOut(f) || hasCond(f, 'unconscious') || hasCond(f, 'asleep') || f.broken || !f.morale) continue;
            const a = d(6); const b = d(6);
            if (a + b > f.morale) { f.broken = true; out.push(`MORALE (${tr}): ${f.name} 2d6 [${a},${b}] = ${a + b} vs ${f.morale} — BREAKS: it flees, surrenders or bargains (your choice, by who it is)`); }
            else out.push(`MORALE (${tr}): ${f.name} 2d6 [${a},${b}] = ${a + b} vs ${f.morale} — holds`);
        }
    }
    if (!livingFoes().some((f) => !hasCond(f, 'unconscious') && !f.broken)) out.push('NO FOE IS STILL FIGHTING: close the fight (dm_combat end) once the story is done with them.');
    return out;
}

const reactionUsed = () => S.combat && S.combat.reaction === S.combat.round;

/** Her reactions that could answer this incoming blow or spell, with what is left to spend. */
function reactionsFor(inc) {
    if (!S.rs || reactionUsed()) return [];
    return (S.rs.reactions || []).filter((r) => {
        if (r.res) { const k = findRes(r.res); if (!k || S.res[k].cur <= 0) return false; }
        if (r.item && !itemWith(r.item)[0]) return false;
        if (r.maneuver && !(S.maneuvers?.known || []).some((m) => norm(m) === norm(r.maneuver))) return false;
        if (inc.kind === 'spell') return r.kind === 'counter';
        if (r.kind === 'counter') return false;
        if (r.kind === 'ac') return (!r.melee || inc.melee) && !inc.crit && inc.total < inc.ac + Number(r.value || 0);
        return true;
    });
}

/** A foe's or companion's weapon attacks. A hit on the PC waits for her reaction when she has one. */
function attackFrom(a) {
    const atk = combatant(a.name);
    if (atk.kind === 'pc') throw new Error(`${S.pc.name}'s attacks are hers to roll: ask with dm_check attack.`);
    const b = atk.build;
    if (!b || b.atk === undefined) throw new Error(`${atk.label} has no attack on record (dm_person build for a companion; foes get theirs from dm_combat start).`);
    if (atk.kind === 'foe') {
        const f = atk.ref;
        if (foeOut(f)) throw new Error(`${f.name} is ${foeState(f)}.`);
        if (f.surprised && S.combat.round === 1) throw new Error(`${f.name} is Surprised and loses its first turn. It can act in round 2.`);
        if (hasCond(f, 'unconscious') || hasCond(f, 'paralyzed') || hasCond(f, 'stunned')) throw new Error(`${f.name} is ${foeCond(f)} and can't attack.`);
    }
    const tgt = combatant(a.target);
    const m = String(b.attacks || '').match(/^(\d+)x\s*(.+)$/);
    const count = Math.max(1, Math.min(4, a.opportunity ? 1 : Number(a.count) || (m ? Number(m[1]) : 1)));
    const dmgF = a.damage || (m ? m[2] : String(b.attacks || '1d6'));
    const melee = a.reach ? a.reach !== 'ranged' : !MELEE_RANGED.test(`${a.weapon || ''} ${dmgF}`);
    const out = []; let pending = 0;
    // On the map, a melee attacker must be next to its target: it closes the distance first if it can this turn.
    if (bm() && melee && !a.opportunity && !canStrike(atk.label, tgt.label)) {
        const mv = moveOne(atk.label, tgt.label, {});
        out.push(mv.text, ...opportunities(atk.label, mv.oas));
        if (!canStrike(atk.label, tgt.label)) {
            if (atk.kind === 'foe') atk.ref.acted = true;
            ledger(`Attack: ${out.join(' / ')}`);
            return [...out, `${atk.label} can't reach ${tgt.label} this turn (${distFt(atk.label, tgt.label)} ft away): no attack.`].join('\n');
        }
    }
    for (let i = 0; i < count; i++) {
        if (tgt.kind === 'foe' && foeOut(tgt.ref)) { out.push(`${tgt.label} is already ${foeState(tgt.ref)}; the rest of the attacks have no target.`); break; }
        if (tgt.kind === 'pc' && S.pc.hp <= 0 && i > 0 && !melee) break;
        const A = []; const D = [];
        if (a.adv === 'advantage') A.push(a.adv_why || 'situation');
        if (a.adv === 'disadvantage') D.push(a.adv_why || 'situation');
        const tc = tgt.kind === 'pc' ? S.pc.conditions.map(norm).join(' ') : tgt.kind === 'foe' ? foeCond(tgt.ref) : norm(tgt.ref?.conditions || '');
        const down = /\b(unconscious|paralyzed|asleep)/.test(tc) || (tgt.kind === 'pc' && S.pc.hp <= 0);
        if (/\bprone/.test(tc)) (melee ? A : D).push('target prone');
        if (/\b(restrained|stunned|blinded)/.test(tc)) A.push(`target ${tc.match(/\b(restrained|stunned|blinded)/)[1]}`);
        if (down) A.push('target down');
        if (tgt.kind === 'pc' && S.rs) for (const x of S.rs.againstMe) if (rowOn(x) && norm(x.on) === 'attacks') D.push(x.why || x.on);
        if (atk.kind === 'foe' && hasCond(atk.ref, 'prone')) D.push('attacker prone');
        if (atk.kind === 'foe' && hasCond(atk.ref, 'poisoned')) D.push('attacker poisoned');
        const net = A.length && D.length ? 'none' : A.length ? 'adv' : D.length ? 'dis' : 'none';
        const dice = net === 'none' ? [d(20)] : [d(20), d(20)];
        const kept = net === 'adv' ? Math.max(...dice) : net === 'dis' ? Math.min(...dice) : dice[0];
        const total = kept + Number(b.atk);
        const crit = kept === 20 || (down && melee && kept !== 1 && total >= tgt.ac);
        const hit = kept !== 1 && (kept === 20 || total >= tgt.ac);
        let line = `${atk.label} → ${tgt.label} #${i + 1}${net !== 'none' ? ` (${net === 'adv' ? 'advantage' : 'disadvantage'}: ${(net === 'adv' ? A : D).join(', ')})` : ''}: ${dice.length > 1 ? `[${dice.join(', ')}] → ${kept}` : kept} ${sgn(b.atk)} = ${total} vs AC ${tgt.ac} — ${hit ? (crit ? 'CRIT' : 'HIT') : 'MISS'}`;
        if (hit) {
            const dm = rollDice(dmgF);
            const n = crit ? dm.total * 2 : dm.total;
            const type = a.type || '';
            if (tgt.kind === 'pc' && reactionsFor({ kind: 'hit', melee, crit, total, ac: tgt.ac }).length) {
                S.combat.incoming = S.combat.incoming || [];
                const inc = { id: `in${Date.now().toString(36)}${i}${Math.random().toString(36).slice(2, 5)}`, kind: 'hit', from: atk.label, total, ac: tgt.ac, crit, melee, dmg: n, type, text: `${atk.label}'s ${a.weapon || 'attack'}: ${total} vs AC ${tgt.ac}${crit ? ' (crit)' : ''}, ${n}${type ? ' ' + type : ''} damage (${dm.text}${crit ? ', doubled' : ''})` };
                S.combat.incoming.push(inc);
                line += ` | ${n}${type ? ' ' + type : ''} (${dm.text}${crit ? ', doubled' : ''}) — WAITING FOR HER REACTION (not applied yet)`;
                pending++;
            } else line += ` | ${n}${type ? ' ' + type : ''} (${dm.text}${crit ? ', doubled' : ''}): ${applyHarm(tgt, n, { type })}`;
        }
        out.push(line);
    }
    if (atk.kind === 'foe') atk.ref.acted = true;
    const mo = tgt.kind === 'foe' ? moraleCheck() : [];
    ledger(`Attack: ${out.join(' / ')}`);
    return [...out, ...mo, ...(pending ? [`${pending} hit${pending > 1 ? 's' : ''} on ${S.pc.name} wait for her reaction: narrate the blow coming and END YOUR REPLY there. The player answers it with 🎲; the engine applies the damage.`] : [])].join('\n');
}

// ---- spells for caster foes
const SPELL_KITS = {
    'fire bolt': { lvl: 0, kind: 'attack', dmg: ['1d10', '2d10', '3d10', '4d10'], type: 'fire' },
    'magic missile': { lvl: 1, kind: 'auto', dmg: '3d4+3', type: 'force', note: 'never misses' },
    'shield': { lvl: 1, kind: 'reaction', note: '+5 AC against a hit (the engine spends it on its own)' },
    'hold person': { lvl: 2, kind: 'save', save: 'WIS', cond: 'Paralyzed', note: 'a new WIS save at the end of each of her turns ends it' },
    'fireball': { lvl: 3, kind: 'save', save: 'DEX', dmg: '8d6', half: true, type: 'fire', area: true, shape: 'sphere', size: 20 },
    'cone of cold': { lvl: 5, kind: 'save', save: 'CON', dmg: '8d8', half: true, type: 'cold', area: true, shape: 'cone', size: 60 },
    'sacred flame': { lvl: 0, kind: 'save', save: 'DEX', dmg: ['1d8', '2d8', '3d8', '4d8'], type: 'radiant' },
    'guiding bolt': { lvl: 1, kind: 'attack', dmg: '4d6', type: 'radiant', note: 'the next attack against the target has advantage' },
    'cure wounds': { lvl: 1, kind: 'heal', dmg: '2d8+3' },
    'spiritual weapon': { lvl: 2, kind: 'attack', dmg: '1d8+3', type: 'force', note: 'a bonus action; it stays and strikes again each turn' },
    'spirit guardians': { lvl: 3, kind: 'save', save: 'WIS', dmg: '3d8', half: true, type: 'radiant', area: true, shape: 'emanation', size: 15, self: true },
    'flame strike': { lvl: 5, kind: 'save', save: 'DEX', dmg: '8d6', half: true, type: 'fire', area: true, shape: 'sphere', size: 10 },
    'thorn whip': { lvl: 0, kind: 'attack', dmg: ['1d6', '2d6', '3d6', '4d6'], type: 'piercing', note: 'pulls the target 10 ft closer' },
    'entangle': { lvl: 1, kind: 'save', save: 'STR', cond: 'Restrained', area: true, shape: 'cube', size: 20 },
    'thunderwave': { lvl: 1, kind: 'save', save: 'CON', dmg: '2d8', half: true, type: 'thunder', note: 'pushed 10 ft on a failure', area: true, shape: 'emanation', size: 5, self: true },
    'moonbeam': { lvl: 2, kind: 'save', save: 'CON', dmg: '2d10', half: true, type: 'radiant', note: 'a shapechanger has disadvantage on the save' },
    'call lightning': { lvl: 3, kind: 'save', save: 'DEX', dmg: '3d10', half: true, type: 'lightning', area: true, shape: 'sphere', size: 5 },
    'ice storm': { lvl: 4, kind: 'save', save: 'DEX', dmg: '2d10+4d6', half: true, type: 'cold', area: true, shape: 'sphere', size: 20 },
    'eldritch blast': { lvl: 0, kind: 'attack', dmg: '1d10', beams: [1, 2, 3, 4], type: 'force' },
    'hex': { lvl: 1, kind: 'buff', note: '+1d6 necrotic on its hits against her (add damage "+1d6" to its attacks)' },
    'blight': { lvl: 4, kind: 'save', save: 'CON', dmg: '8d8', half: true, type: 'necrotic' },
    'hellish rebuke': { lvl: 1, kind: 'save', save: 'DEX', dmg: '2d10', half: true, type: 'fire', note: 'a reaction when she hurts it' },
};
const CASTER_TYPES = {
    arcane: { label: 'arcane caster (a mage, a hedge wizard, an apprentice of the Brotherhood)', save: 'INT', kits: [['fire bolt', 'magic missile', 'shield'], ['fire bolt', 'magic missile', 'shield', 'hold person', 'fireball'], ['fire bolt', 'shield', 'hold person', 'fireball', 'cone of cold'], ['fire bolt', 'shield', 'hold person', 'fireball', 'cone of cold']] },
    divine: { label: 'divine caster (a priest, a war-chanter, a cult fanatic)', save: 'WIS', kits: [['sacred flame', 'guiding bolt', 'cure wounds'], ['sacred flame', 'guiding bolt', 'cure wounds', 'spiritual weapon', 'hold person', 'spirit guardians'], ['sacred flame', 'guiding bolt', 'cure wounds', 'spiritual weapon', 'hold person', 'spirit guardians', 'flame strike'], ['sacred flame', 'guiding bolt', 'cure wounds', 'spiritual weapon', 'hold person', 'spirit guardians', 'flame strike']] },
    primal: { label: 'primal caster (a shaman, a druid gone bad, a hag\'s servant)', save: 'WIS', kits: [['thorn whip', 'entangle', 'thunderwave'], ['thorn whip', 'entangle', 'moonbeam', 'call lightning'], ['thorn whip', 'entangle', 'moonbeam', 'call lightning', 'ice storm'], ['thorn whip', 'entangle', 'moonbeam', 'call lightning', 'ice storm']] },
    occult: { label: 'occult caster (a warlock, a fiend-bound witch)', save: 'CHA', kits: [['eldritch blast', 'hex', 'hellish rebuke'], ['eldritch blast', 'hex', 'hellish rebuke', 'hold person'], ['eldritch blast', 'hex', 'hellish rebuke', 'hold person', 'blight'], ['eldritch blast', 'hex', 'hellish rebuke', 'hold person', 'blight']] },
};
const CASTER_WORDS = /\b(mage|wizard|sorcer\w*|warlock|witch|hag|priest\w*|cleric|cult\w*|shaman|druid|diviner|necromancer|acolyte|brotherhood|apprentice|caster|seer|oracle)\b/i;
const tierOf = (cr) => { const n = crNum(cr); return n < 3 ? 0 : n < 7 ? 1 : n < 13 ? 2 : 3; };
const SLOTS = [{ 1: 2 }, { 1: 3, 2: 2, 3: 1 }, { 1: 4, 2: 3, 3: 3, 4: 2, 5: 1 }, { 1: 4, 2: 3, 3: 3, 4: 3, 5: 2 }];

function casterKit(type, cr) {
    const T = CASTER_TYPES[type];
    if (!T) throw new Error(`caster is arcane, divine, primal or occult.`);
    const tier = tierOf(cr); const row = crRow(cr);
    const slots = { ...SLOTS[tier] };
    if (tier === 1 && crNum(cr) < 5) delete slots[3];
    const top = Math.max(0, ...Object.keys(slots).map(Number));
    const spells = T.kits[tier].filter((n) => SPELL_KITS[n].lvl <= top);
    return { type, label: T.label, atk: row.atk, dc: row.dc, tier, slots, spells };
}
const kitText = (k) => `${k.type} caster: spell attack ${sgn(k.atk)}, save DC ${k.dc}; slots ${Object.entries(k.slots).map(([l, n]) => `L${l}×${n}`).join(' ') || 'none'}; spells: ${k.spells.map((n) => `${n}${SPELL_KITS[n].lvl ? ` (L${SPELL_KITS[n].lvl})` : ' (cantrip)'}`).join(', ')}`;

/** Who stands in an area on the map: names. shape/size from the spell or the call; at = a person, square or feature; from = the caster. */
function inArea({ shape, size, at: where, from, self }) {
    const m = bm(); if (!m) return null;
    const src = from ? m.pos[from] : null;
    const pt = self ? src : BM.resolveSpot(m, where || '');
    if (!pt) throw new Error(`No place "${where}" on the map for the area.`);
    const cells = BM.areaSquares(m, { shape: shape || 'sphere', size: Number(size) || 20, at: pt, from: src || pt });
    const hit = new Set(cells.map((c) => `${c[0]},${c[1]}`));
    return Object.keys(m.pos).filter((n) => m.pos[n] && hit.has(`${m.pos[n][0]},${m.pos[n][1]}`) && (n !== from || !self) && !(S.combat.foes.find((f) => f.name === n)?.fled));
}

/** A caster foe casts. Against her, it waits for her answer (Counterspell, or her save). */
function castFrom(a) {
    const atk = combatant(a.name);
    if (atk.kind !== 'foe') throw new Error('dm_combat cast is for caster foes. Companions use attack or area; her spells are hers.');
    const f = atk.ref; const k = f.kit;
    if (!k) throw new Error(`${f.name} is no caster. Casters come from the encounter's CASTER line or dm_combat start foes[].caster.`);
    if (foeOut(f)) throw new Error(`${f.name} is ${foeState(f)}.`);
    if (f.surprised && S.combat.round === 1) throw new Error(`${f.name} is Surprised and loses its first turn.`);
    const sn = norm(a.spell || '');
    const name = k.spells.find((x) => x === sn) || k.spells.find((x) => x.includes(sn) || sn.includes(x));
    if (!name) throw new Error(`${f.name} doesn't know "${a.spell}". Known: ${k.spells.join(', ')}.`);
    const sp = SPELL_KITS[name];
    if (sp.kind === 'reaction') throw new Error(`${name} is a reaction; the engine casts it for ${f.name} when it fits.`);
    let lvl = sp.lvl;
    if (lvl > 0) {
        const at = Object.keys(k.slots).map(Number).sort((x, y) => x - y).find((l) => l >= lvl && k.slots[l] > 0);
        if (!at) throw new Error(`${f.name} has no slot left for ${name} (level ${lvl}). Slots: ${JSON.stringify(k.slots)}.`);
        k.slots[at] -= 1; lvl = at;
    }
    f.acted = true;
    const dmgOf = () => (Array.isArray(sp.dmg) ? sp.dmg[k.tier] : sp.dmg);
    let names = Array.isArray(a.targets) && a.targets.length ? a.targets : [a.target || S.pc.name];
    if (sp.area && bm() && (a.at || sp.self)) names = inArea({ shape: sp.shape, size: sp.size, at: a.at, from: f.name, self: sp.self }) || names;
    const targets = names.map(combatant);
    const out = [`${f.name} casts ${name}${lvl ? ` (level ${lvl} slot)` : ''}${sp.note ? ` — ${sp.note}` : ''}.`];
    if (sp.kind === 'buff') { addCond(f, name); return out.join('\n'); }
    if (sp.kind === 'heal') {
        for (const t of targets) { const h = rollDice(dmgOf()); if (t.kind === 'foe') { t.ref.hp = Math.min(t.ref.hpMax, t.ref.hp + h.total); out.push(`${t.label} heals ${h.total} (${h.text}) → HP ${t.ref.hp}/${t.ref.hpMax}`); } }
        return out.join('\n');
    }
    const dmgRoll = dmgOf() ? rollDice(dmgOf()) : null;
    let waiting = 0;
    for (const t of targets) {
        if (t.kind === 'pc') {
            const counterable = lvl > 0;
            const inc = { id: `in${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, kind: 'spell', from: f.name, spell: name, lvl, sp: { ...sp }, dc: k.dc, atk: k.atk, dmg: dmgRoll ? dmgRoll.total : 0, dmgText: dmgRoll ? dmgRoll.text : '' };
            if (sp.kind === 'attack' || sp.kind === 'auto') {
                const beams = sp.beams ? sp.beams[k.tier] : 1;
                const hits = [];
                for (let i = 0; i < beams; i++) {
                    if (sp.kind === 'auto') { hits.push({ total: '—', dmg: rollDice(dmgOf()).total }); continue; }
                    const r = d(20); const tot = r + k.atk; const crit = r === 20;
                    if (r !== 1 && (crit || tot >= t.ac)) { const dm = rollDice(dmgOf()); hits.push({ total: tot, crit, dmg: crit ? dm.total * 2 : dm.total }); out.push(`  ${name} → ${t.label}: ${r} ${sgn(k.atk)} = ${tot} vs AC ${t.ac} — ${crit ? 'CRIT' : 'HIT'} for ${crit ? dm.total * 2 : dm.total} ${sp.type}`); }
                    else out.push(`  ${name} → ${t.label}: ${r} ${sgn(k.atk)} = ${tot} vs AC ${t.ac} — MISS`);
                }
                inc.dmg = hits.reduce((s, h) => s + h.dmg, 0);
                if (!hits.length) continue;
                inc.attack = true;
            }
            if (counterable && reactionsFor(inc).length) {
                S.combat.incoming = S.combat.incoming || [];
                inc.text = `${f.name} casts ${name} (level ${lvl}) at her${inc.attack ? `: ${inc.dmg} ${sp.type} if it lands` : sp.save ? `: ${sp.save} save DC ${k.dc}${sp.dmg ? `, ${inc.dmg} ${sp.type}${sp.half ? ' (half on a save)' : ''}` : ''}${sp.cond ? `, ${sp.cond} on a failure` : ''}` : ''}`;
                S.combat.incoming.push(inc); waiting++;
                out.push(`  → ${S.pc.name}: WAITING FOR HER ANSWER (she may Counterspell; otherwise ${inc.attack ? 'it lands' : 'she rolls the save'}). Not applied yet.`);
            } else if (inc.attack) out.push(`  ${applyHarm(t, inc.dmg, { type: sp.type })}`);
            else if (sp.save) {
                S.combat.incoming = S.combat.incoming || [];
                inc.text = `${f.name}'s ${name}: ${sp.save} save DC ${k.dc}${sp.dmg ? `, ${inc.dmg} ${sp.type}${sp.half ? ' (half on a save)' : ''}` : ''}${sp.cond ? `, ${sp.cond} on a failure` : ''}`;
                inc.noCounter = true;
                S.combat.incoming.push(inc); waiting++;
                out.push(`  → ${S.pc.name}: she rolls a ${sp.save} save DC ${k.dc} (the 🎲 shows it). Not applied yet.`);
            }
            continue;
        }
        // foe or companion targets: the engine rolls their save or the attack
        if (sp.kind === 'attack' || sp.kind === 'auto') {
            const r = d(20); const tot = r + k.atk;
            const hit = sp.kind === 'auto' || (r !== 1 && (r === 20 || tot >= t.ac));
            out.push(`  ${name} → ${t.label}: ${sp.kind === 'auto' ? 'auto-hit' : `${r} ${sgn(k.atk)} = ${tot} vs AC ${t.ac} — ${hit ? 'HIT' : 'MISS'}`}${hit && dmgRoll ? ` | ${applyHarm(t, r === 20 ? dmgRoll.total * 2 : dmgRoll.total, { type: sp.type })}` : ''}`);
        } else if (sp.save) {
            const sb = Number(t.build?.saves?.[sp.save] ?? 0);
            const r = d(20); const ok = r + sb >= k.dc;
            let line = `  ${t.label} ${sp.save} save: ${r} ${sgn(sb)} = ${r + sb} vs DC ${k.dc} — ${ok ? 'saves' : 'fails'}`;
            if (dmgRoll) { const n = ok ? (sp.half ? Math.floor(dmgRoll.total / 2) : 0) : dmgRoll.total; if (n) line += ` | ${applyHarm(t, n, { type: sp.type })}`; }
            if (!ok && sp.cond && t.kind === 'foe') addCond(t.ref, sp.cond.toLowerCase());
            out.push(line);
        }
    }
    const mo = moraleCheck();
    ledger(`Cast: ${out.join(' / ')}`);
    return [...out, ...mo, ...(waiting ? [`END YOUR REPLY on the spell reaching her: the player answers it with 🎲 (Counterspell or the save); the engine applies the result.`] : [])].join('\n');
}

/** A save-or-suffer effect on several targets (her Reservoir discharge, Drizzle's lightning, a foe's breath). */
function areaEffect(a) {
    const dc = Number(a.dc); if (!dc) throw new Error('dc is required.');
    const save = abilKey(a.save || 'DEX') || 'DEX';
    const dmgRoll = a.damage ? rollDice(a.damage) : null;
    const half = a.half !== false;
    const out = [`${a.source || 'Area effect'}${a.what ? ` (${a.what})` : ''}: ${save} save DC ${dc}${dmgRoll ? `, ${dmgRoll.total} ${a.type || ''} (${dmgRoll.text})${half ? ', half on a save' : ''}` : ''}${a.condition ? `, ${a.condition} on a failure` : ''}`];
    if (a.use) { const k = findRes(a.use); if (!k) throw new Error(`No use "${a.use}".`); if (S.res[k].cur <= 0) throw new Error(`${S.res[k].label} has none left.`); S.res[k].cur -= 1; out.push(`  (${S.res[k].label} spent: ${S.res[k].cur}/${S.res[k].max} left)`); }
    let waiting = 0;
    let names = Array.isArray(a.targets) ? a.targets : [];
    if (bm() && a.at && a.shape) { const src = (() => { try { return combatant(a.source).label; } catch { return null; } })(); names = inArea({ shape: a.shape, size: a.size, at: a.at, from: src, self: a.shape === 'emanation' && !a.at }) || names; out.push(`  In the ${a.shape} (${a.size || 20} ft): ${names.join(', ') || 'nobody'}`); }
    for (const name of names) {
        const t = combatant(name);
        if (t.kind === 'pc') {
            S.combat.incoming = S.combat.incoming || [];
            S.combat.incoming.push({ id: `in${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, kind: 'spell', noCounter: !a.spell_level, lvl: Number(a.spell_level) || 0, from: a.source || 'an effect', spell: a.what || 'the effect', sp: { kind: 'save', save, half, type: a.type || '', cond: a.condition || '' }, dc, dmg: dmgRoll ? dmgRoll.total : 0, dmgText: dmgRoll ? dmgRoll.text : '', text: `${a.source || 'An effect'}${a.what ? `: ${a.what}` : ''}: ${save} save DC ${dc}${dmgRoll ? `, ${dmgRoll.total} ${a.type || ''}${half ? ' (half on a save)' : ''}` : ''}` });
            waiting++; out.push(`  → ${S.pc.name}: she rolls the save (🎲). Not applied yet.`);
            continue;
        }
        if (t.kind === 'foe' && foeOut(t.ref)) { out.push(`  ${t.label} is already ${foeState(t.ref)}.`); continue; }
        const sb = Number(t.build?.saves?.[save] ?? 0);
        const r = d(20); const ok = r + sb >= dc;
        let line = `  ${t.label} ${save} save: ${r} ${sgn(sb)} = ${r + sb} vs DC ${dc} — ${ok ? 'saves' : 'fails'}`;
        if (dmgRoll) { const n = ok ? (half ? Math.floor(dmgRoll.total / 2) : 0) : dmgRoll.total; if (n) line += ` | ${applyHarm(t, n, { type: a.type })}`; }
        if (!ok && a.condition && t.kind === 'foe') addCond(t.ref, String(a.condition).toLowerCase());
        out.push(line);
    }
    const mo = moraleCheck();
    ledger(`Area: ${out.join(' / ')}`);
    return [...out, ...mo, ...(waiting ? ['END YOUR REPLY at the effect reaching her: she rolls the save with 🎲.'] : [])].join('\n');
}

/** Surprise: her fresh Stealth total against each foe's passive Perception (minus 5 for disadvantage against her). */
function surpriseFor(foes, specs) {
    const st = [...S.rolls].reverse().find((r) => r.fresh && r.kind === 'check' && norm(r.label) === 'stealth');
    const dis = S.rs?.againstMe?.some((x) => rowOn(x) && norm(x.on) === 'perception');
    const lines = [];
    foes.forEach((f, i) => {
        const sp = specs[i] || {};
        if (sp.surprised === true || sp.asleep) { f.surprised = true; if (sp.asleep) addCond(f, 'asleep (unconscious)'); lines.push(`${f.name}: Surprised${sp.asleep ? ' (asleep)' : ' (the DM)'}`); return; }
        if (sp.surprised === false || sp.alert) { lines.push(`${f.name}: not Surprised${sp.alert ? ' (Alert)' : ''}`); return; }
        if (!st) return;
        const pp = 10 + Number(f.build?.skills?.Perception ?? 0) - (dis ? 5 : 0);
        const tot = st.results[0].total;
        f.surprised = tot > pp;
        lines.push(`${f.name}: passive Perception ${pp}${dis ? ' (−5: disadvantage against her)' : ''} vs her Stealth ${tot} — ${f.surprised ? 'Surprised' : 'not Surprised'}`);
    });
    return { lines, stealth: st ? st.results[0].total : null };
}

/** Her attacks, rolled one by one against their targets: the engine compares AC and applies the damage. */
function resolveAttacks(t, req, opts, base) {
    const c = S.combat;
    const count = Math.max(1, Math.min(4, Number(req.count) || 1));
    const targets = Array.isArray(opts.targets) && opts.targets.length ? opts.targets : (Array.isArray(req.targets) && req.targets.length ? req.targets : (req.target ? [req.target] : []));
    const at = t.attack;
    const melee = !MELEE_RANGED.test(`${at.name} ${at.note || ''}`) && !at.ranged;
    const results = []; const notes = [];
    const turn = bm() ? turnOf(S.pc.name) : null;
    if (turn && !opts.opportunity && S.rs.maxAttacks) {
        const allowed = S.rs.maxAttacks - (turn.dash || turn.disengage ? (S.rs.bonusAttack ? 1 : 0) : 0);
        if (turn.attacks + count > allowed) throw new Error(`That would be ${turn.attacks + count} attacks this turn; she has ${allowed}${turn.dash || turn.disengage ? ' (her bonus action went on Dash or Disengage)' : ''}.`);
    }
    for (let i = 0; i < count; i++) {
        const f = findFoe(targets[i] || targets[targets.length - 1] || '', { living: true });
        if (bm() && melee && !opts.opportunity && !canStrike(S.pc.name, f.name)) throw new Error(`${f.name} is ${distFt(S.pc.name, f.name)} ft away: she has to move next to it first (🗺️ map or the Move box). Within her reach: ${livingFoes().filter((x) => canStrike(S.pc.name, x.name)).map((x) => x.name).join(', ') || 'nobody'}.`);
        const A = [...base.A.filter((x) => !(i > 0 && /lucky/i.test(x)) && !(/unseen|hiding|hidden/i.test(x) && !(c.hidden && !c.pcAttacked && f.surprised)))]; const D = [...base.D];
        if (c.hidden && !c.pcAttacked && f.surprised && !A.some((x) => /unseen|hiding|hidden/i.test(x))) A.push('unseen: striking from hiding');
        if (hasCond(f, 'unconscious') || hasCond(f, 'asleep') || hasCond(f, 'paralyzed')) A.push(`${f.name} is ${foeCond(f).match(/unconscious|asleep|paralyzed/)[0]}`);
        if (hasCond(f, 'prone')) (melee ? A : D).push(`${f.name} prone`);
        if (hasCond(f, 'restrained') || hasCond(f, 'stunned') || hasCond(f, 'blinded')) A.push(`${f.name} ${foeCond(f).match(/restrained|stunned|blinded/)[0]}`);
        if (c.vex && norm(c.vex) === norm(f.name)) { A.push('Vex'); c.vex = ''; }
        if (hasCond(f, 'guided')) { A.push('Guiding Bolt'); dropCond(f, 'guided'); }
        const net = A.length && D.length ? 'none' : A.length ? 'adv' : D.length ? 'dis' : 'none';
        const ea = net === 'adv' && S.rs.elvenAccuracy && EA_ABIL.includes(t.ability);
        const dice = Array.from({ length: net === 'none' ? 1 : ea ? 3 : 2 }, () => d(20));
        const kept = net === 'adv' ? Math.max(...dice) : net === 'dis' ? Math.min(...dice) : dice[0];
        const ex = i === 0 && opts.extra ? rollNamed(opts.extra) : null;
        const total = kept + t.mod - base.exh + (ex ? ex.total : 0);
        const ac = f.ac || f.build?.ac || 10;
        let crit = kept >= (S.rs.critMin || 20);
        let hit = kept !== 1 && (crit || total >= ac);
        const downT = hasCond(f, 'unconscious') || hasCond(f, 'asleep') || hasCond(f, 'paralyzed');
        if (hit && downT && melee) crit = true;
        let shield = '';
        if (hit && !crit && f.kit?.spells.includes('shield') && f.kit.slots[1] > 0 && total < ac + 5 && !downT && !f.surprised) { f.kit.slots[1] -= 1; hit = false; shield = `${f.name} casts Shield: AC ${ac + 5}`; }
        const r = { dice, kept, total, target: f.name, ac, adv: net, A, D, ea, extra: ex ? `${ex.label} ${ex.text} = ${sgn(ex.total)}` : '' };
        r.crit = crit && hit; r.fumble = kept === 1; r.hit = hit;
        const dmg = rollDamage(at, { ...req, sneak: req.sneak || opts.ally }, { ...opts, cs: i === 0 ? opts.cs : 0, dmgExtra: i === 0 ? opts.dmgExtra : '' }, net);
        r.dmg = dmg;
        if (hit && dmg) {
            const n = r.crit ? dmg.crit : dmg.normal;
            r.applied = n;
            r.harm = applyHarm({ kind: 'foe', label: f.name, ref: f, build: f.build }, n, { ko: !!opts.ko && melee, type: at.type });
            r.after = foeState(f);
            if (at.mastery === 'vex') c.vex = f.name;
            if (at.onHit === 'prone' && f.hp > 0) { addCond(f, 'prone'); r.harm += '; knocked Prone'; }
        }
        if (shield) r.shield = shield;
        c.pcAttacked = true;
        results.push(r);
    }
    c.hidden = false;
    c.pcActed = c.round;
    if (turn && !opts.opportunity) turn.attacks += count;
    if (opts.opportunity) c.reaction = c.round;
    notes.push(...moraleCheck());
    return { results, notes };
}

/** Her answer to an incoming blow or spell: a reaction, or none. Returns the note text; the DM sees it in CURRENT STATE. */
function answerIncoming(id, choice) {
    const txt = answerIncoming0(id, choice);
    S.rolls.push({ key: `ans:${id}`, kind: 'note', label: choice === 'take' || choice === 'save' ? 'No reaction' : 'Her reaction', text: txt.replace(/\n/g, ' | '), results: [], fresh: true, asked: true, A: [], D: [] });
    if (S.rolls.length > 16) S.rolls.splice(0, S.rolls.length - 16);
    ledger(`Answer: ${txt.replace(/\n/g, ' | ')}`);
    return txt;
}
function answerIncoming0(id, choice) {
    const c = S.combat; if (!c) throw new Error('No fight.');
    const inc = (c.incoming || []).find((x) => x.id === id);
    if (!inc) throw new Error('That has already been answered.');
    const pc = { kind: 'pc', label: S.pc.name, ac: S.rs?.ac || 10 };
    const rx = choice && choice !== 'take' && choice !== 'save' ? (S.rs.reactions || []).find((r) => norm(r.name) === norm(choice)) : null;
    if (rx && !reactionsFor(inc).includes(rx)) throw new Error(`${rx.name} can't answer this (already used this round, nothing left, or it doesn't apply).`);
    const spend = () => { if (rx?.res) { const k = findRes(rx.res); S.res[k].cur -= 1; } c.reaction = c.round; };
    let txt = '';
    c.incoming = c.incoming.filter((x) => x.id !== id);
    if (inc.kind === 'hit') {
        let n = inc.dmg;
        if (rx?.kind === 'halve') { spend(); n = Math.floor(n / 2); txt = `${rx.name}: the blow is halved to ${n}. ${applyHarm(pc, n, { type: inc.type })}`; }
        else if (rx?.kind === 'ac') { spend(); const nac = inc.ac + Number(rx.value || 0); txt = inc.total < nac ? `${rx.name}: AC ${nac} against ${inc.total} — the blow MISSES.` : `${rx.name}: AC ${nac} — still hits. ${applyHarm(pc, n, { type: inc.type })}`; }
        else if (rx?.kind === 'reduce') { spend(); const r = rollDice(rx.dice || '1d8'); n = Math.max(0, n - r.total); txt = `${rx.name}: ${r.text} = ${r.total} off → ${n}. ${applyHarm(pc, n, { type: inc.type })}`; }
        else txt = `${inc.from}'s blow lands. ${applyHarm(pc, n, { type: inc.type })}`;
        return `${inc.text}\n${txt}`;
    }
    // a spell or a save effect
    if (rx?.kind === 'counter') {
        spend();
        let ok = inc.lvl <= Number(rx.auto ?? 3);
        let roll = '';
        if (!ok) { const r = d(20); const tot = r + Number(rx.bonus || 0); ok = tot >= 10 + inc.lvl; roll = ` d20 ${r} ${sgn(rx.bonus || 0)} = ${tot} vs DC ${10 + inc.lvl} —`; }
        let store = '';
        if (ok && rx.store) { const k = findRes(rx.store); if (k) { const before = S.res[k].cur; S.res[k].cur = Math.min(S.res[k].max || 99, before + inc.lvl); store = ` ${S.res[k].label} ${before} → ${S.res[k].cur}${S.res[k].max && S.res[k].cur >= S.res[k].max ? ' (FULL: it blasts on its own)' : ''}.`; } }
        return `${inc.text}\n${rx.name}:${roll} ${ok ? `the spell dies on her.${store}` : 'the spell gets through.'}${ok ? '' : ' ' + landSpell(inc)}`;
    }
    return `${inc.text}\n${landSpell(inc)}`;
}

/** A spell that reached her: an attack spell lands; a save spell asks her save (rolled now with her sheet). */
function landSpell(inc) {
    const pc = { kind: 'pc', label: S.pc.name };
    const sp = inc.sp || {};
    if (inc.attack) return applyHarm(pc, inc.dmg, { type: sp.type });
    if (!sp.save) return applyHarm(pc, inc.dmg, { type: sp.type });
    const rec = performRoll({ id: `inc-${inc.id}`, kind: 'save', name: sp.save, dc: inc.dc, reason: `${inc.from}: ${inc.spell}` }, {});
    const tot = rec.results[0].total; const ok = tot >= inc.dc;
    let s = `${rollText(rec, true)}`;
    if (inc.dmg) { const n = ok ? (sp.half ? Math.floor(inc.dmg / 2) : 0) : inc.dmg; s += n ? `. ${applyHarm(pc, n, { type: sp.type })}` : '. No damage.'; }
    if (!ok && sp.cond && !S.pc.conditions.some((x) => norm(x).startsWith(norm(sp.cond)))) { S.pc.conditions.push(sp.cond); s += ` She is ${sp.cond}${sp.note ? ` (${sp.note})` : ''}.`; }
    return s;
}

/** Anything still waiting when the player moves on lands with no reaction. */
function settleIncoming() {
    if (!S?.combat?.incoming?.length) return [];
    const out = [];
    for (const inc of [...S.combat.incoming]) out.push(answerIncoming(inc.id, 'take'));
    return out;
}

/** The fight as the DM needs it: order, each foe's state, what waits on her, and how to run a turn. */
function combatNowText() {
    const c = S.combat; if (!c) return [];
    const L = [];
    const order = (c.order || []).map((o) => {
        const f = c.foes.find((x) => x.name === o.name);
        const tag = f ? (foeOut(f) ? ` (${foeState(f)})` : f.surprised && c.round === 1 ? ' (Surprised: skips round 1)' : f.acted ? ' (acted)' : '') : norm(o.name) === norm(S.pc.name) && c.pcActed === c.round ? ' (acted)' : '';
        return `${o.name} ${o.init}${tag}`;
    });
    L.push(`COMBAT — Round ${c.round}. Order: ${order.join(' → ')}`);
    for (const f of c.foes) {
        L.push(`  ${f.name}${f.role ? ` (${f.role})` : ''}: AC ${f.ac} | HP ${f.hp}/${f.hpMax} ${foeState(f)}${f.conditions ? ` | ${f.conditions}` : ''}${f.broken ? ' | BROKEN (morale): flees, surrenders or bargains' : ''} | atk ${sgn(f.build?.atk ?? 0)} ${f.build?.attacks || ''}${f.kit ? ` | ${kitText(f.kit)}` : ''}${f.note ? ` | ${f.note}` : ''}`);
    }
    if (c.hidden) L.push(`  ${S.pc.name} is unseen: her first attack has advantage against a Surprised foe.`);
    if (c.vex) L.push(`  Vex: her next attack against ${c.vex} has advantage.`);
    if (c.incoming?.length) L.push(`  WAITING FOR ${S.pc.name.toUpperCase()}'S ANSWER (the player taps 🎲): ${c.incoming.map((x) => x.text).join(' | ')}. Do not apply or narrate the result yet.`);
    L.push(`  ${S.pc.name}: AC ${S.rs?.ac || '?'} | HP ${S.pc.hp}/${S.pc.hpMax}${reactionUsed() ? ' | reaction used this round' : ''}`);
    L.push(...mapNowLines());
    if (!S.rs?.ac) L.push(`  WARNING: ${S.pc.name}'s AC is not on her roll sheet, so foes roll against AC 10. Tell the player in one line to reload it: 🎲 → ✏️ Roll sheet → 📦 Load from preset (or type her AC there).`);
    L.push('COMBAT RULES (these replace the step-by-step combat in HOUSE RULES & COMBAT: no dm_roll attacks and no hand-kept HP in a fight; the engine runs the numbers, you decide what everyone tries and tell it): her turn: the player moves her on the map and picks targets she can reach; ask for her attacks with dm_check attack (count, and a target if she named one); the engine rolls, compares AC and applies damage. Do not work out advantage, Sneak Attack, Vex, hiding or Lucky: the engine knows them; give adv only for what it cannot see (a foe distracted, pinned). Foes and companions: dm_combat move (name, to), attack (name, target, count; a melee attacker closes in by itself if it can), cast (spell, at or targets), area (at + shape + size, or targets). Decide what each foe intends in a few words and call the tool; the engine measures, moves and rolls. The results above and in tool answers are final: narrate them, never recompute or re-apply them, never change HP with dm_combat foe for something the engine already applied. A hit or spell on her waits for her answer: end your reply there. Round over: dm_combat round. Fight over: dm_combat end.');
    return L;
}

// ---------------------------------------------------------------- battle map in the engine (0.20)
// The map lives in S.combat.map. The DM gives the layout once in words; the engine places, measures and moves.
// Reach: melee needs the eight squares around. Movement: speed in feet, difficult ground costs double.

const bm = () => S.combat?.map || null;
const sideOf = (name) => (S.combat?.foes || []).some((f) => f.name === name) ? 'foe' : 'friend';
const hostileTo = (mover) => (other) => sideOf(other) !== sideOf(mover);
function speedOf(name) {
    if (norm(name) === norm(S.pc.name)) return Number(S.rs?.speed) || 30;
    const f = (S.combat?.foes || []).find((x) => x.name === name);
    const b = f ? f.build : S.people[findPerson(name) || '']?.build;
    const fromNote = String(b?.note || f?.stats || '').match(/\b(?:fly|speed)\s*(\d{2,3})/i);
    return Number(b?.speed) || (fromNote ? Number(fromNote[1]) : 30);
}
const turnOf = (name) => { const c = S.combat; c.turns = c.turns || {}; const t = c.turns[name]; if (!t || t.round !== c.round) c.turns[name] = { round: c.round, moved: 0, dash: false, disengage: false, attacks: 0 }; return c.turns[name]; };
const at = (name) => bm()?.pos[name] || null;
const sq = (name) => { const c = at(name); return c ? BM.cellName(c[0], c[1]) : '?'; };
function distFt(a, b) { const A = at(a); const B = at(b); return A && B ? BM.feet(A, B) : null; }
const canStrike = (a, b) => { const d = distFt(a, b); return d === null || d <= 5; };
const standing = (name) => { const f = (S.combat?.foes || []).find((x) => x.name === name); if (f) return !foeOut(f) && !hasCond(f, 'unconscious') && !hasCond(f, 'asleep') && !hasCond(f, 'paralyzed'); if (norm(name) === norm(S.pc.name)) return S.pc.hp > 0; const p = S.people[findPerson(name) || '']; return p ? (p.hp ?? 1) > 0 : false; };

/** Build the battle map at the start of a fight from the DM's words. */
function setupMap(spec, foes) {
    const sp = spec && typeof spec === 'object' ? spec : {};
    const m = BM.blankMap(sp.size, sp.ground || (S.scene.mode === 'Wilderness' ? 'forest' : ''), (S.meta.seq || 1) + foes.length);
    for (const f of Array.isArray(sp.features) ? sp.features : []) if (f && (f.name || f.kind)) BM.addFeature(m, f);
    const placeSpec = sp.place && typeof sp.place === 'object' ? sp.place : {};
    const pick = (name) => placeSpec[name] ?? placeSpec[Object.keys(placeSpec).find((k) => norm(k) === norm(name)) ?? ''] ?? null;
    // foes first, around their spots (or the middle)
    for (const f of foes) BM.place(m, f.name, pick(f.name) || f.at || 'center');
    // the PC: where the DM says, or 30 ft south of the first foe
    const pcName = S.pc.name;
    BM.place(m, pcName, pick(pcName) || `30 ft south of ${foes[0]?.name || 'center'}`);
    for (const [n, p] of Object.entries(S.people)) if (p.companion && p.present) BM.place(m, n, pick(n) || pcName);
    return m;
}

/** Move someone toward a spot or a person, within their speed. Returns { text, walked, spent, oas: [hostiles who get a swing] }. */
function moveOne(name, to, { dash = false, disengage = false, free = false } = {}) {
    const m = bm(); if (!m) throw new Error('There is no battle map in this fight.');
    if (!m.pos[name]) throw new Error(`${name} is not on the map.`);
    const t = turnOf(name);
    const speed = speedOf(name) * (dash || t.dash ? 2 : 1);
    if (dash) t.dash = true; if (disengage) t.disengage = true;
    const left = free ? 999 : speed - t.moved;
    if (left <= 0) return { text: `${name} has no movement left this round (${t.moved}/${speed} ft).`, walked: [m.pos[name]], spent: 0, oas: [] };
    // where to: a person (stop next to them), a cell, a feature or a direction phrase
    let goal = null; let label = String(to);
    const away = String(to || '').match(/^away from (.+)$/i);
    const pers = !away && (Object.keys(m.pos).find((n) => norm(n) === norm(to)) || (() => { try { return combatant(to).label; } catch { return null; } })());
    if (away) {
        const from = BM.resolveSpot(m, away[1]); if (!from) throw new Error(`No "${away[1]}" on the map.`);
        const here = m.pos[name]; const v = [Math.sign(here[0] - from[0]) || 1, Math.sign(here[1] - from[1]) || 0];
        const n = Math.round(left / BM.FT);
        goal = BM.nearestFree(m, [Math.max(0, Math.min(m.w - 1, here[0] + v[0] * n)), Math.max(0, Math.min(m.h - 1, here[1] + v[1] * n))]);
        label = `away from ${away[1]}`;
    } else if (pers && m.pos[pers] && pers !== name) {
        if (BM.cheb(m.pos[name], m.pos[pers]) === 1) return { text: `${name} is already next to ${pers}.`, walked: [m.pos[name]], spent: 0, oas: [] };
        goal = { adjacentTo: m.pos[pers] }; label = `toward ${pers}`;
    } else {
        const c = BM.resolveSpot(m, to); if (!c) throw new Error(`No place "${to}" on the map. Use a square (F7), a feature, a person, "away from X", or "north of X".`);
        goal = BM.occupant(m, c[0], c[1]) && BM.occupant(m, c[0], c[1]) !== name ? { adjacentTo: c } : c;
    }
    const path = BM.findPath(m, name, goal, hostileTo(name));
    if (!path) return { text: `${name} can't find a way ${label}.`, walked: [m.pos[name]], spent: 0, oas: [] };
    const { walked, spent } = BM.walk(m, name, path.path, left);
    const hostiles = Object.keys(m.pos).filter((n) => hostileTo(name)(n) && standing(n));
    const leaving = disengage || t.disengage || free ? [] : BM.reachLeft(m, walked, hostiles);
    const end = walked[walked.length - 1];
    m.pos[name] = end;
    t.moved += spent;
    const short = path.cost > spent ? ` (${path.cost - spent} ft short of the goal)` : '';
    const hazard = walked.slice(1).some((c) => BM.terrainAt(m, c[0], c[1]) === 'fire') ? ' It goes through fire: 1d10 fire (dm_combat foe or dm_status).' : '';
    return { text: `${name} moves ${spent} ft ${label} to ${BM.cellName(end[0], end[1])}${short}${dash || t.dash ? ' (Dash)' : ''}${t.disengage ? ' (Disengage)' : ''}.${hazard}`, walked, spent, oas: leaving };
}

/** Opportunity attacks for a move: foes swing at the PC or a companion; the PC is offered a swing at a foe. */
function opportunities(mover, oas) {
    const out = [];
    const c = S.combat;
    for (const h of oas) {
        if (sideOf(h) === 'foe') {
            const f = c.foes.find((x) => x.name === h);
            if (!f || f.reactionRound === c.round || (f.surprised && c.round === 1)) continue;
            f.reactionRound = c.round;
            try { out.push(`OPPORTUNITY ATTACK: ${attackFrom({ name: h, target: mover, count: 1, reach: 'melee', weapon: 'opportunity attack', opportunity: true })}`); } catch (e) { out.push(`(${h} can't take its opportunity attack: ${e.message})`); }
        } else if (norm(h) === norm(S.pc.name)) {
            if (reactionUsed()) continue;
            c.offers = (c.offers || []).filter((o) => o.foe !== mover);
            c.offers.push({ id: `op${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, foe: mover, round: c.round });
            out.push(`${mover} leaves ${S.pc.name}'s reach: she may take an OPPORTUNITY ATTACK (the player answers with 🎲). Not resolved yet.`);
        }
    }
    return out;
}

/** The PC moves (from the 🎲 window or the map). */
function movePC(to, opts = {}) {
    const pc = S.pc.name;
    const r = moveOne(pc, to, opts);
    const lines = [r.text, ...opportunities(pc, r.oas)];
    const txt = lines.join('\n');
    S.rolls.push({ key: `mv:${Date.now()}`, kind: 'note', label: 'Her move', text: txt.replace(/\n/g, ' | '), results: [], fresh: true, asked: true, A: [], D: [] });
    if (S.rolls.length > 16) S.rolls.splice(0, S.rolls.length - 16);
    ledger(`Move: ${txt.replace(/\n/g, ' | ')}`);
    return txt;
}

/** Who stands where, for the DM: one compact block. */
function mapNowLines() {
    const m = bm(); if (!m) return [];
    const pc = S.pc.name; const t = turnOf(pc);
    const near = []; const far = [];
    for (const n of Object.keys(m.pos)) {
        if (n === pc) continue;
        const f = S.combat.foes.find((x) => x.name === n);
        if (f && f.fled) continue;
        const d = distFt(pc, n);
        const tag = `${n} ${sq(n)}${f ? ` (${foeState(f)})` : ''}`;
        (d <= 5 ? near : far).push(d <= 5 ? tag : `${tag} ${d} ft`);
    }
    const feats = m.features.map((f) => `${f.name} ${BM.cellName(f.x, f.y)}${f.w > 1 || f.h > 1 ? `-${BM.cellName(f.x + f.w - 1, f.y + f.h - 1)}` : ''} (${BM.TERRAIN[f.kind]?.label || f.kind})`);
    const L = [`MAP (5-ft squares, columns A… west→east, rows 1… north→south): ${pc} at ${sq(pc)}, moved ${t.moved}/${speedOf(pc) * (t.dash ? 2 : 1)} ft this round. Next to her: ${near.join(', ') || 'nobody'}. Others: ${far.join(', ') || 'none'}.`];
    if (feats.length) L.push(`  Terrain: ${feats.join('; ')}.`);
    if (S.combat.offers?.length) L.push(`  Waiting on her: opportunity attack${S.combat.offers.length > 1 ? 's' : ''} at ${S.combat.offers.map((o) => o.foe).join(', ')}.`);
    return L;
}

/** Tokens for drawing: her, companions, foes coloured by how hurt they look. */
function mapTokens() {
    const out = {};
    const col = { unhurt: '#a02525', scratched: '#a63a25', hurt: '#b5541c', bloodied: '#b87a14', 'badly hurt': '#8a8a1a', unconscious: '#555', down: '#333', gone: '#222' };
    for (const f of S.combat?.foes || []) out[f.name] = { color: col[foeState(f)] || '#a02525', label: (f.name.match(/\d+$/)?.[0] ? f.name[0] + f.name.match(/\d+$/)[0] : f.name.slice(0, 2)), dim: foeOut(f) };
    out[S.pc.name] = { color: '#2f6fc4', label: S.pc.name.slice(0, 1), ring: '#9fd0ff' };
    for (const [n, p] of Object.entries(S.people)) if (p.companion) out[n] = { color: '#3a9a6a', label: n.slice(0, 1) };
    return out;
}

/** The map window: tap Askyl (or nothing) then a square to move her. Before anyone acts, "Set up" lets you drag any token. */
async function showBattleMap() {
    if (!S?.combat?.map) return toast('No fight with a map right now.', 'warning');
    const c = ctx(); const id = `dme_bm_${Date.now()}`;
    let msgs = [];
    const draw = (root, sel) => {
        const m = bm(); const pc = S.pc.name; const t = turnOf(pc);
        const setup = root.querySelector('[data-o="setup"]')?.checked;
        const dash = root.querySelector('[data-o="dash"]')?.checked;
        const left = speedOf(pc) * (dash || t.dash ? 2 : 1) - t.moved;
        const hl = sel === pc && !setup ? BM.reachable(m, pc, Math.max(0, left), hostileTo(pc)) : [];
        root.querySelector('[data-map]').innerHTML = BM.renderSVG(m, mapTokens(), { highlight: hl, selected: sel });
        root.querySelector('[data-info]').innerHTML = esc(`${pc} at ${sq(pc)} · ${Math.max(0, left)} ft of movement left${msgs.length ? ` · ${msgs.at(-1)}` : ''}`);
    };
    const firstRound = S.combat.round === 1 && !S.combat.pcAttacked && !S.combat.foes.some((f) => f.acted);
    let h = `<h3>🗺️ Battle map</h3><div id="${id}"><div class="dme-row">`;
    h += '<label class="dme-field dme-check"><input type="checkbox" data-o="dash"><span>Dash (bonus action: one attack fewer)</span></label>';
    h += '<label class="dme-field dme-check"><input type="checkbox" data-o="disengage"><span>Disengage (bonus action: no opportunity attacks; one attack fewer)</span></label>';
    if (firstRound) h += '<label class="dme-field dme-check"><input type="checkbox" data-o="setup"><span>Set up: drag anyone to fix the layout (before anyone acts)</span></label>';
    h += '</div><div class="dme-muted" data-info></div><div data-map style="overflow:auto;max-height:70vh"></div><p class="dme-muted">Tap a square to move Askyl there (blue = within your movement). Tap a token to see who it is.</p></div>';
    let moved = false;
    await c.callGenericPopup(`<div class="dme-wrap dme-form">${h}</div>`, c.POPUP_TYPE.TEXT, '', {
        wide: true, large: true, allowVerticalScrolling: true, okButton: 'Close',
        onOpen: (pp) => {
            const root = pp.dlg.querySelector(`#${id}`);
            let sel = S.pc.name;
            draw(root, sel);
            root.addEventListener('change', () => draw(root, sel));
            root.addEventListener('click', (e) => {
                const tok = e.target.closest('[data-token]'); const cell = e.target.closest('[data-cell]');
                const setup = root.querySelector('[data-o="setup"]')?.checked;
                if (tok) {
                    const n = tok.getAttribute('data-token');
                    if (setup || n === S.pc.name) { sel = n; draw(root, sel); return; }
                    const f = S.combat.foes.find((x) => x.name === n);
                    msgs.push(`${n}: ${f ? foeState(f) : 'ally'}, ${distFt(S.pc.name, n)} ft from you`); draw(root, sel); return;
                }
                if (!cell) return;
                const [x, y] = cell.getAttribute('data-cell').split(',').map(Number);
                try {
                    if (setup) { const m = bm(); if (BM.occupant(m, x, y)) throw new Error('Someone is there.'); m.pos[sel] = [x, y]; msgs.push(`${sel} placed at ${BM.cellName(x, y)}`); ledger(`Map: ${sel} placed at ${BM.cellName(x, y)} (set-up)`); moved = true; }
                    else { const txt = movePC(BM.cellName(x, y), { dash: root.querySelector('[data-o="dash"]')?.checked, disengage: root.querySelector('[data-o="disengage"]')?.checked }); msgs.push(txt.split('\n')[0]); moved = true; if (/OPPORTUNITY/.test(txt)) toast(txt.split('\n').slice(1).join(' '), 'warning'); }
                } catch (err) { toast(err.message, 'warning'); }
                draw(root, sel);
            });
        },
    });
    if (moved) { await postNote(`🗺️ ${esc(msgs.filter((x) => /moves|placed/.test(x)).join(' · '))}`); }
}

// ---------------------------------------------------------------- attraction (0.18)
// Rolled by the engine the first time someone is met, hidden from the player, and moved only by events the DM reports.
// Her interest never creates theirs. Never rolled for anyone childlike, beasts, the mindless or companions.
const ATT = {
    openAt: 56, // d100 56-100: open to her (45%)
    closed: [
        ['taste', 'their taste or orientation does not run her way'],
        ['taken', 'they love someone else, and mean it'],
        ['vows', 'a vow, a faith or a duty they keep'],
        ['wary', 'she is too strange to them: the eyes, the marks, what she is'],
        ['cold', 'they are drawn to no one; it is not in them now'],
        ['business', 'she is business to them: a job, a tool, a customer'],
        ['afraid', 'she frightens them more than she draws them'],
        ['notyet', 'nothing yet: they have never thought of her that way (can change once they know her well)'],
    ],
    kind: { 1: 'lust', 2: 'lust', 3: 'romance', 4: 'romance', 5: 'both', 6: 'both' },
    pace: { 1: 'fast', 2: 'fast', 3: 'steady', 4: 'steady', 5: 'slow', 6: 'slow' },
    sparks: ['her face and eyes', 'the danger in her', 'how strange she is', 'something unguarded in her', 'her skill', 'her body', 'the way she talks', 'her kindness'],
    actsAt: { fast: 5, steady: 7, slow: 8 },
    chance: { fast: 4, steady: 3, slow: 2 }, // d6 at or under: a "maybe" event moves them a step
    stages: [
        [0, 0, 'nothing', 'nothing shows; play only their attitude'],
        [1, 2, 'noticed', 'a look held too long, small courtesies, curiosity about her'],
        [3, 4, 'interested', 'seeks her company, remembers what she said, small favours or gifts'],
        [5, 6, 'drawn', 'flirts in their own way, jealous of others near her, takes small risks for her'],
        [7, 8, 'wants', 'acts on it'],
        [9, 10, 'consumed', 'it rules them'],
    ],
};
const ATT_EVENTS = ['time', 'shared_risk', 'kindness', 'saw_her_power', 'flirt', 'intimacy', 'cruelty', 'slight', 'absence', 'rival', 'betrayal'];
const ATT_CHILD = /\b(child|children|boy|girl|kid|kids|baby|infant|toddler|urchin|youngling|lad|lass|youth|teen|teenage|minor|son|daughter)\b/i;

function attStage(m) { return ATT.stages.find(([a, b]) => m >= a && m <= b) || ATT.stages[0]; }

function attActs(a) {
    if (a.kind === 'lust') return 'a frank proposition, or a hand where it shouldn\'t be; wants her body, not her heart, and may never want more';
    if (a.kind === 'romance') return 'courtship: time alone, a gift that means something, a confession; wants to know her, and touch follows the heart, not before';
    return 'wants all of her: desire and courtship both, and may push for either';
}

/** Roll a person's hidden attraction to the PC. Returns null when they must not have one. */
function rollAttraction(name, p, a = {}) {
    if (p.companion || a.no_attraction) return { none: a.no_attraction ? 'not rolled (the DM marked them no_attraction)' : 'companion' };
    if (a.adult !== true && ATT_CHILD.test(`${name} ${p.notes || ''} ${p.wants || ''} ${a.notes || ''}`)) return { none: 'not rolled: reads as a child (if this is an adult, call dm_person with adult true)' };
    const r = d(100);
    if (r < ATT.openAt) {
        const c = ATT.closed[d(8) - 1];
        return { open: false, why: c[0], whyText: c[1], roll: r, day: S.scene.day };
    }
    const kind = ATT.kind[d(6)]; const pace = ATT.pace[d(6)]; const spark = ATT.sparks[d(8) - 1];
    const s = d(20);
    let meter = s >= 19 ? 3 : s >= 15 ? 2 : s >= 9 ? 1 : 0;
    if (pace === 'fast') meter += 2;
    return { open: true, kind, pace, spark, meter, roll: r, first: s, day: S.scene.day, log: [] };
}

function attLine(name, a) {
    if (!a || a.none) return '';
    if (!a.open) return `${name}: not drawn to her (${a.whyText}). Play only their attitude; her charm or flirting changes nothing.`;
    const [, , st, does] = attStage(a.meter);
    const acts = a.meter >= ATT.actsAt[a.pace];
    return `${name}: open · ${a.kind} · ${a.pace} · ${a.meter}/10 ${st} (drawn by ${a.spark}) — ${a.meter >= 7 || acts ? `READY TO ACT: ${attActs(a)}` : does}${!acts ? `; acts on it at ${ATT.actsAt[a.pace]}` : ''}.`;
}

/** Apply an event the DM reports. Returns the hidden result line. */
function attEvent(name, p, ev) {
    const a = p.att;
    if (!a || a.none) return `${name}: no attraction on record (${a?.none || 'none'}).`;
    if (!ATT_EVENTS.includes(ev)) throw new Error(`attraction_event must be one of: ${ATT_EVENTS.join(', ')}.`);
    if (!a.open) {
        if (ev === 'cruelty' || ev === 'betrayal') return `${name}: not drawn to her; this colours their attitude, not attraction.`;
        return `${name}: not drawn to her (${a.whyText}). ${ev === 'flirt' || ev === 'intimacy' ? 'Her move lands on nothing: they are oblivious, awkward, amused, polite or put off, by their attitude.' : 'Nothing changes.'}`;
    }
    const slot = `${S.scene.day}.${S.scene.watch}`;
    const before = a.meter;
    let step = 0; let note = '';
    const roll = () => d(6);
    const maybe = () => { const r = roll(); note = `d6 ${r} vs ${ATT.chance[a.pace]}`; return r <= ATT.chance[a.pace] ? 1 : 0; };
    const positive = ['time', 'shared_risk', 'kindness', 'saw_her_power', 'flirt', 'intimacy'].includes(ev);
    if (positive && a.lastUp === slot) return `${name}: already moved once this watch; nothing more until the next. ${attLine(name, a)}`;
    switch (ev) {
        case 'time': step = maybe(); break;
        case 'shared_risk': step = 1; break;
        case 'kindness': step = a.kind === 'lust' ? maybe() : 1; break;
        case 'saw_her_power': step = a.kind === 'romance' ? maybe() : 1; break;
        case 'flirt': {
            const r = roll(); const need = { fast: 3, steady: 2, slow: 1 }[a.pace];
            note = `d6 ${r} vs ${need}`;
            if (r <= need) step = 1; else if (a.pace === 'slow' && a.meter < 3 && r === 6) { step = -1; note += ': too much, too soon'; }
            break;
        }
        case 'intimacy':
            if (a.kind === 'romance' && a.meter < 5) { const r = roll(); note = `d6 ${r}: too soon for their heart`; step = r <= 2 ? -1 : 0; } else step = 1;
            break;
        case 'cruelty': step = -2; break;
        case 'slight': step = -1; break;
        case 'absence': step = a.pace === 'fast' || a.kind === 'lust' ? -1 : (roll() <= 2 ? -1 : 0); break;
        case 'rival': step = a.kind === 'lust' ? 0 : (roll() <= 3 ? -1 : 0); if (a.meter >= 5) note = 'jealous'; break;
        case 'betrayal': step = -3; break;
    }
    a.meter = Math.max(0, Math.min(10, a.meter + step));
    if (positive && step > 0) a.lastUp = slot;
    a.log = (a.log || []).concat([`D${S.scene.day} ${ev} ${before}→${a.meter}${note ? ` (${note})` : ''}`]).slice(-12);
    return `${name}: ${ev} ${step > 0 ? '+' : ''}${step}${note ? ` (${note})` : ''} → ${attLine(name, a)}`;
}

/** A friend who was "not yet" may open once they know her well (Bond 3+). Rolled once. */
function attBondCheck(name, p) {
    const a = p.att;
    if (!a || a.open !== false || a.why !== 'notyet' || a.bondTried || (p.bond || 0) < 3) return '';
    a.bondTried = true;
    const r = d(6);
    if (r < 4) return `${name}: Bond ${p.bond} — still only a friend (d6 ${r}).`;
    Object.assign(a, { open: true, kind: ATT.kind[d(6)], pace: 'slow', spark: ATT.sparks[d(8) - 1], meter: 2, log: [`D${S.scene.day} opened at Bond ${p.bond} (d6 ${r})`] });
    return `${name}: knowing her has changed something (d6 ${r}) → ${attLine(name, a)}`;
}

const ATT_RULES = 'ATTRACTION (engine-rolled, hidden; this replaces the ATTRACTION pool roll in the procedures): the engine rolled each person\'s attraction to the PC the first time they were met. Play it exactly: someone not drawn to her stays as their attitude makes them, however she flirts. Someone open shows the stage the line names, in their own way, and acts only when it says READY TO ACT. Her interest never creates theirs, and you never raise it to please the player. Report what happens between them with dm_person attraction_event (time, shared_risk, kindness, saw_her_power, flirt, intimacy, cruelty, slight, absence, rival, betrayal): the engine moves the meter. Never write attraction into notes, and never tell the player; she reads the tells with Insight (DC 15, or their Deception if they hide it), and a failed read is a wrong read. It is desire, not consent or loyalty, and in cruel places it can be about owning her. Never for anyone under 18 or childlike: dm_person no_attraction true.';

// ---------------------------------------------------------------- people

async function showPeople() {
    if (!S) return noCampaign();
    const rows = Object.entries(S.people);
    let h = '<h3>People</h3>';
    if (!rows.length) h += '<p class="dme-muted">Nobody yet.</p>';
    else {
        h += '<table><tr><th>Name</th><th>Attitude</th><th>Bond</th><th>Wants</th><th>Last seen</th></tr>';
        for (const [n, p] of rows) h += `<tr><td><b>${esc(n)}</b>${p.companion ? ' <span class="dme-pill">companion</span>' : ''}${p.present ? ' <span class="dme-pill">here</span>' : ''}${p.companion && p.hpMax ? ` <span class="dme-pill">HP ${p.hp}/${p.hpMax}</span>` : ''}<div class="dme-muted">${esc(p.notes)}</div></td><td>${esc(p.attitude)}</td><td>${p.bond || 0}/5</td><td>${esc(p.wants)}</td><td>${p.lastSeen ? 'Day ' + p.lastSeen : ''}</td></tr>`;
        h += '</table>';
    }
    const r = await popup(h, { customButtons: [{ text: '✏️ Edit', result: 1001 }] });
    if (r === 1001) await editPeople();
}

async function editPeople() {
    const rows = Object.entries(S.people).map(([name, p]) => ({ name, ...p }));
    const h = '<h3>People</h3>' + editTable('people', [
        { k: 'name', label: 'Name' }, { k: 'attitude', label: 'Attitude', def: 'Indifferent' }, { k: 'bond', label: 'Bond', type: 'number', def: 0 },
        { k: 'wants', label: 'Wants' }, { k: 'notes', label: 'Notes' }, { k: 'present', label: 'Here', type: 'check' }, { k: 'companion', label: 'Comp.', type: 'check' },
        { k: 'hp', label: 'HP', type: 'number' }, { k: 'hpMax', label: 'Max', type: 'number' },
    ], rows, '+ Add person');
    const out = await formPopup(h);
    if (!out) return;
    const next = {}; const sum = [];
    for (const r of out.tables.people) {
        const name = String(r.name).trim(); if (!name) continue;
        const old = S.people[name] || {};
        next[name] = { ...old, attitude: r.attitude, bond: Math.max(0, Math.min(5, Number(r.bond) || 0)), wants: r.wants, notes: r.notes, present: !!r.present, companion: !!r.companion };
        if (r.hpMax) { next[name].hp = Number(r.hp) || 0; next[name].hpMax = Number(r.hpMax) || 0; }
        if (!S.people[name]) sum.push(`+${name}`);
        else if (JSON.stringify(old) !== JSON.stringify(next[name])) sum.push(`${name} updated`);
    }
    for (const n of Object.keys(S.people)) if (!next[n]) sum.push(`-${n}`);
    S.people = next;
    await commitEdit(sum);
}

// ---------------------------------------------------------------- world, truths, rest, new day

async function showWorld() {
    if (!S) return noCampaign();
    const sc = S.scene;
    let h = `<h3>Now</h3><p>Day ${sc.day}, Watch ${sc.watch}/6 · ${esc(sc.location)} (Danger ${sc.danger}) · ${esc(sc.mode)}<br>Renown ${sc.renown || 0} · Standing here ${sc.standing || 0}${sc.mode === 'Wilderness' && sc.travel ? '<br>' + esc(sc.travel) : ''}</p>`;
    h += '<h3>What people are talking about</h3>';
    const act = activeFronts().filter((f) => f.clock > 0);
    if (!act.length) h += '<p class="dme-muted">Nothing anyone talks about yet.</p>';
    for (const f of act) h += `<p><b>${esc(f.name)}</b> <span class="dme-pill">${f.clock}/${f.max || 8}</span>${f.region ? ` <span class="dme-muted">${esc(f.region)}</span>` : ''}<br>${esc(f.publicFace)}</p>`;
    if (S.scales.length) h += `<h3>Scales</h3>${S.scales.map((x) => { const n = x.max - x.min; const pos = Math.round(((x.value - x.min) / (n || 1)) * 10); return `<p><b>${esc(x.name)}</b><br><span class="dme-muted">${esc(x.left)}</span> ${'━'.repeat(pos)}●${'━'.repeat(10 - pos)} <span class="dme-muted">${esc(x.right)}</span> <span class="dme-pill">${x.value > 0 ? '+' : ''}${x.value}</span></p>`; }).join('')}`;
    if (S.clocks.length) h += `<h3>Clocks</h3><p>${S.clocks.map((c) => `<span class="dme-pill">${esc(c.name)} ${c.cur}/${c.max}${c.stage ? ' · ' + esc(c.stage) : ''}</span>`).join('')}</p>`;
    if (S.threats.length) h += `<h3>Open threats</h3><ul>${S.threats.map((t) => `<li>${esc(t.text)} <span class="dme-muted">(seen ${t.seen}×)</span></li>`).join('')}</ul>`;
    h += '<h3>World log</h3>';
    h += S.log.length ? `<ul>${S.log.slice(-25).reverse().map((e) => `<li><b>Day ${e.day}</b> — ${esc(e.text)}</li>`).join('')}</ul>` : '<p class="dme-muted">Empty.</p>';
    h += `<h3>Recent changes</h3><ul>${S.ledger.slice(-15).reverse().map((e) => `<li><span class="dme-muted">Day ${e.day}</span> ${esc(e.t)}</li>`).join('')}</ul>`;
    const grow = activeFronts().length < (S.meta.frontTarget || FRONT_TARGET);
    const r = await popup(h, { customButtons: [{ text: '✏️ Edit scene & clocks', result: 1001 }, ...(grow ? [{ text: '🌱 Grow a Front now', result: 1002 }] : [])] });
    if (r === 1001) await editWorld();
    if (r === 1002) { S.meta.spawnPending = true; await runSpawnIfPending(); }
}

async function editWorld() {
    const sc = S.scene;
    let h = '<h3>Scene</h3><div class="dme-row">' + field('Day', 'day', sc.day, 'number') + field('Watch', 'watch', sc.watch, 'number') + field('Danger', 'danger', sc.danger, 'number') + field('Chaos', 'chaos', sc.chaos, 'number') + field('Tension', 'tension', sc.tension, 'number') + field('Renown', 'renown', sc.renown || 0, 'number') + field('Standing', 'standing', sc.standing || 0, 'number') + '</div>';
    h += field('Location', 'location', sc.location) + field('Weapons drawn', 'weapons', sc.weapons);
    h += `<div class="dme-row">${field('World Fronts to keep active', 'frontTarget', S.meta.frontTarget || FRONT_TARGET, 'number')}${field('Days between new Fronts', 'frontEvery', S.meta.frontEvery ?? 3, 'number')}</div>`;
    h += '<p class="dme-muted">Changing the day here does not roll the world. Use 🌅 New day for that.</p>';
    h += '<h3>Clocks</h3>' + editTable('clocks', [{ k: 'name', label: 'Clock' }, { k: 'cur', label: 'Now', type: 'number', def: 0 }, { k: 'max', label: 'Max', type: 'number', def: 6 }, { k: 'stage', label: 'Stage' }], S.clocks, '+ Add clock');
    h += '<h3>Scales</h3>' + editTable('scales', [{ k: 'name', label: 'Scale' }, { k: 'left', label: 'Left end' }, { k: 'right', label: 'Right end' }, { k: 'value', label: 'Now', type: 'number', def: 0 }, { k: 'min', label: 'Min', type: 'number', def: -5 }, { k: 'max', label: 'Max', type: 'number', def: 5 }, { k: 'note', label: 'Note' }], S.scales, '+ Add scale');
    h += '<h3>Open threats</h3>' + editTable('threats', [{ k: 'text', label: 'Threat' }, { k: 'seen', label: 'Seen', type: 'number', def: 1 }], S.threats, '+ Add threat');
    const out = await formPopup(h);
    if (!out) return;
    const f = out.fields; const sum = [];
    for (const k of ['day', 'watch', 'danger', 'chaos', 'tension', 'renown', 'standing']) if (Number(f[k]) !== Number(sc[k] || 0)) { sum.push(`${k} ${sc[k]}→${f[k]}`); sc[k] = Number(f[k]); }
    for (const k of ['location', 'weapons']) if (f[k] !== sc[k]) { sum.push(`${k}: ${f[k]}`); sc[k] = f[k]; }
    if (Number(f.frontTarget) !== (S.meta.frontTarget || FRONT_TARGET)) { S.meta.frontTarget = Math.max(0, Number(f.frontTarget) || 0); sum.push(`World Fronts kept active: ${S.meta.frontTarget}`); }
    if (Number(f.frontEvery) !== (S.meta.frontEvery ?? 3)) { S.meta.frontEvery = Math.max(0, Number(f.frontEvery) || 0); sum.push(`days between new Fronts: ${S.meta.frontEvery}`); }
    const clocks = out.tables.clocks.filter((c) => String(c.name).trim()).map((c) => ({ name: c.name.trim(), cur: Number(c.cur) || 0, max: Number(c.max) || 1, stage: c.stage || '' }));
    if (JSON.stringify(clocks) !== JSON.stringify(S.clocks.map((c) => ({ name: c.name, cur: c.cur, max: c.max, stage: c.stage || '' })))) { S.clocks = clocks; sum.push('clocks updated'); }
    const scales = out.tables.scales.filter((x) => String(x.name).trim()).map((x) => ({ name: x.name.trim(), left: x.left || '', right: x.right || '', value: Number(x.value) || 0, min: Number(x.min) || 0, max: Number(x.max) || 0, note: x.note || '' }));
    if (JSON.stringify(scales) !== JSON.stringify(S.scales.map((x) => ({ name: x.name, left: x.left || '', right: x.right || '', value: x.value, min: x.min, max: x.max, note: x.note || '' })))) { S.scales = scales; sum.push('scales updated'); }
    const threats = out.tables.threats.filter((t) => String(t.text).trim()).map((t) => ({ text: t.text.trim(), seen: Number(t.seen) || 1 }));
    if (JSON.stringify(threats) !== JSON.stringify(S.threats)) { S.threats = threats; sum.push('threats updated'); }
    await commitEdit(sum);
}

async function showTruths() {
    if (!S) return noCampaign();
    const c = ctx();
    const ok = await c.callGenericPopup('<div class="dme-wrap"><div class="dme-warn"><b>Spoilers.</b> The DM\'s hidden truths: secret rolls, who is attracted to her, true motives, and what is really behind the World Fronts. Open anyway?</div></div>', c.POPUP_TYPE.CONFIRM, '', { okButton: 'Show me', cancelButton: 'No' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
    let h = '<h3>Truths</h3>';
    h += S.truths.length ? `<table>${S.truths.map((t) => `<tr><td><b>${esc(t.key)}</b><div class="dme-muted">Day ${t.day}</div></td><td>${esc(t.text)}</td></tr>`).join('')}</table>` : '<p class="dme-muted">None recorded.</p>';
    const secret = S.npcRolls.filter((r) => r.secret);
    const atts = Object.entries(S.people).filter(([, p]) => p.att && !p.att.none);
    if (atts.length) h += `<h3>Attraction</h3><ul>${atts.map(([n, p]) => `<li>${esc(attLine(n, p.att))}${p.att.log?.length ? `<div class="dme-muted">${esc(p.att.log.join(' · '))}</div>` : ''}</li>`).join('')}</ul>`;
    if (secret.length) h += `<h3>Secret NPC rolls</h3><ul>${secret.slice(-15).reverse().map((r) => `<li><span class="dme-muted">Day ${r.day}</span> ${esc(r.text)}${r.reason ? ` <span class="dme-muted">(${esc(r.reason)})</span>` : ''}</li>`).join('')}</ul>`;
    if (S.fronts.length) {
        h += '<h3>World Fronts</h3>';
        for (const f of S.fronts) {
            h += `<details class="dme-spell"><summary><b>#${f.id} ${esc(f.name)}</b> <span class="dme-pill">${f.clock}/${f.max || 8}</span> <span class="dme-muted">${esc(f.status)} · ${esc(f.scale || '')} · Threat ${esc(f.threat || '?')} · born Day ${f.born || '?'}</span></summary>`;
            for (const [k, label] of [['publicFace', 'Public face'], ['truth', 'Truth'], ['stages', 'Stages'], ['nextMove', 'Next move'], ['hooks', 'Hooks'], ['branches', 'Branches'], ['ending', 'Ending if ignored'], ['seed', 'Seed']]) if (f[k]) h += `<p><b>${label}:</b> ${esc(f[k])}</p>`;
            h += '</details>';
        }
    }
    return popup(h);
}

async function doRest() {
    if (!S) return noCampaign();
    const c = ctx();
    const r = await c.callGenericPopup('<div class="dme-wrap"><h3>Rest</h3><p>Short rest (1 hour) restores short-rest uses. Long rest (8 hours) restores short- and long-rest uses and removes one level of exhaustion.</p><p class="dme-muted">Rests give no HP. Wounds heal day by day (bed rest heals fastest), and the DM applies it each new day. One long rest per day.</p></div>', c.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Cancel', customButtons: [{ text: 'Short rest', result: 1001 }, { text: 'Long rest', result: 1002 }] });
    if (r !== 1001 && r !== 1002) return;
    const long = r === 1002;
    if (long && S.meta.lastLongRest === S.scene.day) {
        await c.callGenericPopup(`<div class="dme-wrap"><h3>Already rested</h3><p>${esc(S.pc.name || 'She')} already took a long rest on Day ${S.scene.day}. Only one long rest counts per 24 hours, so this one restores nothing.</p><p class="dme-muted">Start the next day with 🌅 New day first.</p></div>`, c.POPUP_TYPE.TEXT);
        return;
    }
    if (long) S.meta.lastLongRest = S.scene.day;
    const restored = [];
    for (const res of Object.values(S.res)) {
        if (res.reset === 'short' || (long && res.reset === 'long')) {
            if (res.cur !== res.max) { restored.push(`${res.label} ${res.cur}→${res.max}`); res.cur = res.max; }
        }
    }
    if (long && S.pc.exhaustion > 0) { S.pc.exhaustion -= 1; restored.push(`exhaustion ${S.pc.exhaustion}`); }
    if (long) S.pc.deathSaves = { s: 0, f: 0 };
    ledger(`${long ? 'Long' : 'Short'} rest: ${restored.join(', ') || 'nothing to restore'}${long && S.mind.scars.length ? ` (Mind: check the trance for flashbacks per her Scars; Strain ${S.mind.strain})` : ''}`);
    refreshWorld();
    await postNote(`🛏️ <b>${long ? 'Long' : 'Short'} rest.</b> ${esc(restored.join(', ') || 'Nothing to restore.')}`);
}

async function doNewDay() {
    if (!S) return noCampaign();
    const c = ctx();
    const grow = activeFronts().length < (S.meta.frontTarget || FRONT_TARGET);
    const ok = await c.callGenericPopup(`<div class="dme-wrap"><h3>🌅 New day</h3><p>Move to <b>Day ${S.scene.day + 1}</b>, Watch 1. The engine rolls the world's dice for the day (Chaos, World Fronts, Town Event, World Knocks), and the DM uses them in the next reply.${grow && (!S.meta.lastFrontDay || S.scene.day + 1 - S.meta.lastFrontDay >= (S.meta.frontEvery ?? 3)) ? ' The world may also grow a new World Front.' : ''}</p></div>`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Begin the day', cancelButton: 'Cancel' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
    advanceDay();
    refreshWorld();
    const pub = S.log.filter((e) => e.day === S.scene.day).map((e) => e.text);
    await postNote(`🌅 <b>Day ${S.scene.day} begins.</b> ${esc(pub.join(' ') || 'The world turns.')}`);
    await runSpawnIfPending();
}

// ---------------------------------------------------------------- sync

function recentChatText(n = SYNC_MESSAGES) {
    const chat = ctx().chat || [];
    const out = [];
    for (let i = chat.length - 1; i >= 0 && out.length < n; i--) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        out.unshift(`${m.is_user ? 'PLAYER' : 'DM'} (${m.name}): ${String(m.mes || '').replace(/<[^>]+>/g, '').slice(0, 4000)}`);
    }
    return out.join('\n\n');
}

function stateSummaryForAI() {
    return JSON.stringify({ scene: S.scene, pc: S.pc, uses: Object.values(S.res), items: S.items, coin: S.coin, prepared: S.spells.prepared, spellbook: S.spells.book, people: Object.fromEntries(Object.entries(S.people).map(([n, p]) => { const { att, ...rest } = p; return [n, rest]; })), clocks: S.clocks, threats: S.threats, combat: S.combat, notes: S.notes });
}

async function doSync() {
    if (!S) return noCampaign();
    if (busy) return toast('Busy with another job; try again in a moment.', 'warning');
    busy = true;
    let ops;
    try {
        toast('Reading the recent story against the sheet…');
        const toolDocs = TOOLS.filter((t) => !['dm_truth', 'dm_combat', 'dm_check', 'dm_roll', 'dm_encounter'].includes(t.name)).map((t) => `${t.name}: ${t.description} Args: ${JSON.stringify(t.properties)}`).join('\n');
        const system = 'You audit a tabletop campaign tracker against the story. You answer with one JSON object and nothing else.';
        const prompt = `TRACKER STATE (JSON):\n${stateSummaryForAI()}\n\nRECENT STORY (oldest first):\n${recentChatText()}\n\nTASK: find changes the story clearly shows that the tracker does not have, or has wrong: HP, conditions, uses spent, items gained or lost or moved, coin, spells prepared, people met or attitudes changed, who is present, scene (watch, location), clocks, threats. Only what the story states plainly; no guesses, no hidden facts. Never advance the day. Ignore anything the tracker already shows.\n\nTOOLS YOU MAY USE:\n${toolDocs}\n\nReturn: {"ops":[{"tool":"dm_item","args":{...},"why":"short quote or reason"}]}. Return {"ops":[]} if the tracker is right.`;
        const j = extractJson(await askAI(system, prompt));
        ops = Array.isArray(j?.ops) ? j.ops.filter((o) => TOOL[o.tool] && !['dm_truth', 'dm_combat', 'dm_check', 'dm_roll', 'dm_encounter'].includes(o.tool)).map((o) => { if (o.tool === 'dm_scene' && o.args) delete o.args.day; return o; }) : null;
        if (!ops) throw new Error('The AI did not return a usable answer.');
    } catch (e) {
        busy = false;
        return toast(`Sync failed: ${e.message}`, 'error');
    }
    busy = false;
    if (!ops.length) return toast('Sync: the sheet matches the story.', 'success');
    const c = ctx();
    let chosen = null;
    const html = `<div class="dme-wrap"><h3>🔁 Sync: proposed fixes</h3><p class="dme-muted">Untick anything you don't want.</p>${ops.map((o, i) => `<label class="dme-op"><input type="checkbox" data-i="${i}" checked> <b>${esc(TOOL[o.tool].displayName)}</b>: ${esc(Object.entries(o.args || {}).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', '))}<div class="dme-muted">${esc(o.why || '')}</div></label>`).join('')}</div>`;
    const r = await c.callGenericPopup(html, c.POPUP_TYPE.CONFIRM, '', {
        okButton: 'Apply', cancelButton: 'Cancel', wide: true, allowVerticalScrolling: true, leftAlign: true,
        onClosing: (p) => { chosen = [...p.dlg.querySelectorAll('input[data-i]')].filter((x) => x.checked).map((x) => ops[Number(x.getAttribute('data-i'))]); return true; },
    });
    if (r !== c.POPUP_RESULT.AFFIRMATIVE || !chosen?.length) return;
    const results = [];
    for (const o of chosen) {
        try { results.push(TOOL[o.tool].action(o.args || {})); } catch (e) { results.push(`✗ ${o.tool}: ${e.message}`); }
    }
    refreshWorld();
    await postNote(`🔁 <b>Synced:</b> ${esc(results.join(' · '))}`);
}

// ---------------------------------------------------------------- chronicle

// The chronicle is the campaign's written history, kept in the chat's metadata and sent to the DM
// as THE STORY SO FAR. With it, old messages can be hidden from the prompt without being forgotten.
const INJECT_STORY = 'dm_engine_story';
const CHRON_BATCH_CHARS = 50000;  // chat text per volume
const CHRON_MSG_CHARS = 9000;     // longest single message passed to the chronicler
const CHRON_KEEP_FULL = 3;        // the newest volumes are sent in full; older ones fold into the Saga
const CHRON_FOLD_CHARS = 24000;   // fold once the full volumes grow past this
const TRIM_KEEP = 12;             // story messages left visible after a trim
let chronJob = null;              // { k, n } while the chronicle is being written

function chron(create = false) {
    const md = ctx().chatMetadata;
    if (!md) return null;
    if (!md.dme_chronicle) { if (!create) return null; md.dme_chronicle = {}; }
    const cr = md.dme_chronicle;
    cr.volumes = Array.isArray(cr.volumes) ? cr.volumes : [];
    cr.saga = cr.saga || '';
    cr.sagaThrough = Number(cr.sagaThrough) || 0;   // volumes 1..sagaThrough are folded into the Saga
    cr.threads = cr.threads || '';
    cr.through = Number.isInteger(cr.through) ? cr.through : -1;
    return cr;
}

/** Index of the last chat message the chronicle covers, found again by date if messages moved. */
function chronThrough(cr) {
    const chat = ctx().chat || [];
    if (!cr || cr.through < 0) return -1;
    if (cr.throughDate && chat[cr.through]?.send_date !== cr.throughDate) {
        const i = chat.findIndex((m) => m?.send_date === cr.throughDate);
        if (i >= 0) return i;
    }
    return Math.min(cr.through, chat.length - 1);
}

const toolCallsOf = (m) => m?.extra?.tool_invocations || m?.extra?.dme_tool_invocations;
const isEngineNote = (m) => m?.name === 'DM Engine';
const isStoryMessage = (m) => m && !isEngineNote(m) && !Array.isArray(toolCallsOf(m)) && String(m.mes || '').trim() !== '';
const SECRET_KEYS = /^(truth|secret|hidden)/i;

function plainText(html) {
    return String(html || '')
        .replace(/<dm>[\s\S]*?<\/dm>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
        .trim();
}

/** One chat message as the chronicler reads it. Hidden truths never go in. */
function chronLine(m, i) {
    if (!m) return '';
    const calls = toolCallsOf(m);
    if (Array.isArray(calls)) {
        const parts = calls.filter((t) => t?.name !== 'dm_truth').map((t) => {
            let a = t.parameters;
            try { a = typeof a === 'string' ? JSON.parse(a) : a; } catch { /* keep as text */ }
            if (a && typeof a === 'object') a = Object.fromEntries(Object.entries(a).filter(([k]) => !SECRET_KEYS.test(k)));
            return `${t.name} ${JSON.stringify(a ?? {}).slice(0, 400)} → ${String(t.result ?? '').slice(0, 300)}`;
        });
        return parts.length ? `#${i} ENGINE (DM's tool calls): ${parts.join(' | ')}` : '';
    }
    let text = plainText(m.mes);
    if (!text) return '';
    if (text.length > CHRON_MSG_CHARS) text = `${text.slice(0, CHRON_MSG_CHARS)} […]`;
    const who = isEngineNote(m) ? 'ENGINE' : m.is_user ? `PLAYER (${m.name})` : `DM (${m.name})`;
    return `#${i} ${who}: ${text}`;
}

/** Split the chat after `from` into sections of about CHRON_BATCH_CHARS each. */
function chronBatches(from) {
    const chat = ctx().chat || [];
    const batches = [];
    let cur = null;
    for (let i = Math.max(0, from); i < chat.length; i++) {
        const line = chronLine(chat[i], i);
        if (!line) continue;
        if (!cur || cur.text.length + line.length > CHRON_BATCH_CHARS) { cur = { from: i, to: i, text: '' }; batches.push(cur); }
        cur.text += (cur.text ? '\n\n' : '') + line;
        cur.to = i;
    }
    // A short tail joins the section before it rather than making a thin volume.
    if (batches.length > 1 && batches.at(-1).text.length < 8000) {
        const tail = batches.pop();
        const prev = batches.at(-1);
        prev.text += `\n\n${tail.text}`; prev.to = tail.to;
    }
    for (const b of batches) {
        const days = [];
        for (let i = b.from; i <= b.to; i++) { const dd = chat[i]?.extra?.dme?.scene?.day; if (dd) days.push(dd); }
        b.days = days.length ? [Math.min(...days), Math.max(...days)] : null;
    }
    return batches;
}

const CHRON_SYSTEM = 'You are the chronicler of a solo tabletop roleplaying campaign. You write the canonical record of what happened, which the game master will read instead of the old chat. You write a precise factual record, not fiction, and you never invent, guess, or embellish.';

function chronPrompt(b, prevText, threads, volNo, isLast) {
    const pc = S.pc.name || 'the player character';
    const people = Object.values(S.people || {}).map((p) => p.name).filter(Boolean);
    const dayNote = b.days ? `The engine's records place this section on Day ${b.days[0]}${b.days[1] !== b.days[0] ? ` to Day ${b.days[1]}` : ''}.` : '';
    const nowNote = isLast ? ` As of the newest message it is Day ${S.scene.day}, Watch ${S.scene.watch}/6, at ${S.scene.location || 'an unrecorded place'}.` : '';
    return `CAMPAIGN: ${pc} (${S.pc.cls || 'adventurer'}), played by the player; the DM runs everyone else.
${people.length ? `NAMES ON RECORD (spell them this way): ${people.join(', ')}\n` : ''}
END OF THE PREVIOUS VOLUME (for continuity only; do not repeat it):
${prevText ? prevText.slice(-3000) : '(none: this is the first volume)'}

OPEN THREADS AS LAST RECORDED:
${threads || '(none yet)'}

NEW CHAT SECTION, messages #${b.from} to #${b.to}, oldest first. ${dayNote}${nowNote}
${b.text}

TASK: write Volume ${volNo}, covering only the new section, then rewrite the open threads.

Answer in exactly this form:

### VOLUME
Day X to Day Y: a short title
(entries)

### THREADS
(the full, current list)

THE VOLUME
- Entries in time order. Start each scene on a new line with "Day N, <time of day or watch if known>, <place>:".
- Past tense, third person, plain and specific. For each scene record: what ${pc} did and why; what the others said and did; deals and their exact terms, prices, promises, threats, names, and anything revealed (keep those lines close to verbatim); checks and attacks only where the outcome mattered, with the result; fights (who, how they went, injuries taken and dealt, kills, spells and resources used); what was gained, lost, spent, given, or left where; decisions and the reasons given; and how each person ${pc} dealt with left things (their attitude, what they want, what they now know about her).
- Keep specifics: numbers, names, places, items, coin. Leave out scenery, weather, and repetition.
- End the volume with "Rulings:" listing any ruling the DM or player settled (how a rule, ability, item, or house rule works at this table) and any retcon. Write "Rulings: none" if there were none.
- As long as the section needs: usually 400 to 1200 words.

THE THREADS (replace the old list: carry forward everything still true, update what changed, drop what is resolved), short bullets under these headings:
Promises and debts · Deals and terms · People (one line each: stance toward ${pc}, last contact, what they want) · Enemies and who is hunting her · Her goals · Open questions she knows of · Her things not on her (where) · Lasting injuries and conditions · Rulings in force (keep every ruling from earlier lists)

RULES
- Only what the chat shows. PLAYER lines are what ${pc} said, did, or tried; DM lines are what happened.
- OOC talk between player and DM is not an event. Apply its rulings, retcons, and corrections: record only the corrected version.
- ENGINE lines are bookkeeping facts (tool calls, rests, sync notes); use them, but don't narrate the bookkeeping.
- Never include hidden truths, secret motives, or the meaning of secret rolls that ${pc} has not learned in play.`;
}

function parseVolume(out) {
    const t = String(out || '').replace(/\r/g, '');
    const vi = t.search(/^#{1,4}\s*VOLUME\b.*$/mi);
    const ti = t.search(/^#{1,4}\s*THREADS\b.*$/mi);
    let vol = ti >= 0 ? t.slice(Math.max(0, vi), ti) : t.slice(Math.max(0, vi));
    let thr = ti >= 0 ? t.slice(ti) : '';
    vol = vol.replace(/^#{1,4}\s*VOLUME\b.*\n?/i, '').trim();
    thr = thr.replace(/^#{1,4}\s*THREADS\b.*\n?/i, '').trim();
    const title = (vol.split('\n')[0] || '').replace(/^[#*\s]+|[*\s]+$/g, '').slice(0, 120);
    return { title, text: vol, threads: thr };
}

function sagaPrompt(saga, volumes, threads) {
    return `SAGA SO FAR:
${saga || '(empty: start it)'}

VOLUMES TO FOLD IN:
${volumes.map((v) => `VOLUME ${v.n}:\n${v.text}`).join('\n\n')}

CURRENT OPEN THREADS (for reference):
${threads || '(none)'}

TASK: rewrite the Saga so it includes these volumes. The Saga is the condensed canonical history of the campaign: chronological, grouped by day ranges, past tense, plain.
- Keep every named person, place, faction, and item that matters; every deal, debt, promise, betrayal, kill, injury, and scar; anything learned; and every ruling (in a "Rulings:" list at the end).
- Compress moment-to-moment action into outcomes. Keep a line of dialogue only when it set terms or revealed something.
- Under 3000 words. Never drop a fact that could still matter.
Answer with the Saga text only.`;
}

const chatIdNow = () => { const c = ctx(); return typeof c.getCurrentChatId === 'function' ? c.getCurrentChatId() : (c.chatId ?? null); };

async function writeChronicle() {
    if (!S) return noCampaign();
    if (chronJob) return toast(`Still writing volume ${chronJob.k} of ${chronJob.n}…`);
    const c = ctx();
    const cr = chron(true);
    if (cr.draft?.volumes?.length) return reviewChronicleDraft();
    const batches = chronBatches(chronThrough(cr) + 1);
    if (!batches.length) return toast('The chronicle is up to date.', 'success');
    const go = await c.callGenericPopup(`<div class="dme-wrap"><h3>📖 Write the chronicle</h3><p>${batches.length} new volume${batches.length > 1 ? 's' : ''}, covering messages #${batches[0].from} to #${batches.at(-1).to}.</p><p class="dme-muted">About a minute per volume. Stay on this chat while it runs; you'll review every volume before it's saved.</p></div>`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Write', cancelButton: 'Cancel' });
    if (go !== c.POPUP_RESULT.AFFIRMATIVE) return;
    const chatId = chatIdNow();
    const chat = c.chat;
    chronJob = { k: 1, n: batches.length };
    const draft = { volumes: [], threads: cr.threads, saga: null, sagaThrough: null, through: cr.through, throughDate: cr.throughDate };
    cr.draft = draft;
    let failed = null;
    try {
        for (const [k, b] of batches.entries()) {
            chronJob.k = k + 1;
            toast(`Chronicle: writing volume ${k + 1} of ${batches.length}…`);
            const prev = draft.volumes.at(-1)?.text || cr.volumes.at(-1)?.text || cr.saga.slice(-3000);
            const n = cr.volumes.length + draft.volumes.length + 1;
            const v = parseVolume(await askAI(CHRON_SYSTEM, chronPrompt(b, prev, draft.threads, n, k === batches.length - 1), 12000));
            if (chatIdNow() !== chatId) throw new Error('the chat changed while it was writing');
            if (v.text.length < 80) throw new Error('the AI returned no usable volume');
            draft.volumes.push({ n, from: b.from, to: b.to, days: b.days, title: v.title, text: v.text });
            if (v.threads) draft.threads = v.threads;
            draft.through = b.to;
            draft.throughDate = chat[b.to]?.send_date;
            await c.saveMetadata();
        }
        const full = [...cr.volumes.filter((v) => v.n > cr.sagaThrough), ...draft.volumes];
        const chars = full.reduce((a, v) => a + v.text.length, 0);
        if (full.length > CHRON_KEEP_FULL && (chars > CHRON_FOLD_CHARS || full.length > CHRON_KEEP_FULL + 2)) {
            const fold = full.slice(0, full.length - CHRON_KEEP_FULL);
            toast('Chronicle: condensing older volumes into the Saga…');
            const saga = String(await askAI(CHRON_SYSTEM, sagaPrompt(cr.saga, fold, draft.threads), 12000)).trim();
            if (chatIdNow() !== chatId) throw new Error('the chat changed while it was writing');
            if (saga.length > 200) { draft.saga = saga; draft.sagaThrough = fold.at(-1).n; }
        }
        await c.saveMetadata();
    } catch (e) {
        failed = e;
    } finally {
        chronJob = null;
    }
    if (chatIdNow() !== chatId) return toast('The chronicle stopped because the chat changed. Open that chat again to review what was written.', 'warning');
    if (!draft.volumes.length) { delete cr.draft; await c.saveMetadata(); return toast(`Chronicle failed: ${failed?.message || 'nothing written'}`, 'error'); }
    if (failed) toast(`Chronicle stopped early (${failed.message}). Review and save what was written, then press Write again to continue.`, 'warning');
    await reviewChronicleDraft();
}

const area = (key, val, rows = 14) => `<textarea data-f="${key}" class="text_pole dme-area" rows="${rows}">${esc(val)}</textarea>`;

async function reviewChronicleDraft() {
    if (chronJob) return toast(`Still writing volume ${chronJob.k} of ${chronJob.n}; the review opens by itself when it's done.`);
    const c = ctx();
    const cr = chron(false);
    const draft = cr?.draft;
    if (!draft?.volumes?.length) return toast('No draft to review.');
    let h = `<h3>📖 Review the new chronicle</h3><p class="dme-muted">Correct anything wrong or missing, then Save. Cancel keeps the draft for later.</p>`;
    draft.volumes.forEach((v, i) => { h += `<h3>Volume ${v.n} <span class="dme-muted">messages #${v.from}–#${v.to}</span></h3>${area(`v${i}`, v.text)}`; });
    if (draft.saga !== null) h += `<h3>Saga <span class="dme-muted">volumes 1–${draft.sagaThrough}, condensed</span></h3><p class="dme-muted">Older volumes are kept, but Sasha reads this instead of them.</p>${area('saga', draft.saga)}`;
    h += `<h3>Open threads, standing facts & rulings</h3>${area('threads', draft.threads, 12)}`;
    h += `<label class="dme-op"><input type="checkbox" data-f="discard"> Throw this draft away instead</label>`;
    const r = await formPopup(h, { okText: 'Save' });
    if (!r) return toast('Draft kept. Open 📖 Chronicle to finish reviewing it.');
    if (r.fields.discard) { delete cr.draft; await c.saveMetadata(); return toast('Draft discarded.'); }
    draft.volumes.forEach((v, i) => {
        v.text = String(r.fields[`v${i}`] ?? v.text).trim();
        v.title = (v.text.split('\n')[0] || '').replace(/^[#*\s]+|[*\s]+$/g, '').slice(0, 120);
    });
    cr.volumes.push(...draft.volumes.filter((v) => v.text));
    if (draft.saga !== null) { cr.saga = String(r.fields.saga ?? draft.saga).trim(); cr.sagaThrough = draft.sagaThrough; }
    cr.threads = String(r.fields.threads ?? draft.threads).trim();
    cr.through = draft.through;
    cr.throughDate = draft.throughDate;
    delete cr.draft;
    await c.saveMetadata();
    updateInjections();
    const left = chronBatches(cr.through + 1).length;
    toast(`Chronicle saved through message #${cr.through}.${left ? ' More is left to write: press Write again.' : ''}`, 'success');
}

function buildStoryText() {
    const cr = chron(false);
    if (!cr || (!cr.volumes.length && !cr.saga && !cr.threads)) return '';
    const L = ['[THE STORY SO FAR: the canonical record of this campaign, written from the full chat. It outranks your memory and continues [DATA: CHRONICLE]; where that entry says no sessions have been played, this record supersedes it. Older messages may be hidden from you; this record replaces them. The live chat that follows picks up from its end and may overlap its last scene.]'];
    if (cr.saga) L.push(`SAGA (volumes 1–${cr.sagaThrough}, condensed):\n${cr.saga}`);
    for (const v of cr.volumes.filter((x) => x.n > cr.sagaThrough)) L.push(`VOLUME ${v.n}:\n${v.text}`);
    if (cr.threads) L.push(`OPEN THREADS, STANDING FACTS & RULINGS (current):\n${cr.threads}`);
    L.push('[END OF THE STORY SO FAR]');
    return L.join('\n\n');
}

function chronicleFullText(cr) {
    const L = [`THE CHRONICLE OF ${String(S?.pc?.name || 'THE CAMPAIGN').toUpperCase()}`];
    if (cr.saga) L.push(`SAGA (volumes 1–${cr.sagaThrough}, condensed)\n${cr.saga}`);
    for (const v of cr.volumes) L.push(`VOLUME ${v.n} (messages #${v.from}–#${v.to})\n${v.text}`);
    if (cr.threads) L.push(`OPEN THREADS, STANDING FACTS & RULINGS\n${cr.threads}`);
    return L.join('\n\n');
}

const sentCount = () => (ctx().chat || []).filter((m) => isStoryMessage(m) && !m.is_system).length;

async function showChronicle() {
    if (!S) return noCampaign();
    const c = ctx();
    const cr = chron(false) || { volumes: [], saga: '', threads: '', through: -1, sagaThrough: 0 };
    const chat = c.chat || [];
    const through = chronThrough(cr);
    const unwritten = chat.slice(through + 1).filter(isStoryMessage).length;
    let h = '<h3>📖 Chronicle</h3>';
    h += `<p class="dme-muted">${cr.volumes.length} volume${cr.volumes.length === 1 ? '' : 's'}${through >= 0 ? `, covering messages #0–#${through}` : ''}. ${unwritten ? `<b>${unwritten} story message${unwritten === 1 ? '' : 's'} not written up yet.</b>` : 'Up to date.'} Sasha sees ${sentCount()} story messages of the live chat.</p>`;
    if (chronJob) h += `<div class="dme-warn">Writing volume ${chronJob.k} of ${chronJob.n}… The review opens by itself when it's done.</div>`;
    else if (cr.draft?.volumes?.length) h += '<div class="dme-warn">A draft is waiting for review.</div>';
    if (cr.saga) h += `<details class="dme-spell"><summary><b>Saga</b> <span class="dme-muted">volumes 1–${cr.sagaThrough}, condensed</span></summary><div class="dme-pre">${esc(cr.saga)}</div></details>`;
    for (const v of [...cr.volumes].reverse()) {
        h += `<details class="dme-spell"><summary><b>Volume ${v.n}</b> ${esc(v.title)} <span class="dme-muted">${v.n <= cr.sagaThrough ? 'in the Saga' : 'sent in full'}</span></summary><div class="dme-pre">${esc(v.text)}</div></details>`;
    }
    if (cr.threads) h += `<h3>Open threads, standing facts & rulings</h3><div class="dme-pre">${esc(cr.threads)}</div>`;
    if (!cr.volumes.length && !cr.draft) h += '<p>Nothing written yet. <b>Write</b> reads the whole chat and drafts the history in volumes for you to check.</p>';
    const r = await c.callGenericPopup(`<div class="dme-wrap">${h}</div>`, c.POPUP_TYPE.TEXT, '', {
        wide: true, large: true, allowVerticalScrolling: true, leftAlign: true, okButton: false, cancelButton: 'Close',
        customButtons: [{ text: cr.draft?.volumes?.length ? '📝 Review draft' : '✍️ Write', result: 3001 }, { text: '✏️ Edit', result: 3002 }, { text: '✂️ Trim chat', result: 3003 }, { text: '📋 Copy all', result: 3004 }],
    });
    if (r === 3001) return writeChronicle();
    if (r === 3002) return editChronicle();
    if (r === 3003) return trimChat();
    if (r === 3004) return copyChronicle();
}

async function editChronicle() {
    const c = ctx();
    const cr = chron(false);
    if (!cr || (!cr.volumes.length && !cr.saga && !cr.threads)) return toast('Nothing written yet.');
    const full = cr.volumes.filter((v) => v.n > cr.sagaThrough);
    let h = '<h3>✏️ Edit the chronicle</h3><p class="dme-muted">This is what Sasha reads as the story so far.</p>';
    if (cr.saga) h += `<h3>Saga</h3>${area('saga', cr.saga)}`;
    full.forEach((v) => { h += `<h3>Volume ${v.n}</h3>${area(`v${v.n}`, v.text)}`; });
    h += `<h3>Open threads, standing facts & rulings</h3>${area('threads', cr.threads, 12)}`;
    h += '<label class="dme-op"><input type="checkbox" data-f="reset"> Start the chronicle over: delete every volume and write it again from the first message</label>';
    const r = await formPopup(h);
    if (!r) return;
    if (r.fields.reset) {
        const sure = await c.callGenericPopup('<div class="dme-wrap"><p>Delete the whole chronicle? Hidden messages stay hidden; unhide them under ✂️ Trim chat if you want Sasha to see them again.</p></div>', c.POPUP_TYPE.CONFIRM, '', { okButton: 'Delete', cancelButton: 'Keep' });
        if (sure !== c.POPUP_RESULT.AFFIRMATIVE) return;
        delete c.chatMetadata.dme_chronicle;
        await c.saveMetadata();
        updateInjections();
        return toast('Chronicle cleared.');
    }
    if (cr.saga) cr.saga = String(r.fields.saga ?? cr.saga).trim();
    for (const v of full) v.text = String(r.fields[`v${v.n}`] ?? v.text).trim();
    cr.threads = String(r.fields.threads ?? '').trim();
    await c.saveMetadata();
    updateInjections();
    toast('Chronicle saved.', 'success');
}

async function copyChronicle() {
    const cr = chron(false);
    if (!cr?.volumes?.length && !cr?.saga) return toast('Nothing written yet.');
    const text = chronicleFullText(cr);
    try { await navigator.clipboard.writeText(text); return toast('Chronicle copied.', 'success'); } catch { /* fall through */ }
    await popup(`<h3>📋 Chronicle</h3><p class="dme-muted">Copying was blocked; select the text below and copy it.</p><textarea class="text_pole dme-area" rows="20" readonly>${esc(text)}</textarea>`);
}

/**
 * Hide old messages from the prompt. Only messages the chronicle already covers are hidden,
 * and only ones this engine hid are ever unhidden. Old tool calls are hidden too: SillyTavern
 * sends tool-call messages even when they are marked hidden, so their calls are set aside.
 */
async function trimChat() {
    if (!S) return noCampaign();
    if (chronJob) return toast('Wait for the chronicle to finish writing first.');
    const c = ctx();
    const chat = c.chat || [];
    const cr = chron(false);
    const through = chronThrough(cr);
    const hiddenNow = chat.filter((m) => m?.extra?.dme_hidden).length;
    let h = '<h3>✂️ Trim the chat</h3>';
    h += `<p>Sasha now sees <b>${sentCount()}</b> story messages. The chronicle covers messages up to <b>#${through}</b>${through < 0 ? ' (nothing yet: write it first)' : ''}.</p>`;
    h += `<p>Keep the last <input type="number" data-f="keep" value="${TRIM_KEEP}" min="2" max="200" class="text_pole dme-num"> story messages visible.</p>`;
    h += '<p class="dme-muted">Hidden messages stay in the chat (shown with a ghost icon) and can be brought back here. The sheet and the world are not affected.</p>';
    if (hiddenNow) h += `<label class="dme-op"><input type="checkbox" data-f="unhide"> Unhide the ${hiddenNow} message${hiddenNow === 1 ? '' : 's'} the engine hid</label>`;
    const r = await formPopup(h, { okText: 'Apply', wide: false });
    if (!r) return;
    let n = 0;
    if (r.fields.unhide) {
        for (const m of chat) {
            if (!m?.extra?.dme_hidden) continue;
            m.is_system = !!m.extra.dme_was_system;
            if (m.extra.dme_tool_invocations) { m.extra.tool_invocations = m.extra.dme_tool_invocations; delete m.extra.dme_tool_invocations; }
            delete m.extra.dme_hidden;
            delete m.extra.dme_was_system;
            n++;
        }
    } else {
        const keep = Math.max(2, Number(r.fields.keep) || TRIM_KEEP);
        let start = chat.length, seen = 0;
        for (let i = chat.length - 1; i >= 0 && seen < keep; i--) { if (isStoryMessage(chat[i])) { seen++; start = i; } }
        const cut = Math.min(start - 1, through);
        const uncovered = chat.slice(through + 1, start).filter(isStoryMessage).length;
        for (let i = 0; i <= cut; i++) {
            const m = chat[i];
            if (!m || isEngineNote(m) || m.extra?.dme_hidden) continue;
            const wasSystem = !!m.is_system;
            if (Array.isArray(m.extra?.tool_invocations)) {
                m.extra.dme_tool_invocations = m.extra.tool_invocations;
                delete m.extra.tool_invocations;
            } else if (m.is_system) continue;
            m.is_system = true;
            m.extra = m.extra || {};
            m.extra.dme_hidden = true;
            m.extra.dme_was_system = wasSystem;
            n++;
        }
        if (uncovered) toast(`${uncovered} older message${uncovered === 1 ? ' is' : 's are'} not in the chronicle yet, so ${uncovered === 1 ? 'it was' : 'they were'} kept. Write the chronicle, then trim again.`, 'warning');
    }
    if (!n) return toast('Nothing to change.');
    await c.saveChat();
    if (typeof c.reloadCurrentChat === 'function') await c.reloadCurrentChat();
    loadStateFromChat();
    updateInjections();
    toast(`${r.fields.unhide ? 'Unhid' : 'Hid'} ${n} message${n === 1 ? '' : 's'}. Sasha now sees ${sentCount()} story messages.`, 'success');
}

// ---------------------------------------------------------------- setup

async function loadPreset(file) {
    const res = await fetch(new URL(`./presets/${file}`, import.meta.url));
    if (!res.ok) throw new Error(`Could not load preset ${file}`);
    return res.json();
}

/**
 * A preset may carry an opening: tables the engine rolls once at Setup.
 * { title, intro, tables: [{ key, die, rows: { "1": "text" | { text, location, danger, gear: { items: [...], where } [] } } }], ask: [lines for the DM] }
 */
function pickRow(rows, roll) {
    for (const [k, v] of Object.entries(rows)) {
        const [lo, hi] = k.split('-').map(Number);
        if (roll >= lo && roll <= (hi || lo)) return v;
    }
    return null;
}

// Opening tables. A row may be a string or an object with:
// text, sub {die, rows} (rolled and appended), site (remembered for later rows' {site}),
// location (may hold {site}), danger, dangerAdd, hp, exhaustion, conditions [],
// injury (replaces the preset's placeholder raid wound), gear [{items, where}], clocks [{name, set|add}], rescuers (later rows use their rescue variant),
// rescue {text, location, gearWhere}, skipTables [keys] (later tables not rolled: the row covers them), intro (replaces the preset's playerKnows.intro).
function rollOpening(op) {
    const lines = [];
    const st = { site: '', rescue: false, skip: [], intro: '' };
    for (const t of op.tables || []) {
        if (st.skip.includes(t.key)) continue;
        const roll = d(t.die);
        const row = pickRow(t.rows, roll);
        if (!row) continue;
        let r = typeof row === 'string' ? { text: row } : row;
        if (st.rescue && r.rescue) r = { ...r, ...r.rescue, rescue: null };
        let text = r.text;
        let tag = `d${t.die} ${roll}`;
        if (r.sub) {
            const sr = d(r.sub.die);
            const srow = pickRow(r.sub.rows, sr);
            const stext = typeof srow === 'string' ? srow : srow?.text;
            if (stext) { text = `${text} ${stext}`; tag += `, d${r.sub.die} ${sr}`; }
        }
        S.truths.push({ key: t.key, text: `${text} [${tag}]`, day: S.scene.day });
        lines.push(`${t.key}: ${text}`);
        if (r.rescuers) st.rescue = true;
        if (r.skipTables) st.skip.push(...r.skipTables);
        if (r.intro) st.intro = r.intro;
        if (r.site) st.site = r.site;
        if (r.location) S.scene.location = r.location.replace('{site}', st.site || 'where her captors keep her');
        if (r.danger) S.scene.danger = r.danger;
        if (r.dangerAdd) S.scene.danger = Math.max(0, Math.min(5, (S.scene.danger || 0) + r.dangerAdd));
        if (r.hp) S.pc.hp = Math.min(r.hp, S.pc.hpMax || r.hp);
        if (r.exhaustion) S.pc.exhaustion = Math.max(S.pc.exhaustion || 0, r.exhaustion);
        for (const cnd of r.conditions || []) if (!S.pc.conditions.includes(cnd)) S.pc.conditions.push(cnd);
        for (const ck of r.clocks || []) {
            const c0 = S.clocks.find((x) => norm(x.name) === norm(ck.name));
            if (c0) c0.cur = Math.max(0, Math.min(c0.max, ck.set !== undefined ? ck.set : c0.cur + (ck.add || 0)));
        }
        if (r.injury) S.notes.injuries = [r.injury, ...S.notes.injuries.filter((x) => !/^Raid wound/i.test(x))];
        for (const g of r.gear || []) {
            for (const name of g.items) { const it = S.items.find((i) => norm(i.name) === norm(name)); if (it) it.where = g.where; }
        }
        if (r.gearWhere) {
            for (const g of op.heldGear || []) { const it = S.items.find((i) => norm(i.name) === norm(g)); if (it) it.where = r.gearWhere; }
        }
    }
    S.meta.opening = { pending: true, intro: st.intro, lines: [...(op.ask || []), `Where she starts: ${S.scene.location} (Danger ${S.scene.danger}). Her gear is already where the result puts it.`, 'The results above are recorded as Truths (DM only). Reveal them only through play.'] };
    ledger(`${op.title || 'Opening'} rolled by the engine`);
}

async function startCampaign(obj, label) {
    const c = ctx();
    S = hydrate(obj);
    if (obj.opening) rollOpening(obj.opening);
    S.meta.label = label || S.meta.label;
    S.meta.worldText = '';
    refreshWorld();
    c.chatMetadata.dme_base = clone(S);
    await c.saveMetadata();
    await postNote(`🆕 <b>Campaign started</b> — ${esc(S.meta.label || S.pc.name)}. By the chat box: 🎲 rolls your dice (it glows when the DM asks for a roll), and the d20 opens the DM Engine menu: sheet, spells, people, world and the rest.`);
    const op = obj.opening;
    if (op?.playerKnows) {
        const intro = S.meta.opening?.intro || op.playerKnows.intro;
        const lines = [intro ? esc(intro) : ''];
        for (const k of op.playerKnows.truths || []) { const t = S.truths.find((x) => x.key === k); if (t) lines.push(`<b>${esc(k.replace(/^[^:]+:\s*/, ''))}:</b> ${esc(t.text.replace(/\s*\[d[^\]]*\]$/, ''))}`); }
        await postNote(`📜 <b>What ${esc(S.pc.name)} knows as the story opens</b><br>${lines.filter(Boolean).join('<br>')}`);
    }
}

const SETUP_SCHEMA = `{
 "setting": "where and when, and the tone, in one or two sentences",
 "scene": {"day":1,"watch":1,"location":"","danger":1,"mode":"Settlement","chaos":5,"tension":0,"weapons":"none"},
 "pc": {"name":"","hp":0,"hpMax":0,"temp":0,"conditions":[],"exhaustion":0},
 "res": [{"label":"1st-level slots","cur":4,"max":4,"reset":"long"}],
 "items": [{"name":"","qty":1,"where":"worn | carried | a container name | a place","note":""}],
 "coin": {"pp":0,"gp":0,"sp":0,"cp":0},
 "spells": {"cantrips":[],"book":[],"prepared":[],"innate":[],"prepMax":0},
 "notes": {"pursuits":[],"debts":[],"injuries":[]},
 "people": {"Name":{"companion":true,"attitude":"","bond":0,"hp":0,"hpMax":0,"present":true,"notes":""}},
 "clocks": [{"name":"","cur":0,"max":6,"stage":""}]
}`;

async function newCampaignWizard() {
    const c = ctx();
    const persona = c.powerUserSettings?.persona_description || '';
    let h = '<h3>🆕 New campaign</h3><p class="dme-muted">Describe the start in plain words. The engine also reads your persona (character sheet). The AI turns both into the opening state, and you check it before it starts.</p>';
    h += field('Campaign name', 'label', '');
    h += field('Setting and tone (where, when, what kind of story)', 'setting', '', 'textarea');
    h += field('Starting situation: HP, uses already spent, what they wear and carry and where it is, coin, spells known and prepared, companions, any clocks', 'start', '', 'textarea');
    h += `<p class="dme-muted">Persona found: ${persona ? `${persona.length} characters` : '<b>none</b> (fill in your persona first for best results)'}.</p>`;
    const out = await formPopup(h, { okText: 'Build it' });
    if (!out) return;
    for (;;) {
        let state;
        busy = true;
        try {
            toast('Building the opening state…');
            const system = 'You convert a tabletop RPG character sheet and a starting situation into JSON for a campaign tracker. You answer with one JSON object and nothing else.';
            const prompt = `CHARACTER SHEET (the player's persona):\n${persona || '(none)'}\n\nSETTING: ${out.fields.setting || '(not given)'}\n\nSTARTING SITUATION (wins over the sheet where they differ):\n${out.fields.start || '(not given: use the sheet at full health and full uses)'}\n\nRULES\n- res: every limited use on the sheet: each spell-slot level, per-rest features, racial spells, companion uses ("Companion: power"), and pools. cur = uses left now, max = full, reset = "short", "long", or "none".\n- items: everything worn or carried, plus anything the situation says is elsewhere (where = the place). A container's contents get where = the container's name.\n- spells: names only, as printed. Cantrips in "cantrips"; leveled spells known in "book"; today's prepared in "prepared"; spells cast without slots (racial, feat, innate) in "innate". prepMax = how many they can prepare (0 if not a preparer).\n- people: only companions and people the situation names.\n- Leave out anything you don't know rather than inventing it.\n\nReturn exactly this shape:\n${SETUP_SCHEMA}`;
            const j = extractJson(await askAI(system, prompt));
            if (!j || !j.pc) throw new Error('The AI did not return a usable sheet.');
            state = hydrate({ ...j, meta: { setting: j.setting || out.fields.setting || '' } });
            if (!state.pc.name || state.pc.name === 'PC') state.pc.name = c.name1 || 'PC';
        } catch (e) {
            busy = false;
            toast(`Could not build the sheet: ${e.message}`, 'error');
            return;
        }
        busy = false;
        const missing = [...state.spells.cantrips, ...state.spells.book, ...state.spells.innate].filter((n) => !findSpell(n, state.spells.custom));
        const prev = S; S = state;
        let p = `<h3>Check the opening state</h3><p>${esc(state.pc.name)} · HP ${state.pc.hp}/${state.pc.hpMax} · ${esc(state.scene.location || 'no location')} · Day ${state.scene.day}</p>`;
        p += `<p><b>Uses:</b> ${pills(Object.values(state.res).map(fmtRes))}</p>`;
        p += `<p><b>Items:</b> ${pills(state.items.map((i) => `${itemText(i)} [${i.where}]`))}</p>`;
        p += `<p><b>Coin:</b> ${esc(coinText())}</p>`;
        p += `<p><b>Cantrips:</b> ${pills(state.spells.cantrips)}</p><p><b>Spellbook:</b> ${pills(state.spells.book)}</p><p><b>Prepared:</b> ${pills(state.spells.prepared)}</p>${state.spells.innate.length ? `<p><b>Innate:</b> ${pills(state.spells.innate)}</p>` : ''}`;
        p += `<p><b>People:</b> ${pills(Object.keys(state.people))}</p><p><b>Clocks:</b> ${pills(state.clocks.map((x) => `${x.name} ${x.cur}/${x.max}`))}</p>`;
        if (missing.length) p += `<div class="dme-warn">Not in the free 2024 rules library (homebrew or other books): <b>${esc(missing.join(', '))}</b>. After starting, the engine writes their rules from your sheet; check and edit them in ✨ → Manage spells.</div>`;
        p += '<p class="dme-muted">Anything small that is off, fix after starting with the ✏️ Edit buttons.</p>';
        S = prev;
        const r = await c.callGenericPopup(`<div class="dme-wrap">${p}</div>`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Start the campaign', cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true, customButtons: [{ text: 'Try again', result: 1001 }] });
        if (r === 1001) continue;
        if (r !== c.POPUP_RESULT.AFFIRMATIVE) return;
        await startCampaign(state, out.fields.label || state.pc.name);
        if (missing.length) await writeMissingSpells(missing, persona);
        return;
    }
}

async function writeMissingSpells(names, persona) {
    busy = true;
    try {
        toast(`Writing rules for ${names.length} spell(s) not in the library…`);
        const system = 'You write concise, accurate D&D 2024 (5.5e) spell entries. You answer with one JSON object and nothing else.';
        const prompt = `Write a rules entry for each of these spells: ${names.join(', ')}.\nIf the character sheet below describes one of them, follow the sheet. Otherwise use the official rules as you know them, in your own words, keeping every number.\nCHARACTER SHEET:\n${persona || '(none)'}\n\nReturn {"spells":[{"n":"name","l":level (0 = cantrip),"s":"school","t":"casting time","r":"range","c":"components","d":"duration","conc":true|false,"rit":true|false,"desc":"what it does, 1-4 sentences with all numbers","hi":"higher levels or empty"}]}`;
        const j = extractJson(await askAI(system, prompt));
        const list = Array.isArray(j?.spells) ? j.spells : [];
        for (const s of list) if (s?.n) { const e = makeCustom(s); S.spells.custom[spellKey(e.n)] = e; }
        S = hydrate(S);
        refreshWorld();
        await postNote(`📚 <b>Spell rules written</b> for ${esc(list.map((s) => s.n).join(', ') || 'none')}. Check them in ✨ Spells; correct any in Manage spells (✏️).`);
    } catch (e) {
        toast(`Could not write the missing spells: ${e.message}. Add them in Manage spells.`, 'warning');
    } finally { busy = false; }
}

async function showSetup() {
    const c = ctx();
    let starts = [];
    try { starts = await (await fetch(new URL('./presets/index.json', import.meta.url))).json(); } catch { starts = []; }
    const r = await c.callGenericPopup(`<div class="dme-wrap"><h3>DM Engine setup</h3>
        <p>${S ? 'This chat already has a campaign. Starting a new one replaces its state from this point on.' : 'This chat has no campaign yet.'}</p>
        <p><b>🆕 New campaign</b>: describe the start in plain words; the engine reads your persona and builds the sheet for you to check.</p>
        ${starts.map((p) => `<p><b>${esc(p.button)}</b>: ${esc(p.desc || p.label)}.</p>`).join('')}
        <p><b>📦 Roll sheet</b>: give a running campaign its preset's roll sheet, encounter tables and backgrounds, without touching anything else.</p>
        <p><b>⏩ Pacing popup</b>: after about 8 turns with nothing changing, offers keep talking, fast forward, or let the world move on. Tap to turn it ${S?.meta?.paceOff ? 'on' : 'off'}. (You can always open it from the menu: ⏩ Move on.)</p>
        <p><b>Edit raw state</b>: every value as JSON, for anything the ✏️ buttons don't cover.</p>
        <p class="dme-muted">DM Engine ${VERSION} · spell library: SRD 5.2, ${LIB.size} spells (CC-BY-4.0, Wizards of the Coast)</p></div>`,
    c.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Close', customButtons: [{ text: '🆕 New campaign', result: 1001 }, ...starts.map((p, i) => ({ text: p.button, result: 2000 + i })), { text: '📦 Roll sheet', result: 1005 }, { text: S?.meta?.paceOff ? '⏩ Pacing popup: off' : '⏩ Pacing popup: on', result: 1006 }, { text: 'Edit raw state', result: 1003 }, { text: 'Clear campaign', result: 1004 }] });
    const confirmReplace = async () => !S || (await c.callGenericPopup('Replace this chat\'s campaign?', c.POPUP_TYPE.CONFIRM)) === c.POPUP_RESULT.AFFIRMATIVE;
    if (r === 1001) { if (await confirmReplace()) await newCampaignWizard(); }
    else if (r >= 2000 && starts[r - 2000]) {
        if (!(await confirmReplace())) return;
        const p = starts[r - 2000];
        try { await startCampaign(await loadPreset(p.file), p.label); } catch (e) { toast(e.message, 'error'); }
    } else if (r === 1003) {
        const text = await c.callGenericPopup('Edit the state (JSON). Invalid JSON is rejected.', c.POPUP_TYPE.INPUT, JSON.stringify(S || blankState(), null, 2), { rows: 30, wide: true, large: true, okButton: 'Save' });
        if (typeof text !== 'string' || !text.trim()) return;
        let obj;
        try { obj = JSON.parse(text); } catch { toast('That is not valid JSON. Nothing was changed.', 'error'); return; }
        const wasEmpty = !S;
        S = hydrate(obj);
        if (wasEmpty) { c.chatMetadata.dme_base = clone(S); await c.saveMetadata(); }
        ledger('State edited by the player');
        refreshWorld();
        await postNote('✏️ <b>State edited by the player.</b>');
    } else if (r === 1006) {
        if (!S) return noCampaign();
        S.meta.paceOff = !S.meta.paceOff;
        await saveStateQuietly();
        toast(`Pacing popup ${S.meta.paceOff ? 'off' : 'on'}.`, 'success');
    } else if (r === 1005) {
        if (!S) return noCampaign();
        await loadRollsFromPreset();
    } else if (r === 1004) {
        const ok = await c.callGenericPopup('Remove the DM Engine campaign from this chat?', c.POPUP_TYPE.CONFIRM);
        if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
        delete c.chatMetadata.dme_base;
        await c.saveMetadata();
        for (const m of c.chat) if (m?.extra?.dme) delete m.extra.dme;
        await c.saveChat();
        S = null; updateInjections();
        toast('Campaign removed from this chat.');
    }
}

// ---------------------------------------------------------------- menu


// ---------------------------------------------------------------- backgrounds
// The chat background follows the scene: wolf form, combat or bad wounds first, then the place words of the location.
// Files live in SillyTavern's Backgrounds; a row's phone file is used on a tall screen. The engine only paints #bg1 and puts the old one back.
const BG_WHEN = ['place', 'wolf', 'combat', 'hurt', 'romance', 'intimate', 'manual'];
function normBg(b) {
    const o = { on: b?.on !== false, pin: String(b?.pin || ''), rows: [] };
    o.rows = (Array.isArray(b?.rows) ? b.rows : []).filter((r) => r && String(r.tag || '').trim() && String(r.file || '').trim()).map((r) => ({
        tag: String(r.tag).trim(), file: String(r.file).trim(), phone: String(r.phone || '').trim(),
        when: BG_WHEN.includes(r.when) ? r.when : 'place',
        words: (Array.isArray(r.words) ? r.words : String(r.words || '').split(',')).map((w) => String(w).trim()).filter(Boolean),
    }));
    return o;
}
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Which background row fits the state now: pinned, then wolf, combat, hurt (a third of HP or less), then the earliest place word in the location. */
function pickBg(st = S) {
    const b = st?.bg;
    if (!b?.on || !b.rows.length) return null;
    if (b.pin) return b.rows.find((r) => r.tag === b.pin) || null;
    const conds = (st.pc.conditions || []).join(' ').toLowerCase();
    const byWhen = (w) => b.rows.find((r) => r.when === w);
    if (/\bwolf\b/.test(conds) && byWhen('wolf')) return byWhen('wolf');
    if (st.combat && byWhen('combat')) return byWhen('combat');
    const moment = st.scene.moment;
    if ((moment === 'intimate' || moment === 'romance') && byWhen(moment)) return byWhen(moment);
    if (moment === 'intimate' && byWhen('romance')) return byWhen('romance');
    if (st.pc.hpMax && st.pc.hp <= st.pc.hpMax / 3 && byWhen('hurt')) return byWhen('hurt');
    const loc = String(st.scene.location || '').toLowerCase();
    let best = null;
    for (const r of b.rows.filter((x) => x.when === 'place')) {
        for (const w of r.words) {
            const m = new RegExp(`\\b${reEsc(w.toLowerCase())}\\b`).exec(loc);
            if (m && (!best || m.index < best.at || (m.index === best.at && w.length > best.len))) best = { row: r, at: m.index, len: w.length };
        }
    }
    return best?.row || null;
}
let bgOriginal = null;
let bgShown = '';
function applyBackground() {
    const el = document.getElementById('bg1');
    if (!el) return;
    const row = pickBg();
    if (!row) {
        if (bgOriginal !== null) { el.style.backgroundImage = bgOriginal; bgOriginal = null; bgShown = ''; }
        return;
    }
    const tall = window.innerHeight > window.innerWidth;
    const file = tall && row.phone ? row.phone : row.file;
    if (file === bgShown) return;
    if (bgOriginal === null) bgOriginal = el.style.backgroundImage || '';
    el.style.backgroundImage = `url("backgrounds/${encodeURIComponent(file)}")`;
    bgShown = file;
}
let bgResizeTimer = null;
window.addEventListener('resize', () => { clearTimeout(bgResizeTimer); bgResizeTimer = setTimeout(() => { bgShown = ''; applyBackground(); }, 300); });

async function pinBg(tag) {
    if (!S?.bg) return toast('No backgrounds in this campaign (🖼️ Backgrounds in the menu).', 'warning');
    const t = norm(tag);
    if (!t || t === 'auto' || t === 'off') S.bg.pin = '';
    else {
        const row = S.bg.rows.find((r) => norm(r.tag) === t);
        if (!row) return toast(`No background "${tag}". Tags: ${S.bg.rows.map((r) => r.tag).join(', ')}`, 'warning');
        S.bg.pin = row.tag;
    }
    bgShown = '';
    applyBackground();
    await saveStateQuietly();
    toast(S.bg.pin ? `Background: ${S.bg.pin} (pinned; /dm-bg auto to follow the scene)` : 'Background follows the scene again.');
}

async function editBackgrounds() {
    if (!S) return noCampaign();
    const b = S.bg || normBg({ rows: [] });
    const now = pickBg();
    let h = '<h3>🖼️ Backgrounds</h3><p class="dme-muted">The chat background follows the scene. Put the images in SillyTavern\'s 🖼️ Backgrounds first, then list them here by file name. "When": <b>place</b> rows match a word in the scene\'s location (the earliest word in the location wins); <b>wolf</b> shows while a condition names "wolf"; <b>combat</b> while a fight runs; <b>hurt</b> at a third of HP or less; <b>romance</b> and <b>intimate</b> while the DM marks the scene that way (dm_scene moment); <b>manual</b> only when you pin it (here, or type <code>/dm-bg tag</code> in the chat box; <code>/dm-bg auto</code> to follow the scene again). The phone file is used on a tall screen.</p>';
    h += `<p>Now: <b>${esc(now ? now.tag : 'none (SillyTavern\'s own background)')}</b> · location: ${esc(S.scene.location || '—')}</p>`;
    h += field('Follow the scene (off: SillyTavern\'s own background)', 'on', b.on, 'check');
    h += `<label class="dme-field"><span>Pin one (ignore the scene)</span><select class="text_pole" data-f="pin"><option value="">— follow the scene —</option>${b.rows.map((r) => `<option ${r.tag === b.pin ? 'selected' : ''}>${esc(r.tag)}</option>`).join('')}</select></label>`;
    h += editTable('rows', [{ k: 'tag', label: 'Tag' }, { k: 'file', label: 'File' }, { k: 'phone', label: 'Phone file' }, { k: 'when', label: 'When', type: 'select', options: BG_WHEN, def: 'place' }, { k: 'words', label: 'Place words (comma-separated)' }], b.rows.map((r) => ({ ...r, words: r.words.join(', ') })), '+ Add background');
    const c = ctx();
    let captured = null;
    const r = await c.callGenericPopup(`<div class="dme-wrap dme-form">${h}</div>`, c.POPUP_TYPE.CONFIRM, '', {
        okButton: 'Save', cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true,
        onOpen: (p) => {
            p.dlg.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', () => {
                const table = p.dlg.querySelector(`table[data-ed="${btn.getAttribute('data-add')}"]`);
                const row = table.querySelector('tr[data-tpl]').cloneNode(true);
                row.removeAttribute('data-tpl'); row.setAttribute('data-row', ''); row.style.display = '';
                table.querySelector('tbody').appendChild(row); bindRow(row);
            }));
            p.dlg.querySelectorAll('tr[data-row]').forEach(bindRow);
        },
        onClosing: (p) => {
            const fields = {}; p.dlg.querySelectorAll('[data-f]').forEach((el) => { fields[el.getAttribute('data-f')] = readEl(el); });
            const rows = [...p.dlg.querySelectorAll('table[data-ed="rows"] tr[data-row]')].filter((x) => !x.classList.contains('dme-deleted')).map((x) => { const o = {}; x.querySelectorAll('[data-k]').forEach((el) => { o[el.getAttribute('data-k')] = readEl(el); }); return o; });
            captured = { fields, rows }; return true;
        },
    });
    if (r !== c.POPUP_RESULT.AFFIRMATIVE || !captured) return;
    S.bg = normBg({ on: captured.fields.on, pin: captured.fields.pin, rows: captured.rows });
    bgShown = '';
    await commitEdit([`backgrounds: ${S.bg.rows.length} rows${S.bg.on ? '' : ', off'}${S.bg.pin ? `, pinned to ${S.bg.pin}` : ''}`]);
    applyBackground();
}

async function openHub() {
    const c = ctx();
    const buttons = [
        ['🎲 Roll', showRolls], ['📜 Sheet', showSheet], ['✨ Spells, maneuvers & uses', showSpells], ['👥 People', showPeople], ['🌍 World', showWorld],
        ['🛏️ Rest', doRest], ['🌅 New day', doNewDay], ['⏩ Move on', () => pacePopup({ manual: true })], ['🔁 Sync', doSync], ['📖 Chronicle', showChronicle], ['✂️ Trim chat', trimChat], ['🔒 Truths', showTruths], ['🖼️ Backgrounds', editBackgrounds], ['🗺️ Battle map', showBattleMap], ['⚙️ Setup', showSetup],
        ['🔄 Reload chat', reloadChat],
    ];
    const id = `dme_hub_${Date.now()}`;
    const html = `<div class="dme-wrap"><h3>DM Engine</h3>${S ? `<p class="dme-muted">${esc(S.pc.name)} · Day ${S.scene.day}, Watch ${S.scene.watch}/6 · HP ${S.pc.hp}/${S.pc.hpMax}</p>` : '<p class="dme-muted">No campaign in this chat.</p>'}<div class="dme-hub" id="${id}">${buttons.map((b, i) => `<div class="menu_button" data-i="${i}">${b[0]}</div>`).join('')}</div></div>`;
    await c.callGenericPopup(html, c.POPUP_TYPE.DISPLAY, '', {
        onOpen: (pp) => {
            pp.dlg.querySelectorAll(`#${id} .menu_button`).forEach((el) => el.addEventListener('click', async () => {
                const fn = buttons[Number(el.getAttribute('data-i'))][1];
                await pp.complete(c.POPUP_RESULT.CANCELLED);
                await fn();
            }));
        },
    });
}

/** Switching devices: load the newest copy of this chat from the server, so this device isn't working from an old one. */
async function reloadChat() {
    const c = ctx();
    if (typeof c.reloadCurrentChat !== 'function') return toast('Reload the page to get the newest copy of this chat.');
    await c.reloadCurrentChat();
    loadStateFromChat();
    updateInjections();
    toast(S ? `Reloaded. ${S.pc.name}: Day ${S.scene.day}, HP ${S.pc.hp}/${S.pc.hpMax}, ${S.spells.prepared.length} prepared.` : 'Reloaded.', 'success');
}

function addMenuButton() {
    if (document.getElementById('dme_menu_button')) return;
    const el = document.createElement('div');
    el.id = 'dme_menu_button';
    el.className = 'list-group-item flex-container flexGap5';
    el.innerHTML = '<div class="fa-solid fa-dice-d20 extensionsMenuExtensionButton"></div><span>DM Engine</span>';
    el.addEventListener('click', openHub);
    document.getElementById('extensionsMenu')?.appendChild(el);
}

function addQuickIcons() {
    const host = document.getElementById('leftSendForm');
    if (!host || document.getElementById('dme_quick_roll')) return;
    // Only the roll dice and the menu sit by the chat box; the sheet, spells, people and world open from the menu.
    const icons = [
        ['dme_quick_roll', 'fa-dice', 'Roll dice', showRolls],
        ['dme_quick_menu', 'fa-dice-d20', 'DM Engine menu', openHub],
    ];
    for (const [id, icon, title, fn] of icons) {
        const el = document.createElement('div');
        el.id = id;
        el.className = `fa-solid ${icon} interactable dme-quick`;
        el.title = title;
        el.tabIndex = 0;
        el.addEventListener('click', () => fn());
        el.style.order = '30';
        host.appendChild(el);
    }
}

function registerCommands() {
    const c = ctx();
    if (!c.SlashCommandParser || !c.SlashCommand) return;
    const cmd = (name, fn, help) => c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({ name, callback: async () => { await fn(); return ''; }, helpString: help }));
    cmd('dm', openHub, 'Open the DM Engine menu.');
    try {
        ctx().SlashCommandParser?.addCommandObject?.(ctx().SlashCommand.fromProps({
            name: 'dm-bg', helpString: 'DM Engine: show a background by its tag (/dm-bg romance), or /dm-bg auto to follow the scene.',
            unnamedArgumentList: [], callback: async (_a, v) => { await pinBg(String(v || '').trim()); return ''; },
        }));
    } catch (e) { console.warn('[DM Engine] /dm-bg', e); }
    cmd('dm-roll', showRolls, 'Roll dice: answer the DM\'s request, or roll something yourself.');
    cmd('dm-sheet', showSheet, 'Show the character sheet.');
    cmd('dm-spells', showSpells, 'Show spells and uses.');
    cmd('dm-people', showPeople, 'Show people met.');
    cmd('dm-battle', showBattleMap, 'Open the battle map of the current fight.');
    cmd('dm-world', showWorld, 'Show the world.');
    cmd('dm-rest', doRest, 'Take a short or long rest.');
    cmd('dm-newday', doNewDay, 'Begin a new day: the engine rolls the world.');
    cmd('dm-pace', () => pacePopup({ manual: true }), 'Move a stalled scene on: fast forward, or let the world move on.');
    cmd('dm-sync', doSync, 'Check the sheet against the recent story.');
    cmd('dm-setup', showSetup, 'DM Engine setup.');
    cmd('dm-chronicle', showChronicle, 'Open the chronicle: the written story so far.');
    cmd('dm-trim', trimChat, 'Hide old messages the chronicle already covers.');
}

// ---------------------------------------------------------------- pacing (0.15)
// A scene that stalls (same place, same people, nothing rolled, no clock moving) gets a popup after PACE_AT turns:
// keep talking, fast forward (the DM wraps the scene, no dice), or let the world move on (the engine checks each watch
// of the day for an intrusion, the place's Danger and Safety setting the odds; a miss lets the day pass).

const PACE_AT = 8;        // quiet turns before the popup
const PACE_SNOOZE = 6;    // more quiet turns after "keep talking"
const PACE_SOFT = 5;      // quiet turns before the DM is told, in CURRENT STATE, that the scene should close when its purpose is spent
const SAFETY = { locked: -2, safe: -1, ordinary: 0, exposed: 1, hostile: 2 };
const TIME_SCALE = 'TIME SCALE: choose what really passed by what the scene was for, not by the minutes of the talk. A haggle or short talk: up to an hour. A commission or job being made: until it is done, so days. A rest, a wound, a night: the next morning. A journey: the length of the road. Don\'t default to minutes.';

let paceOpen = false;

const effDanger = (sc = S.scene) => Math.max(1, Math.min(5, (Number(sc.danger) || 1) + (SAFETY[sc.safety] ?? 0)));

function regionFor() {
    const regions = Object.keys(S.tables?.regions || {});
    const want = String(S.scene.region || '').toUpperCase();
    if (want && regions.includes(want)) return want;
    const guess = S.scene.mode === 'Wilderness' ? ['WILD', 'ROAD'] : ['CITY'];
    return guess.find((g) => regions.includes(g)) || regions[0] || '';
}

/** What counts as something changing: a new place, time, person, clock, fight or a roll the player made. */
function paceSig() {
    const sc = S.scene;
    const present = Object.entries(S.people).filter(([, p]) => p.present).map(([n]) => n).sort().join(',');
    const fronts = S.fronts.map((f) => `${f.id}:${f.clock}:${f.status}`).join(',');
    const clocks = (S.clocks || []).map((c) => `${c.name}:${c.cur}`).join(',');
    const lastRoll = Object.keys(rollLog()).pop() || '';
    return [sc.day, sc.watch, norm(sc.location), sc.mode, S.combat ? 'c' : '', sc.encounter ? 'e' : '', present, fronts, clocks, lastRoll, S.pending.length].join('|');
}

/** Turns since anything changed. Updates the stored marker when something did. */
function paceTurns() {
    const p = (S.meta.pace = S.meta.pace || {});
    const sig = paceSig();
    const t = userTurns();
    if (p.sig !== sig || p.since === undefined || p.since > t) { p.sig = sig; p.since = t; p.snoozeTo = 0; dirty = true; }
    return t - p.since;
}

function paceNowText() {
    const p = S.meta.pace;
    if (p?.directive?.text) return p.directive.text;
    if (S.meta.paceOff || p?.since === undefined || S.combat) return '';
    const n = userTurns() - p.since;
    if (n < PACE_SOFT) return '';
    return `PACING: this scene has run ${n} player turns with nothing changing (same place, same people, no roll, no clock). A scene ends when its purpose is spent: compress, close it, let the world intrude, or move the time on in this reply if the talk has made its point. ${TIME_SCALE}`;
}

/** The player chose "world moves on": the engine rolls the day's watches. Returns what the DM needs. */
function worldMovesOn() {
    const sc = S.scene;
    const start = Math.max(1, Math.min(6, Number(sc.watch) || 1));
    const eff = effDanger(sc);
    const safe = eff <= 2;
    const head = `Place: ${sc.location || 'unset'} | Danger ${sc.danger}${sc.safety && sc.safety !== 'ordinary' ? `, ${sc.safety}` : ''} → checked at Danger ${eff}, threshold ${ENC_THRESH[eff]}${safe ? ' (a safe place: a hit leans Social, not Combat)' : ''}.`;
    const { lines, hit } = watchChecks(7 - start, eff, { region: regionFor(), safe }, start);
    S.meta.watchTurn = userTurns();
    if (hit) {
        sc.watch = hit.watch;
        ledger(`The world moves on: an intrusion in watch ${hit.watch}`);
        return { hit: true, watch: hit.watch, lines: [head, ...lines, 'Tension → 0.', ...hit.build.lines] };
    }
    advanceDay();
    if (sc.moment && sc.moment !== 'none') sc.moment = 'none';
    ledger(`The world moves on: nothing found them; Day ${sc.day} begins`);
    return { hit: false, lines: [head, ...lines, `No encounter in ${7 - start} watch${7 - start > 1 ? 'es' : ''}. Tension now ${sc.tension}.`] };
}

function setPaceDirective(kind, text) {
    const p = (S.meta.pace = S.meta.pace || {});
    p.directive = { kind, turn: userTurns(), text };
    dirty = true;
}

/** The DM's final reply has landed: a pacing directive has done its work, and the quiet-turn count starts over. */
function paceConsumed() {
    const p = S.meta.pace;
    if (!p?.directive || userTurns() <= p.directive.turn) return false;
    delete p.directive;
    p.sig = paceSig(); p.since = userTurns(); p.snoozeTo = 0;
    dirty = true;
    return true;
}

async function pacePopup({ manual = false } = {}) {
    if (!S) return noCampaign();
    const c = ctx();
    const n = Math.max(0, userTurns() - (S.meta.pace?.since ?? userTurns()));
    const sc = S.scene;
    const eff = effDanger(sc);
    const lead = manual
        ? `<p>Move things along. ${n ? `The scene has run ${n} turn${n > 1 ? 's' : ''} without anything changing.` : ''}</p>`
        : `<p>This scene has run <b>${n} turns</b> with nothing changing: same place, same people, no roll, no clock. Where does it go?</p>`;
    const html = `<div class="dme-wrap"><h3>⏩ The scene has stalled</h3>${lead}
        <p><b>Keep talking</b>: carry on. ${manual ? '' : `It asks again in ${PACE_SNOOZE} turns if nothing changes.`}</p>
        <p><b>Fast forward</b>: the DM sums up what was said, closes the scene and moves to the next beat. No dice.</p>
        <p><b>World moves on</b>: the day passes. The engine checks each remaining watch for an intrusion (${esc(sc.location || 'here')}, Danger ${sc.danger}${sc.safety && sc.safety !== 'ordinary' ? `, ${esc(sc.safety)}` : ''}, so checked at ${eff}). If something finds you, the scene cuts to that moment. If not, the next day begins.</p></div>`;
    const r = await c.callGenericPopup(html, c.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Keep talking', customButtons: [{ text: '⏩ Fast forward', result: 1001 }, { text: '🌍 World moves on', result: 1002 }] });
    const p = (S.meta.pace = S.meta.pace || {});
    if (r !== 1001 && r !== 1002) {
        if (!manual) { p.snoozeTo = userTurns() + PACE_SNOOZE; dirty = true; await saveStateQuietly(); }
        return;
    }
    const typed = (document.getElementById('send_textarea')?.value || '').trim();
    if (r === 1001) {
        setPaceDirective('ff', `PACING — FAST FORWARD: the player chose to move on from this scene (${n} turns, nothing changing). In this reply: sum up what was said, settled and learned in one tight paragraph (keep every promise, price, name and secret exactly as it was), close the scene, and move to the next story beat. The engine rolled nothing. ${TIME_SCALE} Record the new time and place with dm_scene (the usual watch and encounter-check rules apply if the time is spent out in the open). End on the next moment, with a choice for the player.`);
        ledger('Fast forward chosen: the DM wraps the scene');
        refreshWorld();
        await postNote('⏩ <b>Fast forward.</b> The DM will wrap this scene and move to the next beat.');
    } else {
        const res = worldMovesOn();
        const lines = res.lines.map((l) => `- ${l}`).join('\n');
        if (res.hit) {
            setPaceDirective('world', `PACING — THE WORLD MOVES ON (the player chose it; the engine made these rolls: use them, never reroll):\n${lines}\nAN INTRUSION LANDS in Watch ${res.watch} of 6 (4 hours each). First close the current scene in a line or two (how the talk ended, who left, what was settled). Then cut to the moment the intrusion arrives, at a believable hour inside that watch, and play it as the TYPE and WHO above say (the place's safety shaped them; a Social hit is a visitor, a message, a grievance, a Front showing itself, not a fight). Record the time with dm_scene. ${TIME_SCALE}`);
        } else {
            setPaceDirective('world', `PACING — THE WORLD MOVES ON (the player chose it; the engine made these rolls: use them, never reroll):\n${lines}\nNOTHING FOUND THEM: the day passes. Close the current scene in a line or two, then sum up the hours (what the PC did, what the quiet cost or bought) and open on Day ${S.scene.day}, using the NEW DAY rolls below as usual. ${TIME_SCALE}`);
        }
        refreshWorld();
        await postNote(res.hit ? '🌍 <b>The world moves on.</b> Something reaches the scene before the day is out.' : `🌅 <b>The world moves on.</b> The day passes. Day ${S.scene.day} begins.`);
        // a new World Front, if one is due, grows after the DM's reply (onGenerationEnded), so it never holds up the send
    }
    p.since = userTurns(); p.sig = paceSig(); p.snoozeTo = 0; dirty = true;
    await saveStateQuietly();
    if (autoSendOn()) await sendToDm(typed || (r === 1001 ? '⏩' : '🌍'));
}

/** After the DM's reply lands: if the scene has stalled long enough, ask. */
async function maybePacePopup() {
    if (!S || S.meta.paceOff || paceOpen || busy) return;
    const chat = ctx().chat || [];
    let last = null;
    for (let i = chat.length - 1; i >= 0; i--) if (!isEngineNote(chat[i])) { last = chat[i]; break; }
    if (!last || last.is_user || last.is_system || !isStoryMessage(last)) return;
    if (S.pending.length || S.combat || S.meta.pace?.directive) return;
    const n = paceTurns();
    if (n < (S.meta.paceAt || PACE_AT) || userTurns() < (S.meta.pace.snoozeTo || 0)) return;
    paceOpen = true;
    try { await pacePopup(); } finally { paceOpen = false; }
}

// ---------------------------------------------------------------- events

function onChatChanged() { loadStateFromChat(); updateInjections(); bgShown = ''; setTimeout(() => { bgShown = ''; try { applyBackground(); } catch { /* no page */ } }, 600); }

function onGenerationStarted(type) {
    loadStateFromChat({ excludeLast: type === 'swipe' });
    try {
        const chat = ctx().chat || []; const last = chat[chat.length - 1];
        if (S?.combat?.incoming?.length && last?.is_user && (!type || type === 'normal')) {
            settleIncoming();
            stampMessage(last);
        }
    } catch (e) { console.warn('[DM Engine] settle', e); }
    updateInjections();
}

/**
 * After a round of tool calls: keep the DM's thinking once (not once per call, which bloats the chat),
 * replace the spoiler-filled JSON with a short note, and save the state on that message.
 */
function onToolCallsPerformed() {
    const chat = ctx().chat;
    const mes = chat[chat.length - 1];
    const inv = mes?.extra?.tool_invocations;
    if (Array.isArray(inv) && inv.length) {
        const reasoning = inv.find((i) => i.reasoning)?.reasoning || '';
        if (reasoning) mes.extra.dme_reasoning = reasoning;
        for (const i of inv) delete i.reasoning;
        const counts = {};
        for (const i of inv) counts[i.displayName || i.name] = (counts[i.displayName || i.name] || 0) + 1;
        const errs = inv.filter((i) => String(i.result || '').startsWith('Error')).length;
        mes.mes = `📝 <i>Recorded: ${esc(Object.entries(counts).map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(', '))}${errs ? ` (${errs} to fix)` : ''}</i>${publicRolls.length ? `<br>🎲 ${esc(publicRolls.join(' · '))}` : ''}`;
        publicRolls = [];
        if (Array.isArray(mes.swipes)) mes.swipes[mes.swipe_id || 0] = mes.mes;
    }
    stampMessage(mes);
    updateInjections();
}

/**
 * During a tool round the post-history block (the dice and turn procedure) lands after the tool results,
 * where the model reads it as a new player message with no action in it. Move it back in front of the round.
 */
let frozenTP = null; // { key, content } the turn procedure (with its dice) as first sent this turn

function fixTurnOrder(msgs) {
    const isTP = (m) => typeof m?.content === 'string' && m.content.trimStart().startsWith('[TURN PROCEDURE');
    const tp = msgs.map((m, i) => (isTP(m) ? i : -1)).filter((i) => i >= 0).pop();
    if (tp === undefined) return;
    // One dice pool per turn: SillyTavern re-rolls the pool on every request, so in a tool round
    // the second request would see different dice than the rolls already made. Reuse the first.
    const chat = ctx().chat || [];
    let lu = chat.length - 1;
    while (lu >= 0 && !chat[lu]?.is_user) lu--;
    const toolRound = chat.slice(lu + 1).some((m) => Array.isArray(m?.extra?.tool_invocations));
    const key = lu >= 0 ? `${lu}|${chat[lu].send_date}|${chat[lu].mes?.length}` : 'none';
    if (toolRound && frozenTP?.key === key) msgs[tp].content = frozenTP.content;
    else frozenTP = { key, content: msgs[tp].content };
    let first = -1;
    for (let i = tp - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m.role === 'tool' || (m.role === 'assistant' && Array.isArray(m.tool_calls))) { if (m.role === 'assistant') first = i; continue; }
        if (m.role === 'system' && typeof m.content === 'string' && m.content.includes('[CURRENT STATE')) continue;
        break;
    }
    if (first < 0) return;
    const [block] = msgs.splice(tp, 1);
    msgs.splice(first, 0, block);
}

/**
 * SillyTavern runs this before every generation, tool-round follow-ups included (manifest: generate_interceptor).
 * 1. The DM sometimes writes its reply and, in the same message, asks for a roll it already asked for. SillyTavern then
 *    generates the reply a second time. If the reply is already written and that round only asked for rolls, stop.
 * 2. A safety stop: no turn needs more than 8 tool rounds.
 */
const MAX_TOOL_ROUNDS = 8;
globalThis.dmeGenerateInterceptor = async function (_chat, _size, abort, type) {
    try {
        if (!S || (type && type !== 'normal')) return;
        const chat = ctx().chat || [];
        let lu = chat.length - 1;
        while (lu >= 0 && !chat[lu]?.is_user) lu--;
        const since = chat.slice(lu + 1);
        const last = chat[chat.length - 1];
        const inv = last?.extra?.tool_invocations;
        if (!Array.isArray(inv) || !inv.length) return;
        const rounds = since.filter((m) => Array.isArray(m?.extra?.tool_invocations)).length;
        if (rounds >= MAX_TOOL_ROUNDS) {
            abort(true);
            toast(`Stopped: the DM made ${rounds} tool rounds in one turn. Send your next message (or swipe) to continue.`, 'warning');
            return;
        }
        const onlyAsks = inv.every((t) => t.name === 'dm_check');
        const narrated = since.slice(0, -1).some((m) => !m.is_user && !m.is_system && !Array.isArray(m?.extra?.tool_invocations) && String(m.mes || '').trim().length > 40);
        if (onlyAsks && narrated) {
            abort(true);
            console.log('[DM Engine] reply already written; stopped a repeat after a roll request');
        }
    } catch (e) { console.error('[DM Engine] interceptor failed', e); }
};

/** DeepSeek: give the model its own thinking back between tool calls in the same turn, so it continues instead of starting over. */
function onPromptReady(data) {
    try {
        const c = ctx();
        if (!S || data?.dryRun || !Array.isArray(data?.chat)) return;
        fixTurnOrder(data.chat);
        if (c.mainApi !== 'openai' || c.chatCompletionSettings?.chat_completion_source !== 'deepseek') return;
        const msgs = data.chat;
        const byId = new Map();
        const chat = c.chat || [];
        let lastUser = chat.length - 1;
        while (lastUser >= 0 && !chat[lastUser]?.is_user) lastUser--;
        for (let i = lastUser + 1; i < chat.length; i++) {
            const m = chat[i];
            const r = m?.extra?.dme_reasoning;
            if (!r) continue;
            for (const inv of m.extra.tool_invocations || []) byId.set(inv.id, r);
        }
        if (!byId.size) return;
        for (const m of msgs) {
            if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
            const r = m.tool_calls.map((tc) => byId.get(tc.id)).find(Boolean);
            if (r) m.reasoning_content = r;
        }
    } catch (e) { console.error('[DM Engine] prompt-ready hook failed', e); }
}


/**
 * The DM sometimes asks for a roll in prose ("[Stealth DC 15 to cross the courtyard. Tap 🎲 ...]") instead of calling dm_check.
 * Turn those into real requests, so the 🎲 lights up and the DC is fixed before the roll. Result brackets ("[Stealth 25 vs DC 15 — success]") are skipped.
 */
function proseAsks(text) {
    if (!S?.rs) return [];
    const names = [...new Set([...Object.keys(SKILL_ABIL), ...Object.keys(S.rs.skills), ...Object.keys(S.rs.tools), "Thieves' tools", "Thieves' Tools", "Tinker's tools"])];
    const saveRe = '(?:STR|DEX|CON|INT|WIS|CHA|Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma)\\s+sav(?:e|ing throw)';
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "['’]");
    const nameRe = new RegExp(`(${saveRe}|${names.sort((a, b) => b.length - a.length).map(esc).join('|')})|\\bDC\\s*(\\d{1,2})|\\bvs\\.?\\s+([^\\]—;.]{3,60})`, 'gi');
    const out = [];
    for (const m of String(text).matchAll(/\[([^\]]{4,400})\]/g)) {
        const seg = m[1];
        if (/\b\d{1,2}\s*(?:vs\.?|versus)\b/i.test(seg) || /—\s*(success|failure|exceptional|costly)/i.test(seg)) continue;
        let cur = null;
        for (const t of seg.matchAll(nameRe)) {
            if (t[1]) { cur = t[1]; continue; }
            if (!cur) continue;
            const isSave = new RegExp(`^${saveRe}$`, 'i').test(cur);
            const kind = isSave ? 'save' : 'check';
            const name = isSave ? cur.split(/\s+/)[0] : cur;
            const vsDc = t[3] && t[3].match(/^DC\s*(\d{1,2})/i);
            if (t[2] || vsDc) out.push({ kind, name, dc: Number(t[2] || vsDc[1]) });
            else if (t[3] && !/\bDC\b/i.test(t[3])) out.push({ kind, name, vs: t[3].trim() });
        }
    }
    const seen = new Set();
    return out.filter((x) => { const k = `${x.kind}|${norm(x.name)}|${x.dc ?? x.vs}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

function adoptProseAsks(mes) {
    const asks = proseAsks(mes);
    const made = [];
    for (const a of asks) {
        let t;
        try { t = rollTarget(a.kind, a.name); } catch { continue; }
        if (S.pending.some((x) => x.kind === a.kind && norm(x.name) === norm(t.label) && (x.dc ?? null) === (a.dc ?? null))) continue;
        const p = { id: `${Date.now().toString(36)}-${(++askSeq).toString(36)}-${Math.random().toString(36).slice(2, 6)}`, kind: a.kind, name: t.label, adv: 'none', adv_why: '', dc: a.dc ?? null, hidden_dc: false, vs: a.vs || '', count: 1, reason: 'asked in the DM\'s reply' };
        S.pending.push(p);
        made.push(pendingText(p));
    }
    if (made.length) ledger(`Roll asked in the reply (not with dm_check), now a request: ${made.join('; ')}`);
    return made.length;
}

async function onMessageReceived() {
    const chat = ctx().chat;
    let changed = false;
    // The turn is over: the thinking kept for the tool round is no longer needed.
    for (let i = chat.length - 1; i >= 0 && !chat[i]?.is_user; i--) {
        if (chat[i]?.extra?.dme_reasoning) { delete chat[i].extra.dme_reasoning; changed = true; }
    }
    const last = chat[chat.length - 1];
    if (S && last && !last.is_user && !last.is_system && String(last.mes || '').trim()) {
        if (S.rolls.some((r) => r.fresh)) { for (const r of S.rolls) r.fresh = false; dirty = true; }
        if (S.rs && adoptProseAsks(last.mes)) dirty = true;
        if (isStoryMessage(last)) {
            if (paceConsumed()) dirty = true;
            if (!S.meta.paceOff) paceTurns();
        }
    }
    if (dirty && S) { stampMessage(last); changed = true; }
    if (changed) await ctx().saveChat();
    updateInjections();
    if (S && last && !last.is_user && !last.is_system) setTimeout(() => { maybePacePopup().catch((e) => console.warn('[DM Engine] pacing', e)); }, 600);
}

function onGenerationEnded() {
    // A day advanced by the DM may leave a new World Front to grow.
    setTimeout(() => { runSpawnIfPending(); }, 800);
}

// exposed for testing and power users
globalThis.DMEngine = { rollOpening, pickBg, normBg, applyBackground, editBackgrounds, get state() { return S; }, set state(v) { S = v; }, setRng(f) { rng = f; }, performRoll, rollText, rollTarget, rollDice, npcRoll, buildEncounter, crRow, buildFromCr, mergeBuild, dicePool, showRolls, editRollSheet, loadRollsFromPreset, onMessageReceived, onToolCallsPerformed, proseAsks, hydrate, TOOLS, buildWorldText, buildNowText, advanceDay, extractJson, rollSeed, findSpell, spellLine, loadLibrary, blankState, refreshWorld, chronBatches, chronLine, parseVolume, buildStoryText, writeChronicle, trimChat, showChronicle, worldMovesOn, mapFind, mapPath, mapPos, mapNowText, pacePopup, maybePacePopup, paceTurns, paceSig, paceNowText, effDanger, rollAttraction, attLine, attEvent, attBondCheck, ATT, findFoe, combatant, applyHarm, attackFrom, castFrom, areaEffect, resolveAttacks, answerIncoming, settleIncoming, combatNowText, casterKit, moraleCheck, SPELL_KITS, onGenerationStarted, showBattleMap, movePC, moveOne, mapNowLines, setupMap, BM };

jQuery(async () => {
    const c = ctx();
    const ev = c.eventTypes || c.event_types;
    await loadLibrary();
    await loadMap();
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
    if (ev.GENERATION_ENDED) c.eventSource.on(ev.GENERATION_ENDED, onGenerationEnded);
    if (ev.CHAT_COMPLETION_PROMPT_READY) c.eventSource.on(ev.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
    onChatChanged();
    console.log(`[DM Engine] ${VERSION} loaded`);
});
