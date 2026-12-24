# Phrase Loop

Personal Chrome extension: loop YouTube and ABC iview videos one English sentence at a time.

**Install:** `chrome://extensions` → Developer mode → Load unpacked → pick this folder.
After changing the code, press the reload icon there and refresh the video's tab.

| Key | Action |
|---|---|
| A / D | Previous / next sentence |
| S | Play the sentence once, then pause (turns Loop off) |
| Q | Loop on / off |
| W | Show / hide the caption |
| Z / X | Move the start 50 ms earlier / later |
| Shift+Z / Shift+X | Move the end 50 ms earlier / later |

Start and end changes are saved per video.

Settings in the panel: **Start each sentence hidden** (listen first, W reveals only the current
sentence) and **Hide YouTube / iview captions**. Both are on by default.

- `sentences.js`: captions → timed sentences. Timing knobs are at the top. Test: `node test_sentences.js`
- `main.js`: loads captions, playback, keys, panel.

Auto captions without punctuation are split by Chrome's built-in on-device AI (Gemini Nano),
starting from the current position; results are saved per video. Nothing leaves the laptop.

On ABC iview (sign in there first), sentences come from the episode's own captions. Those only have line
times, so starts and ends are less exact than on YouTube; adjust them with Z / X.

Next: for videos without usable captions, a local helper using yt-dlp + parakeet-mlx.
