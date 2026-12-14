/**
 * Central AI configuration for SkillBridge.
 *
 * Every model name, service URL, limit and timeout used by the AI pipeline is read
 * here from environment variables. No other file should hardcode a model name or URL:
 * import aiConfig instead. Documented in Backend/.env.example.
 */
import dotenv from 'dotenv';

dotenv.config();

function str(name, fallback = '') {
  const value = process.env[name];
  return value === undefined || value === null ? fallback : String(value).trim();
}

function firstStr(names, fallback = '') {
  for (const name of names) {
    const value = str(name);
    if (value) return value;
  }
  return fallback;
}

function int(name, fallback) {
  const parsed = Number.parseInt(str(name), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(name, fallback = false) {
  const value = str(name).toLowerCase();
  if (!value) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value);
}

function url(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

/**
 * LLM_REASONING_EFFORT controls gpt-oss reasoning: low | medium | high.
 * "off" / "false" sends think:false (for models such as Qwen that can disable thinking).
 */
function reasoningEffort() {
  const value = str('LLM_REASONING_EFFORT', 'low').toLowerCase();
  if (['off', 'false', 'none', '0'].includes(value)) return false;
  return ['low', 'medium', 'high'].includes(value) ? value : 'low';
}

function buildConfig() {
  return {
    // Text LLM served by the shared gateway (e.g. gpt-oss:20b). SKILLBRIDGE_MODEL is the legacy name.
    chatModel: firstStr(['LLM_CHAT_MODEL', 'SKILLBRIDGE_MODEL']),
    reasoningEffort: reasoningEffort(),
    // Qwen 3.x understands a "/no_think" prefix; gpt-oss does not, so this stays off by default.
    noThinkPrefix: bool('LLM_NO_THINK_PREFIX', false),
    chatTimeoutMs: int('LLM_CHAT_TIMEOUT_MS', 45000),
    jsonTimeoutMs: int('LLM_JSON_TIMEOUT_MS', 90000),
    maxPromptChars: int('LLM_MAX_PROMPT_CHARS', 20000),
    temperature: Number.parseFloat(str('LLM_TEMPERATURE', '0.2')) || 0.2,

    // AI tutor (ARIA) chat: how much course material is retrieved and sent with each question.
    tutor: {
      timeoutMs: int('LLM_TUTOR_TIMEOUT_MS', 45000),
      ragTopK: Math.max(1, int('TUTOR_RAG_TOP_K', 4)),
      contextChars: int('TUTOR_CONTEXT_CHARS', 4000),
    },

    // Teacher video lecture (lesson "explain"): prompt template file and its version tag.
    // Changing LECTURE_STYLE makes every lesson regenerate its cached lecture once.
    lecture: {
      promptFile: str('TEACHER_LECTURE_PROMPT_FILE', 'prompts/teacher-lecture.md'),
      style: str('LECTURE_STYLE', 'beats-v1'),
      minBeats: Math.max(1, int('LECTURE_MIN_BEATS', 3)),
      maxBeats: Math.max(1, int('LECTURE_MAX_BEATS', 5)),
      sourceChars: int('LECTURE_SOURCE_CHARS', 6000),
    },

    // Course videos (rendered by the gateway's video-generation engines)
    video: {
      autoGenerate: bool('AUTO_GENERATE_COURSE_VIDEO', true),
      languages: str('VIDEO_LANGUAGES', 'en,te,ta,bn,hi')
        .split(',').map((l) => l.trim().toLowerCase()).filter(Boolean),
      // slides + ARIA's voice + subtitles. The avatar engine is not installed on the server.
      layout: str('VIDEO_LAYOUT', 'slides_with_audio'),
      jobTimeoutMs: int('VIDEO_JOB_TIMEOUT_MS', 45 * 60 * 1000),
      // SkillBridge's own extracted text (with image descriptions) is sent to the video engine.
      // The original file is attached only when that text is shorter than this, or always if
      // VIDEO_SEND_SOURCE_FILE=true.
      minTextChars: int('VIDEO_MIN_TEXT_CHARS', 300),
      sendSourceFile: bool('VIDEO_SEND_SOURCE_FILE', false),
    },

    vision: {
      // Vision model on the same GPU server (e.g. qwen2.5vl:7b). gpt-oss cannot read images.
      model: str('LLM_VISION_MODEL'),
      enabled: bool('VISION_ENABLED', true),
      endpointPath: str('VISION_ENDPOINT_PATH', '/api/v1/vision/analyze'),
      timeoutMs: int('VISION_TIMEOUT_MS', 90000),
      // Most images analysed per uploaded file (each costs a few seconds of GPU time).
      maxImagesPerDocument: int('VISION_MAX_IMAGES_PER_DOCUMENT', 40),
      concurrency: Math.max(1, int('VISION_CONCURRENCY', 2)),
      // true: also analyse pages/slides that already have text (diagrams, charts, photos).
      analyzePagesWithText: bool('VISION_ANALYZE_PAGES_WITH_TEXT', true),
      // Pages/slides with less text than this are always analysed first.
      textlessThresholdChars: int('VISION_TEXTLESS_THRESHOLD_CHARS', 50),
      minImageBytes: int('VISION_MIN_IMAGE_BYTES', 12000),
      failureThreshold: Math.max(1, int('VISION_FAILURE_THRESHOLD', 3)),
      cooldownMs: int('VISION_COOLDOWN_MS', 5 * 60 * 1000),
      ocrFallbackMaxImages: int('VISION_OCR_FALLBACK_MAX_IMAGES', 5),
      ocrTimeoutMs: int('VISION_OCR_TIMEOUT_MS', 15000),
    },

    embedding: {
      // Label only: the gateway decides which embedding model runs.
      modelLabel: str('EMBEDDING_MODEL'),
      // Must match the pgvector column width of CourseChunk.embedding.
      dimensions: int('EMBEDDING_DIMENSIONS', 768),
      batchSize: Math.max(1, int('EMBEDDING_BATCH_SIZE', 32)),
      timeoutMs: int('EMBEDDING_TIMEOUT_MS', 30000),
    },

    // Where uploads are extracted and chunked:
    //   local   = this Node server extracts, analyses images with LLM_VISION_MODEL, chunks and embeds.
    //   gateway = the Ubuntu document service does it; local extraction runs only if it fails.
    documentProcessingMode: str('DOC_PROCESSING_MODE', 'gateway').toLowerCase() === 'local' ? 'local' : 'gateway',
    documentJobTimeoutMs: int('DOC_JOB_TIMEOUT_MS', 240000),

    // Optional fallbacks. Each one is used only when its variables are set.
    ollama: {
      enabled: bool('SKILLBRIDGE_LLM_ALLOW_OLLAMA', false),
      baseUrl: url(str('OLLAMA_BASE_URL')),
      model: firstStr(['OLLAMA_MODEL', 'LLM_CHAT_MODEL', 'SKILLBRIDGE_MODEL']),
    },
    openai: {
      enabled: bool('SKILLBRIDGE_LLM_ALLOW_OPENAI', false),
      apiKey: firstStr(['OPENAI_API_KEY', 'AI_API_KEY']),
      baseUrl: url(firstStr(['OPENAI_BASE_URL', 'AI_BASE_URL'])),
      chatModel: str('OPENAI_MODEL'),
      embeddingModel: str('OPENAI_EMBEDDING_MODEL'),
      sttModel: str('OPENAI_STT_MODEL'),
    },
    whisperServerUrl: url(str('WHISPER_SERVER_URL')),
  };
}

/**
 * Read lazily on every access: ES module imports run before index.js loads
 * .env.development / .env.production, so values must not be captured at import time.
 */
export const aiConfig = new Proxy({}, {
  get(_target, prop) {
    return buildConfig()[prop];
  },
  has(_target, prop) {
    return prop in buildConfig();
  },
  ownKeys() {
    return Reflect.ownKeys(buildConfig());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return { enumerable: true, configurable: true, value: buildConfig()[prop] };
  }
});

/** True when the optional OpenAI-compatible fallback has everything it needs for the given use. */
export function openAiReady(kind = 'chat') {
  const { apiKey, baseUrl, chatModel, embeddingModel, sttModel } = aiConfig.openai;
  if (!apiKey || !baseUrl) return false;
  if (kind === 'chat') return Boolean(chatModel);
  if (kind === 'embedding') return Boolean(embeddingModel);
  if (kind === 'stt') return Boolean(sttModel);
  return false;
}

/** Frontend URL for links in emails and diagnostics. Never falls back to a production domain. */
export function getFrontendUrl() {
  const configured = url(firstStr(['APP_FRONTEND_URL', 'FRONTEND_URL', 'APP_URL']));
  if (configured) return configured;
  return process.env.NODE_ENV === 'production' ? '' : url(str('DEV_FRONTEND_URL', 'http://localhost:5173'));
}

/** Public backend URL for diagnostics. */
export function getBackendUrl(port) {
  const configured = url(firstStr(['BACKEND_PUBLIC_URL', 'APP_URL']));
  if (configured) return configured;
  return `http://localhost:${port || str('PORT', '5000')}`;
}

/** Problems that stop the AI pipeline from working; logged at startup. */
export function getAiConfigWarnings() {
  const warnings = [];
  if (!aiConfig.chatModel) warnings.push('LLM_CHAT_MODEL is not set (e.g. gpt-oss:20b). The gateway default model will be used.');
  if (aiConfig.vision.enabled && !aiConfig.vision.model) {
    warnings.push('LLM_VISION_MODEL is not set (e.g. qwen2.5vl:7b). The gateway default vision model will be used.');
  }
  if (process.env.NODE_ENV === 'production' && !getFrontendUrl()) {
    warnings.push('FRONTEND_URL is not set. Links in emails will be relative.');
  }
  return warnings;
}

export default aiConfig;
