"""
知虾/猛拉商品数据抓取脚本 v3（印尼 / 菲律宾）
网站: https://shopee.menglar.com/workbench/home
流程: 首页输入链接 -> 跳转新标签页 -> 抓取三类数据 -> 关闭标签页 -> 循环

输出 Excel 结构:
  Sheet "商品基础信息"         - 每个产品一行
  Sheet "销售数据概览"         - 每个产品一行
  Sheet "销售数据明细_站点_产品ID" - 每个站点商品单独一个 Sheet（近30天）
"""

import argparse
import re
import sys
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit, unquote
from browser_session import BASE_DIR, browser_session

# ==================== 配置区 ====================
ZHIXIA_HOME = "https://shopee.menglar.com/workbench/home"

SITES = {
    "id": {
        "name": "印尼", "labels": ("印尼", "印度尼西亚", "Indonesia"),
        "domain": "shopee.co.id", "currency": "IDR", "symbol": "Rp",
        "url_file": "urls_id.txt",
    },
    "ph": {
        "name": "菲律宾", "labels": ("菲律宾", "Philippines"),
        "domain": "shopee.ph", "currency": "PHP", "symbol": "₱",
        "url_file": "urls_ph.txt",
    },
}
OUTPUT_DIR = BASE_DIR / "outputs"

DATA_UNREADY_TEXTS = (
    "商品在陆续更新中",
    "数据最晚在14:00更新完成",
)

CAPTCHA_TEXTS = (
    "拖动下方拼图完成验证",
    "安全验证",
)

INVALID_TITLE_TEXTS = (
    "【功能优化】",
    "知虾详情页调整展现",
    "商品在陆续更新中",
    "数据最晚在14:00更新完成",
    "下载插件查看",
)

BASIC_LABELS = {
    "产品ID", "品牌", "库存", "店铺类型", "店铺名称", "店铺ID",
    "sku", "上架时间", "类目路径",
}


def configure_console():
    # Windows redirected consoles may default to GBK, which cannot print ₱ or emoji.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def normalize_text(value):
    return re.sub(r"\s+", " ", str(value).replace("\xa0", " ")).strip()


def is_data_unready_text(text):
    return any(marker in text for marker in DATA_UNREADY_TEXTS)


def is_captcha_text(text):
    return all(marker in text for marker in CAPTCHA_TEXTS)


def is_invalid_title(value):
    title = normalize_text(value)
    return not title or any(marker in title for marker in INVALID_TITLE_TEXTS)


def get_visible_lines(page):
    try:
        text = page.locator("body").inner_text(timeout=5000)
    except Exception:
        text = page.evaluate("() => document.body ? document.body.innerText : ''")
    return [line.strip() for line in text.splitlines() if line.strip()]


def line_label_name(line):
    clean = normalize_text(line).rstrip("：:")
    return clean if clean in BASIC_LABELS else ""


def extract_labeled_value(lines, label):
    for i, line in enumerate(lines):
        clean = normalize_text(line)
        for prefix in (f"{label}：", f"{label}:"):
            if clean.startswith(prefix):
                inline_value = normalize_text(clean[len(prefix):])
                if inline_value:
                    return inline_value
                for nxt in lines[i + 1:i + 6]:
                    nxt_clean = normalize_text(nxt)
                    if not nxt_clean:
                        continue
                    if line_label_name(nxt_clean):
                        return ""
                    return nxt_clean
                return ""
        if clean == label:
            for nxt in lines[i + 1:i + 6]:
                nxt_clean = normalize_text(nxt)
                if not nxt_clean:
                    continue
                if line_label_name(nxt_clean):
                    return ""
                return nxt_clean
            return ""
    return ""


def extract_title_from_page(page, lines):
    selectors = [
        ".goods-name", ".product-name", ".item-name",
        ".goods-title", ".product-title", ".detail-title",
    ]
    for selector in selectors:
        try:
            loc = page.locator(selector)
            for i in range(min(loc.count(), 5)):
                title = normalize_text(loc.nth(i).inner_text(timeout=1000))
                if len(title) > 5 and not is_invalid_title(title):
                    return title
        except Exception:
            pass

    for marker in ("商品详情页", "数据更新时间："):
        if marker not in lines:
            continue
        start = lines.index(marker) + 1
        for line in lines[start:start + 12]:
            candidate = normalize_text(line)
            if (
                len(candidate) > 5
                and not is_invalid_title(candidate)
                and not line_label_name(candidate)
                and not candidate.startswith(("数据更新时间", "翻译", "产品对比", "加入监控", "1688找货源"))
            ):
                return candidate

    return ""


