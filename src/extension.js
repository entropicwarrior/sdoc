const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const url = require("url");
const vscode = require("vscode");
const { hrefCandidates, hrefPathExists } = require("./href-path");
const { parseSdoc, extractMeta, resolveIncludes, renderHtmlDocumentFromParsed, slugify, listSections, getDocumentScope, foldRootSiblings, RESERVED_SCOPE_IDS, validateRefs, validateCitations, validateSignposts, fixSignpostOrder } = require("./sdoc");
const { buildKnowledgeSkeleton } = require("./knowledge-template");
const { PREVIEW_SYNC_SCRIPT, foldChanges, revealAhead, revealOutcome } = require("./preview-sync");

const PREVIEW_VIEW_TYPE = "sdoc.preview";
// The preview as an editor of the file itself: offered by Reopen Editor With,
// and what opens a .sdoc file for a user who makes it the default for *.sdoc
// (workbench.editorAssociations) — then a file opened from the OS's file
// manager opens as its preview. Opt-in (priority "option" in package.json),
// because VS Code cannot tell that open from a click in its own explorer.
const PREVIEW_EDITOR_VIEW_TYPE = "sdoc.previewEditor";
const CONFIG_FILENAME = "sdoc.config.json";

// Every open preview, by document uri. A document can have more than one: the
// preview editor and a preview to the side of the source, say. A preview lives
// until it is closed itself; closing the source leaves it open.
const panels = new Map();

function previewsOf(key) {
  return Array.from(panels.get(key) || []);
}

function allPreviews() {
  const all = [];
  for (const [key, set] of panels) {
    for (const panel of set) all.push({ key, panel });
  }
  return all;
}

function addPreview(key, panel) {
  if (!panels.has(key)) panels.set(key, new Set());
  panels.get(key).add(panel);
}

function removePreview(key, panel) {
  const set = panels.get(key);
  if (!set) return;
  set.delete(panel);
  if (!set.size) {
    panels.delete(key);
    stylesheetsByKey.delete(key);
    syncOutsideStyleWatchers();
  }
}

// The panels VS Code made for the preview editor, as against the ones
// showPreview makes. VS Code owns their lifetime: it re-resolves them when the
// file is renamed, and never moves them on our behalf.
const editorPanels = new WeakSet();

// Whether a text tab for the file is open, showing or not.
function hasTextTab(key) {
  return vscode.window.tabGroups.all.some((group) =>
    group.tabs.some((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key));
}

// A file's problems are listed while it is open somewhere, as text or as a
// preview, and cleared when the last of those closes.
function clearProblemsIfClosed(uri) {
  const key = uri.toString();
  if (diagnosticCollection && !panels.has(key) && !hasTextTab(key)) diagnosticCollection.delete(uri);
}

// The file under a preview has changed on disk: render it again.
const fsDebouncers = new Map();
function previewFileChanged(uri) {
  const key = uri.toString();
  if (!panels.has(key)) return;
  if (fsDebouncers.has(key)) clearTimeout(fsDebouncers.get(key));
  fsDebouncers.set(key, setTimeout(() => {
    fsDebouncers.delete(key);
    includeCache.clear();
    vscode.workspace.openTextDocument(uri).then((doc) => {
      updatePreview(doc);
      updateDiagnostics(doc, true);
    }, () => {});
  }, 200));
}

// The file under a preview has gone. A tool that saves by writing a new file
// and renaming it over the old one deletes it for a moment, so a preview to
// the side is closed only if the file is still gone shortly after. The preview
// editor is left to VS Code, which keeps an editor of a deleted file open.
function previewFileDeleted(uri) {
  setTimeout(() => {
    const key = uri.toString();
    if (!panels.has(key)) return;
    if (fs.existsSync(uri.fsPath)) {
      previewFileChanged(uri);
      return;
    }
    for (const panel of previewsOf(key)) {
      if (!editorPanels.has(panel)) panel.dispose();
    }
  }, 500);
}

// The stylesheets each previewed document read at its last render, by document
// uri: style and style-append from its @meta and from the sdoc.config.json
// files above it. A path is kept whether or not the file was there, so creating
// a missing stylesheet renders the preview again too.
const stylesheetsByKey = new Map();

// A stylesheet or an sdoc.config.json has changed on disk or been saved: render
// again the previews that read it. A config can add or drop stylesheets, so a
// change to one renders every preview. previewFileChanged debounces, so a save
// in VS Code, which the watcher also sees, renders once.
function previewStylesChanged(uri) {
  const changed = uri.fsPath;
  const isConfig = path.basename(changed) === CONFIG_FILENAME;
  for (const key of panels.keys()) {
    const used = stylesheetsByKey.get(key);
    if (isConfig || (used && used.has(changed))) previewFileChanged(vscode.Uri.parse(key));
  }
}

// The workspace watcher sees only the workspace's folders. A stylesheet outside
// them gets a watcher of its own while some open preview reads it.
const outsideStyleWatchers = new Map();
function syncOutsideStyleWatchers() {
  const wanted = new Set();
  for (const key of panels.keys()) {
    for (const file of stylesheetsByKey.get(key) || []) {
      if (!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))) wanted.add(file);
    }
  }
  for (const [file, watcher] of outsideStyleWatchers) {
    if (!wanted.has(file)) {
      watcher.dispose();
      outsideStyleWatchers.delete(file);
    }
  }
  for (const file of wanted) {
    if (outsideStyleWatchers.has(file)) continue;
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file)));
    watcher.onDidChange(previewStylesChanged);
    watcher.onDidCreate(previewStylesChanged);
    watcher.onDidDelete(previewStylesChanged);
    outsideStyleWatchers.set(file, watcher);
  }
}

let activeServer = null;  // { server, port, rootDir }
let statusBarItem = null;
const includeCache = new Map();
let diagnosticCollection = null;
let diagnosticTimer = null;

