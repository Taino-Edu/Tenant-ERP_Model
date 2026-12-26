// =============================================================================
// lib/api.ts — Cliente HTTP centralizado (axios + interceptors JWT)
//
// Segurança: os tokens JWT são armazenados como cookies HttpOnly pelo backend.
// O browser envia esses cookies automaticamente — não há manipulação manual
// de tokens no frontend, evitando exposição via JavaScript (proteção XSS).
// =============================================================================
import axios from 'axios'
import { clearAuth } from './auth'

// baseURL vazio: todas as chamadas abaixo já incluem o prefixo /api/... —
// o nginx (produção) e o rewrite do next.config.js (dev sem nginx) roteiam
// esse prefixo pro backend no mesmo host que serviu o frontend, não importa
// se o acesso é por IP, domínio ou subdomínio de tenant.
export const api = axios.create({
  baseURL: '',
  timeout: 30_000,
  headers: { 'Content-Type': 'application/json' },
  // withCredentials garante que o browser envie os cookies HttpOnly
  // (accessToken, refreshToken) em todas as requisições cross-origin.
  withCredentials: true,
})

/**
 * Extrai a mensagem de erro real de uma falha de requisição — o backend sempre
 * devolve `{ message }` (erro de negócio tratado pelo controller, ou o
 * middleware global de exceção não tratada, que também inclui `traceId`).
 * Também entende o ValidationProblemDetails que o ASP.NET gera sozinho quando o
 * body viola um DataAnnotation (`{ errors: { Campo: ["msg"] } }`) — sem isso o
 * usuário via só o fallback genérico e não sabia qual campo estava errado.
 * Cai no `fallback` só quando não tem body nenhum pra ler (rede caiu, CORS,
 * timeout) — nesses casos não existe mensagem real pra mostrar de qualquer jeito.
 */
export function getErrorMessage(err: unknown, fallback: string): string {
  const data = (err as {
    response?: { data?: { message?: string; traceId?: string; errors?: Record<string, string[]> } }
  })?.response?.data

  if (!data?.message) {
    const validacao = Object.values(data?.errors ?? {}).flat().filter(Boolean)
    return validacao.length > 0 ? validacao.join(' ') : fallback
  }
  return data.traceId ? `${data.message} (ref: ${data.traceId})` : data.message
}

// Mutex de refresh: evita múltiplas requisições simultâneas disparando vários refreshes
// quando o token expira com várias chamadas em paralelo na mesma página.
let refreshPromise: Promise<void> | null = null

async function doRefresh(): Promise<void> {
  // O refreshToken é enviado automaticamente via cookie HttpOnly (withCredentials).
  // O backend lê o cookie e retorna novos cookies — sem manipulação manual de tokens.
  await axios.post('/api/auth/refresh', {}, { withCredentials: true, timeout: 15_000 })
}

/**
 * Renova a sessão sob demanda, reaproveitando o mesmo mutex do interceptor —
 * duas chamadas concorrentes viram um refresh só.
 *
 * Existe porque o interceptor abaixo só renova em cima de um 401, e nem toda
 * rota que precisa de identidade responde 401 quando ela falta: `quick-login`
 * é `AllowAnonymous` e responde 409 quando não consegue reconhecer o cliente
 * (ver app/mesa/[mesa]/page.tsx). Rejeita se não houver refresh token válido;
 * quem chama decide o que fazer com isso.
 */
export function refreshSession(): Promise<void> {
  if (!refreshPromise) {
    refreshPromise = doRefresh().finally(() => { refreshPromise = null })
  }
  return refreshPromise
}

// Tenta renovar o token se receber 401
api.interceptors.response.use(
  (res) => res,
  async (error) => {
    const original = error.config

    // Loja suspensa: no painel só a Assinatura responde. Qualquer outra tela
    // (link salvo, favorito, a própria dashboard depois do login) leva o dono
    // para lá, em vez de encher a tela de erros sem dizer o motivo.
    if (error.response?.status === 403
        && error.response?.data?.errorCode === 'tenant_suspended'
        && typeof window !== 'undefined'
        && window.location.pathname.startsWith('/admin')
        && !window.location.pathname.startsWith('/admin/assinatura')) {
      window.location.href = '/admin/assinatura'
      return Promise.reject(error)
    }

    if (error.response?.status === 401 && !original._retry) {
      original._retry = true
      try {
        // Reutiliza o mesmo promise se já há um refresh em andamento
        await refreshSession()
        // Re-tenta a requisição original — o novo accessToken já está no cookie
        return api(original)
      } catch (refreshError) {
        // Queda de rede, timeout, rate limit e erro 5xx não provam que a sessão
        // expirou. Mantém a identidade local e deixa a tela exibir a falha para
        // que uma nova tentativa possa funcionar quando o serviço voltar.
        const refreshStatus = axios.isAxiosError(refreshError)
          ? refreshError.response?.status
          : undefined
        if (refreshStatus !== 401 && refreshStatus !== 403)
          return Promise.reject(refreshError)

        // Refresh falhou — redireciona de acordo com o tipo de página:
        //   /admin/*      → /login   (painel de gestão da loja)
        //   /plataforma/* → /login   (painel da plataforma; é pra lá que o
        //                   PlatformOwner é mandado depois do login)
        //   /cliente/*    → /entrar  (área do cliente)
        //   demais        → limpa cookies e fica na página (QR code, vitrine, etc.)
        //
        // /plataforma estava fora desta lista e caía no ramo das páginas
        // públicas: em vez de ir pro login, o dono da plataforma ficava numa
        // página que PARECIA logada — a tabela já renderizada, o menu no lugar —
        // e toda escrita falhava com um toast genérico. Um delete de tenant foi
        // clicado quatro vezes em sete minutos por causa disso, porque nada na
        // tela dizia que a sessão tinha morrido.
        if (typeof window !== 'undefined' && !window.location.pathname.includes('/login')) {
          const path = window.location.pathname
          clearAuth()
          if (path.startsWith('/admin') || path.startsWith('/plataforma')) {
            window.location.href = '/login'
          } else if (path.startsWith('/cliente')) {
            window.location.href = '/entrar'
          }
          // Páginas públicas (/mesa, /campeonato, /produtos…): só limpa os cookies,
          // o usuário continua na mesma página sem redirecionamento.
        }
      }
    }
    return Promise.reject(error)
  }
)

// ── Tipagens ──────────────────────────────────────────────────────────────────

export interface AuthResponse {
  accessToken?: string; refreshToken?: string; expiresAt: string
  role: string; userName: string; userId: string
  comandaId?: string
  permissions?: string[]
}

/// Um acerto de senha encontrado em outra loja/Contador/Dono da Plataforma —
/// ver POST /api/auth/locate-account. tenantSlug só vem quando targetKind é "Tenant".
export interface LocateAccountMatch {
  label: string; targetKind: 'Tenant' | 'PlatformOwner' | 'Contador'; tenantSlug: string | null; ticket: string
}

export interface ComandaDto {
  id: string; userName: string; userId: string
  tableIdentifier: string | null; status: string
  totalInReais: number; pointsApplied: number; discountInCents: number
  openedAt: string; closedAt?: string
  paymentMethod: string | null
  secondPaymentMethod: string | null
  secondPaymentAmountInCents: number
  cashReceivedInCents?: number
  changeInCents: number
  cashRoundingDiscountInCents: number
  items: ComandaItemDto[]
  notes: string | null
  /** Saldo de pontos do cliente (para exibir na modal de fechamento). */
  userPointsBalance: number
  /** Saldo de cashback/crédito do cliente em centavos. */
  userBalanceInCents: number
  profileImageUrl?: string | null
  /** Preenchidos só quando o fechamento pediu emissão de NFC-e (emitirNotaFiscal=true). */
  notaFiscalId?: string | null
  notaFiscalStatus?: string | null
  notaFiscalMotivoRejeicao?: string | null
}

export interface ComandaItemDto {
  id: string; productId?: string | null; itemNameSnapshot: string; quantity: number
  unitPriceInCents: number; unitPriceInReais: number; subtotalInReais: number; addedAt: string
  productionAreaId: string | null; productionAreaName: string | null
  productionStatus: RestaurantProductionStatus | null
  productionStartedAt: string | null; productionReadyAt: string | null; productionServedAt: string | null
}

export interface EditarItemRequest {
  comandaItemId?: string
  remover?: boolean
  productId?: string
  itemName: string
  unitPriceInCents: number
  quantity: number
}

export interface EditarComandaRequest {
  paymentMethod?: string
  secondPaymentMethod?: string
  secondPaymentAmountInCents?: number
  novoClienteId?: string
  descontoEmCentavos?: number
  cashReceivedInCents?: number
  cashRoundingDiscountInCents?: number
  notes?: string
  itens?: EditarItemRequest[]
}

export interface Product {
  id: string; name: string; description: string | null; category: string
  barcode: string | null
  priceInCents: number; costPriceInCents: number; stockQuantity: number; minimumStock: number
  discountPriceInCents: number | null; discountPriceInReais: number | null; isOnPromo: boolean
  isActive: boolean; isFeatured: boolean; showOnSite: boolean; showOnMarketplace: boolean; isPreVenda: boolean; imageUrl: string | null
  imageUrls: string[]; fullDescription: string | null
  isLowStock: boolean; priceInReais: number; costPriceInReais: number
  marginInReais: number; marginPercent: number
  hasVariants: boolean
  restaurantProductionAreaId: string | null
  /** NCM (Nomenclatura Comum do Mercosul) — obrigatório para emitir NFC-e deste produto. */
  ncm: string | null
  /** CEST com 7 digitos; obrigatorio quando a natureza usa ICMS-ST. */
  cest: string | null
  percentualTributosFederais: number | null
  percentualTributosEstaduais: number | null
  percentualTributosMunicipais: number | null
  /** Fonte/versao aprovada pelo contador, por exemplo IBPT 26.1.A. */
  fonteTributos: string | null
  tributosPreenchidosAutomaticamente: boolean
  tributosAtualizadosEm: string | null
  tributosVigenciaInicio: string | null
  tributosVigenciaFim: string | null
  ibptVersao: string | null
  ibptChave: string | null
  /** Natureza de operação (CFOP/CSOSN) usada na emissão fiscal. Null = usa a marcada como padrão. */
  naturezaOperacaoId: string | null
  updatedAt: string; createdAt: string
}

export interface ProductVariant {
  id: string; productId: string
  size: string | null; color: string | null
  stockQuantity: number; priceInCents: number | null
  sku: string | null; label: string; createdAt: string
}

export interface ProductCategory {
  id: string; name: string; emoji: string | null
  displayOrder: number; isActive: boolean; createdAt: string
}

export const categoryApi = {
  list:   ()                          => api.get<ProductCategory[]>('/api/category'),
  create: (c: Partial<ProductCategory>) => api.post<ProductCategory>('/api/category', c),
  update: (id: string, c: Partial<ProductCategory>) => api.put<ProductCategory>(`/api/category/${id}`, c),
  delete: (id: string)                => api.delete(`/api/category/${id}`),
}

export interface AnnouncementDto {
  id: string; title: string; body: string | null
  imageUrl: string | null; linkUrl: string | null
  type: string; isActive: boolean
  expiresAt: string | null; createdAt: string
}

export const ANNOUNCEMENT_TYPES = ['Banner', 'Aviso', 'Destaque'] as const

export interface TimerDto {
  id: string; name: string; durationSeconds: number; pausedRemaining: number | null
  state: 'stopped' | 'running' | 'paused' | 'finished'
  startedAt: string | null; soundPreset: string; warnAtSeconds: number
}

export interface UserSummary {
  id: string; name: string; email: string | null
  cpf: string | null; whatsApp: string | null; role: string; profileImageUrl: string | null
  perfilId: string | null; perfilNome: string | null
  pointsBalance: number; pointsExpiresAt: string | null
  pointsExpired: boolean; balanceInCents: number; isActive: boolean; createdAt: string
}

export interface UserProfile {
  id: string; name: string; email: string | null
  cpf: string | null; whatsApp: string | null; role: string; profileImageUrl: string | null
  pointsBalance: number; pointsExpiresAt: string | null
  pointsExpired: boolean; balanceInCents: number; createdAt: string
  /// Conta já tem senha própria. Falso = cliente que só existe pela sessão do
  /// navegador (entrou pelo QR Code da mesa e nunca criou senha).
  hasPassword: boolean
}

type PrefCorner = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left'

export type DashChartScheme = 'default' | 'blue' | 'neon'
export type DashRefreshInterval = 15 | 30 | 60 | 0

export interface DashboardPanels {
  finHoje:       boolean
  grafico:       boolean
  previsao:      boolean
  patrimonio:    boolean
  clientes:      boolean
  produtos:      boolean
  lgpd:          boolean
  preVenda:      boolean
  avisosContador: boolean
}

export interface UserPreferences {
  aiButton:      { mode: 'draggable' | 'fixed'; corner: PrefCorner; enabled: boolean }
  vlibras:       { enabled: boolean; corner: PrefCorner }
  notifications: { soundEnabled: boolean; browserEnabled: boolean }
  pdv:           { defaultDiscount: 0 | 5 | 10 | 15 | 20 }
  dashboard:     { refreshInterval: DashRefreshInterval; chartScheme: DashChartScheme; panels: DashboardPanels }
}

export const DEFAULT_DASHBOARD_PANELS: DashboardPanels = {
  finHoje: true, grafico: true, previsao: true, patrimonio: true,
  clientes: true, produtos: true, lgpd: true, preVenda: true, avisosContador: true,
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  aiButton:      { mode: 'draggable', corner: 'bottom-right', enabled: true },
  vlibras:       { enabled: true, corner: 'bottom-right' },
  notifications: { soundEnabled: true, browserEnabled: true },
  pdv:           { defaultDiscount: 0 },
  dashboard:     { refreshInterval: 30, chartScheme: 'default', panels: DEFAULT_DASHBOARD_PANELS },
}

// ── Funções de API ────────────────────────────────────────────────────────────

export const authApi = {
  login: (email: string, password: string) =>
    api.post<AuthResponse>('/api/auth/login', { email, password }),
  clientLogin: (email: string, password: string) =>
    api.post<AuthResponse>('/api/auth/client-login', { email, password }),
  register: (name: string, email: string, password: string, whatsApp?: string, cpf?: string) =>
    api.post<AuthResponse>('/api/auth/register', { name, email, password, whatsApp, cpf }),
  // cpfLookup removido em 2026-09-08 junto com o endpoint: devolvia o nome do
  // titular para qualquer CPF, sem autenticação. Ver /primeiro-acesso.
  setupAccount: (cpf: string, email: string, password: string) =>
    api.post<AuthResponse>('/api/auth/setup-account', { cpf, email, password }),
  // mesaToken vem do `?t=` da URL do QR Code impresso. Só faz diferença quando o
  // cliente não tem senha e precisa retomar a própria conta em outro celular —
  // criar conta e reusar a sessão atual não dependem dele.
  quickLogin: (name: string, cpf: string | null, whatsApp: string, tableIdentifier?: string, mesaToken?: string | null) =>
    api.post<AuthResponse>('/api/auth/quick-login', { name, cpf: cpf || null, whatsApp, tableIdentifier, mesaToken: mesaToken || null }),
  logout:         () => api.post('/api/auth/logout'),
  forgotPassword: (email: string) =>
    api.post('/api/auth/forgot-password', { email }),
  resetPassword:  (token: string, newPassword: string) =>
    api.post('/api/auth/reset-password', { token, newPassword }),
  registerContador: (name: string, email: string, password: string, tenantSlug: string) =>
    api.post<AuthResponse>('/api/auth/contador/register', { name, email, password, tenantSlug }),
  locateAccount: (email: string, password: string) =>
    api.post<LocateAccountMatch[]>('/api/auth/locate-account', { email, password }),
  uploadProfileImage: (file: File) => {
    const formData = new FormData()
    formData.append('file', file)
    return api.post<{ url: string }>('/api/upload/profile-image', formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    })
  }
}

