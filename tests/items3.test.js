'use strict';
// Objets des factions désavantagées (Marteau, Drapeau, Engrais), retard aux points cumulés, boutique secrète de l'Overdrive+.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3137;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const ANNEX = new Set(GAME.campaign.annex);
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0', TEST_MOVE_ROLL: '0.999', ITEM_GIFT_MS: '0', TREASURE_MS: '0', ...env },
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
const give = (n, it, q = 1) => run('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, ?) ON CONFLICT (user_id, item) DO UPDATE SET qty = excluded.qty', uid(n), it, q);
const place = (n, at) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL WHERE user_id = ?", at, Date.now(), uid(n));
const use = (n, item) => C[n]('/item/use', { item });
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const homes = new Set(GAME.generals.roster.map((g) => g.home));
const free = (f) => MAP.territories.filter((t) => t.faction === f && !ANNEX.has(t.id) && !homes.has(t.id)).map((t) => t.id);
function battle(territory, attacker, defender, contribs, endsIn = 600000) {
  return withDb((d) => {
    const now = Date.now();
    const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid(), territory, attacker, defender, now, now + endsIn).lastInsertRowid);
    for (const [n, side, faction] of contribs) d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, 1, ?, NULL, 'action', 0)").run(id, territory, uid(n), faction, side, now);
    return id;
  });
}
const powerOf = async (n, T) => (await C[n]('/map')).d.territories.find((t) => t.id === T).battle.power;

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Bleu2', 'bleue');
    const R = free('rouge'); const B = free('bleue');

    console.log('# Marteau');
    place('Rouge1', R[0]); place('Bleu1', R[0]);
    let bid = battle(R[0], 'bleue', 'rouge', [['Bleu1', 'attack', 'bleue'], ['Rouge1', 'defense', 'rouge']]);
    give('Rouge1', 'hammer');
    let r = await use('Rouge1', 'hammer');
    check('faction non désavantagée : refusé', r.s === 409 && r.d.error === 'item_not_disadvantaged');
    // Les Aigles très en retard aux points cumulés : désavantagés.
    run("INSERT OR REPLACE INTO faction_points (faction, points) VALUES ('rouge', 100), ('bleue', 1000), ('jaune', 900)");
    r = await use('Rouge1', 'hammer');
    check('Aigles en retard aux points : Marteau utilisé, 1 ennemi touché', r.s === 200 && r.d.used.cancelled === 1, JSON.stringify([r.s, r.d.error, r.d.used]));
    check('les actions ennemies sont annulées', !row("SELECT 1 FROM contributions WHERE battle_id = ? AND side = 'attack'", bid) && !!row("SELECT 1 FROM contributions WHERE battle_id = ? AND side = 'defense'", bid));
    run('UPDATE player_state SET actions = 8, actions_at = ? WHERE user_id = ?', Date.now(), uid('Bleu1'));
    r = await C.Bleu1('/act', { action: 'attack' });
    check('l\'ennemi touché ne peut plus attaquer ici', r.s === 409 && r.d.error === 'hammered', JSON.stringify(r.d));
    check('il est prévenu', (await C.Bleu1('/notifications')).d.notifications.some((n) => n.type === 'hammered'));
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Drapeau');
    place('Rouge1', B[0]);
    bid = battle(B[0], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge']], 1500);
    const a0 = (await powerOf('Rouge1', B[0])).attack;
    give('Rouge1', 'flag');
    r = await use('Rouge1', 'flag');
    const a1 = (await powerOf('Rouge1', B[0])).attack;
    check('Drapeau : +10 % au total de l\'attaque', r.s === 200 && Math.abs(a1 - a0 * 1.1) < 0.02, `${a0} → ${a1}`);
    await sleep(2000);
    await C.Rouge1('/map');
    const tr = (await C.Bleu1('/map')).d.territories.find((t) => t.id === B[0]);
    check('bataille gagnée : territoire insaisissable ~24 h', tr.faction === 'rouge' && tr.untouchableUntil > Date.now() + 23 * 3_600_000, JSON.stringify([tr.faction, tr.untouchableUntil - Date.now()]));

    console.log('# Engrais');
    place('Rouge1', R[1]);
    run('UPDATE characters SET gold = 0, xp = 0 WHERE user_id = ?', uid('Rouge1'));
    r = await C.Rouge1('/act', { action: 'gather' });
    const g1 = r.d.character.gold;
    give('Rouge1', 'fertilizer');
    r = await use('Rouge1', 'fertilizer');
    check('Engrais posé', r.s === 200 && r.d.used.factor === 3, JSON.stringify(r.d.error));
    run('UPDATE characters SET gold = 0 WHERE user_id = ?', uid('Rouge1'));
    r = await C.Rouge1('/act', { action: 'gather' });
    check('récolte triplée', r.s === 200 && r.d.character.gold === g1 * 3, JSON.stringify([g1, r.d.character?.gold]));

    console.log('# Ravitaillement des factions en retard aux points');
    await restart({ ITEM_GIFT_MS: '1200', TEST_ITEM_ROLL: '0' });
    await C.Rouge1('/map');
    await sleep(1400);
    await C.Rouge1('/map');
    const invR = (await C.Rouge1('/inventory')).d.items;
    check('les Aigles (en retard aux points) reçoivent un objet', invR.some((x) => x.id === 'vulnerary'), JSON.stringify(invR));
    check('les Lions (en tête aux points) rien', (await C.Bleu2('/inventory')).d.items.length === 0);

    console.log('# Boutique secrète (Overdrive+)');
    await restart({ ITEM_GIFT_MS: '0', TEST_END_AT: String(Date.now() + 10 * 3_600_000), OVERDRIVE_HOURS: '24' });
    withDb((d) => { const up = d.prepare("UPDATE territories SET faction = 'bleue' WHERE id = ?"); let k = 0; for (const t of MAP.territories) if (t.faction === 'rouge' && !ANNEX.has(t.id)) { if (k >= 6) up.run(t.id); k += 1; } });
    const shopR = (await C.Rouge1('/inventory')).d.shop;
    const shopB = (await C.Bleu1('/inventory')).d.shop;
    const sec = shopR.filter((x) => x.secret).map((x) => `${x.id}:${x.price}`).join(',');
    check('Aigles minoritaires (Overdrive+) : Marteau 1500, Drapeau 1000 en boutique secrète', sec === 'hammer:1500,flag:1000', JSON.stringify(shopR));
    check("… l'Engrais, moins cher en boutique de l'Overdrive avec la remise (400), n'apparaît qu'une fois", shopR.filter((x) => x.id === 'fertilizer').map((x) => `${x.price}:${!!x.overdrive}`).join(',') === '400:true', JSON.stringify(shopR.filter((x) => x.id === 'fertilizer')));
    check('Lions : pas de boutique secrète', !shopB.some((x) => x.secret));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
