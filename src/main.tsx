import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

async function start() {
  // Installed as a single HTML file: load a newer build from GitHub first, if there is one.
  if (!import.meta.env.DEV) {
    const { bootSelfUpdate } = await import('./selfUpdate.ts')
    if (await bootSelfUpdate()) return
  }
  // Development only: a fake Layla host with a real SQLite database (sql.js) and a scripted
  // model, so the app runs in a normal browser. Tree-shaken out of production builds.
  if (import.meta.env.DEV) {
    const { installDevHost } = await import('./dev/devHost.ts')
    await installDevHost()
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

void start()
