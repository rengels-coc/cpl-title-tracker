"""Aggregate the CPL mock CSV into a compact JSON for the static webapp.

Output: webapp/data/titles.json
Shape:
{
  "months": ["2020-01", ..., "2026-12"],
  "titles": [
    {"t": "Title", "mt": "BOOK", "total": 1234, "c": [0,1,2,...]}   # length == len(months)
  ]
}

Only the top N titles (by total checkouts) are kept to keep the file small.
Non-title rows ("OTHER", hotspots, headphones, FlexTech laptops) are excluded.
"""
from __future__ import annotations

import csv
import json
import os
import sys
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CSV_PATH = ROOT / "cache" / "cpl_mock_library_checkouts_by_title_2020_2026.csv"
OUT_DIR = HERE / "data"
OUT_PATH = OUT_DIR / "titles.json"

TOP_N = int(os.environ.get("TOP_N", "5000"))
EXCLUDE_TITLES = {
    "OTHER",
    "Headphones / Seattle Public Library.",
    "SPL HotSpot : connecting Seattle / [distributed by T-Mobile].",
    "FlexTech--Laptops.",
}

EXCLUDE_MATERIAL = {"HOTSPOT", "LAPTOP", "EQUIPMENT"}


def main() -> int:
    if not CSV_PATH.exists():
        print(f"CSV not found: {CSV_PATH}", file=sys.stderr)
        return 1

    totals: dict[str, int] = defaultdict(int)
    material: dict[str, str] = {}
    months: set[tuple[int, int]] = set()

    print(f"Pass 1: scanning {CSV_PATH} ...", flush=True)
    with CSV_PATH.open(encoding="utf-8", newline="") as f:
        r = csv.DictReader(f)
        for row in r:
            title = row["Title"]
            if title in EXCLUDE_TITLES:
                continue
            mt = row["MaterialType"].upper()
            if mt in EXCLUDE_MATERIAL:
                continue
            try:
                c = int(row["Checkouts"])
                y = int(row["CheckoutYear"])
                m = int(row["CheckoutMonth"])
            except (TypeError, ValueError):
                continue
            totals[title] += c
            material.setdefault(title, mt)
            months.add((y, m))

    if not totals:
        print("No rows aggregated.", file=sys.stderr)
        return 2

    month_list = sorted(months)
    month_labels = [f"{y:04d}-{m:02d}" for y, m in month_list]
    month_idx = {ym: i for i, ym in enumerate(month_list)}

    top_titles = sorted(totals.items(), key=lambda x: -x[1])[:TOP_N]
    keep = {t for t, _ in top_titles}
    print(f"Pass 1 done. {len(totals)} titles, keeping top {len(keep)}. Months: {len(month_labels)}", flush=True)

    series: dict[str, list[int]] = {t: [0] * len(month_labels) for t in keep}

    print("Pass 2: summing monthly series ...", flush=True)
    with CSV_PATH.open(encoding="utf-8", newline="") as f:
        r = csv.DictReader(f)
        for row in r:
            title = row["Title"]
            if title not in keep:
                continue
            mt = row["MaterialType"].upper()
            if mt in EXCLUDE_MATERIAL:
                continue
            try:
                c = int(row["Checkouts"])
                y = int(row["CheckoutYear"])
                m = int(row["CheckoutMonth"])
            except (TypeError, ValueError):
                continue
            idx = month_idx.get((y, m))
            if idx is None:
                continue
            series[title][idx] += c

    titles_out = []
    for title, total in top_titles:
        titles_out.append({
            "t": title,
            "mt": material.get(title, ""),
            "total": total,
            "c": series[title],
        })

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with OUT_PATH.open("w", encoding="utf-8") as f:
        json.dump({"months": month_labels, "titles": titles_out}, f, separators=(",", ":"))

    print(f"Wrote {OUT_PATH} ({OUT_PATH.stat().st_size/1_000_000:.1f} MB)", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
