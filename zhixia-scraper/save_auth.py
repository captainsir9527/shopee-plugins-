"""Open the dedicated Chrome window for manual login and site verification."""
import argparse

from browser_session import browser_session
from main_scraper import ZHIXIA_HOME, configure_console, ensure_site, wait_for_home_ready


def run(argv=None):
    configure_console()
    parser = argparse.ArgumentParser(description="手动登录知虾并确认站点")
    parser.add_argument("--site", choices=["id", "ph"], default="id", help="id 印尼（默认），ph 菲律宾")
    args = parser.parse_args(argv)
    from playwright.sync_api import TimeoutError as PlaywrightTimeout, sync_playwright

    with sync_playwright() as playwright, browser_session(playwright) as context:
        page = context.new_page()
        try:
            page.goto(ZHIXIA_HOME, wait_until="domcontentloaded", timeout=45000)
        except PlaywrightTimeout:
            print("首页加载较慢，继续等待。")
        if wait_for_home_ready(page) and ensure_site(page, args.site):
            print("登录与站点确认完成。可以运行 main_scraper.py。")
            return 0
        print("未确认登录和站点，请检查浏览器中的登录状态或账号权限。")
        return 1


if __name__ == "__main__":
    raise SystemExit(run())
