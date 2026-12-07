"""Offline regression tests. No browser, login writes or on-disk workbooks."""
import io
import unittest
from contextlib import ExitStack
from unittest.mock import MagicMock, patch

from openpyxl import load_workbook
import main_scraper as scraper


ID_URL = "https://shopee.co.id/produk-i.123456789.987654321?extraParams=1234567890"
PH_URL = "https://shopee.ph/product/123456789/987654321"


def setUpModule():
    scraper.configure_console()


class ProductUrlTests(unittest.TestCase):
    def test_market_and_ids_ignore_query_parameters(self):
        self.assertEqual(scraper.parse_product_url(ID_URL), ("id", "123456789", "987654321"))
        self.assertEqual(scraper.parse_product_url(PH_URL), ("ph", "123456789", "987654321"))

    def test_mobile_and_www_links(self):
        for url in ["https://m.shopee.ph/produk-i.12.34/", "https://www.shopee.ph/product/12/34#detail"]:
            with self.subTest(url=url):
                self.assertEqual(scraper.parse_product_url(url), ("ph", "12", "34"))

    def test_invalid_markets_and_missing_ids_fail_closed(self):
        for url in [
            "https://shopee.com.br/produk-i.123.456", "https://s.shopee.ph/abc",
            "https://shopee.ph.evil.example/produk-i.123.456", "https://evil.example/?url=" + ID_URL,
            "https://shopee.ph/?product=123456789", "https://shopee.co.id/shop/123456789",
            "https://shopee.ph/title-i.123.456oops", "file://shopee.ph/product/123/456",
        ]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                scraper.parse_product_url(url)

    def test_duplicate_variants_collapse_but_markets_stay_distinct(self):
        products = scraper.prepare_products([ID_URL, ID_URL + "&model=2", PH_URL])
        self.assertEqual([p["site_code"] for p in products], ["id", "ph"])

    def test_explicit_market_rejects_other_country(self):
        with self.assertRaisesRegex(ValueError, "与指定的印尼站点不符"):
            scraper.prepare_products([PH_URL], "id")

    def test_bad_link_stops_the_entire_input_before_collection(self):
        with self.assertRaises(ValueError):
            scraper.prepare_products([ID_URL, "https://shopee.com.br/product/12/34"])

    def test_file_reader_handles_bom_comments_and_relative_paths(self):
        content = "\ufeff" + "  # 注释\n\n" + ID_URL + "\n"
        # utf-8-sig removes the BOM before the reader sees the text.
        content = content.encode("utf-8").decode("utf-8-sig")
        with patch.object(scraper.Path, "open", return_value=io.StringIO(content)) as opened:
            self.assertEqual(scraper.read_urls(["links.txt"]), [ID_URL])
            opened.assert_called_once_with("r", encoding="utf-8-sig")


class MarketSelectionTests(unittest.TestCase):
    def test_selected_value_is_required(self):
        for text in ["站点：印尼", "站点: 印度尼西亚", "站点：Indonesia"]:
            self.assertTrue(scraper.selected_site_matches(text, "id"))
        self.assertTrue(scraper.selected_site_matches("站点：菲律宾", "ph"))
        self.assertFalse(scraper.selected_site_matches("站点：巴西 印尼 菲律宾", "id"))
        self.assertFalse(scraper.selected_site_matches("印尼 菲律宾", "ph"))
        self.assertTrue(scraper.selected_site_matches("菲律宾", "ph"))
        self.assertTrue(scraper.selected_site_matches("印度尼西亚", "id"))

    def test_switches_from_brazil_and_confirms_new_selection(self):
        page = MagicMock()
        page.locator.return_value.count.return_value = 0
        menu = MagicMock()
        menu.inner_text.side_effect = ["站点：巴西", "站点：印尼", "站点：印尼"]
        choices = MagicMock()
        choices.count.return_value = 1
        choices.nth.return_value.is_visible.return_value = True
        page.get_by_text.side_effect = [MagicMock(first=menu), choices]
        with patch.object(scraper, "wait_for_home_ready", return_value=True):
            self.assertTrue(scraper.ensure_site(page, "id"))
        menu.click.assert_called_once()
        choices.nth.return_value.click.assert_called_once()

    def test_unconfirmed_site_is_rejected(self):
        page = MagicMock()
        page.locator.return_value.count.return_value = 0
        page.get_by_text.return_value.first.wait_for.side_effect = RuntimeError("没有站点菜单")
        self.assertFalse(scraper.ensure_site(page, "ph"))

    def test_new_navbar_site_button_is_confirmed(self):
        page = MagicMock()
        page.locator.return_value.count.return_value = 1
        menu = page.locator.return_value.nth.return_value
        menu.is_visible.return_value = True
        menu.inner_text.return_value = "菲律宾"
        with patch.object(scraper, "wait_for_home_ready", return_value=True):
            self.assertTrue(scraper.ensure_site(page, "ph"))
        menu.click.assert_not_called()


