/**
 * Reads old binary PowerPoint files (.ppt): the real slides in their order, with their title, text,
 * speaker notes and pictures. Needs no Office program, so it works on shared hosting.
 * Formats: [MS-CFB] (the container), [MS-PPT] (the slides), [MS-ODRAW] (shapes and pictures).
 */

const RT = {
  Document: 0x03e8, SlidePersist: 0x03f3, SlideAtom: 0x03ef, Drawing: 0x040c,
  Placeholder: 0x0bc3, FooterPlaceholder: 0x0420, OutlineTextRef: 0x0f9e, TextHeader: 0x0f9f, TextChars: 0x0fa0, TextBytes: 0x0fa8,
  SlideList: 0x0ff0, UserEdit: 0x0ff5, PersistDirectory: 0x1772,
  Shape: 0xf004, PictureEntry: 0xf007, ShapeOptions: 0xf00b, Textbox: 0xf00d,
};
const TITLE_TYPES = new Set([0, 6]);
const BODY_TYPES = new Set([1, 5, 7, 8]);
const NOTES_TYPE = 2;
// Date, slide number, footer and header boxes repeat on every slide and teach nothing.
const PAGE_FURNITURE = new Set([7, 8, 9, 10]);
const PICTURE_PROP = 0x0104;
const PICTURE_FILL_PROP = 0x0186;
const WORD_ART_PROP = 0x00c0;
const PICTURE_TYPES = { 0xf01d: 'jpg', 0xf02a: 'jpg', 0xf01e: 'png' };
const ENCRYPTED_TOKEN = 0xf3d1c4df;
const MAX_DEPTH = 40;

/** The streams of an OLE compound file, as name => () => Buffer. */
function openContainer(buffer) {
  if (buffer.length < 512 || buffer.readUInt32BE(0) !== 0xd0cf11e0) throw new Error('Not a PowerPoint 97-2003 file.');
  const sectorSize = 1 << buffer.readUInt16LE(30);
  const miniSize = 1 << buffer.readUInt16LE(32);
  const sector = (n) => buffer.subarray((n + 1) * sectorSize, (n + 2) * sectorSize);
  const maxSectors = Math.ceil(buffer.length / sectorSize);
  const isSector = (n) => n < maxSectors;

  const fatSectors = [];
  for (let i = 0; i < 109; i++) fatSectors.push(buffer.readUInt32LE(76 + i * 4));
  for (let next = buffer.readUInt32LE(68), left = maxSectors; isSector(next) && left > 0; left--) {
    const s = sector(next);
    for (let i = 0; i < sectorSize - 4; i += 4) fatSectors.push(s.readUInt32LE(i));
    next = s.readUInt32LE(sectorSize - 4);
  }
  const fat = Buffer.concat(fatSectors.filter(isSector).map(sector));

  const follow = (start, table, read) => {
    const parts = [];
    const limit = table.length / 4;
    for (let n = start; n < limit && parts.length <= limit; n = table.readUInt32LE(n * 4)) parts.push(read(n));
    return Buffer.concat(parts);
  };
  const chain = (start) => follow(start, fat, sector);

  const directory = chain(buffer.readUInt32LE(48));
  const miniFat = chain(buffer.readUInt32LE(60));
  const miniCutoff = buffer.readUInt32LE(56);
  const streams = new Map();
  let miniStream = Buffer.alloc(0);
  for (let at = 0; at + 128 <= directory.length; at += 128) {
    const type = directory[at + 66];
    const name = directory.subarray(at, at + Math.max(0, directory.readUInt16LE(at + 64) - 2)).toString('utf16le');
    const start = directory.readUInt32LE(at + 116);
    const size = directory.readUInt32LE(at + 120);
    if (type === 5) miniStream = chain(start);
    else if (type === 2) {
      streams.set(name, () => (size < miniCutoff
        ? follow(start, miniFat, (n) => miniStream.subarray(n * miniSize, (n + 1) * miniSize))
        : chain(start)).subarray(0, size));
    }
  }
  return streams;
}

