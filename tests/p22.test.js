'use strict';
// Patch 2.2 (copie 3.0) : Fiole de poison et Antidote, classes robustes (Strike down!, Fortifier), Évêque noir (téléportation en PV),
// animations de Strike down! en attente, distinctions autour des PV. Patch 3.0 : arcs contre les volants.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3140;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const ANNEX = new Set(GAME.campaign.annex);
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0', TEST_MOVE_ROLL: '0.999', TEST_HP_ROLL: '0.999', HP_ON: '1', TEST_CRIT_ROLL: '0', TEST_POISON_ROLL: '0.999', TEST_NO_WEAPONS: '0', ITEM_GIFT_MS: '0', TREASURE_MS: '0', ...env },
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
const ps = (n) => row('SELECT * FROM player_state WHERE user_id = ?', uid(n));
const place = (n, at, hp = null) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL, hp_pts = ? WHERE user_id = ?", at, Date.now(), hp, uid(n));
const setClass = (n, p) => run('UPDATE characters SET class = ?, class_path = ? WHERE user_id = ?', p.at(-1), JSON.stringify(p), uid(n));
const give = (n, it, q = 1) => run('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, ?) ON CONFLICT (user_id, item) DO UPDATE SET qty = excluded.qty', uid(n), it, q);
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const homes = new Set(GAME.generals.roster.map((g) => g.home));
const free = (f) => MAP.territories.filter((t) => t.faction === f && !ANNEX.has(t.id) && !homes.has(t.id)).map((t) => t.id);
function battle(territory, attacker, defender, contribs, endsIn = 600000) {
  return withDb((d) => {
    const now = Date.now();
    const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid(), territory, attacker, defender, now, now + endsIn).lastInsertRowid);
    for (const [n, side, faction, power] of contribs) d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'action', 0)").run(id, territory, uid(n), faction, side, power ?? 1, now);
    return id;
  });
}
const occ = async (n, T, who) => (await C[n]('/map')).d.territories.find((t) => t.id === T).occupants.find((o) => o.pseudo === who || o.gid === who);

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Bleu2', 'bleue'); await mk('Bleu3', 'bleue');
    const B = free('bleue');
    const R = free('rouge');

    console.log('# Antidote en boutique');
    const shop = (await C.Rouge1('/inventory')).d.shop;
    check('Antidote : 975 or, à tout moment', shop.some((x) => x.id === 'antidote' && x.price === 975 && !x.secret), JSON.stringify(shop));

    console.log('# Fiole de poison');
    place('Rouge1', B[0]); place('Bleu1', B[0]); place('Bleu2', B[0], 2);
    run("UPDATE generals SET territory = ?, status = 'alive', hp_pts = NULL, poisoned = NULL WHERE gid = 'ashe'", B[0]);
    battle(B[0], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge']]);
    give('Rouge1', 'poison');
    let r = await C.Rouge1('/item/use', { item: 'poison' });
    check('3 ennemis empoisonnés (2 joueurs, Ashe)', r.s === 200 && r.d.used.poisoned === 3, JSON.stringify([r.s, r.d.error, r.d.used]));
    check('Bleu1 empoisonné : visible dans son bandeau', (await C.Bleu1('/map')).d.player.hp.poisoned === true);
    check('… et sur sa fiche', (await occ('Rouge1', B[0], 'Bleu1'))?.poisoned === true);
    check('Ashe empoisonné : visible sur sa fiche', (await occ('Rouge1', B[0], 'ashe'))?.poisoned === true);
    check('Bleu1 est prévenu', (await C.Bleu1('/notifications')).d.notifications.some((x) => x.type === 'poisoned'));
    const hb0 = (await C.Bleu1('/map')).d.player.hp.hp;
    r = await C.Bleu1('/act', { action: 'defend' });
    check('chaque action dépensée : -2 PV', r.s === 200 && ps('Bleu1').hp_pts === hb0 - 2, JSON.stringify([r.s, r.d.error, hb0, ps('Bleu1').hp_pts]));
    r = await C.Bleu2('/act', { action: 'defend' });
    const p2 = ps('Bleu2');
    check('à 2 PV, le poison met hors de combat (après l\'action)', r.s === 200 && p2.territory !== B[0] && !p2.poisoned, JSON.stringify([r.s, r.d.error, p2.territory, p2.poisoned, p2.hp_pts]));
    check('… notification', (await C.Bleu2('/notifications')).d.notifications.some((x) => x.type === 'poison_ko'));
    give('Bleu1', 'antidote', 2);
    r = await C.Bleu1('/item/use', { item: 'antidote' });
    check('Antidote : poison guéri', r.s === 200 && r.d.used.cured === true && !ps('Bleu1').poisoned);
    r = await C.Bleu1('/item/use', { item: 'antidote' });
    check('Antidote sans poison : refusé', r.s === 409 && r.d.error === 'not_poisoned');
    const hb = ps('Bleu1').hp_pts;
    await C.Bleu1('/act', { action: 'defend' });
    check('guéri : plus de PV perdus par action', ps('Bleu1').hp_pts === hb, String(ps('Bleu1').hp_pts));
    check('Empoisonneur : 3 ennemis comptés', (await C.Rouge1('/feats')).d.progress.poisoner === 3, JSON.stringify((await C.Rouge1('/feats')).d.progress.poisoner));
    check('Couturé de cicatrices : PV perdus comptés', (await C.Bleu1('/feats')).d.progress.battle_scarred >= 2);
    run("UPDATE generals SET poisoned = NULL WHERE gid = 'ashe'");
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Classes robustes : Strike down!');
    setClass('Bleu3', ['soldier', 'armored-knight']);
    place('Rouge1', B[1]); place('Bleu3', B[1]);
    battle(B[1], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 40], ['Bleu3', 'defense', 'bleue', 1]], 1500);
    await sleep(1900);
    await C.Rouge1('/map');
    const tg = ((await C.Rouge1('/map')).d.strikes || []).find((x) => x.pseudo === 'Bleu3');
    check('Strike down! proposé : -2 PV contre une classe robuste', tg && tg.damage === GAME.campaign.hp.strikeDown - 2 && tg.sturdy === true, JSON.stringify(tg));
    const hb3 = ps('Bleu3').hp_pts ?? 34;
    r = await C.Rouge1('/strike', { target: 'Bleu3' });
    check('jamais de coup critique (dé à 0)', r.s === 200 && r.d.strike.crit === false && r.d.strike.hp === GAME.campaign.hp.strikeDown - 2, JSON.stringify([r.s, r.d.error, r.d.strike, hb3]));
    check('l\'animation part chez celui qui frappe', r.d.strike.anim?.attacker?.pseudo === 'Rouge1' && r.d.strike.anim?.victim?.pseudo === 'Bleu3');
    check('… avec les portraits des deux joueurs', !!r.d.strike.anim?.attacker?.avatar && !!r.d.strike.anim?.victim?.avatar, JSON.stringify(r.d.strike.anim));

    console.log('# Animation chez la victime');
    let anims = (await C.Bleu3('/map')).d.strikeAnims;
    check('la victime a une animation en attente', anims.length === 1 && anims[0].attacker.pseudo === 'Rouge1' && anims[0].hp === GAME.campaign.hp.strikeDown - 2, JSON.stringify(anims));
    check('… toujours là tant qu\'elle n\'est pas vue', (await C.Bleu3('/map')).d.strikeAnims.length === 1);
    await C.Bleu3('/strike/seen', { upTo: anims[0].id });
    check('vue : elle ne revient plus', (await C.Bleu3('/map')).d.strikeAnims.length === 0);
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Petra : Instinct de chasseuse');
    run('INSERT INTO relations (user_id, gid, points) VALUES (?, ?, ?) ON CONFLICT (user_id, gid) DO UPDATE SET points = excluded.points', uid('Rouge1'), 'petra', 1400); // A+ : +35 %
    const petra0 = row("SELECT faction, status FROM generals WHERE gid = 'petra'");
    run("UPDATE generals SET faction = 'rouge', status = 'alive' WHERE gid = 'petra'"); // un soutien ne joue que si le général est vivant et de mon camp
    place('Rouge1', B[1]); place('Bleu3', B[1]);
    battle(B[1], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 40], ['Bleu3', 'defense', 'bleue', 1]], 1500);
    await sleep(1900);
    await C.Rouge1('/map'); // la bataille se résout (le perdant perd des PV)
    run('UPDATE player_state SET hp_pts = NULL WHERE user_id = ?', uid('Bleu3')); // pleine santé
    let pt = ((await C.Rouge1('/map')).d.strikes || []).find((x) => x.pseudo === 'Bleu3');
    check('cible à pleine santé : pas de bonus', pt && pt.damage === GAME.campaign.hp.strikeDown - 2, JSON.stringify(pt));
    run('UPDATE player_state SET hp_pts = 20 WHERE user_id = ?', uid('Bleu3'));
    pt = ((await C.Rouge1('/map')).d.strikes || []).find((x) => x.pseudo === 'Bleu3');
    check('cible blessée : +35 % de dégâts', pt && pt.damage === Math.round(GAME.campaign.hp.strikeDown * 1.35 - 2), JSON.stringify([pt?.damage, Math.round(GAME.campaign.hp.strikeDown * 1.35 - 2)]));
    r = await C.Rouge1('/strike', { target: 'Bleu3' });
    check('… et la frappe inflige bien ce bonus', r.s === 200 && r.d.strike.hp === Math.round(GAME.campaign.hp.strikeDown * 1.35 - 2), JSON.stringify([r.s, r.d.error, r.d.strike?.hp]));
    run("DELETE FROM relations WHERE gid = 'petra'");
    run('UPDATE generals SET faction = ?, status = ? WHERE gid = ?', petra0.faction, petra0.status, 'petra');
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Classes robustes : Fortifier');
    place('Bleu3', B[2]);
    run('UPDATE characters SET gold = 100000 WHERE user_id = ?', uid('Bleu3'));
    let ok = 0;
    for (let i = 0; i < 4; i += 1) if ((await C.Bleu3('/act', { action: 'hire' })).s === 200) ok += 1;
    r = await C.Bleu3('/act', { action: 'hire' });
    check('chevalier blindé : 4 fortifications au lieu de 2', ok === 4 && r.s === 409 && r.d.error === 'hire_limit', JSON.stringify([ok, r.s, r.d.error]));
    const pw = row("SELECT power FROM contributions WHERE user_id = ? AND kind = 'hire' LIMIT 1", uid('Bleu3')).power;
    check('Fortifier 2,5 fois plus efficace', Math.abs(pw - GAME.campaign.hire.power * 2.5) < 1e-9, String(pw));
    setClass('Bleu3', ['soldier', 'armored-knight', 'fortress-knight', 'great-knight']);
    run("DELETE FROM contributions WHERE user_id = ?", uid('Bleu3'));
    await C.Bleu3('/act', { action: 'hire' });
    const pw5 = row("SELECT power FROM contributions WHERE user_id = ? AND kind = 'hire' LIMIT 1", uid('Bleu3')).power;
    check('grand chevalier : 5 fois plus efficace (sans cumul avec la lignée)', Math.abs(pw5 - GAME.campaign.hire.power * 5) < 1e-9, String(pw5));

    console.log('# Évêque noir');
    setClass('Rouge2', ['monk', 'mage', 'dark-mage', 'dark-bishop']);
    place('Rouge2', R[0]);
    run('UPDATE characters SET gold = 0 WHERE user_id = ?', uid('Rouge2'));
    const max = (await C.Rouge2('/map')).d.player.hp.max;
    const cost = Math.ceil(max * 0.15);
    check('coût affiché : 15 % des PV max', (await C.Rouge2('/map')).d.costs?.teleportHp === cost, String(cost));
    r = await C.Rouge2('/teleport', { to: R[1] });
    check(`téléportation sans or : -${cost} PV, aucun malus de récompenses`, r.s === 200 && r.d.player.territory === R[1] && r.d.player.hp.hp === max - cost && !r.d.player.rewardDebuff, JSON.stringify([r.s, r.d.error, r.d.player?.hp, r.d.player?.rewardDebuff]));
    run('UPDATE player_state SET hp_pts = ? WHERE user_id = ?', cost, uid('Rouge2'));
    r = await C.Rouge2('/teleport', { to: R[0] });
    check('pas assez de PV : refusé', r.s === 409 && r.d.error === 'teleport_hp', JSON.stringify([r.s, r.d.error]));

    console.log('# Arcs contre les volants (3.0)');
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM battle_strikes');
    setClass('Rouge1', ['soldier', 'archer', 'sniper', 'bow-knight']);
    const bowId = Number(run("INSERT INTO weapons_owned (user_id, weapon, uses) VALUES (?, 'bronze-bow', NULL)", uid('Rouge1')).lastInsertRowid);
    run('UPDATE player_state SET weapon_id = ? WHERE user_id = ?', bowId, uid('Rouge1'));
    setClass('Bleu1', ['soldier', 'pegasus-knight']); setClass('Bleu2', ['soldier']);
    place('Rouge1', B[3]); place('Bleu1', B[3]); place('Bleu2', B[3]);
    battle(B[3], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 40], ['Bleu1', 'defense', 'bleue', 1], ['Bleu2', 'defense', 'bleue', 1]], 1500);
    await sleep(1900);
    await C.Rouge1('/map');
    const st3 = (await C.Rouge1('/map')).d.strikes || [];
    const base3 = GAME.campaign.hp.strikeDown + 2;
    check(`Cavalier archer à l'arc contre un volant : (${GAME.campaign.hp.strikeDown} + 2) × 1,5`, st3.find((x) => x.pseudo === 'Bleu1')?.damage === Math.round(base3 * 1.5), JSON.stringify(st3));
    check('… contre un non-volant : sans bonus', st3.find((x) => x.pseudo === 'Bleu2')?.damage === base3, JSON.stringify(st3));

    console.log('# Gremory');
    const gre = GAME.classes.find((c) => c.id === 'gremory');
    check('Gremory : +13 % d\'attaque et de défense', gre.effects.some((e) => e.kind === 'power' && e.side === 'both' && e.pct === 13));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
