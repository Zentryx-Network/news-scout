// ─────────────────────────────────────────────────────────────────
// news-scout.mjs · Daily security/devops/hosting news digest
// ─────────────────────────────────────────────────────────────────
// Runs Mon-Fri at 12:00 Bogotá (17:00 UTC) via GitHub Actions.
// Pulls latest stories from a curated set of RSS feeds, scores by
// relevance to the Zentryx audience (developers / sysadmins / sec
// people), and emails the top 5 via Resend.
//
// No DB / no state: relevance window is the last 24h, so re-running
// on the same day shows roughly the same items. Running once daily
// is the intended cadence — duplicates aren't a problem in practice.
//
// ── Secrets ──────────────────────────────────────────────────────
//   Loaded transparently from .env.sealed via `sealed-env`. The same
//   encrypted file format works in Spring Boot (sealed-env-spring-
//   boot-starter) and here. Master key is read from .env.local in
//   dev or the SEALED_ENV_KEY env var in CI / prod.
//
// ── Local test ───────────────────────────────────────────────────
//   1. npm install
//   2. npx sealed-env init                   # creates .env.local with master key
//   3. cp .env.example .env && edit .env     # put real RESEND_API_KEY etc
//   4. npx sealed-env encrypt .env           # produces .env.sealed (commit this)
//   5. node scripts/news-scout.mjs --dry     # print to stdout, no send
//   6. node scripts/news-scout.mjs           # send for real
// ─────────────────────────────────────────────────────────────────

// sealed-env auto-loads .env.sealed → process.env at import time.
// Must be the FIRST import so the secrets exist before any other
// module reads them at module-init time.
import 'sealed-env/config';

const FEEDS = [
  { url: 'https://www.helpnetsecurity.com/feed/',          source: 'Help Net Security' },
  { url: 'https://feeds.feedburner.com/TheHackersNews',    source: 'The Hacker News'   },
  { url: 'https://www.bleepingcomputer.com/feed/',         source: 'BleepingComputer'  },
  { url: 'https://feeds.feedburner.com/securityweek',      source: 'SecurityWeek'      },
  { url: 'https://hnrss.org/frontpage?points=150&count=30', source: 'Hacker News'      },
];

// ── Relevance scoring ────────────────────────────────────────────
// Each keyword adds points if found in title or excerpt. Higher score
// = more likely to be Zentryx-worthy. Ties broken by recency.
//
// Adjust this list as you discover what your audience actually clicks.
const KEYWORDS = {
  // High signal — almost always worth covering
  10: [
    /\bCVE-20\d\d-/i, /\bzero-?day\b/i, /\bRCE\b/i, /\bremote code execution\b/i,
    /\bsupply.?chain\b/i, /\bnpm package\b/i, /\bpypi\b/i, /\bmalicious package\b/i,
    /\b(critical|severe) vulnerability\b/i, /\bunauthenticated\b/i,
    /\bprivilege escalation\b/i, /\bauth bypass\b/i,
  ],
  // Medium signal — relevant to dev / sysadmin audience
  5: [
    /\bkubernetes\b/i, /\bdocker\b/i, /\bnginx\b/i, /\bapache\b/i, /\bopenssl\b/i,
    /\bpostgres\b/i, /\bmysql\b/i, /\bredis\b/i, /\bmongodb\b/i,
    /\bcloudflare\b/i, /\baws\b/i, /\bazure\b/i, /\bgcp\b/i, /\bgoogle cloud\b/i,
    /\bgithub\b/i, /\bgitlab\b/i, /\bgit\b/i,
    /\bnode\.?js\b/i, /\bgolang\b/i, /\brust\b/i, /\bpython\b/i,
    /\bllm\b/i, /\bopenai\b/i, /\banthropic\b/i, /\bclaude\b/i, /\bollama\b/i,
    /\bssh\b/i, /\btls\b/i, /\bcertificate\b/i,
    /\bvps\b/i, /\bhosting\b/i, /\bdatacenter\b/i, /\bdata center\b/i,
    /\bdevops\b/i, /\bsre\b/i, /\bsysadmin\b/i,
  ],
  // Low signal — flag but secondary
  2: [
    /\bbreach\b/i, /\bransomware\b/i, /\bphishing\b/i, /\bmalware\b/i,
    /\bddos\b/i, /\bbotnet\b/i, /\binfostealer\b/i,
    /\bopen.?source\b/i, /\bself.?host\b/i,
  ],
  // Negative — likely off-topic / fluff
  '-5': [
    /\bsponsored\b/i, /\bpodcast episode\b/i, /\binterview\b/i,
    /\bopinion\b/i, /\bcareer advice\b/i, /\bjob market\b/i,
    /\b(women|diversity) in (tech|cyber)\b/i,
  ],
};