def wait_for_product_page_state(page, url_product_id, timeout_ms=20000):
    deadline = time.time() + timeout_ms / 1000
    last_text = ""
    saw_unready = False
    while time.time() < deadline:
        lines = get_visible_lines(page)
        text = "\n".join(lines)
        last_text = text
        if is_data_unready_text(text):
            saw_unready = True
        else:
            page_id = extract_labeled_value(lines, "产品ID")
            if page_id == url_product_id:
                return "ready"
            if re.fullmatch(r"\d+", page_id):
                return "product_mismatch"
        time.sleep(1)
    return "data_unready" if saw_unready or is_data_unready_text(last_text) else "timeout"


def clean_metric_value(value):
    val = normalize_text(value)
    if not val or val in {"-", "--", "R$", "Rp", "IDR", "₱", "PHP", "￥", "¥", "R$ ￥"}:
        return ""
    return val


def first_visible_locator(page, selectors):
    for selector in selectors:
        loc = page.locator(selector)
        try:
            for i in range(min(loc.count(), 5)):
                item = loc.nth(i)
                if item.is_visible(timeout=1000):
                    return item
        except Exception:
            continue
    return None


def find_search_input(page):
    return first_visible_locator(page, [
        "input[placeholder='请输入商品ID或者商品链接']",
        "input[placeholder*='商品'][placeholder*='链接']",
        "input[placeholder*='商品ID']",
        "textarea[placeholder*='商品']",
    ])


def find_search_button(page):
    return first_visible_locator(page, [
        "button.zx-search-button",
        ".zx-search-button",
        "button:has-text('搜索')",
        "[role='button']:has-text('搜索')",
    ])


def wait_for_home_ready(home_page, timeout_ms=180000):
    print('等待首页；若出现登录或安全验证，请在此窗口手动完成，脚本会自动继续。', flush=True)
    deadline = time.time() + timeout_ms / 1000
    warned_captcha = False

    while time.time() < deadline:
        search_input = find_search_input(home_page)
        search_button = find_search_button(home_page)
        if search_input and search_button:
            return True

        text = "\n".join(get_visible_lines(home_page))
        if is_captcha_text(text) and not warned_captcha:
            print("⚠️ 知虾触发安全验证，请在弹出的 Chrome 窗口里手动完成滑块验证。")
            print("   完成后脚本会自动继续，最多等待 3 分钟。")
            warned_captcha = True
        time.sleep(2)

    print("❌ 等待首页搜索框超时，请确认已登录并完成安全验证。")
    return False


def resolve_product_id(scraped_product_id, url_product_id):
    scraped = normalize_text(scraped_product_id)
    if scraped == url_product_id:
        return scraped, ""
    if re.fullmatch(r"\d+", scraped):
        return url_product_id, f"页面产品ID与链接不符：{scraped}，未采集该页面的销售数据"
    return url_product_id, f"页面产品ID无效，已使用链接ID：{scraped}" if scraped else "页面产品ID为空，已使用链接ID"


def selected_site_matches(text, site_code):
    """Accept the old labeled value or the new site's exact navbar button text."""
    clean = normalize_text(text)
    match = re.search(r"站点\s*[:：]\s*(.+)", clean)
    if not match:
        return any(clean.casefold() == label.casefold() for label in SITES[site_code]["labels"])
    selected = match.group(1).strip()
    return any(re.match(re.escape(label) + r"(?:\s|$|[（(])", selected, re.I)
               for label in SITES[site_code]["labels"])


