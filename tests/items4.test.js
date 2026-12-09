'use strict';
// Patch 4.2 : Coup bas, Goutte de force, Sortie de secours.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3146;
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '600', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999', TEST_MOVE_ROLL: '0.999', TEST_HP_ROLL: '0.99', HP_ON: '1', ITEM_GIFT_MS: '0', ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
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
const give = (n, item, qty = 1) => run('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, ?) ON CONFLICT (user_id, item) DO UPDATE SET qty = qty + excluded.qty', uid(n), item, qty);
const place = (n, at, hp = null) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL, hp_pts = ?, hp_hurt_at = ?, poisoned = NULL WHERE user_id = ?", at, Date.now(), hp, Date.now(), uid(n));
const hpOf = (n) => row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid(n)).hp_pts ?? 30;
const resetMap = () => withDb((d) => { const up = d.prepare('UPDATE territories SET faction = ? WHERE id = ?'); for (const t of MAP.territories) up.run(t.faction || null, t.id); d.exec('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs; DELETE FROM general_verdicts'); });
function battle(territory, attacker, defender, contribs, endsIn = -1000) {
  return withDb((d) => {
    const cid = d.prepare('SELECT id FROM campaigns WHERE ended_at IS NULL').get().id;
    const now = Date.now();
    const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid, territory, attacker, defender, now, now + endsIn).lastInsertRowid);
    for (const [n, side, faction, power = 1] of contribs) d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'action', 0)").run(id, territory, uid(n), faction, side, power, now);
    return id;
  });
}

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Bleu1', 'bleue');
    resetMap();
    // Rowe vidée de ses généraux pour maîtriser la bataille ; Dedue y viendra pour le Coup bas.
    run("UPDATE generals SET territory = 'fhirdiad' WHERE territory = 'rowe'");

    console.log('# Coup bas');
    place('Rouge1', 'rowe'); place('Bleu1', 'rowe');
    let inv = (await C.Rouge1('/inventory')).d;
    check('cibles : Bleu1 présent à Rowe', inv.targets.lowblow.some((x) => x.value === 'Bleu1'), JSON.stringify(inv.targets.lowblow));
    let r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('sans Coup bas en poche : refusé', r.s === 409, JSON.stringify(r.d));
    give('Rouge1', 'lowblow', 3);
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Rouge1' });
    check('pas sur soi-même', r.s === 409 && r.d.error === 'lowblow_target', JSON.stringify(r.d));
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    const first = r.d.used?.strike?.hp;
    check('Strike down! immédiat sur Bleu1, sans bataille', r.s === 200 && first > 0 && hpOf('Bleu1') === 30 - first, JSON.stringify([r.d.error, r.d.used, hpOf('Bleu1')]));
    check('… la victime est prévenue', !!row("SELECT 1 FROM notifications WHERE user_id = ? AND type = 'struck_down'", uid('Bleu1')));
    check('… un Coup bas consommé', row("SELECT qty FROM inventory WHERE user_id = ? AND item = 'lowblow'", uid('Rouge1')).qty === 2);

    console.log('# Goutte de force');
    give('Rouge1', 'strength', 2);
    r = await C.Rouge1('/item/use', { item: 'strength' });
    check('Goutte de force activée', r.s === 200 && r.d.used.strength === true, JSON.stringify(r.d));
    r = await C.Rouge1('/item/use', { item: 'strength' });
    check('… pas deux à la fois', r.s === 409 && r.d.error === 'item_already', JSON.stringify(r.d));
    place('Bleu1', 'rowe');
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('le Strike down! suivant fait double dégâts', r.s === 200 && r.d.used.strike.boosted === true && r.d.used.strike.hp === first * 2, JSON.stringify(r.d.used?.strike));
    place('Bleu1', 'rowe');
    give('Rouge1', 'lowblow');
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('… puis la goutte est épuisée', r.s === 200 && !r.d.used.strike.boosted && r.d.used.strike.hp === first, JSON.stringify(r.d.used?.strike));

    console.log('# Coup bas sur un général');
    run("UPDATE generals SET territory = 'rowe', status = 'alive', faction = 'bleue', hp_pts = 1, retreat_until = NULL WHERE gid = 'dedue'");
    inv = (await C.Rouge1('/inventory')).d;
    check('Dedue, à Rowe, est une cible', inv.targets.lowblow.some((x) => x.value === 'g:dedue' && x.general), JSON.stringify(inv.targets.lowblow));
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'g:dedue' });
    const ded = row("SELECT status, territory, retreat_until FROM generals WHERE gid = 'dedue'");
    check('Dedue à 0 PV : il se replie au lieu de mourir', r.s === 200 && r.d.used.strike.ko && ded.status === 'alive' && ded.territory !== 'rowe' && ded.retreat_until > Date.now(), JSON.stringify([r.d.error, r.d.used?.strike?.ko, ded]));

    console.log('# Dé pipé');
    give('Rouge1', 'lowblow', 6); give('Rouge1', 'die', 2); give('Rouge1', 'strength');
    place('Rouge1', 'rowe'); place('Bleu1', 'rowe');
    r = await C.Rouge1('/item/use', { item: 'die' });
    check('Dé pipé activé', r.s === 200 && r.d.used.die === true, JSON.stringify(r.d));
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('coup critique garanti (×2)', r.s === 200 && r.d.used.strike.crit && r.d.used.strike.loaded && r.d.used.strike.hp === first * 2, JSON.stringify(r.d.used?.strike));
    place('Bleu1', 'rowe');
    await C.Rouge1('/item/use', { item: 'die' }); await C.Rouge1('/item/use', { item: 'strength' });
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('Dé pipé + Goutte de force : ×4', r.s === 200 && r.d.used.strike.hp === first * 4, JSON.stringify(r.d.used?.strike));
    place('Bleu1', 'rowe');
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('… puis plus de critique garanti', r.s === 200 && !r.d.used.strike.crit && r.d.used.strike.hp === first, JSON.stringify(r.d.used?.strike));

    console.log('# Miroir');
    place('Rouge1', 'rowe'); place('Bleu1', 'rowe');
    give('Bleu1', 'mirror');
    r = await C.Bleu1('/item/use', { item: 'mirror' });
    check('Miroir activé', r.s === 200 && r.d.used.mirror === true, JSON.stringify(r.d));
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('le Strike down! est renvoyé : Bleu1 ne perd rien, Rouge1 encaisse', r.s === 200 && r.d.used.strike.mirrored === first && hpOf('Bleu1') === 30 && hpOf('Rouge1') === 30 - first, JSON.stringify([r.d.used?.strike, hpOf('Bleu1'), hpOf('Rouge1')]));
    check('… Bleu1 est prévenu', !!row("SELECT 1 FROM notifications WHERE user_id = ? AND type = 'mirror_saved'", uid('Bleu1')));
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('… une seule fois', r.s === 200 && !r.d.used.strike.mirrored && hpOf('Bleu1') === 30 - first, JSON.stringify(r.d.used?.strike));

    console.log('# Fumigène');
    place('Rouge1', 'rowe'); place('Bleu1', 'rowe');
    give('Bleu1', 'smoke');
    r = await C.Bleu1('/item/use', { item: 'smoke' });
    check('Fumigène activé', r.s === 200 && r.d.used.smokeUntil > Date.now(), JSON.stringify(r.d));
    inv = (await C.Rouge1('/inventory')).d;
    check('Bleu1 ne peut plus être ciblé', !inv.targets.lowblow.some((x) => x.value === 'Bleu1'), JSON.stringify(inv.targets.lowblow));
    r = await C.Rouge1('/item/use', { item: 'lowblow', target: 'Bleu1' });
    check('… Coup bas refusé', r.s === 409 && r.d.error === 'lowblow_target', JSON.stringify(r.d));
    run("UPDATE player_events SET count = 0 WHERE event = 'item_smoke_until'");

    console.log('# Pansement');
    place('Rouge1', 'rowe', 10);
    run('UPDATE characters SET gold = 1000 WHERE user_id = ?', uid('Rouge1'));
    inv = (await C.Rouge1('/inventory')).d;
    check('Pansement en boutique à 150 or', inv.shop.some((x) => x.id === 'bandage' && x.price === 150 && !x.overdrive), JSON.stringify(inv.shop.filter((x) => !x.weapon).map((x) => [x.id, x.price])));
    r = await C.Rouge1('/shop/buy', { item: 'bandage' });
    check('… acheté', r.s === 200, JSON.stringify(r.d.error));
    r = await C.Rouge1('/item/use', { item: 'bandage' });
    check('… rend 5 PV', r.s === 200 && r.d.used.hp === 5 && hpOf('Rouge1') === 15, JSON.stringify([r.d.used, hpOf('Rouge1')]));

    console.log('# Sortie de secours');
    place('Rouge1', 'rowe'); place('Bleu1', 'rowe');
    run("UPDATE territories SET faction = 'rouge' WHERE id = 'rowe'"); battle('rowe', 'bleue', 'rouge', [['Bleu1', 'attack', 'bleue'], ['Rouge1', 'defense', 'rouge']]); // attaque ratée (tirage forcé)
    await C.Rouge1('/map');
    let st = row('SELECT status, territory FROM player_state WHERE user_id = ?', uid('Bleu1'));
    check('sans Sortie de secours : Bleu1 doit se replier (frappable)', st.status === 'retreating', JSON.stringify(st));
    resetMap();
    run("UPDATE generals SET territory = 'fhirdiad' WHERE territory = 'rowe'");
    place('Rouge1', 'rowe'); place('Bleu1', 'rowe');
    give('Bleu1', 'eject');
    r = await C.Bleu1('/item/use', { item: 'eject' });
    check('Sortie de secours activée', r.s === 200 && r.d.used.eject === true, JSON.stringify(r.d));
    run("UPDATE territories SET faction = 'rouge' WHERE id = 'rowe'"); battle('rowe', 'bleue', 'rouge', [['Bleu1', 'attack', 'bleue'], ['Rouge1', 'defense', 'rouge']]); // attaque ratée (tirage forcé)
    await C.Rouge1('/map');
    st = row('SELECT status, territory FROM player_state WHERE user_id = ?', uid('Bleu1'));
    const owner = row('SELECT faction FROM territories WHERE id = ?', st.territory)?.faction;
    check('défaite : Bleu1 replié aussitôt sur un territoire allié, hors d\'atteinte', st.status === 'alive' && st.territory !== 'rowe' && owner === 'bleue', JSON.stringify([st, owner]));
    check('… prévenu', !!row("SELECT 1 FROM notifications WHERE user_id = ? AND type = 'ejected'", uid('Bleu1')));
    check('… et la sortie est consommée', !row("SELECT count FROM player_events WHERE user_id = ? AND event = 'item_eject' AND count > 0", uid('Bleu1')));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