// ── RSS parsing (regex-based, no deps) ───────────────────────────
// We parse only the fields we use. RSS / Atom feeds in the wild are
// chaotic but the four fields we need (title, link, description,
// pubDate) are rendered consistently enough that regex is fine.
function parseFeed(xml, source) {
  const items = [];
  const itemRegex = /<item[\s>][\s\S]*?<\/item>|<entry[\s>][\s\S]*?<\/entry>/gi;
  for (const match of xml.matchAll(itemRegex)) {
    const block = match[0];
    items.push({
      title:       extract(block, ['title']) || '(no title)',
      link:        extract(block, ['link']) || '',
      description: stripHtml(extract(block, ['description', 'summary', 'content']) || ''),
      pubDate:     parseDate(extract(block, ['pubDate', 'published', 'updated', 'dc:date'])),
      source,
    });
  }
  return items;
}

function extract(block, tags) {
  for (const tag of tags) {
    // <tag>...</tag>
    const reA = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const mA = block.match(reA);
    if (mA) return decodeXml(stripCdata(mA[1].trim()));
    // <tag href="..."/>  (Atom <link>)
    const reB = new RegExp(`<${tag}[^>]*href=["']([^"']+)["']`, 'i');
    const mB = block.match(reB);
    if (mB) return mB[1];
  }
  return '';
}

function stripCdata(s) {
  return s.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}

