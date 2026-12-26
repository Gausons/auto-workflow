import { builtinModules } from 'node:module';
import { chmod, copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const outDir = path.join(root, 'packages/device-agent/dist');
const runtimeDependencies = ['@agentclientprotocol/sdk', 'undici'];
await build({
  configFile: false, root, publicDir: false,
  ssr: { noExternal: [/^@auto-workflow\//], external: runtimeDependencies },
  build: {
    ssr: path.join(root, 'packages/device-agent/src/cli.ts'), target: 'node22',
    outDir, emptyOutDir: true, minify: false, sourcemap: false,
    rollupOptions: {
      external: [...builtinModules, ...builtinModules.map(name => `node:${name}`), ...runtimeDependencies],
      output: { format: 'es', entryFileNames: 'agent.mjs', banner: '#!/usr/bin/env node' }
    }
  }
});
await copyFile(path.join(root, 'LICENSE'), path.join(outDir, 'LICENSE'));
await copyFile(path.join(root, 'src/windowCapture.swift'), path.join(outDir, 'windowCapture.swift'));
await chmod(path.join(outDir, 'agent.mjs'), 0o755);