def ensure_site(page, site_code):
    """Search only after the selected market has been positively confirmed."""
    site = SITES[site_code]
    try:
        menu = first_visible_locator(page, ["button.site-switch-entry"])
        if menu is None:
            menu = page.get_by_text(re.compile(r'站点\s*[:：]')).first
        menu.wait_for(state='visible', timeout=15000)
        if not selected_site_matches(menu.inner_text(), site_code):
            menu.click()
            options = re.compile("^(?:" + "|".join(re.escape(x) for x in site["labels"]) + ")$", re.I)
            choices = page.get_by_text(options, exact=True)
            deadline = time.time() + 10
            clicked = False
            while time.time() < deadline and not clicked:
                for index in range(choices.count()):
                    choice = choices.nth(index)
                    if choice.is_visible():
                        choice.click(timeout=5000)
                        clicked = True
                        break
                if not clicked:
                    time.sleep(0.5)
            if not clicked:
                raise RuntimeError("站点列表中没有可见的目标站点")
        deadline = time.time() + 20
        while time.time() < deadline:
            if selected_site_matches(menu.inner_text(), site_code):
                if not wait_for_home_ready(page, timeout_ms=30000):
                    return False
                if not selected_site_matches(menu.inner_text(), site_code):
                    return False
                print(f'✅ 已确认{site["name"]}站点（{site["currency"]}）', flush=True)
                return True
            time.sleep(1)
    except Exception:
        pass
    print(f'❌ 未能确认{site["name"]}站点，跳过该链接，防止串站。')
    return False


def assess_basic_status(state, basic):
    reasons = []
    status = "成功"

    if state == "data_unready":
        status = "页面数据更新中"
        reasons.append("知虾提示数据最晚14:00更新完成")
        basic["商品名称"] = ""
    elif state == "timeout":
        status = "加载未确认"
        reasons.append("等待后仍未确认到链接中的产品ID")
    elif state == "product_mismatch":
        status = "商品不匹配"
        reasons.append("详情页产品ID与输入链接不符")

    if is_invalid_title(basic.get("商品名称", "")):
        basic["商品名称"] = ""
        if status == "成功":
            status = "基础信息缺失"
        reasons.append("未识别到有效商品名称")

    if status == "成功" and not basic.get("店铺ID"):
        status = "基础信息缺失"
        reasons.append("未识别到店铺ID")

    return status, "；".join(dict.fromkeys(r for r in reasons if r))


def project_path(value):
    return BASE_DIR / Path(value)


def read_urls(url_files=None, site_code="auto"):
    use_defaults = url_files is None
    if use_defaults:
        sites = SITES.values() if site_code == "auto" else [SITES[site_code]]
        url_files = [site["url_file"] for site in sites]
    urls = []
    for filename in url_files:
        path = project_path(filename)
        try:
            with path.open("r", encoding="utf-8-sig") as source:
                batch = [line.strip() for line in source
                         if line.strip() and not line.lstrip().startswith("#")]
        except FileNotFoundError:
            if use_defaults:
                continue
            raise
        print(f"[INFO] 从 {path} 读取了 {len(batch)} 个链接")
        urls.extend(batch)
    return urls


def parse_product_url(url):
    """Validate market and extract IDs only from the product path, never tracking parameters."""
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    site_code = next((code for code, site in SITES.items()
                      if host in {site["domain"], "www." + site["domain"], "m." + site["domain"]}), None)
    if parsed.scheme not in {"http", "https"} or not site_code:
        raise ValueError("只支持印尼 shopee.co.id 和菲律宾 shopee.ph 的商品完整链接；短链接请先在浏览器打开并复制完整地址")
    path = unquote(parsed.path).rstrip("/")
    match = re.search(r"(?:^|[-/])i\.(\d+)\.(\d+)$", path)
    if not match:
        match = re.fullmatch(r"/product/(\d+)/(\d+)", path)
    if not match:
        raise ValueError("未识别到店铺ID和产品ID，请使用含 -i.店铺ID.产品ID 或 /product/店铺ID/产品ID 的链接")
    return site_code, match.group(1), match.group(2)


