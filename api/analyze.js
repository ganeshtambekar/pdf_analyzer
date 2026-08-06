
const ALLOWED_PROTOCOLS = ['http:', 'https:'];
const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20MB safety cap (Gemini inline-data limit)
const FETCH_TIMEOUT_MS = 20000;         // downloading the PDF
const GEMINI_TIMEOUT_MS = 45000;        // waiting on the LLM

function isValidHttpUrl(str) {
  try {
    const u = new URL(str);
    return ALLOWED_PROTOCOLS.includes(u.protocol);
  } catch {
    return false;
  }
}

// fetch() with a hard timeout, since a hung download/API call must not hang the function forever
async function fetchWithTimeout(url, options = {}, timeoutMs) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

module.exports = async (req, res) => {
  // ---- 0. Method guard ----
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  // ---- 1. Input validation ----
  const { pdfUrl } = req.body || {};

  if (!pdfUrl || typeof pdfUrl !== 'string' || !pdfUrl.trim()) {
    return res.status(400).json({ error: 'Please provide a PDF URL.' });
  }

  const trimmedUrl = pdfUrl.trim();

  if (!isValidHttpUrl(trimmedUrl)) {
    return res.status(400).json({ error: 'That is not a valid http/https URL.' });
  }

  if (!process.env.GEMINI_API_KEY) {
    console.error('Missing GEMINI_API_KEY environment variable');
    return res.status(500).json({ error: 'Server misconfiguration: API key not set.' });
  }

  // ---- 2. Download the PDF (server-side) ----
  let pdfBuffer;
  try {
    const pdfRes = await fetchWithTimeout(
      trimmedUrl,
      { headers: { 'User-Agent': 'PDF-Analyzer/1.0' }, redirect: 'follow' },
      FETCH_TIMEOUT_MS
    );

    if (!pdfRes.ok) {
      return res.status(400).json({
        error: `Could not download the file (server responded ${pdfRes.status} ${pdfRes.statusText}).`,
      });
    }

    const contentLengthHeader = pdfRes.headers.get('content-length');
    if (contentLengthHeader && Number(contentLengthHeader) > MAX_PDF_BYTES) {
      return res.status(400).json({
        error: `PDF is too large (${(Number(contentLengthHeader) / (1024 * 1024)).toFixed(1)}MB). Max supported is ${MAX_PDF_BYTES / (1024 * 1024)}MB.`,
      });
    }

    const arrayBuffer = await pdfRes.arrayBuffer();
    pdfBuffer = Buffer.from(arrayBuffer);

    if (pdfBuffer.length === 0) {
      return res.status(400).json({ error: 'The downloaded file is empty.' });
    }
    if (pdfBuffer.length > MAX_PDF_BYTES) {
      return res.status(400).json({
        error: `PDF is too large (${(pdfBuffer.length / (1024 * 1024)).toFixed(1)}MB). Max supported is ${MAX_PDF_BYTES / (1024 * 1024)}MB.`,
      });
    }

    // Validate actual file signature — a URL can lie about being a PDF via extension/content-type
    const header = pdfBuffer.subarray(0, 5).toString('utf-8');
    if (!header.startsWith('%PDF')) {
      return res.status(400).json({
        error: 'The URL does not point to a valid PDF file (missing PDF signature).',
      });
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      return res.status(408).json({ error: 'Timed out while downloading the PDF. Try a different URL.' });
    }
    console.error('PDF fetch error:', err);
    return res.status(400).json({
      error: 'Failed to fetch the PDF from that URL. Make sure it is publicly accessible (no login/auth wall).',
    });
  }

  // ---- 3. Call Gemini with the PDF as inline data ----
  const base64Pdf = pdfBuffer.toString('base64');
  const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;

  const prompt = `You are a document analysis assistant. Analyze the attached PDF and return ONLY a valid JSON object (no markdown fences, no commentary) with exactly these keys:
{
  "documentType": string,   // e.g. "Research Paper", "Invoice", "Resume", "Legal Contract", "Report", "Article", "Other"
  "title": string,          // best-guess title of the document
  "authors": string,        // author(s) if identifiable, else "Not specified"
  "summary": string,        // 2-3 sentence summary of the document
  "keyTakeaway": string     // the single most important point, in one sentence
}
If the document is not a text-based PDF you can read, make your best reasonable inference instead of leaving fields blank. Return strictly valid JSON only.`;

  let parsed;
  try {
    const geminiRes = await fetchWithTimeout(
      geminiUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: 'application/pdf', data: base64Pdf } },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json',
          },
        }),
      },
      GEMINI_TIMEOUT_MS
    );

    const raw = await geminiRes.json();

    if (!geminiRes.ok) {
      const msg = raw?.error?.message || 'Unknown error from the LLM API.';
      console.error('Gemini API error:', msg);
      if (geminiRes.status === 429) {
        return res.status(429).json({ error: 'Rate limit reached on the LLM API. Please wait a moment and try again.' });
      }
      return res.status(502).json({ error: `LLM API error: ${msg}` });
    }

    const candidate = raw?.candidates?.[0];
    if (!candidate) {
      return res.status(502).json({ error: 'The LLM returned no analysis for this document.' });
    }
    if (candidate.finishReason === 'SAFETY') {
      return res.status(422).json({ error: 'This document was flagged by content safety filters and could not be analyzed.' });
    }

    const text = (candidate?.content?.parts || []).map((p) => p.text || '').join('');

    try {
      parsed = JSON.parse(text);
    } catch {
      // Model occasionally wraps JSON in stray text despite instructions — recover it defensively
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) throw new Error('Could not parse LLM response as JSON');
      parsed = JSON.parse(match[0]);
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      return res.status(504).json({ error: 'The LLM API took too long to respond. Please try again.' });
    }
    console.error('Gemini call/parse error:', err);
    return res.status(502).json({ error: 'Failed to get a valid analysis from the LLM API.' });
  }

  // ---- 4. Normalize + respond ----
  const result = {
    documentType: parsed.documentType || 'Unknown',
    title: parsed.title || 'Not specified',
    authors: parsed.authors || 'Not specified',
    summary: parsed.summary || 'No summary available.',
    keyTakeaway: parsed.keyTakeaway || 'Not available.',
  };

  return res.status(200).json({
    success: true,
    data: result,
    meta: { sourceUrl: trimmedUrl, sizeBytes: pdfBuffer.length, model },
  });
};
