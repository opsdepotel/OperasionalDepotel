import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

function createBuildVersion(): string {
  const commitSha = (
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.GIT_COMMIT_SHA ||
    ''
  ).slice(0, 8);
  const stamp = Date.now().toString(36);
  return commitSha ? `${commitSha}-${stamp}` : `v-${stamp}`;
}

function appVersionManifestPlugin(buildVersion: string): Plugin {
  const payload = JSON.stringify({
    version: buildVersion,
    builtAt: new Date().toISOString(),
  });

  return {
    name: 'dioms-app-version-manifest',
    configureServer(server) {
      server.middlewares.use('/version.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.end(payload);
      });
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: payload,
      });
    },
  };
}

/**
 * Rewrites static named imports from `lucide-react` inside `src/` into direct
 * per-icon module imports during production builds. This prevents Rollup from
 * loading and parsing all 1,644 unused icon files from the barrel export.
 */
function lucideDirectImportPlugin(): Plugin {
  let iconMap: Map<string, string> | null = null;

  const getIconMap = (): Map<string, string> => {
    if (iconMap) return iconMap;
    const map = new Map<string, string>();
    try {
      const barrelPath = path.resolve(
        __dirname,
        'node_modules/lucide-react/dist/esm/lucide-react.js'
      );
      if (fs.existsSync(barrelPath)) {
        const content = fs.readFileSync(barrelPath, 'utf-8');
        const exportLineRegex =
          /export\s*\{([^}]+)\}\s*from\s*['"]\.\/icons\/([^'"]+)['"]/g;
        let match: RegExpExecArray | null;
        while ((match = exportLineRegex.exec(content)) !== null) {
          const specifiersBlock = match[1];
          const iconFile = match[2];
          const targetModule = `lucide-react/dist/esm/icons/${iconFile}`;
          const partRegex = /default\s+as\s+([A-Za-z0-9_$]+)/g;
          let partMatch: RegExpExecArray | null;
          while ((partMatch = partRegex.exec(specifiersBlock)) !== null) {
            map.set(partMatch[1], targetModule);
          }
        }
      }
    } catch {
      // Fallback to standard barrel imports if lucide-react structure changes
    }
    iconMap = map;
    return map;
  };

  return {
    name: 'dioms-lucide-direct-imports',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (
        !code.includes('lucide-react') ||
        id.includes('node_modules') ||
        !/\.(?:tsx?|jsx?)(?:\?.*)?$/.test(id)
      ) {
        return null;
      }

      const map = getIconMap();
      if (map.size === 0) return null;

      let changed = false;
      const transformed = code.replace(
        /import\s*\{([^}]+)\}\s*from\s*['"]lucide-react['"]\s*;?/g,
        (fullMatch, specifiersRaw: string) => {
          const parts = specifiersRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (parts.length === 0) return fullMatch;

          const directImports: string[] = [];
          const fallbackSpecs: string[] = [];
          const typeSpecs: string[] = [];

          for (const part of parts) {
            if (part.startsWith('type ')) {
              typeSpecs.push(part);
              continue;
            }
            const aliasMatch = part.match(/^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/);
            if (!aliasMatch) {
              fallbackSpecs.push(part);
              continue;
            }
            const importedName = aliasMatch[1];
            const localName = aliasMatch[2] || importedName;
            const iconPath = map.get(importedName);
            if (iconPath) {
              directImports.push(`import ${localName} from '${iconPath}';`);
            } else {
              fallbackSpecs.push(part);
            }
          }

          if (directImports.length === 0) return fullMatch;
          changed = true;
          const lines = [...directImports];
          if (typeSpecs.length > 0) {
            lines.push(`import { ${typeSpecs.join(', ')} } from 'lucide-react';`);
          }
          if (fallbackSpecs.length > 0) {
            lines.push(`import { ${fallbackSpecs.join(', ')} } from 'lucide-react';`);
          }
          return lines.join('\n');
        }
      );

      if (!changed) return null;
      return { code: transformed, map: null };
    },
    buildEnd() {
      iconMap = null;
    },
  };
}

export default defineConfig(({ command, mode }) => {
  if (command === 'build' && mode !== 'development') {
    process.env.NODE_ENV = 'production';
  }
  const buildVersion = command === 'build' ? createBuildVersion() : 'dev';

  return {
    plugins: [
      lucideDirectImportPlugin(),
      react(),
      tailwindcss(),
      appVersionManifestPlugin(buildVersion),
    ],
    define: {
      __APP_BUILD_VERSION__: JSON.stringify(buildVersion),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    optimizeDeps: {
      entries: ['index.html', 'src/main.tsx', 'src/App.tsx'],
      holdUntilCrawlEnd: true,
      include: [
        'react',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-dom',
        'react-dom/client',
        'lucide-react',
        'firebase/app',
        'firebase/auth',
        'firebase/firestore',
        'leaflet',
        'jspdf',
        'jspdf-autotable',
        'exceljs',
      ],
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      warmup: {
        clientFiles: [
          './index.html',
          './src/main.tsx',
          './src/App.tsx',
          './src/index.css',
          './src/types.ts',
          './src/lib/googleApi.ts',
          './src/lib/firebase.ts',
          './src/lib/archiveClient.ts',
          './src/components/Header.tsx',
          './src/components/DashboardStats.tsx',
        ],
      },
    },
    build: {
      reportCompressedSize: false,
      sourcemap: false,
      chunkSizeWarningLimit: 1200,
      rollupOptions: {
        maxParallelFileOps: 4,
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/lucide-react/')) {
              return 'vendor-icons';
            }
            if (
              id.includes('node_modules/react/') ||
              id.includes('node_modules/react-dom/') ||
              id.includes('node_modules/scheduler/')
            ) {
              return 'vendor-react';
            }
            if (
              id.includes('node_modules/@firebase/firestore') ||
              id.includes('node_modules/firebase/firestore')
            ) {
              return 'vendor-firestore';
            }
            if (
              id.includes('node_modules/firebase/') ||
              id.includes('node_modules/@firebase/')
            ) {
              return 'vendor-firebase';
            }
          },
        },
      },
    },
  };
});
