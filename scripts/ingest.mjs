// Discord の共有チャンネルから、ReplayToolbox が投稿した匿名化済みリプレイを取り込む。
// 新規メッセージ（前回カーソル以降）だけを見て、.dat 添付を pending/ に落とし、index.json を更新する。
// .dat 本体は git にはコミットせず、後続ステップで「リリースのアセット」としてアップロードする
// （git 肥大を避け、GitHub の100MB push 制限も回避する。1アセット最大2GB）。
// bot トークンはこのスクリプトには埋め込まず、環境変数（Actions シークレット）から読む。
import fs from 'node:fs';
import path from 'node:path';

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const CHANNEL = process.env.CHANNEL_ID;
if (!TOKEN || !CHANNEL) {
  console.error('Missing DISCORD_BOT_TOKEN or CHANNEL_ID');
  process.exit(1);
}

const OWNER = 'Rin-0617';
const REPO = 'ReplayLibrary';
const TAG = 'library';
// .dat はこの固定リリース（tag=library）のアセットになる。URL は予測可能。
const ASSET_BASE = `https://github.com/${OWNER}/${REPO}/releases/download/${TAG}/`;

const ROOT = process.cwd();
const PENDING = path.join(ROOT, 'pending');       // アップロード待ち（git 管理外）
const INDEX_PATH = path.join(ROOT, 'index.json');
const CURSOR_PATH = path.join(ROOT, '.cursor');
fs.mkdirSync(PENDING, { recursive: true });

const index = fs.existsSync(INDEX_PATH) ? JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8')) : [];
const known = new Set(index.map((e) => e.id));
const startCursor = fs.existsSync(CURSOR_PATH) ? fs.readFileSync(CURSOR_PATH, 'utf8').trim() : '0';

const API = 'https://discord.com/api/v10';
const headers = { Authorization: `Bot ${TOKEN}` };

// Discord の id は Snowflake（単調増加）なので BigInt で比較する。
const maxId = (a, b) => (BigInt(a) > BigInt(b) ? a : b);

