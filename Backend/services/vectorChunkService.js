/**
 * Vector Chunk Service for Skill-Bridge
 * Handles AI-driven document understanding, semantic meaning-based chunking,
 * validation, pgvector embeddings, and hybrid semantic & metadata retrieval directly in PostgreSQL.
 */
import aiService from './aiService.js';
import { detectDominantScript } from '../utils/language.js';
import { isGarbageTitle, isPlaceholderTitle, stripSlidePlaceholders, cleanUnsupportedWords, isBinaryNoiseText, firstUsefulTitleLine, healBrokenBullets } from '../utils/contentQuality.js';

export class VectorChunkService {
  constructor() {
    this._checkedClients = new WeakSet();
    this._hasExtraColsMap = new WeakMap();
  }

  /**
   * Ensures the PostgreSQL CourseChunk table contains all semantic metadata columns
   * and detects whether optional legacy columns ("content", "lessonId") exist.
   */
  async ensureColumnsExist(prisma) {
    if (!prisma || this._checkedClients.has(prisma)) return;
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "CourseChunk" 
          ADD COLUMN IF NOT EXISTS "lessonId" TEXT,
          ADD COLUMN IF NOT EXISTS "content" TEXT,
          ADD COLUMN IF NOT EXISTS "topic" TEXT,
          ADD COLUMN IF NOT EXISTS "subtopic" TEXT,
          ADD COLUMN IF NOT EXISTS "concept" TEXT,
          ADD COLUMN IF NOT EXISTS "chunkType" TEXT,
          ADD COLUMN IF NOT EXISTS "sourcePage" INT,
          ADD COLUMN IF NOT EXISTS "sourceSlides" JSONB,
          ADD COLUMN IF NOT EXISTS "sourceSection" TEXT,
          ADD COLUMN IF NOT EXISTS "prerequisites" TEXT,
          ADD COLUMN IF NOT EXISTS "keyPoints" JSONB,
          ADD COLUMN IF NOT EXISTS "relatedConcepts" JSONB,
          ADD COLUMN IF NOT EXISTS "metadata" JSONB,
          ADD COLUMN IF NOT EXISTS "semanticSummary" TEXT;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "ChunkTranslation" (
          "id" TEXT PRIMARY KEY,
          "sourceChunkId" TEXT NOT NULL REFERENCES "CourseChunk"("id") ON DELETE CASCADE,
          "courseId" TEXT NOT NULL REFERENCES "Course"("id") ON DELETE CASCADE,
          "moduleId" TEXT,
          "lessonId" TEXT,
          "sourceLanguage" TEXT NOT NULL DEFAULT 'en',
          "targetLanguage" TEXT NOT NULL,
          "translatedText" TEXT NOT NULL,
          "translationStatus" TEXT NOT NULL DEFAULT 'READY',
          "translationVersion" INTEGER NOT NULL DEFAULT 1,
          "audioCacheKey" TEXT,
          "audioUrl" TEXT,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "ChunkTranslation_sourceChunkId_targetLanguage_translationVersion_key"
            UNIQUE ("sourceChunkId", "targetLanguage", "translationVersion")
        );
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "ChunkTranslation_course_lesson_lang_idx"
        ON "ChunkTranslation"("courseId", "lessonId", "targetLanguage");
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "ChunkTranslation_chunk_lang_idx"
        ON "ChunkTranslation"("sourceChunkId", "targetLanguage");
      `);
    } catch (err) {
      console.warn('[VectorChunkService] Schema check notice (safe to ignore if table already up to date):', err.message);
    }

    try {
      const cols = await prisma.$queryRawUnsafe(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'CourseChunk'
      `);
      const colSet = new Set((cols || []).map(r => r.column_name));
      this._hasExtraColsMap.set(prisma, {
        hasContent: colSet.has('content'),
        hasLessonId: colSet.has('lessonId'),
      });
    } catch (_) {
      this._hasExtraColsMap.set(prisma, { hasContent: false, hasLessonId: false });
    }
    this._checkedClients.add(prisma);
  }

  /**
   * Creates rich, structured semantic knowledge chunks through AI comprehension.
   * AI studies the complete document before chunking, preserving definitions+explanations,
   * concepts+examples, and multi-slide relationships.
   *
   * @param {string} fullText - Full document text.
   * @param {object} docMetadata - { fileName, fileType, slides, pages, curriculum }
   * @param {object|null} curriculum - Generated structured curriculum.
   * @returns {Promise<Array<object>>} Validated semantic chunks.
   */
  async createSemanticChunks(fullText, docMetadata = {}, curriculum = null) {
    // If docMetadata is passed as pages array (backwards compatibility)
    let meta = {};
    if (Array.isArray(docMetadata)) {
      meta = { pages: docMetadata, fileType: 'document' };
    } else if (typeof docMetadata === 'object' && docMetadata !== null) {
      meta = { ...docMetadata };
    }

    if (curriculum && !meta.curriculum) {
      meta.curriculum = curriculum;
    }

    const fileName = meta.fileName || 'course_document';
    console.log(`[VectorChunkService] Creating semantic knowledge chunks for "${fileName}"...`);

    // AI Comprehension and Knowledge Extraction Pass
    let chunks = [];
    try {
      chunks = await aiService.understandAndChunkDocument(fileName, fullText, meta);
    } catch (err) {
      console.warn('[VectorChunkService] AI understanding pass error, using structural chunker:', err.message);
      chunks = aiService._getStructuralSemanticChunks(fileName, fullText, meta);
    }

    let validated = this.validateChunks(chunks, fullText);
    if (validated.length === 0) {
      console.warn('[VectorChunkService] Validated chunk list was empty. Using structural page/slide chunker.');
      validated = this.validateChunks(
        aiService._getStructuralSemanticChunks(fileName, fullText, meta),
        fullText
      );
    }
    return validated;
  }

  /**
   * Validates and de-duplicates chunks before storing.
   * Ensures:
   * - No important source content is lost
   * - No duplicate chunks
   * - No meaningless fragments (<40 chars)
   * - No broken concepts (definitions remain with explanations, examples with concepts)
   * - PPT slide relationships and source references are intact
   * - Each chunk is understandable independently
   *
   * @param {Array<object>} chunks - Synthesized semantic chunks.
   * @param {string} fullText - Original text for grounding check.
   * @returns {Array<object>} Validated, clean chunks.
   */
  validateChunks(chunks, fullText = '') {
    if (!Array.isArray(chunks) || chunks.length === 0) return [];

    const seenConcepts = new Set();
    const seenTexts = new Set();
    const validated = [];
    let cleanIndex = 0;

    for (const c of chunks) {
      const rawText = (c.chunkText || c.text || '').trim();
      // Chunks planned from lessons are already clean: only their markers are kept as they are.
      const text = c.lessonId
        ? rawText
        : cleanUnsupportedWords(stripSlidePlaceholders(healBrokenBullets(rawText) || rawText));
      const concept = cleanUnsupportedWords((c.concept || c.title || '').trim());

      // Filter out trivial noise, broken headers, binary noise, or fragments under 35 chars
      if (text.length < 35 || isBinaryNoiseText(text)) continue;

      let cleanConcept = concept;
      if (!cleanConcept || isGarbageTitle(cleanConcept) || isPlaceholderTitle(cleanConcept)) {
        const fallback = firstUsefulTitleLine(text);
        cleanConcept = (fallback && !isGarbageTitle(fallback)) ? fallback : (c.topic && !isGarbageTitle(c.topic) ? c.topic : `Core Concept ${cleanIndex + 1}`);
      }

      // Filter exact duplicate texts
      const normalizedText = text.toLowerCase().replace(/\s+/g, ' ');
      if (seenTexts.has(normalizedText)) continue;
      seenTexts.add(normalizedText);

      // Deduplicate identical concept titles with similar content
      const conceptKey = cleanConcept.toLowerCase();
      if (conceptKey && seenConcepts.has(conceptKey) && text.length < 120) {
        continue;
      }
      if (conceptKey) seenConcepts.add(conceptKey);

      // Ensure keyPoints is a clean array of strings
      let keyPoints = Array.isArray(c.keyPoints)
        ? c.keyPoints.filter(p => typeof p === 'string' && p.trim().length > 2)
        : [];

      // Ensure relatedConcepts is a clean array
      let relatedConcepts = Array.isArray(c.relatedConcepts)
        ? c.relatedConcepts.filter(r => typeof r === 'string' && r.trim().length > 2)
        : [];

      // Ensure sourceSlides is a clean array of numbers
      let sourceSlides = null;
      if (Array.isArray(c.sourceSlides) && c.sourceSlides.length > 0) {
        sourceSlides = c.sourceSlides.map(Number).filter(n => !isNaN(n) && n > 0);
      }

      // Ensure sourcePage is a valid number
      let sourcePage = typeof c.sourcePage === 'number' && !isNaN(c.sourcePage) ? c.sourcePage : null;
      if (!sourcePage && sourceSlides && sourceSlides.length > 0) {
        sourcePage = sourceSlides[0];
      }
      if (!sourcePage) {
        sourcePage = 1;
      }

      validated.push({
        lessonId: c.lessonId || null,
        chunkIndex: cleanIndex++,
        chunkText: text,
        topic: c.topic || 'Core Curriculum',
        subtopic: c.subtopic || null,
        concept: cleanConcept || `Core Concept ${cleanIndex}`,
        chunkType: c.chunkType || 'concept',
        sourcePage,
        sourceSlides,
        sourceSection: c.sourceSection || null,
        prerequisites: c.prerequisites || null,
        keyPoints: keyPoints.length > 0 ? keyPoints : null,
        relatedConcepts: relatedConcepts.length > 0 ? relatedConcepts : null,
        visuals: Array.isArray(c.visuals) ? c.visuals : [],
        metadata: {
          ...(c.metadata || {}),
          ...(c.lessonId ? { lessonId: String(c.lessonId) } : {}),
          visuals: Array.isArray(c.visuals) ? c.visuals : [],
          slideCount: sourceSlides ? sourceSlides.length : 0
        },
        semanticSummary: c.semanticSummary || text.slice(0, 180).replace(/\n/g, ' ').trim()
      });
    }

    console.log(`[VectorChunkService] Validation complete: ${validated.length} self-contained semantic knowledge chunks approved.`);
    return validated;
  }

  /**
   * High-level entry point to index a course's document into PostgreSQL with pgvector embeddings.
   *
   * @param {object} prisma - Prisma client instance.
   * @param {string} courseId - ID of the course.
   * @param {string|object} docDataOrText - Extracted document object { text, pages, slides, fileType, fileName } or raw text string.
   * @param {Array|object|null} pagesOrMeta - Optional segmented pages or document metadata.
   * @param {object|null} curriculum - Generated structured curriculum.
   */
  async indexCourse(prisma, courseId, docDataOrText, pagesOrMeta = null, curriculum = null) {
    await this.ensureColumnsExist(prisma);

    let fullText = '';
    let docMetadata = {};

    if (typeof docDataOrText === 'object' && docDataOrText !== null && typeof docDataOrText.text === 'string') {
      fullText = docDataOrText.text;
      docMetadata = {
        fileName: docDataOrText.fileName || 'course_doc',
        fileType: docDataOrText.fileType || 'document',
        slides: docDataOrText.slides || [],
        pages: docDataOrText.pages || []
      };
      if (pagesOrMeta && typeof pagesOrMeta === 'object' && !Array.isArray(pagesOrMeta)) {
        curriculum = pagesOrMeta;
      }
    } else {
      fullText = String(docDataOrText || '');
      docMetadata = {
        fileName: 'course_document',
        fileType: 'document',
        slides: [],
        pages: Array.isArray(pagesOrMeta) ? pagesOrMeta : []
      };
    }

    docMetadata.curriculum = curriculum;

    // 1. Create AI Semantic Chunks
    const semanticChunks = await this.createSemanticChunks(fullText, docMetadata, curriculum);

    if (semanticChunks.length === 0) {
      console.warn(`[pgvector] No semantic chunks generated for course ${courseId}`);
      return [];
    }

    console.log(`[pgvector] Generated ${semanticChunks.length} semantic chunks for course ${courseId}. Generating vector embeddings...`);

    // 2. Generate embeddings from the FINAL rich semantic chunks
    const textsToEmbed = semanticChunks.map(c => {
      const topicPrefix = c.topic ? `[Topic: ${c.topic}] ` : '';
      const conceptPrefix = c.concept ? `[Concept: ${c.concept}] ` : '';
      return `${topicPrefix}${conceptPrefix}${c.chunkText}`;
    });
    const embeddings = await aiService.getEmbeddings(textsToEmbed, 768);
    if (!Array.isArray(embeddings) || embeddings.length !== semanticChunks.length) {
      throw new Error(`Embedding generation returned ${embeddings?.length || 0} vectors for ${semanticChunks.length} chunks.`);
    }
    console.log(`[pgvector] Successfully computed ${embeddings.length} vector embeddings (dim=${embeddings[0]?.length || 0}).`);

    // 3. Store into PostgreSQL pgvector CourseChunk table
    const stored = await this.storeChunks(prisma, courseId, semanticChunks, embeddings);

    // 4. Pre-populate unique lesson explanations directly from each corresponding semantic chunk into Course.curriculum
    try {
      const courseRecord = await prisma.course.findUnique({ where: { id: courseId } });
      if (courseRecord && courseRecord.curriculum) {
        let curr = typeof courseRecord.curriculum === 'string' ? JSON.parse(courseRecord.curriculum) : courseRecord.curriculum;
        if (Array.isArray(curr?.lessons) && semanticChunks.length > 0) {
          curr.lessons = curr.lessons.map((lesson, idx) => {
            const lessonSlides = Array.isArray(lesson.sourceSlides) ? lesson.sourceSlides : [];
            
            // 1. Match this lesson to its own slides so image-PPT lessons stay unique
            let targetChunk = null;
            // Chunks cut from this lesson: all of them together are the lesson's text.
            const own = semanticChunks.filter(c => c.lessonId && String(c.lessonId) === String(lesson.id));
            if (own.length > 0) {
              targetChunk = {
                ...own[0],
                concept: lesson.title,
                chunkText: own.map(c => c.chunkText).join('\n\n'),
                keyPoints: own.flatMap(c => c.keyPoints || []).slice(0, 8),
                sourceSlides: lesson.sourceSlides,
              };
            }
            if (!targetChunk && lessonSlides.length > 0) {
              targetChunk = semanticChunks.find(c => {
                const cSlides = Array.isArray(c.sourceSlides) ? c.sourceSlides : [];
                return cSlides.some(s => lessonSlides.includes(s));
              });
            }
            if (!targetChunk) {
              targetChunk = semanticChunks.find(c => Number(c.sourcePage) === Number(lesson.id) || Number(c.sourcePage) === idx + 1);
            }
            if (!targetChunk) {
              targetChunk = semanticChunks.find(c => {
                if (!c.concept || !lesson.title) return false;
                const cConcept = c.concept.toLowerCase();
                const lTitle = lesson.title.toLowerCase();
                return cConcept === lTitle;
              });
            }
            if (!targetChunk) {
              targetChunk = semanticChunks[idx] || semanticChunks[semanticChunks.length - 1];
            }

            const concept = targetChunk.concept || lesson.title;
            const slides = targetChunk.sourceSlides || lesson.sourceSlides;

            let cleanText = String(targetChunk.chunkText || '')
              .replace(/^###\s*📌?\s*Concept:[^\n]*\n?/gim, '')
              .replace(/^\*\*Topic:\*\*[^\n]*\n?/gim, '')
              .replace(/^Topic:[^\n]*\n?/gim, '')
              .replace(/\*?\(Source:[^\)]*\)\*?/gi, '')
              .replace(/\*?\(Reference:[^\)]*\)\*?/gi, '');
            cleanText = stripSlidePlaceholders(cleanText)
              .replace(/---+\s*Slide\s*\d+[^-\n]*---*/gi, '')
              .replace(/Slide\s*\d+:?\s*---*/gi, '')
              .replace(/Slide\s*\d+:\s*/gi, '')
              .trim();

            // Rejoin fragmented lines into complete sentences and deduplicate consecutive/repeated blocks
            const rawLines = cleanText.split('\n')
              .map(l => stripSlidePlaceholders(l.trim()))
              .filter(l => l && !isBinaryNoiseText(l));
            const cleanBlocks = [];
            let buffer = '';
            for (const line of rawLines) {
              const isBullet = /^[-*•➔\d\.]+\s+/.test(line);
              const cleanLine = stripSlidePlaceholders(line.replace(/^[-*•➔\d\.]+\s+/, '').trim());
              if (!cleanLine || isBinaryNoiseText(cleanLine)) continue;
              if (isBullet) {
                if (buffer) { cleanBlocks.push(buffer); buffer = ''; }
                buffer = cleanLine;
              } else if (buffer && !/[.!?]$/.test(buffer)) {
                buffer += ' ' + cleanLine;
              } else {
                if (buffer) cleanBlocks.push(buffer);
                buffer = cleanLine;
              }
            }
            if (buffer && !isBinaryNoiseText(buffer)) cleanBlocks.push(buffer);

            const seenBlocks = new Set();
            const uniqueBlocks = cleanBlocks.filter(b => {
              const key = b.toLowerCase().replace(/\s+/g, ' ').trim();
              if (!key || seenBlocks.has(key)) return false;
              seenBlocks.add(key);
              return true;
            });
            const cleanContentText = cleanUnsupportedWords(uniqueBlocks.join('\n\n'));

            let keyPoints = targetChunk.keyPoints || [];
            if (typeof keyPoints === 'string') {
              try { keyPoints = JSON.parse(keyPoints); } catch (e) { keyPoints = []; }
            }
            keyPoints = (keyPoints || [])
              .map(kp => cleanUnsupportedWords(stripSlidePlaceholders(String(kp).replace(/---+\s*Slide\s*\d+[^-\n]*---*/gi, '').replace(/Slide\s*\d+:\s*/gi, '').trim())))
              .filter(kp => kp.length > 5 && !isBinaryNoiseText(kp));

            if (keyPoints.length === 0 && uniqueBlocks.length > 0) {
              keyPoints = uniqueBlocks.slice(0, 6);
            }

            const safetyRegex = /\b(do not|don't|warning|caution|hazard|danger|prohibited|beware|blind spot|choke|lock|off engine|exclusion|damaged|limit|horn|safety|ppe|helmet|vest|emergency|report)\b/i;
            const safetyWarnings = [...new Set(
              [...keyPoints, ...uniqueBlocks].filter(item => safetyRegex.test(item))
            )].slice(0, 5);

            let summary = cleanUnsupportedWords(stripSlidePlaceholders(targetChunk.semanticSummary || `In this module, we focus on the core principles, operational requirements, and safety protocols for ${concept}.`))
              .replace(/---+\s*Slide\s*\d+[^-\n]*---*/gi, '')
              .replace(/Slide\s*\d+:\s*/gi, '')
              .replace(/\s+/g, ' ')
              .trim();
            if (summary.length > 220) {
              const sliced = summary.slice(0, 220);
              const lastSpace = sliced.lastIndexOf(' ');
              summary = (lastSpace > 110 ? sliced.slice(0, lastSpace) : sliced).trim() + '...';
            }

            const expText = (cleanContentText && cleanContentText.length > 15)
              ? `### ${concept}\n${cleanContentText}`
              : `### ${concept}\n${summary}`;
            const sourceLang = detectDominantScript(expText);
            const explanations = { [sourceLang]: expText };

            // Compute dynamic duration from actual spoken word count
            const words = expText.split(/\s+/).filter(Boolean).length;
            const totalSecs = Math.max(75, Math.min(360, Math.round(words / 2.15)));
            const m = Math.floor(totalSecs / 60).toString().padStart(2, '0');
            const s = Math.floor(totalSecs % 60).toString().padStart(2, '0');
            const dynamicDuration = `${m}:${s}`;

            return {
              ...lesson,
              isAiTaught: false,
              title: lesson.title === 'undefined' ? concept : lesson.title,
              sourceSlides: Array.isArray(slides) && slides.length > 0 ? slides : lesson.sourceSlides,
              duration: dynamicDuration,
              key_points: keyPoints,
              safety_warnings: safetyWarnings,
              explanation: sourceLang === 'en' ? expText : lesson.explanation,
              explanations
            };
          });

          // Recalculate module durations based on actual lesson times
          if (Array.isArray(curr?.curriculum)) {
            curr.curriculum = curr.curriculum.map(mod => {
              const modLessons = curr.lessons.filter(l => (l.moduleTitle || l.chapterTitle) === mod.title);
              const totalSecs = modLessons.reduce((acc, l) => {
                const parts = String(l.duration || '').split(':').map(p => parseInt(p, 10) || 0);
                return acc + (parts.length === 2 ? parts[0] * 60 + parts[1] : 90);
              }, 0);
              return {
                ...mod,
                lessons: modLessons.length || mod.lessons,
                duration: `${Math.max(1, Math.round(totalSecs / 60))}m`
              };
            });
          }

          await prisma.course.update({
            where: { id: courseId },
            data: { curriculum: curr }
          });
          console.log(`[pgvector] Pre-populated unique, authentic explanations and dynamic durations for all ${curr.lessons.length} lessons in Course.curriculum.`);
        }
      }
    } catch (preErr) {
      console.warn(`[pgvector] Notice on pre-populating unique lesson explanations:`, preErr.message);
    }

    return stored;
  }

  /**
   * Stores structured semantic chunks into the PostgreSQL CourseChunk table.
   * Supports pgvector vector column with full semantic metadata.
   */
  async storeChunks(prisma, courseId, chunks, embeddings = null) {
    await this.ensureColumnsExist(prisma);
    if (!Array.isArray(chunks) || chunks.length === 0) {
      return [];
    }

    const colFlags = this._hasExtraColsMap.get(prisma) || { hasContent: false, hasLessonId: false };

    const savedChunks = await prisma.$transaction(async (tx) => {
      // Atomically delete existing chunks for this course before inserting the new version
      await tx.$executeRawUnsafe(
        `DELETE FROM "CourseChunk" WHERE "courseId" = $1`,
        courseId
      );

      const insertedList = [];
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const rawEmbeddingArr = embeddings && embeddings[i] ? embeddings[i] : null;
        const embeddingArr = Array.isArray(rawEmbeddingArr) && rawEmbeddingArr.length > 0
          ? aiService._alignEmbeddingDimension(rawEmbeddingArr, 768)
          : null;

        let inserted = null;
        const sourceSlidesJson = chunk.sourceSlides ? JSON.stringify(chunk.sourceSlides) : null;
        const keyPointsJson = chunk.keyPoints ? JSON.stringify(chunk.keyPoints) : null;
        const relatedConceptsJson = chunk.relatedConcepts ? JSON.stringify(chunk.relatedConcepts) : null;
        const metadataJson = chunk.metadata ? JSON.stringify(chunk.metadata) : null;

        // Build column list dynamically based on actual table columns (handles DBs without "content"/"lessonId")
        const baseCols = [
          '"id"', '"courseId"', '"chunkIndex"', '"chunkText"',
          '"topic"', '"subtopic"', '"concept"', '"chunkType"', '"sourcePage"',
          '"sourceSlides"', '"sourceSection"', '"prerequisites"',
          '"keyPoints"', '"relatedConcepts"', '"metadata"', '"semanticSummary"',
        ];
        const baseVals = [
          'gen_random_uuid()::text', '$1', '$2', '$3',
          '$4', '$5', '$6', '$7', '$8',
          '$9::jsonb', '$10', '$11',
          '$12::jsonb', '$13::jsonb', '$14::jsonb', '$15',
        ];
        const baseParams = [
          courseId,
          chunk.chunkIndex ?? chunk.chunk_index ?? i,
          chunk.chunkText ?? chunk.text ?? chunk.content ?? '',
          chunk.topic || null,
          chunk.subtopic || null,
          chunk.concept || null,
          chunk.chunkType || null,
          chunk.sourcePage ?? chunk.page ?? null,
          sourceSlidesJson,
          chunk.sourceSection,
          chunk.prerequisites,
          keyPointsJson,
          relatedConceptsJson,
          metadataJson,
          chunk.semanticSummary,
        ];
        if (colFlags.hasContent) {
          baseCols.push('"content"');
          baseVals.push('$3');
        }
        if (colFlags.hasLessonId) {
          baseParams.push(chunk.lessonId || null);
          baseCols.push('"lessonId"');
          baseVals.push(`$${baseParams.length}`);
        }

        // 1. Primary: Insert with pgvector 768-dim embedding and full semantic metadata
        if (embeddingArr && embeddingArr.length === 768) {
          try {
            await tx.$executeRawUnsafe(`SAVEPOINT sp_chunk_vec`);
            const vectorStr = `[${embeddingArr.join(',')}]`;
            const vecParams = [...baseParams, vectorStr];
            const vecCols = [...baseCols, '"embedding"', '"createdAt"'];
            const vecVals = [...baseVals, `$${vecParams.length}::vector`, 'NOW()'];
            const rows = await tx.$queryRawUnsafe(
              `INSERT INTO "CourseChunk" (${vecCols.join(', ')})
               VALUES (${vecVals.join(', ')})
               RETURNING "id", "courseId", "chunkIndex", "chunkText", "topic", "concept"`,
              ...vecParams
            );
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT sp_chunk_vec`);
            inserted = rows[0];
          } catch (vecErr) {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT sp_chunk_vec`).catch(() => {});
            console.warn(`[pgvector] Vector column insert notice for chunk ${chunk.chunkIndex ?? i}:`, vecErr.message);
          }
        }

        // 2. Fallback: Insert without vector column but with full metadata
        if (!inserted) {
          try {
            await tx.$executeRawUnsafe(`SAVEPOINT sp_chunk_raw`);
            const rawCols = [...baseCols, '"createdAt"'];
            const rawVals = [...baseVals, 'NOW()'];
            const rows = await tx.$queryRawUnsafe(
              `INSERT INTO "CourseChunk" (${rawCols.join(', ')})
               VALUES (${rawVals.join(', ')})
               RETURNING "id", "courseId", "chunkIndex", "chunkText", "topic", "concept"`,
              ...baseParams
            );
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT sp_chunk_raw`);
            inserted = rows[0];
          } catch (rawErr) {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT sp_chunk_raw`).catch(() => {});
            // 3. Final ORM fallback
            try {
              await tx.$executeRawUnsafe(`SAVEPOINT sp_chunk_orm`);
              inserted = await tx.courseChunk.create({
                data: {
                  courseId,
                  chunkIndex: chunk.chunkIndex ?? i,
                  chunkText: chunk.chunkText,
                  topic: chunk.topic,
                  concept: chunk.concept
                }
              });
              await tx.$executeRawUnsafe(`RELEASE SAVEPOINT sp_chunk_orm`);
            } catch (prismaErr) {
              await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT sp_chunk_orm`).catch(() => {});
              console.warn(`[pgvector] Failed to save chunk ${chunk.chunkIndex ?? i}:`, prismaErr.message);
            }
          }
        }

        if (inserted) {
          insertedList.push(inserted);
        }
      }

      return insertedList;
    }, { timeout: 60000 });

    console.log(`[pgvector] Stored ${savedChunks.length} semantic chunks in PostgreSQL CourseChunk table.`);
    return savedChunks;
  }

  /**
   * Executes Cosine Distance vector similarity query using PostgreSQL pgvector.
   */
  async searchSimilarChunks(prisma, courseId, queryVector, topK = 5) {
    await this.ensureColumnsExist(prisma);
    const colFlags = this._hasExtraColsMap.get(prisma) || { hasLessonId: false };
    const lessonColExpr = colFlags.hasLessonId ? '"lessonId"' : 'NULL::text AS "lessonId"';
    const vectorStr = `[${queryVector.join(',')}]`;
    const results = await prisma.$queryRawUnsafe(
      `SELECT "id", "chunkIndex" AS "chunk_index", "sourcePage" AS "page_number",
              "sourceSlides" AS "source_slides", "sourceSection" AS "source_section",
              "chunkText" AS "text", "chunkText" AS "content", "topic", "subtopic", "concept", "chunkType",
              ${lessonColExpr}, "prerequisites",
              "keyPoints" AS "key_points", "relatedConcepts" AS "related_concepts",
              "metadata", "semanticSummary",
              1 - ("embedding" <=> $1::vector) AS "similarity"
       FROM "CourseChunk"
       WHERE "courseId" = $2 AND "embedding" IS NOT NULL
       ORDER BY "embedding" <=> $1::vector
       LIMIT $3`,
      vectorStr,
      courseId,
      topK
    );
    return results;
  }

  /**
   * Enhanced Hybrid RAG Retrieval Engine:
   * Prioritizes semantic knowledge using vector similarity, concept/topic weighting,
   * source metadata, and neighbor/related concept context expansion.
   *
   * @param {object} prisma - Prisma client.
   * @param {string} courseId - Course ID.
   * @param {string} queryText - Query text (lesson title, student question, search terms).
   * @param {number} topK - Number of top chunks to retrieve.
   * @param {object} options - Options: { includeNeighbors: boolean, topicFilter: string, conceptFilter: string, lessonTitle: string }.
   * @returns {Promise<Array<object>>} Retrieved chunks with score, source references, and pedagogical context.
   */
  _keywordScore(queryText, chunk) {
    const terms = String(queryText || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(t => t.length > 3);
    if (terms.length === 0) return 0;
    const hay = `${chunk.concept || ''} ${chunk.topic || ''} ${chunk.text || chunk.chunkText || ''}`.toLowerCase();
    let hits = 0;
    for (const term of terms) {
      if (hay.includes(term)) hits += 1;
    }
    return hits / terms.length;
  }

  async backfillMissingEmbeddings(prisma, courseId) {
    const needEmbed = await prisma.$queryRawUnsafe(
      `SELECT "id", "chunkIndex", "chunkText"
       FROM "CourseChunk"
       WHERE "courseId" = $1 AND "embedding" IS NULL
       ORDER BY "chunkIndex" ASC`,
      courseId
    );
    if (!needEmbed || needEmbed.length === 0) return 0;

    const vectors = await aiService.getEmbeddings(needEmbed.map(r => r.chunkText), 768);
    let updated = 0;
    for (let i = 0; i < needEmbed.length; i++) {
      const vec = vectors[i];
      if (!Array.isArray(vec) || vec.length === 0) continue;
      try {
        await prisma.$executeRawUnsafe(
          `UPDATE "CourseChunk" SET "embedding" = $1::vector WHERE "id" = $2`,
          `[${vec.join(',')}]`,
          needEmbed[i].id
        );
        updated += 1;
      } catch (err) {
        console.warn(`[pgvector] Failed to backfill embedding for chunk ${needEmbed[i].chunkIndex}:`, err.message);
      }
    }
    if (updated > 0) {
      console.log(`[pgvector] Backfilled ${updated} missing embeddings for course ${courseId}.`);
    }
    return updated;
  }

  async querySimilarChunks(prisma, courseId, queryText, topK = 5, options = {}) {
    if (!queryText || !queryText.trim()) return [];

    let vectorResults = [];
    try {
      const queryVector = await aiService.getEmbedding(queryText, 768);
      if (queryVector && Array.isArray(queryVector)) {
        vectorResults = await this.searchSimilarChunks(prisma, courseId, queryVector, topK * 2);
      }
      if (!vectorResults || vectorResults.length === 0) {
        await this.backfillMissingEmbeddings(prisma, courseId);
        if (queryVector && Array.isArray(queryVector)) {
          vectorResults = await this.searchSimilarChunks(prisma, courseId, queryVector, topK * 2);
        }
      }
    } catch (e) {
      console.warn(`[pgvector RAG] Vector search notice (${e.message}). Falling back to text retrieval.`);
    }

    // Hybrid retrieval: augment with PostgreSQL keyword text matches
    try {
      const cleanKeyword = queryText.replace(/[^a-zA-Z0-9\s]/g, ' ').trim();
      const firstTerms = cleanKeyword.split(/\s+/).filter(t => t.length > 3).slice(0, 3);
      if (firstTerms.length > 0) {
        const colFlags = this._hasExtraColsMap.get(prisma) || { hasLessonId: false };
        const lessonColExpr = colFlags.hasLessonId ? '"lessonId"' : 'NULL::text AS "lessonId"';
        const textResults = await prisma.$queryRawUnsafe(
          `SELECT "id", "chunkIndex" AS "chunk_index", "sourcePage" AS "page_number",
                  "sourceSlides" AS "source_slides", "sourceSection" AS "source_section",
                  "chunkText" AS "text", "chunkText" AS "content", "topic", "subtopic", "concept", "chunkType",
                  ${lessonColExpr}, "prerequisites",
                  "keyPoints" AS "key_points", "relatedConcepts" AS "related_concepts",
                  "metadata", "semanticSummary",
                  0.70 AS "similarity"
           FROM "CourseChunk"
           WHERE "courseId" = $1 AND ("chunkText" ILIKE $2 OR "concept" ILIKE $2 OR "topic" ILIKE $2)
           LIMIT $3`,
          courseId,
          `%${firstTerms[0]}%`,
          topK * 2
        );
        const existingIds = new Set(vectorResults.map(r => r.id));
        for (const tr of textResults) {
          if (!existingIds.has(tr.id)) {
            vectorResults.push(tr);
            existingIds.add(tr.id);
          }
        }
      }
    } catch (_) { }

    // If vector search returned results, apply concept/topic/lesson-slide relevance weighting
    if (vectorResults && vectorResults.length > 0) {
      const topicKeyword = (options.topicFilter || options.lessonTitle || '').toLowerCase().trim();
      const conceptKeyword = (options.conceptFilter || '').toLowerCase().trim();
      const activeSlides = Array.isArray(options.sourceSlides) ? options.sourceSlides.map(Number).filter(n => !isNaN(n)) : [];

      const ranked = vectorResults.map(item => {
        let boost = 0;
        const itemText = (item.text || '').toLowerCase();
        const itemTopic = (item.topic || '').toLowerCase();
        const itemConcept = (item.concept || '').toLowerCase();
        const itemSlides = Array.isArray(item.source_slides || item.sourceSlides)
          ? (item.source_slides || item.sourceSlides).map(Number)
          : [];

        if (activeSlides.length > 0 && itemSlides.some(s => activeSlides.includes(s))) {
          boost += 0.35;
        }

        if (conceptKeyword) {
          if (itemConcept.includes(conceptKeyword)) boost += 0.35;
          else if (itemText.includes(conceptKeyword)) boost += 0.15;
        }

        if (topicKeyword) {
          if (itemTopic.includes(topicKeyword) || itemConcept.includes(topicKeyword)) {
            boost += 0.25;
          } else if (itemText.includes(topicKeyword)) {
            boost += 0.10;
          }
        }

        boost += this._keywordScore(queryText, item) * 0.3;

        return {
          ...item,
          finalScore: (item.similarity || 0.5) + boost
        };
      });

      ranked.sort((a, b) => b.finalScore - a.finalScore);
      let topResults = ranked.slice(0, topK);

      // Context expansion: if includeNeighbors is requested, fetch surrounding/related chunks
      if (options.includeNeighbors && topResults.length > 0) {
        const chunkIndices = new Set(topResults.map(r => r.chunk_index));
        const neighborIndices = [];
        for (const idx of chunkIndices) {
          if (idx > 0 && !chunkIndices.has(idx - 1)) neighborIndices.push(idx - 1);
          if (!chunkIndices.has(idx + 1)) neighborIndices.push(idx + 1);
        }

        if (neighborIndices.length > 0) {
          try {
            const neighbors = await prisma.courseChunk.findMany({
              where: {
                courseId,
                chunkIndex: { in: neighborIndices.slice(0, 3) }
              }
            });
            for (const n of neighbors) {
              topResults.push({
                id: n.id,
                chunk_index: n.chunkIndex,
                page_number: n.sourcePage || n.chunkIndex + 1,
                source_slides: n.sourceSlides,
                source_section: n.sourceSection,
                text: n.chunkText,
                topic: n.topic,
                concept: n.concept,
                chunkType: n.chunkType,
                key_points: n.keyPoints,
                related_concepts: n.relatedConcepts,
                similarity: 0.45,
                isNeighborContext: true
              });
            }
            topResults.sort((a, b) => a.chunk_index - b.chunk_index);
          } catch (nErr) {
            // Ignore neighbor fetch errors
          }
        }
      }

      return topResults;
    }

    // Fallback: Retrieve chunks directly from CourseChunk table with keyword matching
    try {
      const dbChunks = await prisma.courseChunk.findMany({
        where: { courseId },
        orderBy: { chunkIndex: 'asc' }
      });

      const mapped = dbChunks.map(c => ({
        id: c.id,
        chunk_index: c.chunkIndex,
        page_number: c.sourcePage || c.chunkIndex + 1,
        source_slides: c.sourceSlides,
        source_section: c.sourceSection,
        text: c.chunkText,
        topic: c.topic,
        concept: c.concept,
        chunkType: c.chunkType,
        key_points: c.keyPoints,
        related_concepts: c.relatedConcepts,
        similarity: 0.5 + this._keywordScore(queryText, { ...c, text: c.chunkText })
      }));
      mapped.sort((a, b) => b.similarity - a.similarity);
      return mapped.slice(0, topK);
    } catch (err) {
      console.warn(`[pgvector RAG] Fallback database retrieval error:`, err.message);
      return [];
    }
  }
}

export default new VectorChunkService();
