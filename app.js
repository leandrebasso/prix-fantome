/* Prix fantôme — application réelle (scan caméra → vision → 3 marchés → verdict) */
(() => {
"use strict";

const FREE_LIMIT = 10;
const S = { api: "", health: null, coffre: [], count: 0, day: "", stream: null, busy: false };

/* ---------- stockage ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem("pf_" + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("pf_" + k, JSON.stringify(v)); } catch {} }
};
const today = () => new Date().toISOString().slice(0, 10);
const eur = n => (n === null || n === undefined || isNaN(n)) ? "—" :
  new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR", maximumFractionDigits: n % 1 ? 2 : 0 }).format(n);

/* ---------- dom ---------- */
const $ = id => document.getElementById(id);
const views = { scan: $("view-scan"), verdict: $("view-verdict"), coffre: $("view-coffre") };

function go(name) {
  Object.values(views).forEach(v => v.classList.remove("active"));
  views[name].classList.add("active");
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.go === name));
  if (name !== "scan") stopCam();
  else startCam();
  views[name].scrollTop = 0;
}
let toastT;
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.classList.add("on");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), 2600);
}
const openSheet = id => $(id).classList.add("on");
const closeSheet = id => $(id).classList.remove("on");

/* ---------- api ---------- */
function apiUrl() {
  const base = (S.api || "").replace(/\/+$/, "");
  return base;
}
async function api(path, opts = {}) {
  const base = apiUrl();
  const url = base + path;
  const res = await fetch(url, opts);
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || ("HTTP " + res.status));
    err.code = data && data.error; err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

/* ---------- quota ---------- */
function loadQuota() {
  const d = today();
  if (S.day !== d) { S.day = d; S.count = 0; store.set("scan_day", d); store.set("scan_count", 0); }
  else { S.day = store.get("scan_day", d); S.count = store.get("scan_count", 0); }
  renderQuota();
}
function renderQuota() {
  const left = Math.max(0, FREE_LIMIT - S.count);
  $("quota").textContent = left > 0
    ? left + " scan" + (left > 1 ? "s" : "") + " restant" + (left > 1 ? "s" : "") + " aujourd'hui"
    : "Limite gratuite atteinte · revient demain";
  $("btn-shutter").disabled = left <= 0 || S.busy;
  $("st-scans").textContent = S.count + " / " + FREE_LIMIT;
}
function bumpQuota() { S.count++; store.set("scan_count", S.count); store.set("scan_day", today()); renderQuota(); }

/* ---------- caméra ---------- */
async function startCam() {
  if (S.stream) return;
  const cam = $("cam");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { cam.classList.add("no-stream"); return; }
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false
    });
    $("video").srcObject = S.stream;
    cam.classList.remove("no-stream");
    await $("video").play().catch(() => {});
  } catch { cam.classList.add("no-stream"); }
}
function stopCam() {
  if (!S.stream) return;
  S.stream.getTracks().forEach(t => t.stop());
  S.stream = null;
  $("video").srcObject = null;
}
function grabFrame() {
  const v = $("video");
  if (!v.videoWidth) return null;
  const max = 1280;
  const scale = Math.min(1, max / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(v.videoWidth * scale);
  c.height = Math.round(v.videoHeight * scale);
  c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.82);
}
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 1280;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = reject;
    img.src = url;
  });
}

/* ---------- progression ---------- */
const STEPS = [
  ["Lecture de l'étiquette…", "Le fantôme regarde le produit."],
  ["Trois marchés en parallèle…", "Neuf, occasion, magasin à côté."],
  ["Tri des offres…", "On jette les faux, les accessoires et les mauvais modèles."],
  ["Verdict…", "Un seul mot, trois preuves."]
];
let stepTimer = null;
function startProgress() {
  let i = 0;
  const set = () => { $("ov-title").textContent = STEPS[i][0]; $("ov-sub").textContent = STEPS[i][1]; };
  $("overlay").classList.add("on"); set();
  stepTimer = setInterval(() => { i = Math.min(i + 1, STEPS.length - 1); set(); }, 2200);
}
function endProgress() { clearInterval(stepTimer); stepTimer = null; $("overlay").classList.remove("on"); }

