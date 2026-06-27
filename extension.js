'use strict';

const vscode = require('vscode');
const { IcsEditorProvider } = require('./lib/icsEditor');
const { VcfEditorProvider } = require('./lib/vcfEditor');

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      'ical.icsViewer',
      new IcsEditorProvider(context),
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    )
  );

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      'ical.vcfViewer',
      new VcfEditorProvider(context),
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    )
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
