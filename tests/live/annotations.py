"""Use real Chrome and the real workbench to annotate a disposable Illustrator file."""

import json
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


def main(base, paper):
    assert base.startswith("http://127.0.0.1:")
    assert paper.name == "paper" and paper.parent.name.startswith("pa-live-")
    assert (paper / "figures/arrows.ai").is_file()
    assert not (paper / "figures/arrows-revised.ai").exists()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            channel="chrome",
            headless=True,
            args=[
                "--disable-background-networking",
                "--disable-sync",
                "--no-first-run",
            ],
        )
        try:
            ctx = browser.new_context(
                viewport={"width": 1620, "height": 980}, locale="zh-CN"
            )
            page = ctx.new_page()
            page.set_default_timeout(20000)
            errors = []
            calls = []
            page.on("pageerror", lambda exc: errors.append(type(exc).__name__))
            page.on(
                "response",
                lambda res: (
                    calls.append(res.status)
                    if res.url.endswith("/api/figure/apply-annotations")
                    else None
                ),
            )
            page.goto(base, wait_until="domcontentloaded")
            page.locator("#tabImg").click()
            page.locator("#imgSelect").select_option("figures/arrows.png")
            page.locator("#imgStageBox img").click()
            submit = page.locator("#lbSubmitIllustratorBtn")
            expect(submit).to_be_enabled(timeout=20000)
            expect(page.locator("#lbSourceStatus")).to_contain_text("figures/arrows.ai")
            # Measure after the lightbox entrance animation. Its initial transform scales
            # the canvas and can shift a narrow drag to the wrong line.
            page.locator("#figLightboxModal .lb-shell").evaluate(
                "el => Promise.all(el.getAnimations().map(a => a.finished))"
            )
            bounds = page.locator("#lbCanvasWrap").bounding_box()
            assert bounds and bounds["height"] > 200
            for idx, center in enumerate([0.25, 0.5]):
                if idx:
                    page.locator('[data-lbtool="ellipse"]').click()
                # Drag exactly along the first shaft, then draw an ellipse around the second.
                half_height = 0.05 if idx else 0
                page.mouse.move(
                    bounds["x"] + 0.32 * bounds["width"],
                    bounds["y"] + (center - half_height) * bounds["height"],
                )
                page.mouse.down()
                page.mouse.move(
                    bounds["x"] + 0.68 * bounds["width"],
                    bounds["y"] + (center + half_height) * bounds["height"],
                    steps=8,
                )
                page.mouse.up()
            pins = page.locator("#lbAnnotList [data-ann-card]")
            expect(pins).to_have_count(2)
            note = "#1和#2颜色改成紫色，线型改成虚线"
            page.locator("#lbGlobalNoteInput").fill(note)
            prompt = page.locator("dialog.review-dialog[open]")
            submit.click()
            expect(prompt).to_contain_text("未保存的修改", timeout=40000)
            prompt.get_by_text("返回批注", exact=True).click()
            page.locator("#lbReloadBtn").click()
            expect(submit).to_be_enabled(timeout=20000)
            expect(pins).to_have_count(2)
            expect(page.locator("#lbGlobalNoteInput")).to_have_value(note)
            submit.click()
            expect(prompt).to_contain_text("未保存的修改", timeout=40000)
            with page.expect_response(
                "**/api/illustrator/publish", timeout=100000
            ) as result:
                prompt.get_by_text("使用上次保存的版本", exact=True).click()
            assert not result.value.json().get("overwritten")
            assert result.value.ok
            expect(page.locator("#figLightboxModal")).to_be_hidden(timeout=20000)
            expect(page.locator("#imgSelect")).to_have_value(
                "figures/arrows-revised.png"
            )
            for ext in ("ai", "png", "pdf"):
                assert (paper / f"figures/arrows-revised.{ext}").stat().st_size > 1000
            assert calls == [409, 409, 200], calls
            expect(prompt).to_have_count(0)
            files = [paper / f"figures/panels.{ext}" for ext in ("ai", "png", "pdf")]

            def versions():
                return [p.read_bytes() for p in files]

            def mark_group(note):
                page.locator("#imgSelect").select_option("figures/panels.png")
                page.locator("#imgStageBox img").click()
                expect(submit).to_be_enabled()
                page.locator('[data-lbtool="rect"]').click()
                page.locator("#figLightboxModal .lb-shell").evaluate(
                    "el => Promise.all(el.getAnimations().map(a => a.finished))"
                )
                rect = page.locator("#lbCanvasWrap").bounding_box()
                page.mouse.move(
                    rect["x"] + 0.11 * rect["width"], rect["y"] + 0.18 * rect["height"]
                )
                page.mouse.down()
                page.mouse.move(
                    rect["x"] + 0.52 * rect["width"],
                    rect["y"] + 0.57 * rect["height"],
                    steps=8,
                )
                page.mouse.up()
                expect(pins).to_have_count(1)
                page.locator("#lbGlobalNoteInput").fill(note)

            def backups():
                return set((paper / "tmp/backups").glob("*/manifest.json"))

            before = versions()
            existing = backups()
            mark_group("#1填充改为紫色")
            expect(page.locator("#lbSaveMode")).to_have_value("copy")
            ask = page.locator("#lbSubmitChatAgentBtn")
            plan = page.locator("#lbPlan")
            ask.click()
            expect(plan).to_be_visible(timeout=50000)
            expect(plan).to_contain_text("#800080")
            page.locator("#lbPlanCancel").click()
            expect(plan).to_be_hidden()
            expect(pins).to_have_count(1)
            expect(ask).to_be_enabled()
            assert versions() == before
            ask.click()
            expect(plan).to_be_visible(timeout=50000)
            page.locator("#lbPlanPreview").click()
            image = page.locator("#lbPlanImage")
            expect(image).to_be_visible(timeout=90000)
            assert image.evaluate("i=>i.naturalWidth") > 200
            assert versions() == before
            page.locator("#lbPlanMode").select_option("overwrite")
            expect(page.locator("#lbPlanHint")).to_contain_text("不留备份")
            with page.expect_response(
                "**/api/illustrator/publish", timeout=60000
            ) as saved:
                page.locator("#lbPlanApply").click()
            data = saved.value.json()
            assert (
                data["overwritten"]
                and not data.get("backupDir")
                and not data.get("warning")
            ), data
            expect(page.locator("#figLightboxModal")).to_be_hidden()
            expect(page.locator("#imgSelect")).to_have_value("figures/panels.png")
            assert calls == [409, 409, 200, 200, 200], calls
            assert backups() == existing
            colored = versions()
            assert all(a != b for a, b in zip(before, colored))
            assert not (paper / "figures/panels-revised.ai").exists()
            mark_group("#1整组右移5pt")
            page.locator("#lbSaveMode").select_option("backup")
            with page.expect_response(
                "**/api/illustrator/publish", timeout=140000
            ) as saved:
                submit.click()
            data = saved.value.json()
            assert data["overwritten"] and not data.get("warning"), data
            expect(page.locator("#figLightboxModal")).to_be_hidden()
            dest = Path(data["backupDir"])
            assert dest.parent == paper / "tmp/backups"
            assert [
                (dest / "files/figures" / p.name).read_bytes() for p in files
            ] == colored
            assert all(a != b for a, b in zip(colored, versions()))
            assert calls == [409, 409, 200, 200, 200, 200], calls
            assert not errors, errors
            print(
                json.dumps(
                    {
                        "browser": browser.version,
                        "pins": 2,
                        "requests": calls,
                        "singlePreviewPublish": True,
                        "backupVerified": True,
                        "errors": errors,
                    }
                )
            )
        finally:
            browser.close()


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]).resolve())
