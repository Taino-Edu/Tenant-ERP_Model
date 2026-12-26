#!/bin/bash
# =============================================================================
# setup.sh — Instalação automática Tenant-ERP no VPS
# Ubuntu 24.04 LTS
#
# USO (como root no VPS):
#   curl -fsSL https://raw.githubusercontent.com/Taino-Edu/Tenant-ERP_Model/main/deploy/setup.sh | bash
# =============================================================================

set -e

CYAN='\033[0;36m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m'

APP_DIR="/opt/tenant-erp"
REPO_URL="https://github.com/Taino-Edu/Tenant-ERP_Model.git"

banner() {
    echo -e "${CYAN}${BOLD}"
    echo "  ╔═══════════════════════════════════════════════╗"
    echo "  ║          TENANT-ERP  —  Setup VPS             ║"
    echo "  ╚═══════════════════════════════════════════════╝"
    echo -e "${NC}"
}

step() { echo -e "\n${YELLOW}${BOLD}[$1/$TOTAL] $2${NC}"; }
ok()   { echo -e "  ${GREEN}✅ $1${NC}"; }
warn() { echo -e "  ${RED}⚠️  $1${NC}"; }

TOTAL=8
banner

# =============================================================================
# Servidor dividido: outro programa já atende na porta 80 (Caddy, nginx...).
# Nesse caso não mexe em firewall, pacotes nem no proxy existente, e o Octus
# escuta só em 127.0.0.1. Force com SETUP_SHARED=1 ou SETUP_SHARED=0.
# =============================================================================
SHARED="${SETUP_SHARED:-auto}"
LOCAL_BIND="${NGINX_BIND:-127.0.0.1:8100}"
if [ "$SHARED" = auto ]; then
    SHARED=0
    if grep -q '^NGINX_BIND=127\.0\.0\.1:' "$APP_DIR/.env" 2>/dev/null; then
        SHARED=1
    elif [ -n "$(ss -ltnH 'sport = :80')" ] \
        && ! docker ps --format '{{.Names}}' 2>/dev/null | grep -qx cardgamestore_nginx; then
        SHARED=1
    fi
