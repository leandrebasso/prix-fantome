"""Prix fantôme — serveur minimal (Groq vision + SerpApi + GPT-OSS).
Sert aussi l'application statique. Une seule dépendance externe : httpx.
"""
import asyncio, json, os, re, sqlite3, time
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Optional

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env")
APP_DIR = ROOT / "web"
DB = ROOT / "prix.db"

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
VISION_MODEL = os.getenv("GROQ_VISION_MODEL", "qwen/qwen3.8-27b")
FILTER_MODEL = os.getenv("GROQ_FILTER_MODEL", "openai/gpt-oss-20b")
VERDICT_MODEL = os.getenv("GROQ_VERDICT_MODEL", "openai/gpt-oss-120b")
GROQ_KEY = os.getenv("GROQ_API_KEY", "").strip()
SERP_KEY = os.getenv("SERPAPI_KEY", "").strip()
FREE_LIMIT = int(os.getenv("FREE_LIMIT", "10"))

app = FastAPI(title="Prix fantome", docs_url=None, redoc_url=None)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"],
                   allow_headers=["*"], allow_credentials=False)

def db() -> sqlite3.Connection:
    c = sqlite3.connect(DB)
    c.row_factory = sqlite3.Row
    return c

def init_db() -> None:
    with db() as c:
        c.executescript("""
        CREATE TABLE IF NOT EXISTS usage (day TEXT, ip TEXT, n INTEGER, PRIMARY KEY (day, ip));
        CREATE TABLE IF NOT EXISTS coffre (
            device TEXT, item_id TEXT, query TEXT, model TEXT, paid REAL, best REAL,
            url TEXT, updated TEXT, PRIMARY KEY (device, item_id));
        CREATE TABLE IF NOT EXISTS alerts (
            id INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT, item_id TEXT, title TEXT,
            price REAL, prev REAL, url TEXT, at TEXT, seen INTEGER DEFAULT 0);
        """)

init_db()

def quota_left(ip: str) -> int:
    with db() as c:
        row = c.execute("SELECT n FROM usage WHERE day=? AND ip=?",
                        (date.today().isoformat(), ip)).fetchone()
    return FREE_LIMIT - (row["n"] if row else 0)

def quota_add(ip: str) -> None:
    with db() as c:
        c.execute("""INSERT INTO usage(day,ip,n) VALUES(?,?,1)
                     ON CONFLICT(day,ip) DO UPDATE SET n=n+1""", (date.today().isoformat(), ip))

async def groq(client: httpx.AsyncClient, model: str, messages: list, *,
               json_mode=True, max_tokens=900, temperature=0.2) -> str:
    body: dict[str, Any] = {"model": model, "messages": messages,
                            "temperature": temperature, "max_tokens": max_tokens}
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    r = await client.post(GROQ_URL, headers={"Authorization": f"Bearer {GROQ_KEY}"},
                          json=body, timeout=55)
    if r.status_code >= 400:
        raise RuntimeError(f"groq {r.status_code}: {r.text[:300]}")
    return r.json()["choices"][0]["message"]["content"]

def jload(txt: str) -> dict:
    txt = (txt or "").strip()
    if txt.startswith("```"):
        txt = re.sub(r"^```[a-z]*\n?|\n?```$", "", txt)
    try:
        return json.loads(txt)
    except Exception:
        m = re.search(r"\{.*\}", txt, re.S)
        return json.loads(m.group(0)) if m else {}

VISION_PROMPT = """Tu lis une photo prise en magasin. Identifie le produit EXACTEMENT.
Reponds en JSON strict :
{"is_product": true,
 "title": "nom commercial complet",
 "brand": "marque",
 "model": "reference precise (ex: WH-1000XM5)",
 "category": "categorie courte",
 "barcode": "EAN/UPC si lisible sinon null",
 "store_price": nombre en euros si un prix est visible sinon null,
 "confidence": 0.0}
Regles : ne devine pas la marque si elle n'est pas visible ; si l'image ne montre pas un produit identifiable, is_product=false.
Aucun texte hors JSON."""

async def identify(client, image, text, store_price) -> dict:
    if image:
        content = [
            {"type": "text", "text": VISION_PROMPT},
            {"type": "image_url", "image_url": {"url": image}},
        ]
        raw = await groq(client, VISION_MODEL, [{"role": "user", "content": content}], max_tokens=500)
        data = jload(raw)
    else:
        data = {"is_product": True, "title": text or "", "brand": "", "model": "", "confidence": 0.5}
    if not data.get("is_product", True):
        return {"error": "no_product"}
    if store_price is not None:
        data["store_price"] = store_price
    sp = data.get("store_price")
    try:
        data["store_price"] = float(str(sp).replace(",", ".")) if sp not in (None, "") else None
    except Exception:
        data["store_price"] = None
    if not data.get("title"):
        data["title"] = text or ""
    brand = (data.get("brand") or "").strip()
    model = (data.get("model") or "").strip()
    data["query"] = " ".join(x for x in [brand, model] if x) or (data.get("title") or "").strip()
    return data

