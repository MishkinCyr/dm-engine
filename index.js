// DM Engine — game state, DM tools, paper-sheet popups, and a world that moves, for SillyTavern.
// State lives in the chat: each change attaches a snapshot to a chat message,
// so swiping, deleting, or branching always matches what is in the story.

const VERSION = '0.10.1';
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
const d = (n) => Math.floor(Math.random() * n) + 1;
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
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
        L.push(`${n}${p.companion ? ' (companion)' : ''} — ${p.attitude || 'unknown'}${p.bond ? ` — Bond ${p.bond}/5` : ''}${p.wants ? ` — wants: ${p.wants}` : ''}${p.notes ? ` — ${p.notes}` : ''}${p.lastSeen ? ` — last seen Day ${p.lastSeen}` : ''}`);
    }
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
    L.push(`Day ${sc.day}, Watch ${sc.watch}/6 | ${sc.location || 'location unset'} (Danger ${sc.danger}) | Mode: ${sc.mode} | Chaos ${sc.chaos} | Tension ${sc.tension}`);
    L.push(`Weapons drawn: ${sc.weapons || 'none'} | Renown ${sc.renown || 0} | Standing here ${sc.standing || 0}`);
    if (sc.mode === 'Wilderness' && sc.travel) L.push(`Travel: ${sc.travel}`);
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
    for (const [n, p] of Object.entries(S.people).filter(([, p]) => p.companion)) {
        L.push(`Companion ${n}: HP ${p.hp ?? '?'}/${p.hpMax ?? '?'} | ${p.present ? 'present' : 'not present'}${p.mood ? ` | mood: ${p.mood}` : ''}${p.position ? ` | ${p.position}` : ''}`);
    }
    if (S.combat) {
        const c = S.combat;
        L.push(`COMBAT — Round ${c.round} | Initiative: ${(c.order || []).map((o) => `${o.name} ${o.init}`).join(', ')}`);
        for (const f of c.foes || []) L.push(`Foe: ${f.name} | ${f.role || ''} | HP ${f.hp}/${f.hpMax} | ${f.stats || ''}${f.conditions ? ' | ' + f.conditions : ''} | acted: ${f.acted ? 'yes' : 'no'}`);
        if (c.positions) L.push(`Positions: ${c.positions}`);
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
    if (!S) {
        c.setExtensionPrompt(INJECT_NOW, '', IN_CHAT, 1);
        c.setExtensionPrompt(INJECT_WORLD, '', IN_CHAT, 9999);
        c.setExtensionPrompt(INJECT_STORY, '', IN_CHAT, 9998);
        return;
    }
    if (!S.meta.worldText || S.ledger.filter((e) => e.seq > S.meta.worldSeq).length > WORLD_REFRESH_AFTER) refreshWorld();
    c.setExtensionPrompt(INJECT_WORLD, S.meta.worldText, IN_CHAT, 9999, false, SYSTEM);
    c.setExtensionPrompt(INJECT_STORY, buildStoryText(), IN_CHAT, 9998, false, SYSTEM);
    c.setExtensionPrompt(INJECT_NOW, buildNowText(), IN_CHAT, 1, false, SYSTEM);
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

// ---------------------------------------------------------------- tools (called by the DM)

const TOOLS = [
    {
        name: 'dm_scene',
        displayName: 'Scene',
        description: 'Update the scene: day, watch (1-6), location, danger (1-5), mode (Settlement or Wilderness), chaos (3-9), tension (0-6), weapons (what the PC has drawn), renown and standing (standing = with the people of the current place), travel (Wilderness only: destination and miles, pace, weather, rations, water), encounter (a built but not yet started encounter: name | Threat | composition | Edge | goal; empty string to clear). Advancing the day makes the engine roll that day\'s world dice (Chaos, World Fronts, Town Event, World Knocks); the tool returns them: use those results. Send only the fields that change.',
        properties: {
            day: { type: 'integer' }, watch: { type: 'integer' }, location: { type: 'string' }, danger: { type: 'integer' },
            mode: { type: 'string', enum: ['Settlement', 'Wilderness'] }, chaos: { type: 'integer' }, tension: { type: 'integer' },
            weapons: { type: 'string' }, renown: { type: 'integer' }, standing: { type: 'integer' }, travel: { type: 'string' }, encounter: { type: 'string' },
        },
        required: [],
        action: (a) => {
            needState();
            const out = [];
            const prevLoc = S.scene.location;
            let dayLines = [];
            if (Number.isInteger(a.day) && a.day > S.scene.day) {
                const target = Math.min(a.day, S.scene.day + 7);
                while (S.scene.day < target) dayLines = dayLines.concat([`Day ${S.scene.day + 1}:`], advanceDay());
                out.push(`day ${S.scene.day}`);
            }
            for (const k of ['watch', 'location', 'danger', 'mode', 'chaos', 'tension', 'weapons', 'renown', 'standing', 'travel', 'encounter']) {
                const clearable = k === 'travel' || k === 'encounter';
                if (a[k] !== undefined && a[k] !== null && (a[k] !== '' || clearable)) { S.scene[k] = a[k]; out.push(`${k} ${a[k] === '' ? '(cleared)' : a[k]}`); }
            }
            if (!out.length) return 'No change.';
            ledger(`Scene: ${out.join(', ')}`);
            if (S.scene.location !== prevLoc || dayLines.length) refreshWorld();
            const sc = S.scene;
            return `Scene now: Day ${sc.day}, Watch ${sc.watch}/6, ${sc.location} (Danger ${sc.danger}), ${sc.mode}, Chaos ${sc.chaos}, Tension ${sc.tension}.${dayLines.length ? '\nTHE ENGINE ROLLED THE NEW DAY:\n' + dayLines.join('\n') : ''}`;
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
        description: 'Add or update a person the PC has met (or a companion). Set attitude (Hostile, Unfriendly, Indifferent, Friendly, Helpful), bond_change (+1/-1, 0-5), wants, notes (a one-line build for anyone who will recur), present (true when in the scene, false when they leave), mood/position for companions. Call when someone new is met, attitudes shift, or people arrive or leave.',
        properties: {
            name: { type: 'string' }, attitude: { type: 'string' }, bond_change: { type: 'integer' }, wants: { type: 'string' },
            notes: { type: 'string' }, present: { type: 'boolean' }, mood: { type: 'string' }, position: { type: 'string' },
            hp_max: { type: 'integer', description: 'only for someone whose HP should be tracked outside combat' },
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
            p.lastSeen = S.scene.day;
            ledger(`${isNew ? 'Met' : 'Person'} ${key}: ${out.join(', ') || 'noted'}${a.reason ? ` (${a.reason})` : ''}`);
            if (isNew) refreshWorld();
            return `${key}: ${p.attitude || '?'}, Bond ${p.bond || 0}/5.`;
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
                S.scene.encounter = '';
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
    const ok = await c.callGenericPopup('<div class="dme-wrap"><div class="dme-warn"><b>Spoilers.</b> The DM\'s hidden truths: secret rolls, true motives, and what is really behind the World Fronts. Open anyway?</div></div>', c.POPUP_TYPE.CONFIRM, '', { okButton: 'Show me', cancelButton: 'No' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
    let h = '<h3>Truths</h3>';
    h += S.truths.length ? `<table>${S.truths.map((t) => `<tr><td><b>${esc(t.key)}</b><div class="dme-muted">Day ${t.day}</div></td><td>${esc(t.text)}</td></tr>`).join('')}</table>` : '<p class="dme-muted">None recorded.</p>';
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
    return JSON.stringify({ scene: S.scene, pc: S.pc, uses: Object.values(S.res), items: S.items, coin: S.coin, prepared: S.spells.prepared, spellbook: S.spells.book, people: S.people, clocks: S.clocks, threats: S.threats, combat: S.combat, notes: S.notes });
}

async function doSync() {
    if (!S) return noCampaign();
    if (busy) return toast('Busy with another job; try again in a moment.', 'warning');
    busy = true;
    let ops;
    try {
        toast('Reading the recent story against the sheet…');
        const toolDocs = TOOLS.filter((t) => !['dm_truth', 'dm_combat'].includes(t.name)).map((t) => `${t.name}: ${t.description} Args: ${JSON.stringify(t.properties)}`).join('\n');
        const system = 'You audit a tabletop campaign tracker against the story. You answer with one JSON object and nothing else.';
        const prompt = `TRACKER STATE (JSON):\n${stateSummaryForAI()}\n\nRECENT STORY (oldest first):\n${recentChatText()}\n\nTASK: find changes the story clearly shows that the tracker does not have, or has wrong: HP, conditions, uses spent, items gained or lost or moved, coin, spells prepared, people met or attitudes changed, who is present, scene (watch, location), clocks, threats. Only what the story states plainly; no guesses, no hidden facts. Never advance the day. Ignore anything the tracker already shows.\n\nTOOLS YOU MAY USE:\n${toolDocs}\n\nReturn: {"ops":[{"tool":"dm_item","args":{...},"why":"short quote or reason"}]}. Return {"ops":[]} if the tracker is right.`;
        const j = extractJson(await askAI(system, prompt));
        ops = Array.isArray(j?.ops) ? j.ops.filter((o) => TOOL[o.tool] && !['dm_truth', 'dm_combat'].includes(o.tool)).map((o) => { if (o.tool === 'dm_scene' && o.args) delete o.args.day; return o; }) : null;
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
// injury (replaces the preset's placeholder raid wound), gear [{items, where}], rescuers (later rows use their rescue variant),
// rescue {text, location, gearWhere}.
function rollOpening(op) {
    const lines = [];
    const st = { site: '', rescue: false };
    for (const t of op.tables || []) {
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
        if (r.site) st.site = r.site;
        if (r.location) S.scene.location = r.location.replace('{site}', st.site || 'where her captors keep her');
        if (r.danger) S.scene.danger = r.danger;
        if (r.dangerAdd) S.scene.danger = Math.max(0, Math.min(5, (S.scene.danger || 0) + r.dangerAdd));
        if (r.hp) S.pc.hp = Math.min(r.hp, S.pc.hpMax || r.hp);
        if (r.exhaustion) S.pc.exhaustion = Math.max(S.pc.exhaustion || 0, r.exhaustion);
        for (const cnd of r.conditions || []) if (!S.pc.conditions.includes(cnd)) S.pc.conditions.push(cnd);
        if (r.injury) S.notes.injuries = [r.injury, ...S.notes.injuries.filter((x) => !/^Raid wound/i.test(x))];
        for (const g of r.gear || []) {
            for (const name of g.items) { const it = S.items.find((i) => norm(i.name) === norm(name)); if (it) it.where = g.where; }
        }
        if (r.gearWhere) {
            for (const g of op.heldGear || []) { const it = S.items.find((i) => norm(i.name) === norm(g)); if (it) it.where = r.gearWhere; }
        }
    }
    S.meta.opening = { pending: true, lines: [...(op.ask || []), `Where she wakes: ${S.scene.location} (Danger ${S.scene.danger}). Her held gear is already where the result puts it.`, 'The results above are recorded as Truths (DM only). Reveal them only through play.'] };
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
    await postNote(`🆕 <b>Campaign started</b> — ${esc(S.meta.label || S.pc.name)}. The icons by the chat box (📜 ✨ 👥 🌍 🎲) open the sheet, spells, people, world, and the DM Engine menu.`);
    const op = obj.opening;
    if (op?.playerKnows) {
        const lines = [op.playerKnows.intro ? esc(op.playerKnows.intro) : ''];
        for (const k of op.playerKnows.truths || []) { const t = S.truths.find((x) => x.key === k); if (t) lines.push(`<b>${esc(k.replace(/^[^:]+:\s*/, ''))}:</b> ${esc(t.text.replace(/\s*\[d[^\]]*\]$/, ''))}`); }
        await postNote(`📜 <b>What ${esc(S.pc.name)} knows as she wakes</b><br>${lines.filter(Boolean).join('<br>')}`);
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
        <p><b>Edit raw state</b>: every value as JSON, for anything the ✏️ buttons don't cover.</p>
        <p class="dme-muted">DM Engine ${VERSION} · spell library: SRD 5.2, ${LIB.size} spells (CC-BY-4.0, Wizards of the Coast)</p></div>`,
    c.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Close', customButtons: [{ text: '🆕 New campaign', result: 1001 }, ...starts.map((p, i) => ({ text: p.button, result: 2000 + i })), { text: 'Edit raw state', result: 1003 }, { text: 'Clear campaign', result: 1004 }] });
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

async function openHub() {
    const c = ctx();
    const buttons = [
        ['📜 Sheet', showSheet], ['✨ Spells, maneuvers & uses', showSpells], ['👥 People', showPeople], ['🌍 World', showWorld],
        ['🛏️ Rest', doRest], ['🌅 New day', doNewDay], ['🔁 Sync', doSync], ['📖 Chronicle', showChronicle], ['✂️ Trim chat', trimChat], ['🔒 Truths', showTruths], ['⚙️ Setup', showSetup],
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
    if (!host || document.getElementById('dme_quick_sheet')) return;
    const icons = [
        ['dme_quick_sheet', 'fa-scroll', 'Character sheet', showSheet],
        ['dme_quick_spells', 'fa-book-open', 'Spells & uses', showSpells],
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
        el.style.order = '30';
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
    cmd('dm-newday', doNewDay, 'Begin a new day: the engine rolls the world.');
    cmd('dm-sync', doSync, 'Check the sheet against the recent story.');
    cmd('dm-setup', showSetup, 'DM Engine setup.');
    cmd('dm-chronicle', showChronicle, 'Open the chronicle: the written story so far.');
    cmd('dm-trim', trimChat, 'Hide old messages the chronicle already covers.');
}

// ---------------------------------------------------------------- events

function onChatChanged() { loadStateFromChat(); updateInjections(); }

function onGenerationStarted(type) {
    loadStateFromChat({ excludeLast: type === 'swipe' });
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
        mes.mes = `📝 <i>Recorded: ${esc(Object.entries(counts).map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(', '))}${errs ? ` (${errs} to fix)` : ''}</i>`;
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

async function onMessageReceived() {
    const chat = ctx().chat;
    let changed = false;
    // The turn is over: the thinking kept for the tool round is no longer needed.
    for (let i = chat.length - 1; i >= 0 && !chat[i]?.is_user; i--) {
        if (chat[i]?.extra?.dme_reasoning) { delete chat[i].extra.dme_reasoning; changed = true; }
    }
    if (dirty && S) { stampMessage(chat[chat.length - 1]); changed = true; }
    if (changed) await ctx().saveChat();
    updateInjections();
}

function onGenerationEnded() {
    // A day advanced by the DM may leave a new World Front to grow.
    setTimeout(() => { runSpawnIfPending(); }, 800);
}

// exposed for testing and power users
globalThis.DMEngine = { get state() { return S; }, set state(v) { S = v; }, hydrate, TOOLS, buildWorldText, buildNowText, advanceDay, extractJson, rollSeed, findSpell, spellLine, loadLibrary, blankState, refreshWorld, chronBatches, chronLine, parseVolume, buildStoryText, writeChronicle, trimChat, showChronicle };

jQuery(async () => {
    const c = ctx();
    const ev = c.eventTypes || c.event_types;
    await loadLibrary();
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
