# Prix fantôme

Tu scannes un produit en magasin. Le fantôme te rend **un seul verdict** : **ACHÈTE ICI**, **PARS** ou **ATTENDS** — jamais un catalogue.

Application réelle : caméra → lecture de l'étiquette → trois marchés interrogés en parallèle (neuf, occasion, magasin à côté) → tri des offres → verdict.

## Architecture

    index.html · style.css · app.js      application (PWA, statique, GitHub Pages)
    server/main.py                       API : Groq vision + 3 recherches SerpApi + GPT-OSS
    server/recheck.py                    revérification quotidienne des prix du Coffre
    server/install.sh                    installation sur VPS (systemd + cron)

Les clés **Groq** et **SerpApi** ne sont jamais dans le navigateur : elles vivent dans `server/.env`, côté serveur.

## Pipeline

1. **Vision** — `qwen/qwen3.8-27b` lit la photo : nom, marque, modèle, prix affiché, code-barres.
2. **Recherches parallèles** — SerpApi `google_shopping`, `ebay` (ebay.fr), `google_maps` si la position est partagée.
3. **Tri** — `openai/gpt-oss-20b` jette les accessoires, lots, contrefaçons, mauvais modèles et prix aberrants.
4. **Verdict** — `openai/gpt-oss-120b` tranche, une phrase, maximum trois preuves.

Barème : écart ≤ 3 % → ACHÈTE ICI · 3 à 10 % → ATTENDS · > 10 % → PARS.
ATTENDS reste derrière le chip « V2 » tant que l'historique de prix n'existe pas pour de vrai.
Les liens marchands sont affichés, jamais scrapés en direct.

## Installer le serveur (VPS Debian/Ubuntu)

    git clone https://github.com/leandrebasso/prix-fantome.git /opt/prix-fantome
    cd /opt/prix-fantome/server
    cp .env.example .env && nano .env      # GROQ_API_KEY, SERPAPI_KEY
    sudo bash install.sh

Le script installe l'environnement, copie l'app statique, crée le service systemd et le cron de revérification (06:10). Il affiche l'adresse à coller dans l'app (Réglages → Adresse du serveur).

## Gratuit / premium

Gratuit : 10 scans par jour, Coffre local, revérification quotidienne.
Premium prévu à 3,99 €/mois : scans illimités, alertes de baisse, historique complet du Coffre. Aucun paiement n'est branché à ce stade.

## État honnête

- Sans `GROQ_API_KEY` et `SERPAPI_KEY`, l'app affiche « Un serveur à brancher » : aucune donnée n'est inventée.
- La preuve « magasin à côté » donne le commerce et son adresse, pas un prix : les enseignes ne publient pas leurs prix rayon.
- ATTENDS n'est servi que lorsque l'écart est réellement compris entre 3 et 10 %.
