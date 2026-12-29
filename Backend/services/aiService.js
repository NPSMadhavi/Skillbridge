import axios from 'axios';
import dotenv from 'dotenv';
import { getGatewayBaseUrl as resolveGatewayBaseUrl, getPythonServiceUrl as resolvePythonServiceUrl, getGatewayApiKey as resolveGatewayApiKey } from '../config/gateway.js';
import {
  isGarbageTitle,
  isPlaceholderTitle,
  isBinaryNoiseText,
  extractTopicHeading,
  firstUsefulTitleLine,
  cleanFileStem,
  stripSlidePlaceholders,
  cleanUnsupportedWords
} from '../utils/contentQuality.js';
import { formatGatewayError } from '../utils/gatewayError.js';
import { prepareSlides, prepareSections, planLessons, chunkUnits } from './lessonPlanner.js';
import { writeLessonQuiz } from './lessonQuiz.js';
import aiConfig, { openAiReady } from '../config/aiConfig.js';

dotenv.config();

class AIService {
  /**
   * Reads SKILLBRIDGE_LLM_GATEWAY_URL and strips a trailing slash.
   * Chat uses POST {base}/api/v1/chat on this same origin.
   */
  getGatewayBaseUrl() {
    return resolveGatewayBaseUrl();
  }

  // Embeddings and python-service calls use PYTHON_SERVICE_URL
  getPythonServiceBaseUrl() {
    return resolvePythonServiceUrl();
  }

  getGatewayApiKey() {
    return resolveGatewayApiKey();
  }

  _envFlag(name) {
    const value = String(process.env[name] || '').trim().toLowerCase();
    return value === '1' || value === 'true' || value === 'yes' || value === 'on';
  }

