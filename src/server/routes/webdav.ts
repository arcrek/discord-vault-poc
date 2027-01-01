import crypto from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import type { InternalShareDto } from "../../shared/types.js";
import type {
  NodeRecord,
  UserRecord,
  VaultDb,
  WebDavLockRecord,
  WebDavPropertyRecord,
} from "../db.js";
import { authenticateWebDavBasic, getClientIp } from "../middleware/auth.js";
import { FsError, FsService, VIRTUAL_SHARED_DIR_NAME } from "../services/fs.js";
import {
  NoWebhookConfiguredError,
  QuotaExceededError,
  RangeNotSatisfiableError,
  StorageService,
  UpstreamRateLimitedError,
} from "../services/storage.js";

const DAV_METHODS = [
  "OPTIONS",
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "PROPFIND",
  "PROPPATCH",
  "MKCOL",
  "COPY",
  "MOVE",
  "LOCK",
  "UNLOCK",
] as const;

const ALLOW_HEADER = DAV_METHODS.join(", ");
const DAV_NS = "DAV:";

const PROTECTED_LIVE_DAV_PROPS = new Set([
  "displayname",
  "resourcetype",
  "getcontentlength",
  "getcontenttype",
  "getlastmodified",
  "getetag",
  "creationdate",
  "supportedlock",
  "lockdiscovery",
]);

function escapeXml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function encodeHrefPath(segments: string[], isCollection: boolean): string {
  const encoded = segments.map((s) => encodeURIComponent(s)).join("/");
  if (!encoded) return "/dav/";
  return isCollection ? `/dav/${encoded}/` : `/dav/${encoded}`;
}

function parseDavPathSegments(rawPath: string): string[] | null {
  let stripped = rawPath;
  if (stripped === "/dav" || stripped === "/dav/") {
    return [];
  }
  if (stripped.startsWith("/dav/")) {
    stripped = stripped.slice(5);
  } else {
    return null;
  }
  const rawParts = stripped.split("/").filter((s) => s.length > 0);
  const decoded: string[] = [];
  for (const part of rawParts) {
    let seg: string;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return null;
    }
    decoded.push(seg);
  }
  return decoded;
}

function parseDestinationSegments(destinationHeader: string | undefined): string[] | null {
  if (!destinationHeader) return null;
  const trimmed = destinationHeader.trim();
  let pathname: string;
  if (trimmed.startsWith("/")) {
    pathname = trimmed.split("?")[0]!;
  } else {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }
  return parseDavPathSegments(pathname);
}

function parseTimeoutSeconds(header: string | undefined): number {
  if (!header) return 1800;
  const match = /Second-(\d+)/i.exec(header);
  if (!match) return 1800;
  const val = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(val) || val <= 0) return 1800;
  return Math.min(86400, Math.max(60, val));
}

function extractLockTokenHeader(header: string | undefined): string | null {
  if (!header) return null;
  const match = /<([^>]+)>/.exec(header.trim());
  if (match) return match[1]!;
  return header.trim() || null;
}

function extractIfTokens(ifHeader: string | undefined): string[] {
  if (!ifHeader) return [];
  const tokens: string[] = [];
  const regex = /<([^>]+)>/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(ifHeader)) !== null) {
    tokens.push(m[1]!);
  }
  return tokens;
}

// --- XML parsing helpers for PROPFIND & PROPPATCH ---

/**
 * Proper XML attribute tokenizer that parses distinct `name="value"` / `name='value'` attributes
 * so text like `xmlns:A='urn:wrong'` inside another attribute's quoted value is NEVER treated as a namespace declaration.
 */
function extractNamespaces(attrString: string): Map<string, string> {
  const ns = new Map<string, string>();
  let pos = 0;
  const len = attrString.length;

  while (pos < len) {
    // Skip whitespace
    while (pos < len && /\s/.test(attrString[pos]!)) pos++;
    if (pos >= len) break;

    // Parse complete XML attribute name (including Unicode NameChars) up to whitespace, '=', '/', '>', or quote
    const nameStart = pos;
    while (pos < len && !/[\s=\/>"']/.test(attrString[pos]!)) pos++;
    const attrName = attrString.slice(nameStart, pos);
    if (!attrName) {
      pos++;
      continue;
    }

    // Skip whitespace before '='
    while (pos < len && /\s/.test(attrString[pos]!)) pos++;
    if (pos >= len || attrString[pos] !== "=") continue;
    pos++; // consume '='

    // Skip whitespace after '='
    while (pos < len && /\s/.test(attrString[pos]!)) pos++;
    if (pos >= len) break;

    const quote = attrString[pos];
    if (quote !== '"' && quote !== "'") {
      // Unquoted value fallback
      const valStart = pos;
      while (pos < len && !/\s/.test(attrString[pos]!)) pos++;
      const val = attrString.slice(valStart, pos);
      if (attrName === "xmlns") ns.set("", val);
      else if (attrName.startsWith("xmlns:")) ns.set(attrName.slice(6), val);
      continue;
    }

    pos++; // consume opening quote
    const valStart = pos;
    const closeIdx = attrString.indexOf(quote, pos);
    if (closeIdx === -1) break;
    const val = attrString.slice(valStart, closeIdx);
    pos = closeIdx + 1; // consume closing quote

    if (attrName === "xmlns") {
      ns.set("", val);
    } else if (attrName.startsWith("xmlns:")) {
      const prefix = attrName.slice(6);
      if (prefix) ns.set(prefix, val);
    }
  }

  return ns;
}

interface XmlPropKey {
  namespace: string;
  name: string;
}

interface PropPatchOp {
  action: "set" | "remove";
  namespace: string;
  name: string;
  valueXml: string;
  nsMapJson: string | null;
}

type PropfindQuery =
  | { kind: "allprop" }
  | { kind: "propname" }
  | { kind: "prop"; props: XmlPropKey[] };

function collectReferencedNamespaces(
  valueXml: string,
  localNs: Map<string, string>
): Record<string, string> {
  const used: Record<string, string> = {};
  if (!valueXml) return used;
  // Find all element/attribute prefixes used inside valueXml (e.g. <Z:inner or Z:attr=)
  const prefixRegex = /(?:<\/?|[\s])([A-Za-z_][A-Za-z0-9._-]*):[A-Za-z_][A-Za-z0-9._-]*/g;
  let m: RegExpExecArray | null;
  while ((m = prefixRegex.exec(valueXml)) !== null) {
    const pfx = m[1]!;
    if (pfx === "xml" || pfx === "xmlns") continue;
    const uri = localNs.get(pfx);
    if (uri !== undefined) {
      used[pfx] = uri;
    }
  }
  // Also preserve default xmlns if unprefixed child elements appear inside valueXml
  if (/<[A-Za-z_][A-Za-z0-9._-]*(?=[\s/>])/.test(valueXml) && localNs.has("")) {
    used[""] = localNs.get("")!;
  }
  return used;
}

interface ScannedOpenTag {
  tagStart: number;
  tagEnd: number; // index right after '>'
  fullTag: string;
  localName: string;
  attrs: string;
  selfClosing: boolean;
}

/**
 * XML-aware tag scanner that skips comments (<!-- -->), processing instructions (<? ?>),
 * CDATA sections (<![CDATA[ ]]>), and respects quoted attribute values containing '>'.
 */
function scanNextOpenTag(xml: string, startPos: number): ScannedOpenTag | null {
  let pos = startPos;
  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) return null;
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      pos = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      pos = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      pos = end === -1 ? xml.length : end + 2;
      continue;
    }
    if (xml.startsWith("</", lt) || xml.startsWith("<!", lt)) {
      const gt = xml.indexOf(">", lt + 2);
      pos = gt === -1 ? xml.length : gt + 1;
      continue;
    }

    // Parse tag name
    const nameMatch = /^<([A-Za-z_][A-Za-z0-9._:-]*)/.exec(xml.slice(lt));
    if (!nameMatch) {
      pos = lt + 1;
      continue;
    }
    const fullTag = nameMatch[1]!;
    let scan = lt + nameMatch[0].length;
    let quote: string | null = null;
    while (scan < xml.length) {
      const ch = xml[scan]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      scan++;
    }
    if (scan >= xml.length) return null;

    let rawAttrs = xml.slice(lt + nameMatch[0].length, scan);
    let selfClosing = false;
    const trimmedAttrs = rawAttrs.trimEnd();
    if (trimmedAttrs.endsWith("/")) {
      selfClosing = true;
      rawAttrs = trimmedAttrs.slice(0, -1);
    }

    const colonIdx = fullTag.indexOf(":");
    const localName = colonIdx === -1 ? fullTag : fullTag.slice(colonIdx + 1);
    return {
      tagStart: lt,
      tagEnd: scan + 1,
      fullTag,
      localName,
      attrs: rawAttrs,
      selfClosing,
    };
  }
  return null;
}

