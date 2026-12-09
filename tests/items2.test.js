'use strict';
// Objets avancés (Élixir, Bannière, Corne, Poudre noire, Torche, Plume d'ange, Rations, Bouclier sacré, Lettre de Sothis,
// Longue-vue, Faux ordres, Sceau de trêve) et trésors sur les territoires des factions en perdition.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3135;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const ANNEX = new Set(GAME.campaign.annex);
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999', TEST_MOVE_ROLL: '0.999', TEST_HP_ROLL: '0.999', HP_ON: '1', ITEM_GIFT_MS: '0', TREASURE_MS: '0', ...env },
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
const qty = (n, it) => row('SELECT qty FROM inventory WHERE user_id = ? AND item = ?', uid(n), it)?.qty || 0;
const give = (n, it, q = 1) => run('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, ?) ON CONFLICT (user_id, item) DO UPDATE SET qty = excluded.qty', uid(n), it, q);
const place = (n, at) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL, hp_pts = NULL WHERE user_id = ?", at, Date.now(), uid(n));
const use = (n, item, target) => C[n]('/item/use', { item, target });
const terrOf = (map, id) => map.territories.find((t) => t.id === id);
const hpPts = (n) => row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid(n)).hp_pts;
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const battle = (territory, attacker, defender, endsIn = 3_600_000) => Number(run('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)', cid(), territory, attacker, defender, Date.now(), Date.now() + endsIn).lastInsertRowid);
const homes = new Set(GAME.generals.roster.map((g) => g.home));
const freeOf = (f, skip = []) => MAP.territories.filter((t) => t.faction === f && !ANNEX.has(t.id) && !homes.has(t.id) && !skip.includes(t.id)).map((t) => t.id);

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge');
    await mk('Bleu1', 'bleue'); await mk('Bleu2', 'bleue');
    const R = freeOf('rouge');
    const B = freeOf('bleue');
    check('31 objets dans la config (Plume de hibou comprise), ravitaillement toutes les 12 h', GAME.items.list.length === 31 && GAME.items.giftHours === 12);

    console.log('# Élixir, Rations');
    place('Rouge1', R[0]);
    give('Rouge1', 'elixir');
    run('UPDATE player_state SET hp_pts = 3 WHERE user_id = ?', uid('Rouge1'));
    let r = await use('Rouge1', 'elixir');
    check('Élixir : tous les PV', r.s === 200 && hpPts('Rouge1') === null && r.d.used.hp === 27, JSON.stringify([r.d.error, r.d.used]));
    give('Rouge1', 'rations', 2);
    r = await use('Rouge1', 'rations');
    check('Rations : +3 actions au-delà du maximum', r.s === 200 && r.d.player.actions === 11, JSON.stringify([r.d.error, r.d.player?.actions]));
    r = await use('Rouge1', 'rations');
    check('Rations : une fois par jour', r.s === 409 && r.d.error === 'item_daily' && qty('Rouge1', 'rations') === 1);
    give('Rouge1', 'energy', 1);
    r = await use('Rouge1', 'energy');
    check('Energy drink : refusé avec une réserve déjà pleine', r.s === 409 && r.d.error === 'actions_full' && qty('Rouge1', 'energy') === 1);
    run('UPDATE player_state SET actions = 2, actions_at = ? WHERE user_id = ?', Date.now(), uid('Rouge1'));
    r = await use('Rouge1', 'energy');
    check('Energy drink : réserve remplie au maximum', r.s === 200 && r.d.player.actions === r.d.player.maxActions && r.d.used.actions === r.d.player.maxActions - 2 && qty('Rouge1', 'energy') === 0, JSON.stringify([r.d.error, r.d.used, r.d.player?.actions, r.d.player?.maxActions]));
    check('Energy drink : rare, garanti possible dans un coffre rare', GAME.items.list.find((x) => x.id === 'energy').rare === true && GAME.items.treasures.rare.guaranteed.energy > 0);

    console.log('# Bannière de ralliement, Corne de guerre');
    place('Rouge1', B[0]);
    battle(B[0], 'rouge', 'bleue');
    run("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES ((SELECT max(id) FROM battles), ?, ?, 'rouge', 'attack', 1, ?, NULL, 'action', 0)", B[0], uid('Rouge1'), Date.now());
    const before = terrOf((await C.Rouge1('/map')).d, B[0]).battle.power.attack;
    give('Rouge1', 'banner', 2);
    r = await use('Rouge1', 'banner');
    const after = terrOf((await C.Rouge1('/map')).d, B[0]).battle.power.attack;
    check('Bannière : +15 % de puissance pour les Aigles dans cette bataille', r.s === 200 && Math.abs(after - before * 1.15) < 0.02, `${before} → ${after}`);
    r = await use('Rouge1', 'banner');
    check('une seule bannière par faction et par bataille', r.s === 409 && r.d.error === 'item_already' && qty('Rouge1', 'banner') === 1);
    r = await C.Rouge1('/rally', {});
    check('appel à l\'aide lancé', r.s === 200);
    r = await C.Rouge1('/rally', {});
    check('… pas deux fois', r.s === 409);
    give('Rouge1', 'horn');
    r = await use('Rouge1', 'horn');
    check('Corne de guerre : un nouvel appel à l\'aide', r.s === 200 && withDb((d) => d.prepare("SELECT count(*) AS n FROM world_events WHERE type = 'rally'").get().n) === 2);
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Poudre noire');
    run("INSERT OR REPLACE INTO territory_builds (territory, spec, level) VALUES (?, 'fortress', 2)", B[1]);
    place('Rouge1', B[1]);
    give('Rouge1', 'powder');
    r = await use('Rouge1', 'powder');
    check('un niveau de bâtiment ennemi en moins', r.s === 200 && row('SELECT level FROM territory_builds WHERE territory = ?', B[1])?.level === 1, JSON.stringify([r.d.error, r.d.used]));
    give('Rouge1', 'powder');
    place('Rouge1', R[0]);
    r = await use('Rouge1', 'powder');
    check('pas sur son propre territoire', r.s === 409 && r.d.error === 'item_no_building');

    console.log('# Torche, Longue-vue');
    const nbOf = (id) => [...new Set([...(MAP.territories.find((t) => t.id === id).neighbors || []), ...MAP.territories.filter((t) => (t.neighbors || []).includes(id)).map((t) => t.id)])];
    const near = nbOf('blaiddyd')[0];
    run("INSERT OR REPLACE INTO fogs (territory, faction, battle_id, until, user_id) VALUES (?, 'bleue', NULL, ?, NULL)", 'blaiddyd', Date.now() + 3_600_000);
    place('Rouge1', near);
    let map = (await C.Rouge1('/map')).d;
    check('brouillard ennemi voisin : caché', terrOf(map, 'blaiddyd').fog?.hidden === true);
    give('Rouge1', 'spyglass');
    r = await use('Rouge1', 'spyglass');
    map = (await C.Rouge1('/map')).d;
    check('Longue-vue : le voisin voilé se voit', r.s === 200 && terrOf(map, 'blaiddyd').fog && terrOf(map, 'blaiddyd').fog.hidden === false, JSON.stringify(terrOf(map, 'blaiddyd').fog));
    const inv = (await C.Rouge1('/inventory')).d;
    check('la Torche propose le brouillard voisin', inv.targets.torch.includes('blaiddyd'), JSON.stringify(inv.targets));
    give('Rouge1', 'torch');
    r = await use('Rouge1', 'torch', 'blaiddyd');
    check('Torche : le brouillard est dissipé', r.s === 200 && !row("SELECT 1 FROM fogs WHERE territory = 'blaiddyd'"));

    console.log('# Plume d\'ange');
    place('Rouge1', B[0]);
    run("UPDATE player_state SET status = 'retreating', retreat_until = ? WHERE user_id = ?", Date.now() + 60000, uid('Rouge1'));
    give('Rouge1', 'wing');
    r = await use('Rouge1', 'wing');
    const ps1 = row('SELECT territory, status FROM player_state WHERE user_id = ?', uid('Rouge1'));
    check('Plume d\'ange : retour à la capitale, repli réussi', r.s === 200 && ps1.territory === 'hresvelg' && ps1.status === 'alive', JSON.stringify([r.s, r.d.error, ps1]));

    console.log('# Bouclier sacré');
    place('Rouge1', R[0]);
    give('Rouge1', 'shield');
    r = await use('Rouge1', 'shield');
    check('Bouclier activé', r.s === 200);
    place('Bleu1', B[2]);
    run('UPDATE player_state SET hp_pts = 2 WHERE user_id = ?', uid('Rouge1'));
    // Une défaite qui ferait tomber Rouge1 à 0 PV : il reste à 1.
    place('Rouge1', B[2]); run('UPDATE player_state SET hp_pts = 2 WHERE user_id = ?', uid('Rouge1'));
    battle(B[2], 'rouge', 'bleue', 1200);
    run("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES ((SELECT max(id) FROM battles), ?, ?, 'rouge', 'attack', 1, ?, NULL, 'action', 0)", B[2], uid('Rouge1'), Date.now());
    await sleep(1600);
    await C.Rouge1('/map');
    const ps2 = row('SELECT hp_pts, status FROM player_state WHERE user_id = ?', uid('Rouge1'));
    check('attaque ratée à 2 PV : il reste à 1 PV au lieu de tomber', ps2.hp_pts === 1 && ps2.status !== 'dead', JSON.stringify(ps2));
    check('… et le bouclier est consommé (notification)', (await C.Rouge1('/notifications')).d.notifications.some((n) => n.type === 'shield_saved'));
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Lettre de Sothis');
    place('Rouge1', R[0]);
    run("UPDATE player_state SET status = 'dead' WHERE user_id = ?", uid('Rouge2'));
    give('Rouge1', 'letter');
    const tg = (await C.Rouge1('/inventory')).d.targets.letter;
    r = await use('Rouge1', 'letter', 'Rouge2');
    check('Rouge2 tombé revient gratuitement', tg.includes('Rouge2') && r.s === 200 && row('SELECT status FROM player_state WHERE user_id = ?', uid('Rouge2')).status === 'alive', JSON.stringify([tg, r.d.error]));
    // Un général mort de sa faction : capitale, territoire d'origine ou territoire du joueur.
    run("UPDATE generals SET status = 'dead', hp_pts = 3 WHERE gid = 'ferdinand'");
    run("UPDATE generals SET status = 'dead' WHERE gid = 'dimitri'");
    give('Rouge1', 'letter');
    const tgG = (await C.Rouge1('/inventory')).d.targets.letter.filter((x) => typeof x === 'object');
    const places = tgG.filter((x) => x.gid === 'ferdinand').map((x) => x.place);
    check('Ferdinand mort : capitale, origine et territoire du joueur proposés', places.includes('capital') && places.includes('home') && places.includes('here'), JSON.stringify(tgG));
    check('pas un général mort d\'une autre faction', !tgG.some((x) => x.gid === 'dimitri'));
    run("UPDATE generals SET status = 'alive' WHERE gid = 'dimitri'");
    r = await use('Rouge1', 'letter', 'g:ferdinand:here');
    const ferd = row("SELECT status, territory, hp_pts FROM generals WHERE gid = 'ferdinand'");
    check('Ferdinand revient sur le territoire du joueur, à pleine santé', r.s === 200 && ferd.status === 'alive' && ferd.territory === R[0] && ferd.hp_pts === null, JSON.stringify([r.d.error, ferd]));
    check('journal : général ramené', (await C.Rouge1('/journal')).d.events.some((e) => e.type === 'general_revived' && e.params.general === 'ferdinand'));
    give('Rouge1', 'letter');
    r = await use('Rouge1', 'letter', 'g:ferdinand:capital');
    check('un général vivant ne se ramène pas', r.s === 409 && r.d.error === 'item_no_target', JSON.stringify(r.d));

    console.log('# Faux ordres');
    place('Rouge1', 'blaiddyd');
    give('Rouge1', 'orders');
    r = await use('Rouge1', 'orders');
    const frozen = row("SELECT move_turn FROM generals WHERE territory = 'blaiddyd' AND faction = 'bleue' LIMIT 1");
    check('les généraux ennemis présents ne sortent plus', r.s === 200 && r.d.used.generals.length > 0 && frozen.move_turn > Math.floor(Date.now() / 2000) + 100, JSON.stringify([r.d.error, r.d.used, frozen]));

    console.log('# Sceau de trêve');
    place('Rouge1', R[1]);
    give('Rouge1', 'truce');
    r = await use('Rouge1', 'truce');
    map = (await C.Bleu1('/map')).d;
    check('Sceau de trêve : territoire insaisissable', r.s === 200 && terrOf(map, R[1]).untouchableUntil > Date.now(), JSON.stringify([r.d.error, terrOf(map, R[1]).untouchableUntil]));
    place('Bleu1', R[1]);
    r = await C.Bleu1('/act', { action: 'attack' });
    check('… une attaque est refusée', r.s === 409, JSON.stringify(r.d.error));

    console.log('# Trésors');
    withDb((d) => { const up = d.prepare("UPDATE territories SET faction = 'bleue' WHERE id = ?"); let k = 0; for (const t of MAP.territories) if (t.faction === 'rouge' && !ANNEX.has(t.id)) { if (k >= 4) up.run(t.id); k += 1; } });
    await restart({ TREASURE_MS: '1200', TEST_TREASURE_ROLL: '0' });
    await C.Rouge1('/map');
    await sleep(1400);
    map = (await C.Rouge1('/map')).d;
    const chest = map.territories.find((t) => t.treasure);
    check('un coffre apparaît chez les Aigles (en perdition) : rare (tirage 0)', chest && chest.faction === 'rouge' && chest.treasure.rarity === 'rare', JSON.stringify(chest?.treasure));
    check('les Aigles sont prévenus', (await C.Rouge1('/notifications')).d.notifications.some((n) => n.type === 'treasure_spawned'));
    place('Bleu2', chest.id);
    r = await C.Bleu2('/treasure/open', {});
    check('un ennemi ne peut pas l\'ouvrir', r.s === 409 && r.d.error === 'treasure_not_yours');
    place('Rouge2', chest.id);
    r = await C.Rouge2('/treasure/open', {});
    const rareSet = Object.keys(GAME.items.treasures.rare.guaranteed);
    check('ouvert par un Aigle : 2 objets (tirage 0), dont un rare garanti', r.s === 200 && r.d.treasure.loot.length === 2 && rareSet.includes(r.d.treasure.loot[0]), JSON.stringify(r.d.treasure));
    check('les objets sont dans son inventaire', r.d.treasure.loot.every((it) => qty('Rouge2', it) >= 1));
    check('le coffre a disparu', !terrOf((await C.Rouge2('/map')).d, chest.id).treasure);
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
