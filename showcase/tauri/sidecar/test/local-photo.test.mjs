// A picture file on this computer on a photo card (draw's photo path, see_photo path), and the guard against a file's
// bytes written into a tool call. Before this, the only way to show a local picture was to paste its base64 into a
// tool call: a 36 KB hologram call streamed for four minutes and held every later request behind it. Run: npm test
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { DrawArgs, LIMITS, checkDraw, createPhotos, jpegOrientation, photoFor, pngOrientation, sniffPicture, stripMetadata } from '../draw.mjs';
import { HoloSpawnArgs } from '../holo.mjs';
import { createTools } from '../tools.mjs';

// The smallest real PNG (1×1, transparent).
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

// ---- the schema and the check take a path
{
  const photo = (m) => ({ beats: [{ say: 'Here.', marks: [{ kind: 'photo', ...m }] }] });
  assert.ok(DrawArgs.safeParse(photo({ path: '~/Pictures/cat.jpg' })).success, 'a photo by path');
  assert.deepEqual(checkDraw(DrawArgs.parse(photo({ path: '~/Pictures/cat.jpg' }))), [], 'a path alone is enough');
  assert.match(checkDraw(DrawArgs.parse(photo({ title: 'x' })))[0], /path \(a picture file on this computer\)/, 'the check names path');
  assert.equal(HoloSpawnArgs.shape.path, undefined, 'a hologram never takes a path: its media mode may send to a 3D service');
}

// ---- sniffing: what the bytes are, not what the name says
{
  assert.equal(sniffPicture(png), 'image/png');
  assert.equal(sniffPicture(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'image/jpeg');
  assert.equal(sniffPicture(Buffer.from('GIF89a......')), 'image/gif');
  assert.equal(sniffPicture(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])), 'image/webp');
  assert.equal(sniffPicture(Buffer.from('BM\0\0\0\0\0\0')), 'image/bmp');
  assert.equal(sniffPicture(Buffer.from('hello, not a picture')), null);
}