function findMatchingCloseTag(
  xml: string,
  afterOpenPos: number,
  fullTag: string
): { closeStart: number; closeEnd: number } | null {
  let pos = afterOpenPos;
  let depth = 1;
  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) return null;
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      pos = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      pos = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      pos = end === -1 ? xml.length : end + 2;
      continue;
    }
    if (xml.startsWith("</", lt)) {
      const closeMatch = /^<\/([A-Za-z_][A-Za-z0-9._:-]*)\s*>/.exec(xml.slice(lt));
      if (closeMatch) {
        if (closeMatch[1] === fullTag) {
          depth--;
          if (depth === 0) {
            return { closeStart: lt, closeEnd: lt + closeMatch[0].length };
          }
        }
        pos = lt + closeMatch[0].length;
        continue;
      }
      const gt = xml.indexOf(">", lt + 2);
      pos = gt === -1 ? xml.length : gt + 1;
      continue;
    }

    const nextOpen = scanNextOpenTag(xml, lt);
    if (!nextOpen) return null;
    if (!nextOpen.selfClosing && nextOpen.fullTag === fullTag) {
      depth++;
    }
    pos = nextOpen.tagEnd;
  }
  return null;
}

function findElementByLocalName(
  xml: string,
  localTagName: string,
  startPos = 0
): { open: ScannedOpenTag; innerXml: string; closeEnd: number } | null {
  const wanted = localTagName.toLowerCase();
  let pos = startPos;
  while (pos < xml.length) {
    const open = scanNextOpenTag(xml, pos);
    if (!open) return null;
    if (open.localName.toLowerCase() === wanted) {
      if (open.selfClosing) {
        return { open, innerXml: "", closeEnd: open.tagEnd };
      }
      const closed = findMatchingCloseTag(xml, open.tagEnd, open.fullTag);
      if (!closed) return null;
      return {
        open,
        innerXml: xml.slice(open.tagEnd, closed.closeStart),
        closeEnd: closed.closeEnd,
      };
    }
    pos = open.tagEnd;
  }
  return null;
}

function parsePropElementsFromInnerXml(
  innerXml: string,
  inheritedNs: Map<string, string>
): Array<{ namespace: string; name: string; valueXml: string; nsMapJson: string | null }> {
  const results: Array<{ namespace: string; name: string; valueXml: string; nsMapJson: string | null }> = [];
  const trimmed = innerXml.trim();
  let pos = 0;

  while (pos < trimmed.length) {
    const open = scanNextOpenTag(trimmed, pos);
    if (!open) break;

    const localNs = new Map(inheritedNs);
    for (const [k, v] of extractNamespaces(open.attrs)) {
      localNs.set(k, v);
    }

    const colonIdx = open.fullTag.indexOf(":");
    const prefix = colonIdx === -1 ? "" : open.fullTag.slice(0, colonIdx);
    const localName = open.localName;
    const namespace = localNs.get(prefix) ?? (prefix === "" ? DAV_NS : "");

    if (open.selfClosing) {
      results.push({ namespace, name: localName, valueXml: "", nsMapJson: null });
      pos = open.tagEnd;
      continue;
    }

    const closed = findMatchingCloseTag(trimmed, open.tagEnd, open.fullTag);
    if (!closed) break;

    const valueXml = trimmed.slice(open.tagEnd, closed.closeStart);
    const usedNs = collectReferencedNamespaces(valueXml, localNs);
    const nsMapJson = Object.keys(usedNs).length > 0 ? JSON.stringify(usedNs) : null;
    results.push({ namespace, name: localName, valueXml, nsMapJson });
    pos = closed.closeEnd;
  }

  return results;
}

function parsePropfindBody(xmlBody: string): PropfindQuery {
  const trimmed = xmlBody.trim();
  if (!trimmed) {
    return { kind: "allprop" };
  }
  const pfEl = findElementByLocalName(trimmed, "propfind");
  if (!pfEl) {
    return { kind: "allprop" };
  }
  const rootNs = extractNamespaces(pfEl.open.attrs);
  if (findElementByLocalName(pfEl.innerXml, "propname")) {
    return { kind: "propname" };
  }
  if (findElementByLocalName(pfEl.innerXml, "allprop")) {
    return { kind: "allprop" };
  }
  const propEl = findElementByLocalName(pfEl.innerXml, "prop");
  if (!propEl) {
    return { kind: "allprop" };
  }
  const propNs = new Map(rootNs);
  for (const [k, v] of extractNamespaces(propEl.open.attrs)) {
    propNs.set(k, v);
  }
  const elements = parsePropElementsFromInnerXml(propEl.innerXml, propNs);
  if (elements.length === 0) {
    return { kind: "allprop" };
  }
  return {
    kind: "prop",
    props: elements.map((e) => ({ namespace: e.namespace, name: e.name })),
  };
}

