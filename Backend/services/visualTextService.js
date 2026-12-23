import { createWorker } from 'tesseract.js';
import axios from 'axios';
import FormData from 'form-data';
import { isGarbageTitle, isPlaceholderTitle, firstUsefulTitleLine } from '../utils/contentQuality.js';
import { getVisionServiceUrl, getGatewayApiKey } from '../config/gateway.js';
import aiConfig from '../config/aiConfig.js';
import { formatGatewayError } from '../utils/gatewayError.js';

let gatewayVisionDisabledUntil = 0;
let consecutiveVisionFailures = 0;

function dataUrlToBuffer(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = /^data:[^;]+;base64,(.+)$/.exec(dataUrl);
  if (!match) return null;
  return Buffer.from(match[1], 'base64');
}

function gatewayBaseUrl() {
  return getVisionServiceUrl();
}

function gatewayHeaders(extra = {}) {
  const headers = { ...extra };
  const apiKey = getGatewayApiKey();
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }
  return headers;
}

function cleanOcrText(text) {
  return String(text || '')
    .replace(/\u0000/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/[|¦]/g, 'I')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 1 && !/^[\W_]+$/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isUsefulText(text) {
  const t = String(text || '').trim();
  if (t.length < 24) return false;
  const tokens = t.split(/\s+/).filter(w => w.length >= 2);
  if (tokens.length >= 4) return true;
  return /[\u0980-\u09FF\u0B80-\u0BFF\u4E00-\u9FFF]/.test(t);
}

export function extractEmbeddedRasterImages(buffer) {
  const images = [];
  if (!buffer || !Buffer.isBuffer(buffer)) return images;

  const pushJpeg = (start, end) => {
    const slice = buffer.subarray(start, end);
    if (slice.length < aiConfig.vision.minImageBytes) return;
    images.push({
      id: `img_embedded_${images.length + 1}`,
      fileName: `embedded-${images.length + 1}.jpg`,
      mimetype: 'image/jpeg',
      buffer: Buffer.from(slice),
      dataUrl: `data:image/jpeg;base64,${slice.toString('base64')}`,
      name: `Embedded visual ${images.length + 1}`,
      descr: '',
      sizeBytes: slice.length
    });
  };

  const pushPng = (start, end) => {
    const slice = buffer.subarray(start, end);
    if (slice.length < aiConfig.vision.minImageBytes) return;
    images.push({
      id: `img_embedded_${images.length + 1}`,
      fileName: `embedded-${images.length + 1}.png`,
      mimetype: 'image/png',
      buffer: Buffer.from(slice),
      dataUrl: `data:image/png;base64,${slice.toString('base64')}`,
      name: `Embedded visual ${images.length + 1}`,
      descr: '',
      sizeBytes: slice.length
    });
  };

  for (let i = 0; i < buffer.length - 3; i++) {
    if (buffer[i] === 0xff && buffer[i + 1] === 0xd8 && buffer[i + 2] === 0xff) {
      for (let j = i + 4; j < buffer.length - 1; j++) {
        if (buffer[j] === 0xff && buffer[j + 1] === 0xd9) {
          pushJpeg(i, j + 2);
          i = j + 1;
          break;
        }
      }
    }
  }

  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngEnd = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  let searchFrom = 0;
  while (searchFrom < buffer.length) {
    const start = buffer.indexOf(pngSig, searchFrom);
    if (start < 0) break;
    const end = buffer.indexOf(pngEnd, start + 8);
    if (end < 0) break;
    pushPng(start, end + 8);
    searchFrom = end + 8;
  }

  return images;
}

function teachingImagesForSlide(slide) {
  const images = Array.isArray(slide?.images) ? slide.images : [];
  const unique = [];
  for (const img of images) {
    const key = img.mediaPath || img.id || img.fileName;
    if (!key || unique.some(u => (u.mediaPath || u.id || u.fileName) === key)) continue;
    unique.push(img);
  }
  const large = unique
    .filter(img => (img.sizeBytes || 0) >= Math.max(aiConfig.vision.minImageBytes, 25000) || (img.dataUrl && img.dataUrl.length > 40000))
    .sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
  if (large.length > 0) return large;
  return unique.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0)).slice(0, 1);
}

