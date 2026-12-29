import test from 'node:test';
import assert from 'node:assert/strict';
import { courseNews, courseState } from '../../Frontend/src/utils/courseNews.js';

const course = (processingStatus, videos, failedCount = 0) => ({
  id: 'c1', title: 'Safety', processingStatus, lessonsCount: 3, curriculum: { videoGeneration: videos ? { status: videos, failedCount } : null },
});
const types = (a, b) => courseNews(new Map(a ? [['c1', courseState(a)]] : []), [b]).map((n) => n.type);

test('the admin is told once when lessons and videos are finished', () => {
  assert.deepEqual(types(null, course('COMPLETED', 'COMPLETED')), [], 'nothing on opening the page');
  assert.deepEqual(types(course('PROCESSING'), course('PROCESSING')), []);
  assert.deepEqual(types(course('PROCESSING'), course('COMPLETED', 'QUEUED')), ['success']);
  assert.deepEqual(types(course('PROCESSING'), course('FAILED')), ['error']);
  assert.deepEqual(types(course('COMPLETED', 'GENERATING_PICTURES'), course('COMPLETED', 'COMPLETED')), ['success']);
  assert.deepEqual(types(course('COMPLETED', 'QUEUED'), course('COMPLETED', 'COMPLETED', 2)), ['warning']);
  assert.deepEqual(types(course('COMPLETED', 'QUEUED'), course('COMPLETED', 'FAILED')), ['error']);
  assert.deepEqual(types(course('COMPLETED', 'QUEUED'), course('COMPLETED', 'CANCELLED')), []);
  assert.deepEqual(types(course('COMPLETED', 'COMPLETED'), course('COMPLETED', 'COMPLETED')), []);
});
