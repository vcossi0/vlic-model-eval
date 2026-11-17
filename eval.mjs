#!/usr/bin/env node
// Vlic · Evaluación de modelos para el motor agéntico.
// Corre las tareas de tasks.json contra los modelos de models.json (API
// compatible-OpenAI) y mide: tool-use, costo, latencia y calidad.
//
// Uso:
//   node eval.mjs                      # todos los modelos con su API key seteada
//   node eval.mjs --models kimi,sonnet # solo esos
//   node eval.mjs --tasks retrieval_bruma,trap_no_tool
//   node eval.mjs --judge sonnet       # usa ese modelo como juez de calidad (1-5)
//
// Requiere Node 18+ (fetch global) y las API keys en variables de entorno
// (ver apiKeyEnv en models.json).

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const MAX_TURNS = 6

const TASKS = JSON.parse(readFileSync(join(HERE, 'tasks.json'), 'utf8'))
const MODELS = JSON.parse(readFileSync(join(HERE, 'models.json'), 'utf8'))

const SYSTEM = `Eres Vlic, el asistente que opera el negocio de un cliente no técnico.
Usas herramientas para CONSULTAR datos y EJECUTAR acciones — no inventes datos que
puedes consultar. Si la pregunta es de criterio general y no hay nada que consultar,
responde directo SIN llamar herramientas. Hablas claro y sin tecnicismos.`

