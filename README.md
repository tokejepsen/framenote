# framenote

FrameNote is a client-side, mobile-friendly per-frame video review tool: load a local video, step frame-by-frame (tap the transport buttons, or press and drag across them to jog — frames from the 1F buttons, seconds from the ±1s buttons), pinch to zoom and two-finger drag to pan (ctrl+wheel / trackpad pinch on desktop; tap the zoom badge to reset), draw callouts, save notes, and export PDF/CSV/JSON. All data stays in the browser (IndexedDB); the most recently loaded video is kept locally so it and its notes are restored after a page refresh.

## Live site

https://tokejepsen.github.io/framenote/

Open it on your phone and use "Add to Home Screen" for an app-like experience.

## Deployment

Static site (`index.html` + `app.js`) deployed to GitHub Pages by `.github/workflows/pages.yml` on every push to `main`.
One-time setup: **Settings → Pages → Source: GitHub Actions**.

## Local development

```sh
python3 -m http.server 8000
```

Then open http://localhost:8000.