function parseProppatchBody(xmlBody: string): PropPatchOp[] | null {
  const trimmed = xmlBody.trim();
  if (!trimmed) return null;
  const rootEl = findElementByLocalName(trimmed, "propertyupdate");
  if (!rootEl) {
    return null;
  }
  const rootNs = extractNamespaces(rootEl.open.attrs);
  const ops: PropPatchOp[] = [];
  let pos = 0;

  while (pos < rootEl.innerXml.length) {
    const open = scanNextOpenTag(rootEl.innerXml, pos);
    if (!open) break;
    const lower = open.localName.toLowerCase();
    if (lower !== "set" && lower !== "remove") {
      pos = open.tagEnd;
      continue;
    }
    const closed = open.selfClosing
      ? { closeStart: open.tagEnd, closeEnd: open.tagEnd }
      : findMatchingCloseTag(rootEl.innerXml, open.tagEnd, open.fullTag);
    if (!closed) break;

    const action = lower as "set" | "remove";
    const blockInner = open.selfClosing ? "" : rootEl.innerXml.slice(open.tagEnd, closed.closeStart);
    const blockNs = new Map(rootNs);
    for (const [k, v] of extractNamespaces(open.attrs)) {
      blockNs.set(k, v);
    }

    const propEl = findElementByLocalName(blockInner, "prop");
    if (propEl) {
      const propNs = new Map(blockNs);
      for (const [k, v] of extractNamespaces(propEl.open.attrs)) {
        propNs.set(k, v);
      }
      const items = parsePropElementsFromInnerXml(propEl.innerXml, propNs);
      for (const item of items) {
        ops.push({
          action,
          namespace: item.namespace,
          name: item.name,
          valueXml: item.valueXml,
          nsMapJson: item.nsMapJson,
        });
      }
    }
    pos = closed.closeEnd;
  }
  return ops.length > 0 ? ops : null;
}

function renderEmptyPropTag(namespace: string, name: string): string {
  if (namespace === DAV_NS) {
    return `<D:${name}/>`;
  }
  if (!namespace) {
    return `<${name} xmlns=""/>`;
  }
  return `<P:${name} xmlns:P="${escapeXml(namespace)}"/>`;
}

function renderValuePropTag(
  namespace: string,
  name: string,
  valueXml: string,
  nsMapJson?: string | null
): string {
  let extraNs: Record<string, string> = {};
  if (nsMapJson) {
    try {
      const parsed = JSON.parse(nsMapJson) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        extraNs = parsed as Record<string, string>;
      }
    } catch {
      extraNs = {};
    }
  }

  // Choose an outer prefix that does not collide with any nested prefix binding
  let outerPrefix = "P";
  let suffix = 0;
  while (outerPrefix in extraNs && extraNs[outerPrefix] !== namespace) {
    suffix += 1;
    outerPrefix = `P${suffix}`;
  }

  const extraAttrs: string[] = [];
  for (const [pfx, uri] of Object.entries(extraNs)) {
    if (pfx === "") {
      if (namespace !== "") {
        extraAttrs.push(`xmlns="${escapeXml(uri)}"`);
      }
    } else if (pfx === "D" && uri === DAV_NS) {
      continue;
    } else if (pfx === outerPrefix && uri === namespace) {
      continue;
    } else {
      extraAttrs.push(`xmlns:${pfx}="${escapeXml(uri)}"`);
    }
  }
  const attrSuffix = extraAttrs.length > 0 ? ` ${extraAttrs.join(" ")}` : "";

  if (namespace === DAV_NS) {
    return valueXml ? `<D:${name}${attrSuffix}>${valueXml}</D:${name}>` : `<D:${name}${attrSuffix}/>`;
  }
  if (!namespace) {
    return valueXml
      ? `<${name} xmlns=""${attrSuffix}>${valueXml}</${name}>`
      : `<${name} xmlns=""${attrSuffix}/>`;
  }
  return valueXml
    ? `<${outerPrefix}:${name} xmlns:${outerPrefix}="${escapeXml(namespace)}"${attrSuffix}>${valueXml}</${outerPrefix}:${name}>`
    : `<${outerPrefix}:${name} xmlns:${outerPrefix}="${escapeXml(namespace)}"${attrSuffix}/>`;
}

// --- Canonical Resource Resolution & Shared Mount Disambiguation ---

interface SharedMountEntry {
  displayName: string;
  share: InternalShareDto;
  node: NodeRecord;
}

type ResolvedTarget =
  | {
      kind: "root";
      canWrite: boolean;
      canonicalKey: string;
      ancestorKeys: string[];
    }
  | {
      kind: "shared-root";
      canWrite: false;
      canonicalKey: string;
      ancestorKeys: string[];
    }
  | {
      kind: "node";
      node: NodeRecord;
      canWrite: boolean;
      isSharedTopLevel: boolean;
      displayName: string;
      canonicalKey: string;
      ancestorKeys: string[];
    }
  | {
      kind: "missing";
      parentNode: NodeRecord | null;
      parentOwnerId: string | null;
      parentCanWrite: boolean;
      leafName: string;
      inSharedRoot: boolean;
      canonicalKey: string;
      ancestorKeys: string[];
    };

function buildNodeAncestorKeys(db: VaultDb, node: NodeRecord): string[] {
  // Ancestors excluding self, plus owner root
  const ancestors = db.getAncestors(node.id).filter((a) => a.id !== node.id);
  return [`root:${node.ownerId}`, ...ancestors.map((a) => `node:${a.id}`)];
}

function buildParentChainKeys(db: VaultDb, ownerId: string, parentNode: NodeRecord | null): string[] {
  if (!parentNode) {
    return [`root:${ownerId}`];
  }
  const ancestors = db.getAncestors(parentNode.id);
  return [`root:${ownerId}`, ...ancestors.map((a) => `node:${a.id}`)];
}

function buildSharedMountEntries(db: VaultDb, userId: string): SharedMountEntry[] {
  // Sort deterministically so mount names remain stable regardless of insertion order
  const shares = db
    .listSharesWithUser(userId)
    .slice()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.nodeId.localeCompare(b.nodeId));

  const activeItems: Array<{ share: InternalShareDto; node: NodeRecord }> = [];
  const literalNameCounts = new Map<string, number>();
  const ownerNameCounts = new Map<string, number>();

  for (const share of shares) {
    const node = db.getNode(share.nodeId);
    if (!node || node.trashedAt !== null || node.status !== "ready") continue;
    activeItems.push({ share, node });
    literalNameCounts.set(share.nodeName, (literalNameCounts.get(share.nodeName) ?? 0) + 1);
    const pairKey = `${share.ownerUsername}::${share.nodeName}`;
    ownerNameCounts.set(pairKey, (ownerNameCounts.get(pairKey) ?? 0) + 1);
  }

  // Allocate strictly unique mount names across the complete set of literal AND generated names
  const usedNames = new Set<string>();
  const entries: SharedMountEntry[] = [];

  for (const { share, node } of activeItems) {
    const pairKey = `${share.ownerUsername}::${share.nodeName}`;
    const ownerCandidate = `${share.nodeName} (${share.ownerUsername})`;
    let displayName: string;

    if ((literalNameCounts.get(share.nodeName) ?? 0) === 1 && !usedNames.has(share.nodeName)) {
      displayName = share.nodeName;
    } else if (
      (ownerNameCounts.get(pairKey) ?? 0) === 1 &&
      !literalNameCounts.has(ownerCandidate) &&
      !usedNames.has(ownerCandidate)
    ) {
      displayName = ownerCandidate;
    } else {
      let candidate = `${share.nodeName} (${share.ownerUsername}-${node.id.slice(0, 8)})`;
      if (usedNames.has(candidate) || literalNameCounts.has(candidate)) {
        candidate = `${share.nodeName} (${share.ownerUsername}-${node.id})`;
      }
      let counter = 0;
      while (usedNames.has(candidate) || literalNameCounts.has(candidate)) {
        counter += 1;
        candidate = `${share.nodeName} (${share.ownerUsername}-${node.id}-${counter})`;
      }
      displayName = candidate;
    }

    usedNames.add(displayName);
    entries.push({ displayName, share, node });
  }
  return entries;
}

