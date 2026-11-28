"""Rebuild public/data/videos.json from a D1 export.

The bundled file is what the page searches when the Worker (or the app) cannot
answer, and it was exported before the index carried genres: 1,541 of 8,724 rows
had one. This reads a `wrangler d1 export` dump and writes the same compact rows
the page already renders, with the stored genre and its kind.
"""

import json
import os
import sqlite3
import sys
import tempfile
import urllib.request
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DUMP = os.path.join(ROOT, "build", "measure", "d1.sql")
OUT = os.path.join(ROOT, "public", "data", "videos.json")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"


def library_totals():
    url = "https://browser.bpiersing.workers.dev/api/search?q=&limit=1"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=30) as answer:
            doc = json.loads(answer.read())
        lib = doc.get("library") or {}
        return int(lib.get("total_searches") or 0), int(lib.get("total_clicks") or 0)
    except Exception:
        return 0, 0


def compact_genre(text):
    """The genre as the page reads it: short keys, plus the kind that was stored."""
    if not text:
        return None
    try:
        g = json.loads(text)
    except Exception:
        return None
    if not g or not g.get("n"):
        return None
    out = {"n": g["n"]}
    if g.get("c"):
        out["c"] = g["c"]
    if g.get("e"):
        out["e"] = g["e"]
    if g.get("a"):
        out["a"] = g["a"]
    # No kind means no claim: a genre without one is left out rather than guessed.
    if g.get("k") in ("music", "content"):
        out["k"] = g["k"]
    else:
        return None
    return out


def main():
    work = tempfile.mkdtemp(prefix="d1dump-")
    handle = sqlite3.connect(os.path.join(work, "dump.db"))
    handle.executescript(open(DUMP, encoding="utf-8", errors="replace").read())
    rows = handle.execute(
        "SELECT url, title, description, thumbnail, duration, source, click_count, tags, genre_json "
        "FROM videos ORDER BY id"
    ).fetchall()
    handle.close()

    videos, named, with_kind, seen = [], 0, 0, set()
    for url, title, desc, thumb, duration, source, clicks, tags, genre_json in rows:
        if not url or not title:
            continue
        key = str(url).lower()
        if key in seen:
            continue
        seen.add(key)
        row = {
            "u": url,
            "t": title,
            "d": desc or "",
            "th": thumb or "",
            "du": duration or "Unknown",
            "s": source or "YouTube",
            "c": int(clicks or 0),
            "tg": tags or "",
        }
        genre = compact_genre(genre_json)
        if genre:
            row["g"] = genre
            named += 1
            if genre.get("k"):
                with_kind += 1
        videos.append(row)

    searches, clicks = library_totals()
    doc = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "count": len(videos),
        "searches": searches,
        "clicks": clicks,
        "videos": videos,
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as handle_out:
        json.dump(doc, handle_out, ensure_ascii=False, separators=(",", ":"))
    print(json.dumps({
        "rows": len(videos),
        "withGenre": named,
        "withKind": with_kind,
        "bytes": os.path.getsize(OUT),
        "searches": searches,
        "clicks": clicks,
    }))


if __name__ == "__main__":
    sys.exit(main())
