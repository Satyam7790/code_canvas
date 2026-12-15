# CodeCanvas
Add screenshots to your code, right where they belong.

CodeCanvas lets you insert screenshots into your Python workflow and view them between code sections in a live VS Code preview. Keep coding normally without switching to Jupyter.

CodeCanvas keeps Python source in ordinary `.py` files and stores screenshots as project files. Each image is anchored by a valid Python comment such as `# <codecanvas:image id="abc123" />`. The VS Code preview renders those anchors as image blocks alongside highlighted code. GitHub's native Python viewer does not render these comments; generate the static viewer for GitHub Pages instead.

## Install and run

1. Open this folder in VS Code.
2. Press **F5** (or choose **Run → Start Debugging**) to launch the Extension Development Host.
3. Open a Python file in the host window.
4. Run **CodeCanvas: Insert Image** from the Command Palette or use **Ctrl+Alt+I** / **Cmd+Option+I**.
5. Choose an image file, or select **Paste or drop image…** to open the preview. Focus the preview and paste an image copied to the clipboard, or drag an image onto it.
6. Run **CodeCanvas: Open Preview** at any time. Code edits refresh the preview; clicking an image jumps to its marker.

The extension stores images in `.codecanvas/images/` and descriptions, paths, and display widths in `.codecanvas/metadata.json`. Commit both the Python file and the `.codecanvas` directory. The source file remains ordinary executable Python; markers are comments.

## Commands

- **CodeCanvas: Insert Image** — choose a local image or paste/drop through the preview.
- **CodeCanvas: Open Preview** — open the synchronized reader beside the source.
- **CodeCanvas: Toggle Preview** — show or close the preview.
- **CodeCanvas: Replace Image** — replace an image referenced by the current marker or choose one from the file.
- **CodeCanvas: Remove Image** — remove a selected image marker and its metadata.
- **CodeCanvas: Generate GitHub Viewer** — generate a self-contained static HTML reader and local image assets.

The preview controls let you adjust image width, collapse/expand, replace, describe, copy the project-relative path, open the original image, or delete the image and marker. Deletion asks for confirmation and keeps the asset when another Python file refers to the same ID.

## Clipboard and file drops

VS Code's extension-host clipboard API exposes text, not image pixels. CodeCanvas therefore captures pasted image data inside its Webview using the browser `paste` event and FileReader; native file selection remains available as a reliable alternative. The Webview also accepts dropped image files. Supported formats are PNG, JPG/JPEG, GIF, and WebP. Individual image size is limited to 30 MB.

## GitHub Pages

1. Open a Python source file and run **CodeCanvas: Generate GitHub Viewer**.
2. The default output is `docs/codecanvas/index.html` plus `docs/codecanvas/assets/`. Change `codecanvas.githubOutputDirectory` in Settings to use a different workspace-relative location.
3. Commit and push the generated HTML and assets along with `.codecanvas` and the source.
4. In the GitHub repository, open **Settings → Pages**. Under **Build and deployment**, choose **Deploy from a branch**, select the branch containing the generated files, and set the folder to **/docs**. Save, then share the Pages URL ending in `/codecanvas/`.

The generated viewer has responsive styling, a light/dark color scheme, and no external runtime dependencies. It does not modify the Python source. The project uses a small built-in Python tokenizer for readable syntax colors; VS Code's preview uses the same dependency-free highlighting approach.

## Package as VSIX

With Node.js and npm available, install dependencies and run `npm run package`. The command creates a `.vsix` file that can be installed with **Extensions: Install from VSIX…**. If `vsce` is already available globally, `vsce package` also works.

## Sample

Open [sample/number_theory.py](sample/number_theory.py) as a small executable example. Use **CodeCanvas: Insert Image** in the development host to add an anchor and its real image asset.
