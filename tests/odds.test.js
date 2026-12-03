'use strict';
// PV du vainqueur selon ses chances, attaquant vainqueur à 0 PV qui doit se replier (la victoire à la Pyrrhus est dans hp.test.js).
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3138;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const ANNEX = new Set(GAME.campaign.annex);
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0', TEST_MOVE_ROLL: '0.999', TEST_HP_ROLL: '0.999', HP_ON: '1', TEST_NO_ODDS: '0', TEST_CRIT_ROLL: '0', ITEM_GIFT_MS: '0', TREASURE_MS: '0', ...env },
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
const row = (sql, ...a) => withDb((d) => d.prepare(sql).get(...a));
const run = (sql, ...a) => withDb((d) => d.prepare(sql).run(...a));
const hpPts = (n) => row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid(n)).hp_pts;
const place = (n, at, hp = null) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL, hp_pts = ? WHERE user_id = ?", at, Date.now(), hp, uid(n));
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const homes = new Set(GAME.generals.roster.map((g) => g.home));
const free = (f) => MAP.territories.filter((t) => t.faction === f && !ANNEX.has(t.id) && !homes.has(t.id)).map((t) => t.id);
function battle(territory, attacker, defender, contribs, endsIn) {
  return withDb((d) => {
    const now = Date.now();
    const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid(), territory, attacker, defender, now, now + endsIn).lastInsertRowid);
    for (const [n, side, faction, power] of contribs) d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'action', 0)").run(id, territory, uid(n), faction, side, power ?? 1, now);
    return id;
  });
}
const factor = (p) => {
  const pts = GAME.campaign.hp.winOdds.points;
  if (p <= pts[0][0]) return pts[0][1];
  if (p >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  for (let i = 1; i < pts.length; i += 1) if (p <= pts[i][0]) { const [x0, y0] = pts[i - 1]; const [x1, y1] = pts[i]; return y0 + (y1 - y0) * ((p - x0) / (x1 - x0)); }
  return 1;
};

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge'); await mk('Bleu1', 'bleue');
    const B = free('bleue');
    const base = GAME.campaign.hp.loss.attackWin;

    console.log('# Victoire improbable : beaucoup de PV perdus');
    place('Rouge1', B[0]);
    let bid = battle(B[0], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 1]], 1500);
    const ch1 = (await C.Rouge1('/map')).d.territories.find((t) => t.id === B[0]).battle.chance / 100;
    await sleep(1900);
    await C.Rouge1('/map');
    const lost1 = 30 - (hpPts('Rouge1') ?? 30);
    const exp1 = Math.ceil(base * factor(ch1));
    check(`attaque gagnée à ${Math.round(ch1 * 100)} % : ${exp1} PV perdus (×${factor(ch1).toFixed(2)})`, row('SELECT success FROM battles WHERE id = ?', bid).success === 1 && Math.abs(lost1 - exp1) <= 1 && lost1 > base, `${lost1} (attendu ${exp1})`);

    console.log('# Victoire nette : peu de PV perdus');
    place('Rouge1', B[1]);
    bid = battle(B[1], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 40]], 1500);
    const ch2 = (await C.Rouge1('/map')).d.territories.find((t) => t.id === B[1]).battle.chance / 100;
    await sleep(1900);
    await C.Rouge1('/map');
    const lost2 = 30 - (hpPts('Rouge1') ?? 30);
    check(`attaque gagnée à ${Math.round(ch2 * 100)} % : moins de PV que la base (${base})`, lost2 < base, `${lost2}`);

    console.log('# Attaquant vainqueur à 0 PV : repli');
    place('Rouge1', B[2], 2); place('Rouge2', B[2]);
    battle(B[2], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 20], ['Rouge2', 'attack', 'rouge', 20]], 1500);
    await sleep(1900);
    await C.Rouge2('/map');
    const ps1 = row('SELECT status, hp_pts, territory FROM player_state WHERE user_id = ?', uid('Rouge1'));
    check('territoire conquis grâce à Rouge2', row('SELECT faction FROM territories WHERE id = ?', B[2]).faction === 'rouge');
    check('Rouge1 (2 PV) n\'est pas mis hors de combat : 1 PV et repli obligatoire', ps1.status === 'retreating' && ps1.hp_pts === 1 && ps1.territory === B[2], JSON.stringify(ps1));
    check('… et il est prévenu', (await C.Rouge1('/notifications')).d.notifications.some((n) => n.type === 'fell_after_win'));

    console.log('# Tombé : pas d\'attaque avant 15 PV');
    place('Rouge1', B[3], 14);
    let r = await C.Rouge1('/act', { action: 'attack' });
    check('à 14 PV : attaque refusée', r.s === 409 && r.d.error === 'needs_heal', JSON.stringify([r.s, r.d.error]));
    r = await C.Rouge1('/act', { action: 'defend' });
    check('… la défense reste permise (pas de refus needs_heal)', r.d.error !== 'needs_heal', JSON.stringify([r.s, r.d.error]));
    place('Rouge1', B[3], 15);
    r = await C.Rouge1('/act', { action: 'attack' });
    check('à 15 PV : attaque possible, verrou levé', r.s === 200 && row('SELECT heal_lock FROM player_state WHERE user_id = ?', uid('Rouge1')).heal_lock === 0, JSON.stringify([r.s, r.d.error]));
    console.log('# Strike down! : coup critique');
    place('Rouge2', B[4]); place('Bleu1', B[4]);
    battle(B[4], 'rouge', 'bleue', [['Rouge2', 'attack', 'rouge', 40], ['Bleu1', 'defense', 'bleue', 1]], 1500);
    await sleep(1900);
    await C.Rouge2('/map');
    const hb = hpPts('Bleu1') ?? 30;
    r = await C.Rouge2('/strike', { target: 'Bleu1' });
    check(`coup critique : dégâts doublés (${GAME.campaign.hp.strikeDown} × 2)`, r.s === 200 && r.d.strike.crit === true && r.d.strike.hp === Math.min(hb, GAME.campaign.hp.strikeDown * 2), JSON.stringify([r.s, r.d.error, r.d.strike, hb]));
    check('un joueur jamais tombé n\'a pas de verrou', row('SELECT heal_lock FROM player_state WHERE user_id = ?', uid('Rouge2')).heal_lock === 0);
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