export const announcementApi = {
  visible: () => api.get<AnnouncementDto[]>('/api/announcements'),
  all:     () => api.get<AnnouncementDto[]>('/api/announcements/all'),
  create:  (data: Omit<AnnouncementDto, 'id' | 'createdAt'>) =>
    api.post<AnnouncementDto>('/api/announcements', data),
  update:  (id: string, data: Partial<Omit<AnnouncementDto, 'id' | 'createdAt'>>) =>
    api.put<AnnouncementDto>(`/api/announcements/${id}`, data),
  delete:  (id: string) => api.delete(`/api/announcements/${id}`),
}

export interface VendaAvulsaDto {
  id: string
  clientName: string | null
  paymentMethod: string
  secondPaymentMethod: string | null
  secondPaymentAmountInCents: number
  cashReceivedInCents?: number
  changeInCents: number
  cashRoundingDiscountInCents: number
  totalInReais: number
  discountPercent: number
  discountInReais: number
  soldAt: string
  soldByAdminName: string
  items: {
    productName: string
    productCategory: string | null
    quantity: number
    unitPriceInReais: number
    subtotalInReais: number
  }[]
  /** Preenchidos só quando o registro pediu emissão de NFC-e (emitirNotaFiscal=true). */
  notaFiscalId?: string | null
  notaFiscalStatus?: string | null
  notaFiscalMotivoRejeicao?: string | null
}

export const PAYMENT_METHODS = [
  { value: 'Pix',           label: 'Pix' },
  { value: 'Dinheiro',      label: 'Dinheiro' },
  { value: 'CartaoCredito', label: 'Cartão de Crédito' },
  { value: 'CartaoDebito',  label: 'Cartão de Débito' },
  { value: 'Crediario',     label: 'Crediário' },
  { value: 'Pontos',        label: 'Pontos' },
  { value: 'Cashback',      label: 'Cashback' },
] as const

// Métodos que requerem cliente cadastrado selecionado
export const PAYMENT_NEEDS_USER = ['Crediario', 'Pontos', 'Cashback'] as const

// Métodos disponíveis como segundo pagamento (complemento via carteira do cliente)
export const SECOND_PAYMENT_METHODS = [
  { value: 'Cashback', label: 'Cashback (Saldo)' },
  { value: 'Pontos',   label: 'Pontos de Fidelidade' },
] as const

export const comandaApi = {
  dashboard:    () => api.get<ComandaDto[]>('/api/comanda/dashboard'),
  history:      (data?: string) => api.get<ComandaDto[]>('/api/comanda/history', { params: data ? { data } : undefined }),
  myComanda:    () => api.get<ComandaDto>('/api/comanda/my'),
  myHistory:    () => api.get<ComandaDto[]>('/api/comanda/my-history'),
  addItem:      (id: string, item: { productId?: string; cardCacheId?: string; variantId?: string; itemName: string; unitPriceInCents: number; quantity: number }) =>
    api.post<ComandaDto>(`/api/comanda/${id}/items`, item),
  removeItem:   (id: string, itemId: string) => api.delete<ComandaDto>(`/api/comanda/${id}/items/${itemId}`),
  updateNotes:  (id: string, notes: string | null) => api.put<ComandaDto>(`/api/comanda/${id}/notes`, { notes }),
  updateItem:   (id: string, itemId: string, quantity: number) =>
    api.patch<ComandaDto>(`/api/comanda/${id}/items/${itemId}`, { quantity }),
  close:        (id: string, paymentMethod = 'Dinheiro', observacao?: string, secondPaymentMethod?: string, secondPaymentAmountInCents = 0, crediarioExistenteId?: string, discountInCents = 0, emitirNotaFiscal = false, cashReceivedInCents?: number, cashRoundingDiscountInCents = 0) =>
    api.put<ComandaDto>(`/api/comanda/${id}/close`, { paymentMethod, observacao, secondPaymentMethod, secondPaymentAmountInCents, crediarioExistenteId, discountInCents, emitirNotaFiscal, cashReceivedInCents, cashRoundingDiscountInCents }),
  cancel:       (id: string) => api.put<ComandaDto>(`/api/comanda/${id}/cancel`),
  editar:       (id: string, request: EditarComandaRequest) => api.put<ComandaDto>(`/api/comanda/${id}/editar`, request),
  adminOpen:    (userId: string, tableIdentifier?: string) =>
    api.post<ComandaDto>('/api/comanda/admin-open', { userId, tableIdentifier }),
  applyPoints:  (id: string, points: number) =>
    api.post<ComandaDto>(`/api/comanda/${id}/apply-points`, { points }),
  removePoints: (id: string) =>
    api.delete<ComandaDto>(`/api/comanda/${id}/apply-points`),
  gerarPix: (id: string) =>
    api.post<PixCobrancaDto>(`/api/comanda/${id}/pix`),
  statusPix: (id: string, txid: string) =>
    api.get<{ txId: string; status: string; pagoEm: string | null; comanda: ComandaDto | null }>(`/api/comanda/${id}/pix/${txid}/status`),
  // Lado do cliente: cobrança ativa da própria comanda + verificação de pagamento
  meuPix: () =>
    api.get<PixCobrancaDto>('/api/comanda/my/pix'),
  verificarMeuPix: () =>
    api.post<{ txId: string; status: string; pagoEm: string | null; comanda: ComandaDto | null }>('/api/comanda/my/pix/verificar'),
}

// ── Crediário ─────────────────────────────────────────────────────────────────

export interface PagamentoCrediarioDto {
  id: string
  valorEmReais: number
  formaPagamento: string
  cashReceivedInCents?: number
  changeInCents: number
  cashRoundingDiscountInCents: number
  observacao: string | null
  createdAt: string
}

export interface ItemCrediarioDto {
  itemName: string
  quantity: number
  unitPriceInReais: number
  subtotalInReais: number
}

export interface CrediariosDto {
  id: string
  userId: string
  userName: string
  userEmail: string | null
  comandaId: string | null
  valorEmReais: number
  valorPagoEmReais: number
  saldoRestanteEmReais: number
  dataAbertura: string
  dataVencimento: string
  dataPagamento: string | null
  status: string        // 'Aberto' | 'Pago' | 'Vencido'
  observacao: string | null
  vencido: boolean
  diasRestantes: number
  pagamentos: PagamentoCrediarioDto[]
  itensComanda: ItemCrediarioDto[]
}

export const FORMAS_PAGAMENTO_CREDIARIO = [
  { value: 'Dinheiro',      label: 'Dinheiro' },
  { value: 'Pix',           label: 'Pix' },
  { value: 'CartaoCredito', label: 'Cartão de Crédito' },
  { value: 'CartaoDebito',  label: 'Cartão de Débito' },
] as const

export interface CriarCrediarioManualRequest {
  userId: string
  valorEmCentavos: number
  observacao?: string
  dataAbertura?: string   // ISO string, opcional — data real da dívida
  dataVencimento?: string // ISO string, opcional — se null usa dataAbertura + 30 dias
  itens?: ItemCrediarioDto[]
}

export interface CrediariosClienteDto {
  userId: string
  userName: string
  userEmail: string | null
  userWhatsApp: string | null
  saldoTotal: number
  totalDividas: number
  temVencido: boolean
  proximoVencimento: string
  dividas: CrediariosDto[]
}

export interface PixCobrancaDto {
  txId: string
  status: string // 'ATIVA' | 'CONCLUIDA' | 'REMOVIDA_PELO_USUARIO_RECEBEDOR' | 'REMOVIDA_PELO_PSP'
  pixCopiaCola: string | null
  imagemQrCode: string | null // data URI base64, pronta pra <img src=...>
  expiraEm: string | null
  valorEmReais: number
}

export const crediarioApi = {
  list:        (status?: string) =>
    api.get<CrediariosDto[]>('/api/crediarios', { params: { status } }),
  byUser:      (userId: string) =>
    api.get<CrediariosDto[]>(`/api/crediarios/usuario/${userId}`),
  meu:         () => api.get<CrediariosDto>('/api/crediarios/meu'),
  marcarPago:  (id: string, observacao?: string) =>
    api.put<CrediariosDto>(`/api/crediarios/${id}/pagar`, { observacao }),
  registrarPagamento: (id: string, req: { valorEmCentavos: number; formaPagamento: string; secondFormaPagamento?: string; secondValorEmCentavos?: number; observacao?: string; idempotencyKey?: string; cashReceivedInCents?: number; cashRoundingDiscountInCents?: number }) =>
    api.post<CrediariosDto>(`/api/crediarios/${id}/pagamento`, req),
  criarManual: (req: CriarCrediarioManualRequest) =>
    api.post<CrediariosDto>('/api/crediarios', req),
  editar: (id: string, req: { valorEmCentavos?: number; observacao?: string; dataVencimento?: string; limparItens?: boolean; itens?: ItemCrediarioDto[] }) =>
    api.patch<CrediariosDto>(`/api/crediarios/${id}`, req),
  deletar: (id: string) =>
    api.delete(`/api/crediarios/${id}`),
  meuHistorico: () =>
    api.get<CrediariosDto[]>('/api/crediarios/historico'),
  porCliente: () =>
    api.get<CrediariosClienteDto[]>('/api/crediarios/por-cliente'),
  gerarPix: (id: string) =>
    api.post<PixCobrancaDto>(`/api/crediarios/${id}/pix`),
  statusPix: (id: string, txid: string) =>
    api.get<{ txId: string; status: string; pagoEm: string | null }>(`/api/crediarios/${id}/pix/${txid}/status`),
}

/**
 * Pontos e cashback foram retirados de novas vendas por decisão fiscal/contábil.
 * Os valores continuam no histórico, mas nunca voltam às opções operacionais,
 * mesmo que um tenant ainda possua módulo ou toggle legado habilitado.
 */
export function metodosDisponiveis<T extends { readonly value: string }>(
  metodos: readonly T[],
  site: { pontosFidelidadeAtivo?: boolean; enabledModules?: string[] },
): T[] {
  void site
  return metodos.filter(m => m.value !== 'Pontos' && m.value !== 'Cashback')
}

export const COMANDA_PAYMENT_METHODS = [
  { value: 'Dinheiro',      label: 'Dinheiro' },
  { value: 'Pix',           label: 'Pix' },
  { value: 'CartaoCredito', label: 'Cartão de Crédito' },
  { value: 'CartaoDebito',  label: 'Cartão de Débito' },
  { value: 'Crediario',     label: 'Crediário (30 dias)' },
  { value: 'Pontos',        label: 'Pontos de Fidelidade' },
  { value: 'Cashback',      label: 'Cashback (Saldo)' },
] as const

export interface EditarPagamentoVendaAvulsaRequest {
  paymentMethod: string
  secondPaymentMethod?: string
  secondPaymentAmountInCents?: number
  clientName?: string
  clearClientName?: boolean
  discountInCents?: number
  cashReceivedInCents?: number
  cashRoundingDiscountInCents?: number
}

export const vendaAvulsaApi = {
  register: (
    clientName: string | null,
    paymentMethod: string,
    items: { productId: string; quantity: number; variantId?: string }[],
    discountPercent = 0,
    userId?: string,
    secondPaymentMethod?: string | null,
    secondPaymentAmountInCents = 0,
    discountInCents?: number,
    emitirNotaFiscal = false,
    cashReceivedInCents?: number,
    cashRoundingDiscountInCents = 0,
    idempotencyKey = crypto.randomUUID(),
  ) =>
    api.post<VendaAvulsaDto>('/api/venda-avulsa', {
      idempotencyKey, clientName, paymentMethod, items, discountPercent, discountInCents, userId,
      secondPaymentMethod: secondPaymentMethod || null,
      secondPaymentAmountInCents,
      emitirNotaFiscal,
      cashReceivedInCents,
      cashRoundingDiscountInCents,
    }),
  recent: (limit = 50) =>
    api.get<VendaAvulsaDto[]>('/api/venda-avulsa/recent', { params: { limit } }),
  byDate: (date: string) =>
    api.get<VendaAvulsaDto[]>('/api/venda-avulsa/by-date', { params: { date } }),
  backfillCosts: () =>
    api.post<{ itensAtualizados: number; mensagem: string }>('/api/venda-avulsa/backfill-costs'),
  editarPagamento: (id: string, request: EditarPagamentoVendaAvulsaRequest) =>
    api.patch<VendaAvulsaDto>(`/api/venda-avulsa/${id}/pagamento`, request),
}

export const productApi = {
  list:        (category?: string) => api.get<Product[]>('/api/product', { params: { category } }),
  listAdmin:   ()                  => api.get<Product[]>('/api/product/admin'),
  listStore:   ()                  => api.get<Product[]>('/api/product/store'),
  get:         (id: string)         => api.get<Product>(`/api/product/${id}`),
  getByBarcode:(barcode: string)    => api.get<Product>(`/api/product/barcode/${encodeURIComponent(barcode)}`),
  create:      (p: Partial<Product>) => api.post<Product>('/api/product', p),
  update:      (id: string, p: Partial<Product>) => api.put<Product>(`/api/product/${id}`, p),
  deactivate:  (id: string)         => api.delete(`/api/product/${id}`),
  lowStock:    ()                   => api.get<Product[]>('/api/product/low-stock'),
  adjustStock: (id: string, delta: number) => api.patch(`/api/product/${id}/stock`, { delta }),
}

export const variantApi = {
  list:   (productId: string) =>
            api.get<ProductVariant[]>(`/api/products/${productId}/variants`),
  update: (productId: string, variantId: string, v: Partial<ProductVariant>) =>
            api.put<ProductVariant>(`/api/products/${productId}/variants/${variantId}`, v),
  remove: (productId: string, variantId: string) =>
            api.delete(`/api/products/${productId}/variants/${variantId}`),
  bulk:   (productId: string, sizes: string[], colors: string[], stockQty: number) =>
            api.post<ProductVariant[]>(`/api/products/${productId}/variants/bulk`, { sizes, colors, baseStockQuantity: stockQty }),
}

export interface WaitListEntry { id: string; productId: string; userId?: string; name: string; whatsApp: string; position: number; createdAt: string; notifiedAt?: string }

export const waitListApi = {
  myPosition: (productId: string)  => api.get<{ inList: boolean; position?: number; entryId?: string }>(`/api/products/${productId}/waitlist/my`),
  join:       (productId: string)  => api.post<WaitListEntry>(`/api/products/${productId}/waitlist`),
  leave:      (productId: string)  => api.delete(`/api/products/${productId}/waitlist`),
  adminList:  (productId: string)  => api.get<{ productId: string; productName: string; total: number; entries: WaitListEntry[] }>(`/api/products/${productId}/waitlist`),
  adminRemove:(productId: string, entryId: string) => api.delete(`/api/products/${productId}/waitlist/${entryId}`),
  preVendaPendentesCount: () => api.get<{ count: number }>('/api/products/waitlist/pre-venda/pendentes'),
  mine: () => api.get<MyWaitListEntry[]>('/api/products/waitlist/mine'),
}

export interface MyWaitListEntry {
  id: string; productId: string; productName: string; productImageUrl?: string
  position: number; createdAt: string; notifiedAt?: string | null
}

export interface MyReservation {
  id: string; productId: string; productName?: string; productImageUrl?: string
  variantId?: string; variantLabel?: string; quantity: number; status: string
  notes?: string; reservedAt: string; expiresAt: string
  fulfilledAt?: string; cancelledAt?: string; isExpired: boolean
}

export interface UpdateMeRequest {
  name?: string
  email?: string
  whatsApp?: string
}

export interface AdminCreateUserRequest {
  name: string
  cpf?: string
  whatsApp?: string
  email?: string
  password?: string
  role?: string
  perfilId?: string
}

export interface PerfilDto {
  id: string
  nome: string
  permissoes: string[]
  criadoEm: string
  atualizadoEm: string
  totalUsuarios: number
}