function activate(context) {
  const previewCommand = vscode.commands.registerCommand("sdoc.preview", () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage("Open an SDOC file to preview.");
      return;
    }
    if (editor.document.languageId !== "sdoc") {
      vscode.window.showInformationMessage("SDOC preview works with .sdoc files.");
      return;
    }
    showPreview(editor.document, editor.viewColumn);
  });

  const previewToSideCommand = vscode.commands.registerCommand("sdoc.previewToSide", () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage("Open an SDOC file to preview.");
      return;
    }
    if (editor.document.languageId !== "sdoc") {
      vscode.window.showInformationMessage("SDOC preview works with .sdoc files.");
      return;
    }
    showPreview(editor.document, vscode.ViewColumn.Beside);
  });

  const previewFromExplorerCommand = vscode.commands.registerCommand("sdoc.previewFromExplorer", async (uri) => {
    if (!uri) return;
    const document = await vscode.workspace.openTextDocument(uri);
    showPreview(document, vscode.ViewColumn.Active);
  });

  // The preview's "Open Source": the text of the active preview's document,
  // where it is already open, or else in a column beside the preview.
  const showSourceCommand = vscode.commands.registerCommand("sdoc.showSource", () => {
    const active = allPreviews().find(({ panel }) => panel.active);
    if (!active) return;
    const uri = vscode.Uri.parse(active.key);
    vscode.window.showTextDocument(uri, { viewColumn: sourceColumn(uri, active.panel), preserveFocus: false });
  });

  // Export commands accept the renderer's signpost options when invoked
  // programmatically (e.g. via `vscode.commands.executeCommand`):
  // { includeSignposts: true } keeps every signpost, { includeAbout: true }
  // adds @about, and { signposts: { "related-resources": true } } keeps or
  // drops single sections. By default only @reading-guide is kept.
  const exportHtmlCommand = vscode.commands.registerCommand("sdoc.exportHtml", (args) => {
    exportHtml(args || {});
  });

  const exportPdfCommand = vscode.commands.registerCommand("sdoc.exportPdf", (args) => {
    exportPdfDoc(args || {});
  });

  const openInBrowserCommand = vscode.commands.registerCommand("sdoc.openInBrowser", () => {
    openInBrowser();
  });

  const browseDocsCommand = vscode.commands.registerCommand("sdoc.browseDocs", () => {
    browseDocsAction();
  });

  const newKnowledgeFileCommand = vscode.commands.registerCommand("sdoc.newKnowledgeFile", async (uri) => {
    const kind = await vscode.window.showQuickPick(["Skill", "Doc"], {
      placeHolder: "What kind of knowledge file?"
    });
    if (!kind) return;

    const title = await vscode.window.showInputBox({
      prompt: "Knowledge file title",
      placeHolder: "e.g. Error Handling Conventions"
    });
    if (!title) return;

    const slug = slugify(title);
    const fileName = slug + ".sdoc";

    // Determine target directory:
    // 1. Explorer context menu passes a URI
    // 2. Active editor's directory
    // 3. Workspace root
    let targetDir;
    if (uri) {
      const stat = fs.statSync(uri.fsPath);
      targetDir = stat.isDirectory() ? uri.fsPath : path.dirname(uri.fsPath);
    } else if (vscode.window.activeTextEditor) {
      targetDir = path.dirname(vscode.window.activeTextEditor.document.uri.fsPath);
    } else {
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders || !workspaceFolders.length) {
        vscode.window.showErrorMessage("SDOC: Open a workspace folder first.");
        return;
      }
      targetDir = workspaceFolders[0].uri.fsPath;
    }

    const filePath = path.join(targetDir, fileName);
    if (fs.existsSync(filePath)) {
      vscode.window.showWarningMessage("SDOC: File already exists: " + fileName);
      return;
    }

    const uuid = require("crypto").randomUUID();
    const date = new Date().toISOString().split("T")[0];
    const skeleton = buildKnowledgeSkeleton(title, kind, uuid, date);

    fs.writeFileSync(filePath, skeleton, "utf8");
    const doc = await vscode.workspace.openTextDocument(filePath);
    await vscode.window.showTextDocument(doc);
  });

  const generateAboutCommand = vscode.commands.registerCommand("sdoc.generateAbout", async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage("Open an SDOC file first.");
      return;
    }
    if (editor.document.languageId !== "sdoc") {
      vscode.window.showInformationMessage("SDOC: Generate About works with .sdoc files.");
      return;
    }

    const text = editor.document.getText();
    const parsed = parseSdoc(text);
    const titleNode = getDocumentScope(parsed.nodes) || parsed.nodes[0];
    const docTitle = titleNode && titleNode.title ? titleNode.title : "Untitled";
    const sections = listSections(parsed.nodes);

    if (sections.length === 0) {
      vscode.window.showInformationMessage("SDOC: No content sections found to summarise.");
      return;
    }

    const sectionSummary = sections.map((s) => `- ${s.title}: ${s.preview || "(empty)"}`).join("\n");
    const prompt = `Given these sections of a knowledge file titled "${docTitle}", write a 2-5 line About paragraph summarising what this file covers and when someone should read it. Return ONLY the paragraph text, no markup, no heading.\n\nSections:\n${sectionSummary}`;

    let models;
    try {
      models = await vscode.lm.selectChatModels();
    } catch {
      vscode.window.showErrorMessage("SDOC: No language model available.");
      return;
    }
    if (!models || models.length === 0) {
      vscode.window.showErrorMessage("SDOC: No language model available.");
      return;
    }

    const model = models[0];
    let aboutText = "";
    try {
      const messages = [vscode.LanguageModelChatMessage.User(prompt)];
      const response = await model.sendRequest(messages);
      for await (const chunk of response.text) {
        aboutText += chunk;
      }
    } catch (err) {
      vscode.window.showErrorMessage("SDOC: Language model error: " + err.message);
      return;
    }

    aboutText = aboutText.trim();
    if (!aboutText) {
      vscode.window.showInformationMessage("SDOC: Language model returned empty response.");
      return;
    }

    // Replace the @about at the reserved level, in either form, or insert one
    // where the conventional order puts it: after @meta, or else before the
    // first node of the reserved level (with any // lines directly above it).
    const lines = text.split("\n");
    const docScope = getDocumentScope(parsed.nodes);
    const level = docScope ? foldRootSiblings(parsed.nodes)[0].children : parsed.nodes;
    const hasId = (node, id) => node.type === "scope" && Boolean(node.id) && node.id.toLowerCase() === id;
    const existing = level.find((node) => hasId(node, "about"));
    const meta = level.find((node) => hasId(node, "meta"));
    const lineIndent = (index) => lines[index].match(/^\s*/)[0];

    let indent = "";
    let replaceRange = null;
    let insertAt = null;
    let insertText = null;
    if (existing) {
      indent = lineIndent(existing.lineStart - 1);
      replaceRange = new vscode.Range(existing.lineStart - 1, 0, existing.lineEnd - 1, lines[existing.lineEnd - 1].length);
    } else if (meta) {
      indent = lineIndent(meta.lineStart - 1);
      insertAt = meta.lineEnd;
      insertText = (block) => "\n" + block + "\n";
    } else if (level.length) {
      let at = level[0].lineStart - 1;
      while (at > 0 && lines[at - 1].trim().startsWith("//")) at--;
      indent = lineIndent(at);
      insertAt = at;
      insertText = (block) => block + "\n\n";
    } else if (docScope) {
      // An empty root: just inside its opening brace.
      let brace = docScope.lineStart - 1;
      while (brace < docScope.lineEnd - 1 && !lines[brace].trim().endsWith("{")) brace++;
      indent = lineIndent(brace) + "    ";
      insertAt = brace + 1;
      insertText = (block) => block + "\n";
    } else {
      insertAt = 0;
      insertText = (block) => block + "\n\n";
    }

    // Wrap about text at ~72 chars within the indent
    const maxLineLen = 72;
    const innerIndent = indent + "    ";
    const words = aboutText.split(/\s+/);
    const wrappedLines = [];
    let currentLine = "";
    for (const word of words) {
      if (currentLine && (innerIndent + currentLine + " " + word).length > maxLineLen) {
        wrappedLines.push(innerIndent + currentLine);
        currentLine = word;
      } else {
        currentLine = currentLine ? currentLine + " " + word : word;
      }
    }
    if (currentLine) wrappedLines.push(innerIndent + currentLine);

    const aboutBlock = [indent + "@about {", ...wrappedLines, indent + "}"].join("\n");

    const editBuilder = new vscode.WorkspaceEdit();
    const docUri = editor.document.uri;
    if (replaceRange) {
      editBuilder.replace(docUri, replaceRange, aboutBlock);
    } else {
      editBuilder.insert(docUri, new vscode.Position(insertAt, 0), insertText(aboutBlock));
    }

    await vscode.workspace.applyEdit(editBuilder);
  });

  context.subscriptions.push(previewCommand, previewToSideCommand, previewFromExplorerCommand, showSourceCommand, exportHtmlCommand, exportPdfCommand, openInBrowserCommand, browseDocsCommand, newKnowledgeFileCommand, generateAboutCommand);

  // VS Code hands over the document and a panel; the rest is any preview's.
  // Opening the source from here (Open Source, or a click on a block) goes
  // through showTextDocument, which always opens the text editor, whatever the
  // user has made the default for *.sdoc.
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(PREVIEW_EDITOR_VIEW_TYPE, {
      resolveCustomTextEditor(document, panel) {
        editorPanels.add(panel);
        panel.webview.options = { enableScripts: true, localResourceRoots: previewRoots(document) };
        return attachPreview(document, panel);
      }
    }, { webviewOptions: { retainContextWhenHidden: true } })
  );

  context.subscriptions.push(
    vscode.languages.registerDocumentSymbolProvider("sdoc", {
      provideDocumentSymbols(document) {
        const { parseSdoc } = require("./sdoc");
        const parsed = parseSdoc(document.getText());
        return buildSymbols(parsed.nodes, document);
      }
    })
  );

  context.subscriptions.push(
    vscode.languages.registerFoldingRangeProvider("sdoc", {
      provideFoldingRanges(document) {
        const { parseSdoc } = require("./sdoc");
        const parsed = parseSdoc(document.getText());
        const ranges = [];
        collectFoldingRanges(parsed.nodes, document, ranges);
        return ranges;
      }
    })
  );

  // Quick fix for the signpost-order warning: reorders @meta and the
  // signposts with fixSignpostOrder. When no safe fix exists the action is
  // shown disabled, with the reason, rather than hidden. The fix parses the
  // document twice and VS Code asks again on every cursor move over the
  // warning, so the last result is kept for that document version.
  let lastSignpostFix = null;
  function signpostFix(document) {
    const uri = document.uri.toString();
    if (!lastSignpostFix || lastSignpostFix.uri !== uri || lastSignpostFix.version !== document.version) {
      lastSignpostFix = { uri, version: document.version, fix: fixSignpostOrder(document.getText()) };
    }
    return lastSignpostFix.fix;
  }
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider("sdoc", {
      provideCodeActions(document, range, codeActionContext) {
        const diagnostics = codeActionContext.diagnostics.filter(
          (d) => d.source === "sdoc" && d.code === "signpost-order"
        );
        if (!diagnostics.length) return [];
        const fix = signpostFix(document);
        const action = new vscode.CodeAction("Reorder signposts", vscode.CodeActionKind.QuickFix);
        action.diagnostics = diagnostics;
        if (!fix.changed) {
          action.disabled = { reason: fix.reason || "The signposts are already in order." };
          return [action];
        }
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), fix.text);
        action.edit = edit;
        action.isPreferred = true;
        return [action];
      }
    }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] })
  );

  context.subscriptions.push(
    vscode.languages.registerDocumentFormattingEditProvider("sdoc", {
      provideDocumentFormattingEdits(document, options) {
        const { formatSdoc } = require("./sdoc");
        const indentStr = options.insertSpaces ? " ".repeat(options.tabSize) : "\t";
        const formatted = formatSdoc(document.getText(), indentStr);
        const fullRange = new vscode.Range(
          document.positionAt(0),
          document.positionAt(document.getText().length)
        );
        return [vscode.TextEdit.replace(fullRange, formatted)];
      }
    })
  );

  diagnosticCollection = vscode.languages.createDiagnosticCollection("sdoc");
  context.subscriptions.push(diagnosticCollection);

  context.subscriptions.push(
    vscode.lm.registerTool('sdoc_reference', {
      async invoke(options, token) {
        const guidePath = path.join(context.extensionPath, 'docs', 'reference', 'sdoc-authoring.sdoc');
        const content = fs.readFileSync(guidePath, 'utf8');
        // Which sections to read is the guide's own @reading-guide, which
        // the content below carries. This adds only what the guide cannot
        // know: the project it is being read in.
        const preamble = [
          '## Reading Guidance',
          '',
          '- If this project uses Lexica, check `lexica/` directories for project-specific knowledge.',
          '',
          '---',
          '',
        ].join('\n');
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(preamble + content)
        ]);
      }
    })
  );

  // Scroll sync: the editor has scrolled, so the preview follows — unless the
  // preview is what scrolled it, which would send the move straight back.
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
      const document = event.textEditor.document;
      if (document.languageId !== "sdoc") return;
      const key = document.uri.toString();
      const previews = previewsOf(key);
      if (!previews.length || !event.visibleRanges.length) return;
      // Before the scroll: a section that collapses moves everything below it,
      // and the line sent after is then placed in the page as it now is.
      sendFolds(event.textEditor, previews);
      if (!syncSettings().scrollPreview) return;
      const ours = revealedByPreview.get(key);
      if (ours && Date.now() - ours < SYNC_ECHO_MS) {
        revealLanded(event.textEditor);
        return;
      }
      for (const panel of previews) {
        panel.webview.postMessage({ type: "scrollToLine", line: event.visibleRanges[0].start.line + 1 });
      }
    })
  );

  // The sync settings are read when a preview is built, so a change rebuilds.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("sdoc.preview")) updateAllPreviews();
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.languageId !== "sdoc") {
        return;
      }
      knownFolds.delete(event.document.uri.toString());
      revealAheadBy.delete(event.document.uri.toString());
      updatePreview(event.document);
      if (diagnosticTimer) clearTimeout(diagnosticTimer);
      diagnosticTimer = setTimeout(() => updateDiagnostics(event.document, false), 500);
    })
  );


  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.languageId === "sdoc") {
        includeCache.clear();
        updatePreview(document);
        if (diagnosticTimer) { clearTimeout(diagnosticTimer); diagnosticTimer = null; }
        updateDiagnostics(document, true);
        return;
      }

      const filePath = document.uri.fsPath;
      if (!filePath) {
        return;
      }

      if (path.basename(filePath) === CONFIG_FILENAME || filePath.endsWith(".css")) {
        previewStylesChanged(document.uri);
      }
    })
  );

  // Watch the filesystem for external .sdoc changes (e.g. AI agent writes).
  // onDidChangeTextDocument only fires for edits through VS Code's TextDocument
  // API — direct disk writes are invisible to it. The FileSystemWatcher uses OS
  // file notifications (FSEvents on macOS) so it is lightweight.
  // It watches the workspace's folders only; attachPreview watches a file
  // outside them. A replace that shows as a delete and a create counts as a
  // change.
  const fsWatcher = vscode.workspace.createFileSystemWatcher("**/*.sdoc");
  fsWatcher.onDidChange(previewFileChanged);
  fsWatcher.onDidCreate(previewFileChanged);
  fsWatcher.onDidDelete(previewFileDeleted);
  context.subscriptions.push(fsWatcher);

  // Stylesheets and sdoc.config.json, changed on disk by an agent or another
  // tool: the previews that read them render again, as on a save in VS Code.
  const styleWatcher = vscode.workspace.createFileSystemWatcher("**/{*.css," + CONFIG_FILENAME + "}");
  styleWatcher.onDidChange(previewStylesChanged);
  styleWatcher.onDidCreate(previewStylesChanged);
  styleWatcher.onDidDelete(previewStylesChanged);
  context.subscriptions.push(styleWatcher);
  context.subscriptions.push({ dispose: () => {
    for (const watcher of outsideStyleWatchers.values()) watcher.dispose();
    outsideStyleWatchers.clear();
  } });

  // A file renamed in VS Code, or a folder holding it: a preview to the side
  // follows it to its new name, as its source tab does. (The preview editor is
  // re-resolved by VS Code.) A rename outside VS Code reaches the watcher as a
  // delete, and closes the preview.
  context.subscriptions.push(
    vscode.workspace.onDidRenameFiles((event) => {
      for (const { oldUri, newUri } of event.files) {
        const from = oldUri.toString();
        for (const { key, panel } of allPreviews()) {
          if (editorPanels.has(panel) || (key !== from && !key.startsWith(from + "/"))) continue;
          const moved = vscode.Uri.parse(newUri.toString() + key.slice(from.length));
          const column = panel.viewColumn;
          panel.dispose();
          if (path.extname(moved.fsPath) !== ".sdoc") continue;
          vscode.workspace.openTextDocument(moved).then((doc) => {
            if (!panels.has(doc.uri.toString())) showPreview(doc, column, true);
          }, () => {});
        }
      }
    })
  );

  // A closed source tab leaves its preview open, as the Markdown preview does,
  // and the preview keeps following the file on disk through the watchers. The
  // file's problems go when the last of its tabs and previews does. onDidChangeTabs rather than
  // onDidCloseTextDocument, which also fires when VS Code unloads an idle
  // document that is still open in a tab.
  context.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs((event) => {
      for (const tab of event.closed) {
        if (tab.input instanceof vscode.TabInputText) clearProblemsIfClosed(tab.input.uri);
      }
    })
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveColorTheme(() => {
      updateAllPreviews();
    })
  );
}