function resolveDavTarget(
  db: VaultDb,
  user: UserRecord,
  tokenCanWrite: boolean,
  segments: string[]
): ResolvedTarget {
  if (segments.length === 0) {
    return {
      kind: "root",
      canWrite: tokenCanWrite,
      canonicalKey: `root:${user.id}`,
      ancestorKeys: [],
    };
  }

  // Virtual _Shared namespace
  if (segments[0] === VIRTUAL_SHARED_DIR_NAME) {
    if (segments.length === 1) {
      return {
        kind: "shared-root",
        canWrite: false,
        canonicalKey: `shared-root:${user.id}`,
        ancestorKeys: [`root:${user.id}`],
      };
    }
    const mounts = buildSharedMountEntries(db, user.id);
    const matched = mounts.find((m) => m.displayName === segments[1]);
    if (!matched) {
      return {
        kind: "missing",
        parentNode: null,
        parentOwnerId: null,
        parentCanWrite: false,
        leafName: segments[segments.length - 1]!,
        inSharedRoot: true,
        canonicalKey: `pending:shared-root:${user.id}/${segments.slice(1).join("/")}`,
        ancestorKeys: [`shared-root:${user.id}`],
      };
    }

    const effectiveCanWrite = tokenCanWrite && matched.share.permission === "write";
    if (segments.length === 2) {
      return {
        kind: "node",
        node: matched.node,
        canWrite: effectiveCanWrite,
        isSharedTopLevel: true,
        displayName: matched.displayName,
        canonicalKey: `node:${matched.node.id}`,
        ancestorKeys: buildNodeAncestorKeys(db, matched.node),
      };
    }

    let current: NodeRecord = matched.node;
    for (let i = 2; i < segments.length; i++) {
      const seg = segments[i]!;
      if (current.type !== "folder") {
        return {
          kind: "missing",
          parentNode: null,
          parentOwnerId: null,
          parentCanWrite: false,
          leafName: seg,
          inSharedRoot: false,
          canonicalKey: `pending:invalid/${segments.join("/")}`,
          ancestorKeys: [],
        };
      }
      const next = db.findActiveChildByName(current.ownerId, current.id, seg);
      if (!next) {
        if (i === segments.length - 1) {
          const ancestorKeys = buildParentChainKeys(db, current.ownerId, current);
          const normLeaf = seg.trim() || seg;
          return {
            kind: "missing",
            parentNode: current,
            parentOwnerId: current.ownerId,
            parentCanWrite: effectiveCanWrite,
            leafName: normLeaf,
            inSharedRoot: false,
            canonicalKey: `pending:node:${current.id}/${normLeaf}`,
            ancestorKeys,
          };
        }
        return {
          kind: "missing",
          parentNode: null,
          parentOwnerId: null,
          parentCanWrite: false,
          leafName: segments[segments.length - 1]!,
          inSharedRoot: false,
          canonicalKey: `pending:missing/${segments.join("/")}`,
          ancestorKeys: [],
        };
      }
      current = next;
    }

    return {
      kind: "node",
      node: current,
      canWrite: effectiveCanWrite,
      isSharedTopLevel: false,
      displayName: current.name,
      canonicalKey: `node:${current.id}`,
      ancestorKeys: buildNodeAncestorKeys(db, current),
    };
  }

  // User's personal drive
  let parent: NodeRecord | null = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (parent && parent.type !== "folder") {
      return {
        kind: "missing",
        parentNode: null,
        parentOwnerId: null,
        parentCanWrite: false,
        leafName: seg,
        inSharedRoot: false,
        canonicalKey: `pending:invalid/${segments.join("/")}`,
        ancestorKeys: [],
      };
    }
    const next = db.findActiveChildByName(user.id, parent ? parent.id : null, seg);
    if (!next) {
      if (i === segments.length - 1) {
        const parentKey = parent ? `node:${parent.id}` : `root:${user.id}`;
        const normLeaf = seg.trim() || seg;
        return {
          kind: "missing",
          parentNode: parent,
          parentOwnerId: user.id,
          parentCanWrite: tokenCanWrite,
          leafName: normLeaf,
          inSharedRoot: false,
          canonicalKey: `pending:${parentKey}/${normLeaf}`,
          ancestorKeys: buildParentChainKeys(db, user.id, parent),
        };
      }
      return {
        kind: "missing",
        parentNode: null,
        parentOwnerId: null,
        parentCanWrite: false,
        leafName: segments[segments.length - 1]!,
        inSharedRoot: false,
        canonicalKey: `pending:missing/${segments.join("/")}`,
        ancestorKeys: [],
      };
    }
    parent = next;
  }

  return {
    kind: "node",
    node: parent!,
    canWrite: tokenCanWrite,
    isSharedTopLevel: false,
    displayName: parent!.name,
    canonicalKey: `node:${parent!.id}`,
    ancestorKeys: buildNodeAncestorKeys(db, parent!),
  };
}

function renderLockDiscoveryXml(locks: WebDavLockRecord[]): string {
  if (locks.length === 0) return "<D:lockdiscovery/>";
  const activeBlocks = locks.map((lock) => {
    const remainingSec = Math.max(1, Math.ceil((lock.expiresAt - Date.now()) / 1000));
    return `        <D:activelock>
          <D:locktype><D:write/></D:locktype>
          <D:lockscope><D:${lock.scope === "shared" ? "shared" : "exclusive"}/></D:lockscope>
          <D:depth>${escapeXml(lock.depth)}</D:depth>
          <D:owner>${escapeXml(lock.ownerInfo ?? "DiscordVault")}</D:owner>
          <D:timeout>Second-${remainingSec}</D:timeout>
          <D:locktoken><D:href>${escapeXml(lock.token)}</D:href></D:locktoken>
        </D:activelock>`;
  });
  return `<D:lockdiscovery>\n${activeBlocks.join("\n")}\n      </D:lockdiscovery>`;
}

interface ResourcePropEntry {
  href: string;
  displayName: string;
  isCollection: boolean;
  size: number;
  mimeType: string;
  createdAt: string;
  updatedAt: string;
  etag: string;
  locks: WebDavLockRecord[];
  deadProps: WebDavPropertyRecord[];
}

function buildLivePropMap(entry: ResourcePropEntry): Map<string, string> {
  const map = new Map<string, string>();
  map.set("displayname", `<D:displayname>${escapeXml(entry.displayName)}</D:displayname>`);
  map.set(
    "resourcetype",
    entry.isCollection ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>"
  );
  if (!entry.isCollection) {
    map.set("getcontentlength", `<D:getcontentlength>${entry.size}</D:getcontentlength>`);
    map.set(
      "getcontenttype",
      `<D:getcontenttype>${escapeXml(entry.mimeType || "application/octet-stream")}</D:getcontenttype>`
    );
  }
  map.set("creationdate", `<D:creationdate>${escapeXml(new Date(entry.createdAt).toISOString())}</D:creationdate>`);
  map.set("getlastmodified", `<D:getlastmodified>${escapeXml(new Date(entry.updatedAt).toUTCString())}</D:getlastmodified>`);
  map.set("getetag", `<D:getetag>${escapeXml(entry.etag)}</D:getetag>`);
  map.set(
    "supportedlock",
    `<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>`
  );
  map.set("lockdiscovery", renderLockDiscoveryXml(entry.locks));
  return map;
}

