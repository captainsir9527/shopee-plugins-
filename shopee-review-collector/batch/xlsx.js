// Small, dependency-free XLSX writer: inline strings in uncompressed ZIP entries.
(function(root) {
  'use strict';

  const encoder = new TextEncoder();
  const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });

  function crc32(bytes) {
    let value = 0xFFFFFFFF;
    for (const byte of bytes) value = CRC_TABLE[(value ^ byte) & 255] ^ (value >>> 8);
    return (value ^ 0xFFFFFFFF) >>> 0;
  }

  function join(parts) {
    const output = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      output.set(part, offset);
      offset += part.length;
    }
    return output;
  }

  function zip(files) {
    const local = [];
    const central = [];
    let offset = 0;
    for (const [name, content] of files) {
      const nameBytes = encoder.encode(name);
      const bytes = typeof content === 'string' ? encoder.encode(content) : content;
      const checksum = crc32(bytes);
      const header = new Uint8Array(30 + nameBytes.length);
      const localView = new DataView(header.buffer);
      localView.setUint32(0, 0x04034B50, true);
      localView.setUint16(4, 20, true);
      localView.setUint16(6, 0x0800, true); // UTF-8 filenames
      localView.setUint16(12, 33, true); // 1980-01-01, earliest ZIP date
      localView.setUint32(14, checksum, true);
      localView.setUint32(18, bytes.length, true);
      localView.setUint32(22, bytes.length, true);
      localView.setUint16(26, nameBytes.length, true);
      header.set(nameBytes, 30);
      local.push(header, bytes);

      const directory = new Uint8Array(46 + nameBytes.length);
      const centralView = new DataView(directory.buffer);
      centralView.setUint32(0, 0x02014B50, true);
      centralView.setUint16(4, 20, true);
      centralView.setUint16(6, 20, true);
      centralView.setUint16(8, 0x0800, true);
      centralView.setUint16(14, 33, true);
      centralView.setUint32(16, checksum, true);
      centralView.setUint32(20, bytes.length, true);
      centralView.setUint32(24, bytes.length, true);
      centralView.setUint16(28, nameBytes.length, true);
      centralView.setUint32(42, offset, true);
      directory.set(nameBytes, 46);
      central.push(directory);
      offset += header.length + bytes.length;
    }
    const centralBytes = join(central);
    const end = new Uint8Array(22);
    const endView = new DataView(end.buffer);
    endView.setUint32(0, 0x06054B50, true);
    endView.setUint16(8, files.length, true);
    endView.setUint16(10, files.length, true);
    endView.setUint32(12, centralBytes.length, true);
    endView.setUint32(16, offset, true);
    return join([...local, centralBytes, end]);
  }

  function escapeXml(value) {
    const safe = String(value == null ? '' : value)
      .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g,
        match => match.length === 2 ? match : '');
    let limited = safe.slice(0, 32767);
    if (/[\uD800-\uDBFF]$/.test(limited)) limited = limited.slice(0, -1);
    return limited
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  function column(index) {
    let letters = '';
    for (let number = index + 1; number; number = Math.floor((number - 1) / 26)) {
      letters = String.fromCharCode(65 + (number - 1) % 26) + letters;
    }
    return letters;
  }

  function cell(value, position, style = 0) {
    const styleAttr = style ? ` s="${style}"` : '';
    if (typeof value === 'number' && Number.isFinite(value)) {
      return `<c r="${position}"${styleAttr}><v>${value}</v></c>`;
    }
    return `<c r="${position}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
  }

  function sheet(rows, widths, product = false) {
    const cols = widths.map((width, index) =>
      `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('');
    const body = rows.map((values, rowIndex) => {
      const filled = values.length ? Array.from({ length: widths.length }, (_, index) => values[index] ?? '') : [];
      const cells = filled.map((value, colIndex) => {
        if (value == null) return '';
        const styled = typeof value === 'object' && !Array.isArray(value);
        return cell(styled ? value.value : value, `${column(colIndex)}${rowIndex + 1}`,
          styled ? value.style : 0);
      }).join('');
      const tall = product && rowIndex === 3 ? ' ht="85" customHeight="1"' : '';
      return `<row r="${rowIndex + 1}"${tall}>${cells}</row>`;
    }).join('');
    const merges = product
      ? '<mergeCells count="3"><mergeCell ref="B3:E3"/><mergeCell ref="B4:E4"/><mergeCell ref="B6:E6"/></mergeCells>'
      : '';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<cols>${cols}</cols><sheetData>${body}</sheetData>${merges}</worksheet>`;
  }

  function heading(value) { return { value, style: 1 }; }
  function wrapped(value) { return { value, style: 2 }; }

  function uniqueSheetName(task, used) {
    const base = `${task.site.toUpperCase()}_${task.itemId}`.slice(0, 31) || '商品';
    let name = base;
    for (let suffix = 2; used.has(name); suffix++) {
      const ending = `_${suffix}`;
      name = `${base.slice(0, 31 - ending.length)}${ending}`;
    }
    used.add(name);
    return name;
  }

  function buildWorkbook(state, results) {
    const names = ['批次汇总'];
    const used = new Set(names);
    const sheets = [];
    const summary = [[
      '批次ID', '店铺ID', '商品ID', '商品链接', '状态', '描述状态',
      '1星', '2星', '3星', '已采评价数', '错误码', '错误说明', '采集提示', '重试次数', '站点'
    ].map(heading)];

    for (const task of state.tasks) {
      const result = results.get(task.taskId);
      const saved = result && result.attemptId === (task.resultAttemptId || task.attemptId) ? result : null;
      const done = ['stored', 'completed'].includes(task.status) && saved && saved.complete !== false;
      const status = done ? '完成' : ShopeeBatch.taskStatusText(task, Boolean(saved && saved.complete === false));
      const counts = saved?.counts;
      const count = field => saved ? counts?.[field] ?? task[field] ?? 0 : '';
      const note = [saved?.complete === false ? '本商品未采完，仅导出已保存样本' : '',
        task.collectionWarning || task.errorMessage || ''].filter(Boolean).join('；');
      summary.push([
        state.batchId, task.shopId, task.itemId, task.url, status, task.descriptionStatus || '',
        count('count1'), count('count2'), count('count3'), count('exportedReviewCount'),
        task.errorCode || '', task.errorMessage || '', note, task.retryCount || 0, ShopeeSites.siteName(task.site)
      ]);

      const name = uniqueSheetName(task, used);
      names.push(name);
      const rows = [
        [heading('商品ID'), task.itemId],
        [heading('店铺ID'), task.shopId],
        [heading('商品链接'), task.url],
        [heading('商品描述'), wrapped(saved?.description || '')],
        [heading('采集状态'), `${ShopeeSites.siteName(task.site)} · ${status}`],
        [heading('采集提示'), note],
        [heading('1星评价'), count('count1')],
        [heading('2星评价'), count('count2')],
        [heading('3星评价'), count('count3')],
        [],
        ['评分', '用户名', '时间', '规格', '评价内容'].map(heading)
      ];
      for (const review of saved?.reviews || []) {
        rows.push([review.rating, review.username, review.time, review.spec, wrapped(review.content)]);
      }
      sheets.push(sheet(rows, [14, 24, 28, 28, 90], true));
    }

    sheets.unshift(sheet(summary, [25, 23, 23, 75, 15, 15, 11, 11, 11, 13, 24, 55, 70, 13, 18]));
    return packageWorkbook(names, sheets);
  }

  function buildTableWorkbook(rows, name = '商品评价', headerRows = [0, 3]) {
    const columns = Math.max(1, ...rows.map(row => row.length));
    const widths = Array.from({ length: columns }, (_, index) =>
      index === 4 ? 90 : index === 0 ? 25 : 28);
    const styled = rows.map((row, index) => row.map(value =>
      headerRows.includes(index) ? heading(value) : wrapped(value)));
    return packageWorkbook([name], [sheet(styled, widths)]);
  }

  function packageWorkbook(names, sheets) {
    const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
      sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
      `</Types>`;
    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
      `</Relationships>`;
    const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
      names.map((name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('') +
      `</sheets></workbook>`;
    const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('') +
      `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      `</Relationships>`;
    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>` +
      `<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
      `<fills count="3"><fill><patternFill patternType="none"/></fill>` +
      `<fill><patternFill patternType="gray125"/></fill>` +
      `<fill><patternFill patternType="solid"><fgColor rgb="FFFFE8DF"/><bgColor indexed="64"/></patternFill></fill></fills>` +
      `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>` +
      `<border><left style="thin"><color rgb="FFB8C2CC"/></left><right style="thin"><color rgb="FFB8C2CC"/></right>` +
      `<top style="thin"><color rgb="FFB8C2CC"/></top><bottom style="thin"><color rgb="FFB8C2CC"/></bottom><diagonal/></border></borders>` +
      `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
      `<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>` +
      `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>` +
      `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1" applyBorder="1"><alignment wrapText="1" vertical="top"/></xf>` +
      `</cellXfs></styleSheet>`;
    const files = [
      ['[Content_Types].xml', types], ['_rels/.rels', rootRels],
      ['xl/workbook.xml', workbook], ['xl/_rels/workbook.xml.rels', workbookRels],
      ['xl/styles.xml', styles]
    ];
    sheets.forEach((xml, index) => files.push([`xl/worksheets/sheet${index + 1}.xml`, xml]));
    return zip(files);
  }

  function dataUrl(bytes) {
    let binary = '';
    for (let index = 0; index < bytes.length; index += 32768) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
    }
    return `data:${MIME};base64,${btoa(binary)}`;
  }

  root.ShopeeBatchXlsx = { buildWorkbook, buildTableWorkbook, dataUrl };
})(globalThis);
