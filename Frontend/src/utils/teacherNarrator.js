/**
 * Teacher Narrator Utility
 * Converts raw slide bullets, fragmented headings, and dense document notes
 * into warm, fluent, relevant instructional lectures spoken like a real teacher
 * instead of an AI reading a book fast.
 */

import { stripSlidePlaceholders, cleanUnsupportedWords } from './textCleaner.js';

/**
 * Clean a single line of raw slide text into conversational spoken text
 */
function cleanPhraseForSpeech(phrase) {
  if (!phrase || typeof phrase !== 'string') return '';
  return phrase
    .replace(/\[Visual Content on [^\]]+\]:\s*Full slide presentation[^\n]*/gi, '')
    .replace(/\[Visual Content on [^\]]+\]:?[^\n]*/gi, '')
    .replace(/Visual Content on:?[^\n]*/gi, '')
    .replace(/Full slide presentation[^\n]*/gi, '')
    .replace(/\[Speaker Notes for [^\]]+\]:?[^\n]*/gi, '')
    .replace(/^(?:[*•➔\s]|-(?!\d)|\d+[.)]\s)+/, '') // Remove bullets and "1. ", keep "30 minutes" and "-5"
    .replace(/[#*_~`^|<>]/g, '')     // Remove markdown syntax
    .replace(/\s*=\s*/g, ' means ')  // Convert = to "means"
    .replace(/\s*&\s*/g, ' and ')    // Convert & to "and"
    .replace(/\s*\/\s*/g, ' or ')    // Convert / to "or"
    .replace(/\s*->\s*/g, ', which leads to ')
    .replace(/\b([A-Za-z0-9_]{3,})\s+\1\b/gi, '$1') // Deduplicate immediate repeated words
    .replace(/\s*-\s*-\s*-\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The sentences ARIA speaks for a lesson text: exactly what the text says, cut into sentences.
 * Nothing is added. Introductions, links and warnings are the AI teacher's to write.
 * @param {string} rawContent - The lesson's explanation
 * @param {string} lessonTitle - Lines that only repeat it are skipped
 * @param {string} courseTitle - Lines that only repeat it are skipped
 * @returns {string[]}
 */
export function buildTeacherLectureSentences(rawContent, lessonTitle = '', courseTitle = '') {
  if (!rawContent || typeof rawContent !== 'string') return [];
  const titles = [cleanPhraseForSpeech(lessonTitle), courseTitle].filter(Boolean).map((x) => x.toLowerCase());

  const sentences = [];
  // Line by line: the cleaners join everything they are given into one line.
  for (const raw of rawContent.split('\n')) {
    const line = cleanPhraseForSpeech(stripSlidePlaceholders(cleanUnsupportedWords(raw)));
    if (!line || titles.includes(line.toLowerCase())) continue;
    for (const part of line.split(/(?<=[.!?।])\s+|(?<=[。！？])\s*/)) {
      const sentence = String(part || '').replace(/[-–—\s]+$/, '').trim();
      if (sentence.length < 3) continue;
      sentences.push(/[.!?।。！？]$/.test(sentence) ? sentence : `${sentence}.`);
    }
  }
  return sentences;
}
