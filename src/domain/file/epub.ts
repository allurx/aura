/*
 * Copyright 2025 allurx
 * SPDX-License-Identifier: Apache-2.0
 */

import { EpubArchive, EpubImportError } from "./epub-archive";
import { yieldTask } from "@/utils/task-util";
import {
    EPUB_ELEMENT_TAGS,
    EPUB_INLINE_TAGS,
    getEpubStructureRejection,
    type EpubElementNode,
    type EpubElementTag,
    type EpubLinkTarget,
    type EpubNode,
    type EpubResource,
} from "./epub-content";

export { EpubImportError } from "./epub-archive";

/**
 * 一个阅读顺序文档，保持内部段落和锚点结构。
 */
export interface EpubSection {
    title: string;
    path: string;
    anchors: string[];
    // 没有对应正文节点的章首别名，随正文保留的锚点仍按实际位置定位。
    startAnchors?: string[];
    blocks: EpubNode[];
}

/**
 * EPUB 2/3 的可重排正文与实际引用的图片；不包含原书脚本或样式。
 */
export interface EpubPublication {
    sections: EpubSection[];
    resources: EpubResource[];
}

/**
 * OPF manifest 中解析过的本地资源信息。
 */
interface ManifestItem {
    id: string;
    path: string;
    mediaType: string;
    properties: string[];
}

/**
 * 导航可以指向同一 XHTML 内的不同章节，不能只按文件路径去重。
 */
interface NavigationEntry {
    target: EpubLinkTarget;
    title: string;
}

/**
 * 单次导入共享的图片、链接与复杂度预算。
 */
interface ParseContext {
    archive: EpubArchive;
    manifest: Map<string, ManifestItem>;
    resources: Map<string, EpubResource>;
    links: EpubLinkTarget[];
    nodeCount: number;
    inlineImageCount: number;
    taskStarted: number;
}

const MAX_XML_BYTES = 16 * 1024 * 1024;
// 整书模型会保留到写入完成；容量覆盖长篇多章，局部深度与空结构仍分别约束。
const MAX_CONTENT_NODES = 2_000_000;
const MAX_ELEMENT_DEPTH = 200;
const VIRTUAL_ORIGIN = "https://aura-epub.invalid";
const XHTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const elementTags = new Set<string>(EPUB_ELEMENT_TAGS);
const inlineTags = new Set<string>(EPUB_INLINE_TAGS);
const discardedTags = new Set(["script", "style", "link", "meta", "head", "template", "noscript", "source"]);
const unsupportedTags = new Set([
    "audio",
    "video",
    "iframe",
    "canvas",
    "math",
    "embed",
    "form",
    "button",
    "input",
    "select",
    "textarea",
]);
const imageMediaTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/svg+xml"]);
const fontObfuscationAlgorithms = new Set(["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"]);

/**
 * 读取 EPUB 2/3；按 spine 排序，追加正文引用的补充章节，全部解析通过后交给调用方持久化。
 * 固定版式、DRM、无法呈现的正文或损坏资源明确拒绝，不返回部分书籍。
 */
