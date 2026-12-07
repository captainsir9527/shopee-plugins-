"""Open a dedicated Chrome profile stored outside the project directory."""
import os
from contextlib import contextmanager
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
PROFILE_DIR = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "zhixia-shopee-collector" / "chrome"


@contextmanager
def browser_session(playwright):
    PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    context = playwright.chromium.launch_persistent_context(
        user_data_dir=str(PROFILE_DIR),
        channel="chrome",
        headless=False,
        viewport={"width": 1920, "height": 1080},
    )
    try:
        yield context
    finally:
        context.close()