def num(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).replace("\u202f", "").replace("\xa0", "").replace(" ", "")
    s = re.sub(r"[^\d,.\-]", "", s)
    if not s:
        return None
    if "," in s and "." in s:
        s = s.replace(".", "").replace(",", ".")
    elif "," in s:
        s = s.replace(",", ".")
    try:
        return float(s)
    except Exception:
        return None

async def serp(client: httpx.AsyncClient, params: dict) -> dict:
    p = {"api_key": SERP_KEY, "hl": "fr", "gl": "fr", **params}
    try:
        r = await client.get("https://serpapi.com/search.json", params=p, timeout=45)
        if r.status_code >= 400:
            return {"_error": f"serpapi {r.status_code}"}
        return r.json()
    except Exception as e:
        return {"_error": str(e)}

def parse_shopping(js: dict, limit=12) -> list:
    out = []
    for it in (js.get("shopping_results") or [])[:limit]:
        price = it.get("extracted_price") or num(it.get("price"))
        if not price:
            continue
        out.append({"title": it.get("title") or "", "price": float(price),
                    "source": it.get("source") or "Marchand",
                    "url": it.get("product_link") or it.get("link") or "",
                    "condition": (it.get("second_hand_condition") or it.get("condition") or "").lower(),
                    "delivery": it.get("delivery") or ""})
    return out

def parse_ebay(js: dict, limit=12) -> list:
    out = []
    for it in (js.get("organic_results") or [])[:limit]:
        pr = it.get("price") or {}
        price = num(it.get("extracted_price")) or num((pr.get("from") or {}).get("value")) or num(pr.get("raw"))
        if not price:
            continue
        out.append({"title": it.get("title") or "", "price": float(price),
                    "source": it.get("source") or "eBay", "url": it.get("link") or "",
                    "condition": (it.get("condition") or "").lower()})
    return out

def parse_local(js: dict, limit=4) -> list:
    out = []
    for it in (js.get("local_results") or [])[:limit]:
        pid = it.get("place_id")
        out.append({"title": it.get("title") or "", "address": it.get("address") or "",
                    "rating": it.get("rating"), "reviews": it.get("reviews"),
                    "open": it.get("open_state") or "",
                    "url": f"https://www.google.com/maps/place/?q=place_id:{pid}" if pid else (it.get("website") or "")})
    return out

async def filter_offers(client, product: dict, online: list, used: list) -> dict:
    def pack(items):
        return [{"i": i, "t": x["title"][:110], "p": x["price"], "s": x["source"][:28],
                 "c": x.get("condition", "")} for i, x in enumerate(items)]
    payload = {"produit": {k: product.get(k) for k in ("title", "brand", "model", "category")},
               "neuf": pack(online), "occasion": pack(used)}
    prompt = f"""Tu tries des offres e-commerce pour un produit precis. Donnees :
{json.dumps(payload, ensure_ascii=False)}

Elimine : accessoires (coque, cable, housse, etui, chargeur, piece detachee), lots, contrefacons probables,
modeles differents (autre reference, capacite, taille, version d'un autre pays), prix aberrants
(moins de 35 % du prix median = suspect).
Garde au maximum 3 offres NEUVES et 3 offres d'OCCASION reellement comparables.
JSON strict :
{{"new": [{{"i": 0, "confidence": 0.9}}], "used": [{{"i": 0, "confidence": 0.8}}], "median": 349.0, "note": "court"}}
Les index "i" renvoient aux tableaux fournis. Aucun texte hors JSON."""
    raw = await groq(client, FILTER_MODEL, [{"role": "user", "content": prompt}], max_tokens=700)
    try:
        return jload(raw)
    except Exception:
        return {}

def pick(items: list, kept: list, limit=3) -> list:
    out = []
    for k in kept or []:
        try:
            i = int(k.get("i"))
        except Exception:
            continue
        if 0 <= i < len(items):
            it = dict(items[i])
            it["confidence"] = float(k.get("confidence") or 0.5)
            out.append(it)
    out.sort(key=lambda x: (x["price"], -x["confidence"]))
    seen, uniq = set(), []
    for o in out:
        key = re.sub(r"\W+", "", o["title"].lower())[:40]
        if key in seen:
            continue
        seen.add(key)
        uniq.append(o)
    return uniq[:limit]

