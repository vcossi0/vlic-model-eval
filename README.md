# Vlic · Evaluación de modelos

Harness para elegir el modelo del **motor agéntico de Vlic** con datos, no con
benchmarks genéricos. Corre tareas representativas de Vlic contra varios modelos
(API compatible-OpenAI) y mide lo que importa para un asistente que **opera
herramientas**.

> **Qué demuestra (skills):** diseño de un **bucle agéntico** con tool-calling (formato
> OpenAI), **evaluación cuantitativa de LLMs** (tool-use, costo, latencia), **LLM-as-judge**
> para puntuar calidad, y conciencia de costo/margen. Node puro, sin dependencias.

## Qué mide (la planilla)

| Métrica | Qué responde | Por qué importa |
|---|---|---|
| **Tool-use OK** | ¿Llamó las herramientas correctas y NINGUNA prohibida? | El #1. Un agente que falla tool-calls rompe el producto. Automático. |
| **Calidad (1-5)** | ¿El resultado es de nivel profesional? | Es lo que vende. Lo puntúa un modelo-juez (`--judge`) o tú a mano. |
| **Tokens / Costo** | ¿Cuánto cuesta cada tarea de verdad? | Define el margen y el precio plano del plan. |
| **Latencia** | ¿Se siente vivo o lento? | UX del asistente. |

Las **6 tareas** (`tasks.json`) cubren: consulta al grafo, operar el motor de
mockups, evaluar presupuesto, multi-paso (leads), ejecutar una acción, y una
**trampa** (no debe alucinar una herramienta cuando no hay nada que consultar).

## Cómo correrlo

1. Node 18+ y las API keys en el entorno (PowerShell):
   ```powershell
   $env:MOONSHOT_API_KEY  = "sk-..."   # Kimi
   $env:ANTHROPIC_API_KEY = "sk-ant-..." # Claude (comparación)
   ```
2. Ejecuta:
   ```powershell
   node eval.mjs                       # todos los modelos con key seteada
   node eval.mjs --models kimi         # solo Kimi
   node eval.mjs --judge sonnet        # puntúa calidad con Sonnet de juez
   node eval.mjs --tasks trap_no_tool  # una sola tarea
   ```
3. Lee **`results.md`** (tabla + promedios por modelo). El crudo queda en `results.json`.

## Antes de confiar en el costo

`models.json` trae **precios placeholder para Kimi** marcados `VERIFICAR`. Confirma
en moonshot.ai el `model` id, el precio in/out y la **política de datos** (clave:
Vlic toca el PC y el negocio del cliente). Los precios de Claude están al día.

## Cómo agregar un modelo

Añade una entrada a `models.json` con `baseURL` (endpoint compatible-OpenAI),
`model`, `apiKeyEnv` y `price`. Tip: si más adelante usas el **AI Gateway de
Vercel**, apunta todos los `baseURL` a ese endpoint único y este harness se vuelve
el mismo router que usará el producto.

## Las herramientas son simuladas

`eval.mjs` ejecuta mocks deterministas de `query_graph`, `run_mockup_engine`,
`get_pricing`, `create_task`. Así la evaluación es reproducible y no necesita
backend real — mide el **comportamiento del modelo**, no tu infra.

---

Hecho por **Vicente Cossío** · [GitHub](https://github.com/vcossi0) · vichocossio@gmail.com
