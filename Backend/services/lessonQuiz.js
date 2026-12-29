/**
 * Quiz questions for a lesson. The language model writes every question from the lesson's own
 * text; this module only builds the request and drops questions that cannot be marked. There are
 * no built-in questions: when the model gives nothing usable, the caller gets an error.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/** Share of right answers a learner needs. */
export const QUIZ_PASS_MARK = 0.6;

const PLACEHOLDER_OPTION = /^(?:option|choice|answer)\s*[a-f1-6]?$/i;

const LETTER = /^\(?([A-Fa-f])[).:]\s+/;

/** "A) Stop", "B) Go" -> "Stop", "Go". Only when the letters run A, B, C...: "E. coli" is an answer. */
const withoutLetters = (options) => (
  options.every((o, i) => LETTER.exec(o)?.[1].toUpperCase() === 'ABCDEF'[i]) ? options.map((o) => o.replace(LETTER, '').trim()) : options
);

/** The right option as an index, whether the model gave a number, a letter or the option's text. */
function rightOption(raw, options) {
  const value = raw?.answerIndex ?? raw?.answer;
  if (Number.isInteger(value)) return value;
  const text = String(value ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (/^[A-Fa-f]$/.test(text)) return text.toUpperCase().charCodeAt(0) - 65;
  return options.includes(text) ? options.indexOf(text) : options.indexOf(text.replace(LETTER, '').trim());
}

/** The questions a learner can be marked on; anything incomplete or repeated is left out. */
export function usableQuestions(parsed, limit = Infinity) {
  const list = Array.isArray(parsed) ? parsed : (parsed?.quiz || parsed?.questions);
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const question = String(raw?.question || raw?.prompt || '').trim();
    const options = withoutLetters((Array.isArray(raw?.options) ? raw.options : []).map((o) => String(o ?? '').trim()));
    const answerIndex = rightOption(raw, options);
    const distinct = new Set(options.map((o) => o.toLowerCase())).size === options.length;
    if (question.length < 5 || seen.has(question.toLowerCase())) continue;
    if (options.length < 2 || options.length > 6 || !distinct) continue;
    if (options.some((o) => !o || PLACEHOLDER_OPTION.test(o))) continue;
    if (!(answerIndex >= 0 && answerIndex < options.length)) continue;
    // The question already says the right option, and only that one: nothing left to answer.
    const named = options.filter((o) => question.toLowerCase().includes(o.toLowerCase()));
    if (named.length === 1 && named[0] === options[answerIndex] && named[0].length > 3) continue;
    seen.add(question.toLowerCase());
    out.push({ question, options, answerIndex, explanation: String(raw.explanation || '').trim() });
  }
  return out.slice(0, limit);
}

/** The lessons' texts under their titles, within the limit: a long lesson is cut before a short one loses anything. */
export function quizSource(lessons, limit) {
  const parts = lessons.map((l) => `Lesson "${l.title}":\n${l.text}`);
  let left = limit - 2 * parts.length;
  const order = parts.map((_, i) => i).sort((a, b) => parts[a].length - parts[b].length);
  order.forEach((i, k) => {
    parts[i] = parts[i].slice(0, Math.max(0, Math.floor(left / (order.length - k))));
    left -= parts[i].length;
  });
  return parts.join('\n\n');
}

export function quizPrompts({ courseTitle, lessonTitles, source, language, minQuestions, maxQuestions }) {
  const several = lessonTitles.length > 1;
  const system = `You write the quiz a teacher gives right after ${several ? 'these lessons' : 'a lesson'}. Course: "${courseTitle}". ${several ? 'Lessons' : 'Lesson'}: ${lessonTitles.map((t) => `"${t}"`).join(', ')}.
Use ONLY the lesson material you are given. Decide yourself what is worth asking and how: choose the ideas that matter most in this material and the kind of question that suits its subject.
- Write ${minQuestions === maxQuestions ? minQuestions : `between ${minQuestions} and ${maxQuestions}`} questions, as many as the material supports, each about a different point.${several ? '\n- Spread the questions over all the lessons: ask about every lesson once before asking about one of them again.' : ''}
- Give each question 4 options and exactly one right answer. The wrong options must be believable mistakes about the same subject, never jokes and never about something else.
- The right answer must be stated in the material, and the material must make every other option wrong. Add no outside facts, even true ones.
- No "all of the above" or "none of the above": the options are shuffled.
- Ask what the learner has to know, understand or do in practice. The learner heard the lesson as a talk and never saw this material: every question must make sense on its own. Never mention or ask about a slide, page, picture, image, table, document, title or the lesson itself, nor what one shows, says, lists or mentions.
- Every question asks for the one option that is true. Never ask which option is not, except, missing, not listed or not included.
- The question must not give away its answer: do not use the words of the right option in it.
- The explanation says why the right answer is right, using the material. Do not refer to options by letter.
- Write everything in ${language}.
Return ONLY JSON: {"quiz":[{"question":"...","options":["...","...","...","..."],"answerIndex":0,"explanation":"..."}]}
answerIndex is the position of the right option, counted from 0.`;
  return { system, user: `Lesson material:\n${source}\n\nReturn the JSON now.` };
}

