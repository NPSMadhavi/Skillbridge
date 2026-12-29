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
      // beats-v2: classroom-teacher prompt (hook, teach, watch out, takeaway;
      // short sentences; on-screen bullets in spoken order). Bumping it regenerates lesson beats.
      style: str('LECTURE_STYLE', 'beats-v2'),
      minBeats: Math.max(1, int('LECTURE_MIN_BEATS', 3)),
      maxBeats: Math.max(1, int('LECTURE_MAX_BEATS', 5)),
      // Words per beat narration: at about 140 spoken words a minute, 70 to 110 words is 30 to
      // 47 seconds, enough for 2 to 4 pictures (one per 3.5 s at most) without empty stretches.
      narrationMinWords: Math.max(20, int('LECTURE_NARRATION_MIN_WORDS', 70)),
      narrationMaxWords: Math.max(30, int('LECTURE_NARRATION_MAX_WORDS', 110)),
      // Longest spoken sentence. About 16 words is ~84 characters in English, one caption; the
      // translations run longer and are split at word boundaries by the caption splitter.
      sentenceMaxWords: Math.max(8, int('LECTURE_SENTENCE_MAX_WORDS', 16)),
      sourceChars: int('LECTURE_SOURCE_CHARS', 6000),
      // Admin coverage report: a slide is flagged when its lecture mentions fewer than this
      // share (percent) of the slide's key words.
      coverageMinPercent: Math.min(100, Math.max(0, int('LECTURE_COVERAGE_MIN_PERCENT', 30))),
      // Language the lecture beats are written in (other languages are translations of it).
      baseLanguage: str('LECTURE_BASE_LANGUAGE', 'en').toLowerCase(),
    },

    // Largest files people may send.
    uploads: {
      documentMaxBytes: Math.max(1, int('UPLOAD_DOCUMENT_MAX_MB', 100)) * 1024 * 1024,
      voiceMaxBytes: Math.max(1, int('UPLOAD_VOICE_MAX_MB', 15)) * 1024 * 1024,
    },

    // Lesson quiz (services/lessonQuiz.js): the model decides how many questions the lesson supports.
    quiz: {
      minQuestions: Math.max(1, int('QUIZ_MIN_QUESTIONS', 3)),
      maxQuestions: Math.max(1, int('QUIZ_MAX_QUESTIONS', 5)),
      // The quiz after the last lesson covers the whole course, about one question per lesson up to this.
      finalMaxQuestions: Math.max(1, int('QUIZ_FINAL_MAX_QUESTIONS', 10)),
      sourceChars: int('QUIZ_SOURCE_CHARS', 12000),
    },

    // How an uploaded document is cut into lessons and search chunks (services/lessonPlanner.js).
    lessons: {
      // Most slides (or document sections) one lesson may hold; longer topics become two lessons.
      maxUnits: Math.max(2, int('LESSON_MAX_UNITS', 7)),
      // A lesson with less text than this is joined to its neighbour: too little for a class.
      minChars: Math.max(0, int('LESSON_MIN_CHARS', 250)),
      // Lesson size aimed for when no language model is available to find the topics.
      targetChars: Math.max(300, int('LESSON_TARGET_CHARS', 2500)),
      // Page documents: a section longer than this is cut into several units.
      unitChars: Math.max(300, int('LESSON_UNIT_CHARS', 1500)),
      // Document text shown to the model when it plans the lessons.
      outlineChars: Math.max(2000, int('LESSON_OUTLINE_CHARS', 16000)),
      // Largest search chunk (the embedding model reads only the start of longer texts).
      chunkChars: Math.max(300, int('CHUNK_MAX_CHARS', 1400)),
    },

    // Course videos (rendered by the gateway's video-generation engines)
    video: {
      autoGenerate: bool('AUTO_GENERATE_COURSE_VIDEO', true),
      languages: str('VIDEO_LANGUAGES', 'en,te,ta,bn,hi')
        .split(',').map((l) => l.trim().toLowerCase()).filter(Boolean),
      // Presenter avatar (MuseTalk), off by default: lessons are pictures + ARIA's voice + subtitles.
      // When on, the engine checks the avatar service first and renders without it if it is not
      // ready, so turning it on never stops videos from being made.
      avatar: {
        enabled: bool('VIDEO_AVATAR_ENABLED', false),
        // pip = small presenter in the corner over the illustrated pictures (recommended);
        // avatar_with_slides / fullscreen_avatar = presenter beside / instead of plain slides.
        layout: ['pip', 'avatar_with_slides', 'fullscreen_avatar'].includes(str('VIDEO_AVATAR_LAYOUT', 'pip'))
          ? str('VIDEO_AVATAR_LAYOUT', 'pip') : 'pip',
        profile: str('VIDEO_AVATAR_PROFILE', 'female_teacher_01'),
      },
      get layout() { return this.avatar.enabled ? this.avatar.layout : 'slides_with_audio'; },
      // Filming a lesson's clips can take an hour or more; a job that hangs is caught by jobStallMs.
      jobTimeoutMs: int('VIDEO_JOB_TIMEOUT_MS', 4 * 60 * 60 * 1000),
      // A job whose status has not changed for this long is treated as lost (e.g. engine restarted).
      jobStallMs: int('VIDEO_JOB_STALL_MS', 20 * 60 * 1000),
      // Longest a job may wait in the engine's queue (behind other courses) before it starts.
      // Queue time counts towards neither the stall nor the run timeout above.
      queueTimeoutMs: int('VIDEO_QUEUE_TIMEOUT_MS', 3 * 60 * 60 * 1000),
      // SkillBridge's own extracted text (with image descriptions) is sent to the video engine.
      // The original file is attached only when that text is shorter than this, or always if
      // VIDEO_SEND_SOURCE_FILE=true.
      minTextChars: int('VIDEO_MIN_TEXT_CHARS', 300),
      sendSourceFile: bool('VIDEO_SEND_SOURCE_FILE', false),
      // Most characters of narration text sent with a job.
      maxTextChars: int('VIDEO_MAX_TEXT_CHARS', 120000),
      resolution: str('VIDEO_RESOLUTION', '1920x1080'),
      fps: int('VIDEO_FPS', 25),
      voiceGender: str('VIDEO_VOICE_GENDER', 'female').toLowerCase() === 'male' ? 'male' : 'female',
      // How often a running job's status is read, and the HTTP timeouts of the engine calls.
      pollIntervalMs: Math.max(1000, int('VIDEO_POLL_INTERVAL_MS', 5000)),
      requestTimeoutMs: int('VIDEO_REQUEST_TIMEOUT_MS', 15000),
      submitTimeoutMs: int('VIDEO_SUBMIT_TIMEOUT_MS', 60000),
      downloadTimeoutMs: int('VIDEO_DOWNLOAD_TIMEOUT_MS', 180000),
      // Engine unreachable (restart, gateway reconnect): retries before a lesson is marked failed.
      retryAttempts: Math.max(1, int('VIDEO_RETRY_ATTEMPTS', 5)),
      retryDelayMs: int('VIDEO_RETRY_DELAY_MS', 15000),
      // Interrupted runs are resumed this long after the backend starts (lets the DB and gateway settle).
      resumeDelayMs: int('VIDEO_RESUME_DELAY_MS', 20000),
      // Longest on-screen caption, in characters (about two short lines).
      // Pictures of the uploaded file sent with each lesson's video job.
      imagesPerLesson: Math.max(0, int('VIDEO_IMAGES_PER_LESSON', 12)),
      imageMaxBytes: int('VIDEO_IMAGE_MAX_BYTES', 8 * 1024 * 1024),
      captionMaxChars: Math.max(20, int('VIDEO_CAPTION_MAX_CHARS', 84)),
      // true: a new or regenerated lesson video waits for an admin to approve it before students
      // see it. false (default): it is published as soon as it is made.
      requireApproval: bool('VIDEO_REQUIRE_APPROVAL', false),
      // Scene length bounds (seconds) when a beat has no usable estimate.
      sceneMinSec: int('VIDEO_SCENE_MIN_SEC', 10),
      sceneMaxSec: int('VIDEO_SCENE_MAX_SEC', 120),
      sceneDefaultSec: int('VIDEO_SCENE_DEFAULT_SEC', 40),
      // Student player: how often it re-reads the lesson videos while a run is in progress.
      playerRefreshMs: Math.max(5000, int('VIDEO_PLAYER_REFRESH_MS', 20000)),
      // Admin course panel: how often it re-reads the run's progress.
      adminRefreshMs: Math.max(2000, int('VIDEO_ADMIN_REFRESH_MS', 4000)),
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
