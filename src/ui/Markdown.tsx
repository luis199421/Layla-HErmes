// Minimal markdown for chat replies: fenced code blocks (with Copy / Save), inline code,
// bold, italics, headings and lists. Builds React elements (no HTML injection), and treats
// an unclosed fence as code so a block renders properly while it is still streaming.
import { useState, type ReactNode } from 'react'
import { useT } from '../i18n.ts'
import { layla } from './useHermes.ts'
import { parseBlocks, suggestFileName } from './markdownParse.ts'

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*)/g
  let last = 0
  let m: RegExpExecArray | null
  let key = 0
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const token = m[0]
    if (token.startsWith('`')) out.push(<code key={key++}>{token.slice(1, -1)}</code>)
    else if (token.startsWith('**') || token.startsWith('__')) out.push(<b key={key++}>{token.slice(2, -2)}</b>)
    else out.push(<i key={key++}>{token.slice(1, -1)}</i>)
    last = m.index + token.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const t = useT()
  const [note, setNote] = useState<string | null>(null)
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{lang || 'code'}</span>
        <span className="code-actions">
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(text)
                setNote(t('code.copied'))
              } catch {
                window.prompt('', text)
              }
            }}
          >
            {t('code.copy')}
          </button>
          <button
            onClick={async () => {
              const name = suggestFileName(lang, text)
              try {
                const result = await layla.utils.saveFile(`code/${name}`, new TextEncoder().encode(text), true)
                setNote(
                  result.success
                    ? `${t('code.saved', { name })}${lang === 'python' || lang === 'py' ? ` · ${t('code.pythonHint')}` : ''}`
                    : t('code.saveFailed', { message: result.message ?? '' }),
                )
              } catch (error) {
                setNote(t('code.saveFailed', { message: error instanceof Error ? error.message : String(error) }))
              }
            }}
          >
            {t('code.save')}
          </button>
        </span>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
      {note && <small className="code-note">{note}</small>}
    </div>
  )
}

export function Markdown({ text }: { text: string }) {
  return (
    <>
      {parseBlocks(text).map((block, i) => {
        switch (block.kind) {
          case 'code':
            return <CodeBlock key={i} lang={block.lang} text={block.text} />
          case 'heading':
            return (
              <p key={i} className="md-heading">
                {inline(block.text)}
              </p>
            )
          case 'list': {
            const items = block.items.map((item, j) => <li key={j}>{inline(item)}</li>)
            return block.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>
          }
          default:
            return <p key={i}>{inline(block.text)}</p>
        }
      })}
    </>
  )
}
