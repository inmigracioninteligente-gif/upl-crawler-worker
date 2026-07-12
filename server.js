import express from 'express';
import { createClient } from '@supabase/supabase-js';
import Browserbase from '@browserbasehq/sdk';
import { chromium } from 'playwright-core';
import pdfParse from 'pdf-parse';
import * as cheerio from 'cheerio';
import crypto from 'crypto';

const app = express();
app.use(express.json());

// ---- Config (todo viene de variables de entorno en Railway) ----
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY // service role: necesario para saltar RLS de admin
);

const bb = new Browserbase({ apiKey: process.env.BROWSERBASE_API_KEY });
const BROWSERBASE_PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID;

// Un secreto simple compartido con Lovable, para que nadie más pueda pegarle a este endpoint
const WORKER_SECRET = process.env.WORKER_SECRET;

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

// ---- Endpoint principal ----
app.post('/api/upl/download-source', async (req, res) => {
  const { source_id, secret } = req.body;

  if (secret !== WORKER_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!source_id) {
    return res.status(400).json({ error: 'source_id requerido' });
  }

  // Responde de inmediato; el trabajo real sigue en segundo plano
  res.json({ status: 'started', source_id });

  try {
    const { data: source, error: fetchErr } = await supabase
      .from('upl_sources')
      .select('*')
      .eq('id', source_id)
      .single();

    if (fetchErr || !source) throw new Error('Fuente no encontrada');

    await supabase
      .from('upl_sources')
      .update({ status: 'downloading', error_message: null })
      .eq('id', source_id);

    const isPdf = source.url.toLowerCase().endsWith('.pdf');
    let rawText = '';
    let fileBuffer;
    let fileType;

    if (isPdf) {
      const response = await fetch(source.url);
      if (!response.ok) throw new Error(`Fallo al descargar PDF: ${response.status}`);
      fileBuffer = Buffer.from(await response.arrayBuffer());
      const parsed = await pdfParse(fileBuffer);
      rawText = parsed.text.replace(/\s+/g, ' ').trim();
      fileType = 'pdf';
    } else {
      const html = await fetchRenderedHtml(source.url);
      rawText = extractCleanText(html);
      fileBuffer = Buffer.from(html);
      fileType = 'html';
    }

    if (!rawText || rawText.length < 50) {
      throw new Error('Texto extraído vacío o demasiado corto — revisar manualmente');
    }

    const contentHash = crypto.createHash('sha256').update(rawText).digest('hex');

    // Detectar si esta fuente ya se había descargado antes con el mismo contenido
    const unchanged = source.last_content_hash === contentHash;

    const storagePath = `${source.state}/${source_id}.${fileType}`;
    const { error: uploadErr } = await supabase.storage
      .from('upl-raw-documents')
      .upload(storagePath, fileBuffer, { upsert: true });

    if (uploadErr) throw new Error(`Fallo al subir a Storage: ${uploadErr.message}`);

    await supabase.from('upl_documents').insert({
      source_id,
      storage_path: storagePath,
      file_type: fileType,
      raw_text: rawText,
      content_hash: contentHash,
      status: 'extracted',
      extracted_at: new Date().toISOString(),
    });

    await supabase
      .from('upl_sources')
      .update({
        status: 'extracted',
        last_verified_at: new Date().toISOString(),
        last_content_hash: contentHash,
      })
      .eq('id', source_id);

    // Si el contenido cambió respecto a la versión anterior, marcar las reglas
    // aprobadas ligadas a esta fuente como "stale" para forzar re-revisión
    if (source.last_content_hash && !unchanged) {
      const { data: docs } = await supabase
        .from('upl_documents')
        .select('id')
        .eq('source_id', source_id);

      const docIds = (docs || []).map((d) => d.id);
      if (docIds.length > 0) {
        await supabase
          .from('upl_rules')
          .update({ status: 'stale' })
          .in('document_id', docIds)
          .eq('status', 'approved');
      }
    }
  } catch (err) {
    console.error(`Error procesando source_id=${source_id}:`, err.message);
    await supabase
      .from('upl_sources')
      .update({ status: 'error', error_message: err.message })
      .eq('id', source_id);
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`UPL crawler worker corriendo en puerto ${PORT}`));