def prepare_products(urls, site_code="auto"):
    products, seen, errors = [], set(), []
    for index, url in enumerate(urls, 1):
        try:
            code, shop_id, product_id = parse_product_url(url)
            if site_code != "auto" and code != site_code:
                raise ValueError(f"该链接属于{SITES[code]['name']}，与指定的{SITES[site_code]['name']}站点不符")
        except ValueError as exc:
            errors.append(f"第 {index} 个链接：{exc}\n  {url}")
            continue
        key = (code, shop_id, product_id)
        if key in seen:
            print(f"[INFO] 跳过重复商品：{code.upper()} / {product_id}")
            continue
        seen.add(key)
        products.append({"url": url, "site_code": code, "shop_id": shop_id, "product_id": product_id})
    if errors:
        raise ValueError("链接检查未通过，请修正后重新运行：\n" + "\n".join(errors))
    return products


def search_and_get_new_tab(context, home_page, url):
    """在首页搜索，并等待/返回新打开的标签页对象"""
    search_input = find_search_input(home_page)
    search_button = find_search_button(home_page)
    if not search_input or not search_button:
        print("  -> ❌ 找不到首页搜索框或搜索按钮")
        return None

    search_input.click()
    time.sleep(0.5)
    search_input.fill("")
    search_input.fill(url)
    time.sleep(1)
    home_page.keyboard.press("Escape")
    time.sleep(0.5)

    print("  -> 点击搜索，等待新标签页打开...")
    try:
        with context.expect_page(timeout=15000) as page_info:
            search_button.click()
        new_page = page_info.value
        try:
            new_page.wait_for_load_state("domcontentloaded", timeout=20000)
        except Exception:
            print("  -> ⚠️ 新标签页加载较慢，继续等待页面内容")
        try:
            new_page.wait_for_selector(".metric-title, body", timeout=20000)
        except Exception:
            print("  -> ⚠️ 未等到指标区，但新标签页已打开，继续尝试抓取")
        print("  -> ✅ 新标签页已打开")
        return new_page
    except Exception as e:
        print(f"  -> ❌ 等待新标签页失败: {e}")
        return None


def scrape_basic_info(page):
    """
    抓取商品基础信息（页面顶部区域）。
    策略：用 JS 逐字段查找——找到包含该标签文字的 span/div，
    取其紧跟的兄弟元素或父容器中标签后的值。
    """
    info = {
        "商品名称": "", "产品ID": "", "品牌": "", "店铺类型": "",
        "店铺名称": "", "店铺ID": "", "上架时间": "", "类目路径": ""
    }

    try:
        lines = get_visible_lines(page)

        info["商品名称"] = extract_title_from_page(page, lines)
        info["产品ID"]   = extract_labeled_value(lines, "产品ID")
        info["品牌"]     = extract_labeled_value(lines, "品牌")
        info["店铺类型"] = extract_labeled_value(lines, "店铺类型")
        info["店铺名称"] = extract_labeled_value(lines, "店铺名称")
        info["店铺ID"]   = extract_labeled_value(lines, "店铺ID")
        info["上架时间"] = extract_labeled_value(lines, "上架时间")
        info["类目路径"] = extract_labeled_value(lines, "类目路径")
        if info["类目路径"] in {"()", "（ ）", "（）"}:
            info["类目路径"] = ""

        # 清理品牌：如果抓到导航菜单的词（如"分析"），则置空
        nav_noise = {"分析", "首页", "管理", "导航", "监控", "选品", "工具"}
        if info["品牌"] in nav_noise:
            info["品牌"] = ""

        filled = sum(1 for v in info.values() if v)
        print(f"  -> ✅ 商品基础信息: {filled}/8 个字段有值")

    except Exception as e:
        print(f"  -> ⚠️ 商品基础信息抓取出错: {e}")

    return info



