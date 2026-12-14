/**
 * Interactive Course Service for SkillBridge
 * Powers the Advanced AI Teaching Engine:
 * - Intelligent Content Cleaning & Bullet Healing
 * - AI Teacher-Style Pedagogical Explanations
 * - Narration-Quality & Anti-Plagiarism Audit
 * - Neural Narration Preparation Pipeline
 * - SSML Generation for Human-Like Pauses and Phrasing
 * - RAG-Based Grounded Teaching Context
 */

import { stripSlidePlaceholders, cleanUnsupportedWords, healBrokenBullets, validateCleanedContent } from '../utils/contentQuality.js';
import aiService from './aiService.js';
import aiConfig from '../config/aiConfig.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Teacher lecture prompt template (TEACHER_LECTURE_PROMPT_FILE), read on each call so edits apply without a restart. */
function loadLecturePromptTemplate() {
  const file = path.isAbsolute(aiConfig.lecture.promptFile)
    ? aiConfig.lecture.promptFile
    : path.join(BACKEND_DIR, aiConfig.lecture.promptFile);
  return fs.readFileSync(file, 'utf-8');
}

function fillTemplate(template, values) {
  return template.replace(/\{\{\s*([A-Z_]+)\s*\}\}/g, (match, key) => (key in values ? String(values[key]) : match));
}
import { detectDominantScript, resolveLanguageInfo } from '../utils/language.js';
import microsoftNeuralTts, { VOICE_CONFIG, PRONUNCIATION_DICTIONARY } from './microsoftNeuralTtsService.js';

export class InteractiveCourseService {
  constructor() {
    // 70% Jaccard vocabulary similarity threshold as pedagogical warning limit
    this.auditThreshold = 0.70;
  }

  /**
   * 1. Intelligent Content Cleaning and Bullet Healing Pipeline
   */
  cleanAndHealContent(rawText, docMetadata = {}) {
    if (!rawText) return { cleanedText: '', validation: { isValid: true, retentionRate: 1.0, missingKeywords: [] } };

    // Step A: Strip PowerPoint placeholders, templates, font metadata, and file path noise
    const stripped = stripSlidePlaceholders(rawText);

    // Step B: Heal broken sentences, lowercase continuations, and disjointed bullets across lines
    const healed = healBrokenBullets(stripped);

    // Step C: Validate that technical keywords and safety terminology were not lost
    const validation = validateCleanedContent(rawText, healed);

    return {
      cleanedText: healed,
      validation
    };
  }

