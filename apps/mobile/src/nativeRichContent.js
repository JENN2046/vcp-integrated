import { attachNativeChart } from './nativeChartEmbed.js';
import { saveAttachment } from './attachmentRead.js';
// Browser presentation of the existing VCP native template compiler.
// The compiler output is untrusted until projected into this PWA DOM.
import '../../desktop/modules/chat/historyWindow/flowlockProtocol.js';
import { Marked } from '../../desktop/node_modules/marked/lib/marked.esm.js';
import { applyMarkdownPolicy } from '../../desktop/modules/renderer/markdownPolicy.js';
import { createRenderTemplateCompiler } from '../../desktop/modules/renderer/renderTemplateCompiler.js';
import { createContentProcessor, formatAIButtonMessage } from '../../desktop/modules/renderer/contentProcessor.js';
import { renderNativeAssistantReportLinks } from '../../desktop/modules/renderer/nativeAssistantReportLinks.js';
import { createMathRenderer } from '../../desktop/modules/renderer/mathRenderer.js';
import highlightUrl from '../../desktop/vendor/highlight.min.js?url';
import katexUrl from '../../desktop/vendor/katex.min.js?url';
import mermaidUrl from '../../desktop/vendor/mermaid.min.js?url';
import '../../desktop/vendor/katex.min.css';
import { nativeStickerUnavailable as unavailable, nativeStickerFallback, nativeStickerUrl } from './nativeStickerPresentation.js';

const parser = applyMarkdownPolicy(new Marked({ gfm: true, breaks: true }));
const processor = createContentProcessor();
const math = createMathRenderer();
const scripts = new Map();
const htmlNS = 'http://www.w3.org/1999/xhtml';
const svgNS = 'http://www.w3.org/2000/svg';
const allowedTags = new Set('p br hr div span section article aside main header footer figure figcaption pre code blockquote ul ol li dl dt dd table caption colgroup col thead tbody tfoot tr th td strong b em i del s u mark sub sup small h1 h2 h3 h4 h5 h6 a details summary kbd samp var time'.split(' '));
const cardTags = new Set(['div', 'section', 'article', 'aside', 'main', 'header', 'footer', 'figure']);
const discardTags = new Set('script style iframe object embed link meta base form input textarea select option template noscript audio video source track canvas math'.split(' '));
const allowedStyles = new Set(('color background background-color background-image border border-color border-style border-width border-radius border-top-left-radius border-top-right-radius border-bottom-left-radius border-bottom-right-radius border-top border-right border-bottom border-left box-shadow opacity '+
 'display flex flex-direction flex-wrap flex-grow flex-shrink flex-basis align-items align-content justify-content justify-items align-self justify-self gap row-gap column-gap grid-template-columns grid-template-rows grid-column grid-row '+
 'padding padding-top padding-right padding-bottom padding-left margin margin-top margin-right margin-bottom margin-left width min-width max-width height min-height max-height '+
 'font-size font-weight font-style line-height letter-spacing text-align text-decoration text-transform white-space word-break overflow-wrap list-style-type vertical-align aspect-ratio object-fit').split(' '));
const allowedFunctions = new Set('rgb rgba hsl hsla var calc min max clamp linear-gradient radial-gradient repeating-linear-gradient repeating-radial-gradient repeat minmax fit-content'.split(' '));
const themeVars = new Set('--primary-bg --primary-text --secondary-text --border-color --highlight-text --paper --surface --ink --muted --line --accent --soft'.split(' '));
let diagramSequence = 0;
let diagramTail = Promise.resolve();

function loadVendor(url, name) {
    if (globalThis[name]) return Promise.resolve(globalThis[name]);
    if (!scripts.has(name)) {
        const promise = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = url;
            script.onload = () => globalThis[name] ? resolve(globalThis[name]) : reject(Error('Native renderer vendor unavailable'));
            script.onerror = () => { script.remove(); reject(Error('Native renderer vendor unavailable')); };
            document.head.appendChild(script);
        }).catch(error => { scripts.delete(name); throw error; });
        scripts.set(name, promise);
    }
    return scripts.get(name);
}

