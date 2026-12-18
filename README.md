# DM Engine for SillyTavern

Game state, DM tools, paper-sheet popups, and a world that moves on its own, for long-running solo D&D campaigns.

- **State lives in the chat.** Every change is snapshotted onto a chat message, so swipes, deletes, and branches always match the story.
- **The DM changes state with silent tools** (function calling: one request per turn; the DM writes the reply, then records): scene and time, HP and conditions, limited uses, inventory and coin, spells, people, clocks and threats, hidden truths (write-once), World Fronts, and combat.
- **The DM reads state automatically**: a campaign record near the top of the chat (cache-friendly) and a short CURRENT STATE block just before the newest message.
- **You open it when you need it**: two icons by the chat box: 🎲 roll, and the d20 menu (sheet, spells & uses, people, world, rest, new day, chronicle…). Every popup has ✏️ Edit.
- **Spells**: the full 2024 free-rules spell list (SRD 5.2, 339 spells) to pick from, plus your own custom spells and house-ruled versions of any spell. The DM gets the rules text of the spells your character knows.
- **New campaign**: describe the start in plain words; the engine reads your persona and builds the sheet for you to check.
- **🌅 New day**: the engine rolls the world's dice (Chaos, World Front tick, Town Event, World Knocks). World Fronts start empty and grow from random seeds, written by the AI, until five are active.
- **🔁 Sync**: the AI compares the recent story with the sheet and proposes fixes for you to approve.

- **Maneuvers:** a Battle Master-style maneuver library (in our own words), a picker with your own maneuvers and house-ruled texts, and the rules fed to the DM like spells. Superiority dice are a use.

- **Mind:** Strain and Scars with mending clocks, on the sheet and in the DM's record; the DM updates them with dm_mind.

- **📖 Chronicle:** the AI reads the whole chat in sections and drafts a detailed history in volumes, plus a running list of open threads and rulings. You review every volume before it is saved. The DM reads it as THE STORY SO FAR; older volumes fold into a condensed Saga. Hidden truths stay out.
- **✂️ Trim chat:** hides old messages the chronicle already covers (old tool calls too), keeping the last few. Nothing is deleted, and the engine can unhide what it hid.

