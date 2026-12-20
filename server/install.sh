#!/usr/bin/env bash
# Installation Prix fantôme sur un VPS Debian/Ubuntu (Hostinger).
# Usage : sudo bash install.sh
set -euo pipefail

SRV="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$SRV/.." && pwd)"
PORT="${PORT:-8080}"
SERVICE="prix-fantome"

echo "→ Dépendances système"
if ! command -v python3 >/dev/null; then
  apt-get update -qq && apt-get install -y python3 python3-venv python3-pip
fi
apt-get install -y python3-venv >/dev/null 2>&1 || true

echo "→ Environnement Python"
python3 -m venv "$SRV/venv"
"$SRV/venv/bin/pip" install -q --upgrade pip
"$SRV/venv/bin/pip" install -q -r "$SRV/requirements.txt"

if [ ! -f "$SRV/.env" ]; then
  cp "$SRV/.env.example" "$SRV/.env"
  echo "!! Renseigne $SRV/.env (GROQ_API_KEY, SERPAPI_KEY) puis relance ce script."
fi

echo "→ Copie de l'application statique"
mkdir -p "$SRV/web"
for f in index.html style.css app.js sw.js manifest.webmanifest icon-192.png icon-512.png; do
  [ -f "$APP/$f" ] && cp "$APP/$f" "$SRV/web/"
done

echo "→ Service systemd"
cat > /etc/systemd/system/$SERVICE.service <<UNIT
[Unit]
Description=Prix fantome
After=network.target

[Service]
WorkingDirectory=$SRV
EnvironmentFile=$SRV/.env
ExecStart=$SRV/venv/bin/uvicorn main:app --host 0.0.0.0 --port $PORT --proxy-headers
Restart=always
RestartSec=3
User=root

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now $SERVICE >/dev/null
systemctl restart $SERVICE

echo "→ Revérification quotidienne des prix (06:10)"
CRON="10 6 * * * cd $SRV && $SRV/venv/bin/python recheck.py >> $SRV/recheck.log 2>&1"
( crontab -l 2>/dev/null | grep -v "recheck.py" ; echo "$CRON" ) | crontab -

command -v ufw >/dev/null && ufw allow "$PORT"/tcp >/dev/null 2>&1 || true

IP="$(hostname -I | awk '{print $1}')"
echo
echo "✓ Prix fantôme est en ligne : http://$IP:$PORT"
echo "  Colle cette adresse dans l'app (Réglages → Adresse du serveur)."
echo "  Journaux : journalctl -u $SERVICE -f"
