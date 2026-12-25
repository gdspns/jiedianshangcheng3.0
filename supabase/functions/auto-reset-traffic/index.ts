import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { verifyAdminToken } from "../_shared/admin-security.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

async function fetchUnsafe(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, init);
}

async function safeJson(res: Response): Promise<any> {
  try { const t = await res.text(); return t ? JSON.parse(t) : null; } catch { return null; }
}

const GB = 1073741824;
const STALE_CONNECTION_ALERT_BYTES = 10 * 1024 * 1024;
const XRAY_RESTART_COOLDOWN_MS = 30 * 60 * 1000;

function quotaSnapshotKey(panel: any, inboundId: any, identifier: any): string {
  return `${String(panel || "")}::${String(inboundId || "")}::${String(identifier || "")}`;
}

function normalizeTrafficLimitBytes(value: any): number {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1024 * 1024 ? n * GB : n;
}

function trafficUsedBytes(up: any, down: any): number {
  const u = Number(up || 0);
  const d = Number(down || 0);
  return (Number.isFinite(u) ? u : 0) + (Number.isFinite(d) ? d : 0);
}

function isLocalPanelUrl(panelUrl: string | null | undefined): boolean {
  const raw = String(panelUrl || "").trim().toLowerCase();
  if (!raw) return true;
  try {
    const host = new URL(raw).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return raw.includes("127.0.0.1") || raw.includes("localhost");
  }
}

async function loadEnabledPanels(supabase: any): Promise<any[]> {
  const { data: panels } = await supabase.from("panels").select("*").eq("enabled", true);
  const configuredPanels = (panels || []).filter((p: any) => !isLocalPanelUrl(p?.panel_url));
  if (configuredPanels.length > 0) return configuredPanels;

  // Older installs stored one fallback panel in admin_config. Only use it
  // when the panels table has no usable enabled panel.
  const { data: cfg } = await supabase.from("admin_config").select("panel_url, panel_user, panel_pass").limit(1).single();
  if (cfg?.panel_url && !isLocalPanelUrl(cfg.panel_url)) {
    return [{ panel_url: cfg.panel_url, panel_user: cfg.panel_user, panel_pass: cfg.panel_pass }];
  }

  return [];
}

async function login3xui(panelUrl: string, username: string, password: string): Promise<string | null> {
  const baseUrl = panelUrl.replace(/\/+$/, "");
  try {
    const res = await fetchUnsafe(`${baseUrl}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`,
    });
    const setCookie = res.headers.get("set-cookie");
    if (!setCookie) return null;
    const match = setCookie.match(/([^=]+=[^;]+)/);
    const cookie = match ? match[1] : null;
    const body = await safeJson(res);
    return body?.success && cookie ? cookie : null;
  } catch { return null; }
}

// Find a client (by identifier = uuid/username) inside a specific inbound
async function findClientInInbound(panelUrl: string, cookie: string, inboundId: number, identifier: string) {
  const baseUrl = panelUrl.replace(/\/+$/, "");
  const res = await fetchUnsafe(`${baseUrl}/panel/api/inbounds/get/${inboundId}`, {
    headers: { Cookie: cookie, Accept: "application/json" },
  });
  const data = await safeJson(res);
  if (!data?.success || !data?.obj) return null;
  const inbound = data.obj;
  let settings: any = {};
  try { settings = JSON.parse(inbound.settings || "{}"); } catch {}
  const entries = [
    ...(Array.isArray(settings.clients) ? settings.clients : []),
    ...(Array.isArray(settings.accounts) ? settings.accounts : []),
  ];
  for (const entry of entries) {
    const keys = [entry?.id, entry?.email, entry?.user, entry?.username, entry?.pass, entry?.password]
      .filter((v: any): v is string => typeof v === "string" && v.length > 0);
    if (keys.includes(identifier)) {
      const isSocks5 = Array.isArray(settings.accounts) && settings.accounts.includes(entry);
      const email = entry.email || inbound.remark || entry.user || entry.username || "";
      const expiryTime = isSocks5 ? (inbound.expiryTime || 0) : (entry.expiryTime || 0);
      return { inbound, settings, entry, email, expiryTime, isSocks5 };
    }
  }
  return null;
}

