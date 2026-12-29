// Netlify Serverless Function — BusinessTap AI Google Review Generator
// Zero external dependencies (requires Node 18+ built-in fetch).
// Set GEMINI_API_KEY in Netlify -> Site configuration -> Environment variables.
// Optional env vars:
//   GEMINI_MODEL          (default: gemini-3.5-flash-lite)
//   GEMINI_FALLBACK_MODEL (default: gemini-4-hydrogen)
//   ALLOWED_ORIGINS       (comma-separated extra origins, e.g. https://yourdomain.com)

const PRIMARY_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const FALLBACK_MODEL = (process.env.GEMINI_FALLBACK_MODEL || 'gemini-4-hydrogen').trim();

// Strict timeout budget tuned to finish inside index.html's client abort window
// and Netlify Free Tier's 10-second serverless execution limit.
const PRIMARY_TIMEOUT_MS = 4200;
const FALLBACK_TIMEOUT_MS = 3800;

const EXACT_ALLOWED_ORIGINS = new Set([
  'https://businesstap.in',
  'https://www.businesstap.in'
]);

const SUPPORTED_LANGUAGES = ['en', 'hinglish', 'hi', 'mr', 'gu', 'ta', 'te', 'kn', 'bn'];

// Diverse customer angles rotated per call so consecutive requests stay varied
const REVIEW_ANGLES = [
  'first-time visit that felt welcoming right away',
  'returning customer consistency and dependability',
  'urgent need handled smoothly without stress',
  'honest guidance with zero pushy upselling',
  'neat attention to detail and finishing quality',
  'calm, respectful, and unhurried atmosphere',
  'on-time execution and respected schedule',
  'smooth booking, billing, or handover experience',
  'helpful follow-up or after-service support',
  'would comfortably refer family or a colleague',
  'solid overall quality and durability noticed',
  'clear and straightforward communication',
  'small extra gesture or thoughtful care',
  'clean, organized, and well-maintained setup',
  'accurate work matching what was promised',
  'friendly everyday reliability worth coming back for'
];

// Read any extra comma-separated allowed origins from environment
function getExtraAllowedOrigins() {
  const raw = String(process.env.ALLOWED_ORIGINS || '');
  const set = new Set();
  raw.split(',').forEach((entry) => {
    const cleaned = entry.trim().replace(/\/+$/, '').toLowerCase();
    if (cleaned) set.add(cleaned);
  });
  return set;
}

// Validate Origin header against explicit allowlist, *.netlify.app, localhost, and same host
function isOriginAllowed(origin, headers = {}) {
  if (!origin) return true; // Direct browser GET health check or server-to-server call

  let parsed;
  try {
    parsed = new URL(origin);
  } catch (err) {
    return false;
  }

  const normalized = `${parsed.protocol}//${parsed.host}`.toLowerCase();

  // Always allow same-origin requests (e.g., user attaches a custom domain before updating ALLOWED_ORIGINS)
  const reqHost = String(headers['x-forwarded-host'] || headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (reqHost && parsed.host.toLowerCase() === reqHost) return true;

  if (EXACT_ALLOWED_ORIGINS.has(normalized)) return true;
  if (getExtraAllowedOrigins().has(normalized)) return true;

  // Allow Netlify deploy previews & production *.netlify.app domains
  if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase().endsWith('.netlify.app')) {
    return true;
  }

  // Allow local development
  if (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  ) {
    return true;
  }

  return false;
}

// Construct standard CORS + JSON response headers
function buildCorsHeaders(origin) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
  } else {
    headers['Access-Control-Allow-Origin'] = '*';
  }
  return headers;
}

function jsonResponse(statusCode, payload, origin) {
  return {
    statusCode,
    headers: buildCorsHeaders(origin),
    body: JSON.stringify(payload)
  };
}

// Safely decode UTF-8 request bodies (critical for Devanagari & regional scripts)
function decodeRequestBody(event) {
  if (!event.body) return '';
  if (event.isBase64Encoded) {
    return Buffer.from(event.body, 'base64').toString('utf8');
  }
  return String(event.body);
}

