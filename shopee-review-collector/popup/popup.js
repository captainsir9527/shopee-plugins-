// Shopee Review Collector - Popup Script

document.addEventListener('DOMContentLoaded', function() {
  const startBtn = document.getElementById('startBtn');
  const exportBtn = document.getElementById('exportBtn');
  const batchBtn = document.getElementById('batchBtn');
  const statusEl = document.getElementById('status');
  const countEl = document.getElementById('count');
  const progressEl = document.getElementById('progress');
  const progressTextEl = document.getElementById('progressText');
  const messageEl = document.getElementById('message');
  const productNameEl = document.getElementById('productName');
  const reviewLimitMinus = document.getElementById('reviewLimitMinus');
  const reviewLimitPlus = document.getElementById('reviewLimitPlus');
  const reviewLimitValue = document.getElementById('reviewLimitValue');

  let collectionResult = null;
  let activeTabId = null;
  let selectedMaxReviews = ShopeeSites.DEFAULT_REVIEW_LIMIT;
  let progressLimit = selectedMaxReviews;
  let collecting = false;
  let restoring = true;
  let collectionGeneration = 0;

  function renderReviewLimit() {
    const index = ShopeeSites.REVIEW_LIMITS.indexOf(selectedMaxReviews);
    reviewLimitValue.textContent = `${selectedMaxReviews} 条`;
    reviewLimitMinus.disabled = restoring || collecting || index <= 0;
    reviewLimitPlus.disabled = restoring || collecting || index >= ShopeeSites.REVIEW_LIMITS.length - 1;
  }

  function changeReviewLimit(direction) {
    if (restoring || collecting) return;
    const index = ShopeeSites.REVIEW_LIMITS.indexOf(selectedMaxReviews);
    selectedMaxReviews = ShopeeSites.REVIEW_LIMITS[Math.max(0, Math.min(ShopeeSites.REVIEW_LIMITS.length - 1, index + direction))];
    renderReviewLimit();
    if (!collectionResult) updateUI('就绪', '点击开始按钮采集当前页面的差评', 0, selectedMaxReviews);
  }
  reviewLimitMinus.addEventListener('click', () => changeReviewLimit(-1));
  reviewLimitPlus.addEventListener('click', () => changeReviewLimit(1));
  startBtn.disabled = true;
  renderReviewLimit();
  chrome.storage.local.get('shopeeExportProductName').then(stored => {
    if (!productNameEl.value) productNameEl.value = stored.shopeeExportProductName || '';
  }).catch(() => {});
  productNameEl.addEventListener('change', () => {
    chrome.storage.local.set({ shopeeExportProductName: productNameEl.value.trim() }).catch(() => {});
  });

  batchBtn.addEventListener('click', async function() {
    await chrome.tabs.create({ url: chrome.runtime.getURL('batch/batch.html') });
    window.close();
  });


  function updateUI(status, message, count = 0, total = progressLimit) {
    total = ShopeeSites.reviewLimit(total);
    progressLimit = total;
    console.log(`[Popup] ${status}: ${message} (${count}/${total})`);
    
    statusEl.textContent = status;
    statusEl.className = 'value';
    
    if (status === '采集中') {
      statusEl.classList.add('collecting');
      statusEl.style.color = '#ffc107';
    } else if (status === '出错') {
      statusEl.classList.add('error');
      statusEl.style.color = '#dc3545';
    } else if (status === '完成') {
      statusEl.style.color = '#28a745';
    } else {
      statusEl.style.color = '#333';
    }

    countEl.textContent = `${count} / ${total}`;
    
    const percent = Math.min(100, Math.round((count / total) * 100));
    progressEl.style.width = `${percent}%`;
    progressTextEl.textContent = `${percent}%`;

    messageEl.textContent = message;
    messageEl.className = 'message';
    
    if (status === '完成') {
      messageEl.classList.add('success');
    } else if (status === '出错') {
      messageEl.classList.add('error');
    }
  }

  function showResult(response) {
    collecting = false;
    selectedMaxReviews = ShopeeSites.reviewLimit(response?.maxReviews ?? progressLimit);
    renderReviewLimit();
    startBtn.disabled = false;
    startBtn.textContent = '开始采集';
    if (response?.status === 'success') {
      collectionResult = response;
      updateUI('完成', `采集完成！${response.reviews.length}条差评${response.warnings?.length ? '；' + response.warnings.join('；') : ''}`, response.reviews.length, selectedMaxReviews);
      exportBtn.disabled = false;
    } else {
      updateUI('出错', response?.message || '采集失败', response?.reviews?.length || 0, selectedMaxReviews);
      collectionResult = response?.reviews?.length && response.errorCode !== 'PAGE_MISMATCH' ? response : null;
      exportBtn.disabled = !collectionResult;
    }
  }

  // 恢复之前的采集状态
  async function restoreState() {
    const restoreGeneration = collectionGeneration;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (restoreGeneration !== collectionGeneration) return;
      if (!tab || !tab.url || ShopeeSites.parseProductUrl(tab.url).errorCode) {
        restoring = false;
        renderReviewLimit();
        updateUI('就绪', `请打开支持站点的完整商品链接：${ShopeeSites.SITE_NAMES}`);
        startBtn.disabled = true;
        return;
      }

      activeTabId = tab.id;

      // 注入脚本
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['sites.js', 'content/content.js']
        });
      } catch (e) {}

      await new Promise(resolve => setTimeout(resolve, 300));
      if (restoreGeneration !== collectionGeneration) return;

      // 查询状态
      chrome.tabs.sendMessage(tab.id, { action: 'getStatus' }, function(response) {
        if (restoreGeneration !== collectionGeneration) return;
        restoring = false;
        startBtn.disabled = collecting;
        renderReviewLimit();
        if (chrome.runtime.lastError) {
          updateUI('就绪', '点击开始按钮采集差评');
          return;
        }

        if (response) {
          if (response.isCollecting) {
            collecting = true;
            selectedMaxReviews = ShopeeSites.reviewLimit(response.maxReviews);
            renderReviewLimit();
            updateUI('采集中', `已采集${response.collectedCount}条...`, response.collectedCount, selectedMaxReviews);
            startBtn.disabled = true;
          } else if (response.data && response.data.reviews && !ShopeeSites.parseProductUrl(response.data.url).errorCode &&
              ShopeeSites.parseProductUrl(response.data.url).taskId === ShopeeSites.parseProductUrl(tab.url).taskId) {
            // 恢复之前的数据
            showResult({ status: 'success', ...response.data, maxReviews: response.data.maxReviews ?? response.maxReviews });
          } else if (response.collectedCount > 0) {
            updateUI('就绪', `上次采集了${response.collectedCount}条，可重新采集`, response.collectedCount);
          } else {
            updateUI('就绪', '点击开始按钮采集差评');
          }
        }
      });

    } catch (error) {
      if (restoreGeneration !== collectionGeneration) return;
      restoring = false;
      renderReviewLimit();
      startBtn.disabled = collecting;
      updateUI('就绪', '点击开始按钮采集差评');
    }
  }

  startBtn.addEventListener('click', async function() {
    if (restoring || collecting) return;
    const requestGeneration = ++collectionGeneration;
    const requestedMaxReviews = selectedMaxReviews;
    console.log('[Popup] 开始采集按钮点击');
    collecting = true;
    progressLimit = requestedMaxReviews;
    renderReviewLimit();
    startBtn.disabled = true;
    startBtn.textContent = '采集中...';
    exportBtn.disabled = true;
    collectionResult = null;

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      
      if (!tab || !tab.url || ShopeeSites.parseProductUrl(tab.url).errorCode) {
        collecting = false;
        renderReviewLimit();
        updateUI('出错', `请打开支持站点的完整商品链接：${ShopeeSites.SITE_NAMES}`);
        startBtn.disabled = false;
        startBtn.textContent = '开始采集';
        return;
      }

      activeTabId = tab.id;
      updateUI('采集中', '正在准备采集...');

      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['sites.js', 'content/content.js']
        });
      } catch (e) {}

      await new Promise(resolve => setTimeout(resolve, 500));

      if (requestedMaxReviews > ShopeeSites.DEFAULT_REVIEW_LIMIT) {
        const hello = await new Promise((resolve, reject) => {
          chrome.tabs.sendMessage(tab.id, { action: 'BATCH_HELLO' }, response => {
            if (chrome.runtime.lastError) reject(new Error('连接失败，请刷新商品页一次后重试'));
            else resolve(response);
          });
        });
        if (!hello?.reviewLimits?.includes(requestedMaxReviews)) {
          throw new Error('商品页仍在使用旧版采集脚本，请刷新商品页一次后再采集所选数量');
        }
      }

      chrome.tabs.sendMessage(tab.id, { action: 'startCollection', maxReviews: requestedMaxReviews }, function(response) {
        if (requestGeneration !== collectionGeneration) return;
        if (chrome.runtime.lastError) {
          collecting = false;
          renderReviewLimit();
          updateUI('出错', '连接失败，请刷新页面重试');
          startBtn.disabled = false;
          startBtn.textContent = '开始采集';
          return;
        }

        showResult(response || { message: '无响应，请重试' });
      });

    } catch (error) {
      if (requestGeneration !== collectionGeneration) return;
      collecting = false;
      renderReviewLimit();
      updateUI('出错', error.message);
      startBtn.disabled = false;
      startBtn.textContent = '开始采集';
    }
  });

  // 导出 Excel，保留原单链接结果的行列结构和评价清洗规则。
  exportBtn.addEventListener('click', async function() {
    if (!collectionResult || !collectionResult.reviews) {
      updateUI('出错', '没有可导出的数据');
      return;
    }

    try {
      const productName = ShopeeBatch.chineseProductName(productNameEl.value);
      await chrome.storage.local.set({ shopeeExportProductName: productName });
      const rows = ShopeeBatch.productRows(collectionResult);

      const workbook = ShopeeBatchXlsx.buildTableWorkbook(rows);
      const filename = ShopeeBatch.singleProductFilename(productName);
      const response = await chrome.runtime.sendMessage({
        action: 'DOWNLOAD_SINGLE_XLSX', url: ShopeeBatchXlsx.dataUrl(workbook), filename
      });
      if (!response?.ok) throw new Error(response?.error || '无法开始下载');
      
      const exportedCount = Math.max(0, rows.length - 4);
      updateUI('下载已开始', `${filename}（${exportedCount}条有效评价）`, exportedCount);

    } catch (error) {
      updateUI('出错', `导出失败: ${error.message}`);
    }
  });

  // 监听进度消息
  chrome.runtime.onMessage.addListener(function(request, sender, sendResponse) {
    if (request.action === 'collectionFinished' && request.data && sender.tab?.id === activeTabId) {
      showResult(request.data);
      return;
    }
    if (request.action === 'progress' && request.data && sender.tab?.id === activeTabId) {
      const { message, count, total } = request.data;
      collecting = true;
      selectedMaxReviews = ShopeeSites.reviewLimit(total);
      renderReviewLimit();
      updateUI('采集中', message, count, total);
    }
  });

  // 初始化时恢复状态
  restoreState();
});
