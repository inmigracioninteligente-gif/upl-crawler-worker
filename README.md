# UPL Crawler Worker

Worker independiente (separado de asylum-fee-bot) que descarga y extrae texto
de fuentes oficiales de UPL para ParaDesk, usando Browserbase + Playwright.

## Arquitectura (actualizado — sin acceso directo a Supabase)

Lovable Cloud no expone el `SUPABASE_SERVICE_ROLE_KEY`, así que este worker
**no escribe directo a la base de datos**. En vez de eso:

```
Lovable (botón "Descargar")
   → POST a este worker con { source_id, url, state, secret }
Worker (Railway)
   → Browserbase + Playwright descarga y extrae texto
   → POST del resultado a un endpoint DENTRO de tu app de Lovable
     (ej. https://tu-app.lovable.app/api/upl/ingest)
Ese endpoint de Lovable (usa supabaseAdmin server-side)
   → sube el archivo a Storage
   → inserta en upl_documents
   → actualiza upl_sources
   → marca reglas viejas como 'stale' si el hash cambió
```

## Variables de entorno requeridas en Railway

| Variable | De dónde sacarla |
|---|---|
| `BROWSERBASE_API_KEY` | Browserbase dashboard |
| `BROWSERBASE_PROJECT_ID` | Browserbase dashboard |
| `WORKER_SECRET` | Inventa un string random largo (ej. `openssl rand -hex 32`). Debe ser el MISMO valor que uses en Lovable para verificar el endpoint de ingesta. |
| `LOVABLE_INGEST_URL` | La URL del endpoint que Lovable va a crear, ej. `https://tu-app.lovable.app/api/upl/ingest` |
| `PORT` | Railway lo inyecta solo |

## Antes de desplegar

1. Confirma que Lovable ya tiene el endpoint `/api/upl/ingest` construido (ver prompt más abajo)
2. Confirma que el bucket `upl-raw-documents` existe en Supabase Storage (ya lo hiciste)

## Despliegue en Railway

1. Sube este repo a GitHub (ya lo hiciste)
2. En tu proyecto de Railway, "New Service" → "Deploy from GitHub repo" → este repo
3. Agrega las 4 variables de entorno de la tabla de arriba
4. Railway te da una URL pública tipo `https://upl-crawler-worker-production.up.railway.app`
5. Prueba: `curl https://TU-URL/health` → debe responder `{"ok":true}`

## Cómo probarlo manualmente

```bash
curl -X POST https://TU-URL/api/upl/download-source \
  -H "Content-Type: application/json" \
  -d '{
    "source_id": "EL-UUID-DE-UNA-FUENTE",
    "url": "https://www.floridabar.org/rules/upl/",
    "state": "FL",
    "secret": "TU-WORKER-SECRET"
  }'
```

Esto responde de inmediato `{"status":"started"}`, y unos segundos después
deberías ver la actividad reflejada en Supabase (vía el endpoint de Lovable).

## Prompt para pedirle a Lovable el endpoint de ingesta

```
Necesito un endpoint server-side en /api/upl/ingest (usando supabaseAdmin,
NO el cliente público) que reciba resultados de un worker externo (Railway)
y los escriba a la base de datos.

Seguridad: el request debe traer un header x-worker-secret que debe coincidir
con una variable de entorno WORKER_SECRET que voy a configurar en Lovable
Cloud. Si no coincide, responde 401.

El body puede venir en dos formas:

1. Caso éxito:
{
  "status": "success",
  "source_id": "uuid",
  "state": "FL",
  "file_type": "pdf" | "html",
  "file_base64": "...",
  "raw_text": "...",
  "content_hash": "..."
}

Lógica para el caso éxito:
- Decodifica file_base64 y súbelo a Storage bucket 'upl-raw-documents',
  path: `${state}/${source_id}.${file_type}`
- Lee la fuente actual en upl_sources para comparar su last_content_hash
  contra el content_hash nuevo
- Inserta una fila en upl_documents (source_id, storage_path, file_type,
  raw_text, content_hash, status: 'extracted', extracted_at: now())
- Actualiza upl_sources: status = 'extracted', last_verified_at = now(),
  last_content_hash = content_hash
- Si el content_hash cambió respecto al anterior (y había uno antes),
  actualiza a status='stale' todas las upl_rules con status='approved'
  cuyo document_id pertenezca a documentos de esta fuente

2. Caso error:
{
  "status": "error",
  "source_id": "uuid",
  "error_message": "..."
}

Lógica: actualiza upl_sources para ese source_id con status='error' y
guarda error_message.

Responde 200 con { "ok": true } en ambos casos si el procesamiento fue
exitoso.
```