/* ---------- scan ---------- */
async function ensureServer() {
  if (!apiUrl()) { openSheet("setup"); return false; }
  return true;
}

async function scan(payload) {
  if (S.busy) return;
  if (!(await ensureServer())) return;
  if (S.count >= FREE_LIMIT) { toast("Limite gratuite atteinte pour aujourd'hui"); return; }
  if (!payload.image && !payload.text) { toast("Rien à analyser"); return; }
  S.busy = true; renderQuota(); startProgress();
  try {
    const data = await api("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image: payload.image || null,
        text: payload.text || null,
        store_price: payload.store_price ?? null,
        geo: payload.geo || null,
        client_day: today()
      })
    });
    endProgress();
    bumpQuota();
    renderVerdict(data);
    go("verdict");
  } catch (e) {
    endProgress();
    if (e.code === "keys_missing") { toast("Le serveur n'a pas ses clés Groq / SerpApi"); openSheet("setup"); }
    else if (e.code === "quota_exceeded") { S.count = FREE_LIMIT; store.set("scan_count", FREE_LIMIT); renderQuota(); toast("Limite gratuite atteinte pour aujourd'hui"); }
    else if (e.code === "no_product") { toast("Produit non reconnu — vise l'étiquette de plus près"); }
    else if (e.status === 0 || e.message.includes("Failed to fetch") || e.message.includes("NetworkError")) { toast("Serveur injoignable"); openSheet("settings"); }
    else toast("Échec : " + e.message);
  } finally {
    S.busy = false; renderQuota();
  }
}

function geo() {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
      () => resolve(null),
      { timeout: 4000, maximumAge: 600000 }
    );
  });
}

$("btn-shutter").addEventListener("click", async () => {
  const img = grabFrame();
  if (!img) { toast("Caméra indisponible — choisis une photo"); $("btn-gallery").click(); return; }
  const g = await geo();
  scan({ image: img, geo: g });
});

$("btn-gallery").addEventListener("click", () => {
  const inp = document.createElement("input");
  inp.type = "file"; inp.accept = "image/*"; inp.capture = "environment";
  inp.onchange = async () => {
    const f = inp.files && inp.files[0];
    if (!f) return;
    try { const img = await fileToDataUrl(f); const g = await geo(); scan({ image: img, geo: g }); }
    catch { toast("Photo illisible"); }
  };
  inp.click();
});

$("btn-manual").addEventListener("click", () => openSheet("manual"));
$("btn-close-manual").addEventListener("click", () => closeSheet("manual"));
$("btn-send-manual").addEventListener("click", async () => {
  const name = $("in-name").value.trim();
  const price = parseFloat($("in-price").value.replace(",", "."));
  if (name.length < 2) { toast("Indique le produit"); return; }
  closeSheet("manual");
  const g = await geo();
  scan({ text: name, store_price: isNaN(price) ? null : price, geo: g });
});

/* ---------- verdict ---------- */
const WORDS = { ACHETE: "ACHÈTE ICI", PARS: "PARS", ATTENDS: "ATTENDS" };
const COLORS = { ACHETE: "green", PARS: "red", ATTENDS: "orange" };

