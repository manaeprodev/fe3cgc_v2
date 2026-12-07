'use strict';
// Armes (patch 3.0) : armes par défaut, équipement selon la classe, effets en bataille et sur les PV, bâtons de soin,
// armes légendaires des seigneurs.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3136;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const ANNEX = new Set(GAME.campaign.annex);
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0', TEST_MOVE_ROLL: '0.999', TEST_HP_ROLL: '0.999', HP_ON: '1', TEST_NO_WEAPONS: '0', ITEM_GIFT_MS: '0', TREASURE_MS: '0', ...env },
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
const place = (n, at, hp = null) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL, hp_pts = ? WHERE user_id = ?", at, Date.now(), hp, uid(n));
const armory = async (n) => (await C[n]('/inventory')).d.armory;
const wid = async (n, weapon) => (await armory(n)).weapons.find((w) => w.weapon === weapon)?.id;
const unlock = (n, cls, type) => run('INSERT OR IGNORE INTO weapon_unlocks (user_id, class, type) VALUES (?, ?, ?)', uid(n), cls, type);
const giveW = (n, weapon, uses = null) => Number(run('INSERT INTO weapons_owned (user_id, weapon, uses) VALUES (?, ?, ?)', uid(n), weapon, uses).lastInsertRowid);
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
const near = (a, b, e = 0.006) => Math.abs(a - b) < e;

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge', 'monk'); await mk('Rouge3', 'rouge', 'myrmidon');
    await mk('Bleu1', 'bleue');
    const R = free('rouge'); const B = free('bleue');

    console.log('# Armes par défaut et équipement');
    let a = await armory('Rouge1');
    check('8 armes par défaut (bronze, Feu, Miasme), aucun bâton', a.weapons.length === 8 && GAME.equipment.defaultWeapons.every((w) => a.weapons.some((x) => x.weapon === w)) && !a.weapons.some((x) => GAME.weapons.find((w) => w.id === x.weapon).type === 'staff'), JSON.stringify(a.weapons.map((x) => x.weapon)));
    check('Soldat : la lance en bronze est équipée d\'office', a.weapons.find((x) => x.id === a.equipped.weapon)?.weapon === 'bronze-lance', JSON.stringify(a.equipped));
    check('emplacement d\'objet vide', a.equipped.gear === null);
    let m = (await C.Rouge1('/me')).d;
    check('Lance en bronze : +3 PV max (30 → 33)', m.player.hp.max === 33, JSON.stringify(m.player.hp));
    let r = await C.Rouge1('/equip', { id: await wid('Rouge1', 'bronze-sword') });
    check('un Soldat ne manie pas l\'épée', r.s === 409 && r.d.error === 'weapon_type_locked');
    a = await armory('Rouge2');
    check('Moine : le tome Feu est équipé (tome blanc primaire)', a.weapons.find((x) => x.id === a.equipped.weapon)?.weapon === 'fire', JSON.stringify(a.equipped));
    // Changement de classe : l'arme invalide est remplacée par une arme de la nouvelle classe.
    setClass('Rouge1', ['myrmidon']);
    a = await armory('Rouge1');
    check('devenu Épéiste : l\'épée en bronze remplace la lance', a.weapons.find((x) => x.id === a.equipped.weapon)?.weapon === 'bronze-sword', JSON.stringify(a.equipped));
    setClass('Rouge1', ['soldier']);
    // Types secondaires : verrouillés jusqu'aux points de compétence (Cavalier : lance / hache, épée).
    setClass('Rouge1', ['soldier', 'cavalier']);
    r = await C.Rouge1('/equip', { id: await wid('Rouge1', 'bronze-axe') });
    check('Cavalier : la hache (secondaire) est verrouillée sans points', r.s === 409 && r.d.error === 'weapon_type_locked', JSON.stringify(r.d.error));
    unlock('Rouge1', 'cavalier', 'axe');
    r = await C.Rouge1('/equip', { id: await wid('Rouge1', 'bronze-axe') });
    check('Cavalier : la hache (secondaire) s\'équipe', r.s === 200 && r.d.armory.weapons.find((x) => x.id === r.d.armory.equipped.weapon)?.weapon === 'bronze-axe', JSON.stringify(r.d.error));
    setClass('Rouge1', ['soldier']);

    console.log('# Effets en bataille');
    // Mage : Miasme (+3 %) contre Feu (+2 %) en attaque.
    setClass('Rouge3', ['monk', 'mage']);
    unlock('Rouge3', 'mage', 'darkTome');
    place('Rouge3', B[0]);
    battle(B[0], 'rouge', 'bleue', [['Rouge3', 'attack', 'rouge']]);
    run('UPDATE player_state SET weapon_id = ? WHERE user_id = ?', await wid('Rouge3', 'fire'), uid('Rouge3')); // en pleine bataille : on n'équipe plus par l'API
    const pFire = (await powerOf('Rouge3', B[0])).attack;
    run('UPDATE player_state SET weapon_id = ? WHERE user_id = ?', await wid('Rouge3', 'miasma'), uid('Rouge3'));
    const pMiasma = (await powerOf('Rouge3', B[0])).attack;
    check('Miasme (+3 %) pèse un peu plus que Feu (+2 %) en attaque', pMiasma > pFire && pMiasma / pFire < 1.012, `${pFire} / ${pMiasma}`);
    setClass('Rouge3', ['monk', 'mage', 'dark-mage']);
    const pDark = (await powerOf('Rouge3', B[0])).attack;
    check('Miasme doublé pour un Mage noir', pDark > pMiasma, `${pMiasma} → ${pDark}`);
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Dague : PV en moins aux ennemis');
    setClass('Rouge3', ['myrmidon', 'thief']);
    unlock('Rouge3', 'thief', 'dagger');
    await C.Rouge3('/equip', { id: await wid('Rouge3', 'bronze-dagger') });
    place('Rouge3', B[1]); place('Bleu1', B[1]);
    battle(B[1], 'rouge', 'bleue', [['Rouge3', 'attack', 'rouge'], ['Bleu1', 'defense', 'bleue']], 1200);
    await sleep(1700);
    await C.Rouge3('/map');
    const lossDef = GAME.campaign.hp.loss.defenseLoss;
    const bleuHp = row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid('Bleu1')).hp_pts;
    check(`défenseur vaincu : ${lossDef} + 1 PV (dague)`, bleuHp === 33 - lossDef - 1, String(bleuHp));
    run('DELETE FROM battles; DELETE FROM contributions');

    console.log('# Bâtons');
    place('Rouge1', R[0], 10); place('Rouge2', R[0]);
    check('Moine : bâton Soin offert au départ', !!row("SELECT 1 AS x FROM weapons_owned WHERE user_id = ? AND weapon = 'heal'", uid('Rouge2')));
    run("DELETE FROM weapons_owned WHERE user_id = ? AND weapon = 'heal'", uid('Rouge2'));
    r = await C.Rouge2('/act', { action: 'heal', target: 'Rouge1' });
    check('sans bâton : pas de soin', r.s === 409 && r.d.error === 'no_staff');
    const heal = giveW('Rouge2', 'heal', 5);
    r = await C.Rouge2('/act', { action: 'heal', target: 'Rouge1' });
    check('Moine + Heal : +6 PV à un allié, 1 action, 4 utilisations restantes', r.s === 200 && row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid('Rouge1')).hp_pts === 16 && r.d.player.actions === 7 && row('SELECT uses FROM weapons_owned WHERE id = ?', heal).uses === 4, JSON.stringify([r.d.error, r.d.player?.actions]));
    r = await C.Rouge2('/act', { action: 'heal', target: 'Rouge2' });
    check('jamais sur soi-même', r.s === 409 && r.d.error === 'heal_self');
    r = await C.Rouge2('/equip', { id: heal });
    check('un bâton ne s\'équipe pas', r.s === 409 && r.d.error === 'staff_not_equippable');
    // Fortify : 3 PV à tous les alliés présents (pas soi-même), bâton consommé.
    place('Rouge3', R[0], 10); run('UPDATE player_state SET hp_pts = 10 WHERE user_id = ?', uid('Rouge1')); run('UPDATE player_state SET hp_pts = 10 WHERE user_id = ?', uid('Rouge2'));
    const fort = giveW('Rouge2', 'fortify', 1);
    r = await C.Rouge2('/staff', { id: fort });
    const hps = ['Rouge1', 'Rouge2', 'Rouge3'].map((n) => row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid(n)).hp_pts);
    check('Fortify : +3 PV aux alliés présents, pas à soi-même', r.s === 200 && hps[0] === 13 && hps[2] === 13 && hps[1] === 10 && r.d.staff.allies >= 2, JSON.stringify([r.d.error, hps, r.d.staff]));
    check('… le bâton (1 utilisation) disparaît', !row('SELECT 1 FROM weapons_owned WHERE id = ?', fort));
    // Ward : +10 % de défense pour la faction ici pendant une heure.
    place('Bleu1', R[1]); place('Rouge1', R[1]); place('Rouge2', R[1]);
    battle(R[1], 'bleue', 'rouge', [['Bleu1', 'attack', 'bleue'], ['Rouge1', 'defense', 'rouge']]);
    const d0 = (await powerOf('Rouge2', R[1])).defense;
    const ward = giveW('Rouge2', 'ward', 1);
    r = await C.Rouge2('/staff', { id: ward });
    const d1 = (await powerOf('Rouge2', R[1])).defense;
    check('Ward : la défense des Aigles monte', r.s === 200 && d1 > d0, `${d0} → ${d1}`);
    run('DELETE FROM battles; DELETE FROM contributions');
    // Sans Moine dans l'arbre : soins divisés par deux (Danseur, Mend 10 → 5).
    setClass('Rouge3', ['myrmidon', 'mercenary', 'swordsmaster', 'dancer']);
    place('Rouge3', R[2]); place('Rouge1', R[2], 10);
    giveW('Rouge3', 'mend', 3);
    r = await C.Rouge3('/act', { action: 'heal', target: 'Rouge1' });
    check('Danseur (sans Moine) : Mend rend 5 PV au lieu de 10', r.s === 200 && row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid('Rouge1')).hp_pts === 15, JSON.stringify(r.d.error));
    r = await C.Rouge1('/act', { action: 'heal', target: 'Rouge3' });
    check('un Soldat ne manie pas les bâtons', r.s === 409 && r.d.error === 'no_staff_class');

    console.log('# Armes légendaires des seigneurs');
    const ed = (await C.Rouge1('/profile?general=edelgard')).d;
    const maxEmperor = GAME.campaign.hp.max.legendary + ((GAME.campaign.hp.sturdy.classes || []).includes('emperor') ? GAME.campaign.hp.sturdy.bonus : 0);
    check('Edelgard porte Labraunda : +15 PV max', ed.weapon === 'labraunda' && ed.hp && ed.hp.max === maxEmperor + 15, JSON.stringify([ed.weapon, ed.hp]));
    check('Dimitri porte Areadbhar, Claude Failnaught, Rhea l\'Épée de Seiros', (await C.Rouge1('/profile?general=dimitri')).d.weapon === 'areadbhar' && (await C.Rouge1('/profile?general=claude')).d.weapon === 'failnaught' && (await C.Rouge1('/profile?general=rhea')).d.weapon === 'seiros-sword');
    const pr = (await C.Bleu1('/profile?pseudo=Rouge1')).d;
    check('le profil d\'un joueur montre son arme', pr.weapon === 'bronze-lance', String(pr.weapon));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
