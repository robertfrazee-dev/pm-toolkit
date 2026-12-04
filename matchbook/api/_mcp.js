// Matchbook as an MCP server, so people can ask Claude (or any MCP client) about going out in Manhattan.
// Streamable HTTP, stateless: POST /mcp with one JSON-RPC message, JSON back (no SSE stream, no sessions).
// Served by api/boards.js (op=mcp) through a rewrite, so it doesn't use up a serverless function.
//
// Tools:
//   search_places     Google Places search in Manhattan, by vibe, neighborhood, price and when you're going
//   whats_popping     tonight's activity from real Matchbook groups (neighborhoods, bars, places)
//   best_of           a "Best ___" list (Google ratings, then moved by Matchbook votes and group picks)
//   start_group_pick  start a swipe deck for the group and get the invite link
//
// Google's content is fetched live and passed through, never stored; every answer credits Google Maps.
import { send, body, clientIp, allow, underDailyCap, bump } from "./_lib.js";
import { HOODS, HOOD_NAMES, matchHood, inManhattan, hoodOf, whereFrom, BOARDS, boardBySlug, candidates, scored } from "./_best.js";
import { PRICE_LEVELS, CHAINS, shape, findPlaces, openAt } from "./_places.js";
import { trending } from "./_trending.js";
import deckHandler from "./deck.js";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MIDTOWN = { latitude: 40.758, longitude: -73.9855 };
const CREDIT = "Place info from Google Maps.";

// ---------- when ("tonight", "saturday" + "9pm") in New York time ----------
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function nyNow(t = Date.now()) {
  const f = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "long", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { day: DAYS.indexOf(f.weekday.toLowerCase()), min: (+f.hour % 24) * 60 + +f.minute };
}
export function parseTime(s) {
  const m = String(s || "").trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/);
  if (!m) return null;
  let h = +m[1]; const mi = +(m[2] || 0), ap = m[3]?.[0];
  if (h > 23 || mi > 59 || (ap && (h < 1 || h > 12))) return null;
  if (ap === "p" && h < 12) h += 12;
  if (ap === "a" && h === 12) h = 0;
  if (!ap && h >= 1 && h <= 11) h += 12; // "9" means 9pm when you're going out
  return h * 60 + mi;
}
const clock = (min) => { const h = Math.floor(min / 60) % 24, m = min % 60; return `${h % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""}${h < 12 ? "am" : "pm"}`; };
// → { day, min, at, label } (the deck's own "when"), or null when there's no time.
export function whenFrom(dayText, timeText, now = Date.now()) {
  const min = parseTime(timeText); if (min == null) return null;
  const { day: today, min: nowMin } = nyNow(now), d = String(dayText || "tonight").trim().toLowerCase();
  let off;
  if (!d || d === "today" || d === "tonight" || d === "now") off = 0;
  else if (d === "tomorrow") off = 1;
  else { const i = DAYS.findIndex((x) => x.startsWith(d.slice(0, 3))); if (i < 0) return null; off = (i - today + 7) % 7; }
  if (off === 0 && min < 5 * 60 && nowMin >= 5 * 60) off = 1; // "tonight at 1am" is after midnight
  if (off === 0 && min < nowMin - 60) off = 7; // a time already past today means next week
  const day = (today + off) % 7, at = now + ((off * 1440) + min - nowMin) * 60e3;
  const night = Math.max(0, min < 5 * 60 ? off - 1 : off); // 1am belongs to the night before
  const evening = min >= 17 * 60 || min < 5 * 60;
  const name = night === 0 ? (evening ? "Tonight" : "Today") : night === 1 ? "Tomorrow" : SHORT[(today + night) % 7];
  return { day, min, at, label: `${name} ${clock(min)}` };
}

// ---------- where ----------
function placeOf(hoodText) {
  if (!hoodText) return { label: "Manhattan", center: MIDTOWN, radius: 3.5, hood: null };
  const hood = matchHood(hoodText);
  if (!hood) return null;
  const [, lat, lng] = HOODS.find(([n]) => n === hood);
  return { label: hood, center: { latitude: lat, longitude: lng }, radius: 0.6, hood };
}
const badHood = (h) => `I don't know "${h}" as a Manhattan neighborhood. Matchbook covers Manhattan only. Try one of: ${HOOD_NAMES.join(", ")}.`;

