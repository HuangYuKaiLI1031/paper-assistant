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
                            {"t": "Page " + str(k), "x": 20, "y": 20, "w": 65, "h": 12}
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