function renderVerdict(d) {
  const p = d.product || {};
  const v = d.verdict || {};
  const decision = (v.decision || "ATTENDS").toUpperCase();
  $("v-word").textContent = WORDS[decision] || decision;
  $("v-word").className = "v-word " + (COLORS[decision] || "");
  $("v-sentence").textContent = v.sentence || "";

  const store = p.store_price;
  $("p-old").textContent = store ? eur(store) : "—";
  $("p-ghost").textContent = v.ghost_price ? eur(v.ghost_price) : "—";

  const hero = $("v-hero");
  hero.innerHTML = "";
  if (p.image) { const im = document.createElement("img"); im.src = p.image; im.alt = ""; hero.appendChild(im); }
  else hero.textContent = p.title || p.label || "Produit scanné";

  const save = $("v-save");
  if (store && v.ghost_price && store > v.ghost_price) {
    const diff = store - v.ghost_price;
    const pct = Math.round((diff / store) * 100);
    save.className = "save";
    save.textContent = "Tu évites " + eur(diff) + " (" + pct + " %)";
  } else if (store && v.ghost_price && store <= v.ghost_price) {
    save.className = "save neg";
    save.textContent = "Le prix affiché est déjà le meilleur";
  } else { save.className = "save"; save.textContent = ""; }

  $("proof-sub").textContent = p.title ? p.title + (p.model ? " · " + p.model : "") : "";

  const box = $("proofs"); box.innerHTML = "";
  const proofs = (d.proofs || []).slice(0, 3);
  if (!proofs.length) {
    box.innerHTML = '<div class="proofs-empty">Aucune preuve fiable trouvée pour ce produit. Le fantôme préfère ne rien affirmer plutôt que d\'inventer un prix.</div>';
  }
  proofs.forEach((pr, i) => {
    const a = document.createElement(pr.url ? "a" : "div");
    a.className = "proof" + (i === 0 ? " best" : "");
    if (pr.url) { a.href = pr.url; a.target = "_blank"; a.rel = "noopener nofollow sponsored"; }
    const priceTxt = pr.price ? eur(pr.price) : (pr.note || "—");
    a.innerHTML =
      '<span class="tag ' + (pr.kind === "used" ? "used" : pr.kind === "local" ? "local" : "") + '">' + (pr.badge || "En ligne") + '</span>' +
      '<span class="mid"><span class="pt"></span><span class="ps"></span></span>' +
      '<span class="pr">' + (pr.price ? priceTxt : '<small>' + escapeHtml(String(pr.note || "")) + '</small>') + (pr.price ? '<small>' + escapeHtml(pr.source || "") + '</small>' : '') + '</span>';
    a.querySelector(".pt").textContent = pr.title || "";
    a.querySelector(".ps").textContent = pr.sub || "";
    box.appendChild(a);
  });

  S.last = { product: p, verdict: v, proofs: d.proofs || [] };
}
function escapeHtml(s) { return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

$("btn-back").addEventListener("click", () => go("scan"));
$("btn-scan-again").addEventListener("click", () => go("scan"));
$("btn-watch").addEventListener("click", () => {
  if (!S.last) return;
  const p = S.last.product || {};
  const v = S.last.verdict || {};
  const item = {
    id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
    title: p.title || p.label || "Produit",
    query: p.query || [p.brand, p.model].filter(Boolean).join(" ") || p.title,
    model: p.model || "",
    paid: p.store_price || null,
    best: v.ghost_price || null,
    bestUrl: (S.last.proofs[0] && S.last.proofs[0].url) || "",
    img: p.image || "",
    verdict: v.decision || "",
    created: Date.now(),
    hist: v.ghost_price ? [{ d: today(), p: v.ghost_price }] : []
  };
  const dup = S.coffre.find(x => x.query && item.query && x.query.toLowerCase() === item.query.toLowerCase());
  if (dup) { toast("Déjà dans le Coffre — il sera revérifié"); go("coffre"); return; }
  S.coffre.unshift(item);
  saveCoffre();
  toast("Ajouté au Coffre · alerte de baisse active");
  go("coffre");
});

/* ---------- coffre ---------- */
function deviceId() {
  let d = store.get("device", "");
  if (!d) { d = "d_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36); store.set("device", d); }
  return d;
}
function saveCoffre() {
  store.set("coffre", S.coffre);
  renderCoffre();
  if (!apiUrl()) return;
  fetch(apiUrl() + "/api/coffre", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device: deviceId(), items: S.coffre.slice(0, 80) })
  }).catch(() => {});
}
async function checkAlerts() {
  if (!apiUrl()) return;
  try {
    const r = await fetch(apiUrl() + "/api/alerts?device=" + encodeURIComponent(deviceId()), { cache: "no-store" });
    const d = await r.json();
    const a = (d && d.alerts) || [];
    if (!a.length) return;
    const first = a[0];
    toast(first.title.slice(0, 40) + " : " + eur(first.price) + " (avant " + eur(first.prev) + ")");
    a.forEach(x => {
      const it = S.coffre.find(y => y.id === x.item_id);
      if (it) { it.prevBest = x.prev; it.best = x.price; }
    });
    store.set("coffre", S.coffre); renderCoffre();
  } catch {}
}

