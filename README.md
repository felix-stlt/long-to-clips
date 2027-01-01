# long-to-clips

Give it a long video where someone talks. It gives you back short vertical clips (1080×1920) that start and end on full sentences.

- **Never cuts a word.** Each cut stays at least 2 frames away from any word.
- **Repeatable.** The same video with the same options gives the same clips.
- **Resumable.** Run it again after a stop and it only makes what is missing.
- **Cloud is optional.** Use your own transcript or local transcription, or Gemini with your own key.

## Use it

You need Node 20+ and `ffmpeg` in your PATH.

```
npm install
npx tsx src/split.ts long.mp4 out/ --transcript words.json --clips 10
```

`words.json` lists each word with its timing:

```json
[{ "text": "hello", "start_s": 0.5, "end_s": 0.9 }]
```

No transcript? Install `faster-whisper` with pip and add `--engine local`, or set `GEMINI_API_KEY` and add `--engine gemini`.

You get `clip_01.mp4`, `clip_02.mp4`… and a `manifest.json` with the start and end of each one.

| Option | What it does |
| --- | --- |
| `--clips 10` | How many clips to make |
| `--min 20 --max 60` | Clip length, in seconds |
| `--seed 3` | Breaks ties between equally good clips |
| `--restyle styles/demo-rapide/style.json` | Also makes a version with fast cuts and captions |

## How it picks clips

It splits the speech into sentences, scores every possible window, then keeps the best ones that don't overlap. The score mixes speech density, changes in volume, motion, the absence of long silences and a strong first sentence. You can change the weights in `src/split-weights.ts`.

## Limits

- Tested on generated videos only. How good the picks are on real speech hasn't been measured.
- The list of filler words is French.
- Code comments and messages are in French.

## Tests

`npm test` renders real videos with ffmpeg, so it takes several minutes.

## License

MIT. The Inter font in `fonts/` is under the SIL Open Font License. Built with the help of AI tools.
