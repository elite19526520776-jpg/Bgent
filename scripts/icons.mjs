import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
const integer = (value) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([integer(data.length), body, integer(crc32(body))]);
};
const near = (x, y, sx, sy, ex, ey) => {
  const dx = ex - sx;
  const dy = ey - sy;
  const t = Math.max(0, Math.min(1, ((x - sx)*dx + (y - sy)*dy)/(dx*dx + dy*dy)));
  return Math.hypot(x-sx-t*dx, y-sy-t*dy) < 1.32;
};
function pixel(x, y) {
  const xInset = Math.max(0, Math.abs(x-20)-11);
  const yInset = Math.max(0, Math.abs(y-20)-11);
  if (Math.hypot(xInset, yInset) > 8) return [0, 0, 0, 0];
  const strokes = [[15,11,10.5,11],[10.5,11,10.5,29],[10.5,29,15,29],
    [25,11,29.5,11],[29.5,11,29.5,29],[29.5,29,25,29],[16,20,19,23],[19,23,24,17]];
  return strokes.some(([a,b,c,d]) => near(x,y,a,b,c,d)) ? [246,246,255,255] : [64,74,166,255];
}
function png(size) {
  const width = size*4+1;
  const data = Buffer.alloc(width*size);
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
    const p = pixel((col+.5)*40/size, (row+.5)*40/size);
    data.set(p, row*width+1+col*4);
  }
  const header = Buffer.concat([integer(size), integer(size), Buffer.from([8,6,0,0,0])]);
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(data)), chunk('IEND', Buffer.alloc(0))]);
}
const general = png(256);
const icoSizes = [16, 32, 48, 256];
const directory = Buffer.alloc(6 + icoSizes.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(icoSizes.length, 4);
const images = icoSizes.map(png);
let offset = directory.length;
for (const [index, size] of icoSizes.entries()) {
  const entry = 6 + index * 16;
  directory[entry] = size % 256;
  directory[entry+1] = size % 256;
  directory.writeUInt16LE(1, entry+4);
  directory.writeUInt16LE(32, entry+6);
  directory.writeUInt32LE(images[index].length, entry+8);
  directory.writeUInt32LE(offset, entry+12);
  offset += images[index].length;
}
const icons = [['icp4',16],['icp5',32],['icp6',64],['ic07',128],['ic08',256],['ic09',512]].map(([type,size]) => {
  const data = png(size);
  return Buffer.concat([Buffer.from(type), integer(data.length + 8), data]);
});
mkdirSync('assets', {recursive:true});
writeFileSync('assets/icon.png', general);
writeFileSync('assets/icon.ico', Buffer.concat([directory, ...images]));
writeFileSync('assets/icon.icns', Buffer.concat([Buffer.from('icns'), integer(8 + icons.reduce((n, icon) => n + icon.length, 0)), ...icons]));

