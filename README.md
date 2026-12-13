# DM Engine for SillyTavern

Game state, DM tools, paper-sheet popups, and a world that moves on its own, for long-running solo D&D campaigns.

- **State lives in the chat.** Every change is snapshotted onto a chat message, so swipes, deletes, and branches always match the story.
- **The DM changes state with silent tools** (function calling: one request per turn; the DM writes the reply, then records): scene and time, HP and conditions, limited uses, inventory and coin, spells, people, clocks and threats, hidden truths (write-once), World Fronts, and combat.
- **The DM reads state automatically**: a campaign record near the top of the chat (cache-friendly) and a short CURRENT STATE block just before the newest message.
- **You open it when you need it**: icons by the chat box (📜 sheet, ✨ spells & uses, 👥 people, 🌍 world, 🎲 menu). Every popup has ✏️ Edit.
- **Spells**: the full 2024 free-rules spell list (SRD 5.2, 339 spells) to pick from, plus your own custom spells and house-ruled versions of any spell. The DM gets the rules text of the spells your character knows.
- **New campaign**: describe the start in plain words; the engine reads your persona and builds the sheet for you to check.
- **🌅 New day**: the engine rolls the world's dice (Chaos, World Front tick, Town Event, World Knocks). World Fronts start empty and grow from random seeds, written by the AI, until five are active.
- **🔁 Sync**: the AI compares the recent story with the sheet and proposes fixes for you to approve.

- **Maneuvers:** a Battle Master-style maneuver library (in our own words), a picker with your own maneuvers and house-ruled texts, and the rules fed to the DM like spells. Superiority dice are a use.

- **Mind:** Strain and Scars with mending clocks, on the sheet and in the DM's record; the DM updates them with dm_mind.

- **📖 Chronicle:** the AI reads the whole chat in sections and drafts a detailed history in volumes, plus a running list of open threads and rulings. You review every volume before it is saved. The DM reads it as THE STORY SO FAR; older volumes fold into a condensed Saga. Hidden truths stay out.
- **✂️ Trim chat:** hides old messages the chronicle already covers (old tool calls too), keeping the last few. Nothing is deleted, and the engine can unhide what it hid.

## Install
Extensions → Install extension → `https://github.com/MishkinCyr/dm-engine` → Install.
Requires Chat Completion with **Enable function calling** on (AI Response Configuration).

## Commands
`/dm`, `/dm-sheet`, `/dm-spells`, `/dm-people`, `/dm-world`, `/dm-rest`, `/dm-newday`, `/dm-sync`, `/dm-chronicle`, `/dm-trim`, `/dm-setup`

## Legal
This work includes material from the System Reference Document 5.2 ("SRD 5.2") by Wizards of the Coast LLC, available at https://www.dndbeyond.com/srd. The SRD 5.2 is licensed under the Creative Commons Attribution 4.0 International License, available at https://creativecommons.org/licenses/by/4.0/legalcode. Spell data structured by the [5e-bits/5e-database](https://github.com/5e-bits/5e-database) project (MIT).
