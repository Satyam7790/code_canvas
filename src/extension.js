const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const MARKER = /^\s*#\s*<codecanvas:image\s+id="([a-zA-Z0-9_-]+)"\s*\/>\s*$/;
let panel;
let panelDoc;
let panelReady = false;
let renderSeq = 0;
let disposables = [];

function rootFor(uri) {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  return folder ? folder.uri.fsPath : path.dirname(uri.fsPath);
}
function dataPaths(root) {
  return { dir: path.join(root, '.codecanvas'), images: path.join(root, '.codecanvas', 'images'), meta: path.join(root, '.codecanvas', 'metadata.json') };
}
async function readMetadata(root) {
  const p = dataPaths(root);
  try {
    const json = JSON.parse(await fs.readFile(p.meta, 'utf8'));
    if (!json || !json.images || typeof json.images !== 'object' || Array.isArray(json.images)) throw new Error('metadata.json must contain an images object.');
    return json;
  } catch (err) {
    if (err.code === 'ENOENT') return { version: 1, images: {} };
    throw new Error(`Could not read .codecanvas/metadata.json: ${err.message}`);
  }
}
async function saveMetadata(root, meta) {
  const p = dataPaths(root);
  await fs.mkdir(p.images, { recursive: true });
  await fs.writeFile(p.meta, JSON.stringify({ version: 1, images: meta.images }, null, 2) + '\n', 'utf8');
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function nonce() { return crypto.randomBytes(16).toString('base64'); }
function markerFor(id) { return `# <codecanvas:image id="${id}" />`; }
function activePythonEditor() {
  const e = vscode.window.activeTextEditor;
  if (!e || e.document.languageId !== 'python' || e.document.uri.scheme !== 'file') {
    vscode.window.showWarningMessage('CodeCanvas works with a saved Python file in a workspace.');
    return undefined;
  }
  return e;
}

async function addImage(editor, bytes, name, mime) {
  if (!editor || editor.document.isClosed) return;
  const ext = path.extname(name || '').toLowerCase();
  const signature = bytes && bytes.length >= 12 ? (bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? '.png'
    : bytes.subarray(0,3).equals(Buffer.from([255,216,255])) ? '.jpg'
    : bytes.subarray(0,6).toString('ascii').match(/^GIF8[79]a$/) ? '.gif'
    : bytes.subarray(0,4).toString('ascii')==='RIFF' && bytes.subarray(8,12).toString('ascii')==='WEBP' ? '.webp' : '') : '';
  const finalExt = signature;
  if (!finalExt || !bytes || !bytes.length) throw new Error('Choose a PNG, JPG, JPEG, GIF, or WebP image.');
  if(bytes.length>30*1024*1024) throw new Error('Image exceeds the 30 MB limit.');
  const root = rootFor(editor.document.uri), p = dataPaths(root), meta = await readMetadata(root);
  await fs.mkdir(p.images, { recursive: true });
  let id = crypto.randomBytes(8).toString('hex');
  while (meta.images[id]) id = crypto.randomBytes(8).toString('hex');
  const file = `${id}${finalExt}`;
  await fs.writeFile(path.join(p.images, file), bytes, { flag: 'wx' });
  const rel = `.codecanvas/images/${file}`;
  meta.images[id] = { path: rel, description: '', width: vscode.workspace.getConfiguration('codecanvas').get('defaultImageWidth', 900) };
  try { await saveMetadata(root, meta); }
  catch(err) { await fs.rm(path.join(p.images,file),{force:true}); throw err; }
  const pos = editor.selection.active;
  const prefix = pos.character === 0 ? '' : '\n';
  let inserted = false;
  try {
    inserted = await editor.edit(b => b.insert(pos, `${prefix}${markerFor(id)}\n`), { undoStopBefore: true, undoStopAfter: true });
    if (!inserted) throw new Error('VS Code could not insert the image marker. The image file was not kept.');
  } catch (err) {
    await fs.rm(path.join(p.images, file), { force: true });
    delete meta.images[id];
    await saveMetadata(root, meta);
    throw err;
  }
  const saved = await editor.document.save();
  if (!saved) vscode.window.showWarningMessage('The image and marker were inserted, but the Python file is still unsaved. Save it to keep the marker.');
  refreshPanel(editor.document);
}

async function pickImage(editor) {
  const picks = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { Images: ['png','jpg','jpeg','gif','webp'] }, title: 'Choose an image for CodeCanvas' });
  if (!picks || !picks[0]) return;
  const file = picks[0].fsPath;
  await addImage(editor, await fs.readFile(file), file, mimeFromExt(path.extname(file).toLowerCase()));
}
function mimeFromExt(ext) { return ({ '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp' })[ext] || ''; }

