import { preserveRenameExtension } from './file-rename-name.js';
import { createPaneSelectionPolicy } from './pane-selection-policy.js';
import { createWebLinkPreview } from './web-link-preview.js';
import { browserTabClosePlan } from './browser-pane-actions.js';
import { installBrowserTabDrag, insertBrowserTab } from './browser-tab-drag.js';
import { installChromeFocusPolicy } from './chrome-focus-policy.js';
import { createBrowserSourceSelection } from './browser-source-selection.js';
import { createPreviewGeometryScheduler } from './preview-geometry-scheduler.js';
import { createEditorLoadingProgress } from './editor-loading-progress.js';
import { installNativeWindowTabs } from './native-window-tabs.js';
import { chromeLayoutBounds, trackChromeLayout } from './chrome-layout.js';
import { REMOTE_ROOT, displayPath } from './remote-paths.js';

const SEARCH_DEBOUNCE_MS = 120;
const VERIFY_ATTEMPTS = 40;
const VERIFY_DELAY_MS = 250;
const FULL_PAGE_PREVIEW_PARAM = 'papers-file-preview';
const FULL_PAGE_PREVIEW_STORAGE_PREFIX = 'papers:file-preview:';
const BROWSER_TABS_STORAGE_PREFIX = 'papers:ayg:inline-browser-tabs:v1:';
const BROWSER_TAB_POLL_MS = 750;
const MAX_STORED_BROWSER_TABS = 100;
const DEFAULT_BROWSER_HOME = 'https://www.google.com/';
const DEFAULT_SEARCH_URL = 'https://www.google.com/search?q=';

export function isAbsoluteWindowsPath(value) {
  return typeof value === 'string'
    && (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value));
}

export async function requestBrowserLensCapture(host, sourceTabId, targetTabId) {
  if (!host?.fileCapability
    || typeof sourceTabId !== 'string' || !sourceTabId
    || typeof targetTabId !== 'string' || !targetTabId) {
    return { ok: false, error: 'Browser tab is unavailable.' };
  }
  return host.fileCapability('browser-lens-screen', { sourceTabId, targetTabId });
}

function basename(target) {
  const normalized = String(target || '').replace(/[\\/]+$/, '');
  const slash = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function dirname(target) {
  const normalized = String(target || '').replace(/[\\/]+$/, '');
  const slash = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  if (slash <= 2 && /^[A-Za-z]:/.test(normalized)) return normalized.slice(0, Math.max(3, slash + 1));
  return slash > 0 ? normalized.slice(0, slash) : normalized;
}

function joinPath(parent, leaf) {
  return String(parent || '').replace(/[\\/]+$/, '') + '\\' + leaf;
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return String(value) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let current = value / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && current >= 1024; index += 1) {
    current /= 1024;
    unit = units[index];
  }
  return (current >= 10 ? current.toFixed(0) : current.toFixed(1)) + ' ' + unit;
}

function normalizePickerTarget(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object' && typeof result.target === 'string') return result.target;
  return null;
}

function createButton(documentRef, label, className) {
  const button = documentRef.createElement('button');
  button.tabIndex = -1;
  button.type = 'button';
  button.textContent = label;
  if (className) button.className = className;
  return button;
}

function setButtonSvg(documentRef, button, label, paths) {
  const svg = documentRef.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  for (const definition of paths) {
    const node = documentRef.createElementNS('http://www.w3.org/2000/svg', 'path');
    node.setAttribute('d', definition);
    node.setAttribute('fill', 'none');
    node.setAttribute('stroke', 'currentColor');
    node.setAttribute('stroke-width', '1.5');
    node.setAttribute('stroke-linecap', 'round');
    node.setAttribute('stroke-linejoin', 'round');
    svg.append(node);
  }
  button.replaceChildren(svg);
  button.title = label;
  button.setAttribute('aria-label', label);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPathState(host, options) {
  for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt += 1) {
    let presentOk = options.present == null;
    let absentOk = options.absent == null;
    if (options.present != null) {
      const result = await host.fileCapability('stat', { path: options.present }).catch(() => null);
      presentOk = result && result.ok === true;
    }
    if (options.absent != null) {
      const result = await host.fileCapability('stat', { path: options.absent }).catch(() => null);
      absentOk = result && result.ok === false && result.code === 'ENOENT';
    }
    if (presentOk && absentOk) return true;
    await sleep(VERIFY_DELAY_MS);
  }
  return false;
}