function updateDiagnostics(document, fullValidation) {
  if (!diagnosticCollection) return;
  const parsed = parseSdoc(document.getText());
  const metaResult = extractMeta(parsed.nodes);
  const docDir = path.dirname(document.uri.fsPath);

  const options = {};
  if (fullValidation) {
    options.resolveFilePath = (href) => hrefPathExists(href, docDir);
  }

  const warnings = validateRefs(metaResult.nodes, options);
  const citationWarnings = validateCitations(metaResult.nodes);
  // The full tree, not the one extractMeta returns: @meta's placement and
  // order are checked too, as build-doc --check does.
  const signpostWarnings = validateSignposts(parsed.nodes);
  const parseErrors = parsed.errors.map((e) => ({ type: "parse-error", severity: "error", message: e.message, lineStart: e.line }));
  const allWarnings = parseErrors.concat(warnings, citationWarnings, signpostWarnings);
  const lines = document.getText().split("\n");
  const diagnostics = allWarnings.map((warning) => {
    // Every finding has a severity, parse errors included, so the editor and
    // build-doc --check agree on what is an error.
    const severity = warning.severity === "warning"
      ? vscode.DiagnosticSeverity.Warning
      : vscode.DiagnosticSeverity.Error;
    const range = findWarningRange(document, lines, warning);
    const diagnostic = new vscode.Diagnostic(range, warning.message, severity);
    diagnostic.source = "sdoc";
    // The type doubles as the code, so a quick fix can find its diagnostics.
    diagnostic.code = warning.type;
    return diagnostic;
  });
  diagnosticCollection.set(document.uri, diagnostics);
}

function findWarningRange(document, lines, warning) {
  // Clamped: a parse error at the end of the file can name the line after it.
  const startLine = Math.min(lines.length - 1, Math.max(0, (warning.lineStart || 1) - 1));
  const endLine = Math.min(lines.length - 1, (warning.lineEnd || warning.lineStart || 1) - 1);

  for (let i = startLine; i <= endLine; i++) {
    const line = lines[i];
    if (warning.type === "broken-ref") {
      // Skip heading lines to avoid matching @id declarations
      if (/^\s*#/.test(line)) continue;
      const token = "@" + warning.id;
      const col = line.indexOf(token);
      if (col !== -1) {
        return new vscode.Range(i, col, i, col + token.length);
      }
    } else if (warning.type === "broken-link") {
      const token = "](" + warning.href + ")";
      const col = line.indexOf(token);
      if (col !== -1) {
        // Highlight just the href portion (skip the "](" prefix)
        return new vscode.Range(i, col + 2, i, col + 2 + warning.href.length);
      }
    } else if (warning.type === "broken-citation") {
      const token = "[@" + warning.key + "]";
      const col = line.indexOf(token);
      if (col !== -1) {
        return new vscode.Range(i, col, i, col + token.length);
      }
      // Also check within multi-key citations like [@key1, @key2]
      const inlineToken = "@" + warning.key;
      const inlineCol = line.indexOf(inlineToken);
      if (inlineCol !== -1) {
        return new vscode.Range(i, inlineCol, i, inlineCol + inlineToken.length);
      }
    } else if (warning.type === "unused-citation") {
      const token = "- @" + warning.key;
      const col = line.indexOf(token);
      if (col !== -1) {
        return new vscode.Range(i, col + 2, i, col + 2 + warning.key.length + 1);
      }
    }
  }

  // Fallback: highlight entire first line of range
  return new vscode.Range(startLine, 0, startLine, lines[startLine].length);
}

function deactivate() {
  allPreviews().forEach(({ panel }) => panel.dispose());
  panels.clear();
  stopServer();
}

function showPreview(document, viewColumn, preserveFocus) {
  const previews = previewsOf(document.uri.toString());

  // A preview to the side is brought to where it is asked for, as before.
  const side = previews.find((panel) => !editorPanels.has(panel));
  if (side) {
    side.reveal(viewColumn, true);
    updatePreview(document);
    return;
  }
  // The preview editor is shown where it is, never moved: it is the file's
  // editor, and moving it can take its column with it. Only when a preview
  // beside is asked for and the preview editor is behind the active tab does
  // the document get a second preview, to the side.
  const editor = previews[0];
  const here = vscode.window.tabGroups.activeTabGroup.viewColumn;
  if (editor && !(viewColumn === vscode.ViewColumn.Beside && editor.viewColumn === here)) {
    editor.reveal(editor.viewColumn, true);
    updatePreview(document);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    PREVIEW_VIEW_TYPE,
    buildTitle(document.uri),
    { viewColumn: viewColumn ?? vscode.ViewColumn.Active, preserveFocus: Boolean(preserveFocus) },
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: previewRoots(document)
    }
  );
  attachPreview(document, panel);
}

