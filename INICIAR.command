#!/bin/bash
if [ ! -x "$0" ]; then chmod +x "$0"; exec "$0" "$@"; fi
cd "$(dirname "$0")"
clear
echo "╔═══════════════════════════════════════╗"
echo "║       CRYPTOBOT v12 — INICIANDO       ║"
echo "╚═══════════════════════════════════════╝"
echo ""
if ! command -v node &> /dev/null; then
  echo "❌ Node.js no encontrado."
  echo "   Instálalo desde: https://nodejs.org"
  read -p "Pulsa Enter para abrir la web de Node.js..."
  open "https://nodejs.org"
  exit 1
fi
echo "✅ Node.js $(node -v) encontrado"

# Install dependencies if needed
if [ ! -d "node_modules" ]; then
  echo "📦 Instalando dependencias..."
  npm install
  echo ""
fi

echo "🚀 Arrancando servidor en http://localhost:3456"
echo ""
echo "   Modo: $(grep '^MODE=' .env 2>/dev/null | cut -d= -f2 || echo 'paper')"
echo "   Pulsa Ctrl+C para detener el bot"
echo ""
sleep 2 && open "http://localhost:3456" &
node --max-old-space-size=512 server.js