function currentMarker(editor) {
  const line = editor.document.lineAt(editor.selection.active.line);
  const m = line.text.match(MARKER);
  if (m) return { id: m[1], line: line.lineNumber };
  const text = editor.document.getText();
  for (let i = 0; i < editor.document.lineCount; i++) {
    const found = editor.document.lineAt(i).text.match(MARKER);
    if (found && editor.selection.active.line === i) return { id: found[1], line: i };
  }
  return undefined;
}
async function findMarkerAndMeta(editor) {
  let m = currentMarker(editor);
  const meta = await readMetadata(rootFor(editor.document.uri));
  if (!m) {
    const ids = [...editor.document.getText().matchAll(/#\s*<codecanvas:image\s+id="([\w-]+)"\s*\/>/g)].map(x=>x[1]);
    if (!ids.length) { vscode.window.showInformationMessage('No CodeCanvas images in this file.'); return; }
    const choice = await vscode.window.showQuickPick(ids.map(id=>({label:id, description:meta.images[id]?.description || meta.images[id]?.path || 'Missing metadata'})), {placeHolder:'Choose an image marker'});
    if (!choice) return;
    const re = new RegExp(`#\\s*<codecanvas:image\\s+id="${choice.label}"\\s*\\/>`);
    for (let i=0;i<editor.document.lineCount;i++) if (re.test(editor.document.lineAt(i).text)) { m={id:choice.label,line:i}; break; }
  }
  return m && { ...m, meta, root: rootFor(editor.document.uri) };
}

function ensurePanel(editor) {
  if (panel) { panel.reveal(vscode.ViewColumn.Beside, true); panelDoc = editor.document; refreshPanel(editor.document); return panel; }
  panelDoc = editor.document;
  panel = vscode.window.createWebviewPanel('codecanvas.preview', 'CodeCanvas Preview', vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [...new Set([rootFor(editor.document.uri), ...(vscode.workspace.workspaceFolders || []).map(f=>f.uri.fsPath)])].map(p=>vscode.Uri.file(p))
  });
  panelReady = false;
  panel.onDidDispose(() => { panel = undefined; panelDoc = undefined; panelReady = false; }, null, disposables);
  panel.webview.onDidReceiveMessage(msg => onPanelMessage(msg), null, disposables);
  refreshPanel(editor.document);
  return panel;
}

async function buildView(editor) {
  const doc = editor.document, root = rootFor(doc.uri), meta = await readMetadata(root);
  const p = dataPaths(root), lines = doc.getText().split(/\r?\n/);
  const parts = [];
  let code = [], start = 0;
  const flush = () => { if (!code.length) return; parts.push({ type:'code', start, end:start+code.length-1, text:code.join('\n') }); code=[]; };
  for (let i=0;i<lines.length;i++) {
    const m = lines[i].match(MARKER);
    if (!m) { if (!code.length) start=i; code.push(lines[i]); continue; }
    flush();
    const id=m[1], entry=meta.images[id];
    let src='', missing=true;
    if (entry && typeof entry.path === 'string') {
      const absolute=path.resolve(root,entry.path);
      if (absolute.startsWith(root + path.sep)) {
        try { await fs.access(absolute); src=panel.webview.asWebviewUri(vscode.Uri.file(absolute)).toString(); missing=false; } catch {}
      }
    }
    parts.push({ type:'image', id, line:i, src, missing, description:entry?.description || '', width:Math.min(2400,Math.max(240,Number(entry?.width)||900)), path:entry?.path || '' });
  }
  flush();
  return { uri:doc.uri.toString(), fileName:path.basename(doc.fileName), text:doc.getText(), parts, cursor:editor.selection.active.line, scroll:editor.visibleRanges[0]?.start.line || 0 };
}
async function refreshPanel(doc) {
  if (!panel || !doc || doc.languageId !== 'python' || doc.uri.scheme !== 'file') return;
  panelDoc=doc;
  const seq=++renderSeq;
  try { const payload=await buildView(vscode.window.activeTextEditor?.document.uri.toString()===doc.uri.toString()?vscode.window.activeTextEditor:{document:doc,selection:{active:new vscode.Position(0,0)},visibleRanges:[]});
    if(seq!==renderSeq || !panel) return;
    if(panelReady) panel.webview.postMessage({type:'render',fileName:payload.fileName,markup:contentMarkup(payload)});
    else panel.webview.html = webviewHtml(panel.webview, payload);
  } catch (err) { vscode.window.showErrorMessage(`CodeCanvas preview failed: ${err.message}`); }
}

function contentMarkup(data) {
  const body=data.parts.map(part=>part.type==='code'
    ? `<section class="code" data-start="${part.start}" data-end="${part.end}"><div class="gutter">${Array.from({length:Math.max(1,part.end-part.start+1)},(_,i)=>`<span>${part.start+i+1}</span>`).join('')}</div><pre><code>${highlight(part.text)}</code></pre></section>`
    : `<section class="visual" data-line="${part.line}" data-id="${esc(part.id)}"><div class="tools"><span class="tag">${esc(part.description||'Image')}</span><button data-action="width" title="Adjust width">Width</button><button data-action="collapse" title="Expand or collapse">Collapse</button><button data-action="replace" title="Replace image">Replace</button><button data-action="description" title="Edit description">Describe</button><button data-action="copy" title="Copy image path">Copy path</button><button data-action="open" title="Open original image">Open</button><button data-action="delete" title="Remove image">Delete</button></div>${part.missing?'<div class="missing">Image asset is missing. Restore it under .codecanvas/images or remove this marker.</div>':`<img width="${part.width}" src="${esc(part.src)}" alt="${esc(part.description||'CodeCanvas image')}"/>`}</section>`).join('');
  return body || '<div class="code"><pre>Empty file</pre></div>';
}
function webviewHtml(webview, data) {
  const n=nonce();
  const html=`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src 'nonce-${n}'; script-src 'nonce-${n}';"><meta name="viewport" content="width=device-width,initial-scale=1"><style nonce="${n}">
    :root{color-scheme:light dark}body{padding:18px 22px;color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);font:13px var(--vscode-editor-font-family,monospace);line-height:1.55}.head{position:sticky;top:0;background:var(--vscode-editor-background);padding:4px 0 12px;z-index:2;border-bottom:1px solid var(--vscode-panel-border);margin-bottom:14px}.head strong{font:600 13px var(--vscode-font-family)}.drop{float:right;color:var(--vscode-descriptionForeground);font:12px var(--vscode-font-family)}.code{display:flex;margin:0 0 8px;overflow:auto}.gutter{display:flex;flex-direction:column;text-align:right;color:var(--vscode-editorLineNumber-foreground);user-select:none;padding:0 12px 0 0;min-width:28px}.gutter span{height:1.55em}pre{margin:0;white-space:pre;tab-size:4}code{font:inherit}.kw{color:var(--vscode-symbolIcon-keywordForeground,#c586c0)}.str{color:var(--vscode-debugTokenExpression-string,#ce9178)}.num{color:var(--vscode-debugTokenExpression-number,#b5cea8)}.comment{color:var(--vscode-descriptionForeground)}.visual{border-top:1px solid var(--vscode-panel-border);border-bottom:1px solid var(--vscode-panel-border);padding:10px 0 18px;margin:8px 0 16px}.tools{display:flex;gap:5px;align-items:center;margin-bottom:8px;font:12px var(--vscode-font-family);flex-wrap:wrap}.tag{margin-right:auto;color:var(--vscode-descriptionForeground)}button{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border:0;border-radius:3px;padding:4px 7px;cursor:pointer}button:hover{background:var(--vscode-button-secondaryHoverBackground)}img{display:block;width:auto;height:auto;max-width:100%;max-height:80vh;object-fit:contain;border-radius:3px}.missing{padding:18px;border:1px dashed var(--vscode-editorWarning-foreground);color:var(--vscode-editorWarning-foreground)}body.dragging{outline:2px dashed var(--vscode-focusBorder);outline-offset:-8px}
    </style></head><body><div class="head"><strong>CodeCanvas</strong> <span id="filename">${esc(data.fileName)}</span><span class="drop">Paste or drop an image here to insert</span></div><main id="content">${contentMarkup(data)}</main><script nonce="${n}">
    const vscode=acquireVsCodeApi();document.addEventListener('click',e=>{const b=e.target.closest('button');if(b){const box=b.closest('.visual');vscode.postMessage({type:'action',action:b.dataset.action,id:box.dataset.id,line:Number(box.dataset.line)});return;}const box=e.target.closest('.visual');if(box)vscode.postMessage({type:'reveal',line:Number(box.dataset.line)});});document.addEventListener('paste',e=>{const item=[...(e.clipboardData?.items||[])].find(i=>i.type.startsWith('image/'));if(!item)return;const f=item.getAsFile();const r=new FileReader();r.onload=()=>vscode.postMessage({type:'image',name:f.name||'clipboard.png',mime:f.type,data:String(r.result).split(',')[1]});r.readAsDataURL(f);e.preventDefault();});document.addEventListener('dragover',e=>{e.preventDefault();document.body.classList.add('dragging')});document.addEventListener('dragleave',()=>document.body.classList.remove('dragging'));document.addEventListener('drop',e=>{e.preventDefault();document.body.classList.remove('dragging');for(const f of e.dataTransfer.files){if(f.type.startsWith('image/')){const r=new FileReader();r.onload=()=>vscode.postMessage({type:'image',name:f.name,mime:f.type,data:String(r.result).split(',')[1]});r.readAsDataURL(f);break;}}});vscode.postMessage({type:'ready'});
    </script><script nonce="${n}">window.addEventListener('message',e=>{const m=e.data;if(m?.type==='render'){document.getElementById('content').innerHTML=m.markup;document.getElementById('filename').textContent=m.fileName;}if(m?.type==='toggle'){const box=[...document.querySelectorAll('.visual')].find(x=>x.dataset.id===m.id);if(box){const img=box.querySelector('img');if(img)img.hidden=!img.hidden;}}if(m?.type==='cursor'){const blocks=[...document.querySelectorAll('.code,.visual')];const target=blocks.find(b=>{const a=Number(b.dataset.start??b.dataset.line),z=Number(b.dataset.end??b.dataset.line);return m.line>=a&&m.line<=z;});if(target)target.scrollIntoView({block:'nearest',behavior:'smooth'});}});</script></body></html>`;
  return html;
}
function highlight(text) {
  const tokens = /(#[^\n]*|\b(?:False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield)\b|(?:\b\d+(?:\.\d+)?\b)|(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))/g;
  let out='', last=0, m;
  while((m=tokens.exec(text))){out+=esc(text.slice(last,m.index));const t=m[0];const cls=t[0]==='#'?'comment':/^['"]/.test(t)?'str':/^\d/.test(t)?'num':'kw';out+=`<span class="${cls}">${esc(t)}</span>`;last=m.index+t.length;}
  return out+esc(text.slice(last));
}

async function onPanelMessage(msg) {
  if (!msg || typeof msg.type!=='string') return;
  if(msg.type==='ready'){panelReady=true;return;}
  const editor=vscode.window.visibleTextEditors.find(e=>e.document.uri.toString()===panelDoc?.uri.toString()) || vscode.window.activeTextEditor;
  if (msg.type==='image') {
    if (!editor || typeof msg.data!=='string' || msg.data.length>40_000_000) { vscode.window.showErrorMessage('Image is missing or too large (maximum 30 MB).'); return; }
    try { const bytes=Buffer.from(msg.data,'base64'); if(bytes.length>30*1024*1024) throw new Error('Image exceeds the 30 MB limit.'); await addImage(editor,bytes,typeof msg.name==='string'?msg.name:'clipboard.png',msg.mime); vscode.window.showInformationMessage('Image added to CodeCanvas.'); }
    catch(err){vscode.window.showErrorMessage(err.message);}
    return;
  }
  if (msg.type==='reveal' && editor && Number.isInteger(msg.line)) { const pos=new vscode.Position(Math.min(msg.line,editor.document.lineCount-1),0); editor.selection=new vscode.Selection(pos,pos); editor.revealRange(new vscode.Range(pos,pos),vscode.TextEditorRevealType.InCenter); return; }
  if (msg.type==='action' && editor && typeof msg.id==='string') await imageAction(editor,msg.action,msg.id,msg.line);
}
async function imageAction(editor, action, id, line) {
  const root=rootFor(editor.document.uri), meta=await readMetadata(root), entry=meta.images[id];
  if (action==='delete') { await removeImage(editor,id,line); return; }
  if (!entry) { vscode.window.showWarningMessage('CodeCanvas metadata for this image is missing.'); return; }
  if (action==='width') { const s=await vscode.window.showInputBox({prompt:'Maximum display width in pixels (240–2400)',value:String(entry.width||900),validateInput:v=>/^\d+$/.test(v)&&+v>=240&&+v<=2400?'':'Enter a number from 240 to 2400.'}); if(s){entry.width=+s;await saveMetadata(root,meta);refreshPanel(editor.document);} }
  if (action==='description') { const s=await vscode.window.showInputBox({prompt:'Image description',value:entry.description||''}); if(s!==undefined){entry.description=s;await saveMetadata(root,meta);refreshPanel(editor.document);} }
  if (action==='replace') { const f=await vscode.window.showOpenDialog({canSelectMany:false,filters:{Images:['png','jpg','jpeg','gif','webp']}});if(f?.[0]){const ext=path.extname(f[0].fsPath).toLowerCase();if(!IMAGE_EXT.has(ext))return vscode.window.showErrorMessage('Unsupported image format.');const old=path.resolve(root,entry.path);const newFile=`${id}${ext}`,newRel=`.codecanvas/images/${newFile}`;await fs.copyFile(f[0].fsPath,path.join(dataPaths(root).images,newFile));entry.path=newRel;await saveMetadata(root,meta);if(old!==path.join(dataPaths(root).images,newFile))await deleteIfUnreferenced(root,editor.document.uri.fsPath,id,old);refreshPanel(editor.document);} }
  if (action==='copy') { await vscode.env.clipboard.writeText(entry.path);vscode.window.showInformationMessage('Image path copied.'); }
  if (action==='open') { const f=path.resolve(root,entry.path);try{await vscode.env.openExternal(vscode.Uri.file(f));}catch{await vscode.commands.executeCommand('vscode.open',vscode.Uri.file(f));} }
  if (action==='collapse') { panel?.webview.postMessage({type:'toggle',id}); /* state handled by browser class below */ }
}

async function countReferences(root, exceptUri, id) {
  const files=await vscode.workspace.findFiles('**/*.py','**/{.git,node_modules,.venv,venv}/**',5000);
  let count=0;
  for(const uri of files){if(uri.fsPath===exceptUri)continue;try{const content=await fs.readFile(uri.fsPath,'utf8');count+=(content.match(new RegExp(`#\\s*<codecanvas:image\\s+id="${id}"\\s*\\/>`,'g'))||[]).length;}catch{}}
  return count;
}
async function deleteIfUnreferenced(root, exceptUri, id, absPath) { if(await countReferences(root,exceptUri,id)===0) await fs.rm(absPath,{force:true}); }
async function removeImage(editor,id,line) {
  const confirmation=await vscode.window.showWarningMessage(`Remove image ${id} and its marker?`,{modal:true},'Remove');if(confirmation!=='Remove')return;
  const range=editor.document.lineAt(line).rangeIncludingLineBreak;
  await editor.edit(b=>b.delete(range));await editor.document.save();
  const root=rootFor(editor.document.uri),meta=await readMetadata(root),entry=meta.images[id];
  const sameFile=(editor.document.getText().match(new RegExp(`#\\s*<codecanvas:image\\s+id="${id}"\\s*\\/>`,'g'))||[]).length;
  if(sameFile===0 && await countReferences(root,editor.document.uri.fsPath,id)===0){delete meta.images[id];await saveMetadata(root,meta);if(entry?.path)await fs.rm(path.resolve(root,entry.path),{force:true});}
  refreshPanel(editor.document);
}

async function generateViewer(editor) {
  const root=rootFor(editor.document.uri), meta=await readMetadata(root), outRel=vscode.workspace.getConfiguration('codecanvas').get('githubOutputDirectory','docs/codecanvas');
  const out=path.resolve(root,outRel);if(!out.startsWith(root+path.sep))throw new Error('Output directory must be inside the workspace.');
  const assetDir=path.join(out,'assets');await fs.mkdir(assetDir,{recursive:true});
  const lines=editor.document.getText().split(/\r?\n/),chunks=[];let code=[],start=0;
  const flush=()=>{if(code.length){chunks.push(`<section class="code"><aside>${code.map((_,i)=>`<span>${start+i+1}</span>`).join('')}</aside><pre><code>${highlight(code.join('\n'))}</code></pre></section>`);code=[];}};
  for(let i=0;i<lines.length;i++){
    const m=lines[i].match(MARKER);if(!m){if(!code.length)start=i;code.push(lines[i]);continue;}flush();const id=m[1],e=meta.images[id];
    if(e?.path){const source=path.resolve(root,e.path);if(source.startsWith(root+path.sep)){try{const ext=path.extname(source).toLowerCase();if(IMAGE_EXT.has(ext)){const dest=path.join(assetDir,`${id}${ext}`);await fs.copyFile(source,dest);chunks.push(`<figure><img src="assets/${id}${ext}" alt="${esc(e.description||'CodeCanvas image')}"><figcaption>${esc(e.description||'')}</figcaption></figure>`);continue;}}catch{}}}
    chunks.push(`<figure class="missing">Image ${esc(id)} is missing</figure>`);
  }
  flush();
  const html=`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(path.basename(editor.document.fileName))} · CodeCanvas</title><style>
  :root{font:14px/1.65 ui-monospace,SFMono-Regular,Menlo,monospace;color:#24292f;background:#fff;--border:#d0d7de;--muted:#656d76;--code:#f6f8fa;--keyword:#8250df;--string:#0a3069;--number:#0550ae}html[data-theme="dark"]{color:#e6edf3;background:#0d1117;--border:#30363d;--muted:#8b949e;--code:#161b22;--keyword:#d2a8ff;--string:#a5d6ff;--number:#79c0ff}html[data-theme="light"]{color:#24292f;background:#fff;--border:#d0d7de;--muted:#656d76;--code:#f6f8fa;--keyword:#8250df;--string:#0a3069;--number:#0550ae}@media(prefers-color-scheme:dark){:root:not([data-theme]){color:#e6edf3;background:#0d1117;--border:#30363d;--muted:#8b949e;--code:#161b22;--keyword:#d2a8ff;--string:#a5d6ff;--number:#79c0ff}}body{max-width:1040px;margin:0 auto;padding:28px 24px}header{display:flex;justify-content:space-between;align-items:center;font:14px system-ui,sans-serif;border-bottom:1px solid var(--border);padding-bottom:14px;margin-bottom:18px}button{font:inherit;padding:6px 10px;border:1px solid var(--border);background:var(--code);border-radius:6px;cursor:pointer}.code{display:flex;overflow:auto;margin:0 0 10px}.code aside{display:flex;flex-direction:column;text-align:right;padding-right:14px;color:var(--muted);user-select:none}.code pre{margin:0;white-space:pre;tab-size:4}figure{margin:18px 0 24px;padding:12px 0 18px;border-top:1px solid var(--border);border-bottom:1px solid var(--border)}figure img{display:block;width:auto;height:auto;max-width:100%;max-height:80vh;margin:0 auto}figcaption{color:var(--muted);font:13px system-ui,sans-serif;margin-top:8px}.missing{color:#9a6700}.kw{color:var(--keyword)}.str{color:var(--string)}.num{color:var(--number)}.comment{color:var(--muted)}@media(max-width:600px){body{padding:16px 10px}header{align-items:flex-start;gap:10px}}
  </style></head><body><header><strong>CodeCanvas · ${esc(path.basename(editor.document.fileName))}</strong><button>Theme</button></header>${chunks.join('')}<script>const b=document.querySelector('header button');b.onclick=()=>{const d=document.documentElement;const current=d.dataset.theme||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');d.dataset.theme=current==='dark'?'light':'dark';d.style.colorScheme=d.dataset.theme}</script></body></html>`;
  await fs.writeFile(path.join(out,'index.html'),html,'utf8');
  vscode.window.showInformationMessage(`GitHub viewer generated at ${path.relative(root,path.join(out,'index.html'))}.`);
}

function activate(context) {
  const register=(id,fn)=>context.subscriptions.push(vscode.commands.registerCommand(id,fn));
  register('codecanvas.insertImage',async()=>{const e=activePythonEditor();if(!e)return;const choice=await vscode.window.showQuickPick([{label:'Choose image file…'},{label:'Paste or drop image…',description:'Open the preview and paste with Ctrl/Cmd+V'}],{placeHolder:'Insert a CodeCanvas image'});if(!choice)return;if(choice.label.startsWith('Choose')){try{await pickImage(e);}catch(err){vscode.window.showErrorMessage(err.message);}}else ensurePanel(e);});
  register('codecanvas.openPreview',()=>{const e=activePythonEditor();if(e)ensurePanel(e);});
  register('codecanvas.togglePreview',()=>{if(panel){panel.dispose();panel=undefined;}else{const e=activePythonEditor();if(e)ensurePanel(e);}});
  register('codecanvas.replaceImage',async()=>{const e=activePythonEditor();if(!e)return;const m=await findMarkerAndMeta(e);if(m)await imageAction(e,'replace',m.id,m.line);});
  register('codecanvas.removeImage',async()=>{const e=activePythonEditor();if(!e)return;const m=await findMarkerAndMeta(e);if(m)await removeImage(e,m.id,m.line);});
  register('codecanvas.generateGitHubViewer',async()=>{const e=activePythonEditor();if(e)try{await generateViewer(e);}catch(err){vscode.window.showErrorMessage(`Could not generate viewer: ${err.message}`);}});
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(e=>{if(panel&&e?.document.languageId==='python'&&e.document.uri.scheme==='file'){panelDoc=e.document;refreshPanel(e.document);}}));
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e=>{if(panel&&e.document.uri.toString()===panelDoc?.uri.toString())refreshPanel(e.document);}));
  context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(e=>{if(panel&&e.textEditor.document.uri.toString()===panelDoc?.uri.toString())panel.webview.postMessage({type:'cursor',line:e.selections[0]?.active.line||0});}));
}
function deactivate(){for(const d of disposables)d.dispose();panel?.dispose();}
module.exports={activate,deactivate};
