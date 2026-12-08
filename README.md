# Hermes Agent para Layla

Port de [Hermes Agent](https://github.com/NousResearch/hermes-agent) (Nous Research) como
**mini-app de Layla** para Android. Corre dentro de Layla, usa el modelo que tengas cargado ahí
(recomendado: **Hermes 4 14B GGUF Q4_K_M**) y **se actualiza solo**.

## Qué hace

Lo mismo que el Hermes Agent original, con las partes que tienen sentido en un teléfono:

| Hermes Agent | En este port |
|---|---|
| `MEMORY.md` / `USER.md` con límite de caracteres, operaciones `add`/`patch`/`remove` atómicas, snapshot congelado en el system prompt | ✅ igual (`src/hermes/memory.ts`) |
| Skills (`SKILL.md` + `references/`, `templates/`), `skills_list`, `skill_view`, `skill_manage` con rollback atómico | ✅ igual (`src/hermes/skills.ts`) |
| Revisión en segundo plano con los prompts originales: memoria cada N turnos y skills cada N iteraciones con herramientas | ✅ (`src/hermes/review.ts`). En el teléfono N = 5 (en el original, 10) y además revisa **al terminar cada conversación** |
| Curator: skills sin uso → "stale" a los 14 días, archivadas a los 30 | ✅ parte determinista (`src/hermes/curator.ts`) |
| `session_search`, `todo_list`, `cronjob_manage`, `/nombre-de-skill` | ✅ (`sessions.ts`, `cron.ts`, `agent.ts`) |
| Personalidad (`SOUL.md`) | ✅ editable en la pestaña Estado |
| `execute_code` (Python) | ✅ en **JavaScript**, en un worker aislado con `fetch` (`src/hermes/code.ts`) |
| `terminal` | ✅ Bash real de Layla (`python3` = Lython, `node` = QuickJS) mediante un agente de Layla (`layla.agents.run` del SDK 8.0.2, Layla ≥ 8.0.0-alpha1; Layla pide confirmación) (`src/hermes/laylaAgent.ts`) |
| `web_search` | ✅ DuckDuckGo a través de un agente de Layla |
| Scripts de skills (`scripts/`) | ✅ `skill_run_script`: Hermes guarda su propio código en sus skills y lo reutiliza |
| Skills Hub (instalar skills desde GitHub) | ✅ `skills_install` y la pestaña Skills; se actualizan solas salvo que Hermes las haya mejorado (`src/hermes/hub.ts`) |
| `web_extract` | ✅ (algunas webs bloquean a las apps por CORS) |
| Terminal, archivos, navegador, MCP, mensajería, voz | ❌ no existen dentro de Layla |

La interfaz está en **español, inglés, portugués, francés, alemán, italiano, chino y japonés**: sigue el idioma del teléfono (o el elegido en Estado), y Hermes responde en el idioma del teléfono salvo que le escribas en otro.

Los prompts se toman **directamente del código de Nous Research** (`src/hermes/upstream.json`,
generado por `scripts/sync_upstream.py`).

## Tareas programadas (cron)

Pídele a Hermes "recuérdame beber agua cada 2 horas" o "cada lunes a las 9 resúmeme mi semana".
`cronjob_manage` acepta los formatos de Hermes (`in 30m`, `every 2h`, `every day 9am`,
`every weekday 8am`, `every monday 9am`, fecha ISO) y también en español (`en 30 minutos`,
`cada 2 horas`, `todos los días a las 9`, `de lunes a viernes a las 8`, `cada lunes 9:00`).

- **A la hora exacta** suena una notificación, aunque Layla esté cerrada.
- **Con Hermes abierto**, la app ejecuta las tareas vencidas cuando está libre (y las atrasadas al abrirse),
  muestra el resultado en el chat y lo guarda como conversación ("Ver resultado" en Estado).
- **Con Hermes cerrado**, la tarea en segundo plano de Layla (`task.js`) las ejecuta y envía el resultado como
  notificación. La instalación con zip trae `task.js`; la instalación con `hermes.html` lo instala sola.
- Un candado en la base de datos evita que la app y la tarea de fondo ejecuten la misma tarea dos veces.
  Si interrumpes una ejecución, la tarea vuelve a quedar pendiente; si una tarea única falla, se reintenta
  3 veces cada 15 minutos.
- Las ejecuciones de cron no pueden crear más tareas cron ni instalar skills.

## Modelo

Una mini-app no puede descargar ni cargar modelos: eso se hace en Layla. Lo que Hermes sí hace:

- Si el modelo no responde (error o 3 minutos sin respuesta), prueba los motores de inferencia que Layla
  tiene configurados (primero los que se llaman Hermes, luego los locales), se queda con el que responda
  y repite tu mensaje.
- Si ninguno responde, muestra qué modelo descargar según la memoria del teléfono (Hermes 4 14B Q4_K_M,
  9 GB; o Hermes 3 8B Q4_K_M, 4,9 GB), con botón de descarga, pasos para cargarlo en Layla y "Reintentar".
- En Estado → Modelo puedes elegir el motor y probarlo.

## Cómo se actualiza solo

0. **La versión HTML** (`downloads/hermes.html`): al abrirse consulta `downloads/version.json` en GitHub; si hay
   una versión más nueva la descarga, la guarda para usarla sin conexión y se reemplaza a sí misma.
1. **La app**: la instalación "auto-update" es un mini-app `index.url` que apunta a
   `https://<tu-usuario>.github.io/<repositorio>/`. Cada vez que abres Hermes, Layla carga la última versión.
2. **La tarea en segundo plano** (`task.js`): antes de cada ejecución descarga `task-core.js`
   de ese mismo sitio; sin internet usa la copia incluida.
3. **Hermes original, desde la app**: una vez al día (y con **Estado → Actualizar desde GitHub**) la app consulta
   el último commit de NousResearch/hermes-agent, descarga sus archivos Python, extrae los prompts
   (`src/hermes/pyconst.ts`, mismo resultado que `scripts/sync_upstream.py`) y los aplica al momento.
   Además, la GitHub Action `sync-upstream.yml` revisa cada lunes el repositorio de
   Nous Research. Si cambiaron los prompts, sube la versión, pasa las pruebas, hace commit en `main`
   y vuelve a publicar. Los teléfonos lo reciben por 1 y 2.
4. **El agente**: aprende solo de tus conversaciones (memoria y skills), igual que el original.
5. **Modelos**: la tarea en segundo plano avisa cuando Nous Research publica un modelo Hermes nuevo.

## Instalar en Layla

1. En el teléfono abre `https://<tu-usuario>.github.io/<repositorio>/hermes-auto-update.zip` y descárgalo
   (o `hermes-offline.zip` si quieres una copia que no dependa de internet).
2. En Layla: **Explorar apps → Importar** y elige el zip.
3. En el **Task Manager** de Layla, activa la tarea de Hermes (revisa lo aprendido, ejecuta las
   tareas programadas y busca actualizaciones).

Requiere Layla 7.5 o superior (llamadas a herramientas).

### Puesta en marcha del auto-update (una sola vez)

1. Fusiona esta rama en `main`.
2. En GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. La Action **Deploy** publica el sitio. A partir de ahí todo es automático.

## Desarrollo

```bash
npm install
npm run dev        # en el navegador, con un Layla simulado (SQLite real + modelo de prueba)
npm test           # pruebas del núcleo portado
npm run package    # dist/site: app, task-core.js, version.json y los dos zips
node scripts/smoke-task.mjs   # ejecuta task.js como lo haría Layla, con y sin internet
python3 scripts/sync_upstream.py /ruta/a/hermes-agent   # sincroniza prompts a mano
```

Créditos y licencias: ver [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
