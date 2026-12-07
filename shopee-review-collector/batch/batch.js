(function() {
  'use strict';

  const elements = Object.fromEntries([
    'productName', 'urls', 'inputStats', 'invalidRows', 'startBtn', 'pauseBtn', 'resumeBtn',
    'retryFailedBtn', 'retrySummaryBtn', 'notice', 'batchBadge', 'progressLabel',
    'progressFill', 'currentTask', 'taskRows', 'summaryStatus', 'snapshotStatus',
    'skipBtn', 'exportPartialBtn', 'stopBtn', 'reviewLimitMinus', 'reviewLimitPlus',
    'reviewLimitValue', 'reviewLimitHint'
  ].map(id => [id, document.getElementById(id)]));
  const labels = {
    waiting: '等待', navigating: '打开页面', page_ready: '页面就绪', scraping: '采集中',
    storing: '保存结果', stored: '待导出', exporting: '下载中', completed: '完成',
    failed: '失败', unavailable: '商品失效', skipped: '手动跳过', stopped: '未采集（已结束）',
    paused: '已暂停', running: '运行中', finalizing: '生成工作簿',
    finished: '全部完成', finished_with_errors: '部分未完成', finished_stopped: '已结束', summary_error: '导出失败'
  };
  const finished = ['finished', 'finished_with_errors', 'finished_stopped'];
  let state = null;
  let busy = false;
  let selectedMaxReviews = ShopeeSites.DEFAULT_REVIEW_LIMIT;
  let limitBatchId = null;

  function renderReviewLimit() {
    const locked = Boolean(state && !finished.includes(state.batchStatus));
    if (state && state.batchId !== limitBatchId) {
      selectedMaxReviews = ShopeeSites.reviewLimit(state.maxReviews);
      limitBatchId = state.batchId;
    }
    if (locked) selectedMaxReviews = ShopeeSites.reviewLimit(state.maxReviews);
    const index = ShopeeSites.REVIEW_LIMITS.indexOf(selectedMaxReviews);
    elements.reviewLimitValue.textContent = `${selectedMaxReviews} 条`;
    elements.reviewLimitMinus.disabled = busy || locked || index <= 0;
    elements.reviewLimitPlus.disabled = busy || locked || index >= ShopeeSites.REVIEW_LIMITS.length - 1;
    elements.reviewLimitHint.textContent = locked
      ? `本批每件商品上限 ${selectedMaxReviews} 条，暂停继续及重试沿用此设置。`
      : state ? `可为下一批调整数量；重试原批次仍按每件 ${ShopeeSites.reviewLimit(state.maxReviews)} 条采集。`
      : '开始前可调整；批次开始后数量固定，暂停继续及重试沿用本批设置。';
  }

  function changeReviewLimit(direction) {
    if (busy || (state && !finished.includes(state.batchStatus))) return;
    const index = ShopeeSites.REVIEW_LIMITS.indexOf(selectedMaxReviews);
    selectedMaxReviews = ShopeeSites.REVIEW_LIMITS[Math.max(0, Math.min(ShopeeSites.REVIEW_LIMITS.length - 1, index + direction))];
    renderReviewLimit();
  }

  function showNotice(message) {
    elements.notice.textContent = message || '';
  }

  function renderInput() {
    const parsed = ShopeeBatch.parseInput(elements.urls.value);
    let hasProductName = false;
    try { ShopeeBatch.chineseProductName(elements.productName.value); hasProductName = true; } catch (_) {}
    const siteCounts = Object.values(ShopeeSites.SITES).map(site =>
      `${site.name.replace(/站$/, '')} ${parsed.tasks.filter(task => task.site === site.code).length}`).join('／');
    elements.inputStats.textContent = `输入 ${parsed.inputCount} · 重复 ${parsed.duplicateCount} · 无效 ${parsed.invalid.length} · 有效 ${parsed.tasks.length}（${siteCounts}）`;
    elements.invalidRows.hidden = parsed.invalid.length === 0;
    elements.invalidRows.textContent = parsed.invalid.slice(0, 20).map(row =>
      `第 ${row.line} 行：${row.errorCode === 'UNSUPPORTED_HOST' ? '非支持站点的 HTTPS 商品链接（印尼／菲律宾／马来西亚／越南／泰国）' : '无法识别商品 ID（短链接请先打开并复制完整地址）'} — ${row.value}`
    ).join('\n') + (parsed.invalid.length > 20 ? `\n另有 ${parsed.invalid.length - 20} 行未显示` : '');
    elements.startBtn.disabled = busy || !hasProductName || parsed.tasks.length === 0 ||
      Boolean(state && !finished.includes(state.batchStatus));
  }

  function addCell(row, value, className) {
    const cell = document.createElement('td');
    cell.textContent = value;
    if (className) cell.className = className;
    row.appendChild(cell);
    return cell;
  }

  function renderState() {
    renderReviewLimit();
    const namingLocked = state?.productName && ![...finished, 'summary_error'].includes(state.batchStatus);
    if (namingLocked) elements.productName.value = state.productName;
    else if (!elements.productName.value && state?.productName) elements.productName.value = state.productName;
    elements.productName.disabled = busy || Boolean(namingLocked);
    renderInput();
    elements.pauseBtn.disabled = busy || state?.batchStatus !== 'running';
    elements.resumeBtn.disabled = busy || state?.batchStatus !== 'paused';
    elements.retryFailedBtn.disabled = busy || !finished.includes(state?.batchStatus) ||
      !state?.tasks.some(task => ['failed', 'unavailable'].includes(task.status));
    elements.retrySummaryBtn.disabled = busy || !['summary_error', ...finished].includes(state?.batchStatus);
    const active = state?.tasks.find(task => task.taskId === state.activeTaskId);
    elements.skipBtn.disabled = busy || !['running', 'paused'].includes(state?.batchStatus) ||
      !active || !['navigating', 'page_ready', 'scraping', 'paused'].includes(active.status);
    elements.stopBtn.disabled = busy || !['running', 'paused'].includes(state?.batchStatus);
    elements.exportPartialBtn.disabled = busy || !state || state.schemaVersion < 2 ||
      state.snapshotExport?.status === 'exporting' || !state.tasks.some(task =>
        ['stored', 'completed'].includes(task.status) || task.hasPartialResult);
    const snapshot = state?.snapshotExport;
    elements.snapshotStatus.textContent = snapshot?.status === 'completed'
      ? `已采集结果已下载：${snapshot.filename}${snapshot.warningMessage ? `；${snapshot.warningMessage}` : ''}`
      : snapshot?.status === 'exporting' ? '正在下载已采集结果，采集进度不受影响…'
      : snapshot?.status === 'failed' ? `已采集结果导出失败：${snapshot.errorMessage || ''}` : '';
    elements.taskRows.replaceChildren();
    if (!state) {
      elements.batchBadge.textContent = '未开始';
      elements.progressLabel.textContent = '尚无批次';
      elements.progressFill.style.width = '0%';
      elements.currentTask.textContent = '粘贴链接后开始';
      elements.summaryStatus.textContent = '';
      const row = document.createElement('tr');
      addCell(row, '暂无任务', 'empty').colSpan = 8;
      elements.taskRows.appendChild(row);
      return;
    }
    const done = state.tasks.filter(task => ['stored', 'completed', 'failed', 'unavailable', 'skipped', 'stopped'].includes(task.status)).length;
    elements.batchBadge.textContent = state.schemaVersion < 2 && state.batchStatus === 'finalizing'
      ? '生成汇总' : labels[state.batchStatus] || state.batchStatus;
    elements.progressLabel.textContent = `${done} / ${state.tasks.length} 件 · 每件上限 ${ShopeeSites.reviewLimit(state.maxReviews)} 条 · 批次 ${state.batchId}`;
    elements.progressFill.style.width = `${Math.round(done / state.tasks.length * 100)}%`;
    elements.currentTask.textContent = active
      ? `当前：${ShopeeSites.siteName(active.site)} · ${active.shopId}.${active.itemId} · ${labels[active.status] || active.status}${active.progressMessage ? ` · ${active.progressMessage}` : ''}`
      : state.batchStatus === 'paused' ? `已暂停：${state.pauseReason || '用户暂停'}` : '暂无正在采集的商品';
    for (const task of state.tasks) {
      const row = document.createElement('tr');
      addCell(row, ShopeeSites.siteName(task.site));
      const identity = addCell(row, '');
      const link = document.createElement('a');
      link.href = task.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = `${task.shopId}.${task.itemId}`;
      identity.appendChild(link);
      addCell(row, ShopeeBatch.taskStatusText(task), `status ${task.status}`);
      const known = ['stored', 'completed'].includes(task.status) || task.hasPartialResult;
      addCell(row, known ? task.count1 ?? 0 : '—');
      addCell(row, known ? task.count2 ?? 0 : '—');
      addCell(row, known ? task.count3 ?? 0 : '—');
      addCell(row, known ? task.exportedReviewCount ?? 0 : '—');
      const detail = task.errorCode
        ? `${task.errorCode}${task.errorMessage ? `：${task.errorMessage}` : ''}`
        : [task.filename || (task.status === 'stored' ? '结果已保存，等待工作簿下载' : task.progressMessage || ''),
          task.warningCode ? `${task.warningCode}：${task.warningMessage || ''}` : '',
          task.collectionWarning || ''].filter(Boolean).join('；');
      addCell(row, detail, 'detail');
      elements.taskRows.appendChild(row);
    }
    const summary = state.summary;
    const workbook = state.schemaVersion >= 2;
    elements.retrySummaryBtn.textContent = `${state.batchStatus === 'summary_error' ? '重试下载' : '重新下载'}${workbook ? '工作簿' : '汇总'}`;
    elements.summaryStatus.textContent = summary.status === 'completed'
      ? `${workbook ? '工作簿' : '汇总'}已下载：${summary.filename}${summary.warningCode ? `；${summary.warningMessage}` : ''}`
      : summary.status === 'preparing' ? '正在生成 Excel 工作簿…'
      : summary.status === 'exporting' ? `正在下载${workbook ? ' Excel 工作簿' : ' Excel 汇总'}…`
      : summary.status === 'failed' ? `导出失败：${summary.errorCode || ''} ${summary.errorMessage || ''}`
      : `批次结束后将自动下载${workbook ? '一个 Excel 工作簿' : ' Excel 汇总'}`;
  }

  async function refresh() {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'BATCH_GET_STATE' });
      if (!response?.ok) throw new Error(response?.error || '无法读取任务状态');
      state = response.state;
      renderState();
    } catch (error) {
      showNotice(`读取失败：${error.message || error}`);
    }
  }

  async function run(action, extra = {}) {
    if (busy) return;
    busy = true;
    renderState();
    showNotice('');
    try {
      const response = await chrome.runtime.sendMessage({ action, ...extra });
      if (!response?.ok) throw new Error(response?.error || '操作失败');
      state = response.state;
      renderState();
    } catch (error) {
      showNotice(error.message || String(error));
    } finally {
      busy = false;
      renderState();
    }
  }

  elements.urls.addEventListener('input', renderInput);
  elements.productName.addEventListener('input', renderInput);
  elements.productName.addEventListener('change', () => {
    chrome.storage.local.set({ shopeeExportProductName: elements.productName.value.trim() }).catch(() => {});
  });
  elements.reviewLimitMinus.addEventListener('click', () => changeReviewLimit(-1));
  elements.reviewLimitPlus.addEventListener('click', () => changeReviewLimit(1));
  elements.startBtn.addEventListener('click', () => run('BATCH_CREATE', { input: elements.urls.value, productName: elements.productName.value, maxReviews: selectedMaxReviews }));
  elements.pauseBtn.addEventListener('click', () => run('BATCH_PAUSE'));
  elements.resumeBtn.addEventListener('click', () => run('BATCH_RESUME', { productName: elements.productName.value }));
  elements.skipBtn.addEventListener('click', () => {
    const active = state?.tasks.find(task => task.taskId === state.activeTaskId);
    run('BATCH_SKIP', { taskId: active?.taskId, attemptId: active?.attemptId });
  });
  elements.exportPartialBtn.addEventListener('click', () => run('BATCH_EXPORT_PARTIAL', { productName: elements.productName.value }));
  elements.stopBtn.addEventListener('click', () => run('BATCH_STOP'));
  elements.retryFailedBtn.addEventListener('click', () => run('BATCH_RETRY_FAILED', { productName: elements.productName.value }));
  elements.retrySummaryBtn.addEventListener('click', () => run('BATCH_RETRY_SUMMARY', { productName: elements.productName.value }));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.batchV1State) {
      state = changes.batchV1State.newValue || null;
      renderState();
    }
  });
  chrome.storage.local.get('shopeeExportProductName').then(stored => {
    if (!elements.productName.value) elements.productName.value = stored.shopeeExportProductName || '';
  }).catch(() => {}).finally(refresh);
})();
