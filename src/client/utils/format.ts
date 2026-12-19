import { formatBytes } from "../../shared/crypto.js";
import type { FolderTreeItem } from "../../shared/types.js";

export { formatBytes };

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("vi-VN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

export type MimeFilter = "all" | "video" | "image" | "audio" | "document";

export function matchesMimeFilter(mimeType: string, filter: MimeFilter): boolean {
  if (filter === "all") return true;
  const lower = (mimeType || "").toLowerCase();
  switch (filter) {
    case "video":
      return lower.startsWith("video/");
    case "image":
      return lower.startsWith("image/");
    case "audio":
      return lower.startsWith("audio/");
    case "document":
      return (
        lower === "application/pdf" ||
        lower.startsWith("text/") ||
        lower.includes("json") ||
        lower.includes("xml") ||
        lower.includes("word") ||
        lower.includes("document") ||
        lower.includes("spreadsheet") ||
        lower.includes("presentation") ||
        lower.includes("csv")
      );
  }
}

export function isTextMime(mimeType: string, filename = ""): boolean {
  const lower = (mimeType || "").toLowerCase();
  if (
    lower.startsWith("text/") ||
    lower === "application/json" ||
    lower === "application/xml" ||
    lower === "application/javascript" ||
    lower === "application/x-javascript" ||
    lower === "application/typescript"
  ) {
    return true;
  }
  const ext = filename.toLowerCase();
  return /\.(txt|md|json|xml|yaml|yml|toml|ini|env|log|csv|ts|tsx|js|jsx|mjs|cjs|css|scss|html|htm|py|go|rs|java|c|cpp|h|sh|sql|dockerfile)$/.test(
    ext
  );
}

const SAFE_RASTER_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

export function getPreviewKind(
  mimeType: string,
  filename = ""
): "video" | "audio" | "image" | "pdf" | "text" | "unsupported" {
  const lower = (mimeType || "").trim().toLowerCase();
  if (lower.startsWith("video/")) return "video";
  if (lower.startsWith("audio/")) return "audio";
  if (SAFE_RASTER_IMAGE_MIMES.has(lower)) return "image";
  if (lower === "application/pdf") return "pdf";
  if (isTextMime(lower, filename)) return "text";
  return "unsupported";
}

export interface FolderTreeNode {
  id: string;
  parentId: string | null;
  name: string;
  children: FolderTreeNode[];
}

export function buildFolderTree(items: FolderTreeItem[]): FolderTreeNode[] {
  const map = new Map<string, FolderTreeNode>();
  for (const item of items) {
    map.set(item.id, { ...item, children: [] });
  }
  const roots: FolderTreeNode[] = [];
  for (const node of map.values()) {
    if (node.parentId && map.has(node.parentId)) {
      map.get(node.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortRecursive = (nodes: FolderTreeNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, "vi", { sensitivity: "base" }));
    for (const n of nodes) sortRecursive(n.children);
  };
  sortRecursive(roots);
  return roots;
}

export function collectDescendantIds(items: FolderTreeItem[], rootId: string): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const item of items) {
    if (item.parentId) {
      const list = childrenByParent.get(item.parentId) ?? [];
      list.push(item.id);
      childrenByParent.set(item.parentId, list);
    }
  }
  const result = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const childId of childrenByParent.get(curr) ?? []) {
      if (!result.has(childId)) {
        result.add(childId);
        queue.push(childId);
      }
    }
  }
  return result;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
