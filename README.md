# Advanced Solo for LUNA

Advanced Solo lets you audition effects returns with LUNA’s own Solo buttons, even when a send comes from a bus inside nested folders. Solo a return to hear its wet signal, or solo a folder to hear it alongside the returns inside it.

Use the panel, LUNA’s native controls, or a MIDI controller.

<img src="screenshots/track-list.png" alt="Advanced Solo in Latch mode with a glowing Verb return in the nested track list" width="240">

## Audition aux returns and folders

Click **Advanced Solo** to enable return auditioning for the current session. Solo an aux return to keep eligible upstream bus sends audible while their dry output is temporarily disconnected. Solo a folder to hear it with its child returns. A child return follows the folder when it receives an enabled, unmuted send.

Clear the solo or switch Advanced Solo off to restore temporary routing and Solo Safe changes. The mode stays active after you close the panel. If you use another add-on that changes Solo behavior, put that add-on in its normal mode before enabling Advanced Solo.

## Manage solos

**Latch** keeps multiple native solos active. **X-Or** makes a new native solo replace the previous one. The **Mode** buttons change LUNA’s mode directly.

**Solo** and **Solo Safe** apply to the current track selection. If the selected tracks have mixed values, the first press turns the control on for all of them. **Toggle** clears the active solos temporarily, then recalls them on the next press. **Clear All** clears both the active solos and the saved selection.

<details>
<summary>Compact panel in Latch and X-Or</summary>
<p>
<img src="screenshots/compact-latch.png" alt="Compact panel with Latch selected and Advanced Solo enabled" width="180">
<img src="screenshots/compact-x-or.png" alt="Compact panel with X-Or selected and Advanced Solo disabled" width="180">
</p>
</details>

## Work from the track list

Click a track name to toggle Solo. Folder arrows expand or collapse the tree, and the grey dots show or hide tracks in LUNA. Soloed names glow amber. Enable **Select and Scroll Arrange to Track** if you want a row click to select and reveal the track in Arrange.

**Show Track List** and **Show Track Meters** are on by default. Stereo meters show separate left and right levels. While stopped, the meters show live input when LUNA reports it. Settings also offers three panel backgrounds, optional messages, and a **Solo Glow Intensity** slider.

<img src="screenshots/settings.png" alt="Settings with track-list and meter options, glow intensity, MIDI mapping, and settings backup" width="240">

## Map a controller and back up settings

Choose an action and use **MIDI Learn** for a note or CC button, or **Learn Combo** for a held modifier and a trigger. **Cycle Mode** switches between Latch and X-Or from one control. You can choose a MIDI output for LED feedback. Open the panel once to start listening, then close it to keep it out of the way.

Before updating, use **Export Settings** to copy your preferences and MIDI mappings into a JSON file. **Import Settings** applies them as soon as you select a valid backup. Open **Hints** in Settings for a quick reference.

## Install

Requires LUNA 3.1.2 or later. Download `Advanced-Solo-0.6.22.lunaaddon` from this repository’s Releases page and open it to install in LUNA. Launch **Advanced Solo** from LUNA’s Add Ons browser.

## Development

Run `npm install` and `npm test` with the LUNA Builder SDK available. With the SDK already installed, set `LUNA_SDK_PATH` to its `sdk/index.cjs` and run `npm test`. The tests use MockEngine.

The vendored LUNA Builder SDK carries its Apache 2.0 license and notice in `vendor/`. The five track glyphs in `track-icons/` are from LUNA and are separate from the SDK.

## Support

If you enjoy this Add On and would like to support my work, consider [sponsoring me on GitHub](https://github.com/sponsors/fourdogslong).
