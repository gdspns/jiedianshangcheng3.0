import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const baseHtml = fs.readFileSync(path.join(dist, "index.html"), "utf8");
const guides = JSON.parse(fs.readFileSync(path.join(root, "src/data/guides.json"), "utf8"));
const site = "https://www.ip520.top";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

for (const guide of guides) {
  const canonical = `${site}/guides/${guide.slug}/`;
  const articleJson = JSON.stringify({ "@context": "https://schema.org", "@type": "Article", headline: guide.title, description: guide.description, inLanguage: "zh-CN", mainEntityOfPage: canonical, author: { "@type": "Organization", name: "IP520" }, publisher: { "@type": "Organization", name: "IP520" } }).replace(/</g, "\\u003c");
  const article = `<article style="max-width:760px;margin:48px auto;padding:24px;font-family:system-ui;line-height:1.8;color:#1f2937"><h1>${escapeHtml(guide.title)}</h1><p>${escapeHtml(guide.intro)}</p>${guide.sections.map((s) => `<section><h2>${escapeHtml(s.heading)}</h2><p>${escapeHtml(s.content)}</p></section>`).join("")}<p><a href="/">返回 IP520 首页</a></p></article>`;
  let html = baseHtml
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(guide.title)} - IP520</title>`)
    .replace(/<meta name="description"[^>]*>/, `<meta name="description" content="${escapeHtml(guide.description)}">`)
    .replace(/<meta name="keywords"[^>]*>/, `<meta name="keywords" content="${escapeHtml(guide.keywords.join(","))}">`)
    .replace(/<link rel="canonical"[^>]*>/, `<link rel="canonical" href="${canonical}">`)
    .replace(/<meta property="og:url"[^>]*>/, `<meta property="og:url" content="${canonical}">`)
    .replace(/<meta property="og:title"[^>]*>/, `<meta property="og:title" content="${escapeHtml(guide.title)}">`)
    .replace(/<meta property="og:description"[^>]*>/, `<meta property="og:description" content="${escapeHtml(guide.description)}">`)
    .replace("</head>", `<script type="application/ld+json">${articleJson}</script></head>`)
    .replace('<div id="root"></div>', `<div id="root">${article}</div>`);
  const output = path.join(dist, "guides", guide.slug);
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, "index.html"), html);
}

const urls = [{ loc: `${site}/`, priority: "1.0" }, ...guides.map((guide) => ({ loc: `${site}/guides/${guide.slug}/`, priority: "0.8" }))];
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((url) => `  <url>\n    <loc>${url.loc}</loc>\n    <lastmod>${today}</lastmod>\n    <priority>${url.priority}</priority>\n  </url>`).join("\n")}\n</urlset>\n`;
fs.writeFileSync(path.join(dist, "sitemap.xml"), sitemap);
console.log(`Generated ${guides.length} prerendered guide pages and sitemap.xml`);
