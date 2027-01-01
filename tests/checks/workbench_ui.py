import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

app = Path(__file__).parent.resolve()
if not app.parent.name.startswith("pa-audit-") or app.name != "app":
    raise RuntimeError("Run through run.mjs")
root = Path(tempfile.mkdtemp(prefix="ui-", dir=app.parent / "fixtures"))
A = root / "Alpha"
B = root / "Beta"
home = root / "home"
A.mkdir()
B.mkdir()
home.mkdir()
a = A / "main.tex"
b = B / "main.tex"
a.write_bytes(b"Main Alpha\n")
b.write_bytes(b"Main Beta\n")
(A / "chap.tex").write_bytes(b"Alpha chapter\n")
(A / "windows.tex").write_bytes(b"one\r\ntwo\r\n")
(A / "notes.md").write_bytes(b"# Notes\n")
if "--more" in sys.argv:
    (B / "preview.pdf").write_bytes(b"%PDF-test-fixture")
    (B / "second.tex").write_bytes(b"Chapter Beta\n")
live = "--live" in sys.argv
if live:
    source = r"""\documentclass{article}
\begin{document}
RealBrowserFixture

Robust retrieval needs accurate labels. Readers can select a sentence.
The analysis improves recall.

\input{chap}
\end{document}
"""
    a.write_text(source, encoding="utf-8")
    (A / "corpora").mkdir()
    card = {
        "id": "fixture",
        "source": "crawled",
        "track": "domain",
        "title": "Synthetic reference",
        "authors": "Example, A.",
        "year": 2024,
    }
    (A / "corpora" / "index.json").write_text(
        json.dumps({"version": 2, "items": [card]}), encoding="utf-8"
    )
elif "--more" not in sys.argv:
    (A / "sample.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="20" height="10"/></svg>'
    )
    for k in range(1, 170):
        (A / f"zz-{k:03d}.txt").write_text("fixture")
ws = home / ".paper-assistant" / "workspaces.json"
ws.parent.mkdir()
ws.write_text(
    json.dumps(
        {
            "activeId": "a",
            "workspaces": [
                {"name": p.name, "id": p.name[0].lower(), "paperDir": str(p)}
                for p in (A, B)
            ],
        }
    )
)
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
base = f"http://127.0.0.1:{port}"
env = {k: v for k, v in os.environ.items() if not k.startswith("ORCA_")}
env.update(
    USERPROFILE=str(home),
    HOME=str(home),
    ORCA_CLI_COMMAND=str(a),
    GIT_CONFIG_NOSYSTEM="1",
    GIT_CONFIG_GLOBAL=os.devnull,
    GIT_AUTHOR_NAME="Fixture",
    GIT_COMMITTER_NAME="Fixture",
    GIT_AUTHOR_EMAIL="test@example.invalid",
    GIT_COMMITTER_EMAIL="test@example.invalid",
    TMP=str(root),
    TEMP=str(root),
    TMPDIR=str(root),
)
assert (
    Path(
        subprocess.check_output(
            ["node", "-p", "require('os').homedir()"], env=env, text=True
        ).strip()
    )
    == home
)
results = {}
dialogs = []
errors = []
requests = []
compiles = []


def log(key, x):
    print(key, json.dumps(x, ensure_ascii=False), flush=True)
    results[key] = x


def start(ctx):
    p = ctx.new_page()
    p.set_default_timeout(4500)
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.on("console", lambda m: print(m.text[:300]) if m.type == "error" else None)
    p.on(
        "dialog",
        lambda d: (
            dialogs.append([d.type, d.message]),
            d.accept() if d.type == "beforeunload" else d.dismiss(),
        ),
    )
    p.on("request", lambda r: requests.append([r.method, r.url.removeprefix(base)]))
    p.goto(base, wait_until="load")
    expect(p.locator("#editor")).to_have_value(re.compile(".+"))
    p.wait_for_timeout(250)
    return p


def navigate(p, rel):
    p.locator('.file-item[title="' + rel + '"] .file-label').click()
    expect(p.locator("#currentFile")).to_have_text(rel)


def status(p):
    return [
        p.locator("#" + key).input_value()
        for key in ["workspaceSelect", "aiSessionSelect", "editor"]
    ] + [
        p.locator("#currentFile").inner_text(),
        p.locator("#dirtyDot").get_attribute("class"),
    ]


def viewport(p, w, h):
    p.set_viewport_size({"width": w, "height": h})
    p.wait_for_timeout(100)
    return p.evaluate("""()=>{const items=['#compileBtn','#saveBtn','#workspaceSelect','#editor','#aiFeed','#pdfInteractiveView'];
    return {viewportWidth:window.innerWidth,docWidth:document.documentElement.scrollWidth,docHeight:document.documentElement.scrollHeight,
    bounds:items.map(sel=>{const r=document.querySelector(sel).getBoundingClientRect();return [sel,Math.round(r.left),Math.round(r.width),Math.round(r.right),Math.round(r.bottom)]})}}""")


def check_review_target(p):
    def bind(journal_id, label):
        p.locator("#frTargetBtn").click()
        expect(p.locator("#cfgJournalSelect")).to_be_enabled(timeout=20000)
        p.locator("#cfgJournalSelect").select_option(journal_id)
        p.locator("#cfgBindJournalOnlyBtn").click()
        expect(p.locator("#frTargetName")).to_have_text(label)
        p.locator("#cfgCloseBtn").click()

    def completed(route):
        task = {
            "id": "target-review",
            "kind": "full-review",
            "status": "completed",
            "workspaceId": route.request.headers["x-pa-workspace"],
            "result": {
                "summary": "Sample review",
                "items": [],
                "reviewJournal": {"id": "nature-comms", "shortName": "Nature Comms"},
            },
        }
        route.fulfill(json={"task": task})

    detail = "**/api/tasks/detail?id=target-review"
    endpoint = "**/api/ai/full-review"
    p.route(detail, completed)
    p.route(endpoint, lambda r: r.fulfill(json={"ok": True, "taskId": "target-review"}))
    bind("nature-comms", "Nature Comms")
    with p.expect_request(endpoint) as sent:
        p.locator("#frStartBtn").click()
    expect(p.locator("#frList")).to_contain_text("Nature Comms")
    bind("", "通用审阅")
    expect(p.locator("#frTargetNotice")).to_contain_text("Nature Comms")
    log("review_target", sent.value.post_data_json["journalId"] == "nature-comms")
    p.unroute(detail)
    p.unroute(endpoint)


def check_journal_study(p):
    """Verify opt-in collection and reuse of the same journal samples after failure."""
    journal = {
        "id": "nature-comms",
        "shortName": "Nat Commun",
        "name": "Nature Communications",
    }
    narrow = "microscopy cell segmentation"
    typed = "one rare cell line"
    study = {
        "journalId": journal["id"],
        "broadField": "Biomedical imaging",
        "articleType": "research",
        "fieldTerms": ["medical imaging"],
        "from": "2024-10-01",
        "to": "2026-10-01",
        "sampleIds": ["paper-1"],
        "updatedAt": 1790812800000,
    }
    item = {
        "id": study["sampleIds"][0],
        "track": "journal",
        "source": "crawled",
        "title": "Sample on ultrasound imaging",
        "authors": "Example, A.",
        "year": 2026,
        "venue": journal["name"],
        "journalId": journal["id"],
        "fullTextStatus": "unavailable",
        "abstract": "Example abstract.",
    }
    failure = "测试分析暂不可用"
    profile = {
        "journalId": journal["id"],
        "sampleIds": study["sampleIds"],
        "journalName": journal["name"],
        "paperCount": 1,
        "fullTextCount": 0,
        "stylePlaybook": "以临床问题引出研究动机",
        "evidenceNotes": "仅据摘要分析",
        "sectionStructureNorms": "未见全文",
        "figureAndTableNorms": "证据不足",
        "samplePhrases": [],
        "recommendedPaletteHex": [],
    }
    posts = []
    searches = []
    changes = []
    prefs = {
        "domainTopic": narrow,
        "targetJournalId": journal["id"],
        "domainCollectLimit": 9,
        "domainMaxLimit": 60,
        "journalYearsBack": 3,
        "domainJournalIds": [],
        "injectJournalStyle": True,
        "updatedAt": 18,
    }

    def save_style(route):
        body = route.request.post_data_json
        changes.append(body)
        prefs.update(
            injectJournalStyle=body["injectJournalStyle"],
            updatedAt=prefs["updatedAt"] + 1,
        )
        route.fulfill(json={"ok": True, "paperConfig": prefs})

    def corpus(route):
        r = route.request
        if r.method == "GET" and r.url.endswith("/overview"):
            return route.fulfill(
                json={
                    "ok": True,
                    "paperConfig": prefs,
                    "journals": [
                        journal,
                        {
                            "id": "ieee-tip",
                            "shortName": "IEEE TIP",
                            "name": "IEEE Transactions on Image Processing",
                            "issn": "1057-7149",
                        },
                    ],
                    "maxDomainCollectLimit": 200,
                    "targetJournal": journal,
                    "items": [item] if posts else [],
                    "journalStudy": study if posts else None,
                    "journalProfile": profile if len(posts) > 1 else None,
                }
            )
        if r.url.endswith("/crawl"):
            searches.append(r.post_data_json)
            return route.fulfill(
                json={"ok": True, "items": [], "added": [], "paperConfig": prefs}
            )
        posts.append((r.method, r.url, r.post_data_json))
        if not r.url.endswith("/journal-study"):
            return route.fulfill(status=400, json={"error": "Unexpected request"})
        first = len(posts) == 1
        return route.fulfill(
            json={
                "ok": True,
                "items": [item],
                "journalStudy": study,
                "journalProfile": None if first else profile,
                "analysisError": failure if first else "",
                "searchErrors": [],
                "added": [item] if first else [],
                "skippedDuplicates": 0,
            }
        )

    pattern = "**/api/corpora/**"
    p.route(pattern, corpus)
    p.route("**/api/config/paper", save_style)
    p.locator("#openCorpusBtn").click()
    query = p.locator("#corpusCrawlQueryInput")
    expect(query).to_have_value(narrow)
    expect(p.locator("#openCorpusBtn")).to_contain_text("学术参考库")
    query.fill(typed)
    limit = p.locator("#corpusCrawlLimitInput")
    maximum = p.locator("#corpusCrawlMaxInput")
    expect(maximum).to_have_value("60")
    expect(limit).to_have_value("9")
    p.locator("#domainJournalBtn").click()
    p.locator("#domainJournalSearch").fill("1057-7149")
    p.locator('#domainJournalOptions [data-journal-id="ieee-tip"]').check()
    p.locator("#domainJournalSearch").fill("Nature")
    p.locator('#domainJournalOptions [data-journal-id="nature-comms"]').check()
    p.locator("#domainJournalDoneBtn").click()
    maximum.fill("94")
    limit.fill("63")
    with p.expect_response("**/api/corpora/crawl"):
        p.locator("#corpusCrawlBtn").click()
    assert len(searches) == 1
    submitted = searches[0]
    assert sorted(submitted["journalIds"]) == ["ieee-tip", "nature-comms"]
    assert (submitted["query"], submitted["limit"], submitted["maxLimit"]) == (
        typed,
        63,
        94,
    )
    expect(p.locator("#corpusCrawlBtn")).to_be_enabled()
    p.locator("#domainJournalBtn").click()
    p.locator("#domainJournalClearBtn").click()
    p.locator("#domainJournalDoneBtn").click()
    expect(p.locator("#domainJournalValue")).to_have_text("不限期刊")
    p.locator("[data-ctrack=journal]").click()
    expect(query).to_be_hidden()
    expect(p.locator("#journalFieldInput")).to_have_value("")
    expect(p.locator("#journalManualQuery")).to_have_value("")
    years = p.locator("#journalYearsInput")
    expect(years).to_have_value("3")
    years.fill("5")
    toggle = p.locator("#journalStyleToggle")
    expect(toggle).to_be_checked()
    toggle.uncheck()
    expect(p.locator("#journalStyleState")).to_contain_text("仅供查阅")
    toggle.check()
    expect(toggle).to_be_enabled()
    assert [(v["injectJournalStyle"], v["ifUpdatedAt"]) for v in changes] == [
        (False, 18),
        (True, 19),
    ]
    collect = p.locator("#journalStudyBtn")
    expect(collect).to_be_enabled()
    assert not posts, posts
    collect.click()
    expect(p.locator("#journalStudyStatus")).to_contain_text(failure)
    expect(p.locator("#corpusItemsList")).to_contain_text(item["title"])
    # Retrying the saved cohort must not use new, unsent search settings.
    years.fill("2")
    p.locator("#journalFieldInput").fill("Robotics")
    p.locator("#journalArticleType").select_option("review")
    p.locator("#corpusDistillBtn").click()
    guide = p.locator("#corpusDistilledBox")
    expect(guide).to_be_visible()
    for value in [
        study["broadField"],
        profile["stylePlaybook"],
        profile["evidenceNotes"],
    ]:
        expect(guide).to_contain_text(value)
    expect(p.locator("#journalStudyStatus")).not_to_contain_text(failure)
    expect(p.locator("[data-csrc=study]")).to_be_visible()
    p.locator("[data-ctrack=domain]").click()
    expect(query).to_have_value(typed)
    p.locator("#corpusCloseBtn").click()
    p.unroute(pattern, corpus)
    p.unroute("**/api/config/paper", save_style)
    assert len(posts) == 2, posts
    for method, url, data in posts:
        assert method == "POST" and url == base + "/api/corpora/journal-study"
        assert data["journalId"] == journal["id"]
        assert narrow not in str(data) and typed not in str(data)
        assert (
            not {"query", "broadField", "articleType", "journalIds", "maxLimit"}
            & data.keys()
        )
    assert posts[0][2]["yearsBack"] == 5 and "yearsBack" not in posts[1][2]
    log("corpus_filters", True)
    log(
        "journal_study",
        not posts[0][2].get("retry") and posts[1][2].get("retry") is True,
    )


