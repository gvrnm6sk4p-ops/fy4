(() => {
  'use strict';

  const APP_VERSION = 3;
  const DB_NAME = 'novel-translator-v2';
  const DB_STORE = 'app';
  const DB_KEY = 'state';
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const DEFAULT_CHARACTERS = {
    characters: [],
    globalNotes: '保持人物称呼、人称、语气和关系在全书中一致。'
  };

  const DEFAULT_STATE = {
    version: APP_VERSION,
    book: null,
    currentChapter: 0,
    glossaryText: '小钩ハレ|ハレ|ハレさん=>小钩晴\nミレニアム=>千年\nシャーレ=>夏莱',
    charactersText: JSON.stringify(DEFAULT_CHARACTERS, null, 2),
    diagnostics: '尚无诊断信息。',
    archiveBuffer: null,
    settings: {
      apiKey: '',
      model: 'gemini-3.1-flash-lite',
      requestCharBudget: 9000,
      maxBatchParagraphs: 40,
      minRequestInterval: 13,
      retryCount: 2,
      maxQuotaWaits: 12,
      temperature: 0.15,
      maxParagraphChars: 1800,
      autoAnalyze: false,
      strictGlossary: true,
      integratedMemory: true,
      quotaAutoWait: true
    }
  };

  let state = structuredClone(DEFAULT_STATE);
  let run = { active: false, paused: false, stop: false };
  let saveTimer = null;
  let toastTimer = null;

  /* ------------------------------ 基础工具 ------------------------------ */

  function uid(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  }

  function escapeHtml(value = '') {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function cleanText(value = '') {
    return String(value)
      .replace(/\u00ad/g, '')
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\t\f\v]+/g, ' ')
      .replace(/[ \u3000]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function log(message) {
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const line = `[${stamp}] ${message}`;
    const box = $('runtimeLog');
    if (box) {
      box.textContent += `${box.textContent ? '\n' : ''}${line}`;
      box.scrollTop = box.scrollHeight;
    }
    console.log(line);
  }

  function toast(message, duration = 2600) {
    const element = $('toast');
    element.textContent = message;
    element.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => element.classList.remove('show'), duration);
  }

  function safeJsonParse(text, fallback = null) {
    try { return JSON.parse(text); } catch { return fallback; }
  }

  function download(name, content, type = 'text/plain;charset=utf-8') {
    const blob = content instanceof Blob ? content : new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制');
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
      toast('已复制');
    }
  }

  function normalisePath(path = '') {
    const raw = String(path).replaceAll('\\', '/').split('#')[0].split('?')[0];
    const parts = [];
    for (const part of raw.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
    }
    return parts.join('/');
  }

  function resolvePath(baseFile, relative) {
    if (!relative) return '';
    const base = normalisePath(baseFile);
    const folder = base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) : '';
    return normalisePath(`${folder}${String(relative).split('#')[0]}`);
  }

  function tryDecodeUri(value) {
    try { return decodeURIComponent(value); } catch { return value; }
  }

  function splitLongParagraph(text, maxChars = 1200) {
    const cleaned = cleanText(text);
    if (!cleaned) return [];
    if (cleaned.length <= maxChars) return [cleaned];

    const result = [];
    let remaining = cleaned;
    while (remaining.length > maxChars) {
      const minimum = Math.floor(maxChars * 0.55);
      const window = remaining.slice(0, maxChars + 120);
      let cut = -1;
      const boundaries = /[。！？!?…」』）】]\s*/g;
      let match;
      while ((match = boundaries.exec(window))) {
        const end = match.index + match[0].length;
        if (end >= minimum && end <= maxChars + 80) cut = end;
      }
      if (cut < minimum) {
        const newline = window.lastIndexOf('\n', maxChars);
        const comma = Math.max(window.lastIndexOf('，', maxChars), window.lastIndexOf('、', maxChars));
        cut = Math.max(newline, comma);
      }
      if (cut < minimum) cut = maxChars;
      result.push(cleanText(remaining.slice(0, cut)));
      remaining = cleanText(remaining.slice(cut));
    }
    if (remaining) result.push(remaining);
    return result.filter(Boolean);
  }

  function decodeArrayBuffer(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      return new TextDecoder('utf-8').decode(bytes.subarray(3));
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      const swapped = new Uint8Array(bytes.length - 2);
      for (let i = 2; i + 1 < bytes.length; i += 2) {
        swapped[i - 2] = bytes[i + 1];
        swapped[i - 1] = bytes[i];
      }
      return new TextDecoder('utf-16le').decode(swapped);
    }

    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      try { return new TextDecoder('shift-jis').decode(bytes); }
      catch { return new TextDecoder('utf-8').decode(bytes); }
    }
  }

  /* ------------------------------ IndexedDB ------------------------------ */

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(DB_STORE)) {
          request.result.createObjectStore(DB_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function loadState() {
    try {
      const db = await openDatabase();
      const saved = await new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const request = tx.objectStore(DB_STORE).get(DB_KEY);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      if (saved) {
        state = {
          ...structuredClone(DEFAULT_STATE),
          ...saved,
          settings: { ...DEFAULT_STATE.settings, ...(saved.settings || {}) }
        };
        // v2 会在 429 后递归拆分并保留低效默认值；升级时只迁移翻译参数，不动小说、译文和术语表。
        if (Number(saved.version || 0) < 3) {
          state.version = APP_VERSION;
          state.settings.model = 'gemini-3.1-flash-lite';
          state.settings.requestCharBudget = 9000;
          state.settings.maxBatchParagraphs = 40;
          state.settings.minRequestInterval = 13;
          state.settings.maxQuotaWaits = 12;
          state.settings.maxParagraphChars = 1800;
          state.settings.autoAnalyze = false;
          state.settings.strictGlossary = true;
          state.settings.integratedMemory = true;
          state.settings.quotaAutoWait = true;
        }
      }
    } catch (error) {
      log(`读取本地数据失败：${error.message}`);
    }
  }

  async function saveStateNow() {
    clearTimeout(saveTimer);
    try {
      const db = await openDatabase();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).put(state, DB_KEY);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch (error) {
      log(`保存失败：${error.message}`);
    }
  }

  function scheduleSave(delay = 350) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveStateNow, delay);
  }

  async function clearState() {
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).delete(DB_KEY);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  /* ------------------------------ ZIP 读取器 ------------------------------ */

  class BrowserZip {
    constructor(buffer) {
      this.buffer = buffer;
      this.view = new DataView(buffer);
      this.bytes = new Uint8Array(buffer);
      this.entries = new Map();
      this.aliases = new Map();
      this.parseCentralDirectory();
    }

    static async open(buffer) {
      return new BrowserZip(buffer);
    }

    readUint16(offset) { return this.view.getUint16(offset, true); }
    readUint32(offset) { return this.view.getUint32(offset, true); }

    decodeName(bytes, flags, extraBytes) {
      let name;
      try { name = new TextDecoder((flags & 0x0800) ? 'utf-8' : 'utf-8', { fatal: true }).decode(bytes); }
      catch { name = new TextDecoder('utf-8').decode(bytes); }

      // Info-ZIP Unicode Path extra field (0x7075)
      if (extraBytes) {
        const extra = new DataView(extraBytes.buffer, extraBytes.byteOffset, extraBytes.byteLength);
        let p = 0;
        while (p + 4 <= extra.byteLength) {
          const id = extra.getUint16(p, true);
          const size = extra.getUint16(p + 2, true);
          if (id === 0x7075 && size >= 5 && p + 4 + size <= extra.byteLength) {
            try {
              name = new TextDecoder('utf-8').decode(extraBytes.subarray(p + 9, p + 4 + size));
            } catch { /* ignore */ }
          }
          p += 4 + size;
        }
      }
      return normalisePath(name);
    }

    parseCentralDirectory() {
      const minOffset = Math.max(0, this.bytes.length - 65557);
      let eocd = -1;
      for (let i = this.bytes.length - 22; i >= minOffset; i--) {
        if (this.readUint32(i) === 0x06054b50) { eocd = i; break; }
      }
      if (eocd < 0) throw new Error('不是有效的 EPUB/ZIP：找不到中央目录');

      const totalEntries = this.readUint16(eocd + 10);
      const centralOffset = this.readUint32(eocd + 16);
      let offset = centralOffset;

      for (let i = 0; i < totalEntries; i++) {
        if (offset + 46 > this.bytes.length || this.readUint32(offset) !== 0x02014b50) {
          throw new Error(`EPUB ZIP 中央目录损坏（第 ${i + 1} 项）`);
        }
        const flags = this.readUint16(offset + 8);
        const method = this.readUint16(offset + 10);
        const compressedSize = this.readUint32(offset + 20);
        const uncompressedSize = this.readUint32(offset + 24);
        const nameLength = this.readUint16(offset + 28);
        const extraLength = this.readUint16(offset + 30);
        const commentLength = this.readUint16(offset + 32);
        const localOffset = this.readUint32(offset + 42);
        const nameBytes = this.bytes.subarray(offset + 46, offset + 46 + nameLength);
        const extraBytes = this.bytes.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength);
        const name = this.decodeName(nameBytes, flags, extraBytes);
        const entry = { name, flags, method, compressedSize, uncompressedSize, localOffset };
        this.entries.set(name, entry);
        this.registerAliases(name);
        offset += 46 + nameLength + extraLength + commentLength;
      }
    }

    registerAliases(name) {
      const variants = new Set([
        name,
        normalisePath(name),
        tryDecodeUri(name),
        normalisePath(tryDecodeUri(name))
      ]);
      for (const variant of variants) {
        this.aliases.set(variant.toLowerCase(), name);
      }
    }

    list() { return [...this.entries.keys()]; }

    find(path) {
      const variants = [path, normalisePath(path), tryDecodeUri(path), normalisePath(tryDecodeUri(path))];
      for (const variant of variants) {
        if (this.entries.has(variant)) return this.entries.get(variant);
        const actual = this.aliases.get(String(variant).toLowerCase());
        if (actual) return this.entries.get(actual);
      }
      return null;
    }

    async readBytes(path) {
      const entry = this.find(path);
      if (!entry) throw new Error(`EPUB 内找不到文件：${path}`);
      if (entry.uncompressedSize > 100 * 1024 * 1024) throw new Error(`文件过大，拒绝解压：${entry.name}`);

      const o = entry.localOffset;
      if (this.readUint32(o) !== 0x04034b50) throw new Error(`本地 ZIP 条目损坏：${entry.name}`);
      const nameLength = this.readUint16(o + 26);
      const extraLength = this.readUint16(o + 28);
      const dataStart = o + 30 + nameLength + extraLength;
      const compressed = this.bytes.slice(dataStart, dataStart + entry.compressedSize);

      if (entry.method === 0) return compressed;
      if (entry.method !== 8) throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}：${entry.name}`);
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('当前 Safari 不支持浏览器解压。请更新 iPadOS 后重试。');
      }

      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const result = new Uint8Array(await new Response(stream).arrayBuffer());
      return result;
    }

    async readText(path) {
      const bytes = await this.readBytes(path);
      return decodeArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    }
  }

  /* ------------------------------ EPUB 解析 ------------------------------ */

  function parseXml(text, label) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const error = doc.querySelector('parsererror');
    if (error) throw new Error(`${label} XML 解析失败：${cleanText(error.textContent).slice(0, 160)}`);
    return doc;
  }

  function byLocalName(root, localName) {
    return [...root.getElementsByTagName('*')].filter((node) => node.localName === localName);
  }

  function firstByLocalName(root, localName) {
    return byLocalName(root, localName)[0] || null;
  }

  function elementText(element) {
    return cleanText(element?.textContent || '');
  }

  function parseHtmlDocument(text) {
    let doc = new DOMParser().parseFromString(text, 'application/xhtml+xml');
    if (doc.querySelector('parsererror') || !doc.documentElement) {
      doc = new DOMParser().parseFromString(text, 'text/html');
    }
    return doc;
  }

  function extractTitleFromDocument(doc, fallback) {
    const candidates = [
      ...byLocalName(doc, 'h1'),
      ...byLocalName(doc, 'h2'),
      ...byLocalName(doc, 'h3'),
      ...byLocalName(doc, 'title')
    ];
    for (const node of candidates) {
      const text = elementText(node);
      if (text && text.length <= 160) return text;
    }
    return fallback;
  }

  function prepareDocumentForText(doc) {
    const removable = new Set(['script', 'style', 'nav', 'noscript', 'form', 'iframe', 'canvas', 'audio', 'video']);
    for (const node of [...doc.getElementsByTagName('*')]) {
      const name = (node.localName || '').toLowerCase();
      const style = (node.getAttribute('style') || '').replace(/\s/g, '').toLowerCase();
      if (
        removable.has(name) ||
        node.hasAttribute('hidden') ||
        node.getAttribute('aria-hidden') === 'true' ||
        style.includes('display:none') ||
        style.includes('visibility:hidden')
      ) {
        node.remove();
      }
    }
    for (const node of [...doc.getElementsByTagName('*')]) {
      const name = (node.localName || '').toLowerCase();
      if (name === 'rt' || name === 'rp') node.remove();
      if (name === 'br') node.replaceWith(doc.createTextNode('\n'));
    }
  }

  function splitElementText(text, maxChars) {
    const sections = cleanText(text)
      .split(/\n{2,}|\n(?=[「『（【〈《A-Za-z0-9一-龯ぁ-んァ-ヶ])/)
      .map(cleanText)
      .filter(Boolean);
    return sections.flatMap((section) => splitLongParagraph(section, maxChars));
  }

  function extractParagraphsFromHtml(html, maxChars = 1200, deep = false) {
    const doc = parseHtmlDocument(html);
    prepareDocumentForText(doc);

    const semantic = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'li', 'dt', 'dd', 'pre', 'figcaption']);
    const container = new Set(['div', 'section', 'article', 'main', 'aside', 'body']);
    const candidates = [];

    for (const node of [...doc.getElementsByTagName('*')]) {
      const name = (node.localName || '').toLowerCase();
      if (semantic.has(name) || name === 'text') {
        candidates.push(node);
        continue;
      }
      if (container.has(name)) {
        const hasUsefulDescendant = [...node.getElementsByTagName('*')].some((child) => {
          if (child === node) return false;
          const childName = (child.localName || '').toLowerCase();
          return semantic.has(childName) || childName === 'text' || (deep && container.has(childName) && cleanText(child.textContent).length > 0);
        });
        if (!hasUsefulDescendant) candidates.push(node);
      }
    }

    if (!candidates.length) {
      const body = firstByLocalName(doc, 'body') || doc.documentElement;
      if (body) candidates.push(body);
    }

    const result = [];
    const seen = new Set();
    for (const node of candidates) {
      const text = cleanText(node.textContent);
      if (!text) continue;
      for (const paragraph of splitElementText(text, maxChars)) {
        const key = paragraph.replace(/\s/g, '');
        if (!key || seen.has(key)) continue;
        // 排除常见纯目录/页码垃圾，但保留正常短句和对话。
        if (/^(目次|もくじ|CONTENTS?|戻る|次へ|前へ|\d{1,4})$/i.test(paragraph)) continue;
        seen.add(key);
        result.push(paragraph);
      }
    }

    // XML 结构极端异常时，退回到去标签文本。
    if (!result.length) {
      const fallback = cleanText((firstByLocalName(doc, 'body') || doc.documentElement)?.textContent || '');
      return splitElementText(fallback, maxChars);
    }
    return result;
  }

  function makeChapter(title, paragraphs, sourcePath = '') {
    return {
      id: uid('chapter'),
      title: cleanText(title) || '未命名章节',
      sourcePath,
      analysis: null,
      paragraphs: paragraphs.map((source, index) => ({
        id: uid('paragraph'),
        index,
        source,
        target: '',
        status: 'pending',
        error: ''
      }))
    };
  }

  function collectExistingTranslations(book) {
    const map = new Map();
    if (!book) return map;
    for (const chapter of book.chapters || []) {
      for (const paragraph of chapter.paragraphs || []) {
        if (!paragraph.target) continue;
        const key = paragraph.source;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push({ target: paragraph.target, status: paragraph.status, error: paragraph.error });
      }
    }
    return map;
  }

  function restoreMatchingTranslations(book, oldBook) {
    const map = collectExistingTranslations(oldBook);
    for (const chapter of book.chapters) {
      for (const paragraph of chapter.paragraphs) {
        const queue = map.get(paragraph.source);
        const old = queue?.shift();
        if (old) Object.assign(paragraph, old);
      }
    }
  }

  async function parseEpub(buffer, fileName, { deep = false } = {}) {
    const zip = await BrowserZip.open(buffer);
    const diagnostics = [];
    diagnostics.push(`文件：${fileName}`);
    diagnostics.push(`ZIP 条目：${zip.list().length}`);
    diagnostics.push(`解析模式：${deep ? '深度扫描' : '标准 spine'}`);

    const containerEntry = zip.find('META-INF/container.xml');
    if (!containerEntry) throw new Error('EPUB 缺少 META-INF/container.xml');
    const containerDoc = parseXml(await zip.readText(containerEntry.name), 'container.xml');
    const rootfile = firstByLocalName(containerDoc, 'rootfile');
    const opfPath = rootfile?.getAttribute('full-path');
    if (!opfPath) throw new Error('container.xml 中没有 OPF 路径');
    const opfEntry = zip.find(opfPath);
    if (!opfEntry) throw new Error(`找不到 OPF：${opfPath}`);
    diagnostics.push(`OPF：${opfEntry.name}`);

    const opfDoc = parseXml(await zip.readText(opfEntry.name), 'OPF');
    const titleNode = byLocalName(opfDoc, 'title').find((node) => elementText(node));
    const bookTitle = elementText(titleNode) || fileName.replace(/\.epub$/i, '');

    const manifest = new Map();
    for (const item of byLocalName(opfDoc, 'item')) {
      const id = item.getAttribute('id');
      const href = item.getAttribute('href');
      if (!id || !href) continue;
      manifest.set(id, {
        id,
        href,
        path: resolvePath(opfEntry.name, href),
        mediaType: item.getAttribute('media-type') || '',
        properties: item.getAttribute('properties') || ''
      });
    }
    diagnostics.push(`Manifest：${manifest.size} 项`);

    const titleMap = new Map();
    const navItem = [...manifest.values()].find((item) => item.properties.split(/\s+/).includes('nav'));
    if (navItem && zip.find(navItem.path)) {
      try {
        const navDoc = parseHtmlDocument(await zip.readText(navItem.path));
        for (const anchor of [...navDoc.querySelectorAll('a[href]')]) {
          const path = resolvePath(navItem.path, anchor.getAttribute('href'));
          const title = elementText(anchor);
          if (path && title) titleMap.set(normalisePath(path), title);
        }
        diagnostics.push(`NAV 标题：${titleMap.size} 项`);
      } catch (error) {
        diagnostics.push(`NAV 读取失败：${error.message}`);
      }
    }

    const spineElement = firstByLocalName(opfDoc, 'spine');
    const tocId = spineElement?.getAttribute('toc');
    const ncxItem = (tocId && manifest.get(tocId)) || [...manifest.values()].find((item) => /ncx/i.test(item.mediaType));
    if (ncxItem && zip.find(ncxItem.path)) {
      try {
        const ncxDoc = parseXml(await zip.readText(ncxItem.path), 'NCX');
        for (const point of byLocalName(ncxDoc, 'navPoint')) {
          const content = byLocalName(point, 'content')[0];
          const label = byLocalName(point, 'text')[0];
          const src = content?.getAttribute('src');
          const title = elementText(label);
          if (src && title) titleMap.set(resolvePath(ncxItem.path, src), title);
        }
        diagnostics.push(`NCX/NAV 合计标题：${titleMap.size} 项`);
      } catch (error) {
        diagnostics.push(`NCX 读取失败：${error.message}`);
      }
    }

    const spineIds = byLocalName(opfDoc, 'itemref').map((node) => node.getAttribute('idref')).filter(Boolean);
    diagnostics.push(`Spine：${spineIds.length} 项`);

    let readingItems = spineIds.map((id) => manifest.get(id)).filter(Boolean);
    const htmlItems = [...manifest.values()].filter((item) => /xhtml|html/i.test(item.mediaType) || /\.(xhtml?|html?)$/i.test(item.path));
    if (deep || !readingItems.length) {
      const existing = new Set(readingItems.map((item) => item.path));
      for (const item of htmlItems) if (!existing.has(item.path)) readingItems.push(item);
    }
    diagnostics.push(`候选正文文件：${readingItems.length}`);

    const chapters = [];
    const chapterContentSeen = new Set();
    let imageOnlyCount = 0;
    for (const item of readingItems) {
      const entry = zip.find(item.path);
      if (!entry) {
        diagnostics.push(`缺失：${item.path}`);
        continue;
      }
      try {
        const html = await zip.readText(entry.name);
        const paragraphs = extractParagraphsFromHtml(html, state.settings.maxParagraphChars, deep);
        const doc = parseHtmlDocument(html);
        const imageCount = byLocalName(doc, 'img').length + byLocalName(doc, 'image').length;
        if (!paragraphs.length && imageCount) imageOnlyCount++;
        diagnostics.push(`${paragraphs.length ? '正文' : '空白'}：${entry.name} → ${paragraphs.length} 段${imageCount ? `，${imageCount} 图` : ''}`);
        if (!paragraphs.length) continue;
        const contentKey = paragraphs.join('\n').slice(0, 10000);
        if (chapterContentSeen.has(contentKey)) {
          diagnostics.push(`跳过重复内容：${entry.name}`);
          continue;
        }
        chapterContentSeen.add(contentKey);
        const mappedTitle = titleMap.get(normalisePath(entry.name)) || titleMap.get(normalisePath(item.path));
        const fallbackName = tryDecodeUri(entry.name.split('/').pop().replace(/\.[^.]+$/, ''));
        const title = mappedTitle || extractTitleFromDocument(doc, fallbackName || `章节 ${chapters.length + 1}`);
        chapters.push(makeChapter(title, paragraphs, entry.name));
      } catch (error) {
        diagnostics.push(`失败：${entry.name} → ${error.message}`);
      }
    }

    if (!chapters.length) {
      const reason = imageOnlyCount
        ? '该 EPUB 的章节可能主要是图片或受到 DRM/加密保护，浏览器无法提取日文文字。'
        : '没有从 EPUB 中提取到正文。可尝试“深度解析”；仍失败时，该文件可能损坏、加密或采用特殊排版。';
      throw new Error(reason);
    }

    diagnostics.push(`结果：${chapters.length} 章，${chapters.reduce((sum, chapter) => sum + chapter.paragraphs.length, 0)} 段`);
    if (imageOnlyCount) diagnostics.push(`提示：发现 ${imageOnlyCount} 个疑似图片章节；图片文字无法直接翻译。`);

    return {
      book: {
        id: uid('book'),
        title: bookTitle,
        sourceType: 'epub',
        sourceName: fileName,
        importedAt: new Date().toISOString(),
        chapters
      },
      diagnostics: diagnostics.join('\n')
    };
  }

  function parseTxt(buffer, fileName) {
    const text = cleanText(decodeArrayBuffer(buffer));
    if (!text) throw new Error('TXT 文件没有可读取文字');
    const maxChars = state.settings.maxParagraphChars;
    const lines = text.split('\n');
    const headingPattern = /^(?:第[0-9〇一二三四五六七八九十百千万两]+[章节卷幕話话]|序章|终章|終章|プロローグ|エピローグ|Chapter\s+\d+|CHAPTER\s+\d+).{0,50}$/i;
    const chapters = [];
    let title = '正文';
    let bufferLines = [];

    const flush = () => {
      const body = cleanText(bufferLines.join('\n'));
      if (!body) return;
      let parts = body.split(/\n{2,}/).map(cleanText).filter(Boolean);
      if (parts.length === 1) parts = body.split('\n').map(cleanText).filter(Boolean);
      const paragraphs = parts.flatMap((part) => splitLongParagraph(part, maxChars));
      if (paragraphs.length) chapters.push(makeChapter(title, paragraphs, ''));
      bufferLines = [];
    };

    for (const line of lines) {
      const value = cleanText(line);
      if (value && headingPattern.test(value)) {
        flush();
        title = value;
      } else {
        bufferLines.push(line);
      }
    }
    flush();
    if (!chapters.length) chapters.push(makeChapter('正文', splitLongParagraph(text, maxChars), ''));

    return {
      book: {
        id: uid('book'),
        title: fileName.replace(/\.txt$/i, ''),
        sourceType: 'txt',
        sourceName: fileName,
        importedAt: new Date().toISOString(),
        chapters
      },
      diagnostics: `文件：${fileName}\n类型：TXT\n结果：${chapters.length} 章，${chapters.reduce((sum, chapter) => sum + chapter.paragraphs.length, 0)} 段`
    };
  }

  async function importNovel(file) {
    if (!file) return;
    log(`开始导入：${file.name}`);
    toast('正在解析文件…');
    const buffer = await file.arrayBuffer();
    let result;
    if (/\.epub$/i.test(file.name) || file.type === 'application/epub+zip') {
      result = await parseEpub(buffer, file.name, { deep: false });
      state.archiveBuffer = buffer;
    } else {
      result = parseTxt(buffer, file.name);
      state.archiveBuffer = null;
    }
    state.book = result.book;
    state.diagnostics = result.diagnostics;
    state.currentChapter = 0;
    await saveStateNow();
    renderAll();
    log(`导入完成：${state.book.chapters.length} 章，共 ${state.book.chapters.reduce((sum, chapter) => sum + chapter.paragraphs.length, 0)} 段`);
    toast('小说导入完成');
  }

  async function deepReparse() {
    if (!state.book || state.book.sourceType !== 'epub') return toast('当前不是 EPUB');
    if (!state.archiveBuffer) return toast('原 EPUB 数据已不存在，请重新选择 EPUB 文件');
    if (!confirm('将重新扫描 EPUB 全部 HTML/XHTML 文件。现有译文会按完全相同的原文尽量保留。继续吗？')) return;
    try {
      log('开始深度解析 EPUB…');
      const oldBook = state.book;
      const result = await parseEpub(state.archiveBuffer, oldBook.sourceName || 'novel.epub', { deep: true });
      restoreMatchingTranslations(result.book, oldBook);
      state.book = result.book;
      state.diagnostics = result.diagnostics;
      state.currentChapter = 0;
      await saveStateNow();
      renderAll();
      toast('深度解析完成');
      log('深度解析完成。');
    } catch (error) {
      log(`深度解析失败：${error.message}`);
      toast(`深度解析失败：${error.message}`, 5000);
    }
  }

  /* ------------------------------ 术语与人物 ------------------------------ */

  function toHiragana(text = '') {
    return String(text).replace(/[ァ-ヶ]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0x60));
  }

  function toKatakana(text = '') {
    return String(text).replace(/[ぁ-ゖ]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0x60));
  }

  function normaliseTerm(text = '') {
    return toHiragana(String(text).normalize('NFKC'))
      .replace(/[\s・･·._\-—–]/g, '')
      .toLowerCase();
  }

  function expandAliases(aliases) {
    const result = new Set();
    for (const alias of aliases) {
      const value = cleanText(alias);
      if (!value) continue;
      result.add(value);
      result.add(value.normalize('NFKC'));
      result.add(toHiragana(value));
      result.add(toKatakana(value));
      for (const honorific of ['さん', 'ちゃん', '君', 'くん', '様', 'さま', '先輩', '先生']) {
        if (!value.endsWith(honorific)) result.add(value + honorific);
      }
    }
    return [...result].filter(Boolean).sort((a, b) => b.length - a.length);
  }

  function parseGlossary(text = state.glossaryText) {
    const entries = [];
    for (const rawLine of String(text).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const match = line.match(/^(.*?)\s*(?:=>|＝|=|\t)\s*(.+)$/);
      if (!match) continue;
      const aliases = match[1].split('|').map((item) => item.trim()).filter(Boolean);
      const target = match[2].trim();
      if (!aliases.length || !target) continue;
      entries.push({ source: aliases[0], aliases: expandAliases(aliases), target });
    }
    return entries;
  }

  function textContainsAlias(text, entry) {
    const normalised = normaliseTerm(text);
    return entry.aliases.some((alias) => normalised.includes(normaliseTerm(alias)));
  }

  function relevantGlossary(text, limit = 120) {
    const all = parseGlossary();
    const relevant = all.filter((entry) => textContainsAlias(text, entry));
    const selected = relevant.length ? relevant : all.slice(0, Math.min(limit, all.length));
    return selected.slice(0, limit);
  }

  function glossaryPrompt(entries) {
    return entries.map((entry) => `${entry.aliases.slice(0, 8).join(' | ')} => ${entry.target}`).join('\n');
  }

  function deterministicGlossaryFix(source, translation) {
    let output = String(translation || '');
    const matched = parseGlossary().filter((entry) => textContainsAlias(source, entry));
    for (const entry of matched) {
      for (const alias of entry.aliases) output = output.split(alias).join(entry.target);
    }
    return { output: cleanText(output), missing: matched.filter((entry) => !output.includes(entry.target)) };
  }

  function getCharacterDatabase() {
    return safeJsonParse(state.charactersText, structuredClone(DEFAULT_CHARACTERS)) || structuredClone(DEFAULT_CHARACTERS);
  }

  function characterContext(text) {
    const db = getCharacterDatabase();
    if (!Array.isArray(db.characters)) return state.charactersText.slice(0, 12000);
    const matching = db.characters.filter((character) => {
      const names = [character.name, character.originalName, ...(Array.isArray(character.aliases) ? character.aliases : [])].filter(Boolean);
      return names.some((name) => String(text).includes(name));
    });
    return JSON.stringify({ characters: matching.length ? matching : db.characters.slice(0, 12), globalNotes: db.globalNotes || '' }, null, 2).slice(0, 16000);
  }

  function mergeCharacters(newCharacters) {
    if (!Array.isArray(newCharacters) || !newCharacters.length) return;
    const db = getCharacterDatabase();
    if (!Array.isArray(db.characters)) db.characters = [];
    for (const incoming of newCharacters) {
      if (!incoming || (!incoming.name && !incoming.originalName)) continue;
      const index = db.characters.findIndex((existing) =>
        (incoming.name && existing.name === incoming.name) ||
        (incoming.originalName && existing.originalName === incoming.originalName)
      );
      if (index < 0) {
        db.characters.push(incoming);
        continue;
      }
      const existing = db.characters[index];
      const merged = { ...existing };
      for (const [key, value] of Object.entries(incoming)) {
        if (value == null || value === '' || (Array.isArray(value) && !value.length)) continue;
        if (Array.isArray(value)) merged[key] = [...new Set([...(Array.isArray(existing[key]) ? existing[key] : []), ...value])];
        else merged[key] = value;
      }
      db.characters[index] = merged;
    }
    state.charactersText = JSON.stringify(db, null, 2);
    $('charactersInput').value = state.charactersText;
    scheduleSave();
  }

  /* ------------------------------ Gemini API ------------------------------ */

  class GeminiApiError extends Error {
    constructor(message, { status = 0, retryAfterMs = 0, payload = null } = {}) {
      super(message);
      this.name = 'GeminiApiError';
      this.status = status;
      this.retryAfterMs = retryAfterMs;
      this.payload = payload;
    }
  }

  let apiSerial = Promise.resolve();
  let lastApiRequestAt = 0;

  function readSettingsFromUI() {
    state.settings.apiKey = $('apiKeyInput').value.trim();
    state.settings.model = $('modelSelect').value.trim() || 'gemini-3.1-flash-lite';
    state.settings.requestCharBudget = Math.max(1500, Math.min(24000, Number($('charBudgetInput').value) || 9000));
    state.settings.maxBatchParagraphs = Math.max(1, Math.min(100, Number($('maxBatchParagraphsInput').value) || 40));
    state.settings.minRequestInterval = Math.max(1, Math.min(120, Number($('intervalInput').value) || 13));
    state.settings.retryCount = Math.max(0, Math.min(5, Number($('retryInput').value) || 0));
    state.settings.maxQuotaWaits = Math.max(0, Math.min(60, Number($('quotaWaitsInput').value) || 0));
    state.settings.temperature = Math.max(0, Math.min(1, Number($('temperatureInput').value) || 0.15));
    state.settings.maxParagraphChars = Math.max(400, Math.min(5000, Number($('maxParagraphInput').value) || 1800));
    state.settings.autoAnalyze = $('autoAnalyzeInput').checked;
    state.settings.strictGlossary = $('strictGlossaryInput').checked;
    state.settings.integratedMemory = $('integratedMemoryInput').checked;
    state.settings.quotaAutoWait = $('quotaAutoWaitInput').checked;
  }

  function modelId(value) {
    return String(value || '').replace(/^models\//, '');
  }

  async function refreshModels() {
    readSettingsFromUI();
    if (!state.settings.apiKey) throw new Error('请先填写 API Key');
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', {
      headers: { 'x-goog-api-key': state.settings.apiKey }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error?.message || `${response.status} ${response.statusText}`);
    const models = (payload.models || [])
      .filter((model) => (model.supportedGenerationMethods || []).includes('generateContent'))
      .map((model) => modelId(model.name))
      .filter((name) => /gemini/i.test(name) && !/image|tts|audio|live|embedding|aqa/i.test(name));
    const preferred = ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];
    models.sort((a, b) => {
      const ai = preferred.indexOf(a), bi = preferred.indexOf(b);
      if (ai >= 0 || bi >= 0) return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
      return b.localeCompare(a);
    });
    const select = $('modelSelect');
    const current = modelId(state.settings.model);
    select.innerHTML = '';
    for (const name of models) {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      select.appendChild(option);
    }
    if (models.includes(current)) select.value = current;
    else if (models.includes('gemini-3.1-flash-lite')) select.value = 'gemini-3.1-flash-lite';
    else if (models.length) select.value = models[0];
    if (select.value) state.settings.model = select.value;
    scheduleSave();
    return models;
  }

  function extractGeminiText(payload) {
    const text = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') || '';
    if (text.trim()) return text.trim();
    const reason = payload?.promptFeedback?.blockReason || payload?.candidates?.[0]?.finishReason || '无文本返回';
    throw new Error(`模型没有返回正文：${reason}`);
  }

  function parseDurationMs(value) {
    const text = String(value || '').trim();
    const match = text.match(/([\d.]+)\s*(ms|s|m|h)/i);
    if (!match) return 0;
    const number = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(number)) return 0;
    return Math.round(number * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[unit] || 1));
  }

  function retryAfterFromResponse(response, payload) {
    const header = response.headers.get('retry-after');
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
      const timestamp = Date.parse(header);
      if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
    }
    for (const detail of payload?.error?.details || []) {
      const delay = parseDurationMs(detail?.retryDelay || detail?.metadata?.retryDelay);
      if (delay) return delay;
    }
    return parseDurationMs(payload?.error?.message);
  }

  function isQuotaError(error) {
    return error instanceof GeminiApiError && error.status === 429;
  }

  async function waitPausable(ms, label = '') {
    let remaining = Math.max(0, ms);
    if (remaining >= 1000 && label) log(`${label}：约 ${Math.ceil(remaining / 1000)} 秒`);
    while (remaining > 0) {
      if (run.stop) throw new Error('翻译已停止');
      if (run.paused) {
        await sleep(350);
        continue;
      }
      const step = Math.min(1000, remaining);
      await sleep(step);
      remaining -= step;
    }
  }

  async function waitForRateSlot() {
    const interval = Math.max(1000, Number(state.settings.minRequestInterval || 13) * 1000);
    const wait = Math.max(0, lastApiRequestAt + interval - Date.now());
    if (wait > 0) await waitPausable(wait, '免费额度节流等待');
    lastApiRequestAt = Date.now();
  }

  async function withApiSerial(task) {
    let release;
    const previous = apiSerial;
    apiSerial = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await task(); }
    finally { release(); }
  }

  function shouldRetryNetwork(error) {
    if (error instanceof GeminiApiError) return [408, 500, 502, 503, 504].includes(error.status);
    return error?.name === 'AbortError' || error instanceof TypeError;
  }

  async function callGemini(prompt, { json = false, maxOutputTokens = 8192, temperature = null } = {}) {
    return withApiSerial(async () => {
      readSettingsFromUI();
      const { apiKey, retryCount, quotaAutoWait, maxQuotaWaits } = state.settings;
      const model = modelId(state.settings.model);
      if (!apiKey) throw new Error('请先在“设置”中填写 Gemini API Key');
      if (!model) throw new Error('请选择模型');

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const generationConfig = {
        temperature: temperature ?? state.settings.temperature,
        maxOutputTokens: Math.max(64, Math.min(65536, Math.round(maxOutputTokens)))
      };
      if (json) generationConfig.responseMimeType = 'application/json';
      if (/^gemini-3(?:\.|-)/i.test(model)) generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
      else if (/^gemini-2\.5-flash$/i.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };

      const body = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig
      };

      let normalAttempt = 0;
      let quotaWaitCount = 0;
      while (true) {
        await waitForRateSlot();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 180000);
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify(body),
            signal: controller.signal
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) {
            let message = payload?.error?.message || `${response.status} ${response.statusText}`;
            if (response.status === 400 && /model|not found|unsupported/i.test(message)) message += '。请在设置中点击“刷新模型”。';
            if (response.status === 401 || response.status === 403) message += '。请检查 API Key；某些地区可能无法使用 Gemini API。';
            const error = new GeminiApiError(message, {
              status: response.status,
              retryAfterMs: retryAfterFromResponse(response, payload),
              payload
            });
            if (isQuotaError(error) && quotaAutoWait && quotaWaitCount < maxQuotaWaits) {
              quotaWaitCount += 1;
              const safeMinimum = Math.max(1000, Number(state.settings.minRequestInterval || 13) * 1000);
              const wait = Math.max(error.retryAfterMs || 0, safeMinimum) + 500;
              log(`触发 429 配额限制；不拆分、不追加请求。第 ${quotaWaitCount}/${maxQuotaWaits} 次等待后重试。`);
              toast(`达到请求频率限制，自动等待 ${Math.ceil(wait / 1000)} 秒`, 4000);
              await waitPausable(wait, '配额恢复等待');
              continue;
            }
            throw error;
          }
          return extractGeminiText(payload);
        } catch (error) {
          const converted = error?.name === 'AbortError'
            ? new GeminiApiError('请求超过 180 秒，已超时', { status: 408 })
            : error;
          if (isQuotaError(converted)) throw converted;
          if (shouldRetryNetwork(converted) && normalAttempt < retryCount) {
            normalAttempt += 1;
            const wait = Math.min(30000, 1500 * (2 ** (normalAttempt - 1)));
            log(`网络或服务错误，第 ${normalAttempt}/${retryCount} 次重试：${converted.message}`);
            await waitPausable(wait, '普通错误重试等待');
            continue;
          }
          throw converted;
        } finally {
          clearTimeout(timeout);
        }
      }
    });
  }

  function parseModelJson(text) {
    const raw = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const starts = [raw.indexOf('{'), raw.indexOf('[')].filter((value) => value >= 0);
    const start = starts.length ? Math.min(...starts) : 0;
    const objectEnd = raw.lastIndexOf('}');
    const arrayEnd = raw.lastIndexOf(']');
    const end = Math.max(objectEnd, arrayEnd);
    const slice = end >= start ? raw.slice(start, end + 1) : raw;
    try { return JSON.parse(slice); }
    catch {
      const repaired = slice.replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(repaired);
    }
  }

  /* ------------------------------ 章节分析 ------------------------------ */

  function chapterSample(chapter, maxChars = 22000) {
    const paragraphs = chapter.paragraphs.map((p) => p.source);
    const all = paragraphs.join('\n\n');
    if (all.length <= maxChars) return all;
    const part = Math.floor(maxChars / 3);
    const middleStart = Math.max(0, Math.floor(all.length / 2 - part / 2));
    return `${all.slice(0, part)}\n\n【中段节选】\n${all.slice(middleStart, middleStart + part)}\n\n【末段节选】\n${all.slice(-part)}`;
  }

  async function analyzeChapter(chapter = currentChapter(), force = false) {
    if (!chapter) throw new Error('尚未导入小说');
    if (chapter.analysis && !force) return chapter.analysis;
    const source = chapterSample(chapter);
    const glossary = glossaryPrompt(relevantGlossary(source, 100));
    const prompt = `你是日文轻小说翻译项目的章节分析器。只根据原文分析，不虚构信息。\n\n章节：${chapter.title}\n\n术语表（固定译名）：\n${glossary || '无'}\n\n已有全书人物数据库：\n${state.charactersText.slice(0, 18000)}\n\n请输出严格 JSON，不要代码块：\n{\n  "chapterSummary":"本章剧情摘要",\n  "events":["事件1"],\n  "atmosphere":"情绪与氛围",\n  "characters":[{\n    "name":"固定中文名",\n    "originalName":"日文名",\n    "aliases":[],\n    "identity":"身份",\n    "personality":"性格",\n    "speakingStyle":"说话方式和常用语气",\n    "relationships":["与其他角色的关系"],\n    "protagonistAddress":"对主人公的称呼"\n  }],\n  "translationNotes":["人称、称呼、伏笔或语气注意事项"]\n}\n\n日文原文：\n${source}`;

    log(`分析章节：${chapter.title}`);
    const text = await callGemini(prompt, { json: true, maxOutputTokens: 8192, temperature: 0.1 });
    const data = parseModelJson(text);
    chapter.analysis = {
      chapterSummary: String(data.chapterSummary || ''),
      events: Array.isArray(data.events) ? data.events : [],
      atmosphere: String(data.atmosphere || ''),
      characters: Array.isArray(data.characters) ? data.characters : [],
      translationNotes: Array.isArray(data.translationNotes) ? data.translationNotes : []
    };
    mergeCharacters(chapter.analysis.characters);
    await saveStateNow();
    renderAnalysis();
    return chapter.analysis;
  }

  /* ------------------------------ 翻译 ------------------------------ */

  function currentChapter() {
    return state.book?.chapters?.[state.currentChapter] || null;
  }

  function contextBefore(chapter, index, count = 20) {
    const text = chapter.paragraphs
      .slice(Math.max(0, index - count), index)
      .filter((paragraph) => paragraph.target)
      .map((paragraph, offset) => `[前文${offset + 1}] ${paragraph.target}`)
      .join('\n');
    return text.length > 10000 ? text.slice(-10000) : text;
  }

  function contextAfter(chapter, lastIndex, count = 3) {
    return chapter.paragraphs
      .slice(lastIndex + 1, lastIndex + 1 + count)
      .map((paragraph, offset) => `[后文${offset + 1}] ${paragraph.source}`)
      .join('\n');
  }

  function selectNextBatch(chapter, pending) {
    const budget = Math.max(1500, Number(state.settings.requestCharBudget || 9000));
    const maxParagraphs = Math.max(1, Number(state.settings.maxBatchParagraphs || 40));
    const indices = [];
    let chars = 0;
    while (pending.length && indices.length < maxParagraphs) {
      const index = pending[0];
      const length = chapter.paragraphs[index].source.length;
      if (indices.length && chars + length > budget) break;
      indices.push(pending.shift());
      chars += length;
    }
    if (!indices.length && pending.length) indices.push(pending.shift());
    return indices;
  }

  function buildProtectedBatch(chapter, indices) {
    const originalItems = indices.map((index) => ({
      id: String(chapter.paragraphs[index].id),
      index: index + 1,
      source: chapter.paragraphs[index].source
    }));
    const combined = originalItems.map((item) => item.source).join('\n');
    const entries = relevantGlossary(combined, 300);
    const aliasRecords = [];
    entries.forEach((entry, entryIndex) => {
      for (const alias of entry.aliases) {
        if (alias) aliasRecords.push({ alias, entry, entryIndex });
      }
    });
    aliasRecords.sort((a, b) => b.alias.length - a.alias.length);

    const placeholders = new Map();
    function placeholderFor(entry, entryIndex) {
      if (!placeholders.has(entry)) {
        placeholders.set(entry, {
          token: `⟦TERM_${String(entryIndex + 1).padStart(4, '0')}⟧`,
          target: entry.target,
          source: entry.source,
          matched: false
        });
      }
      return placeholders.get(entry);
    }

    const items = originalItems.map((item) => {
      let protectedSource = item.source;
      const usedTokens = new Set();
      for (const record of aliasRecords) {
        if (!protectedSource.includes(record.alias)) continue;
        const info = placeholderFor(record.entry, record.entryIndex);
        protectedSource = protectedSource.split(record.alias).join(info.token);
        info.matched = true;
        usedTokens.add(info.token);
      }
      return { ...item, source: protectedSource, usedTokens: [...usedTokens] };
    });

    return {
      items,
      originalItems,
      terms: [...placeholders.values()].filter((item) => item.matched)
    };
  }

  function restoreProtectedTerms(text, terms) {
    let output = String(text || '');
    const missing = [];
    for (const term of terms) {
      const number = term.token.match(/\d+/)?.[0] || '';
      const flexible = new RegExp(`(?:⟦|\\[\\[|【)\\s*TERM[_\\s-]*${number}\\s*(?:⟧|\\]\\]|】)`, 'gi');
      output = output.split(term.token).join(term.target).replace(flexible, term.target);
      if (!output.includes(term.target)) missing.push(term);
    }
    output = output.replace(/⟦\s*TERM[_\s-]*\d+\s*⟧/gi, '');
    return { output: cleanText(output), missing };
  }

  function updateChapterMemory(chapter, memory) {
    if (!memory || typeof memory !== 'object') return;
    const existing = chapter.analysis || { chapterSummary: '', events: [], atmosphere: '', characters: [], translationNotes: [] };
    const characterMap = new Map();
    for (const character of [...(existing.characters || []), ...(Array.isArray(memory.characters) ? memory.characters : [])]) {
      if (!character) continue;
      const key = character.name || character.originalName || JSON.stringify(character);
      characterMap.set(key, { ...(characterMap.get(key) || {}), ...character });
    }
    chapter.analysis = {
      chapterSummary: String(memory.updatedSummary || memory.chapterSummary || existing.chapterSummary || ''),
      events: [...new Set([...(existing.events || []), ...(Array.isArray(memory.events) ? memory.events : [])])].slice(-30),
      atmosphere: String(memory.atmosphere || existing.atmosphere || ''),
      characters: [...characterMap.values()],
      translationNotes: [...new Set([...(existing.translationNotes || []), ...(Array.isArray(memory.translationNotes) ? memory.translationNotes : [])])].slice(-30)
    };
    mergeCharacters(memory.characters || []);
  }

  function buildTranslationPrompt(chapter, indices, protectedBatch) {
    const first = indices[0];
    const last = indices[indices.length - 1];
    const originalCombined = protectedBatch.originalItems.map((item) => item.source).join('\n');
    const analysis = chapter.analysis || {};
    const termGuide = protectedBatch.terms.length
      ? protectedBatch.terms.map((term) => `${term.token} => ${term.target}`).join('\n')
      : '无';
    const memoryRequest = state.settings.integratedMemory
      ? `\n【同时更新记忆】\n在同一次响应中，根据既有摘要和本批内容，返回截至本批结束的简短累计摘要、氛围、人物增量和翻译注意。不要为此省略译文。`
      : '';
    const memorySchema = state.settings.integratedMemory
      ? `,"memory":{"updatedSummary":"截至本批的累计摘要，600字内","events":["关键事件"],"atmosphere":"氛围","characters":[{"name":"固定中文名","originalName":"日文名","aliases":[],"identity":"身份","personality":"性格","speakingStyle":"说话方式","relationships":[],"protagonistAddress":"对主人公称呼"}],"translationNotes":["注意事项"]}`
      : '';

    return `你是专业日文轻小说译者。一次处理整批段落，在内部完成初译与二次复核，但只输出最终 JSON。\n\n【硬性规则】\n1. 中文自然流畅，符合轻小说阅读习惯；可以调整语序并补充中文必要主语。\n2. 不改变剧情，不增加原文没有的信息，不漏译。\n3. 保持第一、第二、第三人称、角色称呼和语气一致。\n4. 每个输入 id 必须且只能返回一次，不得合并或拆分段落。\n5. 形如 ⟦TERM_0001⟧ 的术语占位符必须原样复制到对应译文中，不得翻译、删除、改写或拆开；程序随后会在本地替换成固定译名。\n6. 输出前在内部检查术语占位符、人称、语气、漏译和增译。\n\n【章节】\n${chapter.title}\n\n【既有章节累计摘要】\n${analysis.chapterSummary || '无；根据当前批次逐步建立。'}\n\n【术语占位说明】\n${termGuide}\n说明仅用于理解人物与专名；译文中仍应原样保留占位符，由程序本地恢复。\n\n【人物数据库（仅相关部分）】\n${characterContext(originalCombined)}\n\n【前20段已译内容】\n${contextBefore(chapter, first) || '无'}\n\n【后3段日文原文】\n${contextAfter(chapter, last) || '无'}${memoryRequest}\n\n【待翻译段落】\n${JSON.stringify(protectedBatch.items.map(({ id, index, source }) => ({ id, index, source })), null, 2)}\n\n只输出合法 JSON，不要解释，不要 Markdown：\n{"translations":[{"id":"输入id","text":"中文译文"}]${memorySchema}}`;
  }

  function isSplittableTranslationError(error) {
    if (isQuotaError(error)) return false;
    if (error instanceof GeminiApiError) {
      return [400, 413].includes(error.status) && /token|length|size|too large|too long|invalid argument|output/i.test(error.message);
    }
    return /JSON|translations|没有返回第|没有 translations|Unexpected end|unterminated|模型没有返回正文/i.test(error?.message || '');
  }

  async function translateSingleFallback(chapter, index) {
    const protectedBatch = buildProtectedBatch(chapter, [index]);
    const item = protectedBatch.items[0];
    const prompt = `将下面的日文轻小说段落翻译成自然流畅的中文。保持人称、称呼与语气；不漏译、不增译。形如 ⟦TERM_0001⟧ 的标记必须原样保留。只返回译文，不要解释。\n\n前文：\n${contextBefore(chapter, index) || '无'}\n\n后文：\n${contextAfter(chapter, index) || '无'}\n\n原文：\n${item.source}`;
    let translation = cleanText(await callGemini(prompt, { maxOutputTokens: Math.max(2048, item.source.length * 3) }));
    const restored = restoreProtectedTerms(translation, protectedBatch.terms.filter((term) => item.usedTokens.includes(term.token)));
    translation = restored.output;
    const deterministic = deterministicGlossaryFix(chapter.paragraphs[index].source, translation);
    return {
      translation: deterministic.output,
      warning: restored.missing.length ? `术语占位符未返回：${restored.missing.map((term) => term.target).join('、')}` : ''
    };
  }

  async function translateBatch(chapter, indices) {
    for (const index of indices) {
      chapter.paragraphs[index].status = 'working';
      chapter.paragraphs[index].error = '';
    }
    renderParagraphs();

    const protectedBatch = buildProtectedBatch(chapter, indices);
    const totalSourceChars = protectedBatch.items.reduce((sum, item) => sum + item.source.length, 0);
    log(`发送 1 个翻译请求：${indices.length} 段，约 ${totalSourceChars} 个日文字符。`);

    try {
      const output = await callGemini(buildTranslationPrompt(chapter, indices, protectedBatch), {
        json: true,
        maxOutputTokens: Math.max(8192, Math.min(60000, totalSourceChars * 3.2))
      });
      const parsed = parseModelJson(output);
      const translations = Array.isArray(parsed) ? parsed : parsed.translations;
      if (!Array.isArray(translations)) throw new Error('模型 JSON 中没有 translations 数组');
      const map = new Map(translations.map((item) => [String(item.id), cleanText(item.text || item.translation || '')]));
      const missingIndices = [];

      for (const index of indices) {
        const paragraph = chapter.paragraphs[index];
        let translation = map.get(String(paragraph.id));
        if (!translation) {
          missingIndices.push(index);
          paragraph.status = 'pending';
          continue;
        }
        if (state.settings.strictGlossary) {
          const protectedItem = protectedBatch.items.find((item) => item.id === String(paragraph.id));
          const applicableTerms = protectedBatch.terms.filter((term) => protectedItem?.usedTokens.includes(term.token));
          const restored = restoreProtectedTerms(translation, applicableTerms);
          translation = restored.output;
          const deterministic = deterministicGlossaryFix(paragraph.source, translation);
          translation = deterministic.output;
          const warnings = [];
          if (restored.missing.length) warnings.push(`占位符缺失：${restored.missing.map((term) => term.target).join('、')}`);
          if (deterministic.missing.length) warnings.push(`固定译名未出现：${deterministic.missing.map((entry) => entry.target).join('、')}`);
          paragraph.error = warnings.join('；');
        }
        paragraph.target = cleanText(translation);
        paragraph.status = 'done';
      }

      if (state.settings.integratedMemory && parsed?.memory) updateChapterMemory(chapter, parsed.memory);

      if (missingIndices.length) {
        if (missingIndices.length === indices.length) throw new Error('模型没有返回本批任何段落');
        log(`本批有 ${missingIndices.length} 段缺失，仅重试缺失段落。`);
        await translateBatch(chapter, missingIndices);
      }
    } catch (error) {
      for (const index of indices) {
        if (!chapter.paragraphs[index].target) chapter.paragraphs[index].status = 'pending';
      }
      if (isQuotaError(error)) {
        log(`配额仍未恢复，停止发送新请求：${error.message}`);
        throw error;
      }
      if (indices.length > 1 && isSplittableTranslationError(error)) {
        log(`响应过长或格式损坏；只在此情况下拆分批次：${error.message}`);
        const middle = Math.ceil(indices.length / 2);
        await translateBatch(chapter, indices.slice(0, middle));
        await translateBatch(chapter, indices.slice(middle));
        return;
      }
      if (indices.length === 1) {
        const index = indices[0];
        const paragraph = chapter.paragraphs[index];
        try {
          const result = await translateSingleFallback(chapter, index);
          paragraph.target = result.translation;
          paragraph.status = 'done';
          paragraph.error = result.warning;
        } catch (singleError) {
          paragraph.status = isQuotaError(singleError) ? 'pending' : 'error';
          paragraph.error = singleError.message;
          if (isQuotaError(singleError)) throw singleError;
          log(`第 ${index + 1} 段翻译失败：${singleError.message}`);
        }
      } else {
        throw error;
      }
    }

    await saveStateNow();
    renderParagraphs();
    renderProgress();
    renderAnalysis();
  }

  async function retranslateParagraph(index) {
    const chapter = currentChapter();
    if (!chapter) return;
    try {
      await translateBatch(chapter, [index]);
      toast('本段已重新翻译');
    } catch (error) {
      toast(`重译失败：${error.message}`, 5000);
    }
  }

  async function startTranslation() {
    if (!state.book) return toast('请先导入 EPUB 或 TXT');
    readSettingsFromUI();
    if (!state.settings.apiKey) {
      switchPanel('settings');
      return toast('请先填写 API Key');
    }

    if (run.active && run.paused) {
      run.paused = false;
      renderRunButtons();
      renderProgress();
      toast('继续翻译');
      return;
    }
    if (run.active) return;

    run = { active: true, paused: false, stop: false };
    renderRunButtons();
    renderProgress();
    log(`从第 ${state.currentChapter + 1} 章开始高效翻译。当前策略：每次约 ${state.settings.requestCharBudget} 字符，间隔至少 ${state.settings.minRequestInterval} 秒。`);

    try {
      for (let chapterIndex = state.currentChapter; chapterIndex < state.book.chapters.length; chapterIndex++) {
        state.currentChapter = chapterIndex;
        const chapter = currentChapter();
        renderAll();

        while (run.paused && !run.stop) await sleep(350);
        if (run.stop) break;

        if (state.settings.autoAnalyze && !chapter.analysis) {
          try { await analyzeChapter(chapter); }
          catch (error) {
            if (isQuotaError(error)) throw error;
            log(`章节分析失败，继续翻译：${error.message}`);
          }
        }

        const pending = chapter.paragraphs
          .map((paragraph, index) => ({ paragraph, index }))
          .filter(({ paragraph }) => !paragraph.target.trim())
          .map(({ index }) => index);

        while (pending.length && !run.stop) {
          while (run.paused && !run.stop) await sleep(350);
          if (run.stop) break;
          const batch = selectNextBatch(chapter, pending);
          await translateBatch(chapter, batch);
        }
      }
      if (!run.stop) toast('翻译流程已完成');
    } catch (error) {
      if (isQuotaError(error)) {
        log('已安全停止。已完成译文均已保存；稍后再次点击“开始翻译”会从未译段落继续。');
        toast('配额尚未恢复，已保存并停止；稍后继续即可', 6500);
      } else {
        log(`翻译中断：${error.message}`);
        toast(`翻译中断：${error.message}`, 5000);
      }
    } finally {
      run.active = false;
      run.paused = false;
      renderRunButtons();
      renderProgress();
      await saveStateNow();
    }
  }

  /* ------------------------------ 界面渲染 ------------------------------ */

  function switchPanel(name) {
    document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === `panel-${name}`));
    document.querySelectorAll('#nav button').forEach((button) => button.classList.toggle('active', button.dataset.panel === name));
    if (name === 'analysis') renderAnalysis();
    if (name === 'reader') renderReader();
    if (name === 'diagnostics') renderDiagnostics();
  }

  function renderBookTitle() {
    $('bookTitle').textContent = state.book ? `${state.book.title} · ${state.book.chapters.length} 章` : '尚未导入小说';
  }

  function renderChapterSelect() {
    const select = $('chapterSelect');
    select.innerHTML = '';
    if (!state.book) {
      select.disabled = true;
      select.innerHTML = '<option>尚未导入</option>';
      return;
    }
    select.disabled = false;
    state.book.chapters.forEach((chapter, index) => {
      const completed = chapter.paragraphs.filter((paragraph) => paragraph.target.trim()).length;
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = `${index + 1}. ${chapter.title}（${completed}/${chapter.paragraphs.length}）`;
      option.selected = index === state.currentChapter;
      select.appendChild(option);
    });
  }

  function renderParagraphs() {
    const container = $('paragraphList');
    const chapter = currentChapter();
    if (!chapter) {
      container.innerHTML = '<div class="empty">导入 EPUB 或 TXT 后，正文会显示在这里。</div>';
      return;
    }
    if (!chapter.paragraphs.length) {
      container.innerHTML = '<div class="empty">本章没有提取到正文。请打开“导入诊断”，或点击“重新深度解析 EPUB”。</div>';
      return;
    }

    container.innerHTML = chapter.paragraphs.map((paragraph, index) => `
      <div class="paragraph-row" data-index="${index}">
        <div class="paragraph-cell source"><span class="paragraph-number">${index + 1}</span>${escapeHtml(paragraph.source)}</div>
        <div class="paragraph-cell target">
          <textarea class="translation-editor" data-index="${index}" placeholder="尚未翻译">${escapeHtml(paragraph.target)}</textarea>
          ${paragraph.error ? `<div class="small" style="color:var(--danger);margin-top:6px">${escapeHtml(paragraph.error)}</div>` : ''}
        </div>
        <div class="paragraph-actions">
          <span class="badge ${paragraph.status === 'done' ? 'done' : paragraph.status === 'error' ? 'error' : ''}">${paragraph.status === 'working' ? '翻译中' : paragraph.status === 'done' ? '已完成' : paragraph.status === 'error' ? '失败' : '待翻译'}</span>
          <button class="button small retranslate" data-index="${index}">重译本段</button>
        </div>
      </div>`).join('');
  }

  function renderProgress() {
    if (!state.book) {
      $('progressBar').style.width = '0%';
      $('progressText').textContent = '等待导入小说';
      return;
    }
    const paragraphs = state.book.chapters.flatMap((chapter) => chapter.paragraphs);
    const complete = paragraphs.filter((paragraph) => paragraph.target.trim()).length;
    const percent = paragraphs.length ? Math.round(complete / paragraphs.length * 100) : 0;
    const chapter = currentChapter();
    const chapterComplete = chapter ? chapter.paragraphs.filter((paragraph) => paragraph.target.trim()).length : 0;
    $('progressBar').style.width = `${percent}%`;
    $('progressText').textContent = `全书 ${complete}/${paragraphs.length}（${percent}%） · 本章 ${chapterComplete}/${chapter?.paragraphs.length || 0}${run.paused ? ' · 已暂停' : run.active ? ' · 翻译中' : ''}`;
  }

  function renderAnalysis() {
    const analysis = currentChapter()?.analysis;
    const output = $('analysisOutput');
    if (!analysis) {
      output.className = 'card-body analysis-output muted';
      output.textContent = '尚未生成章节分析。';
      return;
    }
    output.className = 'card-body analysis-output';
    const characters = (analysis.characters || []).map((character) => {
      const details = [character.identity, character.personality, character.speakingStyle, character.protagonistAddress ? `对主人公称呼：${character.protagonistAddress}` : ''].filter(Boolean).join('；');
      return `• ${character.name || character.originalName || '未命名'}${character.originalName ? `（${character.originalName}）` : ''}：${details}`;
    }).join('\n');
    output.textContent = `章节概要\n${analysis.chapterSummary || '无'}\n\n事件\n${(analysis.events || []).map((item) => `• ${item}`).join('\n') || '无'}\n\n情绪氛围\n${analysis.atmosphere || '无'}\n\n人物\n${characters || '无'}\n\n翻译注意\n${(analysis.translationNotes || []).map((item) => `• ${item}`).join('\n') || '无'}`;
  }

  function renderReader() {
    const output = $('readerOutput');
    if (!state.book) {
      output.innerHTML = '<div class="empty">译文完成后可在这里连续阅读。</div>';
      return;
    }
    output.innerHTML = `<h1>${escapeHtml(state.book.title)}</h1>` + state.book.chapters.map((chapter) => {
      const paragraphs = chapter.paragraphs.filter((paragraph) => paragraph.target.trim()).map((paragraph) => `<p>${escapeHtml(paragraph.target)}</p>`).join('');
      return `<h2>${escapeHtml(chapter.title)}</h2>${paragraphs || '<p class="muted">【本章尚未翻译】</p>'}`;
    }).join('');
  }

  function renderDiagnostics() {
    $('diagnosticsOutput').textContent = state.diagnostics || '尚无诊断信息。';
  }

  function renderSettings() {
    $('glossaryInput').value = state.glossaryText;
    $('charactersInput').value = state.charactersText;
    $('apiKeyInput').value = state.settings.apiKey || '';
    const model = modelId(state.settings.model || 'gemini-3.1-flash-lite');
    if (![...$('modelSelect').options].some((option) => option.value === model)) {
      const option = document.createElement('option');
      option.value = model;
      option.textContent = model;
      $('modelSelect').appendChild(option);
    }
    $('modelSelect').value = model;
    $('charBudgetInput').value = state.settings.requestCharBudget;
    $('maxBatchParagraphsInput').value = state.settings.maxBatchParagraphs;
    $('intervalInput').value = state.settings.minRequestInterval;
    $('retryInput').value = state.settings.retryCount;
    $('quotaWaitsInput').value = state.settings.maxQuotaWaits;
    $('temperatureInput').value = state.settings.temperature;
    $('maxParagraphInput').value = state.settings.maxParagraphChars;
    $('autoAnalyzeInput').checked = Boolean(state.settings.autoAnalyze);
    $('strictGlossaryInput').checked = state.settings.strictGlossary !== false;
    $('integratedMemoryInput').checked = state.settings.integratedMemory !== false;
    $('quotaAutoWaitInput').checked = state.settings.quotaAutoWait !== false;
  }

  function renderRunButtons() {
    $('translateButton').disabled = run.active && !run.paused;
    $('translateButton').textContent = run.active && run.paused ? '继续翻译' : run.active ? '翻译中…' : '开始翻译';
    $('pauseButton').disabled = !run.active;
    $('pauseButton').textContent = run.paused ? '已暂停' : '暂停';
  }

  function renderAll() {
    renderBookTitle();
    renderChapterSelect();
    renderParagraphs();
    renderProgress();
    renderAnalysis();
    renderReader();
    renderDiagnostics();
    renderSettings();
    renderRunButtons();
  }

  /* ------------------------------ 导出/备份 ------------------------------ */

  function exportTxt() {
    if (!state.book) return toast('尚未导入小说');
    const lines = [`《${state.book.title}》`, ''];
    for (const chapter of state.book.chapters) {
      lines.push(chapter.title, '');
      for (const paragraph of chapter.paragraphs) lines.push(paragraph.target || `【未译】${paragraph.source}`, '');
    }
    download(`${state.book.title}_中文译文.txt`, `\ufeff${lines.join('\n')}`);
  }

  function backupProject() {
    const backup = {
      app: '小说译匠',
      version: APP_VERSION,
      exportedAt: new Date().toISOString(),
      state: {
        ...state,
        archiveBuffer: null,
        settings: { ...state.settings, apiKey: '' }
      }
    };
    download(`${state.book?.title || '小说译匠'}_项目备份.json`, JSON.stringify(backup, null, 2), 'application/json');
  }

  async function restoreProject(file) {
    const payload = JSON.parse(await file.text());
    const restored = payload.state || payload;
    const key = state.settings.apiKey;
    state = {
      ...structuredClone(DEFAULT_STATE),
      ...restored,
      archiveBuffer: null,
      settings: { ...DEFAULT_STATE.settings, ...(restored.settings || {}), apiKey: key }
    };
    await saveStateNow();
    renderAll();
    toast('项目已恢复');
  }

  /* ------------------------------ 事件 ------------------------------ */

  function bindEvents() {
    $('nav').addEventListener('click', (event) => {
      const button = event.target.closest('button[data-panel]');
      if (button) switchPanel(button.dataset.panel);
    });

    $('novelFile').addEventListener('change', async (event) => {
      try { await importNovel(event.target.files[0]); }
      catch (error) {
        state.diagnostics = `${state.diagnostics || ''}\n\n导入失败：${error.message}`.trim();
        renderDiagnostics();
        log(`导入失败：${error.message}`);
        toast(`导入失败：${error.message}`, 6000);
        switchPanel('diagnostics');
      } finally {
        event.target.value = '';
      }
    });

    $('chapterSelect').addEventListener('change', (event) => {
      state.currentChapter = Number(event.target.value);
      scheduleSave();
      renderAll();
    });

    $('paragraphList').addEventListener('input', (event) => {
      const editor = event.target.closest('.translation-editor');
      if (!editor) return;
      const paragraph = currentChapter()?.paragraphs?.[Number(editor.dataset.index)];
      if (!paragraph) return;
      paragraph.target = editor.value;
      paragraph.status = paragraph.target.trim() ? 'done' : 'pending';
      scheduleSave();
      renderProgress();
    });

    $('paragraphList').addEventListener('click', (event) => {
      const button = event.target.closest('.retranslate');
      if (button) retranslateParagraph(Number(button.dataset.index));
    });

    $('translateButton').addEventListener('click', startTranslation);
    $('pauseButton').addEventListener('click', () => {
      run.paused = true;
      renderRunButtons();
      renderProgress();
      log('用户已暂停；当前请求完成后停止发送新请求。');
    });
    $('exportButton').addEventListener('click', exportTxt);
    $('deepParseButton').addEventListener('click', deepReparse);

    $('analyzeButton').addEventListener('click', async () => {
      try {
        await analyzeChapter(currentChapter(), true);
        toast('章节分析完成');
      } catch (error) {
        log(`章节分析失败：${error.message}`);
        toast(`章节分析失败：${error.message}`, 5000);
      }
    });
    $('reanalyzeButton').addEventListener('click', () => $('analyzeButton').click());

    $('saveGlossaryButton').addEventListener('click', () => {
      state.glossaryText = $('glossaryInput').value.trim();
      scheduleSave();
      toast(`术语表已保存：${parseGlossary().length} 条`);
    });

    $('saveCharactersButton').addEventListener('click', () => {
      const text = $('charactersInput').value.trim();
      if (!safeJsonParse(text)) return toast('人物数据库不是有效 JSON');
      state.charactersText = text;
      scheduleSave();
      toast('人物数据库已保存');
    });

    $('saveSettingsButton').addEventListener('click', () => {
      readSettingsFromUI();
      scheduleSave();
      toast('设置已保存');
    });

    $('showKeyButton').addEventListener('click', () => {
      const input = $('apiKeyInput');
      input.type = input.type === 'password' ? 'text' : 'password';
      $('showKeyButton').textContent = input.type === 'password' ? '显示' : '隐藏';
    });

    $('refreshModelsButton').addEventListener('click', async () => {
      try {
        const models = await refreshModels();
        toast(`已读取 ${models.length} 个可用文本模型`);
      } catch (error) {
        log(`刷新模型失败：${error.message}`);
        toast(`刷新模型失败：${error.message}`, 5000);
      }
    });

    $('testApiButton').addEventListener('click', async () => {
      try {
        readSettingsFromUI();
        const answer = await callGemini('只回复“连接成功”。', { maxOutputTokens: 30, temperature: 0 });
        scheduleSave();
        log(`API 测试成功：${answer.slice(0, 50)}`);
        toast(answer.slice(0, 50));
      } catch (error) {
        log(`API 测试失败：${error.message}`);
        toast(`测试失败：${error.message}`, 6000);
      }
    });

    $('copyDiagnosticsButton').addEventListener('click', () => copyText(state.diagnostics || '尚无诊断信息。'));
    $('backupButton').addEventListener('click', backupProject);
    $('restoreFile').addEventListener('change', async (event) => {
      try { await restoreProject(event.target.files[0]); }
      catch (error) { toast(`恢复失败：${error.message}`, 5000); }
      event.target.value = '';
    });
    $('clearButton').addEventListener('click', async () => {
      if (!confirm('确定清空小说、译文、术语表、人物数据库和 API Key 吗？此操作不可撤销。')) return;
      await clearState();
      location.reload();
    });

    document.addEventListener('visibilitychange', () => { if (document.hidden) saveStateNow(); });
    window.addEventListener('beforeunload', () => scheduleSave(0));
  }

  async function initialise() {
    bindEvents();
    await loadState();
    renderAll();
    if (state.book) log(`已恢复项目：${state.book.title}`);
    if (location.protocol === 'file:') log('当前为本地文件模式。建议部署到 GitHub Pages 后使用，以启用主屏幕安装和稳定存储。');
  }

  initialise().catch((error) => {
    console.error(error);
    toast(`启动失败：${error.message}`, 6000);
  });
})();