function visionPrompt({ label, fileName, contextText }) {
  const where = [label, fileName ? `of the training file "${fileName}"` : ''].filter(Boolean).join(' ');
  const context = String(contextText || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  return [
    `This image is ${where || 'from a training document'}. A teacher will use your answer to explain it to learners.`,
    '1. Transcribe every visible word exactly, in its original language (titles, labels, table cells, captions).',
    '2. Describe every diagram, chart, table, flowchart, screenshot, photo or illustration: what it shows, its parts and labels, and any numbers, steps, trends or relationships.',
    '3. In one or two sentences, say what a learner should understand from this image.',
    'Describe only what is visible. Do not invent content or reuse content from other pages.',
    'If the image is purely decorative (logo, background, border, icon) reply with exactly: DECORATIVE',
    context ? `Text printed around this image, for context only (do not repeat it): ${context}` : ''
  ].filter(Boolean).join('\n');
}

/**
 * Sends one image to the vision model (LLM_VISION_MODEL, e.g. qwen2.5vl:7b) through the
 * shared gateway: POST {VISION_SERVICE_URL}{VISION_ENDPOINT_PATH} (default /api/v1/vision/analyze)
 * with multipart fields image, question, model.
 * Returns the explanation text, or null when vision is unavailable or the image is decorative.
 */
export async function analyzeImageWithVision(img, { label = '', fileName = '', contextText = '', question = '' } = {}) {
  if (!aiConfig.vision.enabled) return null;
  if (Date.now() < gatewayVisionDisabledUntil) return null;
  const gateway = gatewayBaseUrl();
  if (!gateway) return null;

  // Skip unreachable private LAN addresses (192.168.x.x, 10.x.x.x) unless explicitly permitted
  const isPrivateIp = /^https?:\/\/(?:192\.168\.|10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/i.test(gateway);
  if (isPrivateIp && !process.env.ALLOW_PRIVATE_GATEWAY) {
    return null;
  }

  // The gateway accepts PNG, JPEG and WebP; other formats go to OCR instead.
  const mimetype = String(img.mimetype || 'image/png').toLowerCase();
  if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(mimetype)) return null;

  const buf = img.buffer || dataUrlToBuffer(img.dataUrl);
  if (!buf) return null;

  const form = new FormData();
  form.append('image', buf, {
    filename: img.fileName || 'image.png',
    contentType: img.mimetype || 'image/png'
  });
  form.append('question', question || visionPrompt({ label, fileName, contextText }));
  if (aiConfig.vision.model) form.append('model', aiConfig.vision.model);

  try {
    const response = await axios.post(`${gateway}${aiConfig.vision.endpointPath}`, form, {
      headers: gatewayHeaders(form.getHeaders()),
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      timeout: aiConfig.vision.timeoutMs
    });

    consecutiveVisionFailures = 0;
    const raw = response.data?.explanation ?? response.data?.response ?? response.data?.text ?? '';
    const explanation = cleanOcrText(String(raw).replace(/<think>[\s\S]*?<\/think>/gi, ''));
    if (/^DECORATIVE\.?$/i.test(explanation)) {
      img.decorative = true;
      return null;
    }
    return explanation && explanation.length > 30 ? explanation : null;
  } catch (err) {
    consecutiveVisionFailures++;
    const mapped = formatGatewayError(err);
    if (consecutiveVisionFailures >= aiConfig.vision.failureThreshold) {
      // Circuit breaker: stop calling an unreachable vision service so uploads are not blocked.
      gatewayVisionDisabledUntil = Date.now() + aiConfig.vision.cooldownMs;
      consecutiveVisionFailures = 0;
      console.warn(`[VisualText] Vision failed ${aiConfig.vision.failureThreshold} times in a row (${mapped}). Pausing image analysis for ${Math.round(aiConfig.vision.cooldownMs / 1000)}s.`);
    } else {
      console.warn(`[VisualText] Vision analysis failed for ${label || img.fileName || 'image'}: ${mapped}`);
    }
    return null;
  }
}

/** Backward-compatible name used by older callers. */
export async function analyzeImageWithQwen(img, slideNumber) {
  return analyzeImageWithVision(img, { label: `slide ${slideNumber || '?'}` });
}

export async function ocrFallback(images) {
  const pending = images
    .filter(img => !img.ocrText && !img.visionText)
    .slice(0, aiConfig.vision.ocrFallbackMaxImages);
  if (pending.length === 0) return;

  let worker = null;
  try {
    worker = await createWorker('eng', 1, {
      errorHandler: (err) => {
        console.warn('[VisualText] Tesseract worker non-fatal error caught:', err?.message || err);
      }
    });
    for (const img of pending) {
      const buf = img.buffer || dataUrlToBuffer(img.dataUrl);
      if (!buf || buf.length < 500) continue;
      try {
        const result = await Promise.race([
          worker.recognize(buf),
          new Promise((_, reject) => setTimeout(() => reject(new Error('OCR recognition timeout')), aiConfig.vision.ocrTimeoutMs))
        ]);
        const text = cleanOcrText(result?.data?.text);
        if (isUsefulText(text)) {
          img.ocrText = text;
        }
      } catch (err) {
        console.warn(`[VisualText] OCR skipped for ${img.fileName || img.id}:`, err?.message || err);
      }
    }
  } catch (err) {
    console.warn('[VisualText] OCR worker error:', err?.message || err);
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch (_) {}
    }
  }
}

