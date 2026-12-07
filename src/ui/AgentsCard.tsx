import { useEffect, useState } from 'react'
import { setSetting, type Api } from '../hermes/db.ts'
import { agentSupport, terminalTool, type AgentSupport } from '../hermes/laylaAgent.ts'
import { useT } from '../i18n.ts'

/** Shows whether Hermes can use Layla agents (terminal, web_search) and lets the user test it. */
export function AgentsCard({ api }: { api: Api }) {
  const t = useT()
  const [support, setSupport] = useState<AgentSupport | null>(null)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<string | null>(null)

  useEffect(() => {
    void agentSupport(api).then(setSupport)
  }, [api])

  const test = async () => {
    setTesting(true)
    setResult(null)
    try {
      // A failed test from an older Layla is retried after the user updates Layla.
      if (support === 'unsupported') await setSetting(api, 'layla.agents', '')
      const r = await terminalTool(api, { command: `echo "Shell OK" && python3 -c "print('Python', 2 + 2)"` })
      setResult(r.success ? String(r.output) : String(r.error))
    } catch (error) {
      setResult(error instanceof Error ? error.message : String(error))
    } finally {
      setSupport(await agentSupport(api))
      setTesting(false)
    }
  }

  return (
    <section className="card">
      <b>{t('agents.title')}</b>
      <small className="muted">
        {support === 'ok' ? t('agents.ok') : support === 'unsupported' ? t('agents.unsupported') : t('agents.unknown')}
      </small>
      <small className="muted">{t('agents.confirmHint')}</small>
      <div className="row wrap">
        <button className="chip" disabled={testing} onClick={() => void test()}>
          {testing ? t('agents.testing') : t('agents.test')}
        </button>
      </div>
      {result && <pre className="agent-output">{result}</pre>}
    </section>
  )
}