export const perfisApi = {
  list:       ()                                    => api.get<PerfilDto[]>('/api/perfis'),
  permissoes: ()                                    => api.get<{ key: string; label: string }[]>('/api/perfis/permissoes'),
  create:     (nome: string, permissoes: string[])  => api.post<PerfilDto>('/api/perfis', { nome, permissoes }),
  update:     (id: string, data: { nome?: string; permissoes?: string[] }) =>
    api.put<PerfilDto>(`/api/perfis/${id}`, data),
  delete:     (id: string)                          => api.delete(`/api/perfis/${id}`),
}

// ── Histórico de cliente ──────────────────────────────────────────────────────

export interface ClienteHistoricoComandaItem {
  itemName: string; quantity: number; unitPriceInReais: number; subtotalInReais: number
}
export interface ClienteHistoricoComanda {
  id: string; status: string; totalInReais: number
  paymentMethod: string | null; secondPaymentMethod: string | null
  openedAt: string; closedAt: string | null; tableIdentifier: string | null
  items: ClienteHistoricoComandaItem[]
}
export interface ClienteHistoricoVendaAvulsaItem {
  productName: string; quantity: number; unitPriceInReais: number; subtotalInReais: number
}
export interface ClienteHistoricoVendaAvulsa {
  id: string; totalInReais: number; paymentMethod: string; soldAt: string
  items: ClienteHistoricoVendaAvulsaItem[]
}
export interface ClienteHistoricoCrediario {
  id: string; valorEmReais: number; saldoRestante: number
  status: string; vencido: boolean
  dataAbertura: string; dataVencimento: string; dataPagamento: string | null
  observacao: string | null
}
export interface ClienteHistoricoDto {
  userId: string; userName: string
  totalVisitas: number; totalGasto: number
  primeiraVisita: string | null; ultimaVisita: string | null
  mediaDiasEntreVisitas: number | null
  diaSemanaFavorito: string | null
  categoriaFavorita: string | null
  comandas: ClienteHistoricoComanda[]
  vendasAvulsas: ClienteHistoricoVendaAvulsa[]
  crediarios: ClienteHistoricoCrediario[]
}

export const userApi = {
  list:      (search?: string, role?: string) => api.get<UserSummary[]>('/api/user', { params: { search, role } }),
  getById:   (id: string)      => api.get<UserSummary>(`/api/user/${id}`),
  me:        ()                => api.get<UserProfile>('/api/user/me'),
  historico: (id: string)      => api.get<ClienteHistoricoDto>(`/api/user/${id}/historico`),
  addPoints: (id: string, points: number, reason?: string) =>
    api.post<UserSummary>(`/api/user/${id}/points`, { points, reason }),
  adjustBalance: (id: string, amountInCents: number, reason?: string) =>
    api.post<UserSummary>(`/api/user/${id}/balance`, { amountInCents, reason }),
  // Admin: criar conta e redefinir senha
  adminCreate: (data: AdminCreateUserRequest) =>
    api.post<UserSummary>('/api/user', data),
  adminResetPassword: (id: string, newPassword: string) =>
    api.put(`/api/user/${id}/reset-password`, { newPassword }),
  adminUpdatePerfil: (id: string, perfilId: string | null) =>
    api.put<UserSummary>(`/api/user/${id}/perfil`, { perfilId }),
  adminDelete: (id: string) =>
    api.delete(`/api/user/${id}`),
  // LGPD — Direitos do titular
  updateMe:  (data: UpdateMeRequest) => api.put<UserProfile>('/api/user/me', data),
  deleteMe:  ()                      => api.delete('/api/user/me'),
  // Preferências pessoais
  getPreferences:    ()                        => api.get<UserPreferences>('/api/user/me/preferences'),
  updatePreferences: (data: UserPreferences)   => api.put<UserPreferences>('/api/user/me/preferences', data),
}

// ── Timers ────────────────────────────────────────────────────────────────────

export const timerApi = {
  list:   () => api.get<TimerDto[]>('/api/timers'),
  create: (t: { name: string; durationSeconds: number; soundPreset: string; warnAtSeconds: number }) =>
    api.post<TimerDto>('/api/timers', t),
  update: (id: string, req: { action: string; name?: string; durationSeconds?: number; soundPreset?: string; warnAtSeconds?: number; fromRemaining?: number }) =>
    api.put<TimerDto>(`/api/timers/${id}`, req),
  remove: (id: string) => api.delete(`/api/timers/${id}`),
}

// ── Assistente IA ─────────────────────────────────────────────────────────────

export interface AiChatResponse {
  reply:   string
  success: boolean
  error?:  string
  action?: { type: 'navigate' | 'openWizard'; route?: string }
}

export interface AiStreamEvent {
  delta?:  string
  done?:   boolean
  action?: { type: 'navigate' | 'openWizard'; route?: string }
}

export const aiApi = {
  chat: (message: string) =>
    api.post<AiChatResponse>('/api/ai/chat', { message }),
}

/**
 * Chat da IA em streaming (SSE) — usa fetch() puro em vez do axios (`api`)
 * porque o axios não expõe leitura incremental do corpo da resposta no
 * browser de um jeito confiável entre navegadores; fetch + ReadableStream sim.
 * `credentials: 'include'` reproduz o `withCredentials` do axios (cookies
 * HttpOnly de auth), já que essa chamada não passa pelo interceptor de refresh
 * do `api` — se o accessToken já tiver expirado, o stream cai no evento de
 * erro genérico e o usuário só precisa tentar de novo (refresh terá rodado
 * numa chamada comum antes disso, na prática).
 */
export async function* streamAiChat(
  message: string,
  signal?: AbortSignal
): AsyncGenerator<AiStreamEvent> {
  const res = await fetch('/api/ai/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ message }),
    signal,
  })

  if (!res.body) throw new Error('Resposta sem corpo de stream.')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)

  const reader  = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''

    for (const part of parts) {
      const line = part.trim()
      if (!line.startsWith('data:')) continue
      const jsonStr = line.slice('data:'.length).trim()
      if (!jsonStr) continue
      try {
        yield JSON.parse(jsonStr) as AiStreamEvent
      } catch {
        // linha malformada — ignora esse evento, não derruba o stream inteiro
      }
    }
  }
}

// ── Painel do dono da plataforma (gestão de tenants) ──────────────────────────

export type TenantStatus = 'Active' | 'Suspended'
export type TenantPaymentStatus = 'Pago' | 'Atrasado' | 'Isento'
export type TenantKind = 'Native' | 'ExternalIntegrated'

export interface TenantSummary {
  id: string; slug: string; schemaName: string
  status: TenantStatus; kind: TenantKind; createdAt: string
  planName: string; paymentStatus: TenantPaymentStatus; enabledModules: string[]
  customDomain: string | null
  maxUsers: number | null
  isPubliclyListed: boolean
  /** A vitrine pública exige logo além do isPubliclyListed — sem logo a loja
   *  fica autorizada mas não aparece. Ver PublicDirectoryController.ListTenants. */
  hasLogo: boolean
  /** Mensalidade cobrada desta loja. Zero = cortesia/piloto. */
  monthlyPrice: number
  /** Taxa de implantação cobrada na contratação. */
  setupFee: number
  /** Primeira mensalidade devida (fim dos 15 dias grátis). O dia desta data é
   *  o dia de vencimento de toda mensalidade da loja. */
  billingStartsOn: string | null
}

export interface CreateTenantRequest {
  slug: string; kind?: TenantKind; adminEmail?: string; adminPassword?: string; enabledModules?: string[]
  planName?: string; maxUsers?: number | null; isPubliclyListed?: boolean
}

export interface IntegrationClientDto {
  id: string
  name: string
  clientId: string
  scopes: string[]
  isActive: boolean
  createdAt: string
  lastUsedAt: string | null
}

export interface IntegrationClientCreatedDto {
  id: string
  name: string
  clientId: string
  clientSecret: string
  scopes: string[]
  createdAt: string
}

/** Catálogo de módulos pagos — mesma lista que o backend aceita
 * (TenantProvisioningService.KnownModules / RequireModuleAttribute). */
export const TENANT_MODULES = [
  { value: 'fiscal',   label: 'Fiscal',              description: 'Emissão de NFC-e' },
  { value: 'estoque',  label: 'Estoque',              description: 'Variantes, reservas e lista de espera (pré-venda)' },
  { value: 'pontos',   label: 'Fidelidade (Pontos)',  description: 'Programa de pontos/cashback dos clientes' },
  { value: 'contador', label: 'Portal do Contador',   description: 'Acesso cross-tenant do contador da loja' },
  { value: 'ia',       label: 'Assistente de IA',     description: 'Chat com IA (Gemini) sobre estoque e devedores' },
  { value: 'eventos',  label: 'Gestão de Eventos',    description: 'Cadastro de eventos e cobrança de entrada' },
  { value: 'restaurante', label: 'Restaurante',        description: 'Mesas, QR Code, cozinha, salão e produção (comanda é do plano base)' },
  { value: 'extras',   label: 'Telas extras',         description: 'Pré-vendas, anúncios, mensageria, e-mail próprio, timers e integrações' },
] as const

/** O catálogo de planos vive em `lib/planos.ts` — um só, compartilhado com o
 * site institucional. Os presets que existiam aqui ("Mar", "Lagoa") não tinham
 * preço nem correspondiam a nada que o site vendesse. */

export interface UpdateTenantBillingRequest {
  planName: string; paymentStatus: TenantPaymentStatus; enabledModules: string[]
  /** Omitidos preservam o valor atual. O backend ja aceitava desde a PR #25 —
   *  era o frontend que nunca mandava, e por isso loja ficava com R$ 0. */
  monthlyPrice?: number
  setupFee?: number
  /** "AAAA-MM-DD". Omitido preserva a data atual. */
  billingStartsOn?: string
  /** Omitido/null preserva o limite atual — para remover de vez, use removerMaxUsers. */
  maxUsers?: number | null
  removerMaxUsers?: boolean
  /** Confirma a baixa das cobranças em aberto ao marcar a loja como "Pago".
   *  Sem isto o backend recusa com 409 e devolve a lista, porque só marcar o
   *  status não paga nada e a régua suspende a loja de novo. */
  darBaixaNasCobrancas?: boolean
}

export interface TenantActivity {
  tenantId: string; receitaMesAtualCents: number; lastActivityAt: string | null
}

export interface PlatformOverviewDto {
  activeTenants: number; suspendedTenants: number
  receitaMesAtualCents: number
  paymentStatusCounts: Record<string, number>
  moduleAdoptionCounts: Record<string, number>
  tenants: TenantActivity[]
}

export interface TenantUsagePathDto {
  path: string; horas: number; visitas: number
}

export interface TenantUsageDto {
  totalHoras: number; usuariosAtivos: number; topPaths: TenantUsagePathDto[]
}

export interface PlatformTeamMemberDto {
  id: string; name: string; email: string; profileKey: string; profileName: string
  permissions: string[]; isPrimaryOwner: boolean; isActive: boolean
  invitationPending: boolean; lastLoginAt: string | null; createdAt: string
}

export interface PlatformAccessProfileDto {
  key: string; name: string; description: string; permissions: string[]
}

export const platformApi = {
  listTenants: () =>
    api.get<TenantSummary[]>('/api/platform/tenants'),
  createTenant: (req: CreateTenantRequest) =>
    api.post<TenantSummary>('/api/platform/tenants', req),
  listTenantIntegrationClients: (tenantId: string) =>
    api.get<IntegrationClientDto[]>(`/api/platform/tenants/${tenantId}/integration-clients`),
  listTenantIntegrationScopes: (tenantId: string) =>
    api.get<string[]>(`/api/platform/tenants/${tenantId}/integration-clients/scopes`),
  createTenantIntegrationClient: (tenantId: string, name: string, scopes: string[]) =>
    api.post<IntegrationClientCreatedDto>(`/api/platform/tenants/${tenantId}/integration-clients`, { name, scopes }),
  rotateTenantIntegrationClient: (tenantId: string, id: string) =>
    api.post<IntegrationClientCreatedDto>(`/api/platform/tenants/${tenantId}/integration-clients/${id}/rotate`),
  revokeTenantIntegrationClient: (tenantId: string, id: string) =>
    api.delete(`/api/platform/tenants/${tenantId}/integration-clients/${id}`),
  updateTenantStatus: (id: string, status: TenantStatus) =>
    api.patch<TenantSummary>(`/api/platform/tenants/${id}/status`, { status }),
  updateTenantPublicListing: (id: string, isPubliclyListed: boolean) =>
    api.patch<TenantSummary>(`/api/platform/tenants/${id}/public-listing`, { isPubliclyListed }),
  updateTenantBilling: (id: string, req: UpdateTenantBillingRequest) =>
    api.patch<TenantSummary>(`/api/platform/tenants/${id}/billing`, req),
  updateTenantDomain: (id: string, customDomain: string | null) =>
    api.patch<TenantSummary>(`/api/platform/tenants/${id}/domain`, { customDomain }),
  getOverview: () =>
    api.get<PlatformOverviewDto>('/api/platform/overview'),
  impersonate: (id: string) =>
    api.post<{ ticket: string }>(`/api/platform/tenants/${id}/impersonate`, {}),
  listLeads: (status?: LeadStatus) =>
    api.get<LeadDto[]>('/api/platform/leads', { params: status ? { status } : undefined }),
  updateLead: (id: string, req: UpdateLeadRequest) =>
    api.patch<LeadDto>(`/api/platform/leads/${id}`, req),
  validateLeadLegitimateInterest: (id: string, request: { purposeAssessment: string; necessityAssessment: string; expectationAssessment: string; riskAssessment: string; safeguards: string; approved: boolean }) =>
    api.post<LeadDto>(`/api/platform/leads/${id}/privacy/validate-legitimate-interest`, request),
  registerLeadOpposition: (id: string, reason: string) =>
    api.post<LeadDto>(`/api/platform/leads/${id}/privacy/opposition`, { reason }),
  enrichLead: (id: string) =>
    api.post<ProspectingEnrichResponse>(`/api/platform/prospecting/leads/${id}/enrich`),
  listCrmAssignees: () => api.get<CrmAssigneeDto[]>('/api/platform/crm/assignees'),
  listCrmTasks: () => api.get<CrmTaskDto[]>('/api/platform/crm/tasks'),
  getCrmAnalytics: () => api.get<CrmAnalyticsDto>('/api/platform/crm/analytics'),
  listRetentionDue: () => api.get<string[]>('/api/platform/crm/privacy/retention-due'),
  listLeadPrivacyEvents: (leadId: string) => api.get<LeadPrivacyEventDto[]>(`/api/platform/crm/leads/${leadId}/privacy-events`),
  reviewLeadRetention: (leadId: string, request: { action: 'Extend' | 'Anonymize'; reason: string; extensionDays?: number | null }) =>
    api.post(`/api/platform/crm/leads/${leadId}/privacy/retention-review`, request),
  getCrmWorkspace: (leadId: string) => api.get<CrmWorkspaceDto>(`/api/platform/crm/leads/${leadId}`),
  saveCrmOpportunity: (leadId: string, req: SaveCrmOpportunityRequest) =>
    api.put<CrmOpportunityDto>(`/api/platform/crm/leads/${leadId}/opportunity`, req),
  createCrmActivity: (leadId: string, req: { type: CrmActivityType; title: string; description?: string | null; dueAt?: string | null }) =>
    api.post<CrmActivityDto>(`/api/platform/crm/leads/${leadId}/activities`, req),
  completeCrmActivity: (id: string, outcome?: string | null) =>
    api.patch<CrmActivityDto>(`/api/platform/crm/activities/${id}/complete`, { outcome }),
  getTenantStaff: (id: string) =>
    api.get<TenantStaffDto[]>(`/api/platform/tenants/${id}/staff`),
  resetTenantStaffPassword: (id: string, userId: string, newPassword: string) =>
    api.post<void>(`/api/platform/tenants/${id}/staff/${userId}/reset-password`, { newPassword }),
  downloadTenantBackup: (id: string) =>
    api.get(`/api/platform/tenants/${id}/backup`, { responseType: 'blob' }),
  deleteTenant: (id: string, confirmSlug: string) =>
    api.delete<void>(`/api/platform/tenants/${id}`, { data: { confirmSlug } }),
  getTenantCustomers: (id: string, page = 1, pageSize = 50) =>
    api.get<PagedResult<TenantCustomerDto>>(`/api/platform/tenants/${id}/customers`, { params: { page, pageSize } }),
  getTenantAuditLogs: (id: string, page = 1, pageSize = 50) =>
    api.get<PagedResult<AuditLogDto>>(`/api/platform/tenants/${id}/audit-logs`, { params: { page, pageSize } }),
  getTenantUsage: (id: string, de?: string, ate?: string) =>
    api.get<TenantUsageDto>(`/api/platform/tenants/${id}/usage`, { params: { de, ate } }),
  getAggregatedAuditLogs: () =>
    api.get<PlatformAuditLogDto[]>('/api/platform/audit-logs'),
  listSupportTickets: (params?: { status?: SupportTicketStatus; tenantId?: string }) =>
    api.get<SupportTicketDto[]>('/api/platform/support-tickets', { params }),
  getSupportTicket: (id: string) =>
    api.get<SupportTicketDetailDto>(`/api/platform/support-tickets/${id}`),
  replySupportTicket: (id: string, body: string, imageUrl?: string) =>
    api.post<void>(`/api/platform/support-tickets/${id}/messages`, { body, imageUrl }),
  updateSupportTicketStatus: (id: string, status: SupportTicketStatus) =>
    api.patch<{ id: string; status: SupportTicketStatus }>(`/api/platform/support-tickets/${id}/status`, { status }),
  listTeam: () => api.get<PlatformTeamMemberDto[]>('/api/platform/team'),
  listTeamProfiles: () => api.get<PlatformAccessProfileDto[]>('/api/platform/team/profiles'),
  inviteTeamMember: (req: { name: string; email: string; profileKey: string }) =>
    api.post<{ member: PlatformTeamMemberDto; emailSent: boolean; message: string }>('/api/platform/team/invitations', req),
  updateTeamMember: (id: string, req: { name: string; profileKey: string; isActive: boolean }) =>
    api.patch<PlatformTeamMemberDto>(`/api/platform/team/${id}`, req),
  resendTeamInvite: (id: string) => api.post(`/api/platform/team/${id}/resend-invite`, {}),
}

