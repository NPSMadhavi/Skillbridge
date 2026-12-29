import test from 'node:test';
import assert from 'node:assert/strict';
import { quizPrompts, quizSource, usableQuestions, writeLessonQuiz } from '../services/lessonQuiz.js';

const q = (n, extra = {}) => ({
  question: `What does step ${n} do?`, options: ['Opens it', 'Closes it', 'Moves it', 'Checks it'], answerIndex: 1, explanation: 'It closes.', ...extra,
});
const lesson = { courseTitle: 'C', lessonTitles: ['L'], source: 'text', language: 'English', minQuestions: 3, maxQuestions: 5 };

test('questions that cannot be marked are dropped, never patched up', () => {
  const kept = usableQuestions({ quiz: [
    q(1),
    q(1),
    q(2, { answerIndex: 7 }),
    q(3, { answerIndex: undefined }),
    q(4, { options: ['Option A', 'Option B', 'Option C', 'Option D'] }),
    q(5, { options: ['Same', 'same', 'Other', 'Last'] }),
    q(6, { question: 'Which plan covers road safety risk?', options: ['Site plan', 'Road safety risk', 'Gate plan', 'Yard plan'] }),
  ] });
  assert.deepEqual(kept.map((x) => x.question), ['What does step 1 do?']);
});

test('an answer given as a letter or as the option text is understood', () => {
  const lettered = ['A) Opens it', 'B) Closes it', 'C) Moves it', 'D) Checks it'];
  const kept = usableQuestions([q(1, { answerIndex: 'C' }), q(2, { options: lettered, answerIndex: 'D) Checks it' })]);
  assert.deepEqual(kept.map((x) => x.answerIndex), [2, 3]);
  assert.equal(kept[1].options[0], 'Opens it');
});

const isCheck = (system) => system.startsWith('You check a quiz');
const allRight = (n) => ({ answers: Array.from({ length: n }, (_, i) => ({ question: i, right: [1] })) });

test('too few questions are asked for once more, and the good ones are kept', async () => {
  const answers = [{ quiz: [q(1)] }, { quiz: [q(2), q(3)] }];
  const quiz = await writeLessonQuiz({ ...lesson, ask: async (system) => (isCheck(system) ? allRight(5) : answers.shift()) });
  assert.deepEqual(quiz.map((x) => x.question), [q(1), q(2), q(3)].map((x) => x.question));
});

test('a question with two right answers, or none in the lesson, is dropped', async () => {
  const checked = { answers: [{ question: 0, right: [1] }, { question: 1, right: [0, 1] }, { question: 2, right: [] }, { question: 3, right: [1] }, { question: 4, right: [1] }] };
  const quiz = await writeLessonQuiz({ ...lesson, ask: async (system) => (isCheck(system) ? checked : { quiz: [q(1), q(2), q(3), q(4), q(5)] }) });
  assert.deepEqual(quiz.map((x) => x.question.match(/\d/)[0]), ['1', '4', '5']);
});

test('a failed check keeps the questions', async () => {
  const ask = async (system) => { if (isCheck(system)) throw new Error('busy'); return { quiz: [q(1), q(2), q(3)] }; };
  assert.equal((await writeLessonQuiz({ ...lesson, ask })).length, 3);
});

test('a short lesson keeps the few questions it supports', async () => {
  const quiz = await writeLessonQuiz({ ...lesson, ask: async (system) => (isCheck(system) ? allRight(5) : { quiz: [q(1), q(2)] }) });
  assert.equal(quiz.length, 2);
});

test('no usable answer is an error, not a made-up quiz', async () => {
  await assert.rejects(writeLessonQuiz({ ...lesson, ask: async () => ({}) }), /usable questions/);
  await assert.rejects(writeLessonQuiz({ ...lesson, ask: async () => { throw new Error('offline'); } }), /offline/);
});

test('answers that only look lettered keep their first letter', () => {
  const germs = ['E. coli', 'Salmonella', 'Norovirus', 'A. niger'];
  const [kept] = usableQuestions([q(1, { options: germs, answerIndex: 'E. coli' })]);
  assert.deepEqual(kept.options, germs);
  assert.equal(kept.answerIndex, 0);
});

test('every lesson has its share of a long source, and short lessons are not cut', () => {
  const text = quizSource([{ title: 'A', text: 'a'.repeat(5000) }, { title: 'B', text: 'b'.repeat(50) }, { title: 'C', text: 'c'.repeat(5000) }], 2000);
  assert.ok(text.length <= 2000);
  assert.equal(text.match(/b/g).length, 50);
  assert.ok(text.match(/a/g).length > 800 && text.match(/c/g).length > 800);
  assert.match(quizPrompts({ ...lesson, lessonTitles: ['A', 'B'] }).system, /Lessons: "A", "B"[\s\S]*every lesson once/);
});