export async function ocrImageBuffers(images = []) {
  const candidates = images
    .filter(img => img && (img.mimetype || '').startsWith('image/') && img.mimetype !== 'image/svg+xml')
    .filter(img => (img.sizeBytes || 0) >= aiConfig.vision.minImageBytes || (img.dataUrl && img.dataUrl.length > 20000))
    .sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0))
    .slice(0, aiConfig.vision.maxImagesPerDocument);

  if (candidates.length === 0) return images;
  await ocrFallback(candidates);
  return images;
}

function unitText(unit) {
  if (!unit) return '';
  if (Array.isArray(unit.paragraphs) || Array.isArray(unit.bulletPoints)) {
    return [...(unit.headings || []), ...(unit.bulletPoints || []), ...(unit.paragraphs || [])].join(' ').trim();
  }
  return String(unit.text || '').replace(/^---[^\n]*---\s*/, '').trim();
}

/** The images worth analysing for one slide or page: the full render when there is one. */
function imagesToAnalyze(unit) {
  const images = Array.isArray(unit?.images) ? unit.images : [];
  const fullRender = unit.fullSlideImage || unit.pageImage ||
    images.find(img => /^full_(slide|page)_/.test(String(img.id || '')));
  if (fullRender) return [fullRender];
  return teachingImagesForSlide(unit).slice(0, 2);
}

