// Parsing helpers for Markdown.tsx (kept apart so that file only exports components).

export type Block =
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'heading'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'para'; text: string }

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let para: string[] = []
  const flush = () => {
    if (para.join('').trim()) blocks.push({ kind: 'para', text: para.join('\n').trim() })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = /^\s*```\s*([\w+#.-]*)\s*$/.exec(line)
    if (fence) {
      flush()
      const code: string[] = []
      i++
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++])
      blocks.push({ kind: 'code', lang: fence[1].toLowerCase(), text: code.join('\n') })
      continue
    }
    const heading = /^#{1,4}\s+(.*)$/.exec(line)
    if (heading) {
      flush()
      blocks.push({ kind: 'heading', text: heading[1] })
      continue
    }
    const item = /^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/.exec(line)
    if (item) {
      flush()
      const ordered = !!item[2]
      const last = blocks.at(-1)
      if (last?.kind === 'list' && last.ordered === ordered) last.items.push(item[3])
      else blocks.push({ kind: 'list', ordered, items: [item[3]] })
      continue
    }
    if (!line.trim()) {
      flush()
      continue
    }
    para.push(line)
  }
  flush()
  return blocks
}

const EXT: Record<string, string> = {
  python: 'py', py: 'py', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', html: 'html', css: 'css',
  json: 'json', bash: 'sh', sh: 'sh', shell: 'sh', java: 'java', kotlin: 'kt', c: 'c', cpp: 'cpp', 'c++': 'cpp',
  csharp: 'cs', cs: 'cs', go: 'go', rust: 'rs', ruby: 'rb', php: 'php', sql: 'sql', yaml: 'yml', markdown: 'md', md: 'md',
}

/** A file name for saving: a name the code mentions (e.g. "# snake.py"), else code-HHMM.ext. */
export function suggestFileName(lang: string, text: string): string {
  const ext = EXT[lang] ?? 'txt'
  const named = new RegExp(`\\b([\\w-]+\\.${ext})\\b`).exec(text.slice(0, 400))
  if (named) return named[1]
  const d = new Date()
  return `code-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}.${ext}`
}