export async function parseEpub(file: File): Promise<EpubPublication> {
    const archive = await EpubArchive.open(file);
    const mimetype = new TextDecoder().decode(await archive.read("mimetype", 128));
    if (mimetype.trim() !== "application/epub+zip") throw new EpubImportError("文件没有有效的 EPUB 类型声明。");

    const container = await readXml(archive, "META-INF/container.xml", "电子书的容器描述文件");
    const rootfile = descendants(container, "rootfile").find(
        (element) => element.getAttribute("media-type") === "application/oebps-package+xml"
    );
    const packagePath = resolveRequired(rootfile?.getAttribute("full-path") ?? "", "", "EPUB 缺少内容包入口。").path;
    const packageDocument = await readXml(archive, packagePath, "电子书的内容清单");
    const packageElement = packageDocument.documentElement;
    if (packageElement.localName !== "package" || !/^[23](?:\.|$)/u.test(packageElement.getAttribute("version") ?? ""))
        throw new EpubImportError("只支持 EPUB 2 和 EPUB 3 内容包。");
    rejectFixedLayout(packageDocument);

    const manifestElement = descendants(packageDocument, "manifest")[0];
    const spine = descendants(packageDocument, "spine")[0];
    if (!manifestElement || !spine) throw new EpubImportError("EPUB 缺少资源清单或阅读顺序。");
    const byId = new Map<string, ManifestItem>();
    const manifest = new Map<string, ManifestItem>();
    for (const element of Array.from(manifestElement.children)) {
        if (element.localName !== "item") continue;
        const id = element.getAttribute("id");
        const href = element.getAttribute("href");
        if (!id || !href) throw new EpubImportError("EPUB 资源清单存在缺失的标识或路径。");
        const target = resolveReference(href, packagePath);
        // 外部条目不请求；若正文实际依赖它，会在对应入口明确拒绝。
        if (!target) continue;
        const item: ManifestItem = {
            id,
            path: target.path,
            mediaType: element.getAttribute("media-type") ?? "",
            properties: tokens(element.getAttribute("properties")),
        };
        if (byId.has(id) || manifest.has(item.path)) throw new EpubImportError("EPUB 资源清单存在重复的标识或路径。");
        byId.set(id, item);
        manifest.set(item.path, item);
    }
    await rejectEncryption(archive, manifest);

    const readingOrder: ManifestItem[] = [];
    const scheduled = new Set<string>();
    for (const reference of Array.from(spine.children)) {
        if (reference.localName !== "itemref") continue;
        if (tokens(reference.getAttribute("properties")).includes("rendition:layout-pre-paginated"))
            throw new EpubImportError("暂不支持固定版式 EPUB，请使用可重排版式的版本。");
        const item = byId.get(reference.getAttribute("idref") ?? "");
        if (!item) throw new EpubImportError("EPUB 阅读顺序引用了缺失或外部的正文。");
        assertContentType(item);
        if (!scheduled.has(item.path)) {
            scheduled.add(item.path);
            readingOrder.push(item);
        }
    }
    if (readingOrder.length === 0) throw new EpubImportError("EPUB 没有可阅读的正文。");

    const navigation = await readNavigation(archive, manifest, byId.get(spine.getAttribute("toc") ?? ""));
    const navigationByPath = new Map<string, NavigationEntry[]>();
    for (const entry of navigation) {
        const entries = navigationByPath.get(entry.target.path);
        if (entries) entries.push(entry);
        else navigationByPath.set(entry.target.path, [entry]);
    }
    const context: ParseContext = {
        archive,
        manifest,
        resources: new Map(),
        links: [],
        nodeCount: 0,
        inlineImageCount: 0,
        taskStarted: performance.now(),
    };
    const sections: EpubSection[] = [];
    let consumedLinks = 0;
    for (const item of readingOrder) {
        // 一个文件可能包含多个目录章节，XML 报错位置无法直接对应其中某个片段。
        const entries = navigationByPath.get(item.path) ?? [];
        const entry = entries.length === 1 ? entries[0] : undefined;
        const subject = entry && !entry.target.fragment ? `“${entry.title}”的正文` : "一个正文文件";
        const document = await readXml(archive, item.path, subject);
        const body = descendants(document, "body")[0];
        if (!body) throw new EpubImportError(`EPUB 正文缺少 body：${item.path}`);
        sections.push(...(await parseSections(document, body, item.path, entries, context, sections.length)));

        // 一些书将脚注或附录放在 spine 外；被书内链接使用时才追加，不悄悄丢掉目标。
        for (; consumedLinks < context.links.length; consumedLinks++) {
            const target = context.links[consumedLinks];
            if (!target || scheduled.has(target.path)) continue;
            const linkedItem = manifest.get(target.path);
            if (!linkedItem) throw new EpubImportError(`EPUB 书内链接指向缺失的正文：${target.path}`);
            assertContentType(linkedItem);
            scheduled.add(target.path);
            readingOrder.push(linkedItem);
        }
    }
    if (!sections.some((section) => hasReadableContent(section.blocks)))
        throw new EpubImportError("EPUB 没有可阅读的文字或图片。");
    return { sections, resources: [...context.resources.values()] };
}

/**
 * 按 localName 读取 XML，兼容默认命名空间与显式前缀。
 */
function descendants(root: Document | Element, name: string): Element[] {
    return Array.from(root.getElementsByTagNameNS("*", name));
}

/**
 * 空白分隔的 OPF 属性值。
 */
function tokens(value: string | null): string[] {
    return value?.trim().split(/\s+/u).filter(Boolean) ?? [];
}

/**
 * 只解析书内 URI；解码路径后再次核对，避免编码的路径段绕过目录边界。
 */
function resolveReference(reference: string, basePath: string): EpubLinkTarget | undefined {
    if (/^[a-z][a-z\d+.-]*:/iu.test(reference) || reference.startsWith("//")) return undefined;
    try {
        const base = new URL(basePath.split("/").map(encodeURIComponent).join("/"), `${VIRTUAL_ORIGIN}/`);
        const url = new URL(reference, base);
        if (url.origin !== VIRTUAL_ORIGIN || url.search) return undefined;
        const path = decodeURIComponent(url.pathname.slice(1));
        if (
            !path ||
            path.includes("\\") ||
            Array.from(path).some((character) => character.charCodeAt(0) < 32) ||
            path.split("/").some((part) => part === "." || part === "..")
        )
            throw new EpubImportError("EPUB 包含无效的资源路径。");
        const fragment = decodeURIComponent(url.hash.slice(1));
        return { path, ...(fragment ? { fragment } : {}) };
    } catch (error) {
        if (error instanceof EpubImportError) throw error;
        throw new EpubImportError(`EPUB 资源链接无效：${reference}`, { cause: error });
    }
}

