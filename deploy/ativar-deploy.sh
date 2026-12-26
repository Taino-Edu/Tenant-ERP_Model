#!/usr/bin/env bash
# Liga o deploy automático do GitHub Actions neste servidor. Rode uma vez, como root:
#   curl -fsSL https://raw.githubusercontent.com/Taino-Edu/Tenant-ERP_Model/main/deploy/ativar-deploy.sh | bash
# Cria uma chave nova que só consegue atualizar o sistema (ver ci-remoto.sh).
# Rodar de novo troca a chave e invalida a anterior.
set -euo pipefail
REF="${REF:-main}"
DESTINO="${DESTINO:-/usr/local/sbin/octus-deploy}"
SSH_DIR="${SSH_DIR:-/root/.ssh}"
CHAVE="$SSH_DIR/octus-ci"

[ "$(id -u)" = 0 ] || { echo "FALHOU: rode como root."; exit 1; }
CONFIG="$(sshd -T 2>/dev/null || true)"
PORTA="$(awk '$1=="port"{print $2; exit}' <<<"$CONFIG")"
if grep -qiE '^permitrootlogin no$|^pubkeyauthentication no$' <<<"$CONFIG"; then
  echo "FALHOU: o SSH deste servidor não aceita root com chave. Nada foi alterado."; exit 1
fi

TMP="$(mktemp)"; trap 'rm -f "$TMP"' EXIT
curl -fsSL "https://raw.githubusercontent.com/Taino-Edu/Tenant-ERP_Model/$REF/deploy/ci-remoto.sh" -o "$TMP"
bash -n "$TMP"
install -m 755 "$TMP" "$DESTINO"

mkdir -p "$SSH_DIR"; chmod 700 "$SSH_DIR"
touch "$SSH_DIR/authorized_keys"; chmod 600 "$SSH_DIR/authorized_keys"
rm -f "$CHAVE" "$CHAVE.pub"
ssh-keygen -q -t ed25519 -N '' -C octus-ci -f "$CHAVE"
# As outras chaves ficam como estão: só sai a linha antiga do próprio octus-ci.
sed -i '/ octus-ci$/d' "$SSH_DIR/authorized_keys"
if [ -s "$SSH_DIR/authorized_keys" ] && [ -n "$(tail -c1 "$SSH_DIR/authorized_keys")" ]; then echo >> "$SSH_DIR/authorized_keys"; fi
printf 'restrict,command="%s" %s\n' "$DESTINO" "$(cat "$CHAVE.pub")" >> "$SSH_DIR/authorized_keys"
rm -f "$CHAVE.pub"

echo "DEPLOY PRONTO (porta SSH: ${PORTA:-22})"
echo "Copie a chave para o secret DEPLOY_SSH_KEY do GitHub e depois apague: rm $CHAVE"
echo "Para ver a chave: cat $CHAVE"
echo "Não mande essa chave em conversa, foto ou grupo."