function renderPropfindResponseXml(entry: ResourcePropEntry, query: PropfindQuery): string {
  const liveProps = buildLivePropMap(entry);

  if (query.kind === "propname") {
    const names: string[] = [];
    for (const k of liveProps.keys()) {
      names.push(`        <D:${k}/>`);
    }
    for (const dp of entry.deadProps) {
      names.push(`        ${renderEmptyPropTag(dp.namespace, dp.name)}`);
    }
    return `  <D:response>
    <D:href>${escapeXml(entry.href)}</D:href>
    <D:propstat>
      <D:prop>
${names.join("\n")}
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
  }

  if (query.kind === "allprop") {
    const propsXml: string[] = [];
    for (const v of liveProps.values()) {
      propsXml.push(`        ${v}`);
    }
    for (const dp of entry.deadProps) {
      propsXml.push(`        ${renderValuePropTag(dp.namespace, dp.name, dp.valueXml, dp.nsMapJson)}`);
    }
    return `  <D:response>
    <D:href>${escapeXml(entry.href)}</D:href>
    <D:propstat>
      <D:prop>
${propsXml.join("\n")}
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
  }

  // Selective <D:prop> query
  const foundXml: string[] = [];
  const missingXml: string[] = [];
  const deadMap = new Map<string, WebDavPropertyRecord>();
  for (const dp of entry.deadProps) {
    deadMap.set(`${dp.namespace}\0${dp.name}`, dp);
  }

  for (const req of query.props) {
    if (req.namespace === DAV_NS && liveProps.has(req.name)) {
      foundXml.push(`        ${liveProps.get(req.name)!}`);
      continue;
    }
    const dead = deadMap.get(`${req.namespace}\0${req.name}`);
    if (dead) {
      foundXml.push(`        ${renderValuePropTag(dead.namespace, dead.name, dead.valueXml, dead.nsMapJson)}`);
      continue;
    }
    missingXml.push(`        ${renderEmptyPropTag(req.namespace, req.name)}`);
  }

  const propstats: string[] = [];
  if (foundXml.length > 0) {
    propstats.push(`    <D:propstat>
      <D:prop>
${foundXml.join("\n")}
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>`);
  }
  if (missingXml.length > 0) {
    propstats.push(`    <D:propstat>
      <D:prop>
${missingXml.join("\n")}
      </D:prop>
      <D:status>HTTP/1.1 404 Not Found</D:status>
    </D:propstat>`);
  }

  return `  <D:response>
    <D:href>${escapeXml(entry.href)}</D:href>
${propstats.join("\n")}
  </D:response>`;
}

function xmlResponse(xml: string, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(`<?xml version="1.0" encoding="utf-8"?>\n${xml}`, {
    status,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      ...extraHeaders,
    },
  });
}

