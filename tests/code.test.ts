import { describe, expect, it } from 'vitest'
import { checkJavaScript, runJavaScript } from '../src/hermes/code.ts'
import { parseBlocks, suggestFileName } from '../src/ui/markdownParse.ts'

const SNAKE_PY = `import pygame
import random

def main():
    pygame.init()
    screen = pygame.display.set_mode((400, 400))
    snake = [(200, 200)]
    while True:
        for event in pygame.event.get():
            if event.type == pygame.QUIT:
                return

if __name__ == "__main__":
    main()
`

describe('execute_code guards', () => {
  it('recognises Python and tells the model to write the code in its reply', async () => {
    expect(checkJavaScript(SNAKE_PY)).toContain('This is Python')
    expect(checkJavaScript('print "hi"')).toContain('This is Python')
    expect(checkJavaScript('def f(x):\n    return x * 2')).toContain('This is Python')
    const r = await runJavaScript(SNAKE_PY)
    expect(r.success).toBe(false)
    expect(r.error).toContain('```python')
  })

  it('explains imports and DOM instead of a SyntaxError', () => {
    expect(checkJavaScript("import fs from 'fs'\nreturn 1")).toContain('no modules')
    expect(checkJavaScript("const x = require('x')")).toContain('no modules')
    expect(checkJavaScript('document.body.innerHTML = ""')).toContain('no page')
  })

  it('still runs ordinary JavaScript, even wrapped in a markdown fence', async () => {
    expect(checkJavaScript('const s = [1,2,3]\nreturn s.map((x) => x * 2)')).toBeNull()
    expect(checkJavaScript('if (a) {\n    return b\n}')).toBeNull()
    expect(await runJavaScript('```js\nreturn 2 + 2\n```')).toMatchObject({ success: true, result: 4 })
  })
})

describe('chat markdown', () => {
  it('splits text, code, headings and lists', () => {
    const blocks = parseBlocks('# Snake\nAquí está:\n\n```python\nprint("hi")\n```\n\n- Instala pygame\n- Ejecuta `python snake.py`\n1. uno')
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'para', 'code', 'list', 'list'])
    expect(blocks[2]).toEqual({ kind: 'code', lang: 'python', text: 'print("hi")' })
  })

  it('shows a block that is still streaming as code', () => {
    const blocks = parseBlocks('Voy:\n```python\nimport pygame\ndef main():')
    expect(blocks.at(-1)).toEqual({ kind: 'code', lang: 'python', text: 'import pygame\ndef main():' })
  })

  it('names saved files from the code, or by language', () => {
    expect(suggestFileName('python', '# snake.py\nimport pygame')).toBe('snake.py')
    expect(suggestFileName('python', 'import pygame')).toMatch(/^code-\d{4}\.py$/)
    expect(suggestFileName('', 'hello')).toMatch(/\.txt$/)
  })
})
