// 從 Twitch 官方 API 更新 data/badges.json
// 需要環境變數：TWITCH_CLIENT_ID、TWITCH_CLIENT_SECRET
// 選用：TWITCH_USER_TOKEN（用來讀取 Drops 活動的開始／結束時間，非官方介面）
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const DATA = "data/badges.json";
const MANUAL = "data/campaigns.manual.json";
const { TWITCH_CLIENT_ID: CID, TWITCH_CLIENT_SECRET: SECRET, TWITCH_USER_TOKEN: USER_TOKEN, DISCORD_WEBHOOK_URL: WEBHOOK } = process.env;
// 網站網址：可用 SITE_URL 指定；否則依 GitHub 儲存庫推算（帳號/儲存庫 → 帳號.github.io/儲存庫/）
const SITE_URL = (process.env.SITE_URL || (process.env.GITHUB_REPOSITORY
  ? `https://${process.env.GITHUB_REPOSITORY.split("/")[0].toLowerCase()}.github.io/${process.env.GITHUB_REPOSITORY.split("/")[1]}/`
  : "")).replace(/\/?$/, "/");

if (!CID || !SECRET) {
  console.error("缺少 TWITCH_CLIENT_ID 或 TWITCH_CLIENT_SECRET");
  process.exit(1);
}

const key = (setId, v) => `${setId}/${v}`;
const norm = s => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
const readJSON = async (p, fallback) => (existsSync(p) ? JSON.parse(await readFile(p, "utf8")) : fallback);

// ---- BadgeBase.de 公開行事曆（iCal）：自動補上 Twitch 徽章 API 沒有的活動時間 ----
// 只讀 BadgeBase 公開給大家訂閱的 https://badgebase.de/ical/ical.ics（跟 Google 日曆訂閱一樣），最多每 30 分鐘讀一次，
// 讀到的活動暫存在 badges.json 的 "badgebase" 欄位。只補「沒有手動時間、也沒有 Drops 時間」的徽章，
// 配對到的時間標記 source: "badgebase"，控制台會顯示「自動時間（BadgeBase）」，在控制台存檔確認後就變成手動時間。
const BB_URL = "https://badgebase.de/ical/ical.ics";
const BB_EVERY = 10 * 60 * 1000; // 改動（2026-12-09）：30 → 10 分鐘，配合 Worker 每 5 分鐘觸發更新
function icsUnfold(text) { return String(text).replace(/\r\n/g, "\n").replace(/\n[ \t]/g, ""); }
const icsText = v => String(v ?? "").replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1").trim();
function tzOffset(ms, tz) { // 這個時區在某個時間點比 UTC 快多少毫秒
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms;
}
function icsDate(params, v) { // 20261208T170000Z｜TZID=Europe/Berlin:20261208T180000｜VALUE=DATE:20261208
  const m = String(v || "").match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00", s = "00", z] = m;
  const local = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  const tz = (params.match(/TZID=([^;:]+)/) || [])[1];
  if (z || !tz) return new Date(local).toISOString();
  try { let utc = local - tzOffset(local, tz); utc = local - tzOffset(utc, tz); return new Date(utc).toISOString(); } catch { return new Date(local).toISOString(); }
}
function parseICS(text) {
  const out = [];
  for (const block of icsUnfold(text).split("BEGIN:VEVENT").slice(1)) {
    const body = block.split("END:VEVENT")[0], ev = {};
    for (const line of body.split("\n")) {
      const m = line.match(/^([A-Z-]+)((?:;[^:]*)?):(.*)$/); if (!m) continue;
      const [, name, params, value] = m;
      if (name === "DTSTART") ev.start = icsDate(params, value);
      else if (name === "DTEND") ev.end = icsDate(params, value);
      else if (name === "SUMMARY") ev.summary = icsText(value);
      else if (name === "DESCRIPTION") ev.desc = icsText(value).slice(0, 1500);
      else if (name === "URL") ev.url = value.trim();
      else if (name === "UID") ev.uid = value.trim();
    }
    if (ev.start && ev.summary) out.push(ev);
  }
  return out;
}
async function loadBadgeBase(prevCache) {
  const fresh = prevCache?.fetched_at && Date.now() - Date.parse(prevCache.fetched_at) < BB_EVERY;
  if (fresh) return prevCache;
  try {
    const r = await fetch(BB_URL, { headers: { "User-Agent": "xdd-badge/1.0 (+https://github.com/xdd1Scuba/xdd-badge)", Accept: "text/calendar" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const cutoff = Date.now() - 14 * 864e5; // 只留還沒結束、或兩週內結束的活動
    const events = parseICS(await r.text()).filter(e => !e.end || Date.parse(e.end) > cutoff);
    console.log(`BadgeBase 行事曆：${events.length} 個活動（例：${events.slice(0, 3).map(e => `「${e.summary}」${e.url ? " " + e.url : ""}`).join("、")}）`);
    return { fetched_at: new Date().toISOString(), events };
  } catch (e) {
    console.log(`BadgeBase 行事曆讀取失敗（沿用上次的資料）：${e.message}`);
    return prevCache || null;
  }
}
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 這個活動提到這個徽章了嗎？set_id 出現在網址或文字裡，或徽章標題以完整字詞出現在活動標題／說明裡
function bbScore(ev, b) {
  const sum = (ev.summary || "").toLowerCase(), all = `${sum}\n${ev.desc || ""}\n${ev.url || ""}`.toLowerCase();
  const title = (b.title || "").toLowerCase().trim(), sid = b.set_id.toLowerCase();
  if (norm(ev.summary) === norm(b.title)) return 4;
  if (new RegExp(`(^|[^a-z0-9-])${escRe(sid)}([^a-z0-9-]|$)`).test(all) && sid.length >= 4) return 3;
  if (title.length >= 4 && new RegExp(`(^|[^a-z0-9])${escRe(title)}([^a-z0-9]|$)`).test(sum)) return 2;
  if (title.length >= 8 && new RegExp(`(^|[^a-z0-9])${escRe(title)}([^a-z0-9]|$)`).test(all)) return 1;
  return 0;
}

async function appToken() {
  const r = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CID, client_secret: SECRET, grant_type: "client_credentials" }),
  });
  if (!r.ok) throw new Error(`取得 App Token 失敗：${r.status} ${await r.text()}`);
  return (await r.json()).access_token;
}