// Reset client (zero used traffic + restore totalGB to default)
async function resetClientToDefault(
  panelUrl: string,
  cookie: string,
  inbound: any,
  settings: any,
  email: string,
  isSocks5: boolean,
  defaultBytes: number,
  resetCounters = true,
): Promise<boolean> {
  const baseUrl = panelUrl.replace(/\/+$/, "");

  // 1) Reset traffic counters for this specific client (standard protocols)
  if (resetCounters && !isSocks5 && email) {
    try {
      await fetchUnsafe(`${baseUrl}/panel/api/inbounds/${inbound.id}/resetClientTraffic/${encodeURIComponent(email)}`, {
        method: "POST",
        headers: { Cookie: cookie, Accept: "application/json" },
      });
    } catch (e) { console.error("resetClientTraffic err:", e); }
  }

  // 2) Build updated settings / total
  let newSettingsStr = inbound.settings || "{}";
  let newTotal = Number(inbound.total) || 0;
  let newUp = inbound.up;
  let newDown = inbound.down;

  if (isSocks5) {
    // SOCKS5: counters live on inbound itself
    newTotal = defaultBytes;
    if (resetCounters) {
      newUp = 0;
      newDown = 0;
    }
  } else {
    let found = false;
    for (const c of settings.clients || []) {
      if (c.email === email) {
        c.totalGB = defaultBytes;
        // A normal monthly reset starts fresh. A rule-only reconciliation keeps
        // counters intact and only enables the client when it remains under the
        // corrected limit.
        const statKeys = [c.email, c.id, c.password, c.pass, email]
          .filter((v: any): v is string => typeof v === "string" && v.length > 0);
        const stats = inbound.clientStats?.find((s: any) => statKeys.includes(String(s?.email || "")));
        const used = trafficUsedBytes(stats?.up, stats?.down);
        c.enable = resetCounters || defaultBytes <= 0 || used < defaultBytes;
        found = true;
        break;
      }
    }
    if (!found) return false;
    newSettingsStr = JSON.stringify(settings);
  }

  const formData = new URLSearchParams();
  formData.append("up", String(newUp));
  formData.append("down", String(newDown));
  formData.append("total", String(newTotal));
  formData.append("remark", inbound.remark || "");
  formData.append("enable", String(inbound.enable));
  formData.append("expiryTime", String(inbound.expiryTime || 0));
  formData.append("listen", inbound.listen || "");
  formData.append("port", String(inbound.port));
  formData.append("protocol", inbound.protocol);
  formData.append("settings", newSettingsStr);
  formData.append("streamSettings", inbound.streamSettings || "");
  formData.append("sniffing", inbound.sniffing || "");
  formData.append("allocate", inbound.allocate || "");

  const res = await fetchUnsafe(`${baseUrl}/panel/api/inbounds/update/${inbound.id}`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
    body: formData.toString(),
  });
  const body = await safeJson(res);
  return body?.success === true;
}

// 3x-ui may not immediately enforce over-quota clients until the inbound/client
// is saved. During hourly checks, explicitly disable clients that are already
// over their current totalGB and save the inbound, matching the manual "编辑→保存" effect.
async function disableClientIfOverQuota(
  panelUrl: string,
  cookie: string,
  inbound: any,
  settings: any,
  email: string,
  isSocks5: boolean,
): Promise<{ disabled?: boolean; overQuota?: boolean; skipped?: string; error?: string; used?: number; total?: number }> {
  const baseUrl = panelUrl.replace(/\/+$/, "");
  if (!Array.isArray(inbound.clientStats)) {
    try {
      const listRes = await fetchUnsafe(`${baseUrl}/panel/api/inbounds/list`, {
        headers: { Cookie: cookie, Accept: "application/json" },
      });
      const listBody = await safeJson(listRes);
      const listedInbound = Array.isArray(listBody?.obj)
        ? listBody.obj.find((item: any) => Number(item?.id) === Number(inbound.id))
        : null;
      if (listedInbound) {
        inbound = { ...inbound, ...listedInbound, settings: inbound.settings || listedInbound.settings };
        try { settings = JSON.parse(inbound.settings || "{}"); } catch {}
      }
    } catch (e) { console.error("quota stats list err:", e); }
  }
  let newSettingsStr = inbound.settings || "{}";
  let inboundEnable = inbound.enable;
  let used = 0;
  let total = 0;

  if (isSocks5) {
    used = trafficUsedBytes(inbound.up, inbound.down);
    total = normalizeTrafficLimitBytes(inbound.total);
    if (total <= 0) return { skipped: "unlimited" };
    if (used < total) return { skipped: "under-quota", used, total };
    if (inbound.enable === false) return { overQuota: true, skipped: "already-disabled", used, total };
    inboundEnable = false;
  } else {
    const clients = Array.isArray(settings.clients) ? settings.clients : [];
    const target = clients.find((c: any) => c?.email === email);
    if (!target) return { error: "client-not-found" };

    const keys = [target.email, target.id, target.password, target.pass, email]
      .filter((v: any): v is string => typeof v === "string" && v.length > 0);
    const clientStats = inbound.clientStats?.find((s: any) => {
      const statsKey = typeof s?.email === "string" ? s.email : "";
      return statsKey.length > 0 && keys.includes(statsKey);
    });

    used = trafficUsedBytes(clientStats?.up, clientStats?.down);
    total = normalizeTrafficLimitBytes(target.totalGB || clientStats?.total);
    if (total <= 0) return { skipped: "unlimited" };
    if (used < total) return { skipped: "under-quota", used, total };
    if (target.enable === false) return { overQuota: true, skipped: "already-disabled", used, total };

    target.enable = false;
    newSettingsStr = JSON.stringify(settings);

    const clientKey = target.id || target.password || target.email || "";
    if (clientKey) {
      try {
        await fetchUnsafe(`${baseUrl}/panel/api/inbounds/updateClient/${encodeURIComponent(clientKey)}`, {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ id: inbound.id, settings: JSON.stringify({ clients: [target] }) }),
        });
      } catch (e) { console.error("quota disable updateClient err:", e); }
    }
  }

  const formData = new URLSearchParams();
  formData.append("up", String(inbound.up));
  formData.append("down", String(inbound.down));
  formData.append("total", String(inbound.total));
  formData.append("remark", inbound.remark || "");
  formData.append("enable", String(inboundEnable));
  formData.append("expiryTime", String(inbound.expiryTime || 0));
  formData.append("listen", inbound.listen || "");
  formData.append("port", String(inbound.port));
  formData.append("protocol", inbound.protocol);
  formData.append("settings", newSettingsStr);
  formData.append("streamSettings", inbound.streamSettings || "");
  formData.append("sniffing", inbound.sniffing || "");
  formData.append("allocate", inbound.allocate || "");

  const res = await fetchUnsafe(`${baseUrl}/panel/api/inbounds/update/${inbound.id}`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
    body: formData.toString(),
  });
  const body = await safeJson(res);
  if (body?.success === true) return { disabled: true, overQuota: true, used, total };
  return { error: "quota-disable-failed", used, total };
}

