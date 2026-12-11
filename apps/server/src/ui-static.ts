import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";

const assetsDirectory = "assets";
const assetsPrefix = `/${assetsDirectory}/`;
const htmlType = "text/html; charset=utf-8";
const contentTypes = new Map([
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".ico", "image/vnd.microsoft.icon"],
  [".gif", "image/gif"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".json", "application/json; charset=utf-8"],
  [".webmanifest", "application/manifest+json"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".txt", "text/plain; charset=utf-8"],
]);
const rootFiles = [
  "favicon.svg", "favicon.ico", "favicon.png", "apple-touch-icon.png",
  "manifest.webmanifest", "site.webmanifest", "robots.txt",
];

function assetName(url: string): string | undefined {
  // The original request path preserves dot segments and encoded separators.
  const path = url.split("?", 1)[0];
  if (!path?.startsWith(assetsPrefix)) return;
  try {
    const parts = path.slice(assetsPrefix.length).split("/").map(decodeURIComponent);
    if (parts.some((part) => !part || part === "." || part === ".." || /[/\\\0]/.test(part))) return;
    return [assetsDirectory, ...parts].join("/");
  } catch {
    return;
  }
}

async function findFile(root: string, name: string): Promise<string | undefined> {
  try {
    const file = await realpath(resolve(root, name));
    const prefix = root.endsWith(sep) ? root : root + sep;
    if (file.startsWith(prefix) && (await stat(file)).isFile()) return file;
  } catch {
    return;
  }
}

function notFound(reply: FastifyReply): FastifyReply {
  reply.callNotFound();
  return reply;
}

async function sendFile(reply: FastifyReply, path: string | undefined, contentType: string): Promise<FastifyReply> {
  if (!path) return notFound(reply);
  // Avoid following a replacement symlink at the leaf or blocking on a replacement FIFO.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return notFound(reply);
  let stream;
  try {
    if ((await file.stat()).isFile()) stream = file.createReadStream();
  } finally {
    if (!stream) await file.close();
  }
  if (!stream) return notFound(reply);
  return reply.type(contentType).header("X-Content-Type-Options", "nosniff").send(stream);
}

export function registerUiRoutes(app: FastifyInstance, uiDistDir?: string): void {
  const dist = uiDistDir ? resolve(uiDistDir) : undefined;

  async function findBuild() {
    if (!dist) return;
    const root = await realpath(dist).catch(() => undefined);
    if (!root) return;
    const index = await findFile(root, "index.html");
    if (index) return { root, index };
  }

  async function sendAsset(reply: FastifyReply, name: string | undefined): Promise<FastifyReply> {
    if (!name) return notFound(reply);
    const type = contentTypes.get(extname(name).toLowerCase());
    if (!type) return notFound(reply);
    const build = await findBuild();
    const file = build && await findFile(build.root, name);
    return sendFile(reply, file, type);
  }

  app.get("/", async (_request, reply) => {
    if (!await findBuild()) return notFound(reply);
    return reply.redirect("/desk", 302);
  });
  for (const route of ["/desk", "/desk/", "/console", "/console/", "/pad", "/pad/"]) {
    app.get(route, async (_request, reply) => sendFile(reply, (await findBuild())?.index, htmlType));
  }
  app.get(`${assetsPrefix}*`, (request, reply) => sendAsset(reply, assetName(request.url)));
  for (const name of rootFiles) {
    app.get(`/${name}`, (_request, reply) => sendAsset(reply, name));
  }
}