// What a preview's webview may load: the document's folder, the bundled
// renderers, and the workspace.
function previewRoots(document) {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
  const roots = [
    vscode.Uri.file(path.dirname(document.uri.fsPath)),
    vscode.Uri.file(path.join(__dirname, "..", "vendor"))
  ];
  if (workspaceFolder) roots.push(workspaceFolder.uri);
  return roots;
}

// A panel becomes a preview of the document: it is rendered now and on every
// change, and its clicks and scrolls reach the source. Either kind of panel,
// the one showPreview makes or the one VS Code gives the preview editor.
function attachPreview(document, panel) {
  const key = document.uri.toString();
  panel.webview.onDidReceiveMessage((message) => {
    handleWebviewMessage(message, document, panel);
  });
  panel.onDidDispose(() => {
    removePreview(key, panel);
    clearProblemsIfClosed(document.uri);
  });
  // The workspace watcher sees only the workspace's folders. A file outside
  // them (one VS Code was opened on from the file manager, say) gets a watcher
  // of its own for as long as this preview is open.
  if (document.uri.scheme === "file" && !vscode.workspace.getWorkspaceFolder(document.uri)) {
    const own = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.dirname(document.uri.fsPath)), path.basename(document.uri.fsPath)));
    own.onDidChange(previewFileChanged);
    own.onDidCreate(previewFileChanged);
    own.onDidDelete(previewFileDeleted);
    panel.onDidDispose(() => own.dispose());
  }
  addPreview(key, panel);
  return renderPreview(document, panel);
}

function handleWebviewMessage(message, document, panel) {
  switch (message.type) {
    case "navigateToLine":
      navigateToLine(document, message.line, panel);
      break;
    case "revealLine":
      revealSourceLine(document, message.line);
      break;
    case "setFold":
      foldInEditor(document, message.line, !!message.collapsed, panel);
      break;
    case "openLink":
      if (message.href) {
        openLink(message.href, document);
      }
      break;
  }
}

function openLink(href, document) {
  // Absolute URLs — open in browser
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    vscode.env.openExternal(vscode.Uri.parse(href));
    return;
  }
  // Relative file link — resolve against the document's directory
  const dir = path.dirname(document.uri.fsPath);
  const fragment = href.includes("#") ? href.split("#")[1].split("?")[0] : null;
  const filePath = href.split("#")[0].split("?")[0];
  if (!filePath) return;
  const candidates = hrefCandidates(filePath).map((candidate) => path.resolve(dir, candidate));
  const resolved = candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
  const fileUri = vscode.Uri.file(resolved);
  vscode.workspace.openTextDocument(fileUri).then(
    (doc) => {
      showPreview(doc, vscode.ViewColumn.Active);
      if (fragment) {
        // Give the webview a moment to render, then scroll to the fragment
        setTimeout(() => {
          for (const panel of previewsOf(doc.uri.toString())) {
            panel.webview.postMessage({ type: "scrollToId", id: fragment });
          }
        }, 300);
      }
    },
    () => vscode.window.showWarningMessage(`File not found: ${filePath}`)
  );
}

function navigateToLine(document, line, panel) {
  const lineIndex = Math.max(0, line - 1);
  const position = new vscode.Position(lineIndex, 0);
  const selection = new vscode.Selection(position, position);
  vscode.window.showTextDocument(document.uri, {
    viewColumn: sourceColumn(document.uri, panel),
    selection,
    preserveFocus: false
  });
}

// Where a preview opens its source: where it is already open, showing or in a
// tab behind another (the preview opened over it, say), so a click never opens
// a second copy; otherwise the first column, unless the preview is there
// itself (the preview editor, or a closed source's preview), when it goes
// beside it rather than over it.
function sourceColumn(uri, panel) {
  const key = uri.toString();
  const open = vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === key);
  if (open) return open.viewColumn;
  const group = vscode.window.tabGroups.all.find((g) =>
    g.tabs.some((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key));
  if (group) return group.viewColumn;
  return panel && panel.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;
}

// ---- Scroll sync (src/preview-sync.js does the mapping) -------------------

function syncSettings() {
  const config = vscode.workspace.getConfiguration("sdoc.preview");
  return {
    scrollEditor: config.get("scrollEditorWithPreview", true),
    scrollPreview: config.get("scrollPreviewWithEditor", true),
    folding: config.get("syncFolding", true)
  };
}

function editorsShowing(document) {
  const key = document.uri.toString();
  return vscode.window.visibleTextEditors.filter((editor) => editor.document.uri.toString() === key);
}

// When the preview last moved an editor, per document. The editor reports
// every scroll, its own and ours alike, and one we caused must not be sent
// back to the preview that asked for it.
const revealedByPreview = new Map();
const SYNC_ECHO_MS = 250;
// The rows VS Code keeps at the top of an editor for pinned headings.
function stickyRows(document) {
  const config = vscode.workspace.getConfiguration("editor", document);
  if (!config.get("stickyScroll.enabled", true)) return 0;
  return Math.max(0, config.get("stickyScroll.maxLineCount", 5) || 0);
}

// Per document: how many lines ahead the last reveal had to ask (see
// revealAhead in preview-sync.js), and the reveal still to be checked.
const revealAheadBy = new Map();
const pendingReveal = new Map();
const REVEAL_SETTLE_MS = 80;

// The preview has scrolled: the source line at its top goes to the top of
// every editor showing the document. Never opens one, never moves the cursor
// or the focus.
function revealSourceLine(document, line) {
  if (!syncSettings().scrollEditor) return;
  const editors = editorsShowing(document);
  if (!editors.length || !(line > 0)) return;
  // The editor's document, not the one the preview was opened with: that one
  // is stale once its tab has been closed and the file reopened.
  const source = editors[0].document;
  const target = Math.max(0, Math.min(source.lineCount - 1, Math.floor(line) - 1));
  revealFirst(source, target, 0);
}

// Make `target` the first line of every editor showing the document. tries:
// how many times this target has already been corrected.
function revealFirst(document, target, tries) {
  const key = document.uri.toString();
  const editors = editorsShowing(document);
  if (!editors.length) return;
  const reserve = stickyRows(document);
  const asked = revealAhead(target, revealAheadBy.has(key) ? revealAheadBy.get(key) : null, reserve, document.lineCount);
  const before = pendingReveal.get(key);
  if (before && before.timer) clearTimeout(before.timer);
  pendingReveal.set(key, { target, asked, reserve, tries, timer: null });
  revealedByPreview.set(key, Date.now());
  for (const editor of editors) {
    editor.revealRange(new vscode.Range(asked, 0, asked, 0), vscode.TextEditorRevealType.AtTop);
  }
}

// An editor has moved to a line the preview asked for. Where its window now
// starts says how many lines the pinned rows were, for the next reveal; and
// if this one landed off, it is put right once the preview has stopped
// asking, so a scroll in progress is not fought line by line.
function revealLanded(editor) {
  const document = editor.document;
  const key = document.uri.toString();
  const pending = pendingReveal.get(key);
  if (!pending || !editor.visibleRanges.length) return;
  const outcome = revealOutcome(pending.target, pending.asked, editor.visibleRanges[0].start.line, pending.reserve, document.lineCount);
  if (outcome.ahead !== null) revealAheadBy.set(key, outcome.ahead);
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = null;
  if (outcome.off === 0 || pending.tries >= 2) return;
  pending.timer = setTimeout(() => {
    if (pendingReveal.get(key) === pending) revealFirst(document, pending.target, pending.tries + 1);
  }, REVEAL_SETTLE_MS);
}

// The line at the top of an editor showing this document, if one is.
function editorTopLine(document) {
  const editor = editorsShowing(document)[0];
  if (!editor || !editor.visibleRanges.length) return null;
  return editor.visibleRanges[0].start.line + 1;
}

// ---- Fold sync -------------------------------------------------------------

// The heading lines last seen folded in an editor, per document. Line numbers
// go stale with an edit, so an edit forgets them (see onDidChangeTextDocument).
const knownFolds = new Map();

// The editor's visible ranges have changed: tell the preview which sections
// have just been folded or unfolded. Only changes are sent, so a section
// collapsed in the preview alone is left as the reader put it.
function sendFolds(editor, previews) {
  if (!syncSettings().folding) return;
  const key = editor.document.uri.toString();
  const ranges = editor.visibleRanges.map((r) => [r.start.line, r.end.line]);
  const change = foldChanges(knownFolds.get(key) || [], ranges);
  knownFolds.set(key, change.known);
  if (change.folded.length || change.unfolded.length) {
    for (const panel of previews) {
      panel.webview.postMessage({ type: "folds", folded: change.folded, unfolded: change.unfolded });
    }
  }
}

