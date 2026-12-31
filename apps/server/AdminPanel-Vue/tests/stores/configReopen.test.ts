import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { usePluginConfigStore } from '@/stores/pluginConfig'
import { pluginApi } from '@/api/plugin'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/api/requestWithUi', () => ({ requestWithUi: request }))
vi.mock('@/utils', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils')>(), showMessage: vi.fn()
}))

beforeEach(() => {
  setActivePinia(createPinia())
  request.mockReset()
})

for (const scenario of ['switch','unconfirmed','draft','reopen']) {
  it('002 fresh config after ' + scenario + ' with one write and no stale acknowledgement', async () => {
    let value = 'old', revision = ''
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    request.mockImplementation(async req => {
      if (req.method === 'POST') {
        revision = req.body.configRevision
        await held
        value = 'committed'
        throw Object.assign(new Error('lost response'), {status:502})
      }
      if (req.url.endsWith('/config-status')) {
        if (scenario === 'unconfirmed') throw Error('offline')
        return {savedRevision:revision, loadedRevision:revision}
      }
      expect(req.url).toBe('/admin_api/plugins')
      return ['Alpha','Beta'].map(name => ({manifest:{name},enabled:true,
        configEnvContent:'LABEL='+(name === 'Alpha' ? value : 'beta')}))
    })
    await pluginApi.getPlugins({}, {bypassCache:true})
    const store = usePluginConfigStore()
    await store.loadPluginConfig('Alpha')
    store.configEntries[0].value = 'committed'
    const save = store.savePluginConfig('Alpha')
    if (scenario === 'switch' || scenario === 'reopen') await store.loadPluginConfig('Beta')
    if (scenario === 'draft') store.configEntries[0].value = 'new-draft'
    const reopening = scenario === 'reopen' ? store.loadPluginConfig('Alpha') : undefined
    release()
    await save
    if (scenario === 'switch') {
      expect(store.statusMessage).toBe('')
      expect(store.configEntries[0].value).toBe('beta')
    }
    if (scenario === 'draft') {
      expect(store.statusMessage).toContain('当前草稿未保存')
      expect(store.configEntries[0].value).toBe('new-draft')
    }
    if (scenario === 'unconfirmed') expect(store.statusMessage).toContain('未能确认')
    if (reopening) await reopening
    else await store.loadPluginConfig('Alpha')
    expect(store.statusMessage).toBe('')
    expect(store.configEntries[0].value).toBe('committed')
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({
      url: '/admin_api/plugins', query: {settled: 1}, retry: {maxRetries: 0}
    })
    expect(request.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1)
  })
}

it('002 ignores a late editor read and never submits cached fields after a failed refresh', async () => {
  const rows = ['Alpha','Beta'].map(name => ({manifest:{name},enabled:true,configEnvContent:'LABEL='+name}))
  request.mockResolvedValue(rows)
  await pluginApi.getPlugins({}, {bypassCache:true})
  const store = usePluginConfigStore()
  await store.loadPluginConfig('Alpha')
  await store.savePluginConfig('Alpha')
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  request.mockImplementationOnce(async () => { await held; return rows })
  const late = store.loadPluginConfig('Alpha')
  await store.loadPluginConfig('Beta')
  release()
  await late
  expect(store.configEntries[0].value).toBe('Beta')
  request.mockRejectedValueOnce(Error('offline'))
  await store.loadPluginConfig('Alpha')
  expect(store.pluginData).toBeNull()
  expect(store.configEntries).toHaveLength(0)
  await store.savePluginConfig('Alpha')
  expect(request.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1)
})
