# NFC Art Share

A creative-coding artwork lives on an NFC tag. A visitor scans the printed
QR code on the tag to reach this page, taps **Scan tag**, holds the phone to
the tag, and the artwork (HTML + CSS + JavaScript + external asset URLs)
renders on screen.

## How it works

Tag content is untrusted — anyone can rewrite an NFC tag in seconds — so it
is never `eval()`'d or inserted into this host page. The site parses the
NDEF records into an artwork payload, assembles a standalone HTML document,
and loads it into a **sandboxed `<iframe>`** (`sandbox="allow-scripts
allow-modals allow-pointer-lock"`, no `allow-same-origin`). Scanning another
tag assigns a new `srcdoc`, which destroys the previous artwork document
(timers, animations, audio and all). The scanner controls live outside the
frame and cannot be clobbered by artwork.

Document assembly order: external CSS (`<link>`) then inline CSS (`<style>`)
in `<head>`; HTML in `<body>`; then `window.ASSETS`, external JS
(`<script src>`), and finally inline JS — so inline code can override/use
everything loaded before it.

## NDEF record format

One record per kind. `mediaType` declares what a record is (and, for URL
records, what the asset is). This is the contract a tag-writing tool must
follow.

| recordType | mediaType | id | Payload |
|---|---|---|---|
| `mime` | `text/html` | — | HTML fragment (a `<style>` block is allowed, as in `t.html`) |
| `mime` | `text/css` | — | CSS text |
| `mime` | `text/javascript` (or `application/javascript`) | — | JavaScript text |
| `url` | `image/*`, `audio/*`, `video/*`, `font/*`, … | asset name, e.g. `hero` | Asset URL → exposed as `window.ASSETS.hero` |
| `url` | `text/css` | — | Stylesheet URL → loaded as `<link>` before inline CSS |
| `url` | `text/javascript` | — | Script URL → loaded before inline JS |

Notes:

- Multiple records of the same kind are concatenated in record order.
- URLs may be `https:`, `http:`, or `data:` (assets only). Anything else
  (`javascript:`, `file:`, …) is rejected and logged.
- URLs referenced directly from artwork HTML/CSS/JS (`<img src>`, CSS
  `url()`, `fetch`, `new Audio()`) load normally — URL records are for
  assets you want named in `ASSETS` or preloaded as CSS/JS.
- A bare `text` record whose payload is a URL is also accepted as an asset.
- **Mind the tag size:** NTAG213/215/216 hold 144/504/888 bytes total. Keep
  the HTML/CSS/JS tiny and put textures, fonts, audio and video behind URL
  records. (Compression is a possible future addition, not supported yet.)

## Running it

Web NFC requires a secure context: **HTTPS**, or `http://localhost`.

- Production: deploy these static files to any HTTPS static host
  (GitHub Pages, Netlify, Cloudflare Pages, …). No build step.
- Local dev: `npx http-server` (already in `package.json`) and open
  `http://localhost:8080`. Plain-HTTP LAN addresses will *not* expose
  Web NFC.
- The QR code printed on each tag should encode the deployed URL with the
  scan hint, e.g. `https://your-host.example/?scan=1`. Browsers require a
  user gesture before NFC scanning, so the page highlights the button
  rather than scanning automatically.
- No tag handy? **Load sample artwork** (or open `?demo=1`) renders a
  built-in demo built from the same record types — including an image
  loaded from a URL record via `window.ASSETS.hero`.

## Browser support

Web NFC is available in Chrome on Android only. On iOS Safari and desktop
Firefox/Safari the page detects the missing `NDEFReader`, disables the scan
button, and explains the situation; the sample artwork still renders.

## Files

- `index.html` — host page: scanner controls + sandboxed artwork frame + tag log
- `script.js` — record parsing, document assembly, NFC scan handling, demo fixture
- `style.css` — host page styling (artwork CSS goes on the tag, not here)
- `t.html` — reference artwork fragment the demo fixture is based on
