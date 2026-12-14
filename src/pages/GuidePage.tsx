import { useEffect, useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import guides from "@/data/guides.json";
import { supabase } from "@/integrations/supabase/client";
import { siteBackgroundClass } from "@/lib/siteBackground";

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
  const [backgroundTemplate, setBackgroundTemplate] = useState("apito-cream");

  useEffect(() => {
    void (async () => {
      const { data } = await (supabase as unknown as { rpc: (name: string) => Promise<{ data: unknown }> }).rpc("get_public_config");
      const row = (Array.isArray(data) ? data[0] : data) as { site_background_template?: string } | null;
      setBackgroundTemplate(String(row?.site_background_template || "apito-cream"));
    })();
  }, []);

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
    <div className={`${siteBackgroundClass(backgroundTemplate)} min-h-screen bg-background text-foreground`}>
      <header className="border-b border-border bg-card/90 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-5 py-4">
          <Link to="/" className="text-xl font-bold text-blue-600">IP520</Link>
          <nav className="flex gap-3 text-sm">
            <Link to="/" className="rounded-lg border border-border bg-secondary px-4 py-2 font-medium transition hover:-translate-y-0.5 hover:shadow">首页</Link>
            <Link to="/portal" className="rounded-lg bg-blue-600 px-4 py-2 font-medium text-white transition hover:-translate-y-0.5 hover:bg-blue-500 hover:shadow">解析登录</Link>
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-5 py-10 sm:py-14">
        <nav aria-label="面包屑" className="mb-6 text-sm text-muted-foreground"><Link to="/">首页</Link> / 网络环境指南</nav>
        <article className="rounded-2xl border border-border bg-card p-6 text-card-foreground shadow-sm sm:p-10">
          <h1 className="text-3xl font-bold leading-tight sm:text-4xl">{guide.title}</h1>
          <p className="mt-5 text-lg leading-8 text-muted-foreground">{guide.intro}</p>
          {guide.sections.map((section) => (
            <section key={section.heading} className="mt-9">
              <h2 className="text-xl font-semibold">{section.heading}</h2>
              <p className="mt-3 leading-8 text-muted-foreground">{section.content}</p>
            </section>
          ))}
          <p className="mt-10 rounded-xl bg-blue-50 p-4 text-sm leading-7 text-blue-900 dark:bg-blue-950/40 dark:text-blue-100">本文用于网络连接与账号安全排查。使用任何网络服务时，请遵守所在地法律法规及目标平台服务条款。</p>
        </article>
        <aside className="mt-10">
          <h2 className="text-xl font-semibold">相关指南</h2>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {related.map((item) => <Link key={item.slug} to={`/guides/${item.slug}/`} className="rounded-xl border border-border bg-card p-4 text-card-foreground transition hover:-translate-y-0.5 hover:border-blue-400 hover:shadow">{item.title}</Link>)}
          </div>
        </aside>
      </main>
    </div>
  );
}