// A section was collapsed or opened in the preview: fold or unfold it in the
// editor showing the source. VS Code folds only the editor that has the
// focus, so the focus goes to the editor for the length of the command and
// comes straight back to the preview; the cursor does not move, since the
// fold is asked for by line. With no editor showing the source, nothing.
//
// The fold command scrolls the editor to its cursor when the cursor is off
// screen, which it usually is once the preview has been scrolled. The editor
// is put back on the line it was showing first: by scrolling, since revealing
// a line "at the top" puts it under the sticky headings, not at the top.
let folding = Promise.resolve();
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
async function scrollBackTo(editor, first) {
  for (let i = 0; i < 3; i++) {
    await settle();
    if (!editor.visibleRanges.length) return;
    const now = editor.visibleRanges[0].start.line;
    if (now === first) return;
    await vscode.commands.executeCommand("editorScroll", {
      to: now < first ? "down" : "up", by: "line", value: Math.abs(first - now), revealCursor: false
    });
  }
}
function foldInEditor(document, line, collapsed, panel) {
  if (!syncSettings().folding || !(line > 0)) return;
  const key = document.uri.toString();
  // The document's other previews collapse the same section, as they would
  // had the editor folded it: the editor's report is not sent (see below).
  const heading = [line];
  for (const other of previewsOf(key)) {
    if (other !== panel) {
      other.webview.postMessage({ type: "folds", folded: collapsed ? heading : [], unfolded: collapsed ? [] : heading });
    }
  }
  folding = folding.then(async () => {
    const editor = editorsShowing(document)[0];
    if (!editor || !previewsOf(key).includes(panel)) return;
    // Known before the editor reports it, so its report is not sent back.
    const known = new Set(knownFolds.get(key) || []);
    if (collapsed) known.add(line); else known.delete(line);
    knownFolds.set(key, [...known].sort((a, b) => a - b));
    revealedByPreview.set(key, Date.now());
    const first = editor.visibleRanges.length ? editor.visibleRanges[0].start.line : null;
    const focused = await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
    await vscode.commands.executeCommand(collapsed ? "editor.fold" : "editor.unfold", { selectionLines: [line - 1], levels: 1 });
    if (first !== null) await scrollBackTo(focused, first);
    panel.reveal(panel.viewColumn, false);
    revealedByPreview.set(key, Date.now());
  }).catch(() => {});
}

function updatePreview(document) {
  return Promise.all(previewsOf(document.uri.toString()).map((panel) => renderPreview(document, panel)));
}

async function renderPreview(document, panel) {
  // The tab's name. Recent VS Code names the preview editor's tab with it too,
  // which tells it from the source when both are open; older versions use the
  // file's name there.
  panel.title = buildTitle(document.uri);
  panel.webview.html = await buildHtml(document, panel.title, panel.webview);
}

function buildSymbols(nodes, document) {
  const symbols = [];
  for (const node of nodes) {
    if (node.type !== "scope") continue;
    const name = node.title || (node.id ? `@${node.id}` : "{}");
    const startLine = Math.max(0, (node.lineStart || 1) - 1);
    const endLine = Math.max(startLine, (node.lineEnd || node.lineStart || 1) - 1);
    const range = new vscode.Range(startLine, 0, endLine, document.lineAt(Math.min(endLine, document.lineCount - 1)).text.length);
    const symbol = new vscode.DocumentSymbol(
      name,
      node.id ? `@${node.id}` : "",
      vscode.SymbolKind.Namespace,
      range,
      range
    );
    if (node.children && node.children.length) {
      symbol.children = buildSymbols(node.children, document);
    }
    symbols.push(symbol);
  }
  return symbols;
}

function collectFoldingRanges(nodes, document, ranges) {
  for (const node of nodes) {
    if (node.type !== "scope") continue;
    const startLine = Math.max(0, (node.lineStart || 1) - 1);
    const endLine = Math.max(startLine, (node.lineEnd || node.lineStart || 1) - 1);
    if (endLine > startLine) {
      ranges.push(new vscode.FoldingRange(startLine, endLine));
    }
    if (node.children) {
      collectFoldingRanges(node.children, document, ranges);
    }
  }
}

function buildTitle(uri) {
  const name = uri.fsPath ? path.basename(uri.fsPath) : uri.path.split("/").pop() ?? "SDOC";
  return `SDOC Preview: ${name}`;
}

function buildWebviewScript(syncOptions) {
  return `
${PREVIEW_SYNC_SCRIPT}
(function() {
  const vscodeApi = acquireVsCodeApi();

  // Copy button (code blocks, table cells, inline {copy})
  document.addEventListener('click', function(e) {
    var btn = e.target.closest('.sdoc-copy-btn');
    if (!btn) return;
    e.stopPropagation();
    e.preventDefault();
    var text = btn.getAttribute('data-copy');
    if (text === null) {
      var wrap = btn.closest('.sdoc-code-wrap');
      if (!wrap) return;
      var code = wrap.querySelector('code');
      if (!code) return;
      text = code.textContent;
    }
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function() {
        btn.textContent = '\u2713';
        setTimeout(function() { btn.textContent = '\u29C9'; }, 1500);
      });
    } else {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      btn.textContent = '\u2713';
      setTimeout(function() { btn.textContent = '\u29C9'; }, 1500);
    }
  });

  // Handle link clicks — internal anchors scroll, external links open outside
  document.addEventListener('click', function(e) {
    var anchor = e.target.closest('a[href]');
    if (!anchor) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    var href = anchor.getAttribute('href');
    if (!href) return;
    if (href.startsWith('#')) {
      var target = document.getElementById(href.slice(1));
      if (target) target.scrollIntoView({ behavior: 'smooth' });
    } else {
      vscodeApi.postMessage({ type: 'openLink', href: href });
    }
  }, true);

  // Click-to-navigate
  document.addEventListener('click', function(e) {
    if (e.target.closest('a[href]')) {
      return;
    }
    if (e.target.classList.contains('sdoc-toggle')) {
      return;
    }
    if (e.target.classList.contains('sdoc-copy-btn')) {
      return;
    }
    const el = e.target.closest('[data-line]');
    if (el) {
      const line = parseInt(el.getAttribute('data-line'), 10);
      if (!isNaN(line)) {
        vscodeApi.postMessage({ type: 'navigateToLine', line: line });
      }
    }
  });

  // The scroll and fold sync with the editor, once it is set up below.
  var previewSync = null;

  // Collapsible scopes
  document.addEventListener('click', function(e) {
    if (!e.target.classList.contains('sdoc-toggle')) {
      return;
    }
    e.stopPropagation();
    const scope = e.target.closest('.sdoc-scope');
    if (scope) {
      scope.classList.toggle('sdoc-collapsed');
      saveCollapseState();
      // The editor folds the same section, if it is showing the source.
      if (previewSync) previewSync.toggled(scope);
    }
  });

  function saveCollapseState() {
    const collapsed = [];
    document.querySelectorAll('.sdoc-scope.sdoc-collapsed').forEach(function(el) {
      const heading = el.querySelector(':scope > .sdoc-heading');
      if (!heading) return;
      const id = heading.getAttribute('id');
      const line = heading.getAttribute('data-line');
      collapsed.push(id || ('line:' + line));
    });
    vscodeApi.setState({ collapsed: collapsed });
  }

  function restoreCollapseState() {
    const state = vscodeApi.getState();
    if (!state || !state.collapsed) return;
    state.collapsed.forEach(function(key) {
      var el;
      if (key.startsWith('line:')) {
        var line = key.slice(5);
        var heading = document.querySelector('.sdoc-heading[data-line="' + line + '"]');
        el = heading ? heading.closest('.sdoc-scope') : null;
      } else {
        var heading = document.getElementById(key);
        el = heading ? heading.closest('.sdoc-scope') : null;
      }
      if (el) {
        el.classList.add('sdoc-collapsed');
      }
    });
  }

  restoreCollapseState();
  restoreScrollPosition();

  // Preserve scroll position across re-renders
  var scrollContainer = document.querySelector('.sdoc-main') || document.documentElement;
  var scrollTimer = null;
  scrollContainer.addEventListener('scroll', function() {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(function() {
      var state = vscodeApi.getState() || {};
      state.scrollTop = scrollContainer.scrollTop;
      vscodeApi.setState(state);
    }, 100);
  });

  function restoreScrollPosition() {
    var state = vscodeApi.getState();
    if (!state || state.scrollTop == null) return;
    var container = document.querySelector('.sdoc-main') || document.documentElement;
    container.scrollTop = state.scrollTop;
  }

  // Handle messages from the extension host
  window.addEventListener('message', function(e) {
    var msg = e.data;
    if (msg && msg.type === 'scrollToId' && msg.id) {
      var el = document.getElementById(msg.id);
      if (el) el.scrollIntoView({ behavior: 'smooth' });
    }
  });

  // Scroll sync with the editor. After the pixel restore above, so that when
  // an editor is showing the source, its line wins.
  if (window.sdocPreviewSync) {
    previewSync = window.sdocPreviewSync(vscodeApi, ${JSON.stringify(syncOptions || {})}, { folded: saveCollapseState });
  }

})();
`;
}

function buildCollapseCss() {
  return `
  /* Collapsible scope toggles */
  .sdoc-heading:has(.sdoc-toggle) {
    position: relative;
  }

  .sdoc-toggle {
    position: absolute;
    left: -1.4em;
    top: 0;
    bottom: 0;
    width: 1.2em;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.15s;
  }

  .sdoc-toggle::before {
    content: '';
    display: block;
    width: 0.45em;
    height: 0.45em;
    border-right: 2px solid var(--sdoc-muted);
    border-bottom: 2px solid var(--sdoc-muted);
    transition: transform 0.15s;
    transform: rotate(45deg);
    position: absolute;
    top: 0.18em;
    left: 50%;
    margin-left: -0.3em;
  }

  .sdoc-scope:hover > .sdoc-heading > .sdoc-toggle {
    opacity: 1;
  }

  .sdoc-scope.sdoc-collapsed > .sdoc-heading > .sdoc-toggle {
    opacity: 0.6;
  }

  .sdoc-scope.sdoc-collapsed > .sdoc-heading > .sdoc-toggle::before {
    transform: rotate(-45deg);
    margin-left: -0.15em;
  }

  .sdoc-scope.sdoc-collapsed > .sdoc-scope-children {
    display: none;
  }
`;
}

