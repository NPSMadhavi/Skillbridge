// Video pipeline logic: lecture source and parts, coverage report, beat checks, captions and the
// learner-safe run state. No database or AI service is used.  Run: npm test
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitLectureSource, allocateBeats, lectureBeatProblems } from '../services/interactiveCourseService.js';
import { buildLessonSlideSource, lectureCoverage } from '../routes/courses.js';
import { beatsToScenes, describeVideoGeneration, publicVideoGeneration, splitCaptionText, srtToVtt } from '../services/videoGenerationService.js';

test('splitLectureSource keeps every character and respects the part cap', () => {
  const blocks = Array.from({ length: 12 }, (_, i) => `Slide ${i + 1}: Title\n${'word '.repeat(250 + i * 20)}`);
  const parts = splitLectureSource(blocks, 3000, 5);
  const joined = parts.join('\n\n').replace(/\s+/g, '');
  assert.equal(joined, blocks.join('').replace(/\s+/g, ''));
  assert.ok(parts.length <= 5);
  assert.deepEqual(splitLectureSource(['short lesson'], 6000, 5), ['short lesson']);
  assert.ok(splitLectureSource(Array.from({ length: 40 }, () => 'x '.repeat(3000)), 6000, 5).length <= 5);
});

test('allocateBeats shares beats by part size within the limits', () => {
  assert.deepEqual(allocateBeats([7000, 5000], 3, 5), [3, 2]);
  assert.deepEqual(allocateBeats([3000, 3000, 3000], 3, 5), [2, 2, 1]);
  assert.deepEqual(allocateBeats([100, 9000], 3, 5), [1, 4]);
});

test('the voice never says the check question of an older lecture', () => {
  const said = (spoken_narration, check_question) => beatsToScenes([{ spoken_narration, check_question }])[0].narration;
  const question = 'When do you wear it?';
  assert.equal(said(`Why a helmet? It saves you. ${question}`, question), 'Why a helmet? It saves you.');
  assert.equal(said('Wear it always. So when must you wear it?', question), 'Wear it always.');
  assert.equal(said('हेलमेट पहनें। कब पहनें?', 'कब?'), 'हेलमेट पहनें।');
  assert.equal(said('Wear it always.', question), 'Wear it always.');
  assert.equal(said('Why a helmet? It saves you.', ''), 'Why a helmet? It saves you.');
});

test('lectureBeatProblems flags thin beats and unspoken bullets', () => {
  const good = { spoken_narration: 'Check the tyres for cuts. '.repeat(16), slide_content: { bullets: ['Tyre cuts'] } };
  const bad = { spoken_narration: 'Short beat about brakes only.', slide_content: { bullets: ['Mirror angle'] } };
  assert.equal(lectureBeatProblems([good, good, good]).count, 0);
  const p = lectureBeatProblems([good, bad], { minWords: 70, minBeats: 3 });
  assert.equal(p.count, 1);
  assert.ok(p.notes.some((n) => n.includes('Only 2 beats')));
  assert.ok(p.notes.some((n) => n.includes('Mirror angle')));
});

const slides = [
  { slideNumber: 1, title: 'Slide 1', fullText: '--- Slide 1: Cover ---\n[Content of the image on slide 1]:\n1. Transcription:\n- Road safety first' },
  { slideNumber: 2, title: 'Unstable loads', fullText: 'Do not engage with unstable loads near the crane.' },
  { slideNumber: 3, title: 'Empty', fullText: '--- Slide 3: Empty ---' },
  { slideNumber: 4, title: 'Orphan', fullText: 'Wear gloves when handling scrap.' },
  { slideNumber: 5, title: 'Speed limits', fullText: '--- Slide 5: Speed limits ---\n[Content of the image on slide 5]:\n1. Transcription:\n- Maximum twenty kilometres per hour\n2. Description:\n- The sign has a blue background.' },
];