// Resolve language code consistently for both index.html and standalone API callers:
// - index.html sends: { language: 'hinglish', lang: 'hi' } for Hinglish
//                     { language: 'hi', lang: 'hn' }       for Hindi (Devanagari)
// - Direct callers may send: { lang: 'hi' } (Hinglish) or { lang: 'hn' } (Hindi)
function resolveLanguageKey(body = {}) {
  const rawLang = String(body.lang || '').trim().toLowerCase();
  const rawLanguage = String(body.language || '').trim().toLowerCase();

  if (rawLanguage === 'hinglish' || rawLang === 'hinglish') return 'hinglish';
  if (rawLang === 'hn') return 'hn';
  if (rawLang === 'hi') return 'hinglish';
  if (rawLanguage === 'hi') return 'hn';

  const candidate = rawLang || rawLanguage || 'en';
  if (['en', 'mr', 'gu', 'ta', 'te', 'kn', 'bn'].includes(candidate)) return candidate;
  return 'en';
}

// Strict script and tone rules per language
function getLanguageInstruction(langKey) {
  const map = {
    en: 'Write in natural, casual everyday Indian English. Sound like a genuine local customer, never corporate or robotic.',
    hinglish: 'Write in natural Hinglish strictly using the Roman/Latin alphabet ONLY (zero Devanagari script). Mix everyday Hindi & English naturally like real Indian Google reviewers.',
    hn: 'Write strictly in Hindi using Devanagari script (हिंदी) with natural, polite everyday grammar.',
    mr: 'Write strictly in Marathi using Devanagari script (मराठी) with natural, polite everyday grammar.',
    gu: 'Write strictly in Gujarati using Gujarati script (ગુજરાતી) with natural, polite everyday grammar.',
    ta: 'Write strictly in Tamil using Tamil script (தமிழ்) with natural, polite everyday grammar.',
    te: 'Write strictly in Telugu using Telugu script (తెలుగు) with natural, polite everyday grammar.',
    kn: 'Write strictly in Kannada using Kannada script (ಕನ್ನಡ) with natural, polite everyday grammar.',
    bn: 'Write strictly in Bengali using Bengali script (বাংলা) with natural, polite everyday grammar.'
  };
  return map[langKey] || map.en;
}

// Pick 4 distinct random angles from REVIEW_ANGLES
function pickFourAngles() {
  const pool = [...REVIEW_ANGLES];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 4);
}

// Normalize incoming keywords / highlights array cleanly
function normalizeStringList(val, maxItems = 12) {
  if (Array.isArray(val)) {
    return [...new Set(val.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, maxItems);
  }
  if (typeof val === 'string') {
    return [...new Set(val.split(',').map((x) => x.trim()).filter(Boolean))].slice(0, maxItems);
  }
  return [];
}

// Choose lowest valid thinkingLevel per model family to guarantee fast response times.
// IMPORTANT: gemini-4-hydrogen rejects "minimal" — it must use "low".
//            gemini-3.5-flash-lite supports "minimal" (fastest).
function buildGenerationConfig(modelName) {
  const lower = String(modelName || '').toLowerCase();
  const cfg = {
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'OBJECT',
      properties: {
        reviews: {
          type: 'ARRAY',
          items: { type: 'STRING' }
        }
      },
      required: ['reviews']
    },
    maxOutputTokens: 2048
  };

  // Avoid custom temperature / topP / thinkingBudget (ignored or rejected on Gemini 3.5 / 4.x)
  if (!lower.includes('gemini-2.5')) {
    const requiresLow =
      lower.includes('hydrogen') ||
      lower.includes('gemini-4') ||
      lower.includes('carbon') ||
      lower.includes('neon') ||
      lower.includes('argon');
    cfg.thinkingConfig = {
      thinkingLevel: requiresLow ? 'low' : 'minimal'
    };
  }

  return cfg;
}

