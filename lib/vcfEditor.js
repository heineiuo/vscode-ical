'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const ICAL = require('ical.js');

class VcfEditorProvider {
  /**
   * @param {vscode.ExtensionContext} context
   */
  constructor(context) {
    this.context = context;
  }

  /**
   * @param {vscode.TextDocument} document
   * @param {vscode.WebviewPanel} webviewPanel
   * @param {vscode.CancellationToken} _token
   */
  async resolveCustomTextEditor(document, webviewPanel, _token) {
    webviewPanel.webview.options = {
      enableScripts: true,
    };

    // Handle messages from webview (open URL)
    webviewPanel.webview.onDidReceiveMessage((msg) => {
      if (msg.type === 'openUrl' && msg.url) {
        vscode.env.openExternal(vscode.Uri.parse(msg.url));
      }
    });

    const update = () => {
      const html = this.getHtml(document.getText(), webviewPanel.webview, document.uri);
      webviewPanel.webview.html = html;
    };

    update();

    const changeSubscription = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() === document.uri.toString()) {
        update();
      }
    });

    webviewPanel.onDidDispose(() => {
      changeSubscription.dispose();
    });
  }

  /**
   * @param {string} vcfText
   * @param {vscode.Webview} webview
   * @param {vscode.Uri} documentUri
   * @returns {string}
   */
  getHtml(vcfText, webview, documentUri) {
    const nonce = Math.random().toString(36).slice(2);
    let contacts = [];
    let error = null;

    try {
      const jcal = ICAL.parse(vcfText);
      // Support both single vcard and multiple vcards
      const rootName = jcal[0];
      // ICAL.parse for vcard gives ['vcard', [...props], [...subcomps]]
      // For multiple vcards in one file, some parsers wrap in [], not standard
      let vcardComps;
      if (rootName === 'vcard') {
        // Single vcard: jcal is the vcard component array
        vcardComps = [new ICAL.Component(jcal)];
      } else if (Array.isArray(jcal) && jcal[0] && Array.isArray(jcal[0]) && jcal[0][0] === 'vcard') {
        // Multiple vcards
        vcardComps = jcal.map((c) => new ICAL.Component(c));
      } else {
        // Try wrapping: some ICAL.parse calls return just the inner structure
        vcardComps = [new ICAL.Component(jcal)];
      }

      contacts = vcardComps.map((comp) => {
        const fn = comp.getFirstPropertyValue('fn');
        const org = comp.getFirstPropertyValue('org');
        const title = comp.getFirstPropertyValue('title');
        const note = comp.getFirstPropertyValue('note');
        const bday = comp.getFirstPropertyValue('bday');
        const url = comp.getFirstPropertyValue('url');

        // Photo
        let photoDataUri = null;
        const photoProp = comp.getFirstProperty('photo');
        if (photoProp) {
          photoDataUri = this.extractPhoto(photoProp, documentUri);
        }

        // ── Step 1: build groupMap from ALL grouped properties ──
        const allProps = comp.getAllProperties();
        const groupMap = {}; // groupName -> { props: { propName: value }, label: string | null }
        const xProps = [];

        for (const prop of allProps) {
          const name = prop.name;
          if (!name) continue;
          const groupName = prop.getParameter('group');

          if (groupName) {
            if (!groupMap[groupName]) {
              groupMap[groupName] = { props: {}, label: null };
            }
            const v = prop.getFirstValue();
            groupMap[groupName].props[name] = v;
            // X-ABLabel / X-ABADR provide the display label for the group
            const nl = name.toLowerCase();
            if (nl === 'x-ablabel' || nl === 'x-abadr') {
              groupMap[groupName].label = v;
            }
          } else if (name.toLowerCase().startsWith('x-')) {
            const typeParam = prop.getParameter('type');
            xProps.push({ name, value: prop.getFirstValue(), type: typeParam || null });
          }
        }

        // Helper: format vCard ADR array
        const fmtAdr = (val) => {
          if (Array.isArray(val)) return val.filter(Boolean).join(', ');
          return typeof val === 'string' ? val : '';
        };

        // Helper: resolve group label for a property
        const glabel = (p) => {
          const g = p.getParameter('group');
          return g ? groupMap[g]?.label || null : null;
        };

        // ── Step 2: extract standard properties with group info ──
        const emails = comp.getAllProperties('email').map((p) => ({
          value: p.getFirstValue(),
          types: this.parseTypes(p),
          groupLabel: glabel(p),
        }));

        const tels = comp.getAllProperties('tel').map((p) => ({
          value: p.getFirstValue(),
          types: this.parseTypes(p),
          groupLabel: glabel(p),
        }));

        const adrs = comp.getAllProperties('adr').map((p) => ({
          value: fmtAdr(p.getFirstValue()),
          types: this.parseTypes(p),
          groupLabel: glabel(p),
        }));

        // URL – use getFirstProperty to avoid picking up unrelated URLs
        const urlProp = comp.getFirstProperty('url');
        const urlValue = urlProp ? urlProp.getFirstValue() : null;
        const urlGroupLabel = urlProp ? glabel(urlProp) : null;

        // ── Step 3: identify which groups have standard properties ──
        const standardGroups = new Set();
        [...emails, ...tels, ...adrs].forEach((e) => {
          // find the group name by checking all properties for this value
          for (const prop of allProps) {
            if (prop.getParameter('group') && prop.getFirstValue() === e.value) {
              standardGroups.add(prop.getParameter('group'));
              break;
            }
          }
        });
        if (urlProp && urlProp.getParameter('group')) {
          standardGroups.add(urlProp.getParameter('group'));
        }

        // ── Step 4: build customFields – only groups WITHOUT standard properties ──
        const customFields = [];
        for (const [gn, g] of Object.entries(groupMap)) {
          if (standardGroups.has(gn)) continue;
          const label = g.label || gn;
          const entries = Object.entries(g.props).filter(
            ([k]) => { const kl = k.toLowerCase(); return kl !== 'x-ablabel' && kl !== 'x-abadr'; }
          );
          for (const [key, val] of entries) {
            customFields.push({ label, key, value: val, group: gn });
          }
          if (entries.length === 0 && g.label) {
            customFields.push({ label, key: null, value: null, group: gn });
          }
        }

        // Structured name
        const nProp = comp.getFirstProperty('n');
        let structuredName = null;
        if (nProp) {
          const nVal = nProp.getFirstValue();
          if (Array.isArray(nVal)) {
            structuredName = {
              family: nVal[0] || '',
              given: nVal[1] || '',
              additional: nVal[2] || '',
              prefix: nVal[3] || '',
              suffix: nVal[4] || '',
            };
          }
        }

        return {
          fn: fn || '',
          org: org || null,
          title: title || null,
          note: note || null,
          bday: bday || null,
          url: urlValue || null,
          urlGroupLabel,
          photoDataUri,
          emails,
          tels,
          adrs,
          structuredName,
          xProps,
          customFields,
        };
      });
    } catch (e) {
      error = e.message;
    }

    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    // Wrap URLs in <a> tags, display text decoded
    const linkify = (text) => {
      const s = String(text || '');
      if (/^https?:\/\//i.test(s)) {
        let display = s;
        try { display = decodeURIComponent(s); } catch (_) { /* keep original */ }
        return `<a class="ext-link" href="#" data-href="${esc(s)}">${esc(display)}</a>`;
      }
      return esc(s);
    };

    const renderXProps = (xProps) => {
      if (!xProps.length) return '';
      const groups = {};
      for (const x of xProps) {
        if (!groups[x.name]) groups[x.name] = [];
        groups[x.name].push(x);
      }
      const sections = Object.entries(groups).map(([name, items]) => `
        <div class="xprop-group">
          <div class="xprop-group-title">${esc(name)}</div>
          ${items.map((x) => `<div class="xprop-row">${linkify(x.value)}${x.type ? `<span class="info-badge" style="margin-left:6px">${esc(x.type)}</span>` : ''}</div>`).join('')}
        </div>`).join('');
      return `<div class="section"><div class="section-title">Extended Properties</div><div class="xprops-container">${sections}</div></div>`;
    };

    const typeLabel = (types) => {
      if (!types || !types.length) return '';
      return types.map((t) => t.toLowerCase()).join(', ');
    };

    const contactsHtml = contacts
      .map(
        (c) => `
        <div class="contact-card">
          <div class="contact-avatar-row">
            ${
              c.photoDataUri
                ? `<img class="contact-avatar" src="${esc(c.photoDataUri)}" alt="avatar" />`
                : `<div class="contact-avatar-placeholder">${esc((c.fn || '?')[0].toUpperCase())}</div>`
            }
            <div class="contact-name-section">
              <div class="contact-name">${esc(c.fn || '(No name)')}</div>
              ${c.org ? `<div class="contact-org">${esc(c.org)}</div>` : ''}
              ${c.title ? `<div class="contact-title">${esc(c.title)}</div>` : ''}
            </div>
          </div>

          ${
            c.tels.length
              ? `<div class="section"><div class="section-title">&#128222; Phone</div>
          ${c.tels
            .map(
              (t) =>
                `<div class="info-row">${t.groupLabel ? `<span class="info-badge glabel">${esc(t.groupLabel)}</span>` : ''}<span class="info-value">${esc(t.value)}</span>${
                  t.types.length ? `<span class="info-badge">${esc(typeLabel(t.types))}</span>` : ''
                }</div>`
            )
            .join('')}</div>`
              : ''
          }
          ${
            c.emails.length
              ? `<div class="section"><div class="section-title">&#9993; Email</div>
          ${c.emails
            .map(
              (e) =>
                `<div class="info-row">${e.groupLabel ? `<span class="info-badge glabel">${esc(e.groupLabel)}</span>` : ''}<span class="info-value">${esc(e.value)}</span>${
                  e.types.length ? `<span class="info-badge">${esc(typeLabel(e.types))}</span>` : ''
                }</div>`
            )
            .join('')}</div>`
              : ''
          }
          ${
            c.adrs.length
              ? `<div class="section"><div class="section-title">&#127968; Address</div>
          ${c.adrs
            .map(
              (a) =>
                `<div class="info-row">${a.groupLabel ? `<span class="info-badge glabel">${esc(a.groupLabel)}</span>` : ''}<span class="info-value">${esc(a.value)}</span>${
                  a.types.length ? `<span class="info-badge">${esc(typeLabel(a.types))}</span>` : ''
                }</div>`
            )
            .join('')}</div>`
              : ''
          }
          ${
            c.url
              ? `<div class="section"><div class="section-title">&#128279; URL${c.urlGroupLabel ? ` <span class="info-badge glabel">${esc(c.urlGroupLabel)}</span>` : ''}</div>
          <div class="info-row">${linkify(c.url)}</div></div>`
              : ''
          }
          ${
            c.bday
              ? `<div class="section"><div class="section-title">&#127874; Birthday</div>
          <div class="info-row"><span class="info-value">${esc(c.bday)}</span></div></div>`
              : ''
          }
          ${
            c.note
              ? `<div class="section"><div class="section-title">&#128221; Note</div>
          <pre class="note-text">${esc(c.note)}</pre></div>`
              : ''
          }
          ${
            c.customFields.length
              ? `<div class="section"><div class="section-title">&#128206; Custom Fields</div>
          ${c.customFields
            .map(
              (f) =>
                `<div class="info-row"><span class="cf-label">${esc(f.label)}</span><span class="cf-sep">:</span><span class="info-value">${linkify(f.value)}</span></div>`
            )
            .join('')}</div>`
              : ''
          }
          ${renderXProps(c.xProps)}
        </div>`
      )
      .join('');

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data: https: http:;">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      padding: 16px 20px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
    }
    .page-header {
      margin-bottom: 16px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--vscode-panel-border, #444);
    }
    .page-title {
      font-size: 16px;
      font-weight: 600;
      color: var(--vscode-foreground);
    }
    .page-subtitle {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      margin-top: 4px;
    }
    .error-box {
      padding: 12px 16px;
      background: var(--vscode-inputValidation-errorBackground, rgba(255,0,0,.1));
      border: 1px solid var(--vscode-inputValidation-errorBorder, #f00);
      border-radius: 4px;
      color: var(--vscode-inputValidation-errorForeground, #f48771);
      font-family: monospace;
      white-space: pre-wrap;
      word-break: break-all;
    }

    /* Contact card */
    .contact-card {
      border: 1px solid var(--vscode-panel-border, #444);
      border-radius: 8px;
      padding: 16px 18px;
      margin-bottom: 12px;
      background: var(--vscode-editor-background);
    }
    .contact-avatar-row {
      display: flex;
      align-items: center;
      gap: 14px;
      margin-bottom: 16px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--vscode-panel-border, #444);
    }
    .contact-avatar {
      width: 56px;
      height: 56px;
      border-radius: 50%;
      object-fit: cover;
      flex-shrink: 0;
      border: 2px solid var(--vscode-panel-border, #555);
    }
    .contact-avatar-placeholder {
      width: 56px;
      height: 56px;
      border-radius: 50%;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 22px;
      font-weight: 700;
      color: #fff;
      background: linear-gradient(135deg, var(--vscode-button-background, #007acc), var(--vscode-textLink-foreground, #3794ff));
    }
    .contact-name-section {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .contact-name {
      font-size: 18px;
      font-weight: 600;
      color: var(--vscode-foreground);
    }
    .contact-org {
      font-size: 13px;
      color: var(--vscode-foreground);
      font-weight: 500;
    }
    .contact-title {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }

    /* Sections */
    .section {
      margin-top: 12px;
    }
    .section-title {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 6px;
    }
    .info-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 0;
      font-size: 13px;
    }
    .info-value {
      color: var(--vscode-foreground);
      word-break: break-all;
    }
    .url-value {
      color: var(--vscode-textLink-foreground, #3794ff);
      text-decoration: none;
    }
    .info-badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 3px;
      font-size: 10px;
      background: var(--vscode-badge-background, #4d4d4d);
      color: var(--vscode-badge-foreground, #fff);
    }
    .info-badge.glabel {
      background: transparent;
      color: var(--vscode-symbolIcon-propertyForeground, #9cdcfe);
      border: 1px solid var(--vscode-symbolIcon-propertyForeground, #9cdcfe);
    }

    /* Custom Fields */
    .cf-label {
      font-weight: 500;
      color: var(--vscode-symbolIcon-propertyForeground, #9cdcfe);
      min-width: fit-content;
    }
    .cf-sep {
      color: var(--vscode-descriptionForeground);
      margin: 0 4px;
    }

    /* Note */
    .note-text {
      margin-top: 4px;
      padding: 10px 12px;
      background: var(--vscode-textBlockQuote-background, rgba(255,255,255,.05));
      border-radius: 4px;
      font-size: 12px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      white-space: pre-wrap;
      word-break: break-word;
      color: var(--vscode-foreground);
      max-height: 160px;
      overflow-y: auto;
    }

    /* X-Props — grouped by property name */
    .xprops-container { margin-top: 4px; }
    .xprop-group { margin-bottom: 6px; }
    .xprop-group-title {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--vscode-symbolIcon-propertyForeground, #9cdcfe);
      margin-bottom: 2px;
    }
    .xprop-row {
      font-size: 12px;
      color: var(--vscode-foreground);
      padding: 2px 0 2px 12px;
      word-break: break-all;
      border-left: 2px solid var(--vscode-panel-border, #444);
      margin-left: 2px;
    }
    .ext-link {
      color: var(--vscode-textLink-foreground, #3794ff);
      text-decoration: underline;
      cursor: pointer;
      word-break: break-all;
    }
    .ext-link:hover { color: var(--vscode-textLink-activeForeground, #3794ff); }
  </style>
</head>
<body>
  <div class="page-header">
    <div class="page-title">&#128100; vCard Contacts</div>
    <div class="page-subtitle">${contacts.length} contact${contacts.length !== 1 ? 's' : ''}</div>
  </div>
  ${error ? `<div class="error-box">Parse error: ${esc(error)}</div>` : contactsHtml}
<script nonce="${nonce}">
document.body.addEventListener('click', function(e) {
  const a = e.target.closest('a.ext-link');
  if (a && a.dataset.href) {
    e.preventDefault();
    vscode.postMessage({ type: 'openUrl', url: a.dataset.href });
  }
});
</script>
</body>
</html>`;
  }

  /**
   * Parse TYPE parameter into clean array.
   * @param {ICAL.Property} prop
   * @returns {string[]}
   */
  parseTypes(prop) {
    const types = prop.getParameter('type');
    if (!types) return [];
    return Array.isArray(types) ? types : [types];
  }

  /**
   * Extract photo data URI from a PHOTO property.
   * @param {ICAL.Property} prop
   * @param {vscode.Uri} documentUri - URI of the .vcf file for resolving relative paths
   * @returns {string|null}
   */
  extractPhoto(prop, documentUri) {
    const raw = prop.getFirstValue();
    if (!raw) return null;

    const value = String(raw);

    // Already a data URI
    if (value.startsWith('data:')) {
      return value;
    }

    // Absolute HTTP(S) URL
    if (/^https?:\/\//i.test(value)) {
      return value;
    }

    // file:// protocol or relative path — read from disk and convert to data URI
    let filePath;
    if (value.startsWith('file://')) {
      const stripped = value.slice('file://'.length);
      if (stripped.startsWith('/')) {
        // Absolute file:// URL
        filePath = vscode.Uri.parse(value).fsPath;
      } else if (documentUri && documentUri.scheme === 'file') {
        // Relative file:// URL, e.g. file://../photo.jpg
        filePath = path.resolve(path.dirname(documentUri.fsPath), stripped);
      }
    } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      // Plain relative path — resolve against the document's directory
      if (documentUri && documentUri.scheme === 'file') {
        filePath = path.resolve(path.dirname(documentUri.fsPath), value);
      }
    }

    if (filePath) {
      try {
        const buf = fs.readFileSync(filePath);
        const mime = this.photoMime(prop);
        return `data:${mime};base64,${buf.toString('base64')}`;
      } catch (_) {
        // File not found or unreadable — fall through
      }
    }

    // Base64 encoded
    const encoding = prop.getParameter('encoding');
    if (encoding && encoding.toLowerCase() === 'b') {
      const mime = this.photoMime(prop);
      return `data:${mime};base64,${value}`;
    }

    // Heuristic: long base64-looking string
    if (/^[A-Za-z0-9+/=]+$/.test(value.trim()) && value.length > 64) {
      const mime = this.photoMime(prop);
      return `data:${mime};base64,${value}`;
    }

    return null;
  }

  /**
   * Resolve MIME type for a PHOTO property.
   * @param {ICAL.Property} prop
   * @returns {string}
   */
  photoMime(prop) {
    const type = prop.getParameter('type');
    if (type && type.toLowerCase().startsWith('image/')) return type;
    if (type) return `image/${type}`;
    return 'image/jpeg';
  }
}

module.exports = { VcfEditorProvider };
