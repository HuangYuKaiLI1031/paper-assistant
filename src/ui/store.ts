import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { AppError, ensurePaperTmp, fileVersion, versionOf, withFileLocks, writeJson } from "../lib/files.js";
import { z } from "zod";
import os from "node:os";
import path from "node:path";

export interface PaperWorkspace {
  id: string;
  name: string;
  paperDir: string;
  codeDir?: string;
  mainTex?: string;
  boundSessionIds?: string[];
  binding?: string;
}

export interface WorkspaceStoreData {
  activeId: string;
  workspaces: PaperWorkspace[];
}

export interface WorkspaceUiSnapshot {
  workspaceId: string;
  activeFile?: string;
  activeScope?: "paper" | "code";
  activePdf?: string;
  activeImage?: string;
  previewMode?: "pdf" | "md" | "img";
  cmpMode?: "pdf" | "md";
  cmpPdf?: string;
  cmpMd?: string;
  activeSessionId?: string;
  selectedAgent?: string;
  aiSubTab?: "ideation" | "chat" | "review" | "illustrator" | "submission";
  activeReviewTaskId?: string;
  stagedAnnotations?: Array<Record<string, unknown>>;
  figureAnnotations?: Record<string, Array<Record<string, unknown>>>;
  figureGlobalNotes?: Record<string, string>;
  fullReviewState?: Record<string, unknown>;
  updatedAt: number;
}

const STORE_DIR = path.join(os.homedir(), ".paper-assistant");
const STORE_FILE = path.join(STORE_DIR, "workspaces.json");
const SNAPSHOTS_FILE = path.join(STORE_DIR, "workspace-snapshots.json");

function makeId(): string {
  return "ws-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
}

const storeSchema = z.object({
  version: z.literal(1).optional(),
  activeId: z.string(),
  workspaces: z
    .array(
      z.object({
        id: z.string().regex(/^[\w-]+$/),
        name: z.string(),
        paperDir: z.string().min(1),
        codeDir: z.string().optional(),
        mainTex: z.string().optional(),
        boundSessionIds: z.array(z.string()).optional(),
      }),
    )
    .min(1),
});
let observedStore: string | null;
let damaged = false;

export function bindingFor(ws: PaperWorkspace): string {
  const canonical = (root: string) => (existsSync(root) ? realpathSync.native(root) : path.resolve(root));
  return versionOf(JSON.stringify([ws.id, canonical(ws.paperDir), ws.codeDir ? canonical(ws.codeDir) : ""]));
}
export function publicStore(data: WorkspaceStoreData, activeId = data.activeId) {
  return { activeId, workspaces: data.workspaces.map((ws) => ({ ...ws, binding: bindingFor(ws) })) };
}
export function loadStore(defaultPaperDir: string): WorkspaceStoreData {
  mkdirSync(STORE_DIR, { recursive: true });
  observedStore = fileVersion(STORE_FILE);
  damaged = false;
  if (observedStore) {
    try {
      const parsed = storeSchema.parse(JSON.parse(readFileSync(STORE_FILE, "utf8")));
      if (new Set(parsed.workspaces.map((w) => w.id)).size !== parsed.workspaces.length)
        throw new Error("重复工作区");
      if (!parsed.workspaces.some((w) => w.id === parsed.activeId)) parsed.activeId = parsed.workspaces[0].id;
      return parsed;
    } catch {
      damaged = true;
      console.error("工作区配置损坏，已保留原件。请从 .bak 恢复", STORE_FILE);
    }
  }

  const initial: WorkspaceStoreData = {
    activeId: "default",
    workspaces: [
      {
        id: "default",
        name: path.basename(defaultPaperDir) || "Default Paper",
        paperDir: path.resolve(defaultPaperDir),
        codeDir: "",
        boundSessionIds: [],
      },
    ],
  };
  if (!damaged) saveStore(initial);
  return initial;
}