// ── Paginação genérica ──────────────────────────────────────────────────────────

export interface PagedResult<T> {
  items: T[]; totalCount: number; page: number; pageSize: number; totalPages: number
  hasNext: boolean; hasPrev: boolean
}

// ── Funcionários & clientes de um tenant (visão do dono da plataforma) ─────────

export interface TenantStaffDto {
  id: string; name: string; email: string | null; role: string; perfilNome: string | null
  isActive: boolean; lastLoginAt: string | null; createdAt: string
}

export interface TenantCustomerDto {
  id: string; name: string; email: string | null; whatsApp: string | null
  isActive: boolean; lastLoginAt: string | null; createdAt: string
}

// ── Audit log cross-tenant (fase 1 de logs) ─────────────────────────────────────

export type AuditSeverity = 'Info' | 'Warning' | 'Critical'

export interface AuditLogDto {
  id: string; actorUserId: string | null; actorUserName: string | null
  action: string; entityType: string; entityId: string | null; details: string | null
  targetUserId: string | null; channel: string | null; severity: AuditSeverity; traceId: string | null
  createdAt: string
}

export interface AuditLogPagedResponse {
  items: AuditLogDto[]; totalCount: number; page: number; pageSize: number; totalPages: number
}

export interface PlatformAuditLogDto extends AuditLogDto {
  tenantSlug: string
}

export interface ImportRowErrorDto {
  linha: number; motivo: string
}

export interface ImportResultDto {
  totalLinhas: number; importados: number; erros: ImportRowErrorDto[]
}

// ── Leads (captação pública, CTA da landing) ──────────────────────────────────

export type LeadStatus = 'Novo' | 'Contatado' | 'Convertido' | 'Perdido'
export type LeadDigitalPresence = 'SemSite' | 'SiteLegado' | 'ECommerce'

export interface LeadDto {
  id: string; nome: string; telefone: string; email: string | null; mensagem: string | null
  origem: string; status: LeadStatus; notas: string | null
  digitalPresence: LeadDigitalPresence | null; opportunityScore: number | null; placeId: string | null
  estimatedRevenueRange: string | null; abordagemSugerida: string | null
  createdAt: string; updatedAt: string; convertedTenantId: string | null
  opportunity: CrmOpportunityDto | null
  campaign: string | null; utmSource: string | null; utmMedium: string | null
  utmCampaign: string | null; utmTerm: string | null; utmContent: string | null
  referrerUrl: string | null; landingPage: string | null
  referralPartnerId: string | null; referralPartnerName: string | null
  dataOriginDetails: string; processingPurpose: string
  legalBasis: 'NaoDefinida' | 'ProcedimentosPreContratuais' | 'LegitimoInteresse' | 'Consentimento' | 'ObrigacaoLegal'
  privacyNoticeVersion: string | null; privacyNoticeAcknowledgedAt: string | null
  legitimateInterestAssessedAt: string | null; retentionReviewAt: string | null
  opposedAt: string | null; oppositionReason: string | null; canContact: boolean
}

export type CrmOpportunityStage = 'Qualificacao' | 'Diagnostico' | 'Proposta' | 'Negociacao' | 'Ganho' | 'Perdido'
export type CrmActivityType = 'Comentario' | 'Tarefa' | 'Ligacao' | 'WhatsApp' | 'Email' | 'Reuniao' | 'MudancaEtapa' | 'MudancaResponsavel'

export interface CrmAssigneeDto { id: string; name: string; email: string }
export interface CrmOpportunityDto {
  id: string; leadId: string; stage: CrmOpportunityStage; probability: number
  value: number | null; expectedCloseDate: string | null
  assignedUserId: string | null; assignedUserName: string | null
  lostReason: string | null; closedAt: string | null; createdAt: string; updatedAt: string
}
export interface CrmActivityDto {
  id: string; leadId: string; opportunityId: string | null; type: CrmActivityType
  title: string; description: string | null; dueAt: string | null
  completedAt: string | null; outcome: string | null
  createdByUserId: string | null; createdByUserName: string; createdAt: string
}
export interface CrmTaskDto extends CrmActivityDto {
  leadName: string; assignedUserId: string | null; assignedUserName: string | null
}
export interface CrmWorkspaceDto { opportunity: CrmOpportunityDto | null; activities: CrmActivityDto[] }
export interface CrmAnalyticsBreakdownDto { label: string; count: number; value: number; averageAgeDays: number }
export interface CrmMonthlyTrendDto { month: string; created: number; converted: number }
export interface CrmAnalyticsDto {
  generatedAt: string; totalLeads: number; convertedLeads: number; conversionRate: number
  openOpportunities: number; openPipeline: number; weightedPipeline: number
  averageSalesCycleDays: number; retentionReviewsDue: number; contactBlocked: number
  byStage: CrmAnalyticsBreakdownDto[]; bySource: CrmAnalyticsBreakdownDto[]
  byOwner: CrmAnalyticsBreakdownDto[]; lostReasons: CrmAnalyticsBreakdownDto[]
  monthlyTrend: CrmMonthlyTrendDto[]
}
export interface LeadPrivacyEventDto { id: string; eventType: string; actorName: string; detailsJson: string; eventHash: string; createdAt: string }
export interface SaveCrmOpportunityRequest {
  stage: CrmOpportunityStage; probability: number; value?: number | null
  expectedCloseDate?: string | null; assignedUserId?: string | null; lostReason?: string | null
}

/** Formulário público de origem. O backend usa isto — e NÃO o `campaign`, que é
 *  texto livre — para escrever a finalidade e a origem do tratamento no registro
 *  de privacidade do lead e na trilha de auditoria. */
export type LeadKind = 'Institucional' | 'Afiliados'

export interface CreateLeadRequest {
  nome: string; telefone: string; email?: string; mensagem?: string
  kind?: LeadKind
  privacyNoticeAcknowledged: boolean; privacyNoticeVersion: string
  campaign?: string; utmSource?: string; utmMedium?: string; utmCampaign?: string
  utmTerm?: string; utmContent?: string; referrerUrl?: string; landingPage?: string
}

export interface UpdateLeadRequest {
  status: LeadStatus; notas?: string | null; convertedTenantId?: string | null
  digitalPresence?: LeadDigitalPresence | null; opportunityScore?: number | null; placeId?: string | null
  estimatedRevenueRange?: string | null; abordagemSugerida?: string | null
  campaign?: string | null; utmSource?: string | null; utmMedium?: string | null
  utmCampaign?: string | null; utmTerm?: string | null; utmContent?: string | null
  referralPartnerId?: string | null; dataOriginDetails?: string | null; processingPurpose?: string | null
  legalBasis?: LeadDto['legalBasis'] | null
}

export const leadsApi = {
  create: (req: CreateLeadRequest) =>
    api.post<{ message: string }>('/api/leads', req),
}

// ── Criação de loja pelo próprio lojista (site institucional) ────────────────

export interface SolicitarLojaRequest {
  // Sem senha: ela só é escolhida na confirmação, por quem abriu o e-mail
  // (ver TenantSignupService no backend).
  nomeResponsavel: string; email: string; nomeLoja: string; slug: string
  whatsApp?: string; plano?: string
  /** CPF ou CNPJ de cobrança, opcional — vai para a fatura quando o teste acabar. */
  documento?: string
  privacyNoticeAcknowledged: boolean; privacyNoticeVersion: string
}

export interface DisponibilidadeSlugDto {
  slug: string; disponivel: boolean; motivo?: string | null; sugestao?: string | null
}

export const signupApi = {
  verificarSlug: (slug: string) =>
    api.get<DisponibilidadeSlugDto>('/api/signup/slug', { params: { slug } }),
  solicitar: (req: SolicitarLojaRequest) =>
    api.post<{ message: string }>('/api/signup', req),
  verificarLink: (token: string) =>
    api.post<{ slug: string; nomeLoja: string }>('/api/signup/confirmar/verificar', { token }),
  confirmar: (token: string, senha: string) =>
    api.post<{ slug: string; ticket: string }>('/api/signup/confirmar', { token, senha }),
}

// ── Prospecção (busca de possíveis clientes — painel da plataforma) ───────────

export interface ProspectCandidateDto {
  id: string
  placeId: string; nome: string; endereco: string | null; telefone: string | null
  website: string | null
  digitalPresence: LeadDigitalPresence; opportunityScore: number; estimatedRevenueRange: string
  status: 'New' | 'Selected' | 'Discarded' | 'Lead' | 'Customer' | 'Stale' | 'Suppressed'
  leadId: string | null; firstSeenAt: string; lastSeenAt: string
  enrichmentStatus: 'Pending' | 'Updated' | 'Failed'
  lastEnrichedAt: string | null; enrichmentSource: string | null
  enrichmentConfidence: number | null; suggestedApproach: string | null
  recentObservations: ProspectObservationDto[]
}

export interface ProspectObservationDto {
  fieldName: string; previousValue: string | null; observedValue: string | null
  source: string; confidence: number; observedAt: string
}

export interface ProspectingSearchSummaryDto {
  id: string; categoria: string; cidade: string; source: string; status: string
  resultCount: number; refreshedAt: string; expiresAt: string; warning: string | null
}

export interface ProspectingSearchResultDto extends ProspectingSearchSummaryDto {
  fromCache: boolean; candidates: ProspectCandidateDto[]
}

export interface ProspectingEnrichResponse {
  estimatedRevenueRange: string; abordagemSugerida: string
}

export interface CreateProspectLeadRequest {
  prospectCandidateId?: string
  nome: string; telefone?: string; placeId?: string
  digitalPresence?: LeadDigitalPresence; opportunityScore?: number
  estimatedRevenueRange?: string; abordagemSugerida?: string
}

// ── Financeiro da plataforma (o que cobramos das lojas) ───────────────────────

export interface TenantChargeDto {
  id: string
  tenantId: string
  tenantNome: string
  tenantSlug: string
  tipo: 'Implantacao' | 'Mensalidade'
  valor: number
  competencia: string
  vencimento: string
  pagoEm: string | null
  observacao: string | null
  /** Em aberto e já passou do vencimento — calculado no servidor pra a tela
   *  não reimplementar (e divergir da) regra. */
  vencida: boolean
  /** Já registrada no gateway. O que ainda não estiver vai no próximo
   *  "Emitir no Asaas" ou na rodada automática. */
  emitidaNoGateway: boolean
  /** Link da fatura no gateway, para mandar ao lojista. */
  linkPagamento: string | null
  /** Nasceu das condições comerciais e acompanha renegociação enquanto está em
   *  aberto. False = lançada ou editada à mão. */
  automatica: boolean
  valorBruto: number | null
  desconto: number
  descricaoDesconto: string | null
  parcela: number | null
  totalParcelas: number | null
}

export type TipoDesconto = 'Percentual' | 'ValorFixo'

export interface DescontoDto {
  id: string
  descricao: string
  tipo: TipoDesconto
  valor: number
  competenciaInicial: string
  /** Última competência, inclusive. Null = sem fim. */
  competenciaFinal: string | null
  situacao: 'Vigente' | 'Futuro' | 'Encerrado'
  criadoPor: string | null
  criadoEm: string
}

export interface PreviaItemDto {
  tipo: 'Mensalidade' | 'Implantacao'
  descricao: string
  valorBruto: number | null
  desconto: number
  descricaoDesconto: string | null
  valor: number
  vencimento: string
  situacao: 'Prevista' | 'SemCobranca' | 'EmAberto' | 'Emitida' | 'Paga'
  manual: boolean
}

export interface CondicoesComerciaisDto {
  tenantId: string
  mensalidade: number
  inicioCobranca: string | null
  /** Null = o dia de inicioCobranca. */
  diaVencimento: number | null
  implantacao: {
    valor: number
    parcelas: number
    primeiroVencimento: string | null
    valorPago: number
    parcelasPagas: number
    lancadaManualmente: boolean
  }
  descontos: DescontoDto[]
  previa: { competencia: string; itens: PreviaItemDto[]; total: number }[]
}

export interface AlteracaoCondicoesResultDto {
  condicoes: CondicoesComerciaisDto
  cobrancas: { criadas: number; atualizadas: number; removidas: number; pendencias: string[] }
}

export interface AtualizarCondicoesRequest {
  mensalidade: number
  inicioCobranca: string | null
  diaVencimento: number | null
  implantacaoValor: number
  implantacaoParcelas: number
  implantacaoPrimeiroVencimento: string | null
}

export interface SalvarDescontoRequest {
  descricao: string
  tipo: TipoDesconto
  valor: number
  /** "AAAA-MM-01" — o backend normaliza qualquer dia do mês. */
  competenciaInicial: string
  competenciaFinal: string | null
}

export interface BillingResumoDto {
  competencia: string
  /** Receita recorrente contratada: soma da mensalidade das lojas ativas. */
  mrrContratado: number
  lojasPagantes: number
  lojasSemCobranca: number
  faturado: number
  recebido: number
  emAberto: number
  /** Inadimplência de TODAS as competências, não só a atual. */
  vencidoAcumulado: number
  qtdCobrancas: number
  qtdVencidas: number
}

export interface GerarMensalidadesResultDto {
  competencia: string
  criadas: number
  jaExistiam: number
  foraDeCobranca: number
  totalGerado: number
}

export interface EmissaoGatewayResultDto {
  /** Cobranças registradas no gateway nesta execução. */
  emitidas: number
  /** Em aberto que já tinham id externo e foram puladas. */
  jaEmitidas: number
  /** Lojas que não puderam ser cobradas (sem CNPJ, gateway recusou, gateway
   *  não configurado), já com a razão. */
  pendencias: string[]
}

