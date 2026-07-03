// One file that does both jobs each run:
//  1) resolve any facebook.com/share/ links that don't have a Page ID yet
//  2) scan every resolved page's public Ad Library listing and write alerts
//
// Merged into one file on purpose -- fewer files to create by hand on mobile.

import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';

const COUNTRY = 'EG';
const CONFIG_PATH = 'config/pages.json';
const LATEST_PATH = 'docs/data/latest.json';
const HISTORY_PATH = 'docs/data/history.json';
const MIN_HISTORY_POINTS = 20;
const QUIET_THRESHOLD = 0.7;

function loadJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}
function saveJSON(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2));
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function humanDelay(min = 1500, max = 4000) { return sleep(min + Math.random() * (max - min)); }
function average(nums) { return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null; }
function pruneHistory(history, days = 30) {
  const cutoff = Date.now() - days * 86400000;
  for (const id of Object.keys(history)) {
    history[id] = history[id].filter((pt) => new Date(pt.t).getTime() >= cutoff);
    if (history[id].length === 0) delete history[id];
  }
  return history;
}
function buildAdLibraryUrl(pageId) {
  const params = new URLSearchParams({
    active_status: 'active', ad_type: 'all', country: COUNTRY,
    is_targeted_country: 'false', media_type: 'all',
    search_type: 'page', view_all_page_id: pageId,
  });
  return `https://www.facebook.com/ads/library/?${params.toString()}`;
}
function extractLibraryIds(pageText) {
  // Support both English and Arabic UI labels in case Facebook renders
  // an Arabic interface for any reason, even though we force en-US locale.
  const patterns = [/Library ID:\s*(\d+)/g, /رقم المكتبة:\s*(\d+)/g];
  const ids = [];
  for (const re of patterns) {
    for (const m of pageText.matchAll(re)) ids.push(m[1]);
  }
  return [...new Set(ids)];
}

async function resolveOne(page, shareUrl) {
  try {
    await page.goto(shareUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(2500);
    const finalUrl = page.url();
    const html = await page.content();

    let pageId = null;
    const idInUrl = finalUrl.match(/[?&]id=(\d+)/);
    if (idInUrl) pageId = idInUrl[1];

    if (!pageId) {
      const patterns = [/"pageID":"(\d+)"/, /"page_id":"(\d+)"/, /"owningProfileID":"(\d+)"/, /"entity_id":"(\d+)"/];
      for (const re of patterns) {
        const m = html.match(re);
        if (m) { pageId = m[1]; break; }
      }
    }

    let name = null;
    try { name = await page.locator('meta[property="og:title"]').first().getAttribute('content'); } catch {}

    return { pageId, name, finalUrl, error: pageId ? null : 'id_not_found' };
  } catch (e) {
    return { pageId: null, name: null, finalUrl: null, error: String(e).slice(0, 200) };
  }
}

async function scanOne(page, pageId) {
  const url = buildAdLibraryUrl(pageId);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, 2000);
    await page.waitForTimeout(1200);
  }
  const text = await page.innerText('body').catch(() => '');
  const ids = extractLibraryIds(text);
  const pageLooksNormal = /Library ID:|Ad Library|no ads?|ads? (match|found)/i.test(text);
  const blocked = ids.length === 0 && !pageLooksNormal;
  return { ids, blocked };
}

async function main() {
  const config = loadJSON(CONFIG_PATH, []);
  const browser = await chromium.launch();
  // en-US locale keeps Facebook's UI text in English (so "Library ID:" parsing
  // stays reliable) — the target audience (country: 'EG') is controlled by
  // the `country` param in buildAdLibraryUrl, not by the browser locale.
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();

  // --- phase 1: resolve any pages missing a pageId ---
  const pending = config.filter((e) => !e.pageId);
  if (pending.length) {
    console.log(`Resolving ${pending.length} page(s)...`);
    for (const entry of pending) {
      const r = await resolveOne(page, entry.shareUrl);
      entry.pageId = r.pageId;
      entry.name = entry.name || r.name;
      entry.resolvedUrl = r.finalUrl;
      entry.resolveError = r.error;
      entry.lastResolveAttempt = new Date().toISOString();
      console.log(r.pageId ? `  OK   ${entry.shareUrl} -> ${r.pageId}` : `  FAIL ${entry.shareUrl} -> ${r.error}`);
      await humanDelay();
    }
    saveJSON(CONFIG_PATH, config);
  }

  // --- phase 2: scan every resolved page ---
  const prevLatest = loadJSON(LATEST_PATH, { pages: [] });
  const prevById = Object.fromEntries((prevLatest.pages || []).map((p) => [p.pageId, p]));
  const history = loadJSON(HISTORY_PATH, {});
  const results = [];

  for (const entry of config) {
    if (!entry.pageId) { results.push({ ...entry, status: 'unresolved' }); continue; }
    await humanDelay();

    let scan;
    try { scan = await scanOne(page, entry.pageId); }
    catch (e) { results.push({ ...entry, status: 'error', error: String(e).slice(0, 200) }); continue; }

    if (scan.blocked) { results.push({ ...entry, status: 'blocked_or_changed', currentCount: null }); continue; }

    const prevIds = new Set(prevById[entry.pageId]?.adIds || []);
    const newIds = scan.ids.filter((id) => !prevIds.has(id));

    history[entry.pageId] = history[entry.pageId] || [];
    history[entry.pageId].push({ t: new Date().toISOString(), count: scan.ids.length });
    const histCounts = history[entry.pageId].map((p) => p.count);
    const hasEnoughHistory = histCounts.length >= MIN_HISTORY_POINTS;
    const historicalAvg = hasEnoughHistory ? average(histCounts) : null;

    let alert = null;
    if (prevById[entry.pageId] && newIds.length > 0) alert = 'new_campaign';
    else if (hasEnoughHistory && scan.ids.length < historicalAvg * QUIET_THRESHOLD) alert = 'quiet_period';

    results.push({
      shareUrl: entry.shareUrl, pageId: entry.pageId, name: entry.name,
      status: 'ok', currentCount: scan.ids.length, adIds: scan.ids,
      newAdsCount: newIds.length, historicalAvg, alert,
      lastCheckedAt: new Date().toISOString(),
    });
  }

  await browser.close();
  saveJSON(HISTORY_PATH, pruneHistory(history));
  saveJSON(LATEST_PATH, { generatedAt: new Date().toISOString(), pages: results });

  console.log(`Done: ${results.length} pages, ${results.filter((r) => r.alert).length} alert(s).`);
}

main();
