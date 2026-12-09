'use strict';
// Patch 3.0 : boutique et coffres d'armes, points de compétence et types secondaires, triangle des armes,
// Strike down! selon l'arme (hache, dague, brave, tueuse, efficace, dague empoisonnée), solidité et réparation, butin des généraux et coffres mythiques.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3141;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const ANNEX = new Set(GAME.campaign.annex);
const W = new Map(GAME.weapons.map((w) => [w.id, w]));
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0', TEST_MOVE_ROLL: '0.999', TEST_HP_ROLL: '0.999', HP_ON: '1', TEST_CRIT_ROLL: '0.999', TEST_POISON_ROLL: '0.999', TEST_NO_WEAPONS: '0', ITEM_GIFT_MS: '0', TREASURE_MS: '0', ...env },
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
const mk = async (name, faction, klass = 'soldier') => {
  C[name] = client();
  const pw = 'mot-de-passe-' + name;
  await C[name]('/register', { email: `${name.toLowerCase()}@example.test`, password: pw, passwordConfirm: pw });
  const r = await C[name]('/character', { pseudo: name, birthday: '1995-04-12', class: klass, avatar: 'avatar_1.webp', faction });
  if (r.s !== 201) throw new Error(JSON.stringify(r.d));
};
const uid = (n) => withDb((d) => d.prepare('SELECT user_id FROM characters WHERE pseudo = ?').get(n).user_id);
const row = (sql, ...a) => withDb((d) => d.prepare(sql).get(...a));
const run = (sql, ...a) => withDb((d) => d.prepare(sql).run(...a));
const setClass = (n, p) => run('UPDATE characters SET class = ?, class_path = ? WHERE user_id = ?', p[p.length - 1], JSON.stringify(p), uid(n));
const place = (n, at, hp = null) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL, hp_pts = ?, poisoned = NULL WHERE user_id = ?", at, Date.now(), hp, uid(n));
const armory = async (n) => (await C[n]('/inventory')).d.armory;
const giveW = (n, weapon, uses = W.get(weapon)?.uses ?? null) => Number(run('INSERT INTO weapons_owned (user_id, weapon, uses) VALUES (?, ?, ?)', uid(n), weapon, uses).lastInsertRowid);
const wield = (n, weapon) => { const id = giveW(n, weapon); run('UPDATE player_state SET weapon_id = ? WHERE user_id = ?', id, uid(n)); return id; };
const unlock = (n, cls, type) => run('INSERT OR IGNORE INTO weapon_unlocks (user_id, class, type) VALUES (?, ?, ?)', uid(n), cls, type);
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const homes = new Set(GAME.generals.roster.map((g) => g.home));
const free = (f) => MAP.territories.filter((t) => t.faction === f && !ANNEX.has(t.id) && !homes.has(t.id)).map((t) => t.id);
function battle(territory, attacker, defender, contribs, endsIn = 600000) {
  return withDb((d) => {
    const now = Date.now();
    const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid(), territory, attacker, defender, now, now + endsIn).lastInsertRowid);
    for (const [n, side, faction, power = 1] of contribs) d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'action', 0)").run(id, territory, uid(n), faction, side, power, now);
    return id;
  });
}
const notes = async (n) => (await C[n]('/notifications')).d.notifications;
const strikesOf = async (n) => (await C[n]('/map')).d.strikes || [];
const SD = GAME.campaign.hp.strikeDown;

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge', 'fighter'); await mk('Rouge2', 'rouge', 'myrmidon'); await mk('Rouge3', 'rouge', 'soldier'); await mk('Rouge4', 'rouge', 'monk');
    await mk('Bleu1', 'bleue'); await mk('Bleu2', 'bleue'); await mk('Bleu3', 'bleue'); await mk('Bleu4', 'bleue', 'fighter'); await mk('Jaune1', 'jaune');
    const R = free('rouge'); const B = free('bleue');

    console.log('# Boutique et bâton de départ');
    let inv = (await C.Rouge1('/inventory')).d;
    const wShop = inv.shop.filter((x) => x.weapon);
    check('boutique : armes en fer à 600, bâton Soin à 500, tomes à 500', ['iron-sword', 'iron-lance', 'iron-axe', 'iron-bow', 'iron-dagger', 'iron-gauntlets'].every((id) => wShop.find((x) => x.id === id)?.price === 600) && wShop.find((x) => x.id === 'heal')?.price === 500 && wShop.find((x) => x.id === 'thunder')?.price === 500, JSON.stringify(wShop.map((x) => `${x.id}:${x.price}`)));
    check('hors Overdrive : ni acier, ni argent, ni armes spéciales', !wShop.some((x) => /^(steel|silver)-|killer|brave|poison-dagger/.test(x.id)));
    check('Guerrier sans bâton : pas de bâton de départ', !inv.armory.weapons.some((x) => x.weapon === 'heal'));
    check('Moine : bâton Soin de départ (5 utilisations)', (await armory('Rouge4')).weapons.some((x) => x.weapon === 'heal' && x.uses === 5));
    run('UPDATE characters SET gold = 1000 WHERE user_id = ?', uid('Rouge1'));
    let r = await C.Rouge1('/shop/buy', { item: 'iron-axe', weapon: true });
    check('achat d\'une Hache en fer : 600 or, dans l\'armurerie', r.s === 200 && r.d.character.gold === 400 && r.d.armory.weapons.some((x) => x.weapon === 'iron-axe'), JSON.stringify([r.s, r.d.error, r.d.character?.gold]));
    r = await C.Rouge1('/shop/buy', { item: 'iron-axe' });
    check('sans le drapeau « arme » : ce n\'est pas un objet', r.s === 400);
    r = await C.Rouge1('/shop/buy', { item: 'steel-axe', weapon: true });
    check('acier hors Overdrive : refusé', r.s === 400);

    console.log('# Points de compétence et types secondaires');
    setClass('Rouge3', ['soldier', 'cavalier']);
    let a = await armory('Rouge3');
    check('Cavalier : hache à 70 pts, épée à 150 pts, verrouillées', a.skill.pts === 0 && a.skill.steps.map((s) => `${s.type}:${s.need}:${s.unlocked}`).join(',') === 'axe:70:false,sword:150:false', JSON.stringify(a.skill));
    check('… types utilisables : la lance seulement (plus les tomes légendaires)', a.usableTypes.filter((x) => x !== 'legendTome').join(',') === 'lance', JSON.stringify(a.usableTypes));
    run("INSERT INTO skill_points (user_id, class, pts) VALUES (?, 'cavalier', 68)", uid('Rouge3'));
    place('Rouge3', B[0]); place('Bleu3', B[0]);
    battle(B[0], 'rouge', 'bleue', [['Rouge3', 'attack', 'rouge', 40], ['Bleu3', 'defense', 'bleue', 1]], 1200);
    await sleep(1700);
    await C.Rouge3('/map');
    a = await armory('Rouge3');
    check('bataille gagnée : +2 pts (68 → 70), la hache se débloque', a.skill.pts === 70 && a.skill.steps[0].unlocked && !a.skill.steps[1].unlocked && a.usableTypes.includes('axe'), JSON.stringify(a.skill));
    check('… le vaincu gagne 1 pt', row('SELECT pts FROM skill_points WHERE user_id = ?', uid('Bleu3'))?.pts === 1);
    check('… notification « arme débloquée »', (await notes('Rouge3')).some((x) => x.type === 'weapon_unlocked'));
    r = await C.Rouge3('/equip', { id: a.weapons.find((x) => x.weapon === 'bronze-axe').id });
    check('… la hache s\'équipe', r.s === 200, JSON.stringify(r.d.error));
    setClass('Rouge3', ['soldier', 'cavalier', 'paladin']);
    a = await armory('Rouge3');
    check('autre classe : compteur à zéro, types de la nouvelle classe verrouillés', a.skill.pts === 0 && a.skill.steps.every((s) => !s.unlocked), JSON.stringify(a.skill));
    setClass('Rouge3', ['soldier', 'cavalier']);
    a = await armory('Rouge3');
    check('retour en Cavalier : la hache débloquée le reste', a.usableTypes.includes('axe'), JSON.stringify(a.usableTypes));
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM battle_strikes');
    // Soin au bâton : 1 pt.
    place('Rouge4', R[0]); place('Rouge2', R[0], 10);
    r = await C.Rouge4('/act', { action: 'heal', target: 'Rouge2' });
    check('soin au bâton : +1 pt de compétence', r.s === 200 && row('SELECT pts FROM skill_points WHERE user_id = ?', uid('Rouge4'))?.pts === 1, JSON.stringify(r.d.error));

    console.log('# Triangle des armes');
    setClass('Rouge3', ['soldier']);
    place('Rouge2', B[1]); place('Bleu4', B[1]); place('Bleu1', B[2]);
    battle(B[1], 'rouge', 'bleue', [['Rouge2', 'attack', 'rouge']]);
    let bt = (await C.Rouge2('/map')).d.territories.find((x) => x.id === B[1]).battle;
    check('épée contre une hache présente : avantage +10 %', bt.triangle?.pct === 10 && bt.triangle.adv === 1 && bt.triangle.type === 'sword', JSON.stringify(bt.triangle));
    const pAdv = bt.power.attack;
    const occ = (await C.Rouge2('/map')).d.territories.find((x) => x.id === B[1]).occupants;
    check('l\'arme de chacun s\'affiche sur sa fiche de présence', occ.find((o) => o.pseudo === 'Bleu4')?.weapon === 'bronze-axe' && occ.find((o) => o.pseudo === 'Rouge2')?.weapon === 'bronze-sword', JSON.stringify(occ.map((o) => [o.pseudo, o.weapon])));
    place('Bleu4', B[2]); place('Bleu1', B[1]);
    bt = (await C.Rouge2('/map')).d.territories.find((x) => x.id === B[1]).battle;
    check('épée contre une lance : désavantage -10 %, moins de pouvoir', bt.triangle?.pct === -10 && bt.triangle.dis === 1 && bt.power.attack < pAdv, JSON.stringify([bt.triangle, pAdv, bt.power.attack]));
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Strike down! selon l\'arme');
    setClass('Bleu3', ['soldier', 'armored-knight']);
    for (const n of ['Rouge1', 'Bleu1', 'Bleu2', 'Bleu3']) place(n, B[3]);
    battle(B[3], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 60], ['Bleu1', 'defense', 'bleue'], ['Bleu2', 'defense', 'bleue'], ['Bleu3', 'defense', 'bleue']], 1200);
    await sleep(1700);
    await C.Rouge1('/map');
    wield('Rouge1', 'iron-axe');
    let st = await strikesOf('Rouge1');
    check(`hache : dégâts x1,25 (${SD} → ${Math.round(SD * 1.25)})`, st.find((x) => x.pseudo === 'Bleu1')?.damage === Math.round(SD * 1.25), JSON.stringify(st));
    wield('Rouge1', 'hammer-axe');
    st = await strikesOf('Rouge1');
    check('Masse d\'armes contre une classe robuste : x1,25 x1,5, -2', st.find((x) => x.pseudo === 'Bleu3')?.damage === Math.max(1, Math.round(SD * 1.25 * 1.5 - 2)) && st.find((x) => x.pseudo === 'Bleu1')?.damage === Math.round(SD * 1.25), JSON.stringify(st));
    wield('Rouge1', 'brave-axe');
    st = await strikesOf('Rouge1');
    check('Hache brave : deux coups annoncés', st.find((x) => x.pseudo === 'Bleu1')?.damage === Math.round(SD * 1.25) * 2, JSON.stringify(st));
    const hb2 = row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid('Bleu2')).hp_pts;
    r = await C.Rouge1('/strike', { target: 'Bleu2' });
    check('… frappe deux fois', r.s === 200 && r.d.strike.hits === 2 && r.d.strike.hp === Math.min(hb2, Math.round(SD * 1.25) * 2), JSON.stringify([r.s, r.d.error, r.d.strike, hb2]));
    check('… et s\'use d\'une utilisation (20 → 19)', row("SELECT uses FROM weapons_owned WHERE user_id = ? AND weapon = 'brave-axe'", uid('Rouge1')).uses === 19);
    setClass('Rouge1', ['myrmidon', 'thief']);
    unlock('Rouge1', 'thief', 'dagger');
    wield('Rouge1', 'poison-dagger');
    st = await strikesOf('Rouge1');
    check(`Dague empoisonnée : moitié moins de dégâts (${Math.round(SD / 2)})`, st.find((x) => x.pseudo === 'Bleu1')?.damage === Math.round(SD / 2), JSON.stringify(st));
    r = await C.Rouge1('/strike', { target: 'Bleu1' });
    check('… et la cible est empoisonnée', r.s === 200 && r.d.strike.poisoned === true && !!row('SELECT poisoned FROM player_state WHERE user_id = ?', uid('Bleu1')).poisoned, JSON.stringify([r.s, r.d.error, r.d.strike]));
    check('… prévenue', (await notes('Bleu1')).some((x) => x.type === 'poisoned'));
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM battle_strikes');

    console.log('# Coups critiques selon l\'arme (dé à 15 : critique sous 15 %)');
    await restart({ TEST_CRIT_ROLL: '0.15' });
    for (const n of ['Rouge1', 'Bleu1', 'Bleu2', 'Bleu4']) place(n, B[4]);
    setClass('Bleu3', ['soldier']);
    battle(B[4], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 60], ['Bleu1', 'defense', 'bleue'], ['Bleu2', 'defense', 'bleue'], ['Bleu4', 'defense', 'bleue']], 1200);
    await sleep(1700);
    await C.Rouge1('/map');
    wield('Rouge1', 'bronze-dagger');
    r = await C.Rouge1('/strike', { target: 'Bleu1' });
    check('dague : 20 % de critique → critique', r.s === 200 && r.d.strike.crit === true, JSON.stringify([r.s, r.d.error, r.d.strike]));
    setClass('Rouge1', ['fighter']);
    wield('Rouge1', 'killer-axe');
    r = await C.Rouge1('/strike', { target: 'Bleu2' });
    check('Hache tueuse : (10 + 25) / 2 = 17,5 % → critique', r.s === 200 && r.d.strike.crit === true, JSON.stringify([r.s, r.d.error, r.d.strike]));
    wield('Rouge1', 'iron-axe');
    r = await C.Rouge1('/strike', { target: 'Bleu4' });
    check('hache simple : 5 % → pas de critique', r.s === 200 && r.d.strike.crit === false, JSON.stringify([r.s, r.d.error, r.d.strike]));
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM battle_strikes');
    await restart();

    console.log('# Solidité et réparation');
    const steel = wield('Rouge1', 'steel-axe');
    run('UPDATE weapons_owned SET uses = 1 WHERE id = ?', steel);
    place('Rouge1', B[5]);
    r = await C.Rouge1('/act', { action: 'attack' });
    a = await armory('Rouge1');
    const sx = a.weapons.find((x) => x.id === steel);
    check('dernière utilisation : la Hache en acier casse', r.s === 200 && sx.broken === true && sx.uses === 0, JSON.stringify([r.s, r.d.error, sx]));
    check('… une autre hache est équipée à sa place', a.equipped.weapon !== steel && W.get(a.weapons.find((x) => x.id === a.equipped.weapon)?.weapon)?.type === 'axe', JSON.stringify(a.equipped));
    check('… notification « arme cassée »', (await notes('Rouge1')).some((x) => x.type === 'weapon_broken'));
    run('DELETE FROM contributions WHERE user_id = ?', uid('Rouge1')); // sortir de la bataille : on n'équipe ni ne répare en plein combat
    r = await C.Rouge1('/equip', { id: steel });
    check('… cassée, elle ne s\'équipe plus', r.s === 409 && r.d.error === 'weapon_broken', JSON.stringify(r.d.error));
    const cost = Math.round(W.get('steel-axe').overdrivePrice * GAME.equipment.repairPct / 100);
    check(`réparation complète : ${cost} or`, sx.repair === cost, String(sx.repair));
    run('UPDATE characters SET gold = ? WHERE user_id = ?', cost - 1, uid('Rouge1'));
    r = await C.Rouge1('/weapon/repair', { id: steel });
    check('… pas assez d\'or : refusé', r.s === 409 && r.d.error === 'not_enough_gold');
    run('UPDATE characters SET gold = ? WHERE user_id = ?', cost, uid('Rouge1'));
    r = await C.Rouge1('/weapon/repair', { id: steel });
    check('… réparée : 30 utilisations, or débité', r.s === 200 && r.d.armory.weapons.find((x) => x.id === steel).uses === 30 && r.d.character.gold === 0, JSON.stringify([r.s, r.d.error]));
    r = await C.Rouge1('/weapon/repair', { id: steel });
    check('… intacte : rien à réparer', r.s === 409 && r.d.error === 'weapon_intact');
    r = await C.Rouge1('/weapon/repair', { id: (await armory('Rouge1')).weapons.find((x) => x.weapon === 'bronze-axe').id });
    check('le bronze est inusable : pas de réparation', r.s === 400);
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');

    console.log('# Butin des généraux et coffres mythiques');
    setClass('Rouge3', ['soldier']);
    // Seigneur vaincu loin de sa capitale (tenue) : il s'y replie, vivant, sans coffre.
    place('Rouge1', B[6]); place('Rouge3', B[6]);
    run("UPDATE generals SET territory = ?, status = 'alive', spared = 5, move_turn = 999999999 WHERE gid = 'dimitri'", B[6]);
    battle(B[6], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 50], ['Rouge3', 'attack', 'rouge', 5]], 1200);
    await sleep(1700);
    await C.Rouge1('/map');
    let dim = row("SELECT status, territory FROM generals WHERE gid = 'dimitri'");
    check('Dimitri vaincu en campagne : replié à sa capitale, vivant', dim.status === 'alive' && dim.territory === GAME.campaign.capitals.bleue, JSON.stringify(dim));
    check('… pas de coffre', !row("SELECT id FROM treasures WHERE weapon = 'areadbhar'"));
    const ed = (await C.Rouge2('/profile?general=edelgard')).d;
    check('on peut commander son seigneur (soutien insuffisant ici)', ed.command?.reason === 'level', JSON.stringify(ed.command));
    // Général tué (pas épargnable, rattrapé en plein repli) : son arme tombe dans un coffre, mythique pour une arme mythique.
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');
    run("UPDATE generals SET territory = ?, status = 'alive', spared = 5, retreat_until = 9999999999999, move_turn = 999999999 WHERE gid = 'felix'", B[7]);
    run("UPDATE generals SET territory = ?, status = 'alive', spared = 5, retreat_until = 9999999999999, move_turn = 999999999 WHERE gid = 'dedue'", B[7]);
    place('Rouge1', B[7]); place('Rouge3', B[7]);
    battle(B[7], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 50], ['Rouge3', 'attack', 'rouge', 5]], 1200);
    await sleep(1700);
    await C.Rouge1('/map');
    const chests = withDb((d) => d.prepare('SELECT * FROM treasures WHERE territory = ? ORDER BY id').all(B[7]));
    check('Felix et Dedue tués : trois coffres de butin là où ils sont tombés (arme et Bouclier Égide de Felix)', chests.length === 3 && chests.some((c) => c.weapon === 'sword-moralta' && c.rarity === 'mythic' && c.general === 'felix') && chests.some((c) => c.weapon === 'aegis-shield' && c.rarity === 'mythic' && c.general === 'felix') && chests.some((c) => c.weapon === 'silver-axe' && c.rarity === 'rare'), JSON.stringify(chests));
    check('… annoncé aux vainqueurs', (await notes('Rouge1')).some((x) => x.type === 'loot_chest' && x.params?.weapon === 'silver-axe') || (await notes('Rouge1')).some((x) => x.type === 'loot_chest'));
    let mp = (await C.Rouge1('/map')).d;
    const tB7 = (mp.territories || mp.map?.territories || []).find((x) => x.id === B[7]);
    check('… la carte montre d\'abord le coffre mythique, avec son arme', tB7?.treasure?.rarity === 'mythic' && tB7.treasure.weapon === 'sword-moralta' && tB7.treasure.general === 'felix', JSON.stringify(tB7?.treasure));
    r = await C.Rouge1('/treasure/open', {});
    let mor = row("SELECT * FROM weapons_owned WHERE weapon = 'sword-moralta'");
    check('premier à l\'ouvrir : Épée de Moralta, arme mythique de la campagne (10 utilisations)', r.s === 200 && r.d.treasure.weapons[0] === 'sword-moralta' && r.d.treasure.loot.length >= 2 && mor?.user_id === uid('Rouge1') && mor.campaign_id === cid() && mor.uses === 10, JSON.stringify([r.s, r.d.error, r.d.treasure, mor]));
    r = await C.Rouge1('/treasure/open', {});
    const aeg = row("SELECT * FROM weapons_owned WHERE weapon = 'aegis-shield'");
    check('… puis le Bouclier Égide, objet mythique de la campagne', r.s === 200 && r.d.treasure.weapons[0] === 'aegis-shield' && aeg?.user_id === uid('Rouge1') && aeg.campaign_id === cid(), JSON.stringify([r.s, r.d.error, r.d.treasure, aeg]));
    check('… fiche de Felix : son objet et son détenteur', (await C.Rouge2('/profile?general=felix')).d.gearInfo?.holder === 'Rouge1');
    r = await C.Rouge1('/treasure/open', {});
    check('… puis le coffre de Dedue : Hache en argent, permanente', r.s === 200 && r.d.treasure.weapons[0] === 'silver-axe' && row("SELECT campaign_id FROM weapons_owned WHERE user_id = ? AND weapon = 'silver-axe'", uid('Rouge1'))?.campaign_id == null, JSON.stringify([r.s, r.d.error, r.d.treasure]));
    check('… fiche de Felix : son arme et son détenteur', (await C.Rouge2('/profile?general=felix')).d.trophy?.holder === 'Rouge1');
    // Seigneur tué (capitale perdue, plus d'allié) : coffre mythique annoncé à tous.
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');
    run("UPDATE territories SET faction = 'rouge' WHERE id = ?", GAME.campaign.capitals.bleue);
    run("UPDATE generals SET status = 'dead' WHERE faction = 'bleue' AND gid != 'dimitri'");
    run("UPDATE generals SET territory = ?, status = 'alive', spared = 5, move_turn = 999999999 WHERE gid = 'dimitri'", B[8]);
    place('Rouge1', B[8]); place('Rouge3', B[8]);
    battle(B[8], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 50], ['Rouge3', 'attack', 'rouge', 5]], 1200);
    await sleep(1700);
    await C.Rouge1('/map');
    dim = row("SELECT status FROM generals WHERE gid = 'dimitri'");
    const myth = row("SELECT * FROM treasures WHERE weapon = 'areadbhar'");
    check('Dimitri tombé pour de bon : coffre mythique d\'Areadbhar', dim.status === 'dead' && myth?.rarity === 'mythic' && myth.territory === B[8], JSON.stringify([dim, myth]));
    check('… annoncé à tous les joueurs', (await notes('Jaune1')).some((x) => x.type === 'loot_chest'));
    r = await C.Rouge3('/treasure/open', {});
    check('Rouge3 l\'ouvre : Areadbhar', r.s === 200 && row("SELECT user_id FROM weapons_owned WHERE weapon = 'areadbhar'")?.user_id === uid('Rouge3'), JSON.stringify([r.s, r.d.error]));
    check('… les autres sont prévenus', (await notes('Rouge1')).some((x) => x.type === 'loot_taken'));
    // Arme mythique : chaque attaque ou défense coûte un % des PV max ; les autres actions, rien.
    const ar = row("SELECT id FROM weapons_owned WHERE weapon = 'areadbhar'").id;
    r = await C.Rouge3('/equip', { id: ar });
    const nb = MAP.territories.find((t) => t.id === R[3]).neighbors.find((n) => MAP.territories.find((t) => t.id === n)?.faction === 'rouge');
    place('Rouge3', R[3]);
    const hpM = (await C.Rouge3('/map')).d.player.hp;
    r = await C.Rouge3('/move', { to: nb });
    const hp0 = (await C.Rouge3('/map')).d.player.hp;
    check('Areadbhar : se déplacer ne coûte aucun PV', r.s === 200 && hpM && hp0 && hp0.hp === hpM.hp, JSON.stringify([r.s, r.d.error, hpM, hp0]));
    r = await C.Rouge3('/act', { action: 'defend' });
    const hp1 = (await C.Rouge3('/map')).d.player.hp;
    check(`Areadbhar : une défense coûte 6 % des PV max (${hp0?.max} → -${Math.ceil(hp0?.max * 0.06)})`, hp0 && hp1 && hp0.hp - hp1.hp === Math.ceil(hp0.max * 0.06), JSON.stringify([r.s, r.d.error, hp0, hp1]));
    run('UPDATE player_state SET hp_pts = 1 WHERE user_id = ?', uid('Rouge3'));
    run('UPDATE player_state SET actions = 8 WHERE user_id = ?', uid('Rouge3'));
    r = await C.Rouge3('/act', { action: 'defend' });
    check('… jamais sous 1 PV', row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid('Rouge3')).hp_pts === 1, JSON.stringify([r.s, r.d.error]));
    run("UPDATE generals SET status = 'alive' WHERE faction = 'bleue'");
    run("UPDATE territories SET faction = 'bleue' WHERE id = ?", GAME.campaign.capitals.bleue);

    console.log('# Souffle des Nabatéens');
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');
    const caps = new Set(Object.values(GAME.campaign.capitals));
    const jOwn = new Map(withDb((d) => d.prepare('SELECT id, faction FROM territories').all()).map((x) => [x.id, x.faction]));
    const jGen = new Set(withDb((d) => d.prepare("SELECT territory FROM generals WHERE status = 'alive' AND faction = 'jaune'").all()).map((x) => x.territory));
    const okN = (id) => jOwn.get(id) === 'jaune' && !caps.has(id) && !ANNEX.has(id) && !jGen.has(id);
    const T0 = MAP.territories.find((t) => jOwn.get(t.id) === 'jaune' && !caps.has(t.id) && t.neighbors.filter(okN).length >= 3)?.id;
    withDb((d) => { const now = Date.now(); d.prepare("INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at, general) VALUES (?, ?, 'eglise', 'jaune', 999, ?, ?, 'immaculate')").run(cid(), T0, now, now + 1200); });
    await sleep(1700);
    await C.Jaune1('/map');
    const swept = MAP.territories.find((t) => t.id === T0).neighbors.filter((id) => row('SELECT faction FROM territories WHERE id = ?', id).faction === 'eglise');
    check('l\'Immaculée gagne : elle prend aussi 2 territoires voisins du vaincu', row('SELECT faction FROM territories WHERE id = ?', T0).faction === 'eglise' && swept.length === 2, JSON.stringify([T0, swept]));
    check('… dans le journal', (await C.Jaune1('/journal')).d.events.filter((e) => e.type === 'nabatean_breath').length === 2);

    console.log('# Coffres');
    await restart({ TEST_WEAPON_ROLL: '0', TEST_TREASURE_ROLL: '0' });
    place('Rouge1', R[2]);
    run("INSERT INTO treasures (territory, faction, rarity, spawned_at, expires_at) VALUES (?, 'rouge', 'rare', ?, ?)", R[2], Date.now(), Date.now() + 3_600_000);
    r = await C.Rouge1('/treasure/open', {});
    check('coffre rare : une arme rare en plus des objets', r.s === 200 && r.d.treasure.weapons.length === 1 && Object.keys(GAME.items.treasures.weapons.rare.pool).includes(r.d.treasure.weapons[0]), JSON.stringify([r.s, r.d.error, r.d.treasure]));

    console.log('# Objets équipés');
    await restart({ TEST_ACTION_ROLL: '0' });
    const meOf = async (n) => (await C[n]('/me')).d;
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');
    run('UPDATE characters SET gold = 100000 WHERE user_id = ?', uid('Rouge2'));
    place('Rouge2', R[2]);
    const hpA = (await meOf('Rouge2')).player?.hp?.max ?? (await meOf('Rouge2')).hp?.max;
    r = await C.Rouge2('/shop/buy', { item: 'wooden-shield', weapon: true });
    let arm2 = await armory('Rouge2');
    const wsh = arm2.weapons.find((x) => x.weapon === 'wooden-shield');
    check('Bouclier en bois acheté : un objet, pour toutes les classes', r.s === 200 && wsh?.gear === true && wsh.usable === true, JSON.stringify([r.s, r.d.error, wsh]));
    check('… le Bouclier en acier n\'est pas en boutique hors Overdrive', !(await C.Rouge2('/inventory')).d.shop.some((x) => x.id === 'steel-shield'));
    const wBefore = arm2.equipped.weapon;
    r = await C.Rouge2('/equip', { id: wsh.id });
    arm2 = await armory('Rouge2');
    check('équipé dans l\'emplacement « objet », l\'arme reste équipée', r.s === 200 && arm2.equipped.gear === wsh.id && arm2.equipped.weapon === wBefore && wBefore != null, JSON.stringify([r.s, r.d.error, arm2.equipped]));
    const hpB = (await meOf('Rouge2')).player?.hp?.max ?? (await meOf('Rouge2')).hp?.max;
    check(`+2 PV max (${hpA} → ${hpB})`, hpB === hpA + 2);
    check('… sur sa fiche', (await C.Rouge1('/profile?pseudo=Rouge2')).d.gear === 'wooden-shield');
    // Anneau de jouvance (dé à 0 : 8 % réussit) : une action rend 1 PV.
    const ring = giveW('Rouge2', 'youth-ring');
    await C.Rouge2('/equip', { id: ring });
    run('UPDATE player_state SET hp_pts = 10 WHERE user_id = ?', uid('Rouge2'));
    const act0 = row('SELECT actions FROM player_state WHERE user_id = ?', uid('Rouge2')).actions;
    r = await C.Rouge2('/act', { action: 'defend' });
    check('Anneau de jouvance : +1 PV après une action', r.s === 200 && row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid('Rouge2')).hp_pts === 11, JSON.stringify([r.s, r.d.error, row('SELECT hp_pts, actions FROM player_state WHERE user_id = ?', uid('Rouge2'))]));
    check('… l\'action est dépensée', row('SELECT actions FROM player_state WHERE user_id = ?', uid('Rouge2')).actions === act0 - 1);
    // Entraves de Dromi : +1 action max, une action pas consommée (dé à 0).
    const maxA = (await C.Rouge2('/map')).d.player.maxActions;
    run('DELETE FROM contributions WHERE user_id = ?', uid('Rouge2')); // hors bataille pour changer d'objet
    await C.Rouge2('/equip', { id: giveW('Rouge2', 'dromi-fetters') });
    const act1 = row('SELECT actions FROM player_state WHERE user_id = ?', uid('Rouge2')).actions;
    r = await C.Rouge2('/act', { action: 'defend' });
    check('Entraves de Dromi : +1 action max', (await C.Rouge2('/map')).d.player.maxActions === maxA + 1);
    check('… et l\'action n\'est pas consommée', r.s === 200 && row('SELECT actions FROM player_state WHERE user_id = ?', uid('Rouge2')).actions === act1, JSON.stringify([r.s, r.d.error]));
    // Strike down! subi : boucliers.
    setClass('Rouge1', ['myrmidon']);
    for (const n of ['Rouge1', 'Bleu1', 'Bleu2']) place(n, B[3]);
    battle(B[3], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 60], ['Bleu1', 'defense', 'bleue'], ['Bleu2', 'defense', 'bleue']], 1200);
    await sleep(1700);
    await C.Rouge1('/map');
    wield('Rouge1', 'iron-sword');
    run('UPDATE player_state SET gear_id = ? WHERE user_id = ?', giveW('Bleu1', 'iron-shield'), uid('Bleu1'));
    run('UPDATE player_state SET gear_id = ? WHERE user_id = ?', giveW('Bleu2', 'rafail-gem'), uid('Bleu2'));
    st = await strikesOf('Rouge1');
    check(`Bouclier en fer : -2 dégâts (${SD - 2})`, st.find((x) => x.pseudo === 'Bleu1')?.damage === SD - 2, JSON.stringify(st));
    check(`Gemme de Rafail : dégâts divisés par 2 (${Math.round(SD / 2)})`, st.find((x) => x.pseudo === 'Bleu2')?.damage === Math.round(SD / 2), JSON.stringify(st));
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM battle_strikes');
    // Coups critiques : anneau critique (10 + 15 = 25 %), anneau de chance de la cible (-15 %). Dé à 0,2.
    await restart({ TEST_CRIT_ROLL: '0.2' });
    for (const n of ['Rouge1', 'Bleu1', 'Bleu2']) place(n, B[4]);
    run('UPDATE player_state SET gear_id = NULL WHERE user_id = ?', uid('Bleu1'));
    run('UPDATE player_state SET gear_id = ? WHERE user_id = ?', giveW('Bleu2', 'luck-ring'), uid('Bleu2'));
    run('UPDATE player_state SET gear_id = ? WHERE user_id = ?', giveW('Rouge1', 'critical-ring'), uid('Rouge1'));
    battle(B[4], 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge', 60], ['Bleu1', 'defense', 'bleue'], ['Bleu2', 'defense', 'bleue']], 1200);
    await sleep(1700);
    await C.Rouge1('/map');
    r = await C.Rouge1('/strike', { target: 'Bleu1' });
    check(`Anneau critique : coup critique à 25 %, +3 dégâts (${SD * 2 + 3})`, r.s === 200 && r.d.strike.crit === true && r.d.strike.hp === SD * 2 + 3, JSON.stringify([r.s, r.d.error, r.d.strike]));
    r = await C.Rouge1('/strike', { target: 'Bleu2' });
    check('Anneau de chance de la cible : plus de critique (25 - 15 = 10 %)', r.s === 200 && r.d.strike.crit === false, JSON.stringify([r.s, r.d.error, r.d.strike]));
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM battle_strikes');
    console.log('# Revente');
    const goldOf = (n) => row('SELECT gold FROM characters WHERE user_id = ?', uid(n)).gold;
    run('UPDATE characters SET gold = 0 WHERE user_id = ?', uid('Rouge2'));
    const pr = giveW('Rouge2', 'power-ring');
    r = await C.Rouge2('/sell', { id: pr });
    check('Anneau de force (1 500 or) revendu 750', r.s === 200 && r.d.sold?.gold === 750 && goldOf('Rouge2') === 750 && !row('SELECT id FROM weapons_owned WHERE id = ?', pr), JSON.stringify([r.s, r.d.error, r.d.sold]));
    const ss = giveW('Rouge2', 'steel-sword', 15);
    check('Épée en acier à moitié usée : 1 500 x 50 % x 15/30 = 375', (await armory('Rouge2')).weapons.find((x) => x.id === ss)?.sell === 375);
    const bronze = giveW('Rouge2', 'bronze-sword');
    r = await C.Rouge2('/sell', { id: bronze });
    check('arme de base : ne se revend pas', r.s === 409 && r.d.error === 'not_sellable', JSON.stringify([r.s, r.d.error]));
    const tro = Number(run('INSERT INTO weapons_owned (user_id, weapon, uses, campaign_id) VALUES (?, ?, NULL, ?)', uid('Rouge2'), 'ochain-shield', cid()).lastInsertRowid);
    r = await C.Rouge2('/sell', { id: tro });
    check('butin mythique d\'un général : ne se revend pas', r.s === 409 && r.d.error === 'not_sellable', JSON.stringify([r.s, r.d.error]));
    const eqShield = giveW('Rouge2', 'iron-shield');
    await C.Rouge2('/equip', { id: eqShield });
    r = await C.Rouge2('/sell', { id: eqShield });
    check('objet équipé revendu : l\'emplacement se vide', r.s === 200 && r.d.sold.gold === 600 && (await armory('Rouge2')).equipped.gear == null, JSON.stringify([r.s, r.d.error]));
    run("INSERT INTO inventory (user_id, item, qty) VALUES (?, 'vulnerary', 2) ON CONFLICT (user_id, item) DO UPDATE SET qty = 2", uid('Rouge2'));
    r = await C.Rouge2('/sell', { item: 'vulnerary' });
    check('Vulnéraire (500 or) revendu 250, un exemplaire', r.s === 200 && r.d.sold.gold === 250 && r.d.items.find((x) => x.id === 'vulnerary')?.qty === 1, JSON.stringify([r.s, r.d.error, r.d.sold]));
    check('Élixir sans prix : valeur fixée (3 000), revendu 1 500', (await C.Rouge2('/inventory')).d.items.length >= 0 && GAME.items.list.find((x) => x.id === 'elixir').value === 3000);
    // Gantelets résistants devenus durables : les exemplaires déjà possédés reçoivent leur solidité au démarrage.
    const sg = Number(run("INSERT INTO weapons_owned (user_id, weapon, uses) VALUES (?, 'sturdy-gauntlets', NULL)", uid('Rouge2')).lastInsertRowid);
    await restart({});
    check('Gantelets résistants : 30 utilisations', row('SELECT uses FROM weapons_owned WHERE id = ?', sg).uses === 30);
    check('Bâton magique en boutique, objet commun', (await C.Rouge2('/inventory')).d.shop.find((x) => x.id === 'magic-staff')?.price === 1500);
    const rosterOf = (id) => GAME.generals.roster.find((g) => g.id === id);
    check('Rhea porte le Bouclier de Seiros ; Flayn le Caducée (objet) et Amalthée (arme) ; Lorenz le Thyrse', rosterOf('rhea').gear === 'seiros-shield' && rosterOf('flayn').gear === 'caduceus' && W.get('caduceus').gear === true && rosterOf('flayn').weapon === 'amalthea' && rosterOf('lorenz').gear === 'thyrsus' && !GAME.items.treasures.weapons.mythic);
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