def intercept(route):
    r = route.request
    if not r.url.startswith(base + "/"):
        return route.abort()
    ep = r.url[len(base) :].split("?")[0]
    if ep == "/api/agents":
        current = r.headers.get("x-pa-workspace")
        return route.fulfill(
            json={
                "installed": [{"id": "test", "name": "test"}],
                "sessions": [
                    {
                        "orcaSessionId": k,
                        "kind": "chat",
                        "title": k,
                        "agent": "test",
                        "group": "workspace" if k == current else "external",
                        "sendable": True,
                    }
                    for k in "ab"
                ],
            }
        )
    if ep == "/api/corpora/item-overview":
        return route.fulfill(status=502, json={"error": "模拟模型暂时不可用"})
    if live and (ep.startswith("/api/pdf/") or ep == "/api/compile"):
        return route.continue_()
    if ep == "/api/ai/full-review":
        return route.fulfill(json={"ok": True, "async": True, "taskId": "expired-task"})
    if ep == "/api/pdf/layout":
        return route.fulfill(
            json={
                "cacheKey": "fixture",
                "pageCount": 50,
                "pages": [
                    {
                        "page": k,
                        "width": 600,
                        "height": 800,
                        "fullText": "Page " + str(k),
                        "words": [
                            {
                                "t": "Page " + str(k),
                                "x": 20,
                                "y": 20,
                                "w": 65,
                                "h": 12,
                                "sentence": k,
                                "paragraph": k,
                                "line": 1,
                            }
                        ],
                    }
                    for k in range(1, 51)
                ],
            }
        )
    if ep == "/api/pdf/page-image":
        return route.fulfill(
            body='<svg xmlns="http://www.w3.org/2000/svg" width="60" height="80"></svg>',
            content_type="image/svg+xml",
        )
    if ep.startswith(("/api/agents/", "/api/illustrator/", "/api/ai/")):
        return route.fulfill(json={"entries": [], "state": "done"})
    if ep == "/api/compile":
        compiles.append(r.post_data_json)
        return route.fulfill(json={"success": False, "errors": ["compile intercepted"]})
    return route.continue_()