export const platformBillingApi = {
  resumo: (competencia: string) =>
    api.get<BillingResumoDto>('/api/platform/billing/resumo', { params: { competencia } }),
  cobrancas: (competencia: string) =>
    api.get<TenantChargeDto[]>('/api/platform/billing/cobrancas', { params: { competencia } }),
  porTenant: (tenantId: string) =>
    api.get<TenantChargeDto[]>(`/api/platform/billing/cobrancas/tenant/${tenantId}`),
  gerarMensalidades: (competencia: string) =>
    api.post<GerarMensalidadesResultDto>('/api/platform/billing/gerar-mensalidades', { competencia }),
  /** Manda agora ao gateway as cobranças em aberto ainda não emitidas. Seguro
   *  repetir: o backend serializa a emissão e só pega o que não tem id externo. */
  emitirPendentes: () =>
    api.post<EmissaoGatewayResultDto>('/api/platform/billing/emitir-pendentes'),
  definirPagamento: (id: string, pagoEm: string | null) =>
    api.put<TenantChargeDto>(`/api/platform/billing/cobrancas/${id}/pagamento`, { pagoEm }),
  // Lançamentos manuais: o gerador cobre o repetitivo, estes cobrem o resto —
  // implantação negociada, mês de cortesia, valor emitido errado.
  criarCobranca: (body: {
    tenantId: string; tipo: 'Implantacao' | 'Mensalidade'
    valor: number; competencia: string; vencimento: string; observacao?: string
  }) => api.post<TenantChargeDto>('/api/platform/billing/cobrancas', body),
  atualizarCobranca: (id: string, body: { valor: number; vencimento: string; observacao?: string }) =>
    api.put<TenantChargeDto>(`/api/platform/billing/cobrancas/${id}`, body),
  excluirCobranca: (id: string) =>
    api.delete<void>(`/api/platform/billing/cobrancas/${id}`),
  // Condições comerciais: o combinado com a loja. Toda escrita já aplica o
  // resultado às cobranças em aberto e diz o que mudou nelas.
  condicoes: (tenantId: string) =>
    api.get<CondicoesComerciaisDto>(`/api/platform/billing/tenants/${tenantId}/condicoes`),
  salvarCondicoes: (tenantId: string, body: AtualizarCondicoesRequest) =>
    api.put<AlteracaoCondicoesResultDto>(`/api/platform/billing/tenants/${tenantId}/condicoes`, body),
  criarDesconto: (tenantId: string, body: SalvarDescontoRequest) =>
    api.post<AlteracaoCondicoesResultDto>(`/api/platform/billing/tenants/${tenantId}/descontos`, body),
  atualizarDesconto: (tenantId: string, descontoId: string, body: SalvarDescontoRequest) =>
    api.put<AlteracaoCondicoesResultDto>(`/api/platform/billing/tenants/${tenantId}/descontos/${descontoId}`, body),
  excluirDesconto: (tenantId: string, descontoId: string) =>
    api.delete<AlteracaoCondicoesResultDto>(`/api/platform/billing/tenants/${tenantId}/descontos/${descontoId}`),
}

export interface ProspectingCampaignRunDto {
  id: string; status: 'Queued' | 'Running' | 'Completed' | 'Failed'
  searchId: string | null; discoveredCount: number; newCount: number
  attemptCount: number; nextAttemptAt: string
  startedAt: string | null; completedAt: string | null; error: string | null
}

export interface ProspectingCampaignDto {
  id: string; name: string; categoria: string; cidade: string
  status: 'Active' | 'Paused'; intervalHours: number; maxCandidatesPerRun: number
  dailyRunBudget: number; maxRetryAttempts: number
  nextRunAt: string; lastRunAt: string | null; lastError: string | null
  recentRuns: ProspectingCampaignRunDto[]
}

export interface CreateProspectingCampaignRequest {
  name: string; categoria: string; cidade: string
  intervalHours: number; maxCandidatesPerRun: number; dailyRunBudget: number; maxRetryAttempts: number
}

// ── Indicações e comissões da plataforma ────────────────────────────────────
export interface ReferralSummaryDto {
  activePartners: number; referredClients: number; pendingAmount: number
  overdueAmount: number; paidAmount: number; referredMrr: number
}
export interface ReferralPartnerDto {
  id: string; name: string; document: string | null; phone: string | null
  email: string | null; pixKey: string | null; setupCommissionPercent: number
  personType: 'PF' | 'PJ'; partnerKind: string; professionalRegistration: string | null
  fiscalDocumentType: string; monthlyCommissionPercent: number; paymentDay: number
  paymentGraceDays: number; contractVersion: string | null; contractAcceptedAt: string | null; active: boolean
  contractDocumentAvailable: boolean
  referredClients: number; pendingAmount: number; paidAmount: number
  nextPaymentDate: string | null
}
export interface SaveReferralPartnerRequest {
  name: string; document?: string | null; phone?: string | null; email?: string | null
  pixKey?: string | null; setupCommissionPercent: number
  personType: 'PF' | 'PJ'; partnerKind: string; professionalRegistration?: string | null
  monthlyCommissionPercent: number; paymentDay: number; paymentGraceDays: number; active: boolean
}
export interface TenantReferralDto {
  id: string; partnerId: string; partnerName: string; tenantId: string; tenantName: string
  sourceLeadId: string | null; setupCommissionPercent: number
  monthlyCommissionPercent: number; monthlyCommissionCycles: number | null
  startedOn: string; active: boolean; notes: string | null
}
export interface SaveTenantReferralRequest {
  partnerId: string; tenantId: string; sourceLeadId?: string | null
  setupCommissionPercent?: number | null; monthlyCommissionPercent?: number | null
  monthlyCommissionCycles?: number | null; startedOn?: string | null
  active: boolean; notes?: string | null
}
export interface ReferralCommissionDto {
  id: string; partnerId: string; partnerName: string; tenantId: string; tenantName: string
  type: 'Implantacao' | 'Mensalidade'; baseAmount: number; commissionPercent: number
  amount: number; referenceMonth: string; earnedAt: string; dueDate: string
  paidAt: string | null; fiscalDocumentType: string; fiscalDocumentReference: string | null
  status: 'Carência' | 'Disponível' | 'Pago'
}
export interface ReferralInvitationDto {
  id: string; name: string | null; email: string | null; partnerKind: string
  setupCommissionPercent: number; monthlyCommissionPercent: number; paymentGraceDays: number
  contractVersion: string; contractText: string | null; expiresAt: string
  sentAt: string | null; acceptedAt: string | null; revokedAt: string | null
  signatureCodeSentAt: string | null; signedDocumentAvailable: boolean
  status: 'Pendente' | 'Aceito' | 'Expirado' | 'Revogado'; inviteUrl: string | null
}
export interface CreateReferralInvitationRequest {
  name?: string | null; email?: string | null; partnerKind: string
  setupCommissionPercent: number; monthlyCommissionPercent: number
  paymentGraceDays: number; expiresInDays: number; sendEmail: boolean
}
export const referralApi = {
  summary: () => api.get<ReferralSummaryDto>('/api/platform/referrals/summary'),
  partners: () => api.get<ReferralPartnerDto[]>('/api/platform/referrals/partners'),
  createPartner: (request: SaveReferralPartnerRequest) => api.post('/api/platform/referrals/partners', request),
  updatePartner: (id: string, request: SaveReferralPartnerRequest) => api.put(`/api/platform/referrals/partners/${id}`, request),
  signedDocumentUrl: (id: string) => `/api/platform/referrals/partners/${encodeURIComponent(id)}/signed-document`,
  invitations: () => api.get<ReferralInvitationDto[]>('/api/platform/referrals/invitations'),
  createInvitation: (request: CreateReferralInvitationRequest) =>
    api.post<ReferralInvitationDto>('/api/platform/referrals/invitations', request),
  revokeInvitation: (id: string) => api.delete(`/api/platform/referrals/invitations/${id}`),
  assignments: () => api.get<TenantReferralDto[]>('/api/platform/referrals/assignments'),
  saveAssignment: (request: SaveTenantReferralRequest) => api.post('/api/platform/referrals/assignments', request),
  commissions: (partnerId?: string, status?: string) =>
    api.get<ReferralCommissionDto[]>('/api/platform/referrals/commissions', {
      params: { partnerId: partnerId || undefined, status: status || undefined },
    }),
  setCommissionPayment: (id: string, paidAt: string | null, fiscalDocumentReference?: string | null) =>
    api.put(`/api/platform/referrals/commissions/${id}/payment`, { paidAt, fiscalDocumentReference }),
}

export const publicReferralApi = {
  invitation: (token: string) => api.get<ReferralInvitationDto>(`/api/public/referral-invitations/${encodeURIComponent(token)}`),
  requestSignature: (token: string, request: {
    name: string; email: string; document: string; phone?: string | null; pixKey?: string | null
    personType: 'PF' | 'PJ'; professionalRegistration?: string | null; acceptedTerms: boolean
  }) => api.post<{ message: string; email: string; expiresAt: string }>(`/api/public/referral-invitations/${encodeURIComponent(token)}/request-signature`, request),
  confirmSignature: (token: string, code: string) =>
    api.post(`/api/public/referral-invitations/${encodeURIComponent(token)}/confirm-signature`, { code }),
  signedDocumentUrl: (token: string) => `/api/public/referral-invitations/${encodeURIComponent(token)}/signed-document`,
}

export const prospectingApi = {
  search: (categoria: string, cidade: string, forceRefresh = false) =>
    api.post<ProspectingSearchResultDto>('/api/platform/prospecting/search', { categoria, cidade, forceRefresh }),
  listSearches: () =>
    api.get<ProspectingSearchSummaryDto[]>('/api/platform/prospecting/searches'),
  getSearch: (id: string) =>
    api.get<ProspectingSearchResultDto>(`/api/platform/prospecting/searches/${id}`),
  listCategories: () =>
    api.get<string[]>('/api/platform/prospecting/categories'),
  listCampaigns: () =>
    api.get<ProspectingCampaignDto[]>('/api/platform/prospecting/campaigns'),
  createCampaign: (request: CreateProspectingCampaignRequest) =>
    api.post<ProspectingCampaignDto>('/api/platform/prospecting/campaigns', request),
  runCampaign: (id: string) =>
    api.post<ProspectingCampaignRunDto>(`/api/platform/prospecting/campaigns/${id}/run`),
  setCampaignActive: (id: string, active: boolean) =>
    api.patch(`/api/platform/prospecting/campaigns/${id}/status`, { active }),
  reviewQueue: (limit = 100) =>
    api.get<ProspectCandidateDto[]>('/api/platform/prospecting/campaigns/review-queue', { params: { limit } }),
  suppressCandidate: (id: string, reason = 'Solicitação de não prospecção') =>
    api.post(`/api/platform/prospecting/candidates/${id}/suppress`, { reason }),
  enrich: (candidate: ProspectCandidateDto, categoria: string) =>
    api.post<ProspectingEnrichResponse>('/api/platform/prospecting/enrich', {
      candidateId: candidate.id, placeId: candidate.placeId, nome: candidate.nome, endereco: candidate.endereco, categoria,
      digitalPresence: candidate.digitalPresence,
    }),
  createLead: (req: CreateProspectLeadRequest) =>
    api.post<LeadDto>('/api/platform/leads/prospeccao', req),
}

export interface PlatformIbptStatusDto {
  uf: string
  ncms: number
  versao: string | null
  vigenciaInicio: string | null
  vigenciaFim: string | null
  atualizadoEm: string
}

export interface PlatformIbptImportResult {
  uf: string
  ncmsImportados: number
  linhasIgnoradas: number
  versao: string | null
  vigenciaInicio: string | null
  vigenciaFim: string | null
}