  /**
   * 2. Narration-Quality Audit:
   * Detects excessive verbatim repetition between original slide/document bullets and generated explanation.
   * If narration merely recites slide bullets word-for-word (> 70% token overlap), it triggers a pedagogical rewrite.
   */
  auditNarrationQuality(sourceSlideText, generatedNarration) {
    if (!sourceSlideText || !generatedNarration) {
      return { passesAudit: true, similarityScore: 0, reason: 'Insufficient text to compare' };
    }

    const tokenize = (txt) => {
      return new Set(
        String(txt)
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]/gu, ' ')
          .split(/\s+/)
          .filter(w => w.length > 3)
      );
    };

    const sourceTokens = tokenize(sourceSlideText);
    const narrationTokens = tokenize(generatedNarration);

    if (sourceTokens.size === 0 || narrationTokens.size === 0) {
      return { passesAudit: true, similarityScore: 0, reason: 'Tokens insufficient for comparison' };
    }

    // Jaccard similarity of technical vocabulary
    let intersectionCount = 0;
    for (const t of sourceTokens) {
      if (narrationTokens.has(t)) intersectionCount++;
    }

    const unionCount = sourceTokens.size + narrationTokens.size - intersectionCount;
    const similarity = unionCount > 0 ? intersectionCount / unionCount : 0;
    const passesAudit = similarity <= this.auditThreshold;

    return {
      passesAudit,
      similarityScore: Math.round(similarity * 100) / 100,
      reason: passesAudit
        ? 'High pedagogical originality: Explains concepts, procedures, and context rather than reciting slides verbatim.'
        : `Excessive similarity (${Math.round(similarity * 100)}% > ${Math.round(this.auditThreshold * 100)}%): Narration reads source material too verbatim.`
    };
  }

  /**
   * Builds the source material block shared by both lecture styles: cleaned lesson text plus
   * slide headings, tables, image/diagram descriptions and speaker notes.
   */
  _lectureSource(sourceContent, slideContext, maxChars) {
    const { cleanedText } = this.cleanAndHealContent(sourceContent);
    const effectiveSource = (cleanedText || stripSlidePlaceholders(sourceContent)).slice(0, maxChars);
    const sections = [];
    if (slideContext) {
      if (slideContext.headings?.length) sections.push(`Slide Headings: ${slideContext.headings.join(' | ')}`);
      if (slideContext.tables?.length) sections.push(`Tables / Charts Data:\n${slideContext.tables.slice(0, 3).join('\n')}`);
      if (slideContext.visualDescriptions?.length) {
        sections.push(`Images / Diagrams (what each picture shows):\n${slideContext.visualDescriptions.map((v, i) => `- Visual ${i + 1}: ${v}`).join('\n')}`);
      } else if (slideContext.hasImagesWithoutText) {
        sections.push('Images / Diagrams Notice: this lesson has pictures whose details could not be read. Do not guess what they show.');
      }
      if (slideContext.speakerNotes) sections.push(`Instructor Speaker Notes: ${String(slideContext.speakerNotes).slice(0, 600)}`);
    }
    return { effectiveSource, contextBlock: sections.length ? `\n\nADDITIONAL SLIDE CONTEXT:\n${sections.join('\n')}` : '' };
  }

  /**
   * Teacher video lecture as 3-5 teaching beats (hook, walkthrough, common mistake, quick check),
   * using the editable prompt in prompts/teacher-lecture.md.
   * Returns { narration, beats, lessonTitle, style }; narration is the spoken text of all beats.
   * Falls back to the single-block lecture when the model does not return usable beats.
   */
  /**
   * Live class: judge a student's answer to a beat's check question and write the short
   * spoken feedback ARIA gives before moving on. Grounded only in that beat's narration.
   * Returns { correct: 'yes' | 'partly' | 'no' | null, feedback }.
   */
  async evaluateCheckAnswer({ question, answer, beatNarration = '', lessonTitle = '', language = 'en', aiTutorName = 'ARIA', signal, timeoutMs } = {}) {
    const langInfo = resolveLanguageInfo(language);
    const q = String(question || '').trim().slice(0, 400);
    const a = String(answer || '').trim().slice(0, 600);
    const lesson = String(beatNarration || '').trim().slice(0, 2000);
    if (!q || !a) throw new Error('question and answer are required');

    const systemPrompt = [
      `You are ${aiTutorName}, a friendly workplace trainer teaching a live class.`,
      'You just asked the class a check question and a student answered. Judge the answer using ONLY the lesson text you taught.',
      'First work out the expected answer from the lesson text. Then compare the MEANING of the student\'s answer with it.',
      'The student may answer in any language or script (for example English words written in Hindi letters, or the reverse), in one word or a phrase: the same meaning is correct.',
      'Be generous with wording: an answer that gives the right idea in different words is correct.',
      `Then write the feedback you will say out loud, in ${langInfo.name}: one or two short sentences, no markdown, no lists.`,
      'If correct: praise briefly and add one detail from the lesson that reinforces it.',
      'If partly correct: say what was right, then give the missing part from the lesson.',
      'If wrong or unrelated: stay kind, give the correct answer from the lesson in one sentence.',
      'Never invent facts that are not in the lesson text.',
      'Return ONLY JSON, keys in this order: {"expected_answer":"...","correct":"yes|partly|no","feedback":"..."}'
    ].join('\n');
    const userPrompt = `Lesson: "${lessonTitle}"\n\nWhat you taught:\n${lesson || '(not available: judge from the question alone)'}\n\nCheck question: ${q}\nStudent's answer: ${a}`;

    const raw = await aiService._callLLM(systemPrompt, userPrompt, true, [], {
      signal,
      timeoutMs: timeoutMs || aiConfig.tutor.timeoutMs
    });
    const parsed = aiService._parseJsonObject(raw) || {};
    const verdict = String(parsed.correct ?? '').toLowerCase();
    const correct = ['yes', 'true', 'correct'].includes(verdict) ? 'yes'
      : ['partly', 'partial', 'partially'].includes(verdict) ? 'partly'
      : ['no', 'false', 'wrong', 'incorrect'].includes(verdict) ? 'no' : null;
    const feedback = cleanUnsupportedWords(String(parsed.feedback || '')).replace(/[*#_`]/g, '').trim();
    if (!feedback) throw new Error('The model returned no feedback');
    return { correct, feedback };
  }

  async generateTeacherLectureBeats(lessonTitle, courseTitle, sourceContent, options = {}) {
    const {
      language = 'en',
      aiTutorName = 'ARIA',
      courseId = '',
      previousConcept = '',
      nextConcept = '',
      slideContext = null
    } = options;
    const langInfo = resolveLanguageInfo(language);
    const { minBeats, maxBeats, sourceChars, style } = aiConfig.lecture;

    try {
      const systemPrompt = fillTemplate(loadLecturePromptTemplate(), {
        TUTOR_NAME: aiTutorName,
        COURSE_NAME: courseTitle || 'this course',
        COURSE_ID: courseId,
        LANGUAGE: langInfo.name
      });
      const { effectiveSource, contextBlock } = this._lectureSource(sourceContent, slideContext, sourceChars);
      const continuity = [
        previousConcept ? `The previous lesson was "${previousConcept}": connect to it briefly, do not greet the student again.` : 'This is the start of the lecture: open with a natural hook, not "Welcome to this course".',
        nextConcept ? `The next lesson is "${nextConcept}": close the last beat with one short sentence naming it. Do not describe its content; you have not seen it.` : 'End the last beat with a memorable takeaway.',
        'Every beat must name one common mistake learners make with that point, taken from or clearly implied by the source.',
        'Every beat must teach something from the source material; do not spend a beat only on a summary or a preview.',
        langInfo.code !== 'en' ? `Write spoken_narration, slide_content and check_question in ${langInfo.name}. English acronyms that appear in the source stay in English; do not add acronyms that are not in the source.` : '',
        'Each spoken_narration is 60 to 110 words (about 30 to 45 seconds spoken) and covers all four parts: hook, walkthrough with an example from the source, common mistake, and a lead-in to the check question.',
        'If a picture is described in the context, explain what it shows as part of a beat.'
      ].filter(Boolean).join('\n');
      const userPrompt = `Lesson: "${lessonTitle}"\n${continuity}\n\nSource material:\n${effectiveSource}${contextBlock}\n\nReturn the JSON now.`;

      const started = Date.now();
      const raw = await aiService._callLLM(systemPrompt, userPrompt, true, [], options);
      const parsed = aiService._parseJsonObject(raw);
      const beats = (Array.isArray(parsed?.beats) ? parsed.beats : [])
        .map((b, i) => {
          const slide = b?.slide_content || {};
          return {
            beat_number: i + 1,
            topic_heading: cleanUnsupportedWords(stripSlidePlaceholders(String(b?.topic_heading || ''))).trim(),
            duration_estimate_sec: Number(b?.duration_estimate_sec) || null,
            spoken_narration: cleanUnsupportedWords(stripSlidePlaceholders(String(b?.spoken_narration || ''))).trim(),
            slide_content: {
              headline: String(slide.headline || '').trim(),
              bullets: (Array.isArray(slide.bullets) ? slide.bullets : []).map(x => String(x).trim()).filter(Boolean).slice(0, 4),
              callout_tip: String(slide.callout_tip || '').trim()
            },
            check_question: String(b?.check_question || '').trim()
          };
        })
        .filter(b => b.spoken_narration.length >= 40)
        .slice(0, maxBeats);

      if (beats.length < Math.min(minBeats, 2)) {
        throw new Error(`model returned ${beats.length} usable beat(s)`);
      }
      // Spoken lecture: each beat's narration, followed by its quick-check question if not already said.
      const narration = beats.map(b => {
        const q = b.check_question;
        const hasQ = q && b.spoken_narration.toLowerCase().includes(q.toLowerCase().slice(0, 25));
        return q && !hasQ ? `${b.spoken_narration} ${q}` : b.spoken_narration;
      }).join('\n\n');
      console.log(`[AI Teaching] Beat lecture "${lessonTitle}" (${langInfo.code}): ${beats.length} beats, ${narration.length} chars in ${Date.now() - started}ms.`);
      return { narration, beats, lessonTitle: String(parsed?.lesson_title || lessonTitle).trim(), style };
    } catch (err) {
      if (options.signal?.aborted) throw err;
      console.warn(`[AI Teaching] Beat lecture unavailable for "${lessonTitle}" (${err.message}). Using single-block lecture.`);
      const narration = await this.generateTeacherLecture(lessonTitle, courseTitle, sourceContent, options);
      return { narration, beats: null, lessonTitle, style: 'markdown' };
    }
  }

  /**
   * 3. AI Teaching Intelligence – Generates a warm, professional, human-like classroom lecture
   */
  async generateTeacherLecture(lessonTitle, courseTitle, sourceContent, options = {}) {
    const {
      language = 'en',
      aiTutorName = 'ARIA',
      previousConcept = '',
      nextConcept = '',
      slideContext = null,
      targetWpm = 135
    } = options;

    const langInfo = resolveLanguageInfo(language);
    const { cleanedText } = this.cleanAndHealContent(sourceContent);
    const effectiveSource = (cleanedText || stripSlidePlaceholders(sourceContent)).slice(0, 2800);

    // Build structured slide understanding block (headings, tables, visuals/diagrams, speaker notes)
    const contextSections = [];
    if (slideContext) {
      if (Array.isArray(slideContext.headings) && slideContext.headings.length > 0) {
        contextSections.push(`Slide Headings: ${slideContext.headings.join(' | ')}`);
      }
      if (Array.isArray(slideContext.tables) && slideContext.tables.length > 0) {
        contextSections.push(`Tables / Charts Data:\n${slideContext.tables.slice(0, 3).join('\n')}`);
      }
      if (Array.isArray(slideContext.visualDescriptions) && slideContext.visualDescriptions.length > 0) {
        contextSections.push(`Images / Diagrams Analysis:\n${slideContext.visualDescriptions.map((v, i) => `- Visual ${i + 1}: ${v}`).join('\n')}`);
      } else if (slideContext.hasImagesWithoutText) {
        contextSections.push(`Images / Diagrams Notice: This slide contains visual/diagram elements whose details are unclear or unreadable from extraction. Clearly tell the student if a visual detail is unclear instead of guessing.`);
      }
      if (slideContext.speakerNotes) {
        contextSections.push(`Instructor Speaker Notes: ${String(slideContext.speakerNotes).slice(0, 600)}`);
      }
    }
    const richContextBlock = contextSections.length > 0 ? `\n\nADDITIONAL SLIDE CONTEXT:\n${contextSections.join('\n')}` : '';

    console.log(`[AI Teaching] Lesson="${lessonTitle}" | OrigLen=${(sourceContent || '').length} | CleanedLen=${effectiveSource.length} | PrevConcept="${previousConcept || 'none'}" | NextConcept="${nextConcept || 'none'}" | Visuals=${slideContext?.visualDescriptions?.length || 0}`);

    const langInstruction = langInfo.code !== 'en'
      ? `\nCRITICAL LANGUAGE REQUIREMENT: Deliver your entire teaching lecture fluently in ${langInfo.name}. Explain concepts naturally in ${langInfo.name} while preserving standard technical terminology and acronyms (such as PPE, 5S, SOP, LOTO) where appropriate.`
      : '';

    const continuityRule = previousConcept
      ? `Previous topic covered: "${previousConcept}". Do NOT repeat a generic greeting; connect smoothly from the previous topic.`
      : `Do NOT use generic "Welcome to this course" announcements; begin with a natural, engaging topic introduction.`;

    const transitionRule = nextConcept
      ? `End with a natural transition leading into the next topic: "${nextConcept}".`
      : `End with a clear, memorable closing takeaway.`;

    const systemPrompt = `You are ${aiTutorName}, an experienced human instructor teaching students in a classroom.
Course: "${courseTitle}"
Current Topic: "${lessonTitle}"
${continuityRule}
${transitionRule}${langInstruction}

TEACHING STRUCTURE & RULES:
1. Ground 100% of facts in the provided source material and slide context — NEVER invent unsupported facts, numbers, or safety rules.
2. NEVER read slide bullet points verbatim. Teach like a real instructor in plain, conversational language covering:
   - Natural introduction to the topic
   - Clear concept explanation (breaking down technical terms simply)
   - Explanation of any images, diagrams, charts, or tables present (if a diagram/image is marked unclear or lacks detail, honestly note that instead of inventing details)
   - Practical real-world workplace examples
   - Why this concept matters
   - Important points to remember
   - Natural transition to the next topic
3. Keep the spoken lecture cohesive, warm, and well-paced (~${targetWpm} WPM, roughly 120–180 words) with natural sentence flow. Never output OCR tags, placeholders, or metadata labels (Concept:, Topic:, Subtopic:, Source Slides:, Chunk Index:).

Return clean Markdown.`;

    const userPrompt = `Source material for "${lessonTitle}":\n\n${effectiveSource}${richContextBlock}\n\nDeliver your classroom teaching explanation in ${langInfo.name} now:`;

    const lectureStart = Date.now();
    let lecture = await aiService._callLLM(systemPrompt, userPrompt, false, [], options);

    // Audit quality: verify narration is explanatory rather than verbatim slide reading.
    // To prevent Nginx 110 upstream timeouts, only trigger a synchronous rewrite pass
    // if the first pass finished quickly (< 12s) and client signal is still active.
    const audit = this.auditNarrationQuality(effectiveSource, lecture);
    const timeSpent = Date.now() - lectureStart;
    const canSafelyRetry = timeSpent < 12000 && !options.signal?.aborted;

    if (!audit.passesAudit && canSafelyRetry) {
      console.warn(`[InteractiveCourseService] Narration audit notice (${audit.similarityScore} > ${this.auditThreshold}) after ${timeSpent}ms: Triggering single pedagogical rewrite pass...`);
      const retrySystem = `${systemPrompt}\n\nCRITICAL TEACHING REWRITE: Your previous response was too close to reading the source bullets verbatim. You MUST re-explain using practical analogies, real-world shop floor examples, and deep conceptual breakdown while keeping all technical facts and safety instructions 100% accurate.`;
      try {
        const rewritten = await aiService._callLLM(retrySystem, userPrompt, false, [], {
          ...options,
          timeoutMs: Math.min(options.timeoutMs || 25000, 15000)
        });
        if (rewritten && rewritten.length > 50) {
          lecture = rewritten;
        }
      } catch (err) {
        console.warn(`[InteractiveCourseService] Pedagogical rewrite fallback notice:`, err.message);
      }
    }

    return lecture;
  }

  /**
   * 4. Centralized Teaching Narration Preparation Pipeline:
   * Prepares raw or generated text for crystal-clear, natural neural speech delivery.
   * Leverages microsoftNeuralTts for unified, non-robotic acronym and bullet processing.
   */
  prepareTeachingNarration(text, language = 'en') {
    if (!text || typeof text !== 'string') return '';
    return microsoftNeuralTts.prepareTeacherNarration(text, language);
  }

  /**
   * 5. Segment into sentence-level chunks with natural pauses
   */
  segmentIntoTeachingSentences(text, language = 'en') {
    if (!text) return [];
    const prepared = microsoftNeuralTts.prepareTeacherNarration(text, language);
    const raw = microsoftNeuralTts.segmentSentences(prepared);
    return raw
      .map(s => stripSlidePlaceholders(s).trim())
      .filter(s => {
        if (!s || s.length < 10) return false;
        if (/visual content|slide presentation|speaker notes|placeholder/i.test(s)) return false;
        return true;
      });
  }

  /**
   * 6. Generate SSML (Speech Synthesis Markup Language) for Microsoft Neural TTS with natural teacher pauses
   */
  generateSSML(sentences, options = {}) {
    return microsoftNeuralTts.generateSSML(sentences, options);
  }

  /**
   * 7. Build Grounded RAG Teaching Context for Student Question Answering
   */
  buildTeachingRAGContext(course, lessonTitle, queryText, relevantChunks = []) {
    const courseTitle = course?.title || 'Course';
    const chunksText = (relevantChunks || []).map((c, idx) => {
      const topicTag = c.topic ? `[Topic: ${c.topic}]` : '';
      const conceptTag = c.concept ? `[Concept: ${c.concept}]` : '';
      const slidesTag = Array.isArray(c.source_slides || c.sourceSlides) ? ` (Source Slides: ${(c.source_slides || c.sourceSlides).join(', ')})` : '';
      const keyPoints = Array.isArray(c.key_points || c.keyPoints) && (c.key_points || c.keyPoints).length > 0
        ? `\nKey Points:\n${(c.key_points || c.keyPoints).map(k => `- ${k}`).join('\n')}`
        : '';
      const prereqs = c.prerequisites ? `\nPrerequisites: ${c.prerequisites}` : '';
      return `--- KNOWLEDGE UNIT ${idx + 1} ${topicTag} ${conceptTag}${slidesTag} ---
${c.text || c.chunkText}${keyPoints}${prereqs}`;
    }).join('\n\n');

    return {
      courseTitle,
      lessonTitle: lessonTitle || 'Current Lesson',
      queryText,
      groundedContext: chunksText || (course?.fileText || '').slice(0, 800)
    };
  }
}

export const interactiveCourseService = new InteractiveCourseService();
export default interactiveCourseService;