// ---- metadata: where a photo was taken (GPS), the camera's serial, captions: never handed on. Only a JPEG's rotation
// stays (alone), so the picture still shows upright. Done here in Node, the same on every computer.
const tiffWith = (entries) => {
  const b = Buffer.alloc(8 + 2 + entries.length * 12 + 4);
  b.write('II*\0', 0, 'latin1'); b.writeUInt32LE(8, 4); b.writeUInt16LE(entries.length, 8);
  entries.forEach(([tag, type, count, val], k) => { const o = 10 + k * 12; b.writeUInt16LE(tag, o); b.writeUInt16LE(type, o + 2); b.writeUInt32LE(count, o + 4); b.writeUInt32LE(val, o + 8); });
  return b;
};
const seg = (marker, body) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const exifApp1 = (entries) => seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiffWith(entries)]));
{
  const GPS = [0x8825, 4, 1, 26], ORIENT = (v) => [0x0112, 3, 1, v];
  const sos = Buffer.concat([seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from('scan data with ff00 ', 'latin1'), Buffer.from([0xff, 0xd9])]);
  const jpeg = (...segs) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...segs, seg(0xdb, Buffer.alloc(65, 1)), seg(0xc0, Buffer.from([8, 0, 10, 0, 20, 1, 1, 0x11, 0])), sos]);
  const phone = jpeg(seg(0xe0, Buffer.from('JFIF\0\x01\x01', 'latin1')), exifApp1([ORIENT(6), GPS]), seg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta GPSLatitude="42"/>', 'latin1')), seg(0xed, Buffer.from('Photoshop 3.0\0caption', 'latin1')));
  assert.equal(jpegOrientation(phone), 6, 'its rotation is read');
  const clean = stripMetadata(phone, 'image/jpeg');
  assert.equal(jpegOrientation(clean), 6, 'the rotation stays');
  assert.equal(clean.includes(Buffer.from([0x25, 0x88])), false, 'no GPS pointer');
  assert.equal(clean.includes(Buffer.from('xmpmeta')), false, 'no XMP');
  assert.equal(clean.includes(Buffer.from('Photoshop 3.0')), false, 'no IPTC caption');
  assert.ok(clean.includes(Buffer.from('JFIF')) && clean.includes(Buffer.from('scan data with ff00 ')), 'the picture itself is untouched');
  assert.deepEqual([...clean.subarray(-2)], [0xff, 0xd9]);
  const upright = stripMetadata(jpeg(exifApp1([ORIENT(1), GPS])), 'image/jpeg');
  assert.equal(upright.includes(Buffer.from('Exif\0\0', 'latin1')), false, 'upright already: no EXIF left at all');
  assert.equal(jpegOrientation(upright), 1);
  assert.equal(jpegOrientation(png), 1, 'not a JPEG: as stored');
  for (const cut of [20, 25, 28, 30, 31, 40]) {
    const short = phone.subarray(0, 2 + 18 + cut);
    assert.doesNotThrow(() => jpegOrientation(short), `cut at ${cut}: reading its rotation never throws`);
    assert.equal(stripMetadata(short, 'image/jpeg'), null, `cut at ${cut} inside its EXIF: damaged, never handed on as it is`);
  }

  const chunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32BE(data.length, 0); h.write(type, 4, 'latin1'); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0); return Buffer.concat([h, data, c]); };
  const pngMeta = Buffer.concat([png.subarray(0, 8), chunk('IHDR', Buffer.alloc(13, 1)), chunk('eXIf', tiffWith([GPS])), chunk('tEXt', Buffer.from('GPS\0north')), chunk('iTXt', Buffer.from('XML:com.adobe.xmp\0')), chunk('IDAT', Buffer.alloc(10, 2)), chunk('IEND', Buffer.alloc(0))]);
  const pngClean = stripMetadata(pngMeta, 'image/png');
  for (const t of ['eXIf', 'tEXt', 'iTXt']) assert.equal(pngClean.includes(Buffer.from(t)), false, `png: no ${t}`);
  // A turned PNG (a phone JPEG converted without turning it) keeps its rotation alone, as a JPEG does.
  const pngTurned = Buffer.concat([png.subarray(0, 8), chunk('IHDR', Buffer.alloc(13, 1)), chunk('eXIf', tiffWith([ORIENT(6), GPS])), chunk('IDAT', Buffer.alloc(10, 2)), chunk('IEND', Buffer.alloc(0))]);
  const pngLate = Buffer.concat([png.subarray(0, 8), chunk('IHDR', Buffer.alloc(13, 1)), chunk('IDAT', Buffer.alloc(10, 2)), chunk('eXIf', tiffWith([ORIENT(6), GPS])), chunk('IEND', Buffer.alloc(0))]);
  assert.equal(pngOrientation(pngLate), 1, 'png: an eXIf after the picture data is ignored, as browsers do');
  assert.equal(stripMetadata(pngLate, 'image/png').includes(Buffer.from('eXIf')), false, 'png: and not moved to where it would count');
  assert.equal(pngOrientation(pngTurned), 6, 'png: its rotation is read');
  const pngTurnedClean = stripMetadata(pngTurned, 'image/png');
  assert.equal(pngOrientation(pngTurnedClean), 6, 'png: the rotation stays');
  assert.equal(pngTurnedClean.includes(Buffer.from([0x25, 0x88])), false, 'png: no GPS pointer');
  assert.ok(pngTurnedClean.indexOf('eXIf') < pngTurnedClean.indexOf('IDAT'), 'png: the rotation comes before the picture data, where it must');
  assert.equal(pngOrientation(png), 1, 'png without EXIF: as stored');
  for (const t of ['IHDR', 'IDAT', 'IEND']) assert.ok(pngClean.includes(Buffer.from(t)), `png: ${t} kept`);

  const riffChunk = (type, data) => { const h = Buffer.alloc(8); h.write(type, 0, 'latin1'); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
  const vp8x = Buffer.alloc(10); vp8x[0] = 0x0c;
  const body = Buffer.concat([Buffer.from('WEBP'), riffChunk('VP8X', vp8x), riffChunk('VP8 ', Buffer.alloc(11, 3)), riffChunk('EXIF', tiffWith([GPS])), riffChunk('XMP ', Buffer.from('<x:xmpmeta/>'))]);
  const riff = Buffer.alloc(8); riff.write('RIFF', 0, 'latin1'); riff.writeUInt32LE(body.length, 4);
  const webpClean = stripMetadata(Buffer.concat([riff, body]), 'image/webp');
  assert.equal(webpClean.includes(Buffer.from('EXIF')), false, 'webp: no EXIF chunk');
  assert.equal(webpClean.includes(Buffer.from('XMP ')), false, 'webp: no XMP chunk');
  assert.equal(webpClean.readUInt32LE(4), webpClean.length - 8, 'webp: its size fixed');
  assert.equal(webpClean[20] & 0x0c, 0, 'webp: its EXIF and XMP flags cleared');
  assert.ok(webpClean.includes(Buffer.from('VP8 ')), 'webp: the picture kept');
  assert.deepEqual(stripMetadata(Buffer.from('BM\0\0'), 'image/bmp'), Buffer.from('BM\0\0'), 'others as they are');
  // Kept by an allow list, not dropped by a deny list: only what draws the picture stays. A JPEG keeps JFIF, its colour
  // profile (APP2 ICC) and Adobe's colour flag (APP14); MPF, JUMBF/C2PA, other APPn and anything after the picture's
  // end (a phone's preview images, a motion photo's video, each with EXIF of its own) go. A progressive JPEG's later
  // scans and tables stay.
  const scan = (txt) => Buffer.concat([seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from(txt, 'latin1'), Buffer.from([0xff, 0x00, 0x41, 0xff, 0xd3, 0x42])]);
  const many = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01', 'latin1')), seg(0xe2, Buffer.from('ICC_PROFILE\0\x01\x01colour', 'latin1')),
    seg(0xe2, Buffer.from('MPF\0secondary', 'latin1')), seg(0xeb, Buffer.from('JPjumbf c2pa', 'latin1')), seg(0xe3, Buffer.from('meta3', 'latin1')), seg(0xec, Buffer.from('Ducky', 'latin1')),
    seg(0xee, Buffer.from('Adobe\0\x64', 'latin1')), seg(0xdb, Buffer.alloc(65, 1)), seg(0xc2, Buffer.from([8, 0, 10, 0, 20, 1, 1, 0x11, 0])),
    scan('first scan'), seg(0xc4, Buffer.from('table', 'latin1')), scan('second scan'), Buffer.from([0xff, 0xd9]),
    Buffer.from([0xff, 0xd8]), exifApp1([GPS]), Buffer.from('trailing preview image + video', 'latin1')]);
  const kept = stripMetadata(many, 'image/jpeg');
  for (const t of ['JFIF', 'ICC_PROFILE', 'Adobe', 'first scan', 'table', 'second scan']) assert.ok(kept.includes(Buffer.from(t, 'latin1')), `jpeg: ${t} kept`);
  for (const t of ['MPF', 'jumbf', 'meta3', 'Ducky', 'trailing preview', 'Exif']) assert.equal(kept.includes(Buffer.from(t, 'latin1')), false, `jpeg: ${t} gone`);
  assert.deepEqual([...kept.subarray(-2)], [0xff, 0xd9], 'jpeg: ends at its own end');
  assert.ok(kept.includes(Buffer.from([0xff, 0x00, 0x41, 0xff, 0xd3, 0x42])), 'jpeg: stuffed bytes and restart markers in the scan kept');

  const pngMore = Buffer.concat([png.subarray(0, 8), chunk('IHDR', Buffer.alloc(13, 1)), chunk('iCCP', Buffer.from('icc\0\0x')), chunk('caBX', Buffer.from('c2pa manifest')), chunk('prVt', Buffer.from('private')),
    chunk('IDAT', Buffer.alloc(10, 2)), chunk('IEND', Buffer.alloc(0)), Buffer.from('after the end')]);
  const pngKept = stripMetadata(pngMore, 'image/png');
  assert.ok(pngKept.includes(Buffer.from('iCCP')), 'png: colour profile kept');
  for (const t of ['caBX', 'prVt', 'after the end']) assert.equal(pngKept.includes(Buffer.from(t)), false, `png: ${t} gone`);

  const wbody = Buffer.concat([Buffer.from('WEBP'), riffChunk('VP8X', vp8x), riffChunk('ICCP', Buffer.from('icc')), riffChunk('ANIM', Buffer.alloc(6)), riffChunk('ANMF', Buffer.alloc(20, 4)), riffChunk('C2PA', Buffer.from('manifest')), riffChunk('ZZZZ', Buffer.from('odd'))]);
  const wriff = Buffer.alloc(8); wriff.write('RIFF', 0, 'latin1'); wriff.writeUInt32LE(wbody.length, 4);
  const wKept = stripMetadata(Buffer.concat([wriff, wbody]), 'image/webp');
  for (const t of ['ICCP', 'ANIM', 'ANMF']) assert.ok(wKept.includes(Buffer.from(t)), `webp: ${t} kept`);
  for (const t of ['C2PA', 'ZZZZ']) assert.equal(wKept.includes(Buffer.from(t)), false, `webp: ${t} gone`);
  assert.equal(wKept.readUInt32LE(4), wKept.length - 8);

  // GIF: comments and other applications' blocks (XMP) go; the looping block (NETSCAPE2.0) and the frames stay.
  const sub = (data) => Buffer.concat([Buffer.from([data.length]), data, Buffer.from([0])]);
  const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x80, 0, 0]), Buffer.from([0, 0, 0, 255, 255, 255]),
    Buffer.from([0x21, 0xff]), sub(Buffer.from('NETSCAPE2.0', 'latin1')).subarray(0, 12), sub(Buffer.from([1, 0, 0])),
    Buffer.from([0x21, 0xfe]), sub(Buffer.from('taken at home', 'latin1')),
    Buffer.from([0x21, 0xff]), sub(Buffer.from('XMP DataXMP', 'latin1')).subarray(0, 12), sub(Buffer.from('<x:xmpmeta GPS/>', 'latin1')),
    Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]), Buffer.from([2]), sub(Buffer.from([0x44, 0x01])), Buffer.from([0x3b]), Buffer.from('after')]);
  const gifKept = stripMetadata(gif, 'image/gif');
  assert.ok(gifKept.includes(Buffer.from('NETSCAPE2.0')), 'gif: looping kept');
  for (const t of ['taken at home', 'XMP DataXMP', 'xmpmeta', 'after']) assert.equal(gifKept.includes(Buffer.from(t)), false, `gif: ${t} gone`);
  assert.equal(gifKept.at(-1), 0x3b, 'gif: ends with its trailer');
  assert.ok(gifKept.includes(Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0])), 'gif: the frame kept');
  console.log('local photo: metadata stripping passed');
  // Damaged files (one byte changed, cut short) are never a way through for metadata. Every PNG chunk carries a CRC that
  // must check out, with the header first and the end chunk last; a JPEG holds only real markers and scan headers of
  // their true length; and nothing that reads as metadata (EXIF, XMP, IPTC, C2PA) is left in what goes out. Anything
  // else isn't handed on as it is: it's copied fresh or refused.
  const leaks = (r, mark) => r !== null && r.includes(Buffer.from(mark, 'latin1'));
  const ihdr = chunk('IHDR', Buffer.alloc(13, 1)), text = chunk('tEXt', Buffer.from('GPS\0north')), idat = chunk('IDAT', Buffer.alloc(10, 2)), iend = chunk('IEND', Buffer.alloc(0));
  const swallow = Buffer.concat([png.subarray(0, 8), ihdr, text, idat, iend]);
  swallow.writeUInt32BE(13 + text.length, 8); // the header's length now covers the text chunk too
  assert.equal(leaks(stripMetadata(swallow, 'image/png'), 'north'), false, 'png: a damaged length never carries a text chunk through');
  const badCrc = Buffer.concat([png.subarray(0, 8), ihdr, idat, iend]); badCrc[8 + 25 + 8 + 10] ^= 1;
  assert.equal(stripMetadata(badCrc, 'image/png'), null, 'png: a chunk whose checksum is wrong is damaged');
  assert.equal(stripMetadata(Buffer.concat([png.subarray(0, 8), ihdr, idat]), 'image/png'), null, 'png: no end chunk: damaged');
  assert.equal(stripMetadata(Buffer.concat([png.subarray(0, 8), idat, ihdr, iend]), 'image/png'), null, 'png: the header must come first');
  assert.ok(stripMetadata(png, 'image/png'), 'png: a sound one still goes through');
  for (const code of [0x02, 0xf0, 0xc8, 0xd8]) {
    const hurt = Buffer.from(jpeg(exifApp1([GPS])));
    hurt[3] = code; // the EXIF segment's marker byte changed
    assert.equal(leaks(stripMetadata(hurt, 'image/jpeg'), 'Exif\0\0'), false, `jpeg: ${code.toString(16)} is no marker a picture holds: none of the EXIF goes through`);
  }
  const app0 = seg(0xe0, Buffer.from('JFIF\0\x01\x01', 'latin1')), exif = exifApp1([GPS]);
  const wide = Buffer.from(jpeg(app0, exif)); wide.writeUInt16BE(app0.length - 2 + exif.length, 4);
  assert.equal(leaks(stripMetadata(wide, 'image/jpeg'), 'Exif\0\0'), false, 'jpeg: a kept segment whose length swallows the EXIF one: caught');
  const scanStart = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xdb, Buffer.alloc(65, 1)), seg(0xc0, Buffer.from([8, 0, 10, 0, 20, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from('coded', 'latin1')]);
  const after = Buffer.concat([Buffer.from('more coded', 'latin1'), Buffer.from([0xff, 0xd9, 0xff, 0xd8]), exifApp1([GPS])]);
  const fake = (mk) => { const f = Buffer.from([0xff, mk, 0, 0]); f.writeUInt16BE(2 + after.length, 2); return Buffer.concat([scanStart, f, after, Buffer.from([0xff, 0xd9])]); };
  assert.equal(leaks(stripMetadata(fake(0xc4), 'image/jpeg'), 'Exif\0\0'), false, 'jpeg: a damaged byte in the scan whose length hides its end and a trailer with EXIF: caught');
  assert.equal(leaks(stripMetadata(fake(0xda), 'image/jpeg'), 'Exif\0\0'), false, 'jpeg: a scan header of the wrong length: damaged');
  assert.equal(stripMetadata(jpeg(seg(0xe0, Buffer.from('JFXX\0\x10thumbnail', 'latin1'))), 'image/jpeg').includes(Buffer.from('thumbnail')), false, 'jpeg: a JFIF thumbnail (JFXX) goes');
  const webp = (...chunks) => { const body = Buffer.concat([Buffer.from('WEBP'), ...chunks]), h = Buffer.alloc(8); h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body]); };
  const xmp = riffChunk('XMP ', Buffer.from('<x:xmpmeta GPS/>'));
  const wsw = webp(riffChunk('VP8 ', Buffer.alloc(12, 3)), xmp); wsw.writeUInt32LE(12 + xmp.length, 16); // the picture's length swallows the XMP
  assert.equal(leaks(stripMetadata(wsw, 'image/webp'), 'xmpmeta'), false, 'webp: a damaged length never carries the XMP through');
  const wcut = webp(riffChunk('VP8 ', Buffer.alloc(12, 3))); wcut.writeUInt32LE(100, 16);
  assert.equal(stripMetadata(wcut, 'image/webp'), null, 'webp: a chunk running past the end: damaged');
  console.log('local photo: damaged files passed');
}

