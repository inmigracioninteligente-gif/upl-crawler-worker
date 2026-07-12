# UPL Crawler Worker

Worker independiente (separado de asylum-fee-bot) que descarga y extrae texto
de fuentes oficiales de UPL para ParaDesk, usando Browserbase + Playwright.

## Variables de entorno requeridas en Railway

| Variable | De dónde sacarla |
|---|---|
| `SUPABASE_URL` | Supabase → Project Settings → API |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API (⚠️ service_role, NO el anon key) |
| `BROWSERBASE_API_KEY` | Browserbase dashboard |
| `BROWSERBASE_PROJECT_ID` | Browserbase dashboard |
| `WORKER_SECRET` | Inventa un string random largo tú mismo (ej. `openssl rand -hex 32`). Debe coincidir con lo que Lovable manda. |
| `PORT` | Railway lo inyecta solo, no hace falta configurarlo |

## Antes de desplegar

1. En Supabase, crea el bucket de Storage `upl-raw-documents` (privado, no público)
2. Confirma que las 3 tablas (`upl_sources`, `upl_documents`, `upl_rules`) ya existen (✅ ya lo hiciste)

## Despliegue en Railway

1. Sube este repo a GitHub
2. En tu proyecto de Railway (el mismo donde vive asylum-fee-bot), click "New Service" → "Deploy from GitHub repo" → selecciona este repo nuevo
3. Railway detecta Node automáticamente. Confirma que el Start Command sea `npm start`
4. Agrega las variables de entorno de la tabla de arriba en Settings → Variables
5. Una vez desplegado, Railway te da una URL pública tipo `https://upl-crawler-worker-production.up.railway.app`
6. Prueba con: `curl https://TU-URL/health` → debe responder `{"ok":true}`

## Cómo probarlo manualmente antes de conectar Lovable

```bash
curl -X POST https://TU-URL/api/upl/download-source \
  -H "Content-Type: application/json" \
  -d '{"source_id": "EL-UUID-DE-UNA-FUENTE", "secret": "TU-WORKER-SECRET"}'
```

Revisa en Supabase que `upl_sources.status` haya pasado a `extracted` y que
`upl_documents` tenga una fila nueva con `raw_text` lleno.
