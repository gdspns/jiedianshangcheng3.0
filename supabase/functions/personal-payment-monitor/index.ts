import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { verifyAdminToken } from "../_shared/admin-security.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-monitor-device, x-monitor-timestamp, x-monitor-signature" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });
const bytesToHex = (b: Uint8Array) => Array.from(b).map((v) => v.toString(16).padStart(2, "0")).join("");
const b64Bytes = (s: string) => Uint8Array.from(atob(s.replace(/\s/g, "")), (c) => c.charCodeAt(0));
const sha256Hex = async (value: Uint8Array | string) => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", typeof value === "string" ? new TextEncoder().encode(value) : value)));

function derToRaw(input: Uint8Array) {
  if (input[0] !== 0x30) throw new Error("签名格式无效");
  let p = input[1] & 0x80 ? 2 + (input[1] & 0x7f) : 2;
  const readInt = () => {
    if (input[p++] !== 0x02) throw new Error("签名格式无效");
    let len = input[p++];
    if (len & 0x80) { let n = len & 0x7f; len = 0; while (n-- > 0 && p < input.length) len = (len << 8) | input[p++]; }
    let v = input.slice(p, p + len); p += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32); out.set(v.slice(-32), Math.max(0, 32 - v.length)); return out;
  };
  const r = readInt(); const s = readInt(); const out = new Uint8Array(64); out.set(r); out.set(s, 32); return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  try {
    const url = new URL(req.url);
    const hintedAction = await req.clone().json().then((value) => String(value?.action || "")).catch(() => "");
    const action = url.searchParams.get("action") || hintedAction;
    const platform = url.searchParams.get("platform") || "";
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const db = createClient(supabaseUrl, serviceKey);

    if (action.startsWith("admin-")) {
      const body = await req.json();
      if (!await verifyAdminToken(body.token)) return json({ error: "未授权" }, 401);
      if (action === "admin-status") {
        const { data } = await db.from("personal_payment_channels").select("platform,device_id,bound_at,enabled,registration_expires_at").order("platform");
        return json({ channels: data || [] });
      }
      if (!["alipay", "wechat"].includes(body.platform)) return json({ error: "支付平台无效" }, 400);
      if (action === "admin-generate-code") {
        const code = String(Math.floor(10000000 + Math.random() * 90000000));
        await db.from("personal_payment_channels").upsert({ platform: body.platform, registration_code_hash: await sha256Hex(code), registration_expires_at: new Date(Date.now() + 10 * 60_000).toISOString(), updated_at: new Date().toISOString() }, { onConflict: "platform" });
        return json({ code, expiresIn: 600 });
      }
      if (action === "admin-unbind") {
        await db.from("personal_payment_channels").update({ device_id: null, public_key_spki: null, bound_at: null, registration_code_hash: null, registration_expires_at: null, updated_at: new Date().toISOString() }).eq("platform", body.platform);
        return json({ success: true });
      }
      return json({ error: "未知操作" }, 400);
    }

    if (!['alipay', 'wechat'].includes(platform)) return json({ error: "platform 参数无效" }, 400);
    if (action === "register") {
      const body = await req.json();
      const { data: channel } = await db.from("personal_payment_channels").select("*").eq("platform", platform).maybeSingle();
      if (!channel?.registration_code_hash || new Date(channel.registration_expires_at || 0).getTime() < Date.now() || await sha256Hex(String(body.code || "")) !== channel.registration_code_hash) return json({ error: "绑定码无效或已过期" }, 403);
      if (!body.device_id || !body.public_key) return json({ error: "设备参数不完整" }, 400);
      await db.from("personal_payment_channels").update({ device_id: String(body.device_id), public_key_spki: String(body.public_key), bound_at: new Date().toISOString(), registration_code_hash: null, registration_expires_at: null, enabled: true, updated_at: new Date().toISOString() }).eq("platform", platform);
      return json({ success: true, channel_id: channel.id, url: url.origin, notification_keywords: platform === "wechat" ? "微信收款,微信支付收款,收款到账,成功收款" : "支付宝到账,收款到账,成功收款,你有一笔" });
    }

    if (!["probe", "receipts"].includes(action)) return json({ error: "未知操作" }, 400);
    const raw = new Uint8Array(await req.arrayBuffer());
    const body = JSON.parse(new TextDecoder().decode(raw));
    const device = req.headers.get("X-Monitor-Device") || "";
    const timestamp = req.headers.get("X-Monitor-Timestamp") || "";
    const signature = req.headers.get("X-Monitor-Signature") || "";
    const { data: channel } = await db.from("personal_payment_channels").select("*").eq("platform", platform).maybeSingle();
    if (!channel?.enabled || !channel.public_key_spki || channel.device_id !== device || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return json({ error: "设备未绑定或请求已过期" }, 401);
    const canonical = `${timestamp}\n${body.event_id}\n${body.channel_id}\n${await sha256Hex(raw)}`;
    const key = await crypto.subtle.importKey("spki", b64Bytes(channel.public_key_spki), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(b64Bytes(signature)), new TextEncoder().encode(canonical));
    if (!valid || String(body.channel_id) !== String(channel.id)) return json({ error: "签名验证失败" }, 401);
    const amount = Number(body.amount);
    const occurred = new Date(body.occurred_at);
    if (!Number.isFinite(amount) || amount <= 0 || Number.isNaN(occurred.getTime())) return json({ error: "收款数据无效" }, 400);
    const method = platform === "alipay" ? "personal_alipay" : "personal_wechat";
    const { data: orders } = await db.from("orders").select("id,trade_no,amount,created_at").eq("status", "pending").eq("payment_method", method).eq("amount", amount).lte("created_at", occurred.toISOString()).gte("created_at", new Date(occurred.getTime() - 30 * 60_000).toISOString());
    if ((orders || []).length !== 1) return json({ matched: false, reason: (orders || []).length > 1 ? "金额匹配到多个订单" : "未找到对应订单" });
    const order = orders![0];
    if (action === "probe") return json({ matched: true });
    const { data: previous } = await db.from("personal_payment_receipts").select("matched,order_id").eq("platform", platform).eq("event_id", String(body.event_id)).maybeSingle();
    if (previous) return json({ matched: previous.matched, duplicate: true });
    const receipt = { platform, event_id: String(body.event_id), channel_id: String(body.channel_id), amount, occurred_at: occurred.toISOString(), device_id: device, order_id: order.id, matched: false, payload: body };
    await db.from("personal_payment_receipts").insert(receipt);
    const callback = await fetch(`${supabaseUrl}/functions/v1/payment-callback?source=personal-monitor`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}` }, body: JSON.stringify({ trade_order_id: order.trade_no, amount, platform, event_id: body.event_id, occurred_at: body.occurred_at }) });
    if (!callback.ok) return json({ matched: false, error: "订单发货回调失败" }, 502);
    await db.from("personal_payment_receipts").update({ matched: true }).eq("platform", platform).eq("event_id", String(body.event_id));
    return json({ matched: true });
  } catch (error) {
    console.error(error); return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