/** Reject updates in a process with an obsolete workspace registry. */
export function refreshStore(data: WorkspaceStoreData) {
  if (damaged) throw new AppError(409, "工作区配置已损坏，请先从备份恢复 " + STORE_FILE);
  const current = fileVersion(STORE_FILE);
  if (!current) throw new AppError(409, "工作区配置已移除，请检查后重启服务");
  if (current === observedStore) return data;
  const next = loadStore(getActiveWorkspace(data).paperDir);
  if (damaged) throw new AppError(409, "工作区配置已损坏，请从备份恢复");
  return next;
}

export function saveStore(data: WorkspaceStoreData): void {
  mkdirSync(STORE_DIR, { recursive: true });
  withFileLocks([STORE_FILE], () => {
    if (damaged || fileVersion(STORE_FILE) !== observedStore)
      throw new AppError(409, "工作区配置损坏或被其他进程修改，请检查配置后重启");
    storeSchema.parse(data);
    writeJson(STORE_FILE, { ...data, version: 1 });
    observedStore = fileVersion(STORE_FILE);
  });
}

export function getActiveWorkspace(data: WorkspaceStoreData): PaperWorkspace {
  return data.workspaces.find((w) => w.id === data.activeId) ?? data.workspaces[0];
}

export function upsertWorkspace(
  data: WorkspaceStoreData,
  input: { id?: string; name: string; paperDir: string; codeDir?: string; mainTex?: string },
): { data: WorkspaceStoreData; workspace: PaperWorkspace } {
  if (!input.paperDir.trim()) throw new AppError(400, "请指定论文目录");
  data = structuredClone(data);
  const normalizedPaperDir = path.resolve(input.paperDir.trim());
  const normalizedCodeDir = input.codeDir?.trim() ? path.resolve(input.codeDir.trim()) : "";

  if (existsSync(normalizedPaperDir)) ensurePaperTmp(normalizedPaperDir);
  if (input.id) {
    const existing = data.workspaces.find((w) => w.id === input.id);
    if (existing) {
      const paperChanged = existing.paperDir !== normalizedPaperDir;
      const codeChanged = (existing.codeDir ?? "") !== normalizedCodeDir;
      const oldBinding = !paperChanged && codeChanged ? bindingFor(existing) : null;
      if (paperChanged) {
        // Old tasks, snapshots and agent pools must not become visible under a new paper folder.
        existing.id = makeId();
        existing.boundSessionIds = [];
        existing.mainTex = undefined;
      }
      existing.name = input.name.trim() || path.basename(normalizedPaperDir);
      existing.paperDir = normalizedPaperDir;
      existing.codeDir = normalizedCodeDir;
      existing.mainTex = input.mainTex?.trim() || existing.mainTex;
      data.activeId = existing.id;
      saveStore(data);
      if (oldBinding) {
        migrateSnapshotCodeBinding(existing.id, oldBinding, bindingFor(existing));
      }
      return { data, workspace: existing };
    }
  }

  const created: PaperWorkspace = {
    id: makeId(),
    name: input.name.trim() || path.basename(normalizedPaperDir),
    paperDir: normalizedPaperDir,
    codeDir: normalizedCodeDir,
    mainTex: input.mainTex?.trim() || undefined,
    boundSessionIds: [],
  };
  data.workspaces.push(created);
  data.activeId = created.id;
  saveStore(data);
  return { data, workspace: created };
}

export function deleteWorkspace(data: WorkspaceStoreData, id: string): WorkspaceStoreData {
  data = structuredClone(data);
  if (data.workspaces.length <= 1) return data;
  data.workspaces = data.workspaces.filter((w) => w.id !== id);
  if (data.activeId === id) {
    data.activeId = data.workspaces[0].id;
  }
  saveStore(data);
  return data;
}

