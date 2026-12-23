/**
 * Turns an extracted document into lessons and chunks that follow its topics.
 *
 *   unit    one slide, or one section of a page document: { number, title, text, kind, teaches }
 *   lesson  consecutive units about one topic, in document order; every unit is in one lesson
 *   chunk   part of one lesson, cut only between units (or between sentences of a very long one)
 *
 * The language model only chooses where each lesson starts and what it is called, so it can
 * never drop, repeat or reorder content.
 */
import aiConfig from '../config/aiConfig.js';
import { isGarbageTitle, isPlaceholderTitle, stripSlidePlaceholders } from '../utils/contentQuality.js';

const IMAGE_MARKER = /^\s*\[(?:Content of the image|Image)\b[^\]\n]*\]:?\s*$/i;

// Section labels the image reader writes around what it saw.
const READER_LABEL = new RegExp('^(?:#+\\s*)?(?:\\d+[.)]\\s*)?(?:'
  + '(?:text\\s+)?transcri(?:ption|be)\\b[^:]*'
  + '|description\\b[^:]*|describe every\\b[^:]*'
  + '|(?:in one or two sentences, say )?what a learner should understand\\b[^:]*'
  + '|understanding|slide content|title|text|table|visible text|the visible text is'
  + ')\\s*:\\s*', 'i');

// Sentences about how the picture looks or where it comes from: nothing a teacher would teach.
const PICTURE_TALK = new RegExp('\\b(?:background|gradient|logos?|fonts?|styli[sz]ed|branded|branding|watermark|'
  + 'cover slide|title slide|slide \\d+|blank space|decorative|pptx?)\\b'
  + '|\\bslide (?:is|has|from|titled|deck)\\b|\\b(?:is|shows|from) (?:a|the) (?:presentation )?slide\\b'
  + '|\\bpresentation (?:slide|titled)\\b|\\btext from a slide\\b|\\b(?:top|bottom)[ -](?:left|right) corner\\b'
  + '|\\b(?:image|slide|picture) is (?:part of|related to)\\b|\\b(?:the|this) slide (?:lists|outlines|shows|covers)\\b', 'i');

const LEARNER_PREFIX = /^(?:an?\s+|the\s+)?learners?\s+should\s+(?:understand|learn|know)\s+(?:that\s+)?/i;

const words = (t) => String(t || '').match(/[\p{L}\p{N}]+/gu) || [];
const lineKey = (t) => words(t).join(' ').toLowerCase();
const toLines = (t) => String(t || '').replace(/[\r\v\u2028]+/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);