// ---------- output ----------
const stars = (p) => (p.rating ? `★${p.rating}${p.ratings ? ` (${p.ratings.toLocaleString("en-US")})` : ""}` : "");
const line = (p, i, extra = "") => `${i + 1}. ${p.name}${[p.kind, p.hood, stars(p), p.price].filter(Boolean).length ? " — " + [p.kind, p.hood, stars(p), p.price].filter(Boolean).join(" · ") : ""}${extra ? ` · ${extra}` : ""}${p.maps ? `\n   ${p.maps}` : ""}`;
const brief = (p) => ({ name: p.name, kind: p.kind || "", neighborhood: p.hood || "", address: p.address || "", rating: p.rating ?? null, ratings: p.ratings || 0, price: p.price || "", google_maps: p.maps || "", website: p.website || "" });
const result = (text, data) => ({ content: [{ type: "text", text }], structuredContent: data });
class ToolError extends Error {}

// ---------- tools ----------
const HOOD_PROP = { type: "string", description: `A Manhattan neighborhood, e.g. "West Village", "LES", "FiDi", "Murray Hill". Leave out for all of Manhattan.` };
const WHEN_PROPS = {
  day: { type: "string", description: `"tonight", "tomorrow" or a weekday like "saturday". New York time. Defaults to tonight.` },
  time: { type: "string", description: `When the group is going, e.g. "9pm", "8:30pm", "1am". Places Google lists as closed then are left out.` },
};
export const TOOLS = [
  {
    name: "search_places",
    title: "Search places in Manhattan",
    description: "Find bars, restaurants and things to do in Manhattan that fit a vibe (e.g. \"cozy wine bar\", \"cheap tacos\", \"rooftop with a view\"), optionally in one neighborhood, under a price and open at a given time. Returns up to 10 places with rating, price and a Google Maps link.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What they're in the mood for, in plain words." },
        neighborhood: HOOD_PROP,
        max_price: { type: "integer", minimum: 1, maximum: 4, description: "1 = $, 2 = $$, 3 = $$$, 4 = $$$$." },
        ...WHEN_PROPS,
        limit: { type: "integer", minimum: 1, maximum: 10, description: "How many places (default 8)." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "whats_popping",
    title: "What's popping tonight",
    description: "Where Manhattan is going out right now, from real Matchbook activity only (groups swiping, matching, picking winners, checking in, saying \"I'm in\"). Never paid placement. Shows the busiest neighborhoods and the bars and places groups are picking. If tonight is quiet it falls back to this week, then this month, and says so.",
    inputSchema: { type: "object", properties: { neighborhood: HOOD_PROP, bars_only: { type: "boolean", description: "Only bars." } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "best_of",
    title: "Best of a category",
    description: "Matchbook's ranking for a category in Manhattan or one neighborhood, e.g. pizza, dive bars, rooftops, date night. Starts from Google ratings weighted by review count, then moves with Matchbook head-to-head votes and the places real groups pick.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", enum: BOARDS.map((b) => b.slug), description: "Which list." },
        neighborhood: HOOD_PROP,
        limit: { type: "integer", minimum: 1, maximum: 15, description: "How many (default 10)." },
      },
      required: ["category"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "start_group_pick",
    title: "Start a group pick",
    description: "Can't agree where to go? Start a Matchbook deck: up to 20 places that fit the vibe, open when the group is going. Returns a link to share with the group; everyone swipes on their phone (no app or account needed), the matches get ranked, and Matchbook picks the winner. Use when someone is deciding with friends.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What the group is in the mood for, e.g. \"cocktail bars\", \"sushi\", \"something fun\"." },
        neighborhood: HOOD_PROP,
        max_price: { type: "integer", minimum: 1, maximum: 4, description: "1 = $ … 4 = $$$$." },
        ...WHEN_PROPS,
        count: { type: "integer", minimum: 5, maximum: 20, description: "How many places to swipe on (default 12)." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const int = (v, lo, hi, d) => (Number.isInteger(+v) && +v >= lo && +v <= hi ? +v : d);
function whenArg(a) {
  if (!a.time) return null;
  const w = whenFrom(a.day, a.time);
  if (!w) throw new ToolError(`I couldn't read "${a.day || "tonight"} ${a.time}". Use a day like "tonight", "tomorrow" or "friday" and a time like "9pm".`);
  return w;
}

async function searchPlaces(a, ip) {
  const q = str(a.query, 80); if (!q) throw new ToolError("Say what you're looking for.");
  const where = placeOf(str(a.neighborhood, 40)); if (!where) throw new ToolError(badHood(a.neighborhood));
  const when = whenArg(a), max = int(a.max_price, 1, 4, 0), limit = int(a.limit, 1, 10, 8);
  if (!(await allow(`rl:mcp:search:${ip}`, 300, 3600))) throw new ToolError("That's a lot of searches. Try again in a bit.");
  if (!(await underDailyCap("mcp_search", Number(process.env.MCP_DAILY_LIMIT) || 1000))) throw new ToolError("Matchbook's search is resting for today. Try again tomorrow.");
  const kept = await findPlaces({
    textQuery: `${q} in ${where.hood ? where.hood + ", " : ""}Manhattan, New York`, center: where.center, radius: where.radius,
    openNow: !when, when: when ? { day: when.day, min: when.min } : undefined, priceLevels: max ? PRICE_LEVELS.slice(0, max) : [], skipChains: !CHAINS.test(q),
  }, { want: limit * 2 });
  const places = kept.map((p, i) => shape(p, i, where.center)).filter((p) => inManhattan(p.lat, p.lng)).map((p) => ({ ...p, hood: hoodOf(p.lat, p.lng) }))
    .filter((p) => !where.hood || p.hood === where.hood || p.distance <= where.radius).slice(0, limit);
  const whenText = when ? `open ${when.label}` : "open now";
  if (!places.length) return result(`Nothing on Google Maps matched "${q}" in ${where.label} (${whenText}). Try a looser description or another neighborhood.`, { places: [] });
  const text = [`${places.length} for "${q}" in ${where.label}, ${whenText}:`, ...places.map((p, i) => line(p, i, p.summary)), "", `Deciding with friends? start_group_pick turns this into a swipe vote. ${CREDIT}`].join("\n");
  return result(text, { where: where.label, when: when?.label || "now", places: places.map((p) => ({ ...brief(p), summary: p.summary, open_then: when ? openAt(p.hours, when.day, when.min) : p.openNow })) });
}

const WINDOW = { tonight: "tonight", week: "this week", month: "this month" };
function why(p) {
  const bits = [];
  if (p.commit) bits.push(`${p.commit} going`);
  if (p.win) bits.push(`picked by ${p.win} ${p.win === 1 ? "crew" : "crews"}`);
  if (p.checkin) bits.push(`${p.checkin} check-ins`);
  if (p.match) bits.push(`on ${p.match} ${p.match === 1 ? "shortlist" : "shortlists"}`);
  if (!bits.length && p.yes) bits.push(`${p.yes} swipe yeses`);
  return bits.join(", ");
}
async function whatsPopping(a) {
  const hoodText = str(a.neighborhood, 40), hood = hoodText ? matchHood(hoodText) : null;
  if (hoodText && !hood) throw new ToolError(badHood(hoodText));
  const where = await whereFrom(hood ? { hood } : {});
  let out; for (const w of ["tonight", "week", "month"]) { out = await trending(w, where); if (out.places.length) break; }
  const list = (a.bars_only ? out.bars : out.places).slice(0, 8), label = where.kind === "hood" ? where.label : "Manhattan";
  if (!list.length) return result(`It's quiet on Matchbook in ${label} so far. Nothing here is paid placement, so the list only fills in when groups start swiping. search_places can still find good spots.`, { window: null, places: [], neighborhoods: [] });
  const fell = out.window !== "tonight" ? ` (tonight is quiet so far, so this is ${WINDOW[out.window]})` : "";
  const hoods = where.kind === "hood" ? [] : out.hoods.slice(0, 7);
  const text = [
    `What's popping in ${label}, ${WINDOW[out.window]}${fell}. From real Matchbook groups, never paid.`,
    ...(hoods.length ? ["", "Busiest neighborhoods:", ...hoods.map((h, i) => `${i + 1}. ${h.hood} — ${h.spots} ${h.spots === 1 ? "spot" : "spots"}${h.top ? `, led by ${h.top.name}` : ""}`)] : []),
    "", a.bars_only ? "Bars:" : "Places:", ...list.map((p, i) => line(p, i, why(p))), "", CREDIT,
  ].join("\n");
  return result(text, { window: out.window, where: label, neighborhoods: hoods.map((h) => ({ name: h.hood, spots: h.spots, activity: h.points, top: h.top?.name || null })), places: list.map((p) => ({ ...brief(p), activity: p.points, going: p.commit, crews_picked: p.win, check_ins: p.checkin, shortlists: p.match })) });
}

async function bestOf(a) {
  const b = boardBySlug[a.category]; if (!b) throw new ToolError(`Pick a category: ${BOARDS.map((x) => x.slug).join(", ")}.`);
  const hoodText = str(a.neighborhood, 40), hood = hoodText ? matchHood(hoodText) : null;
  if (hoodText && !hood) throw new ToolError(badHood(hoodText));
  const where = await whereFrom(hood ? { hood } : {}), limit = int(a.limit, 1, 15, 10);
  const list = (await scored(b, await candidates(b, where))).slice(0, limit);
  const label = where.kind === "hood" ? where.label : "Manhattan";
  if (!list.length) return result(`No ${b.short.toLowerCase()} spots turned up in ${label}. Try all of Manhattan.`, { places: [] });
  const text = [`${b.emoji} ${b.title} in ${label} (Matchbook's ranking):`, ...list.map((p, i) => line(p, i, [p.wins ? `picked by ${p.wins} ${p.wins === 1 ? "group" : "groups"}` : "", p.votes ? `${p.votes} head-to-head votes` : ""].filter(Boolean).join(", "))), "", CREDIT].join("\n");
  return result(text, { category: b.slug, title: b.title, where: label, places: list.map((p, i) => ({ rank: i + 1, ...brief(p), group_picks: p.wins, votes: p.votes })) });
}

// The deck itself is made by api/deck.js, same as the app (same caps and checks), from the neighborhood's center.
function callDeck(payload, ip) {
  return new Promise((resolve, reject) => {
    const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(s) { try { resolve({ status: this.statusCode, body: JSON.parse(s || "{}") }); } catch (e) { reject(e); } } };
    Promise.resolve(deckHandler({ method: "POST", url: "/api/deck", body: payload, headers: { "x-forwarded-for": ip }, socket: {} }, res)).catch(reject);
  });
}
async function startGroupPick(a, ip, origin) {
  const q = str(a.query, 80); if (!q) throw new ToolError("Say what the group is in the mood for.");
  const where = placeOf(str(a.neighborhood, 40)); if (!where) throw new ToolError(badHood(a.neighborhood));
  const when = whenArg(a), max = int(a.max_price, 1, 4, 0);
  const r = await callDeck({
    mood: q, category: "any", lat: where.center.latitude, lng: where.center.longitude, areaLabel: where.label, radiusMi: where.hood ? 0.75 : 3.5,
    count: int(a.count, 5, 20, 12), maxPrice: max || undefined, openNow: !when,
    ...(when ? { whenDay: when.day, whenMin: when.min, whenAt: when.at, whenLabel: when.label } : {}),
  }, `mcp:${ip}`);
  if (r.status !== 201) throw new ToolError(r.body.error || "Couldn't start the deck. Try again in a minute.");
  const link = `${origin}/j/${r.body.code}`;
  return result([
    `Deck ready: ${q} in ${where.label}${when ? `, ${when.label}` : ", open now"}.`,
    `Share this link with the group: ${link}`,
    "Everyone swipes yes or no on their phone (no app or sign-up). Places with enough yeses become matches, the group ranks them, and Matchbook picks the winner.",
  ].join("\n"), { code: r.body.code, link, where: where.label, when: when?.label || "now" });
}

async function callTool(name, args, ctx) {
  const a = args && typeof args === "object" ? args : {};
  if (name === "search_places") return searchPlaces(a, ctx.ip);
  if (name === "whats_popping") return whatsPopping(a);
  if (name === "best_of") return bestOf(a);
  if (name === "start_group_pick") return startGroupPick(a, ctx.ip, ctx.origin);
  return null;
}

// ---------- JSON-RPC ----------
const INSTRUCTIONS = "Matchbook helps groups decide where to go out in Manhattan (Manhattan only). Use search_places to find spots, whats_popping for where groups are actually going tonight, best_of for a category ranking, and start_group_pick when friends need to decide together: share the link it returns. Link places with their Google Maps URL.";
const reply = (id, r) => ({ jsonrpc: "2.0", id, result: r });
const error = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export async function rpc(msg, ctx) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(msg?.id, -32600, "Invalid request");
  const { id, method, params = {} } = msg;
  if (id === undefined) return null; // a notification: nothing to say back
  if (method === "initialize") {
    const v = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0];
    return reply(id, { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "matchbook", title: "Matchbook", version: "1.0.0" }, instructions: INSTRUCTIONS });
  }
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: TOOLS });
  if (method === "tools/call") {
    try {
      const out = await callTool(params.name, params.arguments, ctx);
      if (!out) return error(id, -32602, `Unknown tool: ${params.name}`);
      await bump(`mcp_${params.name}`);
      return reply(id, out);
    } catch (e) {
      if (e instanceof ToolError) return reply(id, { content: [{ type: "text", text: e.message }], isError: true });
      console.error("mcp", e);
      return reply(id, { content: [{ type: "text", text: e.friendly || "Matchbook couldn't answer that right now. Try again in a minute." }], isError: true });
    }
  }
  return error(id, -32601, `Method not found: ${method}`);
}

export async function mcp(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Authorization");
    res.statusCode = 204; return res.end();
  }
  // No server-to-client stream: GET is "not offered" per the spec.
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, error(null, -32000, "Use POST.")); }
  const msg = body(req);
  if (Array.isArray(msg)) return send(res, 400, error(null, -32600, "Send one message per request."));
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "pm-toolkit-matchbook.vercel.app");
  const ctx = { ip: clientIp(req), origin: `${/^(localhost|127\.)/.test(host) ? "http" : "https"}://${host}` };
  const out = await rpc(msg, ctx);
  if (!out) { res.statusCode = 202; return res.end(); }
  return send(res, 200, out);
}
