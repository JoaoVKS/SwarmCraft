import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/**
 * Dev-server-only endpoint: POST /__export?path=<relative> writes the request
 * body to ./exports/<relative>. Lets offline renders and particle caches land
 * on disk from any browser (no folder picker needed). Paths are confined to
 * ./exports; the endpoint does not exist in production builds.
 */
function devExportWriter(): Plugin {
  const root = path.resolve(process.cwd(), 'exports');
  return {
    name: 'dev-export-writer',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__export', async (req, res) => {
        try {
          if (req.method !== 'POST') {
            res.statusCode = 405;
            res.end('POST only');
            return;
          }
          const rel = new URL(req.url ?? '', 'http://localhost').searchParams.get('path') ?? '';
          const target = path.resolve(root, rel);
          if (!rel || !target.startsWith(root + path.sep)) {
            res.statusCode = 400;
            res.end('bad path');
            return;
          }
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, Buffer.concat(chunks));
          res.end('ok');
        } catch (e) {
          res.statusCode = 500;
          res.end(String(e));
        }
      });
    },
  };
}

export default defineConfig({
  // Relative asset URLs: the build works from any sub-path (GitHub Pages
  // serves it at /SwarmCraft/).
  base: './',
  plugins: [devExportWriter()],
  // `npm run preview` serves the production build (no dev-only endpoints);
  // allow ngrok tunnels to reach it.
  preview: {
    allowedHosts: ['.ngrok-free.app', '.ngrok-free.dev', '.ngrok.app', '.ngrok.dev', '.ngrok.io'],
  },
});
