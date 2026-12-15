const { deflateRawSync } = require('node:zlib');

function zip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const [path, value] of Object.entries(entries)) {
    const name = Buffer.from(path), data = Buffer.from(value), compressed = deflateRawSync(data);
    let checksum = 0xffffffff;
    for (const byte of data) {
      checksum ^= byte;
      for (let bit = 0; bit < 8; bit++) checksum = (checksum >>> 1) ^ ((checksum & 1) ? 0xedb88320 : 0);
    }
    checksum = (checksum ^ 0xffffffff) >>> 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(8, 8);
    header.writeUInt32LE(checksum, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26);
    local.push(header, name, compressed);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(8, 10);
    record.writeUInt32LE(checksum, 16); record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(data.length, 24); record.writeUInt16LE(name.length, 28); record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset += header.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22), count = Object.keys(entries).length;
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function docx(text = '需求说明：支持用户登录、创建订单、按状态查询订单。') {
  const escape = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const paragraph = value => `<w:p><w:r><w:t xml:space="preserve">${escape(value)}</w:t></w:r></w:p>`;
  const row = cells => '<w:tr>' + cells.map(value => '<w:tc>' + paragraph(value) + '</w:tc>').join('') + '</w:tr>';
  return zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + paragraph('订单管理需求') + paragraph(text) + '<w:tbl>' + row(['角色', '权限']) + row(['管理员', '新增和删除订单']) + '</w:tbl></w:body></w:document>',
  });
}

function pdf(pages = ['Requirements: users can create and search orders.']) {
  const objects = [null, '<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const pageIds = [];
  for (const text of pages) {
    const page = objects.length, content = page + 1;
    pageIds.push(page);
    const escaped = text.replace(/[\\()]/g, character => '\\' + character);
    const stream = text ? `BT /F1 12 Tf 40 750 Td (${escaped}) Tj ET` : '';
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  objects[2] = `<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] >>`;
  let result = '%PDF-1.4\n';
  const offsets = [0];
  for (let index = 1; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(result)); result += `${index} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(result);
  result += `xref\n0 ${objects.length}\n0000000000 65535 f \n` + offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return Buffer.from(result + `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

// A self-contained Word 97 compound document: one Unicode text piece, two
// regular streams and one FAT sector. It needs no Office app or external sample.
function doc(text = '旧版需求：支持用户登录、创建订单和按状态查询订单。\r') {
  const header = Buffer.alloc(512), directory = Buffer.alloc(512), word = Buffer.alloc(4096), table = Buffer.alloc(4096), fat = Buffer.alloc(512, 0xff);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(header);
  header.writeUInt16LE(0x3e, 24); header.writeUInt16LE(3, 26); header.writeUInt16LE(0xfffe, 28); header.writeUInt16LE(9, 30); header.writeUInt16LE(6, 32);
  header.writeUInt32LE(1, 44); header.writeUInt32LE(0, 48); header.writeUInt32LE(4096, 56); header.writeUInt32LE(0xfffffffe, 60); header.writeUInt32LE(0xfffffffe, 68);
  header.fill(0xff, 76); header.writeUInt32LE(17, 76);
  function entry(index, name, type, first, size, left = 0xffffffff, child = 0xffffffff) {
    const start = index * 128;
    Buffer.from(name + '\0', 'utf16le').copy(directory, start);
    directory.writeUInt16LE((name.length + 1) * 2, start + 64); directory[start + 66] = type; directory[start + 67] = 1;
    directory.writeUInt32LE(left, start + 68); directory.writeUInt32LE(0xffffffff, start + 72); directory.writeUInt32LE(child, start + 76);
    directory.writeUInt32LE(first, start + 116); directory.writeUInt32LE(size, start + 120);
  }
  entry(0, 'Root Entry', 5, 0xfffffffe, 0, 0xffffffff, 1);
  entry(1, 'WordDocument', 2, 1, word.length, 2);
  entry(2, '0Table', 2, 9, table.length);
  word.writeUInt16LE(0xa5ec, 0); word.writeUInt16LE(0xc1, 2); word.writeUInt16LE(0x409, 6); word.writeUInt16LE(4, 10);
  word.writeUInt32LE(1024, 0x18); word.writeUInt32LE(1024 + text.length * 2, 0x1c); word.writeUInt16LE(14, 0x20); word.writeUInt16LE(22, 0x3e);
  word.writeUInt32LE(text.length, 0x4c); word.writeUInt16LE(93, 0x98); word.writeUInt32LE(21, 0x1a6);
  Buffer.from(text, 'utf16le').copy(word, 1024);
  table[0] = 2; table.writeUInt32LE(16, 1); table.writeUInt32LE(text.length, 9); table.writeUInt32LE(1024, 15);
  fat.writeUInt32LE(0xfffffffe, 0);
  for (let sector = 1; sector <= 16; sector++) fat.writeUInt32LE(sector === 8 || sector === 16 ? 0xfffffffe : sector + 1, sector * 4);
  fat.writeUInt32LE(0xfffffffd, 17 * 4);
  return Buffer.concat([header, directory, word, table, fat]);
}

module.exports = { doc, docx, pdf, zip };
