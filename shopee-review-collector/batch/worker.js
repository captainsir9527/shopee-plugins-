// Event-driven batch coordinator. Review bodies are stored in IndexedDB.
(function() {
  'use strict';

  const KEY = 'batchV1State';
  const ALARM = 'batch-v1-watchdog';
  const NAVIGATION_TIMEOUT = 90000;
  const SCRAPING_IDLE_TIMEOUT = 10 * 60 * 1000;
  const DOWNLOAD_LOOKUP_TIMEOUT = 2 * 60 * 1000;
  const FINISHED = ['finished', 'finished_with_errors', 'finished_stopped'];
  const TERMINAL = ['stored', 'completed', 'failed', 'unavailable', 'skipped', 'stopped'];
  let serialTail = Promise.resolve();
  let probeTimer = null;

  function clearProbe() {
    if (probeTimer != null) clearTimeout(probeTimer);
    probeTimer = null;
  }

  function scheduleProbe(state, task) {
    clearProbe();
    const { batchId } = state;
    const { taskId, attemptId } = task;
    probeTimer = setTimeout(() => {
      probeTimer = null;
      serial(async () => {
        const latest = await readState();
        const active = currentTask(latest);
        if (latest?.batchId === batchId && active?.taskId === taskId &&
            active.attemptId === attemptId && latest.batchStatus === 'running' && active.status === 'navigating') {
          await checkNavigation(latest, active);
        }
      }).catch(console.error);
    }, 1000);
  }

  function serial(work) {
    const next = serialTail.then(work, work);
    serialTail = next.catch(error => console.error('[Shopee Batch]', error));
    return next;
  }

  async function readState() {
    const stored = await chrome.storage.local.get(KEY);
    const state = stored[KEY] || null;
    if (state) state.maxReviews = ShopeeSites.reviewLimit(state.maxReviews);
    return state;
  }

  async function writeState(state) {
    state.updatedAt = new Date().toISOString();
    await chrome.storage.local.set({ [KEY]: state });
  }

  async function exportFilename(state) {
    if (!state.productName) {
      const stored = await chrome.storage.local.get('shopeeExportProductName');
      state.productName = ShopeeBatch.chineseProductName(stored.shopeeExportProductName);
    }
    return `${ShopeeBatch.workbookFilename(state)}.xlsx`;
  }

  function currentTask(state) {
    return state?.tasks.find(task => task.taskId === state.activeTaskId) || null;
  }

  function errorFor(task, code, message, retryable = false) {
    task.errorCode = code;
    task.errorMessage = message;
    task.errorAt = new Date().toISOString();
    task.errorStage = task.status;
    task.retryable = retryable;
  }

  function newAttemptId() {
    return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  async function ensureAlarm() {
    if (!await chrome.alarms.get(ALARM)) {
      await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
    }
  }

  async function clearAlarmIfDone(state) {
    if (FINISHED.includes(state.batchStatus) && state.snapshotExport?.status !== 'exporting') {
      await chrome.alarms.clear(ALARM);
    }
  }

  async function sendCancel(state, task) {
    if (state.workTabId == null || !task) return;
    let response;
    try {
      response = await chrome.tabs.sendMessage(state.workTabId, {
        action: 'BATCH_CANCEL', batchId: state.batchId, taskId: task.taskId,
        attemptId: task.attemptId
      });
    } catch (_) {}
    if (state.schemaVersion >= 2 && response?.result) {
      await persistPartial(state, task, response.result);
      await writeState(state);
    }
  }

  async function persistPartial(state, task, result) {
    if (ShopeeBatch.parseProductUrl(result?.url).taskId !== task.taskId ||
        !Array.isArray(result.reviews)) return;
    if (result.reviews.length > state.maxReviews ||
        (result.maxReviews !== undefined && result.maxReviews !== state.maxReviews) ||
        (state.maxReviews > ShopeeSites.DEFAULT_REVIEW_LIMIT && result.maxReviews === undefined)) {
      throw new Error('本页评价数量或采集上限与本批设置不一致，请刷新商品页后继续');
    }
    const cleaned = ShopeeBatch.normalizeProductResult(result);
    const prior = await ShopeeBatchStore.get(state.batchId, task.taskId);
    // Keep the more complete saved sample until a retry has collected at least as much.
    if (prior && prior.reviews.length > cleaned.reviews.length) return;
    if (!cleaned.reviews.length && !cleaned.description) return;
    await ShopeeBatchStore.put(state.batchId, task.taskId, task.attemptId, { ...cleaned, complete: false });
    task.resultAttemptId = task.attemptId;
    task.hasPartialResult = true;
    task.descriptionStatus = cleaned.description ? 'completed' : 'missing';
    Object.assign(task, cleaned.counts);
  }

  async function handleCheckpoint(message, sender) {
    const state = await readState();
    const task = currentTask(state);
    if (!task || state.schemaVersion < 2 || !['running', 'paused'].includes(state.batchStatus) ||
        !['scraping', 'paused'].includes(task.status) || message.batchId !== state.batchId ||
        message.taskId !== task.taskId || message.attemptId !== task.attemptId || sender.tab?.id !== state.workTabId) {
      return { ok: true, ignored: true };
    }
    try {
      if (!Array.isArray(message.result?.reviews)) throw new Error('本页评价结果格式不正确');
      await persistPartial(state, task, message.result);
    } catch (error) {
      errorFor(task, 'RESULT_STORE_FAILED', `本页结果未能保存：${error.message || error}`);
      task.status = 'paused';
      state.batchStatus = 'paused';
      state.pauseReason = 'RESULT_STORE_FAILED';
      await writeState(state);
      return { ok: false, error: task.errorMessage };
    }
    task.lastProgressAt = new Date().toISOString();
    await writeState(state);
    return { ok: true };
  }

  async function exportSnapshot(state) {
    if (state.schemaVersion < 2) return { ok: false, error: '旧批次不支持中途导出，请先完成该批次' };
    if (state.snapshotExport?.status === 'exporting') return { ok: false, error: '已采集结果正在下载，请稍后再试' };
    const results = await ShopeeBatchStore.getBatch(state.batchId);
    const available = state.tasks.some(task => {
      const saved = results.get(task.taskId);
      return saved && saved.attemptId === (task.resultAttemptId || task.attemptId);
    });
    if (!available) return { ok: false, error: '还没有已保存的采集结果' };
    const filename = (await exportFilename(state)).replace(/\.xlsx$/, '_已采集结果.xlsx');
    const workbook = ShopeeBatchXlsx.buildWorkbook(structuredClone(state), results);
    state.snapshotExport = { status: 'exporting', expectedFilename: filename,
      downloadStartedAt: new Date().toISOString(), downloadId: null };
    await writeState(state);
    await ensureAlarm();
    try {
      state.snapshotExport.downloadId = await ShopeeDownloads.download({
        url: ShopeeBatchXlsx.dataUrl(workbook), filename, saveAs: false
      });
      await writeState(state);
      await reconcileSnapshot(state);
    } catch (error) {
      state.snapshotExport.status = 'failed';
      state.snapshotExport.errorMessage = String(error.message || error);
      await writeState(state);
    }
    return { ok: true, state };
  }

  async function reconcileSnapshot(state) {
    const record = state.snapshotExport;
    if (record?.status !== 'exporting') return;
    const item = await findDownload(record);
    if (item && item !== 'ambiguous' && item.state === 'complete') {
      record.status = 'completed';
      record.filename = item.filename;
      record.warningMessage = filenameMatchesExpected(item.filename, record.expectedFilename)
        ? null : `浏览器更改了文件名，请核对实际下载路径：${item.filename}`;
    } else if (item === 'ambiguous' || item?.state === 'interrupted' ||
        Date.now() - new Date(record.downloadStartedAt).getTime() > DOWNLOAD_LOOKUP_TIMEOUT) {
      record.status = 'failed';
      record.errorMessage = item?.error || '无法确认已采集结果的下载，请检查浏览器下载记录后重试';
    }
    await writeState(state);
    await clearAlarmIfDone(state);
  }

  async function pauseTask(state, task, code, message) {
    clearProbe();
    errorFor(task, code, message);
    task.status = 'paused';
    state.batchStatus = 'paused';
    state.pauseReason = code;
    await writeState(state);
    await sendCancel(state, task);
  }

  async function failTask(state, task, code, message, retryable = false) {
    clearProbe();
    // A timeout can race a security redirect. Recheck before issuing any retry navigation.
    if (retryable && state.batchStatus === 'running' && await pauseForChallenge(state, task)) return;
    errorFor(task, code, message, retryable);
    if (retryable && task.retryCount < 1 && state.batchStatus === 'running') {
      task.retryCount++;
      task.status = 'waiting';
      state.activeTaskId = null;
      await writeState(state);
      await navigateTask(state, task);
      return;
    }
    task.status = code === 'PRODUCT_UNAVAILABLE' ? 'unavailable' : 'failed';
    task.pendingCounts = null;
    task.finishedAt = new Date().toISOString();
    state.activeTaskId = null;
    await writeState(state);
    await advance(state);
  }

  async function pauseForChallenge(state, task, tab = null) {
    if (!tab) {
      try { tab = await chrome.tabs.get(state.workTabId); } catch (_) { return false; }
    }
    let challenge = ShopeeSites.challengeFromUrl(tab.url || '');
    if (!challenge && tab.status === 'complete') {
      if (ShopeeSites.SECURITY_TITLE.test(ShopeeSites.normalizeLabel(tab.title))) challenge = 'captcha';
      else {
        try { challenge = (await chrome.tabs.sendMessage(tab.id, { action: 'BATCH_HELLO' }))?.challenge; } catch (_) {}
      }
    }
    if (!['login', 'captcha'].includes(challenge)) return false;
    await pauseTask(state, task, challenge === 'login' ? 'LOGIN_REQUIRED' : 'CAPTCHA_REQUIRED',
      challenge === 'login' ? '请在工作标签页完成登录，再点继续；无需刷新' : '请在工作标签页完成安全验证，商品显示后点继续；无需刷新');
    return true;
  }

  async function navigateTask(state, task, reusePage = false) {
    if (state.batchStatus !== 'running') return;
    clearProbe();
    if (reusePage) {
      try { await sendCancel(state, task); }
      catch (error) {
        errorFor(task, 'RESULT_STORE_FAILED', `部分结果保存失败，请先导出已有结果后重试：${String(error.message || error)}`);
        task.status = 'paused';
        state.batchStatus = 'paused';
        state.pauseReason = 'RESULT_STORE_FAILED';
        await writeState(state);
        return;
      }
    }
    task.status = 'navigating';
    task.attemptId = newAttemptId();
    task.startedAt = new Date().toISOString();
    task.lastProgressAt = task.startedAt;
    task.downloadId = null;
    task.filename = null;
    task.expectedFilename = null;
    task.pendingCounts = null;
    task.errorCode = null;
    task.errorMessage = null;
    task.warningCode = null;
    task.warningMessage = null;
    task.collectionWarning = null;
    task.finishedAt = null;
    task.reusePage = reusePage;
    task.progressMessage = reusePage ? '正在检查当前页面，请勿刷新' : '正在打开商品页面';
    state.activeTaskId = task.taskId;
    await writeState(state);
    try {
      let tab = null;
      if (state.workTabId != null) {
        try { tab = await chrome.tabs.get(state.workTabId); } catch (_) {}
      }
      if (tab && reusePage) {
        const actual = ShopeeBatch.parseProductUrl(tab.url || '');
        const target = new URL(task.url);
        let sameSite = false;
        try {
          const current = new URL(tab.url);
          sameSite = current.protocol === 'https:' && current.hostname.replace(/^www\./, '') === target.hostname.replace(/^www\./, '');
        } catch (_) {}
        if (!sameSite || (actual.taskId && actual.taskId !== task.taskId)) {
          await pauseTask(state, task, 'PAGE_MISMATCH', '当前页面不是待采商品，请切回目标商品后继续');
          return;
        }
        // Verification is tied to the current document. Keep it and fence old results by attemptId.
      } else if (tab) {
        tab = await chrome.tabs.update(tab.id, { url: task.url, active: true });
      } else {
        tab = await chrome.tabs.create({ url: task.url, active: true });
        task.reusePage = false;
      }
      state.workTabId = tab.id;
      await writeState(state);
      await checkNavigation(state, task);
    } catch (error) {
      if (task.reusePage) await pauseTask(state, task, 'NAVIGATION_FAILED', `当前页面连接失败，请检查页面后继续：${String(error.message || error)}`);
      else await failTask(state, task, 'NAVIGATION_FAILED', String(error.message || error), true);
    }
  }

  async function checkNavigation(state, task) {
    await probePage(state, task);
    if (state.batchStatus !== 'running' || task.status !== 'navigating') return;
    if (Date.now() - new Date(task.startedAt).getTime() > NAVIGATION_TIMEOUT) {
      if (task.reusePage) {
        await pauseTask(state, task, 'PAGE_TIMEOUT', '当前页面仍未就绪，已暂停且未刷新；请确认验证已完成、商品已显示后点继续，或跳过此链接');
      } else {
        await failTask(state, task, 'PAGE_TIMEOUT', '商品页面加载超时', true);
      }
    } else {
      scheduleProbe(state, task);
    }
  }

  async function probePage(state, task) {
    if (state.batchStatus !== 'running' || task.status !== 'navigating') return;
    let tab;
    try { tab = await chrome.tabs.get(state.workTabId); } catch (_) {
      await pauseTask(state, task, 'TAB_CLOSED', '工作标签页已关闭');
      return;
    }
    const urlChallenge = ShopeeSites.challengeFromUrl(tab.url || '');
    if (urlChallenge) {
      await pauseTask(state, task, urlChallenge === 'login' ? 'LOGIN_REQUIRED' : 'CAPTCHA_REQUIRED',
        urlChallenge === 'login' ? '请在工作标签页完成登录，再点继续；无需刷新' : '请在工作标签页完成安全验证，商品显示后点继续；无需刷新');
      return;
    }
    if (tab.status !== 'complete') return;
    if (ShopeeSites.SECURITY_TITLE.test(ShopeeSites.normalizeLabel(tab.title))) {
      await pauseTask(state, task, 'CAPTCHA_REQUIRED', '请在工作标签页完成安全验证，商品显示后点继续；无需刷新');
      return;
    }
    const actual = ShopeeBatch.parseProductUrl(tab.url || '');
    let hello;
    try {
      hello = await chrome.tabs.sendMessage(tab.id, { action: 'BATCH_HELLO' });
    } catch (_) {
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['sites.js', 'content/content.js'] });
        hello = await chrome.tabs.sendMessage(tab.id, { action: 'BATCH_HELLO' });
      } catch (_) { return; }
    }
    if (!hello) return;
    if (hello.challenge === 'captcha') {
      await pauseTask(state, task, 'CAPTCHA_REQUIRED', '请在工作标签页完成安全验证，商品显示后点继续；无需刷新');
      return;
    }
    if (hello.challenge === 'login') {
      await pauseTask(state, task, 'LOGIN_REQUIRED', '请在工作标签页完成登录，再点继续；无需刷新');
      return;
    }
    const identity = ShopeeBatch.parseProductUrl(hello.url || '');
    if (hello.unavailable) {
      await failTask(state, task, 'PRODUCT_UNAVAILABLE', '商品不存在、已删除或已下架');
      return;
    }
    if (!actual.taskId && !hello.challenge) {
      if (!task.reusePage) await failTask(state, task, 'NAVIGATION_FAILED', '页面未能打开目标商品', true);
      return;
    }
    if (hello.isCollecting) return;
    if (state.maxReviews > ShopeeSites.DEFAULT_REVIEW_LIMIT && !hello.reviewLimits?.includes(state.maxReviews)) {
      await pauseTask(state, task, 'SELECTOR_MISSING', '当前商品页仍是旧版采集脚本，请刷新商品页一次后继续，以应用所选采集数量');
      return;
    }
    clearProbe();
    if (hello.shopId !== task.shopId || hello.itemId !== task.itemId ||
        identity.taskId !== task.taskId || !hello.ready) {
      if (identity.taskId && identity.taskId !== task.taskId) {
        await pauseTask(state, task, 'PAGE_MISMATCH', '页面商品 ID 与任务不一致');
      }
      return;
    }
    task.status = 'page_ready';
    await writeState(state);
    task.status = 'scraping';
    task.lastProgressAt = new Date().toISOString();
    await writeState(state);
    try {
      const ack = await chrome.tabs.sendMessage(tab.id, {
        action: 'BATCH_START', batchId: state.batchId, taskId: task.taskId,
        attemptId: task.attemptId, site: task.site, shopId: task.shopId, itemId: task.itemId, maxReviews: state.maxReviews
      });
      if (!ack?.accepted) {
        if (ack?.code === 'PAGE_BUSY' || /页面忙碌/.test(ack?.message || '')) {
          task.status = 'navigating';
          await writeState(state);
          scheduleProbe(state, task);
        } else if (ack?.code === 'PAGE_MISMATCH') {
          await pauseTask(state, task, 'PAGE_MISMATCH', '页面商品发生变化，请核对后继续');
        } else {
          await pauseTask(state, task, 'SELECTOR_MISSING', ack?.message || '页面未接受采集命令，请检查页面后继续');
        }
      }
    } catch (error) {
      await pauseTask(state, task, 'NAVIGATION_FAILED', `页面连接中断，请检查页面后继续：${String(error.message || error)}`);
    }
  }

  async function advance(state) {
    if (state.batchStatus !== 'running') return;
    const next = state.tasks.find(task => task.status === 'waiting');
    if (next) {
      await navigateTask(state, next);
      return;
    }
    const terminal = state.schemaVersion >= 2
      ? TERMINAL : ['completed', 'failed', 'unavailable', 'skipped', 'stopped'];
    if (state.tasks.every(task => terminal.includes(task.status))) {
      if (state.schemaVersion >= 2) await startWorkbook(state);
      else await startSummary(state);
    }
  }

  async function storeResult(state, task, result) {
    const cleaned = ShopeeBatch.normalizeProductResult(result);
    task.status = 'storing';
    task.pendingCounts = cleaned.counts;
    await writeState(state);
    try {
      await ShopeeBatchStore.put(state.batchId, task.taskId, task.attemptId, cleaned);
    } catch (error) {
      await failTask(state, task, 'RESULT_STORE_FAILED', String(error.message || error), true);
      return;
    }
    task.status = 'stored';
    task.resultAttemptId = task.attemptId;
    task.hasPartialResult = false;
    Object.assign(task, cleaned.counts);
    task.pendingCounts = null;
    task.storedAt = new Date().toISOString();
    state.activeTaskId = null;
    await writeState(state);
    await advance(state);
  }

  async function reconcileStored(state, task) {
    try {
      const record = await ShopeeBatchStore.get(state.batchId, task.taskId);
      if (record?.attemptId === task.attemptId && record.complete !== false) {
        task.status = 'stored';
        Object.assign(task, record.counts);
        task.pendingCounts = null;
        task.storedAt = record.savedAt;
      } else {
        task.status = 'waiting';
        task.pendingCounts = null;
      }
      state.activeTaskId = null;
      await writeState(state);
      await advance(state);
    } catch (error) {
      await pauseTask(state, task, 'RESULT_STORE_READ_FAILED', String(error.message || error));
    }
  }

  async function startWorkbook(state) {
    if (!state.tasks.every(task => TERMINAL.includes(task.status))) return;
    if (['exporting', 'completed'].includes(state.summary.status)) return;
    state.batchStatus = 'finalizing';
    state.summary.status = 'preparing';
    state.summary.errorCode = null;
    state.summary.errorMessage = null;
    await writeState(state);
    try {
      const basename = await exportFilename(state);
      const results = await ShopeeBatchStore.getBatch(state.batchId);
      for (const task of state.tasks) {
        if (!['stored', 'completed'].includes(task.status)) continue;
        const saved = results.get(task.taskId);
        if (saved?.attemptId === (task.resultAttemptId || task.attemptId) && saved.complete !== false) continue;
        errorFor(task, 'RESULT_MISSING', '本商品暂存结果不存在，请重试失败商品', true);
        task.status = 'failed';
        task.count1 = task.count2 = task.count3 = task.exportedReviewCount = 0;
      }
      await writeState(state);
      const workbook = ShopeeBatchXlsx.buildWorkbook(state, results);
      state.summary.status = 'exporting';
      state.summary.attemptId = newAttemptId();
      state.summary.exportCount = (state.summary.exportCount || 0) + 1;
      state.summary.expectedFilename = basename;
      state.summary.downloadStartedAt = new Date().toISOString();
      state.summary.downloadId = null;
      state.summary.warningCode = null;
      state.summary.warningMessage = null;
      await writeState(state);
      state.summary.downloadId = await ShopeeDownloads.download({
        url: ShopeeBatchXlsx.dataUrl(workbook),
        filename: state.summary.expectedFilename,
        conflictAction: 'uniquify', saveAs: false
      });
      await writeState(state);
      await reconcileDownload(state, state.summary, true);
    } catch (error) {
      state.summary.status = 'failed';
      state.summary.errorCode = 'WORKBOOK_EXPORT_FAILED';
      state.summary.errorMessage = String(error.message || error);
      state.batchStatus = 'summary_error';
      await writeState(state);
    }
  }

  async function beginDownload(state, task, result, counts) {
    task.status = 'exporting';
    task.pendingCounts = counts;
    task.downloadStartedAt = new Date().toISOString();
    task.downloadId = null;
    task.warningCode = null;
    task.warningMessage = null;
    await writeState(state);
    try {
      task.expectedFilename = await exportFilename(state);
      const workbook = ShopeeBatchXlsx.buildTableWorkbook(ShopeeBatch.productRows(result));
      await writeState(state);
      const downloadId = await ShopeeDownloads.download({
        url: ShopeeBatchXlsx.dataUrl(workbook),
        filename: task.expectedFilename,
        conflictAction: 'uniquify',
        saveAs: false
      });
      task.downloadId = downloadId;
      await writeState(state);
      await reconcileDownload(state, task, false);
    } catch (error) {
      await failTask(state, task, 'DOWNLOAD_START_FAILED', String(error.message || error), true);
    }
  }

  async function startSummary(state) {
    if (!state.tasks.every(task => ['completed', 'failed', 'unavailable', 'skipped', 'stopped'].includes(task.status))) return;
    if (state.summary.status === 'exporting' || state.summary.status === 'completed') return;
    state.batchStatus = 'finalizing';
    state.summary.status = 'exporting';
    state.summary.attemptId = newAttemptId();
    state.summary.exportCount = (state.summary.exportCount || 0) + 1;
    state.summary.downloadStartedAt = new Date().toISOString();
    state.summary.downloadId = null;
    state.summary.errorCode = null;
    state.summary.warningCode = null;
    state.summary.warningMessage = null;
    await writeState(state);
    try {
      state.summary.expectedFilename = (await exportFilename(state)).replace(/\.xlsx$/, '_汇总.xlsx');
      const workbook = ShopeeBatchXlsx.buildTableWorkbook(ShopeeBatch.summaryRows(state), '批次汇总', [0]);
      await writeState(state);
      state.summary.downloadId = await ShopeeDownloads.download({
        url: ShopeeBatchXlsx.dataUrl(workbook),
        filename: state.summary.expectedFilename,
        conflictAction: 'uniquify',
        saveAs: false
      });
      await writeState(state);
      await reconcileDownload(state, state.summary, true);
    } catch (error) {
      state.summary.status = 'failed';
      state.summary.errorCode = 'DOWNLOAD_START_FAILED';
      state.summary.errorMessage = String(error.message || error);
      state.batchStatus = 'summary_error';
      await writeState(state);
    }
  }

  async function findDownload(record) {
    if (Number.isInteger(record.downloadId)) {
      const items = await chrome.downloads.search({ id: record.downloadId });
      if (items.length !== 1) return null;
      return items[0].byExtensionId && items[0].byExtensionId !== chrome.runtime.id
        ? 'ambiguous' : items[0];
    }
    if (!record.expectedFilename) return null;
    const filename = record.expectedFilename.split('/').pop();
    const startedAt = new Date(record.downloadStartedAt).getTime() - 2000;
    const exactItems = await chrome.downloads.search({ query: [filename], limit: 30 });
    let matches = exactItems.filter(item => item.byExtensionId === chrome.runtime.id &&
      filenameMatchesExpected(item.filename, record.expectedFilename) &&
      new Date(item.startTime).getTime() >= startedAt);
    // A different extension may replace the requested filename. Recover by origin and time
    // if the worker stopped after download() began but before its ID was persisted.
    if (!matches.length) {
      const recent = await chrome.downloads.search({
        startedAfter: new Date(startedAt).toISOString(), limit: 100
      });
      const mime = record.expectedFilename.endsWith('.xlsx')
        ? 'data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;'
        : 'data:text/csv;';
      matches = recent.filter(item => item.byExtensionId === chrome.runtime.id &&
        String(item.url || '').startsWith(mime) &&
        new Date(item.startTime).getTime() >= startedAt);
    }
    if (matches.length > 1) return 'ambiguous';
    return matches[0] || null;
  }

  function filenameMatchesExpected(actualFilename, expectedFilename) {
    const actual = String(actualFilename || '').replace(/\\/g, '/');
    const expected = String(expectedFilename || '');
    const slash = expected.lastIndexOf('/');
    const directory = expected.slice(0, slash + 1);
    const basename = expected.slice(slash + 1);
    const dot = basename.lastIndexOf('.');
    const stem = basename.slice(0, dot);
    const extension = basename.slice(dot);
    const actualBase = actual.slice(actual.lastIndexOf('/') + 1);
    return actual.includes(`/${directory}`) &&
      (actualBase === basename ||
       new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(\\d+\\)${extension.replace('.', '\\.')}$`).test(actualBase));
  }

  function normalizedDownloadedPath(filename) {
    return String(filename || '').replace(/\\/g, '/').toLowerCase();
  }

  async function reconcileDownload(state, record, isSummary) {
    if (record.status !== 'exporting') return;
    let item;
    try { item = await findDownload(record); } catch (_) { return; }
    if (item === 'ambiguous') {
      await unknownDownload(state, record, isSummary);
      return;
    }
    if (!item) {
      const elapsed = Date.now() - new Date(record.downloadStartedAt).getTime();
      if (elapsed > DOWNLOAD_LOOKUP_TIMEOUT) await unknownDownload(state, record, isSummary);
      return;
    }
    if (record.downloadId == null) {
      record.downloadId = item.id;
      await writeState(state);
    }
    if (item.state === 'complete') {
      const collision = state.tasks.find(task => task !== record && task.status === 'completed' &&
        task.filename && normalizedDownloadedPath(task.filename) === normalizedDownloadedPath(item.filename));
      if (collision) {
        const message = `下载文件与商品 ${collision.shopId}.${collision.itemId} 使用同一路径，可能已覆盖旧数据；请检查下载设置`;
        errorFor(collision, 'DOWNLOAD_FILE_OVERWRITTEN', message, true);
        collision.status = 'failed';
        if (isSummary) {
          record.status = 'failed';
          record.errorCode = 'DOWNLOAD_FILENAME_COLLISION';
          record.errorMessage = message;
          state.batchStatus = 'summary_error';
          await writeState(state);
        } else {
          await pauseTask(state, record, 'DOWNLOAD_FILENAME_COLLISION', message);
        }
        return;
      }
      record.warningCode = filenameMatchesExpected(item.filename, record.expectedFilename)
        ? null : 'DOWNLOAD_FILENAME_CHANGED';
      record.warningMessage = record.warningCode
        ? `浏览器更改了下载文件名；请按实际文件名核对 ${record.expectedFilename.endsWith('.xlsx') ? 'Excel 工作簿' : 'CSV'}，并检查下载设置或其他扩展`
        : null;
      record.errorCode = null;
      record.errorMessage = null;
      if (isSummary) {
        record.status = 'completed';
        record.filename = item.filename;
        if (state.schemaVersion >= 2) {
          for (const task of state.tasks) {
            if (task.status === 'stored') {
              task.status = 'completed';
              task.finishedAt = new Date().toISOString();
            }
          }
        }
        state.batchStatus = state.stopRequested ? 'finished_stopped' : state.tasks.some(task =>
          ['failed', 'unavailable', 'skipped', 'stopped'].includes(task.status)) ? 'finished_with_errors' : 'finished';
        await writeState(state);
        await clearAlarmIfDone(state);
      } else {
        record.status = 'completed';
        record.filename = item.filename;
        Object.assign(record, record.pendingCounts || {});
        record.pendingCounts = null;
        record.finishedAt = new Date().toISOString();
        state.activeTaskId = null;
        await writeState(state);
        await advance(state);
      }
    } else if (item.state === 'interrupted') {
      if (isSummary) {
        record.status = 'failed';
        record.errorCode = 'DOWNLOAD_INTERRUPTED';
        record.errorMessage = item.error || '汇总下载中断';
        state.batchStatus = 'summary_error';
        await writeState(state);
      } else {
        await failTask(state, record, 'DOWNLOAD_INTERRUPTED', item.error || '下载中断', true);
      }
    }
  }

  async function unknownDownload(state, record, isSummary) {
    if (isSummary) {
      record.status = 'failed';
      record.errorCode = 'DOWNLOAD_UNKNOWN';
      state.batchStatus = 'summary_error';
      await writeState(state);
    } else {
      await pauseTask(state, record, 'DOWNLOAD_UNKNOWN', '无法确认下载结果，请检查浏览器下载记录');
    }
  }

  async function handleResult(message, sender) {
    const state = await readState();
    const task = currentTask(state);
    if (!task || state.batchStatus !== 'running' || task.status !== 'scraping' ||
        message.batchId !== state.batchId || message.taskId !== task.taskId ||
        message.attemptId !== task.attemptId || sender.tab?.id !== state.workTabId) return;
    const result = message.result || {};
    if (result.status !== 'success') {
      const code = result.errorCode || 'UNKNOWN_ERROR';
      if (state.schemaVersion >= 2) {
        try { await persistPartial(state, task, result); }
        catch (error) {
          errorFor(task, 'RESULT_STORE_FAILED', `采集结果未能保存：${error.message || error}`);
          task.status = 'paused'; state.batchStatus = 'paused'; state.pauseReason = 'RESULT_STORE_FAILED';
          await writeState(state);
          return;
        }
      }
      task.lastResultUrl = String(result.url || sender.url || '').slice(0, 1000);
      if (['CAPTCHA_REQUIRED', 'LOGIN_REQUIRED', 'PAGE_MISMATCH', 'RESULT_STORE_FAILED'].includes(code)) {
        await pauseTask(state, task, code, result.message || code);
      } else {
        await failTask(state, task, code, result.message || code, !['UNKNOWN_ERROR', 'PRODUCT_UNAVAILABLE'].includes(code));
      }
      return;
    }
    const actual = ShopeeBatch.parseProductUrl(result.url || '');
    if (actual.taskId !== task.taskId) {
      await pauseTask(state, task, 'PAGE_MISMATCH', '采集结果的商品 ID 不一致');
      return;
    }
    if (!Array.isArray(result.reviews) || result.reviews.length > state.maxReviews ||
        (result.maxReviews !== undefined && result.maxReviews !== state.maxReviews) ||
        (state.maxReviews > ShopeeSites.DEFAULT_REVIEW_LIMIT && result.maxReviews === undefined)) {
      await failTask(state, task, 'UNKNOWN_ERROR', '评价结果格式或数量不正确');
      return;
    }
    task.descriptionStatus = result.description ? 'completed' : 'missing';
    task.collectionWarning = Array.isArray(result.warnings)
      ? result.warnings.slice(0, 6).map(warning => String(warning)).join('；').slice(0, 600)
      : null;
    if (state.schemaVersion >= 2) {
      await storeResult(state, task, result);
    } else {
      const output = ShopeeBatch.buildProductCsv(result);
      await beginDownload(state, task, result, output.counts);
    }
  }

  async function handleProgress(message, sender) {
    const state = await readState();
    const task = currentTask(state);
    if (!task || state.batchStatus !== 'running' || task.status !== 'scraping' ||
        message.batchId !== state.batchId || message.taskId !== task.taskId ||
        message.attemptId !== task.attemptId || sender.tab?.id !== state.workTabId) return;
    task.lastProgressAt = new Date().toISOString();
    task.progressMessage = String(message.message || '').slice(0, 120);
    task.collectedCount = Math.max(0, Math.min(state.maxReviews, Number(message.count) || 0));
    await writeState(state);
  }

  async function recoverOnStartup() {
    const state = await readState();
    if (!state) return;
    if (state.snapshotExport?.status === 'exporting') { await ensureAlarm(); await reconcileSnapshot(state); }
    if (['running', 'finalizing', 'paused', 'summary_error'].includes(state.batchStatus)) await ensureAlarm();
    const task = currentTask(state);
    if (state.schemaVersion >= 2 && task?.status === 'storing') {
      await reconcileStored(state, task);
      return;
    }
    if (task?.status === 'exporting') {
      await reconcileDownload(state, task, false);
      return;
    }
    if (state.summary.status === 'exporting') {
      await reconcileDownload(state, state.summary, true);
      return;
    }
    if (state.schemaVersion >= 2 && state.summary.status === 'preparing') {
      await startWorkbook(state);
      return;
    }
    if (state.batchStatus === 'running') {
      if (task && ['navigating', 'page_ready', 'scraping'].includes(task.status)) {
        await navigateTask(state, task, true);
        return;
      }
      await advance(state);
    }
  }

  async function watchdog() {
    const state = await readState();
    if (!state) return;
    if (state.snapshotExport?.status === 'exporting') await reconcileSnapshot(state);
    const task = currentTask(state);
    if (state.schemaVersion >= 2 && task?.status === 'storing') {
      await reconcileStored(state, task);
      return;
    }
    if (task?.status === 'exporting') {
      await reconcileDownload(state, task, false);
      return;
    }
    if (state.summary.status === 'exporting') {
      await reconcileDownload(state, state.summary, true);
      return;
    }
    if (state.schemaVersion >= 2 && state.summary.status === 'preparing') {
      await startWorkbook(state);
      return;
    }
    if (state.batchStatus !== 'running') return;
    if (!task) {
      await advance(state);
    } else if (task.status === 'navigating') {
      await checkNavigation(state, task);
    } else if (task.status === 'scraping' &&
               Date.now() - new Date(task.lastProgressAt).getTime() > SCRAPING_IDLE_TIMEOUT) {
      await failTask(state, task, 'PAGE_TIMEOUT', '采集长时间没有进度', true);
    }
  }

  async function command(message) {
    if (message.action === 'BATCH_GET_STATE') return { ok: true, state: await readState() };
    if (message.action === 'BATCH_CREATE') {
      const existing = await readState();
      if (existing && !FINISHED.includes(existing.batchStatus)) {
        return { ok: false, error: '已有未结束批次，请先完成或恢复' };
      }
      const parsed = ShopeeBatch.parseInput(message.input);
      if (!parsed.tasks.length) return { ok: false, error: `没有有效商品链接，支持：${ShopeeSites.SITE_NAMES}` };
      const maxReviews = ShopeeSites.reviewLimit(message.maxReviews);
      if (message.maxReviews !== undefined &&
          (!['number', 'string'].includes(typeof message.maxReviews) || Number(message.maxReviews) !== maxReviews)) {
        return { ok: false, error: '采集数量请选择 50、75、100、150 或 200 条' };
      }
      const productName = ShopeeBatch.chineseProductName(message.productName);
      await chrome.storage.local.set({ shopeeExportProductName: productName });
      const batchId = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}_${Math.random().toString(36).slice(2, 6)}`;
      const state = {
        schemaVersion: 2, batchId, productName, maxReviews, batchStatus: 'running', workTabId: null,
        activeTaskId: null, pauseReason: null,
        summary: { status: 'waiting', downloadId: null, filename: null },
        tasks: parsed.tasks.map(product => ({ ...product, status: 'waiting', descriptionStatus: 'waiting',
          count1: 0, count2: 0, count3: 0, exportedReviewCount: 0, retryCount: 0,
          attemptId: null, downloadId: null, expectedFilename: null, errorCode: null,
          startedAt: null, finishedAt: null }))
      };
      await writeState(state);
      await ensureAlarm();
      await advance(state);
      return { ok: true, state, inputStats: parsed };
    }
    const state = await readState();
    if (!state) return { ok: false, error: '没有批量任务' };
    if (['BATCH_RESUME', 'BATCH_RETRY_FAILED', 'BATCH_RETRY_SUMMARY', 'BATCH_EXPORT_PARTIAL'].includes(message.action) &&
        message.productName !== undefined) {
      state.productName = ShopeeBatch.chineseProductName(message.productName);
      await chrome.storage.local.set({ shopeeExportProductName: state.productName });
    }
    const task = currentTask(state);
    if (message.action === 'BATCH_EXPORT_PARTIAL') return exportSnapshot(state);
    if (message.action === 'BATCH_SKIP') {
      if (!['running', 'paused'].includes(state.batchStatus) || !task ||
          !['navigating', 'page_ready', 'scraping', 'paused'].includes(task.status)) return { ok: false, error: '当前没有可跳过的商品' };
      if (message.taskId !== task.taskId || message.attemptId !== task.attemptId) return { ok: false, error: '当前商品已变化，请核对后再跳过' };
      await sendCancel(state, task);
      task.status = 'skipped';
      task.errorCode = null;
      task.errorMessage = '用户手动跳过';
      task.finishedAt = new Date().toISOString();
      state.activeTaskId = null;
      state.pauseReason = null;
      state.batchStatus = 'running';
      await writeState(state);
      await ensureAlarm();
      await advance(state);
      return { ok: true, state };
    }
    if (message.action === 'BATCH_STOP') {
      if (!['running', 'paused'].includes(state.batchStatus)) return { ok: false, error: '当前批次已结束或正在导出' };
      await sendCancel(state, task);
      for (const item of state.tasks) {
        if (!TERMINAL.includes(item.status)) { item.status = 'stopped'; item.errorMessage = '用户结束批次，未完成采集'; }
      }
      state.activeTaskId = null;
      state.pauseReason = null;
      state.stopRequested = true;
      state.batchStatus = 'running';
      await writeState(state);
      await advance(state);
      return { ok: true, state };
    }
    if (message.action === 'BATCH_PAUSE') {
      if (state.batchStatus !== 'running') return { ok: false, error: '当前批次未运行' };
      state.batchStatus = 'paused';
      state.pauseReason = 'USER_PAUSED';
      if (task && task.status !== 'exporting') task.status = 'paused';
      await writeState(state);
      if (task && task.status === 'paused') await sendCancel(state, task);
      return { ok: true, state };
    }
    if (message.action === 'BATCH_RESUME') {
      if (state.batchStatus !== 'paused') return { ok: false, error: '当前批次未暂停' };
      if (task && task.status === 'paused') {
        const downloadCheckpoint = task.errorStage === 'exporting' &&
          ['DOWNLOAD_FILENAME_MISMATCH', 'DOWNLOAD_UNKNOWN'].includes(task.errorCode) &&
          task.pendingCounts && task.expectedFilename;
        if (downloadCheckpoint) {
          task.status = 'exporting';
        }
      }
      state.batchStatus = 'running';
      state.pauseReason = null;
      await writeState(state);
      await ensureAlarm();
      if (task?.status === 'exporting') await reconcileDownload(state, task, false);
      else if (task?.status === 'paused') await navigateTask(state, task, true);
      else await advance(state);
      return { ok: true, state };
    }
    if (message.action === 'BATCH_RETRY_FAILED') {
      if (!FINISHED.includes(state.batchStatus)) {
        return { ok: false, error: '请等待当前批次结束后再重试失败商品' };
      }
      const failed = state.tasks.filter(item => ['failed', 'unavailable'].includes(item.status));
      if (!failed.length) return { ok: false, error: '没有失败商品' };
      for (const item of failed) {
        item.status = 'waiting';
        item.retryCount = 0;
        item.errorCode = null;
        item.errorMessage = null;
      }
      state.summary = { status: 'waiting', downloadId: null, filename: null,
        exportCount: state.summary.exportCount || 0 };
      state.batchStatus = 'running';
      state.stopRequested = false;
      state.activeTaskId = null;
      await writeState(state);
      await ensureAlarm();
      await advance(state);
      return { ok: true, state };
    }
    if (message.action === 'BATCH_RETRY_SUMMARY') {
      if (!['summary_error', ...FINISHED].includes(state.batchStatus)) {
        return { ok: false, error: '请等待批次结束后再下载工作簿' };
      }
      state.summary.status = 'waiting';
      if (state.schemaVersion >= 2) await startWorkbook(state);
      else await startSummary(state);
      return { ok: true, state };
    }
    return { ok: false, error: '未知操作' };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message?.action?.startsWith('BATCH_')) return false;
    if (message.action === 'BATCH_CHECKPOINT') {
      serial(() => handleCheckpoint(message, sender)).then(sendResponse).catch(error => sendResponse({ ok: false, error: String(error.message || error) }));
      return true;
    }
    if (['BATCH_PROGRESS', 'BATCH_RESULT'].includes(message.action)) {
      serial(() => message.action === 'BATCH_PROGRESS'
        ? handleProgress(message, sender) : handleResult(message, sender)).catch(console.error);
      return false;
    }
    serial(() => command(message)).then(sendResponse).catch(error => {
      sendResponse({ ok: false, error: String(error.message || error) });
    });
    return true;
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status !== 'complete' && !changeInfo.url) return;
    serial(async () => {
      const state = await readState();
      const task = currentTask(state);
      if (!task || state.workTabId !== tabId || state.batchStatus !== 'running') return;
      if (task.status === 'navigating') {
        await checkNavigation(state, task);
      } else if (task.status === 'scraping' &&
                 (changeInfo.status === 'complete' || changeInfo.url)) {
        const tab = await chrome.tabs.get(tabId);
        const identity = ShopeeBatch.parseProductUrl(tab.url || '');
        if (identity.taskId !== task.taskId) {
          if (identity.taskId || !/^https:\/\/(?:www\.)?shopee\./i.test(tab.url || '')) {
            await pauseTask(state, task, 'PAGE_MISMATCH', '工作标签页离开当前商品');
          } else {
            task.status = 'navigating';
            task.startedAt = new Date().toISOString();
            await writeState(state);
            await checkNavigation(state, task);
          }
        }
      }
    }).catch(console.error);
  });

  chrome.tabs.onRemoved.addListener(tabId => {
    serial(async () => {
      const state = await readState();
      if (!state || state.workTabId !== tabId) return;
      state.workTabId = null;
      const task = currentTask(state);
      if (task && ['navigating', 'page_ready', 'scraping'].includes(task.status)) {
        await pauseTask(state, task, 'TAB_CLOSED', '工作标签页已关闭');
      } else {
        await writeState(state);
      }
    }).catch(console.error);
  });

  chrome.downloads.onChanged.addListener(delta => {
    if (!delta.state) return;
    serial(async () => {
      const state = await readState();
      if (!state) return;
      if (state.snapshotExport?.status === 'exporting' && state.snapshotExport.downloadId === delta.id) {
        await reconcileSnapshot(state);
        return;
      }
      const task = currentTask(state);
      if (task?.status === 'exporting' && task.downloadId === delta.id) {
        await reconcileDownload(state, task, false);
      } else if (state.summary.status === 'exporting' && state.summary.downloadId === delta.id) {
        await reconcileDownload(state, state.summary, true);
      }
    }).catch(console.error);
  });

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM) serial(watchdog).catch(console.error);
  });
  chrome.runtime.onStartup.addListener(() => serial(recoverOnStartup).catch(console.error));
  chrome.runtime.onInstalled.addListener(() => serial(recoverOnStartup).catch(console.error));
})();
