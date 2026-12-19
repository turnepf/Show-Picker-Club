#!/usr/bin/env node
// App Store Connect operator tool.
//
// Reads and updates the app's version records without going through the web
// UI. Written for the release run sheet in docs/APP_STORE_SUBMISSION.md §6a,
// where three platforms need the same What's New text and the same build
// attached, and doing that by hand is three chances to let them drift.
//
// Credentials are deliberately NOT in this repo. The private key lives at
// ~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8 and the issuer id comes
// from $ASC_ISSUER_ID or ~/.appstoreconnect/issuer_id.
//
//   node scripts/asc.mjs status
//   node scripts/asc.mjs set-notes 1.4.1 <file>
//   node scripts/asc.mjs upload <path-to-.ipa-or-.pkg>
//   node scripts/asc.mjs attach 1.4.1 24
//   node scripts/asc.mjs create-version 1.6
//   node scripts/asc.mjs submit 1.6 --confirm
//   node scripts/asc.mjs withdraw 1.6 --confirm
//   node scripts/asc.mjs review-account 1.6
//   node scripts/asc.mjs screenshots 1.6.2 APP_IPHONE_DUO a.png b.png --replace
//   node scripts/asc.mjs custom-page 'iPhone Duo' promo.txt --set APP_IPHONE_DUO a.png --replace
//
// `submit` sends a version to review without a browser. It only acts with
// --confirm and refuses a platform missing a build, What's New text or the
// demo account. Claude may run it with --confirm once the check passes,
// without asking Patrick first (his call, 2026-11-12).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const KEY_DIR = path.join(os.homedir(), '.appstoreconnect', 'private_keys');

// The key id was hardcoded to the development Mac's key, which meant every
// other machine died on "No private key at .../AuthKey_<that key>.p8" while
// holding a perfectly good key of its own. Read the directory instead: one
// key is the normal case and needs no configuration, and ASC_KEY_ID still
// wins when a machine holds several.
function resolveKeyId() {
  if (process.env.ASC_KEY_ID) return process.env.ASC_KEY_ID.trim();
  let found = [];
  try {
    found = fs.readdirSync(KEY_DIR)
      .map(f => /^AuthKey_(.+)\.p8$/.exec(f)?.[1])
      .filter(Boolean);
  } catch { /* no directory yet — fall through to the error below */ }
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    die(`Several keys in ${KEY_DIR} (${found.join(', ')}). Set ASC_KEY_ID to pick one.`);
  }
  die(`No API key in ${KEY_DIR}. Download one from App Store Connect → Users and Access → Integrations.`);
}

const KEY_ID = resolveKeyId();
const APP_ID = process.env.ASC_APP_ID || '6780282764';
const API = 'https://api.appstoreconnect.apple.com';

function issuerId() {
  if (process.env.ASC_ISSUER_ID) return process.env.ASC_ISSUER_ID.trim();
  const f = path.join(os.homedir(), '.appstoreconnect', 'issuer_id');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  die(`No issuer id. Set ASC_ISSUER_ID or write it to ${f}`);
}

function privateKey() {
  const f = path.join(os.homedir(), '.appstoreconnect', 'private_keys', `AuthKey_${KEY_ID}.p8`);
  if (!fs.existsSync(f)) die(`No private key at ${f}`);
  return fs.readFileSync(f);
}

function die(msg) { console.error(`error: ${msg}`); process.exit(1); }

// Apple rejects the default DER encoding; ES256 here must be raw r||s.
function token() {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'ES256', kid: KEY_ID, typ: 'JWT' });
  const body = b64({ iss: issuerId(), iat: now, exp: now + 900, aud: 'appstoreconnect-v1' });
  const data = `${head}.${body}`;
  const sig = crypto.sign('sha256', Buffer.from(data), { key: privateKey(), dsaEncoding: 'ieee-p1363' });
  return `${data}.${sig.toString('base64url')}`;
}

