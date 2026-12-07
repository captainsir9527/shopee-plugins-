// Review bodies live in IndexedDB. chrome.storage.local only holds task progress.
(function(root) {
  'use strict';

  const DB_NAME = 'ShopeeBatchResults';
  const STORE = 'products';
  let opening;

  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('batchId', 'batchId');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('无法打开结果数据库'));
      }).catch(error => {
        opening = null;
        throw error;
      });
    }
    return opening;
  }

  async function put(batchId, taskId, attemptId, result) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, 'readwrite');
      transaction.objectStore(STORE).put({
        id: `${batchId}:${taskId}`, batchId, taskId, attemptId,
        url: result.url, description: result.description,
        reviews: result.reviews, counts: result.counts,
        complete: result.complete !== false,
        savedAt: new Date().toISOString()
      });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('保存采集结果失败'));
      transaction.onabort = () => reject(transaction.error || new Error('保存采集结果中断'));
    });
  }

  async function get(batchId, taskId) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(`${batchId}:${taskId}`);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error('读取采集结果失败'));
    });
  }

  async function getBatch(batchId) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE)
        .index('batchId').getAll(batchId);
      request.onsuccess = () => resolve(new Map(request.result.map(item => [item.taskId, item])));
      request.onerror = () => reject(request.error || new Error('读取批次结果失败'));
    });
  }

  root.ShopeeBatchStore = { put, get, getBatch };
})(globalThis);
