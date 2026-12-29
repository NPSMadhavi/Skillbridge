import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import AdmZip from 'adm-zip';
import aiConfig from '../config/aiConfig.js';
import { readPpt } from './pptReader.js';
import { analyzeImageWithVision, extractEmbeddedRasterImages } from './visualTextService.js';

/**
 * Pictures of the uploaded course file, for its lesson videos. They are read from the stored
 * original, so courses uploaded before this existed get them too.
 */

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };
const QUESTION = [
  'Say in one sentence of at most 30 words what this picture shows: the objects, people and actions, or the subject of the diagram.',
  'Describe only what is visible. No introduction and no list.',
  'If it is purely decorative (logo, background, border, icon) reply with exactly: DECORATIVE',
].join('\n');
const NOTES_FILE = 'image-notes.json';
// The same picture on this many slides is a logo or a background.
const REPEATED_ON_SLIDES = 3;

const words = (text) => new Set((String(text || '').toLowerCase().match(/[\p{L}\p{M}\p{N}]{4,}/gu) || []).map((w) => w.slice(0, 6)));

function courseDir(courseId) {
  return path.join(process.cwd(), 'uploads', 'courses', path.basename(String(courseId)));
}

function toImage(buffer, ext, slide = null) {
  const id = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 12);
  return { id, buffer, mimetype: MIME[ext], fileName: `${id}.${ext}`, slide };
}

const usable = (buffer) => buffer.length >= aiConfig.vision.minImageBytes && buffer.length <= aiConfig.video.imageMaxBytes;

/** Pictures of a .pptx with the slide they are on. */
export function pptxImages(buffer) {
  const zip = new AdmZip(buffer);
  const slidesOf = new Map();
  for (const entry of zip.getEntries()) {
    const rels = /^ppt\/slides\/_rels\/slide(\d+)\.xml\.rels$/.exec(entry.entryName);
    if (rels) {
      for (const [, media] of entry.getData().toString('utf-8').matchAll(/Target="\.\.\/media\/([^"]+)"/g)) {
        slidesOf.set(media, [...new Set([...(slidesOf.get(media) || []), Number(rels[1])])]);
      }
    }
  }
  const images = [];
  for (const [media, slides] of slidesOf) {
    const ext = media.split('.').pop().toLowerCase();
    const entry = zip.getEntry(`ppt/media/${media}`);
    if (!MIME[ext] || !entry || slides.length >= REPEATED_ON_SLIDES) continue;
    const data = entry.getData();
    if (!usable(data)) continue;
    for (const slide of slides) images.push(toImage(data, ext, slide));
  }
  return images.sort((a, b) => a.slide - b.slide);
}

/** Pictures of an old .ppt with the slide they are on. */
function pptImages(buffer) {
  const placed = readPpt(buffer).flatMap((slide) => slide.pictures.map((picture) => ({ ...picture, slide: slide.number })));
  return placed
    .filter((p) => usable(p.buffer) && placed.filter((q) => q.number === p.number).length < REPEATED_ON_SLIDES)
    .map((p) => toImage(p.buffer, p.ext, p.slide));
}

function readCourseImages(dir) {
  const file = fs.readdirSync(dir).find((f) => /\.(pptx?|docx|pdf|png|jpe?g|webp)$/i.test(f));
  if (!file) return [];
  const ext = file.split('.').pop().toLowerCase();
  const buffer = fs.readFileSync(path.join(dir, file));
  if (ext === 'pptx') return pptxImages(buffer);
  if (ext === 'ppt') return pptImages(buffer);
  if (ext === 'docx') {
    return new AdmZip(buffer).getEntries()
      .map((e) => ({ e, type: e.entryName.split('.').pop().toLowerCase() }))
      .filter(({ e, type }) => /^word\/media\//i.test(e.entryName) && MIME[type])
      .map(({ e, type }) => toImage(e.getData(), type))
      .filter((img) => usable(img.buffer));
  }
  if (ext === 'pdf') {
    return extractEmbeddedRasterImages(buffer)
      .filter((img) => usable(img.buffer))
      .map((img) => toImage(img.buffer, img.mimetype === 'image/png' ? 'png' : 'jpg'));
  }
  return usable(buffer) ? [toImage(buffer, ext)] : [];
}

function readNotes(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, NOTES_FILE), 'utf-8'));
  } catch {
    return {}; // none yet, or unreadable: the pictures are described again
  }
}

/** What each picture shows, from the vision model. Kept next to the course file. */
async function describe(images, dir) {
  const notes = readNotes(dir);
  const queue = images.filter((img) => !notes[img.id]);
  const worker = async () => {
    for (let img = queue.shift(); img; img = queue.shift()) {
      const text = await analyzeImageWithVision(img, { label: img.slide ? `slide ${img.slide}` : 'a course document', question: QUESTION });
      // No answer (service busy or off) is not remembered: the next video asks again.
      if (text) notes[img.id] = { shows: text.replace(/\s+/g, ' ').slice(0, 400) };
      else if (img.decorative) notes[img.id] = { decorative: true };
    }
  };
  if (queue.length) {
    await Promise.all(Array.from({ length: aiConfig.vision.concurrency }, worker));
    fs.writeFileSync(path.join(dir, NOTES_FILE), JSON.stringify(notes, null, 1), 'utf-8');
  }
  return notes;
}

/**
 * Pictures a lesson's video may use: [{ id, fileName, buffer, shows }]. PowerPoint pictures come
 * from the lesson's own slides. Other files do not say which page a picture belongs to, so those
 * must share words with the lesson.
 */
export async function getLessonImages({ courseId, lesson, beats = [] }) {
  const dir = courseDir(courseId);
  if (!fs.existsSync(dir)) return [];
  const lessonSlides = new Set((lesson?.sourceSlides || []).map(Number));
  const seen = new Set();
  let images = readCourseImages(dir)
    .filter((img) => img.slide == null || lessonSlides.has(img.slide))
    .filter((img) => !seen.has(img.id) && seen.add(img.id));
  const bySlide = images.some((img) => img.slide != null);
  images = images.slice(0, bySlide ? aiConfig.video.imagesPerLesson : aiConfig.vision.maxImagesPerDocument);
  if (!images.length) return [];

  const notes = await describe(images, dir);
  const lessonWords = words([lesson?.title, ...beats.flatMap((b) => [b?.topic_heading, b?.spoken_narration])].join(' '));
  return images
    .filter((img) => !notes[img.id]?.decorative)
    .map((img) => ({
      id: img.id,
      fileName: img.fileName,
      buffer: img.buffer,
      shows: notes[img.id]?.shows,
    }))
    .filter((img) => img.shows) // not described yet: nobody knows which idea it fits
    .map((img) => ({ img, shared: [...words(img.shows)].filter((w) => lessonWords.has(w)).length }))
    .filter(({ shared }) => bySlide || shared >= 2)
    .sort((a, b) => b.shared - a.shared)
    .slice(0, aiConfig.video.imagesPerLesson)
    .map(({ img }) => img);
}

/** The pictures as one zip, sent to the video engine next to the lesson's scenes. */
export function zipImages(images) {
  const zip = new AdmZip();
  for (const img of images) zip.addFile(img.fileName, img.buffer);
  return zip.toBuffer();
}
