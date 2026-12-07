// Persist only short naming metadata, never the exported document body.
(function(root) {
  'use strict';
  const KEY = 'shopeeDownloadNamesV1';
  const MARKER = /;shopee-download=([a-z0-9_-]+)(?=;|,)/i;
  const names = new Map();
  let preparationTail = Promise.resolve();

  function validFilename(filename) {
    return typeof filename === 'string' && filename.length > 0 &&
      !/[<>:"\\|?*\u0000-\u001F]/.test(filename) &&
      filename.split('/').every(part => part && part !== '.' && part !== '..');
  }

  async function download(options) {
    if (!validFilename(options.filename) ||
        !options.filename.toLowerCase().endsWith('.xlsx') ||
        /[/\\]/.test(options.filename) ||
        !/^data:application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet;/i.test(options.url) ||
        !options.url.includes(';base64,')) {
      throw new Error('导出文件名或数据格式不正确');
    }
    const requestId = `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
    const prepare = preparationTail.then(async () => {
      const stored = await chrome.storage.local.get(KEY);
      const records = Array.isArray(stored[KEY]) ? stored[KEY] : [];
      records.push({ requestId, filename: options.filename, createdAt: Date.now() });
      const retained = records.slice(-32);
      await chrome.storage.local.set({ [KEY]: retained });
      names.clear();
      for (const record of retained) names.set(record.requestId, record.filename);
    });
    preparationTail = prepare.catch(() => {});
    await prepare;
    const url = options.url.replace(';base64,', `;shopee-download=${requestId};base64,`);
    return chrome.downloads.download({ ...options, url, conflictAction: 'uniquify' });
  }

  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    // byExtensionId is optional while Chrome is determining a target filename.
    // Correlate with a request we registered before starting the download instead.
    const marker = [item.url, item.finalUrl].map(url =>
      String(url || '').match(/^data:application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet;/i)
        ? String(url).match(MARKER) : null).find(Boolean);
    if ((item.byExtensionId && item.byExtensionId !== chrome.runtime.id) || !marker) {
      suggest();
      return false;
    }
    const cached = names.get(marker[1]);
    if (cached && validFilename(cached)) {
      suggest({ filename: cached, conflictAction: 'uniquify' });
      return false;
    }
    chrome.storage.local.get(KEY).then(stored => {
      const records = Array.isArray(stored[KEY]) ? stored[KEY] : [];
      const record = records.find(entry => entry.requestId === marker[1]);
      if (record && validFilename(record.filename)) names.set(record.requestId, record.filename);
      suggest(record && validFilename(record.filename)
        ? { filename: record.filename, conflictAction: 'uniquify' } : undefined);
    }, () => suggest());
    return true;
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.action !== 'DOWNLOAD_SINGLE_XLSX') return false;
    if (sender.id !== chrome.runtime.id ||
        !String(sender.url || '').startsWith(chrome.runtime.getURL('popup/')) ||
        !String(message.url || '').startsWith('data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;') ||
        !String(message.filename || '').endsWith('.xlsx')) {
      sendResponse({ ok: false, error: '无效的导出请求' });
      return false;
    }
    download({ url: message.url, filename: message.filename, saveAs: false })
      .then(downloadId => sendResponse({ ok: true, downloadId }),
        error => sendResponse({ ok: false, error: String(error.message || error) }));
    return true;
  });

  root.ShopeeDownloads = { download };
})(globalThis);