def scrape_overview(page):
    """
    抓取核心指标 + 销售指标（销售数据概览）。
    知虾结构: .metric-title + .metric-value 在同一父容器里。
    """
    overview = {}

    field_map = {
        "总销量": "总销量",
        "产品排名": "产品排名",
        "累计评论数": "累计评论数",
        "累计点赞数": "累计点赞数",
        "折扣价": "折扣价",
        "产品评分": "产品评分",
        "近一日销量": "近一日销量",
        "近7天销量": "近7天销量",
        "近30天销量": "近30天销量",
        "近一日销售额": "近一日销售额",
        "近7天销售额": "近7天销售额",
        "近30天销售额": "近30天销售额",
    }

    try:
        if is_data_unready_text("\n".join(get_visible_lines(page))):
            print("  -> ⚠️ 页面提示数据更新中，跳过销售数据概览")
            return overview

        titles = page.locator(".metric-title")
        count = titles.count()

        for i in range(count):
            raw = titles.nth(i).inner_text().strip()
            title_text = raw.split("\n")[0].strip()

            matched_key = None
            for page_field, col_name in field_map.items():
                if page_field in title_text:
                    matched_key = col_name
                    break

            if not matched_key:
                continue

            val = ""
            # 方法1：找 following-sibling 里含 value/number 的元素
            try:
                value_el = titles.nth(i).locator(
                    "xpath=following-sibling::*[contains(@class,'metric-value') "
                    "or contains(@class,'value') or contains(@class,'number')]"
                ).first
                if value_el.count() > 0:
                    val = clean_metric_value(value_el.inner_text().strip().split("\n")[0].strip())
            except:
                pass

            # 方法2：取父容器文字，去掉 title 行后取第一个有值的行
            if not val:
                try:
                    parent_text = titles.nth(i).locator("xpath=..").inner_text().strip()
                    for line in parent_text.split("\n"):
                        line = clean_metric_value(line)
                        if line and line != title_text and "环比" not in line:
                            val = line
                            break
                except:
                    pass

            if val:
                overview[matched_key] = val

        print(f"  -> ✅ 销售数据概览: 抓取到 {len(overview)} 个字段")

    except Exception as e:
        print(f"  -> ⚠️ 销售数据概览抓取出错: {e}")

    return overview


def detail_headers(site_code):
    symbol = SITES[site_code]["symbol"]
    return [
        "日期", f"日折扣价{symbol}", "日折扣价¥",
        "日销量", "周销量", "月销量",
        f"日销售额{symbol}", f"周销售额{symbol}", f"月销售额{symbol}",
        "累计点赞数", "累计评论数",
    ]


def scrape_detail_table(page, site_code):
    """
    抓取销售数据明细表格（近30天）。
    知虾表格是 el-table，部分 td 含多行数据（用换行分隔）：
      - 日折扣价：站点本币价格（Rp / ₱）换行 ¥价格（人民币参考价）
      - 日销量列：日销量 换行 周销量 换行 月销量
      - 日销售额列：日销售额 换行 周销售额 换行 月销售额
      - 点赞/评论列：累计点赞数 换行 累计评论数
    """
    try:
        # 先滚动页面让明细区域可见，再操作按钮
        page.evaluate("window.scrollTo(0, document.body.scrollHeight * 0.5)")
        time.sleep(1.5)

        # 确保近30天激活
        try:
            btn_30 = page.locator("button:has-text('近30天')").first
            if btn_30.count() > 0 and btn_30.is_visible():
                btn_30.click()
                time.sleep(2)
        except:
            pass

        # 滚动到销售数据明细 tab
        try:
            # 知虾的 tab 栏通常在图表上方，文字是"销售数据明细"
            tab = page.locator(".el-tabs__item, .tab-item, [role='tab']").filter(has_text="销售数据明细").first
            if tab.count() > 0 and tab.is_visible():
                tab.scroll_into_view_if_needed()
                tab.click()
                time.sleep(1.5)
        except:
            pass

        # 找表格：取所有 el-table 里包含"日期"列的那个
        # 用 JS 拿到明细表格的所有行数据，避免 Playwright locator 超时
        raw_data = None
        # Live PH pages may load their daily table well after the summary metrics.
        # Allow up to a minute instead of treating a slow response as missing data.
        max_attempts = 30
        for attempt in range(max_attempts):
            page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            time.sleep(2)
            raw_data = page.evaluate("""
                () => {
                    // 找到包含"日期"列的表格（排除只有汇总数据的小表）
                    const tables = document.querySelectorAll('.el-table');
                    let targetTable = null;
                    for (const t of tables) {
                        const headers = t.querySelectorAll('.el-table__header th .cell');
                        for (const h of headers) {
                            if (h.textContent.trim() === '日期') {
                                // 确认这是明细表（有多行数据）
                                const bodyRows = t.querySelectorAll('.el-table__body tbody tr');
                                if (bodyRows.length > 0) {
                                    targetTable = t;
                                    break;
                                }
                            }
                        }
                        if (targetTable) break;
                    }

                    if (!targetTable) return null;

                    // 提取所有 tbody tr
                    const rows = targetTable.querySelectorAll('.el-table__body tbody tr');
                    const result = [];
                    for (const row of rows) {
                        const cells = row.querySelectorAll('td');
                        const cellData = [];
                        for (const cell of cells) {
                            cellData.push(cell.innerText.trim());
                        }
                        if (cellData.some(c => c)) {
                            result.push(cellData);
                        }
                    }
                    return result;
                }
            """)
            if raw_data:
                break
            print(f"  -> 明细表暂未渲染，重试 {attempt + 1}/{max_attempts}")

        if not raw_data:
            print("  -> ⚠️ 未找到销售数据明细表格（JS方式）")
            return [], []

        parsed_rows = []
        for cell_texts in raw_data:
            parsed = _parse_detail_row(cell_texts, site_code)
            if parsed:
                parsed_rows.append(parsed)

        headers = detail_headers(site_code)

        print(f"  -> ✅ 销售数据明细: 抓取到 {len(parsed_rows)} 行数据")
        return headers, parsed_rows

    except Exception as e:
        print(f"  -> ⚠️ 销售数据明细抓取出错: {e}")
        return [], []