// ---- photoFor and createPhotos with a local loader
{
  await assert.rejects(photoFor({ path: 'C:/x/cat.png' }), /this computer/, 'no loader: refused, never fetched');
  const loads = [];
  const loadLocal = async (p) => { loads.push(p); return { src: `data:image/png;base64,${png.toString('base64')}`, title: 'cat.png' }; };
  const got = await photoFor({ path: 'C:/x/cat.png' }, { loadLocal });
  assert.equal(got.src, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(got.title, 'cat.png');
  assert.equal(got.credit, 'This computer');
  const photos = createPhotos({ fetchImpl: async () => { throw new Error('no network in this test'); }, loadLocal });
  const labelled = [{ say: 'x', marks: [{ kind: 'photo', path: 'C:/x/cat.png', labels: [{ text: 'ear', x: 0.2, y: 0.2 }] }] }];
  assert.match(photos.unseen(labelled), /see_photo with \{"path":"C:\/x\/cat.png"\}/, 'the look is asked for by path');
  const seen = await photos.see({ path: 'C:/x/cat.png' });
  assert.deepEqual(seen, { title: 'cat.png', mediaType: 'image/png', data: png.toString('base64') });
  assert.equal(photos.unseen(labelled), null, 'seen by path: labels are allowed');
  const n = loads.length;
  assert.equal((await photos.get({ kind: 'photo', path: 'C:/x/cat.png' })).title, 'cat.png');
  assert.equal(loads.length, n, 'the card shows the picture that was looked at, not a second read');
  await assert.rejects(photos.see({}), /path \(a picture file on this computer\)/);
  console.log('local photo: schema, sniffing and loader passed');
}

// ---- the real tools: draw and see_photo read the file under read_file's safety rules
const dir = mkdtempSync(path.join(os.tmpdir(), 'jarvis-localphoto-'));
try {
  const events = [];
  const noop = async () => {};
  const made = createTools({ allowActions: () => false, ui: (m) => { if (m.kind === 'agent' && m.e?.type === 'draw') { events.push(m.e); setTimeout(() => made.ink.started(m.e.id, m.e.seg), 5); } }, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' });
  const draw = made.tools.find((t) => t.name === 'draw');
  const see = made.tools.find((t) => t.name === 'see_photo');
  const holo = made.tools.find((t) => t.name === 'holo_spawn');
  assert.match(draw.description, /photo \(query\|url\|path/, 'the model is told a photo can be a file on this computer');
  assert.match(holo.description, /never (paste|write|embed) a file's (bytes|contents)/i, 'custom code is told the same');
  assert.ok(see.parameters.safeParse({ path: 'C:/x/cat.png' }).success, 'see_photo takes a path');

  const cat = path.join(dir, 'cat.png');
  writeFileSync(cat, png);
  await draw.execute({ beats: [{ say: 'Your cat.', marks: [{ kind: 'photo', path: cat }] }] }, { toolCallId: 'lp1' });
  const m = events.at(-1).beats[0].marks[0];
  assert.equal(m.src, `data:image/png;base64,${png.toString('base64')}`, 'the file reaches the overlay as a data URL');
  assert.ok(!m.missing, 'not missing');
  assert.equal(m.path, undefined, 'the overlay never gets the path');
  assert.equal(m.title, 'cat.png', 'its caption is the file name');
  await draw.execute({ beats: [{ say: 'Your trip.', marks: [{ kind: 'photo', path: cat, title: 'Our trip to Rila' }] }] }, { toolCallId: 'lp1b' });
  assert.equal(events.at(-1).beats[0].marks[0].title, 'Our trip to Rila', 'a title the model gave is kept, not replaced by the file name');

  const looked = await see.execute({ path: cat }, { toolCallId: 'lp2' });
  assert.deepEqual(looked.content[1], { type: 'image', mediaType: 'image/png', data: png.toString('base64') }, 'see_photo returns the picture');

  // Not a picture, a picture name on other bytes, a secret folder, a missing file: refused with a reason, and a draw
  // shows the frame and says why.
  const txt = path.join(dir, 'notes.txt'); writeFileSync(txt, 'hello');
  await assert.rejects(see.execute({ path: txt }, {}), /isn't a picture/);
  const fake = path.join(dir, 'fake.png'); writeFileSync(fake, 'just text pretending');
  await assert.rejects(see.execute({ path: fake }, {}), /isn't a picture/);
  await assert.rejects(see.execute({ path: '~/.ssh/key.png' }, {}), /Blocked for safety/);
  await assert.rejects(see.execute({ path: path.join(dir, 'gone.png') }, {}), /no file|not found|ENOENT/i);
  const out = await draw.execute({ beats: [{ say: 'Here.', marks: [{ kind: 'photo', path: txt }] }] }, { toolCallId: 'lp3' });
  assert.match(JSON.stringify(out), /No photo for notes\.txt/, 'the note names the file, not "that link"');
  assert.equal(events.at(-1).beats[0].marks[0].missing, true);

  // A big picture (over the card's limit) is shrunk on this computer to a JPEG under it; a bmp is always converted.
  const shrinks = process.platform === 'win32' || process.platform === 'darwin';
  if (shrinks) {
    const w = 640, h = 480, row = w * 3, data = Buffer.alloc(row * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * row + x * 3; data[o] = x % 256; data[o + 1] = y % 256; data[o + 2] = (x * y) % 256; }
    const head = Buffer.alloc(54);
    head.write('BM', 0); head.writeUInt32LE(54 + data.length, 2); head.writeUInt32LE(54, 10); head.writeUInt32LE(40, 14);
    head.writeInt32LE(w, 18); head.writeInt32LE(h, 22); head.writeUInt16LE(1, 26); head.writeUInt16LE(24, 28); head.writeUInt32LE(data.length, 34);
    const bmp = path.join(dir, 'big.bmp'); writeFileSync(bmp, Buffer.concat([head, data]));
    assert.ok(54 + data.length > LIMITS.photoBytes, 'the test picture is over the limit');
    const big = await see.execute({ path: bmp }, { toolCallId: 'lp4' });
    assert.equal(big.content[1].mediaType, 'image/jpeg', 'shrunk to a JPEG');
    assert.ok(Buffer.from(big.content[1].data, 'base64').length <= LIMITS.photoBytes, 'under the limit');
    assert.equal(sniffPicture(Buffer.from(big.content[1].data, 'base64')), 'image/jpeg', 'real JPEG bytes');
    console.log('local photo: big picture shrunk');

    // A phone photo keeps its rotation in EXIF (Orientation 6: turn 90°). Copied over, it is turned into its pixels
    // and the EXIF (GPS, the camera's serial) left out, whatever its size: the card and the model see it upright, and
    // where it was taken never goes to the model.
    const jpegSize = (b) => { for (let i = 2; i < b.length - 9;) { if (b[i] !== 0xff) return null; const mk = b[i + 1], len = b.readUInt16BE(i + 2); if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; i += 2 + len; } return null; };
    const base = Buffer.from(big.content[1].data, 'base64');
    assert.deepEqual(jpegSize(base), [640, 480], 'the plain copy is 640 wide');
    const app1 = exifApp1([[0x0112, 3, 1, 6], [0x8825, 4, 1, 38]]);
    const phoneBytes = () => Buffer.concat([base.subarray(0, 2), app1, base.subarray(2)]);
    const phone = path.join(dir, 'phone.jpg'); writeFileSync(phone, phoneBytes());
    assert.ok(base.length + app1.length < LIMITS.photoBytes, 'under the limit');
    const upright = Buffer.from((await see.execute({ path: phone }, { toolCallId: 'lp5' })).content[1].data, 'base64');
    // Its metadata segments (everything before the picture data): the compressed pixels can hold any two bytes.
    const metaOf = (b) => { const out = []; for (let i = 2; i + 4 <= b.length;) { const mk = b[i + 1]; if (b[i] !== 0xff || mk === 0xda) break; const end = i + 2 + b.readUInt16BE(i + 2); if (mk >= 0xe0 && mk <= 0xef) out.push(b.subarray(i, end)); i = end; } return Buffer.concat(out); };
    assert.ok(metaOf(phoneBytes()).includes(Buffer.from([0x25, 0x88])), 'the test photo carries a GPS pointer');
    assert.equal(metaOf(upright).includes(Buffer.from([0x25, 0x88])), false, 'no GPS reaches the model');
    if (process.platform === 'win32') {
      assert.deepEqual(jpegSize(upright), [480, 640], 'Windows: turned upright in its pixels');
      assert.equal(upright.includes(Buffer.from('Exif\0\0', 'latin1')), false, 'Windows: no EXIF at all');
    } else assert.equal(jpegOrientation(upright), 6, 'elsewhere: the rotation alone stays, so it shows upright');
    // Not turned, only GPS: stripped in Node, not copied. A real decoder still opens what is left.
    const gpsOnly = path.join(dir, 'gps.jpg'); writeFileSync(gpsOnly, Buffer.concat([base.subarray(0, 2), exifApp1([[0x8825, 4, 1, 26]]), base.subarray(2)]));
    const plain = Buffer.from((await see.execute({ path: gpsOnly }, { toolCallId: 'lp5b' })).content[1].data, 'base64');
    assert.equal(metaOf(plain).includes(Buffer.from('Exif\0\0', 'latin1')), false, 'no EXIF left');
    assert.deepEqual(jpegSize(plain), [640, 480]);
    if (process.platform === 'win32') {
      const { execFileSync } = await import('node:child_process');
      const back = path.join(dir, 'back.jpg'); writeFileSync(back, plain);
      const ps = "Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Image]::FromFile($env:PIC); Write-Output ('{0}x{1}' -f $i.Width,$i.Height); $i.Dispose()";
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { env: { ...process.env, PIC: back }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
      assert.equal(out, '640x480', 'Windows opens the stripped JPEG');
    }

    // Two big pictures in one drawing are copied at the same moment: each card gets its own.
    const bmp2 = path.join(dir, 'big2.bmp'); const d2 = Buffer.from(data); for (let k = 0; k < d2.length; k += 3) d2[k] = 255 - d2[k];
    writeFileSync(bmp2, Buffer.concat([head, d2]));
    await draw.execute({ beats: [{ say: 'Both.', marks: [{ kind: 'photo', path: bmp }, { kind: 'photo', path: bmp2 }] }] }, { toolCallId: 'lp6' });
    const [c1, c2] = events.at(-1).beats[0].marks;
    assert.ok(c1.src && c2.src && !c1.missing && !c2.missing, 'both shown');
    assert.notEqual(c1.src, c2.src, 'each card its own picture');
    console.log('local photo: EXIF rotation, EXIF stripped, parallel copies passed');
    const { deflateSync, crc32 } = await import('node:zlib');
    const pchunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32BE(data.length, 0); h.write(type, 4, 'latin1'); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0); return Buffer.concat([h, data, c]); };
    const realPng = (w, h, noisy) => {
      const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
      const raw = Buffer.alloc((w * 3 + 1) * h); let x = 12345;
      for (let y = 0; y < h; y++) for (let k = 1; k <= w * 3; k++) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; raw[y * (w * 3 + 1) + k] = noisy ? x >>> 24 : (k + y) % 256; }
      return Buffer.concat([png.subarray(0, 8), pchunk('IHDR', ihdr), pchunk('eXIf', tiffWith([[0x0112, 3, 1, 6], [0x8825, 4, 1, 38]])), pchunk('IDAT', deflateSync(raw)), pchunk('IEND', Buffer.alloc(0))]);
    };
    const bigPng = realPng(640, 480, true);
    assert.ok(bigPng.length > LIMITS.photoBytes, 'the turned PNG is over the limit');
    const bigPath = path.join(dir, 'turned-big.png'); writeFileSync(bigPath, bigPng);
    const bigOut = (await see.execute({ path: bigPath }, { toolCallId: 'lp7' })).content[1];
    const smallPath = path.join(dir, 'turned-small.png'); writeFileSync(smallPath, realPng(64, 32, false));
    const smallOut = (await see.execute({ path: smallPath }, { toolCallId: 'lp8' })).content[1];
    if (process.platform === 'win32') {
      assert.deepEqual(jpegSize(Buffer.from(bigOut.data, 'base64')), [480, 640], 'Windows: a big turned PNG comes out upright');
      assert.equal(smallOut.mediaType, 'image/jpeg', 'Windows: a small turned PNG is copied too, so the model sees it upright');
      assert.deepEqual(jpegSize(Buffer.from(smallOut.data, 'base64')), [32, 64]);
    }
    // A JPEG cut off inside its EXIF, on disk: refused or copied fresh, never its partial EXIF.
    const cutPath = path.join(dir, 'cut.jpg'); writeFileSync(cutPath, phoneBytes().subarray(0, 40));
    try {
      const got = Buffer.from((await see.execute({ path: cutPath }, { toolCallId: 'lp9' })).content[1].data, 'base64');
      assert.equal(metaOf(got).includes(Buffer.from([0x25, 0x88])), false, 'a cut-off JPEG copied fresh has no GPS');
    } catch (e) { assert.match(e.message, /looks damaged|isn't a picture/, 'a cut-off JPEG is refused in plain words'); }
    // A PNG damaged on disk (its header's length swallowing a text chunk): refused or copied fresh, never its text.
    const sound = realPng(64, 32, false), text6 = pchunk('tEXt', Buffer.from('GPS\0north'));
    const hurtPng = Buffer.concat([sound.subarray(0, 33), text6, sound.subarray(33)]); hurtPng.writeUInt32BE(13 + text6.length, 8);
    const hurtPath = path.join(dir, 'hurt.png'); writeFileSync(hurtPath, hurtPng);
    try {
      const got = Buffer.from((await see.execute({ path: hurtPath }, { toolCallId: 'lp10' })).content[1].data, 'base64');
      assert.equal(got.includes(Buffer.from('north')), false, 'a damaged PNG copied fresh carries no text chunk');
    } catch (e) { if (e instanceof assert.AssertionError) throw e; assert.match(e.message, /looks damaged|isn't a picture/, 'a damaged PNG is refused in plain words'); }
    console.log('local photo: turned PNGs and cut-off JPEGs passed');
  } else console.log('local photo: shrink skipped (no System.Drawing or sips here)');
  console.log('local photo: tools passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ---- the guard: a tool call carrying a file's bytes is refused with "pass the path"
{
  const { guardTools, inlineBytes } = await import('../loopguard.mjs');
  const b64 = (n) => Buffer.alloc(Math.ceil(n * 3 / 4), 7).map((_, i) => (i * 37) % 256).toString('base64').slice(0, n);
  assert.ok(inlineBytes({ code: `const img = "data:image/jpeg;base64,${b64(5000)}";` }) >= 4000, 'a data URL in code');
  assert.ok(inlineBytes({ code: b64(6000).match(/.{1,76}/g).join('\n') }) >= 4000, 'line-wrapped base64 too');
  assert.ok(inlineBytes({ nested: { list: ['x', b64(4500)] } }) >= 4000, 'anywhere in the arguments');
  assert.equal(inlineBytes({ code: b64(3000) }), 0, 'a short run is fine (an icon, a hash)');
  assert.equal(inlineBytes({ text: 'plain words and more words. '.repeat(300) }), 0, 'long prose is fine');
  // One item per line is a list, not wrapped base64 (whose lines are long, equal and mixed-case): never joined.
  const uuid = (i) => `${(0x10000000 + i * 7919).toString(16)}-1b2c-4d5e-8f90-${(0x100000000000 + i * 104729).toString(16)}`;
  assert.equal(inlineBytes({ content: Array.from({ length: 150 }, (_, i) => uuid(i)).join('\n') }), 0, 'a list of UUIDs');
  assert.equal(inlineBytes({ content: Array.from({ length: 800 }, (_, i) => String(100000 + i)).join('\n') }), 0, 'a column of ids');
  assert.equal(inlineBytes({ content: Array.from({ length: 900 }, (_, i) => `word${i}`).join('\r\n') }), 0, 'a word list (CRLF)');
  assert.equal(inlineBytes({ content: Array.from({ length: 60 }, () => '-'.repeat(80)).join('\n') }), 0, 'rows of dashes');
  const hex64 = (i) => Buffer.alloc(32, i).map((x, k) => (x * 31 + k * 17) % 256).toString('hex');
  assert.equal(inlineBytes({ content: Array.from({ length: 100 }, (_, i) => hex64(i)).join('\n') }), 0, 'a list of SHA-256 hashes');
  assert.ok(inlineBytes({ content: b64(6000).match(/.{1,64}/g).join('\r\n') }) >= 4000, 'base64 wrapped at 64 with CRLF is still caught');
  // Written as code: quoted chunks joined with +, Python's implicit join, an array of lines, indented lines, a YAML
  // block, trailing spaces, and line breaks kept as \n escapes inside one string.
  const lines = b64(12_000).match(/.{1,76}/g);
  const shapes = {
    'JS + concat': `const s = ${lines.map((l) => `"${l}"`).join(' +\n  ')};`,
    'Python implicit': `data = (\n${lines.map((l) => `    "${l}"`).join('\n')}\n)`,
    'array of lines': `[${lines.map((l) => `'${l}'`).join(',\n ')}].join('')`,
    'indented': lines.map((l) => `    ${l}`).join('\n'),
    'YAML block': `data:\n  photo.jpg: |\n${lines.map((l) => `    ${l}`).join('\n')}`,
    'trailing spaces': lines.map((l) => `${l} `).join('\n'),
    'escaped \\n': `{"img":"${lines.join('\\n')}"}`,
    'escaped \\r\\n at 64': `x = "${b64(12_000).match(/.{1,64}/g).join('\\r\\n')}"`,
  };
  for (const [name, code] of Object.entries(shapes)) assert.ok(inlineBytes({ code }) >= 4000, `caught written as code: ${name}`);
  // Lists of padded base64 digests (SHA-512, subresource integrity) are hashes, not a file: each one ends in =.
  const digest = (i, n) => Buffer.alloc(n, i).map((x, k) => (x * 131 + k * 29) % 256).toString('base64');
  assert.equal(inlineBytes({ content: Array.from({ length: 60 }, (_, i) => digest(i, 64)).join('\n') }), 0, 'a list of SHA-512 digests');
  assert.equal(inlineBytes({ content: Array.from({ length: 120 }, (_, i) => `sha512-${digest(i, 64)}`).join('\n') }), 0, 'a list of integrity hashes');
  assert.equal(inlineBytes({ content: Array.from({ length: 150 }, (_, i) => `  - "${digest(i, 32)}"`).join('\n') }), 0, 'a YAML list of SHA-256 digests');
  // Ids that are long, mixed case and digits but never use + or / (a file's base64 has one in about every 32 letters):
  // checksummed addresses, base58 keys, content ids, tokens, and paths (a / every few letters) are lists, not bytes.
  const hexAddr = (i) => '0x' + [...Buffer.alloc(20, i).map((x, k) => (x * 59 + k * 13) % 256).toString('hex')].map((ch, k) => (/[a-f]/.test(ch) && (k + i) % 2 ? ch.toUpperCase() : ch)).join('');
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const b58 = (i, n) => Array.from({ length: n }, (_, k) => B58[(i * 7 + k * 31 + ((i * k) % 13)) % 58]).join('');
  assert.equal(inlineBytes({ content: JSON.stringify(Array.from({ length: 120 }, (_, i) => hexAddr(i)), null, 2) }), 0, 'an allowlist of checksummed addresses');
  assert.equal(inlineBytes({ content: Array.from({ length: 100 }, (_, i) => b58(i, 44)).join('\n') }), 0, 'base58 keys, one per line');
  assert.equal(inlineBytes({ content: Array.from({ length: 90 }, (_, i) => `Qm${b58(i, 44)}`).join(',\n') }), 0, 'content ids');
  assert.equal(inlineBytes({ content: Array.from({ length: 100 }, (_, i) => `C:/Users/Name${i}/Projects/App2/src/Components/Panel${i}`).join('\n') }), 0, 'paths');
  // Base64 in deeper code: indented 12-24 spaces with CRLF, Python bytes literals, JSON with escaped slashes, PHP and Lua joins.
  const deep = {
    'JS + at 16 spaces CRLF': lines.map((l) => `"${l}"`).join(' +\r\n                '),
    'array at 24 spaces': `[\n${lines.map((l) => `                        "${l}",`).join('\n')}\n]`,
    'Python bytes': `DATA = (\n${lines.map((l) => `    b"${l}"`).join('\n')}\n)`,
    'JSON escaped slashes': `{"img":"${b64(12_000).replace(/\//g, '\\/')}"}`,
    'PHP .': lines.map((l) => `'${l}'`).join(' .\n    '),
    'Lua ..': lines.map((l) => `"${l}"`).join(' ..\n  '),
  };
  for (const [name, code] of Object.entries(deep)) assert.ok(inlineBytes({ code }) >= 4000, `caught in deeper code: ${name}`);
  // One long line that isn't bytes: a DNA or protein sequence, digits, hex: no mix of cases and digits.
  const pick = (abc, n, k = 7) => Array.from({ length: n }, (_, i) => abc[(i * k + ((i * i) % 11)) % abc.length]).join('');
  assert.equal(inlineBytes({ content: `>chr1\n${pick('ACGT', 6000)}` }), 0, 'a DNA sequence on one line');
  assert.equal(inlineBytes({ content: pick('ACDEFGHIKLMNPQRSTVWY', 4500, 3) }), 0, 'a protein sequence');
  assert.equal(inlineBytes({ content: pick('0123456789', 5000, 3) }), 0, 'digits');
  assert.equal(inlineBytes({ content: `0x${pick('0123456789abcdef', 5000, 5)}` }), 0, 'hex bytecode');
  assert.ok(inlineBytes({ content: b64(5000).replace(/\+/g, '-').replace(/\//g, '_') }) >= 4000, 'base64url on one line is still caught');
  const ran = [], logged = [];
  const [tool] = guardTools([{ name: 'holo_spawn', execute: async (a) => { ran.push(a); return 'ok'; } }], { log: (k, d) => logged.push([k, d]) });
  await assert.rejects(tool.execute({ mode: 'custom', code: `x="${b64(36_000)}"` }, { toolCallId: 'g1' }), /pass (the file's|its) path/i);
  assert.equal(ran.length, 0, 'the call never ran');
  assert.deepEqual(logged.at(-1), ['tool_outcome', { id: 'g1', name: 'holo_spawn', ok: false, reason: 'inline_bytes', chars: 36_000 }], 'logged with a reason, counts only');
  assert.equal(await tool.execute({ mode: 'custom', code: 'Holo.addLabel("hi")' }, { toolCallId: 'g2' }), 'ok', 'an ordinary call runs');
  console.log('local photo: inline-bytes guard passed');
}

// ---- seeing it: a long tool call shows its size, and says once that it is taking long
{
  const { longCallWatch, LONG_CALL_SHOW_MS, LONG_CALL_SPEAK_MS } = await import('../agentstream.mjs');
  assert.equal(LONG_CALL_SHOW_MS, 20_000);
  assert.equal(LONG_CALL_SPEAK_MS, 90_000);
  let t = 0;
  const shows = [], speaks = [];
  const w = longCallWatch({ now: () => t, onShow: (kb, ms) => shows.push([kb, ms]), onSpeak: (kb, ms) => speaks.push([kb, ms]) });
  w.delta(1000); t = 10_000; w.delta(1000);
  assert.equal(shows.length, 0, 'a short call shows nothing');
  t = 20_000; w.delta(2096);
  assert.deepEqual(shows, [[4, 20_000]], 'at 20 s: its size in KB');
  t = 50_000; w.delta(1024);
  assert.equal(shows.length, 1, 'shown once until it is said');
  t = 90_000; w.delta(1024);
  assert.deepEqual(speaks, [[6, 90_000]], 'at 90 s: said once');
  assert.equal(shows.length, 2, 'and the size row is refreshed with it');
  t = 200_000; w.delta(1024);
  assert.equal(speaks.length, 1, 'never said twice for one call');
  w.reset(); t = 210_000; w.delta(10); t = 225_000; w.delta(10);
  assert.equal(shows.length, 2, 'a new call starts its clock over');
  console.log('local photo: long-call watch passed');
}

// ---- the wiring in the request loop and the system prompt
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(src, /longCall\.delta\(e\.chars \?\? 0\)/, 'tool-call deltas feed the watch');
  assert.match(src, /const doneWriting = \(\) => \{ clearTimeout\(writing\); writing = null; longCall\.reset\(\); \};/, 'a call that starts or a turn that ends resets it');
  assert.match(src, /This is taking long; say stop if you want me to stop\./, 'the spoken line');
  assert.match(src, /Writing a long command \(\$\{kb\} KB\)/, 'the activity line');
  assert.match(src, /Never write a file's bytes \(base64\) into a tool call; pass its path/, 'the system prompt rule');
  console.log('local photo: wiring passed');
}
console.log('local photo tests: passed');
process.exit(0);
