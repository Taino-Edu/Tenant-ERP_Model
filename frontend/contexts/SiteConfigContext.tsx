'use client'

import { createContext, useContext, useState, useEffect, ReactNode } from 'react'
import { siteConfigApi, SiteConfigDto } from '@/lib/api'

// Espelha os defaults do backend (SiteConfig.cs) — usado até a config real
// carregar, e como base pra qualquer tenant que não tenha personalizado nada.
export const DEFAULT_SITE_CONFIG: SiteConfigDto = {
  siteName: 'Octus',
  heroSubtitle: 'Produtos e a melhor experiência de atendimento da região. Acumule pontos e compre direto na mesa.',
  addressLine: 'Brasil — SP',
  contactPersonName: 'Atendimento',
  whatsappNumber: '',
  contactEmail: '3esysten@gmail.com',
  logoUrl: null,
  faviconUrl: null,
  pwaIconUrl: null,
  adminIconUrl: null,
  navTorneiosLabel: '',
  navProdutosLabel: 'Produtos',
  navMercadoLabel: '',
  navPontosLabel: 'Pontos',
  ctaVerEventosLabel: '',
  ctaVerTorneiosLabel: '',
  ctaVerProdutosLabel: 'Ver Produtos',
  torneiosEyebrow: '',
  torneiosTitle: '',
  produtosEyebrow: 'Vitrine',
  produtosTitle: 'Em Destaque',
  pontosEyebrow: 'Programa de Fidelidade',
  pontosTitle: 'Ganhe pontos a cada visita',
  pontosParagraph: 'Acumule pontos nas suas compras e troque por descontos. Só com CPF e WhatsApp — nada de senha ou aplicativo.',
  pontosFidelidadeAtivo: true,
  colorPrimary: '#3EC2F2',
  colorAccent: '#FFE45E',
  colorNavy: '#0C3D5A',
  colorBackground: '#EBF7FD',
  colorCard: '#FFFFFF',
  // Modo simples até o fetch real responder: começar com um módulo que a loja não
  // tem faz o menu piscar e dispara chamadas que a API recusa com 403.
  enabledModules: ['estoque'],
}

interface SiteConfigContextValue {
  site:    SiteConfigDto
  loading: boolean
  /** A API respondeu que a loja está suspensa. O login e o painel usam isto
   *  para levar o dono direto à Assinatura, a única tela que ainda responde. */
  suspensa: boolean
}

const SiteConfigContext = createContext<SiteConfigContextValue | null>(null)

export function SiteConfigProvider({ children }: { children: ReactNode }) {
  const [site,    setSite]    = useState<SiteConfigDto>(DEFAULT_SITE_CONFIG)
  const [loading, setLoading] = useState(true)
  const [suspensa, setSuspensa] = useState(false)

  useEffect(() => {
    siteConfigApi.get()
      .then(({ data }: { data: SiteConfigDto }) => setSite(data))
      .catch((err: unknown) => {
        // TenantResolutionMiddleware já bloqueia TODA chamada de API com 403
        // pra tenant suspenso e com 404 pra subdomínio inexistente — em vez de
        // deixar a página carregar com o DEFAULT_SITE_CONFIG (a marca Octus
        // genérica e vazia, que confunde o visitante), redireciona pra uma tela
        // clara. Não mexe no painel /admin (o lojista já sabe do status por
        // /plataforma, e mandar ele pra uma tela de cliente seria confuso).
        const response = (err as { response?: { status?: number; data?: { errorCode?: string } } })?.response
        const status = response?.status
        if (status === 403 && response?.data?.errorCode === 'tenant_suspended') setSuspensa(true)
        if (typeof window !== 'undefined' && (status === 403 || status === 404)) {
          const destino = status === 404 ? '/loja-nao-encontrada' : '/loja-suspensa'
          const path = window.location.pathname
          // /login fica: é por ele que o dono entra para pagar a loja suspensa.
          if (!path.startsWith('/admin') && !(status === 403 && path === '/login') && path !== destino) {
            window.location.href = destino
          }
        }
      })
      .finally(() => setLoading(false))
  }, [])

  return (
    <SiteConfigContext.Provider value={{ site, loading, suspensa }}>
      {children}
    </SiteConfigContext.Provider>
  )
}

/** Nome/contato/endereço/logo da loja atual — busca única cacheada no provider raiz. */
export function useSiteConfig() {
  const ctx = useContext(SiteConfigContext)
  if (!ctx) throw new Error('useSiteConfig must be used inside SiteConfigProvider')
  return ctx
}
