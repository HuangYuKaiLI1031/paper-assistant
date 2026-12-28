// These are independent assertions, not counts of independent defects.
export function evaluate({
  academic: a,
  unit,
  grouped,
  "journal-matching": journalMatching,
  "journal-study": journalStudy,
  "domain-venues": domainVenues,
  "suggestion-alignment": suggestionAlignment,
  "review-context": reviewContext,
  "pdf-reading-order": pdfReadingOrder,
  "pdf-source": pdfSource,
  figure,
  templates,
  extended,
  p2,
  lifecycle,
  http: h,
  sched: s,
  tex: t,
  more: m,
  mcp,
  ui: u,
  "ui-more": e,
  "ui-live": live,
}) {
  const checks = [];
  const identifiers = new Set();
  function expect(id, condition, desc) {
    if (identifiers.has(id)) throw Error("Duplicate check ID " + id);
    identifiers.add(id);
    checks.push({ id, pass: Boolean(condition), expect: desc });
  }
  expect(
    "REF-TITLE",
    a.arxiv_queries.identifier &&
      JSON.stringify(a.arxiv_queries.terms) ===
        JSON.stringify([
          'ti:"Exact Synthetic Title Here"',
          'au:"First Writer"',
          'ti:"Some Other General Keywords"',
          "all:Some Other General Keywords",
        ]),
    "标题、作者、关键词和 arXiv URL 按对应模式检索",
  );
  expect(
    "REF-BYLINE",
    a.openalex_names.byline === "verified" && a.openalex_names.reversed === "mismatch",
    "署名与作者档案均可精确核验，颠倒次序不能通过",
  );
  expect(
    "REF-REPO",
    a.openalex_names.published && a.openalex_names.wrong === "mismatch",
    "仓储 DOI 不阻止正式版本建议，冲突编号不升级",
  );
  expect(
    "REF-PMC",
    a.pmc_versions.latest === "PMC1234.2" && a.pmc_versions.denied === 6 && a.pmc_versions.source,
    "仅接受来源、开放状态、版本和 DOI 均核对通过的 PMC 正式全文",
  );
  expect(
    "REF-VENUE",
    !a.journal_scope.arxivRequests &&
      !a.journal_scope.filtered &&
      a.journal_scope.errorCode === 502 &&
      a.journal_scope.missing === 400,
    "期刊查询不混入无关预印本，空结果与服务故障分开",
  );
  expect("REF10", a.metadata_guard.blocked && a.metadata_guard.untouched, "待确认的元数据不能写入文献库");
  expect(
    "REF11",
    a.upgrade.verified && a.upgrade.partial && a.upgrade.formal,
    "精确标识、作者、年份和中文题名一致时才核验通过，预印本可匹配正式版本",
  );
  expect(
    "REF12",
    a.upgrade.key && a.upgrade.fields && a.upgrade.unchanged && a.upgrade.resolved,
    "升级后保留键、卷、页码和自定义字段，拒绝过期写入且不重复提示升级",
  );
  expect(
    "REF1",
    a.uploaded.every((x) => !x.bib.includes("author={Author}") && !x.bib.includes("Reference Corpus")),
    "本地导入的引用不应带占位作者或期刊",
  );
  expect(
    "REF2",
    a.bib_count === 2 && a.added_to_bib[0].citeKey !== a.added_to_bib[1].citeKey,
    "不同论文应使用不同引用键",
  );
  expect("REF3", a.bib_matching.totalParsed === 4, "文献检查总数应包括未解析成功的记录");
  expect(
    "REF4",
    a.bib_matching.verification.find((x) => x.key === "test_one")?.status === "mismatch",
    "同名但 DOI 和作者冲突时应阻止核验通过",
  );
  expect(
    "REF5",
    a.bib_matching.verification.find((x) => x.key === "test_zh")?.score === 1,
    "相同的中文标题应可匹配",
  );
  expect(
    "REF6",
    a.offline_bib.includes("服务") &&
      a.offline_counts.serviceErrorCount === 3 &&
      a.offline_counts.unparsedCount === 1,
    "断网时应区别于未找到文献",
  );
  expect(
    "REF-STATUS-A07",
    a.bib_status_a07 &&
      a.bib_status_a07.retractedCaught &&
      a.bib_status_a07.venueConflictSeparated &&
      a.bib_status_a07.retractedUpgradeBlocked &&
      a.bib_status_a07.offlinePreservesRetraction,
    "题录匹配与撤稿/刊名冲突分离，正式版撤稿拦截直接升级，断网标为未知且不覆盖既有撤稿记录",
  );
  expect("REF7", !a.arxiv_fixture.year, "日期缺失时不应擅自填写年份");
  expect(
    "REF8",
    !a.arxiv_fixture.bibtex.includes("&amp;") && a.arxiv_fixture.bibtex.includes("\\%"),
    "XML 实体应解码且普通文本应按 TeX 转义",
  );
  expect(
    "REF9",
    a.concurrent_index.logged?.split(", ").length === a.concurrent_index.actualAuthors,
    "BibTeX 应保留全部作者",
  );
  expect("COR1", a.concurrent_index.finalIndex.length === 2, "检索与上传并发时两条记录都应在索引中");
  expect("TAB1", a.table_normal.rows[1]?.includes("\\textbf{0.1}"), "普通 MAE 列应加粗较小值");
  expect("TAB2", a.table_quoted.cols === 2, "CSV 的带引号逗号不能生成额外列");
  expect("TAB3", a.table_down.rows[1]?.includes("\\textbf{1}"), "下降箭头应优先于指标名称猜测");
  expect(
    "TAB4",
    a.table_precision.rows[1]?.includes("0.00001234") && a.table_precision.rows[2]?.includes("0.00003678"),
    "未指定舍入精度时保留原值",
  );
  expect("TAB5", a.table_scientific.rows[2]?.includes("\\textbf{1e-2}"), "应完整解析科学计数法后排序");
  expect(
    "TAB-GUARDS-A03",
    a.table_guards_a03 &&
      a.table_guards_a03.uncertaintyUnranked &&
      a.table_guards_a03.idPreserved &&
      a.table_guards_a03.mdRowsKept &&
      a.table_guards_a03.tieWarned &&
      a.table_guards_a03.dupJsonCaught,
    "带误差混合单位停排、标识列保留前导零、Markdown 缺失行不丢失、舍入并列有提示、JSON 重复键报错定位",
  );
  expect(
    "FIG1",
    a.figrefs.found.length === 1 && a.figrefs.found[0] === "fig:a",
    "不同目录同名插图的引用应区分",
  );
  expect(
    "TERM1",
    a.acronym.issues.some((i) => i.kind === "acronym"),
    "先使用再定义的缩写应有提示",
  );
  expect(
    "IO1",
    !h.info_side_effects.folders.includes("corpora") && h.info_side_effects.gitignore === "# user notes\n",
    "浏览论文不应修改 .gitignore 或创建语料目录",
  );
  expect("IO2", !h.missing_dir.created, "无效目录不应由信息查询自动创建");
  expect(
    "IO5",
    h.perf_1200.listed === 1200 && h.no_tex_review[0] === 200 && h.no_tex_review[1].complete,
    "1200 个源文件完整列出，405 个辅助文件不阻断主稿审阅",
  );
  expect(
    "IO6",
    !h.info_tasks.includesResult && !h.info_side_effects.binding && !h.missing_dir.exists,
    "信息接口不返回任务正文、不改绑定、不虚报不存在的目录",
  );
  expect("IO3", h.hidden_main.texFiles?.includes("main.tex"), "编译缓存文件不应隐藏主稿");
  expect(
    "EDIT1",
    h.concurrent_edits.status.toSorted().join(",") === "200,409" &&
      /EditA\. WordB\.|WordA\. EditB\./.test(h.concurrent_edits.content),
    "并发替换应保留两处修改或报告版本冲突",
  );
  expect(
    "EDIT2",
    h.repeated_text.status === 409 || h.repeated_text.status === 422,
    "未定位的重复句应要求消歧",
  );
  expect(
    "PAPER-BACKUP",
    h.paper_backup.local && h.paper_backup.original && h.paper_backup.hidden && h.paper_backup.status === 403,
    "论文编辑在本地保留原文件，工作区列表和文件 API 排除备份",
  );
  expect(
    "EDIT3",
    h.valid_batch.status === 200 &&
      h.valid_batch.content.includes("Beta. Gamma.") &&
      h.valid_batch.applied.join(",") === "a,b",
    "批量修改应基于同一版原文定位",
  );
  expect(
    "EDIT4",
    h.overlap_batch.response[0] === 409 &&
      h.overlap_batch.content.includes("Alpha. Beta.") &&
      h.overlap_batch.response[1].details.failed
        .map((f) => f.id)
        .sort()
        .join(",") === "a,b,c" &&
      !h.overlap_batch.response[1].details.appliedIds.length,
    "缺失文件名的批量条目应报错",
  );
  expect(
    "EDIT5",
    h.upload_overwrite.status === 409 && h.upload_overwrite.content === h.valid_batch.content,
    "同名上传应避免无提示覆盖",
  );
  expect(
    "EDIT-UNDO-A01",
    h.undo_batch && h.undo_batch.applied && h.undo_batch.reverted && h.undo_batch.conflictProtected,
    "批次写入返回备份标识并支持一键撤销，后续人工修改后禁止覆盖",
  );
  expect(
    "RUN1",
    h.failed_compile.compile === false && h.failed_compile.status === "failed",
    "编译失败应在调度器中显示失败",
  );
  expect(
    "REVIEW-DELTA",
    h.reviewDelta === true,
    "同一会话复用未变原稿，追问和迭代仅发增删，支持重发与跨工作区隔离",
  );
  expect("WAIT-RESUME", h.wait_resume, "等待到期只续等原请求");
  expect("REVIEW-FILE", h.file_modes, "智能模式读文件失败回退，强制文件模式拒绝伪造回执并清理");
  expect(
    "REVIEW-PRIVACY-A06",
    h.review_privacy_a06 &&
      JSON.stringify(h.review_privacy_a06.previewFiles) === JSON.stringify(["main.tex", "public.tex"]) &&
      JSON.stringify(h.review_privacy_a06.previewExcluded) === JSON.stringify(["excluded.tex"]) &&
      h.review_privacy_a06.previewUnverifiedWarned &&
      h.review_privacy_a06.previewRedactedCount === 2 &&
      h.review_privacy_a06.confNoFallback &&
      h.review_privacy_a06.allPathsSucceeded &&
      h.review_privacy_a06.noSecretsLeaked &&
      h.review_privacy_a06.escapedPercentKept,
    "审阅前展示发送范围与未核实提示，快照/分块/增量/追问/迭代均排除 includeonly 外章节与私有注释，保密模式禁止回退分块重发",
  );
  expect("REV1", h.review_short.hasEnd, "主稿审阅应包含普通子文件");
  expect("REV2", h.review_short.hasDiffusion, "包含 diff 字母的正常章节应参与审阅");
  expect(
    "REV3",
    h.review_long.hasEnd && h.review_long.code === 200 && h.review_long.result.includes("第 2 段"),
    "超长主稿不能无提示跳过结论",
  );
  expect("REV4", s.compact.contentAfterInlineTikz.includes("TAIL CHECK"), "同行结束的 TikZ 环境后应保留正文");
  expect(
    "CACHE1",
    h.translation_cache.b[1].cached === false &&
      h.translation_cache.b[0] === 200 &&
      h.translation_cache.a[1].sessionId !== h.translation_cache.b[1].sessionId,
    "切换论文和模型后不应复用上次翻译",
  );
  expect("CACHE2", h.translation_dedup.sent === 2, "语境不同的两个翻译请求应分别处理");
  expect("LOCK1", !s.lock_cancel.thirdBeforeRelease, "取消等待者后仍应保持前序会话互斥");
  expect(
    "LOCK2",
    s.dedup_cancel.coalesced && s.dedup_cancel.starts === 2,
    "旧任务退出时不可清除同键新任务的记录",
  );
  expect("STATE1", s.store_corrupt.originalRetained, "加载失败时应保留损坏的原始工作区文件或备份");
  expect(
    "STATE2",
    s.snapshot_write_failure.returned === "write rejected" && !s.snapshot_write_failure.onDisk,
    "快照落盘失败不得确认成功",
  );
  expect("FIG2", s.jsx_literal.jsxCode.includes("let x => y"), "脚本转换应保留图中的原始标签文字");
  if (t) {
    expect("TEX1", t.compile_pdf.ok && t.compile_xelatex.ok, "基础 pdfLaTeX 和 XeLaTeX 应编译成功");
    expect(
      "TEX-CJK-A10",
      t.cjk_missing &&
        t.cjk_missing.plainSuccess &&
        t.cjk_missing.plainDeliverable === false &&
        t.cjk_missing.plainMissingCount === 15 &&
        t.cjk_missing.plainWarnings.length === 1 &&
        t.cjk_missing.plainHasSuggestion &&
        t.cjk_missing.controlSuccess &&
        t.cjk_missing.controlDeliverable === true &&
        t.cjk_missing.controlMissingCount === 0 &&
        t.cjk_missing.controlWarnings.length === 0,
      "中文缺字合并告警并给出字体与文档类建议、禁止标为可交付，ctex 对照样例无警示",
    );
    expect(
      "TEX2",
      t.preview?.pages === 1 && t.preview?.words > 0 && t.preview?.pngSize > 0,
      "应提取一页 PDF 的文字和 PNG",
    );
    expect(
      "TEX3",
      t.compile_failure?.ok === false && !t.compile_failure.pdf,
      "编译失败时不应将旧 PDF 作为本轮产物返回",
    );
    expect("TEX4", t.nested_parev.before.ok && t.nested_parev.after.ok, "嵌套子文件中添加修订后应能编译");
    expect(
      "MIG1",
      t.migration.before.ok && t.migration.author2 && t.migration.completeMacro,
      "换刊应保留作者和完整的多行宏",
    );
    expect(
      "MIG2",
      t.migration.compiled || (t.migration.originalPreserved && t.migration.afterConfig !== "ieee-tmi"),
      "试编译失败应保留原稿和原配置",
    );
    expect(
      "GIT1",
      t.initial_git_scope.initialCommit &&
        !t.initial_git_scope.files.some((f) => /^(corpora|\.paper-assistant)\//.test(f)),
      "基线提交应排除先前的语料库和本地配置",
    );
    expect(
      "GIT5",
      Object.keys(t.scope_matrix).length === 5 &&
        Object.values(t.scope_matrix).every(
          (v) =>
            v.ignoreFile &&
            !v.corpusTracked &&
            !v.configTracked &&
            v.paperRecorded &&
            v.siblingUnchanged !== false,
        ),
      "五种初始化顺序均排除本地资料，父仓库相邻文件和暂存状态不变",
    );
    expect("GIT2", t.gitdiff_plain.success && t.gitdiff_plain.hasDiff, "英文文件名历史对比可用");
    expect("GIT3", t.gitdiff_zh.success, "中文文件名历史对比可用");
    expect(
      "GIT4",
      t.git_restore.main &&
        t.git_restore.restoredFigure.includes("Second") &&
        t.git_restore.extraFileRemains &&
        !t.git_restore.staged.filter(Boolean).length,
      "按函数注释限定的文本恢复不应回退插图",
    );
    expect("DIFF1", t.diff_collision.v2Protected, "差异输出不得覆盖输入文件");
    expect(
      "TEX-TABLES-B07",
      t.two_tables_b07 &&
        t.two_tables_b07.compiled &&
        t.two_tables_b07.label1 === "tab:comparison" &&
        t.two_tables_b07.label2 === "tab:comparison-2" &&
        t.two_tables_b07.booktabsCount === 1 &&
        t.two_tables_b07.graphicxCount === 1,
      "新建纯 article 连插两张表自动补齐宏包且不重复、标签唯一并可正常编译",
    );
    expect(
      "TEX-PLOT-B08",
      t.plot_compile_b08 && t.plot_compile_b08.compiled && t.plot_compile_b08.pdfExists,
      "无 Illustrator 生成的本地可复现矢量图 PDF 可直接在 LaTeX 中编译通过",
    );
    expect(
      "TEX-FIG-CHECK-B10",
      t.fig_check_b10 &&
        t.fig_check_b10.unconfirmedStatus === "pending_confirmation" &&
        t.fig_check_b10.placementsInitial?.length === 2 &&
        t.fig_check_b10.placementsInitial[0].page === 1 &&
        t.fig_check_b10.placementsInitial[0].panelId === "1a" &&
        t.fig_check_b10.placementsInitial[0].ppi === 406 &&
        t.fig_check_b10.placementsInitial[1].page === 1 &&
        t.fig_check_b10.placementsInitial[1].panelId === "1b" &&
        t.fig_check_b10.placementsInitial[1].ppi === 102 &&
        JSON.stringify(t.fig_check_b10.photoStatuses) === JSON.stringify(["pass", "low_ppi"]) &&
        t.fig_check_b10.lineArtSmallStatus === "low_ppi" &&
        t.fig_check_b10.rescaledLargePpi >= 335 &&
        t.fig_check_b10.rescaledOverall === "pass" &&
        t.fig_check_b10.fontsEmbedded,
      "成稿 PDF 准确识别 400px 样例 406 与 102 ppi 并定位到页与子图 1a/1b，人工确认图种后套用对应阈值，缩放后复算通过并核验内嵌字体",
    );
    expect(
      "TEX-PREFLIGHT-B12",
      t.preflight_pdf_b12 &&
        t.preflight_pdf_b12.unclearAllPassed === false &&
        t.preflight_pdf_b12.unclearBoundary === "unclear" &&
        t.preflight_pdf_b12.noTemplateAllPassed === false &&
        t.preflight_pdf_b12.noTemplateVerdict !== "ready_to_submit" &&
        t.preflight_pdf_b12.cleanAllPassed === true &&
        t.preflight_pdf_b12.cleanVerdict === "ready_to_submit" &&
        t.preflight_pdf_b12.cleanBoundary === "exact" &&
        t.preflight_pdf_b12.cleanMainPages === 1 &&
        t.preflight_pdf_b12.cleanRefPages === 1,
      "当届模板未加载或正文/文献页边界不清时均拒绝判定全通过，加载当届样式且边界清晰时实测正文与文献页数核查通过",
    );
    expect(
      "TEX-BUNDLE-B13",
      t.bundle_cleanroom_b13 &&
        t.bundle_cleanroom_b13.bodyLeakCaught &&
        t.bundle_cleanroom_b13.bundleDeliverable &&
        t.bundle_cleanroom_b13.manifestExists &&
        t.bundle_cleanroom_b13.noPrivateShipped &&
        t.bundle_cleanroom_b13.commentStripped &&
        t.bundle_cleanroom_b13.hasBblInPkg &&
        t.bundle_cleanroom_b13.hasFigInPkg &&
        t.bundle_cleanroom_b13.origRemoved &&
        t.bundle_cleanroom_b13.rebuiltAfterOrigRemoved,
      "匿名交付包检出 PDF 正文假名泄漏、剥离私有注释且隔离参考库/备份/私有笔记，彻底删除原目录后在新位置独立编译通过",
    );
    expect(
      "TEX-REVISION-B15",
      t.revision_triplet_b15 &&
        t.revision_triplet_b15.initialPdfPage === 1 &&
        t.revision_triplet_b15.staleAfterPageShift === true &&
        t.revision_triplet_b15.sameSnapshotHash === true &&
        t.revision_triplet_b15.allThreePdfsCompiled === true &&
        t.revision_triplet_b15.responseCitesPage2 === true,
      "PDF 跨页重排使旧页码失效并阻断过期导出，重新同步后从同一冻结快照编译生成清稿、标记稿与点对点回复信三份 PDF",
    );
    expect(
      "TEX-EVIDENCE-B11",
      t.evidence_pdf_b11 &&
        t.evidence_pdf_b11.pageCount === 2 &&
        t.evidence_pdf_b11.page2HasTable2 === true &&
        t.evidence_pdf_b11.openPage2UrlOk === true &&
        t.evidence_pdf_b11.supportedBeforeReplace === true &&
        t.evidence_pdf_b11.reReviewAfterReplace === true,
      "真实参考库两页 PDF 自动识别第 2 页原文与 Table 2、支持按 #page=2 打开原页，替换 PDF 后即时标记为需复核",
    );
    expect(
      "TEX-SPARSE-COL-B16",
      t.sparse_col_b16 &&
        t.sparse_col_b16.layoutKind === "sparse_two_column" &&
        t.sparse_col_b16.leftBeforeRight === true &&
        t.sparse_col_b16.headingLocated === true &&
        t.sparse_col_b16.allBodyMatched === true,
      "真实双栏编译样例在右栏仅两句短文时识别为稀疏双栏并左栏优先，且章节标题与全部正文句均可唯一定位",
    );
    expect(
      "TEX-PROOF-PDF-C08",
      t.proof_pdf_c08 &&
        t.proof_pdf_c08.droppedMinusCaught === true &&
        t.proof_pdf_c08.legendSwapCaught === true &&
        t.proof_pdf_c08.authorOrderCaught === true &&
        t.proof_pdf_c08.noAutoReply === true,
      "真实编译的录用稿 PDF 与出版社校样 PDF 并排比对，检出负号丢失、图例换位与作者顺序变化并禁止自动对外回复",
    );
  }
  if (m) {
    expect("DIFF3", m.git_tree_19.success, "19 个源文件的 Git 差异成功生成");
    expect("SKILL1", m.skills.installed.length === 7, "在隔离用户目录可安装七个技能");
    expect("SKILL2", m.skills.customizationsKept, "同名技能有本地修改时应默认保留");
    expect(
      "DIFF2",
      m.subfile_diff.containsBefore && m.subfile_diff.containsAfter && m.subfile_compile.ok,
      "多文件 Git 差异应包含前后章节且可编译",
    );
    expect(
      "TEX5",
      m.warn1.warnings.length > 0 && m.warn2.warnings.length > 0,
      "第二次增量编译应继续报告未解决的引用",
    );
  }
  if (mcp) {
    const v = mcp.app;
    expect("MCP1", v.tools.length === 9 && v.compiled && v.diff, "MCP 应列出九个工具并完成编译与差异生成");
    expect(
      "MCP2",
      v.invalidRejected && v.missingRejected && v.emptyRejected,
      "MCP 应拒绝非法引擎、缺文件及不完整请求",
    );
  }
  if (mcp)
    expect(
      "MCP3",
      mcp.app.strictTypes && mcp.app.compatible && mcp.app.bounded && mcp.app.colorLockSchema,
      "MCP 拒绝错误类型、缺项及过界结果数，暴露插图配色序列锁定参数并兼容附带额外字段的旧版客户端",
    );
  expect(
    "REVIEW-JOURNAL",
    h.reviewJournal === true,
    "全文审阅、迭代和追问关联当前目标刊，换刊后拒绝过期请求",
  );
  expect(
    "REVIEW-STYLE",
    Object.values(h.styleInPrompts).length === 7 && Object.values(h.styleInPrompts).every(Boolean),
    "写作指南开关控制选段润色、批注改写与审阅各轮次的真实提示词",
  );
  expect(
    "SUGGEST-COST",
    h.selectionCost === true,
    "选段先对齐源稿，过滤关键内容变更，缓存命中和定位失败不调用模型，补充要求复用会话",
  );
  expect("STYLE-FOCUS", h.conciseGuidance === true, "按章节从长指南提取简短写法，正文图号不触发图注指导");
  expect("CORPUS-PREFS", h.corpusPreferences === true, "按论文保存多刊、篇数与年数并拒绝非法范围");
  if (u) {
    expect("REVIEW-TARGET-UI", e.review_target === true, "浏览器审阅窗口可选择并关联目标期刊");
    expect(
      "CORPUS-FILTERS",
      e.corpus_filters === true,
      "领域来源多选、篇数和上限，期刊年份与风格开关按各自范围提交",
    );
    expect(
      "JOURNAL-UI",
      e.journal_study === true,
      "期刊库按需采集，隔离领域词，失败后复用样本并展示风格指南",
    );
    expect(
      "ANNOTATE-DIALOG",
      u.annotation_dialog.join(",") === "plan,discard,plan,preview,publish",
      "Esc 仅取消方案，保留批注。确认后复用方案并一次保存",
    );
    if (live) {
      expect(
        "LIVE1",
        live.compiled && live.retained && live.recompiled,
        "Chrome 中保存章节，以主稿实际编译和渲染 PDF，错误时保留旧稿，修复后可看到新正文",
      );
      expect(
        "LIVE-PDF-PICK",
        live.pdf_pick,
        "实编 PDF 支持悬停、整句、按词、整段及自由拖选，键盘扩展和收缩范围",
      );
      expect("LIVE2", live.attached, "浏览器向文献卡片补传刚生成的真实 PDF，核对正文与原始字节");
      expect("LIVE3", live.local && live.opt_in, "本地导入不触发精读请求，显式生成 AI 概览时显示失败原因");
      expect("LIVE4", live.git, "浏览器中核对并初始化 Git，首个版本排除已导入的参考资料与配置");
      expect("LIVE6", live.jump, "点击主稿编译错误时回到子文件并选中真实报错行");
      expect("LIVE5", !live.errors.length, "端到端流程中无未处理的浏览器异常");
    }
    expect("UI21", e.upload, "浏览器按 multipart 上传中文文件，落盘字节一致");
    expect("UI22", e.table, "表格可对照源数据调整排名，输入变更、生成失败后禁用旧结果");
    expect("UI23", e.journal === 12, "期刊选择器展示 12 套配置及 CVPR 所需的实际样式文件");
    expect(
      "UI18",
      e.draft_without_snapshot[3] === "second.tex" && e.draft_without_snapshot[4].includes("dirty"),
      "服务端快照缺失时，浏览器仍恢复正确章节的草稿",
    );
    expect("UI19", e.missing_draft, "原文件移走后可以下载完整草稿，不会重建原文件");
    expect("UI20", e.deleted_workspace, "刷新时工作区已删除，需核对新目录且旧草稿不会写入其他论文");
    expect(
      "UI14",
      e.pdf_lazy.every((n) => n > 0 && n < 12),
      "50 页 PDF 翻到底部时释放首页文字层，仅渲染可见页及相邻页",
    );
    expect("UI15", e.task_gone, "后台任务消失后自动恢复按钮并结束轮询");
    expect(
      "UI16",
      e.inflight.disk === "submitted text" &&
        e.inflight.view[4].includes("dirty-dot dirty") &&
        e.second_save === "typed before response",
      "保存发出后的新输入保留为草稿，二次保存写入最新内容",
    );
    expect("UI13", u.filtered === "zz-169.txt", "文件列表分页，搜索命中未显示的文件");
    expect(
      "UI10",
      u.panels.length === 20 &&
        u.panels.every(
          ([width, , x, w, h, n, d]) =>
            x >= 0 && x + w <= width + 1 && w >= width * 0.93 && h > 320 && n === 1 && d <= width,
        ),
      "手机与窄屏下五个面板可独立切换且不超出视口",
    );
    expect(
      "UI17",
      u.compact_tools.length === 5 &&
        u.compact_tools.every(([, fits, expanded, focus]) => fits && expanded && focus) &&
        u.compare_close,
      "320 至 1100 像素的常用操作与工具栏不被裁切，Escape 归还焦点，关闭对比回到预览",
    );
    expect(
      "UI11",
      u.keyboard.every(Boolean) && e.a11y.ariaLive >= 1 && e.a11y.dialogs > 0,
      "模态框聚焦、Tab、Escape 与焦点恢复，状态可朗读",
    );
    expect(
      "UI-TAB-A09",
      u.editor_tab &&
        u.editor_tab.indented &&
        u.editor_tab.outdented &&
        u.editor_tab.singleUndo &&
        u.editor_tab.imeProtected &&
        u.editor_tab.escapedEditor &&
        u.editor_tab.reachedCompile,
      "多行选区 Tab/Shift+Tab 缩进保留正文、支持一步撤销、输入法保护及纯键盘退出至编译按钮",
    );
    expect(
      "UI-FLOAT-REVIEW-UX",
      e.float_review_ux &&
        e.float_review_ux.defaultDocked &&
        e.float_review_ux.floatedWide &&
        e.float_review_ux.redocked &&
        e.float_review_ux.unifiedReviseOnly &&
        e.float_review_ux.keptOnChatAndToggleable &&
        e.float_review_ux.popoverAndYellowHuman &&
        e.float_review_ux.collapsibleAndSplitDiff,
      "助手窗默认停靠且支持自由浮动并排对照，顶部审阅配置可折叠，选词合并为单一修改入口，评论标记同意不自动跳下一条，真人修改用黄色高亮与 Agent 区分",
    );
    expect(
      "UI-WORKSPACE-MODES-B02",
      e.workspace_modes_b02 &&
        e.workspace_modes_b02.noOverflow &&
        e.workspace_modes_b02.editor1366Ge560 &&
        e.workspace_modes_b02.editor1101Expanded &&
        e.workspace_modes_b02.full1440FourCols &&
        e.workspace_modes_b02.fullRecoveredAt1366 &&
        e.workspace_modes_b02.preservedState &&
        e.workspace_modes_b02.commandPaletteAndRecent,
      "1101/1366/1440/390 视口无溢出，1366 默认编辑区 >= 560px，切模式保留草稿/选区/滚动，四栏可恢复，Ctrl+K 支持命令搜索与最近任务",
    );
    expect(
      "UI-REVIEW-QUEUE-B04",
      e.review_queue_b04 &&
        e.review_queue_b04.filtersOk &&
        e.review_queue_b04.targetBarShown &&
        e.review_queue_b04.regenAndFailedIterNoWrite &&
        e.review_queue_b04.previewAndCancelNoWrite &&
        e.review_queue_b04.doubleClickSingleWrite,
      "审阅队列支持按风险/章节/理由筛选，再生成与快捷键及失败迭代零写盘，批量写入前展示目标文件与差异预演，取消与重复点击不发生二次写入",
    );
    expect(
      "UI-SUBMISSION-WORKBENCH",
      e.submission_workbench_p1c &&
        e.submission_workbench_p1c.preflightRendered &&
        e.submission_workbench_p1c.bundleRendered &&
        e.submission_workbench_p1c.aiStartedUnselected &&
        e.submission_workbench_p1c.extToolAndConfirmOk &&
        e.submission_workbench_p1c.splitAndHalfBlocked,
      "顶部投稿模式直达投稿与返修工作台，支持可解释合规核查、构建清单预检、外部 AI 补登记与作者确认、决定信双问题自动拆分及半答拦截",
    );
    expect(
      "UI-WRITING-SUBMISSION-AI-P1D",
      e.writing_submission_ai_p1d &&
        e.writing_submission_ai_p1d.writingBarAndWidthOk &&
        e.writing_submission_ai_p1d.b11EvidencePanelVisible &&
        e.writing_submission_ai_p1d.submissionRoleBarVisible &&
        e.writing_submission_ai_p1d.tmiSingleBlindUnchecked &&
        e.writing_submission_ai_p1d.cvprDoubleBlindChecked &&
        e.writing_submission_ai_p1d.aiDraftAndSaveCoverOk,
      "写作模式展示快捷工具条与实时字数且保留 >=560px 编辑区，可一键直达 B11 原文证据面板；投稿模式具备内联 Agent 调度栏、按单/双盲刊自动切换匿名包默认状态，并支持 Agent 起草附信后安全写入文件",
    );
    expect(
      "UI-PERF-B16",
      e.perf_b16 &&
        e.perf_b16.gutterSynced === true &&
        e.perf_b16.singleChar?.n === 20 &&
        e.perf_b16.fullReplace?.n === 7 &&
        e.perf_b16.singleChar.medianMs < 80 &&
        e.perf_b16.fullReplace.medianMs < 250,
      "5,000 行长稿分开实测单字输入与整篇替换的中位数、P95 与最大值，行号与视口窗口增量同步准确",
    );
    expect(
      "UI-P2-WORKBENCH",
      e.p2_workbench &&
        e.p2_workbench.zoteroOk &&
        e.p2_workbench.checklistOk &&
        e.p2_workbench.collabOk &&
        e.p2_workbench.venuesOk &&
        e.p2_workbench.proofAndArchiveOk,
      "学术工具箱扩展生态 P2 面板端到端可用：Zotero 离线 CSL-JSON 对照、CLAIM 检查表按研究类型隔离加载、离线合作者审阅包导出、多刊选刊转投比较、校样负号/作者顺序核查及只读归档",
    );
    expect(
      "UI-IDEATION-GUIDES-V04",
      e.ideation_and_guides_v04 &&
        e.ideation_and_guides_v04.faviconOk &&
        e.ideation_and_guides_v04.guidesModalOk &&
        e.ideation_and_guides_v04.ideationTurnAndStageOk &&
        e.ideation_and_guides_v04.ideationExportMdOk,
      "工作台支持 Favicon 免鉴权加载、写作与科研绘图精华锦囊分类检索及 Esc 关闭、构思模式 5 步多轮对话推进蓝图并导出 IDEATION_OUTLINE.md",
    );
    expect(
      "UI-ZH-DRAFT-BRIDGE-V05",
      e.zh_draft_bridge_v05 &&
        e.zh_draft_bridge_v05.chatMenuOk &&
        e.zh_draft_bridge_v05.editorMenuOk &&
        e.zh_draft_bridge_v05.morphDockOk &&
        e.zh_draft_bridge_v05.assistWriteOk &&
        e.zh_draft_bridge_v05.polishModesOk &&
        e.zh_draft_bridge_v05.insertBelowMdOk &&
        e.zh_draft_bridge_v05.insertLatexOk &&
        e.zh_draft_bridge_v05.undoLatexOk,
      "Markdown 选句弹出 AI 辅助按钮，进入可变浮动窗/停靠侧边栏双态面板（1.提示词辅助写作 2.默认或带命令中文润色 3.翻译学术英文），支持多向插入与一键撤销",
    );
    expect(
      "UI12",
      e.cancel_conflict[2] === "Version from client" && e.cancel_conflict[4].includes("dirty"),
      "取消合并时留在原文件且保留草稿",
    );
    expect("UI1", u.errors.length === 0 && e.errors.length === 0, "浏览器测试中没有未捕获的脚本错误");
    expect(
      "UI2",
      (u.two_tabs.aDisk === "DRAFT-FROM-ALPHA" && u.two_tabs.bDisk === "Main Beta\n") ||
        (u.two_tabs.saveStatus === 409 && u.two_tabs.bDisk === "Main Beta\n"),
      "A 标签页保存时不能写入 B",
    );
    expect(
      "UI3",
      u.reopened_main[2] === "DRAFT-A" && u.unsaved_switch.fileOnDisk === "DRAFT-A",
      "切换文件应保留草稿或明确确认",
    );
    expect(
      "UI4",
      u.failed_save_switch.after[2] === "UNSAVED-BETA" && u.failed_save_switch.after[0] === "b",
      "保存失败应留在原稿",
    );
    expect(
      "UI5",
      !u.crlf[4].split(" ").includes("dirty") && e.EOL_after_switch.raw === "one\r\ntwo\r\n",
      "只浏览 CRLF 文件时不能触发写入换行",
    );
    expect(
      "UI6",
      u.compile_pin.requests.at(-1)?.texFile === u.compile_pin.configMain,
      "编译应使用手动指定的主稿",
    );
    expect("UI7", u.two_tabs.betaTab[1] === "b", "切换到 B 后不能默认沿用 A 的聊天会话");
    expect(
      "UI8",
      e.external_edit.disk === "Version from disk" && e.external_edit.view[2] === "Version from client",
      "外部修改后保存应提示冲突",
    );
    expect(
      "UI9",
      e.reload.view[2] === "Draft not saved in browser" &&
        e.reload.dialogs.some((d) => d[0] === "beforeunload"),
      "刷新页面前应保护草稿",
    );
  }
  for (const id of [
    "FIG3",
    "FIG4",
    "FIG5",
    "FIG6",
    "FIG7",
    "FIG8",
    "FIG9",
    "FIG10",
    "FIG11",
    "FIG12",
    "FIG13",
    "FIG14",
    "FIG15",
    "FIG16",
    "FIG17",
    "FIG18",
    "FIG19",
    "FIG20",
  ])
    expect(id, figure[id]?.pass, figure[id]?.title || "Illustrator 操作验证");
  expect("LAUNCH1", h.launcher.reused && h.launcher.untouched, "同端口按指定目录复用工作台，支持中文和空格");
  if (m)
    expect(
      "SKILL3",
      m.skills.backedUp && m.skills.dryRun && m.skills.replaced,
      "安装预演不修改目录，显式覆盖会备份原技能",
    );
  for (const [id, item] of Object.entries({
    ...unit,
    ...grouped,
    ...journalMatching,
    ...journalStudy,
    ...domainVenues,
    ...suggestionAlignment,
    ...reviewContext,
    ...pdfReadingOrder,
    ...pdfSource,
    ...extended,
    ...p2,
    ...lifecycle,
  }))
    expect(id, item.pass, item.title + (item.error ? " " + item.error : ""));
  const codes = {
    missingAuth: 403,
    invalidOrigin: 403,
    invalidType: 415,
    missingWorkspace: 409,
    changedBinding: 409,
    malformed: 400,
    invalidScope: 400,
    oversized: 413,
    invalidUpload: 400,
    wrongType: 400,
    invalidSetting: 400,
    invalidRegion: 400,
    invalidFigure: 400,
    invalidArtboard: 400,
    invalidAgent: 400,
    invalidSnapshot: 400,
    invalidIteration: 400,
    staleNote: 409,
    diffCollision: 409,
    stripNoPreview: 400,
    templateNoPreview: 400,
    traversal: 400,
    metadata: 403,
    taskGone: 404,
    wrongHost: 403,
  };
  for (const [name, status] of Object.entries(codes))
    expect("HTTP-" + name, h.boundary.denied[name] === status, name + " 应返回 HTTP " + status);
  expect(
    "HTTP-BUDGET",
    h.sourceCaps.every((x) => x === 413),
    "单条与批量批注均在读取超大稿件前停止",
  );
  expect("UPLOAD1", h.multipart.uploaded, "中文名、二进制、分目录上传完整，同名冲突整批不写入");
  expect("UPLOAD2", h.multipart.template && h.multipart.corpus, "模板与跨分段 UTF-8 参考资料可直接上传");
  expect(
    "UPLOAD3",
    JSON.stringify(h.multipart.rejected) === "[415,415,409,400,400,415,413,413]",
    "拒绝非法字符、伪 PDF、重复补传、伪造本地路径、残缺请求、错误接口及超限附件",
  );
  expect("UPLOAD4", h.multipart.cleanup, "网络中断、解析失败、写入结束后均无残留暂存文件");
  expect(
    "INDEX1",
    h.external_tree && h.perf_1200_explorer.listed === 1201,
    "文件树不等 Git，直接反映外部增删、改名及中文路径",
  );
  expect("INDEX2", h.corpus_notice, "索引损坏时提醒、保护参考资料，并保留编辑器可用性。恢复后可重新计数");
  expect("TAB6", h.table_source, "TSV 末列为空时保留列数，拒绝重名列、冲突数据来源及缺失文件");
  expect(
    "TAB-BIND-A04",
    h.table_file_binding_a04 &&
      h.table_file_binding_a04.v1Matched &&
      h.table_file_binding_a04.v2DetectedChange &&
      h.table_file_binding_a04.removedDetected,
    "数据文件生成三线表绑定文件版本摘要，外部修改与删除可即时识别并刷新首名",
  );
  expect("HTTP-REGISTRY", h.externalChange, "工作区注册表被另一进程更新时立即拒绝旧绑定");
  expect("HTTP-DISK", h.boundary.unchanged, "参数校验失败时磁盘目录不变");
  const binding = h.targetBinding,
    agent = h.agentGuards;
  expect(
    "HTTP-WS",
    binding.refused === 409 &&
      binding.previousView === 200 &&
      binding.rebind === 200 &&
      binding.stale === 409 &&
      binding.unchanged,
    "已改绑工作区拒绝旧标签页，其他工作区仍可正常访问",
  );
  expect(
    "CLI1",
    agent.missing === 409 && agent.over === 413 && agent.unsent,
    "会话缺失及带引号的超长中文参数均不向会话发送",
  );
  expect(
    "CLI4",
    h.retry_launch.sameCommand && h.retry_launch.lostTwice === 502 && h.retry_launch.bounded,
    "启动回执丢失时按原操作 ID 和原参数恢复，最多一次，禁止新开替代会话",
  );
  expect(
    "CLI5",
    JSON.stringify(h.retry_launch.untrusted) === "[502,409,409]",
    "拒绝缺少会话 ID、退回终端或身份冲突的启动回执",
  );
  expect("CLI-TREE", h.orca_live.parent && h.orca_live.wrongTree, "只接受当前目录所属的本机 Orca 工作区");
  expect(
    "CLI-STRUCTURED",
    h.orca_live.receipt && h.orca_live.conflict === 409,
    "读取 structured 回执并拒绝冲突编号",
  );
  expect("CLI-EMPTY", h.orca_live.empty, "空会话可寻址，正式列出后不重复显示");
  expect("CLI2", agent.same && agent.launchFlags, "相同回答按回执识别，启动思考强度与模型配套");
  expect(
    "CLI3",
    agent.partial && agent.malformed === 502 && agent.failed === 502,
    "分段失败标出审阅缺口，区分无效 JSON 和未成功会话",
  );
  if (templates) {
    const { control, ...venues } = templates;
    const marked = (tags, n) => tags && Object.keys(tags).length === n && Object.values(tags).every(Boolean);
    expect(
      "TPL0",
      Object.keys(venues).length === 12 && control.compiled && marked(control.pdfText, 8),
      "12 种换刊方案与基准 PDF 样稿可核对",
    );
    if (venues.cvpr.imported) {
      const v = venues.cvpr.imported;
      expect(
        "TPL-cvpr-upload",
        v.preview &&
          v.compiled &&
          v.styleRetained &&
          v.originalKept &&
          marked(v.sourceTags, 7) &&
          marked(v.pdfText, 8),
        "通过模板导入接口补齐 ieeenat_fullname.bst 后，标准样式通过编译和信息保留检查",
      );
    }
    for (const [id, r] of Object.entries(venues)) {
      expect(
        "TPL-" + id,
        r.switched &&
          r.compiled &&
          r.priorCandidateKept &&
          r.sourceUnchanged &&
          !r.activeAfter &&
          marked(r.sourceTags, 7) &&
          marked(r.pdfText, 8) &&
          r.preservedMacro &&
          r.hasCite &&
          r.hasBib &&
          !r.hasPlaceholder &&
          (r.standardCompiled || (r.safelyDeclined && r.draftOnly)) &&
          (id !== "acm-mm" || r.countryPrompt),
        id + " 源稿、同名文件和配置保留，PDF 含作者单位、题目、摘要、关键词、正文及文献",
      );
    }
  }
  return checks;
}