function buildInteractiveCss() {
  return `
  /* Interactive preview styles */
  [data-line] {
    cursor: pointer;
  }

  [data-line]:hover {
    outline: 1px dashed var(--sdoc-border);
    outline-offset: 2px;
  }

${buildCollapseCss()}
`;
}

// The high-contrast layer, which only VS Code has. The dark palette itself comes
// from sdoc.js (DARK_STYLE), keyed on data-sdoc-theme, which buildHtml sets from
// the editor's theme: a high-contrast dark theme is "dark", so these rules only
// adjust it. They set the palette on body and the element rules as
// body.vscode-high-contrast .x, both of which outrank DARK_STYLE. VS Code gives
// a high-contrast light theme both vscode-high-contrast classes, which is why
// the light block follows and overrides the dark one.
function buildDarkModeCss() {
  return `
  /* High contrast dark */
  body.vscode-high-contrast {
    --sdoc-bg: #000000;
    --sdoc-fg: #ffffff;
    --sdoc-muted: #cccccc;
    --sdoc-accent: #f0a050;
    --sdoc-accent-soft: rgba(240, 160, 80, 0.2);
    --sdoc-border: rgba(255, 255, 255, 0.3);
  }

  body.vscode-high-contrast .sdoc-table-th {
    background: rgba(255, 255, 255, 0.1);
  }

  body.vscode-high-contrast .sdoc-table-body tr:nth-child(even) {
    background: rgba(255, 255, 255, 0.05);
  }

  body.vscode-high-contrast .sdoc-table-td {
    border-bottom-color: rgba(255, 255, 255, 0.1);
  }

  body.vscode-high-contrast .sdoc-inline-code {
    background: rgba(255, 255, 255, 0.12);
  }

  body.vscode-high-contrast .sdoc-code {
    background: rgba(255, 255, 255, 0.08);
  }

  body.vscode-high-contrast .sdoc-confidential-notice {
    background: rgba(187, 68, 68, 0.2);
    border-bottom-color: rgba(187, 68, 68, 0.5);
    color: rgba(255, 140, 140, 1);
  }

  body.vscode-high-contrast .sdoc-errors {
    background: rgba(187, 112, 68, 0.25);
    border-color: rgba(187, 112, 68, 0.6);
  }

  /* High contrast light */
  body.vscode-high-contrast-light {
    --sdoc-bg: #ffffff;
    --sdoc-fg: #000000;
    --sdoc-muted: #333333;
    --sdoc-accent: #a04010;
    --sdoc-accent-soft: rgba(160, 64, 16, 0.15);
    --sdoc-border: rgba(0, 0, 0, 0.4);
  }

  body.vscode-high-contrast-light .sdoc-table-th {
    background: rgba(0, 0, 0, 0.1);
  }

  body.vscode-high-contrast-light .sdoc-inline-code {
    background: rgba(0, 0, 0, 0.08);
  }

  body.vscode-high-contrast-light .sdoc-code {
    background: rgba(0, 0, 0, 0.08);
  }
`;
}

async function resolveIncludeSrc(src, docDir) {
  if (/^https?:\/\//i.test(src)) {
    if (includeCache.has(src)) return includeCache.get(src);
    const response = await fetch(src);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    includeCache.set(src, text);
    return text;
  }
  const absPath = path.isAbsolute(src) ? src : path.join(docDir, src);
  return fs.readFileSync(absPath, "utf8");
}

async function buildHtml(document, title, webview) {
  const parsed = parseSdoc(document.getText());
  const metaResult = extractMeta(parsed.nodes);
  const config = loadConfigForDocument(document);
  const metaStyles = resolveMetaStyles(metaResult.meta, document.uri.fsPath);
  recordStylesheets(document.uri.toString(), config, metaStyles);

  const docDir = path.dirname(document.uri.fsPath);
  await resolveIncludes(metaResult.nodes, (src) => resolveIncludeSrc(src, docDir));

  // Validate refs and links for preview indicators
  const refWarnings = validateRefs(metaResult.nodes, {
    resolveFilePath: (href) => hrefPathExists(href, docDir)
  });
  const brokenRefIds = new Set();
  const brokenLinkHrefs = new Set();
  for (const w of refWarnings) {
    if (w.type === "broken-ref") brokenRefIds.add(w.id);
    else if (w.type === "broken-link") brokenLinkHrefs.add(w.href);
  }

  const cssOverride = metaStyles.styleCss ?? loadCss(config.style);
  const cssAppendParts = [];
  if (config.styleAppend && config.styleAppend.length) {
    for (const stylePath of config.styleAppend) {
      const css = loadCss(stylePath);
      if (css) {
        cssAppendParts.push(css);
      }
    }
  }
  if (metaStyles.styleAppendCss) {
    cssAppendParts.push(metaStyles.styleAppendCss);
  }
  cssAppendParts.push(buildInteractiveCss());
  cssAppendParts.push(buildDarkModeCss());

  const isDark = vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark
    || vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;

  let html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    title,
    {
      meta: metaResult.meta,
      config,
      cssOverride: cssOverride || undefined,
      cssAppend: cssAppendParts.join("\n"),
      script: buildWebviewScript({ ...syncSettings(), initialLine: editorTopLine(document) }),
      mermaidTheme: isDark ? "dark" : "neutral",
      // The editor's theme, not the system's: a webview's prefers-color-scheme
      // need not match it. Every theme change re-renders (see
      // onDidChangeActiveColorTheme), so a fixed value is never stale.
      colorScheme: isDark ? "dark" : "light",
      // Live preview keeps every signpost visible — the renderer
      // defaults to hiding most of them for export-style output.
      includeSignposts: true,
      renderOptions: { editable: false, brokenRefIds, brokenLinkHrefs }
    }
  );

  if (webview) {
    html = rewriteLocalImages(html, docDir, webview);
    html = rewriteMermaidScript(html, webview);
    html = rewriteKatexCss(html, webview);
    html = rewriteHighlightScript(html, webview);
  }

  return html;
}

function rewriteLocalImages(html, docDir, webview) {
  return html.replace(/(<img\s[^>]*src=")([^"]+)(")/g, (match, before, src, after) => {
    if (/^https?:\/\//i.test(src) || src.startsWith("data:")) {
      return match;
    }
    const absPath = path.isAbsolute(src) ? src : path.join(docDir, src);
    const fileUri = vscode.Uri.file(absPath);
    const webviewUri = webview.asWebviewUri(fileUri);
    return before + webviewUri.toString() + after;
  });
}

function rewriteMermaidScript(html, webview) {
  const mermaidPath = path.join(__dirname, "..", "vendor", "mermaid.min.js");
  if (!fs.existsSync(mermaidPath)) return html;
  const mermaidUri = webview.asWebviewUri(vscode.Uri.file(mermaidPath));
  return html.replace(
    /https:\/\/cdn\.jsdelivr\.net\/npm\/mermaid@11\/dist\/mermaid\.min\.js/g,
    mermaidUri.toString()
  );
}

function rewriteKatexCss(html, webview) {
  const katexCssPath = path.join(__dirname, "..", "vendor", "katex.min.css");
  if (!fs.existsSync(katexCssPath)) return html;
  const katexCssUri = webview.asWebviewUri(vscode.Uri.file(katexCssPath));
  return html.replace(
    /https:\/\/cdn\.jsdelivr\.net\/npm\/katex@0\.16\/dist\/katex\.min\.css/g,
    katexCssUri.toString()
  );
}

function rewriteHighlightScript(html, webview) {
  const hljsPath = path.join(__dirname, "..", "vendor", "highlight.min.js");
  if (!fs.existsSync(hljsPath)) return html;
  const hljsUri = webview.asWebviewUri(vscode.Uri.file(hljsPath));
  return html.replace(
    /https:\/\/cdn\.jsdelivr\.net\/npm\/@highlightjs\/cdn-assets@11\.11\.1\/highlight\.min\.js/g,
    hljsUri.toString()
  );
}

function updateAllPreviews() {
  for (const key of panels.keys()) {
    vscode.workspace.openTextDocument(vscode.Uri.parse(key)).then(updatePreview, () => {});
  }
}