server = subprocess.Popen(
    ["node", "dist/ui/server.js", "--port", str(port)],
    cwd=app,
    env=env,
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
)
try:
    for i in range(100):
        if server.poll() != None:
            raise RuntimeError("start failed")
        try:
            assert (
                json.load(urllib.request.urlopen(base + "/health", timeout=2))[
                    "service"
                ]
                == "paper-assistant"
            )
            break
        except OSError:
            time.sleep(0.05)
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
        ctx = browser.new_context(
            viewport={"width": 1440, "height": 900}, locale="zh-CN"
        )
        ctx.route("**/*", intercept)
        p = start(ctx)
        if live:
            p.set_default_timeout(12000)
            p.locator("#engineSelect").select_option("pdflatex")
            navigate(p, "chap.tex")
            p.locator("#editor").fill("RealChapterMarker")

            def compile_in_ui():
                with p.expect_response("**/api/compile", timeout=65000) as ev:
                    p.locator("#compileBtn").click()
                result = ev.value.json()
                expect(p.locator("#compileBtn")).to_be_enabled(timeout=16000)
                return result

            initial = compile_in_ui()
            assert initial.get("success"), initial.get("errors")
            expect(p.locator("#logSummaryText")).to_contain_text("编译通过")
            pdf = p.locator("#pdfInteractiveView")
            expect(pdf.locator(".pdf-page-card")).to_have_count(1, timeout=12000)
            expect(
                pdf.locator(".pdf-word").filter(has_text="RealChapterMarker")
            ).to_have_count(1, timeout=12000)
            p.wait_for_function(
                "()=>document.querySelector('#pdfInteractiveView img')?.naturalWidth>0"
            )
            # Smoke-test actual layout extraction and pointer input. Inspect a
            # synthetic copy event so that no system clipboard is overwritten.
            def word(text):
                return pdf.locator(".pdf-word").filter(
                    has_text=re.compile("^" + re.escape(text) + r"\s*$")
                ).first

            def selected():
                return p.evaluate("""() => {
                  const data=new DataTransfer();
                  document.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data, cancelable:true}));
                  return data.getData('text/plain');
                }""")

            def point(text, fraction=0.5):
                r = word(text).bounding_box()
                return (r["x"] + r["width"] * fraction, r["y"] + r["height"] / 2)

            menu = p.locator("#selActionMenu")
            expect(p.locator("#pdfSentenceMode")).to_have_attribute("aria-pressed", "true")
            p.mouse.move(*point("retrieval"))
            expect(pdf.locator(".pdf-pick-layer.preview")).to_have_count(1)
            expect(menu).to_be_hidden()
            p.mouse.click(*point("retrieval"))
            expect(menu).to_be_visible()
            one = "Robust retrieval needs accurate labels."
            two = "Readers can select a sentence."
            assert selected() == one, selected()
            p.keyboard.press("Shift+ArrowDown")
            assert selected() == one + " " + two
            p.locator("#pdfTrimBefore").click()
            assert selected() == two
            p.keyboard.press("Escape")
            expect(menu).to_be_hidden()
            p.mouse.click(*point("accurate"), click_count=2)
            assert selected() == "accurate"
            p.keyboard.press("Escape")
            p.mouse.click(*point("retrieval"), click_count=3)
            assert selected() == one + " " + two + " The analysis improves recall.", selected()
            p.keyboard.press("Escape")
            p.locator("#pdfFreeMode").click()
            p.mouse.move(*point("retrieval", 0.005))
            p.mouse.down()
            p.mouse.move(*point("needs", 0.995), steps=6)
            p.mouse.up()
            assert selected() == "retrieval needs"
            p.locator("#pdfSentenceMode").click()
            expect(menu).to_be_hidden()
            log("pdf_pick", True)
            generated = A / "main.pdf"
            original_pdf = generated.read_bytes()
            log(
                "compiled",
                original_pdf.startswith(b"%PDF-")
                and (A / "chap.tex").read_text() == "RealChapterMarker"
                and not (A / "chap.pdf").exists(),
            )
            p.locator("#editor").fill("First line\n" + r"\UnknownControlSequence")
            broken = compile_in_ui()
            expect(p.locator("#logSummaryText")).to_contain_text("上次成功版本")
            log(
                "retained",
                not broken.get("success")
                and bool(broken.get("errors"))
                and generated.read_bytes() == original_pdf,
            )
            navigate(p, "main.tex")
            p.locator(
                '#logs button[data-log-file="chap.tex"][data-log-line="2"]'
            ).first.click()
            expect(p.locator("#currentFile")).to_have_text("chap.tex")
            expect(p.locator("#editor")).to_be_focused()
            log(
                "jump",
                p.locator("#editor").evaluate(
                    "ed=>ed.value.slice(ed.selectionStart,ed.selectionEnd)"
                )
                == r"\UnknownControlSequence",
            )
            p.locator("#editor").fill("SecondChapterMarker")
            recovered = compile_in_ui()
            expect(
                pdf.locator(".pdf-word").filter(has_text="SecondChapterMarker")
            ).to_have_count(1, timeout=12000)
            log(
                "recompiled",
                recovered.get("success") and generated.read_bytes() != original_pdf,
            )
            p.locator("#openCorpusBtn").click()
            with p.expect_file_chooser() as chooser:
                p.locator("[data-corp-attach]").click()
            with p.expect_response(
                "**/api/corpora/attach-pdf", timeout=35000
            ) as upload:
                chooser.value.set_files(str(generated))
            result = upload.value.json()
            assert upload.value.ok, result.get("error")
            expect(p.locator("#drawerRegenOvBtn")).to_be_visible()
            index = json.loads(
                (A / "corpora" / "index.json").read_text(encoding="utf-8")
            )
            saved = index["items"][0]
            log(
                "attached",
                saved["fullTextStatus"] == "available"
                and "SecondChapterMarker" in saved["textExcerpt"]
                and (A / saved["localFileRel"]).read_bytes() == generated.read_bytes(),
            )
            p.locator("#corpusDetailCloseBtn").click()
            with p.expect_response("**/api/corpora/upload") as manual:
                p.locator("#corpusUploadInput").set_input_files(
                    {
                        "name": "文章.txt",
                        "mimeType": "text/plain",
                        "buffer": "这是一篇示例资料\n本地导入正文".encode(),
                    }
                )
            expect(p.locator("#corpusDetailBody")).to_contain_text("已保存本地文档")
            expect(
                p.locator("#corpusDetailBody a[href*='/api/corpora/pdf']")
            ).to_have_count(0)
            log(
                "local",
                manual.value.ok
                and all("item-overview" not in url for _, url in requests),
            )
            p.locator("#drawerRegenOvBtn").click()
            expect(p.locator("#corpusDetailBody")).to_contain_text("模拟模型暂时不可用")
            log("opt_in", sum("item-overview" in url for _, url in requests) == 1)
            p.locator("#corpusCloseBtn").click()
            p.locator("#gitVersionBtn").click()
            p.locator("#gitInitNowBtn").click()
            confirmation = p.locator("dialog.review-dialog")
            expect(confirmation).to_be_visible()
            staged = confirmation.locator("textarea").first.input_value()
            assert "main.tex" in staged and "corpora" not in staged, staged
            with p.expect_response("**/api/git/init", timeout=40000) as init:
                confirmation.get_by_text("确认提交", exact=True).click()
            assert init.value.ok, init.value.text()[:500]
            expect(p.locator("#gitCommitSaveBtn")).to_be_visible(timeout=15000)
            tracked = (
                subprocess.check_output(["git", "ls-files", "-z"], cwd=A, env=env)
                .decode("utf-8")
                .split("\0")
            )
            log(
                "git",
                all(f in tracked for f in ["main.tex", "chap.tex"])
                and not any(
                    f.startswith(("corpora/", ".paper-assistant/")) for f in tracked
                ),
            )
            p.locator("#diffCloseBtn").click()
        elif "--more" in sys.argv:
            log(
                "editor_input_ms",
                p.evaluate("""()=>{
              const ed=document.querySelector('#editor'),g=document.querySelector('#lineGutter');
              const res=[];
              for (const lines of [100,1000,5000]) {
                  const input=Array(lines).fill('A sentence at one line for writing a sample paper with text.').join('\\n');
                  const durations=[];
                  for(let i=0;i<8;i++){
                     ed.value=input+i;
                     const t=performance.now();
                     ed.dispatchEvent(new Event('input',{bubbles:true}));
                     const measured=g.scrollHeight;
                     if(i)durations.push(Math.round((performance.now()-t)*10)/10);
                  }
                  durations.sort((x,y)=>x-y);
                  res.push({lines,median:durations[3],min:durations[0],max:durations[6]});
              }
              return res;
            }"""),
            )
            navigate(p, "main.tex")
            p.locator("#editor").fill("Draft not saved in browser")
            p.reload()
            expect(p.locator("#editor")).to_have_value(re.compile(".+"))
            p.wait_for_timeout(250)
            log("reload", {"view": status(p), "dialogs": dialogs})
            p.locator("#editor").fill("Version from client")
            a.write_bytes(b"Version from disk")
            p.locator("#saveBtn").click()
            p.wait_for_timeout(350)
            log(
                "external_edit",
                {"view": status(p), "disk": a.read_text(), "dialogs": dialogs},
            )
            dialog = p.locator("dialog.review-dialog")
            expect(dialog).to_be_visible()
            p.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
            log("cancel_conflict", status(p))
            p.locator("#saveBtn").click()
            expect(dialog).to_be_visible()
            dialog.locator("textarea").first.fill(
                dialog.locator("textarea").last.input_value()
            )
            dialog.get_by_text("采用左侧内容").click()
            navigate(p, "windows.tex")
            p.locator("#workspaceSelect").select_option("b")
            expect(p.locator("#editor")).to_have_value(re.compile("Beta"))
            p.wait_for_timeout(350)
            log(
                "EOL_after_switch",
                {"raw": (A / "windows.tex").read_bytes().decode(), "status": status(p)},
            )
            pdf = p.locator("#pdfInteractiveView")
            expect(pdf.locator(".pdf-page-card")).to_have_count(50)
            expect(
                pdf.locator('.pdf-text-layer[data-page="1"] .pdf-word')
            ).to_have_count(1)
            first_count = pdf.locator(".pdf-word").count()
            pdf.evaluate("box=>box.scrollTop=box.scrollHeight")
            expect(
                pdf.locator('.pdf-text-layer[data-page="50"] .pdf-word')
            ).to_have_count(1)
            expect(
                pdf.locator('.pdf-text-layer[data-page="1"] .pdf-word')
            ).to_have_count(0)
            log("pdf_lazy", [first_count, pdf.locator(".pdf-word").count()])
            p.locator("#aiTabReview").click()
            p.locator("#frStartBtn").click()
            expect(p.locator("#frStartBtn")).to_be_disabled()
            expect(p.locator("#frStartBtn")).to_be_enabled(timeout=5500)
            log(
                "task_gone",
                any("tasks/detail?id=expired-task" in uri for _, uri in requests),
            )
            # Verify floating/resizable AI assistant window, unified "修改" yellow highlight, and PDF R1 toggle/popover.
            default_docked = not p.locator("#aiPane").evaluate(
                "el => el.classList.contains('is-floating')"
            )
            ed_w_before = p.locator("#editorPane").bounding_box()["width"]
            p.locator("#floatAiBtn").click()
            floated_ok = p.locator("#aiPane").evaluate(
                "el => el.classList.contains('is-floating')"
            )
            ed_w_floated = p.locator("#editorPane").bounding_box()["width"]
            p.locator("#maxAiFloatBtn").click()
            max_ok = p.locator("#aiPane").evaluate(
                "el => el.classList.contains('is-maximized')"
            )
            p.locator("#floatAiBtn").click()
            redocked_ok = not p.locator("#aiPane").evaluate(
                "el => el.classList.contains('is-floating')"
            )

            pdf.evaluate("box => { box.scrollTop = 0; }")
            p1_word = pdf.locator('.pdf-text-layer[data-page="1"] .pdf-word').first
            expect(p1_word).to_be_visible()
            wbox = p1_word.bounding_box()
            p.mouse.click(wbox["x"] + wbox["width"] / 2, wbox["y"] + wbox["height"] / 2)
            expect(p.locator("#selActionMenu")).to_be_visible()
            no_stash_btn = p.locator("#selStashBtn").count() == 0
            p.locator("#selReviseBtn").click()
            expect(p.locator("#selDetailCard")).to_be_visible()
            p.locator("#revCritiqueInput").fill("真人黄标修改意见")
            p.locator("#revStashOnlyBtn").click()
            expect(pdf.locator(".pdf-hl-badge.human-note")).to_have_count(1)

            def mock_r1_detail(route):
                route.fulfill(
                    json={
                        "task": {
                            "id": "r1-ux-task",
                            "kind": "full-review",
                            "status": "completed",
                            "workspaceId": route.request.headers["x-pa-workspace"],
                            "result": {
                                "summary": "Synthetic UX review",
                                "items": [
                                    {
                                        "id": "r1-item",
                                        "targetTexFile": "main.tex",
                                        "category": "学术表达",
                                        "issue": "增强句式清晰度",
                                        "originalLatex": r"\textbf{Page} 2 \cite{smith2024}",
                                        "proposedLatex": r"\textbf{Page} 2 refined \cite{smith2024}",
                                    },
                                    {
                                        "id": "r2-item",
                                        "targetTexFile": "main.tex",
                                        "category": "段落衔接",
                                        "issue": "补充承接词",
                                        "originalLatex": r"Page 3~\ref{fig:demo}",
                                        "proposedLatex": r"Moreover, Page 3~\ref{fig:demo}",
                                    },
                                ],
                            },
                        }
                    }
                )

            p.route("**/api/tasks/detail?id=r1-ux-task", mock_r1_detail)
            p.route(
                "**/api/ai/full-review",
                lambda r: r.fulfill(json={"ok": True, "taskId": "r1-ux-task"}),
            )
            p.locator("#aiTabReview").click()
            p.locator("#frStartBtn").click()
            r1_badge = pdf.locator('.pdf-hl-badge.agent-suggest[data-review-idx="0"]')
            expect(r1_badge).to_have_text("R1", timeout=10000)
            exact_pdf_pages = (
                pdf.locator('.pdf-annot-layer[data-page="2"] .pdf-hl-badge[data-review-idx="0"]').count() == 1
                and pdf.locator('.pdf-annot-layer[data-page="3"] .pdf-hl-badge[data-review-idx="1"]').count() == 1
                and pdf.locator('.pdf-annot-layer[data-page="1"] .pdf-hl-badge[data-review-idx]').count() == 0
            )
            p.locator("#aiTabChat").click()
            kept_on_chat = r1_badge.count() == 1
            p.locator("#togglePdfReviewMarksBtn").click()
            hidden_r1_kept_human = (
                r1_badge.count() == 0
                and pdf.locator(".pdf-hl-badge.human-note").count() == 1
            )
            p.locator("#togglePdfReviewMarksBtn").click()
            expect(r1_badge).to_have_count(1)
            r1_badge.scroll_into_view_if_needed()
            r1_badge.click()
            expect(p.locator("#selCardTitle")).to_have_text("R1 · Agent 审阅建议")
            p.locator("#popAgreeRevBtn").click()
            stayed_on_r1 = (
                p.locator("#selDetailCard").is_visible()
                and p.locator("#selCardTitle").inner_text() == "R1 · Agent 审阅建议"
                and "已标记同意" in p.locator("#popAgreeRevBtn").inner_text()
            )
            p.locator("#popAgreeRevBtn").click()
            canceled_agree_on_r1 = "✓ 标记同意" == p.locator("#popAgreeRevBtn").inner_text().strip()
            p.locator("#popHumanNoteTa").fill("真人覆盖Agent建议")
            p.locator("#popSaveNoteBtn").click()
            turned_yellow = (
                pdf.locator('.pdf-hl-badge.human-note[data-review-idx="0"]').count() == 1
            )
            p.unroute("**/api/tasks/detail?id=r1-ux-task")
            p.unroute("**/api/ai/full-review")
            # Verify human-modification floating bar supports free drag-to-move, minimize to compact badge, and restore
            w_before = p.locator("#batchAnnotWidget").bounding_box()
            grip_box = p.locator("#batchDragHandle").bounding_box()
            p.mouse.move(grip_box["x"] + grip_box["width"] / 2, grip_box["y"] + grip_box["height"] / 2)
            p.mouse.down()
            p.mouse.move(grip_box["x"] - 140, grip_box["y"] - 90, steps=5)
            p.mouse.up()
            w_after = p.locator("#batchAnnotWidget").bounding_box()
            batch_dragged_ok = abs(w_after["x"] - w_before["x"]) > 80 and abs(w_after["y"] - w_before["y"]) > 50
            p.locator("#batchMinimizeBtn").click()
            batch_min_ok = (
                p.locator("#batchMiniBadge").is_visible()
                and not p.locator("#batchAnnotPill").is_visible()
            )
            p.locator("#batchMiniBadge").click()
            batch_restored_ok = (
                p.locator("#batchAnnotPill").is_visible()
                and not p.locator("#batchMiniBadge").is_visible()
            )
            assert batch_dragged_ok and batch_min_ok and batch_restored_ok, "Batch floating bar drag/minimize/restore failed"
            p.locator("#batchToggleDrawerBtn").click()
            p.locator("#batchClearAllBtn").click()
            p.locator("#aiTabReview").click()
            p.locator("#frComposerToggleBtn").click()
            composer_collapsed = (
                not p.locator("#frPromptInput").is_visible()
                and p.locator("#frTargetName").is_visible()
            )
            p.locator("#frComposerToggleBtn").click()
            composer_expanded = p.locator("#frPromptInput").is_visible()
            p.locator("#floatAiBtn").click()
            side_by_side_in_float = p.evaluate("""() => {
              const cols = document.querySelectorAll('#frList .fr-item[data-review-idx="0"] .fr-diff-col');
              if (cols.length !== 2) return false;
              const a = cols[0].getBoundingClientRect();
              const b = cols[1].getBoundingClientRect();
              return b.left > a.left + 80 && Math.abs(a.top - b.top) < 8;
            }""")
            p.locator("#floatAiBtn").click()
            log(
                "float_review_ux",
                {
                    "defaultDocked": default_docked,
                    "floatedWide": floated_ok and ed_w_floated > ed_w_before and max_ok,
                    "redocked": redocked_ok,
                    "unifiedReviseOnly": no_stash_btn,
                    "keptOnChatAndToggleable": kept_on_chat and hidden_r1_kept_human,
                    "popoverAndYellowHuman": turned_yellow and stayed_on_r1 and canceled_agree_on_r1 and exact_pdf_pages,
                    "collapsibleAndSplitDiff": composer_collapsed and composer_expanded and side_by_side_in_float,
                },
            )
            # B02: Task workspace modes across 1101/1366/1440/390, state preservation & Ctrl+K command palette
            p.locator("#fontResetBtn").click()
            mode_widths = {}
            for vw, vh in [(1101, 768), (1366, 768), (1440, 900), (390, 844)]:
                p.set_viewport_size({"width": vw, "height": vh})
                p.wait_for_timeout(120)
                mode_widths[str(vw)] = p.evaluate("""() => ({
                  docWidth: document.documentElement.scrollWidth,
                  editorW: Math.round(document.querySelector('#editorPane').getBoundingClientRect().width),
                  sidebarVisible: getComputedStyle(document.querySelector('#sidebarPane')).display !== 'none',
                  aiVisible: getComputedStyle(document.querySelector('#aiPane')).display !== 'none',
                })""")
            p.set_viewport_size({"width": 1366, "height": 768})
            p.wait_for_timeout(100)
            p.locator("#wsModeFullBtn").click()
            full_recovered_1366 = p.evaluate("""() =>
              ['#sidebarPane', '#editorPane', '#previewPane', '#aiPane'].every(
                s => document.querySelector(s).getBoundingClientRect().width > 120
              )
            """)
            p.set_viewport_size({"width": 1440, "height": 900})
            p.wait_for_timeout(100)
            long_draft = "\n".join(f"Draft line {idx} for B02 preservation check." for idx in range(90))
            p.locator("#editor").fill(long_draft)
            p.evaluate("""() => {
              const ed = document.querySelector('#editor');
              ed.focus();
              ed.scrollTop = 420;
              ed.setSelectionRange(25, 62);
            }""")
            snap_before = p.evaluate("""() => {
              const ed = document.querySelector('#editor');
              return [ed.value.length, ed.selectionStart, ed.selectionEnd, Math.round(ed.scrollTop), document.querySelector('#dirtyDot').classList.contains('dirty')];
            }""")
            for btn_id in ["#wsModeWritingBtn", "#wsModeReviewBtn", "#wsModeFigureBtn", "#wsModeSubBtn", "#wsModeFullBtn"]:
                p.locator(btn_id).click()
                p.wait_for_timeout(60)
            snap_after = p.evaluate("""() => {
              const ed = document.querySelector('#editor');
              return [ed.value.length, ed.selectionStart, ed.selectionEnd, Math.round(ed.scrollTop), document.querySelector('#dirtyDot').classList.contains('dirty')];
            }""")
            p.keyboard.press("Control+k")
            expect(p.locator("#commandPaletteModal")).to_be_visible()
            p.locator("#cmdPaletteInput").fill("写作模式")
            expect(p.locator("#cmdPaletteList .cmd-item")).to_have_count(1)
            p.keyboard.press("Enter")
            expect(p.locator("#commandPaletteModal")).to_be_hidden()
            writing_via_cmd = not p.locator("#sidebarPane").is_visible() and not p.locator("#aiPane").is_visible()
            p.keyboard.press("Control+k")
            expect(p.locator("#commandPaletteModal")).to_be_visible()
            recent_shown = "最近任务" in p.locator("#cmdPaletteList").inner_text()
            p.keyboard.press("Escape")
            expect(p.locator("#commandPaletteModal")).to_be_hidden()
            p.locator("#wsModeFullBtn").click()
            p.locator("#tabPdf").click()
            p.locator("#aiTabReview").click()
            log(
                "workspace_modes_b02",
                {
                    "noOverflow": all(
                        mode_widths[str(w)]["docWidth"] <= w + 1 for w in [1101, 1366, 1440, 390]
                    ),
                    "editor1366Ge560": mode_widths["1366"]["editorW"] >= 560,
                    "editor1101Expanded": mode_widths["1101"]["editorW"] >= 480,
                    "full1440FourCols": mode_widths["1440"]["sidebarVisible"] and mode_widths["1440"]["aiVisible"],
                    "fullRecoveredAt1366": full_recovered_1366,
                    "preservedState": (
                        snap_before[:3] == snap_after[:3]
                        and abs(snap_before[3] - snap_after[3]) <= 4
                        and snap_before[4] is True
                        and snap_after[4] is True
                    ),
                    "commandPaletteAndRecent": writing_via_cmd and recent_shown,
                },
            )
            # B04: Review queue filters (risk/file/reason), regenerate zero-disk-write, pre-write preview cancel & double-click mutex
            b_orig_disk = b.read_bytes()
            p.locator("#editor").fill(b_orig_disk.decode("utf-8"))
            expect(p.locator("#dirtyDot")).not_to_have_class(re.compile("dirty-dot dirty"))
            b04_writes = []
            b04_iter_calls = []

            def b04_full_task(route):
                route.fulfill(
                    json={
                        "task": {
                            "id": "b04-task",
                            "kind": "full-review",
                            "status": "completed",
                            "workspaceId": route.request.headers["x-pa-workspace"],
                            "result": {
                                "summary": "B04 queue test",
                                "items": [
                                    {
                                        "id": "b04-safe",
                                        "targetTexFile": "main.tex",
                                        "category": "学术表达",
                                        "issue": "精简动词",
                                        "originalLatex": "Main Beta",
                                        "proposedLatex": "Refined Beta",
                                    },
                                    {
                                        "id": "b04-risk",
                                        "targetTexFile": "second.tex",
                                        "category": "数据结论",
                                        "issue": "改写对比句",
                                        "originalLatex": "A scored 91 and B scored 83.",
                                        "proposedLatex": "A scored 83 and B scored 91.",
                                    },
                                ],
                            },
                        }
                    }
                )

            def b04_batch_iter_fail(route):
                b04_iter_calls.append("batch")
                route.fulfill(status=500, json={"error": "simulated iterate failure"})

            def b04_item_iter(route):
                b04_iter_calls.append("single")
                route.fulfill(
                    json={
                        "ok": True,
                        "proposedLatex": "A scored 91 while B scored 83.",
                        "issue": "已保留原始分数归属",
                        "authorReply": "已修正数值归属",
                    }
                )

            def b04_batch_replace(route):
                b04_writes.append(route.request.post_data_json)
                time.sleep(0.12)
                route.fulfill(
                    json={
                        "ok": True,
                        "appliedIds": ["b04-safe"],
                        "touchedFiles": ["main.tex"],
                        "failed": [],
                        "versions": {},
                    }
                )

            p.route("**/api/ai/full-review", lambda r: r.fulfill(json={"ok": True, "taskId": "b04-task"}))
            p.route("**/api/tasks/detail?id=b04-task", b04_full_task)
            p.route("**/api/ai/review-batch-iterate", b04_batch_iter_fail)
            p.route("**/api/ai/review-item-iterate", b04_item_iter)
            p.route("**/api/file/batch-replace", b04_batch_replace)
            p.route("**/api/compile", lambda r: r.fulfill(json={"success": True, "errors": [], "warnings": []}))

            p.locator("#aiTabReview").click()
            p.locator("#frStartBtn").click()
            expect(p.locator("#frList .fr-item")).to_have_count(2, timeout=15000)

            p.locator("#frFilterRisk").select_option("risk")
            expect(p.locator("#frList .fr-item")).to_have_count(1)
            p.locator("#frFilterRisk").select_option("safe")
            expect(p.locator("#frList .fr-item")).to_have_count(1)
            p.locator("#frFilterRisk").select_option("all")
            p.locator("#frFilterFile").select_option("second.tex")
            expect(p.locator("#frList .fr-item")).to_have_count(1)
            p.locator("#frFilterFile").select_option("all")
            p.locator("#frFilterReason").select_option("学术表达")
            expect(p.locator("#frList .fr-item")).to_have_count(1)
            p.locator("#frFilterReason").select_option("all")
            filters_ok = p.locator("#frList .fr-item").count() == 2

            # Agree item 0, put note on item 1 -> regenerate & Ctrl+Enter & single regen must NOT touch disk
            p.locator('#frList .fr-item[data-review-idx="0"] [data-dec="agree"]').click()
            p.locator('#frList .fr-item[data-review-idx="1"] [data-dec="note"]').click()
            p.locator('#frList .fr-item[data-review-idx="1"] .fr-fb-ta').fill("保留原始分数归属")
            target_bar_shown = "main.tex (1 处)" in p.locator("#frWriteTargetBar").inner_text()

            p.locator("#frIterGlobalBtn").click()
            p.wait_for_timeout(180)
            p.locator("#frFollowupInput").focus()
            p.locator("#frFollowupInput").fill("保持学术简洁")
            p.keyboard.press("Control+Enter")
            p.wait_for_timeout(180)
            p.locator('#frList .fr-item[data-review-idx="1"] .fr-regen-item').click()
            p.wait_for_timeout(180)
            regen_no_disk_write = (
                len(b04_writes) == 0
                and b.read_bytes() == b_orig_disk
                and b04_iter_calls == ["batch", "batch", "single"]
                and p.locator("#frList .fr-item").count() == 2
            )

            # Pre-write preview -> cancel leaves disk untouched
            p.locator("#frPreviewWriteBtn").click()
            preview_dlg = p.locator("dialog.review-dialog")
            expect(preview_dlg).to_be_visible()
            preview_has_target_and_diff = (
                "main.tex" in preview_dlg.inner_text()
                and "Refined Beta" in preview_dlg.locator("textarea").nth(1).input_value()
            )
            p.keyboard.press("Escape")
            expect(preview_dlg).to_be_hidden()
            expect(p.locator("#frApplySelectedBtn")).to_be_enabled()
            cancel_no_write = len(b04_writes) == 0 and b.read_bytes() == b_orig_disk

            # Double-click on Apply must write only once, leaving unagreed item 1 in queue
            p.evaluate("""() => {
              const btn = document.querySelector('#frApplySelectedBtn');
              btn.click();
              btn.click();
            }""")
            expect(p.locator("#frList .fr-item")).to_have_count(1, timeout=10000)
            single_write_only = len(b04_writes) == 1

            p.locator("#frSelectNoneBtn").click()
            p.unroute("**/api/ai/full-review")
            p.unroute("**/api/tasks/detail?id=b04-task")
            p.unroute("**/api/ai/review-batch-iterate")
            p.unroute("**/api/ai/review-item-iterate")
            p.unroute("**/api/file/batch-replace")
            p.unroute("**/api/compile")
            log(
                "review_queue_b04",
                {
                    "filtersOk": filters_ok,
                    "targetBarShown": target_bar_shown,
                    "regenAndFailedIterNoWrite": regen_no_disk_write,
                    "previewAndCancelNoWrite": preview_has_target_and_diff and cancel_no_write,
                    "doubleClickSingleWrite": single_write_only,
                },
            )
            # B12-B15: Submission & Revision Workbench mounted on #wsModeSubBtn & #aiTabSubmission
            p.locator("#wsModeSubBtn").click()
            expect(p.locator("#aiSubmissionPanel")).to_be_visible()
            expect(p.locator("#aiTabSubmission")).to_have_class(re.compile("active"))
            p.locator("#subRunPreflightBtn").click()
            expect(p.locator("#subPreflightList .sub-rule-card").first).to_be_visible(timeout=10000)
            preflight_rendered = p.locator("#subPreflightList .sub-rule-card").count() >= 2

            p.locator("#subTabBundleBtn").click()
            expect(p.locator("#subViewBundle")).to_be_visible()
            with p.expect_response("**/api/submission/bundle-plan"):
                p.locator("#subPlanBundleBtn").click()
            bundle_rendered = "SHA-256" in p.locator("#subBundleReportBox").inner_text()

            p.locator("#subTabMaterialsBtn").click()
            expect(p.locator("#subViewMaterials")).to_be_visible()
            p.wait_for_timeout(200)
            ai_started_unselected = p.locator("#subAiChoiceSelect").input_value() == "unselected"
            p.locator("#subExtAiNameInput").fill("Claude Web")
            with p.expect_response("**/api/submission/materials-save"):
                p.locator("#subAddExtAiBtn").click()
            ext_tool_listed = "Claude Web" in p.locator("#subExtAiList").inner_text()
            p.locator("#subAiChoiceSelect").select_option("used_ai_disclosed")
            p.locator("#subAiSignerInput").fill("Dr. Lin")
            with p.expect_response("**/api/submission/materials-save") as ai_conf_resp:
                p.locator("#subConfirmAiDeclBtn").click()
            ai_confirmed_ok = ai_conf_resp.value.status == 200

            p.locator("#subTabRevisionBtn").click()
            expect(p.locator("#subViewRevision")).to_be_visible()
            p.locator("#subRevLetterInput").fill("Reviewer #2:\n1. 请说明误差棒含义，并补充外部验证。")
            with p.expect_response("**/api/submission/revision-import"):
                p.locator("#subImportLetterBtn").click()
            expect(p.locator('#subRevCommentsBox .sub-sq-box[data-sub-id="R2.1a"]')).to_be_visible()
            expect(p.locator('#subRevCommentsBox .sub-sq-box[data-sub-id="R2.1b"]')).to_be_visible()
            split_two_ok = p.locator("#subRevCommentsBox .sub-sq-box").count() == 2
            with p.expect_response("**/api/submission/revision-item-save") as close_half_resp:
                p.locator('#subRevCommentsBox .rev-close-comment-btn[data-close-cid="R2.1"]').click()
            half_close_blocked = close_half_resp.value.status == 422

            p.locator("#wsModeFullBtn").click()
            p.locator("#aiTabReview").click()
            log(
                "submission_workbench_p1c",
                {
                    "preflightRendered": preflight_rendered,
                    "bundleRendered": bundle_rendered,
                    "aiStartedUnselected": ai_started_unselected,
                    "extToolAndConfirmOk": ext_tool_listed and ai_confirmed_ok,
                    "splitAndHalfBlocked": split_two_ok and half_close_blocked,
                },
            )

            # P1D: Writing Quick Bar, B11 Evidence Panel, Venue-aware Single/Double-Blind Delivery & Submission Agent Assist
            p.set_viewport_size({"width": 1366, "height": 820})
            p.locator("#wsModeWritingBtn").click()
            expect(p.locator("#writingQuickBar")).to_be_visible()
            writing_ed_w = p.locator("#editorPane").bounding_box()["width"]
            writing_wc_text = p.locator("#wqWordCountPill").inner_text()
            p.locator("#wqEvidenceBtn").click()
            expect(p.locator("#academicToolsModal")).to_be_visible()
            expect(p.locator("#toolPanelEvidence")).to_be_visible()
            b11_panel_visible = (
                p.locator("#toolEvidenceSummaryBox").is_visible()
                and p.locator("#toolEvidenceRefreshBtn").is_visible()
            )
            p.locator("#toolsCloseBtn").click()

            p.locator("#wsModeSubBtn").click()
            expect(p.locator("#aiSubmissionPanel")).to_be_visible()
            role_bar_visible = p.locator("#inlineRoleSubmission").is_visible()
            p.locator("#subTabBundleBtn").click()

            def bind_venue(jid, expected_word, expected_checked):
                p.locator("#subChangeVenueBtn").click()
                expect(p.locator("#cfgJournalSelect")).to_be_enabled(timeout=8000)
                p.locator("#cfgJournalSelect").select_option(jid)
                p.locator("#cfgSubmissionStageSelect").select_option("initial")
                with p.expect_response("**/api/submission/bundle-plan"):
                    p.locator("#cfgBindJournalOnlyBtn").click()
                p.locator("#cfgCloseBtn").click()
                expect(p.locator("#subBundlePolicyBanner")).to_contain_text(expected_word, timeout=8000)
                if expected_checked:
                    expect(p.locator("#subAnonModeCheck")).to_be_checked(timeout=5000)
                else:
                    expect(p.locator("#subAnonModeCheck")).not_to_be_checked(timeout=5000)

            bind_venue("ieee-tmi", "单盲", False)
            tmi_anon_unchecked = not p.locator("#subAnonModeCheck").is_checked()
            tmi_policy_text = p.locator("#subBundlePolicyBanner").inner_text()
            bind_venue("cvpr", "双盲", True)
            cvpr_anon_checked = p.locator("#subAnonModeCheck").is_checked()

            def mock_sub_ai(route):
                body = route.request.post_data_json or {}
                route.fulfill(
                    json={
                        "ok": True,
                        "task": body.get("task", "draft_material"),
                        "draftText": "Dear Editor,\nWe submit our manuscript for consideration.\nSincerely,\n[Author Name]",
                        "suggestedFileName": "cover_letter.md",
                        "modelLabel": "Codex · default",
                        "agent": "codex",
                    }
                )

            p.route("**/api/submission/ai-assist", mock_sub_ai)
            p.locator("#subTabMaterialsBtn").click()
            with p.expect_response("**/api/submission/ai-assist"):
                p.locator("#subAiDraftCoverBtn").click()
            expect(p.locator("#subAiMaterialDraftBox .sub-ai-draft-ta")).to_be_visible()
            draft_shown = "Dear Editor" in p.locator("#subAiMaterialDraftBox .sub-ai-draft-ta").input_value()
            with p.expect_response("**/api/submission/material-write") as write_resp:
                p.locator('#subAiMaterialDraftBox [data-save-mat-file="cover_letter.md"]').click()
            saved_cover = write_resp.value.status == 200 and (B / "cover_letter.md").exists()
            p.unroute("**/api/submission/ai-assist", mock_sub_ai)
            p.locator("#wsModeFullBtn").click()
            p.locator("#aiTabReview").click()
            log(
                "writing_submission_ai_p1d",
                {
                    "writingBarAndWidthOk": writing_ed_w >= 560 and "词" in writing_wc_text,
                    "b11EvidencePanelVisible": b11_panel_visible,
                    "submissionRoleBarVisible": role_bar_visible,
                    "tmiSingleBlindUnchecked": tmi_anon_unchecked and "单盲" in tmi_policy_text,
                    "cvprDoubleBlindChecked": cvpr_anon_checked,
                    "aiDraftAndSaveCoverOk": draft_shown and saved_cover,
                },
            )

            # B16: Separate Single-Char Typing vs Full 5,000-Line Replacement Benchmarks (median / P95 / max)
            perf_src = "\n".join(
                rf"第 {i:04d} 行。We compare method A with B at $\alpha=0.05$ in the same test set."
                for i in range(5000)
            )
            ed_loc = p.locator("#editor")
            ed_loc.focus()
            ed_loc.evaluate(
                """(ed, s) => {
                  ed.value = s;
                  ed.setSelectionRange(s.length, s.length);
                  ed.dispatchEvent(new Event('input', { bubbles: true }));
                  ed.scrollTop = ed.scrollHeight;
                  window.__b16Single = [];
                  let t0 = 0;
                  ed.__b16Before = () => { t0 = performance.now(); };
                  ed.__b16Input = (ev) => {
                    if (!t0 || !ev.isTrusted || ev.data !== 'x') return;
                    const begun = t0;
                    window.__b16Done = new Promise(resolve => {
                      requestAnimationFrame(() => requestAnimationFrame(() => {
                        window.__b16Single.push(Math.round((performance.now() - begun) * 10) / 10);
                        resolve(true);
                      }));
                    });
                  };
                  ed.addEventListener('beforeinput', ed.__b16Before, { capture: true });
                  ed.addEventListener('input', ed.__b16Input);
                }""",
                perf_src,
            )
            p.wait_for_timeout(300)
            for _ in range(25):
                p.keyboard.insert_text("x")
                assert p.evaluate("window.__b16Done") is True
            single_vals = sorted(p.evaluate("window.__b16Single")[5:])
            bottom_gutter_has_5000 = "5000" in p.locator("#lineGutter").inner_text()
            full_vals = sorted(
                ed_loc.evaluate(
                    r"""async (ed, src) => {
                      ed.removeEventListener('beforeinput', ed.__b16Before, { capture: true });
                      ed.removeEventListener('input', ed.__b16Input);
                      const frame = () => new Promise(r => requestAnimationFrame(r));
                      const rows = [];
                      for (let i = 0; i < 8; i++) {
                        const next = src.split('\n').map(l => String.fromCharCode(65 + i) + ' ' + l).join('\n');
                        await frame();
                        const t = performance.now();
                        ed.value = next;
                        ed.setSelectionRange(0, 0);
                        ed.scrollTop = 0;
                        ed.dispatchEvent(new Event('input', { bubbles: true }));
                        await frame();
                        await frame();
                        if (i > 0) rows.push(Math.round((performance.now() - t) * 10) / 10);
                      }
                      return rows;
                    }""",
                    perf_src,
                )
            )
            top_gutter_has_1 = "1" in p.locator("#lineGutter").inner_text()
            def pct_summary(arr):
                n = len(arr)
                p95_idx = min(n - 1, max(0, int(n * 0.95) - (1 if n * 0.95 == int(n * 0.95) else 0)))
                return {
                    "n": n,
                    "medianMs": arr[n // 2],
                    "p95Ms": arr[p95_idx],
                    "maxMs": arr[-1],
                }
            log(
                "perf_b16",
                {
                    "singleChar": pct_summary(single_vals),
                    "fullReplace": pct_summary(full_vals),
                    "gutterSynced": bottom_gutter_has_5000 and top_gutter_has_1,
                },
            )

            # P2 Extended Capabilities UI (C01-C08 inside #academicToolsModal -> #toolPanelP2)
            p.locator("#openToolsBtn").click()
            expect(p.locator("#academicToolsModal")).to_be_visible()
            p.locator('#toolsTabSeg [data-ttab="p2"]').click()
            expect(p.locator("#toolPanelP2")).to_be_visible()

            # C01 Zotero offline CSL-JSON fallback compare
            p.locator("#p2ZoteroFormatSelect").select_option("csl-json")
            p.locator("#p2ZoteroFallbackInput").fill(
                '[{"id":"zot1","type":"article-journal","title":"P2 UI Test Paper","author":[{"given":"Ada","family":"Lovelace"}],"issued":{"date-parts":[[2026]]},"DOI":"10.1000/p2.ui.1"}]'
            )
            with p.expect_response("**/api/p2/zotero/compare"):
                p.locator("#p2ZoteroCompareBtn").click()
            expect(p.locator("#p2ZoteroResultBox")).to_contain_text("P2 UI Test Paper")
            p2_zotero_ok = "新条目 1" in p.locator("#p2ZoteroResultBox").inner_text()

            # C04 Study Checklist loads ONLY CLAIM items
            p.locator('#p2SubTabSeg [data-p2tab="checklist"]').click()
            expect(p.locator("#p2ChecklistItemsBox")).to_contain_text("CLAIM-1", timeout=8000)
            cl_text = p.locator("#p2ChecklistItemsBox").inner_text()
            p2_checklist_ok = "CLAIM-7" in cl_text and "PRISMA-1" not in cl_text

            # C05 Collaborator offline packet export
            p.locator('#p2SubTabSeg [data-p2tab="collab"]').click()
            with p.expect_response("**/api/p2/collab/export"):
                p.locator("#p2CollabExportBtn").click()
            expect(p.locator("#p2CollabSummaryBox")).to_contain_text("已导出审阅包 1 份", timeout=8000)
            p2_collab_ok = True

            # C07 Multi-venue comparison
            p.locator('#p2SubTabSeg [data-p2tab="venues"]').click()
            p.wait_for_timeout(200)
            with p.expect_response("**/api/p2/venues/compare"):
                p.locator("#p2VenueCompareBtn").click()
            expect(p.locator("#p2VenueResultBox")).to_contain_text("转投差异", timeout=8000)
            venue_text = p.locator("#p2VenueResultBox").inner_text()
            p2_venues_ok = "不作猜测" in venue_text and "转投差异" in venue_text

            # C08 Proof check (dropped minus + author order) & Read-only archive
            p.locator('#p2SubTabSeg [data-p2tab="proof"]').click()
            p.locator("#p2ProofAcceptedInput").fill("Authors: Alice Chen, Bob Wu\nBias was -0.15 mm.")
            p.locator("#p2ProofPublisherInput").fill("Authors: Bob Wu, Alice Chen\nBias was 0.15 mm.")
            with p.expect_response("**/api/p2/proof/compare"):
                p.locator("#p2ProofCompareBtn").click()
            expect(p.locator("#p2ProofResultBox")).to_contain_text("负号丢失 1", timeout=8000)
            proof_text = p.locator("#p2ProofResultBox").inner_text()
            p2_proof_ok = "作者顺序 1" in proof_text and "绝不" in proof_text

            p.locator("#p2ArchiveVenueInput").fill("IEEE TMI")
            with p.expect_response("**/api/p2/archive/create"):
                p.locator("#p2ArchiveCreateBtn").click()
            expect(p.locator("#p2ArchiveStatusBox")).to_contain_text("已生成只读研究归档", timeout=8000)
            p2_archive_ok = True
            p.locator("#toolsCloseBtn").click()
            log(
                "p2_workbench",
                {
                    "zoteroOk": p2_zotero_ok,
                    "checklistOk": p2_checklist_ok,
                    "collabOk": p2_collab_ok,
                    "venuesOk": p2_venues_ok,
                    "proofAndArchiveOk": p2_proof_ok and p2_archive_ok,
                },
            )

            # V0.4: Favicon, Academic Writing & Figure Micro-Guides Modal, and Multi-Turn Paper Ideation Studio
            fav_status = urllib.request.urlopen(base + "/favicon.ico", timeout=2).status
            p.locator("#openGuidesQuickBtn").click()
            expect(p.locator("#academicGuidesModal")).to_be_visible()
            expect(p.locator("#guidesCardTabs .guide-nav-pill")).to_have_count(11)
            p.locator('#guidesKindSeg [data-gkind="figure"]').click()
            expect(p.locator("#guidesCardTabs .guide-nav-pill")).to_have_count(4)
            p.keyboard.press("Escape")
            expect(p.locator("#academicGuidesModal")).not_to_be_visible()

            p.locator("#wsModeIdeationBtn").click()
            expect(p.locator("#aiIdeationPanel")).to_be_visible()
            expect(p.locator("#idStageBar .id-stage-pill")).to_have_count(5)
            p.locator("#idModeSelect").select_option("offline")
            p.locator("#idInput").fill(
                "研究低剂量 CT 重建中的扩散模型幻觉抑制问题，我们拥有多中心临床配对数据与 4 张 GPU。"
            )
            with p.expect_response("**/api/ideation/turn"):
                p.locator("#idSendBtn").click()
            expect(p.locator("#idChatFeed .chat-msg.assistant")).to_have_count(1, timeout=8000)
            stage2_active = "is-active" in (
                p.locator('#idStageBar [data-id-stage="2"]').get_attribute("class") or ""
            )
            p.locator("#idBlueprintToggleBtn").click()
            expect(p.locator("#idBlueprintDrawer")).to_be_visible()
            p.locator("#idBpTitleInput").fill("Physics-Gated Diffusion for Low-Dose CT")
            with p.expect_response("**/api/ideation/save"):
                p.locator("#idSaveBlueprintBtn").click()
            with p.expect_response("**/api/ideation/export-outline"):
                p.locator("#idExportMdBtn").click()
            expect(p.locator("#currentFile")).to_have_text("IDEATION_OUTLINE.md", timeout=5000)
            ideation_md_exported = (B / "IDEATION_OUTLINE.md").exists()

            # V0.5: Markdown Select Sentence -> "AI 辅助" Button -> Morphing Popup <-> Docked Sidebar Studio (1.Assist Write 2.Chinese Polish 3.Translate Academic English) -> 3-Target Insert & Undo
            chat_zh_menu_ok = p.evaluate("""() => {
              const msg = document.querySelector('#idChatFeed .chat-msg.assistant');
              if (!msg) return false;
              const range = document.createRange();
              range.selectNodeContents(msg);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
              msg.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 400, clientY: 220 }));
              return true;
            }""")
            p.wait_for_timeout(60)
            chat_save_outline_visible = (
                chat_zh_menu_ok
                and p.locator("#selActionMenu").is_visible()
                and p.locator("#selZhActions").is_visible()
                and p.locator("#selAiAssistBtn").is_visible()
                and p.locator("#selZhSaveOutlineBtn").is_visible()
            )

            ed_md_selected = p.evaluate("""() => {
              const ed = document.getElementById('editor');
              const idx = ed.value.indexOf('研究主题');
              if (idx < 0) return false;
              const end = ed.value.indexOf('\\n', idx);
              ed.focus();
              ed.setSelectionRange(idx, end > idx ? end : idx + 12);
              const r = ed.getBoundingClientRect();
              ed.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.left + 80, clientY: r.top + 48 }));
              return true;
            }""")
            p.wait_for_timeout(60)
            ed_ai_btn_visible = (
                ed_md_selected
                and p.locator("#selActionMenu").is_visible()
                and p.locator("#selAiAssistBtn").is_visible()
                and not p.locator("#selDefaultActions").is_visible()
            )

            seen_transform_calls = []

            def mock_zh_transform(route):
                req_body = json.loads(route.request.post_data or "{}")
                act = req_body.get("action", "assist_write")
                cmd = req_body.get("userInstruction", "")
                seen_transform_calls.append({"action": act, "cmd": cmd})
                if act == "assist_write":
                    opt_text = "围绕低剂量 CT 重建痛点，物理门控扩散先验通过投影残差约束有效抑制解剖结构幻觉（实测对比见 [待补充实验数据]）。"
                    opt_lang = "zh"
                elif act == "polish_zh":
                    opt_text = (
                        "【定制克制润色】物理门控机制可显著缓解低剂量扩散重建中的非物理伪影。"
                        if cmd
                        else "【默认学术润色】本研究围绕低剂量 CT 扩散重建伪影抑制问题展开。"
                    )
                    opt_lang = "zh"
                else:
                    opt_text = "Physics-gated diffusion suppresses low-dose CT hallucinations under multi-center clinical constraints."
                    opt_lang = "en_latex"
                route.fulfill(
                    json={
                        "ok": True,
                        "source": "agent",
                        "action": act,
                        "inputKind": "paragraph",
                        "agent": "codex",
                        "modelLabel": "Mock-Academic-Studio",
                        "diagnosis": "已按当前模式与指令生成候选方案。",
                        "options": [
                            {
                                "id": "A",
                                "title": "主推学术方案",
                                "rationale": "遵循 C-C-C 结构并保持事实守恒。",
                                "text": opt_text,
                                "lang": opt_lang,
                                "factCheck": {"ok": True, "structuralError": None, "warnings": []},
                            }
                        ],
                        "targets": {
                            "outlineFile": "IDEATION_OUTLINE.md",
                            "outlineExists": True,
                            "mdFiles": ["IDEATION_OUTLINE.md"],
                            "outlineSections": [
                                {
                                    "id": "md-sec-1",
                                    "level": 2,
                                    "title": "一、核心研究定位（Research Card）",
                                    "rawHeading": "## 一、核心研究定位（Research Card）",
                                    "lineNumber": 5,
                                }
                            ],
                            "matchedOutlineSectionId": "md-sec-1",
                            "entryTex": "main.tex",
                            "texFiles": ["main.tex"],
                            "latexSections": [
                                {
                                    "id": "main.tex::file_end",
                                    "texFile": "main.tex",
                                    "kind": "file_end",
                                    "title": "main.tex（文件末尾）",
                                    "lineNumber": 1,
                                    "hasPlaceholder": False,
                                }
                            ],
                            "matchedLatexTarget": {
                                "texFile": "main.tex",
                                "sectionId": "main.tex::file_end",
                                "sectionTitle": "main.tex（文件末尾）",
                                "recommendedPlacement": "append_section",
                                "matchReason": "定位至当前主稿 main.tex",
                            },
                        },
                    }
                )

            p.route("**/api/draft/transform", mock_zh_transform)

            # Click "AI 辅助" -> enters morphing studio (floating <-> docked sidebar)
            p.locator("#selAiAssistBtn").click()
            studio = p.locator("#mdAiStudio")
            expect(studio).to_be_visible()
            expect(p.locator("#mdAiModeSeg button")).to_have_count(3)
            started_floating = studio.evaluate("el => el.classList.contains('is-floating')")
            p.locator("#mdAiDockToggleBtn").click()
            docked_sidebar_ok = studio.evaluate("el => el.classList.contains('is-docked')")
            p.locator("#mdAiDockToggleBtn").click()
            back_floating_ok = studio.evaluate("el => el.classList.contains('is-floating')")
            morph_ok = started_floating and docked_sidebar_ok and back_floating_ok

            # Mode 1: Assist Write with user prompt
            p.locator('#mdAiModeSeg [data-mdaimode="assist_write"]').click()
            p.locator("#mdAiCommandInput").fill("基于这句话扩写一段方法核心动机")
            with p.expect_response("**/api/draft/transform"):
                p.locator("#mdAiRunBtn").click()
            expect(p.locator("#zhOptCardsBox .opt-card")).to_have_count(1)

            # Mode 2: Chinese Polish (both default direct polish AND custom command polish)
            p.locator('#mdAiModeSeg [data-mdaimode="polish_zh"]').click()
            default_btn_text = p.locator("#mdAiRunBtn").inner_text()
            with p.expect_response("**/api/draft/transform"):
                p.locator("#mdAiRunBtn").click()
            p.locator("#mdAiCommandInput").fill("语气更克制客观")
            cmd_btn_text = p.locator("#mdAiRunBtn").inner_text()
            default_fallback_visible = p.locator("#mdAiDefaultPolishBtn").is_visible()
            with p.expect_response("**/api/draft/transform"):
                p.locator("#mdAiRunBtn").click()
            polish_modes_ok = (
                "默认" in default_btn_text
                and "命令" in cmd_btn_text
                and default_fallback_visible
                and any(c["action"] == "polish_zh" and c["cmd"] == "" for c in seen_transform_calls)
                and any(c["action"] == "polish_zh" and c["cmd"] == "语气更克制客观" for c in seen_transform_calls)
            )

            # Mode 3: Translate to Academic English -> Insert below selected sentence in IDEATION_OUTLINE.md
            p.locator('#mdAiModeSeg [data-mdaimode="translate_en"]').click()
            with p.expect_response("**/api/draft/transform"):
                p.locator("#mdAiRunBtn").click()
            p.locator('#zhTargetModeSeg [data-zhtarget="below_zh"]').click()
            with p.expect_response("**/api/draft/insert"):
                p.locator("#zhConfirmInsertBtn").click()
            p.wait_for_timeout(120)
            md_below_inserted = "**[学术英文 LaTeX]**" in (B / "IDEATION_OUTLINE.md").read_text(encoding="utf-8")

            # Re-open via Writing Mode toolbar -> Translate -> Insert into LaTeX main.tex -> 1-click Undo
            orig_b_main = b.read_text(encoding="utf-8")
            p.evaluate("""() => {
              const ed = document.getElementById('editor');
              const idx = ed.value.indexOf('研究主题');
              const end = ed.value.indexOf('\\n', idx);
              ed.focus();
              ed.setSelectionRange(idx, end > idx ? end : idx + 12);
            }""")
            p.locator("#wsModeWritingBtn").click()
            expect(p.locator("#wqZhBridgeBtn")).to_be_visible()
            p.locator("#wqZhBridgeBtn").click()
            expect(studio).to_be_visible()
            p.locator('#mdAiModeSeg [data-mdaimode="translate_en"]').click()
            with p.expect_response("**/api/draft/transform"):
                p.locator("#mdAiRunBtn").click()
            p.locator('#zhTargetModeSeg [data-zhtarget="latex_target"]').click()
            with p.expect_response("**/api/draft/insert"):
                p.locator("#zhConfirmInsertBtn").click()
            expect(p.locator("#currentFile")).to_have_text("main.tex", timeout=5000)
            tex_inserted = "Physics-gated diffusion suppresses low-dose CT hallucinations" in b.read_text(encoding="utf-8")
            undo_toast_btn = p.locator(".zh-toast-undo-btn").last
            expect(undo_toast_btn).to_be_visible()
            with p.expect_response("**/api/file/undo-batch"):
                undo_toast_btn.click()
            p.wait_for_timeout(150)
            tex_reverted = b.read_text(encoding="utf-8") == orig_b_main
            p.unroute("**/api/draft/transform", mock_zh_transform)

            log(
                "zh_draft_bridge_v05",
                {
                    "chatMenuOk": chat_save_outline_visible,
                    "editorMenuOk": ed_ai_btn_visible,
                    "morphDockOk": morph_ok,
                    "assistWriteOk": any(
                        c["action"] == "assist_write" and "扩写" in c["cmd"] for c in seen_transform_calls
                    ),
                    "polishModesOk": polish_modes_ok,
                    "insertBelowMdOk": md_below_inserted,
                    "insertLatexOk": tex_inserted,
                    "undoLatexOk": tex_reverted,
                },
            )

            p.locator("#wsModeFullBtn").click()
            navigate(p, "main.tex")
            p.locator("#aiTabReview").click()
            log(
                "ideation_and_guides_v04",
                {
                    "faviconOk": fav_status == 200,
                    "guidesModalOk": True,
                    "ideationTurnAndStageOk": stage2_active,
                    "ideationExportMdOk": ideation_md_exported,
                },
            )
            p.evaluate("""()=>{
              const baseFetch=window.fetch.bind(window);
              window.fetch=async(...args)=>{
                const result=await baseFetch(...args);
                if(args[1]?.method==="POST"&&new URL(args[0],location.href).pathname==="/api/file"){
                  window.fetch=baseFetch;
                  const editor=document.getElementById("editor");
                  editor.value="typed before response";
                  editor.dispatchEvent(new Event("input",{bubbles:true}));
                }
                return result;
              };
            }""")
            p.locator("#editor").fill("submitted text")
            p.locator("#saveBtn").click()
            expect(p.locator("#editor")).to_have_value("typed before response")
            expect(p.locator("#saveBtn")).to_be_enabled()
            log("inflight", {"view": status(p), "disk": b.read_text()})
            p.locator("#saveBtn").click()
            expect(p.locator("#dirtyDot")).not_to_have_class(
                re.compile("dirty-dot dirty")
            )
            log("second_save", b.read_text())
            log(
                "a11y",
                p.evaluate("""()=>{
              return {lang:document.documentElement.lang,dialogs:document.querySelectorAll('[role=dialog],dialog').length,buttonCount:document.querySelectorAll("button").length,named:document.querySelectorAll("button[aria-label]").length,ariaLive:document.querySelectorAll("[aria-live]").length,showModals:document.querySelectorAll('.modal-overlay').length}
            }"""),
            )
            p.locator("#uploadFileBtn").click()
            upload_data = "项目上传与编码\n".encode()
            p.locator("#uploadInput").set_input_files(
                {"name": "数据.txt", "mimeType": "text/plain", "buffer": upload_data}
            )
            with p.expect_response("**/api/file/upload") as upload_request:
                p.locator("#uploadSubmitBtn").click()
            uploaded = upload_request.value
            expect(p.locator("#uploadModal")).not_to_be_visible()
            log(
                "upload",
                uploaded.status == 200
                and uploaded.request.headers["content-type"].startswith(
                    "multipart/form-data;"
                )
                and (B / "数据.txt").read_bytes() == upload_data,
            )
            p.locator("#openToolsBtn").click()
            p.locator("[data-ttab=table]").click()
            raw = p.locator("#toolTableRawInput")
            output = p.locator("#toolTableLatexOutput")
            insert = p.locator("#toolTableInsertBtn")
            generate = p.locator("#toolTableGenBtn")
            raw.fill('Method,Measure\n"A, B",1e-8\nC,0.02')
            generate.click()
            expect(p.locator("#tablePreview td")).to_have_count(4)
            expect(insert).to_be_enabled()
            before = output.input_value()
            p.locator("#tableDirections select").select_option("min")
            expect(insert).to_be_disabled()
            expect(p.locator("#toolTableCopyBtn")).to_be_disabled()
            generate.click()
            expect(insert).to_be_enabled()
            after = output.input_value()
            raw.fill("A,B\n1,2,3")
            with p.expect_response("**/api/tools/generate-table") as wrong:
                generate.click()
            expect(insert).to_be_disabled()
            log(
                "table",
                (
                    "A, B" in before
                    and "1e-8" in before
                    and r"\textbf{1e-8}" not in before
                    and r"\textbf{1e-8}" in after
                    and wrong.value.status == 422
                ),
            )
            p.locator("#toolsCloseBtn").click()
            p.locator("#openJournalQuickBtn").click()
            expect(p.locator("#cfgJournalSelect option")).to_have_count(
                13, timeout=20000
            )
            p.locator("#cfgJournalSelect").select_option("cvpr")
            expect(p.locator("#cfgJournalDetailBox")).to_contain_text(
                "ieeenat_fullname.bst"
            )
            log("journal", p.locator("#cfgJournalSelect option").count() - 1)
            p.locator("#cfgCloseBtn").click()
            check_review_target(p)
            check_journal_study(p)

            # A new chapter can have a draft even if no server snapshot was saved.
            def no_snapshot(route):
                response = route.fetch()
                body = response.json()
                body["snapshot"] = None
                route.fulfill(response=response, json=body)

            p.route("**/api/info*", no_snapshot)
            navigate(p, "second.tex")
            p.locator("#editor").fill("Unsaved chapter 在途修改")
            p.reload()
            expect(p.locator("#editor")).to_have_value("Unsaved chapter 在途修改")
            log("draft_without_snapshot", status(p))
            p.unroute("**/api/info*", no_snapshot)
            (B / "second.tex").rename(B / "moved.tex")
            p.reload()
            recovery = p.locator("dialog.review-dialog")
            expect(recovery).to_be_visible()
            expect(recovery.locator("textarea")).to_have_value(
                "Unsaved chapter 在途修改"
            )
            with p.expect_download() as event:
                recovery.get_by_text("下载草稿副本").click()
            recovered = event.value.path().read_text(encoding="utf-8")
            log(
                "missing_draft",
                recovered == "Unsaved chapter 在途修改"
                and not (B / "second.tex").exists(),
            )
            recovery.get_by_text("继续浏览").click()
            expect(p.locator("#currentFile")).to_have_text("main.tex")
            p.locator("#editor").fill("Draft from a deleted workspace")
            p.wait_for_timeout(300)
            oldA = a.read_bytes()
            oldB = b.read_bytes()
            registry = json.loads(ws.read_text(encoding="utf-8"))
            registry["workspaces"] = [
                w for w in registry["workspaces"] if w["id"] == "a"
            ]
            registry["activeId"] = "a"
            ws.write_text(json.dumps(registry), encoding="utf-8")
            p.reload()
            expect(recovery).to_be_visible()
            expect(recovery.locator("textarea")).to_have_value(
                "Draft from a deleted workspace"
            )
            expect(p.locator("#currentFile")).to_have_text("未选择文件")
            recovery.get_by_text("打开此目录").click()
            expect(p.locator("#workspaceSelect")).to_have_value("a")
            expect(p.locator("#editor")).not_to_have_value("")
            log(
                "deleted_workspace",
                a.read_bytes() == oldA
                and b.read_bytes() == oldB
                and "deleted" not in status(p)[2],
            )
        else:
            log("initial", status(p))
            expect(p.locator("#paperTreeList .file-item")).to_have_count(150)
            p.locator("#paperTreeList .tree-more").click()
            expect(p.locator("#paperTreeList .file-item")).to_have_count(174)
            p.locator("#treeFilter").fill("zz-169")
            expect(p.locator("#paperTreeList .file-item")).to_have_count(1)
            log(
                "filtered",
                p.locator("#paperTreeList .file-item").get_attribute("title"),
            )
            p.locator("#treeFilter").fill("")
            expect(p.locator("#paperTreeList .file-item")).to_have_count(150)
            log(
                "viewport",
                [
                    viewport(p, w, h)
                    for w, h in [
                        (1440, 900),
                        (1280, 720),
                        (1024, 768),
                        (768, 900),
                        (390, 844),
                    ]
                ],
            )
            toolbar = []
            for width in [320, 390, 768, 1024, 1100]:
                p.set_viewport_size({"width": width, "height": 820})
                tools = p.locator("#compactToolsBtn")
                expect(tools).to_be_visible()
                expect(p.locator("#paperTools")).to_be_hidden()
                fits = p.evaluate("""() => ["header", "#compactNav"].every(selector => {
                    const el = document.querySelector(selector);
                    return el.scrollWidth <= el.clientWidth + 1;
                })""")
                tools.click()
                expect(p.locator("#openToolsBtn")).to_be_visible()
                expect(p.locator("#engineSelect")).to_be_visible()
                expanded = p.evaluate("""() => ["header", "#paperTools"].every(selector => {
                    const el = document.querySelector(selector);
                    return el.scrollWidth <= el.clientWidth + 1;
                })""")
                p.keyboard.press("Escape")
                expect(p.locator("#paperTools")).to_be_hidden()
                toolbar.append(
                    [
                        width,
                        fits,
                        expanded,
                        tools.evaluate("el=>document.activeElement===el"),
                    ]
                )
            log("compact_tools", toolbar)
            panels = []
            for width in [390, 768, 1024, 1100]:
                p.set_viewport_size({"width": width, "height": 820})
                for button in p.locator("#compactNav [data-pane]").all():
                    button.click()
                    expect(button).to_have_attribute("aria-pressed", "true")
                    pane = button.get_attribute("aria-controls")
                    expect(p.locator("#" + pane)).to_be_visible()
                    rect = p.locator("#" + pane).bounding_box()
                    panels.append(
                        [
                            width,
                            pane,
                            rect["x"],
                            rect["width"],
                            rect["height"],
                            p.locator("#mainSplit>.is-selected").count(),
                            p.evaluate("document.documentElement.scrollWidth"),
                        ]
                    )
            log("panels", panels)
            p.locator("#compactNav [data-pane=comparePane]").click()
            p.locator("#closeCompareBtn").click()
            log("compare_close", p.locator("#previewPane").is_visible())
            p.set_viewport_size({"width": 1440, "height": 900})
            trigger, modal = p.locator("#newFileBtn"), p.locator("#newFileModal")
            trigger.click()
            expect(modal).to_be_visible()
            focused = modal.evaluate("el=>el.contains(document.activeElement)")
            p.keyboard.press("Shift+Tab")
            cycled = modal.evaluate("el=>el.contains(document.activeElement)")
            p.keyboard.press("Escape")
            expect(modal).to_be_hidden()
            log(
                "keyboard",
                [focused, cycled, trigger.evaluate("el=>document.activeElement===el")],
            )
            # Isolate the modal state machine from the native Illustrator host.
            actions = []

            def mock_plan(route):
                body = route.request.post_data_json
                actions.append("plan")
                return route.fulfill(
                    json={
                        "ok": True,
                        "summary": "Mock change",
                        "fromSavedFile": True,
                        "sourceVersion": body["sourceVersion"],
                        "planId": "test-plan",
                    }
                )

            def mock_step(route):
                step = route.request.url.rsplit("/", 1)[-1]
                actions.append(step)
                return route.fulfill(
                    json={
                        "ok": True,
                        "previewId": "test-preview",
                        "pngRelPath": "sample.svg",
                        "aiRelPath": "sample.ai",
                    }
                )

            p.route("**/api/figure/apply-annotations", mock_plan)
            p.route("**/api/illustrator/*", mock_step)
            p.locator("#tabImg").click()
            p.locator("#imgSelect").select_option("sample.svg")
            p.locator("#imgStageBox img").click()
            submit = p.locator("#lbSubmitIllustratorBtn")
            expect(submit).to_be_enabled()
            expect(p.locator("#lbSaveMode option[value=overwrite]")).to_be_disabled()
            p.locator("#lbGlobalNoteInput").fill("Test change")
            ask = p.locator("#lbSubmitChatAgentBtn")
            ask.click()
            expect(p.locator("#lbPlan")).to_be_visible()
            p.keyboard.press("Escape")
            expect(p.locator("#lbPlan")).to_be_hidden()
            expect(ask).to_be_visible()
            expect(ask).to_be_enabled()
            expect(p.locator("#lbGlobalNoteInput")).to_have_value("Test change")
            assert actions == ["plan", "discard"], actions
            ask.click()
            p.locator("#lbPlanApply").click()
            expect(p.locator("#figLightboxModal")).to_be_hidden()
            expect(submit).to_be_enabled()
            log("annotation_dialog", actions)
            p.unroute("**/api/figure/apply-annotations", mock_plan)
            p.unroute("**/api/illustrator/*", mock_step)
            p.locator("#tabPdf").click()
            ed = p.locator("#editor")
            saved_before_tab = ed.input_value()
            sample_lines = "Line alpha\nLine beta\nLine gamma"
            ed.fill(sample_lines)
            ed.focus()
            ed.evaluate("el => el.setSelectionRange(5, 19)")
            p.keyboard.press("Tab")
            after_indent = ed.input_value()
            p.keyboard.press("Shift+Tab")
            after_outdent = ed.input_value()
            p.keyboard.press("Tab")
            p.keyboard.press("Control+z")
            after_undo = ed.input_value()
            ed.evaluate("el => { el.setSelectionRange(0, 4); el.dispatchEvent(new CompositionEvent('compositionstart')); }")
            p.keyboard.press("Tab")
            during_ime = ed.input_value()
            ed.evaluate("el => el.dispatchEvent(new CompositionEvent('compositionend'))")
            p.keyboard.press("Escape")
            p.keyboard.press("Shift+Tab")
            escaped_editor = ed.evaluate("el => document.activeElement !== el")
            ed.focus()
            p.keyboard.press("F6")
            reached_compile = p.locator("#compileBtn").evaluate("el => document.activeElement === el")
            log(
                "editor_tab",
                {
                    "indented": after_indent == "  Line alpha\n  Line beta\nLine gamma",
                    "outdented": after_outdent == sample_lines,
                    "singleUndo": after_undo == sample_lines,
                    "imeProtected": during_ime == sample_lines,
                    "escapedEditor": escaped_editor,
                    "reachedCompile": reached_compile,
                },
            )
            p.locator("#editor").fill("DRAFT-A")
            navigate(p, "chap.tex")
            log(
                "unsaved_switch",
                {
                    "view": status(p),
                    "fileOnDisk": a.read_bytes().decode(),
                    "dialogs": dialogs,
                },
            )
            navigate(p, "main.tex")
            log("reopened_main", status(p))
            navigate(p, "windows.tex")
            log("crlf", status(p))
            p.locator('.file-item[title="main.tex"] .main-pin-btn').click()
            p.wait_for_timeout(350)
            navigate(p, "chap.tex")
            p.locator("#compileBtn").click()
            p.wait_for_timeout(400)
            log(
                "compile_pin",
                {
                    "configMain": json.loads(
                        (A / ".paper-assistant" / "project-config.json").read_text()
                    ).get("mainTexFile"),
                    "requests": compiles,
                },
            )
            navigate(p, "main.tex")
            p2 = start(ctx)
            p2.locator("#workspaceSelect").select_option("b")
            expect(p2.locator("#editor")).to_have_value(re.compile("Beta"))
            p2.wait_for_timeout(250)
            p.locator("#editor").fill("DRAFT-FROM-ALPHA")
            with p.expect_response(
                lambda r: r.url == base + "/api/file" and r.request.method == "POST"
            ) as resp:
                p.locator("#saveBtn").click()
            p.wait_for_timeout(200)
            log(
                "two_tabs",
                {
                    "alphaTab": status(p),
                    "betaTab": status(p2),
                    "aDisk": a.read_bytes().decode(),
                    "bDisk": b.read_bytes().decode(),
                    "saveStatus": resp.value.status,
                },
            )
            p2.locator("#editor").fill("UNSAVED-BETA")

            def fail_write(route):
                if route.request.method == "POST":
                    return route.fulfill(
                        status=500, json={"error": "simulated save failure"}
                    )
                return route.continue_()

            p2.route("**/api/file", fail_write)
            p2.locator("#workspaceSelect").select_option("a")
            p2.wait_for_timeout(750)
            log(
                "failed_save_switch",
                {
                    "after": status(p2),
                    "bDisk": b.read_bytes().decode(),
                    "toasts": p2.locator(".toast").all_inner_texts(),
                },
            )
            log("dialogs", dialogs)
        browser.close()
finally:
    server.terminate()
    out = server.communicate(timeout=10)[0].decode("utf-8", errors="replace")
    if len(out.splitlines()) > 2:
        print("server log", out[:1200])
    print("errors", errors, "requests", len(requests))
    (
        app
        / (
            "ui-live-results.json"
            if live
            else "ui-more-results.json"
            if "--more" in sys.argv
            else "ui-results.json"
        )
    ).write_text(
        json.dumps({"tests": results, "errors": errors, "requests": requests}, indent=2)
    )
