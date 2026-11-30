import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Root, Image, ImageReference, Definition, Nodes } from "mdast";
import type { Database } from "../db/schema";
import type { AppConfig } from "../config";
import { BodyAssetStore, PreviewError } from "./body-asset-store";
import { OWNER_ID } from "../db/schema";
import { lockOwner, requireAssetCapacity } from "./owner-limits";
import { AssetStore } from "./asset-store";

export interface DocumentImage {
  nodeKey: string; source: string; alt: string; title: string | null;
  managed: boolean; importable: boolean; reason: string | null;
}
interface ImageNode { node: Image | ImageReference; image: Image; start: number; end: number }
const assetPath = /^\/api\/assets\/body\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
const parser = unified().use(remarkParse).use(remarkGfm);

// 只收集图片 AST；引用式图片转换自身节点，不修改可能共享的 definition。
function imageNodes(body: string) {
  const tree = parser.parse(body) as Root;
  const definitions = new Map<string, Definition>();
  const found: ImageNode[] = [];
  const unresolved: DocumentImage[] = [];
  const visit = (node: Nodes, callback: (node: Nodes) => void) => {
    callback(node);
    if ("children" in node) for (const child of node.children) visit(child, callback);
  };
  visit(tree, node => { if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node); });
  visit(tree, node => {
    if (node.type === "html" && /<img\b/i.test(node.value)) {
      unresolved.push({ nodeKey: `${node.position?.start.offset}:${node.position?.end.offset}`, source: "", alt: "HTML图片", title: null, managed: false, importable: false, reason: "html_image_requires_markdown" });
      return;
    }
    if (node.type !== "image" && node.type !== "imageReference") return;
    const start = node.position?.start.offset; const end = node.position?.end.offset;
    const definition = node.type === "imageReference" ? definitions.get(node.identifier) : null;
    if (start === undefined || end === undefined || node.type === "imageReference" && !definition) {
      unresolved.push({ nodeKey: `${start}:${end}`, source: "", alt: node.alt || "", title: null, managed: false, importable: false, reason: "unresolved_image_reference" }); return;
    }
    const image: Image = node.type === "image" ? node : { type: "image", url: definition!.url, title: definition!.title, alt: node.alt };
    found.push({ node, image, start, end });
  });
  return { found, unresolved };
}

function isPrivateIpv4Parts(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local & cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved/broadcast
  return false;
}

