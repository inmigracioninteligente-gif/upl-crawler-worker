import express from 'express';
import Browserbase from '@browserbasehq/sdk';
import { chromium } from 'playwright-core';
import pdfParse from 'pdf-parse';
import * as cheerio from 'cheerio';
import crypto from 'crypto';

const app = express();
app.use(express.json());

// ---- Config (todo viene de variables de entorno en Railway) ----
// NOTA: este worker YA NO habla directo con Supabase (Lovable Cloud no expone
// el service_role key). En vez de eso, manda los resultados a un endpoint
// dentro de la propia app de Lovable, que sí tiene supabaseAdmin server-side.
const bb = new Browserbase({ apiKey: process.env.BROWSERBASE_API_KEY });
const BROWSERBASE_PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID;

// Un secreto simple compartido con Lovable, para que nadie más pueda pegarle a este endpoint
const WORKER_SECRET = process.env.WORKER_SECRET;

// URL del endpoint de ingesta dentro de tu app de Lovable, ej:
// https://tu-app.lovable.app/api/upl/ingest
const LOVABLE_INGEST_URL = process.env.LOVABLE_INGEST_URL;

// ---- Helper: extraer HTML renderizado usando una sesión real de Browserbase ----
async function fetchRenderedHtml(url) {
  const session = await bb.sessions.create({ projectId: BROWSERBASE_PROJECT_ID });

  const browser = await chromium.connectOverCDP(session.connectUrl);
  try {
    const context = browser.contexts()[0] || (await browser.newContext());
    const page = context.pages()[0] || (await context.newPage());

    await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
    const html = await page.content();
    return html;
  } finally {
    await browser.close();
  }
}

// ---- Helper: limpiar HTML y quedarnos solo con contenido real ----
function extractCleanText(html) {
  const $ = cheerio.load(html);
  $('nav, footer, script, style, header, noscript, [role="navigation"]').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  return text;
}

// ---- Helper: reportar resultado (éxito o error) de vuelta a Lovable ----
async function reportToLovable(payload) {
  const res = await fetch(LOVABLE_INGEST_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-worker-secret': WORKER_SECRET,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error('Lovable rechazó el ingest:', res.status, text);
  }
}

// ---- Endpoint principal ----
// Nota: source_id, url y state ahora vienen en el body desde Lovable,
// porque este worker ya no puede leer upl_sources directamente.
app.post('/api/upl/download-source', async (req, res) => {
  const { source_id, url, state, secret } = req.body;

  if (secret !== WORKER_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!source_id || !url) {
    return res.status(400).json({ error: 'source_id y url son requeridos' });
  }

  // Responde de inmediato; el trabajo real sigue en segundo plano
  res.json({ status: 'started', source_id });

  try {
    const isPdf = url.toLowerCase().endsWith('.pdf');
    let rawText = '';
    let fileType;
    let fileBase64;

    if (isPdf) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Fallo al descargar PDF: ${response.status}`);
      const fileBuffer = Buffer.from(await response.arrayBuffer());
      const parsed = await pdfParse(fileBuffer);
      rawText = parsed.text.replace(/\s+/g, ' ').trim();
      fileType = 'pdf';
      fileBase64 = fileBuffer.toString('base64');
    } else {
      const html = await fetchRenderedHtml(url);
      rawText = extractCleanText(html);
      fileType = 'html';
      fileBase64 = Buffer.from(html).toString('base64');
    }

    if (!rawText || rawText.length < 50) {
      throw new Error('Texto extraído vacío o demasiado corto — revisar manualmente');
    }

    const contentHash = crypto.createHash('sha256').update(rawText).digest('hex');

    // Manda el resultado completo a Lovable — Lovable decide si el hash
    // cambió, si hay que marcar reglas como stale, sube a Storage, etc.
    await reportToLovable({
      status: 'success',
      source_id,
      state,
      file_type: fileType,
      file_base64: fileBase64,
      raw_text: rawText,
      content_hash: contentHash,
    });
  } catch (err) {
    console.error(`Error procesando source_id=${source_id}:`, err.message);
    await reportToLovable({
      status: 'error',
      source_id,
      error_message: err.message,
    });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`UPL crawler worker corriendo en puerto ${PORT}`));
