# CPL Title Tracker

A static, client-side demo webapp that lets visitors search the CPL mock library dataset
for one or more titles and plot their monthly checkouts over time.

All data lives in a single JSON file loaded by the browser — no backend, no API.
Deployable as-is to GitHub Pages.

## Build the data file

The raw source CSV (`cache/cpl_mock_library_checkouts_by_title_2020_2026.csv`, ~240 MB)
is too large to ship. Aggregate it into a compact JSON first:

```powershell
python webapp\build_data.py
```

This produces `webapp/data/titles.json` containing the top **5,000** titles
(by total checkouts) with monthly series across all available months. Tweak the cap
with `$env:TOP_N=10000; python webapp\build_data.py`.

Excluded from the aggregation:

- `OTHER` rollup rows
- Non-book items (hotspots, laptops, headphones)

## Run locally

The app is fully static — serve the `webapp/` folder with any static server:

```powershell
cd webapp
python -m http.server 8000
# then open http://localhost:8000
```

## Deploy to GitHub Pages

Point Pages at the `webapp/` folder (e.g. via a `gh-pages` branch, or rename to `docs/`
and use "Deploy from a branch → /docs"). Make sure `webapp/data/titles.json` is committed.
The `.nojekyll` file is already there to keep Pages from mangling the static assets.

## Features

- 🔎 Incremental title search with keyboard navigation
- 📈 Compare up to 10 titles on one timeline
- 🎲 "Random top 40" button seeds 3 popular titles on load
- 📉 Toggle 3-month rolling average and log scale
- 🧠 Everything runs in the browser — no tracking, no API keys
