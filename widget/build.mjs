import { build } from 'esbuild';
await build({ entryPoints: ['src/widget.js'], bundle: true, format: 'iife', outfile: 'dist/widget.js', target: ['chrome120', 'edge120', 'firefox115', 'safari16'], sourcemap: true });
await build({ entryPoints: ['src/editor.js'], bundle: true, format: 'esm', outfile: 'dist/editor.js', target: ['chrome120', 'edge120', 'firefox115', 'safari16'], sourcemap: true });
// Page edits load content.js only when a stored edit mode needs it. It imports editor.js at runtime for dialogs and page renders.
await build({ entryPoints: ['src/content.js'], bundle: true, format: 'esm', outfile: 'dist/content.js', target: ['chrome120', 'edge120', 'firefox115', 'safari16'], sourcemap: true });