async function enforceQuotaOnAllPanels(supabase: any, triggerSource: string) {
  const allPanels = await loadEnabledPanels(supabase);

  const results: any[] = [];
  let checked = 0;
  let enforced = 0;
  let skipped = 0;
  let failed = 0;

  // 上一次强制关闭时记录的已用流量，用于判断「已禁用但仍在跑流量」的客户端
  const prevUsed = new Map<string, number>();
  const lastPanelRestartAt = new Map<string, number>();
  // Persisted through each cron log so one over-quota event can restart a panel
  // at most once. The marker is cleared after the client returns under quota.
  const restartedQuotaKeys = new Set<string>();
  try {
    const { data: recentLogs } = await supabase
      .from("cron_execution_logs")
      .select("created_at,details")
      .eq("job_name", "enforce-disabled-quota")
      .order("created_at", { ascending: false })
      .limit(12);
    const newestLog = recentLogs?.[0];
    for (const key of (newestLog?.details?.restartedQuotaKeys || [])) {
      if (typeof key === "string" && key) restartedQuotaKeys.add(key);
    }
    for (const r of (newestLog?.details?.results || [])) {
      if (r?.panel && r?.inboundId != null && r?.identifier && typeof r.used === "number") {
        prevUsed.set(quotaSnapshotKey(r.panel, r.inboundId, r.identifier), r.used);
      }
    }
    for (const log of recentLogs || []) {
      const at = new Date(log.created_at).getTime();
      for (const r of (log?.details?.results || [])) {
        if (!r?.panel || r?.xrayRestarted !== true || !Number.isFinite(at)) continue;
        const previous = lastPanelRestartAt.get(String(r.panel)) || 0;
        if (at > previous) lastPanelRestartAt.set(String(r.panel), at);
      }
    }
  } catch {}

  for (const panel of allPanels) {
    let needXrayRestart = false;
    const pendingRestartKeys = new Set<string>();
    const cookie = await login3xui(panel.panel_url, panel.panel_user, panel.panel_pass);
    if (!cookie) {
      failed++;
      results.push({ panel: panel.panel_url, error: "login-failed" });
      continue;
    }

    const baseUrl = panel.panel_url.replace(/\/+$/, "");
    const listRes = await fetchUnsafe(`${baseUrl}/panel/api/inbounds/list`, {
      headers: { Cookie: cookie, Accept: "application/json" },
    });
    const listBody = await safeJson(listRes);
    if (!listBody?.success || !Array.isArray(listBody.obj)) {
      failed++;
      results.push({ panel: panel.panel_url, error: "list-failed" });
      continue;
    }

    for (const inbound of listBody.obj) {
      let settings: any = {};
      try { settings = JSON.parse(inbound.settings || "{}"); } catch {}
      let changed = false;

      const clients = Array.isArray(settings.clients) ? settings.clients : [];
      for (const c of clients) {
        const identifier = c.id || c.password || c.email || "";
        if (!identifier) continue;
        checked++;
        const statKeys = [c.email, c.id, c.password, c.pass, identifier]
          .filter((v: any): v is string => typeof v === "string" && v.length > 0);
        const stats = inbound.clientStats?.find((s: any) =>
          typeof s?.email === "string" && statKeys.includes(s.email)
        );
        const used = trafficUsedBytes(stats?.up, stats?.down);
        const total = normalizeTrafficLimitBytes(c.totalGB || stats?.total);
        const snapshotKey = quotaSnapshotKey(panel.panel_url, inbound.id, identifier);
        if (total <= 0 || used < total) {
          // A reset, renewal or quota increase starts a fresh quota lifecycle.
          restartedQuotaKeys.delete(snapshotKey);
          skipped++;
          continue;
        }

        const wasEnabledInSettings = c.enable !== false;
        const runtimeMayStillBeEnabled = stats?.enable !== false;
        if (wasEnabledInSettings) {
          c.enable = false;
          changed = true;
        }
        // 已是 enable=false 的超额客户端：只有相邻两轮检查确认流量仍在增长，
        // 才重启整个 Xray，避免首次禁用时影响同面板的其他正常用户。
        const before = prevUsed.get(snapshotKey);
        const trafficIncreasedAfterDisable = typeof before === "number" && used > before + STALE_CONNECTION_ALERT_BYTES;
        // Do not restart the whole panel merely because this is the first snapshot.
        // First disable/save the client, then only restart if a later 5-minute
        // snapshot proves that traffic is still increasing.
        const stillAliveSuspect = trafficIncreasedAfterDisable;
        if (!wasEnabledInSettings && stillAliveSuspect && !restartedQuotaKeys.has(snapshotKey)) {
          needXrayRestart = true;
          pendingRestartKeys.add(snapshotKey);
          changed = true; // 触发 /panel/api/inbounds/update，等同于面板里手动「编辑→保存」
        }

        const clientKey = c.id || c.password || c.email || "";
        const autoClientSaveReason = wasEnabledInSettings
          ? "newly-disabled"
          : trafficIncreasedAfterDisable
            ? "traffic-increased-after-disabled"
            : runtimeMayStillBeEnabled
              ? "runtime-still-enabled"
              : "";
        const shouldAutoSaveClient = !!clientKey && !!autoClientSaveReason;
        let autoClientSaveApplied = false;
        let autoClientSaveError = "";
        if (shouldAutoSaveClient) {
          try {
            const clientUpdateRes = await fetchUnsafe(`${baseUrl}/panel/api/inbounds/updateClient/${encodeURIComponent(clientKey)}`, {
              method: "POST",
              headers: { Cookie: cookie, "Content-Type": "application/json", Accept: "application/json" },
              body: JSON.stringify({ id: inbound.id, settings: JSON.stringify({ clients: [{ ...c, enable: false }] }) }),
            });
            const clientUpdateBody = await safeJson(clientUpdateRes);
            autoClientSaveApplied = clientUpdateBody?.success === true;
            if (!autoClientSaveApplied) autoClientSaveError = "update-client-failed";
          } catch (e) {
            autoClientSaveError = String(e);
          }
        }

        if (wasEnabledInSettings || autoClientSaveApplied) enforced++;
        else skipped++;
        if (autoClientSaveError) failed++;


        results.push({
          panel: panel.panel_url,
          inboundId: inbound.id,
          identifier,
          remark: c.email || "",
          used,
          total,
          runtimeEnable: stats?.enable,
          alreadyDisabled: !wasEnabledInSettings && !runtimeMayStillBeEnabled,
          stillAliveSuspect,
          previousUsed: before,
          trafficIncreasedAfterDisable,
          autoClientSaveReason: autoClientSaveReason || undefined,
          autoClientSaveApplied,
          updateClientApplied: autoClientSaveApplied,
          error: autoClientSaveError || undefined,
        });
      }

      const accounts = Array.isArray(settings.accounts) ? settings.accounts : [];
      for (const a of accounts) {
        const identifier = a.user || a.username || a.pass || a.password || "";
        if (!identifier) continue;
        checked++;
        const used = trafficUsedBytes(inbound.up, inbound.down);
        const total = normalizeTrafficLimitBytes(inbound.total);
        if (total <= 0 || used < total) {
          skipped++;
          continue;
        }
        if (inbound.enable !== false) {
          inbound.enable = false;
          changed = true;
        }
        enforced++;
        results.push({
          panel: panel.panel_url,
          inboundId: inbound.id,
          identifier,
          remark: inbound.remark || "",
          used,
          total,
          socks5: true,
          alreadyDisabled: inbound.enable === false && !changed,
        });
      }

      if (!changed && !results.some((r) => r.panel === panel.panel_url && Number(r.inboundId) === Number(inbound.id))) {
        continue;
      }

      const formData = new URLSearchParams();
      formData.append("up", String(inbound.up));
      formData.append("down", String(inbound.down));
      formData.append("total", String(inbound.total));
      formData.append("remark", inbound.remark || "");
      formData.append("enable", String(inbound.enable));
      formData.append("expiryTime", String(inbound.expiryTime || 0));
      formData.append("listen", inbound.listen || "");
      formData.append("port", String(inbound.port));
      formData.append("protocol", inbound.protocol);
      formData.append("settings", JSON.stringify(settings));
      formData.append("streamSettings", inbound.streamSettings || "");
      formData.append("sniffing", inbound.sniffing || "");
      formData.append("allocate", inbound.allocate || "");

      const updateRes = await fetchUnsafe(`${baseUrl}/panel/api/inbounds/update/${inbound.id}`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: formData.toString(),
      });
      const updateBody = await safeJson(updateRes);
      if (updateBody?.success !== true) {
        failed++;
        results.push({ panel: panel.panel_url, inboundId: inbound.id, error: "inbound-save-failed" });
      }
    }

    // Only restart Xray after confirmed post-disable traffic growth. All affected
    // users on this panel are merged into this single restart, with a 30-minute
    // cooldown to avoid repeatedly interrupting healthy users.
    if (needXrayRestart) {
      // 3x-ui has moved this route across versions. Try current API routes first,
      // then retain legacy routes for older installations.
      const restartPaths = [
        "/panel/api/server/restartXrayService",
        "/panel/api/setting/restartXrayService",
        "/panel/setting/restartXrayService",
        "/server/restartXrayService",
      ];
      const doRestart = async (): Promise<{ ok: boolean; err: string }> => {
        let err = "";
        for (const path of restartPaths) {
          try {
            const res = await fetchUnsafe(`${baseUrl}${path}`, {
              method: "POST",
              headers: { Cookie: cookie, Accept: "application/json" },
            });
            const body = await safeJson(res);
            if (body?.success === true) return { ok: true, err: "" };
            err = `${path}:${res.status}`;
          } catch (e) {
            err = String(e).slice(0, 120);
          }
        }
        return { ok: false, err };
      };

      const previousRestart = lastPanelRestartAt.get(String(panel.panel_url)) || 0;
      const cooldownRemaining = XRAY_RESTART_COOLDOWN_MS - (Date.now() - previousRestart);
      if (cooldownRemaining > 0) {
        results.push({
          panel: panel.panel_url,
          xrayRestarted: false,
          xrayRestartSkipped: "cooldown",
          cooldownRemainingSeconds: Math.ceil(cooldownRemaining / 1000),
        });
      } else {
        const restart = await doRestart();
        if (restart.ok) {
          for (const key of pendingRestartKeys) restartedQuotaKeys.add(key);
        }
        results.push({
          panel: panel.panel_url,
          xrayRestarted: restart.ok,
          xrayRestartCount: restart.ok ? 1 : 0,
          xrayRestartQuotaKeys: restart.ok ? Array.from(pendingRestartKeys) : undefined,
          error: restart.ok ? undefined : `restart-failed ${restart.err}`,
        });
      }
    }

  }


  try {
    await supabase.from("cron_execution_logs").insert({
      job_name: "enforce-disabled-quota",
      checked,
      reset_count: enforced,
      skipped_count: skipped,
      failed_count: failed,
      trigger_source: triggerSource,
      details: {
        panels: allPanels.length,
        restartedQuotaKeys: Array.from(restartedQuotaKeys),
        results: results.slice(0, 200),
      },
    });
  } catch {}

  return { success: true, enforceQuota: true, panels: allPanels.length, checked, enforced, skipped, failed, results };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    let body: any = {};
    try { body = await req.json(); } catch {}

    if (body?.reconcileDefaultOnly === true || body?.forceMonthlyReset === true) {
      const adminId = await verifyAdminToken(body?.token);
      if (!adminId) {
        return new Response(JSON.stringify({ error: "未授权" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (!body?.uuid || typeof body.uuid !== "string") {
        return new Response(JSON.stringify({ error: "缺少 UUID" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    if (body?.enforceQuota === true) {
      const triggerSource = body?.source === "cron" ? "cron" : "manual";
      const result = await enforceQuotaOnAllPanels(supabase, triggerSource);
      return new Response(JSON.stringify({ ...result, ranAt: new Date().toISOString() }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ===== Backfill: scan ALL inbounds on ALL configured panels and record every client =====
    if (body?.backfill === true) {
      const { data: existing } = await supabase.from("client_records").select("uuid, inbound_id, panel_url");
      const existSet = new Set((existing || []).map((r: any) => `${r.panel_url}::${r.inbound_id}::${r.uuid}`));

      const allPanels = await loadEnabledPanels(supabase);

      // Lookup tables for enriching records when we can match orders → plan
      const { data: orders } = await supabase
        .from("orders").select("uuid, plan_name, inbound_id, email, status")
        .eq("status", "fulfilled");
      const orderByUuid = new Map<string, any>();
      for (const o of orders || []) if (o.uuid && !orderByUuid.has(o.uuid)) orderByUuid.set(o.uuid, o);
      const { data: plans } = await supabase.from("plans").select("id, title, traffic_gb");
      const planByTitle = new Map<string, any>();
      for (const p of plans || []) planByTitle.set(p.title, p);

      const results: any[] = [];
      let scanned = 0, inserted = 0;

      for (const panel of allPanels) {
        const cookie = await login3xui(panel.panel_url, panel.panel_user, panel.panel_pass);
        if (!cookie) { results.push({ panel: panel.panel_url, error: "login-failed" }); continue; }
        const baseUrl = panel.panel_url.replace(/\/+$/, "");
        const listRes = await fetchUnsafe(`${baseUrl}/panel/api/inbounds/list`, {
          headers: { Cookie: cookie, Accept: "application/json" },
        });
        const listBody = await safeJson(listRes);
        if (!listBody?.success || !Array.isArray(listBody.obj)) {
          results.push({ panel: panel.panel_url, error: "list-failed" }); continue;
        }

        for (const inbound of listBody.obj) {
          let settings: any = {};
          try { settings = JSON.parse(inbound.settings || "{}"); } catch {}
          const clients = Array.isArray(settings.clients) ? settings.clients : [];
          const accounts = Array.isArray(settings.accounts) ? settings.accounts : [];

          // Standard protocols: each client entry is one user
          for (const c of clients) {
            const identifier = c.id || c.password || c.user || c.username || c.email;
            if (!identifier) continue;
            scanned++;
            const key = `${panel.panel_url}::${inbound.id}::${identifier}`;
            if (existSet.has(key)) continue;
            const email = c.email || inbound.remark || "";
            const ord = orderByUuid.get(identifier);
            const plan = ord ? planByTitle.get(ord.plan_name) : null;
            const { error: insErr } = await supabase.from("client_records").insert({
              uuid: identifier,
              plan_id: plan?.id || null,
              plan_title: ord?.plan_name || "",
              default_traffic_gb: plan ? Number(plan.traffic_gb) || 0 : 0,
              panel_url: panel.panel_url,
              inbound_id: inbound.id,
              client_email: email,
              is_socks5: false,
              last_reset_expiry: 0,
            });
            if (!insErr) { inserted++; existSet.add(key); }
            else results.push({ uuid: identifier, error: insErr.message });
          }

          // SOCKS5 / HTTP: accounts; each is one user
          for (const a of accounts) {
            const identifier = a.user || a.username || a.pass || a.password;
            if (!identifier) continue;
            scanned++;
            const key = `${panel.panel_url}::${inbound.id}::${identifier}`;
            if (existSet.has(key)) continue;
            const email = inbound.remark || a.user || a.username || "";
            const ord = orderByUuid.get(identifier);
            const plan = ord ? planByTitle.get(ord.plan_name) : null;
            const { error: insErr } = await supabase.from("client_records").insert({
              uuid: identifier,
              plan_id: plan?.id || null,
              plan_title: ord?.plan_name || "",
              default_traffic_gb: plan ? Number(plan.traffic_gb) || 0 : 0,
              panel_url: panel.panel_url,
              inbound_id: inbound.id,
              client_email: email,
              is_socks5: true,
              last_reset_expiry: 0,
            });
            if (!insErr) { inserted++; existSet.add(key); }
            else results.push({ uuid: identifier, error: insErr.message });
          }
        }
      }

      const failedCount = results.filter((r: any) => r?.error).length;
      try {
        await supabase.from("cron_execution_logs").insert({
          job_name: "auto-backfill-client-records",
          checked: scanned,
          reset_count: inserted,
          skipped_count: Math.max(0, scanned - inserted - failedCount),
          failed_count: failedCount,
          trigger_source: body?.source === "cron" ? "cron" : "manual",
          details: { panels: allPanels.length, results: results.slice(0, 50) },
        });
      } catch {}

      return new Response(JSON.stringify({
        success: true, backfill: true, panels: allPanels.length, scanned, inserted, results,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }


    // Load all client records
    let recordsQuery = supabase
      .from("client_records")
      .select("*");
    if (body?.uuid && typeof body.uuid === "string") recordsQuery = recordsQuery.eq("uuid", body.uuid);
    const { data: records } = await recordsQuery;

    // Load rules + plans + plan_regions for default-GB resolution
    const { data: rules } = await supabase
      .from("traffic_default_rules")
      .select("*")
      .eq("enabled", true)
      .order("sort_order", { ascending: true });
    const { data: plans } = await supabase.from("plans").select("id, category, region_id");
    const { data: planRegions } = await supabase.from("plan_regions").select("plan_id, region_id");
    const { data: regionsList } = await supabase.from("regions").select("id, name");
    const { data: configuredPanels } = await supabase.from("panels").select("id, panel_url");
    const { data: regionInbounds } = await supabase
      .from("region_inbounds")
      .select("panel_id, inbound_id, region_id");
    const planMap = new Map<string, { category: string; region_id: string | null }>();
    for (const p of plans || []) planMap.set(p.id, { category: p.category || "", region_id: p.region_id || null });
    const planRegionMap = new Map<string, string[]>();
    for (const pr of planRegions || []) {
      const arr = planRegionMap.get(pr.plan_id) || [];
      arr.push(pr.region_id);
      planRegionMap.set(pr.plan_id, arr);
    }
    const regionNameList: { id: string; name: string }[] = (regionsList || [])
      .filter((r: any) => r && r.name)
      .map((r: any) => ({ id: r.id, name: String(r.name) }));
    const regionMatchesRemark = (regionName: string, remark: string) => {
      const name = String(regionName || "").trim().toLowerCase();
      const text = String(remark || "").trim().toLowerCase();
      if (!name || !text) return false;
      if (text.includes(name)) return true;
      // Admin names such as "美国家宽" and live inbound remarks such as
      // "美国住宅独享8" describe the same region. Match the stable country
      // portion while still requiring at least two characters.
      const keyword = name.replace(/(家宽|住宅|节点|线路|地区|宽带|机房)+$/g, "").trim();
      return keyword.length >= 2 && text.includes(keyword);
    };

    // Resolve the client's live region from the actual panel + inbound mapping.
    // This is more reliable than historical plan records or free-form inbound
    // remarks, especially for shared/exclusive inbounds in the same country.
    const normalizePanelUrl = (value: any) => String(value || "").trim().replace(/\/+$/, "").toLowerCase();
    const panelUrlById = new Map<string, string>();
    for (const panel of configuredPanels || []) {
      if (panel?.id && panel?.panel_url) panelUrlById.set(String(panel.id), normalizePanelUrl(panel.panel_url));
    }
    const regionByPanelInbound = new Map<string, string>();
    const regionsByInbound = new Map<number, Set<string>>();
    for (const mapping of regionInbounds || []) {
      const inboundId = Number(mapping?.inbound_id);
      const regionId = String(mapping?.region_id || "");
      if (!Number.isFinite(inboundId) || !regionId) continue;
      const panelUrl = mapping?.panel_id ? panelUrlById.get(String(mapping.panel_id)) : "";
      if (panelUrl) regionByPanelInbound.set(`${panelUrl}::${inboundId}`, regionId);
      const inboundRegions = regionsByInbound.get(inboundId) || new Set<string>();
      inboundRegions.add(regionId);
      regionsByInbound.set(inboundId, inboundRegions);
    }

    function resolveDefaultGB(rec: any, inboundRemark?: string): number {
      const planInfo = rec.plan_id ? planMap.get(rec.plan_id) : null;
      let planCategory = planInfo?.category || "";
      const regionIds: string[] = [];
      if (planInfo?.region_id) regionIds.push(planInfo.region_id);
      if (rec.plan_id && planRegionMap.has(rec.plan_id)) {
        for (const rid of planRegionMap.get(rec.plan_id)!) if (!regionIds.includes(rid)) regionIds.push(rid);
      }
      const panelInboundRegion = regionByPanelInbound.get(
        `${normalizePanelUrl(rec.panel_url)}::${Number(rec.inbound_id)}`,
      );
      const inboundOnlyRegions = regionsByInbound.get(Number(rec.inbound_id));
      const uniqueInboundRegion = inboundOnlyRegions?.size === 1 ? Array.from(inboundOnlyRegions)[0] : "";
      const mappedRegion = panelInboundRegion || uniqueInboundRegion;
      if (mappedRegion) regionIds.splice(0, regionIds.length, mappedRegion);
      // The live inbound remark is the authoritative region source. Historical
      // records may point at an old plan whose plan_regions no longer matches
      // the client's actual inbound; keeping both would let a stale 80GB region
      // rule override the current 50GB exclusive rule.
      // A recognizable country in the live inbound remark overrides stale
      // historical/mapping data. This also handles renamed labels such as
      // "美国家宽" (admin) versus "美国住宅独享" (3x-ui).
      if (inboundRemark) {
        const rk = String(inboundRemark);
        const inferredRegionIds: string[] = [];
        for (const r of regionNameList) {
          if (regionMatchesRemark(r.name, rk)) inferredRegionIds.push(r.id);
        }
        if (inferredRegionIds.length > 0) {
          regionIds.splice(0, regionIds.length, ...inferredRegionIds);
        }
      }
      // The live inbound is authoritative for category as well. Historical
      // client_records may still reference an old shared/exclusive plan after
      // the client has been moved to another inbound.
      if (inboundRemark) {
        const rk = String(inboundRemark).toLowerCase();
        if (rk.includes("共享") || rk.includes("shared")) planCategory = "shared";
        else if (rk.includes("独享") || rk.includes("exclusive")) planCategory = "exclusive";
      }
      // Priority 1: scope=plan with matching plan_id
      const byPlan = (rules || []).find((r: any) => r.scope === "plan" && r.plan_id && r.plan_id === rec.plan_id);
      if (byPlan) return Number(byPlan.default_traffic_gb) || 0;
      const normalizedCategory = planCategory
        ? (String(planCategory).toLowerCase().includes("exclusive") ? "exclusive"
          : String(planCategory).toLowerCase().includes("shared") ? "shared"
          : String(planCategory).toLowerCase())
        : "";
      // A category rule bound to a region is more specific than the plain
      // region rule (e.g. America shared 30GB vs America exclusive 50GB).
      if (normalizedCategory) {
        const regionalCategory = (rules || []).find((r: any) =>
          r.scope === normalizedCategory && r.region_id && regionIds.includes(r.region_id)
        );
        if (regionalCategory) return Number(regionalCategory.default_traffic_gb) || 0;
      }
      // Priority 2: scope=region with matching region (from exact inbound mapping,
      // plan mapping or, as a last resort, the inbound remark).
      const byRegion = (rules || []).find((r: any) => r.scope === "region" && r.region_id && regionIds.includes(r.region_id));
      if (byRegion) return Number(byRegion.default_traffic_gb) || 0;
      // Priority 3: unbound/global category rules.
      if (normalizedCategory) {
        const byCat = (rules || []).find((r: any) => r.scope === normalizedCategory && !r.region_id);
        if (byCat) return Number(byCat.default_traffic_gb) || 0;
      }
      // Priority 4: scope=all
      const byAll = (rules || []).find((r: any) => r.scope === "all");
      if (byAll) return Number(byAll.default_traffic_gb) || 0;
      // Priority 5: for orphan clients without plan info, fall back to the
      // generic exclusive rule (default behavior), then shared.
      const byExc = (rules || []).find((r: any) => r.scope === "exclusive" && !r.region_id);
      if (byExc) return Number(byExc.default_traffic_gb) || 0;
      const byShr = (rules || []).find((r: any) => r.scope === "shared" && !r.region_id);
      if (byShr) return Number(byShr.default_traffic_gb) || 0;
      // Fallback: original baseline recorded at purchase
      return Number(rec.default_traffic_gb) || 0;
    }

    const now = Date.now();
    const cookieCache = new Map<string, string | null>();
    const results: any[] = [];

    for (const rec of records || []) {
      const key = `${rec.panel_url}`;
      let cookie = cookieCache.get(key) ?? null;
      if (!cookieCache.has(key)) {
        const { data: panels } = await supabase
          .from("panels")
          .select("*")
          .eq("panel_url", rec.panel_url)
          .eq("enabled", true)
          .limit(1);
        let user = "", pass = "";
        if (panels && panels[0]) { user = panels[0].panel_user; pass = panels[0].panel_pass; }
        else {
          const { data: cfg } = await supabase.from("admin_config").select("panel_url, panel_user, panel_pass").limit(1).single();
          if (cfg && cfg.panel_url === rec.panel_url) { user = cfg.panel_user; pass = cfg.panel_pass; }
        }
        if (user) cookie = await login3xui(rec.panel_url, user, pass);
        cookieCache.set(key, cookie);
      }
      if (!cookie) { results.push({ uuid: rec.uuid, skipped: "no-cookie" }); continue; }

      const found = await findClientInInbound(rec.panel_url, cookie, rec.inbound_id, rec.uuid);
      if (!found) { results.push({ uuid: rec.uuid, skipped: "not-found" }); continue; }

      // Record raw byte deltas before a possible monthly reset. The first
      // sample establishes a baseline instead of assigning old usage to today.
      const statKeys = [found.email, found.entry?.id, found.entry?.email, rec.uuid]
        .filter((value: any) => typeof value === "string" && value.length > 0);
      const liveStats = found.inbound?.clientStats?.find((stat: any) =>
        statKeys.includes(String(stat?.email || ""))
      );
      const upBytes = Number(rec.is_socks5 ? found.inbound?.up : liveStats?.up);
      const downBytes = Number(rec.is_socks5 ? found.inbound?.down : liveStats?.down);
      if (Number.isSafeInteger(upBytes) && upBytes >= 0 && Number.isSafeInteger(downBytes) && downBytes >= 0) {
        const { error: historyError } = await supabase.rpc("record_client_traffic_sample", {
          p_uuid: rec.uuid,
          p_up_bytes: upBytes,
          p_down_bytes: downBytes,
        });
        if (historyError) console.error("traffic history sample failed:", rec.uuid, historyError.message);
      }

      const effectiveGB = resolveDefaultGB(rec, found.inbound?.remark || "");
      // Skip "unlimited" (0) — no point resetting to unlimited
      if (effectiveGB <= 0) { results.push({ uuid: rec.uuid, skipped: "unlimited" }); continue; }

      if (body?.reconcileDefaultOnly === true) {
        const corrected = await resetClientToDefault(
          rec.panel_url, cookie, found.inbound, found.settings,
          found.email, rec.is_socks5, effectiveGB * GB, false,
        );
        results.push({ uuid: rec.uuid, reconciled: corrected, gb: effectiveGB, preservedUsage: true });
        continue;
      }

      const expiry = found.expiryTime || 0;
      async function pushSkipWithQuotaCheck(reason: string) {
        const quota = await disableClientIfOverQuota(rec.panel_url, cookie!, found.inbound, found.settings, found.email, rec.is_socks5);
        if (quota?.error) results.push({ uuid: rec.uuid, skipped: reason, reset: false, error: quota.error, used: quota.used, total: quota.total });
        else results.push({ uuid: rec.uuid, skipped: reason, quotaDisabled: quota.disabled === true, overQuota: quota.overQuota === true, used: quota.used, total: quota.total });
      }

      if (expiry <= 0) { await pushSkipWithQuotaCheck("no-expiry"); continue; }

      // Compute most recent monthly anchor at or before now, derived from expiry.
      // E.g. expiry = July 4 19:00 → anchors at June 4 19:00, May 4 19:00, ...
      let anchor = expiry;
      while (anchor > now) {
        const d = new Date(anchor);
        d.setUTCMonth(d.getUTCMonth() - 1);
        anchor = d.getTime();
        if (anchor <= 0) break;
      }
      if (anchor <= 0 || anchor > now) { await pushSkipWithQuotaCheck("no-anchor"); continue; }
      const defaultBytes = effectiveGB * 1073741824;
      if (body?.forceMonthlyReset === true) {
        const forced = await resetClientToDefault(
          rec.panel_url, cookie, found.inbound, found.settings,
          found.email, rec.is_socks5, defaultBytes, true,
        );
        if (forced) {
          await supabase.from("client_records")
            .update({ last_reset_expiry: anchor, client_email: found.email })
            .eq("id", rec.id);
        }
        results.push({ uuid: rec.uuid, reset: forced, forced: true, gb: effectiveGB, anchor: new Date(anchor).toISOString() });
        continue;
      }
      // Catch up on missed resets: reset whenever the current anchor hasn't been
      // processed yet, regardless of how long ago the anchor was. This fixes the
      // bug where a single missed cron tick would leave a client on their
      // creation-time totalGB (often 0 = unlimited) for the whole month.
      // Guard against back-filling brand-new clients that were created AFTER the
      // anchor — they were never supposed to be reset at that anchor.
      const createdMs = rec.created_at ? new Date(rec.created_at).getTime() : 0;
      const lastReset = Number(rec.last_reset_expiry) || 0;
      if (lastReset === 0 && createdMs > anchor) {
        await pushSkipWithQuotaCheck("created-after-anchor");
        continue;
      }
      if (lastReset >= anchor) {
        // If the account has fully expired and the administrator changed its
        // default traffic rule after this anchor was processed, reconcile the
        // stored quota to the latest rule. Active accounts are deliberately
        // excluded so purchased traffic packs are never erased mid-cycle.
        const currentTotalBytes = normalizeTrafficLimitBytes(
          rec.is_socks5 ? found.inbound?.total : found.entry?.totalGB,
        );
        if (expiry <= now && currentTotalBytes !== defaultBytes) {
          const corrected = await resetClientToDefault(
            rec.panel_url, cookie, found.inbound, found.settings,
            found.email, rec.is_socks5, defaultBytes,
          );
          if (corrected) {
            await supabase.from("client_records")
              .update({ last_reset_expiry: anchor, client_email: found.email })
              .eq("id", rec.id);
            results.push({ uuid: rec.uuid, reset: true, corrected: true, gb: effectiveGB, anchor: new Date(anchor).toISOString() });
          } else {
            results.push({ uuid: rec.uuid, reset: false, corrected: true, error: "update-failed" });
          }
          continue;
        }
        await pushSkipWithQuotaCheck("already-reset");
        continue;
      }

      const ok = await resetClientToDefault(
        rec.panel_url, cookie, found.inbound, found.settings,
        found.email, rec.is_socks5, defaultBytes,
      );

      if (ok) {
        await supabase.from("client_records")
          .update({ last_reset_expiry: anchor, client_email: found.email })
          .eq("id", rec.id);
        results.push({ uuid: rec.uuid, reset: true, gb: effectiveGB, anchor: new Date(anchor).toISOString() });
      } else {
        results.push({ uuid: rec.uuid, reset: false, error: "update-failed" });
      }
    }

    const resetCount = results.filter((r: any) => r.reset === true).length;
    const quotaDisabledCount = results.filter((r: any) => r.quotaDisabled === true).length;
    const failedCount = results.filter((r: any) => r.reset === false || r.error).length;
    const skippedCount = results.filter((r: any) => r.skipped).length;
    const triggerSource = (body && body.source) ? String(body.source) : (req.headers.get("user-agent")?.includes("pg_net") ? "cron" : "manual");
    try {
      await supabase.from("cron_execution_logs").insert({
        job_name: "auto-reset-traffic",
        checked: records?.length || 0,
        reset_count: resetCount,
        skipped_count: skippedCount,
        failed_count: failedCount,
        trigger_source: triggerSource,
        details: { quotaDisabled: quotaDisabledCount, results: results.slice(0, 200) },
      });
    } catch (_) {}
    return new Response(JSON.stringify({
      success: true,
      checked: records?.length || 0,
      reset: resetCount,
      quotaDisabled: quotaDisabledCount,
      skipped: skippedCount,
      failed: failedCount,
      results,
      ranAt: new Date().toISOString(),
    }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (err) {
    console.error("auto-reset-traffic error:", err);
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
