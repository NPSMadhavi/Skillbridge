import test from 'node:test';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { pptxImages, zipImages } from '../services/courseImages.js';

const picture = (seed) => Buffer.alloc(20000, seed);
const rels = (...media) => Buffer.from(media.map((m) => `<Relationship Target="../media/${m}"/>`).join(''));

test('pictures keep their slide; logos, icons and unsupported formats are left out', () => {
  const zip = new AdmZip();
  zip.addFile('ppt/media/harness.png', picture(1));
  zip.addFile('ppt/media/logo.png', picture(2));
  zip.addFile('ppt/media/icon.png', Buffer.alloc(300, 3));
  zip.addFile('ppt/media/old.wmf', picture(4));
  zip.addFile('ppt/slides/_rels/slide1.xml.rels', rels('logo.png', 'icon.png', 'old.wmf'));
  zip.addFile('ppt/slides/_rels/slide2.xml.rels', rels('logo.png', 'harness.png'));
  zip.addFile('ppt/slides/_rels/slide3.xml.rels', rels('logo.png'));
  zip.addFile('ppt/slides/slide2.xml', Buffer.from('<a:t>Wear your</a:t><a:t>harness</a:t>'));
  const images = pptxImages(zip.toBuffer());
  assert.equal(images.length, 1);
  assert.equal(images[0].slide, 2);
  assert.equal(images[0].slideText, 'Wear your harness');
  const sent = new AdmZip(zipImages(images)).getEntries().map((e) => e.entryName);
  assert.deepEqual(sent, [images[0].fileName]);
});
