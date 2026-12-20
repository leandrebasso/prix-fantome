#!/usr/bin/env python3
"""Revérification quotidienne des prix du Coffre (cron VPS)."""
import asyncio, os, sqlite3, sys
from datetime import datetime, timezone
from pathlib import Path

import httpx
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env")
DB = ROOT / "prix.db"
KEY = os.getenv("SERPAPI_KEY", "").strip()

def num(v):
    if isinstance(v, (int, float)):
        return float(v)
    return None

async def main():
    if not KEY:
        print("SERPAPI_KEY absente")
        sys.exit(1)
    c = sqlite3.connect(DB)
    c.row_factory = sqlite3.Row
    rows = c.execute("SELECT * FROM coffre").fetchall()
    print(f"{len(rows)} produits a reverifier")
    async with httpx.AsyncClient() as client:
        for row in rows:
            try:
                r = await client.get("https://serpapi.com/search.json", timeout=45, params={
                    "engine": "google_shopping", "q": row["query"], "gl": "fr", "hl": "fr",
                    "num": "10", "api_key": KEY})
                js = r.json()
                prices = [num(i.get("extracted_price")) for i in (js.get("shopping_results") or [])]
                prices = [p for p in prices if p]
                if not prices:
                    continue
                if row["paid"]:
                    prices = [p for p in prices if 0.35 * row["paid"] <= p <= 2.5 * row["paid"]] or prices
                best = min(prices)
                prev = row["best"]
                c.execute("UPDATE coffre SET best=?, updated=? WHERE device=? AND item_id=?",
                          (best, datetime.now(timezone.utc).isoformat(), row["device"], row["item_id"]))
                if prev and best < prev * 0.99:
                    c.execute("""INSERT INTO alerts(device,item_id,title,price,prev,url,at)
                                 VALUES(?,?,?,?,?,?,?)""",
                              (row["device"], row["item_id"], row["query"], best, prev, "",
                               datetime.now(timezone.utc).isoformat()))
                    print(f"baisse {row['query']}: {prev} -> {best}")
                c.commit()
            except Exception as e:
                print("erreur", row["query"], e)
    c.close()

asyncio.run(main())
