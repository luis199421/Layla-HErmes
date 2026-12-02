import { describe, expect, it } from 'vitest'
import { resolveLang, t } from '../src/i18n.ts'
import { notifyText } from '../src/hermes/notifyText.ts'
import { migrate } from '../src/hermes/db.ts'
import { makeFakeApi } from './fakeApi.ts'

describe('i18n', () => {
  it('picks the phone language, falls back to English, honours an override', () => {
    expect(resolveLang(null, 'es-MX')).toBe('es')
    expect(resolveLang('auto', 'pt-BR')).toBe('pt')
    expect(resolveLang(null, 'xx-YY')).toBe(resolveLang(null, 'en'))
    expect(resolveLang('ja', 'es-ES')).toBe('ja')
  })

  it('fills variables in every language', () => {
    for (const lang of ['en', 'es', 'pt', 'fr', 'de', 'it', 'zh', 'ja'] as const) {
      const text = t('github.installing', { i: 1, n: 3, name: 'x' }, lang)
      expect(text).toContain('1')
      expect(text).toContain('x')
      expect(text).not.toMatch(/\{\w+\}/)
    }
  })

  it('localizes background notifications from saved settings', async () => {
    const { api } = await makeFakeApi()
    await migrate(api)
    await api.db.executeSql("INSERT INTO settings (key, value) VALUES ('ui.locale', 'de-DE')")
    expect(await notifyText(api, 'appUpdate', { version: '2.0.0' })).toBe('Hermes 2.0.0 ist verfügbar. Öffne Hermes, um zu aktualisieren.')
  })
})