function loadConfigForDocument(document) {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
  const startDir = document.uri.fsPath ? path.dirname(document.uri.fsPath) : "";
  const rootDir = workspaceFolder ? workspaceFolder.uri.fsPath : path.parse(startDir).root;

  const chain = [];
  let current = startDir;
  while (current) {
    const configPath = path.join(current, CONFIG_FILENAME);
    if (fs.existsSync(configPath)) {
      const parsed = readJson(configPath);
      if (parsed) {
        chain.push({ dir: current, config: parsed });
      }
    }

    if (current === rootDir) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  const merged = { style: null, styleAppend: [], header: "", footer: "" };
  for (const entry of chain.reverse()) {
    mergeConfig(merged, entry.config, entry.dir);
  }
  return merged;
}

function mergeConfig(target, config, baseDir) {
  if (!config || typeof config !== "object") {
    return;
  }
  if (typeof config.style === "string") {
    target.style = resolvePath(baseDir, config.style);
  }

  if (config.styleAppend) {
    const list = Array.isArray(config.styleAppend) ? config.styleAppend : [config.styleAppend];
    for (const item of list) {
      if (typeof item === "string") {
        target.styleAppend.push(resolvePath(baseDir, item));
      }
    }
  }

  if (typeof config.header === "string") {
    target.header = config.header;
  }

  if (typeof config.footer === "string") {
    target.footer = config.footer;
  }
}

function resolveMetaStyles(meta, documentPath) {
  const docDir = documentPath ? path.dirname(documentPath) : "";
  const result = {
    styleCss: null,
    styleAppendCss: null,
    paths: []
  };

  if (meta && meta.stylePath) {
    const stylePath = resolvePath(docDir, meta.stylePath);
    result.paths.push(stylePath);
    result.styleCss = loadCss(stylePath);
  }

  if (meta && meta.styleAppendPath) {
    const styleAppendPath = resolvePath(docDir, meta.styleAppendPath);
    result.paths.push(styleAppendPath);
    result.styleAppendCss = loadCss(styleAppendPath);
  }

  return result;
}

// Note the stylesheets a previewed document reads, for previewStylesChanged.
function recordStylesheets(key, config, metaStyles) {
  if (!panels.has(key)) return;
  const used = new Set(metaStyles.paths);
  if (config.style) used.add(config.style);
  for (const item of config.styleAppend) used.add(item);
  stylesheetsByKey.set(key, used);
  syncOutsideStyleWatchers();
}

function resolvePath(baseDir, target) {
  if (!target) {
    return "";
  }
  if (path.isAbsolute(target)) {
    return target;
  }
  return path.join(baseDir, target);
}

function loadCss(filePath) {
  if (!filePath) {
    return null;
  }
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function readJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function getActivePreviewDocument() {
  const active = allPreviews().find(({ panel }) => panel.active);
  if (active) {
    return vscode.workspace.openTextDocument(vscode.Uri.parse(active.key));
  }
  // Fall back to the active editor if it's an .sdoc file
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.languageId === "sdoc") {
    return Promise.resolve(editor.document);
  }
  return null;
}

function buildCollapseScript() {
  return `
(function() {
  document.addEventListener('click', function(e) {
    if (!e.target.classList.contains('sdoc-toggle')) return;
    e.stopPropagation();
    var scope = e.target.closest('.sdoc-scope');
    if (scope) scope.classList.toggle('sdoc-collapsed');
  });
  document.addEventListener('click', function(e) {
    var btn = e.target.closest('.sdoc-copy-btn');
    if (!btn) return;
    e.stopPropagation();
    e.preventDefault();
    var text = btn.getAttribute('data-copy');
    if (text === null) {
      var wrap = btn.closest('.sdoc-code-wrap');
      if (!wrap) return;
      var code = wrap.querySelector('code');
      if (!code) return;
      text = code.textContent;
    }
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function() {
        btn.textContent = '\\u2713';
        setTimeout(function() { btn.textContent = '\\u29C9'; }, 1500);
      });
    } else {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      btn.textContent = '\\u2713';
      setTimeout(function() { btn.textContent = '\\u29C9'; }, 1500);
    }
  });
})();
`;
}

// HTML/PDF export path. By default the signposts for discovery and for
// editors are hidden, because the recipient of an exported file has already
// been asked to read it and will not edit it; @reading-guide stays. The
// includeSignposts / includeAbout / signposts options are passed through.
// A reserved scope below the top level is exported as an ordinary section,
// content and all; warn instead of dropping it.
// The validateSignposts findings that change what an export contains: a
// reserved scope exported as an ordinary section, or a document whose only
// scope is a signpost, which exports empty.
const EXPORT_WARNING_TYPES = new Set(["reserved-scope-placement", "signpost-root"]);

function warnMisplacedReservedScopes(nodes, document) {
  const misplaced = validateSignposts(nodes).filter((f) => EXPORT_WARNING_TYPES.has(f.type));
  if (misplaced.length === 0) return;
  const first = misplaced[0];
  const more = misplaced.length > 1 ? ` (and ${misplaced.length - 1} more)` : "";
  vscode.window.showWarningMessage(`SDOC: ${path.basename(document.uri.fsPath)}:${first.lineStart}: ${first.message}${more}`);
}

async function buildCleanHtml(document, exportOptions = {}) {
  const parsed = parseSdoc(document.getText());
  warnMisplacedReservedScopes(parsed.nodes, document);
  const metaResult = extractMeta(parsed.nodes);
  const config = loadConfigForDocument(document);
  const metaStyles = resolveMetaStyles(metaResult.meta, document.uri.fsPath);

  const docDir = path.dirname(document.uri.fsPath);
  await resolveIncludes(metaResult.nodes, (src) => resolveIncludeSrc(src, docDir));

  const cssOverride = metaStyles.styleCss ?? loadCss(config.style);
  const cssAppendParts = [];
  if (config.styleAppend && config.styleAppend.length) {
    for (const stylePath of config.styleAppend) {
      const css = loadCss(stylePath);
      if (css) {
        cssAppendParts.push(css);
      }
    }
  }
  if (metaStyles.styleAppendCss) {
    cssAppendParts.push(metaStyles.styleAppendCss);
  }

  const title = path.basename(document.uri.fsPath, ".sdoc");

  cssAppendParts.push(buildCollapseCss());

  const html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    title,
    {
      meta: metaResult.meta,
      config,
      cssOverride: cssOverride || undefined,
      cssAppend: cssAppendParts.join("\n"),
      script: buildCollapseScript(),
      mermaidTheme: "auto",
      includeSignposts: exportOptions.includeSignposts,
      includeAbout: exportOptions.includeAbout,
      signposts: exportOptions.signposts,
      // Follows the reader's system setting unless the caller forces one;
      // exportPdfDoc forces light, since nobody views that HTML on a screen.
      colorScheme: exportOptions.colorScheme
    }
  );

  // Inline local images as data URIs so exports are self-contained. PDF export
  // and Open in Browser render from a temp directory, where relative image
  // paths (e.g. diagrams/foo.svg) no longer resolve; inlining also makes the
  // exported HTML portable.
  return inlineLocalImages(html, docDir);
}

const EXPORT_IMAGE_MIME = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function inlineLocalImages(html, docDir) {
  return html.replace(/(<img\b[^>]*?\bsrc=")([^"]*)(")/gi, (match, pre, src, post) => {
    if (/^(https?:|data:|file:|vscode-)/i.test(src)) return match;
    const decoded = src.replace(/&amp;/g, "&");
    const ext = path.extname(decoded).toLowerCase();
    const mime = EXPORT_IMAGE_MIME[ext];
    if (!mime) return match;
    const abs = path.isAbsolute(decoded) ? decoded : path.join(docDir, decoded);
    let data;
    try {
      data = fs.readFileSync(abs);
    } catch {
      return match;
    }
    return `${pre}data:${mime};base64,${data.toString("base64")}${post}`;
  });
}

async function exportHtml(exportOptions = {}) {
  const docPromise = getActivePreviewDocument();
  if (!docPromise) {
    vscode.window.showInformationMessage("No SDOC document is open.");
    return;
  }

  const document = await docPromise;
  const baseName = path.basename(document.uri.fsPath, ".sdoc") + ".html";
  const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), baseName));

  const target = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { "HTML": ["html"] }
  });

  if (!target) {
    return;
  }

  const html = await buildCleanHtml(document, exportOptions);
  fs.writeFileSync(target.fsPath, html, "utf8");
  vscode.window.showInformationMessage(`Exported: ${path.basename(target.fsPath)}`);
}

async function exportPdfDoc(exportOptions = {}) {
  const docPromise = getActivePreviewDocument();
  if (!docPromise) {
    vscode.window.showInformationMessage("No SDOC document is open.");
    return;
  }

  const document = await docPromise;
  const baseName = path.basename(document.uri.fsPath, ".sdoc") + ".pdf";
  const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), baseName));

  const target = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { "PDF": ["pdf"] }
  });

  if (!target) return;

  // Light, whatever the system setting: Chrome prints with print media, which
  // the dark rules exclude anyway, but a Mermaid diagram is drawn before
  // printing and would keep a dark theme.
  const html = await buildCleanHtml(document, { ...exportOptions, colorScheme: "light" });
  const tmpHtml = path.join(os.tmpdir(), "sdoc-pdf-" + Date.now() + ".html");
  fs.writeFileSync(tmpHtml, html, "utf8");

  try {
    const { exportDocPdf } = require("./slide-pdf");
    await exportDocPdf(tmpHtml, target.fsPath);
    vscode.window.showInformationMessage(`Exported: ${path.basename(target.fsPath)}`);
  } catch (err) {
    vscode.window.showErrorMessage(`PDF export failed: ${err.message}`);
  } finally {
    try { fs.unlinkSync(tmpHtml); } catch {}
  }
}

async function openInBrowser() {
  const docPromise = getActivePreviewDocument();
  if (!docPromise) {
    vscode.window.showInformationMessage("No SDOC document is open.");
    return;
  }

  const document = await docPromise;
  const html = await buildCleanHtml(document);

  const tmpDir = os.tmpdir();
  const baseName = path.basename(document.uri.fsPath, ".sdoc") + ".html";
  const tmpPath = path.join(tmpDir, `sdoc-${baseName}`);
  fs.writeFileSync(tmpPath, html, "utf8");

  vscode.env.openExternal(vscode.Uri.file(tmpPath));
}

// --- Document Server ---