fi
if [ "$SHARED" = 1 ]; then
    if [ -f "$APP_DIR/.env" ]; then
        LOCAL_BIND=$(grep '^NGINX_BIND=' "$APP_DIR/.env" | tail -1 | cut -d= -f2-)
        if [ -z "$LOCAL_BIND" ]; then
            warn "A porta 80 está ocupada e o .env existente não tem NGINX_BIND."
            warn "Acrescente NGINX_BIND=127.0.0.1:8100 em $APP_DIR/.env e rode de novo."
            exit 1
        fi
    fi
    if [[ ! "$LOCAL_BIND" =~ ^127\.0\.0\.1:[0-9]+$ ]]; then
        warn "NGINX_BIND precisa ser 127.0.0.1:PORTA (recebido: $LOCAL_BIND)."
        exit 1
    fi
    if [ -n "$(ss -ltnH "sport = :${LOCAL_BIND##*:}")" ] \
        && ! docker ps --format '{{.Names}}' 2>/dev/null | grep -qx cardgamestore_nginx; then
        warn "A porta ${LOCAL_BIND##*:} já está em uso. Escolha outra: export NGINX_BIND=127.0.0.1:PORTA"
        exit 1
    fi
    ok "Porta 80 já ocupada: instalando ao lado do que existe, em $LOCAL_BIND"
fi

# =============================================================================
# 1. Atualizar sistema
# =============================================================================
step 1 "Atualizando sistema Ubuntu..."
if [ "$SHARED" = 1 ]; then
    # Atualizar pacotes aqui poderia reiniciar o Docker e os outros sistemas.
    for cmd in curl git openssl flock; do
        command -v "$cmd" >/dev/null || { warn "Falta o programa '$cmd'. Instale e rode de novo."; exit 1; }
    done
    ok "Servidor dividido: pacotes do sistema não foram alterados"
else
    apt-get update -y -qq
    apt-get upgrade -y -qq
    apt-get install -y -qq curl git openssl ufw
    ok "Sistema atualizado"
fi

# =============================================================================
# 2. Instalar Docker + Docker Compose
# =============================================================================
step 2 "Instalando Docker..."
if command -v docker &>/dev/null; then
    ok "Docker já instalado ($(docker --version))"
else
    curl -fsSL https://get.docker.com | sh
    systemctl enable docker
    systemctl start docker
    ok "Docker instalado"
fi

if ! docker compose version &>/dev/null; then
    apt-get install -y -qq docker-compose-plugin
fi
ok "Docker Compose: $(docker compose version --short)"

# VPS pequena: um pico de memória sem swap faz o kernel matar o Postgres ou a API.
RAM_MB=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
if [ "$RAM_MB" -lt 8192 ] && [ -z "$(swapon --show --noheadings)" ] && [ ! -e /swapfile ]; then
    if fallocate -l 2G /swapfile && chmod 600 /swapfile \
        && mkswap /swapfile >/dev/null && swapon /swapfile; then
        echo '/swapfile none swap sw 0 0' >> /etc/fstab
        ok "Swap de 2 GB criado (máquina com ${RAM_MB} MB de RAM)"
    else
        rm -f /swapfile
        warn "Não consegui criar o swap — a instalação segue sem ele"
    fi
fi

# =============================================================================
# 3. Configurar firewall
# =============================================================================
step 3 "Configurando firewall UFW..."
if [ "$SHARED" = 1 ]; then
    ok "Servidor dividido: firewall mantido como está"
else
    # As portas reais do SSH: liberar só a 22 trancaria para fora quem usa outra.
    SSH_PORTS=$({ sshd -T 2>/dev/null | awk '$1 == "port" {print $2}'
                  ss -ltnpH 2>/dev/null | awk '/"sshd"/ {sub(/.*:/, "", $4); print $4}'
                } | sort -un)
    ufw default deny incoming
    ufw default allow outgoing
    for porta in ${SSH_PORTS:-22}; do
        ufw allow "$porta/tcp" comment 'SSH'
    done
    ufw allow 80/tcp comment 'HTTP - Cloudflare'
    ufw --force enable
    ok "Firewall: SSH(${SSH_PORTS:-22}) e HTTP(80) liberados; regras existentes mantidas"
fi

# =============================================================================
# 4. Clonar repositório
# =============================================================================
step 4 "Clonando repositório..."
if [ -d "$APP_DIR/.git" ]; then
    cd "$APP_DIR"
    git pull origin main
    ok "Repositório atualizado (git pull)"
else
    git clone --depth=1 "$REPO_URL" "$APP_DIR"
    ok "Repositório clonado em $APP_DIR"
fi
cd "$APP_DIR"

# =============================================================================
# 5. Configurar variáveis de ambiente
# =============================================================================
step 5 "Configurando .env de produção..."
if [ ! -f "$APP_DIR/.env" ]; then
    # Gera segredos automaticamente
    POSTGRES_PASS=$(openssl rand -base64 24 | tr -dc 'a-zA-Z0-9' | head -c 24)
    POSTGRES_APP_PASS=$(openssl rand -base64 24 | tr -dc 'a-zA-Z0-9' | head -c 24)
    TENANT_DB_KEY=$(openssl rand -hex 32)
    JWT_SECRET=$(openssl rand -base64 64 | tr -d '\n')
    IP_SALT=$(openssl rand -hex 32)
    ENCRYPTION_KEY=$(openssl rand -base64 32)
    # M26: API agora falha o boot em Production se ADMIN_SEED_PASSWORD/
    # PLATFORM_OWNER_SEED_PASSWORD não estiverem definidas (em vez de criar as contas
    # com a senha padrão "SenhaForte@123" conhecida no código-fonte) — gera senhas
    # fortes aqui, igual aos outros segredos.
    ADMIN_SEED_PASS=$(openssl rand -base64 18 | tr -dc 'a-zA-Z0-9' | head -c 18)
    PLATFORM_OWNER_SEED_PASS=$(openssl rand -base64 18 | tr -dc 'a-zA-Z0-9' | head -c 18)
    # -4 força IPv4 — em VPS com IPv6 configurado, ifconfig.me sem essa flag pode
    # devolver o endereço IPv6, que fica inacessível pro navegador (bug real já visto
    # em produção: NEXT_PUBLIC_API_URL/JwtSettings:Issuer gravados com IPv6 e o login
    # falhava silenciosamente, sem nenhuma requisição de rede sequer aparecer).
    # Sem este e-mail não existe conta para abrir o painel /plataforma.
    OWNER_EMAIL="${PLATFORM_OWNER_EMAIL:-}"
    while [[ ! "$OWNER_EMAIL" =~ ^[^[:space:]@\"\'\$]+@[^[:space:]@\"\'\$]+\.[^[:space:]@\"\'\$]+$ ]]; do
        read -r -p "  E-mail do dono da plataforma (login do painel /plataforma): " OWNER_EMAIL < /dev/tty
    done
    PUBLIC_IP=$(curl -4 -fsSL ifconfig.me || hostname -I | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | head -1)

    cat > "$APP_DIR/.env" <<EOF
# Gerado por setup.sh em $(date)
# Edite este arquivo e preencha GEMINI_API_KEY e SMTP_PASSWORD

# --- Acesso oficial em produção ---
# O acesso por IP é rejeitado para impedir fallback de Host para tenant-zero.
APP_URL=https://3esysten.com.br
COOKIE_SECURE=true
# Obrigatório em Production. Mantém a resolução de subdomínios isolada e
# impede fallback silencioso para tenant-zero.
MULTITENANCY_ROOT_DOMAIN=3esysten.com.br

# --- PostgreSQL ---
POSTGRES_DB=cardgamestore
POSTGRES_USER=cardgame_owner
POSTGRES_PASSWORD=${POSTGRES_PASS}
POSTGRES_APP_USER=cardgame_catalog
POSTGRES_APP_PASSWORD=${POSTGRES_APP_PASS}
TENANT_DB_CREDENTIAL_KEY=${TENANT_DB_KEY}

# --- JWT (não altere após primeiro deploy) ---
JWT_SECRET=${JWT_SECRET}

# --- Senha inicial das contas seed (gerada automaticamente) ---
# admin@tenant-erp.local usa ADMIN_SEED_PASSWORD; troque a senha pelo painel depois
# do primeiro login. PLATFORM_OWNER_SEED_PASSWORD só é usada se você configurar
# PLATFORM_OWNER_EMAIL abaixo (dono da plataforma, acesso a todos os tenants).
ADMIN_SEED_PASSWORD=${ADMIN_SEED_PASS}
PLATFORM_OWNER_SEED_PASSWORD=${PLATFORM_OWNER_SEED_PASS}
PLATFORM_OWNER_EMAIL=${OWNER_EMAIL}

# Documentação da API: ligue só quando precisar.
SWAGGER_ENABLED=false

# --- E-mail via Resend (resend.com — plano gratuito) ---
SMTP_HOST=smtp.resend.com
SMTP_PORT=587
SMTP_USERNAME=resend
SMTP_PASSWORD=PREENCHA_COM_API_KEY_DO_RESEND
SMTP_FROM_EMAIL=noreply@tenant-erp.local
SMTP_FROM_NAME="Tenant ERP"

# --- Google Gemini IA ---
GEMINI_API_KEY=PREENCHA_COM_SUA_CHAVE_GEMINI

# --- Prospecção de leads: chave opcional, só pro botão "Enriquecer com IA" ---
# Pode deixar em branco ou repetir a GEMINI_API_KEY acima.
PROSPECTING_GEMINI_API_KEY=

# --- Segurança ---
IP_HASH_SALT=${IP_SALT}

# --- Criptografia (senha de certificado, client secrets, tokens OAuth) ---
# NUNCA troque depois do primeiro deploy — dados já criptografados com a chave
# antiga viram ilegíveis pra sempre. Faça backup deste valor.
ENCRYPTION_KEY=${ENCRYPTION_KEY}
EOF
    chmod 600 "$APP_DIR/.env"

    if [ "$SHARED" = 1 ]; then
        cat >> "$APP_DIR/.env" <<EOF

# --- Servidor dividido com outros sistemas: só atende localmente ---
NGINX_BIND=${LOCAL_BIND}
NGINX_CPUS=0.5
NGINX_MEMORY=128M
FRONTEND_CPUS=1.0
FRONTEND_MEMORY=512M
API_CPUS=1.5
API_MEMORY=1G
POSTGRES_CPUS=1.0
POSTGRES_MEMORY=1G
EOF
        ok "Limites de servidor dividido gravados no .env (~2,6 GB no máximo)"
    elif [ "$RAM_MB" -lt 8192 ]; then
        cat >> "$APP_DIR/.env" <<EOF

# --- Limites para VPS pequena (2 vCPU / 6 GB) — ver .env.example ---
NGINX_CPUS=0.5
NGINX_MEMORY=128M
FRONTEND_CPUS=1.0
FRONTEND_MEMORY=768M
API_CPUS=1.5
API_MEMORY=1536M
POSTGRES_CPUS=1.5
POSTGRES_MEMORY=2G
EOF
        ok "Limites de VPS pequena gravados no .env"
    fi
    ok ".env criado com senhas geradas automaticamente (APP_URL=http://${PUBLIC_IP})"
    warn "Edite o .env antes de continuar:"
    warn "  nano $APP_DIR/.env"
    warn "Preencha: SMTP_PASSWORD e GEMINI_API_KEY"
    echo ""
    # Senha não vai para a tela: a saída do instalador costuma ser copiada e colada.
    echo -e "${BOLD}  Senhas iniciais (não compartilhe): grep SEED_PASSWORD $APP_DIR/.env${NC}"
    echo ""
    echo -e "${BOLD}  Pressione ENTER após editar o .env para continuar...${NC}"
    # Com "curl | bash" o stdin é o próprio script: ler dele engoliria a próxima
    # linha em vez de esperar o ENTER.
    read -r < /dev/tty
else
    ok ".env já existe, mantendo"
fi

# =============================================================================
# 6. Imagens Docker (prontas do GHCR; SETUP_BUILD_LOCAL=1 compila aqui)
# =============================================================================
step 6 "Preparando imagens Docker..."
# Copia env para a pasta deploy ANTES de usar o compose
cp "$APP_DIR/.env" "$APP_DIR/deploy/.env"

# O proxy da máquina chega ao nginx pelo gateway do Docker. Só é seguro confiar
# nele porque, neste modo, a porta não é acessível de fora do servidor.
if [ "$SHARED" = 1 ]; then
    printf '%s\n' '# Gerado por setup.sh (servidor dividido)' \
        'set_real_ip_from 172.16.0.0/12;' 'set_real_ip_from 192.168.0.0/16;' \
        > "$APP_DIR/deploy/nginx/proxy-local.conf"
else
    rm -f "$APP_DIR/deploy/nginx/proxy-local.conf"
fi

cd "$APP_DIR/deploy"
if [ "${SETUP_BUILD_LOCAL:-0}" = "1" ]; then
    docker compose -f docker-compose.prod.yml build --no-cache
    ok "Imagens compiladas nesta máquina"
else
    # Mesma origem do update.sh. O frontend do GHCR já vem com o domínio oficial
    # embutido no build: para outro domínio, use SETUP_BUILD_LOCAL=1.
    SETUP_SHA=$(git -C "$APP_DIR" rev-parse HEAD)
    for par in "cardgamestore_api:tenant-erp-api" "cardgamestore_frontend:tenant-erp-frontend"; do
        remoto="ghcr.io/taino-edu/${par##*:}:${SETUP_SHA}"
        if ! docker pull --quiet "$remoto" >/dev/null; then
            warn "Não foi possível baixar $remoto."
            warn "Confira se a CI da main terminou, ou rode com SETUP_BUILD_LOCAL=1."
            exit 1
        fi
        docker tag "$remoto" "${par%%:*}:latest"
    done
    ok "Imagens do commit ${SETUP_SHA:0:7} baixadas do GHCR"
fi

# =============================================================================
# 6b. Chaves VAPID (push do navegador)
# =============================================================================
# Precisa rodar DEPOIS do passo 6: quem gera o par é a própria API
# (WebPush.VapidHelper, via `gen-vapid`), então a imagem tem que existir.
# Sem estas chaves o push do navegador é um no-op silencioso — a feature
# inteira já esteve implementada ponta a ponta e nunca funcionou em produção
# exatamente porque ninguém gravava as chaves em lugar nenhum.
ensure_vapid_keys() {
    local env_file="$1"

    if grep -q '^VAPID_PRIVATE_KEY=.\+' "$env_file" 2>/dev/null; then
        ok "Chaves VAPID já configuradas"
        return 0
    fi

    local generated
    if ! generated=$(docker run --rm cardgamestore_api:latest gen-vapid 2>/dev/null | grep -E '^VAPID_[A-Z_]+='); then
        warn "Não consegui gerar as chaves VAPID — push do navegador ficará desativado."
        warn "  Gere depois com: docker run --rm cardgamestore_api:latest gen-vapid"
        warn "  e cole a saída no fim de $env_file"
        return 0
    fi

    # Remove linhas VAPID_ vazias de uma instalação anterior antes de anexar,
    # senão o docker compose lê a PRIMEIRA ocorrência (vazia) e ignora a nova.
    if grep -q '^VAPID_' "$env_file" 2>/dev/null; then
        sed -i '/^VAPID_/d' "$env_file"
    fi

    {
        echo ""
        echo "# --- Push do navegador (VAPID) — gerado automaticamente em $(date) ---"
        echo "# Não regenere sem necessidade: trocar o par invalida todas as"
        echo "# subscrições já salvas e os clientes precisam reativar o push."
        echo "$generated"
    } >> "$env_file"

    ok "Chaves VAPID geradas e gravadas no .env"
}

step "6b" "Gerando chaves VAPID (push do navegador)..."
ensure_vapid_keys "$APP_DIR/.env"
cp "$APP_DIR/.env" "$APP_DIR/deploy/.env"

# =============================================================================
# 7. Subir os containers
# =============================================================================
step 7 "Iniciando containers..."
cd "$APP_DIR/deploy"
docker compose -f docker-compose.prod.yml up -d

# Aguarda a API ficar saudável
echo -n "  Aguardando API inicializar"
API_OK=false
for _ in {1..60}; do
    if docker compose -f docker-compose.prod.yml exec -T api curl -sf http://localhost:5000/health &>/dev/null 2>&1; then
        echo ""
        ok "API respondendo"
        API_OK=true
        break
    fi
    echo -n "."
    sleep 3
done
if [ "$API_OK" != true ]; then
    echo ""
    warn "A API não respondeu em 3 minutos. Veja a causa com:"
    warn "  cd $APP_DIR/deploy && docker compose -f docker-compose.prod.yml logs --tail=100 api"
    exit 1
fi

# =============================================================================
# 8. Agendar backup diário (cron) + backup inicial
# =============================================================================
step 8 "Agendando backup diário do banco..."
CRON_LINE="0 3 * * * cd $APP_DIR && bash deploy/backup.sh >> /var/log/tenant-erp-backup.log 2>&1"
if crontab -l 2>/dev/null | grep -Fq "deploy/backup.sh"; then
    ok "Cron de backup já estava configurado"
else
    # Preserva o crontab existente e adiciona a linha do backup
    (crontab -l 2>/dev/null; echo "$CRON_LINE") | crontab -
    ok "Backup diário agendado (03:00) → /var/log/tenant-erp-backup.log"
fi

# Backup inicial: garante que existe pelo menos um ponto de restauração já no
# fim da instalação, sem esperar o primeiro disparo do cron às 03:00.
if bash "$APP_DIR/deploy/backup.sh" >/dev/null 2>&1; then
    ok "Backup inicial criado em $APP_DIR/backups"
else
    warn "Backup inicial falhou — rode manualmente e verifique: bash $APP_DIR/deploy/backup.sh"
fi
warn "Backup fica na PRÓPRIA VPS. Para proteção real contra perda do disco,"
warn "configure a cópia off-site (BACKUP_REMOTE_CMD + BACKUP_ENCRYPT_PASSPHRASE no .env) — passo a passo em deploy/BACKUP.md."

APP_URL_LINE=$(grep '^APP_URL=' "$APP_DIR/.env" | cut -d= -f2-)
echo ""
echo -e "${GREEN}${BOLD}"
echo "  ╔══════════════════════════════════════════════════════╗"
echo "  ║      🎉  Tenant-ERP instalado com sucesso!            ║"
echo "  ╠══════════════════════════════════════════════════════╣"
echo "  ║  🌐 Site:     ${APP_URL_LINE}"
echo "  ║  📁 Arquivos: $APP_DIR/"
echo "  ╠══════════════════════════════════════════════════════╣"
echo "  ║  Comandos úteis:                                     ║"
echo "  ║  • Ver logs:    cd $APP_DIR/deploy                   ║"
echo "  ║                 docker compose logs -f               ║"
echo "  ║  • Atualizar:   bash $APP_DIR/deploy/update.sh        ║"
echo "  ║  • Reiniciar:   docker compose restart               ║"
echo "  ╚══════════════════════════════════════════════════════╝"
echo -e "${NC}"

if [ "$SHARED" = 1 ]; then
    DOMINIO=$(grep '^MULTITENANCY_ROOT_DOMAIN=' "$APP_DIR/.env" | cut -d= -f2-)
    warn "Falta o proxy deste servidor encaminhar $DOMINIO e *.$DOMINIO para $LOCAL_BIND."
fi
