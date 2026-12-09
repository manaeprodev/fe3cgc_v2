'use strict';
// Patch 4.5 (secret) : limites de boutique, renommée de l'hégémon, recharge au niveau, Adrenaline Rush, coffres, repos.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3148;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '600', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999',
      ITEM_GIFT_MS: '0', TREASURE_MS: '0', HP_ON: '1', LEVEL_UP_REFILL: '1', LEVEL_UP_GOLD: '0', ...env, TEST_NO_REVANCHE: '0' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
const restart = async (env) => { server.kill(); await new Promise((r) => setTimeout(r, 500)); await start(env); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withDb = (fn) => { const d = new DatabaseSync(path.join(dataDir, 'conquete.db')); d.exec('PRAGMA busy_timeout = 5000'); try { return fn(d); } finally { d.close(); } };
const run = (sql, ...a) => withDb((d) => d.prepare(sql).run(...a));
const row = (sql, ...a) => withDb((d) => d.prepare(sql).get(...a));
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
const uid = (n) => row('SELECT user_id FROM characters WHERE pseudo = ?', n).user_id;
const setPoints = (pts) => withDb((d) => { d.exec('DELETE FROM faction_points'); for (const [f, n] of Object.entries(pts)) d.prepare('INSERT INTO faction_points (faction, points) VALUES (?, ?)').run(f, n); });
const NOW_PTS = { rouge: 791, bleue: 894, jaune: 580, violette: 119 };
const place = (n, T, actions = 8) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = ?, actions_at = ? WHERE user_id = ?", T, actions, Date.now(), uid(n));
const xpOf = (n) => row('SELECT xp FROM characters WHERE user_id = ?', uid(n)).xp;
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const ANNEX = new Set((GAME.map?.territories || []).filter((t) => t.annex).map((t) => t.id));
const battle = (T, attacker, defender, started = Date.now()) => Number(run('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)', cid(), T, attacker, defender, started, Date.now() + 3_600_000).lastInsertRowid);
// Attaque menée et réglée il y a `ago` ms (compte pour la fatigue).
const pastAttack = (n, T, ago) => withDb((d) => {
  const at = Date.now() - ago;
  const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at, resolved_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)').run(cid(), T, 'rouge', 'bleue', at - 3_600_000, at, at).lastInsertRowid);
  d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, kind) VALUES (?, ?, ?, 'rouge', 'attack', 1, ?, 'action')").run(id, T, uid(n), at - 1000);
});

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Jaune1', 'jaune');
    const map0 = (await C.Rouge1('/map')).d;
    const owned = (f) => map0.territories.filter((t) => t.faction === f && !t.annex && !t.battle).map((t) => t.id);
    const capR = GAME.campaign.capitals.rouge, capB = GAME.campaign.capitals.bleue;

    console.log('# Boutique : 3 achats par campagne');
    run('UPDATE characters SET gold = 100000 WHERE user_id = ?', uid('Rouge1'));
    place('Rouge1', capR);
    const codes = [];
    let r;
    for (let k = 0; k < 4; k += 1) { r = await C.Rouge1('/shop/buy', { item: 'vulnerary' }); codes.push(r.s === 200 ? 'ok' : r.d.error); }
    check('3 Vulnéraires, puis refusé', codes.join() === 'ok,ok,ok,shop_limit', codes.join());
    const inv = (await C.Rouge1('/inventory')).d;
    const v = inv.shop.find((x) => x.id === 'vulnerary');
    check('la boutique affiche 0/3 et bloque', v.limit === 3 && v.left === 0 && v.locked === 'shop_limit', JSON.stringify(v));
    const c = inv.shop.find((x) => x.id === 'concoction');
    check('les Concoctions ont leur propre compteur', c.limit === 3 && c.left === 3 && !c.locked, JSON.stringify(c));
    const bcodes = [];
    for (let k = 0; k < 4; k += 1) { r = await C.Rouge1('/shop/buy', { item: 'bandage' }); bcodes.push(r.s === 200 ? 'ok' : r.d.error); }
    check('3 Pansements, puis refusé', bcodes.join() === 'ok,ok,ok,shop_limit', bcodes.join());
    check('pas de note « en bataille » pour une limite', !inv.shop.some((x) => x.locked === 'in_combat'));

    console.log('# Renommée de l\'hégémon');
    setPoints({ rouge: 500, bleue: 500, jaune: 500, violette: 500 });
    await restart();
    place('Bleu1', capB);
    let x0 = xpOf('Bleu1');
    r = await C.Bleu1('/act', { action: 'gather' });
    const d0 = xpOf('Bleu1') - x0;
    setPoints(NOW_PTS);
    await restart();
    place('Bleu1', capB);
    x0 = xpOf('Bleu1');
    r = await C.Bleu1('/act', { action: 'gather' });
    const d1 = xpOf('Bleu1') - x0;
    check('Lions hégémons : -26 % de renommée', d0 > 0 && d1 === Math.round(d0 * 0.74), `${d0} → ${d1} ${r.d.error || ''}`);
    const heg = (await C.Bleu1('/profile?pseudo=Bleu1')).d.mods?.find((m) => m.perk === 'hegemony');
    check('le malus est connu du serveur (26)', heg && heg.hp === 26, JSON.stringify(heg));

    console.log('# Recharge des actions au passage de niveau : une fois toutes les 6 h');
    run('UPDATE characters SET xp = 95 WHERE user_id = ?', uid('Rouge1'));
    place('Rouge1', capR, 2);
    r = await C.Rouge1('/act', { action: 'gather' });
    check('1er niveau : réserve remplie', r.s === 200 && r.d.player.actions >= 8, JSON.stringify([r.d.error, r.d.player?.actions]));
    run('UPDATE characters SET xp = 205 WHERE user_id = ?', uid('Rouge1'));
    place('Rouge1', capR, 2);
    r = await C.Rouge1('/act', { action: 'gather' });
    check('2e niveau dans la foulée : pas de recharge', r.s === 200 && r.d.player.actions === 1, JSON.stringify([r.d.error, r.d.player?.actions, r.d.character?.xp]));

    console.log('# Adrenaline Rush : contrecoup pour la faction en tête seulement');
    const landB = owned('bleue').find((t) => t !== capB && !GAME.generals.roster.some((g) => g.home === t));
    const landR = owned('rouge').find((t) => t !== capR && !GAME.generals.roster.some((g) => g.home === t));
    run('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, 1)', uid('Rouge1'), 'adrenaline');
    run('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, 1)', uid('Bleu1'), 'adrenaline');
    place('Rouge1', landB); battle(landB, 'rouge', 'bleue');
    r = await C.Rouge1('/item/use', { item: 'adrenaline' });
    const exR = row('SELECT exhausted_until AS e FROM player_state WHERE user_id = ?', uid('Rouge1')).e;
    check('Aigles : bataille écourtée, pas exténué', r.s === 200 && !(exR > Date.now()), JSON.stringify([r.d.error, exR]));
    place('Bleu1', landR); battle(landR, 'bleue', 'rouge');
    r = await C.Bleu1('/item/use', { item: 'adrenaline' });
    const exB = row('SELECT exhausted_until AS e FROM player_state WHERE user_id = ?', uid('Bleu1')).e;
    check('Lions (en tête) : épuisés (fatigue au maximum, patch 4.7)', r.s === 200 && exB > Date.now(), JSON.stringify([r.d.error, exB]));

    console.log('# Repos : la fatigue ne baisse qu\'une fois toutes les 2 h');
    await restart({ TEST_NO_FATIGUE: '0' });
    run('UPDATE player_state SET exhausted_until = NULL WHERE user_id = ?', uid('Rouge1'));
    pastAttack('Rouge1', landB, 50 * 60_000); pastAttack('Rouge1', landB, 40 * 60_000); pastAttack('Rouge1', landB, 30 * 60_000); pastAttack('Rouge1', landB, 20 * 60_000); pastAttack('Rouge1', landB, 10 * 60_000);
    place('Rouge1', capR);
    let me = (await C.Rouge1('/me')).d;
    const lv0 = me.player.hp.fatigue.level;
    r = await C.Rouge1('/act', { action: 'rest' });
    me = (await C.Rouge1('/me')).d;
    check('1er repos : trois niveaux en moins (patch 4.7)', r.s === 200 && lv0 === 4 && me.player.hp.fatigue.level === lv0 - 3, JSON.stringify([r.d.error, lv0, me.player.hp.fatigue.level]));
    run('UPDATE player_state SET hp_pts = NULL WHERE user_id = ?', uid('Rouge1'));
    r = await C.Rouge1('/act', { action: 'rest' });
    check('2e repos aussitôt, PV pleins : refusé', r.s === 409 && r.d.error === 'rest_cooldown', JSON.stringify(r.d));
    run('UPDATE player_state SET hp_pts = 10 WHERE user_id = ?', uid('Rouge1'));
    r = await C.Rouge1('/act', { action: 'rest' });
    me = (await C.Rouge1('/me')).d;
    check('2e repos blessé : des PV, mais la fatigue reste', r.s === 200 && me.player.hp.fatigue.level === lv0 - 3 && me.player.hp.hp > 10, JSON.stringify([r.d.error, me.player.hp]));

    console.log('# Activité : rester connecté compte comme actif');
    run("UPDATE users SET last_login_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", uid('Jaune1'));
    await restart();
    await C.Jaune1('/me');
    const seen = row('SELECT last_login_at AS l FROM users WHERE id = ?', uid('Jaune1')).l;
    check('une requête avec la session met à jour la dernière activité', Date.parse(seen) > Date.now() - 60_000, seen);

    console.log('# Coffres');
    withDb((d) => { const up = d.prepare("UPDATE territories SET faction = 'rouge' WHERE id = ?"); for (const t of owned('bleue')) if (t !== capB) up.run(t); });
    run('DELETE FROM treasures');
    await restart({ TREASURE_MS: '1200', TEST_TREASURE_ROLL: '0.5' });
    await C.Rouge1('/map');
    await sleep(1400);
    await C.Rouge1('/map');
    const chests = withDb((d) => d.prepare('SELECT faction, rarity FROM treasures WHERE weapon IS NULL').all());
    check('Lions en perdition mais en tête des points : aucun coffre', !chests.some((x) => x.faction === 'bleue'), JSON.stringify(chests));
    const cj = chests.filter((x) => x.faction === 'jaune');
    check('Cerfs derrière (52 % de rares) : coffre rare au tirage 0,5', cj.length > 0 && cj.every((x) => x.rarity === 'rare'), JSON.stringify(chests));

    console.log('# Overdrive+ contre l\'écrasement : plus de 75 % de la carte, jusqu\'à 45 %');
    const MAPJ = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
    const mainT = MAPJ.territories.filter((t) => !t.annex).map((t) => t.id);
    const giveRouge = (pct) => withDb((d) => {
      const n = Math.ceil((mainT.length * pct) / 100);
      d.exec('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');
      const up = d.prepare('UPDATE territories SET faction = ? WHERE id = ?');
      for (const t of MAPJ.territories) up.run(t.faction || null, t.id);
      // Exactement n territoires rouges (capitale comprise), le reste partagé entre Bleus et Jaunes.
      const rest = [capR, ...mainT.filter((id) => id !== capR && id !== capB && id !== GAME.campaign.capitals.jaune)];
      rest.forEach((id, i) => up.run(i < n ? 'rouge' : i % 2 ? 'bleue' : 'jaune', id));
      up.run('bleue', capB); up.run('jaune', GAME.campaign.capitals.jaune);
    });
    const odLevel = async (n) => (await C[n]('/map')).d.overdrive?.level || null;
    run("DELETE FROM campaign_meta WHERE key = 'crush'");
    giveRouge(70);
    const o74 = (await C.Bleu1('/map')).d.overdrive;
    check('70 % : pas d\'Overdrive+', !o74, JSON.stringify(o74) + ' ' + JSON.stringify(row("SELECT value FROM campaign_meta WHERE key = 'crush'")) + ' ' + row("SELECT count(*) AS n FROM territories WHERE faction = 'rouge'").n);
    giveRouge(77);
    const bl = (await C.Bleu1('/map')).d.overdrive;
    check('77 % : les factions qui perdent passent en Overdrive+', bl?.level === 'plus' && bl.crush === 'rouge' && bl.until === null, JSON.stringify(bl));
    check('pas la faction qui écrase', (await odLevel('Rouge1')) === null);
    check('journal et notification', (await C.Bleu1('/journal')).d.events.some((e) => e.type === 'crush_start') && (await C.Bleu1('/notifications')).d.notifications.some((x) => x.type === 'crush_start'));
    giveRouge(50);
    check('redescendue à 50 % : toujours en Overdrive+', (await odLevel('Jaune1')) === 'plus');
    giveRouge(40);
    check('40 % : l\'Overdrive+ prend fin', (await odLevel('Bleu1')) === null && (await C.Bleu1('/journal')).d.events.some((e) => e.type === 'crush_end'));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
