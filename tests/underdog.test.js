'use strict';
// Résistance : les factions en sous-nombre de joueurs actifs voient leurs actions de combat compter davantage.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3143;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999', TEST_MOVE_ROLL: '0.999', HP_ON: '1', ITEM_GIFT_MS: '0', ...env, TEST_NO_UNDERDOG: '0' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
const stop = () => new Promise((r) => { server.once('exit', r); server.kill(); });
const restart = async (env) => { await stop(); await start(env); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withDb = (fn) => { const d = new DatabaseSync(path.join(dataDir, 'conquete.db')); d.exec('PRAGMA busy_timeout = 5000'); try { return fn(d); } finally { d.close(); } };
let failures = 0, total = 0;
const check = (label, ok, detail = '') => { total += 1; if (!ok) failures += 1; console.log(`${ok ? 'ok  ' : 'ÉCHEC'} ${label}${detail !== '' ? ' — ' + detail : ''}`); };
function client() {
  let cookie = '';
  return async (p, body) => {
    const r = await fetch(`http://localhost:${PORT}/api${p}`, { method: body ? 'POST' : 'GET', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return { s: r.status, d: await r.json() };
  };
}
const C = {};
const mk = async (name, faction) => {
  C[name] = client();
  const pw = 'mot-de-passe-' + name;
  await C[name]('/register', { email: `${name.toLowerCase()}@example.test`, password: pw, passwordConfirm: pw });
  const r = await C[name]('/character', { pseudo: name, birthday: '1995-04-12', class: 'soldier', avatar: 'avatar_1.webp', faction });
  if (r.s !== 201) throw new Error(JSON.stringify(r.d));
};
const uid = (n) => withDb((d) => d.prepare('SELECT user_id FROM characters WHERE pseudo = ?').get(n).user_id);
const row = (sql, ...a) => withDb((d) => d.prepare(sql).get(...a));
const run = (sql, ...a) => withDb((d) => d.prepare(sql).run(...a));


(async () => {
  try {
    await start();
    for (const n of ['Bleu1', 'Bleu2', 'Bleu3', 'Bleu4']) await mk(n, 'bleue');
    await mk('Jaune1', 'jaune'); await mk('Jaune2', 'jaune'); await mk('Rouge1', 'rouge');
    // Un compte inactif depuis longtemps ne compte pas.
    await mk('Rouge2', 'rouge');
    run("UPDATE users SET last_login_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", uid('Rouge2'));
    await sleep(10_500); // cache de 10 s
    const ud = async (n) => (await C[n](`/profile?pseudo=${n}`)).d.mods?.find((m) => m.type === 'perk' && m.perk === 'underdog')?.n || 1;
    check('4 Lions : pas de bonus', (await ud('Bleu1')) === 1);
    check('2 Cerfs : ×1,75', (await ud('Jaune1')) === 1.75, String(await ud('Jaune1')));
    check('1 Aigle actif (l\'inactif ne compte pas) : ×3', (await ud('Rouge1')) === 3, String(await ud('Rouge1')));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