function recordAt(buf, at) {
  if (at + 8 > buf.length) return null;
  const head = buf.readUInt16LE(at);
  const end = Math.min(buf.length, at + 8 + buf.readUInt32LE(at + 4));
  return { isContainer: (head & 0xf) === 0xf, instance: head >> 4, type: buf.readUInt16LE(at + 2), body: buf.subarray(at + 8, end), end };
}

function* records(buf) {
  for (let r = recordAt(buf, 0); r; r = recordAt(buf, r.end)) yield r;
}

/** Every record of these types inside buf, in document order; found records are not searched. */
function* findAll(buf, types, depth = 0) {
  for (const r of records(buf)) {
    if (types.includes(r.type)) yield r;
    else if (r.isContainer && depth < MAX_DEPTH) yield* findAll(r.body, types, depth + 1);
  }
}

const decodeText = (r) => r.body.toString(r.type === RT.TextChars ? 'utf16le' : 'latin1');

/** Offsets of the newest version of every saved object: the file keeps older saves too. */
function objectOffsets(doc, currentUser) {
  if (currentUser.length < 20) throw new Error('The PowerPoint file is damaged.');
  if (currentUser.readUInt32LE(12) === ENCRYPTED_TOKEN) throw new Error('This PowerPoint file is password-protected. Remove the password and upload it again.');
  const offsets = new Map();
  let documentId = null;
  const seen = new Set();
  for (let at = currentUser.readUInt32LE(16); at && !seen.has(at);) {
    seen.add(at);
    const edit = recordAt(doc, at);
    if (edit?.type !== RT.UserEdit) break;
    documentId ??= edit.body.readUInt32LE(16);
    const list = recordAt(doc, edit.body.readUInt32LE(12))?.body ?? Buffer.alloc(0);
    for (let i = 0; i + 4 <= list.length;) {
      const head = list.readUInt32LE(i);
      i += 4;
      for (let k = 0; k < head >>> 20 && i + 4 <= list.length; k++, i += 4) {
        const id = (head & 0xfffff) + k;
        if (!offsets.has(id)) offsets.set(id, list.readUInt32LE(i));
      }
    }
    at = edit.body.readUInt32LE(8);
  }
  return { offsets, documentId };
}

/** The slides (or notes) named in a list, with the outline text kept beside them. */
function listedSlides(document, instance) {
  const entries = [];
  for (const list of records(document)) {
    if (list.type !== RT.SlideList || list.instance !== instance) continue;
    for (const r of records(list.body)) {
      const last = entries.at(-1);
      if (r.type === RT.SlidePersist) entries.push({ objectId: r.body.readUInt32LE(0), slideId: r.body.readUInt32LE(12), outline: [] });
      else if (r.type === RT.TextHeader) last?.outline.push({ type: r.body.readUInt32LE(0), text: '' });
      else if ((r.type === RT.TextChars || r.type === RT.TextBytes) && last?.outline.length) last.outline.at(-1).text = decodeText(r);
    }
  }
  return entries;
}

function shapeOptions(body, count) {
  const options = new Map();
  let extra = count * 6;
  for (let i = 0; i < count && i * 6 + 6 <= body.length; i++) {
    const id = body.readUInt16LE(i * 6);
    const value = body.readUInt32LE(i * 6 + 2);
    options.set(id & 0x3fff, id & 0x8000 ? body.subarray(extra, extra + value) : value);
    if (id & 0x8000) extra += value;
  }
  return options;
}

