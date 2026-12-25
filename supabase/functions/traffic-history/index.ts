import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
  try {
    if (req.method !== "POST") return respond({ error: "请求方式不支持" }, 405);
    const body = await req.json();
    const uuid = String(body?.uuid || "").trim();
    const page = Math.max(1, Math.min(10000, Math.floor(Number(body?.page) || 1)));
    if (!/^[a-zA-Z0-9_-]{6,128}$/.test(uuid)) return respond({ error: "无效的节点编号" }, 400);

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    // This portal already uses the UUID as its login credential. Never expose
    // the history through a public table grant or permit a cross-user query.
    const { data: client, error: clientError } = await supabase.from("client_records")
      .select("uuid").eq("uuid", uuid).limit(1).maybeSingle();
    if (clientError) throw clientError;
    if (!client) return respond({ error: "节点不存在" }, 404);

    const { data, count, error } = await supabase.from("client_daily_traffic")
      .select("usage_date, up_bytes, down_bytes", { count: "exact" })
      .eq("uuid", uuid)
      .order("usage_date", { ascending: false })
      .range((page - 1) * 10, page * 10 - 1);
    if (error) throw error;
    const { data: snapshot } = await supabase.from("client_traffic_snapshots")
      .select("sampled_at").eq("uuid", uuid).maybeSingle();
    return respond({ rows: data || [], total: count || 0, page, pageSize: 10, lastSampledAt: snapshot?.sampled_at || null });
  } catch (error) {
    console.error("traffic-history:", error);
    return respond({ error: "读取流量明细失败，请稍后重试" }, 500);
  }
});
