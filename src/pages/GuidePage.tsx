import { useEffect } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import guides from "@/data/guides.json";

type Guide = (typeof guides)[number];

function upsertMeta(name: string, content: string, property = false) {
  const attr = property ? "property" : "name";
  let node = document.head.querySelector(`meta[${attr}="${name}"]`) as HTMLMetaElement | null;
  if (!node) {
    node = document.createElement("meta");
    node.setAttribute(attr, name);
    document.head.appendChild(node);
  }
  node.content = content;
}

export default function GuidePage() {
  const { slug } = useParams();
  const guide = guides.find((item) => item.slug === slug) as Guide | undefined;

  useEffect(() => {
    if (!guide) return;
    const canonicalUrl = `https://www.ip520.top/guides/${guide.slug}/`;
    document.title = `${guide.title} - IP520`;
    upsertMeta("description", guide.description);
    upsertMeta("keywords", guide.keywords.join(","));
    upsertMeta("og:title", guide.title, true);
    upsertMeta("og:description", guide.description, true);
    upsertMeta("og:url", canonicalUrl, true);
    let canonical = document.head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    if (!canonical) {
      canonical = document.createElement("link");
      canonical.rel = "canonical";
      document.head.appendChild(canonical);
    }
    canonical.href = canonicalUrl;
  }, [guide]);

  if (!guide) return <Navigate to="/" replace />;
  const related = guides.filter((item) => item.slug !== guide.slug).slice(0, 4);

  return (
    <div className="min-h-screen bg-[#f7f8fa] text-slate-800 dark:bg-[#0d1117] dark:text-slate-100">
      <header className="border-b border-slate-200 bg-white/95 dark:border-slate-800 dark:bg-[#111827]/95">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-5 py-4">
          <Link to="/" className="text-xl font-bold text-blue-600">IP520</Link>
          <nav className="flex gap-5 text-sm"><Link to="/">首页</Link><Link to="/portal">解析登录</Link></nav>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-5 py-10 sm:py-14">
        <nav aria-label="面包屑" className="mb-6 text-sm text-slate-500"><Link to="/">首页</Link> / 网络环境指南</nav>
        <article className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-[#161b22] sm:p-10">
          <h1 className="text-3xl font-bold leading-tight sm:text-4xl">{guide.title}</h1>
          <p className="mt-5 text-lg leading-8 text-slate-600 dark:text-slate-300">{guide.intro}</p>
          {guide.sections.map((section) => (
            <section key={section.heading} className="mt-9">
              <h2 className="text-xl font-semibold">{section.heading}</h2>
              <p className="mt-3 leading-8 text-slate-600 dark:text-slate-300">{section.content}</p>
            </section>
          ))}
          <p className="mt-10 rounded-xl bg-blue-50 p-4 text-sm leading-7 text-blue-900 dark:bg-blue-950/40 dark:text-blue-100">本文用于网络连接与账号安全排查。使用任何网络服务时，请遵守所在地法律法规及目标平台服务条款。</p>
        </article>
        <aside className="mt-10">
          <h2 className="text-xl font-semibold">相关指南</h2>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {related.map((item) => <Link key={item.slug} to={`/guides/${item.slug}/`} className="rounded-xl border border-slate-200 bg-white p-4 hover:border-blue-400 dark:border-slate-800 dark:bg-[#161b22]">{item.title}</Link>)}
          </div>
        </aside>
      </main>
    </div>
  );
}
