// A small reader for module-level string constants in Python source, so the app can pull
// Hermes Agent's prompts straight from NousResearch/hermes-agent on GitHub (the same job
// scripts/sync_upstream.py does with Python's ast module). It understands what those
// constants are made of: string literals (any quotes, r/u prefixes, implicit
// concatenation), "+", parentheses, references to earlier constants, and dict/list
// literals. Anything else (f-strings, calls, comprehensions) makes that assignment skipped.

type Value = string | number | boolean | null | Value[] | { [key: string]: Value }

interface Token {
  type: 'str' | 'name' | 'num' | 'op'
  value: string
}

class Unsupported extends Error {}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', v: '\v', '0': '\0' }

function decodeEscapes(body: string): string {
  return body.replace(/\\(\n|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|N\{[^}]+\}|.)/g, (m, e: string) => {
    if (e === '\n') return ''
    if (e[0] === 'x' || e[0] === 'u' || e[0] === 'U') return String.fromCodePoint(parseInt(e.slice(1), 16))
    if (e[0] === 'N' && e.length > 1) throw new Unsupported('\\N escape')
    return e in ESCAPES ? ESCAPES[e] : m
  })
}

/** Tokenizes one expression starting at `pos`; stops at the end of the logical line. */
function tokenize(src: string, pos: number): { tokens: Token[]; end: number } {
  const tokens: Token[] = []
  let depth = 0
  let i = pos
  while (i < src.length) {
    const c = src[i]
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '\\' && src[i + 1] === '\n') {
      i += 2
      continue
    }
    if (c === '\n') {
      if (depth === 0) break
      i++
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++
      continue
    }
    const str = /^([rRuUbBfF]{0,2})('''|"""|'|")/.exec(src.slice(i, i + 5))
    if (str && (str[1] === '' || /^[a-zA-Z]+$/.test(str[1]))) {
      const prefix = str[1].toLowerCase()
      const quote = str[2]
      let j = i + str[0].length
      let body = ''
      while (j < src.length) {
        if (src[j] === '\\') {
          body += src[j] + src[j + 1]
          j += 2
          continue
        }
        if (src.startsWith(quote, j)) break
        if (quote.length === 1 && src[j] === '\n') throw new Unsupported('unterminated string')
        body += src[j]
        j++
      }
      if (prefix.includes('f') || prefix.includes('b')) throw new Unsupported('f-string or bytes')
      tokens.push({ type: 'str', value: prefix.includes('r') ? body : decodeEscapes(body) })
      i = j + quote.length
      continue
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 200))
    if (name) {
      tokens.push({ type: 'name', value: name[0] })
      i += name[0].length
      continue
    }
    const num = /^\d[\d_]*(\.\d+)?/.exec(src.slice(i, i + 50))
    if (num) {
      tokens.push({ type: 'num', value: num[0].replace(/_/g, '') })
      i += num[0].length
      continue
    }
    if ('([{'.includes(c)) depth++
    if (')]}'.includes(c)) depth--
    tokens.push({ type: 'op', value: c })
    i++
  }
  return { tokens, end: i }
}

class Parser {
  private i = 0
  private tokens: Token[]
  private env: Record<string, Value>

  constructor(tokens: Token[], env: Record<string, Value>) {
    this.tokens = tokens
    this.env = env
  }

  parse(): Value {
    const value = this.sum()
    if (this.i !== this.tokens.length) throw new Unsupported('trailing tokens')
    return value
  }

  private peek() {
    return this.tokens[this.i]
  }

  private eat(op: string) {
    const t = this.tokens[this.i]
    if (!t || t.type !== 'op' || t.value !== op) throw new Unsupported(`expected ${op}`)
    this.i++
  }

  private sum(): Value {
    let value = this.atom()
    while (this.peek()?.type === 'op' && this.peek().value === '+') {
      this.i++
      const right = this.atom()
      if (typeof value === 'string' && typeof right === 'string') value = value + right
      else if (Array.isArray(value) && Array.isArray(right)) value = [...value, ...right]
      else throw new Unsupported('+ on mixed types')
    }
    return value
  }

  private atom(): Value {
    const t = this.peek()
    if (!t) throw new Unsupported('unexpected end')
    if (t.type === 'str') {
      let s = ''
      while (this.peek()?.type === 'str') s += this.tokens[this.i++].value
      return s
    }
    if (t.type === 'num') {
      this.i++
      return Number(t.value)
    }
    if (t.type === 'name') {
      this.i++
      if (t.value === 'True') return true
      if (t.value === 'False') return false
      if (t.value === 'None') return null
      if (t.value in this.env) {
        if (this.peek()?.type === 'op' && ['(', '[', '.'].includes(this.peek().value)) throw new Unsupported('call/index')
        return this.env[t.value]
      }
      throw new Unsupported(`unknown name ${t.value}`)
    }
    if (t.value === '(') {
      this.i++
      const items: Value[] = []
      let tuple = false
      while (!(this.peek()?.type === 'op' && this.peek().value === ')')) {
        items.push(this.sum())
        if (this.peek()?.type === 'op' && this.peek().value === ',') {
          tuple = true
          this.i++
        } else break
      }
      this.eat(')')
      return tuple ? items : (items[0] ?? null)
    }
    if (t.value === '[') {
      this.i++
      const items: Value[] = []
      while (!(this.peek()?.type === 'op' && this.peek().value === ']')) {
        items.push(this.sum())
        if (this.peek()?.type === 'op' && this.peek().value === ',') this.i++
        else break
      }
      this.eat(']')
      return items
    }
    if (t.value === '{') {
      this.i++
      const out: Record<string, Value> = {}
      while (!(this.peek()?.type === 'op' && this.peek().value === '}')) {
        const key = this.sum()
        this.eat(':')
        // A value we cannot read is skipped (we only need specific keys), like the Python script.
        const start = this.i
        try {
          out[String(key)] = this.sum()
        } catch (error) {
          if (!(error instanceof Unsupported)) throw error
          this.i = start
          this.skipValue()
        }
        if (this.peek()?.type === 'op' && this.peek().value === ',') this.i++
        else break
      }
      this.eat('}')
      return out
    }
    throw new Unsupported(`unexpected ${t.value}`)
  }

  /** Skips one dict value up to the next top-level "," or "}". */
  private skipValue() {
    let depth = 0
    while (this.i < this.tokens.length) {
      const t = this.tokens[this.i]
      if (t.type === 'op') {
        if ('([{'.includes(t.value)) depth++
        else if (')]}'.includes(t.value)) {
          if (depth === 0) return
          depth--
        } else if (t.value === ',' && depth === 0) return
      }
      this.i++
    }
  }
}

/** Every top-level `NAME = <constant expression>` in the module, evaluated in order. */
export function moduleConstants(src: string): Record<string, Value> {
  const env: Record<string, Value> = {}
  const text = src.replace(/\r\n/g, '\n')
  const assign = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=(?!=)/gm
  let m: RegExpExecArray | null
  while ((m = assign.exec(text))) {
    try {
      const { tokens, end } = tokenize(text, m.index + m[0].length)
      assign.lastIndex = Math.max(assign.lastIndex, end)
      env[m[1]] = new Parser(tokens, env).parse()
    } catch (error) {
      if (!(error instanceof Unsupported)) throw error
      // Not a constant we can read: skip to the next line and keep going.
      const next = text.indexOf('\n', m.index + m[0].length)
      assign.lastIndex = next < 0 ? text.length : next
    }
  }
  return env
}