def parse_price_cell(text, site_code):
    """Keep raw amounts and separators, with CNY always in its reference column."""
    parts = [p.strip() for p in text.splitlines() if p.strip() and "环比" not in p]
    units = {"Rp", "IDR", "₱", "PHP", "¥", "￥", "CNY", "RMB"}
    joined = []
    index = 0
    while index < len(parts):
        part = parts[index]
        if part in units and index + 1 < len(parts) and re.search(r"\d", parts[index + 1]):
            part += " " + parts[index + 1]
            index += 1
        joined.append(part)
        index += 1
    local, cny = "", ""
    local_prefix = r"^(?:" + re.escape(SITES[site_code]["symbol"]) + "|" + SITES[site_code]["currency"] + ")"
    for part in joined:
        if re.match(r"^(?:¥|￥|CNY|RMB)", part, re.I):
            cny = clean_metric_value(part)
        elif re.match(local_prefix, part, re.I) or not local:
            local = clean_metric_value(part)
    return local, cny


def _parse_detail_row(cell_texts, site_code):
    """
    把一行 td 的 innerText 列表解析成固定11列。
    过滤掉"环比"行，按换行拆分多值单元格。
    """
    def split_clean(text, n):
        """按换行拆分，过滤环比行，补足 n 个值"""
        parts = [p.strip() for p in text.split("\n") if p.strip() and "环比" not in p]
        while len(parts) < n:
            parts.append("")
        return parts[:n]

    if len(cell_texts) < 5:
        return None

    try:
        date_val   = cell_texts[0].strip()
        if not re.fullmatch(r"\d{4}[-/]\d{1,2}[-/]\d{1,2}", date_val):
            return None
        price_p    = parse_price_cell(cell_texts[1], site_code)
        vol_p      = split_clean(cell_texts[2] if len(cell_texts) > 2 else "", 3)
        sales_p    = split_clean(cell_texts[3] if len(cell_texts) > 3 else "", 3)
        like_p     = split_clean(cell_texts[4] if len(cell_texts) > 4 else "", 2)

        return [
            date_val,
            price_p[0], price_p[1],
            vol_p[0], vol_p[1], vol_p[2],
            sales_p[0], sales_p[1], sales_p[2],
            like_p[0], like_p[1],
        ]
    except:
        return None


def extract_product_id_from_url(url):
    return parse_product_url(url)[2]


def product_metadata(product, index):
    site = SITES[product["site_code"]]
    return {
        "序号": index, "站点": site["name"], "站点代码": product["site_code"].upper(),
        "币种": site["currency"], "来源链接": product["url"], "产品ID": product["product_id"],
    }