/**
 * The model answers its own quiz from the lesson alone, without seeing which options it marked as
 * right. A question it answers differently, or finds two answers for, is not a fair question.
 * When the check itself fails the questions are kept.
 */
async function fairQuestions(ask, questions, source) {
  if (!questions.length) return questions;
  const system = `You check a quiz against the lesson it was written from. Use ONLY the lesson material, not what you know.
For every question list the positions (counted from 0) of ALL options that the material makes a right answer; an empty list when the material does not say.
Return ONLY JSON: {"answers":[{"question":0,"right":[2]}]}`;
  const list = questions.map((q, i) => `Question ${i}: ${q.question}\n${q.options.map((o, k) => `  ${k}: ${o}`).join('\n')}`).join('\n');
  const checked = await ask(system, `Lesson material:\n${source}\n\n${list}\n\nReturn the JSON now.`).catch((err) => {
    console.warn(`[Quiz] Check skipped: ${err.message}`);
    return null;
  });
  if (!Array.isArray(checked?.answers) || !checked.answers.length) return questions;
  const found = new Map(checked.answers.map((a) => [Number(a?.question), Array.isArray(a?.right) ? a.right.map(Number) : []]));
  return questions.filter((q, i) => found.get(i)?.length === 1 && found.get(i)[0] === q.answerIndex);
}

/**
 * ask(system, user) returns the model's parsed JSON. Asked a second time when the first answer has
 * too few fair questions. A short lesson may only support one or two: the learner must still be able
 * to finish it, so only an empty quiz is an error.
 */
export async function writeLessonQuiz({ ask, ...lesson }) {
  const { system, user } = quizPrompts(lesson);
  const write = async (request) => fairQuestions(
    ask, usableQuestions(await ask(system, request), lesson.maxQuestions), lesson.source
  );
  const first = await write(user).catch((err) => {
    console.warn(`[Quiz] First answer for "${lesson.lessonTitles.at(-1)}" unusable: ${err.message}`);
    return [];
  });
  if (first.length >= lesson.minQuestions) return first;

  // Good questions from the first answer are kept; the second one only has to fill up.
  const second = await write(`${user}\n\nThese questions are already in the quiz, ask about other points:\n${first.map((q) => `- ${q.question}`).join('\n') || '- (none)'}`);
  const all = usableQuestions([...first, ...second], lesson.maxQuestions);
  if (!all.length) throw new Error('the model wrote no usable questions');
  return all;
}

/** Where the quiz of one lesson in one language is kept: with the course's files, so it goes when they go. */
export const quizFile = (courseId, lessonId, languageCode) => path.join(
  process.cwd(), 'uploads', 'courses', path.basename(String(courseId)), 'quizzes',
  `${encodeURIComponent(lessonId)}-${encodeURIComponent(languageCode)}.json`
);

/** The saved { sourceHash, quiz }, or null. */
export function readSavedQuiz(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

const writing = new Map();

/**
 * The lesson's saved quiz. write() is only called when there is none yet or the lesson's text has
 * changed, and once when several learners ask at the same moment.
 */
export async function savedLessonQuiz(file, source, write) {
  const sourceHash = crypto.createHash('sha256').update(source).digest('hex');
  const saved = readSavedQuiz(file);
  if (saved?.sourceHash === sourceHash) return saved.quiz;
  if (!writing.has(file)) {
    writing.set(file, (async () => {
      const quiz = await write();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ sourceHash, quiz }));
      return quiz;
    })().finally(() => writing.delete(file)));
  }
  return writing.get(file);
}

/** answers: the text of the chosen option for each question, in the quiz's order. */
export function markQuiz(quiz, answers) {
  const score = quiz.filter((q, i) => answers?.[i] === q.options[q.answerIndex]).length;
  return { score, total: quiz.length, passed: quiz.length > 0 && score >= Math.ceil(quiz.length * QUIZ_PASS_MARK) };
}