async function runWithConcurrency(items, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

/**
 * Reads and explains the images inside an uploaded document so their content becomes
 * searchable chunks for the AI tutor.
 *
 * Every slide and page that carries an image is a candidate. Text-less ones go first,
 * then pages known to contain pictures, then the rest (VISION_ANALYZE_PAGES_WITH_TEXT),
 * up to VISION_MAX_IMAGES_PER_DOCUMENT. Explanations are appended to the slide/page text,
 * never replacing it. Tesseract OCR covers images the vision model could not read.
 */
export async function enrichDocumentVisuals(doc) {
  if (!doc) return doc;

  const slides = Array.isArray(doc.slides) ? doc.slides : [];
  const pages = slides.length === 0 && Array.isArray(doc.pages) ? doc.pages : [];
  const fileName = doc.fileName || '';
  const threshold = aiConfig.vision.textlessThresholdChars;

  // 1. Collect targets: one per slide/page, plus images not attached to any page.
  const targets = [];
  for (const slide of slides) {
    const imgs = imagesToAnalyze(slide);
    if (imgs.length === 0) continue;
    targets.push({ kind: 'slide', unit: slide, number: slide.slideNumber, images: imgs, text: unitText(slide) });
  }
  for (const page of pages) {
    const imgs = imagesToAnalyze(page);
    if (imgs.length === 0) continue;
    targets.push({ kind: 'page', unit: page, number: page.page_number || page.pageNumber, images: imgs, text: unitText(page) });
  }
  const attached = new Set(targets.flatMap(t => t.images));
  const looseImages = (Array.isArray(doc.images) ? doc.images : [])
    .filter(img => !attached.has(img) && !/^full_(slide|page)_/.test(String(img.id || '')))
    .filter(img => (img.mimetype || 'image/png') !== 'image/svg+xml')
    .filter(img => (img.sizeBytes || 0) >= aiConfig.vision.minImageBytes || (img.dataUrl && img.dataUrl.length > 20000));
  looseImages.forEach((img, idx) => {
    targets.push({ kind: 'image', unit: null, number: idx + 1, images: [img], text: '' });
  });

  // 2. Prioritise: text-less first, then pages known to hold pictures, then everything else.
  const priority = t => {
    if (t.text.length < threshold) return 0;
    if (t.kind === 'image') return 1;
    if (t.images.some(img => (img.embeddedImageCount || 0) > 0) || t.kind === 'slide') return 2;
    return 3;
  };
  const eligible = targets
    .filter(t => aiConfig.vision.analyzePagesWithText || t.text.length < threshold || t.kind === 'image')
    .sort((a, b) => priority(a) - priority(b) || (a.number || 0) - (b.number || 0));

  let budget = aiConfig.vision.maxImagesPerDocument;
  const selected = [];
  for (const t of eligible) {
    if (budget <= 0) break;
    t.images = t.images.slice(0, budget);
    budget -= t.images.length;
    selected.push(t);
  }
  if (targets.length > selected.length) {
    console.log(`[VisualText] Analysing ${selected.length} of ${targets.length} visual area(s) (VISION_MAX_IMAGES_PER_DOCUMENT=${aiConfig.vision.maxImagesPerDocument}).`);
  }

  // 3. Vision model, a few images at a time, with a per-document cache for repeated images.
  const visionCache = new Map();
  const visionModelLabel = aiConfig.vision.model || 'gateway default vision model';
  if (selected.length > 0 && aiConfig.vision.enabled) {
    console.log(`[VisualText] Analysing ${selected.reduce((n, t) => n + t.images.length, 0)} image(s) in "${fileName}" with ${visionModelLabel}...`);
  }
  await runWithConcurrency(selected, aiConfig.vision.concurrency, async (t) => {
    for (const img of t.images) {
      if (img.visionText) continue;
      const cacheKey = img.mediaPath || `${img.sizeBytes}:${img.fileName || img.id || ''}`;
      if (visionCache.has(cacheKey)) {
        img.visionText = visionCache.get(cacheKey);
        continue;
      }
      const label = t.kind === 'image' ? `image ${t.number}` : `${t.kind} ${t.number ?? '?'}`;
      const explanation = await analyzeImageWithVision(img, { label, fileName, contextText: t.text });
      if (explanation) {
        visionCache.set(cacheKey, explanation);
        img.visionText = explanation;
        img.descr = explanation.slice(0, 280);
      }
    }
  });

  // 4. OCR for text-less areas the vision model could not read.
  const stillNeedOcr = selected
    .filter(t => t.text.length < threshold || t.kind === 'image')
    .flatMap(t => t.images)
    .filter(img => !img.visionText && !img.ocrText && !img.decorative);
  if (stillNeedOcr.length > 0) {
    await ocrFallback(stillNeedOcr);
  }

  // 5. Append what was understood to the slide/page text so the chunker indexes it.
  const looseSections = [];
  for (const t of targets) {
    const visualText = t.images
      .map(img => img.visionText || img.ocrText)
      .filter(txt => txt && txt.length > 5)
      .join('\n\n');
    if (!visualText) continue;

    if (t.kind === 'slide') {
      const slide = t.unit;
      if (!slide.paragraphs) slide.paragraphs = [];
      if (!slide.paragraphs.includes(visualText)) slide.paragraphs.push(visualText);
      const marker = `[Content of the image on slide ${slide.slideNumber}]`;
      if (isGarbageTitle(slide.title) || isPlaceholderTitle(slide.title) || /^Slide \d+$/i.test(slide.title || '')) {
        // Slide text is sometimes typed into the title box: keep it as text before renaming.
        const typed = String(slide.title || '').trim();
        if (typed.length > 90) {
          slide.fullText = String(slide.fullText || '').replace(/^--- Slide \d+:[\s\S]*? ---/, `--- Slide ${slide.slideNumber}: Slide ${slide.slideNumber} ---`);
          slide.fullText = `${slide.fullText}\n${typed}`.trim();
        }
        slide.title = firstUsefulTitleLine(visualText) || `Slide ${slide.slideNumber}`;
      }
      const header = `--- Slide ${slide.slideNumber}: ${slide.title} ---`;
      const base = String(slide.fullText || header).replace(/^--- Slide \d+:[^\n]*---/, header);
      slide.fullText = base.includes(marker) ? base : `${base}\n\n${marker}:\n${visualText}`.trim();
    } else if (t.kind === 'page') {
      const page = t.unit;
      const pageNo = page.page_number || page.pageNumber;
      const marker = `[Content of the image on page ${pageNo}]`;
      const existing = String(page.text || '');
      if (!existing.includes(marker) && !existing.includes(visualText.slice(0, 200))) {
        page.text = `${page.text || ''}\n\n${marker}:\n${visualText}`.trim();
      }
      if (!page.title || isGarbageTitle(page.title) || /^Page \d+$/i.test(page.title)) {
        page.title = firstUsefulTitleLine(visualText) || page.title;
      }
    } else {
      looseSections.push(`[Image ${t.number}${t.images[0]?.name ? `: ${t.images[0].name}` : ''}]:\n${visualText}`);
    }
  }

  // 6. Rebuild the document text from the enriched units.
  if (slides.length > 0) {
    doc.text = slides.map(s => s.fullText).filter(Boolean).join('\n\n');
  } else if (pages.length > 0) {
    doc.text = pages.map(p => p.text).filter(Boolean).join('\n\n');
  }
  if (looseSections.length > 0) {
    const figures = `--- Figures and images ---\n\n${looseSections.join('\n\n')}`;
    doc.text = [doc.text, figures].filter(Boolean).join('\n\n');
    if (pages.length > 0) {
      const last = pages[pages.length - 1];
      last.text = [last.text, figures].filter(Boolean).join('\n\n');
    }
  }

  doc.images = slides.length > 0
    ? [...new Set([...slides.flatMap(s => s.images || []), ...looseImages])]
    : (doc.images || []);

  for (const img of doc.images) {
    delete img.buffer;
  }

  const analyzed = targets.flatMap(t => t.images).filter(img => img.visionText || img.ocrText).length;
  console.log(`[VisualText] Image text attached for ${analyzed} image(s) across ${slides.length || pages.length} ${slides.length ? 'slide' : 'page'}(s) of "${fileName}".`);
  return doc;
}

export function formatSlideVisualsForPrompt(slide) {
  if (!slide?.images?.length) return '';
  return teachingImagesForSlide(slide).map(img => {
    const text = img.visionText || img.ocrText;
    const ocr = text ? `\nVisible content in this visual:\n${text}` : '';
    return `[Visual ${img.id || img.fileName}] ${img.name || 'Slide image'}${ocr}`;
  }).join('\n');
}
