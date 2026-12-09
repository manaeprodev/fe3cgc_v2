'use strict';
// Patch 4.4 : Revanche et Hégémonie, selon les points cumulés de toutes les campagnes.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3147;
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '600', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999', ...env, TEST_NO_REVANCHE: '0' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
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
const setPoints = (pts) => withDb((d) => { d.exec('DELETE FROM faction_points'); for (const [f, n] of Object.entries(pts)) d.prepare('INSERT INTO faction_points (faction, points) VALUES (?, ?)').run(f, n); });
const perk = async (n, id) => (await C[n](`/profile?pseudo=${n}`)).d.mods?.find((m) => m.type === 'perk' && m.perk === id) || null;

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Jaune1', 'jaune');
    // Jaune1 attaque Rowe : la puissance de chaque action est enregistrée au moment de l'action.
    withDb((d) => { d.exec("UPDATE territories SET faction = 'bleue' WHERE id = 'rowe'"); d.exec("UPDATE generals SET territory = 'fhirdiad' WHERE territory = 'rowe'"); });
    const pwr = async () => {
      withDb((d) => d.prepare("UPDATE player_state SET territory = 'rowe', status = 'alive', actions = 8, actions_at = ? WHERE user_id = ?").run(Date.now(), uid('Jaune1')));
      const r = await C.Jaune1('/act', { action: 'attack' });
      if (r.s !== 200) throw new Error(JSON.stringify(r.d));
      return withDb((d) => d.prepare("SELECT power FROM contributions WHERE user_id = ? AND kind = 'action' ORDER BY id DESC LIMIT 1").get(uid('Jaune1')).power);
    };

    console.log('# Points égaux : rien');
    setPoints({ rouge: 500, bleue: 500, jaune: 500, violette: 500 });
    await sleep(10_500);
    const p0 = await pwr();
    check('pas de Revanche ni d\'Hégémonie', !(await perk('Jaune1', 'revanche')) && !(await perk('Bleu1', 'hegemony')));

    console.log('# Totaux actuels : Lions 894, Aigles 791, Cerfs 580, Loups 119');
    setPoints({ rouge: 791, bleue: 894, jaune: 580, violette: 119 });
    await sleep(10_500);
    const pj = await perk('Jaune1', 'revanche');
    check('Cerfs : Revanche ×1,41 et +27 % de points', pj && pj.n === 1.41 && pj.hp === 27, JSON.stringify(pj));
    const pr = await perk('Rouge1', 'revanche');
    check('Aigles : Revanche ×1,1 et +7 % de points', pr && pr.n === 1.1 && pr.hp === 7, JSON.stringify(pr));
    const hb = await perk('Bleu1', 'hegemony');
    check('Lions : Hégémonie -13 %', hb && hb.n === 13 && !(await perk('Bleu1', 'revanche')), JSON.stringify(hb));
    const p1 = await pwr();
    check('la puissance des Cerfs passe à ×1,41', Math.abs(p1 / p0 - 1.41) < 0.02, `${p0} → ${p1}`);

    console.log('# Avance trop faible : pas d\'Hégémonie');
    setPoints({ rouge: 880, bleue: 900, jaune: 850, violette: 860 });
    await sleep(10_500);
    check('Lions à +2 % seulement : pas d\'Hégémonie', !(await perk('Bleu1', 'hegemony')));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