function monthSaved() {
  const now = new Date(); const m = now.getMonth(), y = now.getFullYear();
  return S.coffre.reduce((acc, it) => {
    const d = new Date(it.created);
    if (d.getMonth() !== m || d.getFullYear() !== y) return acc;
    if (it.paid && it.best && it.paid > it.best) return acc + (it.paid - it.best);
    return acc;
  }, 0);
}

function renderCoffre() {
  const list = $("c-list");
  $("c-sum").textContent = eur(monthSaved());
  const n = S.coffre.length;
  $("c-cap").textContent = n ? n + " produit" + (n > 1 ? "s" : "") + " suivi" + (n > 1 ? "s" : "") + " · " + (monthSaved() > 0 ? "économie réelle" : "pas encore d'écart") : "Aucun scan pour l'instant";
  $("st-coffre").textContent = n;

  const bars = $("c-bars");
  const hist = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(); d.setMonth(d.getMonth() - i);
    const total = S.coffre.reduce((acc, it) => {
      const dd = new Date(it.created);
      if (dd.getMonth() !== d.getMonth() || dd.getFullYear() !== d.getFullYear()) return acc;
      return acc + (it.paid && it.best && it.paid > it.best ? it.paid - it.best : 0);
    }, 0);
    hist.push(total);
  }
  const max = Math.max(1, ...hist);
  bars.innerHTML = hist.map(v => '<i class="' + (v > 0 ? "on" : "") + '" style="height:' + Math.max(6, Math.round((v / max) * 100)) + '%"></i>').join("");

  list.innerHTML = "";
  if (!n) {
    list.innerHTML = '<div class="empty">Le Coffre est vide.<br>Scanne un produit : même si tu repars sans acheter, il reste ici et le fantôme surveille son prix.</div>';
    return;
  }
  S.coffre.forEach(it => {
    const el = document.createElement("div"); el.className = "c-item";
    const diff = it.paid && it.best ? it.paid - it.best : 0;
    el.innerHTML =
      '<div class="thumb" style="' + (it.img ? "background-image:url(" + it.img + ")" : "") + '">' + (it.img ? "" : "🛍️") + '</div>' +
      '<div class="cm"><div class="cn"></div><div class="cd"></div><div class="badge ' + (diff > 0 ? "" : "up") + '"></div></div>' +
      '<div class="cp">' + (it.best ? eur(it.best) : "—") + '<small>payé ' + (it.paid ? eur(it.paid) : "?") + '</small></div>';
    el.querySelector(".cn").textContent = it.title;
    el.querySelector(".cd").textContent = "Ajouté le " + new Date(it.created).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
    const b = el.querySelector(".badge");
    if (diff > 0) b.textContent = "−" + eur(diff) + " vs magasin";
    else if (it.best) b.textContent = "au prix du marché";
    else b.textContent = "prix à vérifier";
    if (it.bestUrl) { el.style.cursor = "pointer"; el.onclick = () => window.open(it.bestUrl, "_blank", "noopener"); }
    list.appendChild(el);
  });
}