/** Text blocks and picture numbers of one slide, shape by shape. */
function readShapes(slide, outline) {
  const blocks = [];
  const pictures = new Set();
  for (const drawing of findAll(slide, [RT.Drawing])) {
    for (const shape of findAll(drawing.body, [RT.Shape])) {
      for (const opt of findAll(shape.body, [RT.ShapeOptions])) {
        const options = shapeOptions(opt.body, opt.instance);
        for (const prop of [PICTURE_PROP, PICTURE_FILL_PROP]) if (options.get(prop) > 0) pictures.add(options.get(prop));
        const wordArt = options.get(WORD_ART_PROP);
        if (Buffer.isBuffer(wordArt)) blocks.push({ type: null, text: wordArt.toString('utf16le') });
      }
      // PowerPoint 2007 and later mark these boxes with a record of their own.
      const placeholders = [...findAll(shape.body, [RT.Placeholder, RT.FooterPlaceholder])];
      if (placeholders.some((r) => PAGE_FURNITURE.has(r.body[r.type === RT.Placeholder ? 4 : 0]))) continue;
      for (const box of findAll(shape.body, [RT.Textbox])) {
        let type = null;
        for (const r of records(box.body)) {
          if (r.type === RT.TextHeader) type = r.body.readUInt32LE(0);
          else if (r.type === RT.TextChars || r.type === RT.TextBytes) blocks.push({ type, text: decodeText(r) });
          else if (r.type === RT.OutlineTextRef && outline[r.body.readUInt32LE(0)]) blocks.push(outline[r.body.readUInt32LE(0)]);
        }
      }
    }
  }
  return { blocks, pictures: [...pictures] };
}

// "*" stands for an automatic slide number or date.
const toLines = (text) => text.split(/[\r\n]+/)
  .map((line) => line.replace(/[\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim())
  .filter((line) => line && line !== '*');

/** JPEG and PNG pictures by their number in the file; null for drawings (WMF, EMF) and others. */
function pictureReader(document, stream) {
  const entries = [...findAll(document, [RT.PictureEntry])];
  return (number) => {
    const entry = entries[number - 1];
    if (!entry || entry.body.length < 32) return null;
    const picture = recordAt(stream, entry.body.readUInt32LE(28));
    const ext = PICTURE_TYPES[picture?.type];
    if (!ext) return null;
    // One or two 16-byte checksums and a marker byte stand before the picture itself.
    return { number, ext, buffer: Buffer.from(picture.body.subarray(picture.instance & 1 ? 33 : 17)) };
  };
}

/** @returns {{ number, title, body: string[], other: string[], notes: string, pictures: { number, ext, buffer }[] }[]} */
export function readPpt(buffer) {
  const streams = openContainer(buffer);
  const stream = (name) => streams.get(name)?.() ?? Buffer.alloc(0);
  const doc = stream('PowerPoint Document');
  const { offsets, documentId } = objectOffsets(doc, stream('Current User'));
  const objectBody = (id) => (offsets.has(id) ? recordAt(doc, offsets.get(id))?.body : null) ?? Buffer.alloc(0);
  const document = objectBody(documentId);
  const readPicture = pictureReader(document, stream('Pictures'));
  const notesById = new Map(listedSlides(document, 2).map((n) => [n.slideId, n.objectId]));

  return listedSlides(document, 0).map(({ objectId, outline }, i) => {
    const slide = objectBody(objectId);
    const { blocks, pictures } = readShapes(slide, outline);
    const linesOf = (match) => blocks.filter((b) => match(b.type)).flatMap((b) => toLines(b.text));
    const [atom] = findAll(slide, [RT.SlideAtom]);
    const notesId = atom?.body.length >= 20 ? notesById.get(atom.body.readUInt32LE(16)) : null;
    const notes = notesId == null ? [] : readShapes(objectBody(notesId), []).blocks.filter((b) => b.type === NOTES_TYPE);
    return {
      number: i + 1,
      title: linesOf((t) => TITLE_TYPES.has(t)).join(' '),
      body: linesOf((t) => BODY_TYPES.has(t)),
      other: linesOf((t) => !TITLE_TYPES.has(t) && !BODY_TYPES.has(t)),
      notes: notes.flatMap((b) => toLines(b.text)).join('\n'),
      pictures: pictures.map(readPicture).filter(Boolean),
    };
  });
}
