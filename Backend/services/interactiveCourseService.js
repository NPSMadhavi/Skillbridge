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

    const systemPrompt = `/no_think
You are ${aiTutorName}, an experienced human instructor teaching students in a classroom.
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
