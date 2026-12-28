const compactScreen = window.matchMedia("(max-width:1100px)");
let singlePane = "editorPane";
const compactTools = $("compactToolsBtn");
function showCompactTools(show) {
  compactTools.setAttribute("aria-expanded", String(show));
  $("workbenchToolbar").scrollTop = 0;
  updateLineNumbers();
}
compactTools.addEventListener("click", () =>
  showCompactTools(compactTools.getAttribute("aria-expanded") !== "true"),
);
$("workbenchToolbar").addEventListener("keydown", (event) => {
  if (
    compactScreen.matches &&
    event.key === "Escape" &&
    compactTools.getAttribute("aria-expanded") === "true"
  ) {
    event.preventDefault();
    showCompactTools(false);
    compactTools.focus();
  }
});
const panels = [...document.querySelectorAll("#compactNav [data-pane]")];
function selectPane(id) {
  if (!compactScreen.matches) return;
  singlePane = id;
  showCompactTools(false);
  for (const button of panels) {
    const active = button.dataset.pane === id;
    button.setAttribute("aria-pressed", String(active));
    $(button.dataset.pane).classList.toggle("is-selected", active);
  }
  if (id === "editorPane") updateLineNumbers();
  if (id === "comparePane" && state.cmpMode === "pdf" && !state.cmpPdf && state.pdfFiles?.length)
    openComparePdf(state.pdfFiles.find((p) => p !== state.activePdf) || state.pdfFiles[0]);
}
for (const button of panels) {
  button.addEventListener("click", () => selectPane(button.dataset.pane));
  button.setAttribute("aria-controls", button.dataset.pane);
}
compactScreen.addEventListener("change", () => {
  selectPane(singlePane);
  updateLineNumbers();
});
selectPane(singlePane);

const openDialogs = [];
const previousFocus = new WeakMap();
const tabbable = (element) =>
  [
    ...element.querySelectorAll(
      'button:not(:disabled),textarea:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex="0"],a[href]',
    ),
  ].filter((el) => el.getClientRects().length);
for (const panel of document.querySelectorAll(".modal-backdrop")) {
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", panel.querySelector("h3")?.textContent?.trim() || "插图预览与批注");
  panel.tabIndex = -1;
  panel.addEventListener("focusin", (event) => {
    // Some openers focus an input synchronously, before the mutation observer runs.
    if (!openDialogs.includes(panel) && event.relatedTarget && !panel.contains(event.relatedTarget))
      previousFocus.set(panel, event.relatedTarget);
  });
  const changed = () => {
    const at = openDialogs.indexOf(panel);
    if (panel.classList.contains("open") && at === -1) {
      if (!panel.contains(document.activeElement)) previousFocus.set(panel, document.activeElement);
      openDialogs.push(panel);
      if (!panel.contains(document.activeElement)) (tabbable(panel)[0] || panel).focus();
    } else if (!panel.classList.contains("open") && at >= 0) {
      openDialogs.splice(at, 1);
      const last = previousFocus.get(panel);
      previousFocus.delete(panel);
      if (last?.isConnected) last.focus();
    }
  };
  new MutationObserver(changed).observe(panel, { attributes: true, attributeFilter: ["class"] });
}
document.addEventListener(
  "keydown",
  (e) => {
    if (document.querySelector("dialog[open]")) return;
    const top = openDialogs.at(-1);
    if (!top) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      const close = top.querySelector(
        'button[id*="CloseBtn"],button[id*="CloseTopBtn"],button[id*="CancelBtn"]',
      );
      if (close) close.click();
      else top.classList.remove("open");
    }
    if (e.key === "Tab") {
      const nodes = tabbable(top);
      const first = nodes[0] || top,
        last = nodes.at(-1) || top;
      if (
        !top.contains(document.activeElement) ||
        (e.shiftKey && document.activeElement === first) ||
        (!e.shiftKey && document.activeElement === last)
      ) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
  },
  true,
);
for (const el of document.querySelectorAll(
  "button[title],input[title],select[title],textarea[placeholder]",
)) {
  if (!el.hasAttribute("aria-label")) el.setAttribute("aria-label", el.title || el.placeholder);
}
