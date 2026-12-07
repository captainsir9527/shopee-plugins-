// Pure helpers used by the batch page and the extension service worker.
(function(root) {
  'use strict';

  const parseProductUrl = ShopeeSites.parseProductUrl;

  function parseInput(input) {
    const rows = String(input || '').split(/\r?\n/).map((value, index) => ({
      line: index + 1,
      value: value.trim()
    })).filter(row => row.value);
    const seen = new Set();
    const tasks = [];
    const invalid = [];
    let duplicateCount = 0;
    for (const row of rows) {
      const product = parseProductUrl(row.value);
      if (product.errorCode) {
        invalid.push({ line: row.line, value: row.value, errorCode: product.errorCode });
      } else if (seen.has(product.taskId)) {
        duplicateCount++;
      } else {
        seen.add(product.taskId);
        tasks.push(product);
      }
    }
    return { inputCount: rows.length, duplicateCount, invalid, tasks };
  }

  function csvCell(value) {
    return `"${String(value == null ? '' : value).replace(/"/g, '""').replace(/[\r\n]+/g, ' ')}"`;
  }

  const stripSellerReply = ShopeeSites.stripSellerReply;


  function splitUsernameAndContent(review) {
    const username = review.username && !/^(Anonymous|Anonim|匿名)$/i.test(review.username)
      ? String(review.username).trim() : '';
    let content = String(review.content || '').trim();
    if (username && content.startsWith(username) &&
        (!content.slice(username.length) || /^\s/.test(content.slice(username.length)))) {
      content = content.slice(username.length).trim();
    }
    return { username, content };
  }


  function splitMetaFromContent(review) {
    let time = String(review.time || '').trim();
    let spec = String(review.spec || review.variation || '').trim();
    if (review.contentIsBody) return { time, spec, content: String(review.content || '').trim() };
    const lines = String(review.content || '').split(/\r?\n/);
    const content = lines.filter(line => {
      const text = line.trim();
      const date = text.match(ShopeeSites.REVIEW_DATE);
      if (date && text.startsWith(date[0]) && /^(?:\s*\|.*)?$/.test(text.slice(date[0].length))) {
        if (!time) time = date[0];
        const variation = text.match(ShopeeSites.SPEC_LABEL);
        if (!spec && variation) spec = text.slice(variation.index + variation[0].length).trim();
        return false;
      }
      const variation = text.match(ShopeeSites.SPEC_LABEL);
      if (variation?.index === 0) {
        if (!spec) spec = ShopeeSites.stripSpecLabel(text);
        return false;
      }
      return true;
    }).join('\n').trim();
    return { time, spec, content };
  }

  const hasUsefulReviewContent = ShopeeSites.hasUsefulReviewContent;

  function normalizeProductResult(result) {
    const reviews = [];
    const counts = { count1: 0, count2: 0, count3: 0, exportedReviewCount: 0 };
    for (const review of result.reviews || []) {
      const rating = Number(review.rating);
      if (![1, 2, 3].includes(rating)) continue;
      const meta = splitMetaFromContent(review);
      const split = splitUsernameAndContent({ ...review, content: meta.content });
      const buyerContent = stripSellerReply(split.content);
      if (!hasUsefulReviewContent(buyerContent)) continue;
      reviews.push({ rating, username: split.username, time: meta.time,
        spec: meta.spec, content: buyerContent, contentIsBody: true });
      counts[`count${rating}`]++;
      counts.exportedReviewCount++;
    }
    return { url: result.url, description: result.description || '', reviews, counts };
  }

  function buildProductCsv(result) {
    const cleaned = normalizeProductResult(result);
    const rows = [
      '商品URL,商品描述',
      `${csvCell(cleaned.url)},${csvCell(cleaned.description)}`,
      '',
      '评分,用户名,时间,规格,评价内容'
    ];
    for (const review of cleaned.reviews) {
      rows.push(`${review.rating},${csvCell(review.username)},${csvCell(review.time)},${csvCell(review.spec)},${csvCell(review.content)}`);
    }
    return { csv: `\uFEFF${rows.join('\n')}`, counts: cleaned.counts };
  }

  function buildSummaryCsv(state) {
    const fields = ['batchId', 'site', 'shopId', 'itemId', 'url', 'status', 'descriptionStatus',
      'count1', 'count2', 'count3', 'exportedReviewCount', 'filename',
      'errorCode', 'retryCount', 'finishedAt', 'collectionWarning'];
    const rows = [fields.join(',')];
    for (const task of state.tasks) {
      rows.push(fields.map(field => csvCell(field === 'batchId' ? state.batchId : task[field])).join(','));
    }
    return `\uFEFF${rows.join('\n')}`;
  }

  function csvDataUrl(csv) {
    const bytes = new TextEncoder().encode(csv);
    let binary = '';
    for (let index = 0; index < bytes.length; index += 32768) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
    }
    return `data:text/csv;charset=utf-8;base64,${btoa(binary)}`;
  }

  function chineseProductName(value) {
    const name = String(value || '').normalize('NFKC').trim()
      .replace(/\.(?:xlsx|csv)$/i, '')
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
      .replace(/\s+/g, ' ').replace(/[. ]+$/g, '').trim().slice(0, 80).trim();
    if (!/[\u3400-\u9FFF]/.test(name)) throw new Error('请填写中文产品名，例如：手动订枪');
    return name;
  }

  function singleProductFilename(productName) {
    return `${chineseProductName(productName)}.xlsx`;
  }

  function workbookFilename(state) {
    return chineseProductName(state.productName);
  }

  function taskStatusText(task, partial = task.hasPartialResult) {
    const labels = { waiting: '未采集', navigating: '打开页面', page_ready: '页面就绪', scraping: '采集中',
      storing: '保存结果', stored: '采集完成，待导出', completed: '完成', failed: '失败',
      unavailable: '商品失效', skipped: '手动跳过', stopped: '未采集（已结束）', paused: '已暂停' };
    const label = labels[task.status] || task.status;
    return partial ? `部分采集（${label}）` : label;
  }

  function productRows(result) {
    const cleaned = normalizeProductResult(result);
    return [
      ['商品URL', '商品描述'], [cleaned.url, cleaned.description], [],
      ['评分', '用户名', '时间', '规格', '评价内容'],
      ...cleaned.reviews.map(review => [review.rating, review.username, review.time, review.spec, review.content])
    ];
  }

  function summaryRows(state) {
    const fields = ['batchId', 'site', 'shopId', 'itemId', 'url', 'status', 'descriptionStatus',
      'count1', 'count2', 'count3', 'exportedReviewCount', 'filename',
      'errorCode', 'retryCount', 'finishedAt', 'collectionWarning'];
    return [fields, ...state.tasks.map(task => fields.map(field =>
      field === 'batchId' ? state.batchId : task[field] ?? ''))];
  }

  root.ShopeeBatch = {
    parseProductUrl, parseInput, normalizeProductResult, buildProductCsv,
    buildSummaryCsv, csvDataUrl, chineseProductName, singleProductFilename, workbookFilename,
    productRows, summaryRows, taskStatusText
  };
})(globalThis);