$("btn-watch-all").addEventListener("click", async () => {
  if (!S.coffre.length) { toast("Le Coffre est vide"); return; }
  if (!(await ensureServer())) return;
  const btn = $("btn-watch-all");
  btn.disabled = true; btn.textContent = "Vérification…";
  try {
    const data = await api("/api/watch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: S.coffre.map(i => ({ id: i.id, query: i.query, model: i.model, paid: i.paid })) })
    });
    let drops = 0;
    (data.results || []).forEach(r => {
      const it = S.coffre.find(x => x.id === r.id);
      if (!it) return;
      if (r.price) {
        if (it.best && r.price < it.best - 0.01) drops++;
        it.prevBest = it.best; it.best = r.price;
        it.hist = (it.hist || []).concat([{ d: today(), p: r.price }]).slice(-120);
        if (r.url) it.bestUrl = r.url;
      }
    });
    saveCoffre();
    $("c-note").textContent = "Vérifié à " + new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    toast(drops ? drops + " baisse" + (drops > 1 ? "s" : "") + " de prix détectée" + (drops > 1 ? "s" : "") : "Aucune baisse aujourd'hui");
  } catch (e) {
    toast(e.code === "keys_missing" ? "Clés serveur manquantes" : "Revérification impossible");
  } finally { btn.disabled = false; btn.textContent = "Revérifier les prix"; }
});

/* ---------- réglages ---------- */
function openSettings() {
  $("in-api").value = S.api || "";
  $("st-scans").textContent = S.count + " / " + FREE_LIMIT;
  $("st-coffre").textContent = S.coffre.length;
  checkHealth($("health-line"));
  openSheet("settings");
}
["btn-settings", "btn-settings-2", "btn-settings-3"].forEach(id => $(id).addEventListener("click", openSettings));
$("btn-close-sheet").addEventListener("click", () => closeSheet("settings"));
$("btn-close-setup").addEventListener("click", () => closeSheet("setup"));
$("btn-open-settings").addEventListener("click", () => { closeSheet("setup"); openSettings(); });

async function checkHealth(lineEl) {
  const el = lineEl || $("health-line");
  if (!S.api) { el.className = "hint"; el.textContent = "Aucune adresse enregistrée."; return false; }
  el.className = "hint"; el.textContent = "Connexion…";
  try {
    const r = await fetch(S.api.replace(/\/+$/, "") + "/api/health", { cache: "no-store" });
    const d = await r.json();
    S.health = d;
    if (d.ok && d.groq && d.serpapi) { el.className = "hint ok"; el.textContent = "Serveur prêt · Groq ✓ SerpApi ✓"; return true; }
    if (d.ok) { el.className = "hint ko"; el.textContent = "Serveur joignable, mais clés manquantes" + (!d.groq ? " (Groq)" : "") + (!d.serpapi ? " (SerpApi)" : ""); return false; }
    el.className = "hint ko"; el.textContent = "Réponse inattendue du serveur"; return false;
  } catch { el.className = "hint ko"; el.textContent = "Serveur injoignable à cette adresse."; return false; }
}

$("btn-test").addEventListener("click", async () => {
  const v = $("in-api").value.trim().replace(/\/+$/, "");
  S.api = v; store.set("api", v);
  const ok = await checkHealth($("health-line"));
  if (ok) { toast("Serveur connecté"); setTimeout(() => closeSheet("settings"), 700); }
});

/* ---------- démarrage ---------- */
function boot() {
  S.api = store.get("api", "") || "";
  S.coffre = store.get("coffre", []) || [];
  loadQuota();
  renderCoffre();
  deviceId();
  go("scan");
  checkAlerts();
  if (!S.api) {
    // même origine ? (si l'app est servie par le serveur)
    if (location.protocol.startsWith("http")) {
      fetch("/api/health", { cache: "no-store" }).then(r => r.json()).then(d => {
        if (d && d.ok) { S.api = ""; store.set("api", ""); }
        else setTimeout(() => openSheet("setup"), 600);
      }).catch(() => setTimeout(() => openSheet("setup"), 600));
    }
  } else checkHealth(null);
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") loadQuota();
  });
}
document.querySelectorAll(".tab").forEach(t => t.addEventListener("click", () => go(t.dataset.go)));
boot();
})();
