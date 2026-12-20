// HTML 预览服务（plugins/webui/preview.ts）：.git 的各种写法和经链接绕过、HEAD 不读文件、CORS 只对沙箱 iframe、不带 Referer、MIME
import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasGitSegment, previewCsp, startPreviewServer } from "../plugins/webui/preview.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const get = (port: number, method: string, rawPath: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: rawPath, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });

test("hasGitSegment sees .git however Windows and macOS let it be spelled", () => {
  for (const p of [".git/config", "a/.GIT/HEAD", ".Git", "a\\.git\\config", ".git./config", ".git /config", ".git. . /x", ".git::$INDEX_ALLOCATION/config"]) {
    expect([p, hasGitSegment(p)]).toEqual([p, true]);
  }
  for (const p of ["", "a/b.git/c", ".github/x", "git/x", "a/.gitignore", ".git2/x"]) expect([p, hasGitSegment(p)]).toEqual([p, false]);
});

test("the preview server keeps .git out, answers HEAD without reading, and allows CORS only for the sandboxed frame", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jade-preview-"));
  dirs.push(root);
  await mkdir(path.join(root, ".git"), { recursive: true });
  await mkdir(path.join(root, "docs"), { recursive: true });
  await writeFile(path.join(root, ".git", "config"), "secret");
  await writeFile(path.join(root, "index.html"), "<h1>hi</h1>");
  await writeFile(path.join(root, ".js"), "x");
  // 目录链接（Windows 上用 junction，不要管理员权限）；文件链接建不了（Windows 没开开发者模式）就只测目录的
  await symlink(path.join(root, ".git"), path.join(root, "docs", "g"), "junction");
  const fileLink = await symlink(path.join(root, ".git", "config"), path.join(root, "docs", "c"), "file").then(
    () => true,
    () => false,
  );

  const preview = await startPreviewServer();
  try {
    const u = new URL(preview.urlFor(root, "index.html"));
    const [, token, id] = u.pathname.split("/");
    const at = (rel: string) => `/${token}/${id}/${rel}`;

    for (const rel of [".git/config", ".GIT/config", ".Git/config", ".git./config", ".git%20/config", "docs/g/config", ...(fileLink ? ["docs/c"] : [])]) {
      const r = await get(preview.port, "GET", at(rel));
      expect([rel, r.status, r.body.includes("secret")]).toEqual([rel, 404, false]);
    }

    const page = await get(preview.port, "GET", u.pathname);
    expect(page.status).toBe(200);
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    expect(page.headers["access-control-allow-origin"]).toBeUndefined();
    // 沙箱 iframe（没有 allow-same-origin）的请求 Origin 是 "null"
    const fromFrame = await get(preview.port, "GET", `${u.pathname}?mode=run`, { Origin: "null" });
    expect(fromFrame.headers["access-control-allow-origin"]).toBe("null");
    const fromSite = await get(preview.port, "GET", u.pathname, { Origin: "https://evil.example" });
    expect(fromSite.headers["access-control-allow-origin"]).toBeUndefined();

    const head = await get(preview.port, "HEAD", u.pathname);
    expect(head.status).toBe(200);
    expect(head.headers["content-length"]).toBe(String("<h1>hi</h1>".length));
    expect(head.body).toBe("");

    // 没有扩展名的隐藏文件不按"扩展名"猜类型
    expect((await get(preview.port, "GET", at(".js"))).headers["content-type"]).toBe("application/octet-stream");

    // 令牌长度不对、差一位的
    expect((await get(preview.port, "GET", `/${token}x/${id}/index.html`)).status).toBe(404);
    expect((await get(preview.port, "GET", `/${token!.slice(0, -1)}${token!.endsWith("0") ? "1" : "0"}/${id}/index.html`)).status).toBe(404);

    // 同一个文件夹换个写法还是同一个 id
    expect(new URL(preview.urlFor(`${root}${path.sep}`, "index.html")).pathname.split("/")[2]).toBe(id);
    expect(new URL(preview.urlFor(path.join(root, "docs", ".."), "index.html")).pathname.split("/")[2]).toBe(id);
  } finally {
    await preview.close();
  }
});

test("run mode CSP no longer allows every origin", () => {
  const csp = previewCsp(4000, true);
  expect(csp).not.toMatch(/default-src \*/);
  expect(csp).toContain("default-src https: data: blob: http://127.0.0.1:4000");
});