const SITE_EXCLUDE_DIRS = new Set([".git", "node_modules", ".vscode", "_sdoc_site", "web", "out", "__pycache__"]);

function collectSdocFiles(rootDir) {
  const results = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SITE_EXCLUDE_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name));
        }
      } else if (entry.isFile() && entry.name.endsWith(".sdoc")) {
        results.push(path.join(dir, entry.name));
      }
    }
  }
  walk(rootDir);
  return results.sort();
}

function loadConfigChain(filePath, rootDir) {
  const startDir = path.dirname(filePath);
  const chain = [];
  let current = startDir;
  while (current) {
    const configPath = path.join(current, CONFIG_FILENAME);
    if (fs.existsSync(configPath)) {
      const parsed = readJson(configPath);
      if (parsed) {
        chain.push({ dir: current, config: parsed });
      }
    }
    if (current === rootDir) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  const merged = { style: null, styleAppend: [], header: "", footer: "" };
  for (const entry of chain.reverse()) {
    mergeConfig(merged, entry.config, entry.dir);
  }
  return merged;
}

function siteRelPosix(absPath, rootDir) {
  const rel = path.relative(rootDir, absPath);
  if (rel.startsWith("..")) {
    return null;
  }
  return rel.split(path.sep).join("/");
}

// The root's title, or else the first titled top-level scope that is not a
// reserved or :comment scope: a heading-form @meta or signpost written above
// the root is not the document's title.
function extractTitleFromParsed(nodes) {
  const root = getDocumentScope(nodes);
  if (root && root.title) return root.title;
  for (const node of nodes) {
    if (node.type !== "scope" || !node.title || node.scopeType === "comment") continue;
    if (node.id && RESERVED_SCOPE_IDS.has(node.id.toLowerCase())) continue;
    return node.title;
  }
  return "Untitled";
}

function chooseRootDoc(docs) {
  if (!docs.length) {
    return null;
  }
  const preferred = new Set(["index.sdoc", "readme.sdoc"]);
  const candidates = docs.filter((d) => preferred.has(path.basename(d.path).toLowerCase()));
  const pool = candidates.length ? candidates : docs;
  pool.sort((a, b) => {
    const partsA = a.path.split("/").length;
    const partsB = b.path.split("/").length;
    if (partsA !== partsB) {
      return partsA - partsB;
    }
    return a.path.localeCompare(b.path);
  });
  return pool[0].id;
}

async function browseDocsAction() {
  if (activeServer) {
    const pick = await vscode.window.showQuickPick(
      ["Open in Browser", "Stop Server"],
      { placeHolder: `SDOC server running on port ${activeServer.port}` }
    );
    if (pick === "Open in Browser") {
      vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${activeServer.port}`));
    } else if (pick === "Stop Server") {
      stopServer();
      vscode.window.showInformationMessage("SDOC: Document server stopped.");
    }
    return;
  }

  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || !workspaceFolders.length) {
    vscode.window.showErrorMessage("SDOC: Open a workspace folder first.");
    return;
  }

  const workspaceRoot = workspaceFolders[0].uri.fsPath;

  const pick = await vscode.window.showQuickPick(
    ["Entire Workspace", "Choose Folder\u2026"],
    { placeHolder: "Serve documents from which folder?" }
  );
  if (!pick) {
    return;
  }

  let rootDir;
  if (pick === "Entire Workspace") {
    rootDir = workspaceRoot;
  } else {
    const chosen = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(workspaceRoot),
      openLabel: "Select Source Folder"
    });
    if (!chosen || !chosen.length) {
      return;
    }
    rootDir = chosen[0].fsPath;
  }

  const sdocFiles = collectSdocFiles(rootDir);
  if (!sdocFiles.length) {
    vscode.window.showWarningMessage("SDOC: No .sdoc files found.");
    return;
  }

  startServer(rootDir);
}

function startServer(rootDir) {
  const server = http.createServer((req, res) => {
    handleRequest(req, res, rootDir);
  });
  tryListen(server, 4070, 0, rootDir);
}

function tryListen(server, basePort, attempt, rootDir) {
  if (attempt >= 10) {
    vscode.window.showErrorMessage("SDOC: Could not find an available port (tried 4070-4079).");
    return;
  }
  const port = basePort + attempt;
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE") {
      tryListen(server, basePort, attempt + 1, rootDir);
    } else {
      vscode.window.showErrorMessage(`SDOC: Server error: ${err.message}`);
    }
  });
  server.listen(port, () => {
    activeServer = { server, port, rootDir };
    updateStatusBar();
    vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${port}`));
    vscode.window.showInformationMessage(`SDOC: Serving documents on port ${port}`);
  });
}

function stopServer() {
  if (activeServer) {
    activeServer.server.close();
    activeServer = null;
  }
  updateStatusBar();
}

function updateStatusBar() {
  if (activeServer) {
    if (!statusBarItem) {
      statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
      statusBarItem.command = "sdoc.browseDocs";
    }
    statusBarItem.text = `$(globe) SDOC :${activeServer.port}`;
    statusBarItem.tooltip = "SDOC Document Server - Click to manage";
    statusBarItem.show();
  } else {
    if (statusBarItem) {
      statusBarItem.hide();
    }
  }
}

function handleRequest(req, res, rootDir) {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  if (pathname === "/" || pathname === "/index.html") {
    serveFile(res, path.join(__dirname, "site-template", "index.html"), "text/html");
  } else if (pathname === "/viewer.css") {
    serveFile(res, path.join(__dirname, "site-template", "viewer.css"), "text/css");
  } else if (pathname === "/sdoc-web.js") {
    serveSdocWebJs(res);
  } else if (pathname === "/api/manifest") {
    serveManifest(res, rootDir);
  } else if (pathname === "/api/content") {
    serveContent(res, rootDir, parsed.query.path);
  } else {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}

function serveFile(res, filePath, contentType) {
  try {
    const data = fs.readFileSync(filePath);
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  } catch {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Internal server error");
  }
}

function serveSdocWebJs(res) {
  const sdocJsPath = path.join(__dirname, "sdoc.js");
  try {
    let source = fs.readFileSync(sdocJsPath, "utf8");
    source = source.replace("module.exports = {", "window.SDOC = {");
    res.writeHead(200, { "Content-Type": "application/javascript" });
    res.end(source);
  } catch {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Could not read sdoc.js");
  }
}

function serveManifest(res, rootDir) {
  const sdocFiles = collectSdocFiles(rootDir);
  const docs = [];
  const cssPaths = [];

  for (const sdocPath of sdocFiles) {
    let content;
    try {
      content = fs.readFileSync(sdocPath, "utf8");
    } catch {
      continue;
    }

    const parsed = parseSdoc(content);
    const title = extractTitleFromParsed(parsed.nodes);
    const relPath = siteRelPosix(sdocPath, rootDir);
    if (!relPath) {
      continue;
    }

    const config = loadConfigChain(sdocPath, rootDir);
    let styleKey = null;
    const styleAppendKeys = [];

    if (config.style) {
      if (fs.existsSync(config.style)) {
        cssPaths.push(config.style);
        styleKey = siteRelPosix(config.style, rootDir);
      }
    }

    for (const item of config.styleAppend) {
      if (fs.existsSync(item)) {
        cssPaths.push(item);
        const key = siteRelPosix(item, rootDir);
        if (key) {
          styleAppendKeys.push(key);
        }
      }
    }

    const metaResult = extractMeta(parsed.nodes);
    if (metaResult.meta && metaResult.meta.stylePath) {
      const resolved = path.resolve(path.dirname(sdocPath), metaResult.meta.stylePath);
      if (fs.existsSync(resolved)) {
        cssPaths.push(resolved);
      }
    }
    if (metaResult.meta && metaResult.meta.styleAppendPath) {
      const parts = metaResult.meta.styleAppendPath.split(/\n+/).map(p => p.trim()).filter(Boolean);
      for (const metaItem of parts) {
        const resolved = path.resolve(path.dirname(sdocPath), metaItem);
        if (fs.existsSync(resolved)) {
          cssPaths.push(resolved);
        }
      }
    }

    const relDir = path.dirname(relPath);
    docs.push({
      id: relPath,
      path: relPath,
      dir: relDir === "." ? "" : relDir.split(path.sep).join("/"),
      title,
      config: {
        header: config.header || "",
        footer: config.footer || "",
        styleKey,
        styleAppendKeys
      }
    });
  }

  // Build CSS map
  const cssMap = {};
  for (const cssPath of cssPaths) {
    const key = siteRelPosix(cssPath, rootDir);
    if (!key || cssMap[key]) {
      continue;
    }
    try {
      cssMap[key] = fs.readFileSync(cssPath, "utf8");
    } catch {
      // skip
    }
  }

  const rootDocId = chooseRootDoc(docs);

  const manifest = {
    rootDocId,
    docs,
    cssMap
  };

  const json = JSON.stringify(manifest);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(json);
}

function serveContent(res, rootDir, relPath) {
  if (!relPath) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Missing path parameter");
    return;
  }

  // Path traversal protection
  const resolved = path.resolve(rootDir, relPath);
  const normalizedRoot = path.resolve(rootDir);
  if (!resolved.startsWith(normalizedRoot + path.sep) && resolved !== normalizedRoot) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  if (!resolved.endsWith(".sdoc")) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  try {
    const content = fs.readFileSync(resolved, "utf8");
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(content);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("File not found");
  }
}

module.exports = {
  activate,
  deactivate
};