/**
 * 必需资源不能为空或依赖网络。
 */
function resolveRequired(reference: string, basePath: string, message: string): EpubLinkTarget {
    const target = reference ? resolveReference(reference, basePath) : undefined;
    if (!target) throw new EpubImportError(message);
    return target;
}

/**
 * 按 XML 的 Unicode 编码读取；DTD 自定义实体不进入解析器。
 */
async function readXml(archive: EpubArchive, path: string, subject: string): Promise<Document> {
    const bytes = await archive.read(path, MAX_XML_BYTES);
    let text: string;
    try {
        const encoding =
            bytes[0] === 0xff && bytes[1] === 0xfe
                ? "utf-16le"
                : bytes[0] === 0xfe && bytes[1] === 0xff
                  ? "utf-16be"
                  : bytes[0] === 0 && bytes[1] === 0x3c
                    ? "utf-16be"
                    : bytes[0] === 0x3c && bytes[1] === 0
                      ? "utf-16le"
                      : "utf-8";
        text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch (error) {
        throw new EpubImportError(`EPUB XML 不是有效的 Unicode 文本：${path}`, { cause: error });
    }
    return parseXml(text, path, subject);
}

/**
 * XML 文档保持脱离页面，不挂载原始 DOM，也不加载其链接资源。
 */
function parseXml(text: string, path: string, subject: string): Document {
    if (/<!ENTITY|<!DOCTYPE[^>]*\[/iu.test(text)) throw new EpubImportError(`EPUB XML 包含不支持的自定义实体：${path}`);
    const document = new DOMParser().parseFromString(text, "application/xhtml+xml");
    const root = document.documentElement;
    const error = root.localName === "parsererror" ? root : document.getElementsByTagName("parsererror")[0];
    if (error) {
        throw new EpubImportError(`${subject}格式有误，无法完整读取。`, {
            detail: path + xmlErrorLocation(error),
            recovery: "请换用这本书的其他 EPUB 版本，或修复原文件后重新导入。",
        });
    }
    return document;
}

/**
 * XML 解析器的诊断没有标准字段。只读取已知格式中的坐标，不展示位置后的原文摘录。
 */
function xmlErrorLocation(error: Element): string {
    let diagnostic: Node | null | undefined;
    if (error.namespaceURI === XHTML_NAMESPACE && error === error.parentElement?.firstElementChild) {
        diagnostic = error.querySelector(":scope > h3:first-child + div")?.firstChild;
    } else if (
        error.namespaceURI === "http://www.mozilla.org/newlayout/xml/parsererror.xml" &&
        error === error.ownerDocument.documentElement
    ) {
        diagnostic = error.firstChild;
    }
    if (diagnostic?.nodeType !== Node.TEXT_NODE) return "";
    const message = diagnostic.nodeValue?.slice(0, 512) ?? "";
    const match =
        /(?:^|\n)\s*(?:error on line |Line Number |行 )(\d{1,9})(?: at column |, Column |，列 )(\d{1,9})(?=[:：])/iu.exec(
            message
        );
    return match ? `（第 ${match[1]} 行，第 ${match[2]} 列）` : "";
}

/**
 * 常见 EPUB 3 和 EPUB 2 固定版式声明均显式拒绝。
 */
function rejectFixedLayout(document: Document): void {
    const fixed = descendants(document, "meta").some(
        (meta) =>
            (meta.getAttribute("property") === "rendition:layout" && meta.textContent.trim() === "pre-paginated") ||
            (meta.getAttribute("name") === "fixed-layout" && meta.getAttribute("content") === "true")
    );
    if (fixed) throw new EpubImportError("暂不支持固定版式 EPUB，请使用可重排版式的版本。");
}

/**
 * 系统字体替代被混淆的内嵌字体；其他加密资源属于不支持的 DRM 内容。
 */
async function rejectEncryption(archive: EpubArchive, manifest: Map<string, ManifestItem>): Promise<void> {
    if (!archive.has("META-INF/encryption.xml")) return;
    const document = await readXml(archive, "META-INF/encryption.xml", "电子书的加密信息");
    for (const encrypted of descendants(document, "EncryptedData")) {
        const algorithm = descendants(encrypted, "EncryptionMethod")[0]?.getAttribute("Algorithm") ?? "";
        const uri = descendants(encrypted, "CipherReference")[0]?.getAttribute("URI") ?? "";
        const target = resolveRequired(uri, "", "EPUB 的加密资源声明无效。");
        const type = manifest.get(target.path)?.mediaType ?? "";
        const font =
            type.startsWith("font/") ||
            [
                "application/vnd.ms-opentype",
                "application/font-sfnt",
                "application/font-woff",
                "application/x-font-ttf",
                "application/x-font-opentype",
            ].includes(type);
        if (!font || !fontObfuscationAlgorithms.has(algorithm))
            throw new EpubImportError("不支持包含 DRM 或加密正文、图片的 EPUB。");
    }
}

/**
 * 当前章节模型只接受可重排 XHTML，不把不支持的正文悄悄当作空章节。
 */
function assertContentType(item: ManifestItem): void {
    if (item.mediaType !== "application/xhtml+xml" && item.mediaType !== "text/html")
        throw new EpubImportError(`不支持此 EPUB 正文类型：${item.mediaType || "未声明"}`);
}

/**
 * 导航只提供章节名称，实际阅读顺序始终以 spine 为准。
 */
async function readNavigation(
    archive: EpubArchive,
    manifest: Map<string, ManifestItem>,
    ncx: ManifestItem | undefined
): Promise<NavigationEntry[]> {
    const entries: NavigationEntry[] = [];
    const targets = new Set<string>();
    /**
     * EPUB 3 优先于 NCX，相同目标只保留一个名称，保留同文档的不同片段。
     */
    const append = (target: EpubLinkTarget | undefined, title: string | undefined) => {
        if (!target || !title) return;
        const key = JSON.stringify([target.path, target.fragment]);
        if (targets.has(key)) return;
        if (entries.length >= 10_000) throw new EpubImportError("EPUB 目录过大，最多支持 10,000 个章节入口。");
        targets.add(key);
        entries.push({ target, title });
    };
    const navigation = [...manifest.values()].find((item) => item.properties.includes("nav"));
    if (navigation) {
        const document = await readXml(archive, navigation.path, "电子书的目录文件");
        const toc = descendants(document, "nav").find((element) =>
            tokens(
                element.getAttributeNS("http://www.idpf.org/2007/ops", "type") ?? element.getAttribute("epub:type")
            ).includes("toc")
        );
        if (toc) {
            for (const anchor of descendants(toc, "a")) {
                const target = resolveReference(anchor.getAttribute("href") ?? "", navigation.path);
                const title = anchor.textContent.trim();
                append(target, title);
            }
        }
    }
    if (ncx) {
        const document = await readXml(archive, ncx.path, "电子书的目录文件");
        for (const point of descendants(document, "navPoint")) {
            const content = Array.from(point.children).find((element) => element.localName === "content");
            const label = Array.from(point.children).find((element) => element.localName === "navLabel");
            const target = resolveReference(content?.getAttribute("src") ?? "", ncx.path);
            const title = label?.textContent.trim();
            append(target, title);
        }
    }
    return entries;
}

/**
 * 沿目录锚点切分同一正文，保留范围的祖先结构及切分前的列表序号。
 * anchors 只分配一次，供同路径中的跨章节链接定位；不依赖 CSS 选择器解释书内 id。
 */
async function parseSections(
    document: Document,
    body: Element,
    path: string,
    entries: NavigationEntry[],
    context: ParseContext,
    sectionOffset: number
): Promise<EpubSection[]> {
    normalizeListNumbering(body);
    const elements = [body, ...Array.from(body.getElementsByTagName("*"))];
    const positions = new Map(elements.map((element, index) => [element, index]));
    const anchors = new Map<string, Element>();
    for (const element of elements) {
        const id = element.getAttribute("id") ?? (element.localName === "a" ? element.getAttribute("name") : null);
        if (id && !anchors.has(id)) anchors.set(id, element);
    }
    const title =
        entries.find((entry) => !entry.target.fragment)?.title ??
        (sectionTitle(document) || `第 ${String(sectionOffset + 1)} 节`);
    // html 不进入正文模型，其 id 和指向文档开头的目录项都属于首个可读章节。
    const rootId = document.documentElement.getAttribute("id");
    const boundaries = new Map<Element, string>([[body, title]]);
    for (const entry of entries) {
        if (!entry.target.fragment) continue;
        const element = entry.target.fragment === rootId ? body : anchors.get(entry.target.fragment);
        if (!element) throw new EpubImportError(`EPUB 目录引用了缺失的章节锚点：${path}#${entry.target.fragment}`);
        boundaries.set(element, entry.title);
    }
    const ordered = [...boundaries.entries()].sort(
        ([left], [right]) => (positions.get(left) ?? 0) - (positions.get(right) ?? 0)
    );
    const anchorPositions = [...anchors.entries()].map(([id, element]) => ({
        id,
        position: positions.get(element) ?? 0,
    }));
    const sections: EpubSection[] = [];
    // 原始 html 和 body 不进入模型，按继承顺序把正文语义交给每个章节。
    const semantics = { ...readSemantics(document.documentElement), ...readSemantics(body) };
    let pendingAnchors: string[] = rootId ? [rootId] : [];
    let pendingStart: Element | undefined;
    let nextAnchor = 0;
    for (const [index, [start, sectionName]] of ordered.entries()) {
        const end = ordered[index + 1]?.[0];
        // 常规的一文档一章直接转换原树；只有目录在文档内分章时才复制范围与祖先结构。
        let source: Element | DocumentFragment = body;
        if (ordered.length > 1) {
            const range = document.createRange();
            if (start === body) range.setStart(body, 0);
            else range.setStartBefore(start);
            if (end) range.setEndBefore(end);
            else range.setEnd(body, body.childNodes.length);
            source = cloneSection(range, body);

            // 空列表项和表格等随下一节一起投影。重取原范围，避免锚点处的共同祖先变成两个列表项或单元格。
            if (
                end &&
                (pendingStart || source.querySelector("li, tr, td, th, pre, br, hr, q")) &&
                !hasSectionContent(source)
            ) {
                // 保留范围内的锚点等到一起解析，避免将其提前登记为章首别名。
                pendingStart ??= start;
                continue;
            }
            if (pendingStart) {
                if (pendingStart === body) range.setStart(body, 0);
                else range.setStartBefore(pendingStart);
                source = cloneSection(range, body);
                pendingStart = undefined;
            }
        }

        // 待合并的范围只在取得完整结构后解析一次，节点预算和不支持的内容仍由同一入口检查。
        let blocks = await parseChildren(source, path, context, 0);
        const endIndex = end ? (positions.get(end) ?? elements.length) : elements.length;
        const sectionAnchors: string[] = [];
        while (nextAnchor < anchorPositions.length) {
            const anchor = anchorPositions[nextAnchor];
            if (!anchor || anchor.position >= endIndex) break;
            sectionAnchors.push(anchor.id);
            nextAnchor++;
        }
        if (end && !hasReadableContent(blocks)) {
            for (const anchor of sectionAnchors) pendingAnchors.push(anchor);
            continue;
        }
        const ownedAnchors = [...pendingAnchors, ...sectionAnchors];
        const bodyId = body.getAttribute("id");
        if (semantics.dir !== undefined || (bodyId && ownedAnchors.includes(bodyId))) {
            blocks = [
                {
                    type: "element",
                    tag: "div",
                    children: blocks,
                    ...semantics,
                    ...(bodyId && ownedAnchors.includes(bodyId) ? { id: bodyId } : {}),
                },
            ];
        } else {
            blocks = groupInlineContent(blocks);
            // 仅语言继承不合并正文块，保持原有段间距和窗口准备粒度。
            const lang = semantics.lang;
            if (lang !== undefined) {
                blocks = blocks.map((node): EpubNode =>
                    node.type === "text"
                        ? { type: "element", tag: "span", lang, children: [node] }
                        : { ...node, lang: node.lang ?? lang }
                );
            }
        }
        const rejection = getEpubStructureRejection(blocks);
        if (rejection) throw new EpubImportError(rejection);
        sections.push({
            title: sectionName,
            path,
            anchors: ownedAnchors,
            ...(pendingAnchors.length > 0 ? { startAnchors: pendingAnchors } : {}),
            blocks,
        });
        pendingAnchors = [];
    }
    return sections;
}

/**
 * 切章时只查找会进入正文的文字或媒体。图片和嵌入对象必须由投影阶段验证或拒绝。
 */
function hasSectionContent(source: DocumentFragment): boolean {
    const walker = source.ownerDocument.createTreeWalker(
        source,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION,
        {
            acceptNode(node) {
                if (!(node instanceof Element))
                    return node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
                const tag = node.localName.toLowerCase();
                if (discardedTags.has(tag)) return NodeFilter.FILTER_REJECT;
                if (
                    tag === "img" ||
                    tag === "image" ||
                    tag === "object" ||
                    (tag === "svg" && node.namespaceURI === SVG_NAMESPACE)
                )
                    return NodeFilter.FILTER_ACCEPT;
                return NodeFilter.FILTER_SKIP;
            },
        }
    );
    return walker.nextNode() !== null;
}

/**
 * 阅读器为每个顶层块单独排版。直接写在 body 中的连续图文共用一个块，独立插图和段间空白保持原样。
 */
function groupInlineContent(nodes: EpubNode[]): EpubNode[] {
    const blocks: EpubNode[] = [];
    let inline: EpubNode[] = [];
    const flush = () => {
        if (inline.length === 0) return;
        if (inline.length > 1 && hasReadableContent(inline, false)) {
            blocks.push({ type: "element", tag: "div", children: inline });
        } else {
            for (const node of inline) blocks.push(node);
        }
        inline = [];
    };

    for (const node of nodes) {
        if (isInlineNode(node)) inline.push(node);
        else {
            flush();
            blocks.push(node);
        }
    }
    flush();
    return blocks;
}

/**
 * 含表格或段落的链接、替代内容等仍是独立块。
 */
function isInlineNode(node: EpubNode): boolean {
    return node.type !== "element" || (inlineTags.has(node.tag) && node.children.every(isInlineNode));
}

/**
 * Range 不复制共同祖先；补回至 body 内侧的结构，再统一经过安全内容投影。
 */
function cloneSection(range: Range, body: Element): DocumentFragment {
    const fragment = range.cloneContents();
    for (
        let ancestor: Node | null = range.commonAncestorContainer;
        ancestor instanceof Element && ancestor !== body;
        ancestor = ancestor.parentNode
    ) {
        const wrapper = ancestor.cloneNode(false);
        wrapper.appendChild(fragment);
        fragment.appendChild(wrapper);
    }
    return fragment;
}

/**
 * 在脱离页面的原始树中固定每个有序列表项的序号，避免切章后 start、reversed 或 value 重新计数。
 * 只处理当前列表的直属 li，嵌套列表分别确定自己的序号；不修改原文件字节。
 */
function normalizeListNumbering(body: Element): void {
    for (const list of descendants(body, "ol")) {
        const items = Array.from(list.children).filter((element) => element.localName === "li");
        const reversed = list.hasAttribute("reversed");
        let value = listInteger(list.getAttribute("start")) ?? (reversed ? items.length : 1);
        for (const item of items) {
            value = listInteger(item.getAttribute("value")) ?? value;
            item.setAttribute("value", String(value));
            value += reversed ? -1 : 1;
        }
    }
}

/**
 * 列表序号接受有符号整数，不把无效属性隐式转换为零。
 */
function listInteger(value: string | null): number | undefined {
    if (value === null || !/^-?\d+$/u.test(value.trim())) return undefined;
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : undefined;
}

/**
 * 优先可见章节标题，最后使用文档 title。
 */
function sectionTitle(document: Document): string {
    return ["h1", "h2", "title"].map((tag) => descendants(document, tag)[0]?.textContent.trim()).find(Boolean) ?? "";
}

/**
 * 只保留语言和有效方向；XML 语言优先，空语言标记显式终止上层继承。
 */
function readSemantics(element: Element): Pick<EpubElementNode, "dir" | "lang"> {
    const direction = element.getAttribute("dir")?.toLowerCase();
    const dir = direction === "ltr" || direction === "rtl" || direction === "auto" ? direction : undefined;
    const lang = element.getAttributeNS(XML_NAMESPACE, "lang") ?? element.getAttribute("lang");
    return { ...(dir !== undefined ? { dir } : {}), ...(lang !== null ? { lang } : {}) };
}

/**
 * 顺序解析，避免同时解压多张大图片；空白文本保留以维持行内词间距。
 */
async function parseChildren(
    element: Element | DocumentFragment,
    path: string,
    context: ParseContext,
    depth: number
): Promise<EpubNode[]> {
    if (depth > MAX_ELEMENT_DEPTH) throw new EpubImportError("EPUB 正文嵌套过深，无法安全导入。");
    const nodes: EpubNode[] = [];
    for (const node of Array.from(element.childNodes)) {
        if (++context.nodeCount > MAX_CONTENT_NODES)
            throw new EpubImportError(
                `EPUB 正文超过 ${String(MAX_CONTENT_NODES / 10_000)} 万节点的导入容量。请尝试分卷版本。`
            );

        // XML 解析后的模型转换可能持续占用同一任务，按预算让出而不改变节点顺序与复杂度限制。
        if (context.nodeCount % 256 === 0 && performance.now() - context.taskStarted >= 8) {
            await yieldTask();
            context.taskStarted = performance.now();
        }

        if ((node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) && node.textContent)
            nodes.push({ type: "text", text: node.textContent });
        else if (node instanceof Element) {
            // 未知包装元素可能展开为大量同级节点，逐个追加避免触发函数实参数量上限。
            for (const child of await parseElement(node, path, context, depth + 1)) nodes.push(child);
        }
    }
    return nodes;
}

/**
 * 只投影白名单标签和属性，原始节点永远不会交给页面渲染。
 */
async function parseElement(element: Element, path: string, context: ParseContext, depth: number): Promise<EpubNode[]> {
    const tag = element.localName.toLowerCase();
    if (discardedTags.has(tag)) return [];
    if (unsupportedTags.has(tag)) throw new EpubImportError(`EPUB 包含尚不支持的正文内容：${tag}`);
    const id = element.getAttribute("id") ?? (tag === "a" ? element.getAttribute("name") : null);
    const semantics = readSemantics(element);
    let imageFailure: EpubImportError | undefined;
    if (
        tag === "img" ||
        tag === "image" ||
        (tag === "object" && imageMediaTypes.has(element.getAttribute("type") ?? ""))
    ) {
        const reference =
            element.getAttribute("src") ??
            element.getAttribute("data") ??
            element.getAttribute("href") ??
            element.getAttributeNS("http://www.w3.org/1999/xlink", "href") ??
            "";
        try {
            const target = resolveRequired(reference, path, "EPUB 图片依赖外部资源或缺少路径，无法离线导入。");
            await loadImage(target.path, context);
            return [
                {
                    type: "image",
                    path: target.path,
                    alt: element.getAttribute("alt") ?? "",
                    ...(id ? { id } : {}),
                    ...semantics,
                },
            ];
        } catch (error) {
            // 只有 object 声明了替代内容入口；普通 img 和底层读取失败仍按原错误路径处理。
            if (tag !== "object" || !(error instanceof EpubImportError)) throw error;
            imageFailure = error;
        }
    }
    if (tag === "object") {
        // object 的子内容是作者提供的等价替代；不请求不支持的嵌入资源。
        const children = await parseChildren(element, path, context, depth);
        if (!hasReadableContent(children))
            throw new EpubImportError("EPUB 的嵌入对象没有可阅读的替代内容。", { cause: imageFailure });
        return id || semantics.dir !== undefined || semantics.lang !== undefined
            ? [{ type: "element", tag: "span", ...(id ? { id } : {}), ...semantics, children }]
            : children;
    }
    if (tag === "svg" && element.namespaceURI === SVG_NAMESPACE) {
        const title = svgTitle(element);
        // 常见封面 SVG 只是单张图片的定位包装，保留其实际图片而不保留固定页面尺寸。
        const images = descendants(element, "image");
        if (
            images.length === 1 &&
            Array.from(element.children).every((child) => ["image", "title", "desc"].includes(child.localName))
        ) {
            const image = images[0];
            if (image) {
                const children = await parseElement(image, path, context, depth);
                const child = children[0];
                if (child?.type === "image") child.alt = title || svgTitle(image) || child.alt;
                return id || semantics.dir !== undefined || semantics.lang !== undefined
                    ? [{ type: "element", tag: "div", ...(id ? { id } : {}), ...semantics, children }]
                    : children;
            }
        }
        // 合成标识不能覆盖真实归档资源；文件名中的 # 可以由 URI 百分号编码引用。
        let resourcePath: string;
        do {
            resourcePath = `${path}#aura-inline-image-${String(++context.inlineImageCount)}`;
        } while (context.manifest.has(resourcePath));
        const svg = sanitizeSvg(element, path);
        const blob = new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" });
        await validateImage(blob, path);
        context.resources.set(resourcePath, { path: resourcePath, blob });
        return [
            {
                type: "image",
                path: resourcePath,
                alt: title,
                ...(id ? { id } : {}),
                ...semantics,
            },
        ];
    }
    if (element.namespaceURI && element.namespaceURI !== XHTML_NAMESPACE)
        throw new EpubImportError(`EPUB 包含尚不支持的 XML 正文：${tag}`);

    const children = await parseChildren(element, path, context, depth);
    if (!isAllowedTag(tag))
        return id || semantics.dir !== undefined || semantics.lang !== undefined
            ? [{ type: "element", tag: "span", ...(id ? { id } : {}), ...semantics, children }]
            : children;
    const result: EpubElementNode = { type: "element", tag, children, ...(id ? { id } : {}), ...semantics };
    if (tag === "a") {
        const href = element.getAttribute("href");
        const target = href ? resolveReference(href, path) : undefined;
        if (target) {
            result.href = target;
            context.links.push(target);
        }
    }
    if (tag === "td" || tag === "th") {
        const colSpan = tableSpan(element.getAttribute("colspan"), 1, 1_000);
        const rowSpan = tableSpan(element.getAttribute("rowspan"), 0, 65_534);
        if (colSpan !== undefined) result.colSpan = colSpan;
        if (rowSpan !== undefined) result.rowSpan = rowSpan;
    }
    if (tag === "ol") {
        const start = listInteger(element.getAttribute("start"));
        if (start !== undefined) result.start = start;
        if (element.hasAttribute("reversed")) result.reversed = true;
    }
    if (tag === "li") {
        const value = listInteger(element.getAttribute("value"));
        if (value !== undefined) result.value = value;
    }
    return [result];
}

/**
 * 将标签收窄为声明过的结构类型。
 */
function isAllowedTag(tag: string): tag is EpubElementTag {
    return elementTags.has(tag);
}

/**
 * SVG 标题只命名其直接父元素，子图元的名称不能代替整幅插图的名称。
 */
function svgTitle(element: Element): string {
    return (
        Array.from(element.children)
            .find((child) => child.namespaceURI === SVG_NAMESPACE && child.localName === "title")
            ?.textContent.trim() ?? ""
    );
}

/**
 * HTML 表格跨度保持原生范围；rowspan 的零表示延续到当前行组末尾。
 */
function tableSpan(value: string | null, minimum: number, maximum: number): number | undefined {
    if (!value || !/^\d{1,5}$/u.test(value)) return undefined;
    const number = Number(value);
    return number >= minimum && number <= maximum ? number : undefined;
}

/**
 * 只有实际被正文引用的图片才解压、验证并保存。
 */
async function loadImage(path: string, context: ParseContext): Promise<void> {
    const item = context.manifest.get(path);
    if (!item || !imageMediaTypes.has(item.mediaType))
        throw new EpubImportError(`EPUB 图片未声明或类型不受支持：${path}`);
    if (context.resources.has(path)) return;
    let blob: Blob;
    if (item.mediaType === "image/svg+xml") {
        const document = await readXml(context.archive, path, "书内的 SVG 图片");
        const svg = sanitizeSvg(document.documentElement, path);
        blob = new Blob([new XMLSerializer().serializeToString(svg)], { type: item.mediaType });
    } else {
        blob = new Blob([await context.archive.read(path)], { type: item.mediaType });
    }
    await validateImage(blob, path);
    context.resources.set(path, { path, blob });
}

/**
 * SVG 只能作为图片显示，移除执行入口并拒绝无法封闭在图片内的依赖。
 */
function sanitizeSvg(element: Element, path: string): Element {
    if (element.localName !== "svg" || element.namespaceURI !== SVG_NAMESPACE)
        throw new EpubImportError(`EPUB SVG 图片已损坏：${path}`);
    const copy = element.cloneNode(true);
    if (!(copy instanceof Element)) throw new EpubImportError(`EPUB SVG 图片无效：${path}`);
    for (const node of [copy, ...Array.from(copy.getElementsByTagName("*"))]) {
        if (node.localName === "script") {
            node.remove();
            continue;
        }
        if (["foreignObject", "iframe", "object", "embed"].includes(node.localName))
            throw new EpubImportError(`EPUB SVG 包含不支持的嵌入内容：${path}`);
        for (const attribute of Array.from(node.attributes)) {
            if (attribute.localName.toLowerCase().startsWith("on")) node.removeAttributeNode(attribute);
            else if (
                (attribute.localName === "href" && !attribute.value.trim().startsWith("#")) ||
                /url\(\s*["']?\s*(?!#)[^\s"')]/iu.test(attribute.value)
            )
                throw new EpubImportError(`EPUB SVG 依赖外部资源，无法离线导入：${path}`);
        }
        if (node.localName === "style" && /@import|url\(\s*["']?\s*(?!#)[^\s"')]/iu.test(node.textContent))
            throw new EpubImportError(`EPUB SVG 样式依赖外部资源：${path}`);
    }
    return copy;
}

/**
 * 在写入前通过浏览器图片解码器验证资源，临时 URL 始终撤销。
 */
async function validateImage(blob: Blob, path: string): Promise<void> {
    const url = URL.createObjectURL(blob);
    try {
        const image = new Image();
        image.src = url;
        try {
            await image.decode();
        } catch (error) {
            throw new EpubImportError(`EPUB 图片已损坏或当前浏览器无法解码：${path}`, { cause: error });
        }
        if (image.naturalWidth === 0 || image.naturalHeight === 0)
            throw new EpubImportError(`EPUB 图片没有有效尺寸：${path}`);
    } finally {
        URL.revokeObjectURL(url);
    }
}

/**
 * 结构标记和空白本身不构成可阅读正文。判断行内混排时只考虑文字。
 */
function hasReadableContent(nodes: EpubNode[], includeImages = true): boolean {
    return nodes.some((node) => {
        if (node.type === "image") return includeImages;
        if (node.type === "text") return node.text.trim().length > 0;
        return hasReadableContent(node.children, includeImages);
    });
}