export const platformIbptApi = {
  list: () => api.get<PlatformIbptStatusDto[]>('/api/platform/ibpt'),
  importar: (file: File) => {
    const form = new FormData()
    form.append('arquivo', file)
    return api.post<PlatformIbptImportResult>('/api/platform/ibpt/importar', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },
}

// ── Suporte (chamados entre lojista e plataforma) ──────────────────────────────

export type SupportTicketStatus = 'Aberto' | 'EmAndamento' | 'Resolvido' | 'Fechado'
export type SupportTicketAuthorRole = 'Tenant' | 'Platform'

export interface SupportTicketMessageDto {
  id: string; authorRole: SupportTicketAuthorRole; authorName: string; body: string
  imageUrl: string | null; createdAt: string
}

export interface SupportTicketDto {
  id: string; tenantId: string; tenantSlug: string | null
  subject: string; status: SupportTicketStatus; createdByUserName: string
  createdAt: string; updatedAt: string; messageCount: number
}

export interface SupportTicketDetailDto extends SupportTicketDto {
  messages: SupportTicketMessageDto[]
}

/** Lado do lojista — chamados da própria loja. */
export const supportApi = {
  listTickets: () =>
    api.get<SupportTicketDto[]>('/api/support/tickets'),
  createTicket: (subject: string, body: string, imageUrl?: string) =>
    api.post<SupportTicketDto>('/api/support/tickets', { subject, body, imageUrl }),
  getTicket: (id: string) =>
    api.get<SupportTicketDetailDto>(`/api/support/tickets/${id}`),
  addMessage: (id: string, body: string, imageUrl?: string) =>
    api.post<void>(`/api/support/tickets/${id}/messages`, { body, imageUrl }),
}

// ── Upload de imagem ──────────────────────────────────────────────────────────

export const uploadApi = {
  /** Envia um arquivo de imagem e retorna a URL pública gerada pelo servidor. */
  image: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return api.post<{ url: string }>('/api/upload/image', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },
}

// ── LGPD — Público ────────────────────────────────────────────────────────────

export interface LgpdRequestCreate {
  requesterName:  string
  requesterEmail: string
  requesterCpf:   string
  requestType:    string
  description?:   string
}

export interface LgpdRequestDto {
  id:            string
  requesterName: string
  requesterEmail:string
  requesterCpf:  string
  requestType:   string
  description:   string | null
  status:        string
  adminResponse: string | null
  createdAt:     string
  deadline:      string
  respondedAt:   string | null
  isOverdue:     boolean
  isUrgent:      boolean
}

export const lgpdApi = {
  /** Abre uma solicitação de exercício de direitos LGPD (público, sem auth). */
  submitRequest: (data: LgpdRequestCreate) =>
    api.post<{ protocol: string; deadline: string; message: string }>('/api/lgpd/request', data),

  /** Consulta o status de uma solicitação pelo número de protocolo. */
  getRequest: (id: string) =>
    api.get<{
      id: string; requestType: string; status: string
      adminResponse: string | null; createdAt: string
      deadline: string; respondedAt: string | null
    }>(`/api/lgpd/request/${id}`),

  /** Registra consentimento ou recusa de cookies. */
  recordConsent: (accepted: boolean) =>
    api.post('/api/lgpd/consent', { accepted }),
}

// ── LGPD — Admin ──────────────────────────────────────────────────────────────

export const lgpdAdminApi = {
  /** Lista todas as solicitações LGPD, com filtro opcional por status. */
  listRequests: (status?: string) =>
    api.get<LgpdRequestDto[]>('/api/lgpd/requests', { params: status ? { status } : undefined }),

  /** Responde formalmente a uma solicitação LGPD. */
  respond: (id: string, data: { status: string; adminResponse: string }) =>
    api.put<LgpdRequestDto>(`/api/lgpd/requests/${id}/respond`, data),

  /** Lista audit logs paginados. */
  listAudit: (page = 1, pageSize = 50, entityType?: string) =>
    api.get<AuditLogPagedResponse>('/api/audit', { params: { page, pageSize, entityType } }),
}

// ── Analytics ─────────────────────────────────────────────────────────────────

export interface ClienteInsightDto {
  userId: string
  nome: string
  email: string | null
  whatsApp: string | null
  gastoTotal: number
  ticketMedio: number
  numVisitas: number
  ultimaVisita: string | null
  inativo30: boolean
  pontos: number
  /** Dias até os pontos vencerem. Negativo = já venceu. Null = sem data de vencimento. */
  pontosVencemEm: number | null
}

export interface DiaFinanceiroDto {
  dia: string
  receita: number
  custo: number
}

export interface TopProductFinDto {
  nome: string
  categoria: string
  qtd: number
  qtdComandas: number
  qtdAvulsa: number
  receita: number
  receitaComandas: number
  receitaAvulsa: number
  custo: number
  margem: number
}

export interface TransacaoFinDto {
  origem: string       // 'Comanda' | 'VendaAvulsa'
  cliente: string | null
  valor: number
  data: string
  nota?: string | null   // ex.: "+ Cashback R$ 19,00" para split payment
}

export interface PagamentoCrediarioPeriodoDto {
  clienteNome: string
  clienteWhatsApp: string | null
  valorEmReais: number
  formaPagamento: string
  observacao: string | null
  createdAt: string
}

export interface FormaPagamentoTotalDto {
  forma: string
  total: number
  quantidade: number
  transacoes: TransacaoFinDto[]
}

export interface FinanceiroDto {
  receitaBruta: number
  deducoes: number
  receita: number
  impostosSobreVendas: number
  receitaLiquidaDre: number
  receitaComandas: number
  receitaAvulsa: number
  custo: number
  margem: number
  margemPercent: number
  despesasOperacionais: number
  resultadoOperacional: number
  resultadoFinanceiro: number
  impostosSobreLucro: number
  resultadoLiquido: number
  lancamentosNaoClassificados: number
  despesasPorCategoria: { categoria: string; valor: number }[]
  crediarios: number
  recebidoCrediario: number
  diaDia: DiaFinanceiroDto[]
  topProdutos: TopProductFinDto[]
  pagamentosPorForma: FormaPagamentoTotalDto[]
  pagamentosCrediarioPeriodo: PagamentoCrediarioPeriodoDto[]
  /** Só vem preenchido quando o período consultado é "1º do mês até hoje". */
  projecao?: ProjecaoDto | null
}

export interface CapitalGiroDto {
  estoqueImobilizado: number
  contasReceber: number
  receberCrediario: number
  receberOutros: number
  contasPagar: number
  necessidadeCapitalGiro: number
  vencidoReceber: number
  vencidoPagar: number
  vencePagar7Dias: number
  receitaPeriodo: number
  cmvPeriodo: number
  comprasEstoquePeriodo: number
  diasPeriodo: number
  coberturaEstoqueDias: number | null
  prazoMedioRecebimentoDias: number | null
  prazoMedioPagamentoDias: number | null
  cicloFinanceiroDias: number | null
  produtosSemCusto: number
  atualizadoEm: string
}

export interface AgendaCaixaDiaDto {
  data: string
  receberCrediario: number
  receberOutros: number
  pagar: number
  saldoLiquido: number
}

export interface AgendaCaixaDto {
  diasProjetados: number
  recebimentosVencidos: number
  pagamentosVencidos: number
  recebimentosSemData: number
  pagamentosSemData: number
  atualizadoEm: string
  dias: AgendaCaixaDiaDto[]
}

export interface EstoqueProdutoInsightDto {
  productId: string
  nome: string
  categoria: string
  estoqueAtual: number
  estoqueMinimo: number
  custoUnitario: number
  valorEstoque: number
  quantidadeVendida: number
  receita: number
  margemBruta: number
  vendaMediaDiaria: number
  coberturaDias: number | null
  gmroiEstimado: number | null
  situacao: 'sem_custo' | 'ruptura' | 'baixo' | 'sem_movimento' | 'excesso' | 'saudavel'
}

export interface EstoqueInteligenteDto {
  valorTotalEstoque: number
  margemBrutaPeriodo: number
  gmroiEstimado: number | null
  produtosSemMovimento: number
  produtosRiscoRuptura: number
  produtosExcesso: number
  produtosSemCusto: number
  diasPeriodo: number
  produtos: EstoqueProdutoInsightDto[]
}

export interface ProjecaoDto {
  valorProjetado: number
  metodo: 'ponderado' | 'flat'
  detalhePorDiaSemana?: { diaSemana: string; mediaHistorica: number; ocorrencias: number }[]
}

export interface FechamentoPeriodoDto {
  id: string
  tipo: 'Dia' | 'Semana' | 'Mes'
  dataInicio: string // yyyy-MM-dd
  dataFim: string    // yyyy-MM-dd
  receitaComandas: number
  receitaAvulsa: number
  receita: number
  custoComandas: number
  custoAvulsa: number
  custo: number
  margem: number
  createdAt: string
}

export const analyticsApi = {
  dashboard: () => api.get('/api/analytics/dashboard'),
  clientes:  (apenasInativos = false) =>
    api.get<ClienteInsightDto[]>('/api/analytics/clientes', { params: { apenasInativos } }),
  financeiro: (inicio?: string, fim?: string, filterPaymentMethod?: string) =>
    api.get<FinanceiroDto>('/api/analytics/financeiro', {
      params: { inicio, fim, filterPaymentMethod: filterPaymentMethod || undefined },
    }),
  capitalGiro: (inicio?: string, fim?: string) =>
    api.get<CapitalGiroDto>('/api/analytics/financeiro/capital-giro', { params: { inicio, fim } }),
  agendaCaixa: (dias = 30) =>
    api.get<AgendaCaixaDto>('/api/analytics/financeiro/agenda-caixa', { params: { dias } }),
  estoqueInteligente: (inicio?: string, fim?: string) =>
    api.get<EstoqueInteligenteDto>('/api/analytics/financeiro/estoque-inteligente', { params: { inicio, fim } }),
  // Snapshot de um período já fechado (dia/semana/mês) — 404 se ainda não foi fechado.
  getFechamento: (tipo: 'Dia' | 'Semana' | 'Mes', inicio: string, fim: string) =>
    api.get<FechamentoPeriodoDto>('/api/analytics/fechamentos', { params: { tipo, inicio, fim } }),
}

// ── Relatórios de vendas por categoria ───────────────────────────────────────

export interface RelatorioProduto {
  nome: string
  quantidadeVendida: number
  totalEmReais: number
}

export interface RelatorioCategoria {
  categoria: string
  emoji: string
  quantidadeVendida: number
  totalEmReais: number
  produtos: RelatorioProduto[]
}

export interface RelatorioVendasDto {
  mes: number
  ano: number
  totalGeralEmReais: number
  totalItensVendidos: number
  porCategoria: RelatorioCategoria[]
}

export interface DevedorDto {
  userId: string
  nome: string
  email: string | null
  whatsApp: string | null
  saldoEmReais: number
  vencido: boolean
  diasAtraso: number
  dataVencimento: string
}

export interface PagamentoMesDto {
  clienteNome: string
  valorEmReais: number
  formaPagamento: string
  observacao: string | null
  createdAt: string
}

export interface RelatorioCrediarioDto {
  mes: number
  ano: number
  totalEmAbertoEmReais: number
  totalVencidoEmReais: number
  qtdAbertos: number
  qtdVencidos: number
  recebidoNoMesEmReais: number
  qtdPagamentosNoMes: number
  devedores: DevedorDto[]
  pagamentosNoMes: PagamentoMesDto[]
}

export const relatorioApi = {
  vendas: (mes: number, ano: number) =>
    api.get<RelatorioVendasDto>('/api/relatorios/vendas', { params: { mes, ano } }),
  crediario: (mes: number, ano: number) =>
    api.get<RelatorioCrediarioDto>('/api/relatorios/crediario', { params: { mes, ano } }),
}

// ── Perfil público ────────────────────────────────────────────────────────────

export interface PublicProfileDto {
  id: string; name: string; profileImageUrl: string | null; memberSince: string
  totalCompras: number
  pointsBalance: number
}

export const publicProfileApi = {
  get: (userId: string) => api.get<PublicProfileDto>(`/api/profile/${userId}`),
}

// ── Reservas (pré-venda) ──────────────────────────────────────────────────────
export const reservationApi = {
  list:      (params?: { status?: string; page?: number; pageSize?: number }) =>
               api.get('/api/reservations', { params }),
  mine:      ()                                    => api.get<MyReservation[]>('/api/reservations/mine'),
  create:    (body: { productId: string; variantId?: string; quantity?: number; notes?: string }) =>
               api.post('/api/reservations', body),
  cancel:    (id: string)                          => api.delete(`/api/reservations/${id}`),
  extend:    (id: string)                          => api.put(`/api/reservations/${id}/extend`),
  homologar: (id: string, body: { mode: 'pdv' | 'comanda'; paymentMethod?: string; comandaId?: string }) =>
               api.post(`/api/reservations/${id}/homologar`, body),
  updateStatus: (id: string, status: string)       => api.put(`/api/reservations/${id}/status`, { status }),
}

// ── Contas a Receber / Pagar ──────────────────────────────────────────────────
export const contasReceberApi = {
  list:      (params?: { type?: string; status?: string; source?: string; search?: string; page?: number }) =>
               api.get('/api/contas-receber', { params }),
  summary:   ()                                    => api.get('/api/contas-receber/summary'),
  create:    (body: { type: string; amount: number; description: string; dueDate?: string; category?: string; supplier?: string; notes?: string }) =>
               api.post('/api/contas-receber', body),
  update:    (id: string, body: Partial<{ description: string; amount: number; dueDate: string; status: string; category: string; supplier: string; notes: string }>) =>
               api.put(`/api/contas-receber/${id}`, body),
  remove:    (id: string)                          => api.delete(`/api/contas-receber/${id}`),
  importOfx: (file: File)                          => {
               const form = new FormData(); form.append('file', file)
               return api.post('/api/contas-receber/import-ofx', form, { headers: { 'Content-Type': 'multipart/form-data' } })
             },
  integracoes:   ()                                => api.get('/api/contas-receber/integracoes'),
  saveIntegracao:(source: string, body: { clientId?: string; clientSecret?: string; cnpj?: string; isActive?: boolean }) =>
                  api.put(`/api/contas-receber/integracoes/${source}`, body),
  sefazStatus:  ()                                 => api.get('/api/contas-receber/sefaz-status'),
}

// ── Fiscal (NFC-e, certificado A1, naturezas de operação) ─────────────────────

export interface FiscalConfigDto {
  cnpj?: string; razaoSocial?: string; inscricaoEstadual?: string
  logradouro?: string; numero?: string; complemento?: string; bairro?: string
  codigoMunicipioIbge?: string; municipio?: string; uf?: string; cep?: string
  cscId?: string; cscConfigurado: boolean
  regimeTributario: string; ambiente: string
  // RTC-001 — perfilIbsCbs é derivado no backend a partir das duas flags.
  excedeuSublimiteSimples?: boolean
  optouRegimeRegularIbsCbs?: boolean
  perfilIbsCbs?: string
  serieNfce: number; proximoNumeroNfce: number
  emailContador?: string
  certificadoConfigurado: boolean
  certificadoValidade?: string
  diasParaVencer?: number
  formasPagamentoAutoEmissao: string[]
  ibptUltimaSincronizacao?: string
  ibptUltimaVersao?: string
  ibptVigenciaInicio?: string
  ibptVigenciaFim?: string
  ibptUltimoErro?: string
}

export interface FiscalSaudeDto {
  status: 'Pronto' | 'RequerAtencao' | 'Bloqueado'
  ambiente: 'Homologacao' | 'Producao'
  checklist: { etapa: string; concluido: boolean }[]
  notas: {
    autorizadas24h: number; rejeitadas24h: number
    pendentesTotal: number; pendenteMaisAntigaDesde?: string
  }
  certificado: { configurado: boolean; certificadoValidade?: string; diasParaVencer?: number; vencido: boolean }
  produtos: { produtosAtivos: number; semNcm: number; produtosPendentes: number; produtosVencidos: number }
  pendencias: { categoria: string; mensagem: string; bloqueia: boolean }[]
  proximaAcao: string
}

export interface IbptStatusDto {
  /** Existe tabela IBPT carregada para a UF desta loja. A tabela é global da
   *  plataforma — nenhuma loja cadastra token. */
  configurado: boolean
  ultimaSincronizacao?: string; ultimaVersao?: string
  vigenciaInicio?: string; vigenciaFim?: string; ultimoErro?: string
  produtosAtivos: number; produtosAutomaticos: number; produtosPendentes: number; produtosVencidos: number
}

export interface IbptSyncResult {
  /** A busca de dado novo no IBPT foi disparada em segundo plano (IBPT-002). */
  buscandoAtualizacao?: boolean
  total: number; atualizados: number; ignoradosManuais: number; falhas: number; erros: string[]
}

/** Resultado da importação do CSV oficial do IBPT (IBPT-002). */
export interface IbptImportacaoResult {
  ncmsImportados: number
  linhasIgnoradas: number
  versao?: string
  vigenciaInicio?: string
  vigenciaFim?: string
  produtosAtualizados: number
  produtosSemTabela: number
}

export interface NaturezaOperacaoDto {
  id: string; descricao: string; cfop: string; csosn?: string
  percentualCreditoIcmsSn?: number
  origemMercadoria: number
  modalidadeBcSt?: number
  percentualMvaSt?: number
  percentualReducaoBcSt?: number
  aliquotaIcmsSt?: number
  aliquotaIcmsProprio?: number
  aliquotaFcpSt?: number
  baseStFixaEmCentavos?: number
  ibsCbsCst: string
  ibsCbsClassTrib: string
  isPadrao: boolean; isActive: boolean
  // Regime normal (Lucro Presumido/Real) — convivem com os campos de CSOSN
  // acima; a emissão escolhe o par certo pelo CRT da loja.
  cst?: string
  percentualReducaoBc?: number
  aliquotaFcp?: number
  baseStRetidaEmCentavos?: number
  valorStRetidoEmCentavos?: number
  cstPis?: string; cstCofins?: string
  aliquotaPis?: number; aliquotaCofins?: number
}

export interface SaveNaturezaFiscalBody {
  descricao: string; cfop: string; csosn?: string; percentualCreditoSn?: number
  origemMercadoria: number; modalidadeBcSt?: number; percentualMvaSt?: number
  percentualReducaoBcSt?: number; aliquotaIcmsSt?: number; aliquotaIcmsProprio?: number
  aliquotaFcpSt?: number; baseStFixaEmCentavos?: number
  ibsCbsCst: string; ibsCbsClassTrib: string; isPadrao: boolean
  cst?: string
  percentualReducaoBc?: number
  aliquotaFcp?: number
  baseStRetidaEmCentavos?: number
  valorStRetidoEmCentavos?: number
  cstPis?: string; cstCofins?: string
  aliquotaPis?: number; aliquotaCofins?: number
}

export interface NotaFiscalDto {
  id: string; origem: string
  comandaId?: string; vendaAvulsaId?: string
  status: string
  valorTotalEmCentavos: number
  serie?: number; numero?: number
  chaveAcesso?: string; protocolo?: string; motivoRejeicao?: string
  emitidoEm?: string; canceladoEm?: string; inutilizadoEm?: string
  erpEstornadoEm?: string; erpEstornoErro?: string
  tentativasReprocessamento: number
  createdAt: string
}

// ── DANFE NFC-e — derivado exclusivamente do XML fiscal ──────────────────────
// Contrato espelha CardGameStore/DTOs/DanfeFiscalDtos.cs. Nenhum campo aqui tem
// fallback para cadastro: o que não veio no XML chega ausente e a tela decide
// como mostrar a ausência.

export interface DanfeEnderecoDto {
  logradouro?: string; numero?: string; complemento?: string; bairro?: string
  municipio?: string; uf?: string; cep?: string
  linha: string
}

export interface DanfeEmitenteDto {
  cnpj?: string; razaoSocial?: string; nomeFantasia?: string
  inscricaoEstadual?: string; endereco: DanfeEnderecoDto
}

export interface DanfeConsumidorDto {
  cpf?: string; cnpj?: string; nome?: string; endereco?: DanfeEnderecoDto
  identificado: boolean
}

export interface DanfeItemDto {
  numero: number
  codigo?: string; descricao?: string; ncm?: string; cfop?: string
  unidadeComercial?: string
  quantidade: number; valorUnitario: number; valorTotal: number; desconto: number
  gtin?: string
  tributosAproximados?: number
}

export interface DanfeTotaisDto {
  quantidadeItens: number
  valorProdutos: number; valorDesconto: number; valorTotal: number
  tributosAproximados?: number
}

export interface DanfePagamentoDto {
  codigoTPag: string; valor: number
  descricaoXPag?: string; bandeira?: string; autorizacao?: string
}

export interface DanfeProtocoloDto {
  numero?: string; dataHora?: string; status?: string; motivo?: string
}

export interface DanfeContingenciaDto { dataHora?: string; justificativa?: string }

/** 1 = Produção, 2 = Homologação. */
export type DanfeAmbiente = 'Producao' | 'Homologacao'
export type DanfeTipoEmissao = 'Normal' | 'ContingenciaOffline' | 'Outra'
export type DanfeSituacao = 'Autorizada' | 'ContingenciaSemProtocolo' | 'Cancelada'

export interface DanfeFiscalDto {
  chaveAcesso?: string
  ambiente: DanfeAmbiente
  tipoEmissao: DanfeTipoEmissao
  situacao: DanfeSituacao
  serie: number; numero: number
  emitidoEm?: string
  naturezaOperacao?: string
  emitente: DanfeEmitenteDto
  consumidor: DanfeConsumidorDto
  itens: DanfeItemDto[]
  totais: DanfeTotaisDto
  pagamentos: DanfePagamentoDto[]
  troco?: number
  protocolo?: DanfeProtocoloDto
  contingencia?: DanfeContingenciaDto
  informacoesComplementares?: string
  qrCodeUrl?: string
  urlConsultaChave?: string
  exigeAvisoSemValorFiscal: boolean
  emContingencia: boolean
}

export const fiscalApi = {
  getSaude:   () => api.get<FiscalSaudeDto>('/api/fiscal/saude'),
  getConfig:  ()                                    => api.get<FiscalConfigDto>('/api/fiscal/config'),
  saveConfig: (body: Partial<{
    cnpj: string; razaoSocial: string; inscricaoEstadual: string
    logradouro: string; numero: string; complemento: string; bairro: string
    codigoMunicipioIbge: string; municipio: string; uf: string; cep: string
    cscId: string; cscToken: string
    regimeTributario: string; ambiente: string; serieNfce: number; emailContador: string
    excedeuSublimiteSimples: boolean; optouRegimeRegularIbsCbs: boolean
    formasPagamentoAutoEmissao: string[]
  }>) => api.put<FiscalConfigDto>('/api/fiscal/config', body),

  getIbptStatus: () => api.get<IbptStatusDto>('/api/fiscal/ibpt/status'),
  sincronizarIbpt: () => api.post<IbptSyncResult>('/api/fiscal/ibpt/sincronizar'),

  /** Importa o TabelaIBPTax<UF><versão>.csv do pacote oficial — não depende da API do IBPT estar no ar. */
  importarTabelaIbpt: (file: File) => {
    const form = new FormData()
    form.append('arquivo', file)
    return api.post<IbptImportacaoResult>('/api/fiscal/ibpt/importar-tabela', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },

  uploadCertificado: (file: File, senha: string) => {
    const form = new FormData()
    form.append('file', file)
    form.append('senha', senha)
    return api.post<{ message: string; validade: string; diasRestantes: number }>(
      '/api/fiscal/certificado', form, { headers: { 'Content-Type': 'multipart/form-data' } })
  },

  listNaturezas:  ()                                => api.get<NaturezaOperacaoDto[]>('/api/fiscal/naturezas-operacao'),
  createNatureza: (body: SaveNaturezaFiscalBody) =>
                   api.post<NaturezaOperacaoDto>('/api/fiscal/naturezas-operacao', body),
  updateNatureza: (id: string, body: SaveNaturezaFiscalBody) =>
                   api.put<NaturezaOperacaoDto>(`/api/fiscal/naturezas-operacao/${id}`, body),
  removeNatureza: (id: string)                      => api.delete(`/api/fiscal/naturezas-operacao/${id}`),

  exportarXmls: (inicio: string, fim: string) =>
    api.get('/api/fiscal/exportar-xmls', { params: { inicio, fim }, responseType: 'blob' }),

  listNotas: (params?: { status?: string; page?: number; pageSize?: number }) =>
    api.get<{ items: NotaFiscalDto[]; total: number; totalPages: number; pendentesCount: number; pendenteMaisAntiga?: string }>('/api/fiscal/notas', { params }),
  reprocessarNota: (id: string) =>
    api.post<{ id: string; status: string; motivoRejeicao?: string }>(`/api/fiscal/notas/${id}/reprocessar`),
  cancelarNota: (id: string, justificativa: string) =>
    api.post<{ id: string; status: string; erpEstornadoEm?: string; erpEstornoErro?: string }>(`/api/fiscal/notas/${id}/cancelar`, { justificativa }),
  inutilizarFaixa: (body: {
    ano: number; serie: number; numeroInicial: number; numeroFinal: number; justificativa: string
  }) => api.post<{
    id: string; ano: number; serie: number; numeroInicial: number; numeroFinal: number
    protocolo: string; inutilizadoEm: string
  }>('/api/fiscal/inutilizacoes', body),
  reprocessarEstornoErp: (id: string) =>
    api.post<{ id: string; erpEstornadoEm?: string; erpEstornoErro?: string }>(`/api/fiscal/notas/${id}/reprocessar-estorno-erp`),
  obterCupom: (id: string) => api.get<DanfeFiscalDto>(`/api/fiscal/notas/${id}/cupom`),

  // CON-002 — pendências fiscais reconciliadas do estado real
  listAlertas: (incluirResolvidos = false) =>
    api.get<PainelAlertasFiscaisDto>('/api/fiscal/alertas', { params: { incluirResolvidos } }),
  sincronizarAlertas: () =>
    api.post<PainelAlertasFiscaisDto>('/api/fiscal/alertas/sincronizar'),
  assumirAlerta: (id: string) =>
    api.post<{ id: string; responsavelUserId: string; responsavelDefinidoEm?: string }>(
      `/api/fiscal/alertas/${id}/assumir`),
  liberarAlerta: (id: string) =>
    api.delete<{ id: string; responsavelUserId: string | null }>(`/api/fiscal/alertas/${id}/responsavel`),
  resolverAlerta: (id: string, observacao: string) =>
    api.post<{ id: string; resolvidoEm: string; resolucaoObservacao: string }>(
      `/api/fiscal/alertas/${id}/resolver`, { observacao }),

  emitirNotaComanda: (comandaId: string) =>
    api.post<{ id: string; status: string; motivoRejeicao?: string }>(`/api/fiscal/emitir/comanda/${comandaId}`),
  emitirNotaVendaAvulsa: (vendaId: string) =>
    api.post<{ id: string; status: string; motivoRejeicao?: string }>(`/api/fiscal/emitir/venda-avulsa/${vendaId}`),

  convidarContador: (email: string) =>
    api.post<{ message: string; invitationPath: string | null }>('/api/fiscal/contador/convidar', { email }),
  listSolicitacoesContador: () =>
    api.get<SolicitacaoContadorDto[]>('/api/fiscal/contador/solicitacoes'),
  aprovarSolicitacaoContador: (linkId: string) =>
    api.post<{ message: string }>(`/api/fiscal/contador/solicitacoes/${linkId}/aprovar`),
  recusarSolicitacaoContador: (linkId: string) =>
    api.post<{ message: string }>(`/api/fiscal/contador/solicitacoes/${linkId}/recusar`),
  listAvisosContador: () =>
    api.get<AvisoContadorDto[]>('/api/fiscal/contador/avisos'),
  postAvisoContador: (mensagem: string, linkId?: string) =>
    api.post<{ message: string }>('/api/fiscal/contador/avisos', { mensagem, linkId }),
}

export interface MinhaNotaDto {
  id: string; status: string; valorTotalEmCentavos: number
  emitidoEm?: string; createdAt: string
}

export const minhasNotasApi = {
  list: () => api.get<MinhaNotaDto[]>('/api/minhas-notas'),
  obterCupom: (id: string) => api.get<DanfeFiscalDto>(`/api/minhas-notas/${id}/cupom`),
}

// ── Portal do contador (cross-tenant — uma conta, vários clientes) ────────────

export interface ContadorClienteDto {
  tenantId: string; slug: string; status: 'Pending' | 'Approved'
  certificadoValidade?: string; ultimaNotaEm?: string
}

export interface AvisoContadorDto {
  id: string; autor: 'Contador' | 'Lojista'; mensagem: string; createdAt: string
}

export interface ContadorNotaDto {
  id: string; origem: string; status: string
  valorTotalEmCentavos: number
  serie?: number; numero?: number; chaveAcesso?: string
  emitidoEm?: string; canceladoEm?: string; createdAt: string
}

export interface ContadorNotaRecebidaDto {
  id: string; chaveAcesso: string; emitenteCnpj?: string; emitenteNome?: string
  valor: number; dataEmissao?: string; status: string; situacao: number
  contasGeradas: number; estoqueRecebidoEm?: string; itensEstoqueRecebidos: number; erro?: string
}

export interface ContadorConfigDto {
  cnpj?: string; razaoSocial?: string; inscricaoEstadual?: string
  logradouro?: string; numero?: string; complemento?: string; bairro?: string
  codigoMunicipioIbge?: string; municipio?: string; uf?: string; cep?: string
  regimeTributario: string
  // RTC-001 — perfilIbsCbs é derivado no backend a partir das duas flags.
  excedeuSublimiteSimples?: boolean
  optouRegimeRegularIbsCbs?: boolean
  perfilIbsCbs?: string
  ambiente: string
  serieNfce: number; proximoNumeroNfce: number
  emailContador?: string
  cscConfigurado: boolean; cscId?: string
  certificadoConfigurado: boolean; certificadoValidade?: string; diasParaVencer?: number
  formasPagamentoAutoEmissao: string[]
  ibptUltimaSincronizacao?: string; ibptUltimaVersao?: string; ibptUltimoErro?: string
  // Parâmetros de apuração (comparativo Simples x Presumido)
  anexoSimples: string
  folhaPagamento12mEmCentavos: number
  folhaPagamentoMensalEmCentavos: number
  percentualPresuncaoIrpj: number
  percentualPresuncaoCsll: number
  aliquotaIcmsPercentual: number
  aliquotaIssPercentual: number
}

/** Update parcial — campo omitido mantém o valor atual (mesmo contrato do /admin/fiscal). */
export interface ContadorConfigUpdate {
  cnpj?: string; razaoSocial?: string; inscricaoEstadual?: string
  logradouro?: string; numero?: string; complemento?: string; bairro?: string
  codigoMunicipioIbge?: string; municipio?: string; uf?: string; cep?: string
  regimeTributario?: string
  // RTC-001 — quem sabe destas duas é o contador, por isso elas também são
  // editáveis pelo portal dele.
  excedeuSublimiteSimples?: boolean
  optouRegimeRegularIbsCbs?: boolean
  ambiente?: string
  serieNfce?: number; emailContador?: string
  cscId?: string; cscToken?: string
  anexoSimples?: string
  folhaPagamento12mEmCentavos?: number
  folhaPagamentoMensalEmCentavos?: number
  percentualPresuncaoIrpj?: number
  percentualPresuncaoCsll?: number
  aliquotaIcmsPercentual?: number
  aliquotaIssPercentual?: number
}

export interface ReceitaMensalDto {
  ano: number; mes: number; competencia: string; receitaBruta: number
}

export interface TributoLinhaDto {
  tributo: string; base: number; aliquota: number; valor: number; observacao?: string
}

export interface ApuracaoTributariaDto {
  periodoInicio: string; periodoFim: string; mesesNoPeriodo: number
  receitaBrutaPeriodo: number
  rbt12: number; rbt12Parcial: boolean; mesesComReceita: number
  historicoReceita: ReceitaMensalDto[]
  folhaPagamento12m: number; folhaPagamentoMensal: number
  simples: {
    anexoConfigurado: string; anexoAplicado: string; fatorR?: number
    faixa: number; aliquotaNominal: number; parcelaDeduzir: number
    aliquotaEfetiva: number; valorDas: number
    excedeuLimite: boolean; excedeuSublimite: boolean
    linhas: TributoLinhaDto[]
  }
  presumido: {
    baseIrpj: number; irpj: number; adicionalIrpj: number
    baseCsll: number; csll: number; pis: number; cofins: number
    icms: number; iss: number; inssPatronal: number
    total: number; aliquotaEfetiva: number
    linhas: TributoLinhaDto[]
  }
  regimeMaisEconomico: string; economia: number; regimeAtual: string
  alertas: string[]
}

// ── Conciliação fiscal (CON-001) ─────────────────────────────────────────────
// Parte das VENDAS e procura o documento de cada uma — por isso enxerga a venda
// fechada sem nota, que nenhum relatório baseado em NotaFiscalEmitida mostra.

export type SituacaoFiscalVenda =
  | 'Autorizada' | 'EmContingencia' | 'Pendente' | 'Rejeitada'
  | 'NotaCancelada' | 'SemDocumento' | 'VendaCancelada'

export interface VendaConciliadaDto {
  vendaId: string
  origem: string
  ocorridaEm: string
  valorVenda: number
  situacao: SituacaoFiscalVenda
  notaId?: string
  serie?: number
  numero?: number
  chaveAcesso?: string
  valorNota?: number
  motivoRejeicao?: string
  valorDivergente: boolean
  exigeAtencao: boolean
}

export interface ConciliacaoResumoDto { quantidade: number; valor: number }

export interface ConciliacaoFiscalDto {
  periodoInicio: string
  periodoFim: string
  totalVendas: number
  valorTotalVendas: number
  porSituacao: Record<string, ConciliacaoResumoDto>
  pendencias: VendaConciliadaDto[]
  vendas: VendaConciliadaDto[]
  quantidadePendencias: number
  valorSemDocumento: number
}

// ── Alertas fiscais (CON-002) ────────────────────────────────────────────────
// Pendências reconciliadas do estado real a cada ciclo: o que está aberto aqui
// existe agora. Um alerta só some sozinho quando a condição some.

export type TipoAlertaFiscal =
  | 'ResultadoIncerto' | 'ContingenciaPendente' | 'NotaRejeitada'
  | 'VendaSemDocumento' | 'LacunaNumeracao' | 'ExportacaoMensalPendente'

export type SeveridadeAlertaFiscal = 'Critica' | 'Alta' | 'Media'

export interface AlertaFiscalDto {
  id: string
  tipo: TipoAlertaFiscal
  severidade: SeveridadeAlertaFiscal
  titulo: string
  detalhe: string
  link?: string
  notaFiscalId?: string
  ocorridoEm: string
  detectadoEm: string
  atualizadoEm: string
  ocorrencias: number
  responsavelUserId?: string
  responsavelNome?: string
  responsavelDefinidoEm?: string
  resolvidoEm?: string
  resolvidoPorNome?: string
  resolucaoObservacao?: string
  resolvidoAutomaticamente: boolean
  reabertoEm?: string
  reaberturas: number
  estaAberto: boolean
  idadeEmHoras: number
}

export interface PainelAlertasFiscaisDto {
  alertas: AlertaFiscalDto[]
  totalAbertos: number
  criticos: number
  altos: number
  medios: number
  semResponsavel: number
  maisAntigoOcorridoEm?: string
}

export interface FechamentoMensalDto {
  id: string; ano: number; mes: number; competencia: string
  periodoInicio: string; periodoFim: string
  receitaBruta: number; deducoes: number; impostosSobreVendas: number
  receitaLiquida: number; custoMercadoriaVendida: number; despesasOperacionais: number
  resultadoOperacional: number; resultadoLiquido: number
  notasAutorizadas: number; notasCanceladas: number; valorNotasAutorizadas: number
  notasEntrada: number; valorNotasEntrada: number
  regimeApurado: string; impostoApurado: number; aliquotaEfetiva: number
  observacao?: string; fechadoPorNome?: string; fechadoEm: string
}

export interface ContadorProdutoDto {
  id: string; name: string; category: string; barcode?: string
  stockQuantity: number; isActive: boolean
  ncm?: string; cest?: string
  percentualTributosFederais?: number; percentualTributosEstaduais?: number
  percentualTributosMunicipais?: number; fonteTributos?: string
  tributosAtualizadosEm?: string
  ncmNotaEntrada?: string; ncmOrigemChave?: string; ncmOrigemEmitente?: string
  ncmOrigemData?: string; ncmOrigemItem?: number; ncmOrigemConfere?: boolean
}

export interface SolicitacaoContadorDto {
  linkId: string; name: string; email: string
  status: 'Pending' | 'Approved'; createdAt: string
}

export const contadorApi = {
  listClientes: () => api.get<ContadorClienteDto[]>('/api/contador-portal/clientes'),
  solicitarAcesso: (tenantSlug: string) =>
    api.post<{ message: string }>('/api/contador-portal/solicitar-acesso', { tenantSlug }),
  listNotas: (tenantId: string, params?: { inicio?: string; fim?: string; status?: string; page?: number; pageSize?: number }) =>
    api.get<{ items: ContadorNotaDto[]; total: number; totalPages: number }>(`/api/contador-portal/clientes/${tenantId}/notas`, { params }),
  listNotasRecebidas: (tenantId: string, params?: { inicio?: string; fim?: string }) =>
    api.get<ContadorNotaRecebidaDto[]>(`/api/contador-portal/clientes/${tenantId}/notas-recebidas`, { params }),
  getDre: (tenantId: string, inicio: string, fim: string) =>
    api.get<FinanceiroDto>(`/api/contador-portal/clientes/${tenantId}/dre`, { params: { inicio, fim } }),
  exportarXmls: (tenantId: string, inicio: string, fim: string) =>
    api.get(`/api/contador-portal/clientes/${tenantId}/exportar-xmls`, { params: { inicio, fim }, responseType: 'blob' }),
  getConfig: (tenantId: string) => api.get<ContadorConfigDto>(`/api/contador-portal/clientes/${tenantId}/config`),
  updateConfig: (tenantId: string, data: ContadorConfigUpdate) =>
    api.put<ContadorConfigDto>(`/api/contador-portal/clientes/${tenantId}/config`, data),
  uploadCertificado: (tenantId: string, file: File, senha: string) => {
    const form = new FormData()
    form.append('file', file)
    form.append('senha', senha)
    return api.post<{ message: string; validade: string; diasRestantes: number }>(
      `/api/contador-portal/clientes/${tenantId}/certificado`, form,
      { headers: { 'Content-Type': 'multipart/form-data' } })
  },
  getApuracao: (tenantId: string, inicio: string, fim: string) =>
    api.get<ApuracaoTributariaDto>(`/api/contador-portal/clientes/${tenantId}/apuracao`, { params: { inicio, fim } }),
  getConciliacao: (tenantId: string, inicio: string, fim: string) =>
    api.get<ConciliacaoFiscalDto>(`/api/contador-portal/clientes/${tenantId}/conciliacao`, { params: { inicio, fim } }),
  listFechamentos: (tenantId: string) =>
    api.get<FechamentoMensalDto[]>(`/api/contador-portal/clientes/${tenantId}/fechamentos`),
  fecharCompetencia: (tenantId: string, data: { ano: number; mes: number; observacao?: string }) =>
    api.post<FechamentoMensalDto>(`/api/contador-portal/clientes/${tenantId}/fechamentos`, data),
  reabrirCompetencia: (tenantId: string, fechamentoId: string) =>
    api.delete<{ message: string }>(`/api/contador-portal/clientes/${tenantId}/fechamentos/${fechamentoId}`),
  baixarPacoteMensal: (tenantId: string, ano: number, mes: number) =>
    api.get(`/api/contador-portal/clientes/${tenantId}/pacote-mensal`, { params: { ano, mes }, responseType: 'blob' }),
  listProdutos: (tenantId: string) => api.get<ContadorProdutoDto[]>(`/api/contador-portal/clientes/${tenantId}/produtos`),
  updateProdutoFiscal: (tenantId: string, produtoId: string, data: {
    ncm: string | null; cest: string | null
    percentualTributosFederais: number | null; percentualTributosEstaduais: number | null
    percentualTributosMunicipais: number | null; fonteTributos: string | null
  }) => api.put<{ message: string }>(`/api/contador-portal/clientes/${tenantId}/produtos/${produtoId}/fiscal`, data),
  listAvisos: (tenantId: string) => api.get<AvisoContadorDto[]>(`/api/contador-portal/clientes/${tenantId}/avisos`),
  postAviso: (tenantId: string, mensagem: string) =>
    api.post<{ message: string }>(`/api/contador-portal/clientes/${tenantId}/avisos`, { mensagem }),
}

// ── Personalização do site (nome, textos, cores da landing) ───────────────────

export interface SiteConfigDto {
  siteName: string
  heroSubtitle: string
  addressLine: string
  contactPersonName: string
  whatsappNumber: string
  contactEmail: string
  logoUrl?: string | null
  faviconUrl?: string | null
  pwaIconUrl?: string | null
  adminIconUrl?: string | null
  navTorneiosLabel: string
  navProdutosLabel: string
  navMercadoLabel: string
  navPontosLabel: string
  ctaVerEventosLabel: string
  ctaVerTorneiosLabel: string
  ctaVerProdutosLabel: string
  torneiosEyebrow: string
  torneiosTitle: string
  produtosEyebrow: string
  produtosTitle: string
  pontosEyebrow: string
  pontosTitle: string
  pontosParagraph: string
  pontosFidelidadeAtivo: boolean
  colorPrimary: string
  colorAccent: string
  colorNavy: string
  colorBackground: string
  colorCard: string
  /** Módulos pagos habilitados pro tenant atual (ex: "fiscal") — "carona" no fetch
   * de SiteConfig pra evitar round-trip novo, não é config de site de verdade. */
  enabledModules: string[]
}

export const siteConfigApi = {
  get:  () => api.get<SiteConfigDto>('/api/site-config'),
  save: (body: Partial<SiteConfigDto>) => api.put<SiteConfigDto>('/api/site-config', body),
}

// ── SMTP próprio do tenant (opcional, cai pro global se não configurado) ──────

export interface EmailConfigDto {
  smtpHost?: string | null
  smtpPort?: number | null
  smtpUsername?: string | null
  fromName?: string | null
  isActive: boolean
  hasPassword: boolean
}

export interface SaveEmailConfigRequest {
  smtpHost?: string
  smtpPort?: number
  smtpUsername?: string
  smtpPassword?: string
  fromName?: string
  isActive?: boolean
}

export const emailConfigApi = {
  get:  () => api.get<EmailConfigDto>('/api/email-config'),
  save: (body: SaveEmailConfigRequest) => api.put<EmailConfigDto>('/api/email-config', body),
}

// ── Chave própria do Gemini (BYOK) pro tenant (opcional, cai pra global se não configurado) ──

export interface AiConfigDto {
  isActive: boolean
  hasKey: boolean
}

export interface SaveAiConfigRequest {
  geminiApiKey?: string
  isActive?: boolean
}

export const aiConfigApi = {
  get:  () => api.get<AiConfigDto>('/api/ai-config'),
  save: (body: SaveAiConfigRequest) => api.put<AiConfigDto>('/api/ai-config', body),
}

// ── Premissas gerenciais persistentes do financeiro ─────────────────────────

export interface FinancialConfigDto {
  cardFeePercent: number
  commissionPercent: number
  freightPercent: number
  expectedDailyNetCash: number
  minimumCashReserve: number
  updatedAt: string
}

export type SaveFinancialConfigRequest = Omit<FinancialConfigDto, 'updatedAt'>

export const financialConfigApi = {
  get: () => api.get<FinancialConfigDto>('/api/financial-config'),
  save: (body: SaveFinancialConfigRequest) => api.put<FinancialConfigDto>('/api/financial-config', body),
}

// ── Diretório público de lojas (site institucional) ──────────────────────────

export interface PublicTenantDto {
  slug: string
  displayName: string
  logoUrl: string | null
}

export const publicDirectoryApi = {
  listTenants: () => api.get<PublicTenantDto[]>('/api/public/tenants'),
}

export interface PublicAssistantResponse {
  reply: string
  marketingWhatsappUrl: string
}

export const publicAssistantApi = {
  ask: (message: string) => api.post<PublicAssistantResponse>('/api/public/assistant', { message }),
}

// ── Notificações in-app ───────────────────────────────────────────────────────

export interface AppNotification {
  id: string; title: string; body: string; link?: string; imageUrl?: string
  createdAt: string; readAt?: string; isRead: boolean
}

export const notificationsApi = {
  list:       () => api.get<AppNotification[]>('/api/notifications'),
  unreadCount:() => api.get<{ count: number }>('/api/notifications/unread-count'),
  markRead:   (id: string) => api.patch(`/api/notifications/${id}/read`),
  markAllRead:() => api.patch('/api/notifications/read-all'),
  remove:     (id: string) => api.delete(`/api/notifications/${id}`),
}

// ── Mensageria (admin) ────────────────────────────────────────────────────────

export interface MensageriaClient {
  id: string; name: string; email?: string; whatsApp?: string; pointsBalance: number
}

export interface MensageriaSegment { id: string; label: string }

export const mensageriaApi = {
  clients:  () => api.get<MensageriaClient[]>('/api/admin/mensageria/clients'),
  segments: () => api.get<MensageriaSegment[]>('/api/admin/mensageria/segments'),
  send:     (body: {
    title: string; body: string; link?: string; imageUrl?: string
    channel: 'inapp' | 'email' | 'both'
    segment?: string; userIds?: string[]
  }) => api.post<{ message: string; inApp: number; emails: number; total: number }>('/api/admin/mensageria/send', body),
}

// ── Push notifications (browser) ──────────────────────────────────────────────

export const pushApi = {
  publicKey:   () => api.get<{ publicKey: string }>('/api/push/vapid-public-key'),
  subscribe:   (sub: { endpoint: string; p256dh: string; auth: string }) =>
                 api.post('/api/push/subscribe', sub),
  unsubscribe: (endpoint: string) =>
                 api.delete('/api/push/subscribe', { data: { endpoint } }),
}

// ── Eventos (gestão de eventos + cobrança de entrada) ─────────────────────────

export type EventoStatus = 'Planejado' | 'EmAndamento' | 'Concluido' | 'Cancelado'

export interface EventoDto {
  id: string; nome: string; descricao: string | null; dataEvento: string
  precoEntradaInCents: number; capacidadeMaxima: number | null; status: EventoStatus
  entradasVendidas: number; entradasCheckIn: number; faturamentoInCents: number
  createdAt: string
}

export interface EventoEntradaDto {
  id: string; nomeCliente: string; userId: string | null
  formaPagamento: string; valorPagoInCents: number
  checkInEm: string | null; canceladaEm: string | null
  vendidaPorAdminNome: string; createdAt: string
}

export interface SaveEventoRequest {
  nome: string; descricao?: string; dataEvento: string
  precoEntradaInCents: number; capacidadeMaxima?: number | null
}

export const eventosApi = {
  list: (status?: EventoStatus) =>
    api.get<EventoDto[]>('/api/eventos', { params: status ? { status } : undefined }),
  create: (body: SaveEventoRequest) =>
    api.post<EventoDto>('/api/eventos', body),
  update: (id: string, body: SaveEventoRequest & { status: EventoStatus }) =>
    api.put<EventoDto>(`/api/eventos/${id}`, body),
  cancel: (id: string) =>
    api.delete(`/api/eventos/${id}`),
  listEntradas: (eventoId: string) =>
    api.get<EventoEntradaDto[]>(`/api/eventos/${eventoId}/entradas`),
  venderEntrada: (eventoId: string, body: { nomeCliente: string; formaPagamento: string; userId?: string; valorPagoInCents?: number }) =>
    api.post<EventoEntradaDto>(`/api/eventos/${eventoId}/entradas`, body),
  checkIn: (eventoId: string, entradaId: string) =>
    api.post<EventoEntradaDto>(`/api/eventos/${eventoId}/entradas/${entradaId}/checkin`),
  cancelarEntrada: (eventoId: string, entradaId: string) =>
    api.delete(`/api/eventos/${eventoId}/entradas/${entradaId}`),
}

// ── Restaurante (módulo opcional por tenant) ────────────────────────────────

export interface RestaurantProductionAreaDto {
  id: string
  name: string
  description: string | null
  color: string
  displayOrder: number
  isActive: boolean
}

export type RestaurantProductionStatus = 'Recebido' | 'Preparando' | 'Pronto' | 'Servido'

export interface RestaurantProductionItemDto {
  comandaId: string
  tableIdentifier: string | null
  userName: string
  itemId: string
  itemName: string
  quantity: number
  productionAreaId: string
  productionAreaName: string
  status: RestaurantProductionStatus
  addedAt: string
  productionStartedAt: string | null
  productionReadyAt: string | null
  productionServedAt: string | null
  comandaNotes: string | null
}

export interface RestaurantProductMappingDto {
  id: string
  name: string
  category: string
  productionAreaId: string | null
}

export interface SaveRestaurantProductionAreaRequest {
  name: string
  description?: string | null
  color: string
  displayOrder: number
}

export const restaurantApi = {
  /// Tokens que entram na URL de cada QR Code de mesa. Mapa { nomeDaMesa: token }.
  mesaQrTokens: (mesas: string[]) =>
    api.get<Record<string, string>>('/api/restaurante/mesas/qr-tokens', {
      params: { mesa: mesas },
      // Sem isto o axios manda `mesa[]=1&mesa[]=2` e o binder do ASP.NET não
      // preenche o string[]; o formato repetido `mesa=1&mesa=2` é o que ele lê.
      paramsSerializer: { indexes: null },
    }),
  listProductionAreas: (includeInactive = false) =>
    api.get<RestaurantProductionAreaDto[]>('/api/restaurante/areas-producao', { params: { includeInactive } }),
  createProductionArea: (body: SaveRestaurantProductionAreaRequest) =>
    api.post<RestaurantProductionAreaDto>('/api/restaurante/areas-producao', body),
  updateProductionArea: (id: string, body: SaveRestaurantProductionAreaRequest) =>
    api.put<RestaurantProductionAreaDto>(`/api/restaurante/areas-producao/${id}`, body),
  deactivateProductionArea: (id: string) =>
    api.delete(`/api/restaurante/areas-producao/${id}`),
  reactivateProductionArea: (id: string) =>
    api.post<RestaurantProductionAreaDto>(`/api/restaurante/areas-producao/${id}/reativar`),
  listProductMappings: () =>
    api.get<RestaurantProductMappingDto[]>('/api/restaurante/produtos'),
  assignProductArea: (productId: string, productionAreaId: string | null) =>
    api.put(`/api/restaurante/produtos/${productId}/area-producao`, { productionAreaId }),
  listProductionQueue: (productionAreaId?: string) =>
    api.get<RestaurantProductionItemDto[]>('/api/restaurante/fila-producao', { params: productionAreaId ? { productionAreaId } : undefined }),
  updateProductionStatus: (comandaId: string, itemId: string, status: RestaurantProductionStatus) =>
    api.put<RestaurantProductionItemDto>(`/api/restaurante/comandas/${comandaId}/itens/${itemId}/status-producao`, { status }),
}

// ── Assinatura da própria loja (RB-01) ───────────────────────────────────────
// Espelho reduzido do billing da plataforma: aqui a loja só enxerga a si mesma.
// O tenant nunca vai no corpo nem na rota — o backend resolve pelo token.

export interface FaturaDto {
  id: string
  tipo: string
  valor: number
  competencia: string
  vencimento: string
  pagoEm?: string | null
  vencida: boolean
  linkDePagamento?: string | null
  desconto: number
  descricaoDesconto?: string | null
  parcela?: number | null
  totalParcelas?: number | null
}

export interface AssinaturaDto {
  plano: string
  mensalidade: number
  situacao: string
  statusPagamento: string
  cnpj?: string | null
  emailDeFaturamento?: string | null
  dadosCompletos: boolean
  faturas: FaturaDto[]
}

export const assinaturaApi = {
  obter: () => api.get<AssinaturaDto>('/api/assinatura'),
  salvarFaturamento: (body: { documento: string; email: string }) =>
    api.put<AssinaturaDto>('/api/assinatura/faturamento', body),
}
