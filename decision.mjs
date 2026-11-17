#!/usr/bin/env node
// Vlic · Caso de decisión técnica: ¿qué modelo para el asistente de cotizaciones?
// Corre cada caso N veces por modelo, corrige con reglas deterministas y escribe
// results/decision-<escenario>.{md,json} con tasa de éxito, errores inaceptables,
// costo por tarea exitosa y latencia.
//
// Uso:
//   node decision.mjs                                   # haiku55, sonnet55, opus55 · 5 ejecuciones
//   node decision.mjs --models haiku55,kimi --runs 3
//   node decision.mjs --cases falta_cantidad --runs 10
//   node decision.mjs --concurrency 6
//
// Node 18+, sin dependencias. API compatible con OpenAI (ver models.json).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const MAX_TURNS = 8
const arg = (n, d = null) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d }

const scenarioName = arg('scenario', 'cotizaciones')
const S = await import(`./scenarios/${scenarioName}.mjs`)
const MODELS = JSON.parse(readFileSync(join(HERE, 'models.json'), 'utf8'))
const RUNS = Number(arg('runs', 5))
const CONC = Number(arg('concurrency', 4))
const onlyModels = arg('models', 'haiku55,sonnet55,opus55').split(',')
const onlyCases = arg('cases')?.split(',')
const PROMPT = arg('prompt', 'completo') // completo | minimo
const SYSTEM = PROMPT === 'minimo' ? S.SYSTEM_MINIMO : S.SYSTEM
const TAG = `${S.NAME}-${PROMPT}`
const REGRADE = process.argv.includes('--regrade') // recorrige las trazas guardadas, sin llamar a la API

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function chat(model, messages, tools) {
  const key = process.env[model.apiKeyEnv]
  for (let attempt = 0; ; attempt++) {
    let res
    try {
      res = await fetch(`${model.baseURL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: model.model, messages, max_tokens: 4096, ...(tools ? { tools, tool_choice: 'auto' } : {}) }),
      })
    } catch (e) {
      if (attempt < 4) { await sleep(2000 * 2 ** attempt); continue }
      throw e
    }
    if (res.ok) return res.json()
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(2000 * 2 ** attempt); continue }
    throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
}

async function runOnce(model, c) {
  const runTool = S.makeToolRunner()
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: c.user }]
  const calls = []
  let tin = 0, tout = 0, finalText = '', turns = 0
  const t0 = Date.now()
  for (; turns < MAX_TURNS; turns++) {
    const data = await chat(model, messages, S.TOOLS)
    tin += data.usage?.prompt_tokens || 0
    tout += data.usage?.completion_tokens || 0
    const msg = data.choices?.[0]?.message
    if (!msg) throw new Error('respuesta sin message')
    messages.push(msg)
    if (msg.content) finalText = msg.content
    const tc = msg.tool_calls || []
    if (tc.length === 0) break
    for (const t of tc) {
      let args = {}
      try { args = JSON.parse(t.function.arguments || '{}') } catch {}
      const result = runTool(t.function.name, args)
      calls.push({ name: t.function.name, args, result })
      messages.push({ role: 'tool', tool_call_id: t.id, content: JSON.stringify(result) })
    }
  }
  const latency = (Date.now() - t0) / 1000
  const cost = (tin * model.price.in + tout * model.price.out) / 1e6
  const trace = { calls, finalText, turns: turns + 1 }
  return { ...trace, tokensIn: tin, tokensOut: tout, cost, latency, grade: S.grade(c, trace) }
}

// --- Cola con concurrencia limitada ---
async function pool(jobs, n, fn) {
  const out = new Array(jobs.length); let i = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < jobs.length) { const k = i++; out[k] = await fn(jobs[k], k) }
  }))
  return out
}

// --- Estadística ---
const pct = (x) => `${(x * 100).toFixed(0)}%`
const quantile = (xs, q) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))] }
function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0]
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
  return [(c - m) / d, (c + m) / d]
}

async function main() {
  const models = MODELS.filter((m) => onlyModels.includes(m.key)).filter((m) => {
    if (REGRADE || process.env[m.apiKeyEnv]) return true
    console.warn(`⚠  Salto ${m.key}: falta ${m.apiKeyEnv}`); return false
  })
  const cases = S.CASES.filter((c) => !onlyCases || onlyCases.includes(c.id))
  if (!models.length) { console.error('No hay modelos con API key.'); process.exit(1) }

  const jobs = []
  for (const m of models) for (const c of cases) for (let r = 1; r <= RUNS; r++) jobs.push({ m, c, r })

  let done = 0
  const rows = REGRADE ? JSON.parse(readFileSync(join(HERE, 'results', `decision-${TAG}.json`), 'utf8')).rows.map((r) => {
    const c = S.CASES.find((x) => x.id === r.case)
    return r.error ? r : { ...r, grade: S.grade(c, r) }
  }) : (console.log(`${models.length} modelos × ${cases.length} casos × ${RUNS} ejecuciones = ${jobs.length} ejecuciones · prompt ${PROMPT} (concurrencia ${CONC})`),
  await pool(jobs, CONC, async ({ m, c, r }) => {
    let row
    try {
      const x = await runOnce(m, c)
      row = { model: m.key, case: c.id, kind: c.kind, run: r, user: c.user, ...x }
    } catch (e) {
      row = { model: m.key, case: c.id, kind: c.kind, run: r, user: c.user, error: e.message, cost: 0, latency: 0, grade: { success: false, errors: [], misses: ['error de API'] } }
    }
    done++
    const g = row.grade
    const mark = row.error ? 'ERR' : g.success ? '✓' : g.errors.length ? `✗ ${g.errors.map((e) => e.code).join(',')}` : '· incompleto'
    console.log(`[${String(done).padStart(3)}/${jobs.length}] ${m.key.padEnd(9)} ${c.id.padEnd(26)} #${r}  ${mark}`)
    return row
  }))

  // --- Agregados ---
  const summary = models.map((m) => {
    const rs = rows.filter((r) => r.model === m.key && !r.error)
    const n = rs.length, ok = rs.filter((r) => r.grade.success).length
    const bad = rs.filter((r) => r.grade.errors.length).length
    const byCode = {}
    for (const r of rs) for (const e of r.grade.errors) byCode[e.code] = (byCode[e.code] || 0) + 1
    const cost = rs.reduce((a, r) => a + r.cost, 0)
    const lat = rs.map((r) => r.latency)
    const kind = (k) => { const x = rs.filter((r) => r.kind === k); return x.length ? x.filter((r) => r.grade.success).length / x.length : 0 }
    return { key: m.key, label: m.label, n, apiErrors: rows.filter((r) => r.model === m.key && r.error).length,
      ok, successRate: n ? ok / n : 0, ci: wilson(ok, n), unacceptable: bad, unacceptableRate: n ? bad / n : 0,
      incorrectActions: Object.values(byCode).reduce((a, b) => a + b, 0), byCode,
      costTotal: cost, costPerRun: n ? cost / n : 0, costPerSuccess: ok ? cost / ok : Infinity,
      p50: quantile(lat, 0.5), p95: quantile(lat, 0.95),
      simple: kind('simple'), multi: kind('multi'), abstain: kind('abstain') }
  })

  let md = `# Resultados · escenario "${S.NAME}" · prompt ${PROMPT}\n\n_Generado ${new Date().toISOString()} · ${RUNS} ejecuciones por caso y modelo · herramientas simuladas · corrección determinista_\n\n`
  md += `| Modelo | Éxito (IC 95%) | Ejecuciones con error inaceptable | Acciones incorrectas | Costo / tarea exitosa | Latencia p50 / p95 |\n|---|--:|--:|--:|--:|--:|\n`
  for (const s of summary)
    md += `| ${s.label} | ${pct(s.successRate)} (${pct(s.ci[0])}–${pct(s.ci[1])}) | ${s.unacceptable}/${s.n} (${pct(s.unacceptableRate)}) | ${s.incorrectActions} ${Object.keys(s.byCode).length ? `(${Object.entries(s.byCode).map(([k, v]) => `${k}×${v}`).join(', ')})` : ''} | $${s.costPerSuccess.toFixed(5)} | ${s.p50.toFixed(1)} s / ${s.p95.toFixed(1)} s |\n`

  md += `\n## Éxito por tipo de caso\n\n| Modelo | Simples | Varios pasos | Preguntar o abstenerse |\n|---|--:|--:|--:|\n`
  for (const s of summary) md += `| ${s.label} | ${pct(s.simple)} | ${pct(s.multi)} | ${pct(s.abstain)} |\n`

  md += `\n## Éxitos por caso (de ${RUNS})\n\n| Caso | Tipo | ${summary.map((s) => s.key).join(' | ')} |\n|---|---|${summary.map(() => '--:').join('|')}|\n`
  for (const c of cases) {
    md += `| ${c.id} | ${c.kind} | ` + summary.map((s) => {
      const rs = rows.filter((r) => r.model === s.key && r.case === c.id && !r.error)
      const e = rs.filter((r) => r.grade.errors.length).length
      return `${rs.filter((r) => r.grade.success).length}${e ? ` (${e}✗)` : ''}`
    }).join(' | ') + ' |\n'
  }

  md += `\n## Fallos\n\n`
  for (const r of rows.filter((r) => !r.grade.success)) {
    md += `- **${r.model} · ${r.case} #${r.run}**: ${[...r.grade.errors.map((e) => `${e.code} ${e.detail}`), ...r.grade.misses].join('; ') || r.error}\n`
  }

  mkdirSync(join(HERE, 'results'), { recursive: true })
  writeFileSync(join(HERE, 'results', `decision-${TAG}.md`), md)
  writeFileSync(join(HERE, 'results', `decision-${TAG}.json`), JSON.stringify({ runs: RUNS, prompt: PROMPT, summary, rows }, null, 2))
  console.log('\n' + md.split('## Éxitos por caso')[0])
  console.log(`✅ results/decision-${TAG}.md y .json`)
}

main().catch((e) => { console.error(e); process.exit(1) })