class MoneyAndDetailTests(unittest.TestCase):
    def test_original_amounts_and_currency_columns(self):
        for code, amount in [("id", "Rp25.000,50"), ("ph", "₱1,299.50")]:
            with self.subTest(code=code):
                row = scraper._parse_detail_row([
                    "2024-01-02", amount + "\n¥12.34", "10\n环比 2%\n20\n30",
                    amount + "\n" + amount + "\n" + amount, "40\n50",
                ], code)
                self.assertEqual(row, ["2024-01-02", amount, "¥12.34", "10", "20", "30",
                                       amount, amount, amount, "40", "50"])
                self.assertEqual(len(scraper.detail_headers(code)), len(row))
                self.assertIn(scraper.SITES[code]["symbol"], scraper.detail_headers(code)[1])

    def test_cny_only_does_not_become_local_price(self):
        self.assertEqual(scraper.parse_price_cell("¥8.00", "id"), ("", "¥8.00"))

    def test_reversed_and_separated_currency_labels(self):
        self.assertEqual(scraper.parse_price_cell("¥\n8.00\nRp\n25.000", "id"), ("Rp 25.000", "¥ 8.00"))
        self.assertEqual(scraper.parse_price_cell("₱99.00", "ph"), ("₱99.00", ""))

    def test_placeholders_and_non_date_rows_are_not_data(self):
        self.assertEqual(scraper.parse_price_cell("--\n¥5", "ph"), ("", "¥5"))
        self.assertIsNone(scraper._parse_detail_row(["暂无数据"] * 5, "id"))
        self.assertIsNone(scraper._parse_detail_row(["2024-01-02", "Rp25.000"], "id"))

    def test_daily_table_can_arrive_after_the_original_retry_limit(self):
        page = MagicMock()
        page.locator.return_value.count.return_value = 0
        page.locator.return_value.filter.return_value.first.count.return_value = 0
        attempts = []

        def evaluate(script):
            if "const tables" not in script:
                return None
            attempts.append(True)
            if len(attempts) <= 6:
                return None
            return [["2024-01-02", "₱ 100.00\n￥ 10.00", "10\n20\n30",
                     "₱ 1,000.00\n₱ 2,000.00\n₱ 3,000.00", "100\n200"]]

        page.evaluate.side_effect = evaluate
        with patch.object(scraper.time, "sleep"):
            headers, rows = scraper.scrape_detail_table(page, "ph")
        self.assertEqual(len(attempts), 7)
        self.assertEqual(headers[1], "日折扣价₱")
        self.assertEqual(rows[0][1], "₱ 100.00")


