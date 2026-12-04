import { build } from 'esbuild';
import { cpSync, mkdirSync, existsSync, readdirSync, statSync } from 'fs';
import { dirname, join } from 'path';

const outfile = 'dist/_worker.js';
const dir = dirname(outfile);
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  outfile,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
  allowOverwrite: true,
});

const publicDir = 'public';
if (existsSync(publicDir)) {
  const files = readdirSync(publicDir);
  for (const f of files) {
    const source = join(publicDir, f);
    // vendor 是目录，用递归复制；文件仍需逐个复制，避免把整个 public 覆盖进来。
    cpSync(source, join(dir, f), { recursive: statSync(source).isDirectory(), force: true });
  }
  cpSync(join(publicDir, 'index.html'), join(dir, 'manage.html'), { force: true });
}

console.log('Build complete: dist/_worker.js + static assets');