/** What the image reader saw, without its labels and without talk about how the picture looks. */
export function cleanPictureText(text) {
  const out = [];
  for (const raw of toLines(text)) {
    let line = raw.replace(/\*\*/g, '').replace(/^#+\s*/, '').replace(/^[-*•]\s+/, '').trim();
    line = line.replace(READER_LABEL, '').replace(/^[-*•]\s+/, '').replace(/^\d+[.)]\s*(?=The (?:image|picture|photo)\b)/i, '').trim();
    if (!/\p{L}/u.test(line)) continue;
    const kept = line.split(/(?<=[.!?])\s+(?=[A-Z"'])/)
      .filter((s) => !PICTURE_TALK.test(s))
      .map((s) => s.replace(LEARNER_PREFIX, ''))
      .map((s) => (s ? s[0].toUpperCase() + s.slice(1) : s))
      .join(' ')
      .trim();
    if (/\p{L}/u.test(kept)) out.push(kept);
  }
  return out;
}

/** Lines of a slide or page: its own text first, then what its pictures say. */
function readableLines(raw) {
  const own = [];
  const picture = [];
  let inPicture = false;
  for (const line of String(raw || '').replace(/[\r\v\u2028]+/g, '\n').split('\n')) {
    if (IMAGE_MARKER.test(line)) { inPicture = true; continue; }
    (inPicture ? picture : own).push(line);
  }
  const clean = own.map((l) => stripSlidePlaceholders(l)).filter((l) => words(l).length && !BUTTON.test(l));
  return { own: clean, all: [...clean, ...cleanPictureText(picture.join('\n')).filter((l) => !BUTTON.test(l))] };
}

const BUTTON = /^click (?:me|here)[.!]*$/i;
const AGENDA = /^(?:agenda|contents?|table of contents|course contents?|outline|course outline|topics(?: covered)?)$/i;
const ENDING = /\b(?:thank\s*you|the end|any questions|questions\s*\?|q\s*&\s*a)\b/i;

/**
 * Slides as teaching units. Handles text typed into the title box, company banners repeated on
 * many slides, and slides with nothing to teach (cover, agenda, thank-you, empty).
 */
export function prepareSlides(slides = []) {
  const read = (slides || []).map((s, idx) => {
    const number = Number(s.slideNumber ?? s.sourceSlide ?? idx + 1);
    // The extractor's own divider can hold a title of several lines: up to its closing dashes.
    let body = String(s.fullText || '').replace(/^\s*-{2,}\s*Slide\s*\d+[\s\S]*?\s-{2,}\s*(?:[\r\n]|$)/i, '');
    if (!body.trim()) body = [...(s.headings || []), ...(s.paragraphs || []), ...(s.bulletPoints || [])].join('\n');
    const { own, all: lines } = readableLines(body);
    const seen = new Set(lines.map(lineKey));
    const add = (extra) => {
      for (const l of toLines(extra).map((x) => stripSlidePlaceholders(x))) {
        const k = lineKey(l);
        if (k && !seen.has(k)) { seen.add(k); lines.push(l); }
      }
    };
    const titleLines = toLines(s.title).map((l) => stripSlidePlaceholders(l)).filter((l) => words(l).length);
    const longTitle = titleLines.length > 1 || String(s.title || '').length > 90;
    if (longTitle) add(s.title); // the slide's text was typed into its title box
    (s.tables || []).forEach((t) => add(typeof t === 'string' ? t : ''));
    add(s.speakerNotes);
    const typed = longTitle ? Infinity : words([titleLines[0], ...own].join(' ')).length;
    return { number, title: longTitle ? '' : (titleLines[0] || ''), lines, typed };
  });

  // A line on many slides is a banner (company name, section header), not that slide's topic.
  const counts = new Map();
  for (const u of read) {
    for (const k of new Set([u.title, ...u.lines].map(lineKey).filter(Boolean))) counts.set(k, (counts.get(k) || 0) + 1);
  }
  const bannerAt = Math.max(4, Math.ceil(read.length * 0.25));
  const isBanner = (l) => (counts.get(lineKey(l)) || 0) >= bannerAt && words(l).length <= 8;
  const goodTitle = (t) => t && t.length <= 90 && /\p{L}/u.test(t) && !isGarbageTitle(t) && !isPlaceholderTitle(t);

  return read.map((u, idx) => {
    const unique = [];
    const seen = new Set();
    for (const l of u.lines) {
      const k = lineKey(l);
      if (seen.has(k) || isBanner(l)) continue;
      seen.add(k);
      unique.push(l);
    }
    const title = (goodTitle(u.title) && !isBanner(u.title) ? u.title : '')
      || unique.find((l) => goodTitle(l) && words(l).length <= 12)
      || (goodTitle(u.title) ? u.title : '');
    const body = unique.filter((l) => lineKey(l) !== lineKey(title));
    const text = body.join('\n');
    const all = [title, ...body].join(' ');
    const size = words(all).length;
    let kind = 'content';
    if (AGENDA.test(title) || (unique[0] && AGENDA.test(unique[0]))) kind = 'agenda';
    else if (ENDING.test(all) && size <= 20) kind = 'ending';
    else if (idx === 0 && read.length > 2 && u.typed <= 12 && size <= 100) kind = 'cover';
    else if (!body.length && (words(title).length < 4 || (counts.get(lineKey(title)) || 0) > 1)) kind = 'empty';
    return { number: u.number, title, text, kind, teaches: kind === 'content' };
  });
}

/** Cut text into pieces of at most max characters, between lines, then sentences. */
export function splitText(text, max) {
  const pieces = [];
  let cur = '';
  const push = (part, glue) => {
    if (cur && cur.length + glue.length + part.length > max) { pieces.push(cur); cur = ''; }
    cur = cur ? `${cur}${glue}${part}` : part;
  };
  for (const line of toLines(text)) {
    if (line.length <= max) { push(line, '\n'); continue; }
    for (const sentence of line.split(/(?<=[.!?।॥。])\s*(?=\S)/u)) {
      if (sentence.length <= max) { push(sentence, ' '); continue; }
      for (const w of sentence.split(/\s+/)) push(w, ' ');
    }
  }
  if (cur) pieces.push(cur);
  return pieces;
}

/** Sections of a page document ({ title, text, pages }) as teaching units. */
export function prepareSections(sections = []) {
  const { unitChars } = aiConfig.lessons;
  const units = [];
  for (const sec of sections) {
    const text = readableLines(sec.text).all.filter((l) => lineKey(l) !== lineKey(sec.title)).join('\n');
    const parts = text ? splitText(text, unitChars) : [];
    parts.forEach((part) => {
      units.push({ number: units.length + 1, title: String(sec.title || '').trim(), text: part, pages: sec.pages || [], kind: 'content', teaches: true });
    });
  }
  return units;
}

const sizeOf = (units) => units.reduce((n, u) => n + u.title.length + u.text.length, 0);

/** Lesson starts without a language model: by size, never between units with the same title. */
function startsBySize(units) {
  const { maxUnits, targetChars } = aiConfig.lessons;
  const starts = [0];
  let from = 0;
  for (let i = 1; i < units.length; i += 1) {
    const group = units.slice(from, i);
    const sameTopic = lineKey(units[i].title) === lineKey(units[i - 1].title);
    const full = group.length >= Math.min(5, maxUnits) || sizeOf(group) >= targetChars;
    if ((full && !sameTopic) || group.length >= maxUnits) { starts.push(i); from = i; }
  }
  return starts.map((index) => ({ index, title: '', module: '' }));
}

/** The model's answer as sorted, valid lesson starts; null when it cannot be used. */
export function readLessonStarts(parsed, units) {
  const byNumber = new Map(units.map((u, i) => [u.number, i]));
  const starts = new Map();
  for (const l of Array.isArray(parsed?.lessons) ? parsed.lessons : []) {
    const index = byNumber.get(Number(l?.first));
    const title = stripSlidePlaceholders(String(l?.title || '')).replace(/[\u2010\u2011]/g, '-')
      .replace(/\s*[-–—:,(]\s*(?:photo|picture|part|slide|page|section)s?\s*\d+\)?\s*$/i, '').trim();
    // Slides with the same title are one topic: a lesson never starts between them.
    if (index > 0 && units[index].title && lineKey(units[index].title) === lineKey(units[index - 1].title)) continue;
    if (index === undefined || starts.has(index) || !title || isPlaceholderTitle(title)) continue;
    starts.set(index, { index, title, module: stripSlidePlaceholders(String(l?.module || '')).replace(/[\u2010\u2011]/g, '-').trim() });
  }
  if (!starts.size) return null;
  const sorted = [...starts.values()].sort((a, b) => a.index - b.index);
  sorted[0].index = 0; // nothing before the first lesson is lost
  return sorted;
}

/** Join lessons with too little to teach to a neighbour, the one in the same module first. */
function joinSmallLessons(groups, { maxUnits, minChars, targetChars }) {
  const small = (g) => sizeOf(g.units) < minChars;
  // A module of short lessons that fits in one class is one topic ("the five steps of 5S").
  const list = [];
  for (let i = 0; i < groups.length;) {
    let end = i + 1;
    while (end < groups.length && groups[i].module && groups[end].module === groups[i].module) end += 1;
    const run = groups.slice(i, end);
    const units = run.flatMap((g) => g.units);
    if (run.length > 2 && run.some(small) && units.length <= maxUnits && sizeOf(units) <= targetChars) {
      const range = `${run[0].title} to ${run[run.length - 1].title}`;
      const named = words(run[0].module).length > 1 || range.length > 70;
      list.push({ ...run[0], title: named ? run[0].module : range, units });
    } else list.push(...run.map((g) => ({ ...g })));
    i = end;
  }
  for (let i = 0; i < list.length;) {
    const g = list[i];
    const fits = (o) => o && o.units.length + g.units.length <= maxUnits;
    // The smaller neighbour first, so short lessons pair up instead of all piling onto one.
    const near = [list[i - 1], list[i + 1]].filter(fits).sort((x, y) => sizeOf(x.units) - sizeOf(y.units));
    const other = near.find((o) => g.module && o.module === g.module) || near[0];
    if (!small(g) || !other) { i += 1; continue; }
    const [first, second] = list.indexOf(other) < i ? [other, g] : [g, other];
    const both = `${first.title} and ${second.title}`;
    const main = sizeOf(first.units) >= sizeOf(second.units) ? first : second;
    const title = small(other) && first.title && second.title && both.length <= 70 ? both : main.title;
    const at = list.indexOf(first);
    list.splice(at, 2, { ...main, title, units: [...first.units, ...second.units] });
    i = at; // the joined lesson may still be small
  }
  return list;
}

/**
 * Group units into lessons. ask(system, user) returns the model's parsed JSON; without it, or
 * when its answer is unusable, lessons are cut by size.
 * Returns [{ title, moduleTitle, units, numbers }]; numbers include the non-teaching units
 * (cover, thank-you) so every slide belongs to a lesson.
 */
export async function planLessons({ units, courseTitle = '', unitName = 'slide', ask = null }) {
  const { maxUnits, minChars, targetChars, outlineChars } = aiConfig.lessons;
  const teaching = units.filter((u) => u.teaches);
  if (!teaching.length) return [];

  let starts = null;
  let spare = null;
  if (ask && teaching.length > 1) {
    const clip = Math.max(60, Math.min(400, Math.floor(outlineChars / teaching.length) - 40));
    const list = teaching
      .map((u) => `[${u.number}] (${u.title.length + u.text.length} characters) ${u.title || '(no title)'}: ${u.text.replace(/\s+/g, ' ').slice(0, clip)}`)
      .join('\n');
    const system = `You are an experienced trainer planning classes from a training document.
Split the numbered ${unitName}s into lessons. Each lesson teaches ONE topic in a class of a few minutes.
Rules:
- A lesson is a run of consecutive ${unitName}s. Start a new lesson only where the topic really changes.
- Keep things that belong together in one lesson: all steps of a procedure, all parts of a method, a rule and its examples.
- A lesson needs about ${minChars * 2} to ${targetChars} characters of material. Put short related ${unitName}s together (all the steps of one method are ONE lesson).
- Usually 2 to ${maxUnits} ${unitName}s per lesson. A single ${unitName} is a lesson only when it holds a full topic by itself.
- "title": 2 to 7 words naming what is taught. Specific and unique; never a banner repeated on many ${unitName}s, never "Introduction", "Part 2" or "${unitName} 5".
- "module": 2 to 5 words naming the group of related lessons, specific enough to stand alone (2 to 5 lessons per module).
- "first": the number of the ${unitName} where the lesson starts, copied from the list.
Return ONLY JSON: {"lessons":[{"title":"...","module":"...","first":1}]}`;
    const user = `Document: ${courseTitle}\n\n${unitName}s:\n${list}`;
    for (let attempt = 1; attempt <= 2 && !starts; attempt += 1) {
      try {
        const found = readLessonStarts(await ask(system, user), teaching);
        // One lesson for a long document means the model did not split it.
        if (!found || (found.length === 1 && teaching.length > maxUnits)) {
          console.warn(`[Lessons] Outline attempt ${attempt} was not usable.`);
          continue;
        }
        // A lesson that is too long would be cut by size: ask once more, but keep this answer.
        const tooLong = found.some((l, i) => (found[i + 1]?.index ?? teaching.length) - l.index > maxUnits);
        if (!tooLong || attempt === 2) starts = found;
        else spare = found;
      } catch (err) {
        console.warn(`[Lessons] Outline attempt ${attempt} failed:`, err.message);
      }
    }
  }
  if (!starts) starts = spare || startsBySize(teaching);

  let groups = starts.map((s, i) => ({ ...s, units: teaching.slice(s.index, starts[i + 1]?.index ?? teaching.length) }));
  // Too long for one class: cut into even parts, each named after its first unit.
  groups = groups.flatMap((g) => {
    if (g.units.length <= maxUnits) return [g];
    const parts = Math.ceil(g.units.length / maxUnits);
    const size = Math.ceil(g.units.length / parts);
    return Array.from({ length: parts }, (_, i) => ({ ...g, title: i ? '' : g.title, units: g.units.slice(i * size, (i + 1) * size) }))
      .filter((p) => p.units.length);
  });
  const joined = joinSmallLessons(groups, { maxUnits, minChars, targetChars });

  const used = new Set();
  return joined.map((g, i) => {
    const candidates = [g.title, ...g.units.map((u) => u.title)].filter(Boolean);
    const base = candidates.find((t) => !used.has(t.toLowerCase())) || `${candidates[0] || courseTitle || 'Lesson'} (${i + 1})`;
    used.add(base.toLowerCase());
    // From this lesson's first unit up to the next lesson's, including units with nothing to teach.
    const from = i === 0 ? -Infinity : g.units[0].number;
    const to = joined[i + 1] ? joined[i + 1].units[0].number : Infinity;
    return {
      title: base,
      moduleTitle: g.module || '',
      units: g.units,
      numbers: units.filter((u) => u.number >= from && u.number < to).map((u) => u.number),
    };
  });
}

/**
 * Search chunks of one lesson's units: each at most chunkChars, cut between units; only a unit
 * longer than that is cut between its lines or sentences. All text is kept.
 */
export function chunkUnits(units) {
  const max = aiConfig.lessons.chunkChars;
  const chunks = [];
  let cur = null;
  for (const u of units) {
    const pieces = splitText([u.title, u.text].filter(Boolean).join('\n'), max);
    for (const piece of pieces) {
      if (cur && cur.text.length + piece.length + 2 <= max) {
        cur.text += `\n\n${piece}`;
        if (!cur.numbers.includes(u.number)) cur.numbers.push(u.number);
        cur.pages.push(...(u.pages || []));
      } else {
        cur = { title: u.title, text: piece, numbers: [u.number], pages: [...(u.pages || [])] };
        chunks.push(cur);
      }
    }
  }
  return chunks.map((c) => ({ ...c, pages: [...new Set(c.pages)] }));
}

/** One "Slide N: title" block per unit: the lecture source. */
export function unitBlocks(units, label = 'Slide') {
  return units.map((u) => `${label} ${u.number}${u.title ? `: ${u.title}` : ''}\n${u.text}`.trim());
}

export default { prepareSlides, prepareSections, planLessons, chunkUnits, unitBlocks, cleanPictureText, splitText, readLessonStarts };
