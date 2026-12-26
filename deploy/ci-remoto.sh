#!/usr/bin/env bash
# Único programa que a chave do GitHub Actions pode rodar no servidor (comando
# forçado no authorized_keys). Instalado por ativar-deploy.sh em
# /usr/local/sbin/octus-deploy. Aceita só "ping" e "deploy <commit>".
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/tenant-erp}"
PEDIDO="${SSH_ORIGINAL_COMMAND:-}"

if [ "$PEDIDO" = "ping" ]; then echo ok; exit 0; fi
if [[ ! "$PEDIDO" =~ ^deploy\ ([0-9a-f]{40})$ ]]; then
  echo "Pedido recusado: esta chave só atualiza o sistema." >&2
  exit 126
fi
SHA="${BASH_REMATCH[1]}"

# O update.sh confere se o commit pertence à main antes de trocar qualquer coisa.
DEPLOY_SHA="$SHA" bash "$APP_DIR/deploy/update.sh"
REF="$SHA" bash "$APP_DIR/deploy/publicar-agro.sh"
