#!/usr/bin/env bash
# Publica sites/agro em https://agro.3esysten.com.br, pelo Caddy que já atende o domínio.
# Uso (root): curl -fsSL https://raw.githubusercontent.com/Taino-Edu/Tenant-ERP_Model/main/deploy/publicar-agro.sh | bash
# REF escolhe o commit, a tag ou o branch (padrão: main). Se algo falhar, volta ao que estava.
set -euo pipefail

REF="${REF:-main}"
DESTINO="${DESTINO:-/var/www/agro}"
CADDY_DIR="${CADDY_DIR:-/etc/caddy}"
BLOCO="$CADDY_DIR/sites/agro.caddy"
CERT="$CADDY_DIR/certs/octus"

[ -r "$CERT.pem" ] && [ -r "$CERT.key" ] || { echo "FALHOU: certificado $CERT.pem/.key não encontrado."; exit 1; }

mkdir -p "$(dirname "$DESTINO")"
NOVO="$(mktemp -d "$DESTINO.novo.XXXXXX")"
trap 'rm -rf "$NOVO"' EXIT
curl -fsSL "https://codeload.github.com/Taino-Edu/Tenant-ERP_Model/tar.gz/$REF" \
  | tar -xz -C "$NOVO" --strip-components=3 --wildcards '*/sites/agro/*'
[ -s "$NOVO/index.html" ] && [ -s "$NOVO/estilo.css" ] || { echo "FALHOU: arquivos do site incompletos."; exit 1; }
chmod -R u=rwX,go=rX "$NOVO"

rm -rf "$DESTINO.anterior"
if [ -d "$DESTINO" ]; then mv "$DESTINO" "$DESTINO.anterior"; fi
mv "$NOVO" "$DESTINO"
BLOCO_ANTIGO=""
if [ -f "$BLOCO" ]; then BLOCO_ANTIGO="$(cat "$BLOCO")"; fi

cat > "$BLOCO" <<FIM
agro.3esysten.com.br {
	tls $CERT.pem $CERT.key
	root * $DESTINO
	encode gzip
	header {
		Content-Security-Policy "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		Referrer-Policy strict-origin-when-cross-origin
		Permissions-Policy "camera=(), microphone=(), geolocation=()"
		Cache-Control "public, max-age=300"
	}
	file_server
	handle_errors {
		rewrite * /404.html
		file_server
	}
}
FIM
chmod 644 "$BLOCO"

if caddy validate --config "$CADDY_DIR/Caddyfile" --adapter caddyfile >/dev/null 2>&1 && systemctl reload caddy; then
  echo "AGRO OK: https://agro.3esysten.com.br"
else
  if [ -n "$BLOCO_ANTIGO" ]; then printf '%s\n' "$BLOCO_ANTIGO" > "$BLOCO"; else rm -f "$BLOCO"; fi
  rm -rf "$DESTINO"
  if [ -d "$DESTINO.anterior" ]; then mv "$DESTINO.anterior" "$DESTINO"; fi
  systemctl reload caddy || true
  echo "FALHOU: o Caddy recusou a configuração. Voltei ao que estava."
  exit 1
fi