class CollectionTests(unittest.TestCase):
    def setUp(self):
        self.product = scraper.prepare_products([ID_URL])[0]

    def collect(self, page_product_id="987654321", shop_id="123456789", overview=None, rows=None):
        basic = {"产品ID": page_product_id, "店铺ID": shop_id, "商品名称": "Contoh produk asli"}
        with ExitStack() as stack:
            stack.enter_context(patch.object(scraper, "wait_for_product_page_state", return_value="ready"))
            stack.enter_context(patch.object(scraper, "scrape_basic_info", return_value=basic))
            overview_mock = stack.enter_context(patch.object(scraper, "scrape_overview", return_value=overview or {}))
            detail_mock = stack.enter_context(patch.object(scraper, "scrape_detail_table", return_value=([], rows or [])))
            result = scraper.collect_product(MagicMock(), self.product, 1)
        return result, overview_mock, detail_mock

    def test_wrong_product_is_not_scraped_or_attributed(self):
        (basic, overview, _, _), overview_mock, detail_mock = self.collect(page_product_id="111111111")
        self.assertEqual(basic["抓取状态"], "商品不匹配")
        self.assertEqual(basic["产品ID"], "987654321")
        self.assertEqual(basic["商品名称"], "")
        overview_mock.assert_not_called()
        detail_mock.assert_not_called()

    def test_wrong_shop_is_not_scraped(self):
        (basic, _, _, _), overview_mock, detail_mock = self.collect(shop_id="111111111")
        self.assertEqual(basic["抓取状态"], "商品不匹配")
        overview_mock.assert_not_called()
        detail_mock.assert_not_called()

    def test_missing_sales_is_partial_success(self):
        (basic, overview, _, _), _, _ = self.collect()
        self.assertEqual(basic["抓取状态"], "部分成功")
        self.assertIn("未采集到近30天日销明细", basic["异常原因"])
        self.assertEqual(overview["币种"], "IDR")

    def test_all_failed_run_never_exports(self):
        with ExitStack() as stack:
            stack.enter_context(patch.dict("sys.modules", {"playwright": MagicMock(), "playwright.sync_api": MagicMock()}))
            stack.enter_context(patch.object(scraper, "read_urls", return_value=[ID_URL]))
            stack.enter_context(patch.object(scraper, "browser_session", return_value=MagicMock()))
            stack.enter_context(patch.object(scraper, "wait_for_home_ready", return_value=True))
            stack.enter_context(patch.object(scraper, "ensure_site", return_value=False))
            stack.enter_context(patch.object(scraper.time, "sleep"))
            writer = stack.enter_context(patch.object(scraper, "write_results"))
            search = stack.enter_context(patch.object(scraper, "search_and_get_new_tab"))
            self.assertEqual(scraper.run([]), 1)
            writer.assert_not_called()
            search.assert_not_called()


class WorkbookTests(unittest.TestCase):
    def test_mixed_market_same_product_id_is_preserved(self):
        products = scraper.prepare_products([ID_URL, PH_URL])
        basic, overview, details = [], [], {}
        for index, product in enumerate(products, 1):
            code = product["site_code"]
            amount = "Rp25.000" if code == "id" else "₱99.00"
            metadata = scraper.product_metadata(product, index)
            basic.append(dict(metadata, 抓取状态="成功", 商品名称="=1+1"))
            overview.append(dict(metadata, 折扣价=amount))
            row = ["2024-01-02", amount, "¥1", "1", "7", "30", amount, amount, amount, "3", "4"]
            details[(code, product["shop_id"], product["product_id"])] = (scraper.detail_headers(code), [row])
        stream = io.BytesIO()
        scraper.write_results(stream, basic, overview, details)
        stream.seek(0)
        workbook = load_workbook(stream)
        try:
            self.assertEqual(workbook.sheetnames, ["商品基础信息", "销售数据概览",
                                                  "销售数据明细_ID_987654321", "销售数据明细_PH_987654321"])
            self.assertEqual(workbook["商品基础信息"].max_row, 3)
            self.assertEqual(workbook["商品基础信息"]["H2"].value, "=1+1")
            self.assertEqual(workbook["商品基础信息"]["H2"].data_type, "s")
            for sheet in workbook:
                for row in sheet.iter_rows():
                    for cell in row:
                        self.assertTrue(all(side.style == "thin" for side in (
                            cell.border.top, cell.border.bottom, cell.border.left, cell.border.right,
                        )))
            self.assertEqual(workbook["销售数据概览"]["D2"].value, "IDR")
            self.assertEqual(workbook["销售数据概览"]["D3"].value, "PHP")
            self.assertEqual(workbook["销售数据明细_ID_987654321"]["B1"].value, "日折扣价Rp")
            self.assertEqual(workbook["销售数据明细_PH_987654321"]["B1"].value, "日折扣价₱")
            self.assertEqual(workbook["销售数据明细_ID_987654321"]["B2"].value, "Rp25.000")
        finally:
            workbook.close()


if __name__ == "__main__":
    unittest.main()
