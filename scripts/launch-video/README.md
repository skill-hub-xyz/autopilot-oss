# The launch video

`docs/media/launch.mp4`, `launch.gif` and `launch-poster.png` are made by this folder, from the
real web app on its sample data. Nothing is drawn by hand: a headless browser opens the app,
points, presses and types, and ffmpeg joins what the screen showed. The video has soft music,
made by ffmpeg, and a narrator's voice when one has been made. The captions say the same as the
voice, for people who watch without sound.

## Make it again

From the repository's root:

```sh
node scripts/launch-video/render.mjs
```

With another address on the closing card (the one value kept in `config.mjs` as `ADDRESS`):

```sh
node scripts/launch-video/render.mjs --address=github.com/your-org/autopilot
```

It takes about five minutes and writes the three files into `docs/media/`.

| Flag | What it does |
| --- | --- |
| `--address=…` | The repository address on the closing card. |
| `--only=close,security` | Films only these scenes again and keeps the others' clips. `poster` is a name too. |
| `--assemble` | Films nothing that is already filmed; only joins the clips. |
| `--keep-build` | Uses the sample build made by the last run. |
| `--stills=<folder>` | Also writes a still for every two seconds of the video, to look through. |
| `--voice=<folder>` | Where the voice track is. Default `scripts/launch-video/.voice`. |
| `--out=<folder>` | Where the three files go. Default `docs/media`. |
| `--work=<folder>` | Where the build, the clips and their pictures are kept (about 1 GB). Default `node_modules/.cache/launch-video`. |

## The voice

What the narrator says is in `narration.mjs`, a few sentences for each scene. One command turns
it into speech with OpenAI's text-to-speech. Run it yourself, in your own terminal:

```sh
node scripts/launch-video/voice.mjs
```

It asks for an OpenAI API key and shows nothing as you type or paste it. The key is taken no
other way (not from a file, the command line or the environment), is sent only to
`api.openai.com`, and is never written or printed. The speech goes to
`scripts/launch-video/.voice/`, which git ignores, one file for each scene. `--voice=cedar`
picks another of OpenAI's voices, `--only=close` speaks only those scenes again, and `--dry`
shows the words and sends nothing. Then run `render.mjs` again.

- Each scene's words start as the scene does, and the scene stays on screen until they are
  said. So the film re-times itself to the voice: change the words, make the voice again,
  render again.
- With no voice track the video has music only, and each scene is timed by a guess at how long
  its words would take.
- The music drops while the voice speaks. `audio.mjs` makes it: four slow chords, no file
  downloaded.
- The voice is AI-generated. OpenAI's rules ask that people who hear it are told so: say it
  wherever the video is posted.
- OpenAI has said the model used (`VOICE` in `narration.mjs`) stops on 6 January 2027.

## What it needs

- Node 22.12 or later and the repository's packages (`pnpm install`).
- `ffmpeg` and `ffprobe` on the PATH (`brew install ffmpeg`), or named by `FFMPEG` and `FFPROBE`.
- Chrome for Testing, as Playwright installs it (`npx playwright install chromium`), or any
  Chrome named by `CHROME`. No Playwright package is needed: `cdp.mjs` drives the browser over
  its debugging port.

## How it works

1. `render.mjs` builds `apps/web` with `VITE_SAMPLE_DATA=1`, so every ticket, person and address
   in the film is made up, and serves the build beside the stage.
2. The stage (`stage.html`, `stage.css`, `stage.js`) is one 1920 × 1080 page: the app in a
   window, a caption under it, and title cards over both, in the app's own colours and fonts. It
   moves the camera (a transform on the window), the pointer and the captions.
3. `scenes.mjs` is the storyboard: each scene opens a page of the app and does what a person
   would, through `director.mjs`. Presses and typing are real input events in the browser.
4. While a scene plays, the browser's screencast is kept, picture by picture with its time.
   ffmpeg makes each clip a steady 30 pictures a second, joins the clips with short
   crossfades, and cuts the looping preview (`PREVIEW` in `config.mjs`) and the poster.

The one thing changed in the app's picture: the "Sample data" chip in the top bar is hidden.

## Changing it

- Words and order: `scenes.mjs` for the pictures and captions, `narration.mjs` for the voice.
  A caption has two lines at most; `<b>` stresses a word.
- A scene finds things by what they read (`text=Start run`) or by a CSS selector. When the app's
  words change, the scene that looked for them stops and says which words it did not find.
- Length: the script fails if the video is over two minutes.

## Branding

The title card and the closing card take their mark from the app itself: SkillHub's mark where
the app shows it, else the mark that leads the sidebar. The closing card's last line, "Developed
by SkillHub" and its site, is `CREDIT` in `config.mjs`.

## The README's player

GitHub plays a video inside a README only from a file uploaded to GitHub as an attachment, and
the limit for a repository on a free plan is 10 MB. So the README's video line is the address of
such a copy, not `docs/media/launch.mp4`. After making the video again, make a copy under the
limit and attach it to a pull request with GitHub's CLI:

```sh
ffmpeg -i docs/media/launch.mp4 -c:v libx264 -preset veryslow -crf 22 -maxrate 1000k -bufsize 2400k \
  -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart launch-readme.mp4
gh pr create --attach launch-readme.mp4
```

GitHub writes the copy's address into the pull request's description. Put that address on a line
of its own in the README, in place of the old one.