function safeStyle(name, value) {
    if (!allowedStyles.has(name) || !value || value.length > 320 || /[\\;{}<>@\x00-\x1f]/.test(value)) return false;
    for (const match of value.matchAll(/([a-z][\w-]*)\s*\(/gi)) if (!allowedFunctions.has(match[1].toLowerCase())) return false;
    for (const match of value.matchAll(/var\(\s*(--[\w-]+)/gi)) if (!themeVars.has(match[1])) return false;
    for (const number of value.matchAll(/(-?\d+(?:\.\d+)?)(px|vw|vh|em|rem|%)/gi)) {
        const limit = number[2].toLowerCase() === 'px' ? 4096 : 400;
        if (Math.abs(Number(number[1])) > limit) return false;
    }
    if (/repeat\(\s*\d{3,}/i.test(value)) return false;
    return CSS.supports(name, value);
}
function applyStyle(target, styles) {
    for (const name of Array.from(styles || [])) {
        const value = styles.getPropertyValue(name);
        if (safeStyle(name, value)) target.style.setProperty(name, value);
    }
}
// Parse, but never adopt, source stylesheets. Only declarations on matched
// inert source elements enter the safe property projector. No global CSS,
// imports, custom properties, selectors or resource URLs enter the host.
function localRules(template) {
    const rules = [];
    let budget = 24000;
    for (const node of template.content.querySelectorAll('style')) {
        const text = node.textContent;
        if (text.length > budget) continue;
        budget -= text.length;
        try {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(text);
            for (const rule of sheet.cssRules) {
                if (rules.length >= 100) break;
                if (rule.type === CSSRule.STYLE_RULE && rule.selectorText.length <= 160) rules.push(rule);
                if (rule.type === CSSRule.MEDIA_RULE && matchMedia(rule.conditionText).matches) {
                    for (const nested of rule.cssRules) {
                        if (rules.length >= 100) break;
                        if (nested.type === CSSRule.STYLE_RULE && nested.selectorText.length <= 160) rules.push(nested);
                    }
                }
            }
        } catch { /* Inert fallback remains visible. */ }
    }
    return rules;
}

function safeLink(value) {
    try {
        const decoded = decodeURIComponent(value);
        if (/\/pw=|[\x00-\x20]/i.test(decoded)) return null;
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && url.origin !== location.origin &&
            !url.username && !url.password ? url.href : null;
    } catch { return null; }
}

function placeholder(text) {
    const node = document.createElement('span');
    node.className = text === unavailable ? 'native-sticker-unavailable' : 'native-rich-unavailable';
    node.textContent = text;
    return node;
}
function stickerImage(base, index) {
    const url = nativeStickerUrl(base,index);
    if (!url) return placeholder(unavailable);
    const image = document.createElement('img');
    image.className = 'native-sticker';
    image.alt = '表情包';
    image.loading = 'lazy';
    image.src = url;
    image.addEventListener('error', () => image.replaceWith(placeholder(unavailable)), { once: true });
    return image;
}

function svgImage(source, urls) {
    // SVG used solely as a browser image: no active SVG DOM, no document
    // script, external navigation or host API. Strip external references too.
    const copy = source.cloneNode(true);
    for (const node of copy.querySelectorAll('script,foreignObject,iframe,object,embed,animate,set,image,a')) node.remove();
    for (const node of [copy, ...copy.querySelectorAll('*')]) {
        for (const attr of [...node.attributes]) {
            const value = attr.value;
            if (/^on/i.test(attr.name) || /^(?:href|xlink:href|src)$/i.test(attr.name) && !/^#[\w:.-]+$/.test(value)
                || /url\(\s*['"]?(?!#)|@import/i.test(value)) node.removeAttribute(attr.name);
        }
        if (node.localName === 'style' && /@import|url\(\s*['"]?(?!#)/i.test(node.textContent)) node.remove();
    }
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(copy)], { type: 'image/svg+xml' }));
    urls.add(url);
    const image = document.createElement('img');
    image.className = 'native-rich-diagram';
    image.alt = '图形';
    image.src = url;
    image.addEventListener('error', () => image.replaceWith(placeholder('图形暂不可用')), { once: true });
    return image;
}

function diagramAllowed(source) {
    // Native Mermaid strict mode, no document configuration, click callbacks,
    // HTML labels or model-supplied resource references.
    return source.length <= 10000 && !/^\s*---|%%\s*\{|\bclick\s|<\/?[a-z!]|https?:|javascript:|\b(?:image|icon)\s*:/im.test(source);
}
async function renderDiagram(slot, source, urls, valid) {
    if (!diagramAllowed(source) || !valid()) return;
    try {
        const mermaid = await loadVendor(mermaidUrl, 'mermaid');
        const run = diagramTail.catch(() => {}).then(async () => {
            if (!valid()) return;
            mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false,
                flowchart: { htmlLabels: false }, maxTextSize: 10000, maxEdges: 100, suppressErrorRendering: true,
                theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'default' });
            const { svg } = await mermaid.render('mobile-native-diagram-' + (++diagramSequence), source);
            if (!valid()) return;
            const template = document.createElement('template');
            template.innerHTML = svg;
            const root = template.content.firstElementChild;
            if (root?.namespaceURI === svgNS && root.localName === 'svg') slot.replaceChildren(svgImage(root, urls));
        });
        diagramTail = run;
        await run;
    } catch { /* Preserve the diagram source rather than a broken graph. */ }
}

function safeProjection(html, tools, stickers, base, urls, prepareAction, renderToolResult, chartSlot) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const output = document.createDocumentFragment(), diagrams = [];
    const rules = localRules(template);
    let count = 0, interactive = false;
    function project(source, parent, depth = 0) {
        if (++count > 12000 || depth > 80) throw Error('Native message presentation budget');
        if (source.nodeType === Node.TEXT_NODE) { parent.append(document.createTextNode(source.data)); return; }
        if (source.nodeType !== Node.ELEMENT_NODE) return;
        const tag = source.localName;
        if (source.namespaceURI === svgNS && tag === 'svg') { parent.append(svgImage(source, urls)); return; }
        if (source.namespaceURI !== htmlNS) return;
        const sticker = stickers.get(source.getAttribute('data-mobile-sticker'));
        if (sticker !== undefined) { parent.append(stickerImage(base, sticker)); return; }
        const lazy = tools.get(source.getAttribute('data-vcp-lazy-tool-id'));
        if (lazy) {
            const details = document.createElement('details'), summary = document.createElement('summary'), pre = document.createElement('pre');
            details.className = 'native-rich-tool';
            summary.textContent = source.querySelector('.vcp-tool-summary,.vcp-tool-result-header')?.textContent?.trim()
                || (lazy.type === 'request' ? '原生工具调用' : '原生工具结果');
            pre.textContent = lazy.raw;
            details.append(summary, pre);
            if (lazy.type === 'result' && renderToolResult && lazy.raw.length <= 24000) {
                const show = () => {
                    if (!details.open) return;
                    details.removeEventListener('toggle', show);
                    try {
                        const view = document.createElement('template');
                        view.innerHTML = renderToolResult(lazy.raw, lazy.ordinal, false);
                        const body = view.content.querySelector('.vcp-tool-result-collapsible-content');
                        if (!body) return;
                        const { output } = safeProjection(body.innerHTML, new Map(), stickers, base, urls);
                        pre.replaceWith(output);
                    } catch { /* Keep the literal fallback available. */ }
                };
                details.addEventListener('toggle', show);
            }
            parent.append(details);
            return;
        }
        if (source.matches('.mermaid-placeholder[data-mermaid-code]')) {
            const slot = document.createElement('div'), code = document.createElement('pre');
            slot.className = 'native-rich-mermaid';
            let text;
            try { text = decodeURIComponent(source.getAttribute('data-mermaid-code')); } catch { text = ''; }
            code.textContent = text; slot.append(code); parent.append(slot);
            if (diagrams.length < 4) diagrams.push([slot, text]); return;
        }
        if (source.matches('.vcp-chart-embed')) {
            const id = source.getAttribute('data-chart-id') || '';
            const title = (source.getAttribute('data-chart-title') || '图表').slice(0,160);
            const height = Number(source.getAttribute('data-chart-height'));
            if (chartSlot && /^[a-z0-9][a-z0-9_-]{1,63}$/.test(id) && Number.isInteger(height) && height>=180 && height<=900) {
                const slot = document.createElement('div');
                slot.className = 'native-chart-slot';
                parent.append(slot);
                chartSlot(slot, { id, title, height });
            } else parent.append(placeholder(title + ' · 图表引用'));
            return;
        }
        if (tag === 'img') { parent.append(placeholder(source.getAttribute('alt') || '图片需通过原生资源查看')); return; }
        if (tag === 'button' && prepareAction && ![...source.attributes].some(attr => /^on/i.test(attr.name))) {
            const payload = formatAIButtonMessage(source.getAttribute('data-send'));
            const label = source.textContent.trim().slice(0, 120);
            if (payload && label && !source.hasAttribute('disabled')) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'native-rich-prepare-action';
                button.textContent = label;
                button.title = '填入草稿，确认后发送';
                button.addEventListener('click', () => prepareAction(payload));
                parent.append(button);
                return;
            }
        }
        if (tag === 'audio' || tag === 'video') {
            const href = safeLink(source.getAttribute('src') || source.querySelector('source[src]')?.getAttribute('src') || '');
            if (href) {
                const open = document.createElement('a');
                open.href = href;
                open.target = '_blank';
                open.rel = 'noopener noreferrer';
                open.textContent = tag === 'audio' ? '打开音频' : '打开视频';
                parent.append(open);
            } else parent.append(placeholder('媒体源需在桌面查看'));
            return;
        }
        if (discardTags.has(tag)) {
            if (['script','iframe','canvas','object','embed','form'].includes(tag)) interactive = true;
            return;
        }
        // Never copy host selectors, IDs, event attributes, arbitrary URLs or
        // control actions. Recreate semantic nodes; controls stay display-only.
        const node = document.createElement(allowedTags.has(tag) ? tag : 'span');
        if (tag === 'code') {
            const language = [...source.classList].find(value => /^language-[a-z0-9_+-]{1,32}$/i.test(value));
            if (language) node.className = language;
        }
        if (tag === 'a') {
            const href = safeLink(source.getAttribute('href') || '');
            if (href) { node.href = href; node.target = '_blank'; node.rel = 'noopener noreferrer'; }
        }
        if (['td','th'].includes(tag)) for (const name of ['colspan','rowspan']) {
            const value = source.getAttribute(name);
            if (/^[1-9]\d?$/.test(value || '')) node.setAttribute(name,value);
        }
        if (tag === 'ol' && /^\d{1,5}$/.test(source.getAttribute('start') || '')) node.setAttribute('start',source.getAttribute('start'));
        if (tag === 'details' && source.hasAttribute('open')) node.open = true;
        const title = source.getAttribute('title');
        if (title) node.title = title.slice(0, 300);
        for (const rule of rules) {
            try { if (source.matches(rule.selectorText)) applyStyle(node,rule.style); } catch { /* no host selector */ }
        }
        const rawStyle = source.getAttribute('style');
        if (rawStyle && rawStyle.length <= 4000) {
            const scratch = document.createElement('span').style;
            scratch.cssText = rawStyle;
            applyStyle(node, scratch);
        }
        if (cardTags.has(tag)) {
            node.classList.add('native-rich-block');
            if (['grid','inline-grid'].includes(node.style.display)) node.classList.add('native-rich-grid');
            if (['flex','inline-flex'].includes(node.style.display)) node.classList.add('native-rich-flex');
            for (const side of ['top', 'right', 'bottom', 'left']) {
                const padding = node.style.getPropertyValue('padding-' + side);
                if (padding) node.style.setProperty('--native-pad-' + side, padding);
            }
        }
        for (const child of source.childNodes) project(child,node,depth+1);
        parent.append(node);
    }
    for (const child of template.content.childNodes) project(child,output);
    // Marked terminates generated block markup with a formatting newline.
    // Do not expose that synthetic separator as extra reply text on recovery.
    const tail = output.lastChild;
    if (tail?.nodeType === Node.TEXT_NODE && tail.data === '\n' && tail.previousSibling?.nodeType === Node.ELEMENT_NODE) tail.remove();
    if (interactive) output.append(placeholder('交互脚本未在手机执行，静态内容保留。'));
    return { output, diagrams };
}

// Bind app-owned controls after projection. Model-authored buttons never reach this DOM.
function addCodeCopyButtons(root) {
    for (const code of root.querySelectorAll('pre > code')) {
        if (code.closest('.native-rich-tool, .native-rich-mermaid') || !code.textContent) continue;
        const button = root.ownerDocument.createElement('button');
        button.type = 'button';
        button.className = 'native-rich-copy-code';
        button.textContent = '复制代码';
        button.setAttribute('aria-live', 'polite');
        button.addEventListener('click', async () => {
            button.disabled = true;
            try {
                await processor.writeTextToClipboard(code.textContent, root.ownerDocument);
                button.textContent = '已复制代码';
            } catch {
                button.textContent = '复制失败，点此重试';
            } finally { button.disabled = false; }
        });
        code.parentElement.before(button);
    }
}

function addHtmlPreviewButtons(root, urls) {
    for (const code of root.querySelectorAll('pre > code.language-html')) {
        const text = code.textContent;
        if (!text || code.closest('.native-rich-tool')) continue;
        const save = root.ownerDocument.createElement('button');
        save.type = 'button';
        save.className = 'native-rich-html-preview';
        save.textContent = '保存 HTML 源码';
        save.title = '保存代码块源码，不运行 HTML 或导出其运行时数据。打开前请检查代码。';
        save.setAttribute('aria-live', 'polite');
        save.addEventListener('click', event => {
            if (!event.isTrusted || !save.isConnected) return;
            const receipt = saveAttachment(new Blob([text], {type:'text/html;charset=utf-8'}), 'chat-source.html');
            save.textContent = receipt.status==='requested'?'已请求下载，请确认文件':receipt.error;
        });
        code.parentElement.after(save);
        if (text.length > 24000) continue; // static preview retains existing size limit
        const button = root.ownerDocument.createElement('button');
        button.type = 'button';
        button.className = 'native-rich-html-preview';
        button.textContent = '静态预览 HTML';
        button.setAttribute('aria-expanded', 'false');
        const preview = root.ownerDocument.createElement('div');
        preview.hidden = true;
        preview.className = 'native-rich-html-preview-content';
        button.addEventListener('click', () => {
            if (preview.hidden && !preview.hasChildNodes()) {
                const {output} = safeProjection(text, new Map(), new Map(), '', urls);
                preview.replaceChildren(output);
            }
            preview.hidden = !preview.hidden;
            button.setAttribute('aria-expanded', String(!preview.hidden));
        });
        code.parentElement.after(button, preview);
    }
}

// The returned cleanup owns every generated image URL and invalidates late
// async formula/diagram jobs when the message changes or leaves the surface.
export function mountNativeRichContent(root, { text, parts, base, chartBase, messageId, streaming }, {openReport, prepareAction} = {}) {
    const urls = new Set(), tools = new Map(), stickers = new Map(), charts = [];
    let live = true;
    const valid = () => live && root.isConnected;
    const brand = globalThis.crypto.randomUUID();
    const source = parts?.length ? parts.map((part,index) => {
        if (typeof part.text === 'string') return part.text;
        const key = brand + '-' + index;
        stickers.set(key, part.sticker ?? null);
        return '<span data-mobile-sticker="'+key+'"></span>';
    }).join('') : nativeStickerFallback(text);
    try {
        const compiler = createRenderTemplateCompiler({
            mainRendererReferences: { markedInstance:parser, globalSettingsRef:{get:()=>({})}, document,
                flowlockProtocol:globalThis.flowlockProtocol },
            contentProcessor:processor,
            registerLazyTool(entry) { const id=brand+'-tool-'+tools.size; tools.set(id,entry); return id; }
        });
        const html = compiler.renderMarkdownToHtmlUncached(source,{ messageRole:'assistant' });
        const { output,diagrams } = safeProjection(html,tools,stickers,base,urls,streaming ? undefined : prepareAction,
            streaming ? undefined : compiler.renderToolResultBlock,
            !streaming && chartBase ? (slot, chart) => charts.push(attachNativeChart(slot, {
                ...chart, url: chartBase + encodeURIComponent(chart.id)
            })) : undefined);
        root.replaceChildren(output);
        if (!streaming) {
            if (openReport) renderNativeAssistantReportLinks(root, messageId, openReport);
            addCodeCopyButtons(root);
            addHtmlPreviewButtons(root, urls);
            const codeBlocks = root.querySelectorAll('pre > code[class^="language-"]');
            if (codeBlocks.length) loadVendor(highlightUrl,'hljs').then(highlight => {
                if (!valid()) return;
                for (const code of codeBlocks) {
                    const language = code.className.slice('language-'.length);
                    if (highlight.getLanguage(language)) highlight.highlightElement(code);
                }
            }).catch(()=>{});
        }
        if (!streaming && /\$|\\[([]/.test(source)) {
            loadVendor(katexUrl,'katex').then(() => {
                if (valid()) return math.processAsync(root,{isValid:valid});
            }).catch(()=>{});
        }
        if (!streaming) for (const [slot,diagram] of diagrams) renderDiagram(slot,diagram,urls,valid);
    } catch {
        // Failure never changes the source message or falls back to unsafe HTML.
        root.textContent = nativeStickerFallback(text);
    }
    return () => { live=false; charts.splice(0).forEach(close=>close()); for(const url of urls) URL.revokeObjectURL(url); urls.clear(); };
}
