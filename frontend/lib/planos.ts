// =============================================================================
// planos.ts — O catálogo de planos, em UM lugar só.
//
// Antes existiam dois, e eles divergiram: o site institucional vendia
// nomes comerciais e preços diferentes dos presets do painel. O resultado em produção foi loja
// cadastrada como plano "Mar" com mensalidade zero — o financeiro da
// plataforma calcula MRR a partir de MonthlyPrice, então esse tenant
// simplesmente não existia na receita.
//
// Aqui é a fonte única: o que o site promete é o que o painel cobra. Mudou
// preço? Muda neste arquivo e os dois lugares acompanham.
// =============================================================================

export interface Plano {
  nome: string
  /** Mensalidade em reais. */
  preco: number
  publico: string
  destaque: boolean
  /** Implantação de tabela, cobrada uma vez. Zero em todos os planos desde
   *  2026-09-11: a loja nasce pelo site, criada pelo próprio lojista, sem taxa.
   *  Quando uma loja específica tiver implantação (migração assistida,
   *  treinamento), o valor é definido no painel da plataforma, loja a loja — não
   *  aqui. O campo continua existindo porque o simulador de parceiros e
   *  TabelaPrecosSincronizadaTests leem dele. */
  taxaImplantacao: number
  /** Texto do limite de usuários, pro site. */
  usuarios: string
  /** Limite real gravado no Tenant.MaxUsers — null = ilimitado. */
  maxUsers: number | null
  /** Módulos que o plano libera (valores de TENANT_MODULES em api.ts). */
  modules: string[]
  inclui: string[]
}

// Toda loja nasce no modo simples (só `estoque`). O resto é ligado loja a loja no
// painel da plataforma, quando o cliente pedir — por isso o texto diz "a pedido".
export const PLANOS: Plano[] = [
  {
    nome: 'Lagoa',
    preco: 129,
    publico: 'Pra loja que quer sair da planilha e do caderno.',
    destaque: false,
    taxaImplantacao: 0,
    usuarios: '2 usuários no painel',
    maxUsers: 2,
    modules: ['estoque'],
    inclui: [
      'PDV e comanda',
      'Controle de estoque com variantes',
      'Vitrine própria com subdomínio seu',
      'App instalável no celular (PWA), com sua marca',
      'Relatórios básicos de venda',
    ],
  },
  {
    nome: 'Rio',
    preco: 269,
    publico: 'A operação que já vende todo dia e precisa de controle.',
    destaque: true,
    taxaImplantacao: 0,
    usuarios: '6 usuários no painel',
    maxUsers: 6,
    modules: ['estoque'],
    inclui: [
      'Tudo do Lagoa',
      'Crediário e contas a receber',
      'Financeiro completo, com fechamento de caixa',
      'Perfis de acesso por funcionário',
      'Módulo restaurante, ativado a pedido',
    ],
  },
  {
    nome: 'Mar',
    preco: 487,
    publico: 'Pra quem tem mais de um ponto ou quer automatizar.',
    destaque: false,
    taxaImplantacao: 0,
    usuarios: 'Usuários ilimitados',
    maxUsers: null,
    modules: ['estoque'],
    inclui: [
      'Tudo do Rio',
      'Domínio próprio (suamarca.com.br)',
      'Assistente de IA, eventos e pré-vendas, ativados a pedido',
      'Prioridade no suporte',
    ],
  },
]

/** Nome usado quando o preço foi negociado fora da tabela. Existe porque venda
 *  B2B tem exceção — mas ela vira uma escolha explícita, não o efeito colateral
 *  de alguém digitar qualquer coisa num campo de texto livre. */
export const PLANO_PERSONALIZADO = 'Personalizado'

export const acharPlano = (nome: string | null | undefined) =>
  PLANOS.find(p => p.nome.toLowerCase() === (nome ?? '').trim().toLowerCase())

export const formatarReais = (valor: number) =>
  valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 0, maximumFractionDigits: 2 })

/** Igual ao acima, mas sempre com os centavos.
 *
 *  `formatarReais` omite as casas decimais para que a tabela de planos mostre
 *  "R$ 129" e não "R$ 129,00" — o que é certo para preço redondo de tabela e
 *  errado para valor calculado: 30% de R$ 538 saía como "R$ 484,2", que não é
 *  como se escreve dinheiro em lugar nenhum. Use este nas contas. */
export const formatarReaisExato = (valor: number) =>
  valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 2, maximumFractionDigits: 2 })
