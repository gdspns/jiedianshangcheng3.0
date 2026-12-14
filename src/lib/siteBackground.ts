export const siteBackgroundOptions = [
  { value: "apito-cream", label: "Apito 暖米", description: "暖米色底、琥珀与陶土光晕，清爽柔和" },
  { value: "apito-amber", label: "暖金深色", description: "深咖啡底配暖金光效，沉稳但不再是冷黑" },
  { value: "aurora", label: "蓝紫极光", description: "蓝、紫、青色柔光渐变，科技感更明显" },
  { value: "classic", label: "经典原版", description: "保留网站原来的深浅色背景" },
] as const;

export type SiteBackgroundTemplate = (typeof siteBackgroundOptions)[number]["value"];

export function normalizeSiteBackgroundTemplate(value: unknown): SiteBackgroundTemplate {
  const normalized = String(value || "").trim();
  return siteBackgroundOptions.some((item) => item.value === normalized)
    ? normalized as SiteBackgroundTemplate
    : "apito-cream";
}

export function siteBackgroundClass(value: unknown): string {
  return `site-surface site-theme-${normalizeSiteBackgroundTemplate(value)}`;
}