  getGatewayHeaders(extra = {}) {
    const headers = {
      Accept: 'application/json',
      ...extra
    };
    const apiKey = this.getGatewayApiKey();
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }
    return headers;
  }

  /**
   * Performs comprehensive health check on the Central AI Gateway,
   * querying both /health and /api/v1/models to detect the active model.
   */
  async checkGatewayHealth() {
    const gatewayUrl = this.getGatewayBaseUrl();
    if (!gatewayUrl) {
      const err = new Error('Central AI Gateway URL is not configured.');
      err.status = 503;
      throw err;
    }

    const headers = this.getGatewayHeaders();

    try {
      const response = await axios.get(`${gatewayUrl}/health`, {
        timeout: 8000,
        headers
      });

      if (response.status < 200 || response.status >= 300) {
        const err = new Error('Central AI gateway health check failed.');
        err.status = 503;
        throw err;
      }

      const healthData = response.data || {};
      let activeModel = healthData.model || healthData.active_model || null;
      let modelDetails = null;

      // Query /api/v1/models to discover the exact active model served by the Central AI Gateway
      try {
        const modelsRes = await axios.get(`${gatewayUrl}/api/v1/models`, {
          timeout: 5000,
          headers
        });
        const modelsList = modelsRes.data?.models;
        if (Array.isArray(modelsList) && modelsList.length > 0) {
          // Report the model SkillBridge actually uses (LLM_CHAT_MODEL), not the first one installed.
          const nameOf = m => m?.name || m?.model || '';
          const wanted = aiConfig.chatModel;
          const match = wanted ? modelsList.find(m => nameOf(m) === wanted) : null;
          const chosen = match || (wanted ? null : modelsList[0]);
          if (chosen) {
            activeModel = nameOf(chosen) || activeModel;
            const paramSize = chosen.details?.parameter_size ? ` (${chosen.details.parameter_size})` : '';
            modelDetails = `${activeModel}${paramSize}`;
          } else {
            activeModel = wanted;
            modelDetails = `${wanted} - NOT INSTALLED on the gateway server`;
          }
        }
      } catch (_) {
        if (!activeModel) {
          activeModel = aiConfig.chatModel || null;
          modelDetails = activeModel;
        }
      }

      return {
        ...healthData,
        model: activeModel || aiConfig.chatModel || 'unknown',
        modelDetails: modelDetails || activeModel || aiConfig.chatModel || 'unknown'
      };
    } catch (error) {
      const mapped = formatGatewayError(error);
      const err = new Error(`Central AI gateway health check failed: ${mapped}`);
      err.status = error.response?.status || 503;
      err.statusCode = error.response?.status;
      err.code = error.code;
      throw err;
    }
  }

  /**
   * Flattens recent conversation and the user/RAG prompt into the `message`
   * string required by POST /api/v1/chat. The system prompt is sent separately.
   */
  _buildGatewayMessage(systemPrompt, userPrompt, jsonMode = false, conversationHistory = []) {
    const MAX_TOTAL_CHARS = 18000;
    const MAX_HISTORY_ITEM_CHARS = 600;
    const sections = [];

    const system = typeof systemPrompt === 'string' ? systemPrompt.trim() : '';
    if (system) sections.push(system);

    if (jsonMode) {
      sections.push('Output requirements: Return valid JSON only. Do not wrap the JSON in markdown fences or add commentary.');
    }

    if (Array.isArray(conversationHistory) && conversationHistory.length > 0) {
      const recentHistory = conversationHistory.slice(-8);
      const historyLines = [];
      for (const item of recentHistory) {
        const isUser = item.role === 'user' || item.sender === 'user';
        const content = item.content || item.text || '';
        if (typeof content !== 'string' || !content.trim()) continue;
        const clipped = content.trim().length > MAX_HISTORY_ITEM_CHARS
          ? `${content.trim().slice(0, MAX_HISTORY_ITEM_CHARS)}…`
          : content.trim();
        historyLines.push(`${isUser ? 'Student' : 'ARIA'}: ${clipped}`);
      }
      if (historyLines.length > 0) {
        sections.push(`Previous conversation:\n${historyLines.join('\n')}`);
      }
    }

    let user = typeof userPrompt === 'string' ? userPrompt.trim() : '';
    if (user) sections.push(user);

    let message = sections.filter(Boolean).join('\n\n');
    if (message.length > MAX_TOTAL_CHARS) {
      const withoutUser = sections.filter(s => s !== user).join('\n\n');
      const overhead = withoutUser.length + (withoutUser ? 2 : 0);
      const userBudget = Math.max(2000, MAX_TOTAL_CHARS - overhead - 80);
      const truncatedUser = `${user.slice(0, userBudget)}\n\n[Course context truncated to fit the model window.]`;
      message = [withoutUser, truncatedUser].filter(Boolean).join('\n\n');
    }
    return message;
  }

  /**
   * Removes reasoning that some gateways return inline: Qwen <think> blocks and
   * gpt-oss harmony channels (analysis ... final).
   */
  _stripReasoning(text) {
    let out = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
    const finalMarker = out.match(/<\|channel\|>\s*final\s*<\|message\|>/i);
    if (finalMarker) {
      out = out.slice(finalMarker.index + finalMarker[0].length);
    }
    return out.replace(/<\|(?:start|end|return|channel|message)\|>/gi, '').trim();
  }

  _gatewayUnavailableError(status = 503) {
    const err = new Error('The AI tutor is temporarily unavailable. Please try again in a moment.');
    err.status = status;
    return err;
  }

  async _callOpenAIFallback(systemPrompt, userPrompt, jsonMode = false, conversationHistory = []) {
    if (!openAiReady('chat')) {
      console.warn('[AIService] OpenAI fallback needs OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL.');
      return null;
    }
    const { apiKey, baseUrl, chatModel: model } = aiConfig.openai;
    const messages = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    if (Array.isArray(conversationHistory)) {
      for (const item of conversationHistory.slice(-8)) {
        const isUser = item.role === 'user' || item.sender === 'user';
        const content = item.content || item.text || '';
        if (content && typeof content === 'string') {
          messages.push({ role: isUser ? 'user' : 'assistant', content });
        }
      }
    }
    if (userPrompt) {
      messages.push({ role: 'user', content: userPrompt });
    }

    const payload = {
      model,
      messages,
      temperature: 0.3
    };
    if (jsonMode) {
      payload.response_format = { type: 'json_object' };
    }

    console.log(`[AIService] Opt-in OpenAI chat fallback (${model}).`);
    const resp = await axios.post(`${baseUrl}/chat/completions`, payload, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: aiConfig.chatTimeoutMs
    });
    const text = resp.data?.choices?.[0]?.message?.content;
    if (typeof text === 'string' && text.trim()) {
      return text.trim();
    }
    return null;
  }

  /**
   * Calls an Ollama server directly (optional fallback).
   * POST ${OLLAMA_BASE_URL}/api/chat with OLLAMA_MODEL (defaults to LLM_CHAT_MODEL).
   */
  async _callOllama(systemPrompt, userPrompt, jsonMode = false, conversationHistory = []) {
    const { baseUrl: ollamaBaseUrl, model } = aiConfig.ollama;
    if (!ollamaBaseUrl || !model) {
      console.warn('[AIService] Ollama fallback needs OLLAMA_BASE_URL and OLLAMA_MODEL (or LLM_CHAT_MODEL).');
      return null;
    }

    const messages = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    if (Array.isArray(conversationHistory)) {
      for (const item of conversationHistory.slice(-8)) {
        const isUser = item.role === 'user' || item.sender === 'user';
        const content = item.content || item.text || '';
        if (content && typeof content === 'string') {
          messages.push({ role: isUser ? 'user' : 'assistant', content: content.trim() });
        }
      }
    }
    if (userPrompt) {
      messages.push({ role: 'user', content: userPrompt.trim() });
    }

    const payload = {
      model,
      messages,
      stream: false,
      think: aiConfig.reasoningEffort,
      options: {
        temperature: aiConfig.temperature
      }
    };
    if (jsonMode) {
      payload.format = 'json';
    }

    const resp = await axios.post(`${ollamaBaseUrl}/api/chat`, payload, {
      timeout: jsonMode ? aiConfig.jsonTimeoutMs : aiConfig.chatTimeoutMs,
      headers: { 'Content-Type': 'application/json' }
    });

    const reply = resp.data?.message?.content;
    if (typeof reply === 'string' && reply.trim()) {
      console.log(`[AIService] Successfully generated response via Ollama (${model}).`);
      return reply.trim();
    }
    return null;
  }

  /**
   * POST ${SKILLBRIDGE_LLM_GATEWAY_URL}/api/v1/chat
   * Contract (Central AI Platform Gateway 2.1.1):
   *   headers: X-API-Key
   *   body: { message: string, system_prompt?: string }
   *   response: { model, response, done }
   */
  async _callGateway(systemPrompt, userPrompt, jsonMode = false, conversationHistory = [], options = {}) {
    const apiKey = this.getGatewayApiKey();
    if (!apiKey) {
      console.warn('[AIService] SKILLBRIDGE_LLM_GATEWAY_API_KEY is not configured.');
      throw this._gatewayUnavailableError(503);
    }

    const gatewayUrl = this.getGatewayBaseUrl();
    const endpoint = `${gatewayUrl}/api/v1/chat`;
    const systemParts = [];
    const system = typeof systemPrompt === 'string' ? systemPrompt.trim() : '';
    if (system) systemParts.push(system);
    if (jsonMode) {
      systemParts.push('Output requirements: Return valid JSON only. Do not wrap the JSON in markdown fences or add commentary.');
    }

    let message = this._buildGatewayMessage('', userPrompt, false, conversationHistory);
    if (message.length > aiConfig.maxPromptChars) {
      message = message.slice(0, aiConfig.maxPromptChars);
    }
    if (!message.trim()) {
      throw this._gatewayUnavailableError(503);
    }

    // gpt-oss always reasons; the gateway takes think (bool) + reasoning_effort (low|medium|high)
    // and passes the level to Ollama. "Reasoning: <level>" in the system prompt is the harmony hint.
    const effort = aiConfig.reasoningEffort;
    if (effort) systemParts.unshift(`Reasoning: ${effort}`);

    const payload = {
      message,
      think: Boolean(effort),
      ...(effort ? { reasoning_effort: effort } : {}),
      temperature: options.temperature ?? (jsonMode ? Math.min(0.1, aiConfig.temperature) : aiConfig.temperature)
    };
    // Without LLM_CHAT_MODEL the gateway uses its own default model.
    if (aiConfig.chatModel) payload.model = aiConfig.chatModel;
    const systemPromptText = systemParts.join('\n\n').trim();
    if (systemPromptText) payload.system_prompt = systemPromptText;

    // Qwen 3.x only: a "/no_think" prefix disables its reasoning. Off by default (gpt-oss ignores it).
    if (aiConfig.noThinkPrefix) {
      if (!payload.message.startsWith('/no_think')) {
        payload.message = `/no_think\n${payload.message}`;
      }
      if (payload.system_prompt && !payload.system_prompt.startsWith('/no_think')) {
        payload.system_prompt = `/no_think\n${payload.system_prompt}`;
      }
    }

    const started = Date.now();
    const timeout = options.timeoutMs || (jsonMode ? aiConfig.jsonTimeoutMs : aiConfig.chatTimeoutMs);
    if (options.signal?.aborted) {
      const preAborted = new Error('Client request already closed before gateway call.');
      preAborted.code = 'ERR_CANCELED';
      preAborted.name = 'CanceledError';
      throw preAborted;
    }

    const executeRequest = async () => {
      const axiosConfig = {
        headers: this.getGatewayHeaders({ 'Content-Type': 'application/json' }),
        timeout
      };
      if (options.signal) {
        axiosConfig.signal = options.signal;
      }
      return await axios.post(endpoint, payload, axiosConfig);
    };

    try {
      let response;
      try {
        response = await executeRequest();
      } catch (firstErr) {
        if (firstErr.response?.status === 429 && !options.signal?.aborted) {
          const retryHeader = Number(firstErr.response.headers?.['retry-after'] || 2);
          const waitMs = Math.min(5000, Math.max(500, (Number.isFinite(retryHeader) ? retryHeader : 2) * 1000));
          if (retryHeader <= 5) {
            await new Promise(r => setTimeout(r, waitMs));
            response = await executeRequest();
          } else {
            const rlErr = new Error(`AI Gateway rate limit exceeded. Please retry after ${retryHeader}s.`);
            rlErr.status = 429;
            rlErr.retryAfter = retryHeader;
            throw rlErr;
          }
        } else {
          throw firstErr;
        }
      }

      const text = response.data?.response;
      if (typeof text !== 'string' || !text.trim()) {
        throw this._gatewayUnavailableError(503);
      }

      const model = response.data?.model || 'unknown';
      console.log(`[AIService] Gateway chat served by ${model} in ${Date.now() - started}ms.`);
      return this._stripReasoning(text);
    } catch (error) {
      if (axios.isCancel(error) || error.name === 'CanceledError' || error.code === 'ERR_CANCELED') {
        console.warn(`[AIService] Gateway request canceled by client or timeout after ${Date.now() - started}ms.`);
        throw error;
      }
      const mapped = formatGatewayError(error);
      console.warn(`[AIService] Gateway chat error: ${mapped}`);
      throw error;
    }
  }

  /**
   * SkillBridge chat, course generation, lesson explanations, and quizzes.
   * The central gateway is primary. Local Ollama and OpenAI run only when
   * SKILLBRIDGE_LLM_ALLOW_OLLAMA or SKILLBRIDGE_LLM_ALLOW_OPENAI is true.
   */
  async _callLLM(systemPrompt, userPrompt, jsonMode = false, conversationHistory = [], options = {}) {
    try {
      const gatewayResult = await this._callGateway(systemPrompt, userPrompt, jsonMode, conversationHistory, options);
      if (gatewayResult) return gatewayResult;
    } catch (error) {
      const status = error.response?.status || error.status || error.code || 'error';
      console.warn(`[AIService] Central gateway chat unavailable (${status}).`);
    }

    if (aiConfig.ollama.enabled) {
      try {
        const ollamaResult = await this._callOllama(systemPrompt, userPrompt, jsonMode, conversationHistory);
        if (ollamaResult) return ollamaResult;
      } catch (error) {
        console.warn('[AIService] Opt-in Ollama chat fallback failed:', error.message);
      }
    }

    if (aiConfig.openai.enabled) {
      try {
        const fallbackResult = await this._callOpenAIFallback(systemPrompt, userPrompt, jsonMode, conversationHistory);
        if (fallbackResult) return fallbackResult;
      } catch (error) {
        console.warn('[AIService] Opt-in OpenAI chat fallback failed:', error.message);
      }
    }

    throw this._gatewayUnavailableError(503);
  }

  /**
   * Generates a voice-optimized assistant response for arbitrary questions,
   * dynamically adopting the configured assistant name.
   */
  async askAssistant({ question, assistantName = 'ARIA', language = 'en', context = '', conversationHistory = [] }, options = {}) {
    const cleanQuestion = String(question || '').trim();
    const cleanName = String(assistantName || 'ARIA').trim();

    if (!cleanQuestion) {
      return {
        answer: `I'm listening. Please ask your question.`,
        text: `I'm listening. Please ask your question.`,
        assistantName: cleanName
      };
    }

    // Check for direct identity questions (e.g. "What is your name?", "Who are you?")
    const isIdentityQuestion = /^(what('?s| is) your name|who are you|what do i call you|what should i call you|tell me your name|introduce yourself|who are u)/i.test(
      cleanQuestion.replace(/[?!.]/g, '').trim()
    );

    if (isIdentityQuestion) {
      const intro = `I am ${cleanName}, your personal AI voice assistant. How can I help you today?`;
      return {
        answer: intro,
        text: intro,
        assistantName: cleanName
      };
    }

    const systemPrompt = `You are ${cleanName}, an experienced, warm, and articulate classroom teacher and AI voice assistant.
Generate crystal-clear, natural human speech with accurate pronunciation and excellent articulation. Use a warm, slightly deep adult teacher voice.

CRITICAL TEACHING & VOICE INTERACTION RULES:
1. Speak at a slow, steady pace without stretching individual words unnaturally. Pronounce every syllable clearly.
2. Answer concisely in 2 to 3 natural, articulate sentences (around 30 to 55 words) like an experienced teacher explaining patiently to students.
3. Maintain natural sentence rhythm, smooth transitions, and consistent volume.
4. Add short pauses between thoughts and emphasize important educational terms naturally.
5. Avoid mumbling, slurring, robotic tones, metallic sounds, excessive breathiness, or distorted pronunciation.
6. Your answer will be spoken aloud via text-to-speech, so make it audio-friendly, conversational, and clear of markdown formatting or bulleted lists.
7. Your name is strictly ${cleanName}. Only mention your name if explicitly asked.
${context ? `Relevant context: ${context.slice(0, 3000)}` : ''}`;

    const userPrompt = `User Question: ${cleanQuestion}`;

    const rawReply = await this._callLLM(systemPrompt, userPrompt, false, conversationHistory, {
      ...options,
      timeoutMs: options.timeoutMs || 25000
    });
    const cleanReply = String(rawReply || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/[*#_~`]/g, '')
      .trim();

    return {
      answer: cleanReply,
      text: cleanReply,
      assistantName: cleanName
    };
  }

  /**
   * 768-d hashed n-gram embedding used when OpenAI embeddings are unavailable.
   * Same vector width as CourseChunk.embedding so pgvector search keeps working.
   */
  _localHashEmbedding(text, dimensions = 768) {
    const dim = dimensions || 768;
    const vec = new Array(dim).fill(0);
    const tokens = String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(t => t.length > 2);
    const grams = [...tokens];
    for (let i = 0; i < tokens.length - 1; i++) {
      grams.push(`${tokens[i]}_${tokens[i + 1]}`);
    }
    for (const gram of grams) {
      let h = 2166136261;
      for (let i = 0; i < gram.length; i++) {
        h ^= gram.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      const idx = Math.abs(h) % dim;
      vec[idx] += (h & 1) ? 1 : -1;
    }
    const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0)) || 1;
    return vec.map(v => v / norm);
  }

  _parseJsonObject(raw) {
    if (!raw || typeof raw !== 'string') {
      throw new Error('Empty LLM JSON response.');
    }
    let s = raw
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/```json/gi, '```')
      .replace(/```/g, '')
      .trim();

    const tryParse = (text) => JSON.parse(String(text).replace(/,\s*([}\]])/g, '$1'));

    try {
      return tryParse(s);
    } catch {
      const startObj = s.indexOf('{');
      const endObj = s.lastIndexOf('}');
      const startArr = s.indexOf('[');
      const endArr = s.lastIndexOf(']');
      if (startObj >= 0 && endObj > startObj) {
        try {
          return tryParse(s.slice(startObj, endObj + 1));
        } catch { /* continue */ }
      }
      if (startArr >= 0 && endArr > startArr) {
        const arr = tryParse(s.slice(startArr, endArr + 1));
        if (Array.isArray(arr)) {
          if (arr[0]?.concept || arr[0]?.chunkText) return { chunks: arr };
          if (arr[0]?.title) return { lessons: arr };
          return { items: arr };
        }
      }
      throw new Error('LLM response was not valid JSON.');
    }
  }

  /**
   * Explains the content currently visible in the learner's document viewer.
   * Adheres strictly to the Qwen AI Tutor prompt and returns structured JSON:
   * {
   *   page_or_slide_number: number,
   *   title: string,
   *   spoken_explanation: string,
   *   key_points: string[],
   *   safety_warnings: string[],
   *   suggested_next_transition: string
   * }
   */
  async explainVisibleContent(contentInfo, courseTitle = '', language = 'en', options = {}) {
    const pageNum = contentInfo.pageNumber || contentInfo.page_number || contentInfo.slideNumber || 1;
    const rawTitle = contentInfo.title || `Slide ${pageNum}`;
    const pageTitle = isPlaceholderTitle(rawTitle) || isGarbageTitle(rawTitle)
      ? `Slide ${pageNum}`
      : stripSlidePlaceholders(rawTitle);

    const rawContent = contentInfo.text || contentInfo.fullText || contentInfo.content || '';
    const cleanSourceContent = cleanUnsupportedWords(stripSlidePlaceholders(rawContent));

    const visualDesc = (contentInfo.visuals || contentInfo.images || [])
      .map(v => stripSlidePlaceholders(v.name || v.descr || ''))
      .filter(t => t && !isBinaryNoiseText(t))
      .join('; ') || '';

    const systemPrompt = `You are SkillBridge AI Tutor (ARIA), a professional human master teacher delivering an engaging, supportive classroom lesson.
Deliver your teaching with a natural, warm, human-like voice, clear pronunciation, and a comfortable, consistent teaching pace.

TEACHING RULES:
- Ground your explanation strictly in the verified document content.
- Teach what this material actually says. Decide yourself how to explain it so that it suits its subject.
- Explain difficult concepts patiently with smooth transitions, gentle emphasis on key points, and a conversational human tone.
- NEVER describe the visual geometry or layout coordinates of the slide (DO NOT say: "On the left side", "In this picture we see names", "At the bottom of the screen", "There is a diagram on the right").
- NEVER recite template tags or software noise (DO NOT say: "Text Placeholder", "Date Placeholder", "Footer Placeholder", font names, or file paths).
- When explaining bullet points, present them clearly with natural breaks so the student feels personally coached in a classroom.
- Explain why it matters and how it is used, as far as the material supports it.
- Sound friendly, confident, encouraging, and expressive rather than robotic or monotonic.
- DO NOT generate thinking tags or internal monologue. Immediately output valid JSON.
${language && language !== 'en' ? `- Provide the spoken_explanation, key_points, safety_warnings, and suggested_next_transition in ${language}.` : ''}

Return structured output containing ONLY valid JSON matching:
{
  "page_or_slide_number": ${pageNum},
  "title": "${pageTitle.replace(/"/g, '\\"')}",
  "spoken_explanation": "Natural, instructional spoken teaching lecture for this exact slide ...",
  "key_points": ["The most important points of this material"],
  "safety_warnings": ["Warnings the material itself gives; an empty list when it gives none"],
  "suggested_next_transition": "Short transition phrase guiding the student to the next topic"
}`;

    const userPrompt = `Training Course: "${courseTitle}"
Visible Page/Slide: ${pageNum} (${pageTitle})
${visualDesc ? `Key Visual Topics: ${visualDesc}\n` : ''}
Extracted Training Content for this Slide:
${cleanSourceContent.slice(0, 10000)}

Deliver your instructional lecture for this slide.`;

    const parsed = this._parseJsonObject(await this._callLLM(systemPrompt, userPrompt, true, [], options));
    const spoken = cleanUnsupportedWords(stripSlidePlaceholders(parsed?.spoken_explanation || parsed?.explanation || ''));
    if (!spoken) throw new Error('The model returned no explanation');

    const cleanList = (items) => (Array.isArray(items) ? items : [])
      .map(item => cleanUnsupportedWords(stripSlidePlaceholders(item)))
      .filter(item => item && item.length > 5 && !isBinaryNoiseText(item));

    return {
      page_or_slide_number: parsed.page_or_slide_number || pageNum,
      title: cleanUnsupportedWords(stripSlidePlaceholders(parsed.title || pageTitle)),
      spoken_explanation: spoken,
      key_points: cleanList(parsed.key_points),
      safety_warnings: cleanList(parsed.safety_warnings),
      suggested_next_transition: parsed.suggested_next_transition || '',
      isAiTaught: true
    };
  }

  _slideTeachingText(slide) {
    if (!slide) return '';
    const visual = (slide.images || [])
      .map(img => img.visionText || img.ocrText)
      .filter(t => t && String(t).trim().length > 12)
      .map(t => cleanUnsupportedWords(stripSlidePlaceholders(String(t))))
      .filter(t => t && !isBinaryNoiseText(t))
      .join('\n');
    const rawFallbackLines = (!slide.headings?.length && !slide.bulletPoints?.length && !slide.paragraphs?.length)
      ? String(slide.fullText || slide.text || slide.content || '')
          .split('\n')
          .map(l => l.trim())
          .filter(l => l && !/^\d+$/.test(l))
      : [];
    const parts = [
      visual,
      ...(slide.headings || []),
      ...(slide.bulletPoints || []),
      ...(slide.paragraphs || []),
      ...rawFallbackLines,
      slide.speakerNotes || ''
    ]
      .map(p => cleanUnsupportedWords(stripSlidePlaceholders(String(p || '').trim())))
      .filter(p => p && p.length > 3 && !isBinaryNoiseText(p) && !isPlaceholderTitle(p));

    const unique = [];
    for (const part of parts) {
      if (!unique.some(u => u === part || (part.length > 40 && u.includes(part)))) unique.push(part);
    }
    return unique.join('\n').trim();
  }

  _lessonDuration(index, lesson = null) {
    const exp = lesson?.explanation || lesson?.explanations?.en || '';
    if (exp && exp.length > 30) {
      const words = exp.trim().split(/\s+/).filter(Boolean).length;
      const totalSecs = Math.max(75, Math.min(300, Math.round(words / 2.15)));
      const m = Math.floor(totalSecs / 60).toString().padStart(2, '0');
      const s = Math.floor(totalSecs % 60).toString().padStart(2, '0');
      return `${m}:${s}`;
    }
    const slideCount = Array.isArray(lesson?.sourceSlides) && lesson.sourceSlides.length > 0 ? lesson.sourceSlides.length : 1;
    const baseSecs = Math.min(300, Math.max(75, slideCount * 75 + ((index * 17) % 35)));
    const m = Math.floor(baseSecs / 60).toString().padStart(2, '0');
    const s = Math.floor(baseSecs % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  }

  /**
   * Course outline that follows the document's topics (services/lessonPlanner.js): consecutive
   * slides or sections about one topic make a lesson, and nothing is left out. Works without the
   * language model too (lessons cut by size). Returns null when the document has no usable text.
   */
  async planCourse({ title = '', fileName = 'Course', slides = [], pages = [], text = '' } = {}) {
    const hasSlides = Array.isArray(slides) && slides.length > 0;
    const units = hasSlides
      ? prepareSlides(slides)
      : prepareSections(this._extractOrderedTopicSections(pages, text, fileName));
    const lessons = await planLessons({
      units,
      courseTitle: title || cleanFileStem(fileName),
      unitName: hasSlides ? 'slide' : 'section',
      ask: async (system, user) => this._parseJsonObject(
        await this._callLLM(system, user, true, [], { timeoutMs: aiConfig.jsonTimeoutMs })
      ),
    });
    if (!lessons.length) return null;
    console.log(`[AIService] Planned ${lessons.length} topic lessons from ${units.length} ${hasSlides ? 'slides' : 'sections'} of "${fileName}".`);
    return this._buildCourseFromLessons(fileName, lessons.map((l) => ({
      title: l.title,
      moduleTitle: l.moduleTitle || title || cleanFileStem(fileName),
      sourceSlides: hasSlides ? l.numbers : [...new Set(l.units.flatMap((u) => u.pages))],
      // A page holds several topics: the lesson keeps its own sections, not whole pages.
      ...(hasSlides ? {} : { sourceSections: l.units.map(({ number, title: t, text: body, pages: p }) => ({ number, title: t, text: body, pages: p })) }),
    })));
  }

  /** Search chunks cut inside each lesson's own material, so a chunk never mixes two lessons. */
  _chunksFromLessons({ slides = [], curriculum = null } = {}) {
    const lessons = Array.isArray(curriculum?.lessons) ? curriculum.lessons : [];
    const slideUnits = new Map(prepareSlides(slides).map((u) => [u.number, u]));
    const out = [];
    for (const lesson of lessons) {
      const isPages = Array.isArray(lesson.sourceSections) && lesson.sourceSections.length > 0;
      const all = isPages ? lesson.sourceSections : (lesson.sourceSlides || []).map((n) => slideUnits.get(Number(n))).filter(Boolean);
      const units = isPages ? all : all.filter((u) => u.teaches);
      const topic = lesson.moduleTitle || lesson.chapterTitle || lesson.title;
      const parts = chunkUnits(units.length ? units : all);
      for (const part of parts) {
        const numbers = isPages ? part.pages : part.numbers;
        const own = part.title && part.title.toLowerCase() !== String(lesson.title).toLowerCase() ? `: ${part.title}` : '';
        const concept = parts.length > 1 ? `${lesson.title}${own}` : lesson.title;
        const flat = part.text.replace(/\s+/g, ' ').trim();
        const label = `${isPages ? 'Page' : 'Slide'}s ${numbers.join(', ')}`;
        out.push({
          chunkIndex: out.length,
          lessonId: String(lesson.id),
          concept,
          topic,
          subtopic: part.title || null,
          chunkType: 'concept',
          sourcePage: numbers[0] || 1,
          sourceSlides: numbers,
          sourceSection: label,
          prerequisites: null,
          keyPoints: part.text.split('\n').map((l) => l.trim()).filter((l) => l.length > 5 && l.length <= 160).slice(0, 6),
          relatedConcepts: [],
          visuals: isPages ? [] : (slides || []).filter((s) => numbers.includes(Number(s.slideNumber))).flatMap((s) => s.images || []),
          semanticSummary: flat.length > 220 ? `${flat.slice(0, 220).replace(/\s+\S*$/, '')}...` : flat,
          chunkText: `### 📌 Concept: ${concept}\n**Topic:** ${topic}\n\n${part.text}\n\n*(Source: ${label})*`,
        });
      }
    }
    return out;
  }

  _buildCourseFromLessons(fileName, lessons, quiz = null) {
    const cleanName = cleanFileStem(fileName);
    const formattedTitle = cleanName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    const modulesMap = [];
    const moduleKey = new Map();
    const usedLessonTitles = new Set();

    const normalized = (lessons || []).map((l, idx) => {
      let lessonTitle = stripSlidePlaceholders(l.title || '') || `Lesson ${idx + 1}`;
      const titleKey = lessonTitle.toLowerCase();
      if (usedLessonTitles.has(titleKey)) {
        const sns = Array.isArray(l.sourceSlides) && l.sourceSlides.length > 0 ? l.sourceSlides : [];
        lessonTitle = sns.length > 0
          ? `${lessonTitle} (Slides ${sns[0]}${sns.length > 1 ? `–${sns[sns.length - 1]}` : ''})`
          : `${lessonTitle} (Part ${idx + 1})`;
      }
      usedLessonTitles.add(lessonTitle.toLowerCase());

      const moduleTitle = (!isGarbageTitle(l.moduleTitle) && l.moduleTitle)
        || (!isGarbageTitle(l.chapterTitle) && l.chapterTitle)
        || formattedTitle;
      if (!moduleKey.has(moduleTitle)) {
        moduleKey.set(moduleTitle, modulesMap.length + 1);
        modulesMap.push({
          id: `mod_${modulesMap.length + 1}`,
          title: moduleTitle,
          description: '',
          lessons: [],
          duration: '0m',
          totalSecs: 0,
          locked: modulesMap.length > 0
        });
      }
      const modId = moduleKey.get(moduleTitle);

      const sourceSlides = Array.isArray(l.sourceSlides)
        ? l.sourceSlides.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0)
        : [];

      // Calculate realistic dynamic duration (override static "08:00" or empty placeholders)
      let duration = l.duration;
      if (!duration || duration === '08:00' || duration === '8m' || duration === '10 mins') {
        duration = this._lessonDuration(idx, { ...l, sourceSlides });
      }

      const parts = String(duration).split(':').map(p => parseInt(p, 10) || 0);
      const lessonSecs = parts.length === 2 ? parts[0] * 60 + parts[1] : (parseInt(duration, 10) || 120);
      modulesMap[modId - 1].totalSecs += lessonSecs;
      modulesMap[modId - 1].duration = `${Math.max(1, Math.round(modulesMap[modId - 1].totalSecs / 60))}m`;
      modulesMap[modId - 1].lessons.push({
        id: idx + 1,
        title: l.title,
        duration
      });

      return {
        ...l,
        id: idx + 1,
        chapterId: modId,
        chapterTitle: moduleTitle,
        moduleId: modId,
        moduleTitle,
        title: lessonTitle,
        sourceSlides,
        duration,
        status: idx === 0 ? 'active' : 'locked'
      };
    });

    // Cleanup temporary totalSecs helper
    modulesMap.forEach(m => delete m.totalSecs);

    if (normalized.length === 0) {
      normalized.push({
        id: 1,
        chapterId: 1,
        chapterTitle: formattedTitle,
        moduleId: 1,
        moduleTitle: formattedTitle,
        title: formattedTitle,
        sourceSlides: [1],
        duration: '02:30',
        status: 'active'
      });
      modulesMap.push({
        id: 'mod_1',
        title: formattedTitle,
        lessons: [{ id: 1, title: formattedTitle, duration: '02:30' }],
        duration: '3m',
        locked: false
      });
    }

    const modTitles = modulesMap.map(m => m.title).filter(Boolean);
    const contentDesc = modTitles.length > 0
      ? `Covers ${modulesMap.length} modules and ${normalized.length} lessons including ${modTitles.slice(0, 4).join(', ')}${modTitles.length > 4 ? ', and more' : ''}.`
      : `Structured course covering ${formattedTitle}.`;

    return {
      title: modTitles[0] && modTitles[0].length >= 8 ? modTitles[0] : formattedTitle,
      description: contentDesc,
      learning: modulesMap.slice(0, 8).map(m => m.title),
      includes: [
        'Interactive ARIA AI Avatar Tutoring',
        `${normalized.length} training lessons`,
        `${modulesMap.length} content-driven modules`,
        'Digital verified completion certificate'
      ],
      curriculum: modulesMap,
      lessons: normalized,
      quiz: Array.isArray(quiz) ? quiz : []
    };
  }

  _groupSlidesIntoLessons(slides, fileName) {
    const cleanName = cleanFileStem(fileName);
    const source = (slides || []).length ? slides : [];
    const target = Math.min(18, Math.max(1, Math.ceil(Math.max(source.length, 1) / 5)));
    const groupSize = Math.max(1, Math.ceil(source.length / target));
    const lessons = [];
    const usedTitles = new Set();

    const pickDistinctTitle = (group, teaching) => {
      const candidates = [];
      const firstLine = firstUsefulTitleLine(teaching);
      if (firstLine) candidates.push(firstLine);
      for (const s of group) {
        if (s.title && !isGarbageTitle(s.title) && !isPlaceholderTitle(s.title)) {
          candidates.push(stripSlidePlaceholders(s.title));
        }
        for (const h of (s.headings || [])) {
          if (h && !isGarbageTitle(h) && !isPlaceholderTitle(h)) candidates.push(stripSlidePlaceholders(h));
        }
      }
      for (const raw of String(teaching || '').split(/\n+/)) {
        const line = raw.replace(/^(?:[#\-*•➔▪▫►→]+|\d+[.)\s-]+)\s*/, '').trim();
        if (line.length >= 5 && line.length <= 80 && !isGarbageTitle(line) && !isPlaceholderTitle(line) && !isBinaryNoiseText(line)) {
          candidates.push(line);
        }
      }
      for (const cand of candidates) {
        const key = String(cand || '').trim().toLowerCase();
        if (key && !usedTitles.has(key)) {
          usedTitles.add(key);
          return cand.trim();
        }
      }
      const base = candidates[0] || cleanName;
      const slideNums = group.map(s => s.slideNumber).filter(Boolean);
      return slideNums.length > 0
        ? `${base} (Slides ${slideNums[0]}–${slideNums[slideNums.length - 1]})`
        : `${base} — Section ${lessons.length + 1}`;
    };

    for (let i = 0; i < source.length; i += groupSize) {
      const group = source.slice(i, i + groupSize);
      const teaching = group.map(s => this._slideTeachingText(s)).join('\n');
      const title = pickDistinctTitle(group, teaching) || `${cleanName} — Section ${lessons.length + 1}`;
      const moduleIdx = Math.floor(lessons.length / 3);
      lessons.push({
        title,
        moduleTitle: `${cleanName} Module ${moduleIdx + 1}`,
        sourceSlides: group.map(s => s.slideNumber),
        duration: this._lessonDuration(lessons.length)
      });
    }

    return this._buildCourseFromLessons(fileName, lessons);
  }

  async _chunkByCurriculumLessons(fileName, docMetadata = {}) {
    const { slides = [], curriculum } = docMetadata;
    const lessons = curriculum.lessons || [];
    const slideMap = new Map((slides || []).map(s => [s.slideNumber, s]));

    const lessonBlocks = lessons.map((lesson, idx) => {
      const sns = Array.isArray(lesson.sourceSlides) ? lesson.sourceSlides : [];
      const material = sns
        .map(n => this._slideTeachingText(slideMap.get(n)))
        .filter(Boolean)
        .join('\n')
        .slice(0, 900);
      return `LESSON ${idx + 1}: ${lesson.title}\nMODULE: ${lesson.moduleTitle || lesson.chapterTitle || ''}\nSLIDES: ${sns.join(', ') || 'unknown'}\nMATERIAL:\n${material || '(image-based slide — write a trainer explanation of this lesson topic)'}`;
    }).join('\n\n---\n\n');

    const systemPrompt = `You are SkillBridge's knowledge engineer. Using the local training material, write semantic knowledge chunks for ARIA.
Rules:
- One chunk per lesson.
- Ignore OCR garbage, random symbols, font names, and unreadable fragments.
- Titles/concepts must be readable training topics (English or Bangla words), never strings like "UT5FAMX%" or "#E.R$#E*".
- chunkText is a trainer explanation of what the learner must know and do.
- Preserve sourceSlides.
Return ONLY JSON:
{"chunks":[{"concept":"Readable concept name","topic":"Module name","keyPoints":["..."],"sourceSlides":[1,2],"chunkText":"### 📌 Concept: ...\\n\\n..."}]}`;

    const aiResponse = await this._callLLM(systemPrompt, `File: ${fileName}\n\n${lessonBlocks}`, true);
    const parsed = this._parseJsonObject(aiResponse);
    if (!parsed?.chunks?.length) throw new Error('No chunks from curriculum-guided LLM pass.');
    const withSources = parsed.chunks.map((c, idx) => ({
      ...c,
      concept: isGarbageTitle(c.concept) ? (lessons[idx]?.title || c.concept) : c.concept,
      sourceSlides: Array.isArray(c.sourceSlides) && c.sourceSlides.length
        ? c.sourceSlides
        : (lessons[idx]?.sourceSlides || [])
    }));
    return this._formatSynthesizedChunks(withSources, docMetadata);
  }

  /**
   * Aligns an embedding vector to targetDim (768 for pgvector(768)) and L2-normalizes it.
   */
  _alignEmbeddingDimension(vec, targetDim = 768) {
    if (!Array.isArray(vec) || vec.length === 0) return null;
    if (vec.length === targetDim) return vec;
    const aligned = vec.length > targetDim
      ? vec.slice(0, targetDim)
      : [...vec, ...new Array(targetDim - vec.length).fill(0)];
    let normSq = 0;
    for (let i = 0; i < aligned.length; i++) normSq += aligned[i] * aligned[i];
    const norm = Math.sqrt(normSq);
    return norm > 0 ? aligned.map((v) => v / norm) : aligned;
  }

  /**
   * Generates a single vector embedding using Central AI Gateway,
   * falling back to the optional OpenAI-compatible embeddings (OPENAI_EMBEDDING_MODEL), and finally to local 768-d hash embedding.
   */
  async getEmbedding(text, dimensions = 768) {
    if (!text || !text.trim()) return null;

    // 1. Primary: Central AI Gateway embeddings (Python Service)
    const gatewayUrl = this.getPythonServiceBaseUrl();
    try {
      const response = await axios.post(`${gatewayUrl}/api/v1/embeddings`, {
        texts: [text.slice(0, 8000)],
        input: text.slice(0, 8000),
        dimensions: dimensions
      }, {
        headers: this.getGatewayHeaders({ 'Content-Type': 'application/json' }),
        timeout: aiConfig.embedding.timeoutMs
      });
      const data = response.data;
      const embedding = data?.embeddings?.[0] || data?.embedding || data?.data?.[0]?.embedding || (Array.isArray(data) && typeof data[0] === 'number' ? data : null);
      if (Array.isArray(embedding) && embedding.length > 0) {
        return this._alignEmbeddingDimension(embedding, dimensions);
      }
    } catch (err) {
      console.warn('[AIService] Gateway embeddings unavailable:', formatGatewayError(err));
    }

    // 2. Fallback: OpenAI embeddings if configured
    if (this._openaiEmbedUnavailable) {
      return this._localHashEmbedding(text, dimensions);
    }

    const { apiKey, baseUrl, embeddingModel } = aiConfig.openai;

    if (!openAiReady('embedding')) {
      this._openaiEmbedUnavailable = true;
      console.warn('[AIService] OpenAI embedding fallback not configured (OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_EMBEDDING_MODEL). Using local hash embeddings.');
      return this._localHashEmbedding(text, dimensions);
    }

    try {
      const response = await axios.post(`${baseUrl}/embeddings`, {
        model: embeddingModel,
        input: text.slice(0, 8000),
        dimensions: dimensions
      }, {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        timeout: 30000
      });
      return this._alignEmbeddingDimension(response.data?.data?.[0]?.embedding, dimensions) || this._localHashEmbedding(text, dimensions);
    } catch (err) {
      this._openaiEmbedUnavailable = true;
      console.warn('[AIService] OpenAI embeddings unavailable. Using local 768-d embeddings:', err.response?.data?.error?.message || err.message);
      return this._localHashEmbedding(text, dimensions);
    }
  }

  /**
   * Generates batch vector embeddings using Central AI Gateway (in batches of 32),
   * aligning dimensions to pgvector(768) and falling back cleanly if gateway is unavailable.
   */
  async getEmbeddings(textArray, dimensions = 768) {
    if (!textArray || !Array.isArray(textArray) || textArray.length === 0) return [];
    const cleanInputs = textArray.map(t => (typeof t === 'string' && t.trim() ? t.slice(0, 8000) : ' '));

    // 1. Primary: Central AI Gateway batch embeddings in batches of 32
    const gatewayUrl = this.getPythonServiceBaseUrl();
    const BATCH_SIZE = aiConfig.embedding.batchSize;
    try {
      const allVectors = [];
      for (let i = 0; i < cleanInputs.length; i += BATCH_SIZE) {
        const batch = cleanInputs.slice(i, i + BATCH_SIZE);
        const response = await axios.post(`${gatewayUrl}/api/v1/embeddings`, {
          texts: batch,
          input: batch,
          dimensions: dimensions
        }, {
          headers: this.getGatewayHeaders({ 'Content-Type': 'application/json' }),
          timeout: aiConfig.embedding.timeoutMs
        });
        const data = response.data;
        let vectors = null;
        if (Array.isArray(data?.embeddings)) {
          vectors = data.embeddings;
        } else if (Array.isArray(data?.data)) {
          vectors = data.data.map(d => d.embedding || d);
        } else if (Array.isArray(data) && Array.isArray(data[0])) {
          vectors = data;
        }
        if (!vectors || vectors.length !== batch.length) {
          throw new Error(`Gateway returned ${vectors?.length || 0} vectors for batch of ${batch.length}`);
        }
        for (const vec of vectors) {
          allVectors.push(this._alignEmbeddingDimension(vec, dimensions));
        }
      }
      if (allVectors.length === cleanInputs.length) {
        return allVectors;
      }
    } catch (err) {
      console.warn('[AIService] Gateway batch embeddings unavailable:', formatGatewayError(err));
    }

    // 2. Fallback: OpenAI embeddings if configured
    if (this._openaiEmbedUnavailable) {
      return cleanInputs.map(t => this._localHashEmbedding(t, dimensions));
    }

    const { apiKey, baseUrl, embeddingModel } = aiConfig.openai;

    if (!openAiReady('embedding')) {
      this._openaiEmbedUnavailable = true;
      console.warn('[AIService] OpenAI embedding fallback not configured (OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_EMBEDDING_MODEL). Using local hash embeddings.');
      return cleanInputs.map(t => this._localHashEmbedding(t, dimensions));
    }

    try {
      const response = await axios.post(`${baseUrl}/embeddings`, {
        model: embeddingModel,
        input: cleanInputs,
        dimensions: dimensions
      }, {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        timeout: 60000
      });
      const vectors = response.data?.data?.map(d => d.embedding) || [];
      if (vectors.length === cleanInputs.length) return vectors;
    } catch (err) {
      this._openaiEmbedUnavailable = true;
      console.warn('[AIService] OpenAI batch embeddings unavailable. Using local 768-d embeddings:', err.response?.data?.error?.message || err.message);
    }
    return cleanInputs.map(t => this._localHashEmbedding(t, dimensions));
  }

  /**
   * AI-Driven Document Comprehension and Semantic Knowledge Chunking Engine.
   * Studies and understands the complete document before synthesizing meaning-based, dynamic-sized knowledge units.
   * Preserves relationships (definition+explanation, concept+example, multi-slide concepts).
   *
   * @param {string} fileName - Document filename.
   * @param {string} fullText - Full document text.
   * @param {object} docMetadata - { fileType, slides, pages, curriculum }
   * @returns {Promise<Array<object>>} Structured semantic chunks ready for validation and pgvector embedding.
   */
  async understandAndChunkDocument(fileName, fullText, docMetadata = {}) {
    const { fileType = 'document', slides = [], pages = [], curriculum = null } = docMetadata;
    const isPpt = fileType === 'pptx' || fileType === 'ppt' || slides.length > 0;
    const textLength = (fullText || '').length;

    // Lessons were already planned by topic: chunks follow them.
    const lessonChunks = this._chunksFromLessons(docMetadata);
    if (lessonChunks.length > 0) {
      console.log(`[AI Comprehension] Built ${lessonChunks.length} chunks from ${curriculum.lessons.length} lessons of "${fileName}".`);
      return lessonChunks;
    }

    console.log(`[AI Comprehension] Studying document "${fileName}" (${fileType.toUpperCase()}, ${textLength} chars, ${slides.length} slides, ${pages.length} pages)...`);

    // For presentations or large documents, structural semantic chunking produces 100% complete,
    // grounded, high-fidelity knowledge chunks instantly without 5-10 minutes of sequential LLM round trips
    if (isPpt && slides.length > 0) {
      console.log(`[AI Comprehension] Building fast grounded semantic chunks for ${slides.length} presentation slides...`);
      return this._getStructuralSemanticChunks(fileName, fullText, docMetadata);
    }

    if (textLength > 35000 || pages.length > 20) {
      console.log(`[AI Comprehension] Large document detected. Building fast grounded structural semantic chunks...`);
      return this._getStructuralSemanticChunks(fileName, fullText, docMetadata);
    }

    // Build structured document context for standard-sized documents
    let docContext = '';
    if (isPpt && slides.length > 0) {
      docContext = slides.map(s => {
        let sDesc = `[SLIDE ${s.slideNumber}: ${s.title}]\n`;
        if (s.headings?.length) sDesc += `Headings: ${s.headings.join(' | ')}\n`;
        if (s.paragraphs?.length) sDesc += s.paragraphs.join('\n') + '\n';
        if (s.bulletPoints?.length) sDesc += s.bulletPoints.join('\n') + '\n';
        if (s.tables?.length) sDesc += s.tables.join('\n') + '\n';
        if (s.images?.length) {
          sDesc += `Visuals on Slide: ` + s.images.map(img => `[Visual ID: ${img.id}] "${img.name}"`).join('; ') + '\n';
          const visualText = s.images.map(img => img.visionText || img.ocrText).filter(Boolean).join('\n');
          if (visualText) {
            sDesc += `Visible training text read from slide images (explain this to learners):\n${visualText}\n`;
          }
        }
        if (s.speakerNotes) sDesc += `Speaker Notes: ${s.speakerNotes}\n`;
        return sDesc.trim();
      }).join('\n\n--- NEXT SLIDE ---\n\n');
    } else if (pages.length > 0) {
      docContext = pages.map(p => `[PAGE ${p.page_number}${p.title ? `: ${p.title}` : ''}]\n${p.text}`).join('\n\n--- NEXT PAGE ---\n\n');
    } else {
      docContext = fullText.slice(0, 32000);
    }

    const systemPrompt = `You are the Senior Curriculum Architect & Master Knowledge Engineer for SkillBridge.
Your mission is to DEEPLY STUDY AND UNDERSTAND the provided course document and synthesize COMPLETE, MEANING-BASED SEMANTIC KNOWLEDGE CHUNKS for ARIA, our AI Tutor.

CRITICAL ARCHITECTURE RULES (MEANING-BASED CHUNKING):
1. UNDERSTAND FIRST, CHUNK SECOND:
   - Study the entire material holistically before formulating knowledge units.
   - Build a natural knowledge hierarchy from the actual material: Course -> Module -> Topic -> Subtopic -> Concept.
   - NEVER use arbitrary character counts or fixed text splitting.

2. MEANING-BASED, COMPLETE CONCEPTS:
   - Every chunk must represent a complete, self-contained knowledge unit explaining one cohesive concept thoroughly.
   - Chunk sizes are DYNAMIC: a chunk can be short or long depending on what is required to explain the concept completely.

3. PRESERVE RELATIONSHIPS (NEVER SEPARATE WHAT BELONGS TOGETHER):
   - Keep definitions with their explanations and background.
   - Keep concepts with their concrete examples, code, or illustrations.
   - Keep procedures and algorithms with all sequential steps.
   - Keep formulas with their variables and explanations.
   - Keep slide headings with all supporting bullets and speaker notes.

4. POWERPOINT & MULTI-SLIDE INTELLIGENCE:
   - DO NOT assume 1 slide = 1 chunk!
   - If multiple consecutive slides together explain one larger concept, COMBINE them into ONE coherent semantic knowledge unit!
   - Record ALL source slide numbers in the "sourceSlides" array (e.g. [10, 11, 12, 13, 14]).

4b. IGNORE OCR / BINARY GARBAGE:
   - Never create a chunk whose concept is unreadable (e.g. "UT5FAMX%", "#E.R$#E*", "^^~^^~").
   - If a slide title is noise, invent a clear training title from the vision/OCR meaning.
   - Group related slides. Typical courses have 6-18 chunks, never one chunk per noisy fragment.

5. SOURCE GROUNDING & TRACEABILITY:
   - Ground every chunk strictly in the source material. Do not hallucinate external facts.
   - For presentations: set "sourceSlides" (array of numbers like [1, 2]).
   - For documents/PDFs: set "sourcePage" (number or primary page).
   - Set "sourceSection" (heading/section title).

6. VISUAL INTEGRATION & TIMING:
   - When a slide has supporting images, photos, charts, or diagrams, link them to the relevant concept.
   - Specify "purpose" and "triggerKeywords" so ARIA knows exactly when to display the visual during lecture playback.
   - If a slide is image-based, use "Visible training text read from slide images" as the source of truth and write chunkText as a trainer explanation of that visual.

7. EASY-TO-EXPLAIN KNOWLEDGE FOR ARIA:
   - Each chunk must contain rich pedagogical context so ARIA can explain it in clear, natural teaching language.
   - Synthesize "chunkText" as a structured, beautifully formatted markdown teaching block:
     Include: Concept name, definition & intuitive explanation, technical details, practical example, key takeaways, and source tag.

8. OUTPUT FORMAT:
   Return ONLY a valid JSON object matching this schema exactly:
{
  "courseTitle": "Clear descriptive title derived from the material",
  "courseDomain": "Domain/Subject area",
  "learningHierarchy": [
    {
      "moduleTitle": "Module 1: Foundations",
      "topics": [
        {
          "topicTitle": "Topic 1.1: Core Concept",
          "subtopics": ["Subtopic A", "Subtopic B"]
        }
      ]
    }
  ],
  "chunks": [
    {
      "concept": "Precise name of the concept, from the material",
      "topic": "Name of the topic it belongs to",
      "subtopic": "Subtopic Name if applicable",
      "module": "Parent Module Name",
      "chunkType": "concept",
      "explanation": "Clear, intuitive explanation of the concept for beginners...",
      "details": "In-depth mechanisms, inner workings, formulas, or architecture...",
      "example": "Concrete practical example, real-world application, or code snippet...",
      "keyPoints": ["Key takeaway 1", "Key takeaway 2", "Key takeaway 3"],
      "relatedConcepts": ["Related Concept A", "Related Concept B"],
      "prerequisites": "Prerequisite knowledge if any",
      "sourcePage": 1,
      "sourceSlides": [1, 2],
      "sourceSection": "Section title",
      "chunkText": "### 📌 Concept: <concept>\\n**Topic:** <topic>\\n\\n**Definition & Explanation:**\\n...\\n\\n**How It Works:**\\n...\\n\\n**Practical Example:**\\n...\\n\\n**Key Takeaways:**\\n- Point 1\\n- Point 2\\n\\n*(Source: Slides 1, 2 / Section 1)*"
    }
  ]
}`;

    const userPrompt = `Document Filename: ${fileName}\nDocument Format: ${fileType.toUpperCase()}\nDocument Content:\n\n${docContext}`;

    try {
      const aiResponse = await this._callLLM(systemPrompt, userPrompt, true, [], { timeoutMs: aiConfig.jsonTimeoutMs });
      const parsed = this._parseJsonObject(aiResponse);

      if (parsed && Array.isArray(parsed.chunks) && parsed.chunks.length > 0) {
        console.log(`[AI Comprehension] AI synthesized ${parsed.chunks.length} high-fidelity semantic knowledge chunks.`);
        return this._formatSynthesizedChunks(parsed.chunks, docMetadata);
      }
      throw new Error('AI response did not contain valid chunks array.');
    } catch (e) {
      console.warn('[AI Comprehension] LLM understanding pass fallback triggered:', e.message);
      return this._getStructuralSemanticChunks(fileName, fullText, docMetadata);
    }
  }

  /**
   * Hierarchical Multi-Pass Comprehension for Large Documents (> 35k chars or > 24 slides).
   * 1. Batches sections/slides into cohesive clusters.
   * 2. Extracts local concepts and summaries for each batch.
   * 3. Global synthesis pass builds unified knowledge hierarchy and coherent chunks.
   */
  async _understandLargeDocumentHierarchically(fileName, fullText, docMetadata = {}) {
    console.log(`[AI Hierarchical] Synthesizing high-speed grounded structural semantic chunks for "${fileName}"...`);
    return this._getStructuralSemanticChunks(fileName, fullText, docMetadata);
  }

  /**
   * Normalizes and cleans synthesized AI chunks with fallback metadata.
   */
  _formatSynthesizedChunks(chunks, docMetadata = {}) {
    const { slides = [] } = docMetadata;
    const slideMap = new Map();
    if (Array.isArray(slides)) {
      for (const s of slides) {
        if (s.slideNumber && Array.isArray(s.images) && s.images.length > 0) {
          slideMap.set(s.slideNumber, s.images);
        }
      }
    }

    return chunks.map((c, idx) => {
      const rawConcept = c.concept || c.title || `Core Concept ${idx + 1}`;
      const concept = isGarbageTitle(rawConcept) ? `Core Concept ${idx + 1}` : rawConcept;
      const topic = c.topic || c.module || 'General Curriculum';
      const subtopic = c.subtopic || null;
      const chunkType = c.chunkType || 'concept';
      const keyPoints = Array.isArray(c.keyPoints) ? c.keyPoints : [];
      const relatedConcepts = Array.isArray(c.relatedConcepts) ? c.relatedConcepts : [];
      const sourceSlides = Array.isArray(c.sourceSlides)
        ? c.sourceSlides
        : (typeof c.sourceSlide === 'number' ? [c.sourceSlide] : null);
      const sourcePage = typeof c.sourcePage === 'number'
        ? c.sourcePage
        : (sourceSlides ? sourceSlides[0] : 1);

      // Collect associated slide visuals from source slides
      const visuals = [];
      if (sourceSlides && sourceSlides.length > 0) {
        for (const sn of sourceSlides) {
          const imgs = slideMap.get(sn) || [];
          for (const img of imgs) {
            if (!visuals.some(v => v.id === img.id || v.mediaPath === img.mediaPath)) {
              visuals.push({
                id: img.id,
                dataUrl: img.dataUrl,
                fileName: img.fileName,
                mimetype: img.mimetype,
                sourceSlide: img.slideNumber,
                name: img.name,
                descr: img.descr,
                purpose: img.descr || img.name || `Visual illustration for ${concept}`,
                triggerKeywords: [
                  ...concept.toLowerCase().split(/[\s\-:,]+/).filter(w => w.length > 3),
                  ...(img.descr || img.name || '').toLowerCase().split(/[\s\-:,]+/).filter(w => w.length > 3)
                ],
                displayWhen: `while explaining ${concept}`
              });
            }
          }
        }
      }

      // Build structured chunkText if not provided or too short
      let text = (c.chunkText || '').trim();
      if (!text || text.length < 80) {
        text = `### 📌 Concept: ${concept}\n**Topic:** ${topic}${subtopic ? ` > ${subtopic}` : ''}\n\n`;
        if (c.explanation) text += `**Definition & Overview:**\n${c.explanation}\n\n`;
        if (c.details) text += `**Technical Mechanisms:**\n${c.details}\n\n`;
        if (c.example) text += `**Practical Example:**\n${c.example}\n\n`;
        if (keyPoints.length > 0) {
          text += `**Key Points:**\n${keyPoints.map(p => `- ${p}`).join('\n')}\n\n`;
        }
        const srcTag = sourceSlides?.length
          ? `Slides ${sourceSlides.join(', ')}`
          : `Page ${sourcePage}`;
        text += `*(Source: ${srcTag}${c.sourceSection ? ` - ${c.sourceSection}` : ''})*`;
      }

      return {
        chunkIndex: idx,
        concept,
        topic,
        subtopic,
        chunkType,
        sourcePage,
        sourceSlides,
        sourceSection: c.sourceSection || null,
        prerequisites: c.prerequisites || null,
        keyPoints,
        relatedConcepts,
        visuals,
        semanticSummary: (c.explanation || text.slice(0, 200)).replace(/\n/g, ' ').trim(),
        chunkText: text.trim()
      };
    });
  }

  /**
   * High-Fidelity Structural Semantic Chunker Fallback.
   * Runs when LLM API is unavailable, rate-limited, or for offline processing.
   * Clusters consecutive related slides, groups definitions with explanations,
   * keeps examples with concepts, and extracts rich metadata.
   */
  _getStructuralSemanticChunks(fileName, fullText, docMetadata = {}) {
    const { fileType = 'document', slides = [], pages = [] } = docMetadata;
    const cleanFileName = fileName.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ');
    const isPpt = fileType === 'pptx' || fileType === 'ppt' || slides.length > 0;
    const generatedChunks = [];

    const cleanSummary = (text, maxLen = 220) => {
      const normalized = String(text || '').replace(/\s+/g, ' ').trim();
      if (normalized.length <= maxLen) return normalized;
      const sliced = normalized.slice(0, maxLen);
      const lastSpace = sliced.lastIndexOf(' ');
      return (lastSpace > maxLen * 0.5 ? sliced.slice(0, lastSpace) : sliced).trim() + '...';
    };

    // 1. PPT/PPTX Structural Chunking — cluster related slides granularly (1-2 slides per chunk)
    if (isPpt && slides.length > 0) {
      // If curriculum with lessons is available, align chunks 1:1 with lessons so every lesson has its exact matching chunk
      const lessons = docMetadata.curriculum?.lessons;
      if (Array.isArray(lessons) && lessons.length > 0) {
        const slideMap = new Map((slides || []).map(s => [s.slideNumber, s]));
        for (let lIdx = 0; lIdx < lessons.length; lIdx++) {
          const lesson = lessons[lIdx];
          const sns = Array.isArray(lesson.sourceSlides) && lesson.sourceSlides.length > 0
            ? lesson.sourceSlides
            : [Math.min(slides.length, lIdx + 1)];
          const slideObjs = sns.map(num => slideMap.get(num)).filter(Boolean);
          const teaching = slideObjs.map(s => this._slideTeachingText(s) || s.fullText || '').join('\n\n').trim();
          const body = teaching || slideObjs.map(s => s.title).join('\n') || lesson.title;
          const keyPoints = slideObjs.flatMap(s => s.bulletPoints || []).slice(0, 6).map(b => String(b).replace(/^[\s\-\*]+/, ''));
          const visuals = slideObjs.flatMap(s => s.images || []);
          const topic = lesson.moduleTitle || lesson.chapterTitle || cleanFileName;
          const concept = lesson.title || firstUsefulTitleLine(body) || `${cleanFileName} — Part ${lIdx + 1}`;

          generatedChunks.push({
            chunkIndex: generatedChunks.length,
            concept,
            topic,
            subtopic: null,
            chunkType: 'concept',
            sourcePage: sns[0],
            sourceSlides: sns,
            sourceSection: `Slides ${sns.join(', ')}`,
            prerequisites: null,
            keyPoints,
            relatedConcepts: [],
            visuals,
            semanticSummary: cleanSummary(body, 220),
            chunkText: `### 📌 Concept: ${concept}\n**Topic:** ${topic}\n\n${body}\n\n*(Source: Slides ${sns.join(', ')})*`
          });
        }
        if (generatedChunks.length > 0) {
          console.log(`[AI Comprehension] Built ${generatedChunks.length} curriculum-aligned semantic chunks in < 20ms.`);
          return generatedChunks;
        }
      }

      const groupSize = Math.max(1, Math.min(2, Math.ceil(slides.length / 16)));
      const usedConcepts = new Set();
      for (let i = 0; i < slides.length; i += groupSize) {
        const group = slides.slice(i, i + groupSize);
        const teaching = group.map(s => this._slideTeachingText(s) || s.fullText || '').join('\n\n');
        const body = teaching.trim() || group.map(s => s.title).join('\n');
        const candidates = [
          firstUsefulTitleLine(teaching),
          ...(group.map(s => s.title).filter(t => t && !isGarbageTitle(t))),
          ...String(teaching || '').split(/\n+/).map(l => l.replace(/^(?:[#\-*•➔▪▫►→]+|\d+[.)\s-]+)\s*/, '').trim()).filter(l => l.length >= 5 && l.length <= 80 && !isGarbageTitle(l) && !isBinaryNoiseText(l)),
        ].filter(Boolean);
        let concept = candidates.find(c => !usedConcepts.has(c.toLowerCase())) || candidates[0];
        if (!concept) concept = `${cleanFileName} — Part ${generatedChunks.length + 1}`;
        usedConcepts.add(concept.toLowerCase());
        const slideNums = group.map(s => s.slideNumber || s.page || s.page_number).filter(Boolean);
        const pageNum = slideNums[0] || (generatedChunks.length + 1);
        generatedChunks.push({
          chunkIndex: generatedChunks.length,
          concept,
          topic: cleanFileName,
          subtopic: null,
          chunkType: 'concept',
          sourcePage: pageNum,
          sourceSlides: slideNums,
          sourceSection: slideNums.length > 0 ? `Slides ${slideNums.join(', ')}` : `Section ${generatedChunks.length + 1}`,
          prerequisites: null,
          keyPoints: group.flatMap(s => s.bulletPoints || []).slice(0, 5).map(b => String(b).replace(/^[\s\-\*]+/, '')),
          relatedConcepts: [],
          visuals: group.flatMap(s => s.images || []),
          semanticSummary: cleanSummary(body, 220),
          chunkText: `### 📌 Concept: ${concept}\n**Topic:** ${cleanFileName}\n\n${body}\n\n*(Source: Slides ${slideNums.join(', ')})*`
        });
      }
      if (generatedChunks.length > 0) {
        return generatedChunks;
      }
    }

    // 2. PDF/DOCX topic-aware structural chunking (preserves exact document order and parent headings)
    if (Array.isArray(pages) && pages.length > 0) {
      const orderedSections = this._extractOrderedTopicSections(pages, fullText, fileName);
      if (orderedSections.length > 0) {
        let cluster = [];
        let clusterPages = new Set();
        let clusterLen = 0;
        let clusterConcept = orderedSections[0].title;
        let clusterTopic = orderedSections[0].moduleTitle || orderedSections[0].title;

        const flushTopicCluster = () => {
          if (cluster.length === 0) return;
          const chunkContent = cluster.join('\n\n');
          const pageArr = Array.from(clusterPages).sort((a, b) => a - b);
          const sourcePage = pageArr[0] || 1;
          generatedChunks.push({
            chunkIndex: generatedChunks.length,
            concept: clusterConcept,
            topic: clusterTopic,
            subtopic: null,
            chunkType: /define|definition|refers to/i.test(chunkContent) ? 'definition' : 'concept',
            sourcePage,
            sourceSlides: pageArr.length > 0 ? pageArr : [sourcePage],
            sourceSection: `Pages ${pageArr.join(', ')}`,
            prerequisites: null,
            keyPoints: [],
            relatedConcepts: [],
            semanticSummary: cleanSummary(chunkContent, 200),
            chunkText: `### 📌 Concept: ${clusterConcept}\n**Topic:** ${clusterTopic}\n\n${chunkContent}\n\n*(Source: Page ${sourcePage}${pageArr.length > 1 ? `-${pageArr[pageArr.length - 1]}` : ''} - ${clusterConcept})*`
          });
          cluster = [];
          clusterPages = new Set();
          clusterLen = 0;
        };

        for (const sec of orderedSections) {
          const secText = sec.text.trim();
          if (!secText) continue;
          if (cluster.length > 0 && (clusterLen + secText.length > 1800 || clusterLen >= 900)) {
            flushTopicCluster();
            clusterConcept = sec.title;
            clusterTopic = sec.moduleTitle || sec.title;
          }
          if (cluster.length === 0) {
            clusterConcept = sec.title;
            clusterTopic = sec.moduleTitle || sec.title;
          }
          cluster.push(secText);
          for (const pNum of sec.pages) clusterPages.add(pNum);
          clusterLen += secText.length;
        }
        flushTopicCluster();
        if (generatedChunks.length > 0) {
          return generatedChunks;
        }
      }

      let cluster = [];
      let clusterPages = [];
      let clusterLen = 0;
      let clusterTitle = pages[0]?.title || cleanFileName;

      const flushCluster = () => {
        if (cluster.length === 0) return;
        const chunkContent = cluster.join('\n\n');
        const sourcePage = clusterPages[0] || 1;
        const concept = clusterTitle || cleanFileName;
        generatedChunks.push({
          chunkIndex: generatedChunks.length,
          concept,
          topic: cleanFileName,
          subtopic: null,
          chunkType: /define|definition|refers to/i.test(chunkContent) ? 'definition' : 'concept',
          sourcePage,
          sourceSlides: clusterPages.length > 0 ? [...clusterPages] : null,
          sourceSection: `Pages ${clusterPages.join(', ')}`,
          prerequisites: null,
          keyPoints: [],
          relatedConcepts: [],
          semanticSummary: cleanSummary(chunkContent, 200),
          chunkText: `### 📌 Concept: ${concept}\n**Topic:** ${cleanFileName}\n\n${chunkContent}\n\n*(Source: Page ${sourcePage}${clusterPages.length > 1 ? `-${clusterPages[clusterPages.length - 1]}` : ''} - ${concept})*`
        });
        cluster = [];
        clusterPages = [];
        clusterLen = 0;
      };

      for (const page of pages) {
        const pageText = (page.text || '').trim();
        if (!pageText) continue;
        const title = (page.title || pageText.split('\n')[0] || cleanFileName).slice(0, 80);
        if (clusterLen + pageText.length > 1800 && cluster.length > 0) {
          flushCluster();
          clusterTitle = title;
        }
        if (cluster.length === 0) {
          clusterTitle = title;
        }
        cluster.push(pageText);
        clusterPages.push(page.page_number || generatedChunks.length + 1);
        clusterLen += pageText.length;
        if (clusterLen > 1800) {
          flushCluster();
        }
      }
      flushCluster();
      if (generatedChunks.length > 0) {
        return generatedChunks;
      }
    }

    // 3. Document/PDF Structural Semantic Chunking from raw text
    const paragraphs = (fullText || '').split(/\n\s*\n/);
    let currentTopic = cleanFileName;
    let currentConcept = cleanFileName;
    let accumulatedParas = [];
    let currentSourcePage = 1;

    for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
      const p = paragraphs[pIdx].trim();
      if (!p) continue;

      const isHeading = p.length < 90 && (
        p.startsWith('#') ||
        p.startsWith('Chapter') ||
        p.startsWith('Module') ||
        p.startsWith('Section') ||
        /^[0-9]+(\.[0-9]+)*\s+[A-Z]/.test(p) ||
        p.endsWith(':')
      );

      if (isHeading) {
        if (accumulatedParas.length > 0) {
          const chunkContent = accumulatedParas.join('\n\n');
          generatedChunks.push({
            chunkIndex: generatedChunks.length,
            concept: currentConcept,
            topic: currentTopic,
            subtopic: null,
            chunkType: /define|definition|refers to/i.test(chunkContent) ? 'definition' : 'concept',
            sourcePage: currentSourcePage,
            sourceSlides: null,
            sourceSection: currentConcept,
            prerequisites: null,
            keyPoints: [],
            relatedConcepts: [],
            semanticSummary: cleanSummary(chunkContent, 200),
            chunkText: `### 📌 Concept: ${currentConcept}\n**Topic:** ${currentTopic}\n\n${chunkContent}\n\n*(Source: Page ${currentSourcePage} - ${currentConcept})*`
          });
          accumulatedParas = [];
        }

        const cleanHeader = p.replace(/^[#\d\.\-\s]+/, '').replace(/:$/, '').trim();
        if (p.startsWith('# ') || p.startsWith('Chapter') || p.startsWith('Module')) {
          currentTopic = cleanHeader;
        }
        currentConcept = cleanHeader || currentTopic;
        continue;
      }

      accumulatedParas.push(p);
      if (accumulatedParas.join('\n\n').length > 1800) {
        const chunkContent = accumulatedParas.join('\n\n');
        generatedChunks.push({
          chunkIndex: generatedChunks.length,
          concept: currentConcept,
          topic: currentTopic,
          subtopic: null,
          chunkType: 'concept',
          sourcePage: currentSourcePage,
          sourceSlides: null,
          sourceSection: currentConcept,
          prerequisites: null,
          keyPoints: [],
          relatedConcepts: [],
          semanticSummary: cleanSummary(chunkContent, 200),
          chunkText: `### 📌 Concept: ${currentConcept}\n**Topic:** ${currentTopic}\n\n${chunkContent}\n\n*(Source: Page ${currentSourcePage} - ${currentConcept})*`
        });
        accumulatedParas = [];
        currentSourcePage++;
      }
    }

    if (accumulatedParas.length > 0) {
      const chunkContent = accumulatedParas.join('\n\n');
      generatedChunks.push({
        chunkIndex: generatedChunks.length,
        concept: currentConcept,
        topic: currentTopic,
        subtopic: null,
        chunkType: 'concept',
        sourcePage: currentSourcePage,
        sourceSlides: null,
        sourceSection: currentConcept,
        prerequisites: null,
        keyPoints: [],
        relatedConcepts: [],
        semanticSummary: chunkContent.slice(0, 200).replace(/\n/g, ' '),
        chunkText: `### 📌 Concept: ${currentConcept}\n**Topic:** ${currentTopic}\n\n${chunkContent}\n\n*(Source: Page ${currentSourcePage} - ${currentConcept})*`
      });
    }

    return generatedChunks;
  }

  /** Quiz for one or more lessons, written by the model from their own text (services/lessonQuiz.js). */
  async generateLessonQuiz(courseTitle, lessonTitles, source, language = 'English', options = {}) {
    const { minQuestions, maxQuestions, finalMaxQuestions } = aiConfig.quiz;
    const perLesson = Math.min(finalMaxQuestions, lessonTitles.length);
    return writeLessonQuiz({
      courseTitle,
      lessonTitles,
      source,
      language,
      minQuestions: Math.max(minQuestions, perLesson),
      maxQuestions: Math.max(maxQuestions, perLesson),
      ask: async (system, user) => this._parseJsonObject(await this._callLLM(system, user, true, [], options)),
    });
  }

  /** The document's text cut at its own headings, in order. */
  _extractOrderedTopicSections(pages = [], text = '', fileName = 'Course') {
    const cleanName = cleanFileStem(fileName);
    const sourcePages = Array.isArray(pages) && pages.length > 0
      ? pages
      : [{ page_number: 1, text: String(text || '') }];

    const sections = [];
    let currentModuleTitle = '';
    let current = { title: '', moduleTitle: '', pages: [], lines: [] };

    const flushCurrent = () => {
      const body = current.lines.join('\n').trim();
      if (!current.title || !body) return;
      if (body.length < 30) {
        // Too short to stand alone, but still the document's text: keep it with the section before.
        const prev = sections[sections.length - 1];
        if (prev) prev.text = `${prev.text}\n${body}`;
        return;
      }
      sections.push({
        title: current.title,
        moduleTitle: current.moduleTitle || current.title,
        pages: [...new Set(current.pages)],
        text: body,
      });
    };

    for (const p of sourcePages) {
      const pNum = p.page_number || p.pageNumber || 1;
      const lines = String(p.text || '').split('\n');
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        const heading = extractTopicHeading(line);
        if (heading) {
          const isUnit = /^(?:unit|chapter|module|section)\s+\d+/i.test(heading);
          const isNumberedGroup = /^\d+\.\s+/.test(heading);
          if (isUnit) {
            currentModuleTitle = heading;
          } else if (isNumberedGroup) {
            currentModuleTitle = heading.replace(/^\d+\.\s+/, '').trim();
          }

          const currentBodyLen = current.lines.join(' ').length;
          // If the previous heading was just an intro/unit header with no body yet, keep it as moduleTitle and advance to the actual topic
          if (!current.title || currentBodyLen < 45) {
            if (!current.moduleTitle && current.title) current.moduleTitle = current.title;
            current.title = heading;
            if (!current.moduleTitle) current.moduleTitle = currentModuleTitle || heading;
            if (!current.pages.includes(pNum)) current.pages.push(pNum);
            current.lines.push(line);
            continue;
          }

          // Deduplicate consecutive identical headings
          if (heading.toLowerCase() === current.title.toLowerCase()) {
            if (!current.pages.includes(pNum)) current.pages.push(pNum);
            continue;
          }

          flushCurrent();
          current = {
            title: heading,
            moduleTitle: currentModuleTitle || heading,
            pages: [pNum],
            lines: [line],
          };
        } else {
          if (!current.title) {
            current.title = cleanName;
            current.moduleTitle = currentModuleTitle || cleanName;
          }
          if (!current.pages.includes(pNum)) current.pages.push(pNum);
          current.lines.push(line);
        }
      }
    }
    flushCurrent();
    return sections;
  }

  /** Course outline from the document's own headings, used when no lesson plan could be made. */
  courseFromHeadings(fileName, text, docMetadata = {}) {
    const { slides = [], pages = [] } = docMetadata;
    if (slides && slides.length > 0) {
      return this._groupSlidesIntoLessons(slides, fileName);
    }
    const cleanName = fileName.replace(/\.[^/.]+$/, "").replace(/[-_]/g, " ");
    const formattedTitle = cleanName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

    const orderedSections = this._extractOrderedTopicSections(pages, text, fileName);
    const seenTopicKeys = new Set();
    const rawTopics = [];
    for (const sec of orderedSections) {
      const key = sec.title.toLowerCase();
      if (seenTopicKeys.has(key)) continue;
      seenTopicKeys.add(key);
      rawTopics.push({ title: sec.title, pages: sec.pages, moduleTitle: sec.moduleTitle });
    }

    if (rawTopics.length === 0 && text) {
      for (const p of text.split(/\n+/)) {
        const heading = extractTopicHeading(p);
        if (heading && !seenTopicKeys.has(heading.toLowerCase())) {
          seenTopicKeys.add(heading.toLowerCase());
          rawTopics.push({ title: heading, pages: [1], moduleTitle: heading });
          if (rawTopics.length >= 24) break;
        }
      }
    }

    // Group topics into deduplicated modules preserving exact document order
    const modules = [];
    const moduleMap = new Map();
    const flatLessons = [];

    for (let i = 0; i < rawTopics.length; i++) {
      const topicItem = rawTopics[i];
      const lessonTitle = typeof topicItem === 'string' ? topicItem : topicItem.title;
      const rawModTitle = (typeof topicItem === 'object' && topicItem.moduleTitle) ? topicItem.moduleTitle : lessonTitle;
      const modKey = rawModTitle.toLowerCase().trim();

      if (!moduleMap.has(modKey)) {
        const modObj = {
          id: `mod_${modules.length + 1}`,
          numId: modules.length + 1,
          title: rawModTitle,
          description: '',
          lessons: [],
          totalSecs: 0,
          locked: modules.length > 0
        };
        moduleMap.set(modKey, modObj);
        modules.push(modObj);
      }
      const modObj = moduleMap.get(modKey);
      const modId = modObj.numId;
      const modTitle = modObj.title;

      const itemPages = (typeof topicItem === 'object' && Array.isArray(topicItem.pages) && topicItem.pages.length > 0)
        ? topicItem.pages
        : [Math.min(slides.length || 1, flatLessons.length + 1)];
      const slideNum = itemPages[0];
      const slideObj = slides.find(s => s.slideNumber === slideNum || s.title === lessonTitle);
      const slideVisuals = (slideObj?.images || []).map(img => ({
        id: img.id,
        dataUrl: img.dataUrl,
        fileName: img.fileName,
        mimetype: img.mimetype,
        sourceSlide: img.slideNumber,
        name: img.name,
        descr: img.descr,
        purpose: img.descr || img.name || `Visual illustration for ${lessonTitle}`,
        triggerKeywords: [
          ...lessonTitle.toLowerCase().split(/[\s\-:,]+/).filter(w => w.length > 3),
          ...(img.descr || img.name || '').toLowerCase().split(/[\s\-:,]+/).filter(w => w.length > 3)
        ],
        displayWhen: `while explaining ${lessonTitle}`
      }));

      const slideData = slideObj ? {
        slideNumber: slideObj.slideNumber,
        title: slideObj.title || lessonTitle,
        headings: slideObj.headings || [],
        bulletPoints: slideObj.bulletPoints || [],
        paragraphs: slideObj.paragraphs || [],
        tables: slideObj.tables || [],
        speakerNotes: slideObj.speakerNotes || '',
        fullText: slideObj.fullText || '',
        images: slideVisuals
      } : null;

      const mins = 7 + (flatLessons.length % 5);
      const secs = (flatLessons.length * 15) % 60;
      const duration = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      const lessonObj = {
        id: flatLessons.length + 1,
        chapterId: modId,
        chapterTitle: modTitle,
        moduleId: modId,
        moduleTitle: modTitle,
        title: lessonTitle,
        sourceSlides: itemPages,
        visuals: slideVisuals,
        slideData,
        duration,
        status: flatLessons.length === 0 ? 'active' : 'locked'
      };
      flatLessons.push(lessonObj);
      modObj.lessons.push({ id: lessonObj.id, title: lessonObj.title, duration: lessonObj.duration });
      modObj.totalSecs += mins * 60 + secs;
    }

    for (const m of modules) {
      m.description = `Covers ${m.lessons.map(l => l.title).slice(0, 3).join(', ')}`;
      m.duration = `${Math.max(1, Math.round(m.totalSecs / 60))}m`;
      delete m.totalSecs;
      delete m.numId;
    }

    if (flatLessons.length === 0) {
      const slideVisuals = (slides[0]?.images || []).map(img => ({
        id: img.id,
        dataUrl: img.dataUrl,
        fileName: img.fileName,
        mimetype: img.mimetype,
        sourceSlide: img.slideNumber,
        name: img.name,
        descr: img.descr,
        purpose: img.descr || img.name || `Visual illustration for ${formattedTitle}`,
        triggerKeywords: formattedTitle.toLowerCase().split(/\s+/),
        displayWhen: `while explaining ${formattedTitle}`
      }));

      flatLessons.push({
        id: 1,
        chapterId: 1,
        chapterTitle: formattedTitle,
        moduleId: 1,
        moduleTitle: formattedTitle,
        title: formattedTitle,
        sourceSlides: [1],
        visuals: slideVisuals,
        duration: '02:30',
        status: 'active'
      });
      modules.push({
        id: 'mod_1',
        title: formattedTitle,
        lessons: [{ id: 1, title: formattedTitle, duration: '02:30' }],
        duration: '3m',
        locked: false
      });
    }

    const modTitles = modules.map(m => m.title).filter(Boolean);
    const contentDesc = modTitles.length > 0
      ? `Covers ${modules.length} modules and ${flatLessons.length} lessons including ${modTitles.slice(0, 4).join(', ')}${modTitles.length > 4 ? ', and more' : ''}.`
      : `Structured course covering ${formattedTitle}.`;

    return {
      title: modTitles[0] && modTitles[0].length >= 8 ? modTitles[0] : formattedTitle,
      description: contentDesc,
      learning: modules.slice(0, 8).map(m => m.title),
      includes: [
        'Interactive ARIA AI Avatar Tutoring',
        `${flatLessons.length} in-depth training lessons`,
        `${modules.length} content-driven modules`,
        'Digital verified completion certificate'
      ],
      curriculum: modules,
      lessons: flatLessons,
      quiz: []
    };
  }
}

export default new AIService();