// Build description-first system and user prompts tailored to any business
function buildPrompts(body) {
  const shopObj = body && typeof body.shop === 'object' && body.shop !== null ? body.shop : {};
  const businessName = String(shopObj.name || body.businessName || 'this business').trim();
  const area = String(shopObj.area || body.area || '').trim();
  const category = String(shopObj.categoryLabel || body.category || 'Local Business').trim();
  const industry = String(shopObj.industry || body.industry || '').trim();
  const description = String(shopObj.description || body.description || '').trim().slice(0, 900);
  const products = String(shopObj.products || body.products || '').trim().slice(0, 400);
  const services = String(shopObj.services || body.services || '').trim().slice(0, 400);
  const staffName = String(body.staffName || '').trim().slice(0, 80);
  const serviceItem = String(body.serviceItem || '').trim().slice(0, 120);

  const highlights = normalizeStringList([
    ...(Array.isArray(body.highlights) ? body.highlights : []),
    ...normalizeStringList(shopObj.keywords)
  ], 10);

  const avoidOpeners = normalizeStringList(body.avoidOpeners, 16);
  const avoidPhrases = normalizeStringList(body.avoidPhrases, 20);

  const rawRating = Number(body.rating);
  const rating = Number.isFinite(rawRating) && rawRating >= 1 && rawRating <= 5 ? Math.round(rawRating) : 5;

  const langKey = resolveLanguageKey(body);
  const angles = pickFourAngles();
  const nameSlot = Math.floor(Math.random() * 4) + 1;

  const systemText = [
    'You write authentic, human-sounding Google Maps customer reviews for local businesses.',
    getLanguageInstruction(langKey),
    'Strictly infer what the business actually sells or does from the provided category, description, products, and services.',
    'Never leak unrelated industry terms (for example: do not write "great trainers" for a cycle shop, "taste" for a contractor, or "salon" spelled as "saloon").',
    'Never invent fake discounts, prices, warranties, or unmentioned features.',
    'Avoid AI clichés such as: "top-notch", "exceeded expectations", "seamless", "unparalleled", "hidden gem", "worth every rupee", "transparent pricing", "highly recommend!", "must-visit", "game changer", "second to none", or "best in town".',
    'Return valid JSON matching { "reviews": [string, string, string, string] } with exactly 4 genuinely different reviews.'
  ].join(' ');

  const lines = [
    `Generate 4 unique Google reviews for a ${rating}-star customer experience.`,
    `Business Name: ${businessName}`,
    `Category / Type: ${category}`,
    industry ? `Industry: ${industry}` : '',
    area ? `Location / Area: ${area}` : '',
    description ? `What the business does: ${description}` : '',
    products ? `Products / Items: ${products}` : '',
    services ? `Services / Offerings: ${services}` : '',
    highlights.length ? `Customer-picked highlights: ${highlights.join(', ')}` : '',
    serviceItem ? `Specific item/service used: ${serviceItem} (weave naturally into 2 reviews)` : '',
    staffName ? `Staff/owner/doctor mentioned: ${staffName} (mention naturally in 1–2 reviews)` : '',
    '',
    'Strict anti-repetition & variety rules:',
    `- Use 4 distinct angles: (1) ${angles[0]}; (2) ${angles[1]}; (3) ${angles[2]}; (4) ${angles[3]}.`,
    `- Mention the exact business name "${businessName}" in ONLY review #${nameSlot} (not in the other 3).`,
    '- Vary length naturally: 1 crisp sentence, 2 balanced sentences, 2 warm sentences, and 1 brief realistic 2–3 sentence story.',
    '- Every review must start with different opening words and different phrasing.',
    rating >= 4
      ? '- Keep tone warm, genuine, and positive matching a real 4–5 star visit.'
      : '- Keep tone polite, honest, and balanced matching the star rating.',
    avoidOpeners.length ? `- Do NOT start any review with: ${avoidOpeners.join(' | ')}` : '',
    avoidPhrases.length ? `- Avoid repeating these phrases: ${avoidPhrases.join(' | ')}` : ''
  ].filter(Boolean);

  return { systemText, userText: lines.join('\n'), langKey };
}