async function call(method, endpoint, body) {
  const res = await fetch(`${API}${endpoint}`, {
    method,
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return {};
  const text = await res.text();
  if (!res.ok) die(`${method} ${endpoint} -> ${res.status}\n${text.slice(0, 600)}`);
  return text ? JSON.parse(text) : {};
}

const get = e => call('GET', e);

// Every version record, following Apple's pagination: at three records a
// release, a single page of 50 stops containing the newest version after
// about sixteen releases.
// One crawl per run: several commands ask twice (set-notes then its verify,
// create-version then appPlatforms), and the history doesn't change under a
// read.
let versionCache = null;
async function versions(versionString) {
  if (!versionCache) versionCache = await fetchVersions();
  return versionString ? versionCache.filter(v => v.attributes.versionString === versionString) : versionCache;
}

async function fetchVersions() {
  const all = [];
  let next = `/v1/apps/${APP_ID}/appStoreVersions?limit=200` +
    `&fields[appStoreVersions]=versionString,platform,appStoreState`;
  while (next) {
    const r = await get(next);
    all.push(...(r.data || []));
    next = r.links?.next ? r.links.next.replace(API, '') : null;
  }
  return all;
}

async function cmdStatus() {
  const editable = new Set(['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED']);
  const rows = (await versions()).filter(v => editable.has(v.attributes.appStoreState));
  if (!rows.length) return console.log('No editable version records.');
  for (const v of rows) {
    const { platform, versionString, appStoreState } = v.attributes;
    const build = await get(`/v1/appStoreVersions/${v.id}/build?fields[builds]=version`);
    const locs = await get(`/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations` +
      `?fields[appStoreVersionLocalizations]=locale,whatsNew`);
    console.log(`\n${platform}  ${versionString}  ${appStoreState}`);
    console.log(`  build:     ${build.data ? `build ${build.data.attributes.version}` : 'NONE ATTACHED'}`);
    for (const l of locs.data || []) {
      const w = l.attributes.whatsNew;
      const hash = w ? crypto.createHash('sha256').update(w).digest('hex').slice(0, 16) : '-';
      console.log(`  whatsNew:  ${l.attributes.locale} ${w ? `${w.length} chars sha256:${hash}` : 'EMPTY'}`);
    }
  }
}

// --platform IOS|MAC_OS|TV_OS writes one platform only, for a release whose
// platforms ship different features (Apple TV has no Vibe screen, for one).
async function cmdSetNotes(versionString, file, platform) {
  if (!versionString || !file) die('usage: set-notes <version> <file> [--platform IOS|MAC_OS|TV_OS]');
  const text = fs.readFileSync(file, 'utf8').replace(/\n+$/, '');
  if (text.length > 4000) die(`What's New is ${text.length} chars, over Apple's 4000 cap`);
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  console.log(`${text.length} chars, sha256:${hash.slice(0, 16)}`);

  const rows = (await versions(versionString)).filter(v => !platform || v.attributes.platform === platform);
  if (!rows.length) die(`No version records for ${versionString}${platform ? ` on ${platform}` : ''}`);
  for (const v of rows) {
    const locs = await get(`/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations?fields[appStoreVersionLocalizations]=locale`);
    for (const l of locs.data || []) {
      await call('PATCH', `/v1/appStoreVersionLocalizations/${l.id}`, {
        data: { type: 'appStoreVersionLocalizations', id: l.id, attributes: { whatsNew: text } },
      });
      console.log(`  set ${v.attributes.platform} ${l.attributes.locale}`);
    }
  }
  console.log('\nVerifying against Apple:');
  await verifyNotes(versionString, hash, platform);
}

async function verifyNotes(versionString, expected, platform) {
  let ok = true;
  for (const v of (await versions(versionString)).filter(v => !platform || v.attributes.platform === platform)) {
    const locs = await get(`/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations` +
      `?fields[appStoreVersionLocalizations]=locale,whatsNew`);
    for (const l of locs.data || []) {
      const w = l.attributes.whatsNew || '';
      const h = crypto.createHash('sha256').update(w).digest('hex');
      const match = h === expected;
      if (!match) ok = false;
      console.log(`  ${v.attributes.platform.padEnd(7)} ${l.attributes.locale} ${match ? 'matches' : '*** MISMATCH ***'}`);
    }
  }
  if (!ok) process.exit(1);
}

// Builds arrive asynchronously; Apple needs a few minutes to process one
// before it can be attached to a version.
async function cmdAttach(versionString, buildNumber) {
  if (!versionString || !buildNumber) die('usage: attach <version> <buildNumber>');
  const r = await get(`/v1/builds?filter[app]=${APP_ID}&filter[version]=${buildNumber}` +
    `&limit=200&fields[builds]=version,processingState,uploadedDate`);
  const builds = (r.data || []).filter(b => b.attributes.processingState === 'VALID');
  if (!builds.length) die(`No VALID build ${buildNumber}. Still processing, or never uploaded.`);

  for (const v of await versions(versionString)) {
    // Each platform has its own build; match by the platform's own build list.
    const plat = v.attributes.platform;
    const candidates = [];
    for (const b of builds) {
      const pre = await get(`/v1/builds/${b.id}/preReleaseVersion?fields[preReleaseVersions]=platform`);
      if (pre.data?.attributes?.platform === plat) candidates.push(b);
    }
    if (!candidates.length) { console.log(`  ${plat}: no build ${buildNumber} for this platform, skipped`); continue; }
    const pick = candidates.sort((a, b) =>
      new Date(b.attributes.uploadedDate) - new Date(a.attributes.uploadedDate))[0];
    await call('PATCH', `/v1/appStoreVersions/${v.id}/relationships/build`, {
      data: { type: 'builds', id: pick.id },
    });
    console.log(`  ${plat}: attached build ${buildNumber} (${pick.attributes.uploadedDate})`);
  }
}

// altool's -t is not implied by the extension: a tvOS build is also a .ipa but
// must go up as `appletvos`, and sending it as `ios` is rejected. Read the
// platform out of the bundle instead of guessing.
function ipaPlatform(file) {
  // Name the ONE top-level app rather than globbing for it. unzip's `*`
  // crosses `/`, so `Payload/*.app/Info.plist` also matched the embedded
  // watch app — `unzip -p` then concatenated two plists and `plutil` parsed
  // neither, so every iOS upload died on "Could not read a supported
  // platform ... (got [])". A .ipa holding no nested .app never hit it, which
  // is why this survived: the GUI's Organizer did the uploading until now.
  const listing = spawnSync('unzip', ['-Z1', file], { encoding: 'utf8' }).stdout || '';
  const entry = listing.split('\n')
    .map(l => l.trim())
    .find(l => /^Payload\/[^/]+\.app\/Info\.plist$/.test(l));
  if (!entry) die(`No top-level app Info.plist in ${file}`);
  const raw = spawnSync('sh', ['-c',
    `unzip -p ${JSON.stringify(file)} ${JSON.stringify(entry)} | ` +
    `plutil -extract CFBundleSupportedPlatforms json -o - -`], { encoding: 'utf8' });
  let declared = [];
  try { declared = JSON.parse(raw.stdout.trim()); } catch { /* fall through */ }
  const map = { AppleTVOS: 'appletvos', iPhoneOS: 'ios', XROS: 'visionos' };
  const type = map[declared[0]];
  if (!type) die(`Could not read a supported platform from ${file} (got ${JSON.stringify(declared)})`);
  return type;
}

function cmdUpload(file) {
  if (!file) die('usage: upload <path-to-.ipa-or-.pkg>');
  if (!fs.existsSync(file)) die(`No such file: ${file}`);
  const type = file.endsWith('.pkg') ? 'macos'
    : file.endsWith('.ipa') ? ipaPlatform(file)
    : die('expected .ipa or .pkg');
  console.log(`platform: ${type}`);
  const args = ['altool', '--upload-app', '-f', file, '-t', type,
    '--apiKey', KEY_ID, '--apiIssuer', issuerId()];
  console.log(`xcrun ${args.join(' ')}`);
  return new Promise(resolve => {
    const p = spawn('xcrun', args, { stdio: 'inherit' });
    p.on('exit', code => { if (code !== 0) process.exit(code); resolve(); });
  });
}

// Upload screenshots into one display type's set on a version's en-US page,
// e.g. APP_IPHONE_DUO (iPhone Duo, 2026-10: 1398x2034 / 2034x1398 folded,
// 2007x2853 / 2853x2007 open). Apple's published OpenAPI doesn't list the Duo
// type yet; the live API accepts it. The set is created when the version has
// none for that type. --replace empties an existing set first, so a rerun
// doesn't pile duplicates on top; without it, files are appended. Each file
// goes up in Apple's upload operations, is committed with its MD5, and is
// polled until Apple reports it COMPLETE or FAILED.
const SCREENSHOT_SIZES = {
  APP_IPHONE_DUO: ['1398x2034', '2034x1398', '2007x2853', '2853x2007'],
};

function pngSize(file) {
  const b = fs.readFileSync(file);
  if (b.length < 24 || b.toString('ascii', 1, 4) !== 'PNG') return null;
  return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`;
}

function checkScreenshots(displayType, files) {
  if (files.length > 10) die(`Apple takes at most 10 screenshots per set (got ${files.length})`);
  const sizes = SCREENSHOT_SIZES[displayType];
  for (const f of files) {
    if (!fs.existsSync(f)) die(`No such file: ${f}`);
    const size = pngSize(f);
    if (!size) die(`${f} is not a PNG`);
    if (sizes && !sizes.includes(size)) die(`${f} is ${size}; ${displayType} takes ${sizes.join(', ')}`);
  }
}

async function cmdScreenshots(versionString, displayType, files, { platform = 'IOS', replace = false } = {}) {
  if (!versionString || !displayType || !files.length) {
    die('usage: screenshots <version> <DISPLAY_TYPE> <file.png>... [--replace] [--platform IOS|MAC_OS|TV_OS]');
  }
  checkScreenshots(displayType, files);
  const v = (await versions(versionString)).find(r => r.attributes.platform === platform);
  if (!v) die(`No ${platform} version record for ${versionString}`);
  const locs = await get(`/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations?fields[appStoreVersionLocalizations]=locale`);
  const loc = (locs.data || []).find(l => l.attributes.locale === 'en-US');
  if (!loc) die(`${platform} ${versionString} has no en-US page`);
  await fillScreenshotSet({ type: 'appStoreVersionLocalizations', id: loc.id }, displayType, files, replace);
}

// One display type's set on a localization — a version's en-US page, or a
// custom product page's — created if missing, emptied first with `replace`.
// The relationship is the localization's type in the singular.
async function fillScreenshotSet(loc, displayType, files, replace) {
  const rel = loc.type.replace(/s$/, '');
  const sets = await get(`/v1/${loc.type}/${loc.id}/appScreenshotSets?limit=50`);
  let set = (sets.data || []).find(x => x.attributes.screenshotDisplayType === displayType);
  if (!set) {
    set = (await call('POST', '/v1/appScreenshotSets', {
      data: {
        type: 'appScreenshotSets',
        attributes: { screenshotDisplayType: displayType },
        relationships: { [rel]: { data: { type: loc.type, id: loc.id } } },
      },
    })).data;
    console.log(`  created the ${displayType} set`);
  } else if (replace) {
    const old = await get(`/v1/appScreenshotSets/${set.id}/appScreenshots?limit=50`);
    for (const shot of old.data || []) await call('DELETE', `/v1/appScreenshots/${shot.id}`);
    console.log(`  emptied the ${displayType} set (${(old.data || []).length} removed)`);
  }

  const stuck = [];
  for (const f of files) {
    const bytes = fs.readFileSync(f);
    const name = path.basename(f);
    const shot = (await call('POST', '/v1/appScreenshots', {
      data: {
        type: 'appScreenshots',
        attributes: { fileName: name, fileSize: bytes.length },
        relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: set.id } } },
      },
    })).data;
    for (const op of shot.attributes.uploadOperations || []) {
      const headers = Object.fromEntries((op.requestHeaders || []).map(h => [h.name, h.value]));
      const res = await fetch(op.url, {
        method: op.method, headers, body: bytes.subarray(op.offset, op.offset + op.length),
      });
      if (!res.ok) die(`${name}: upload part failed with ${res.status}`);
    }
    await call('PATCH', `/v1/appScreenshots/${shot.id}`, {
      data: {
        type: 'appScreenshots', id: shot.id,
        attributes: { uploaded: true, sourceFileChecksum: crypto.createHash('md5').update(bytes).digest('hex') },
      },
    });
    let state = 'UPLOAD_COMPLETE';
    for (let i = 0; i < 30 && !['COMPLETE', 'FAILED'].includes(state); i++) {
      await new Promise(r => setTimeout(r, 2000));
      const now = await get(`/v1/appScreenshots/${shot.id}?fields[appScreenshots]=assetDeliveryState`);
      state = now.data.attributes.assetDeliveryState?.state || state;
      if (state === 'FAILED') {
        const errs = (now.data.attributes.assetDeliveryState.errors || []).map(e => e.description || e.code).join('; ');
        die(`${name}: Apple rejected it: ${errs || 'no reason given'}`);
      }
    }
    console.log(`  ${name} (${pngSize(f)}): ${state}`);
    // A screenshot left at UPLOAD_COMPLETE isn't usable: submit refuses the
    // version with ASSET_IN_POST_PROCESSING. On 1.8 a whole batch sat there
    // for over an hour, and this loop used to print the last state as if it
    // were the result. Rerunning with --replace cleared it at once.
    if (state !== 'COMPLETE') {
      stuck.push(name);
      process.exitCode = 1;
    }
  }
  if (stuck.length) {
    console.log(`\n*** Apple hasn't finished processing ${stuck.join(', ')}. Run this again with --replace; submit refuses the version until every screenshot is COMPLETE.`);
  }
}

// A custom product page: an alternate App Store page with its own screenshots
// and promotional text, reached by its own URL (ads, a link on a page aimed at
// one audience). Finds the page by name or creates it, then writes the en-US
// promotional text and each --set's screenshots onto its editable version. A
// page with none in progress (its last one approved) gets a new version.
// Rerunning with --replace is safe. Sending it to review is left to the web UI
// (App Store Connect → the page → Add for Review), like `submit` it is a
// person's decision.
const CPP_EDITABLE = new Set(['PREPARE_FOR_SUBMISSION', 'REJECTED']);

async function cmdCustomPage(name, promoFile, sets, replace) {
  if (!name || !promoFile || !sets.length) {
    die('usage: custom-page <name> <promo.txt> --set <DISPLAY_TYPE> <file.png>... [--set ...] [--replace]');
  }
  const promo = fs.readFileSync(promoFile, 'utf8').trim();
  if (promo.length > 170) die(`Promotional text is ${promo.length} chars, over Apple's 170 cap`);
  for (const s of sets) {
    if (!s.files.length) die(`--set ${s.type} names no files`);
    checkScreenshots(s.type, s.files);
  }

  const pages = await get(`/v1/apps/${APP_ID}/appCustomProductPages?limit=200`);
  let page = (pages.data || []).find(p => p.attributes.name === name);
  if (!page) {
    page = (await call('POST', '/v1/appCustomProductPages', {
      data: {
        type: 'appCustomProductPages',
        attributes: { name },
        relationships: {
          app: { data: { type: 'apps', id: APP_ID } },
          appCustomProductPageVersions: { data: [{ type: 'appCustomProductPageVersions', id: '${v}' }] },
        },
      },
      included: [
        {
          type: 'appCustomProductPageVersions', id: '${v}',
          relationships: { appCustomProductPageLocalizations: { data: [{ type: 'appCustomProductPageLocalizations', id: '${l}' }] } },
        },
        { type: 'appCustomProductPageLocalizations', id: '${l}', attributes: { locale: 'en-US', promotionalText: promo } },
      ],
    })).data;
    console.log(`created custom product page "${name}"`);
  } else {
    console.log(`found custom product page "${name}"`);
  }

  const vers = await get(`/v1/appCustomProductPages/${page.id}/appCustomProductPageVersions?limit=50`);
  let ver = (vers.data || []).find(v => CPP_EDITABLE.has(v.attributes.state));
  if (!ver) {
    const busy = (vers.data || []).find(v => ['READY_FOR_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW'].includes(v.attributes.state));
    if (busy) die(`"${name}" has a version ${busy.attributes.state}; wait for Apple before changing it`);
    ver = (await call('POST', '/v1/appCustomProductPageVersions', {
      data: {
        type: 'appCustomProductPageVersions',
        relationships: { appCustomProductPage: { data: { type: 'appCustomProductPages', id: page.id } } },
      },
    })).data;
    console.log('  started a new version');
  }

  const locs = await get(`/v1/appCustomProductPageVersions/${ver.id}/appCustomProductPageLocalizations?limit=50`);
  let loc = (locs.data || []).find(l => l.attributes.locale === 'en-US');
  if (!loc) {
    loc = (await call('POST', '/v1/appCustomProductPageLocalizations', {
      data: {
        type: 'appCustomProductPageLocalizations',
        attributes: { locale: 'en-US', promotionalText: promo },
        relationships: { appCustomProductPageVersion: { data: { type: 'appCustomProductPageVersions', id: ver.id } } },
      },
    })).data;
  } else if (loc.attributes.promotionalText !== promo) {
    await call('PATCH', `/v1/appCustomProductPageLocalizations/${loc.id}`, {
      data: { type: 'appCustomProductPageLocalizations', id: loc.id, attributes: { promotionalText: promo } },
    });
  }
  console.log(`  en-US promotional text: ${promo.length} chars`);

  for (const s of sets) {
    await fillScreenshotSet({ type: 'appCustomProductPageLocalizations', id: loc.id }, s.type, s.files, replace);
  }
  const fresh = await get(`/v1/appCustomProductPages/${page.id}`);
  console.log(`\n${ver.attributes.state || 'PREPARE_FOR_SUBMISSION'} — add it for review in App Store Connect.`);
  if (fresh.data.attributes.url) console.log(`URL once approved: ${fresh.data.attributes.url}`);
}

// The platforms the app ships on, read from its own version history rather
// than hardcoded, so a platform added later is picked up.
async function appPlatforms() {
  return [...new Set((await versions()).map(v => v.attributes.platform))];
}

// One record per platform for a new version. Creating one fails with "You
// cannot create a new version of the App in the current state" while another
// release is in flight; with nothing in flight it works, and that's the
// normal case for a release that ships all platforms together.
// --platform IOS,TV_OS limits the create to those platforms: Apple refuses the
// API create on a platform whose previous version is still in review, and the
// others needn't wait for it.
// The App Review demo account (Review Information → Sign-in required) is per
// version record, so every new version needs it again. The values live only in
// 1Password and are read at run time, never written to the repo: the code
// was rotated in 2026-11 after it had sat in this public repo's docs. Override
// the item with ASC_DEMO_OP_ITEM if it ever moves.
const DEMO_OP_ITEM = process.env.ASC_DEMO_OP_ITEM || 'op://Private/wcbxi3mv6wtygfusffcjrq6ifi';

function opRead(field) {
  const r = spawnSync('op', ['read', '-n', `${DEMO_OP_ITEM}/${field}`], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    die(`Couldn't read "${field}" from 1Password (${(r.stderr || r.error?.message || '').trim() || 'op failed'}). Is the 1Password app unlocked?`);
  }
  return r.stdout.trim();
}

function demoAccount() {
  const name = opRead('demo account');
  const password = opRead('demo password');
  if (!name.includes('@') || !/^\d{6}$/.test(password)) {
    die('The 1Password demo account fields don\'t look right (expected an email and a 6-digit code).');
  }
  return { name, password };
}

// A record that never had review information answers with no data (or a 404,
// depending on the record), and call() exits on any error, so read this one
// directly.
async function reviewDetail(versionId) {
  const res = await fetch(`${API}/v1/appStoreVersions/${versionId}/appStoreReviewDetail`, {
    headers: { Authorization: `Bearer ${token()}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) die(`GET appStoreReviewDetail for ${versionId} -> ${res.status}\n${(await res.text()).slice(0, 600)}`);
  return (await res.json()).data || null;
}

// Sets the demo account on every platform's record for a version, then reads
// it back. Prints which platforms changed, never the values.
async function cmdReviewAccount(versionString, account = demoAccount()) {
  if (!versionString) die('usage: review-account <version>');
  const rows = await versions(versionString);
  if (!rows.length) die(`No version records for ${versionString}`);
  const attributes = { demoAccountName: account.name, demoAccountPassword: account.password, demoAccountRequired: true };
  for (const v of rows) {
    const plat = v.attributes.platform;
    const have = await reviewDetail(v.id);
    if (have) {
      await call('PATCH', `/v1/appStoreReviewDetails/${have.id}`, {
        data: { type: 'appStoreReviewDetails', id: have.id, attributes },
      });
    } else {
      await call('POST', '/v1/appStoreReviewDetails', {
        data: {
          type: 'appStoreReviewDetails',
          attributes,
          relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: v.id } } },
        },
      });
    }
    const after = (await reviewDetail(v.id))?.attributes || {};
    const okName = after.demoAccountName === account.name && after.demoAccountRequired === true;
    // Apple may or may not echo the password back; compare it only if it does.
    const okCode = after.demoAccountPassword === undefined || after.demoAccountPassword === account.password;
    console.log(`  ${plat.padEnd(7)} ${okName && okCode ? 'demo account set' : '*** demo account did not stick'}`);
    if (!(okName && okCode)) process.exitCode = 1;
  }
}

async function cmdCreateVersion(versionString, only) {
  if (!versionString) die('usage: create-version <version> [--platform IOS,TV_OS]');
  const have = new Set((await versions(versionString)).map(v => v.attributes.platform));
  for (const platform of await appPlatforms()) {
    if (only && !only.includes(platform)) { console.log(`  ${platform}: skipped`); continue; }
    if (have.has(platform)) { console.log(`  ${platform}: ${versionString} already exists`); continue; }
    await call('POST', '/v1/appStoreVersions', {
      data: {
        type: 'appStoreVersions',
        attributes: { platform, versionString },
        relationships: { app: { data: { type: 'apps', id: APP_ID } } },
      },
    });
    console.log(`  ${platform}: created ${versionString}`);
  }
  // A new record starts with no review information or a copy of the last
  // version's (which, for every record before 2026-11, is the rotated-out
  // code), and the web form is greyed out until a record exists, so set it
  // from 1Password now.
  versionCache = null;
  console.log('Demo account for App Review:');
  await cmdReviewAccount(versionString);
}

// Send every platform's record for a version to App Review. Checks first and
// changes nothing unless every platform passes: a build attached and What's
// New filled in. Without --confirm it only reports what it would submit.
//
// Safe to run again after a partial failure. A platform already waiting for
// or in review is skipped, not refused, and so is one that has already
// cleared review (approved or on sale): platforms of one version are reviewed
// separately, so the first can be live before the last is sent. A rejected
// record is still a problem, never a skip. An open review submission left
// behind (by an earlier run that died between steps, or by "Add for Review"
// in the web UI) is reused rather than colliding with a new one.
const IN_REVIEW = new Set(['WAITING_FOR_REVIEW', 'IN_REVIEW']);
const PAST_REVIEW = new Set(['PENDING_DEVELOPER_RELEASE', 'PENDING_APPLE_RELEASE', 'PROCESSING_FOR_APP_STORE', 'READY_FOR_SALE']);

async function openSubmission(platform) {
  const r = await get(`/v1/reviewSubmissions?filter[app]=${APP_ID}&filter[platform]=${platform}` +
    `&filter[state]=READY_FOR_REVIEW&limit=1`);
  return r.data?.[0]?.id || null;
}

async function submissionHasVersion(subId, versionId) {
  const r = await get(`/v1/reviewSubmissions/${subId}/items?include=appStoreVersion&limit=50`);
  return (r.data || []).some(i => i.relationships?.appStoreVersion?.data?.id === versionId);
}

async function cmdSubmit(versionString, flag) {
  if (!versionString) die('usage: submit <version> --confirm');
  const rows = await versions(versionString);
  if (!rows.length) die(`No version records for ${versionString}`);
  let ready = true;
  const toSend = [];
  for (const v of rows) {
    const plat = v.attributes.platform;
    const state = v.attributes.appStoreState;
    if (IN_REVIEW.has(state)) { console.log(`  ${plat.padEnd(7)} already ${state}, skipped`); continue; }
    if (PAST_REVIEW.has(state)) { console.log(`  ${plat.padEnd(7)} already ${state}, skipped`); continue; }
    const build = await get(`/v1/appStoreVersions/${v.id}/build?fields[builds]=version`);
    const locs = await get(`/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations?fields[appStoreVersionLocalizations]=locale,whatsNew`);
    const missingNotes = (locs.data || []).filter(l => !(l.attributes.whatsNew || '').trim()).map(l => l.attributes.locale);
    const problems = [];
    if (state !== 'PREPARE_FOR_SUBMISSION') problems.push(`state is ${state}`);
    if (!build.data) problems.push('no build attached');
    if (missingNotes.length) problems.push(`no What's New for ${missingNotes.join(', ')}`);
    const review = (await reviewDetail(v.id))?.attributes;
    if (!review?.demoAccountRequired || !review?.demoAccountName) problems.push('no demo account (run review-account)');
    if (problems.length) ready = false; else toSend.push(v);
    console.log(`  ${plat.padEnd(7)} ${build.data ? `build ${build.data.attributes.version}` : '-'}  ${problems.length ? '*** ' + problems.join('; ') : 'ready'}`);
  }
  if (!ready) die('Not submitted. Fix the platforms above and run it again.');
  if (!toSend.length) return console.log(`\nNothing to send: every platform of ${versionString} is already in review or past it.`);
  if (flag !== '--confirm') return console.log(`\nAll ready. Run again with --confirm to send ${versionString} to App Review.`);

  for (const v of toSend) {
    const plat = v.attributes.platform;
    let subId = await openSubmission(plat);
    // A submission created just now is empty, so only a reused one needs
    // checking for the version before adding it.
    const reused = !!subId;
    if (!subId) {
      const sub = await call('POST', '/v1/reviewSubmissions', {
        data: {
          type: 'reviewSubmissions',
          attributes: { platform: plat },
          relationships: { app: { data: { type: 'apps', id: APP_ID } } },
        },
      });
      subId = sub.data.id;
    }
    if (!reused || !(await submissionHasVersion(subId, v.id))) {
      await call('POST', '/v1/reviewSubmissionItems', {
        data: {
          type: 'reviewSubmissionItems',
          relationships: {
            reviewSubmission: { data: { type: 'reviewSubmissions', id: subId } },
            appStoreVersion: { data: { type: 'appStoreVersions', id: v.id } },
          },
        },
      });
    }
    await call('PATCH', `/v1/reviewSubmissions/${subId}`, {
      data: { type: 'reviewSubmissions', id: subId, attributes: { submitted: true } },
    });
    console.log(`  ${plat}: submitted for review`);
  }
}

// Pull a version back out of App Review, to swap its build or text before a
// reviewer picks it up. Cancels every open review submission that holds the
// version, on each platform; the record goes back to an editable state and
// `attach` / `submit` work on it again. Without --confirm it only lists what
// it would cancel. A version already approved is past this — there is
// nothing to withdraw, and the next build is a new version.
const OPEN_SUBMISSION_STATES = ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'UNRESOLVED_ISSUES'];

async function cmdWithdraw(versionString, flag) {
  if (!versionString) die('usage: withdraw <version> [--confirm]');
  const rows = await versions(versionString);
  if (!rows.length) die(`No version records for ${versionString}`);
  const ids = new Set(rows.map(v => v.id));
  let found = 0;
  for (const plat of [...new Set(rows.map(v => v.attributes.platform))]) {
    for (const state of OPEN_SUBMISSION_STATES) {
      const subs = await get(`/v1/reviewSubmissions?filter[app]=${APP_ID}&filter[platform]=${plat}` +
        `&filter[state]=${state}&limit=10`);
      for (const sub of subs.data || []) {
        const items = await get(`/v1/reviewSubmissions/${sub.id}/items?include=appStoreVersion&limit=50`);
        if (!(items.data || []).some(i => ids.has(i.relationships?.appStoreVersion?.data?.id))) continue;
        found++;
        if (flag !== '--confirm') { console.log(`  ${plat.padEnd(7)} ${state}, would cancel`); continue; }
        await call('PATCH', `/v1/reviewSubmissions/${sub.id}`, {
          data: { type: 'reviewSubmissions', id: sub.id, attributes: { canceled: true } },
        });
        console.log(`  ${plat.padEnd(7)} ${state}, cancel requested`);
      }
    }
  }
  if (!found) return console.log(`Nothing to withdraw: ${versionString} isn't waiting for or in review.`);
  if (flag !== '--confirm') console.log(`\nRun again with --confirm to pull ${versionString} out of review.`);
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case 'status': await cmdStatus(); break;
  case 'set-notes': {
    // A bare or misspelled --platform must not fall through to "every
    // platform": that would put Apple TV's text on iPhone and Mac.
    const i = rest.indexOf('--platform');
    const platform = i === -1 ? null : rest[i + 1];
    if (i !== -1 && !['IOS', 'MAC_OS', 'TV_OS'].includes(platform)) {
      die(`--platform needs IOS, MAC_OS or TV_OS (got ${platform === undefined ? 'nothing' : platform})`);
    }
    await cmdSetNotes(rest[0], rest[1], platform);
    break;
  }
  case 'attach': await cmdAttach(rest[0], rest[1]); break;
  case 'upload': await cmdUpload(rest[0]); break;
  case 'create-version': {
    const i = rest.indexOf('--platform');
    const only = i === -1 ? null : (rest[i + 1] || '').split(',');
    if (only && !only.every(p => ['IOS', 'MAC_OS', 'TV_OS'].includes(p))) {
      die(`--platform needs IOS, MAC_OS or TV_OS, comma-separated (got ${rest[i + 1] || 'nothing'})`);
    }
    await cmdCreateVersion(rest[0], only);
    break;
  }
  case 'submit': await cmdSubmit(rest[0], rest[1]); break;
  case 'withdraw': await cmdWithdraw(rest[0], rest[1]); break;
  case 'review-account': await cmdReviewAccount(rest[0]); break;
  case 'screenshots': {
    const i = rest.indexOf('--platform');
    const platform = i === -1 ? 'IOS' : rest[i + 1];
    if (!['IOS', 'MAC_OS', 'TV_OS'].includes(platform)) die(`--platform needs IOS, MAC_OS or TV_OS (got ${platform || 'nothing'})`);
    const files = rest.slice(2).filter((a, j, all) => a !== '--replace' && a !== '--platform' && all[j - 1] !== '--platform');
    await cmdScreenshots(rest[0], rest[1], files, { platform, replace: rest.includes('--replace') });
    break;
  }
  case 'custom-page': {
    // --set TYPE a.png b.png --set TYPE2 c.png: each --set starts a new set.
    const sets = [];
    for (let j = 2; j < rest.length; j++) {
      if (rest[j] === '--replace') continue;
      if (rest[j] === '--set') { sets.push({ type: rest[++j], files: [] }); continue; }
      if (!sets.length) die(`${rest[j]}: screenshots go after --set <DISPLAY_TYPE>`);
      sets.at(-1).files.push(rest[j]);
    }
    await cmdCustomPage(rest[0], rest[1], sets, rest.includes('--replace'));
    break;
  }
  default:
    console.log('usage: node scripts/asc.mjs <status | create-version <version> | set-notes <version> <file> | attach <version> <build> | upload <file> | submit <version> [--confirm] | withdraw <version> [--confirm] | review-account <version> | screenshots <version> <TYPE> <file>... [--replace] | custom-page <name> <promo.txt> --set <TYPE> <file>... [--replace]>');
    process.exit(cmd ? 1 : 0);
}
