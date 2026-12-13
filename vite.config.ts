import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const TUNING_PATH = fileURLToPath(new URL('./src/tuning.json', import.meta.url));

/** Dev-only endpoint: POST /__tuning/save with the tuning JSON body -> writes src/tuning.json. */
function tuningSavePlugin(): Plugin {
  return {
    name: 'tuning-save',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__tuning/save', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end('POST only');
          return;
        }
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 1_000_000) req.destroy();
        });
        req.on('end', () => {
          void (async () => {
            try {
              const parsed: unknown = JSON.parse(body);
              if (!isNumberTree(parsed)) throw new Error('tuning must be an object tree of finite numbers');
              await writeFile(TUNING_PATH, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
              res.statusCode = 200;
              res.end('ok');
            } catch (err) {
              res.statusCode = 400;
              res.end(String(err));
            }
          })();
        });
      });
    },
  };
}

function isNumberTree(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (v && typeof v === 'object' && !Array.isArray(v)) return Object.values(v).every(isNumberTree);
  return false;
}

export default defineConfig({
  // relative base so the build works under https://<user>.github.io/<repo>/
  base: './',
  plugins: [tuningSavePlugin()],
  build: { target: 'es2022', chunkSizeWarningLimit: 6000 },
});
