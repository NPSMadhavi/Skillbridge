// Lessons and chunks follow the document's topics and lose nothing. No database or AI service.
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import aiConfig from '../config/aiConfig.js';
import { prepareSlides, prepareSections, planLessons, chunkUnits, splitText, cleanPictureText } from '../services/lessonPlanner.js';
import { missingLessonVideos } from '../routes/courses.js';

const body = (topic) => `${topic} rule one must be followed by everyone on site. `.repeat(6);
const deck = [
  { slideNumber: 1, title: 'Site Training', fullText: '--- Slide 1: Site Training ---' },
  { slideNumber: 2, title: 'Agenda', fullText: '--- Slide 2: Agenda ---\nHelmets\nLadders' },
  { slideNumber: 3, title: 'Helmets', fullText: `--- Slide 3: Helmets ---\n${body('Helmet')}` },
  { slideNumber: 4, title: 'Helmet checks', fullText: `--- Slide 4: Helmet checks ---\n${body('Shell')}` },
  { slideNumber: 5, title: 'Put the ladder on firm ground\r- never on boxes\r- tie it at the top', fullText: '--- Slide 5: Put the ladder on firm ground\r- never on boxes\r- tie it at the top ---\nLadders' },
  { slideNumber: 6, title: 'Climbing', fullText: `--- Slide 6: Climbing ---\n${body('Ladder')}` },
  { slideNumber: 7, title: 'THANK YOU', fullText: '--- Slide 7: THANK YOU ---\nTHE END' },
];

test('slides: text typed into the title box is kept, cover, agenda and ending are not taught', () => {
  const units = prepareSlides(deck);
  assert.deepEqual(units.map((u) => u.kind), ['cover', 'agenda', 'content', 'content', 'content', 'content', 'ending']);
  const ladder = units[4];
  assert.equal(ladder.title, 'Ladders');
  assert.match(ladder.text, /firm ground/);
  assert.match(ladder.text, /tie it at the top/);
});

test('picture text keeps what it teaches and drops how it looks', () => {
  const lines = cleanPictureText('1. Transcription:\n- Wear gloves\n2. Description:\n- The slide has a blue background with a logo.\n- The left photo shows a cut hand.\nDECORATIVE');
  assert.deepEqual(lines, ['Wear gloves', 'The left photo shows a cut hand.']);
});

test('lessons start where the topic changes and hold every slide in order', async () => {
  const ask = async () => ({ lessons: [
    { title: 'Ladder safety', module: 'Height', first: 5 },
    { title: 'Helmet rules', module: 'Protection', first: 3 },
    { title: 'Nonsense', module: 'x', first: 99 },
  ] });
  const lessons = await planLessons({ units: prepareSlides(deck), ask });
  assert.deepEqual(lessons.map((l) => l.title), ['Helmet rules', 'Ladder safety']);
  assert.deepEqual(lessons.map((l) => l.numbers), [[1, 2, 3, 4], [5, 6, 7]]);
  assert.deepEqual(lessons[1].units.map((u) => u.number), [5, 6]);
});

test('short lessons pair up instead of piling onto one', async () => {
  const names = ['Inspection', 'Seat belts', 'Loads', 'Speed', 'Charging'];
  const units = prepareSections(names.map((title, i) => ({ title, pages: [i + 1], text: `${title} matters. `.repeat(10) })));
  const ask = async () => ({ lessons: names.map((title, i) => ({ title, module: `Module ${title}`, first: i + 1 })) });
  const lessons = await planLessons({ units, ask });
  assert.deepEqual(lessons.map((l) => l.units.length), [2, 3]);
  assert.equal(lessons[0].title, 'Inspection and Seat belts');
});

test('without a usable model answer lessons are still complete and in order', async () => {
  for (const ask of [null, async () => { throw new Error('down'); }, async () => ({ lessons: [] })]) {
    const lessons = await planLessons({ units: prepareSlides(deck), ask });
    assert.deepEqual(lessons.flatMap((l) => l.numbers), [1, 2, 3, 4, 5, 6, 7]);
  }
});

test('chunks stay within the limit and keep all the text', () => {
  const max = aiConfig.lessons.chunkChars;
  const units = prepareSections([
    { title: 'Long section', pages: [1, 2], text: 'Check every sling before you lift the load. '.repeat(120) },
    { title: 'Short', pages: [2], text: 'Keep clear of the hook.' },
  ]);
  const chunks = chunkUnits(units);
  assert.ok(chunks.every((c) => c.text.length <= max));
  const count = (t) => (t.match(/Check every sling/g) || []).length;
  assert.equal(count(chunks.map((c) => c.text).join('\n')), 120);
  assert.match(chunks.at(-1).text, /Keep clear of the hook/);
  assert.ok(splitText('x'.repeat(50), 20).join('') === 'x'.repeat(50));
});

test('missingLessonVideos lists lessons without a video in every language', () => {
  const curr = {
    lessons: [{ id: 1 }, { id: 2 }, { id: 3 }],
    videoGeneration: { status: 'COMPLETED', outputs: [
      { lessonId: 1, languageCode: 'en' }, { lessonId: 1, languageCode: 'hi' }, { lessonId: 2, languageCode: 'en' }] },
  };
  assert.deepEqual(missingLessonVideos(curr, ['en', 'hi']), ['2', '3']);
  assert.deepEqual(missingLessonVideos(curr, ['en']), ['3']);
  assert.deepEqual(missingLessonVideos(curr, ['en', 'hi'], [1]), []);
});