test('buildLessonSlideSource uses the lesson slides in order with plain labels', () => {
  const src = buildLessonSlideSource({ sourceSlides: [2, 5, 1, 3] }, slides);
  assert.deepEqual(src.slides, [2, 5]); // slide 1 is the cover, slide 3 has no text
  assert.ok(src.blocks[0].startsWith('Slide 2: Unstable loads\n'));
  assert.ok(src.blocks[1].startsWith('Slide 5: Speed limits\n'));
  assert.ok(src.text.includes('twenty kilometres'));
  assert.ok(!src.text.includes('blue background'));
  assert.ok(!src.text.includes('Transcription:'));
  assert.ok(!src.text.includes('--- Slide'));
});

test('lectureCoverage measures each slide and lists slides in no lesson', () => {
  const beats = [{ spoken_narration: 'Never engage with unstable loads near the crane.', slide_content: { bullets: [] } }];
  const report = lectureCoverage({ slides, lessons: [{ id: 'L1', title: 'One', sourceSlides: [1, 2, 3, 5], lectureBeats: { en: beats } }] }, 'en');
  const l = report.lessons[0];
  assert.equal(l.beats, 1);
  assert.equal(l.coverage.find((c) => c.slide === 2).percent, 100);
  assert.ok(l.lowSlides.includes(5)); // the speed limit is never said
  assert.ok(!l.lowSlides.includes(1)); // the cover is not expected to be taught
  assert.deepEqual(report.unassignedSlides, [{ slide: 4, hasText: true }]);
});

test('learners never get engine errors, job ids or the unreviewed output list', () => {
  const vg = { status: 'FAILED', error: 'ECONNREFUSED 10.0.0.5 /opt/ai-platform', currentJobId: 'j1', jobId: 'j0',
    outputs: [{ id: 'pending-video' }], failedLessons: [{ lessonId: 'L1', title: 'One', languages: ['te'], error: 'Traceback' }] };
  const pub = describeVideoGeneration('c1', vg);
  const text = JSON.stringify(pub);
  for (const secret of ['ECONNREFUSED', '/opt/', 'j1', 'j0', 'Traceback', 'pending-video']) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(pub.failedLessons, [{ lessonId: 'L1', title: 'One', languages: ['te'] }]);
  assert.equal(pub.failed, true);
  const admin = describeVideoGeneration('c1', vg, { admin: true });
  assert.equal(admin.error, vg.error);
  assert.equal(publicVideoGeneration(null), null);
});

test('captions stay within the caption length and convert to WebVTT', () => {
  const lines = splitCaptionText('This is a long sentence that keeps going well past the caption limit so it must be split. Second one.', 84);
  assert.ok(lines.length >= 2 && lines.every((l) => l.length <= 84));
  const vtt = srtToVtt('1\n00:00:01,000 --> 00:00:03,500\nHello there\n');
  assert.ok(vtt.startsWith('WEBVTT'));
  assert.ok(vtt.includes('00:00:01.000 --> '));
});

test('a caption that fits keeps the time the engine measured', () => {
  const vtt = srtToVtt('1\n00:00:01,000 --> 00:00:05,000\nStop. Look both ways.\n');
  assert.equal(vtt, 'WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nStop. Look both ways.\n');
});

test('a lesson never has more parts than beats, whatever its slide sizes', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    let x = seed;
    const rnd = () => { x = (x * 9301 + 49297) % 233280; return x / 233280; };
    const blocks = Array.from({ length: 1 + Math.floor(rnd() * 40) }, (_, i) => `Slide ${i + 1}\n${'w '.repeat(Math.floor(rnd() * 4000))}`);
    const parts = splitLectureSource(blocks, 6000, 5);
    assert.ok(parts.length <= 5, `seed ${seed}: ${parts.length} parts`);
    const beats = allocateBeats(parts.map((p) => p.length), 3, 5);
    assert.ok(beats.every((b) => b >= 1) && beats.reduce((a, b) => a + b, 0) <= 5, `seed ${seed}: ${beats}`);
  }
});