export function toggleWorkspaceBoundSession(
  data: WorkspaceStoreData,
  workspaceId: string,
  sessionId: string,
  bind = true,
): WorkspaceStoreData {
  data = structuredClone(data);
  const cleanSid = sessionId.replace(/^orca_session_id:/, "").trim();
  if (!cleanSid) return data;
  const ws = data.workspaces.find((w) => w.id === workspaceId);
  if (!ws) return data;
  const set = new Set(ws.boundSessionIds ?? []);
  if (bind) set.add(cleanSid);
  else set.delete(cleanSid);
  ws.boundSessionIds = [...set];
  saveStore(data);
  return data;
}

const snapshotFields = z
  .object({
    activeFile: z.string(),
    activeScope: z.enum(["paper", "code"]),
    activePdf: z.string(),
    activeImage: z.string(),
    previewMode: z.enum(["pdf", "md", "img"]),
    cmpMode: z.enum(["pdf", "md"]),
    cmpPdf: z.string(),
    cmpMd: z.string(),
    activeSessionId: z.string(),
    selectedAgent: z.string(),
    aiSubTab: z.enum(["ideation", "chat", "review", "illustrator", "submission"]),
    activeReviewTaskId: z.string(),
    stagedAnnotations: z.array(z.record(z.string(), z.unknown())),
    figureAnnotations: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
    figureGlobalNotes: z.record(z.string(), z.string()),
    fullReviewState: z.record(z.string(), z.unknown()),
  })
  .partial()
  .extend({
    version: z.literal(1).optional(),
    workspaceId: z.string(),
    updatedAt: z.number(),
    binding: z.string().optional(),
  });
const snapshotsSchema = z.record(z.string(), snapshotFields);
function loadAllSnapshots(): Record<string, WorkspaceUiSnapshot & { binding?: string }> {
  if (!existsSync(SNAPSHOTS_FILE)) return {};
  try {
    return snapshotsSchema.parse(JSON.parse(readFileSync(SNAPSHOTS_FILE, "utf8")));
  } catch {
    throw new AppError(409, "快照损坏，已保留原件。请检查 workspace-snapshots.json 或从 .bak 恢复");
  }
}

export function getWorkspaceSnapshot(workspaceId: string, binding?: string): WorkspaceUiSnapshot | null {
  const item = loadAllSnapshots()[workspaceId];
  return item && (!binding || binding === item.binding) ? item : null;
}

export function saveWorkspaceSnapshot(
  workspaceId: string,
  patch: Partial<WorkspaceUiSnapshot>,
  binding?: string,
): WorkspaceUiSnapshot {
  return withFileLocks([SNAPSHOTS_FILE], () => {
    const all = loadAllSnapshots();
    const prev = all[workspaceId]?.binding === binding ? all[workspaceId] : undefined;
    const merged = { ...prev, ...patch, workspaceId, binding, updatedAt: Date.now() };
    const validated = snapshotFields.safeParse({ ...merged, version: 1 });
    if (!validated.success) throw new AppError(400, "快照字段无效", validated.error.issues.slice(0, 3));
    all[workspaceId] = validated.data;
    writeJson(SNAPSHOTS_FILE, all);
    return validated.data;
  });
}

function migrateSnapshotCodeBinding(workspaceId: string, oldBinding: string, newBinding: string): void {
  if (!existsSync(SNAPSHOTS_FILE) || oldBinding === newBinding) return;
  try {
    withFileLocks([SNAPSHOTS_FILE], () => {
      const all = loadAllSnapshots();
      const prev = all[workspaceId];
      if (!prev || prev.binding !== oldBinding) return;
      const next = {
        ...prev,
        ...(prev.activeScope === "code" ? { activeFile: undefined, activeScope: "paper" as const } : {}),
        binding: newBinding,
        updatedAt: Date.now(),
      };
      const validated = snapshotFields.safeParse({ ...next, version: 1 });
      if (validated.success) {
        all[workspaceId] = validated.data;
        writeJson(SNAPSHOTS_FILE, all);
      }
    });
  } catch {
    // Best-effort snapshot migration when linking/updating codeDir
  }
}