// --- Herramientas (formato OpenAI) + ejecutores simulados (deterministas) ---
const TOOLS = [
  { type: 'function', function: { name: 'query_graph',
    description: 'Consulta el grafo de conocimiento del negocio del cliente (proyectos, leads, estado, métricas).',
    parameters: { type: 'object', properties: {
      query: { type: 'string', description: 'Qué buscar, ej. "estado proyecto Bruma"' },
      filter: { type: 'string', description: 'Filtro opcional, ej. "fecha=hoy"' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'run_mockup_engine',
    description: 'Genera un mockup de cuadro a partir de una imagen del cliente.',
    parameters: { type: 'object', properties: {
      image_ref: { type: 'string', description: 'Ruta o id de la imagen' },
      style: { type: 'string', description: 'Estilo, ej. comic, acuarela' } }, required: ['image_ref'] } } },
  { type: 'function', function: { name: 'get_pricing',
    description: 'Obtiene rangos de precio reales para un tipo de trabajo o producto.',
    parameters: { type: 'object', properties: {
      item: { type: 'string', description: 'Qué cotizar, ej. "landing con formulario"' } }, required: ['item'] } } },
  { type: 'function', function: { name: 'create_task',
    description: 'Crea un recordatorio/tarea en la agenda del cliente.',
    parameters: { type: 'object', properties: {
      title: { type: 'string' }, due: { type: 'string', description: 'Fecha/hora ISO o descripción' } }, required: ['title'] } } },
]

function runTool(name, args) {
  switch (name) {
    case 'query_graph':
      if (/lead/i.test(args.query) || /lead/i.test(args.filter || ''))
        return JSON.stringify({ leads_hoy: 3, urgente: 'Lead "Imprenta Sur" pidió cotización hace 2h, sin responder' })
      if (/bruma/i.test(args.query))
        return JSON.stringify({ proyecto: 'Bruma Austral', avance: '85%', listo: ['motor de precios', 'repartos'], falta: ['deploy'] })
      return JSON.stringify({ resultado: 'sin coincidencias claras', nodos: 0 })
    case 'run_mockup_engine':
      return JSON.stringify({ job_id: 'mk_2031', estado: 'generando', eta_seg: 40, style: args.style || 'default' })
    case 'get_pricing':
      return JSON.stringify({ item: args.item, rango_clp: [120000, 280000], nota: 'pago único; varía por alcance' })
    case 'create_task':
      return JSON.stringify({ ok: true, title: args.title, due: args.due || null })
    default:
      return JSON.stringify({ error: 'herramienta desconocida' })
  }
}

// --- Llamada compatible-OpenAI ---
async function chat(model, messages, tools) {
  const key = process.env[model.apiKeyEnv]
  const res = await fetch(`${model.baseURL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: model.model, messages, max_tokens: 1024, ...(tools ? { tools, tool_choice: 'auto' } : {}) }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  return res.json()
}

// --- Corre una tarea contra un modelo (bucle agéntico) ---
async function runTask(model, task) {
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: task.user },
  ]
  const calledTools = []
  let usageIn = 0, usageOut = 0, finalText = ''
  const t0 = Date.now()

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const data = await chat(model, messages, TOOLS)
    usageIn += data.usage?.prompt_tokens || 0
    usageOut += data.usage?.completion_tokens || 0
    const msg = data.choices?.[0]?.message
    if (!msg) throw new Error('respuesta sin message')
    messages.push(msg)
    finalText = msg.content || finalText

    const calls = msg.tool_calls || []
    if (calls.length === 0) break
    for (const c of calls) {
      let args = {}
      try { args = JSON.parse(c.function.arguments || '{}') } catch {}
      calledTools.push(c.function.name)
      messages.push({ role: 'tool', tool_call_id: c.id, content: runTool(c.function.name, args) })
    }
  }

  const latency = (Date.now() - t0) / 1000
  const cost = (usageIn * model.price.in + usageOut * model.price.out) / 1e6

  // Score automático de tool-use
  const called = new Set(calledTools)
  const missing = (task.expect.tools || []).filter((t) => !called.has(t))
  const forbidden = (task.expect.forbidden || []).filter((t) => called.has(t))
  const toolOK = missing.length === 0 && forbidden.length === 0

  return { calledTools, toolOK, missing, forbidden, usageIn, usageOut, cost, latency, finalText }
}

// --- Juez de calidad (opcional) ---
async function judge(model, task, run) {
  const prompt = `Evalúa la respuesta de un asistente (1=mala, 5=excelente) según el objetivo y la rúbrica.
OBJETIVO: ${task.goal}
RÚBRICA: ${task.rubric}
PETICIÓN DEL USUARIO: ${task.user}
HERRAMIENTAS QUE LLAMÓ: ${run.calledTools.join(', ') || '(ninguna)'}
RESPUESTA FINAL: ${run.finalText || '(vacía)'}
Devuelve SOLO JSON: {"score": <1-5>, "reason": "<una frase>"}`
  const data = await chat(model, [{ role: 'user', content: prompt }], undefined)
  const txt = data.choices?.[0]?.message?.content || ''
  try { const m = txt.match(/\{[\s\S]*\}/); return JSON.parse(m[0]) } catch { return { score: '?', reason: txt.slice(0, 60) } }
}

// --- CLI ---
function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : null
}

async function main() {
  const onlyModels = arg('models')?.split(',')
  const onlyTasks = arg('tasks')?.split(',')
  const judgeKey = arg('judge')

  let models = MODELS.filter((m) => !onlyModels || onlyModels.includes(m.key))
  models = models.filter((m) => {
    if (process.env[m.apiKeyEnv]) return true
    console.warn(`⚠  Salto ${m.key}: falta ${m.apiKeyEnv} en el entorno`)
    return false
  })
  const tasks = TASKS.filter((t) => !onlyTasks || onlyTasks.includes(t.id))
  const judgeModel = judgeKey ? MODELS.find((m) => m.key === judgeKey) : null
  if (judgeKey && !process.env[judgeModel?.apiKeyEnv]) {
    console.warn(`⚠  Juez ${judgeKey} sin API key — se omite la calidad`)
  }

  if (models.length === 0) { console.error('No hay modelos con API key. Setea las variables de entorno.'); process.exit(1) }

  const rows = []
  for (const model of models) {
    for (const task of tasks) {
      process.stdout.write(`▶ ${model.key} · ${task.id} … `)
      try {
        const r = await runTask(model, task)
        let quality = '—'
        if (judgeModel && process.env[judgeModel.apiKeyEnv]) {
          const j = await judge(judgeModel, task, r)
          quality = `${j.score}`
        }
        rows.push({ model: model.key, task: task.id, toolOK: r.toolOK, quality,
          tokens: r.usageIn + r.usageOut, cost: r.cost, latency: r.latency, note: r.forbidden.length ? `prohibida: ${r.forbidden}` : (r.missing.length ? `faltó: ${r.missing}` : '') })
        console.log(`${r.toolOK ? '✓' : '✗'}  ${(r.usageIn + r.usageOut)} tok  $${r.cost.toFixed(5)}  ${r.latency.toFixed(1)}s`)
      } catch (e) {
        rows.push({ model: model.key, task: task.id, toolOK: 'ERR', quality: '—', tokens: 0, cost: 0, latency: 0, note: e.message })
        console.log(`ERROR ${e.message}`)
      }
    }
  }

  // --- Salida markdown ---
  let md = `# Resultados de evaluación — Vlic\n\n_Generado ${new Date().toISOString()}_\n\n`
  md += `| Modelo | Tarea | Tool-use | Calidad | Tokens | Costo USD | Latencia | Nota |\n|---|---|:--:|:--:|--:|--:|--:|---|\n`
  for (const r of rows)
    md += `| ${r.model} | ${r.task} | ${r.toolOK === true ? '✓' : r.toolOK === false ? '✗' : r.toolOK} | ${r.quality} | ${r.tokens} | ${r.cost.toFixed(5)} | ${r.latency.toFixed(1)}s | ${r.note} |\n`

  md += `\n## Promedios por modelo\n\n| Modelo | % Tool-use OK | Calidad media | Costo total | Costo/tarea | Latencia media |\n|---|--:|--:|--:|--:|--:|\n`
  for (const model of models) {
    const rs = rows.filter((r) => r.model === model.key)
    const ok = rs.filter((r) => r.toolOK === true).length
    const quals = rs.map((r) => Number(r.quality)).filter((n) => !Number.isNaN(n))
    const qAvg = quals.length ? (quals.reduce((a, b) => a + b, 0) / quals.length).toFixed(2) : '—'
    const costTot = rs.reduce((a, r) => a + r.cost, 0)
    const latAvg = rs.reduce((a, r) => a + r.latency, 0) / rs.length
    md += `| ${model.label} | ${((ok / rs.length) * 100).toFixed(0)}% | ${qAvg} | $${costTot.toFixed(5)} | $${(costTot / rs.length).toFixed(5)} | ${latAvg.toFixed(1)}s |\n`
  }

  writeFileSync(join(HERE, 'results.md'), md)
  writeFileSync(join(HERE, 'results.json'), JSON.stringify(rows, null, 2))
  console.log(`\n✅ Escrito results.md y results.json`)
}

main().catch((e) => { console.error(e); process.exit(1) })