export function createWebDavRoutes(
  db: VaultDb,
  fsService: FsService,
  storage: StorageService
): Hono {
  const router = new Hono();

  const handleDav = async (c: Context): Promise<Response> => {
    const method = c.req.method.toUpperCase();

    const auth = authenticateWebDavBasic(c.req.header("authorization"), db);
    if (!auth) {
      return new Response("Unauthorized", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Basic realm="DiscordVault WebDAV", charset="UTF-8"',
          DAV: "1, 2",
          Allow: ALLOW_HEADER,
        },
      });
    }

    const { user, scope } = auth;
    const tokenCanWrite = scope === "write";

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 200,
        headers: {
          DAV: "1, 2",
          "MS-Author-Via": "DAV",
          Allow: ALLOW_HEADER,
          "Content-Length": "0",
        },
      });
    }

    const url = new URL(c.req.url);
    const segments = parseDavPathSegments(url.pathname);
    if (segments === null) {
      return new Response("Bad WebDAV path", { status: 400 });
    }

    const target = resolveDavTarget(db, user, tokenCanWrite, segments);

    const checkLockConflict = (canonicalKey: string, ancestorKeys: string[]): Response | null => {
      const affectingLocks = db.findAffectingWebDavLocks(canonicalKey, ancestorKeys);
      if (affectingLocks.length === 0) return null;
      const provided = new Set(extractIfTokens(c.req.header("if")));
      for (const lock of affectingLocks) {
        const isOwnerPrincipal = lock.principalId === user.id || user.role === "admin";
        if (!provided.has(lock.token) || !isOwnerPrincipal) {
          return new Response("Locked", { status: 423 });
        }
      }
      return null;
    };

    const checkSubtreeLockConflict = (node: NodeRecord): Response | null => {
      if (node.type !== "folder") return null;
      const descendants = db.getSubtreeNodes(node.id);
      const folderIds: string[] = [];
      for (const d of descendants) {
        if (d.type === "folder") {
          folderIds.push(d.id);
        }
        if (d.id === node.id) continue;
        const descLocked = checkLockConflict(`node:${d.id}`, []);
        if (descLocked) return descLocked;
      }
      // Also check pending null-resource locks inside any folder in the subtree!
      const pendingLocks = db.listPendingDescendantWebDavLocks(folderIds);
      if (pendingLocks.length > 0) {
        const provided = new Set(extractIfTokens(c.req.header("if")));
        for (const lock of pendingLocks) {
          const isOwnerPrincipal = lock.principalId === user.id || user.role === "admin";
          if (!provided.has(lock.token) || !isOwnerPrincipal) {
            return new Response("Locked", { status: 423 });
          }
        }
      }
      return null;
    };

    try {
      // --- PROPFIND ---
      if (method === "PROPFIND") {
        const depthHeader = (c.req.header("depth") ?? "1").trim().toLowerCase();
        if (depthHeader === "infinity") {
          return xmlResponse(
            `<D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>`,
            403
          );
        }
        const depth = depthHeader === "0" ? 0 : 1;

        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }

        const bodyText = await c.req.text().catch(() => "");
        const query = parsePropfindBody(bodyText);

        const responses: string[] = [];
        const nowIso = new Date().toISOString();

        const buildNodePropEntry = (
          node: NodeRecord,
          segs: string[],
          displayName: string
        ): ResourcePropEntry => ({
          href: encodeHrefPath(segs, node.type === "folder"),
          displayName,
          isCollection: node.type === "folder",
          size: node.size,
          mimeType: node.mimeType,
          createdAt: node.createdAt,
          updatedAt: node.updatedAt,
          etag: `"${node.id}-g${node.activeGeneration}-${node.size}-${Date.parse(node.updatedAt) || 0}"`,
          locks: db.listActiveWebDavLocksForKey(`node:${node.id}`),
          deadProps: db.listWebDavProperties(node.id),
        });

        if (target.kind === "root") {
          responses.push(
            renderPropfindResponseXml(
              {
                href: "/dav/",
                displayName: user.username,
                isCollection: true,
                size: 0,
                mimeType: "httpd/unix-directory",
                createdAt: user.createdAt,
                updatedAt: nowIso,
                etag: `"root-${user.id}"`,
                locks: db.listActiveWebDavLocksForKey(`root:${user.id}`),
                deadProps: [],
              },
              query
            )
          );
          if (depth === 1) {
            responses.push(
              renderPropfindResponseXml(
                {
                  href: encodeHrefPath([VIRTUAL_SHARED_DIR_NAME], true),
                  displayName: VIRTUAL_SHARED_DIR_NAME,
                  isCollection: true,
                  size: 0,
                  mimeType: "httpd/unix-directory",
                  createdAt: user.createdAt,
                  updatedAt: nowIso,
                  etag: `"shared-root-${user.id}"`,
                  locks: [],
                  deadProps: [],
                },
                query
              )
            );
            const children = db.listChildren(user.id, null);
            for (const child of children) {
              responses.push(
                renderPropfindResponseXml(buildNodePropEntry(child, [child.name], child.name), query)
              );
            }
          }
        } else if (target.kind === "shared-root") {
          responses.push(
            renderPropfindResponseXml(
              {
                href: encodeHrefPath([VIRTUAL_SHARED_DIR_NAME], true),
                displayName: VIRTUAL_SHARED_DIR_NAME,
                isCollection: true,
                size: 0,
                mimeType: "httpd/unix-directory",
                createdAt: user.createdAt,
                updatedAt: nowIso,
                etag: `"shared-root-${user.id}"`,
                locks: [],
                deadProps: [],
              },
              query
            )
          );
          if (depth === 1) {
            const mounts = buildSharedMountEntries(db, user.id);
            for (const m of mounts) {
              responses.push(
                renderPropfindResponseXml(
                  buildNodePropEntry(m.node, [VIRTUAL_SHARED_DIR_NAME, m.displayName], m.displayName),
                  query
                )
              );
            }
          }
        } else {
          const { node, displayName } = target;
          responses.push(
            renderPropfindResponseXml(buildNodePropEntry(node, segments, displayName), query)
          );
          if (depth === 1 && node.type === "folder") {
            const children = db.listChildren(node.ownerId, node.id);
            for (const child of children) {
              responses.push(
                renderPropfindResponseXml(
                  buildNodePropEntry(child, [...segments, child.name], child.name),
                  query
                )
              );
            }
          }
        }

        return xmlResponse(
          `<D:multistatus xmlns:D="DAV:">\n${responses.join("\n")}\n</D:multistatus>`,
          207
        );
      }

      // --- GET / HEAD ---
      if (method === "GET" || method === "HEAD") {
        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (target.kind !== "node" || target.node.type === "folder") {
          const bodyText = `DiscordVault WebDAV collection: /dav/${segments.join("/")}\n`;
          return new Response(method === "HEAD" ? null : bodyText, {
            status: 200,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Length": String(Buffer.byteLength(bodyText)),
            },
          });
        }

        const streamed = storage.streamFileContent(target.node, {
          rangeHeader: c.req.header("range"),
          headOnly: method === "HEAD",
          forWebDav: true,
        });
        return new Response(streamed.body, {
          status: streamed.status,
          headers: streamed.headers,
        });
      }

      // --- PUT ---
      if (method === "PUT") {
        const locked = checkLockConflict(target.canonicalKey, target.ancestorKeys);
        if (locked) return locked;

        if (target.kind === "root" || target.kind === "shared-root") {
          return new Response("Method Not Allowed", { status: 405 });
        }

        const clHeader = c.req.header("content-length");
        const contentLength = clHeader && /^\d+$/.test(clHeader) ? Number.parseInt(clHeader, 10) : null;
        const contentType = c.req.header("content-type") || undefined;

        let uploaded;
        if (target.kind === "node") {
          if (target.node.type === "folder") {
            return new Response("Cannot PUT over a collection", { status: 405 });
          }
          if (!target.canWrite) {
            return new Response("Forbidden", { status: 403 });
          }
          // Overwrite by authorized node identity directly (works for both personal AND directly-shared files!)
          uploaded = await fsService.overwriteExistingFileStream(user.id, target.node.id, {
            mimeType: contentType,
            contentLength,
            stream: c.req.raw.body,
            signal: c.req.raw.signal,
          });
        } else {
          if (target.inSharedRoot) {
            return new Response("Cannot create files directly inside _Shared", { status: 403 });
          }
          if (target.parentOwnerId === null) {
            return new Response("Parent collection does not exist", { status: 409 });
          }
          if (!target.parentCanWrite) {
            return new Response("Forbidden", { status: 403 });
          }
          uploaded = await fsService.uploadFileStream(user.id, {
            parentId: target.parentNode ? target.parentNode.id : null,
            name: target.leafName,
            mimeType: contentType,
            contentLength,
            stream: c.req.raw.body,
            overwrite: true,
            signal: c.req.raw.signal,
          });
          // Migrate any pending null-resource lock to the newly created canonical node key
          db.migratePendingWebDavLockToNode(target.canonicalKey, `node:${uploaded.node.id}`);
        }

        db.addAuditLog({
          userId: user.id,
          username: user.username,
          action: "webdav.put",
          targetType: "file",
          targetId: uploaded.node.id,
          detail: `/${segments.join("/")} (${uploaded.node.size} B)`,
          ip: getClientIp(c),
        });

        const freshNode = db.getNode(uploaded.node.id)!;
        const etag = `"${freshNode.id}-g${freshNode.activeGeneration}-${freshNode.size}-${Date.parse(freshNode.updatedAt) || 0}"`;
        return new Response(null, {
          status: uploaded.overwritten ? 204 : 201,
          headers: { ETag: etag },
        });
      }

      // --- MKCOL ---
      if (method === "MKCOL") {
        const locked = checkLockConflict(target.canonicalKey, target.ancestorKeys);
        if (locked) return locked;

        const clHeader = c.req.header("content-length");
        if (clHeader && Number.parseInt(clHeader, 10) > 0) {
          return new Response("Unsupported Media Type", { status: 415 });
        }
        if (target.kind !== "missing") {
          return new Response("Collection or resource already exists", { status: 405 });
        }
        if (target.inSharedRoot) {
          return new Response("Forbidden", { status: 403 });
        }
        if (target.parentOwnerId === null) {
          return new Response("Parent collection does not exist", { status: 409 });
        }
        if (!target.parentCanWrite) {
          return new Response("Forbidden", { status: 403 });
        }

        const created = fsService.createFolder(
          user.id,
          target.parentNode ? target.parentNode.id : null,
          target.leafName
        );
        db.migratePendingWebDavLockToNode(target.canonicalKey, `node:${created.id}`);
        db.addAuditLog({
          userId: user.id,
          username: user.username,
          action: "webdav.mkcol",
          targetType: "folder",
          targetId: created.id,
          detail: `/${segments.join("/")}`,
          ip: getClientIp(c),
        });
        return new Response(null, { status: 201 });
      }

      // --- DELETE ---
      if (method === "DELETE") {
        const locked = checkLockConflict(target.canonicalKey, target.ancestorKeys);
        if (locked) return locked;

        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (target.kind !== "node" || target.isSharedTopLevel) {
          return new Response("Forbidden", { status: 403 });
        }
        if (!target.canWrite) {
          return new Response("Forbidden", { status: 403 });
        }

        // Also ensure no descendant inside a folder being deleted is locked without token
        const descLocked = checkSubtreeLockConflict(target.node);
        if (descLocked) return descLocked;

        fsService.trashNode(user.id, target.node.id);
        db.addAuditLog({
          userId: user.id,
          username: user.username,
          action: "webdav.delete",
          targetType: target.node.type,
          targetId: target.node.id,
          detail: `/${segments.join("/")}`,
          ip: getClientIp(c),
        });
        return new Response(null, { status: 204 });
      }

      // --- MOVE / COPY ---
      if (method === "MOVE" || method === "COPY") {
        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (target.kind !== "node") {
          return new Response("Forbidden", { status: 403 });
        }
        if (method === "MOVE" && (!target.canWrite || target.isSharedTopLevel)) {
          return new Response("Forbidden", { status: 403 });
        }

        const destSegments = parseDestinationSegments(c.req.header("destination"));
        if (!destSegments || destSegments.length === 0) {
          return new Response("Invalid Destination header", { status: 400 });
        }

        const dest = resolveDavTarget(db, user, tokenCanWrite, destSegments);

        if (method === "MOVE") {
          const srcLocked = checkLockConflict(target.canonicalKey, target.ancestorKeys);
          if (srcLocked) return srcLocked;
          const srcDescLocked = checkSubtreeLockConflict(target.node);
          if (srcDescLocked) return srcDescLocked;
        }
        const dstLocked = checkLockConflict(dest.canonicalKey, dest.ancestorKeys);
        if (dstLocked) return dstLocked;
        if (dest.kind === "node") {
          const dstDescLocked = checkSubtreeLockConflict(dest.node);
          if (dstDescLocked) return dstDescLocked;
        }

        const overwrite = (c.req.header("overwrite") ?? "T").trim().toUpperCase() !== "F";

        if (dest.kind === "root" || dest.kind === "shared-root") {
          return new Response("Forbidden", { status: 403 });
        }

        // Reject identical source & destination cleanly (RFC 4918 §9.8.5 / §9.9.4 => 403 Forbidden)
        if (dest.kind === "node" && dest.node.id === target.node.id) {
          return new Response("Source and destination are identical", { status: 403 });
        }

        let targetParentId: string | null;
        let targetName: string;
        let destExists = false;

        if (dest.kind === "node") {
          if (dest.isSharedTopLevel || !dest.canWrite) {
            return new Response("Forbidden", { status: 403 });
          }
          if (!overwrite) {
            return new Response("Precondition Failed", { status: 412 });
          }
          destExists = true;
          targetParentId = dest.node.parentId;
          targetName = dest.node.name;
        } else {
          if (dest.inSharedRoot) {
            return new Response("Forbidden", { status: 403 });
          }
          if (dest.parentOwnerId === null) {
            return new Response("Destination parent collection does not exist", { status: 409 });
          }
          if (!dest.parentCanWrite) {
            return new Response("Forbidden", { status: 403 });
          }
          targetParentId = dest.parentNode ? dest.parentNode.id : null;
          targetName = dest.leafName;
        }

        const commitLockCheck = (conflict: NodeRecord | null): void => {
          // Re-resolve live source & destination canonical keys INSIDE commit transaction
          if (method === "MOVE") {
            const freshSrc = resolveDavTarget(db, user, tokenCanWrite, segments);
            if (checkLockConflict(freshSrc.canonicalKey, freshSrc.ancestorKeys)) {
              throw new FsError(423, "Locked");
            }
            if (freshSrc.kind === "node" && checkSubtreeLockConflict(freshSrc.node)) {
              throw new FsError(423, "Locked");
            }
          }
          const freshDest = resolveDavTarget(db, user, tokenCanWrite, destSegments);
          if (checkLockConflict(freshDest.canonicalKey, freshDest.ancestorKeys)) {
            throw new FsError(423, "Locked");
          }
          if (freshDest.kind === "node" && checkSubtreeLockConflict(freshDest.node)) {
            throw new FsError(423, "Locked");
          }
          // Also check the ACTUAL committed (targetParentId, normalizedTargetName) in case an ancestor was renamed mid-staging!
          const normalizedTargetName = targetName.trim() || targetName;
          const actualParentNode = targetParentId ? db.getNode(targetParentId) : null;
          const actualOwnerId = actualParentNode ? actualParentNode.ownerId : user.id;
          const actualParentKey = actualParentNode ? `node:${actualParentNode.id}` : `root:${actualOwnerId}`;
          const actualPendingKey = `pending:${actualParentKey}/${normalizedTargetName}`;
          const actualAncestorKeys = buildParentChainKeys(db, actualOwnerId, actualParentNode);
          if (checkLockConflict(actualPendingKey, actualAncestorKeys)) {
            throw new FsError(423, "Locked");
          }
          if (conflict) {
            if (checkLockConflict(`node:${conflict.id}`, buildNodeAncestorKeys(db, conflict))) {
              throw new FsError(423, "Locked");
            }
            if (checkSubtreeLockConflict(conflict)) {
              throw new FsError(423, "Locked");
            }
          }
        };

        if (method === "MOVE") {
          const moved = await fsService.moveNode(user.id, target.node.id, targetParentId, {
            newName: targetName,
            overwrite,
            extraCommitCheck: commitLockCheck,
          });
          if (dest.kind === "missing") {
            db.migratePendingWebDavLockToNode(dest.canonicalKey, `node:${moved.node.id}`);
          }
          db.addAuditLog({
            userId: user.id,
            username: user.username,
            action: "webdav.move",
            targetType: moved.node.type,
            targetId: moved.node.id,
            detail: `/${segments.join("/")} -> /${destSegments.join("/")}`,
            ip: getClientIp(c),
          });
          return new Response(null, { status: destExists || moved.overwritten ? 204 : 201 });
        } else {
          const copied = await fsService.copyNode(user.id, target.node.id, targetParentId, {
            newName: targetName,
            overwrite,
            extraCommitCheck: commitLockCheck,
          });
          if (dest.kind === "missing") {
            db.migratePendingWebDavLockToNode(dest.canonicalKey, `node:${copied.node.id}`);
          }
          db.addAuditLog({
            userId: user.id,
            username: user.username,
            action: "webdav.copy",
            targetType: copied.node.type,
            targetId: copied.node.id,
            detail: `/${segments.join("/")} -> /${destSegments.join("/")}`,
            ip: getClientIp(c),
          });
          return new Response(null, { status: destExists || copied.overwritten ? 204 : 201 });
        }
      }

      // --- LOCK ---
      if (method === "LOCK") {
        if (!tokenCanWrite) {
          return new Response("Forbidden", { status: 403 });
        }
        if (
          target.kind === "shared-root" ||
          (target.kind === "node" && !target.canWrite) ||
          (target.kind === "missing" && (!target.parentCanWrite || target.parentOwnerId === null))
        ) {
          return new Response("Forbidden", { status: 403 });
        }

        const timeoutSec = parseTimeoutSeconds(c.req.header("timeout"));
        const expiresAt = Date.now() + timeoutSec * 1000;
        const depthHeader = (c.req.header("depth") ?? "infinity").trim().toLowerCase();
        const depth = depthHeader === "0" ? "0" : "infinity";

        // Lock refresh via If header: must match BOTH target canonicalKey AND lock owner principal!
        const ifTokens = extractIfTokens(c.req.header("if"));
        const bodyText = await c.req.text().catch(() => "");
        if (ifTokens.length > 0 && bodyText.trim() === "") {
          const lock = db.getWebDavLockByToken(ifTokens[0]!);
          if (!lock || lock.canonicalKey !== target.canonicalKey) {
            return new Response("Precondition Failed: lock token does not match target resource", {
              status: 412,
            });
          }
          if (lock.principalId !== user.id && user.role !== "admin") {
            return new Response("Forbidden: lock owned by another principal", { status: 403 });
          }
          const refreshed = db.refreshWebDavLockForTarget(
            ifTokens[0]!,
            target.canonicalKey,
            user.id,
            user.role === "admin",
            expiresAt
          );
          if (!refreshed) {
            return new Response("Precondition Failed", { status: 412 });
          }
          return xmlResponse(
            `<D:prop xmlns:D="DAV:">${renderLockDiscoveryXml([refreshed])}</D:prop>`,
            200,
            { "Lock-Token": `<${refreshed.token}>` }
          );
        }

        // Check existing conflicting locks on target or ancestors
        const existingLocks = db.findAffectingWebDavLocks(target.canonicalKey, target.ancestorKeys);
        if (existingLocks.length > 0) {
          return new Response("Locked", { status: 423 });
        }

        // If locking a folder with depth=infinity, ensure no descendant has a conflicting lock
        if (target.kind === "node" && target.node.type === "folder" && depth !== "0") {
          const descendants = db.getSubtreeNodes(target.node.id);
          for (const d of descendants) {
            if (d.id === target.node.id) continue;
            if (db.listActiveWebDavLocksForKey(`node:${d.id}`).length > 0) {
              return new Response("Locked", { status: 423 });
            }
          }
        }

        const ownerMatch = /<(?:[a-zA-Z0-9_-]+:)?owner[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?owner>/i.exec(
          bodyText
        );
        const ownerInfo = ownerMatch
          ? ownerMatch[1]!.replace(/<[^>]+>/g, "").trim().slice(0, 128)
          : user.username;
        const scopeVal = /<(?:[a-zA-Z0-9_-]+:)?shared\s*\/?>/i.test(bodyText)
          ? "shared"
          : "exclusive";

        const token = `opaquelocktoken:${crypto.randomUUID()}`;
        const created = db.createWebDavLock({
          token,
          canonicalKey: target.canonicalKey,
          principalId: user.id,
          scope: scopeVal,
          depth,
          ownerInfo,
          expiresAt,
        });

        return xmlResponse(
          `<D:prop xmlns:D="DAV:">${renderLockDiscoveryXml([created])}</D:prop>`,
          200,
          { "Lock-Token": `<${created.token}>` }
        );
      }

      // --- UNLOCK ---
      if (method === "UNLOCK") {
        if (!tokenCanWrite) {
          return new Response("Forbidden", { status: 403 });
        }
        const token = extractLockTokenHeader(c.req.header("lock-token"));
        if (!token) {
          return new Response("Missing Lock-Token header", { status: 400 });
        }
        const lock = db.getWebDavLockByToken(token);
        if (!lock || lock.canonicalKey !== target.canonicalKey) {
          return new Response("Lock token does not match target resource", { status: 409 });
        }
        if (lock.principalId !== user.id && user.role !== "admin") {
          return new Response("Forbidden: lock owned by another principal", { status: 403 });
        }
        db.deleteWebDavLockForTarget(token, target.canonicalKey);
        return new Response(null, { status: 204 });
      }

      // --- PROPPATCH (RFC 4918 §9.2 Atomic Update & Persistence) ---
      if (method === "PROPPATCH") {
        const locked = checkLockConflict(target.canonicalKey, target.ancestorKeys);
        if (locked) return locked;

        if (!tokenCanWrite) {
          return new Response("Forbidden", { status: 403 });
        }
        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (target.kind !== "node" || !target.canWrite) {
          return new Response("Forbidden", { status: 403 });
        }

        const bodyText = await c.req.text().catch(() => "");
        const ops = parseProppatchBody(bodyText);
        if (!ops) {
          return new Response("Bad Request: malformed PROPPATCH XML", { status: 400 });
        }

        const href = encodeHrefPath(segments, target.node.type === "folder");

        // Validate ALL operations upfront for atomicity (RFC 4918 §9.2)
        const protectedOps = ops.filter(
          (op) => op.namespace === DAV_NS && PROTECTED_LIVE_DAV_PROPS.has(op.name)
        );
        if (protectedOps.length > 0) {
          const propstats: string[] = [];
          const forbiddenTags = protectedOps
            .map((op) => `        ${renderEmptyPropTag(op.namespace, op.name)}`)
            .join("\n");
          propstats.push(`    <D:propstat>
      <D:prop>
${forbiddenTags}
      </D:prop>
      <D:status>HTTP/1.1 403 Forbidden</D:status>
      <D:error><D:cannot-modify-protected-property/></D:error>
    </D:propstat>`);

          const otherOps = ops.filter(
            (op) => !(op.namespace === DAV_NS && PROTECTED_LIVE_DAV_PROPS.has(op.name))
          );
          if (otherOps.length > 0) {
            const depTags = otherOps
              .map((op) => `        ${renderEmptyPropTag(op.namespace, op.name)}`)
              .join("\n");
            propstats.push(`    <D:propstat>
      <D:prop>
${depTags}
      </D:prop>
      <D:status>HTTP/1.1 424 Failed Dependency</D:status>
    </D:propstat>`);
          }

          return xmlResponse(
            `<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${escapeXml(href)}</D:href>
${propstats.join("\n")}
  </D:response>
</D:multistatus>`,
            207
          );
        }

        // Apply all dead-property updates atomically in one SQLite transaction (preserving XML namespaces)
        db.transaction(() => {
          for (const op of ops) {
            if (op.action === "set") {
              db.setWebDavProperty(target.node.id, op.namespace, op.name, op.valueXml, op.nsMapJson);
            } else {
              db.removeWebDavProperty(target.node.id, op.namespace, op.name);
            }
          }
        });

        const okTags = ops
          .map((op) => `        ${renderEmptyPropTag(op.namespace, op.name)}`)
          .join("\n");

        return xmlResponse(
          `<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${escapeXml(href)}</D:href>
    <D:propstat>
      <D:prop>
${okTags}
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`,
          207
        );
      }

      return new Response("Method Not Allowed", { status: 405, headers: { Allow: ALLOW_HEADER } });
    } catch (err) {
      if (err instanceof FsError) {
        return new Response(err.message, { status: err.status });
      }
      if (err instanceof QuotaExceededError) {
        return new Response(err.message, { status: 507 });
      }
      if (err instanceof UpstreamRateLimitedError) {
        return new Response(err.message, {
          status: 503,
          headers: { "Retry-After": String(err.retryAfterSeconds) },
        });
      }
      if (err instanceof NoWebhookConfiguredError) {
        return new Response(err.message, { status: 503 });
      }
      if (err instanceof RangeNotSatisfiableError) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${err.totalSize}` },
        });
      }
      throw err;
    }
  };

  for (const m of DAV_METHODS) {
    router.on(m, "/dav", handleDav);
    router.on(m, "/dav/*", handleDav);
  }

  return router;
}
