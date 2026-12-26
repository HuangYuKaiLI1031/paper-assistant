"""Exercise the live corpus cards and verification dialog in a clean Chrome profile."""

import hashlib
import json
import sys
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from playwright.sync_api import expect, sync_playwright


def main(base, paper):
    assert base.startswith("http://127.0.0.1:")
    assert paper.name == "paper" and paper.parent.name.startswith("pa-live-")
    records = json.loads(
        (paper / "corpora" / "index.json").read_text(encoding="utf-8")
    )["items"]
    assert len(records) == 2
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            channel="chrome",
            headless=True,
            args=[
                "--disable-background-networking",
                "--disable-sync",
                "--no-first-run",
                "--disable-component-update",
            ],
        )
        try:
            ctx = browser.new_context(
                viewport={"width": 1560, "height": 940}, locale="zh-CN"
            )
            page = ctx.new_page()
            issues = []
            calls = []
            page.on("pageerror", lambda err: issues.append(type(err).__name__))
            page.on("request", lambda req: calls.append(urlsplit(req.url).path))
            page.set_default_timeout(18000)
            page.goto(base, wait_until="domcontentloaded")
            details = {"browser": browser.version, "documents": []}
            with page.expect_response("**/api/corpora/overview") as res:
                page.locator("#openCorpusBtn").click()
            assert res.value.ok
            for track in ["domain", "journal"]:
                item = next(record for record in records if record["track"] == track)
                page.locator(f'[data-ctrack="{track}"]').click()
                card = page.locator("[data-corp-card]").filter(has_text=item["title"])
                expect(card).to_have_count(1)
                expect(card).to_contain_text("已获全文")
                card.click()
                drawer = page.locator("#corpusDetailBody")
                expect(drawer).to_be_visible()
                expect(drawer).to_contain_text("已保存本地 PDF")
                if pmc := item.get("pmcPublication"):
                    expect(drawer).to_contain_text("PMC 正式版 " + pmc["id"])
                    if pmc["license"]:
                        expect(drawer).to_contain_text(pmc["license"])
                link = drawer.locator("a[href*='/api/corpora/pdf']")
                expect(link).to_be_visible()
                url = urljoin(base, link.get_attribute("href"))
                assert url.startswith(base + "/api/corpora/pdf?")
                reply = ctx.request.get(url)
                assert reply.status == 200
                data = reply.body()
                local = (paper / item["localFileRel"]).resolve()
                assert local.is_relative_to(paper / "corpora")
                assert data.startswith(b"%PDF-")
                assert (
                    hashlib.sha256(data).digest()
                    == hashlib.sha256(local.read_bytes()).digest()
                )
                details["documents"].append(
                    {"track": track, "bytes": len(data), "status": reply.status}
                )
                page.locator("#corpusDetailCloseBtn").click()
            assert "/api/corpora/item-overview" not in calls
            page.locator("#corpusCloseBtn").click()
            page.locator("#openToolsBtn").click()
            page.locator("#toolBibSelect").select_option(value="verify.bib")
            with page.expect_response("**/api/tools/bib-verify", timeout=90000) as res:
                page.locator("#toolBibRunBtn").click()
            assert res.value.ok
            report = res.value.json()
            assert report["verifiedCount"] == 2 and report["conflictCount"] == 1
            assert report["serviceErrorCount"] == 0
            box = page.locator("#toolBibResultBox")
            expect(box).to_contain_text("出版年份不一致")
            expect(box).to_contain_text("resnet")
            assert not issues
            details.update(
                verified=2, conflicts=1, noAutoSummary=True, pageErrors=issues
            )
            print(json.dumps(details))
        finally:
            browser.close()


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]).resolve())
