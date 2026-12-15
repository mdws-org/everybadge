#!/opt/homebrew/bin/python3
"""Writes public/top.json: the 600 most-minted events, which the home grid shows
by default, so a first visit draws them without loading the 3.4 MB search index.

  {"mints_read": "<date>", "events": N, "rows": [[id, name, year, anim, country, city, mints], ...],
   "ci": {"<id>": [sha256, typeCode], ...}}

rows are in display order (most minted first, the newer event ahead on a tie), the
same rows search.json holds; ci is the cindex entry of each, so no cindex shard is
fetched for these tiles. Rerun after a catch-up that rereads the mint counts
(manifest.mints_read changes).

Usage: scripts/build-top.py [--data https://data.everybadge.org]
"""
import argparse
import json
import pathlib
import sys
import urllib.request

TOP = 600          # app.js CAP: the most tiles one search draws
SHARD = 1000
OUT = pathlib.Path(__file__).resolve().parent.parent / "public" / "top.json"


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "everybadge-build-top"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="https://data.everybadge.org")
    v1 = ap.parse_args().data.rstrip("/") + "/v1"
    m = get(v1 + "/index/manifest.json")
    rows = get(v1 + "/index/search.json")
    if len(rows) != m["events"]:
        sys.exit(f"search.json holds {len(rows)} rows, the manifest says {m['events']}")
    top = sorted(rows, key=lambda r: (-(r[6] or 0), -r[0]))[:TOP]
    ci = {}
    for n in sorted({r[0] // SHARD for r in top}):
        shard = get(f"{v1}/cindex/{n}.json")
        for r in top:
            if r[0] // SHARD == n and str(r[0]) in shard:
                ci[str(r[0])] = shard[str(r[0])]
    doc = {"mints_read": m.get("mints_read"), "events": m["events"], "rows": top, "ci": ci}
    OUT.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"{OUT}: {len(top)} events, {len(ci)} with artwork, {OUT.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