async function fetchAfter(after) {
  const url = `${API}/channels/${CHANNEL}/messages?limit=100&after=${after}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`Discord messages ${res.status}: ${await res.text()}`);
  return res.json(); // newest-first
}

// 共有メッセージ本文（ReplayToolbox が生成する形式）からメタを取り出す。
//   **極○○討滅戦**（変換）
//   録画日時: 2026/10/26 21:30 ／ ビルド 14155597
//   共有者: `a1b2c3d4` ／ 共有ID: `9f3e21bc`
//   ※匿名化済み
function parseMeta(content) {
  const meta = {};
  let m;
  if ((m = content.match(/\*\*(.+?)\*\*（(.+?)）/))) { meta.content = m[1].trim(); meta.kind = m[2].trim(); }
  if ((m = content.match(/録画日時:\s*(.+?)\s*／\s*ビルド\s*(\d+)/))) { meta.recordedAt = m[1].trim(); meta.build = Number(m[2]); }
  if ((m = content.match(/共有ID:\s*`([^`]+)`/))) { meta.id = m[1].trim(); }
  if ((m = content.match(/共有者:\s*`([^`]+)`/))) { meta.sharer = m[1].trim(); }
  return meta;
}

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`attachment ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// .dat の実際のゲームビルド（ヘッダ 0x10）。変換後ファイルは変換先＝現行ビルドが入る。
// メッセージの「ビルド◯◯」は変換“前”の値なので、再生可否の判定にはこちらを使う。
export function readBuild(buf) {
  if (buf.length < 0x14) return 0;
  return buf.readInt32LE(0x10);
}

// .dat からパーティ構成（ClassJob の並び）を読む。PlayerSpawn（ペイロード664・プレイヤー宛て・
// ClassJob がオフセット151）を、重複を除いて最大8人ぶん拾う。構造は匿名化・変換しても変わらない。
// opcode 番号はビルドで変わるので使わず、ペイロード長と宛先IDで見分ける。見つからなければ空配列。
export function readJobs(buf) {
  const DATA_START = 876, HDR = 12;
  if (buf.length < DATA_START + 0x4c) return [];
  const dataLen = buf.readInt32LE(0x48);
  const end = Math.min(DATA_START + dataLen, buf.length);
  const jobs = [];
  const seen = new Set();
  let off = DATA_START;
  while (off + HDR <= end) {
    const length = buf.readUInt16LE(off + 2);
    const oid = buf.readUInt32LE(off + 8);
    const size = HDR + length;
    if (size < HDR || off + size > end) break;
    if (length >= 664 && oid >= 0x10000000 && oid < 0x11000000 && !seen.has(oid)) {
      const job = buf[off + HDR + 151];
      if (job >= 1 && job <= 42) { seen.add(oid); jobs.push(job); }
    }
    off += size;
    if (jobs.length >= 8) break;
  }
  return jobs;
}

// 自前の通信番号表（opcodes/、OpcodeFinder でゲーム本体から作ったもの）。
function loadOwnTables() {
  const dir = path.join(ROOT, 'opcodes');
  const indexFile = path.join(dir, 'index.json');
  if (!fs.existsSync(indexFile)) return [];
  const tables = [];
  for (const entry of JSON.parse(fs.readFileSync(indexFile, 'utf8'))) {
    try {
      const json = JSON.parse(fs.readFileSync(path.join(dir, entry.file), 'utf8'));
      const list = json.find((r) => r.region === 'Global')?.lists?.ServerZoneIpcType ?? [];
      tables.push({ label: entry.label ?? entry.file, opcodes: Object.fromEntries(list.map((x) => [x.name, x.opcode])) });
    } catch (e) {
      console.error(`opcode table ${entry.file}: ${e.message}`);
    }
  }
  return tables;
}

// .dat の中身が、同じ版の自前の表と食い違っていないか。食い違っていれば理由を返す（null なら問題なし）。
// 間違った表で強制変換したファイルは、通信の番号は今の版のものでも、プレイヤーの出現や移動が正しい番号に入っていない。
export function checkAgainstOwn(buf, tables) {
  const DATA_START = 876, HDR = 12;
  if (buf.length < DATA_START) return null;
  const end = Math.min(DATA_START + buf.readInt32LE(0x48), buf.length);
  const sizes = new Map(); // opcode -> Set(payload length)
  let off = DATA_START;
  while (off + HDR <= end) {
    const opcode = buf.readUInt16LE(off);
    const length = buf.readUInt16LE(off + 2);
    if (off + HDR + length > end) break;
    if (opcode < 0xf000) {
      if (!sizes.has(opcode)) sizes.set(opcode, new Set());
      sizes.get(opcode).add(length);
    }
    off += HDR + length;
  }
  const opcodes = [...sizes.keys()];
  for (const table of tables) {
    const values = new Set(Object.values(table.opcodes));
    const share = opcodes.filter((o) => values.has(o)).length / Math.max(1, opcodes.length);
    if (share < 0.4) continue; // 別の版（違う版なら 0.1 台、同じ版なら 0.5 以上）
    const expect = { PlayerSpawn: 664, ActorMove: 16 };
    for (const [name, length] of Object.entries(expect)) {
      const opcode = table.opcodes[name];
      if (opcode === undefined) continue;
      const seen = sizes.get(opcode);
      if (!seen || seen.size !== 1 || !seen.has(length)) {
        return `${name}（${table.label} では 0x${opcode.toString(16)}・${length}バイト）が正しく入っていない`;
      }
    }
  }
  return null;
}

const ownTables = loadOwnTables();

// --- 新規メッセージを集める（after でページング） ---------------------------
const fresh = [];
let after = startCursor;
for (let page = 0; page < 50; page++) {
  const batch = await fetchAfter(after);
  if (batch.length === 0) break;
  fresh.push(...batch);
  after = batch.reduce((acc, msg) => maxId(acc, msg.id), after);
  if (batch.length < 100) break;
}

fresh.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)); // 古い順

let added = 0;
let cursor = startCursor;
for (const msg of fresh) {
  cursor = maxId(cursor, msg.id);
  const dat = (msg.attachments || []).find((a) => (a.filename || '').toLowerCase().endsWith('.dat'));
  if (!dat) continue;

  const meta = parseMeta(msg.content || '');
  if (!meta.id) continue;          // ReplayToolbox 由来でない投稿は無視
  if (known.has(meta.id)) continue; // 既出はスキップ

  let bytes;
  try {
    bytes = await download(dat.url);
  } catch (e) {
    console.error(`skip ${meta.id}: ${e.message}`);
    continue;
  }

  // 間違った表で強制変換されたものなど、壊れたファイルは取り込まない（変換の見本に使われると被害が広がる）。
  const problem = checkAgainstOwn(bytes, ownTables);
  if (problem) {
    console.error(`skip ${meta.id}: ${problem}`);
    continue;
  }

  fs.writeFileSync(path.join(PENDING, `${meta.id}.dat`), bytes); // アップロード待ち
  index.push({
    id: meta.id,
    content: meta.content ?? '',
    kind: meta.kind ?? '',
    recordedAt: meta.recordedAt ?? '',
    build: readBuild(bytes) || (meta.build ?? 0),
    sharer: meta.sharer ?? '',
    url: `${ASSET_BASE}${meta.id}.dat`,
    size: bytes.length,
    uploadedAt: new Date().toISOString(),
    jobs: readJobs(bytes),
  });
  known.add(meta.id);
  added++;
  console.log(`+ ${meta.id} (${meta.content} / ${meta.kind}) ${bytes.length}B`);
}

index.sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1)); // 新しい順
fs.writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2) + '\n');
fs.writeFileSync(CURSOR_PATH, cursor + '\n');

console.log(`done: +${added} new, ${index.length} total, cursor=${cursor}`);