// Extract and clean review strings while skipping internal thought parts
function parseReviewsFromGeminiJson(apiJson) {
  const parts = apiJson?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return [];

  const combinedText = parts
    .filter((p) => p && !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();

  if (!combinedText) return [];

  // Strip accidental markdown fences if a model ever wraps JSON
  const cleaned = combinedText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return [];
  }

  let list = [];
  if (Array.isArray(parsed?.reviews)) {
    list = parsed.reviews;
  } else if (typeof parsed?.review === 'string') {
    list = [parsed.review];
  }

  const seen = new Set();
  const out = [];
  for (const item of list) {
    const text = String(item || '')
      .trim()
      .replace(/^["“”]+|["“”]+$/g, '')
      .trim();
    if (!text || text.length < 12) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

// Invoke a single Gemini model via REST API with strict AbortController timeout
async function callGeminiModel({ apiKey, model, systemText, userText, timeoutMs }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemText }]
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userText }]
          }
        ],
        generationConfig: buildGenerationConfig(model)
      })
    });

    if (!response.ok) {
      return { ok: false, reason: `http-${response.status}`, reviews: [] };
    }

    const data = await response.json();
    const reviews = parseReviewsFromGeminiJson(data);

    // Keep any valid non-empty reviews instead of discarding 3 good results if 1 was dropped
    if (!reviews.length) {
      return { ok: false, reason: 'empty-output', reviews: [] };
    }

    return { ok: true, reason: 'ok', reviews, model };
  } catch (err) {
    const isTimeout = err && err.name === 'AbortError';
    return { ok: false, reason: isTimeout ? 'timeout' : 'network-error', reviews: [] };
  } finally {
    clearTimeout(timer);
  }
}

exports.handler = async (event) => {
  const headers = event.headers || {};
  const origin = headers.origin || headers.Origin || '';
  const method = String(event.httpMethod || 'GET').toUpperCase();

  // CORS gate
  if (!isOriginAllowed(origin, headers)) {
    return jsonResponse(403, { ok: false, error: 'Origin not allowed.' }, origin);
  }

  // Preflight
  if (method === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: buildCorsHeaders(origin),
      body: ''
    };
  }

  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();

  // Health-check endpoint: open /.netlify/functions/generate-reviews in browser to verify setup
  if (method === 'GET') {
    return jsonResponse(200, {
      ok: true,
      configured: Boolean(apiKey),
      model: PRIMARY_MODEL,
      fallbackModel: FALLBACK_MODEL,
      languages: SUPPORTED_LANGUAGES
    }, origin);
  }

  if (method !== 'POST') {
    return jsonResponse(405, { ok: false, error: 'Method not allowed. Use GET or POST.' }, origin);
  }

  if (!apiKey) {
    return jsonResponse(503, {
      ok: false,
      error: 'GEMINI_API_KEY is not configured in Netlify Environment Variables.',
      reason: 'missing-key'
    }, origin);
  }

  let body;
  try {
    const rawText = decodeRequestBody(event);
    body = rawText ? JSON.parse(rawText) : {};
  } catch (err) {
    return jsonResponse(400, { ok: false, error: 'Invalid JSON request body.' }, origin);
  }

  const { systemText, userText } = buildPrompts(body);

  // Attempt 1: Fast primary model (gemini-3.5-flash-lite)
  const primaryRes = await callGeminiModel({
    apiKey,
    model: PRIMARY_MODEL,
    systemText,
    userText,
    timeoutMs: PRIMARY_TIMEOUT_MS
  });

  if (primaryRes.ok) {
    return jsonResponse(200, {
      review: primaryRes.reviews[0],
      reviews: primaryRes.reviews,
      source: 'gemini-netlify',
      model: primaryRes.model
    }, origin);
  }

  // Attempt 2: Fast fallback model (gemini-4-hydrogen with low thinking level)
  if (FALLBACK_MODEL && FALLBACK_MODEL !== PRIMARY_MODEL) {
    const fallbackRes = await callGeminiModel({
      apiKey,
      model: FALLBACK_MODEL,
      systemText,
      userText,
      timeoutMs: FALLBACK_TIMEOUT_MS
    });

    if (fallbackRes.ok) {
      return jsonResponse(200, {
        review: fallbackRes.reviews[0],
        reviews: fallbackRes.reviews,
        source: 'gemini-netlify',
        model: fallbackRes.model
      }, origin);
    }

    return jsonResponse(502, {
      ok: false,
      error: 'AI review generation failed on both primary and fallback models.',
      reason: `${primaryRes.reason}|${fallbackRes.reason}`
    }, origin);
  }

  return jsonResponse(502, {
    ok: false,
    error: 'AI review generation failed.',
    reason: primaryRes.reason
  }, origin);
};