function parseIpv6Groups(address: string): number[] | null {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const halves = bare.split("::");
  if (halves.length > 2) return null;
  const expandSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.includes(".")) {
        if (i !== parts.length - 1) return null;
        const octets = part.split(".").map(Number);
        if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[a-f\d]{1,4}$/.test(part)) return null;
        groups.push(parseInt(part, 16));
      }
    }
    return groups;
  };
  const left = expandSide(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = expandSide(halves[1]!);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** 拦截回环、私网、链路本地、云元数据、CGNAT、ULA 与保留段 IP，防 DNS 重绑定 SSRF。 */
export function isPrivateOrReservedIp(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0]!;
  const version = isIP(bare);
  if (version === 4) {
    const [a, b, c, d] = bare.split(".").map(Number);
    return isPrivateIpv4Parts(a!, b!, c!, d!);
  }
  if (version === 6) {
    const groups = parseIpv6Groups(bare);
    if (!groups) return true;
    const isAllZero = groups.every(g => g === 0);
    if (isAllZero) return true; // ::
    if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) return true; // ::1
    // IPv4-mapped ::ffff:0:0/96
    if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff) {
      return isPrivateIpv4Parts(groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every(g => g === 0)) {
      return isPrivateIpv4Parts(groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff);
    }
    // NAT64 local-use 64:ff9b:1::/48
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return true;
    // Discard-only 100::/64
    if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
    // ULA fc00::/7
    if ((groups[0]! & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((groups[0]! & 0xffc0) === 0xfe80) return true;
    // Multicast ff00::/8
    if ((groups[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export type HostnameLookup = (hostname: string) => Promise<{ address: string; family: number }[]>;
const defaultLookup: HostnameLookup = hostname => dnsLookup(hostname, { all: true });

export async function assertPublicHostname(hostname: string, lookup: HostnameLookup = defaultLookup): Promise<void> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (isIP(bare)) {
    if (isPrivateOrReservedIp(bare)) throw new PreviewError("body_image_import_failed");
    return;
  }
  let records: { address: string; family: number }[];
  try { records = await lookup(bare); } catch { throw new PreviewError("body_image_import_failed"); }
  if (!records.length || records.some(record => isPrivateOrReservedIp(record.address))) {
    throw new PreviewError("body_image_import_failed");
  }
}

export class DocumentImages {
  private assets: BodyAssetStore;
  constructor(private sql: Database, private config: AppConfig, private lookup: HostnameLookup = defaultLookup) { this.assets = new BodyAssetStore(sql, config.dataDir); }

  private assetId(source: string) {
    if (assetPath.test(source)) return assetPath.exec(source)![1]!;
    try { const url = new URL(source); return url.origin === this.config.appOrigin && !url.search && !url.hash ? assetPath.exec(url.pathname)?.[1] ?? null : null; }
    catch { return null; }
  }

  private allowed(source: string, owner: string) {
    try {
      const url = new URL(source);
      return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash
        && !/%(?:2e|2f|5c)/i.test(url.pathname)
        && [...(owner === OWNER_ID ? this.config.bodyImageSources || [] : []), ...(this.config.bodyImageOwnerSources?.[owner] || [])].some(item => url.origin === item.origin && url.pathname.startsWith(item.pathPrefix));
    } catch { return false; }
  }

  scan(body: string, owner = OWNER_ID): DocumentImage[] {
    const { found, unresolved } = imageNodes(body);
    return [...found.map(({ image, start, end }) => {
      const managed = !!this.assetId(image.url);
      const importable = !managed && this.allowed(image.url, owner);
      return { nodeKey: `${start}:${end}`, source: image.url, alt: image.alt || "", title: image.title ?? null, managed, importable, reason: managed || importable ? null : "body_image_requires_replacement" };
    }), ...unresolved];
  }

  private rewrite(body: string, replacements: Map<string, string>) {
    const { found } = imageNodes(body);
    let result = body;
    for (const item of found.sort((a, b) => b.start - a.start)) {
      const url = replacements.get(item.image.url); if (!url) continue;
      const markdown = toMarkdown({ type: "root", children: [{ type: "paragraph", children: [{ ...item.image, url }] }] }).trimEnd();
      result = result.slice(0, item.start) + markdown + result.slice(item.end);
    }
    return result;
  }

  private async download(source: string, owner: string) {
    if (!this.allowed(source, owner)) throw new PreviewError("body_image_requires_replacement");
    await assertPublicHostname(new URL(source).hostname, this.lookup);
    let response: Response;
    try { response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(15_000) }); }
    catch { throw new PreviewError("body_image_import_failed"); }
    if (!response.ok || !response.body || Number(response.headers.get("content-length") || 0) > 5 * 1024 * 1024) throw new PreviewError("body_image_import_failed");
    const chunks: Uint8Array[] = []; let length = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const chunk = await reader.read(); if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > 5 * 1024 * 1024) throw new PreviewError("body_image_too_large");
        chunks.push(chunk.value);
      }
    } catch (error) { if (error instanceof PreviewError) throw error; throw new PreviewError("body_image_import_failed"); }
    finally { await reader.cancel().catch(() => {}); }
    return { bytes: Buffer.concat(chunks), contentType: response.headers.get("content-type")?.split(";")[0]?.trim() || "" };
  }

  async import(owner: string, id: string, expectedRevision: number) {
    const created: string[] = [];
    try { return await this.sql.begin(async transaction => {
      const assets = new BodyAssetStore(transaction as Database, this.config.dataDir);
      await lockOwner(transaction as Database, owner);
      const [doc] = await transaction`SELECT * FROM documents WHERE id=${id} AND owner_id=${owner} AND revision=${expectedRevision} FOR UPDATE`;
      if (!doc) throw new PreviewError("revision_conflict");
      const images = this.scan(doc.body, owner);
      if (images.length > 20) throw new PreviewError("body_image_limits");
      const blocked = images.filter(item => !item.managed && !item.importable);
      if (blocked.length) throw new PreviewError("body_image_requires_replacement", blocked);
      const replacements = new Map<string, string>();
      const sources = new Set(images.filter(item => item.importable).map(item => item.source));
      // owner 锁持有到整批提交；每张下载有界，落盘前按实际字节核额度。
      await requireAssetCapacity(transaction as Database, owner, 0, sources.size);
      const bytesByHash = new Map<string, number>();
      let total = 0;
      for (const image of images.filter(item => item.managed)) {
        const asset = await assets.get(owner, this.assetId(image.source)!);
        if (!bytesByHash.has(asset.identity.sha256)) { total += asset.bytes.length; bytesByHash.set(asset.identity.sha256, asset.bytes.length); }
      }
      for (const source of sources) {
        const downloaded = await this.download(source, owner);
        const hash = createHash("sha256").update(downloaded.bytes).digest("hex");
        if (!bytesByHash.has(hash)) { total += downloaded.bytes.length; bytesByHash.set(hash, downloaded.bytes.length); }
        if (total > 40 * 1024 * 1024) throw new PreviewError("body_image_limits");
        await requireAssetCapacity(transaction as Database, owner, downloaded.bytes.length);
        const assetId = randomUUID(); created.push(assetId);
        const asset = await this.assets.persist(transaction as Database, owner, downloaded.bytes, downloaded.contentType, source, assetId);
        replacements.set(source, asset.url);
      }
      const body = this.rewrite(doc.body, replacements);
      await new DocumentImages(transaction as Database, this.config).materials(owner, body);
      const [updated] = await transaction`UPDATE documents SET body=${body},revision=revision + CASE WHEN body=${body} THEN 0 ELSE 1 END,updated_at=now()
        WHERE id=${id} AND owner_id=${owner} AND revision=${expectedRevision} RETURNING *`;
      if (!updated) throw new PreviewError("revision_conflict");
      return updated;
    }); } catch (error) { await this.assets.cleanupFailed(owner, created); throw error; }
  }

  async materials(owner: string, body: string) {
    const images = this.scan(body, owner);
    if (images.length > 20) throw new PreviewError("body_image_limits");
    const blocked = images.filter(item => !item.managed);
    if (blocked.length) throw new PreviewError("body_image_requires_replacement", blocked);
    const assets = new Map<string, Awaited<ReturnType<BodyAssetStore["get"]>>>();
    const hashes = new Set<string>();
    let total = 0;
    for (const image of images) {
      const id = this.assetId(image.source)!;
      if (assets.has(id)) continue;
      const asset = await this.assets.get(owner, id); assets.set(id, asset);
      if (!hashes.has(asset.identity.sha256)) total += asset.bytes.length;
      hashes.add(asset.identity.sha256);
      if (total > 40 * 1024 * 1024) throw new PreviewError("body_image_limits");
    }
    const replacements = new Map(images.map(image => [image.source, `asset:${this.assetId(image.source)!}`]));
    return { body: this.rewrite(body, replacements), assets: [...assets.values()] };
  }

  async validateManaged(owner: string, body: string) {
    for (const { image } of imageNodes(body).found) {
      const bodyId = this.assetId(image.url);
      if (bodyId) { await this.assets.get(owner, bodyId); continue; }
      let path = image.url;
      try {
        const url = new URL(image.url);
        if (url.origin !== this.config.appOrigin || url.search || url.hash) continue;
        path = url.pathname;
      } catch {}
      const cover = /^\/api\/assets\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.exec(path);
      if (cover) await new AssetStore(this.sql, this.config.dataDir).get(owner, cover[1]!);
    }
  }
}