def enforce(decision: str, gap) -> str:
    d = (decision or "").upper().strip()
    if d not in ("ACHETE", "PARS", "ATTENDS"):
        d = "ATTENDS"
    if gap is None:
        return d
    if gap <= 0.01:
        return "ACHETE"
    if gap >= 0.15:
        return "PARS"
    return d

async def verdict(client, product: dict, proofs: dict) -> dict:
    store_price = product.get("store_price")
    best_new = proofs["new"][0]["price"] if proofs["new"] else None
    best_used = proofs["used"][0]["price"] if proofs["used"] else None
    ghost = best_new if best_new is not None else best_used
    gap = (store_price - ghost) / ghost if (store_price and ghost) else None
    ctx = {"produit": product.get("title"), "modele": product.get("model"),
           "prix_affiche": store_price, "meilleur_neuf": best_new,
           "meilleure_occasion": best_used, "prix_fantome": ghost,
           "ecart_pct": round(gap * 100, 1) if gap is not None else None,
           "magasin_proche": (proofs["local"][0]["title"] if proofs["local"] else None)}
    prompt = f"""Tu es le fantome de Prix fantome. Tu rends UN seul verdict, tranche, jamais une liste.
Donnees : {json.dumps(ctx, ensure_ascii=False)}

Barème : ecart <= 3 % -> ACHETE ; entre 3 % et 10 % -> ATTENDS ; au-dela de 10 % -> PARS.
Si le prix affiche est absent, ATTENDS.
Reponds en JSON strict : {{"decision": "ACHETE|PARS|ATTENDS", "sentence": "une phrase, 120 caracteres max, chiffree, sans emoji"}}
La phrase dit quoi faire et pourquoi, en tutoyant. Aucun texte hors JSON."""
    raw = await groq(client, VERDICT_MODEL, [{"role": "user", "content": prompt}], max_tokens=400)
    v = jload(raw)
    sentence = (v.get("sentence") or "").strip()
    if not sentence:
        sentence = "Le fantome n'a pas trouve de comparatif fiable pour ce produit."
    return {"decision": enforce(v.get("decision", ""), gap), "sentence": sentence[:180],
            "ghost_price": ghost, "best_new": best_new, "best_used": best_used,
            "gap_pct": round(gap * 100, 1) if gap is not None else None}

def ip_of(req: Request) -> str:
    fwd = req.headers.get("x-forwarded-for")
    return fwd.split(",")[0].strip() if fwd else (req.client.host if req.client else "0.0.0.0")

@app.get("/api/health")
async def health():
    return {"ok": True, "groq": bool(GROQ_KEY), "serpapi": bool(SERP_KEY),
            "free_limit": FREE_LIMIT, "models": [VISION_MODEL, FILTER_MODEL, VERDICT_MODEL]}