async function fetchGlobalBadges(token) {
  const r = await fetch("https://api.twitch.tv/helix/chat/badges/global", {
    headers: { "Client-Id": CID, Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`讀取全域徽章失敗：${r.status} ${await r.text()}`);
  const { data } = await r.json();
  const out = [];
  for (const set of data) {
    for (const v of set.versions) {
      out.push({
        set_id: set.set_id,
        id: v.id,
        title: v.title,
        description: v.description,
        click_action: v.click_action ?? null,
        click_url: v.click_url ?? null,
        image_url_1x: v.image_url_1x,
        image_url_2x: v.image_url_2x,
        image_url_4x: v.image_url_4x,
      });
    }
  }
  return out;
}

// ---- Drops 活動（Twitch 網頁內部介面，需要 TWITCH_USER_TOKEN；失敗時不影響徽章更新）----
let GQL_CLIENT = "kimne78kx3ncx6brgo4mv6wki5h1ko"; // Twitch 網頁版；驗證後會改用憑證實際所屬的 client
const HASH = {
  ViewerDropsDashboard: "5a4da2ab3d5b47c9f9ce864e727b2cb346af1e3ea8b897fe8f704a97ff017619",
  DropCampaignDetails: "039277bf98f3130929262cc7c6efd9c141ca3749cb6dca442fc8ead9a53f77c1",
};
function cleanToken() {
  return String(USER_TOKEN || "").trim().replace(/^["']|["']$/g, "").replace(/^(OAuth|Bearer)\s+/i, "").trim();
}
// 用 Twitch 官方驗證端點確認憑證，只印帳號名稱，不印憑證內容
async function validateToken() {
  const tk = cleanToken();
  console.log(`  憑證長度 ${tk.length} 字元${/^[a-z0-9]+$/.test(tk) ? "" : "（含有英數字以外的字元，可能複製錯了）"}`);
  const r = await fetch("https://id.twitch.tv/oauth2/validate", { headers: { Authorization: `OAuth ${tk}` } });
  if (r.status === 401) {
    console.warn("  驗證結果：Twitch 表示這個憑證無效或已過期。請重新複製 auth-token，或確認該帳號沒有登出。");
    return false;
  }
  const j = await r.json().catch(() => ({}));
  if (j.client_id) GQL_CLIENT = j.client_id; // 憑證與 Client-Id 必須成對
  console.log(`  驗證結果：有效，帳號 ${j.login || "?"}，client ${j.client_id || "?"}${j.expires_in ? `，剩餘 ${Math.round(j.expires_in / 86400)} 天` : ""}`);
  return true;
}
async function gqlPost(body) {
  const r = await fetch("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: { "Client-Id": GQL_CLIENT, Authorization: `OAuth ${cleanToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error(`HTTP ${r.status}：${text.slice(0, 200)}`); }
  const one = Array.isArray(j) ? j[0] : j;
  if (!r.ok || one.errors || one.error) throw new Error(`HTTP ${r.status}：${JSON.stringify(one.errors || one.error || one).slice(0, 300)}`);
  return one.data;
}
const persisted = (op, variables) => gqlPost({ operationName: op, variables, extensions: { persistedQuery: { version: 1, sha256Hash: HASH[op] } } });
const raw = (query, variables = {}) => gqlPost({ query, variables });

async function listCampaigns() {
  try {
    const d = await persisted("ViewerDropsDashboard", { fetchRewardCampaigns: true });
    if (!d?.currentUser) throw new Error("沒有 currentUser，token 可能無效或已過期");
    return { userId: d.currentUser.id, camps: d.currentUser.dropCampaigns || [], rewards: d.rewardCampaignsAvailableToUser || [], via: "persisted" };
  } catch (e) {
    console.warn(`  方式一（ViewerDropsDashboard）失敗：${e.message}`);
  }
  const d = await raw(`query { currentUser { id dropCampaigns { id name status startAt endAt game { displayName } } } }`);
  if (!d?.currentUser) throw new Error("沒有 currentUser，token 可能無效或已過期");
  return { userId: d.currentUser.id, camps: d.currentUser.dropCampaigns || [], rewards: [], via: "raw" };
}
let detailWarned = false;
async function campaignDetail(userId, id) {
  try {
    const d = await persisted("DropCampaignDetails", { channelLogin: userId, dropID: id });
    if (d?.user?.dropCampaign) return d.user.dropCampaign;
    throw new Error("回應中沒有 dropCampaign");
  } catch (e) {
    if (!detailWarned) { console.warn(`  方式一（DropCampaignDetails）失敗，改用方式二：${e.message}`); detailWarned = true; }
  }
  const d = await raw(
    `query($u:ID!,$c:ID!){ user(id:$u){ dropCampaign(id:$c){ id name startAt endAt game { displayName } timeBasedDrops { name requiredMinutesWatched requiredSubs startAt endAt benefitEdges { benefit { name distributionType imageAssetURL } } } } } }`,
    { u: userId, c: id }
  );
  return d?.user?.dropCampaign;
}

async function fetchDropCampaigns() {
  if (!USER_TOKEN) { console.log("未設定 TWITCH_USER_TOKEN，略過 Drops 活動時間"); return null; }
  try {
    console.log("讀取 Drops 活動…");
    if (!(await validateToken())) return null;
    const ctx = await listCampaigns();
    const camps = ctx.camps.filter(c => !c.status || ["ACTIVE", "UPCOMING"].includes(c.status));
    console.log(`  找到 ${camps.length} 個 Drops 活動（${ctx.via}）`);
    const out = [];
    for (const c of camps) {
      try {
        const d = await campaignDetail(ctx.userId, c.id);
        for (const drop of d?.timeBasedDrops || []) {
          for (const { benefit } of drop.benefitEdges || []) {
            if (benefit?.distributionType !== "BADGE") continue;
            out.push({
              reward: benefit.name, campaign: c.name, game: c.game?.displayName || d.game?.displayName || null,
              start: drop.startAt || c.startAt, end: drop.endAt || c.endAt,
              minutes: drop.requiredMinutesWatched || null, subs: drop.requiredSubs || null, source: "drops",
            });
          }
        }
      } catch (e) {
        console.warn(`  活動「${c.name}」讀取失敗：${e.message}`);
      }
      await new Promise(r => setTimeout(r, 150));
    }
    // 非 Drops 的獎勵活動（例如 TwitchCon、官方活動）
    for (const rc of ctx.rewards) {
      for (const rw of rc.rewards || []) {
        out.push({ reward: rw.name, campaign: rc.name, game: rc.game?.displayName || null, start: rc.startsAt || rc.startAt, end: rc.endsAt || rc.endAt, minutes: null, subs: null, source: "drops", maybe: true });
      }
    }
    console.log(`  共 ${out.length} 個徽章獎勵`);
    return out;
  } catch (e) {
    console.warn(`Drops 讀取失敗（不影響徽章更新）：${e.message}`);
    return null; // null = 這次讀不到，保留舊的活動資料
  }
}

// ---- Discord 通知 ----
// kind = "new"：Twitch API 出現新徽章；kind = "live"：活動開始，現在可以解鎖
const ts = iso => Math.floor(Date.parse(iso) / 1000);
const reqText = c => (c?.subs ? `訂閱或贈送 ${c.subs} 份訂閱` : c?.minutes ? `觀看 ${c.minutes} 分鐘` : "");
function embedFor(b, kind) {
  const c = b.campaign;
  const links = [
    kind === "new" && SITE_URL ? `[補活動時間](${SITE_URL}admin.html#b=${encodeURIComponent(`${b.set_id}/${b.id}`)})` : null,
    SITE_URL ? `[徽章頁面](${SITE_URL}#b-${b.set_id}-v${b.id})` : null,
    "[Twitch Drops](https://www.twitch.tv/drops/campaigns)",
  ].filter(Boolean).join("・");
  const lines = kind === "new"
    ? [b.description, c?.start ? `活動：<t:${ts(c.start)}:f>${c.end ? ` → <t:${ts(c.end)}:f>` : ""}` : "尚未設定活動時間", links]
    : [
        [c.game, reqText(c)].filter(Boolean).join("・"),
        c.end ? `<t:${ts(c.end)}:R>結束（<t:${ts(c.end)}:f>）` : "結束時間未公布",
        links,
      ];
  return {
    title: kind === "new" ? b.title : `現在可以取得：${b.title}`,
    description: lines.filter(Boolean).join("\n\n"),
    url: SITE_URL ? `${SITE_URL}#b-${b.set_id}-v${b.id}` : undefined,
    thumbnail: { url: b.image_url_4x },
    footer: { text: `${b.set_id} · v${b.id}` },
    color: kind === "new" ? 0x9147ff : 0x00b37e,
  };
}
async function notifyDiscord(list, kind) {
  if (!WEBHOOK || !list.length) return false;
  let ok = true;
  for (let i = 0; i < list.length; i += 10) { // Discord 一則訊息最多 10 張卡片
    const chunk = list.slice(i, i + 10);
    const content = i ? "" : kind === "new"
      ? `偵測到 ${list.length} 個新的 Twitch 全域徽章，記得到 Drops 頁面確認活動時間。`
      : `${list.length} 個徽章的活動已經開始，現在可以解鎖。`;
    try {
      const r = await fetch(WEBHOOK, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "徽章圖鑑", content, embeds: chunk.map(b => embedFor(b, kind)) }) });
      if (r.ok) console.log(`Discord 通知已送出（${kind === "new" ? "新徽章" : "開始可取得"} ${chunk.length} 個）`);
      else { ok = false; console.warn(`Discord 通知失敗：HTTP ${r.status} ${await r.text()}`); }
    } catch (e) { ok = false; console.warn(`Discord 通知失敗：${e.message}`); }
  }
  return ok;
}

// ---- main ----
const now = new Date().toISOString();
const prev = await readJSON(DATA, { badges: [] });
const manual = await readJSON(MANUAL, {});
const prevMap = new Map(prev.badges.map(b => [key(b.set_id, b.id), b]));
const firstRun = prev.badges.length === 0;

const token = await appToken();
const live = await fetchGlobalBadges(token);
const liveKeys = new Set(live.map(b => key(b.set_id, b.id)));
const drops = await fetchDropCampaigns();

const merged = [];
const added = [];
for (const b of live) {
  const k = key(b.set_id, b.id);
  const old = prevMap.get(k);
  const rec = {
    ...b,
    first_seen: old?.first_seen || now,
    baseline: old ? !!old.baseline : firstRun, // 第一次執行時已存在的徽章，無法得知實際上線日
    removed_at: null,
    campaign: old?.campaign || null,
    notified: old?.notified || {},
  };
  if (!old) added.push(rec);
  merged.push(rec);
}
// Twitch 移除的徽章保留紀錄
for (const old of prev.badges) {
  if (!liveKeys.has(key(old.set_id, old.id))) merged.push({ ...old, removed_at: old.removed_at || now });
}

// 官方說明的中文翻譯：Worker 用 Workers AI 翻好放在 /translations（{英文原文: 中文}），寫進 description_zh。
// Overlay 的備註沒手動填時會用它（中文）＋官方原文（英文）。讀不到時保留上次的翻譯。
const ZH_URL = process.env.TRANSLATIONS_URL || "https://badge-notifier.lwldoge.workers.dev/translations";
let zhMap = null;
try {
  const r = await fetch(ZH_URL, { signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  if (j.ok && j.zh && typeof j.zh === "object") zhMap = j.zh;
} catch (e) { console.log(`讀不到說明翻譯（沿用上次的）：${e.message}`); }
for (const b of merged) {
  const old = prevMap.get(key(b.set_id, b.id));
  const zh = zhMap?.[String(b.description || "").trim()] || (old?.description === b.description ? old?.description_zh : null);
  if (zh) b.description_zh = zh; else delete b.description_zh;
}
if (zhMap) console.log(`說明翻譯：${merged.filter(b => b.description_zh).length} / ${merged.length} 個徽章有中文`);

// 套用 Drops 活動時間（以獎勵名稱比對徽章標題）
if (drops) {
  const used = new Set();
  const live = merged.filter(b => !b.removed_at);
  const byTitle = new Map();
  for (const b of live) { const k = norm(b.title); if (!byTitle.has(k)) byTitle.set(k, []); byTitle.get(k).push(b); }
  for (const d of drops) {
    const n = norm(d.reward);
    let hits = byTitle.get(n) || live.filter(b => norm(b.set_id) === n);
    if (!hits.length && n.length >= 6) hits = live.filter(b => { const t = norm(b.title); return t.length >= 6 && (t.includes(n) || n.includes(t)); });
    if (!hits.length) { if (!d.maybe) console.log(`  未配對：「${d.reward}」（${d.campaign}）`); continue; }
    // 同名多版本時，取最新偵測到的那一個
    const b = hits.sort((x, y) => y.first_seen.localeCompare(x.first_seen))[0];
    const { maybe, ...camp } = d;
    b.campaign = camp; used.add(key(b.set_id, b.id));
  }
  console.log(`  已配對 ${used.size} 個徽章的活動時間`);
}
// 套用 BadgeBase.de 行事曆的時間（每次重新配對；手動或 Drops 已有時間的不動）
const bbCache = await loadBadgeBase(prev.badgebase);
for (const b of merged) if (String(b.campaign?.source || "").startsWith("badgebase")) b.campaign = null;
if (bbCache?.events?.length) {
  const recent = Date.now() - 180 * 864e5; // 只處理半年內偵測到的新徽章
  const near = ev => Math.abs(Date.parse(ev.start) - Date.now());
  let n = 0;
  for (const b of merged) {
    if (b.removed_at || b.baseline || Date.parse(b.first_seen) < recent) continue;
    if (manual[key(b.set_id, b.id)]?.start) continue;               // 手動填過時間 → 以手動為準
    if (b.campaign?.start && b.campaign.source !== "manual") continue; // Drops 等其他來源已有時間
    let best = null, bs = 0;
    for (const ev of bbCache.events) {
      const sc = bbScore(ev, b);
      if (sc > bs || (sc && sc === bs && near(ev) < near(best))) { best = ev; bs = sc; }
    }
    if (!best) continue;
    b.campaign = { start: best.start, ...(best.end ? { end: best.end } : {}), source: "badgebase", auto_title: best.summary, ...(best.url ? { auto_url: best.url } : {}) };
    n++;
  }
  console.log(`  BadgeBase 補上 ${n} 個徽章的活動時間`);
}

// 手動資料最優先：data/campaigns.manual.json 以 "set_id/版本" 為 key（"_" 開頭的 key 是說明與 Overlay 設定，不是徽章）
// type（sub／free／other）、column（Overlay 位置）、cmd（Overlay 指令欄）與 reviewed（已確認）是徽章本身的屬性，放在徽章上，不混進 campaign
const CAMPAIGN_FIELDS = ["game", "start", "end", "minutes", "subs", "note", "note_extra", "site_note", "site_note_en", "drop_id", "drop_src"]; // site_note：徽章圖鑑網的備註（Markdown，跟 Overlay 的 note／note_extra 分開）
for (const b of merged) {
  const m = manual[key(b.set_id, b.id)];
  // 上次由手動資料產生的活動先清掉再重新套用，控制台刪掉的欄位（或整筆刪除）才會真的消失
  if (b.campaign?.source === "manual") b.campaign = null;
  else if (b.campaign?.source === "drops+manual") b.campaign = { ...b.campaign, source: "drops" };
  b.type = m?.type || null;
  b.column = m?.column || null;
  b.cmd = m?.cmd || null; // Overlay 指令欄文字
  b.reviewed = !!m?.reviewed;
  const camp = Object.fromEntries(CAMPAIGN_FIELDS.filter(f => m?.[f] != null && m[f] !== "").map(f => [f, m[f]]));
  const src = b.campaign?.source;
  if (Object.keys(camp).length) b.campaign = { ...(b.campaign || {}), ...camp, source: src === "drops" ? "drops+manual" : src === "badgebase" ? "badgebase+manual" : "manual" };
}

merged.sort((a, b) => (b.first_seen.localeCompare(a.first_seen)) || a.set_id.localeCompare(b.set_id) || Number(a.id) - Number(b.id));

// 通知：新徽章，以及活動剛開始的徽章（每個活動開始時間只通知一次）
const isLive = b => !b.removed_at && b.campaign?.start && Date.parse(b.campaign.start) <= Date.now()
  && (!b.campaign.end || Date.parse(b.campaign.end) > Date.now());
const markLive = b => { b.notified = { ...(b.notified || {}), live: b.campaign.start }; };
const addedKeys = new Set(added.map(b => key(b.set_id, b.id)));
if (firstRun) {
  console.log("第一次執行，不發送通知");
  merged.filter(isLive).forEach(markLive);
} else {
  if (added.length) await notifyDiscord(added, "new");
  merged.filter(b => addedKeys.has(key(b.set_id, b.id)) && isLive(b)).forEach(markLive); // 新徽章通知已含時間，不重複發
  const startedNow = merged.filter(b => isLive(b) && !addedKeys.has(key(b.set_id, b.id)) && b.notified?.live !== b.campaign.start);
  if (startedNow.length && (await notifyDiscord(startedNow, "live"))) startedNow.forEach(markLive);
}

const out = { updated_at: now, count: merged.length, badges: merged, ...(bbCache ? { badgebase: bbCache } : {}) };
// 比對時不看更新時間與行事曆的抓取時間，內容真的有變才存檔
const strip = o => JSON.stringify({ ...o, updated_at: null, badgebase: o.badgebase ? { ...o.badgebase, fetched_at: null } : null });
const before = strip(prev);
const after = strip(out);
if (before === after) {
  console.log(`沒有變化（共 ${merged.length} 個徽章）`);
} else {
  await mkdir("data", { recursive: true });
  await writeFile(DATA, JSON.stringify(out, null, 1));
  console.log(`已更新：共 ${merged.length} 個，新增 ${added.length} 個${added.length ? "：" + added.map(b => b.title).join("、") : ""}`);
}
