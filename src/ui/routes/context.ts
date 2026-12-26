import type { IncomingMessage, ServerResponse } from "node:http";
import type { PaperWorkspace } from "../store.js";
import { resolveUnder } from "../../lib/files.js";

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  active: PaperWorkspace;
  studio: { preview: string; window: string; source?: string };
  bindSession: (id: string) => void;
  signal: AbortSignal;
}

export function safeResolve(rootDir: string, relPath: string) {
  if (!relPath || !rootDir) return null;
  return resolveUnder(rootDir, relPath);
}