- **🎲 Rolls (0.11):** the DM asks for a roll with `dm_check`; the 🎲 by the chat box glows and you tap it. The engine rolls from your roll sheet (bonuses, the sheet's own advantage, Elven Accuracy, Lucky, conditions, exhaustion), works out attack damage with the house crit rule (dice and modifiers doubled, Sneak Attack dice once), and locks the result: a request is never rolled twice, an unasked roll of the same thing is the same roll until the DM replies, and deleting a roll note doesn't free a reroll (the log lives in the chat's metadata). Optional setting: accept typed totals from another roller, marked unverified.
- **NPC dice (0.11):** `dm_roll` rolls NPC checks, saves, attacks and initiative from bonuses on record (`dm_person` build). A bonus is recorded once and never drifts; the dice show in the tool note (secret ones only under 🔒 Truths). The DM's other dice come from a pool the engine makes once per player message and keeps.
- **Encounters (0.11):** `dm_encounter` rolls encounter checks per watch and whole encounters (type, who, threat, composition, Edge, doing, twist, stat rows) from the campaign's tables. `dm_combat start` needs a built encounter or foes with builds, fills each foe's row from its CR, and rolls their initiative.
- **Rolls, part 2 (0.12):** the roll window has a box for what your character does; after the last asked roll it sends that to the DM for you (tick box, remembered; untick to type yourself). Rolls the DM asks for in plain text ("[Stealth DC 15 …]") become real requests. Extra dice must be named ("Guidance 1d4"). The DM is told when a Scar save fails, when time hasn't moved for 5 turns, and when a watch out of doors needs an encounter check.
- **The swing (0.12.1):** every check you roll also gets a hidden d100. On 1-15 something goes wrong around it, on 91-100 something goes your way, whatever the check's result. Only the DM sees it, and it is locked with the roll.
- **Items on the roll sheet (0.13):** an attack, advantage or "against her" row can name the item it needs (a blade, a cloak). It only counts while that item is worn or carried; rolling a blade she doesn't have says where it is. Opening tables can set clocks.
- **Backgrounds (0.14):** 🖼️ in the menu. The chat background follows the scene: a picture per place (matched by words in the location), plus wolf form, combat and badly hurt. Phone pictures on tall screens. Images live in SillyTavern's own Backgrounds; presets can carry the list.
- **Pacing (0.15):** a scene that stalls (same place, same people, no roll, no clock moving) gets a popup after about 8 turns: **Keep talking** (asks again in 6), **Fast forward** (the DM sums up, closes the scene and moves to the next beat; no dice) or **World moves on** (the engine checks each remaining watch of the day for an intrusion, then lets the day pass if nothing finds you). The check uses the place's Danger shifted by `dm_scene safety` (locked, safe, ordinary, exposed, hostile), so a locked room in a noble house is quieter than a street in the same district; in a safe place a Combat result becomes Social. A hit cuts to that watch; a miss starts the next day with the usual daily rolls. After 5 quiet turns the DM is also told to close the scene when its purpose is spent and to pick the time that passed by what the scene was for. Always available from the menu (⏩ Move on) and `/dm-pace`; Setup has an on/off switch.
- **Scar saves by scene (0.16.2):** the DM asks for a Scar's Wisdom save with `dm_check` and a `severity` (mild, moderate, severe, extreme); the engine sets DC 6/10/14/16 + Strain (-4 for a softened Scar). A failed save limits the DM to a line or two of what she does, with any contact rolled. Askyl starts at Strain 2; her free waking is not a trigger. The roll window suggests names for extra dice (Guidance 1d4).
- **Wider Askyl opening (0.16.1):** the rescue roll is a d20 with amazing results (her old Mithral Hall forge-teacher, lythari kin) and brutal ones (sold south, a Zhentarim buyer, wolf-hunters, a hag's bargain, a Luskan fighting pit, no rescue at all); "how it went" is a d12. A row can carry its own `intro` and `skipTables`.
- **World map (0.16):** `data/map-north.json` holds 47 placed points (Waterdeep, Neverwinter, Phandalin, Triboar, Luskan, Mirabar, Silverymoon, Icewind Dale towns and the places between) joined by roads, trails and wild legs, plus 47 listed but unplaced places. The new `dm_map` tool (where / set / route / travel) tracks the party's position along a route, lists every point passed, sets the scene's location, Danger, mode and region itself, and shows a MAP line in CURRENT STATE. Mountain, forest and marsh legs run at half pace. **Distances are estimates**, since the wiki gives none; they are meant to be recalibrated against a real Sword Coast map by editing x/y in the JSON.
- **Askyl in the North:** the Askyl preset is now a lythari of the Lurkwood, just rescued from the Arcane Brotherhood, with a rolled rescue opening, the cabal and the pack's fate as secret truths, two clocks, two healing scales, four Scars, a roll sheet and North encounter tables.

## Install
Extensions → Install extension → `https://github.com/MishkinCyr/dm-engine` → Install.
Requires Chat Completion with **Enable function calling** on (AI Response Configuration).

## Commands
`/dm`, `/dm-roll`, `/dm-sheet`, `/dm-spells`, `/dm-people`, `/dm-world`, `/dm-rest`, `/dm-newday`, `/dm-pace`, `/dm-sync`, `/dm-chronicle`, `/dm-trim`, `/dm-setup`

## Legal
This work includes material from the System Reference Document 5.2 ("SRD 5.2") by Wizards of the Coast LLC, available at https://www.dndbeyond.com/srd. The SRD 5.2 is licensed under the Creative Commons Attribution 4.0 International License, available at https://creativecommons.org/licenses/by/4.0/legalcode. Spell data structured by the [5e-bits/5e-database](https://github.com/5e-bits/5e-database) project (MIT).
