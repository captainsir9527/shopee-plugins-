// Shopee Review Collector - Content Script v1.7.0 (ID/PH/MY/VN/TH)

(function() {
  'use strict';

  // 防止重复注入
  if (window.__shopeeCollectorLoaded) {
    console.log('[Shopee] 已经加载，跳过重复注入');
    return;
  }
  window.__shopeeCollectorLoaded = true;

  const CONFIG = {
    DELAY_MIN: 1500,
    DELAY_MAX: 2500,
    PAGE_LOAD_DELAY: 3000,
    MAX_NO_NEW_TURNS: 2
  };


  const SELLER_REPLY_MARKER = ShopeeSites.SELLER_REPLY_MARKER;
  const stripSellerReply = ShopeeSites.stripSellerReply;
  const REPLY_SELECTOR = '.shopee-product-rating__seller-reply, [class*="seller-reply"], [class*="seller-response"], [class*="seller_response"], [class*="rating__reply"]';
  const REVIEW_META_SELECTOR = '.shopee-product-rating__time, .shopee-product-rating__variation, [class*="rating__time"], [class*="variation"], [class*="comment-time"], [class*="review-time"]';
  const REVIEW_UI_SELECTOR = 'button, .shopee-product-rating__actions, .shopee-product-rating__video, .shopee-product-rating__image, video, [class*="video-player"], [class*="duration"]';

  let isCollecting = false;
  let collectedReviews = [];
  let collectionWarnings = [];
  let currentData = null;
  let batchContext = null;
  let batchCancelled = false;
  let collectionIdentity = null;
  let batchDescription = '';
  let activeReviewLimit = ShopeeSites.DEFAULT_REVIEW_LIMIT;

  function batchError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function assertBatchActive() {
    if (batchContext && batchCancelled) throw batchError('USER_PAUSED', '批量任务已暂停');
    const challenge = pageChallenge();
    if (challenge) throw batchError(challenge === 'login' ? 'LOGIN_REQUIRED' : 'CAPTCHA_REQUIRED',
      challenge === 'login' ? '请先在商品页面完成登录' : '页面出现安全验证，请手动处理后重试');
    if (productUnavailable()) throw batchError('PRODUCT_UNAVAILABLE', '商品不存在、已删除或已下架');
    if (collectionIdentity && pageIdentity()?.taskId !== collectionIdentity.taskId) {
      throw batchError('PAGE_MISMATCH', '采集期间商品页面发生变化');
    }
  }

  function pageChallenge() {
    const challenge = ShopeeSites.challengeFromUrl(window.location.href);
    if (challenge) return challenge;
    if (ShopeeSites.SECURITY_TITLE.test(ShopeeSites.normalizeLabel(document.title))) return 'captcha';
    return null;
  }


  function pageIdentity() {
    const identity = ShopeeSites.parseProductUrl(window.location.href);
    return identity.errorCode ? null : identity;
  }

  function productUnavailable() {
    if (pageChallenge() || document.querySelector('.product-ratings, .page-product__detail, [data-testid="product-description"], .product-detail__description')) return false;
    return Array.from(document.querySelectorAll('h1, h2, h3, p, div, span, [role="alert"]')).some(element => {
      const text = normalizeText(element.textContent);
      return text.length < 250 && ShopeeSites.UNAVAILABLE_TEXT.test(text);
    });
  }


  function showsExplicitNoReviews() {
    const section = document.querySelector('.product-ratings');
    if (!section) return false;
    return ShopeeSites.NO_REVIEWS.test(normalizeText(section.textContent)) &&
      !section.querySelector('.shopee-product-rating, .shopee-product-rating__content');
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms)).then(() => assertBatchActive());
  }

  function randomDelay() {
    const ms = Math.floor(Math.random() * (CONFIG.DELAY_MAX - CONFIG.DELAY_MIN)) + CONFIG.DELAY_MIN;
    return delay(ms);
  }

  function sendStatus(message, count = 0) {
    console.log(`[Shopee] ${message} (${count}/${activeReviewLimit})`);
    try {
      if (batchContext) {
        chrome.runtime.sendMessage({
          action: 'BATCH_PROGRESS', ...batchContext, message, count, total: activeReviewLimit
        }).catch(() => {});
        return;
      }
      chrome.runtime.sendMessage({
        action: 'progress',
        data: { message, count, total: activeReviewLimit }
      }).catch(() => {});
    } catch (e) {}
  }

  function normalizeText(text) {
    return (text || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  }

  function saveData(data) {
    if (batchContext) return;
    data = { ...data, maxReviews: activeReviewLimit };
    currentData = data;
    try {
      chrome.storage.local.set({ shopeeData: data });
    } catch (e) {}
  }

  function batchSnapshot() {
    return { url: collectionIdentity?.url || window.location.href.split('?')[0],
      description: batchDescription, reviews: collectedReviews.slice(), warnings: collectionWarnings.slice(), maxReviews: activeReviewLimit };
  }

  async function saveProgress(data) {
    if (!batchContext) { saveData(data); return; }
    const response = await chrome.runtime.sendMessage({ action: 'BATCH_CHECKPOINT', ...batchContext, result: data });
    if (!response?.ok) throw batchError('RESULT_STORE_FAILED', response?.error || '无法确认本页采集结果已保存');
  }


  function collectProductDescription() {
    const direct = document.querySelector('[data-testid="product-description"], .product-detail__description, [class*="product-description"]');
    if (direct && direct.textContent.trim()) return (direct.innerText || direct.textContent).trim();
    const headings = document.querySelectorAll('h2, h3, h4, [role="heading"], .page-product__detail-title');
    for (const heading of headings) {
      if (!ShopeeSites.DESCRIPTION_HEADING.test(normalizeText(heading.textContent))) continue;
      let current = heading;
      for (let level = 0; level < 2 && current; level++, current = current.parentElement) {
        const body = current.nextElementSibling;
        if (body && !body.matches('h2, h3, h4, [role="heading"]') && body.textContent.trim()) {
          return (body.innerText || body.textContent).trim();
        }
      }
    }
    const paragraphs = Array.from(document.querySelectorAll('p.QN2lPu')).map(el => el.textContent.trim()).filter(Boolean);
    if (paragraphs.length) return paragraphs.join('\n');
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent);
        const entries = Array.isArray(data) ? data : data['@graph'] || [data];
        const product = entries.find(entry => [entry['@type']].flat().includes('Product') && entry.description);
        if (product) return String(product.description);
      } catch (_) {}
    }
    const meta = document.querySelector('meta[name="description"]');
    if (meta?.content) {
      const warning = '未找到完整商品描述，使用页面摘要';
      if (!collectionWarnings.includes(warning)) collectionWarnings.push(warning);
      return meta.content;
    }
    return '';
  }

  async function scrollToReviews() {
    const section = document.querySelector('.product-ratings, .product-rating-overview');
    if (section) {
      section.scrollIntoView({ behavior: 'smooth', block: 'center' });
      await delay(2000);
      return true;
    }
    window.scrollTo(0, document.body.scrollHeight * 0.6);
    await delay(2000);
    return false;
  }

  async function clickReviewTab() {
    const tabs = document.querySelectorAll('div[class*="tab"], li[class*="tab"]');
    for (const tab of tabs) {
      const text = tab.textContent.trim();
      if (ShopeeSites.REVIEW_HEADING.test(text)) {
        tab.click();
        await delay(2500);
        return true;
      }
    }
    return false;
  }

  const isStarFilterText = ShopeeSites.isStarFilterText;

  function findStarFilter(starLevel) {
    const overview = document.querySelector('.product-rating-overview');
    if (!overview) return null;

    const candidateSelectors = [
      '.product-rating-overview__filter',
      'button',
      '[role="button"]',
      '.stardust-button',
      'div[class*="filter"]'
    ];

    const candidates = Array.from(overview.querySelectorAll(candidateSelectors.join(',')));
    const textMatch = candidates.find(el => isStarFilterText(el.textContent, starLevel));
    if (textMatch) return textMatch;

    return null;
  }

  async function filterByStar(starLevel) {
    console.log(`[Shopee] 筛选 ${starLevel} 星评价...`);
    sendStatus(`正在筛选${starLevel}星评价...`, collectedReviews.length);
    
    await delay(1000);

    const target = findStarFilter(starLevel);
    if (target) {
      console.log(`[Shopee] 点击筛选: "${normalizeText(target.textContent)}"`);
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      await delay(300);
      try {
        target.click();
      } catch (e) {
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        await delay(500);
        const selected = findStarFilter(starLevel);
        if (selected && (selected.classList.contains('product-rating-overview__filter--active') ||
            selected.getAttribute('aria-pressed') === 'true' || selected.getAttribute('aria-selected') === 'true')) {
          await delay(1500);
          return true;
        }
      }
      throw batchError('FILTER_FAILED', `${starLevel} 星筛选未确认生效，请检查登录或页面状态`);
    }

    console.warn(`[Shopee] 未找到 ${starLevel} 星筛选按钮`);
    return false;
  }


  function cleanText(text) {
    return stripSellerReply(text).trim();
  }

  function isNoiseText(text, preserveSpecLabels = false) {
    const value = ShopeeSites.normalizeLabel(text);
    if (!value || value.length < 2) return true;
    const date = value.match(ShopeeSites.REVIEW_DATE);
    if (date && value.startsWith(date[0]) && /^(?:\s*\|.*)?$/.test(value.slice(date[0].length))) return true;
    if (/^\d{1,2}:\d{2}(?:\s+\d{1,2}:\d{2})*$/.test(value)) return true;
    return /^\d+(?:[.,]\d+)?$/.test(value) || /^[1-5]\s*(?:stars?|bintang|sao|ดาว|星)(?:\s*\(.*\))?$/i.test(value) ||
      (!preserveSpecLabels && new RegExp(`^\\|?\\s*${ShopeeSites.SPEC_LABEL.source}`, 'i').test(value)) ||
      ShopeeSites.REVIEW_NOISE.test(value) ||
      new RegExp(`^(?:${SELLER_REPLY_MARKER.source})`, 'i').test(value);
  }

  function cleanReviewContent(text, username = '', preserveSpecLabels = false) {
    const name = normalizeText(username);
    return cleanText(text).split(/\r?\n/).map(normalizeText)
      .filter(line => !isNoiseText(line, preserveSpecLabels) && (!name || line !== name)).join(' ').trim();
  }

  function getReviewTextNodes(element, buyerOnly = false, excludedElements = [], afterNode = null) {
    const texts = [];
    if (!element) return texts;

    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, null, false);
    let foundSellerReply = false;
    let pastHeader = !afterNode || !element.contains(afterNode);

    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (afterNode && (afterNode === node || afterNode.contains?.(node))) {
        pastHeader = true;
        continue;
      }
      if (!pastHeader) continue;
      const parent = walker.currentNode.parentElement;
      if (parent?.closest(`${REPLY_SELECTOR}, ${REVIEW_UI_SELECTOR}`)) continue;
      if (excludedElements.some(excluded => excluded === node || excluded.contains(node))) continue;
      if (buyerOnly && parent?.closest(`${REVIEW_META_SELECTOR}, .shopee-product-rating__author-name, [class*="author-name"]`)) continue;
      const text = normalizeText(walker.currentNode.textContent);
      if (!text) continue;

      const sellerReplyIndex = text.search(SELLER_REPLY_MARKER);
      if (sellerReplyIndex !== -1) {
        const buyerText = normalizeText(text.slice(0, sellerReplyIndex));
        if (buyerText) texts.push(buyerText);
        foundSellerReply = true;
        continue;
      }

      if (foundSellerReply) continue;
      texts.push(text);
    }

    return texts;
  }

  function findReviewMetadata(element) {
    const time = element.querySelector('.shopee-product-rating__time, [class*="rating__time"], [class*="comment-time"], [class*="review-time"]');
    if (time) return time;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = normalizeText(walker.currentNode.textContent);
      const date = text.match(ShopeeSites.REVIEW_DATE);
      if (date && text.startsWith(date[0]) && /^(?:\s*\|.*)?$/.test(text.slice(date[0].length))) {
        return walker.currentNode;
      }
    }
    return null;
  }

  function isBeforeMetadata(element, candidate, metadata) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (metadata === node || metadata.contains(node)) return false;
      if (candidate.contains(node)) return true;
    }
    return false;
  }

  function findReviewAuthor(element, metadata) {
    function isAuthor(candidate) {
      const text = normalizeText(candidate.textContent);
      return text && text.length <= 80 && !isNoiseText(text) &&
        !candidate.closest(`${REPLY_SELECTOR}, ${REVIEW_META_SELECTOR}, ${REVIEW_UI_SELECTOR}`);
    }
    const named = Array.from(element.querySelectorAll('.shopee-product-rating__author-name, [class*="username"], [class*="author-name"], [data-testid="review-author"], [itemprop="author"]'))
      .find(candidate => isAuthor(candidate) && (!metadata || isBeforeMetadata(element, candidate, metadata)));
    if (named) return named;

    const links = Array.from(element.querySelectorAll('a[href]')).filter(candidate =>
      isAuthor(candidate) && (!metadata || isBeforeMetadata(element, candidate, metadata)));
    const profile = links.find(link => {
      try {
        const url = new URL(link.getAttribute('href'), window.location.href);
        return url.hostname.replace(/^www\./, '') === window.location.hostname.replace(/^www\./, '') &&
          /^\/(?:shop\/\d+|buyer\/\d+|user\/profile)(?:\/|$)/i.test(url.pathname);
      } catch (_) { return false; }
    });
    // A text link above the timestamp is a structural fallback for renamed classes.
    return profile || (metadata ? links[0] : null) || null;
  }


  function extractReviewTime(element) {
    if (!element) return '';
    const timeEl = element.querySelector('.shopee-product-rating__time, [class*="rating__time"], [class*="comment-time"], [class*="review-time"]');
    const match = (timeEl?.textContent || getReviewTextNodes(element).join('\n')).match(ShopeeSites.REVIEW_DATE);
    return match ? match[0] : '';
  }

  function extractReviewSpec(element) {
    if (!element) return '';
    const specEl = element.querySelector('.shopee-product-rating__variation, [class*="variation"], [class*="variant"]');
    if (specEl) return ShopeeSites.stripSpecLabel(normalizeText(specEl.textContent));
    for (const text of getReviewTextNodes(element)) {
      const match = text.match(ShopeeSites.SPEC_LABEL);
      if (match) return text.slice(match.index + match[0].length).trim();
    }
    return '';
  }

  const hasUsefulReviewContent = ShopeeSites.hasUsefulReviewContent;

  function getReviewKey(review) {
    return [
      normalizeText(review.username),
      normalizeText(review.time),
      normalizeText(review.spec),
      normalizeText(review.content)
    ].join('|');
  }

  function getReviewListSignature() {
    const ratings = document.querySelector('.product-ratings');
    const commentList = ratings?.querySelector('div.shopee-product-comment-list, div[class*="comment-list"]');
    const items = commentList?.children ||
      ratings?.querySelectorAll('div.shopee-product-rating__content, div[class*="rating__content"], div[class*="review-text"]') || [];
    return Array.from(items)
      .map(item => normalizeText(item.textContent).slice(0, 500))
      .filter(Boolean)
      .join('||');
  }


  function extractReviews() {
    const section = document.querySelector('.product-ratings');
    if (!section) return [];
    let items = Array.from(section.querySelectorAll('.shopee-product-rating'));
    if (!items.length) {
      const list = section.querySelector('.shopee-product-comment-list, [class*="comment-list"]');
      items = list ? Array.from(list.children) : [];
    }
    if (!items.length) {
      items = Array.from(section.querySelectorAll('.shopee-product-rating__content, [class*="rating__content"], [class*="review-text"]'))
        .map(el => el.closest('[class*="review-item"], [class*="comment-item"]') || el.parentElement);
    }
    return Array.from(new Set(items)).map(extractReviewFromElement).filter(Boolean);
  }

  function extractReviewFromElement(element) {
    if (!element) return null;
    const rating = extractRatingFromElement(element);
    const time = extractReviewTime(element);
    const spec = extractReviewSpec(element);
    const metadata = findReviewMetadata(element);
    const author = findReviewAuthor(element, metadata);
    const username = normalizeText(author?.textContent || '');
    const contentEl = element.querySelector('.shopee-product-rating__content, [class*="rating__content"], [class*="review-text"], [class*="comment-content"]');
    const texts = getReviewTextNodes(contentEl || element, true, author ? [author] : [], metadata);
    const content = cleanReviewContent(texts.join('\n'), username, Boolean(contentEl));
    if (!hasUsefulReviewContent(content)) return null;
    return { rating, username: username || 'Anonymous', time, spec, content, contentIsBody: Boolean(contentEl) };
  }


  function extractRatingFromElement(element) {
    if (!element) return 0;
    const lit = Array.from(element.querySelectorAll('.shopee-rating-stars__lit'));
    if (lit.length) {
      return lit.filter(star => !star.style.width || parseFloat(star.style.width) > 0).length;
    }
    const solid = element.querySelectorAll('svg.icon-rating-solid, svg.icon-rating-solid--active');
    if (solid.length) return solid.length;
    const label = element.querySelector('[aria-label*="star" i], [aria-label*="bintang" i], [aria-label*="sao" i], [aria-label*="ดาว"], [data-rating]');
    const number = Number(label?.getAttribute('data-rating'));
    if (number >= 1 && number <= 5) return number;
    const text = label?.getAttribute('aria-label') || '';
    return [1, 2, 3, 4, 5].find(star => isStarFilterText(text, star)) || 0;
  }

  async function goToNextPage() {
    console.log('[Shopee] 尝试翻页...');
    
    const ratings = document.querySelector('.product-ratings');
    const nextBtn = ratings?.querySelector('.shopee-page-controller button.shopee-icon-button--right') ||
      ratings?.querySelector('button.shopee-icon-button--right') ||
      null;
    const isDisabled = !nextBtn ||
      nextBtn.disabled ||
      nextBtn.getAttribute('aria-disabled') === 'true' ||
      nextBtn.classList.contains('shopee-button-outline--disabled') ||
      nextBtn.classList.contains('shopee-icon-button--disabled') ||
      nextBtn.classList.contains('disabled');

    if (isDisabled) {
      console.log('[Shopee] 下一页按钮不可用');
      return null;
    }

    const beforeSignature = getReviewListSignature();
    console.log('[Shopee] 点击下一页');
    nextBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
    await delay(300);
    nextBtn.click();
    const changed = await waitForReviewsChanged(beforeSignature);
    return { changed };
  }

  async function waitForReviewsChanged(beforeSignature) {
    const deadline = Date.now() + (batchContext ? 20000 : 10000);

    while (Date.now() < deadline) {
      await delay(500);
      const afterSignature = getReviewListSignature();
      if (afterSignature && afterSignature !== beforeSignature) {
        await delay(800);
        return true;
      }
    }

    console.log('[Shopee] 本次翻页未出现不同评价');
    return false;
  }

  async function collectStarReviews(star) {
    sendStatus(`正在采集${star}星评价...`, collectedReviews.length);
    console.log(`[Shopee] ========== 采集 ${star} 星 ==========`);

    const filtered = await filterByStar(star);
    if (!filtered) {
      throw batchError('FILTER_FAILED', `${star} 星筛选器不存在`);
    }

    console.log(`[Shopee] ${star}星筛选成功`);
    await delay(2000);

    let pageNum = 1;
    let noNewCount = 0;
    let hasTurnedPage = false;
        
    while (collectedReviews.length < activeReviewLimit) {
      assertBatchActive();
      sendStatus(`采集${star}星第${pageNum}页...`, collectedReviews.length);

      const pageReviews = extractReviews();
      if (pageReviews.some(review => review.rating > 0 && review.rating !== star)) {
        throw batchError('FILTER_FAILED', `页面仍显示其他星级评价，已停止以避免导出错误评分`);
      }

      let added = 0;
      for (const review of pageReviews) {
        if (collectedReviews.length >= activeReviewLimit) break;
        const reviewKey = getReviewKey(review);
        const isDuplicate = collectedReviews.some(r => getReviewKey(r) === reviewKey);
        if (!isDuplicate) {
          collectedReviews.push({
            rating: star,
            username: review.username,
            time: review.time || '',
            spec: review.spec || '',
            content: review.content,
            contentIsBody: review.contentIsBody
          });
          added++;
        }
      }
      console.log(`[Shopee] 新增 ${added} 条`);
      // Only count collection attempts following a page turn; the initial page is not a turn.
      if (hasTurnedPage) noNewCount = added === 0 ? noNewCount + 1 : 0;

      await saveProgress(batchContext ? batchSnapshot() : {
        url: window.location.href.split('?')[0], description: collectProductDescription(), reviews: collectedReviews, maxReviews: activeReviewLimit
      });

      sendStatus(`已采集${collectedReviews.length}条`, collectedReviews.length);

      if (noNewCount >= CONFIG.MAX_NO_NEW_TURNS) {
        sendStatus(`${star}星连续${CONFIG.MAX_NO_NEW_TURNS}次翻页无新增，已结束该星级`, collectedReviews.length);
        break;
      }

      if (collectedReviews.length >= activeReviewLimit) break;

      const turn = await goToNextPage();
      if (!turn) {
        console.log(`[Shopee] ${star}星无更多页`);
        break;
      }

      hasTurnedPage = true;
      if (turn.changed) pageNum++;
    }
    
    console.log(`[Shopee] ${star}星完成，总${collectedReviews.length}条`);
  }

  async function startCollection(options = {}) {
    if (isCollecting) {
      return { status: 'error', message: '正在采集中' };
    }

    const initialIdentity = pageIdentity();
    collectionIdentity = initialIdentity;
    isCollecting = true;
    activeReviewLimit = ShopeeSites.reviewLimit(options.maxReviews);
    batchContext = options.batchContext || null;
    if (!batchContext) currentData = null;
    batchCancelled = false;
    collectedReviews = [];
    collectionWarnings = [];
    let description = '';
    batchDescription = '';

    try {
      sendStatus('开始采集...', 0);
      assertBatchActive();

      {
        const identity = pageIdentity();
        if (!identity || (batchContext && identity.taskId !== batchContext.taskId)) {
          throw batchError('PAGE_MISMATCH', `请打开支持站点的完整商品链接：${ShopeeSites.SITE_NAMES}`);
        }
      }

      sendStatus('正在采集商品描述...');
      description = collectProductDescription();
      batchDescription = description;
      sendStatus(`商品描述已采集 (${description.length}字)`, 0);

      sendStatus('正在定位评价区域...');
      await scrollToReviews();
      await randomDelay();

      sendStatus('正在打开评价...');
      await clickReviewTab();
      await randomDelay();

      const deadline = Date.now() + 20000;
      while (!document.querySelector('.product-rating-overview') && !showsExplicitNoReviews() && Date.now() < deadline) {
        await scrollToReviews();
        await delay(1000);
      }
      // 商品详情与评价可能在滚动后才加载。
      const latestDescription = collectProductDescription();
      if (latestDescription) description = latestDescription;
      batchDescription = description;
      if (description && description !== document.querySelector('meta[name="description"]')?.content) {
        collectionWarnings = collectionWarnings.filter(warning => warning !== '未找到完整商品描述，使用页面摘要');
      }

      if (!document.querySelector('.product-rating-overview') && !showsExplicitNoReviews()) {
        throw batchError('SELECTOR_MISSING', '未找到商品评价筛选区');
      }

      for (const star of showsExplicitNoReviews() ? [] : [1, 2, 3]) {
        assertBatchActive();
        if (collectedReviews.length >= activeReviewLimit) break;
        await collectStarReviews(star);
        await randomDelay();
      }

      if (pageIdentity()?.taskId !== initialIdentity?.taskId) throw batchError('PAGE_MISMATCH', '采集期间商品页面发生变化');
      const result = {
        status: 'success',
        url: window.location.href.split('?')[0],
        description: description,
        reviews: collectedReviews.slice(0, activeReviewLimit),
        maxReviews: activeReviewLimit,
        totalCount: collectedReviews.length,
        warnings: collectionWarnings.slice()
      };

      {
        const identity = pageIdentity();
        if (!identity || (batchContext && identity.taskId !== batchContext.taskId)) {
          throw batchError('PAGE_MISMATCH', '采集期间商品页面发生变化');
        }
      }

      saveData(result);
      sendStatus(`采集完成！共${result.reviews.length}条差评`, result.reviews.length);
      return result;

    } catch (error) {
      console.error('[Shopee] 采集出错:', error);
      sendStatus(`出错: ${error.message}`, collectedReviews.length);
      const result = {
        status: 'error',
        errorCode: error.code || 'UNKNOWN_ERROR',
        message: error.message,
        url: initialIdentity?.url || window.location.href.split('?')[0],
        description,
        reviews: collectedReviews,
        maxReviews: activeReviewLimit
      };
      saveData(result);
      return result;
    } finally {
      const wasBatch = Boolean(batchContext);
      isCollecting = false;
      batchContext = null;
      batchCancelled = false;
      collectionIdentity = null;
      if (!wasBatch && currentData) {
        chrome.runtime.sendMessage({ action: 'collectionFinished', data: currentData }).catch(() => {});
      }
    }
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'BATCH_HELLO') {
      const identity = pageIdentity();
      const challenge = pageChallenge();
      sendResponse({
        url: window.location.href,
        site: identity?.site || null,
        shopId: identity?.shopId || null,
        itemId: identity?.itemId || null,
        ready: Boolean(!challenge && identity && document.querySelector('h1, p.QN2lPu, .page-product__detail, .product-ratings, .product-rating-overview')),
        isCollecting,
        reviewLimits: ShopeeSites.REVIEW_LIMITS,
        unavailable: productUnavailable(),
        challenge
      });
      return false;
    }

    if (request.action === 'BATCH_START') {
      const identity = pageIdentity();
      if (isCollecting || !identity || identity.taskId !== request.taskId || identity.site !== request.site || identity.shopId !== request.shopId || identity.itemId !== request.itemId) {
        sendResponse({ accepted: false, code: isCollecting ? 'PAGE_BUSY' : 'PAGE_MISMATCH', message: '页面忙碌或商品 ID 不一致' });
        return false;
      }
      const context = {
        batchId: request.batchId, taskId: request.taskId, attemptId: request.attemptId,
        site: request.site, shopId: request.shopId, itemId: request.itemId
      };
      startCollection({ batchContext: context, maxReviews: request.maxReviews }).then(result => {
        chrome.runtime.sendMessage({ action: 'BATCH_RESULT', ...context, result }).catch(() => {});
      }).catch(error => {
        chrome.runtime.sendMessage({ action: 'BATCH_RESULT', ...context, result: {
          status: 'error', errorCode: error.code || 'UNKNOWN_ERROR',
          message: String(error.message || error), url: window.location.href, maxReviews: activeReviewLimit
        } }).catch(() => {});
      });
      sendResponse({ accepted: true });
      return false;
    }

    if (request.action === 'BATCH_CANCEL') {
      if (batchContext && batchContext.batchId === request.batchId &&
          batchContext.taskId === request.taskId && batchContext.attemptId === request.attemptId) {
        batchCancelled = true;
      }
      sendResponse({ cancelled: batchCancelled, result: batchCancelled ? batchSnapshot() : null });
      return false;
    }

    if (request.action === 'startCollection') {
      startCollection({ maxReviews: request.maxReviews }).then(result => {
        sendResponse(result);
      }).catch(error => {
        sendResponse({
          status: 'error',
          message: error.message,
          reviews: collectedReviews,
          maxReviews: activeReviewLimit
        });
      });
      return true;
    }

    if (request.action === 'getStatus') {
      const reply = () => {
        const taskId = pageIdentity()?.taskId;
        const data = taskId && currentData && taskId === ShopeeSites.parseProductUrl(currentData.url).taskId ? currentData : null;
        sendResponse({ isCollecting, collectedCount: isCollecting ? collectedReviews.length : data?.reviews?.length || 0,
          maxReviews: isCollecting ? activeReviewLimit : ShopeeSites.reviewLimit(data?.maxReviews), data });
      };
      if (!isCollecting && !currentData) {
        chrome.storage.local.get('shopeeData').then(stored => {
          const saved = stored.shopeeData;
          const taskId = pageIdentity()?.taskId;
          if (!isCollecting && !currentData && taskId && ['success', 'error'].includes(saved?.status) &&
              taskId === ShopeeSites.parseProductUrl(saved.url).taskId) currentData = saved;
          reply();
        }, reply);
      } else {
        reply();
      }
      return true;
    }

    if (request.action === 'getData') {
      chrome.storage.local.get(['shopeeData'], function(result) {
        sendResponse(result.shopeeData || currentData);
      });
      return true;
    }
  });

  console.log('[Shopee Collector] Content script v1.7.0 (ID/PH/MY/VN/TH) loaded');
})();