def collect_product(detail_page, product, index):
    url_product_id = product["product_id"]
    state = wait_for_product_page_state(detail_page, url_product_id)
    if state == "timeout":
        print("  -> 详情页加载超时，刷新后再等一次")
        try:
            detail_page.reload(wait_until="domcontentloaded", timeout=30000)
        except Exception:
            pass
        state = wait_for_product_page_state(detail_page, url_product_id, timeout_ms=45000)

    basic = scrape_basic_info(detail_page)
    page_product_id = normalize_text(basic.get("产品ID", ""))
    page_shop_id = normalize_text(basic.get("店铺ID", ""))
    _, id_reason = resolve_product_id(page_product_id, url_product_id)
    if page_product_id and page_product_id != url_product_id:
        state = "product_mismatch"
    elif not page_product_id and state == "ready":
        state = "timeout"
    status, reason = assess_basic_status(state, basic)
    reasons = [text for text in (reason, id_reason) if text]
    if page_shop_id and page_shop_id != product["shop_id"]:
        status = "商品不匹配"
        reasons.append("详情页店铺ID与链接不符，未采集销售数据")
    basic.update(product_metadata(product, index))

    overview, headers, rows = {}, [], []
    if status == "成功":
        overview = scrape_overview(detail_page)
        headers, rows = scrape_detail_table(detail_page, product["site_code"])
        if not overview:
            reasons.append("未采集到销售数据概览")
        if not rows:
            reasons.append("未采集到近30天日销明细")
        if not overview or not rows:
            status = "部分成功"
    if status == "商品不匹配":
        # Do not attribute a different product's identity fields to the requested link.
        for field in ("商品名称", "品牌", "店铺类型", "店铺名称", "店铺ID", "上架时间", "类目路径"):
            basic[field] = ""
    basic["抓取状态"] = status
    basic["异常原因"] = "；".join(dict.fromkeys(reasons))
    overview.update(product_metadata(product, index))
    overview["抓取状态"] = status
    overview["异常原因"] = basic["异常原因"]
    overview["日销明细行数"] = len(rows)
    return basic, overview, headers, rows


def write_results(destination, all_basic, all_overview, all_details):
    """Write one combined workbook; destination can be a path or an in-memory stream."""
    import pandas as pd
    from openpyxl.styles import Border, Side

    edge = Side(style="thin", color="B7B7B7")
    grid = Border(top=edge, bottom=edge, left=edge, right=edge)
    basic_cols = ["序号", "站点", "站点代码", "币种", "来源链接", "抓取状态", "异常原因",
                  "商品名称", "产品ID", "品牌", "店铺类型", "店铺名称", "店铺ID", "上架时间", "类目路径"]
    overview_cols = ["序号", "站点", "站点代码", "币种", "产品ID", "来源链接", "抓取状态", "异常原因",
                     "总销量", "产品排名", "累计评论数", "累计点赞数", "折扣价", "产品评分",
                     "近一日销量", "近7天销量", "近30天销量", "近一日销售额", "近7天销售额", "近30天销售额",
                     "日销明细行数"]
    with pd.ExcelWriter(destination, engine="openpyxl") as writer:
        for records, columns, name in (
            (all_basic, basic_cols, "商品基础信息"), (all_overview, overview_cols, "销售数据概览"),
        ):
            if records:
                pd.DataFrame(records).reindex(columns=columns).to_excel(writer, sheet_name=name, index=False)
        used_names = set(writer.sheets)
        for (code, shop_id, product_id), (headers, rows) in all_details.items():
            base_name = f"销售数据明细_{code.upper()}_{product_id}"
            sheet_name = base_name[:31]
            suffix = 2
            while sheet_name in used_names:
                tail = f"_{suffix}"
                sheet_name = base_name[:31 - len(tail)] + tail
                suffix += 1
            used_names.add(sheet_name)
            pd.DataFrame(rows, columns=headers).to_excel(writer, sheet_name=sheet_name, index=False)
            for column in ("B", "G", "H", "I"):
                writer.sheets[sheet_name].column_dimensions[column].width = 20
        for sheet in writer.sheets.values():
            for row in sheet.iter_rows():
                for cell in row:
                    cell.border = grid
                    # Treat text from web pages as data, including strings beginning with "=".
                    if cell.data_type in {"f", "e"}:
                        cell.data_type = "s"


