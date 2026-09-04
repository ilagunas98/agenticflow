// Screenshot every GUI route at a set of viewports, for eyeballing design
// changes without a browser on this box. Headless Chromium via Playwright.
//
//   npm run ui:shots --workspace frontend
//   npm run ui:shots --workspace frontend -- --base http://localhost:5173 --theme dark
//
// Routes carrying an :id are expanded against the first project the API
// returns; with no projects (or no backend) those routes are skipped rather
// than shot as an error page.
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from '@playwright/test'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}

const BASE = (flag('base', 'http://localhost:5173')).replace(/\/$/, '')
const THEME = flag('theme', 'light')
const OUT = path.resolve(flag('out', 'ui-shots'))

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'laptop', width: 1080, height: 800 },
  { name: 'mobile', width: 390, height: 844 },
]

const STATIC_ROUTES = ['/', '/submit', '/help', '/update', '/schedule']
const PROJECT_ROUTES = [
  '/projects/:id',
  '/projects/:id/review',
  '/projects/:id/ideation',
  '/projects/:id/knowledge',
]

const slug = (p) => (p === '/' ? 'home' : p.replace(/^\//, '').replace(/\//g, '-'))

async function firstProjectId() {
  try {
    const res = await fetch(`${BASE}/api/projects`)
    if (!res.ok) return null
    const body = await res.json()
    const list = Array.isArray(body) ? body : (body.projects ?? [])
    return list[0]?.id ?? null
  } catch {
    return null
  }
}

const run = async () => {
  await rm(OUT, { recursive: true, force: true })
  await mkdir(OUT, { recursive: true })

  const projectId = await firstProjectId()
  const routes = [...STATIC_ROUTES]
  if (projectId) {
    routes.push(...PROJECT_ROUTES.map((r) => r.replace(':id', projectId)))
  } else {
    console.warn('! no project found via /api/projects — skipping :id routes')
  }

  const browser = await chromium.launch()
  const problems = []

  for (const vp of VIEWPORTS) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: 2,
      colorScheme: THEME,
    })
    const page = await context.newPage()

    page.on('console', (msg) => {
      if (msg.type() === 'error') problems.push(`[console] ${page.url()} :: ${msg.text()}`)
    })
    page.on('pageerror', (err) => problems.push(`[pageerror] ${page.url()} :: ${err.message}`))

    for (const route of routes) {
      const label = projectId ? route.replace(projectId, 'ID') : route
      // Not `networkidle`: the project pages hold an SSE stream open, which
      // never goes idle, so it would time out on exactly the pages we care
      // about. Load, then give React Query a beat to paint fetched data.
      await page.goto(`${BASE}${route}`, { waitUntil: 'load' }).catch((e) => {
        problems.push(`[nav] ${route} :: ${e.message}`)
      })
      await page.waitForTimeout(600)

      // A stitched fullPage capture paints sticky elements once at their stuck
      // position, so .app-header and .nav-rail ghost over mid-page content and
      // the shot looks like a layout bug that isn't there. Drop them into
      // normal flow for the capture; --keep-sticky opts out.
      if (!args.includes('--keep-sticky')) {
        await page.evaluate(() => {
          for (const el of document.querySelectorAll('*')) {
            const pos = getComputedStyle(el).position
            if (pos === 'sticky' || pos === 'fixed') el.style.position = 'static'
          }
        })
        await page.waitForTimeout(150)
      }
      const file = path.join(OUT, `${slug(label)}--${vp.name}.png`)
      await page.screenshot({ path: file, fullPage: true })
      console.log(`  ${vp.name.padEnd(7)} ${label}`)
    }
    await context.close()
  }

  await browser.close()

  console.log(`\nWrote ${routes.length * VIEWPORTS.length} shots to ${OUT} (theme: ${THEME})`)
  if (problems.length) {
    console.log(`\n${problems.length} console/page problem(s):`)
    for (const p of [...new Set(problems)]) console.log(`  ${p}`)
  }
}

run().catch((e) => {
  console.error(e)
  process.exit(1)
})