function decodeXml(s) {
  return s
    .replace(/&amp;/g,  '&')
    .replace(/&lt;/g,   '<')
    .replace(/&gt;/g,   '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

function stripHtml(s) {
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseDate(raw) {
  if (!raw) return new Date(0);
  const d = new Date(raw);
  return isNaN(d.getTime()) ? new Date(0) : d;
}

// ── Scoring ──────────────────────────────────────────────────────
function score(item) {
  const haystack = `${item.title}\n${item.description}`;
  let total = 0;
  for (const [points, regexes] of Object.entries(KEYWORDS)) {
    for (const re of regexes) {
      if (re.test(haystack)) total += Number(points);
    }
  }
  // Recency multiplier — last 12h = 1.0, fades to 0.3 at 24h
  const ageH = (Date.now() - item.pubDate.getTime()) / 3_600_000;
  const recency = ageH <= 12 ? 1.0 : ageH <= 24 ? 0.7 : ageH <= 48 ? 0.3 : 0.1;
  return total * recency;
}

function timeAgo(date) {
  const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
  if (minutes < 60)    return `hace ${minutes}m`;
  if (minutes < 1440)  return `hace ${Math.floor(minutes / 60)}h`;
  return `hace ${Math.floor(minutes / 1440)}d`;
}

// ── Email rendering ──────────────────────────────────────────────
function renderEmail(items) {
  const today = new Date().toLocaleDateString('es-CO', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  });

  const itemsHtml = items.map((it, i) => `
    <tr>
      <td style="padding: 18px 0; border-bottom: 1px solid #18181b;">
        <div style="font-family: 'Geist Mono', ui-monospace, monospace; font-size: 11px; letter-spacing: 0.18em; text-transform: uppercase; color: #b49dff; margin-bottom: 6px;">
          ${String(i + 1).padStart(2, '0')} &middot; ${escapeHtml(it.source)} &middot; ${timeAgo(it.pubDate)}
        </div>
        <a href="${escapeAttr(it.link)}" style="text-decoration: none; color: #ffffff;">
          <div style="font-family: 'Space Grotesk', -apple-system, sans-serif; font-size: 17px; font-weight: 600; line-height: 1.3; letter-spacing: -0.01em; margin-bottom: 8px;">
            ${escapeHtml(it.title)}
          </div>
        </a>
        <div style="color: #a1a1aa; font-size: 14px; line-height: 1.55;">
          ${escapeHtml(truncate(it.description, 220))}
        </div>
        <a href="${escapeAttr(it.link)}" style="color: #b49dff; text-decoration: none; font-size: 13px; font-weight: 500; display: inline-block; margin-top: 10px;">
          Leer original &rarr;
        </a>
      </td>
    </tr>
  `).join('');

  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>News Scout · ${today}</title></head>
<body style="margin: 0; padding: 0; background: #050507; font-family: -apple-system, system-ui, sans-serif; color: #fafafa;">
  <table cellpadding="0" cellspacing="0" border="0" width="100%" style="background: #050507;">
    <tr><td align="center" style="padding: 40px 16px;">
      <table cellpadding="0" cellspacing="0" border="0" width="600" style="max-width: 600px;">
        <tr><td style="padding: 0 0 28px 0;">
          <div style="font-family: 'Geist Mono', ui-monospace, monospace; font-size: 11px; letter-spacing: 0.2em; text-transform: uppercase; color: #b49dff;">
            Zentryx News Scout
          </div>
          <div style="color: #a1a1aa; font-size: 13px; margin-top: 4px; text-transform: capitalize;">
            ${today}
          </div>
        </td></tr>
        <tr><td style="padding: 0 0 18px 0; color: #e4e4e7; font-size: 15px; line-height: 1.55;">
          ${items.length === 0
            ? 'Hoy no hubo noticias relevantes en las últimas 24h. Día tranquilo.'
            : `Top ${items.length} noticias del último día. Si alguna te sirve para post, respondé este email con el link y la armo.`}
        </td></tr>
        ${itemsHtml}
        <tr><td style="padding: 28px 0 0 0; color: #52525b; font-size: 12px; line-height: 1.6; border-top: 1px solid #18181b;">
          Generado automáticamente por <code style="font-family: 'Geist Mono', monospace; color: #71717a;">scripts/news-scout.mjs</code> en GitHub Actions.
          <br>Para ajustar fuentes o keywords, editá el script y commit a main.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}
function escapeAttr(s) { return escapeHtml(s); }
function truncate(s, n) { return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; }

// ── Main ─────────────────────────────────────────────────────────
async function main() {
  const dryRun = process.argv.includes('--dry');
  const TOP_N = 5;

  console.log(`▸ Fetching ${FEEDS.length} feeds...`);
  const all = [];
  for (const feed of FEEDS) {
    try {
      const res = await fetch(feed.url, {
        headers: { 'User-Agent': 'ZentryxNewsScout/1.0 (+https://zentryxnet.lat)' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        console.warn(`  ✗ ${feed.source}: HTTP ${res.status}`);
        continue;
      }
      const xml = await res.text();
      const items = parseFeed(xml, feed.source);
      all.push(...items);
      console.log(`  ✓ ${feed.source}: ${items.length} items`);
    } catch (e) {
      console.warn(`  ✗ ${feed.source}: ${e.message}`);
    }
  }
  console.log(`▸ Total raw: ${all.length} items`);

  // Filter: only items from the last 48h, drop anything without a link
  const cutoff = Date.now() - 48 * 3_600_000;
  const recent = all.filter((it) => it.link && it.pubDate.getTime() > cutoff);
  console.log(`▸ After 48h filter: ${recent.length} items`);

  // Score and sort
  const scored = recent
    .map((it) => ({ ...it, score: score(it) }))
    .filter((it) => it.score > 0)
    .sort((a, b) => b.score - a.score || b.pubDate.getTime() - a.pubDate.getTime());
  console.log(`▸ Scored > 0: ${scored.length} items`);

  // Dedup by hostname + similar title (avoid 3 outlets covering the same story)
  const top = [];
  const seen = new Set();
  for (const it of scored) {
    const key = it.title.toLowerCase().replace(/[^\w]+/g, ' ').trim().slice(0, 60);
    if (seen.has(key)) continue;
    seen.add(key);
    top.push(it);
    if (top.length === TOP_N) break;
  }

  // Dump for debugging / dry run
  console.log(`\n▸ Top ${top.length}:`);
  for (const it of top) {
    console.log(`  [${it.score.toFixed(1)}] ${it.source} · ${timeAgo(it.pubDate)}`);
    console.log(`     ${it.title}`);
    console.log(`     ${it.link}\n`);
  }

  if (dryRun) {
    console.log('▸ Dry run — not sending.');
    return;
  }

  // Even if `top` is empty we still send a "nothing today" digest —
  // serves as a heartbeat so you know the workflow is alive.
  const html = renderEmail(top);

  const apiKey = process.env.RESEND_API_KEY;
  const to     = process.env.NEWS_SCOUT_TO;
  const from   = process.env.NEWS_SCOUT_FROM || 'Zentryx News Scout <news-scout@zentryxnet.lat>';
  if (!apiKey) throw new Error('RESEND_API_KEY missing');
  if (!to)     throw new Error('NEWS_SCOUT_TO missing');

  const today = new Date().toLocaleDateString('es-CO', { day: 'numeric', month: 'short' });
  const subject = top.length === 0
    ? `News Scout · ${today} · sin novedades`
    : `News Scout · ${today} · ${top.length} stories (${top[0].source})`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({ from, to, subject, html }),
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Resend ${res.status}: ${errBody}`);
  }
  const { id } = await res.json();
  console.log(`▸ Sent to ${to} · Resend id ${id}`);
}

main().catch((err) => {
  console.error('✗ news-scout failed:', err);
  process.exit(1);
});