def build_argument_parser():
    parser = argparse.ArgumentParser(description="知虾印尼 / 菲律宾商品采集，一次生成一个合并 Excel")
    parser.add_argument("--site", choices=["auto", "id", "ph"], default="auto",
                        help="auto 按链接切换站点；id 只采印尼；ph 只采菲律宾")
    parser.add_argument("--url-file", nargs="+", help="指定一个或多个链接文件；相对路径按脚本目录解析")
    parser.add_argument("--output-dir", type=project_path, default=OUTPUT_DIR,
                        help="Excel 保存目录，默认项目内的 outputs；相对路径按脚本目录解析")
    parser.add_argument("--check-links", action="store_true", help="只检查链接、站点及去重，不打开浏览器")
    return parser


def run(argv=None):
    configure_console()
    args = build_argument_parser().parse_args(argv)
    try:
        products = prepare_products(read_urls(args.url_file, args.site), args.site)
    except (OSError, UnicodeError, ValueError) as exc:
        print(f"❌ {exc}")
        return 1
    if not products:
        print("❌ 没有商品链接。请填写 urls_id.txt（印尼）和 / 或 urls_ph.txt（菲律宾），每行一个完整链接。")
        return 1
    for product in products:
        print(f"[检查通过] {SITES[product['site_code']]['name']} / 商品 {product['product_id']}")
    if args.check_links:
        print(f"✅ 共 {len(products)} 个不重复商品；尚未打开浏览器或开始采集。")
        return 0
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("❌ 缺少浏览器采集依赖，请先按 README.md 安装 requirements.txt。")
        return 1

    all_basic, all_overview, all_details = [], [], {}
    with sync_playwright() as p, browser_session(p) as context:
        home_page = context.new_page()
        try:
            home_page.goto(ZHIXIA_HOME, wait_until="domcontentloaded", timeout=45000)
        except Exception:
            print("⚠️ 知虾首页加载较慢，继续等待首页内容")
        if not wait_for_home_ready(home_page):
            return 1
        for index, product in enumerate(products, 1):
            print(f"\n[{index}/{len(products)}] {SITES[product['site_code']]['name']}：{product['url']}")
            detail_page = None
            try:
                if not ensure_site(home_page, product["site_code"]):
                    raise RuntimeError("未确认目标站点，未搜索该商品")
                detail_page = search_and_get_new_tab(context, home_page, product["url"])
                if detail_page is None:
                    raise RuntimeError("未能打开商品详情页，请检查登录、安全验证或账号权限")
                basic, overview, headers, rows = collect_product(detail_page, product, index)
                if rows:
                    key = (product["site_code"], product["shop_id"], product["product_id"])
                    all_details[key] = (headers, rows)
            except Exception as exc:
                basic = product_metadata(product, index)
                reason = str(exc) if type(exc) is RuntimeError else f"采集失败（{type(exc).__name__}），请检查浏览器页面或重试"
                basic.update({"抓取状态": "失败", "异常原因": reason})
                overview = dict(basic)
            finally:
                if detail_page is not None and not detail_page.is_closed():
                    detail_page.close()
            all_basic.append(basic)
            all_overview.append(overview)
            print(f"  -> {basic['抓取状态']} {basic.get('异常原因', '')}")
            time.sleep(1)

    success_count = sum(row["抓取状态"] in {"成功", "部分成功"} for row in all_basic)
    if not success_count:
        print("❌ 本次全部商品未取得可确认的数据，不生成空 Excel。请检查站点、登录、账号权限或安全验证。")
        return 1
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    markets = "_".join(code.upper() for code in SITES if any(p["site_code"] == code for p in products))
    final_excel = args.output_dir / f"知虾抓取结果_{markets}_{timestamp}.xlsx"
    try:
        args.output_dir.mkdir(parents=True, exist_ok=True)
        write_results(final_excel, all_basic, all_overview, all_details)
    except ImportError:
        print("❌ 缺少 Excel 导出依赖，请按 README.md 安装 requirements.txt。")
        return 1
    except OSError as exc:
        print(f"❌ 无法保存 Excel：{exc}")
        return 1
    print(f"\n🎉 已导出 {len(all_basic)} 个商品记录（取得数据 {success_count} 个）：{final_excel}")
    print("请查看“抓取状态”和“异常原因”，部分成功或失败的商品可单独重试。")
    return 0


if __name__ == "__main__":
    raise SystemExit(run())
