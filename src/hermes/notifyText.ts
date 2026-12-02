// Phone notifications sent from code that also runs in the background task (no React, no
// navigator there): the language comes from the settings the app saved.
import { getSetting, type Api } from './db.ts'

const TEXT = {
  appUpdate: {
    en: 'Hermes {version} is available. Open Hermes to update it.',
    es: 'Hermes {version} está disponible. Abre Hermes para actualizarlo.',
    pt: 'O Hermes {version} está disponível. Abra o Hermes para atualizar.',
    fr: 'Hermes {version} est disponible. Ouvrez Hermes pour le mettre à jour.',
    de: 'Hermes {version} ist verfügbar. Öffne Hermes, um zu aktualisieren.',
    it: 'Hermes {version} è disponibile. Apri Hermes per aggiornarlo.',
    zh: 'Hermes {version} 已发布。打开 Hermes 即可更新。',
    ja: 'Hermes {version} が利用可能です。Hermes を開くと更新されます。',
  },
  newModel: {
    en: 'New Hermes model from Nous Research: {id}. Look for a GGUF version to load in Layla.',
    es: 'Nuevo modelo Hermes de Nous Research: {id}. Busca una versión GGUF para cargarla en Layla.',
    pt: 'Novo modelo Hermes da Nous Research: {id}. Procure uma versão GGUF para carregar no Layla.',
    fr: 'Nouveau modèle Hermes de Nous Research : {id}. Cherchez une version GGUF à charger dans Layla.',
    de: 'Neues Hermes-Modell von Nous Research: {id}. Suche eine GGUF-Version für Layla.',
    it: 'Nuovo modello Hermes di Nous Research: {id}. Cerca una versione GGUF da caricare in Layla.',
    zh: 'Nous Research 发布了新的 Hermes 模型：{id}。可以找它的 GGUF 版本加载到 Layla。',
    ja: 'Nous Research の新しい Hermes モデル：{id}。Layla で読み込める GGUF 版を探してください。',
  },
  reminder: {
    en: '⏰ {name}',
    es: '⏰ {name}',
    pt: '⏰ {name}',
    fr: '⏰ {name}',
    de: '⏰ {name}',
    it: '⏰ {name}',
    zh: '⏰ {name}',
    ja: '⏰ {name}',
  },
} as const

export type NotifyKey = keyof typeof TEXT

export async function notifyText(api: Api, key: NotifyKey, vars: Record<string, string> = {}): Promise<string> {
  const choice = await getSetting(api, 'ui.language')
  const locale = (choice && choice !== 'auto' ? choice : await getSetting(api, 'ui.locale')) || 'en'
  const code = locale.toLowerCase().split(/[-_]/)[0] as keyof (typeof TEXT)[NotifyKey]
  const template: string = TEXT[key][code] ?? TEXT[key].en
  return template.replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? '')
}