@app.post("/api/scan")
async def scan(req: Request):
    if not GROQ_KEY or not SERP_KEY:
        return JSONResponse({"error": "keys_missing",
                             "message": "Cles Groq et SerpApi absentes du serveur."}, status_code=503)
    ip = ip_of(req)
    if quota_left(ip) <= 0:
        return JSONResponse({"error": "quota_exceeded",
                             "message": "10 scans par jour en gratuit."}, status_code=429)
    body = await req.json()
    image, text, store_price = body.get("image"), body.get("text"), body.get("store_price")
    geo = body.get("geo") or {}
    t0 = time.time()
    async with httpx.AsyncClient() as client:
        product = await identify(client, image, text, store_price)
        if product.get("error") == "no_product":
            return JSONResponse({"error": "no_product", "message": "Produit non identifiable."},
                                status_code=422)
        q = product["query"]
        tasks = [
            serp(client, {"engine": "google_shopping", "q": q, "num": "20"}),
            serp(client, {"engine": "ebay", "_nkw": q, "ebay_domain": "ebay.fr"}),
        ]
        if geo.get("lat") and geo.get("lng"):
            tasks.append(serp(client, {"engine": "google_maps", "q": q, "type": "search",
                                       "ll": f"@{geo['lat']},{geo['lng']},13z"}))
        res = await asyncio.gather(*tasks, return_exceptions=True)
        shop = parse_shopping(res[0]) if isinstance(res[0], dict) else []
        ebay = parse_ebay(res[1]) if isinstance(res[1], dict) else []
        local = parse_local(res[2]) if len(res) > 2 and isinstance(res[2], dict) else []
        shop.sort(key=lambda x: x["price"])
        ebay.sort(key=lambda x: x["price"])
        online, used = shop[:10], ebay[:8]
        try:
            filt = await filter_offers(client, product, online, used) if (online or used) else {}
        except Exception:
            filt = {}
        kept_new, kept_used = pick(online, filt.get("new")), pick(used, filt.get("used"))
        # filet de securite : si le tri LLM echoue, on garde les moins cheres, sans jamais inventer
        if not kept_new and online:
            kept_new = online[:2]
        if not kept_used and used:
            kept_used = used[:1]
        proofs = {"new": kept_new, "used": kept_used, "local": local[:2]}
        try:
            v = await verdict(client, product, proofs)
        except Exception:
            best_new = kept_new[0]["price"] if kept_new else None
            best_used = kept_used[0]["price"] if kept_used else None
            ghost = best_new if best_new is not None else best_used
            sp = product.get("store_price")
            gap = (sp - ghost) / ghost if (sp and ghost) else None
            v = {"decision": enforce("", gap), "ghost_price": ghost, "best_new": best_new,
                 "best_used": best_used,
                 "gap_pct": round(gap * 100, 1) if gap is not None else None,
                 "sentence": ("Le fantome n'a pas pu rendre son verdict complet, mais le prix le plus bas est la."
                              if ghost else "Aucun comparatif fiable : le fantome prefere ne rien affirmer.")}

    quota_add(ip)
    out_proofs = []
    for o in kept_new:
        out_proofs.append({"kind": "online", "badge": "En ligne", "title": o["title"],
                           "sub": o["source"] + ((" · " + o["delivery"]) if o.get("delivery") else ""),
                           "price": o["price"], "source": o["source"], "url": o["url"]})
    for o in kept_used[:1]:
        out_proofs.append({"kind": "used", "badge": "Occasion", "title": o["title"],
                           "sub": o["condition"] or "occasion verifiee", "price": o["price"],
                           "source": o["source"], "url": o["url"]})
    for lo in proofs["local"][:1]:
        out_proofs.append({"kind": "local", "badge": "A cote", "title": lo["title"],
                           "sub": (lo["address"] or "")[:60], "price": None,
                           "note": "prix non publie", "source": "Google Maps", "url": lo["url"]})

    return {"ok": True,
            "product": {"title": product.get("title"), "brand": product.get("brand"),
                        "model": product.get("model"), "barcode": product.get("barcode"),
                        "store_price": product.get("store_price"), "query": q,
                        "confidence": product.get("confidence")},
            "verdict": v, "proofs": out_proofs[:3],
            "meta": {"ms": int((time.time() - t0) * 1000), "left": quota_left(ip) - 1}}

@app.post("/api/coffre")
async def coffre_sync(req: Request):
    body = await req.json()
    device = str(body.get("device") or "")[:64]
    if not device:
        return {"ok": False}
    items = body.get("items") or []
    now = datetime.now(timezone.utc).isoformat()
    with db() as c:
        for it in items[:200]:
            c.execute("""INSERT INTO coffre(device,item_id,query,model,paid,best,url,updated)
                         VALUES(?,?,?,?,?,?,?,?)
                         ON CONFLICT(device,item_id) DO UPDATE SET
                           query=excluded.query, model=excluded.model, paid=excluded.paid,
                           best=COALESCE(excluded.best, coffre.best),
                           url=COALESCE(excluded.url, coffre.url)""",
                      (device, str(it.get("id"))[:64], str(it.get("query"))[:160],
                       str(it.get("model") or "")[:80], it.get("paid"), it.get("best"),
                       str(it.get("bestUrl") or "")[:400], now))
    return {"ok": True, "stored": len(items)}

@app.get("/api/alerts")
async def alerts(device: str):
    with db() as c:
        rows = c.execute("SELECT * FROM alerts WHERE device=? AND seen=0 ORDER BY at DESC LIMIT 20",
                         (device,)).fetchall()
        c.execute("UPDATE alerts SET seen=1 WHERE device=? AND seen=0", (device,))
    return {"ok": True, "alerts": [dict(r) for r in rows]}

@app.post("/api/watch")
async def watch(req: Request):
    if not SERP_KEY:
        return JSONResponse({"error": "keys_missing", "message": "Cle SerpApi absente."}, status_code=503)
    body = await req.json()
    items = (body.get("items") or [])[:60]
    async with httpx.AsyncClient() as client:
        async def one(it):
            q = it.get("query") or ""
            if not q:
                return {"id": it.get("id"), "price": None}
            js = await serp(client, {"engine": "google_shopping", "q": q, "num": "10"})
            cands = parse_shopping(js, 10)
            paid = it.get("paid")
            if paid:
                cands = [c for c in cands if 0.35 * paid <= c["price"] <= 2.5 * paid]
            if not cands:
                return {"id": it.get("id"), "price": None}
            best = min(cands, key=lambda c: c["price"])
            return {"id": it.get("id"), "price": best["price"], "url": best["url"],
                    "source": best["source"]}
        results = list(await asyncio.gather(*[one(i) for i in items]))
    return {"ok": True, "results": results}

if APP_DIR.exists():
    app.mount("/", StaticFiles(directory=str(APP_DIR), html=True), name="app")
