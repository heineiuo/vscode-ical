'use strict';

const vscode = require('vscode');
const ICAL = require('ical.js');

class IcsEditorProvider {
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
      const html = this.getHtml(document.getText(), webviewPanel.webview);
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
   * @param {string} icsText
   * @param {vscode.Webview} webview
   * @returns {string}
   */
  getHtml(icsText, webview) {
    const nonce = Math.random().toString(36).slice(2);
    let events = [];
    let error = null;

    try {
      const jcal = ICAL.parse(icsText);
      const comp = new ICAL.Component(jcal);
      const vevents = comp.getAllSubcomponents('vevent');
      events = vevents.map((v) => {
        const e = new ICAL.Event(v);

        // Collect X- extended properties from the raw VEVENT component
        const xProps = [];
        const allProps = v.getAllProperties();
        for (const prop of allProps) {
          const name = prop.getFirstParameter('type') === 'x-name' ? null : prop.name;
          if (name && name.toLowerCase().startsWith('x-')) {
            xProps.push({ name: name, value: prop.getFirstValue() });
          }
        }

        return {
          summary: e.summary || '(No title)',
          startDate: e.startDate ? this.formatDate(e.startDate) : null,
          endDate: e.endDate ? this.formatDate(e.endDate) : null,
          location: e.location || null,
          description: e.description || null,
          uid: e.uid || null,
          isAllDay: e.startDate ? e.startDate.isDate : false,
          xProps,
        };
      });
    } catch (e) {
      error = e.message;
    }

    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    // Wrap URLs in <a> tags, display text decoded
    const linkify = (text) => {
      const s = String(text);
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
          ${items.map((x) => `<div class="xprop-row">${linkify(x.value)}</div>`).join('')}
        </div>`).join('');
      return `<div class="xprops-container">${sections}</div>`;
    };

    const eventsHtml = events
      .map(
        (ev, i) => `
        <div class="event-card" data-idx="${i}">
          <div class="event-header">
            <span class="event-summary">${esc(ev.summary)}</span>
            ${ev.isAllDay ? '<span class="badge">All day</span>' : ''}
          </div>
          <div class="event-meta">
            ${ev.startDate ? `<div class="meta-row"><span class="meta-label">Start</span><span class="meta-value">${esc(ev.startDate)}</span></div>` : ''}
            ${ev.endDate ? `<div class="meta-row"><span class="meta-label">End</span><span class="meta-value">${esc(ev.endDate)}</span></div>` : ''}
            ${ev.location ? `<div class="meta-row"><span class="meta-label">Location</span><span class="meta-value">${esc(ev.location)}</span></div>` : ''}
          </div>
          ${ev.description ? `<details class="event-details"><summary>Description</summary><pre>${esc(ev.description)}</pre></details>` : ''}
          ${renderXProps(ev.xProps)}
        </div>`
      )
      .join('');

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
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

    /* Event cards */
    .event-card {
      border: 1px solid var(--vscode-panel-border, #444);
      border-radius: 6px;
      padding: 12px 14px;
      margin-bottom: 10px;
      background: var(--vscode-editor-background);
      transition: border-color 0.15s;
    }
    .event-card:hover {
      border-color: var(--vscode-focusBorder, #007acc);
    }
    .event-header {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
    }
    .event-summary {
      font-size: 14px;
      font-weight: 600;
      color: var(--vscode-foreground);
    }
    .badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 3px;
      font-size: 10px;
      font-weight: 500;
      background: var(--vscode-badge-background, #4d4d4d);
      color: var(--vscode-badge-foreground, #fff);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .event-meta {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .meta-row {
      display: flex;
      gap: 8px;
      font-size: 12px;
    }
    .meta-label {
      color: var(--vscode-descriptionForeground);
      min-width: 60px;
      flex-shrink: 0;
    }
    .meta-value {
      color: var(--vscode-foreground);
      word-break: break-all;
    }

    /* Description */
    .event-details {
      margin-top: 8px;
    }
    .event-details summary {
      cursor: pointer;
      font-size: 12px;
      color: var(--vscode-textLink-foreground, #3794ff);
      user-select: none;
    }
    .event-details summary:hover {
      color: var(--vscode-textLink-activeForeground, #3794ff);
    }
    .event-details pre {
      margin-top: 6px;
      padding: 10px 12px;
      background: var(--vscode-textBlockQuote-background, rgba(255,255,255,.05));
      border-radius: 4px;
      font-size: 12px;
      font-family: monospace;
      white-space: pre-wrap;
      word-break: break-word;
      color: var(--vscode-foreground);
      max-height: 200px;
      overflow-y: auto;
    }

    /* X-Props — grouped by property name */
    .xprops-container {
      margin-top: 10px;
      border-top: 1px solid var(--vscode-panel-border, #444);
      padding-top: 8px;
    }
    .xprop-group {
      margin-bottom: 8px;
    }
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
    <div class="page-title">&#128197; iCalendar Events</div>
    <div class="page-subtitle">${events.length} event${events.length !== 1 ? 's' : ''}</div>
  </div>
  ${error ? `<div class="error-box">Parse error: ${esc(error)}</div>` : eventsHtml}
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
   * @param {ICAL.Time} time
   * @returns {string}
   */
  formatDate(time) {
    if (time.isDate) {
      return `${time.year}-${String(time.month).padStart(2, '0')}-${String(time.day).padStart(2, '0')}`;
    }
    const d = time.toJSDate();
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }
}

module.exports = { IcsEditorProvider };
