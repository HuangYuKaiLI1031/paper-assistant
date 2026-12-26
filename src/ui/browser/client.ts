import type { WorkspaceFile, BoundWorkspace, BoundStore } from "../contracts.js";

export function createClient() {
  const token = document.querySelector<HTMLMetaElement>('meta[name="pa-token"]')?.content;
  if (!token) throw Error("工作台会话无效，请刷新页面");
  function saved(key: string) {
    try {
      return sessionStorage.getItem(key) || "";
    } catch {
      return "";
    }
  }
  const priorId = saved("pa.workspace");
  const priorBinding = saved("pa.binding");
  const initialId = new URL(location.href).searchParams.get("workspace") || priorId;
  function replacement(data: BoundStore) {
    const next = binding(data);
    const changed =
      initialId &&
      (next.id !== initialId || (priorId === initialId && priorBinding && next.binding !== priorBinding));
    return changed ? { next, lostBinding: priorId === initialId ? priorBinding : "" } : undefined;
  }
  let target: BoundWorkspace | undefined;
  let leaving = false;
  function binding(data: BoundStore) {
    const selected = data.workspaces.find((ws) => ws.id === data.activeId);
    if (!selected?.binding) throw Error("未找到有效的工作区绑定");
    return selected;
  }
  function start(data: BoundStore) {
    const selected = binding(data);
    if (target && selected.binding !== target.binding) throw Error("工作区绑定已改变，请刷新并核对目录");
    target = selected;
    try {
      sessionStorage.setItem("pa.workspace", target.id);
      sessionStorage.setItem("pa.binding", target.binding);
    } catch {
      // The in-memory binding is still authoritative when tab storage is unavailable.
    }
    if (location.search) history.replaceState(null, "", location.pathname);
  }
  function navigate(data: BoundStore) {
    const selected = binding(data);
    leaving = true;
    location.replace("/?workspace=" + encodeURIComponent(selected.id));
  }
  function urlFor(path: string) {
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) throw Error("只允许工作台内部请求");
    return url;
  }
  function assetUrl(path: string) {
    if (!target || leaving) throw Error("工作区尚未就绪");
    const url = urlFor(path);
    url.searchParams.set("workspaceId", target.id);
    url.searchParams.set("binding", target.binding);
    return url.pathname + url.search;
  }
  async function request(path: string, init: RequestInit = {}) {
    const url = urlFor(path);
    if (leaving) throw new DOMException("已切换工作区", "AbortError");
    if (!target && url.pathname !== "/api/workspaces") throw Error("请先选择工作区");
    const headers = new Headers(init.headers);
    headers.set("x-pa-token", token!);
    if (target || initialId) headers.set("x-pa-workspace", target?.id || initialId);
    if (target) headers.set("x-pa-binding", target.binding);
    if (init.method === "POST" && !(init.body instanceof FormData))
      headers.set("Content-Type", "application/json");
    const result = await window.fetch(url, {
      ...init,
      headers,
      redirect: "error",
      cache: "no-store",
      mode: "same-origin",
    });
    if (leaving) throw new DOMException("已切换工作区", "AbortError");
    return result;
  }
  async function save(data: WorkspaceFile) {
    if (!data.version) throw Error("缺少文件版本，请重新载入文件");
    return request("/api/file", { method: "POST", body: JSON.stringify(data) });
  }
  return { start, navigate, request, assetUrl, save, replacement };
}

/** Resolve TeX file-line diagnostics only to a known source in this workspace. */
export function diagnosticLocation(message: string, entry: string, files: string[], paperDir: string) {
  const match = message.trim().match(/^(.+?\.tex):([1-9]\d*):(?:\s|$)/i);
  if (!match) return;
  const line = Number(match[2]);
  if (!Number.isSafeInteger(line)) return;
  const slash = (text: string) => text.replace(/\\/g, "/");
  const root = slash(paperDir).replace(/\/+$/, "");
  const key = (text: string) => (/^[a-z]:/i.test(root) || root.startsWith("//") ? text.toLowerCase() : text);
  let file = slash(match[1]);
  if (/^(?:[a-z]:|\/)/i.test(file)) {
    if (!key(file).startsWith(key(root) + "/")) return;
    file = file.slice(root.length + 1);
  } else {
    const base = slash(entry);
    file = base.slice(0, base.lastIndexOf("/") + 1) + file;
  }
  const components: string[] = [];
  for (const part of file.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!components.pop()) return;
    } else components.push(part);
  }
  const name = key(components.join("/"));
  const found = files.find((f) => key(slash(f)) === name);
  if (found) return { file: found, line };
  return undefined;
}
