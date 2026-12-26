import { expect, test } from '@playwright/test'
import { DEFAULT_SITE_CONFIG } from '../contexts/SiteConfigContext'

// Loja sem o módulo fiscal recebe 403 em /api/fiscal/*. A tela de produtos já
// ficou vazia por causa disso: a lista esperava a resposta fiscal junto.
test('com o fiscal desligado, produtos carregam e o cadastro não pede dados fiscais', async ({ page }) => {
  const chamadasFiscais: string[] = []
  await page.context().addCookies([
    { name: 'userRole', value: 'Admin', url: 'http://localhost' },
    { name: 'userName', value: 'Teste', url: 'http://localhost' },
    { name: 'userId', value: '00000000-0000-0000-0000-000000000001', url: 'http://localhost' },
  ])
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

    if (path.startsWith('/api/fiscal')) {
      chamadasFiscais.push(path)
      return json({ message: 'Módulo desligado' }, 403)
    }
    if (path.endsWith('/site-config')) return json({ ...DEFAULT_SITE_CONFIG, enabledModules: ['estoque'] })
    if (path.endsWith('/notifications/unread-count')) return json({ count: 0 })
    if (/^\/api\/product\/admin/i.test(path)) return json([{
      id: '00000000-0000-0000-0000-0000000000aa', name: 'Camiseta básica', category: 'Geral',
      priceInCents: 4990, costPriceInCents: 0, stockQuantity: 9, minimumStock: 5,
      isLowStock: false, isActive: true, hasVariants: false,
    }])
    return json([])
  })

  await page.goto('/admin/estoque')
  await expect(page.getByText('Camiseta básica').first()).toBeVisible()

  await page.getByRole('button', { name: /novo produto/i }).first().click()
  await expect(page.getByText('Nome *')).toBeVisible()
  await expect(page.getByText('NCM', { exact: true })).toHaveCount(0)
  expect(chamadasFiscais).toEqual([])
})