export function createFileCapabilityPanel(options) {
  const previewOnly = options.previewOnly === true;
  const documentRef = options.document;
  const host = options.host;
  const setStatus = options.setStatus || (() => {});
  const retargetShortcut = options.retargetShortcut || (async () => false);
  // When supplied, every stored reference at or beneath a moved/renamed path follows it in one change.
  const retargetMovedFiles = typeof options.retargetMovedFiles === 'function' ? options.retargetMovedFiles : null;
  const windowRef = documentRef?.defaultView ?? null;
  let launchedPreview = null;
  let nativeLayoutManaged=false;
  let launchToken = null;
  let embeddedSurface = null;
  try {
    const currentUrl = new URL(windowRef.location.href);
    const token = currentUrl.searchParams.get(FULL_PAGE_PREVIEW_PARAM);
    launchToken = token;
    embeddedSurface = currentUrl.searchParams.get('papers-embedded-surface');
    const raw = token ? windowRef.localStorage.getItem(FULL_PAGE_PREVIEW_STORAGE_PREFIX + token) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && isAbsoluteWindowsPath(parsed.path)) {
      launchedPreview = { path: parsed.path, name: parsed.name || basename(parsed.path) };
    }
  } catch {}
  const reservePlainTab = embeddedSurface === 'proxima-preview';

  if (!documentRef || !documentRef.body || !host || !host.fileCapability) {
    return Object.freeze({
      syncSelection() {},
      openSearch() {},
      refreshPreviewGeometry() {},
      setTransientOverlay() {},
      destroy() {},
      isOpen: () => false,
    });
  }

  // Device files over 100 MB the creator chose to cache for preview (this page session).
  const largePreviewApproved = new Set();
  const state = {
    expanded: false,
    width: embeddedSurface === 'proxima'
      ? Math.min(620, Math.max(420, Math.round((windowRef?.innerWidth || 1000) * 0.48)))
      : 380,
    resizing: false,
    context: null,
    inspectedPath: null,
    inspectedUrl: null,
    searchTimer: null,
    searchGeneration: 0,
    inspectGeneration: 0,
    deleteArmed: false,
    previewObjectUrl: null,
    previewResourceId: null,
    officeEditorAvailable: false,
    officeEligible: false,
    officeOpening: false,
    officeProgress: null,
    officeSessionId: null,
    officeGeometry: null,
    officeObserver: null,
    nativePreviewSessionId: null,
    nativePreviewObserver: null,
    previewSuspended: false,
    previewLastRect: null,
    pdfPreviewSessionId: null,
    pdfPreviewObserver: null,
    pdfPreviewClosePromise: Promise.resolve(),
    htmlPreviewSessionId: null,
    htmlPreviewObserver: null,
    chromePaneSource: null,
    chromeResume: false,
    chromeLayout: null,
    browserSessionId: null,
    transientOverlay: false,
    browserObserver: null,
    browserTabs: [],
    activeBrowserTabId: null,
    browserSurface: null,
    browserPollTimer: null,
    browserFaviconHydration: null,
    browserDownloadsOpen: false,
    browserDownloads: [],
    browserDownloadCompletionPending: false,
    browserDownloadHover: false,
    imagePreviewObserver: null,
    markdownPreviewObserver: null,
    markdownAutoscrollCancel: null,
    fullPage: Boolean(launchedPreview || launchToken),
    lastPreviewResult: null,
  };

  const browserStorageKey = BROWSER_TABS_STORAGE_PREFIX
    + encodeURIComponent(windowRef?.location?.host || windowRef?.location?.pathname || 'ayg');

  function safeBrowserUrl(value) {
    if(value==='about:blank')return value;
    try {
      const parsed = new URL(String(value || '').trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
    } catch {
      return null;
    }
  }

  function safeBrowserFavicon(value) {
    if (typeof value !== 'string' || value.length > 256_000) return '';
    return /^data:image\/(?:png|jpeg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,/i.test(value)
      ? value
      : '';
  }

  function isBrowserTabId(value) {
    return typeof value === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  }

  function browserTabFallbackTitle(tab) {
    if (tab?.title) return tab.title;
    try { return new URL(tab?.url || '').hostname || 'New tab'; } catch { return 'New tab'; }
  }

  function persistBrowserTabs() {
    try {
      const tabs = state.browserTabs.slice(-MAX_STORED_BROWSER_TABS).map((tab) => ({
        id: tab.id,
        url: tab.url,
        title: tab.title || '',
        faviconUrl: safeBrowserFavicon(tab.faviconUrl),
        sourceKey: tab.sourceKey || null,
        lastActiveAt: Number.isFinite(tab.lastActiveAt) ? tab.lastActiveAt : 0,
      }));
      windowRef?.localStorage?.setItem(browserStorageKey, JSON.stringify({
        tabs,
        activeTabId: state.activeBrowserTabId,
      }));
    } catch { /* browser metadata is optional local state */ }
  }

  function loadBrowserTabs() {
    try {
      const raw = windowRef?.localStorage?.getItem(browserStorageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const tabs = Array.isArray(parsed?.tabs) ? parsed.tabs : [];
      state.browserTabs = tabs.slice(-MAX_STORED_BROWSER_TABS).flatMap((tab) => {
        const url = safeBrowserUrl(tab?.url);
        if (!isBrowserTabId(tab?.id) || !url) return [];
        return [{
          id: tab.id,
          url,
          title: typeof tab.title === 'string' ? tab.title.slice(0, 500) : '',
          faviconUrl: safeBrowserFavicon(tab.faviconUrl),
          sourceKey: typeof tab.sourceKey === 'string' ? tab.sourceKey : null,
          lastActiveAt: Number.isFinite(tab.lastActiveAt) ? tab.lastActiveAt : 0,
        }];
      });
      state.activeBrowserTabId = state.browserTabs.some((tab) => tab.id === parsed?.activeTabId)
        ? parsed.activeTabId
        : (state.browserTabs.at(-1)?.id || null);
    } catch {
      state.browserTabs = [];
      state.activeBrowserTabId = null;
    }
  }

  function createBrowserTab(url, { title = '', sourceKey = null, activate = true, tabId = null } = {}) {
    const safe = safeBrowserUrl(url);
    if (!safe || typeof windowRef?.crypto?.randomUUID !== 'function') return null;
    const id = isBrowserTabId(tabId) ? tabId : windowRef.crypto.randomUUID();
    if (state.browserTabs.some((candidate) => candidate.id === id)) return null;
    const tab = {
      id,
      url: safe,
      title: typeof title === 'string' ? title.slice(0, 500) : '',
      faviconUrl: '',
      sourceKey,
      lastActiveAt: Date.now(),
    };
    state.browserTabs.push(tab);
    if (state.browserTabs.length > MAX_STORED_BROWSER_TABS) {
      const overflow = state.browserTabs.splice(0, state.browserTabs.length - MAX_STORED_BROWSER_TABS);
      for (const stale of overflow) {
        void host.fileCapability('browser-tab-close', { tabId: stale.id }).catch(() => {});
      }
    }
    if (activate) state.activeBrowserTabId = tab.id;
    persistBrowserTabs();
    return tab;
  }

  function browserTabForSource(source) {
    const url = safeBrowserUrl(source?.url);
    if (!url) return null;
    const sourceKey = source?.shortcutId ? 'shortcut:' + source.shortcutId : 'url:' + url;
    let tab = state.browserTabs.find((candidate) => candidate.sourceKey === sourceKey) || null;
    if (!tab) tab = createBrowserTab(url, { title: source?.name || '', sourceKey });
    if (!tab) return null;
    if (tab.url !== url) tab.url = url;
    if (!tab.title && source?.name) tab.title = String(source.name).slice(0, 500);
    tab.lastActiveAt = Date.now();
    state.activeBrowserTabId = tab.id;
    persistBrowserTabs();
    return tab;
  }

  const browserSourceSelection = createBrowserSourceSelection();

  function activeBrowserTab() {
    return state.browserTabs.find((tab) => tab.id === state.activeBrowserTabId) || null;
  }

  if (!previewOnly) loadBrowserTabs();

  const workspace = previewOnly ? null : documentRef.querySelector('.workspace');
  const panel = documentRef.createElement('aside');
  panel.className = 'file-capability-panel';
  if (previewOnly) panel.classList.add('independent-file-preview');
  if (embeddedSurface === 'proxima') panel.classList.add('embedded-surface-proxima');
  panel.setAttribute('aria-label', 'File preview');
  panel.style.setProperty('--file-capability-width', state.width + 'px');
  workspace?.style.setProperty('--file-capability-width', state.width + 'px');
  workspace?.classList.add('file-capability-docked');
  const resizer = documentRef.createElement('div');
  resizer.className = 'file-capability-resizer';
  resizer.setAttribute('role', 'separator');
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.setAttribute('aria-label', 'Resize file preview');

  const header = documentRef.createElement('header');
  header.className = 'file-capability-header';
  const providerStatus = documentRef.createElement('span');
  providerStatus.className = 'file-capability-provider-status';
  const openTabButton = createButton(documentRef, 'Full screen', 'file-capability-icon-button file-capability-open-tab');
  openTabButton.hidden = true;
  setButtonSvg(documentRef, openTabButton, 'Open preview in a new Papers tab', [
    'M6 3H3v14h14v-3',
    'M10 3h7v7',
    'M9 11l8-8',
  ]);
  const expandButton = createButton(documentRef, '', 'file-capability-icon-button file-capability-expand');
  setButtonSvg(documentRef, expandButton, 'Expand file preview', ['M3.5 4.5h13v11h-13z']);
  expandButton.setAttribute('aria-pressed', 'false');
  const editOfficeButton = createButton(documentRef, '', 'file-capability-icon-button');
  setButtonSvg(documentRef, editOfficeButton, 'Edit document inline', ['M3 14.5v3h3L17 6.5 13.5 3z', 'M11.5 5l3.5 3.5']);
  editOfficeButton.hidden = true;
  const saveOfficeButton = createButton(documentRef, '', 'file-capability-icon-button');
  setButtonSvg(documentRef, saveOfficeButton, 'Save document', ['M3 3h11l3 3v11H3z', 'M6 3v5h7V3', 'M6 17v-6h8v6']);
  saveOfficeButton.hidden = true;
  header.append(editOfficeButton, saveOfficeButton);
  if (!previewOnly) header.append(openTabButton);
  header.append(expandButton);


  const searchWrap = documentRef.createElement('div');
  searchWrap.className = 'file-capability-search';
  const searchInput = documentRef.createElement('input');
  searchInput.type = 'search';
  searchInput.placeholder = 'Search all files';
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;
  const searchHint = documentRef.createElement('span');
  searchHint.textContent = 'Everything';
  searchWrap.append(searchInput, searchHint);

  const body = documentRef.createElement('div');
  body.className = 'file-capability-body';

  const resultsPane = documentRef.createElement('section');
  resultsPane.className = 'file-capability-results';
  const resultsStatus = documentRef.createElement('div');
  resultsStatus.className = 'file-capability-results-status';
  resultsStatus.textContent = 'Type to search the whole machine.';
  const resultsList = documentRef.createElement('div');
  resultsList.className = 'file-capability-results-list';
  resultsPane.append(resultsStatus, resultsList);

  const inspector = documentRef.createElement('section');
  inspector.className = 'file-capability-inspector';
  const itemTitle = documentRef.createElement('strong');
  itemTitle.className = 'file-capability-item-title';
  itemTitle.textContent = 'Select a file';
  const itemMeta = documentRef.createElement('span');
  itemMeta.className = 'file-capability-item-meta';
  const pathRow = documentRef.createElement('div');
  pathRow.className = 'file-capability-path-row';
  const pathText = documentRef.createElement(previewOnly ? 'input' : 'code');
  pathText.className = 'file-capability-path';
  let displayedPath = '';
  function setDisplayedPath(value) {
    displayedPath = value;
    if (previewOnly) {
      if (documentRef.activeElement !== pathText) pathText.value = value;
    }
    else pathText.textContent = value;
  }
  if (previewOnly) {
    pathText.type = 'text';
    pathText.placeholder = 'Paste a file path…';
    pathText.setAttribute('aria-label', 'Preview file path');
    pathText.spellcheck = false;
    pathText.addEventListener('input', () => pathText.setCustomValidity(''));
    pathText.addEventListener('focus', () => pathText.select());
    pathText.addEventListener('blur', () => {
      pathText.value = displayedPath;
      pathText.setCustomValidity('');
    });
    pathText.addEventListener('keydown', (event) => {
      if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') { pathText.blur(); return; }
      const target = pathText.value.trim().replace(/^"(.*)"$/, '$1');
      if (!isAbsoluteWindowsPath(target)) {
        pathText.setCustomValidity('Enter a full Windows file or folder path.');
        pathText.reportValidity();
        return;
      }
      pathText.blur();
      void inspectPath(target, { shortcutId: null, path: target, name: basename(target) });
      options.onPathEntered?.(target, basename(target));
    });
  } else setDisplayedPath('Select a local file or folder in As you Go.');
  const copyPathButton = createButton(documentRef, 'Copy path', 'file-capability-icon-button');
  copyPathButton.hidden = true;
  setButtonSvg(documentRef, copyPathButton, 'Copy path', ['M6.5 6.5h8v8h-8z', 'M4 11.5H3.5A1.5 1.5 0 0 1 2 10V3.5A1.5 1.5 0 0 1 3.5 2H10A1.5 1.5 0 0 1 11.5 3.5V4']);
  pathRow.append(pathText);

  const actions = documentRef.createElement('div');
  actions.className = 'file-capability-actions';
  const openButton = createButton(documentRef, 'Open');
  const revealButton = createButton(documentRef, 'Reveal', 'file-capability-icon-button');
  revealButton.hidden = true;
  setButtonSvg(documentRef, revealButton, 'Reveal in file manager', ['M2.5 5.5h5l1.4 1.7h8.6v8.3A1.5 1.5 0 0 1 16 17H4a1.5 1.5 0 0 1-1.5-1.5z', 'M2.5 8h15']);
  pathRow.append(revealButton, copyPathButton);
  const copyButton = createButton(documentRef, 'Copy to…');
  const moveButton = createButton(documentRef, 'Move to…');
  const renameButton = createButton(documentRef, 'Rename');
  const deleteButton = createButton(documentRef, 'Delete', 'file-capability-delete');
  actions.append(openButton, revealButton, copyButton, moveButton, renameButton, deleteButton);
  actions.hidden = true;

  const renameRow = documentRef.createElement('form');
  renameRow.className = 'file-capability-rename';
  renameRow.hidden = true;
  const renameInput = documentRef.createElement('input');
  renameInput.type = 'text';
  renameInput.maxLength = 255;
  renameInput.autocomplete = 'off';
  const renameSave = createButton(documentRef, 'Save');
  renameSave.type = 'submit';
  const renameCancel = createButton(documentRef, 'Cancel');
  renameRow.append(renameInput, renameSave, renameCancel);

  const preview = documentRef.createElement('div');
  preview.className = 'file-capability-preview';
  const initialPreview = documentRef.createElement('p');
  initialPreview.className = 'file-capability-empty';
  initialPreview.textContent = 'Preview appears here.';
  preview.append(initialPreview);

  inspector.append(itemTitle, itemMeta, pathRow, preview);
  resultsPane.hidden = true;
  body.append(inspector);
  panel.append(resizer, header, body);
  if(previewOnly){panel.classList.add('compact-file-preview');header.prepend(pathRow);}
  documentRef.body.append(panel);
  if (state.fullPage) {
    panel.classList.add('full-page');
    documentRef.body.classList.add('file-capability-full-page');
  }

  function loadProviders() {
    if (providerStatus.textContent) return;
    void host.fileCapability('providers', {}).then((result) => {
      if (!result || !result.ok || !result.providers) return;
      const names = [];
      if (result.providers.everything) names.push('Everything');
      if (result.providers.directoryOpus) names.push('Opus');
      if (result.providers.libreOffice) names.push('LibreOffice');
      state.officeEditorAvailable = result.providers.officeEditor === true;
      updateOfficeButtons();
      providerStatus.textContent = names.join(' · ');
    }).catch(() => {});
  }

  function setExpanded(expanded) {
    state.expanded = Boolean(expanded);
    panel.classList.toggle('expanded', state.expanded);
    workspace?.classList.toggle('file-capability-expanded', state.expanded);
    setButtonSvg(
      documentRef,
      expandButton,
      state.expanded ? 'Collapse file preview' : 'Expand file preview',
      state.expanded
        ? ['M3.5 4.5h13v11h-13z', 'M12.5 4.5v11']
        : ['M3.5 4.5h13v11h-13z'],
    );
    expandButton.setAttribute('aria-pressed', String(state.expanded));
    openTabButton.hidden = state.fullPage || !state.expanded || !state.inspectedPath;
    updateOfficeButtons();
  }

  function setPanelWidth(width) {
    const viewportWidth = documentRef.defaultView?.innerWidth ?? 1200;
    const maxWidth = Math.max(300, viewportWidth - 190);
    state.width = Math.max(300, Math.min(maxWidth, Math.round(width)));
    panel.style.setProperty('--file-capability-width', state.width + 'px');
    workspace?.style.setProperty('--file-capability-width', state.width + 'px');
  }

  loadProviders();

  function disarmDelete() {
    state.deleteArmed = false;
    deleteButton.classList.remove('armed');
    deleteButton.textContent = 'Delete';
  }

  function setBusy(button, busy, busyText) {
    if (busy) {
      button.dataset.previousText = button.textContent;
      button.textContent = busyText || 'Working…';
      button.disabled = true;
      return;
    }
    button.textContent = button.dataset.previousText || button.textContent;
    delete button.dataset.previousText;
    button.disabled = false;
  }

  function releasePreviewResource(resourceId = state.previewResourceId) {
    if (!resourceId) return;
    if (resourceId === state.previewResourceId) state.previewResourceId = null;
    void host.fileCapability('preview-release', { resourceId }).catch(() => {});
  }

  function updateOfficeButtons() {
    const editing = Boolean(state.officeSessionId);
    editOfficeButton.hidden = !state.expanded || panel.classList.contains('browser-mode') || !state.officeEditorAvailable || !state.officeEligible;
    editOfficeButton.disabled = state.officeOpening;
    editOfficeButton.setAttribute('aria-pressed', String(editing));
    editOfficeButton.title = editing ? 'Return to preview; unsaved work stays open in LibreOffice' : 'Edit document inline';
    editOfficeButton.setAttribute('aria-label', editing ? 'Return to document preview' : 'Edit document inline');
    saveOfficeButton.hidden = !state.expanded || !editing;
  }

  async function closeOfficeEditor() {
    state.officeProgress?.stop();
    state.officeProgress = null;
    if (state.officeOpening) void host.fileCapability('office-editor-close-owner', {}).catch(() => {});
    const sessionId = state.officeSessionId;
    if (sessionId) {
      const result = await host.fileCapability('office-editor-close', { sessionId }).catch(error => ({ ok: false, message: String(error) }));
      if (!result?.ok) {
        itemMeta.textContent = result?.message || 'Save the document before leaving its editor.';
        return result || { ok: false };
      }
      if (state.officeSessionId !== sessionId) return result;
    }
    state.officeGeometry?.dispose();
    state.officeGeometry = null;
    state.officeObserver?.disconnect();
    state.officeObserver = null;
    state.officeSessionId = null;
    state.officeOpening = false;
    updateOfficeButtons();
    return { ok: true };
  }

  async function editOfficeDocument() {
    if (!state.inspectedPath || !state.officeEligible || state.officeOpening) return;
    if (state.officeSessionId) {
      if (!(await closeOfficeEditor())?.ok) return;
      await inspectPath(state.inspectedPath, state.context);
      return;
    }
    const target = state.inspectedPath, generation = ++state.inspectGeneration;
    clearPreview();
    state.officeOpening = true;
    updateOfficeButtons();
    const surface = documentRef.createElement('div');
    surface.className = 'file-capability-native-preview';
    surface.textContent = '';
    preview.append(surface);
    const loadId = `${Date.now()}:${generation}`;
    state.officeProgress = createEditorLoadingProgress({
      document: documentRef, container: preview,
      active: () => state.officeOpening && generation === state.inspectGeneration,
      status: async () => (await host.fileCapability('office-editor-status', { loadId }))?.progress,
    });
    await nextLayoutTick();
    await state.pdfPreviewClosePromise.catch(() => {});
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) return;
    const opened = await host.fileCapability('office-editor-open', { path: target, rect: nativePreviewRect(surface), loadId }).catch(error => ({ ok: false, message: String(error) }));
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) {
      if (opened?.ok && opened.sessionId) void host.fileCapability('office-editor-close', { sessionId: opened.sessionId }).catch(() => {});
      return;
    }
    state.officeOpening = false;
    state.officeProgress?.stop();
    state.officeProgress = null;
    if (!opened?.ok || typeof opened.sessionId !== 'string') {
      surface.textContent = opened?.message || 'The document could not be opened inline.';
      updateOfficeButtons();
      return;
    }
    surface.textContent = '';
    state.officeSessionId = opened.sessionId;
    if (!state.expanded) void host.fileCapability('office-editor-visible', { sessionId: opened.sessionId, visible: false }).catch(() => {});
    saveOfficeButton.disabled = opened.readOnly === true;
    const sessionId = opened.sessionId;
    state.officeGeometry = createPreviewGeometryScheduler({
      schedule: callback => documentRef.defaultView.requestAnimationFrame(callback),
      send: rect => host.fileCapability('office-editor-move', { sessionId, rect }),
    });
    const move = () => { if (state.expanded && state.officeSessionId === sessionId) state.officeGeometry?.update(nativePreviewRect(surface)); };
    if (typeof ResizeObserver === 'function') {
      state.officeObserver = new ResizeObserver(move);
      state.officeObserver.observe(surface);
    }
    updateOfficeButtons();
    move();
  }
  editOfficeButton.addEventListener('click', () => { void editOfficeDocument(); });
  saveOfficeButton.addEventListener('click', async () => {
    const sessionId = state.officeSessionId;
    if (!sessionId) return;
    saveOfficeButton.disabled = true;
    saveOfficeButton.setAttribute('aria-busy', 'true');
    const result = await host.fileCapability('office-editor-save', { sessionId }).catch(error => ({ ok: false, message: String(error) }));
    saveOfficeButton.disabled = false;
    saveOfficeButton.removeAttribute('aria-busy');
    if (state.officeSessionId !== sessionId) return;
    itemMeta.textContent = result?.ok ? 'Saved' : (result?.message || 'Could not save the document.');
  });

  function closeNativePreview() {
    state.nativeGeometry?.dispose();
    state.nativeGeometry = null;
    state.nativePreviewObserver?.disconnect();
    state.nativePreviewObserver = null;
    const sessionId = state.nativePreviewSessionId;
    state.nativePreviewSessionId = null;
    if (sessionId) void host.fileCapability('preview-native-close', { sessionId }).catch(() => {});
  }

  function closePdfPreview() {
    state.pdfPreviewObserver?.disconnect();
    state.pdfPreviewObserver = null;
    const sessionId = state.pdfPreviewSessionId;
    state.pdfPreviewSessionId = null;
    if (sessionId) {
      state.pdfPreviewClosePromise = Promise.resolve(state.pdfPreviewClosePromise)
        .catch(() => {})
        .then(() => host.fileCapability('preview-pdf-close', { sessionId }))
        .catch(() => {});
    }
    return state.pdfPreviewClosePromise;
  }

  function closeHtmlPreview() {
    state.htmlPreviewObserver?.disconnect();
    state.htmlPreviewObserver = null;
    const sessionId = state.htmlPreviewSessionId;
    state.htmlPreviewSessionId = null;
    if (sessionId) void host.fileCapability('preview-html-close', { sessionId }).catch(() => {});
  }

  const webLinkPreview = createWebLinkPreview({ host, onSession: id => { state.browserSessionId = id; } });

  function closeBrowserPreview() {
    state.browserObserver?.disconnect();
    state.browserObserver = null;
    state.browserSessionId = null;
    void webLinkPreview.close();
  }

  function stopBrowserTabPolling() {
    if (state.browserPollTimer) clearTimeout(state.browserPollTimer);
    state.browserPollTimer = null;
  }

  function hideBrowserTabs() {
    stopBrowserTabPolling();
    state.browserDownloadHover = false;
    void host.fileCapability('browser-download-bubble-hide', { immediate: true }).catch(() => {});
    state.browserObserver?.disconnect();
    state.browserObserver = null;
    state.browserSurface = null;
    void host.fileCapability('browser-tabs-visible', { visible: false }).catch(() => {});
  }

  function clearPreview({ preserveBrowser = false } = {}) {
    header.querySelector('.file-capability-image-toolbar')?.remove();
    void closeOfficeEditor();
    closeNativePreview();
    closePdfPreview();
    closeHtmlPreview();
    hideBrowserTabs();
    if (preserveBrowser) {
      state.browserObserver?.disconnect();
      state.browserObserver = null;
    } else {
      closeBrowserPreview();
    }
    state.imagePreviewObserver?.disconnect();
    state.imagePreviewObserver = null;
    state.markdownPreviewObserver?.disconnect();
    state.markdownPreviewObserver = null;
    state.markdownAutoscrollCancel?.();
    state.markdownAutoscrollCancel = null;
    releasePreviewResource();
    if (state.previewObjectUrl) {
      URL.revokeObjectURL(state.previewObjectUrl);
      state.previewObjectUrl = null;
    }
    preview.replaceChildren();
  }

  function stopChromeLayout() {
    state.chromeLayout?.stop();
    state.chromeLayout = null;
    if (!previewOnly) void host.fileCapability('chrome-pane-visible', { visible: false }).catch(() => {});
  }

  function applyBrowserHostState(hostTab) {
    if (!hostTab || !isBrowserTabId(hostTab.tabId)) return;
    const tab = state.browserTabs.find((candidate) => candidate.id === hostTab.tabId);
    if (!tab) return;
    const url = safeBrowserUrl(hostTab.url);
    if (url) tab.url = url;
    if (typeof hostTab.title === 'string' && hostTab.title) tab.title = hostTab.title.slice(0, 500);
    const hostFavicon = safeBrowserFavicon(hostTab.faviconUrl);
    if (hostFavicon) tab.faviconUrl = hostFavicon;
    persistBrowserTabs();
    syncBrowserChrome(hostTab);
  }

  function hydrateBrowserFavicons() {
    if (state.browserFaviconHydration) return state.browserFaviconHydration;
    const pending = state.browserTabs.filter((tab) => tab.url!=='about:blank' && !safeBrowserFavicon(tab.faviconUrl));
    if (pending.length === 0) return Promise.resolve();
    let cursor = 0;
    state.browserFaviconHydration = (async () => {
      const workers = Array.from({ length: Math.min(4, pending.length) }, async () => {
        while (cursor < pending.length) {
          const tab = pending[cursor++];
          if (!tab) continue;
          const expectedUrl = tab.url;
          const result = await host.fileCapability('browser-favicon-resolve', { url: expectedUrl }).catch((error) => ({
            __debugError: error instanceof Error ? error.message : String(error),
          }));
          try {
            windowRef.localStorage.setItem('papers:ayg:favicon-debug:' + encodeURIComponent(expectedUrl), JSON.stringify({
              ok: result?.ok ?? null,
              code: result?.code ?? null,
              message: result?.message ?? null,
              debugError: result?.__debugError ?? null,
              faviconType: typeof result?.faviconUrl,
              faviconLength: typeof result?.faviconUrl === 'string' ? result.faviconUrl.length : null,
              faviconPrefix: typeof result?.faviconUrl === 'string' ? result.faviconUrl.slice(0, 64) : null,
            }));
          } catch {}
          const faviconUrl = safeBrowserFavicon(result?.faviconUrl);
          if (!faviconUrl || !state.browserTabs.includes(tab) || tab.url !== expectedUrl) continue;
          tab.faviconUrl = faviconUrl;
          persistBrowserTabs();
          syncBrowserChrome();
        }
      });
      await Promise.all(workers);
    })().finally(() => {
      state.browserFaviconHydration = null;
    });
    return state.browserFaviconHydration;
  }

  function downloadProgress(download) {
    const total = Number(download?.totalBytes);
    const received = Number(download?.receivedBytes);
    if (!(total > 0) || !Number.isFinite(received)) return null;
    return Math.max(0, Math.min(1, received / total));
  }

  function syncDownloadIndicator(button) {
    if (!button) return;
    const active = state.browserDownloads.find((download) => download.state === 'progressing') || null;
    const progress = active ? downloadProgress(active) : null;
    button.classList.toggle('downloading', Boolean(active));
    button.classList.toggle('download-complete-flash', !active && state.browserDownloadCompletionPending);
    if (active) {
      button.style.setProperty('--download-progress', progress == null ? '.34turn' : String(progress) + 'turn');
      button.classList.toggle('download-indeterminate', progress == null);
      button.title = active.filename ? 'Downloading ' + active.filename : 'Downloading';
    } else {
      button.style.removeProperty('--download-progress');
      button.classList.remove('download-indeterminate');
      button.title = 'Downloads';
    }
  }

  async function showDownloadsBubble(button, auto = false) {
    if (!button?.isConnected || state.browserDownloadsOpen) return;
    const result = await host.fileCapability('browser-downloads', {}).catch(() => null);
    if (Array.isArray(result?.downloads)) state.browserDownloads = result.downloads;
    syncDownloadIndicator(button);
    const rect = button.getBoundingClientRect();
    const count = Math.max(1, Math.min(8, state.browserDownloads.length));
    const width = Math.min(320, Math.max(240, Math.round((windowRef?.innerWidth || 600) * 0.42)));
    const bubbleRect = {
      x: Math.max(4, Math.round(rect.right - width)),
      y: Math.round(rect.bottom + 2),
      width,
      height: state.browserDownloads.length ? Math.min(316, 12 + count * 39) : 58,
    };
    await host.fileCapability('browser-download-bubble-show', { rect: bubbleRect }).catch(() => null);
    if (auto) {
      windowRef?.setTimeout?.(() => {
        if (!state.browserDownloadHover) {
          void host.fileCapability('browser-download-bubble-hide', {}).catch(() => {});
        }
      }, 1500);
    }
  }

  function applyBrowserDownloads(downloads) {
    const previous = new Map(state.browserDownloads.map((download) => [download.id, download.state]));
    const next = Array.isArray(downloads) ? downloads : [];
    const started = next.some((download) => download.state === 'progressing' && !previous.has(download.id));
    const completed = next.some((download) => previous.get(download.id) === 'progressing' && download.state === 'completed');
    state.browserDownloads = next;
    if (started) state.browserDownloadCompletionPending = false;
    if (completed) state.browserDownloadCompletionPending = true;
    const button = preview.querySelector('.file-capability-browser-download-button');
    syncDownloadIndicator(button);
    if ((started || completed) && button) void showDownloadsBubble(button, true);
  }

  function syncBrowserChrome(hostTab = null) {
    const active = activeBrowserTab();
    const address = preview.querySelector('.file-capability-browser-address');
    if (address && active && documentRef.activeElement !== address) address.value = active.url==='about:blank'?'':active.url;
    const back = preview.querySelector('[data-browser-command="back"]');
    const forward = preview.querySelector('[data-browser-command="forward"]');
    if (back) back.disabled = hostTab ? !hostTab.canGoBack : false;
    if (forward) forward.disabled = hostTab ? !hostTab.canGoForward : false;
    for (const node of preview.querySelectorAll('[data-browser-tab-id]')) {
      const tab = state.browserTabs.find((candidate) => candidate.id === node.dataset.browserTabId);
      if (!tab) continue;
      node.classList.toggle('active', tab.id === state.activeBrowserTabId);
      const text = node.querySelector('.file-capability-browser-tab-text');
      if (text) text.textContent = browserTabFallbackTitle(tab);
      const favicon = node.querySelector('.file-capability-browser-tab-favicon');
      if (favicon) {
        if (tab.faviconUrl) favicon.src = tab.faviconUrl;
        favicon.hidden = !tab.faviconUrl;
      }
      node.title = tab.url;
    }
  }

  async function adoptBrowserOpenRequests(requests) {
    const surface = state.browserSurface;
    if (!surface?.isConnected || !Array.isArray(requests) || requests.length === 0) return false;
    let changed = false;
    for (const request of requests) {
      const url = safeBrowserUrl(request?.url);
      if (!url) continue;
      const activate = request?.activate !== false;
      const requestedTabId = isBrowserTabId(request?.tabId) ? request.tabId : null;
      const previousActiveId = state.activeBrowserTabId;
      const tab = createBrowserTab(url, { activate, tabId: requestedTabId });
      if (!tab) continue;
      const result = requestedTabId
        ? await host.fileCapability(
          activate ? 'browser-tab-activate' : 'browser-tab-state',
          activate
            ? { tabId: tab.id, rect: nativePreviewRect(surface) }
            : { tabId: tab.id },
        ).catch(() => null)
        : await host.fileCapability('browser-tab-open', {
          tabId: tab.id,
          url,
          rect: nativePreviewRect(surface),
          activate,
          reservePlainTab,
        }).catch(() => null);
      if (!result?.ok || !result.tab) {
        state.browserTabs = state.browserTabs.filter((candidate) => candidate.id !== tab.id);
        if (state.activeBrowserTabId === tab.id) state.activeBrowserTabId = previousActiveId;
        persistBrowserTabs();
        continue;
      }
      const resultUrl = safeBrowserUrl(result.tab.url);
      if (resultUrl) tab.url = resultUrl;
      if (typeof result.tab.title === 'string' && result.tab.title) tab.title = result.tab.title.slice(0, 500);
      changed = true;
    }
    if (changed) {
      persistBrowserTabs();
      renderBrowserWorkspace();
    }
    return changed;
  }

  async function refreshBrowserTabState() {
    const tab = activeBrowserTab();
    if (!tab || !state.expanded || !state.browserSurface?.isConnected) return;
    const [result, downloadsResult, openRequestsResult] = await Promise.all([
      host.fileCapability('browser-tab-state', { tabId: tab.id }).catch(() => null),
      host.fileCapability('browser-downloads', {}).catch(() => null),
      host.fileCapability('browser-tab-open-requests', {}).catch(() => null),
    ]);
    if (result?.ok && result.tab) applyBrowserHostState(result.tab);
    if (downloadsResult?.ok && Array.isArray(downloadsResult.downloads)) {
      applyBrowserDownloads(downloadsResult.downloads);
    }
    if (openRequestsResult?.ok && await adoptBrowserOpenRequests(openRequestsResult.requests)) return;
  }

  function scheduleBrowserTabPolling() {
    stopBrowserTabPolling();
    const poll = async () => {
      await refreshBrowserTabState();
      if (!state.expanded || !state.browserSurface?.isConnected) return;
      state.browserPollTimer = setTimeout(poll, BROWSER_TAB_POLL_MS);
    };
    state.browserPollTimer = setTimeout(poll, BROWSER_TAB_POLL_MS);
  }

  function moveActiveBrowserTab() {
    const tab = activeBrowserTab();
    const surface = state.browserSurface;
    if (!tab || tab.url==='about:blank' || !surface?.isConnected || !state.expanded) return;
    void host.fileCapability('browser-tab-move', {
      tabId: tab.id,
      rect: nativePreviewRect(surface),
    }).catch(() => {});
  }

  async function openActiveBrowserTab() {
    const tab = activeBrowserTab();
    const surface = state.browserSurface;
    if (!tab || !surface?.isConnected || !state.expanded) return false;
    if(tab.url==='about:blank'){surface.textContent='';return true;}
    await nextLayoutTick();
    if (tab.id !== state.activeBrowserTabId || surface !== state.browserSurface) return false;
    const result = await host.fileCapability('browser-tab-open', {
      tabId: tab.id,
      url: tab.url,
      rect: nativePreviewRect(surface),
      reservePlainTab,
    }).catch((error) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    }));
    if (!result?.ok) {
      surface.textContent = result?.message || result?.error || 'This tab could not be opened.';
      return false;
    }
    surface.textContent = '';
    void host.fileCapability('browser-tabs-visible', { visible: !state.transientOverlay }).catch(() => {});
    if (result.tab) applyBrowserHostState(result.tab);
    scheduleBrowserTabPolling();
    return true;
  }

  async function sendBrowserCommand(command) {
    const tab = activeBrowserTab();
    if (!tab || tab.url==='about:blank') return;
    const result = await host.fileCapability('browser-tab-command', {
      tabId: tab.id,
      command,
    }).catch(() => null);
    if (result?.ok && result.tab) applyBrowserHostState(result.tab);
    windowRef?.setTimeout?.(() => { void refreshBrowserTabState(); }, 120);
  }

  async function openLensScreen() {
    const sourceTab = activeBrowserTab();
    const targetTabId = windowRef?.crypto?.randomUUID?.();
    if (!sourceTab || !targetTabId) return;
    const result = await requestBrowserLensCapture(host, sourceTab.id, targetTabId).catch((error) => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    if (result?.ok && result.tab) {
      const url = safeBrowserUrl(result.tab.url);
      if (!url || result.tab.tabId !== targetTabId) {
        setStatus('Lens returned an invalid result tab.');
        return;
      }
      state.browserTabs.push({
        id: targetTabId,
        url,
        title: typeof result.tab.title === 'string' && result.tab.title ? result.tab.title.slice(0, 500) : 'Google Lens',
        sourceKey: null,
        lastActiveAt: Date.now(),
      });
      if (state.browserTabs.length > MAX_STORED_BROWSER_TABS) {
        const overflow = state.browserTabs.splice(0, state.browserTabs.length - MAX_STORED_BROWSER_TABS);
        for (const stale of overflow) {
          void host.fileCapability('browser-tab-close', { tabId: stale.id }).catch(() => {});
        }
      }
      state.activeBrowserTabId = targetTabId;
      persistBrowserTabs();
      renderBrowserWorkspace();
      return;
    }
    if (!result?.cancelled) {
      setStatus(result?.message || result?.error || 'Lens screen capture could not start.');
    }
  }

  async function populateDownloadsPage(container) {
    if (!container) return;
    container.replaceChildren();
    const result = await host.fileCapability('browser-downloads', {}).catch(() => null);
    const downloads = Array.isArray(result?.downloads) ? result.downloads : [];
    if (!downloads.length) {
      const empty = documentRef.createElement('div');
      empty.className = 'file-capability-browser-download-empty';
      empty.textContent = 'No recent downloads';
      container.append(empty);
      return;
    }
    const list = documentRef.createElement('div');
    list.className = 'file-capability-browser-download-list';
    for (const download of downloads.slice(0, 50)) {
      const row = documentRef.createElement('div');
      row.className = 'file-capability-browser-download';
      const draggable = download.state === 'completed' && isAbsoluteWindowsPath(download.path);
      row.draggable = draggable;
      if (draggable) {
        let nativeDragStarted = false;
        row.addEventListener('dragstart', (event) => {
          nativeDragStarted = false;
          event.preventDefault();
          void host.fileCapability('native-drag',{paths:[download.path]}).catch(error=>setStatus(error instanceof Error?error.message:'Native file drag failed.'));
          row.classList.add('dragging');
          const payload = JSON.stringify([{
            target: download.path,
            name: download.filename || basename(download.path),
          }]);
          event.dataTransfer?.setData('application/x-papers-native-items', payload);
          event.dataTransfer?.setData('text/plain', download.path);
          if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copyLink';
        });
        row.addEventListener('drag', (event) => {
          if (nativeDragStarted || !windowRef) return;
          const outsideWindow = event.screenX < windowRef.screenX
            || event.screenY < windowRef.screenY
            || event.screenX >= windowRef.screenX + windowRef.outerWidth
            || event.screenY >= windowRef.screenY + windowRef.outerHeight;
          if (!outsideWindow) return;
          nativeDragStarted = true;
          void host.fileCapability('native-drag', { paths: [download.path] }).catch((error) => {
            nativeDragStarted = false;
            setStatus(error instanceof Error ? error.message : 'Native file drag failed.');
          });
        });
        row.addEventListener('dragend', () => {
          nativeDragStarted = false;
          row.classList.remove('dragging');
        });
      }
      const label = documentRef.createElement('button');
      label.type = 'button';
      label.className = 'file-capability-browser-download-name';
      label.textContent = download.filename || 'Download';
      label.title = download.path || download.url || '';
      label.disabled = download.state !== 'completed' || !download.path;
      label.addEventListener('click', () => {
        if (!download.path) return;
        void host.fileCapability('open', { path: download.path }).catch(() => {});
      });
      const stateLabel = documentRef.createElement('span');
      stateLabel.className = 'file-capability-browser-download-state';
      if (download.state === 'progressing' && Number(download.totalBytes) > 0) {
        const percent = Math.min(100, Math.round((Number(download.receivedBytes) / Number(download.totalBytes)) * 100));
        stateLabel.textContent = percent + '%';
      } else {
        stateLabel.textContent = download.state || '';
      }
      const reveal = createButton(documentRef, '⌕', 'file-capability-browser-download-reveal');
      reveal.title = 'Show in folder';
      reveal.disabled = !download.path;
      reveal.addEventListener('click', () => {
        if (!download.path) return;
        void host.fileCapability('reveal', { path: download.path }).catch(() => {});
      });
      row.append(label, stateLabel, reveal);
      list.append(row);
    }
    container.append(list);
  }

  function syncAdblockButton(button, adblock) {
    if (!button || !adblock) return;
    const enabled = adblock.enabled !== false;
    button.classList.toggle('active', enabled && adblock.status !== 'failed');
    button.dataset.adblockStatus = adblock.status || '';
    if (adblock.status === 'loading') button.title = 'Ad blocker: loading';
    else if (adblock.status === 'failed') button.title = 'Ad blocker unavailable' + (adblock.error ? ': ' + adblock.error : '');
    else button.title = enabled ? 'Ad blocker: on' : 'Ad blocker: off';
  }

  async function refreshAdblockButton(button) {
    const result = await host.fileCapability('browser-adblock-state', {}).catch(() => null);
    if (result?.ok && result.adblock) syncAdblockButton(button, result.adblock);
  }

  function normalizeBrowserAddress(value) {
    const input = String(value || '').trim();
    const direct = safeBrowserUrl(input);
    if (direct) return direct;
    if (/^[^\s/]+\.[^\s]+(?:\/.*)?$/i.test(input)) {
      const host = safeBrowserUrl('https://' + input);
      if (host) return host;
    }
    return input ? DEFAULT_SEARCH_URL + encodeURIComponent(input) : DEFAULT_BROWSER_HOME;
  }

  function closeBrowserTabs(tabId, others = false) {
    const plan = browserTabClosePlan(state.browserTabs, state.activeBrowserTabId, tabId, others);
    if (!plan) return;
    state.browserTabs = plan.tabs;
    state.activeBrowserTabId = plan.activeId;
    for (const tab of plan.closed) void host.fileCapability('browser-tab-close', { tabId: tab.id }).catch(() => {});
    persistBrowserTabs();
    renderBrowserWorkspace();
  }

  function renderBrowserWorkspace() {
    if(windowRef.ProximaBrowserHost){renderWebLinkPreview();return;}
    if (previewOnly) { renderWebLinkPreview(); return; }
    const source = state.chromePaneSource;
    stopChromeLayout();
    panel.classList.add('browser-mode', 'native-chrome-layout');
    inspector.classList.add('browser-mode');
    if (!source || !state.expanded) return;
    const generation = state.inspectGeneration;
    const current = () => state.expanded && state.inspectedUrl === source.url && generation === state.inspectGeneration;
    const move = rect => {
      if (!nativeLayoutManaged && rect && current()) void host.fileCapability('chrome-pane-move', { rect }).catch(() => {});
    };
    if (!nativeLayoutManaged) state.chromeLayout = trackChromeLayout({ panel, header, viewport: windowRef, update: move });
    providerStatus.textContent = '';
    void nextLayoutTick().then(async () => {
      if (!current()) return;
      const rect = chromeLayoutBounds(panel, header, windowRef);
      if (!rect) return;
      await host.fileCapability('chrome-pane-visible', { visible: !state.transientOverlay });
      if (!current()) return;
      const result = await host.fileCapability('chrome-pane-open', {
        source: state.chromeResume ? 'workspace:resume' : source.shortcutId ? 'shortcut:' + source.shortcutId : 'url:' + source.url,
        url: source.url, rect,
      }).catch(error => ({ ok: false, error: error.message || String(error) }));
      if (!current()) return;
      providerStatus.textContent = '';
      if (!result?.ok) console.warn('Native pane:', result?.message || result?.error || 'Chrome could not be attached.');
      if (!nativeLayoutManaged) state.chromeLayout?.refresh();
      await host.fileCapability('chrome-pane-visible', { visible: !state.transientOverlay });
    }).catch(error => { if (current()) { providerStatus.textContent = ''; console.warn('Native pane:', error); } });
  }
  function renderLegacyBrowserWorkspace() {
    panel.classList.add('browser-mode');
    inspector.classList.add('browser-mode');
    clearPreview();
    const shell = documentRef.createElement('div');
    shell.className = 'file-capability-browser-shell';
    const tabsBar = documentRef.createElement('div');
    tabsBar.className = 'file-capability-browser-tabs';

    for (const tab of state.browserTabs) {
      const item = documentRef.createElement('div');
      item.className = 'file-capability-browser-tab';
      item.dataset.browserTabId = tab.id;
      item.title = browserTabFallbackTitle(tab);
      item.addEventListener('contextmenu', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        const result = await host.fileCapability('browser-tab-menu', { tabId: tab.id, hasOthers: state.browserTabs.length > 1 }).catch(() => null);
        if (result?.ok && result.action === 'close') closeBrowserTabs(tab.id);
        else if (result?.ok && result.action === 'close-others') closeBrowserTabs(tab.id, true);
      });
      const select = createButton(documentRef, '', 'file-capability-browser-tab-label');
      const favicon = documentRef.createElement('img');
      favicon.className = 'file-capability-browser-tab-favicon';
      favicon.alt = '';
      favicon.draggable = false;
      favicon.src = tab.faviconUrl || '';
      favicon.hidden = !tab.faviconUrl;
      const tabText = documentRef.createElement('span');
      tabText.className = 'file-capability-browser-tab-text';
      tabText.textContent = browserTabFallbackTitle(tab);
      select.append(favicon, tabText);
      const fallbackIcon=documentRef.createElement('span');
      fallbackIcon.className='file-capability-browser-tab-monogram';
      fallbackIcon.textContent=browserTabFallbackTitle(tab).slice(0,1).toUpperCase();
      fallbackIcon.hidden=Boolean(tab.faviconUrl);
      select.prepend(fallbackIcon);
      select.addEventListener('click', () => {
        state.browserDownloadsOpen = false;
        state.activeBrowserTabId = tab.id;
        tab.lastActiveAt = Date.now();
        persistBrowserTabs();
        renderBrowserWorkspace();
      });
      const close = createButton(documentRef, '×', 'file-capability-browser-tab-close');
      close.title = 'Close tab';
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        closeBrowserTabs(tab.id);
      });
      item.append(select, close);
      tabsBar.append(item);
    }

    const add = createButton(documentRef, '+', 'file-capability-browser-tab-add');
    add.title = 'New tab';
    add.addEventListener('click', () => {
      state.browserDownloadsOpen = false;
      const tab = createBrowserTab(DEFAULT_BROWSER_HOME, { title: 'Google' });
      if (!tab) return;
      renderBrowserWorkspace();
      windowRef?.setTimeout?.(() => preview.querySelector('.file-capability-browser-address')?.select?.(), 0);
    });
    tabsBar.append(add);
    installBrowserTabDrag(tabsBar, {
      tabs:()=>state.browserTabs,
      reorder:tabs=>{state.browserTabs=tabs;persistBrowserTabs();renderBrowserWorkspace();},
      open:(url,index)=>{
        const tab=createBrowserTab(url);
        if(!tab)return;
        state.browserTabs=insertBrowserTab(state.browserTabs.filter(item=>item.id!==tab.id),tab,index);
        state.browserDownloadsOpen=false;
        persistBrowserTabs();renderBrowserWorkspace();
      },
    });

    const toolbar = documentRef.createElement('form');
    toolbar.className = 'file-capability-browser-toolbar';
    const back = createButton(documentRef, '←', 'file-capability-browser-nav');
    back.dataset.browserCommand = 'back';
    back.title = 'Back';
    const forward = createButton(documentRef, '→', 'file-capability-browser-nav');
    forward.dataset.browserCommand = 'forward';
    forward.title = 'Forward';
    const reload = createButton(documentRef, '↻', 'file-capability-browser-nav');
    reload.dataset.browserCommand = 'reload';
    reload.title = 'Reload';
    for (const [button, command] of [[back, 'back'], [forward, 'forward'], [reload, 'reload']]) {
      button.addEventListener('click', (event) => {
        event.preventDefault();
        void sendBrowserCommand(command);
      });
    }
    const lens = createButton(documentRef, '⌾', 'file-capability-browser-nav file-capability-browser-tool');
    lens.title = 'Google Lens';
    lens.addEventListener('click', (event) => {
      event.preventDefault();
      void openLensScreen();
    });
    const downloads = createButton(documentRef, '', 'file-capability-browser-nav file-capability-browser-tool file-capability-browser-download-button');
    downloads.title = 'Downloads';
    downloads.classList.toggle('active', state.browserDownloadsOpen);
    const downloadGlyph = documentRef.createElement('span');
    downloadGlyph.className = 'file-capability-browser-download-glyph';
    downloadGlyph.textContent = '↓';
    const downloadPie = documentRef.createElement('span');
    downloadPie.className = 'file-capability-browser-download-pie';
    downloads.append(downloadGlyph, downloadPie);
    syncDownloadIndicator(downloads);
    downloads.addEventListener('mouseenter', () => {
      state.browserDownloadHover = true;
      state.browserDownloadCompletionPending = false;
      syncDownloadIndicator(downloads);
      void showDownloadsBubble(downloads);
    });
    downloads.addEventListener('mouseleave', () => {
      state.browserDownloadHover = false;
      void host.fileCapability('browser-download-bubble-hide', {}).catch(() => {});
    });
    downloads.addEventListener('click', (event) => {
      event.preventDefault();
      state.browserDownloadCompletionPending = false;
      void host.fileCapability('browser-download-bubble-hide', { immediate: true }).catch(() => {});
      state.browserDownloadsOpen = !state.browserDownloadsOpen;
      renderBrowserWorkspace();
    });
    const adblock = createButton(documentRef, '◇', 'file-capability-browser-nav file-capability-browser-tool file-capability-browser-adblock');
    adblock.title = 'Ad blocker';
    adblock.addEventListener('click', async (event) => {
      event.preventDefault();
      const stateResult = await host.fileCapability('browser-adblock-state', {}).catch(() => null);
      const enabled = stateResult?.ok && stateResult.adblock
        ? stateResult.adblock.enabled !== false
        : true;
      const result = await host.fileCapability('browser-adblock-set', { enabled: !enabled }).catch(() => null);
      if (result?.ok && result.adblock) syncAdblockButton(adblock, result.adblock);
      const tab = activeBrowserTab();
      if (tab) void sendBrowserCommand('reload');
    });
    const address = documentRef.createElement('input');
    address.className = 'file-capability-browser-address';
    address.type = 'text';
    address.autocomplete = 'off';
    address.spellcheck = false;
    address.placeholder = 'Enter URL';
    address.value = state.browserDownloadsOpen ? 'Downloads' : (activeBrowserTab()?.url==='about:blank'?'':activeBrowserTab()?.url || '');
    address.disabled = state.browserDownloadsOpen;
    address.addEventListener('pointerdown', (event) => {
      if (documentRef.activeElement === address) return;
      event.preventDefault();
      address.focus();
      address.select();
    });
    address.addEventListener('focus', () => address.select());
    toolbar.addEventListener('submit', (event) => {
      event.preventDefault();
      const tab = activeBrowserTab();
      const url = normalizeBrowserAddress(address.value);
      if (!tab || !url) return;
      const wasBlank=tab.url==='about:blank';
      const previousOrigin = safeBrowserUrl(tab.url) ? new URL(tab.url).origin : null;
      const nextOrigin = new URL(url).origin;
      tab.url = url;
      tab.title = '';
      if (previousOrigin && previousOrigin !== nextOrigin) tab.faviconUrl = '';
      tab.lastActiveAt = Date.now();
      persistBrowserTabs();
      if(wasBlank){void openActiveBrowserTab();return;}
      void host.fileCapability('browser-tab-navigate', { tabId: tab.id, url })
        .then((result) => {
          if (result?.ok && result.tab) applyBrowserHostState(result.tab);
        })
        .catch(() => {});
    });
    toolbar.append(back, forward, reload, lens, downloads, adblock, address);

    const surface = documentRef.createElement('div');
    surface.className = 'file-capability-native-preview file-capability-browser-preview';
    state.browserSurface = surface;
    shell.append(tabsBar, toolbar, surface);
    preview.append(shell);
    syncBrowserChrome();
    void hydrateBrowserFavicons();
    void refreshAdblockButton(adblock);

    if (state.browserDownloadsOpen) {
      back.disabled = true;
      forward.disabled = true;
      reload.disabled = true;
      lens.disabled = true;
      adblock.disabled = true;
      surface.classList.add('file-capability-browser-downloads-page');
      void populateDownloadsPage(surface);
      return;
    }

    if (!state.expanded) {
      surface.textContent = 'Expand the preview pane to use the browser.';
      return;
    }
    const tab = activeBrowserTab();
    if (!tab) {
      surface.textContent = 'Open a tab with + or select a web link in As you Go.';
      return;
    }
    const move = () => moveActiveBrowserTab();
    if (typeof ResizeObserver === 'function') {
      state.browserObserver = new ResizeObserver(move);
      state.browserObserver.observe(surface);
    }
    documentRef.defaultView?.addEventListener('resize', move, { passive: true, once: true });
    void openActiveBrowserTab();
  }

  function renderWebSelection(source) {
    const url = safeBrowserUrl(source?.url);
    if (!url) {
      renderEmptySelection(0);
      return;
    }
    browserSourceSelection.update(source, url);
    state.chromeResume = false;
    state.chromePaneSource = { ...source, url };
    ++state.inspectGeneration;
    state.context = null;
    state.inspectedPath = null;
    state.inspectedUrl = url;
    state.lastPreviewResult = null;
    disarmDelete();
    renameRow.hidden = true;
    itemTitle.textContent = source.name || url;
    itemMeta.textContent = previewOnly ? 'Web preview' : 'Web browser';
    setDisplayedPath(url);
    copyPathButton.hidden = false;
    revealButton.hidden = true;
    openTabButton.hidden = true;
    actions.hidden = true;
    state.browserDownloadsOpen = false;
    // Chrome owns tabs and session persistence; do not recreate legacy tab records.
    clearPreview({ preserveBrowser: previewOnly });
    renderBrowserWorkspace();
  }

  function renderWebLinkPreview() {
    clearPreview({ preserveBrowser: true });
    panel.classList.remove('browser-mode', 'native-chrome-layout');
    inspector.classList.remove('browser-mode');
    const url = state.inspectedUrl;
    if (!safeBrowserUrl(url) || !state.expanded || state.previewSuspended || state.transientOverlay) return;
    if(windowRef.ProximaBrowserHost){windowRef.ProximaBrowserHost.renderWebPreview(preview,url);return;}
    const generation = state.inspectGeneration;
    const surface = documentRef.createElement('div');
    surface.className = 'file-capability-native-preview file-capability-browser-preview';
    surface.textContent = 'Loading link preview…';
    preview.append(surface);
    const current = () => surface.isConnected && state.expanded && !state.previewSuspended
      && !state.transientOverlay && generation === state.inspectGeneration && state.inspectedUrl === url;
    void nextLayoutTick().then(async () => {
      if (!current()) return;
      const result = await webLinkPreview.open(url, nativePreviewRect(surface), current);
      if (!current() || !result) return;
      surface.textContent = result.ok ? '' : result.message || result.error || 'Link preview could not load.';
      if (result.ok && typeof ResizeObserver === 'function') {
        state.browserObserver = new ResizeObserver(() => refreshPreviewGeometry());
        state.browserObserver.observe(surface);
      }
      refreshPreviewGeometry();
    }).catch(error => { if (current()) surface.textContent = error.message || 'Link preview could not load.'; });
  }

  function renderImagePreview(source) {
    const shell = documentRef.createElement('div');
    shell.className = 'file-capability-image-shell';
    const viewport = documentRef.createElement('div');
    viewport.className = 'file-capability-image-viewport';
    const stage = documentRef.createElement('div');
    stage.className = 'file-capability-image-stage';
    const image = documentRef.createElement('img');
    image.src = source;
    image.alt = itemTitle.textContent || '';
    image.className = 'file-capability-preview-image';
    image.draggable = false;
    stage.append(image);
    viewport.append(stage);
    shell.append(viewport);
    preview.append(shell);

    let scale = 1;
    let fitMode = true;
    const clamp = (value) => Math.max(0.05, Math.min(10, value));
    const apply = () => {
      const naturalWidth = image.naturalWidth || 1;
      const naturalHeight = image.naturalHeight || 1;
      if (fitMode && viewport.clientWidth > 0 && viewport.clientHeight > 0) {
        scale = clamp(Math.min(
          viewport.clientWidth / naturalWidth,
          viewport.clientHeight / naturalHeight,
        ));
      }
      const width = Math.max(1, Math.round(naturalWidth * scale));
      const height = Math.max(1, Math.round(naturalHeight * scale));
      image.style.width = width + 'px';
      image.style.height = height + 'px';
      stage.style.width = Math.max(viewport.clientWidth, width) + 'px';
      stage.style.height = Math.max(viewport.clientHeight, height) + 'px';
    };
    const step = (factor, anchorClientX = null, anchorClientY = null) => {
      const rect = viewport.getBoundingClientRect();
      const anchorX = Number.isFinite(anchorClientX) ? anchorClientX - rect.left : viewport.clientWidth / 2;
      const anchorY = Number.isFinite(anchorClientY) ? anchorClientY - rect.top : viewport.clientHeight / 2;
      const beforeX = viewport.scrollLeft + anchorX;
      const beforeY = viewport.scrollTop + anchorY;
      const beforeScale = scale;
      fitMode = false;
      scale = clamp(scale * factor);
      apply();
      const ratio = scale / Math.max(0.0001, beforeScale);
      viewport.scrollLeft = Math.max(0, beforeX * ratio - anchorX);
      viewport.scrollTop = Math.max(0, beforeY * ratio - anchorY);
    };
    viewport.addEventListener('wheel', (event) => {
      event.preventDefault();
      step(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX, event.clientY);
    }, { passive: false });
    let pan = null;
    viewport.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      pan = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        scrollLeft: viewport.scrollLeft,
        scrollTop: viewport.scrollTop,
      };
      viewport.classList.add('panning');
      viewport.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
    viewport.addEventListener('pointermove', (event) => {
      if (!pan || pan.pointerId !== event.pointerId) return;
      viewport.scrollLeft = pan.scrollLeft - (event.clientX - pan.x);
      viewport.scrollTop = pan.scrollTop - (event.clientY - pan.y);
      event.preventDefault();
    });
    const finishPan = (event) => {
      if (!pan || pan.pointerId !== event.pointerId) return;
      if (viewport.hasPointerCapture?.(event.pointerId)) viewport.releasePointerCapture?.(event.pointerId);
      pan = null;
      viewport.classList.remove('panning');
    };
    viewport.addEventListener('pointerup', finishPan);
    viewport.addEventListener('pointercancel', finishPan);
    viewport.addEventListener('lostpointercapture', () => {
      pan = null;
      viewport.classList.remove('panning');
    });
    image.addEventListener('load', apply, { once: true });
    if (image.complete) apply();
    if (typeof ResizeObserver === 'function') {
      state.imagePreviewObserver = new ResizeObserver(() => {
        if (fitMode) apply();
      });
      state.imagePreviewObserver.observe(viewport);
    }
  }

  function previewBlobUrl(data) {
    if (!data || typeof data.dataUrl !== 'string') return null;
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(data.dataUrl);
    if (!match) return null;
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    state.previewObjectUrl = URL.createObjectURL(new Blob([bytes], { type: data.mime || match[1] }));
    return state.previewObjectUrl;
  }

  function previewSource(data) {
    if (data && typeof data.url === 'string') {
      try {
        const parsed = new URL(data.url);
        if (parsed.protocol === 'papers-file-preview:') return parsed.toString();
        // In the browser, BOP serves the file itself from this page's own address.
        const win = documentRef.defaultView;
        if (win?.ProximaBrowserHost && parsed.origin === win.location.origin) return parsed.toString();
      } catch {}
    }
    return previewBlobUrl(data);
  }

  function renderEntry(entry) {
    state.officeEligible = entry?.kind === 'file' && /\.(?:docx?|odt|rtf|xlsx?|ods)$/i.test(entry.path || state.inspectedPath || '');
    updateOfficeButtons();
    if (!entry) {
      itemTitle.textContent = basename(state.inspectedPath) || 'File';
      itemMeta.textContent = '';
      return;
    }
    itemTitle.textContent = entry.name || basename(entry.path);
    const meta = [];
    meta.push(entry.kind === 'folder' ? 'Folder' : (entry.extension || 'File'));
    if (entry.kind === 'file' && Number.isFinite(entry.size)) meta.push(formatBytes(entry.size));
    if (Number.isFinite(entry.modifiedAt)) {
      try { meta.push(new Date(entry.modifiedAt).toLocaleString()); } catch {}
    }
    itemMeta.textContent = meta.filter(Boolean).join(' · ');
  }

  function renderDirectory(items) {
    clearPreview();
    const list = documentRef.createElement('div');
    list.className = 'file-capability-directory';
    for (const entry of items || []) {
      const button = createButton(documentRef, '', 'file-capability-directory-entry');
      const name = documentRef.createElement('strong');
      name.textContent = entry.name;
      const meta = documentRef.createElement('span');
      meta.textContent = entry.kind === 'folder' ? 'Folder' : formatBytes(entry.size);
      button.append(name, meta);
      button.addEventListener('click', () => void inspectPath(entry.path, null));
      list.append(button);
    }
    if (!list.childElementCount) {
      const empty = documentRef.createElement('p');
      empty.className = 'file-capability-empty';
      empty.textContent = 'This folder is empty.';
      list.append(empty);
    }
    preview.append(list);
  }

  function nativePreviewRect(node) {
    const rect = node.getBoundingClientRect();
    // Inside a Proxima blob pane this page is a frame: native windows are placed in the outer page's
    // coordinates, so add where the pane's frame sits (and park them while the pane is closed).
    const frame = documentRef.defaultView?.__papersBlobFrame, away = state.transientOverlay || frame?.hidden;
    return {
      x: away ? -10000 : Math.round(rect.x + (frame?.x || 0)),
      y: away ? -10000 : Math.round(rect.y + (frame?.y || 0)),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
  }

  function nextLayoutTick() {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      setTimeout(done, 50);
      const raf = documentRef.defaultView?.requestAnimationFrame;
      if (typeof raf === 'function') raf.call(documentRef.defaultView, done);
    });
  }

  async function startNativePreview(data) {
    const target = state.inspectedPath;
    const generation = state.inspectGeneration;
    const surface = documentRef.createElement('div');
    surface.className = 'file-capability-native-preview';
    preview.append(surface);
    if (!state.expanded || !target) {
      surface.textContent = 'Expand the preview pane to show the Windows preview.';
      return;
    }
    await nextLayoutTick();
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) return;
    const opened = await host.fileCapability('preview-native-open', { path: target, rect: nativePreviewRect(surface) }).catch((error) => ({ ok: false, message: error instanceof Error ? error.message : String(error) }));
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) {
      if (opened && opened.ok && typeof opened.sessionId === 'string') void host.fileCapability('preview-native-close', { sessionId: opened.sessionId }).catch(() => {});
      return;
    }
    if (!opened || !opened.ok || typeof opened.sessionId !== 'string') {
      surface.textContent = 'Preparing another preview…';
      const fallback = await host.fileCapability('preview', { path: target, skipWindowsPreview: true }).catch(error => ({ ok: false, message: error instanceof Error ? error.message : String(error) }));
      if (generation !== state.inspectGeneration || state.inspectedPath !== target) {
        if (fallback?.preview?.resourceId) void host.fileCapability('preview-release', { resourceId: fallback.preview.resourceId }).catch(() => {});
        return;
      }
      renderPreview(fallback);
      return;
    }
    state.nativePreviewSessionId = opened.sessionId;
    const sessionId = opened.sessionId;
    state.nativeGeometry = createPreviewGeometryScheduler({
      schedule:callback=>documentRef.defaultView.requestAnimationFrame(callback),
      // Visibility is part of the scheduler identity: a hidden tab may
      // return at the identical rectangle without reopening its viewer.
      send:({rect,visible})=>host.fileCapability('preview-native-move',{sessionId,rect,visible}),
    });
    const move = () => {
      if (!state.nativePreviewSessionId || !state.expanded) return;
      const rect=state.previewSuspended&&state.previewLastRect?state.previewLastRect:nativePreviewRect(surface);
      state.nativeGeometry?.update({rect,visible:!state.previewSuspended});
    };
    refreshPreviewGeometry();
    // The Windows viewer is a separate native window: a surface that moves without
    // resizing (neighbouring panes shifting) fires no ResizeObserver, so also re-check
    // its position. The scheduler drops unchanged rectangles.
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(move) : null;
    resize?.observe(surface);
    const follow = setInterval(() => { if (surface.isConnected) move(); }, 250);
    state.nativePreviewObserver = { disconnect() { resize?.disconnect(); clearInterval(follow); } };
    documentRef.defaultView?.addEventListener('resize', move, { passive: true, once: true });
  }

  async function startPdfPreview(data) {
    const target = state.inspectedPath;
    const generation = state.inspectGeneration;
    const resourceId = typeof data.resourceId === 'string' ? data.resourceId : null;
    const surface = documentRef.createElement('div');
    surface.className = 'file-capability-native-preview';
    preview.append(surface);
    if (!resourceId) {
      surface.textContent = 'PDF preview resource is unavailable.';
      return;
    }
    if (!state.expanded || !target) {
      surface.textContent = 'Expand the preview pane to show the PDF.';
      return;
    }
    await nextLayoutTick();
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) {
      releasePreviewResource(resourceId);
      return;
    }
    await state.pdfPreviewClosePromise.catch(() => {});
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) {
      releasePreviewResource(resourceId);
      return;
    }

    if (state.previewResourceId === resourceId) state.previewResourceId = null;
    const opened = await host.fileCapability('preview-pdf-open', {
      resourceId,
      rect: nativePreviewRect(surface),
      stateKey: typeof data.previewStateKey === 'string' ? data.previewStateKey : undefined,
    }).catch((error) => {
      releasePreviewResource(resourceId);
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    });
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) {
      if (opened && opened.ok && typeof opened.sessionId === 'string') {
        void host.fileCapability('preview-pdf-close', { sessionId: opened.sessionId }).catch(() => {});
      } else {
        releasePreviewResource(resourceId);
      }
      return;
    }
    if (!opened || !opened.ok || typeof opened.sessionId !== 'string') {
      releasePreviewResource(resourceId);
      surface.textContent = opened && opened.message ? opened.message : 'PDF preview could not be hosted.';
      return;
    }
    state.pdfPreviewSessionId = opened.sessionId;
    refreshPreviewGeometry();
    const move = () => {
      if (!state.pdfPreviewSessionId || !state.expanded) return;
      void host.fileCapability('preview-pdf-move', {
        sessionId: state.pdfPreviewSessionId,
        rect: nativePreviewRect(surface),
      }).catch(() => {});
    };
    if (typeof ResizeObserver === 'function') {
      state.pdfPreviewObserver = new ResizeObserver(move);
      state.pdfPreviewObserver.observe(surface);
    }
    documentRef.defaultView?.addEventListener('resize', move, { passive: true, once: true });
  }

  async function startHtmlPreview(data) {
    const target = state.inspectedPath;
    const generation = state.inspectGeneration;
    const resourceId = typeof data.resourceId === 'string' ? data.resourceId : null;
    const surface = documentRef.createElement('div');
    surface.className = 'file-capability-native-preview';
    preview.append(surface);
    if (!resourceId) {
      surface.textContent = 'Interactive HTML preview resource is unavailable.';
      return;
    }
    if (!state.expanded || !target) {
      surface.textContent = 'Expand the preview pane to use this page.';
      return;
    }
    await nextLayoutTick();
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) {
      releasePreviewResource(resourceId);
      return;
    }

    if (state.previewResourceId === resourceId) state.previewResourceId = null;
    const opened = await host.fileCapability('preview-html-open', {
      resourceId,
      rect: nativePreviewRect(surface),
    }).catch((error) => {
      releasePreviewResource(resourceId);
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    });
    if (generation !== state.inspectGeneration || state.inspectedPath !== target) {
      if (opened && opened.ok && typeof opened.sessionId === 'string') {
        void host.fileCapability('preview-html-close', { sessionId: opened.sessionId }).catch(() => {});
      } else {
        releasePreviewResource(resourceId);
      }
      return;
    }
    if (!opened || !opened.ok || typeof opened.sessionId !== 'string') {
      releasePreviewResource(resourceId);
      surface.textContent = opened && opened.message ? opened.message : 'Interactive HTML preview could not be hosted.';
      return;
    }
    state.htmlPreviewSessionId = opened.sessionId;
    refreshPreviewGeometry();
    const move = () => {
      if (!state.htmlPreviewSessionId || !state.expanded) return;
      void host.fileCapability('preview-html-move', {
        sessionId: state.htmlPreviewSessionId,
        rect: nativePreviewRect(surface),
      }).catch(() => {});
    };
    if (typeof ResizeObserver === 'function') {
      state.htmlPreviewObserver = new ResizeObserver(move);
      state.htmlPreviewObserver.observe(surface);
    }
    documentRef.defaultView?.addEventListener('resize', move, { passive: true, once: true });
  }

  function renderPreview(result) {
    clearPreview();
    state.lastPreviewResult = result;
    if (!result || !result.ok) {
      const message = documentRef.createElement('p');
      message.className = 'file-capability-empty file-capability-error';
      message.textContent = result && result.message ? result.message : 'This item could not be inspected.';
      preview.append(message);
      return;
    }
    const data = result.preview || {};
    if (data.kind === 'windows-preview-handler') {
      void startNativePreview(data);
      return;
    }
    if (typeof data.resourceId === 'string') state.previewResourceId = data.resourceId;
    // Inside a Proxima blob pane a native PDF window cannot follow the pane (it would sit at the wrong
    // place and outlive the pane), so the PDF shows in the pane's own viewer.
    const inPane = new URLSearchParams(documentRef.defaultView?.location.search || '').has('papers-blob-workspace');
    if (data.kind === 'hosted-pdf' && !inPane) {
      void startPdfPreview(data);
      return;
    }
    // A drawing viewer made by BOP (MLight CAD): its own scripts run, cut off from this page (no same origin).
    if (data.kind === 'cad-html') {
      const source = previewSource(data);
      if (source) {
        const open = documentRef.createElement('a');
        open.href = source; open.target = '_blank'; open.rel = 'noopener noreferrer'; open.textContent = 'Open full screen ↗'; open.className = 'file-capability-action';
        const frame = documentRef.createElement('iframe');
        frame.src = source; frame.title = itemTitle.textContent || 'Drawing'; frame.className = 'file-capability-preview-frame';
        frame.setAttribute('sandbox', 'allow-scripts allow-downloads');
        preview.append(open, frame);
        return;
      }
    }
    if (data.kind === 'hosted-html') {
      void startHtmlPreview(data);
      return;
    }
    if (data.kind === 'image') {
      const source = previewSource(data);
      if (source) {
        renderImagePreview(source);
        return;
      }
    }
    if (data.kind === 'pdf' || data.kind === 'hosted-pdf') {
      const source = previewSource(data);
      if (source) {
        const frame = documentRef.createElement('iframe');
        frame.src = source;
        frame.title = itemTitle.textContent || 'PDF preview';
        frame.className = 'file-capability-preview-frame';
        preview.append(frame);
        return;
      }
    }
    if (data.kind === 'audio' || data.kind === 'video') {
      const source = previewSource(data);
      if (source) {
        const media = documentRef.createElement(data.kind);
        media.src = source;
        media.controls = true;
        media.preload = 'metadata';
        media.className = 'file-capability-preview-' + data.kind;
        preview.append(media);
        return;
      }
    }
    if (data.kind === 'text') {
      const scroller = documentRef.createElement('div');
      scroller.className = 'file-capability-text-scroller';
      const pre = documentRef.createElement('pre');
      pre.className = 'file-capability-preview-text';
      pre.textContent = data.text || '';
      scroller.append(pre);
      preview.append(scroller);

      let nextOffset = Number.isSafeInteger(data.nextOffset) ? data.nextOffset : 0;
      let eof = data.eof === true;
      let loading = false;
      const target = state.inspectedPath;
      const generation = state.inspectGeneration;
      const loadMore = async () => {
        if (loading || eof || !target || generation !== state.inspectGeneration || state.inspectedPath !== target) return;
        loading = true;
        try {
          const chunk = await host.fileCapability('preview-text-chunk', {
            path: target,
            offset: nextOffset,
          });
          if (generation !== state.inspectGeneration || state.inspectedPath !== target) return;
          if (!chunk || !chunk.ok) throw new Error(chunk && chunk.message ? chunk.message : 'Could not continue text preview.');
          if (typeof chunk.text === 'string') pre.textContent += chunk.text;
          if (Number.isSafeInteger(chunk.nextOffset)) nextOffset = chunk.nextOffset;
          eof = chunk.eof === true;
        } catch (error) {
          setStatus(error instanceof Error ? error.message : String(error));
          eof = true;
        } finally {
          loading = false;
        }
      };
      scroller.addEventListener('scroll', () => {
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 320) void loadMore();
      }, { passive: true });
      if (!eof && scroller.scrollHeight <= scroller.clientHeight + 320) void loadMore();
      return;
    }
    if (data.kind === 'directory') {
      if(!activeBrowserTab()&&state.browserTabs.length===0)
        createBrowserTab('about:blank',{title:'New tab',sourceKey:'folder-blank'});
      renderEmptySelection();
      return;
    }
    if (data.kind === 'binary') {
      const message = documentRef.createElement('p');
      message.className = 'file-capability-empty';
      message.textContent = 'No visual preview available yet.';
      preview.append(message);
      return;
    }
    const message = documentRef.createElement('p');
    message.className = 'file-capability-empty';
    message.textContent = 'No preview data was returned.';
    preview.append(message);
  }

  function escapeHtmlAttribute(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function renderObsidianMarkdown(result) {
    clearPreview();
    const frame = documentRef.createElement('iframe');
    frame.className = 'file-capability-obsidian-markdown';
    frame.title = itemTitle.textContent || 'Obsidian Markdown preview';
    frame.setAttribute('sandbox', 'allow-same-origin');
    const bodyClass = escapeHtmlAttribute(result.bodyClass || '');
    const previewClass = escapeHtmlAttribute(result.previewClass || 'markdown-preview-view markdown-rendered is-readable-line-width');
    const variables = typeof result.variables === 'string' ? result.variables : '';
    const obsidianCss = typeof result.css === 'string'
      ? result.css.replace(/<\/style/gi, '<\\/style')
      : '';
    const html = typeof result.html === 'string' ? result.html : '';
    frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><style>
      :root{${variables}}
      ${obsidianCss}
      html,body{margin:0!important;width:100%!important;min-height:100%!important;overflow:hidden!important;background:var(--background-primary)!important;color:var(--text-normal)!important}
      body{box-sizing:border-box!important;padding:16px!important}
      .markdown-reading-view{position:static!important;display:block!important;width:100%!important;height:auto!important;min-height:0!important;max-height:none!important;overflow:visible!important;transform:none!important}
      .markdown-reading-view>.markdown-preview-view{position:static!important;display:block!important;box-sizing:border-box!important;width:100%!important;max-width:none!important;height:auto!important;min-height:100%!important;overflow:visible!important;color:var(--text-normal)!important;font-family:var(--font-text)!important}
      .markdown-reading-view h1{color:var(--h1-color,var(--text-normal))!important}
      .markdown-reading-view h2{color:var(--h2-color,var(--text-normal))!important}
      .markdown-reading-view h3{color:var(--h3-color,var(--text-normal))!important}
      .markdown-reading-view h4{color:var(--h4-color,var(--text-normal))!important}
      .markdown-reading-view h5{color:var(--h5-color,var(--text-normal))!important}
      .markdown-reading-view h6{color:var(--h6-color,var(--text-normal))!important}
      .markdown-reading-view img{max-width:100%!important;height:auto}
      .markdown-reading-view pre,.markdown-reading-view table{max-width:100%}
      .papers-markdown-autoscroll-indicator{position:fixed!important;z-index:2147483647!important;width:20px!important;height:20px!important;margin:-10px 0 0 -10px!important;border:1px solid var(--background-modifier-border-focus,var(--background-modifier-border))!important;border-radius:999px!important;background:var(--background-secondary)!important;box-shadow:0 4px 14px rgba(0,0,0,.35)!important;pointer-events:none!important}
      .papers-markdown-autoscroll-indicator::before{content:'';position:absolute;inset:5px;border:1px solid var(--text-muted)!important;border-radius:999px;opacity:.8}
      html.papers-markdown-autoscrolling,html.papers-markdown-autoscrolling *{cursor:all-scroll!important}
    </style></head><body class="${bodyClass}"><div class="markdown-reading-view"><div class="${previewClass}">${html}</div></div></body></html>`;
    preview.append(frame);
    frame.addEventListener('load', () => {
      const child = frame.contentDocument;
      if (!child?.documentElement || !child.body) return;
      let scale = 1;
      const resizeToContent = () => {
        frame.style.height = '1px';
        const height = Math.max(260, child.documentElement.scrollHeight, child.body.scrollHeight);
        frame.style.height = `${Math.ceil(height)}px`;
      };
      const applyScale = (nextScale) => {
        scale = Math.max(0.5, Math.min(2, nextScale));
        child.documentElement.style.zoom = String(scale);
        resizeToContent();
      };
      child.addEventListener('wheel', (event) => {
        if (event.ctrlKey) {
          event.preventDefault();
          applyScale(scale * (event.deltaY < 0 ? 1.1 : 1 / 1.1));
          return;
        }
        if (event.deltaY) {
          event.preventDefault();
          preview.scrollTop += event.deltaY;
        }
        if (event.deltaX) preview.scrollLeft += event.deltaX;
      }, { passive: false });
      const childView = child.defaultView || windowRef;
      const indicator = child.createElement('div');
      indicator.className = 'papers-markdown-autoscroll-indicator';
      indicator.hidden = true;
      child.body.append(indicator);
      let autoscroll = null;
      let autoscrollFrame = 0;
      const axisSpeed = (delta) => {
        const magnitude = Math.max(0, Math.abs(delta) - 10);
        return magnitude === 0 ? 0 : Math.sign(delta) * Math.min(36, magnitude * 0.16);
      };
      const stopAutoscroll = () => {
        autoscroll = null;
        indicator.hidden = true;
        child.documentElement.classList.remove('papers-markdown-autoscrolling');
        if (autoscrollFrame) childView?.cancelAnimationFrame?.(autoscrollFrame);
        autoscrollFrame = 0;
      };
      const tickAutoscroll = () => {
        if (!autoscroll || !frame.isConnected) {
          stopAutoscroll();
          return;
        }
        preview.scrollBy(
          axisSpeed(autoscroll.x - autoscroll.originX),
          axisSpeed(autoscroll.y - autoscroll.originY),
        );
        autoscrollFrame = childView?.requestAnimationFrame?.(tickAutoscroll) || 0;
      };
      child.addEventListener('pointerdown', (event) => {
        if (event.button === 1) {
          event.preventDefault();
          if (autoscroll) {
            stopAutoscroll();
            return;
          }
          autoscroll = {
            originX: event.clientX,
            originY: event.clientY,
            x: event.clientX,
            y: event.clientY,
          };
          indicator.style.left = event.clientX + 'px';
          indicator.style.top = event.clientY + 'px';
          indicator.hidden = false;
          child.documentElement.classList.add('papers-markdown-autoscrolling');
          autoscrollFrame = childView?.requestAnimationFrame?.(tickAutoscroll) || 0;
          return;
        }
        if (autoscroll) stopAutoscroll();
      }, { capture: true });
      child.addEventListener('pointermove', (event) => {
        if (!autoscroll) return;
        autoscroll.x = event.clientX;
        autoscroll.y = event.clientY;
      }, { passive: true });
      child.addEventListener('auxclick', (event) => {
        if (event.button === 1) event.preventDefault();
      }, { capture: true });
      child.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && autoscroll) stopAutoscroll();
      });
      childView?.addEventListener?.('blur', stopAutoscroll);
      state.markdownAutoscrollCancel = stopAutoscroll;
      resizeToContent();
      state.markdownPreviewObserver = new ResizeObserver(resizeToContent);
      state.markdownPreviewObserver.observe(child.body);
    }, { once: true });
  }

  function renderEmptySelection() {
      // Invalidate a preview still opening too, or a hosted HTML/PDF view lands after the clear and stays.
      if (previewOnly) { clearPreview(); ++state.inspectGeneration; state.inspectedPath = null; itemTitle.textContent = ''; itemMeta.textContent = ''; setDisplayedPath(''); return; }
      // The native host retains the active peer across previews and restart.
      // Resume that peer without opening or selecting a Chrome tab.
      if (nativeWindowTabs.hasWindows()) {
        // The file preview that was showing still ends here: a hosted DWG/HTML or PDF view would
        // otherwise stay on screen over the next folder (for example after a blob switch).
        ++state.inspectGeneration;
        state.inspectedPath = null;
        state.lastPreviewResult = null;
        void closeOfficeEditor();
        closeNativePreview();
        closePdfPreview();
        closeHtmlPreview();
        void nativeWindowTabs.showCurrent().catch(error => console.warn('Native pane:', error));
        return;
      }
      state.chromeResume = true;
      state.chromePaneSource ||= { url: DEFAULT_BROWSER_HOME, name: 'Chrome' };
      clearPreview();
      stopChromeLayout();
      ++state.inspectGeneration;
      state.context = null;
      state.inspectedPath = null;
      state.inspectedUrl = state.chromePaneSource.url;
      setExpanded(true);
      state.lastPreviewResult = null;
      disarmDelete();
      renameRow.hidden = true;
      copyPathButton.hidden = true;
      revealButton.hidden = true;
      openTabButton.hidden = true;
      actions.hidden = true;
      if (!activeBrowserTab()) {
        if (state.browserTabs.length > 0) {
          state.activeBrowserTabId = state.browserTabs.at(-1).id;
          persistBrowserTabs();
        } else {
          createBrowserTab(DEFAULT_BROWSER_HOME, { title: 'Google' });
        }
      }
      renderBrowserWorkspace();
  }

  function renderMultipleSelection() {
    renderEmptySelection();
  }

  async function inspectPath(target, context) {
    if (!isAbsoluteWindowsPath(target)) return false;
    paneSelectionPolicy.hold();
    const generation = ++state.inspectGeneration;
    if (state.officeSessionId) {
      if (!(await closeOfficeEditor())?.ok || generation !== state.inspectGeneration) return false;
    }
    stopChromeLayout();
    panel.classList.remove('browser-mode', 'native-chrome-layout');
    inspector.classList.remove('browser-mode');
    state.inspectedPath = target;
    state.inspectedUrl = null;
    if (context !== undefined) state.context = context;
    disarmDelete();
    renameRow.hidden = true;
    itemTitle.textContent = basename(target) || target;
    state.officeEligible = false;
    updateOfficeButtons();
    itemMeta.textContent = 'Loading…';
    setDisplayedPath(displayPath(target));
    copyPathButton.hidden = false;
    revealButton.hidden = REMOTE_ROOT.test(target);
    openTabButton.hidden = state.fullPage || !state.expanded;
    state.lastPreviewResult = null;
    actions.hidden = false;
    clearPreview();
    const loading = documentRef.createElement('p');
    loading.className = 'file-capability-empty';
    loading.textContent = 'Loading preview…';
    preview.append(loading);

    // Another device renders images and text itself (a Revit or DWG thumbnail, a picture): nothing is
    // downloaded. A file that must be downloaded first and is over 100 MB comes back as
    // LARGE_DOWNLOAD_CONFIRM until the creator agrees to cache it.
    const result = await host.fileCapability('preview', { path: target, ...(largePreviewApproved.has(target) ? { allowLargeDownload: true } : {}) }).catch((error) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    }));
    if (generation === state.inspectGeneration && result?.code === 'LARGE_DOWNLOAD_CONFIRM') {
      renderEntry(result.entry);
      clearPreview();
      const ask = documentRef.createElement('div');
      ask.className = 'file-capability-empty file-capability-cache-ask';
      const text = documentRef.createElement('p');
      text.textContent = `This file is ${formatBytes(result.size)}, larger than 100 MB. Cache it on this computer to preview?`;
      const cache = documentRef.createElement('button');
      cache.type = 'button';
      cache.className = 'file-capability-action';
      cache.textContent = 'Cache and preview';
      cache.addEventListener('click', () => { largePreviewApproved.add(target); void inspectPath(target); });
      ask.append(text, cache);
      preview.append(ask);
      return true;
    }
    if (generation !== state.inspectGeneration) {
      const staleResourceId = result && result.preview && typeof result.preview.resourceId === 'string'
        ? result.preview.resourceId
        : null;
      if (staleResourceId) releasePreviewResource(staleResourceId);
      return false;
    }
    renderEntry(result && result.entry);
    if (
      result?.ok === true
      && result?.preview?.kind === 'text'
      && /\.(?:md|markdown)$/i.test(target)
    ) {
      let obsidian = await host.fileCapability('preview-markdown-obsidian', { path: target }).catch(() => null);
      if(!obsidian?.ok && ['OBSIDIAN_BRIDGE_UNAVAILABLE','OBSIDIAN_RENDER_FAILED'].includes(obsidian?.code) && generation===state.inspectGeneration){
        await new Promise(resolve=>setTimeout(resolve,800));
        if(generation!==state.inspectGeneration)return false;
        obsidian=await host.fileCapability('preview-markdown-obsidian',{path:target}).catch(()=>null);
      }
      if (generation !== state.inspectGeneration || state.inspectedPath !== target) return false;
      if (obsidian?.ok && typeof obsidian.html === 'string') {
        renderObsidianMarkdown(obsidian);
        return true;
      }
    }
    renderPreview(result);
    return result && result.ok === true;
  }

  function renderSearchResults(result, query) {
    resultsList.replaceChildren();
    if (!query) {
      resultsPane.hidden = true;
      resultsStatus.textContent = 'Type to search the whole machine.';
      return;
    }
    resultsPane.hidden = false;
    if (!result || !result.ok) {
      resultsStatus.textContent = result && result.message ? result.message : 'Everything search is unavailable.';
      return;
    }
    const rows = Array.isArray(result.results) ? result.results : [];
    const total = Number.isFinite(result.total) ? result.total : rows.length;
    resultsStatus.textContent = total.toLocaleString() + ' result' + (total === 1 ? '' : 's');
    for (const entry of rows) {
      const button = createButton(documentRef, '', 'file-capability-result');
      const name = documentRef.createElement('strong');
      name.textContent = entry.name;
      const parent = documentRef.createElement('span');
      parent.textContent = dirname(entry.path);
      const meta = documentRef.createElement('small');
      meta.textContent = entry.kind === 'folder' ? 'Folder' : formatBytes(entry.size);
      button.append(name, parent, meta);
      button.addEventListener('click', () => void inspectPath(entry.path, null));
      resultsList.append(button);
    }
    if (!rows.length) {
      const empty = documentRef.createElement('p');
      empty.className = 'file-capability-empty';
      empty.textContent = 'No matches.';
      resultsList.append(empty);
    }
  }

  async function runSearch(query) {
    const generation = ++state.searchGeneration;
    const trimmed = query.trim();
    if (!trimmed) {
      renderSearchResults({ ok: true, results: [], total: 0 }, '');
      return;
    }
    resultsStatus.textContent = 'Searching…';
    const result = await host.fileCapability('search', { query: trimmed, limit: 150 }).catch((error) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      results: [],
    }));
    if (generation !== state.searchGeneration) return;
    renderSearchResults(result, trimmed);
  }

  async function chooseDestination() {
    const picked = await host.pickTarget('folder').catch(() => null);
    const target = normalizePickerTarget(picked);
    return isAbsoluteWindowsPath(target) ? target : null;
  }

  async function verifyAndRetarget(oldPath, expectedPath) {
    if ((!state.context || !state.context.shortcutId) && !retargetMovedFiles) return false;
    const verified = await waitForPathState(host, { present: expectedPath, absent: oldPath });
    if (!verified) return false;
    if (retargetMovedFiles) {
      const saved = await retargetMovedFiles([{ oldPath, newPath: expectedPath }]) === true;
      if (saved && state.context && state.context.shortcutId) {
        const name = state.context.name === basename(oldPath) ? basename(expectedPath) : state.context.name;
        state.context = { shortcutId: state.context.shortcutId, path: expectedPath, name };
      }
      return saved;
    }
    const nextName = state.context.name === basename(oldPath) ? basename(expectedPath) : state.context.name;
    const changed = await retargetShortcut({
      shortcutId: state.context.shortcutId,
      oldPath,
      newPath: expectedPath,
      nextName,
    });
    if (changed) state.context = { shortcutId: state.context.shortcutId, path: expectedPath, name: nextName };
    return changed;
  }

  function setExpandedWithPreviewLifecycle(expanded) {
    const next = Boolean(expanded);
    if (next === state.expanded) return;
    setExpanded(next);
    if (state.inspectedUrl) {
      if (next) { if (state.inspectedUrl === 'native-window') nativeWindowTabs.showCurrent(); else renderBrowserWorkspace(); }
      else if (previewOnly) closeBrowserPreview();
      else stopChromeLayout();
      return;
    }
    if (!next) {
      if (state.officeSessionId) void host.fileCapability('office-editor-visible', { sessionId: state.officeSessionId, visible: false }).catch(() => {});
      closeNativePreview();
      closePdfPreview();
      closeHtmlPreview();
      hideBrowserTabs();
    }
    else if (state.officeSessionId) {
      void host.fileCapability('office-editor-visible', { sessionId: state.officeSessionId, visible: true }).catch(() => {});
      refreshPreviewGeometry();
    }
    else if (state.lastPreviewResult?.preview?.kind === 'windows-preview-handler') renderPreview(state.lastPreviewResult);
    else if (['hosted-pdf', 'hosted-html'].includes(state.lastPreviewResult?.preview?.kind) && state.inspectedPath) {
      void inspectPath(state.inspectedPath, state.context);
    }
    else if (state.inspectedUrl) renderBrowserWorkspace();
  }
  expandButton.addEventListener('click', () => {
    setExpandedWithPreviewLifecycle(!state.expanded);
  });
  openTabButton.addEventListener('click', async () => {
    if (!state.inspectedPath || !windowRef || typeof host.openNewSurface !== 'function') return;
    try {
      const iconResult = await host.fileCapability('icon', { path: state.inspectedPath }).catch(() => null);
      const payload = {
        path: state.inspectedPath,
        name: itemTitle.textContent || basename(state.inspectedPath),
        previewIcon: iconResult?.ok && typeof iconResult.icon === 'string' ? iconResult.icon : null,
        workspaceTitle: documentRef.title,
        workspaceIcon: documentRef.head.querySelector('link[data-papers-tab-icon]')?.getAttribute('href') || null,
      };
      const launch = await host.fileCapability('preview-launch-create', payload);
      if (!launch?.ok || typeof launch.token !== 'string') throw new Error(launch?.message || 'Preview tab state could not be created.');
      const token = launch.token;
      try {
        windowRef.localStorage.setItem(FULL_PAGE_PREVIEW_STORAGE_PREFIX + token, JSON.stringify(payload));
      } catch { /* optional same-partition fallback only */ }
      const next = new URL(windowRef.location.href);
      next.searchParams.set(FULL_PAGE_PREVIEW_PARAM, token);
      void host.openNewSurface(next.toString()).catch((error) => {
        setStatus(error instanceof Error ? error.message : String(error));
      });
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    }
  });
  resizer.addEventListener('pointerdown', (event) => {
    if (!state.expanded || event.button !== 0) return;
    state.resizing = true;
    panel.classList.add('resizing');
    resizer.setPointerCapture?.(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  });
  resizer.addEventListener('pointermove', (event) => {
    if (!state.resizing) return;
    const viewportWidth = documentRef.defaultView?.innerWidth ?? 0;
    if (viewportWidth > 0) setPanelWidth(viewportWidth - event.clientX - 8);
    event.preventDefault();
  });
  const finishResize = (event) => {
    if (!state.resizing) return;
    state.resizing = false;
    panel.classList.remove('resizing');
    if (resizer.hasPointerCapture?.(event.pointerId)) resizer.releasePointerCapture?.(event.pointerId);
  };
  resizer.addEventListener('pointerup', finishResize);
  resizer.addEventListener('pointercancel', finishResize);
  searchInput.addEventListener('input', () => {
    if (state.searchTimer) clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      state.searchTimer = null;
      void runSearch(searchInput.value);
    }, SEARCH_DEBOUNCE_MS);
  });

  copyPathButton.addEventListener('click', () => {
    const value = state.inspectedPath || state.inspectedUrl;
    if (!value) return;
    void Promise.resolve().then(() => host.copyText(value))
      .then(() => setStatus('Path copied.', { level: 'success' }))
      .catch((error) => setStatus(error instanceof Error ? error.message : String(error)));
  });
  openButton.addEventListener('click', () => {
    if (!state.inspectedPath) return;
    void host.fileCapability('open', { path: state.inspectedPath }).then((result) => {
      if (!result || !result.ok) setStatus(result && result.message ? result.message : 'Could not open that item.');
    });
  });
  revealButton.addEventListener('click', () => {
    if (!state.inspectedPath) return;
    void host.fileCapability('reveal', { path: state.inspectedPath }).then((result) => {
      if (!result || !result.ok) setStatus(result && result.message ? result.message : 'Could not reveal that item.');
    });
  });
  copyButton.addEventListener('click', async () => {
    const source = state.inspectedPath;
    const destination = source ? await chooseDestination() : null;
    if (!source || !destination) return;
    setBusy(copyButton, true, 'Copying…');
    try {
      const result = await host.fileCapability('copy', { paths: [source], destination });
      if (!result || !result.ok) throw new Error(result && result.message ? result.message : 'Copy failed.');
      setStatus('Copy sent to Directory Opus.', { level: 'success' });
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(copyButton, false);
    }
  });
  moveButton.addEventListener('click', async () => {
    const source = state.inspectedPath;
    const destination = source ? await chooseDestination() : null;
    if (!source || !destination) return;
    const expected = joinPath(destination, basename(source));
    setBusy(moveButton, true, 'Moving…');
    try {
      const result = await host.fileCapability('move', { paths: [source], destination });
      if (!result || !result.ok) throw new Error(result && result.message ? result.message : 'Move failed.');
      const retargeted = await verifyAndRetarget(source, expected);
      if (state.context && state.context.shortcutId && !retargeted) {
        setStatus('Move was submitted, but the new path was not verified; the AYG reference was left unchanged.');
        return;
      }
      setStatus('Moved with Directory Opus.', { level: 'success' });
      await inspectPath(expected, state.context);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(moveButton, false);
    }
  });
  renameButton.addEventListener('click', () => {
    if (!state.inspectedPath) return;
    renameInput.value = basename(state.inspectedPath);
    renameRow.hidden = false;
    renameInput.focus();
    renameInput.select();
  });
  renameCancel.addEventListener('click', () => { renameRow.hidden = true; });
  renameRow.addEventListener('submit', async (event) => {
    event.preventDefault();
    const source = state.inspectedPath;
    let newName = renameInput.value.trim();
    if (!source || !newName || newName === basename(source)) {
      renameRow.hidden = true;
      return;
    }
    setBusy(renameSave, true, 'Renaming…');
    try {
      const stat = await host.fileCapability('stat', { path: source });
      if (!stat?.ok || !stat.entry?.kind) throw new Error(stat?.message || 'Could not check the file before renaming.');
      newName = preserveRenameExtension(source, newName, stat.entry.kind);
      const expected = joinPath(dirname(source), newName);
      const result = await host.fileCapability('rename', { path: source, newName });
      if (!result || !result.ok) throw new Error(result && result.message ? result.message : 'Rename failed.');
      const retargeted = await verifyAndRetarget(source, expected);
      if (state.context && state.context.shortcutId && !retargeted) {
        setStatus('Rename was submitted, but the new path was not verified; the AYG reference was left unchanged.');
        return;
      }
      renameRow.hidden = true;
      setStatus('Renamed with Directory Opus.', { level: 'success' });
      await inspectPath(expected, state.context);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(renameSave, false);
    }
  });
  deleteButton.addEventListener('pointerleave', disarmDelete);
  deleteButton.addEventListener('click', async () => {
    const target = state.inspectedPath;
    if (!target) return;
    if (!state.deleteArmed) {
      state.deleteArmed = true;
      deleteButton.classList.add('armed');
      deleteButton.textContent = 'Delete again';
      return;
    }
    disarmDelete();
    setBusy(deleteButton, true, 'Deleting…');
    try {
      const result = await host.fileCapability('delete', { paths: [target] });
      if (!result || !result.ok) throw new Error(result && result.message ? result.message : 'Delete failed.');
      const removed = await waitForPathState(host, { absent: target });
      if (!removed) {
        setStatus('Directory Opus accepted the recycle request, but disappearance was not verified.');
        return;
      }
      setStatus('Moved to Recycle Bin. The AYG reference was kept.', { level: 'success' });
      itemMeta.textContent = 'Missing';
      clearPreview();
      const message = documentRef.createElement('p');
      message.className = 'file-capability-empty';
      message.textContent = 'The file is now in Recycle Bin. This As you Go reference is still here.';
      preview.append(message);
    } catch (error) {
      // The host names the process holding a locked file; show it at a level As you Go does not mute.
      setStatus(error instanceof Error ? error.message : String(error), { level: 'info', persistent: true });
    } finally {
      setBusy(deleteButton, false);
    }
  });

  panel.addEventListener('pointerdown', (event) => event.stopPropagation());
  panel.addEventListener('click', (event) => event.stopPropagation());

  const paneSelectionPolicy = createPaneSelectionPolicy();
  async function syncSelection(selection) {
    if (options.windowsOnly && selection?.mode !== 'web') return;
    if (!paneSelectionPolicy.observe(selection)) return;
    if (state.fullPage) return;
    const sourcePath = selection?.mode === 'single' ? selection.item?.path : selection?.path;
    if (state.officeSessionId && sourcePath !== state.inspectedPath) {
      const generation = ++state.inspectGeneration;
      if (!(await closeOfficeEditor())?.ok || generation !== state.inspectGeneration) return false;
    }
    if (selection?.mode === 'web') {
      renderWebSelection(selection.item);
      return;
    }
    browserSourceSelection.clear();
    if (selection?.mode === 'multiple') {
      renderMultipleSelection({
        selectionCount: selection.selectionCount,
        items: Array.isArray(selection.items) ? selection.items.filter((entry) => isAbsoluteWindowsPath(entry?.path)) : [],
      });
      return;
    }
    if (selection?.mode === 'empty') {
      renderEmptySelection(selection.selectionCount ?? 0);
      return;
    }
    const source = selection?.mode === 'single' ? selection.item : selection;
    const next = source && isAbsoluteWindowsPath(source.path)
      ? { shortcutId: source.shortcutId || null, path: source.path, name: source.name || basename(source.path) }
      : null;
    const same = next && state.context
      && next.shortcutId === state.context.shortcutId
      && next.path === state.context.path;
    state.context = next;
    if (!next) {
      renderEmptySelection(0);
      return;
    }
    if (!same || state.inspectedPath !== next.path) void inspectPath(next.path, next);
  }

  documentRef.defaultView?.addEventListener('papers-blob-frame', () => refreshPreviewGeometry());
  function refreshPreviewGeometry() {
    if (!nativeLayoutManaged) state.chromeLayout?.refresh();
    // Restored native tabs can already be visible before a selection creates
    // the layout tracker. Keep their top/right/bottom attached to the sidecar
    // during scroll without activating them or stealing a file preview.
    if (!nativeLayoutManaged && documentRef.documentElement?.dataset.proximaPreviewSidecar === 'true'
      && nativeWindowTabs?.hasWindows()) {
      const rect = chromeLayoutBounds(panel, header, windowRef);
      if (rect) void host.fileCapability('chrome-pane-move', { rect }).catch(() => {});
    }
    if (!state.expanded) return;
    const surface = preview.querySelector('.file-capability-native-preview');
    if (!surface) return;
    const rect = nativePreviewRect(surface);
    if (state.officeSessionId) {
      void host.fileCapability('office-editor-visible', {sessionId:state.officeSessionId,visible:!state.previewSuspended}).catch(()=>{});
      if (!state.previewSuspended) state.officeGeometry?.update(rect);
    }
    if (state.nativePreviewSessionId) {
      state.nativeGeometry?.update({rect:state.previewSuspended && state.previewLastRect ? state.previewLastRect : rect,visible:!state.previewSuspended});
      if (!state.previewSuspended) state.previewLastRect=rect;
    }
    if (state.pdfPreviewSessionId) {
      void host.fileCapability('preview-pdf-move', {
        sessionId: state.pdfPreviewSessionId,
        rect: state.previewSuspended && state.previewLastRect ? state.previewLastRect : rect,
        visible: !state.previewSuspended,
      }).catch(() => {});
      if (!state.previewSuspended) state.previewLastRect = rect;
    }
    if (state.htmlPreviewSessionId) {
      void host.fileCapability('preview-html-move', {
        sessionId: state.htmlPreviewSessionId,
        rect: state.previewSuspended && state.previewLastRect ? state.previewLastRect : rect,
        visible: !state.previewSuspended,
      }).catch(() => {});
      if (!state.previewSuspended) state.previewLastRect = rect;
    }
    if (state.browserSessionId) {
      void host.fileCapability('browser-move', {
        sessionId: state.browserSessionId,
        rect,
      }).catch(() => {});
    }
    const browserTab = activeBrowserTab();
    if (browserTab && state.browserSurface?.isConnected) {
      void host.fileCapability('browser-tab-move', {
        tabId: browserTab.id,
        rect: nativePreviewRect(state.browserSurface),
      }).catch(() => {});
    }
  }

  const nativeWindowTabs = previewOnly ? { hasWindows: () => false, showCurrent: async () => {}, destroy() {}, setDocumentTabs() {} } : installNativeWindowTabs({ document: documentRef, header, host,
    lens: async (source = 'clipboard') => {
      const result = await host.fileCapability('browser-lens-screen', { nativeChrome: true, source });
      if (result?.cancelled) return;
      const url = result?.ok && safeBrowserUrl(result.url);
      if (!url) throw new Error(result?.message || result?.error || 'Lens screen capture could not start.');
      await nativeWindowTabs.showCurrent();
      const opened = await host.fileCapability('chrome-pane-open', { source: 'lens:' + windowRef.crypto.randomUUID(), url, rect: chromeLayoutBounds(panel, header, windowRef) });
      if (!opened?.ok) throw new Error(opened?.message || opened?.error || 'Lens could not open in Chrome.');
    },
    bounds: () => chromeLayoutBounds(panel, header, windowRef),
    prepare: async () => {
      options.onNativeSelected?.();
      paneSelectionPolicy.hold();
      if (state.inspectedUrl === 'native-window' && state.chromeLayout && state.expanded) return true;
      providerStatus.textContent = '';
      const generation = ++state.inspectGeneration;
      if ((await closeOfficeEditor())?.ok === false || generation !== state.inspectGeneration) return false;
      clearPreview();
      state.inspectedPath = null; state.inspectedUrl = 'native-window';
      state.chromePaneSource = null;
      state.chromeResume = false;
      setExpanded(true);
      panel.classList.add('browser-mode', 'native-chrome-layout');
      inspector.classList.add('browser-mode');
      if (!state.chromeLayout) state.chromeLayout = trackChromeLayout({ panel, header, viewport: windowRef,
        update: rect => { if (rect) void host.fileCapability('chrome-pane-move', { rect }); } });
      return true;
    },
    overlay: active => host.fileCapability('chrome-pane-visible', { visible: !active && Boolean(state.chromeLayout) && state.expanded }),
    status: message => { providerStatus.textContent = ''; console.warn('Native pane:', message); },
  });
  const releaseChromeFocus = previewOnly ? () => {} : installChromeFocusPolicy(documentRef);
  const releaseChromeLayout = previewOnly ? undefined : host.onChromeLayout?.(rect => {
    if(nativeLayoutManaged)return;
    if (!state.chromeLayout || !state.inspectedUrl) return;
    // Follow the real native left edge without the preview width clamps or
    // transition. Native resizing remains entirely in Windows' move loop.
    const box = panel.getBoundingClientRect();
    const width = Math.max(1, Math.round(box.right - rect.x - 2));
    panel.dataset.chromeLeft = String(rect.x);
    state.width = width;
    panel.style.setProperty('--file-capability-width', width + 'px');
    workspace?.style.setProperty('--file-capability-width', width + 'px');
  });

  const api = Object.freeze({
    replaceNativeTabs(){nativeLayoutManaged=true;stopChromeLayout();nativeWindowTabs.destroy();},
    element: panel,
    header,
    currentPreviewFile: () => state.inspectedPath ? {
      path: state.inspectedPath,
      name: itemTitle.textContent || basename(state.inspectedPath),
    } : null,
    setDocumentTabs: tabs => nativeWindowTabs.setDocumentTabs(tabs),
    restoreWindows: () => nativeWindowTabs.restoreCurrent?.(),
    syncSelection,
    previewPath(path, name = basename(path)) {
      if (!isAbsoluteWindowsPath(path)) return false;
      return inspectPath(path, { shortcutId: null, path, name });
    },
    openSearch() {
      setExpandedWithPreviewLifecycle(true);
    },
    setExpanded: setExpandedWithPreviewLifecycle,
    setPreviewSuspended(value) {const suspended=Boolean(value);if(suspended===state.previewSuspended)return;state.previewSuspended=suspended;if(previewOnly&&safeBrowserUrl(state.inspectedUrl)){if(suspended)closeBrowserPreview();else renderWebLinkPreview();}refreshPreviewGeometry();},
    setWidth:setPanelWidth,
    refreshPreviewGeometry,
    setTransientOverlay(active) {
      state.transientOverlay = active === true;
      if(previewOnly&&safeBrowserUrl(state.inspectedUrl)){if(state.transientOverlay)closeBrowserPreview();else renderWebLinkPreview();}
      if(state.chromeLayout) void host.fileCapability('chrome-pane-visible', { visible: !state.transientOverlay && state.expanded }).catch(() => {});
      if(state.browserSurface?.isConnected) void host.fileCapability('browser-tabs-visible', {visible:!state.transientOverlay && state.expanded}).catch(()=>{});
      refreshPreviewGeometry();
    },
    destroy() {
      releaseChromeLayout?.();
      nativeWindowTabs.destroy();
      stopChromeLayout();
      releaseChromeFocus();
      if (state.searchTimer) clearTimeout(state.searchTimer);
      clearPreview();
      workspace?.classList.remove('file-capability-docked', 'file-capability-expanded');
      workspace?.style.removeProperty('--file-capability-width');
      documentRef.body.classList.remove('file-capability-full-page');
      panel.remove();
    },
    isOpen: () => true,
    isExpanded: () => state.expanded,
    isFullPage: () => state.fullPage,
  });

  if (launchedPreview) {
    setExpanded(true);
    expandButton.hidden = true;
    openTabButton.hidden = true;
    state.context = { shortcutId: null, path: launchedPreview.path, name: launchedPreview.name };
    queueMicrotask(() => void inspectPath(launchedPreview.path, state.context));
  } else if (launchToken) {
    setExpanded(true);
    expandButton.hidden = true;
    openTabButton.hidden = true;
    queueMicrotask(async () => {
      const resolved = await host.fileCapability('preview-launch-resolve', { token: launchToken });
      if (!resolved?.ok || !isAbsoluteWindowsPath(resolved.path)) {
        setStatus(resolved?.message || 'Preview launch state is unavailable.');
        return;
      }
      const name = resolved.name || basename(resolved.path);
      if (name) documentRef.title = name;
      if (typeof resolved.previewIcon === 'string' && resolved.previewIcon) {
        let favicon = documentRef.head.querySelector('link[data-papers-tab-icon]');
        if (!favicon) {
          favicon = documentRef.createElement('link');
          favicon.rel = 'icon';
          favicon.setAttribute('data-papers-tab-icon', 'true');
          documentRef.head.append(favicon);
        }
        favicon.setAttribute('href', resolved.previewIcon);
      }
      state.context = { shortcutId: null, path: resolved.path, name };
      await inspectPath(resolved.path, state.context);
    });
  }
  return api;
}
