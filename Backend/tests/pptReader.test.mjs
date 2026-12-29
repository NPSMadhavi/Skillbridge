import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readPpt } from '../services/pptReader.js';
import documentExtractor from '../services/documentExtractor.js';

// Made with PowerPoint: 3 slides, the picture-only one moved to the front after it was made.
const file = fs.readFileSync(new URL('./fixtures/old-powerpoint.ppt', import.meta.url));

test('an old .ppt gives its real slides, in the order shown, with text, notes and pictures', () => {
  const [picture, bread, oven] = readPpt(file);
  assert.deepEqual([picture.title, picture.body, picture.pictures.length], ['', [], 1]);
  assert.equal(picture.pictures[0].buffer.subarray(1, 4).toString(), 'PNG');
  assert.equal(bread.title, 'How bread rises');
  assert.deepEqual(bread.body, ['Yeast eats sugar', 'Gas fills the dough']);
  assert.deepEqual(bread.other, [], 'footer and slide number are left out');
  assert.equal(bread.notes, 'Show the jar here');
  assert.equal(oven.title, 'Oven temperature \u0c30\u0c4a');
  assert.deepEqual(oven.other, ['Grouped one', 'Grouped two']);
  assert.equal(oven.pictures.length, 1);
});

test('the slides reach the lesson planner in the usual shape', () => {
  const { slides, images } = documentExtractor.extractPpt(file);
  assert.deepEqual(slides.map((s) => s.title), ['Slide 1', 'How bread rises', 'Oven temperature \u0c30\u0c4a']);
  assert.match(slides[1].fullText, /^--- Slide 2: How bread rises ---\n- Yeast eats sugar\n/);
  assert.deepEqual(images.map((i) => i.slideNumber), [1, 3]);
});

test('a file that is not a PowerPoint, or a cut-off one, is refused instead of guessed at', () => {
  assert.throws(() => readPpt(Buffer.from('just some words, long enough to look like text')), /Not a PowerPoint/);
  assert.throws(() => readPpt(file.subarray(0, 3000)));
});
