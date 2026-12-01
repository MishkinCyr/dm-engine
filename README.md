# DM Engine for SillyTavern

Game state, DM tools, and paper-sheet popups for long-running solo D&D campaigns.

- **State lives in the chat.** Every change is snapshotted onto a chat message, so swipes, deletes, and branches always match the story.
- **The DM changes state with tools** (function calling): scene, HP and conditions, limited uses, inventory and coin, spells, people, world clocks/threats, hidden truths (write-once), and combat.
- **The DM reads state automatically**: a campaign record near the top of the chat (cached) and a short CURRENT STATE block just before the newest message.
- **You open it when you need it**: wand menu (✨) → DM Engine → Sheet, Spells & uses, People, World, Rest, Truths (spoilers), Setup.

## Install
Extensions → Install extension → paste `https://github.com/MishkinCyr/dm-engine` → Install.

Requires Chat Completion with **Enable function calling** turned on (AI Response Configuration).

## Commands
`/dm`, `/dm-sheet`, `/dm-spells`, `/dm-people`, `/dm-world`, `/dm-rest`, `/dm-setup`

## Status
0.1.0 — core state, tools, popups, rests, setup. Coming in 0.2: New Day world engine (script-rolled Fronts, Town Events, World Knocks, scene checks, self-generating World Fronts) and Sync.
