// Shared site and language rules for the popup, content script and batch worker.
(function(root) {
  'use strict';

  const SITES = {
    'shopee.co.id': { code: 'id', name: '印尼站' },
    'shopee.ph': { code: 'ph', name: '菲律宾站' },
    'shopee.com.my': { code: 'my', name: '马来西亚站' },
    'shopee.vn': { code: 'vn', name: '越南站' },
    'shopee.co.th': { code: 'th', name: '泰国站' }
  };
  const SITE_NAMES = Object.values(SITES).map(site => site.name).join('／');
  const REVIEW_LIMITS = Object.freeze([50, 75, 100, 150, 200]);
  const DEFAULT_REVIEW_LIMIT = 50;

  function reviewLimit(value) {
    const limit = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
    return REVIEW_LIMITS.includes(limit) ? limit : DEFAULT_REVIEW_LIMIT;
  }
  const SELLER_REPLY_MARKER = /(?:^|\r?\n)\s*(?:卖家回应|卖家回复|seller(?:['’]s)?\s+(?:response|reply)|reply\s+from\s+seller|(?:respons?|balasan|tanggapan|jawapan|maklum\s+balas)\s+(?:dari(?:pada)?\s+)?penjual|(?:tugon|sagot)\s+ng\s+(?:nagbebenta|seller)|phản\s+hồi\s+(?:của|từ)\s+(?:người\s+bán|shop)|trả\s+lời\s+(?:của|từ)\s+người\s+bán|การตอบกลับ(?:จาก|ของ)ผู้ขาย|คำตอบ(?:จาก|ของ)ผู้ขาย|ตอบกลับ(?:จาก|โดย)ผู้ขาย)(?:\s*[:：]|\s*(?=\r?\n|$))/i;
  const SPEC_LABEL = /(?:规格|Variations?|Variants?|Options?|Size|Colou?r|Variasi|Varian|Pilihan|Ukuran|Warna|Phân\s+loại\s+hàng|Phân\s+loại|Màu\s+sắc|Kích\s+thước|ตัวเลือกสินค้า|ตัวเลือก|รูปแบบ|ขนาด|สี|颜色|尺寸)\s*[:：]\s*/i;
  const DATE_PART = '(?:\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{1,2}[-/]\\d{1,2}[-/]\\d{4})';
  const TIME_PART = '\\d{1,2}:\\d{2}(?::\\d{2})?';
  // Preserve source text, including Buddhist-calendar years; never guess date conversions.
  const REVIEW_DATE = new RegExp(`\\b(?:${TIME_PART}\\s+${DATE_PART}|${DATE_PART}(?:\\s+${TIME_PART})?)\\b`);
  const NO_REVIEWS = /\b(?:no\s+(?:ratings?|reviews?)(?:\s+yet)?|belum\s+ada\s+(?:penilaian|ulasan)|tiada\s+(?:penilaian|ulasan)|tidak\s+ada\s+(?:penilaian|ulasan)|wala\s+pang\s+(?:review|rating|pagsusuri))\b|chưa\s+có\s+(?:đánh\s+giá|nhận\s+xét)|không\s+có\s+(?:đánh\s+giá|nhận\s+xét)|ยังไม่มี(?:คะแนน|รีวิว|การรีวิว|ความคิดเห็น|การให้คะแนน)|ไม่มี(?:คะแนน|รีวิว|ความคิดเห็น)|暂无评价|尚无评价/i;
  const DESCRIPTION_HEADING = /^(?:deskripsi\s+produk|product\s+description|deskripsyon\s+ng\s+produkto|penerangan\s+produk|keterangan\s+produk|mô\s+tả(?:\s+sản\s+phẩm)?|รายละเอียดสินค้า|คำอธิบายสินค้า|商品描述|产品描述)$/i;
  const REVIEW_HEADING = /^(?:penilaian\s+produk|ulasan(?:\s+produk)?|product\s+(?:ratings|reviews)|ratings|reviews|đánh\s+giá(?:\s+sản\s+phẩm)?|nhận\s+xét|คะแนน(?:ของ)?สินค้า|รีวิวสินค้า|การให้คะแนนสินค้า|ความคิดเห็น|商品评价|评价)(?:\s*\([\d.,]+\))?$/i;
  const REVIEW_NOISE = /^(?:有帮助[？?]?|Helpful[？?]?|检举|举报|Report|Laporkan|Membantu[？?]?|Bermanfaat[？?]?|Hữu\s+ích[？?]?|Báo\s+cáo|มีประโยชน์[？?]?|รายงาน|Anonim|Anonymous|Ẩn\s+danh|ไม่ระบุชื่อ|匿名)$/i;
  const SECURITY_TITLE = /captcha|安全验证|security\s+(?:check|verification)|verifikasi\s+keamanan|pengesahan\s+keselamatan|xác\s+minh\s+(?:bảo\s+mật|bạn\s+là\s+con\s+người)|การยืนยันความปลอดภัย|ยืนยันว่าคุณเป็นมนุษย์|verify.*(?:human|robot)/i;
  const UNAVAILABLE_TEXT = /^(?:(?:the |this )?product (?:does(?:n['’]t| not) exist|not found|has been (?:deleted|removed)|is (?:no longer available|unavailable))|(?:sorry[,!]?\s*)?this product (?:does not exist|is no longer available)|produk (?:ini )?(?:tidak (?:ada|ditemukan|tersedia|wujud|dijumpai)|(?:sudah |telah )?(?:dihapus|dipadam))|sản phẩm (?:này )?(?:không tồn tại|đã bị xóa|không còn tồn tại)|ไม่พบสินค้า|ไม่พบสินค้านี้|ไม่มีสินค้านี้|สินค้านี้ไม่มีอยู่|สินค้าถูกลบแล้ว|商品不存在|商品已(?:删除|下架))[.!。!！]?$/i;

  function normalizeLabel(text) {
    return String(text || '').normalize('NFC').replace(/[๐-๙]/g, digit => String(digit.charCodeAt(0) - 0x0E50))
      .replace(/\s+/g, ' ').trim();
  }

  function parseProductUrl(input) {
    let url;
    try { url = new URL(String(input || '').trim()); }
    catch (_) { return { errorCode: 'INVALID_URL' }; }
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const site = SITES[host];
    if (url.protocol !== 'https:' || !site || url.username || url.password || url.port) {
      return { errorCode: 'UNSUPPORTED_HOST' };
    }
    const match = url.pathname.match(/-i\.(\d+)\.(\d+)\/?$/i) ||
      url.pathname.match(/^\/product\/(\d+)\/(\d+)\/?$/i);
    if (!match) return { errorCode: 'INVALID_URL' };
    return {
      site: site.code, shopId: match[1], itemId: match[2],
      taskId: `${site.code}:${match[1]}:${match[2]}`,
      url: `https://${host}/product/${match[1]}/${match[2]}`
    };
  }

  function siteName(code) {
    return Object.values(SITES).find(site => site.code === code)?.name || code || '';
  }

  function challengeFromUrl(input) {
    let url;
    try { url = new URL(input); } catch (_) { return null; }
    if (url.protocol !== 'https:' || !SITES[url.hostname.toLowerCase().replace(/^www\./, '')]) return null;
    if (/\/buyer\/login|\/login(?:\/|$)/i.test(url.pathname)) return 'login';
    if (/\/(?:verify|captcha)(?:\/|$)/i.test(url.pathname)) return 'captcha';
    return null;
  }

  function isStarFilterText(text, star) {
    const value = normalizeLabel(text);
    return new RegExp(`^(?:${star}\\s*(?:stars?\\b|bintang\\b|sao\\b|ดาว|星)|(?:bintang|sao|ดาว)\\s*${star}(?!\\d))`, 'i').test(value);
  }

  function stripSellerReply(text) {
    const value = String(text || '');
    const index = value.search(SELLER_REPLY_MARKER);
    return (index < 0 ? value : value.slice(0, index)).trim();
  }

  function stripSpecLabel(text) {
    return String(text || '').replace(new RegExp(`^${SPEC_LABEL.source}`, 'i'), '').trim();
  }

  function hasUsefulReviewContent(text) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    if (/^[\w.\-]*\*{2,}[\w.*\-]*$/.test(value)) return false;
    return value.replace(/[|,.;:!?，。；：！？\-_*/\\()[\]{}"'`~]+/g, '').trim().length >= 2;
  }

  root.ShopeeSites = {
    SITES, SITE_NAMES, REVIEW_LIMITS, DEFAULT_REVIEW_LIMIT, reviewLimit, SELLER_REPLY_MARKER, SPEC_LABEL, REVIEW_DATE, NO_REVIEWS,
    DESCRIPTION_HEADING, REVIEW_HEADING, REVIEW_NOISE, SECURITY_TITLE, UNAVAILABLE_TEXT, parseProductUrl, siteName,
    normalizeLabel, isStarFilterText, stripSellerReply, stripSpecLabel, hasUsefulReviewContent, challengeFromUrl
  };
})(globalThis);
