// Teste les points de vie : activation, PV max, pertes en fin de bataille, malus de puissance, mise hors de combat à 0 PV,
// régénération, Infirmerie, action Soigner, fioles, usure et soins des généraux, profils, et la prime de renommée.
// Usage : node tests/hp.test.js <server.js> <dossier de données temporaire>
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3126;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const HP = GAME.campaign.hp;
let server;
const start = (env = {}) => {
  const base = { ...process.env };
  delete base.HP_ON;
  delete base.LEVEL_UP_GOLD;
  delete base.LEVEL_UP_REFILL;
  base.HP_START = 'season'; // la suite vérifie l'activation à la nouvelle saison
  server = spawn(process.execPath, [serverFile], {
    env: { ...base, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0', TEST_MOVE_ROLL: '0.999', TEST_REL_ROLL: '0.999', ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
const stop = () => new Promise((r) => { server.once('exit', r); server.kill(); });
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
const set = (n, sql, ...a) => withDb((d) => d.prepare(sql).run(...a, uid(n)));
const near = (a, b, eps = 0.002) => Math.abs(a - b) < eps;
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const resetMap = () => withDb((d) => { const up = d.prepare('UPDATE territories SET faction = ? WHERE id = ?'); for (const t of MAP.territories) up.run(t.faction || null, t.id); d.exec('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs; DELETE FROM general_verdicts'); });
function battle(territory, attacker, defender, contribs, endsIn = 600000, gens = []) {
  return withDb((d) => {
    const cid = d.prepare('SELECT id FROM campaigns WHERE ended_at IS NULL').get().id;
    const now = Date.now();
    const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid, territory, attacker, defender, now, now + endsIn).lastInsertRowid);
    for (const [n, side, faction] of contribs) d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, 1, ?, NULL, 'action', 0)").run(id, territory, uid(n), faction, side, now);
    for (const [gid, side] of gens) d.prepare('INSERT INTO general_contribs (battle_id, gid, side, power) VALUES (?, ?, ?, 1)').run(id, gid, side);
    return id;
  });
}
const tierOf = (id) => GAME.classes.find((c) => c.id === id)?.tier;
const maxOf = (id) => (HP.max[tierOf(id)] ?? HP.max.base) + (HP.sturdy.classes.includes(id) ? HP.sturdy.bonus : 0) + (HP.frail.classes.includes(id) ? HP.frail.bonus : 0);
const genClass = (gid) => GAME.generals.roster.find((g) => g.id === gid).path.at(-1);
// PV en points entiers (hp_pts ; vide = pleine santé). Les tests raisonnent en fraction du max de la classe.
const classOf = (n) => row('SELECT class FROM characters WHERE user_id = ?', uid(n)).class;
const hpPts = (n) => row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid(n)).hp_pts;
const hpOf = (n) => { const v = hpPts(n); return v == null ? 1 : v / maxOf(classOf(n)); };
const setHp = (n, frac) => set(n, 'UPDATE player_state SET hp_pts = ? WHERE user_id = ?', frac >= 1 ? null : Math.round(frac * maxOf(classOf(n))));
const genHp = (g) => { const r = row('SELECT hp_pts, status FROM generals WHERE gid = ?', g); return { hp: r.hp_pts == null ? 1 : r.hp_pts / maxOf(genClass(g)), pts: r.hp_pts, status: r.status }; };
const setGenHp = (g, frac) => run('UPDATE generals SET hp_pts = ? WHERE gid = ?', frac >= 1 ? null : Math.round(frac * maxOf(genClass(g))), g);

(async () => {
  try {
    console.log('# PV désactivés (saison en cours)');
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge', 'monk'); await mk('Bleu1', 'bleue');
    let m = (await C.Rouge1('/map')).d;
    check('pas de PV avant la nouvelle saison', m.player.hp === null, JSON.stringify(m.player.hp));
    check('les présents n\'ont pas de PV', m.territories.flatMap((x) => x.occupants).every((o) => o.hp === null));
    let r = await C.Rouge2('/act', { action: 'heal' });
    check('Soigner refusé sans PV', r.s === 409 && r.d.error === 'invalid_action', JSON.stringify(r.d));
    set('Rouge1', 'UPDATE characters SET gold = 5000 WHERE user_id = ?');
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', actions = 8, actions_at = ? WHERE user_id = ?", Date.now());
    r = await C.Rouge1('/act', { action: 'build', spec: 'infirmary' });
    check('Infirmerie refusée sans PV', r.s === 409, JSON.stringify(r.d));

    console.log('# Prime de renommée');
    set('Rouge1', "UPDATE characters SET gold = 0, xp = 95 WHERE user_id = ?");
    set('Rouge1', "UPDATE player_state SET actions = 3, actions_at = ? WHERE user_id = ?", Date.now());
    r = await C.Rouge1('/act', { action: 'gather' });
    check('niveau atteint : réserve d\'actions remplie au maximum', r.s === 200 && r.d.player.actions === r.d.player.maxActions, JSON.stringify([r.d.player?.actions, r.d.player?.maxActions]));
    check('niveau 1 atteint : 40 or de récolte + 100 or de prime', r.s === 200 && r.d.character.renown.level === 1 && r.d.character.gold === 140, JSON.stringify([r.d.error, r.d.character?.gold, r.d.character?.renown]));
    const notif = row("SELECT type, params FROM notifications WHERE user_id = ? AND type = 'renown_gold' ORDER BY id DESC", uid('Rouge1'));
    check('notification de la prime', !!notif && JSON.parse(notif.params).gold === 100, JSON.stringify(notif));
    // Plusieurs niveaux d'un coup : chaque niveau paie sa prime (niveau 2 : 200, niveau 3 : 300).
    set('Rouge1', "UPDATE characters SET gold = 0, xp = 100 WHERE user_id = ?");
    set('Rouge1', "UPDATE player_state SET actions = 8, actions_at = ? WHERE user_id = ?", Date.now());
    const need = row('SELECT 1 AS x').x && (100 + 110 + 121); // XP cumulée pour le niveau 3
    set('Rouge1', 'UPDATE characters SET xp = ? WHERE user_id = ?', need - 5);
    set('Rouge1', "UPDATE characters SET gold = 0 WHERE user_id = ?");
    const lvlBefore = (await C.Rouge1('/me')).d.character.renown.level;
    r = await C.Rouge1('/act', { action: 'gather' });
    check('un niveau de plus paie 100 × le nouveau niveau', r.d.character.gold === 40 + 100 * (lvlBefore + 1), JSON.stringify([lvlBefore, r.d.character.renown.level, r.d.character.gold]));
    // Exilé : la prime est réduite comme ses autres gains.
    set('Bleu1', "UPDATE player_state SET exile_faction = 'rouge' WHERE user_id = ?");
    set('Bleu1', 'UPDATE characters SET gold = 0, xp = 95 WHERE user_id = ?');
    set('Bleu1', "UPDATE player_state SET territory = 'hresvelg', actions = 8, actions_at = ?, status = 'alive' WHERE user_id = ?", Date.now());
    r = await C.Bleu1('/act', { action: 'gather' });
    const em = GAME.campaign.exile.rewardMultiplier;
    check('exilé : prime réduite', r.s === 200 && r.d.character.gold === Math.round(40 * em) + Math.round(100 * em), JSON.stringify([r.d.error, r.d.character?.gold]));
    set('Bleu1', 'UPDATE player_state SET exile_faction = NULL WHERE user_id = ?');

    console.log('# Activation à la nouvelle saison');
    run("INSERT INTO campaign_meta (key, value) VALUES ('hp_from', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    m = (await C.Rouge1('/map')).d;
    check('PV actifs une fois la saison commencée', m.player.hp && m.player.hp.hp === 30 && m.player.hp.max === 30, JSON.stringify(m.player.hp));
    await stop();

    console.log('# PV actifs');
    await start({ HP_ON: '1', TEST_HP_ROLL: '0.99' });
    // Dorothea (Danseuse) soigne à Hresvelg : on l'écarte pour mesurer les PV sans ses soins.
    run("UPDATE generals SET status = 'dead' WHERE gid = 'dorothea'");
    m = (await C.Rouge2('/map')).d;
    check('moine : 30 - 4 = 26 PV ; sans bâton, pas de soin (et jamais sur soi)', m.player.hp.max === 26 && m.player.hp.heal === 0 && m.player.hp.selfHeal === 0, JSON.stringify(m.player.hp));
    check('les présents ont leurs PV en %', m.territories.flatMap((x) => x.occupants).every((o) => o.hp === 100));

    // Attaque gagnée : -5 ; défense perdue : -16.
    resetMap();
    set('Rouge1', "UPDATE player_state SET territory = 'rowe', status = 'alive' WHERE user_id = ?"); setHp('Rouge1', 1);
    set('Bleu1', "UPDATE player_state SET territory = 'rowe', status = 'alive' WHERE user_id = ?"); setHp('Bleu1', 1);
    battle('rowe', 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge'], ['Bleu1', 'defense', 'bleue']], -1000);
    await C.Rouge1('/map');
    check('attaque gagnée : -5 PV (25/30)', near(hpOf('Rouge1'), 25 / 30), String(hpOf('Rouge1') * 30));
    check('défense perdue : -16 PV (14/30)', near(hpOf('Bleu1'), 14 / 30), String(hpOf('Bleu1') * 30));

    // Malus de puissance.
    resetMap();
    set('Rouge1', "UPDATE player_state SET territory = 'rowe', status = 'alive' WHERE user_id = ?"); setHp('Rouge1', 0.4);
    set('Bleu1', "UPDATE player_state SET territory = 'blaiddyd', status = 'alive' WHERE user_id = ?");
    battle('rowe', 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge']]);
    let b = (await C.Rouge1('/map')).d.territories.find((x) => x.id === 'rowe').battle;
    check('40 % de PV : puissance ×(0,5 + 0,5 × 0,4) = ×0,7', near(b.power.attack, 0.7, 0.011), String(b.power.attack));
    setHp('Rouge1', 0.2);
    b = (await C.Rouge1('/map')).d.territories.find((x) => x.id === 'rowe').battle;
    check('20 % de PV : puissance ×0,6', near(b.power.attack, 0.6, 0.011), String(b.power.attack));
    let pr = await C.Bleu1('/profile?pseudo=Rouge1');
    check('profil : PV et malus affichés', pr.d.hp && pr.d.hp.hp === 6 && pr.d.mods.some((x) => x.type === 'hpLow' && x.pct === 40), JSON.stringify([pr.d.hp, pr.d.mods?.filter((x) => x.type === 'hpLow')]));

    // À 0 PV : mise hors de combat, retour à 50 %.
    resetMap();
    set('Rouge1', "UPDATE player_state SET territory = 'rowe', status = 'alive', actions = 5 WHERE user_id = ?"); setHp('Rouge1', 4 / 30);
    set('Rouge1', 'UPDATE characters SET gold = 1000, xp = 0 WHERE user_id = ?'); // pas de montée de niveau (elle remplirait les actions)
    battle('rowe', 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge']], -1000);
    m = (await C.Rouge1('/map')).d;
    check('0 PV : renvoyé à la capitale, actions vidées', m.player.territory === 'hresvelg' && m.player.actions === 0 && m.player.status === 'alive', JSON.stringify([m.player.territory, m.player.actions, m.player.status]));
    check('0 PV : retour à 50 % de PV', near(hpOf('Rouge1'), 0.5), String(hpOf('Rouge1')));
    const fh = row("SELECT params FROM notifications WHERE user_id = ? AND type = 'fallen_hp'", uid('Rouge1'));
    check('0 PV : notification « à bout de forces » avec l\'or perdu', !!fh && JSON.parse(fh.params).gold === 100, JSON.stringify(fh));

    // Régénération de base des joueurs : 1 PV par 24 h sans dégâts ; l'Infirmerie reste horaire.
    resetMap();
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive' WHERE user_id = ?"); setHp('Rouge1', 0.5);
    set('Bleu1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive' WHERE user_id = ?"); setHp('Bleu1', 0.5);
    run("UPDATE campaign_meta SET value = ? WHERE key = 'hp_tick'", String(Date.now() - 3_600_000));
    await C.Rouge1('/map');
    check('plus de régénération horaire de base (territoire allié)', near(hpOf('Rouge1'), 0.5, 0.003), String(hpOf('Rouge1') * 30));
    check('… ni en territoire ennemi', near(hpOf('Bleu1'), 0.5, 0.003), String(hpOf('Bleu1') * 30));
    // 24 h sans dégâts : +1 PV.
    set('Rouge1', 'UPDATE player_state SET hp_hurt_at = ?, hp_regen_at = ? WHERE user_id = ?', Date.now() - 25 * 3_600_000, Date.now() - 25 * 3_600_000);
    set('Bleu1', 'UPDATE player_state SET hp_hurt_at = ?, hp_regen_at = ? WHERE user_id = ?', Date.now() - 2 * 3_600_000, Date.now() - 25 * 3_600_000);
    run("UPDATE campaign_meta SET value = ? WHERE key = 'hp_tick'", String(Date.now() - 3_600_000));
    await C.Rouge1('/map');
    check('24 h sans dégâts : +1 PV', hpPts('Rouge1') === 16, String(hpPts('Rouge1')));
    check('blessé il y a 2 h : rien', hpPts('Bleu1') === 15, String(hpPts('Bleu1')));
    run("UPDATE campaign_meta SET value = ? WHERE key = 'hp_tick'", String(Date.now() - 3_600_000));
    await C.Rouge1('/map');
    check('pas deux fois dans les 24 h', hpPts('Rouge1') === 16, String(hpPts('Rouge1')));
    setHp('Rouge1', 1);
    set('Rouge1', "UPDATE player_state SET territory = 'rowe' WHERE user_id = ?"); set('Bleu1', "UPDATE player_state SET territory = 'rowe' WHERE user_id = ?");
    battle('rowe', 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge'], ['Bleu1', 'defense', 'bleue']], -1000);
    await C.Rouge1('/map');
    check('un dégât date la dernière blessure', Date.now() - row('SELECT hp_hurt_at FROM player_state WHERE user_id = ?', uid('Rouge1')).hp_hurt_at < 60000);
    resetMap();
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive' WHERE user_id = ?");
    set('Bleu1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive' WHERE user_id = ?");
    set('Rouge1', "UPDATE player_state SET actions = 8, actions_at = ? WHERE user_id = ?", Date.now());
    set('Rouge1', 'UPDATE characters SET gold = 5000 WHERE user_id = ?');
    r = await C.Rouge1('/act', { action: 'build', spec: 'infirmary' });
    check('Infirmerie construite', r.s === 200 && r.d.map.territories.find((x) => x.id === 'hresvelg').build?.spec === 'infirmary', JSON.stringify([r.s, r.d.error]));
    setHp('Rouge1', 0.5);
    run("UPDATE campaign_meta SET value = ? WHERE key = 'hp_tick'", String(Date.now() - 3_600_000));
    await C.Rouge1('/map');
    check('Infirmerie niveau 1 : +2 PV/h', near(hpOf('Rouge1'), 0.5 + 2 / 30, 0.003), String(hpOf('Rouge1') * 30));
    pr = await C.Rouge1('/profile?pseudo=Rouge1');
    check('autres sources : Infirmerie', pr.d.others.items.some((x) => x.type === 'building' && x.spec === 'infirmary' && x.pct === 2), JSON.stringify(pr.d.others.items));
    run('DELETE FROM territory_builds');

    console.log('# Soin passif (Évêque, Gremory)');
    // Linhardt (Évêque) est écarté pour ne mesurer que le soin passif des joueurs.
    const linHome = row("SELECT territory FROM generals WHERE gid = 'linhardt'").territory;
    run("UPDATE generals SET status = 'dead' WHERE gid = 'linhardt'");
    const path2 = (p) => set('Rouge2', 'UPDATE characters SET class = ?, class_path = ? WHERE user_id = ?', p.at(-1), JSON.stringify(p));
    const tickHour = async () => { run("UPDATE campaign_meta SET value = ? WHERE key = 'hp_tick'", String(Date.now() - 3_600_000)); await C.Rouge1('/map'); };
    resetMap();
    path2(['monk', 'priest', 'bishop']);
    set('Rouge2', "UPDATE player_state SET territory = 'varley', status = 'alive' WHERE user_id = ?"); setHp('Rouge2', 0.5);
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive' WHERE user_id = ?"); setHp('Rouge1', 0.5);
    set('Bleu1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive' WHERE user_id = ?"); setHp('Bleu1', 0.5);
    await tickHour();
    check('Évêque voisin : +5 PV/h aux alliés', near(hpOf('Rouge1'), 0.5 + 5 / 30, 0.003), String(hpOf('Rouge1') * 30));
    check('Évêque : pas de soin pour les ennemis', near(hpOf('Bleu1'), 0.5, 0.003), String(hpOf('Bleu1') * 30));
    check('Évêque : il se soigne aussi', near(hpOf('Rouge2'), 0.5 + 5 / maxOf('bishop'), 0.003), String(hpOf('Rouge2') * maxOf('bishop')));
    // Hevring est à deux cases de Hresvelg : hors de portée d'un Évêque, à portée d'une Gremory qui a été évêque.
    set('Rouge2', "UPDATE player_state SET territory = 'hevring' WHERE user_id = ?");
    setHp('Rouge1', 0.5);
    await tickHour();
    check('Évêque à deux cases : hors de portée', near(hpOf('Rouge1'), 0.5, 0.003), String(hpOf('Rouge1') * 30));
    path2(['monk', 'priest', 'bishop', 'gremory']);
    setHp('Rouge1', 0.5);
    await tickHour();
    check('Gremory ex-Évêque : soin passif à deux cases', near(hpOf('Rouge1'), 0.5 + 5 / 30, 0.003), String(hpOf('Rouge1') * 30));
    path2(['mage', 'dark-mage', 'gremory']);
    setHp('Rouge1', 0.5);
    await tickHour();
    check('Gremory sans passé d\'Évêque : pas de soin passif', near(hpOf('Rouge1'), 0.5, 0.003), String(hpOf('Rouge1') * 30));
    // Deux soigneurs ne se cumulent pas : Rouge2 (Évêque) et Linhardt (Évêque) sur le même territoire.
    path2(['monk', 'priest', 'bishop']);
    set('Rouge2', "UPDATE player_state SET territory = 'hresvelg' WHERE user_id = ?");
    run("UPDATE generals SET status = 'alive', territory = 'hresvelg', move_turn = 1e12 WHERE gid = 'linhardt'");
    setHp('Rouge1', 0.5);
    await tickHour();
    check('deux soins passifs : le meilleur compte, sans cumul', near(hpOf('Rouge1'), 0.5 + 5 / 30, 0.003), String(hpOf('Rouge1') * 30));
    run("UPDATE generals SET territory = ?, move_turn = -1 WHERE gid = 'linhardt'", linHome);
    path2(['monk']);
    setHp('Rouge2', 1);

    console.log('# Soutiens des soigneurs (Flayn, Marianne, Mercedes)');
    // Généraux passés chez les Aigles pour le test, soutien C avec Rouge1 (Mercedes en C, Annette en C+ pour le lien).
    const helpers = ['flayn', 'marianne', 'mercedes', 'annette'];
    const homes = Object.fromEntries(helpers.map((gid) => [gid, row('SELECT faction, territory FROM generals WHERE gid = ?', gid)]));
    const support = (gid, points) => run('INSERT INTO relations (user_id, gid, points) VALUES (?, ?, ?) ON CONFLICT (user_id, gid) DO UPDATE SET points = excluded.points', uid('Rouge1'), gid, points);
    run(`UPDATE generals SET faction = 'rouge', status = 'alive', territory = 'ochs', move_turn = 1e12 WHERE gid IN (${helpers.map((x) => `'${x}'`).join(',')})`);
    resetMap();
    support('mercedes', 250);
    m = (await C.Rouge1('/map')).d;
    check('Mercedes (C) : +3 PV max', m.player.hp.max === 33, JSON.stringify(m.player.hp));
    support('annette', 400);
    m = (await C.Rouge1('/map')).d;
    check('Mercedes + Annette en C+ : +3 +2 PV max', m.player.hp.max === 35, JSON.stringify(m.player.hp));
    run("DELETE FROM relations WHERE gid IN ('mercedes', 'annette')");
    support('flayn', 250);
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive' WHERE user_id = ?"); setHp('Rouge1', 0.5);
    await tickHour();
    check('Flayn (C) : +1 PV par heure en plus', hpPts('Rouge1') === 15 + 1, String(hpPts('Rouge1')));
    run("DELETE FROM relations WHERE gid = 'flayn'");
    support('marianne', 250);
    resetMap();
    set('Rouge1', "UPDATE player_state SET territory = 'rowe', status = 'alive', actions = 5 WHERE user_id = ?"); setHp('Rouge1', 4 / 30);
    battle('rowe', 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge']], -1000);
    await C.Rouge1('/map');
    check('Marianne (C) : 50 % + 2 PV après la mise hors de combat', near(hpOf('Rouge1'), 0.5 + 2 / 30), String(hpOf('Rouge1') * 30));
    const mn = row("SELECT params FROM notifications WHERE user_id = ? AND type = 'fallen_hp' ORDER BY id DESC", uid('Rouge1'));
    check('Marianne : PV rendus dans la notification', JSON.parse(mn.params).healed === 2, mn.params);
    run('DELETE FROM relations WHERE user_id = ?', uid('Rouge1'));
    for (const [gid, h] of Object.entries(homes)) run('UPDATE generals SET faction = ?, territory = ?, move_turn = -1 WHERE gid = ?', h.faction, h.territory, gid);
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive', actions = 8 WHERE user_id = ?"); setHp('Rouge1', 0.5);

    console.log('# Soigner (bâtons)');
    const giveStaff = (n, w, uses) => run('INSERT INTO weapons_owned (user_id, weapon, uses) VALUES (?, ?, ?)', uid(n), w, uses);
    const staffUses = (n, w) => row('SELECT uses FROM weapons_owned WHERE user_id = ? AND weapon = ?', uid(n), w)?.uses ?? 0;
    r = await C.Rouge2('/act', { action: 'heal', target: 'Rouge1' });
    check('sans bâton, pas de soin', r.s === 409 && r.d.error === 'no_staff', JSON.stringify(r.d));
    giveStaff('Rouge2', 'heal', 5);
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive' WHERE user_id = ?"); setHp('Rouge1', 0.5);
    set('Rouge2', "UPDATE player_state SET territory = 'hresvelg', status = 'alive', actions = 8, actions_at = ? WHERE user_id = ?", Date.now()); setHp('Rouge2', 1);
    set('Rouge2', 'UPDATE characters SET xp = 0 WHERE user_id = ?');
    r = await C.Rouge2('/act', { action: 'heal', target: 'Rouge1' });
    check('le moine soigne un allié : +6 PV, 1 action', r.s === 200 && near(hpOf('Rouge1'), 0.5 + 6 / 30) && r.d.player.actions === 7, JSON.stringify([r.d.error, hpOf('Rouge1') * 30, r.d.player?.actions]));
    check('soigner un allié rapporte de la renommée', r.d.character.xp === HP.healXp, String(r.d.character?.xp));
    check('effet affiché', (r.d.relFx || []).some((x) => x.kind === 'healed' && x.name === 'Rouge1' && x.hp === 6), JSON.stringify(r.d.relFx));
    check('le soigné est prévenu', !!row("SELECT 1 FROM notifications WHERE user_id = ? AND type = 'healed_by'", uid('Rouge1')));
    check('le bâton Heal perd une utilisation (5 → 4)', staffUses('Rouge2', 'heal') === 4, String(staffUses('Rouge2', 'heal')));
    setHp('Rouge2', 0.5);
    r = await C.Rouge2('/act', { action: 'heal' });
    check('jamais sur soi-même', r.s === 409 && r.d.error === 'heal_self', JSON.stringify(r.d));
    r = await C.Rouge2('/act', { action: 'heal', target: 'Bleu1' });
    check('un ennemi ne peut pas être soigné', r.s === 409 && r.d.error === 'heal_target', JSON.stringify(r.d));
    set('Rouge1', "UPDATE player_state SET territory = 'aegir' WHERE user_id = ?");
    r = await C.Rouge2('/act', { action: 'heal', target: 'Rouge1' });
    check('un allié ailleurs ne peut pas être soigné', r.s === 409 && r.d.error === 'heal_target', JSON.stringify(r.d));
    r = await C.Rouge1('/act', { action: 'heal', target: 'Rouge2' });
    check('un soldat ne manie pas les bâtons', r.s === 409 && r.d.error === 'no_staff_class', JSON.stringify(r.d));
    // Soigner un général allié présent.
    run("UPDATE generals SET territory = 'hresvelg', move_turn = 999999999999 WHERE gid = 'ferdinand'"); setGenHp('ferdinand', 0.5); // il ne rentre pas chez lui
    r = await C.Rouge2('/act', { action: 'heal', target: 'g:ferdinand' });
    const fMax = maxOf(genClass('ferdinand'));
    check('soigner un général allié présent', r.s === 200 && near(genHp('ferdinand').hp, 0.5 + 6 / fMax), JSON.stringify([r.d.error, genHp('ferdinand')]));
    // Patch 4.5 : 2 soins par campagne au plus pour un général, sauf les seigneurs.
    giveStaff('Rouge2', 'heal', 10);
    set('Rouge2', 'UPDATE player_state SET actions = 8 WHERE user_id = ?');
    r = await C.Rouge2('/act', { action: 'heal', target: 'g:ferdinand' });
    check('2e soin du général : accepté', r.s === 200, JSON.stringify(r.d.error));
    setGenHp('ferdinand', 0.5);
    r = await C.Rouge2('/act', { action: 'heal', target: 'g:ferdinand' });
    check('3e soin du général : refusé', r.s === 409 && r.d.error === 'gen_heal_limit', JSON.stringify(r.d));
    run("UPDATE generals SET move_turn = 999999999999 WHERE gid = 'edelgard'");
    let lordOk = true;
    for (let k = 0; k < 3; k += 1) { setGenHp('edelgard', 0.5); r = await C.Rouge2('/act', { action: 'heal', target: 'g:edelgard' }); lordOk = lordOk && r.s === 200; }
    check('un seigneur se soigne sans limite', lordOk, JSON.stringify(r.d.error));
    run("UPDATE generals SET move_turn = -1 WHERE gid = 'edelgard'"); setGenHp('edelgard', 1);
    set('Rouge2', 'UPDATE characters SET xp = 0 WHERE user_id = ?');
    run("UPDATE generals SET territory = 'aegir', move_turn = -1 WHERE gid = 'ferdinand'"); setGenHp('ferdinand', 1);

    console.log('# Fioles (supprimées : les vulnéraires les remplacent)');
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg' WHERE user_id = ?"); setHp('Rouge1', 0.2);
    r = await C.Rouge1('/act', { action: 'vial' });
    check('plus de fiole', r.s === 400 && r.d.error === 'invalid_action' && !('vial' in (r.d.player?.hp || (await C.Rouge1('/map')).d.player.hp)), JSON.stringify([r.s, r.d.error]));

    console.log('# Généraux');
    resetMap();
    setGenHp('ferdinand', 1);
    battle('rowe', 'rouge', 'bleue', [], -1000, [['ferdinand', 'attack']]);
    await C.Rouge1('/map');
    check('un général vainqueur perd aussi des PV (Ferdinand, Paladin : 5 - 2)', near(genHp('ferdinand').hp, 1 - 3 / fMax), JSON.stringify(genHp('ferdinand')));
    resetMap();
    // Seul attaquant, il tomberait en gagnant : victoire à la Pyrrhus, le territoire n'est pas conquis.
    run("UPDATE generals SET territory = 'rowe', status = 'alive' WHERE gid = 'ferdinand'"); setGenHp('ferdinand', 3 / fMax);
    battle('rowe', 'rouge', 'bleue', [], -1000, [['ferdinand', 'attack']]);
    await C.Rouge1('/map');
    check('seul attaquant à bout de forces : victoire à la Pyrrhus, Rowe reste aux Lions', row("SELECT faction FROM territories WHERE id = 'rowe'").faction === 'bleue' && (await C.Rouge1('/journal')).d.events.some((e) => e.type === 'pyrrhic' && e.params.territory === 'rowe'));
    check('… et Ferdinand est vaincu', genHp('ferdinand').status !== 'alive', JSON.stringify(genHp('ferdinand')));
    // Avec un joueur attaquant encore debout, la conquête tient et le général meurt d'épuisement.
    resetMap();
    run("UPDATE generals SET territory = 'rowe', status = 'alive' WHERE gid = 'ferdinand'"); setGenHp('ferdinand', 3 / fMax);
    set('Rouge1', "UPDATE player_state SET territory = 'rowe', status = 'alive' WHERE user_id = ?"); setHp('Rouge1', 1);
    battle('rowe', 'rouge', 'bleue', [['Rouge1', 'attack', 'rouge']], -1000, [['ferdinand', 'attack']]);
    await C.Rouge1('/map');
    check('à 0 PV, un général meurt d\'épuisement (la conquête tient grâce à Rouge1)', genHp('ferdinand').status === 'dead' && row("SELECT faction FROM territories WHERE id = 'rowe'").faction === 'rouge', JSON.stringify(genHp('ferdinand')));
    check('journal : mort d\'épuisement', (await C.Rouge1('/journal')).d.events.some((e) => e.type === 'general_exhausted' && e.params.general === 'ferdinand'));
    resetMap();
    const eMax = maxOf(genClass('edelgard'));
    setGenHp('edelgard', 1 / eMax);
    battle('rowe', 'rouge', 'bleue', [], -1000, [['edelgard', 'attack']]);
    await C.Rouge1('/map');
    check('un seigneur reste debout à 1 PV', genHp('edelgard').status === 'alive' && near(genHp('edelgard').hp, 1 / eMax), JSON.stringify(genHp('edelgard')));
    pr = await C.Rouge1('/profile?general=edelgard');
    check('profil d\'un général : PV et malus', pr.d.hp && pr.d.hp.hp === 1 && pr.d.mods.some((x) => x.type === 'hpLow'), JSON.stringify([pr.d.hp]));
    setGenHp('edelgard', 1);
    // Linhardt (Évêque) soigne un allié blessé sur son territoire.
    resetMap();
    const lin = row("SELECT territory FROM generals WHERE gid = 'linhardt'").territory;
    set('Rouge1', "UPDATE player_state SET territory = ?, status = 'alive' WHERE user_id = ?", lin); setHp('Rouge1', 0.3);
    run("UPDATE generals SET actions = 4, move_turn = -1 WHERE gid = 'linhardt'");
    await C.Rouge1('/map');
    check('un général soigneur soigne un allié blessé sur place', hpOf('Rouge1') >= 0.3 + HP.heal.bishop / 30 - 0.002, String(hpOf('Rouge1') * 30));

    console.log('# Effets de classe sur les PV');
    const setClass = (n, path) => set(n, 'UPDATE characters SET class = ?, class_path = ? WHERE user_id = ?', path.at(-1), JSON.stringify(path));
    const fight = async (attackers, defenders, hp = 0.5) => {
      resetMap();
      for (const n of [...attackers, ...defenders]) { set(n, "UPDATE player_state SET territory = 'rowe', status = 'alive' WHERE user_id = ?"); setHp(n, hp); }
      battle('rowe', 'rouge', 'bleue', [...attackers.map((n) => [n, 'attack', 'rouge']), ...defenders.map((n) => [n, 'defense', 'bleue'])], -1000);
      await C.Rouge1('/map');
    };
    // Paladin : lui et ses alliés du même côté perdent 2 PV de moins.
    setClass('Rouge1', ['soldier', 'cavalier', 'paladin']);
    setClass('Rouge2', ['monk']);
    await fight(['Rouge1', 'Rouge2'], []);
    check('Paladin : il perd 5 - 2 = 3 PV', near(hpOf('Rouge1'), 0.5 - 3 / maxOf('paladin')), String(hpOf('Rouge1') * maxOf('paladin')));
    check('Paladin : son allié aussi (3 PV)', near(hpOf('Rouge2'), 0.5 - 3 / maxOf('monk')), String(hpOf('Rouge2') * maxOf('monk')));
    // Guerrier : +2 PV après une victoire (5 perdus, 2 regagnés).
    setClass('Rouge1', ['fighter', 'warrior']);
    await fight(['Rouge1'], []);
    check('Guerrier : regagne 1 PV après la victoire', near(hpOf('Rouge1'), 0.5 - 4 / maxOf('warrior')), String(hpOf('Rouge1') * maxOf('warrior')));
    // Archer d'élite : les ennemis vaincus perdent 3 PV de plus.
    setClass('Rouge1', ['soldier', 'archer', 'sniper']);
    await fight(['Rouge1'], ['Bleu1'], 1);
    check('Archer d\'élite : le défenseur vaincu perd 16 + 3 PV', near(hpOf('Bleu1'), 1 - 19 / 30), String(hpOf('Bleu1') * 30));
    // Baladin : vol de vie, 4 PV par ennemi (un défenseur ici).
    setClass('Rouge1', ['myrmidon', 'thief', 'assassin', 'trickster']);
    await fight(['Rouge1'], ['Bleu1']);
    check('Baladin : perd 5, regagne 4', near(hpOf('Rouge1'), 0.5 - 1 / maxOf('trickster')), String(hpOf('Rouge1') * maxOf('trickster')));
    // Bretteur : sans esquive (tirage défavorable), la perte normale.
    setClass('Rouge1', ['myrmidon', 'mercenary', 'swordsmaster']);
    await fight(['Rouge1'], []);
    check('Bretteur sans esquive : perte normale', near(hpOf('Rouge1'), 0.5 - 5 / maxOf('swordsmaster')), String(hpOf('Rouge1') * maxOf('swordsmaster')));
    await stop();
    await start({ HP_ON: '1', TEST_HP_ROLL: '0', HP_PER_LEVEL: '1' });
    set('Rouge1', 'UPDATE characters SET xp = 0 WHERE user_id = ?');
    await fight(['Rouge1'], []);
    check('Bretteur : esquive, aucun PV perdu', near(hpOf('Rouge1'), 0.5), String(hpOf('Rouge1') * maxOf('swordsmaster')));
    // +1 PV max par niveau de renommée.
    set('Rouge1', 'UPDATE characters SET xp = 400 WHERE user_id = ?');
    m = (await C.Rouge1('/me')).d;
    check('+1 PV max par niveau de renommée', m.character.renown.level > 0 && m.player.hp.max === maxOf('swordsmaster') + m.character.renown.level, JSON.stringify([m.character.renown.level, m.player.hp]));
    // Monter de niveau donne aussi +1 PV actuel (un joueur à pleine santé le reste).
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive', actions = 8, actions_at = ?, hp_pts = 10 WHERE user_id = ?", Date.now());
    set('Rouge1', 'UPDATE characters SET xp = 462 WHERE user_id = ?');
    const lv0 = (await C.Rouge1('/me')).d.character.renown.level;
    r = await C.Rouge1('/act', { action: 'gather' });
    check('niveau gagné : +1 PV actuel', r.s === 200 && r.d.character.renown.level === lv0 + 1 && hpPts('Rouge1') === 11, JSON.stringify([lv0, r.d.character?.renown?.level, hpPts('Rouge1')]));

    console.log('# PV entiers');
    // Sans Moine dans l'arbre de classes, un soin est divisé par deux, arrondi au-dessus : Mend 10 → 5 (Danseur, bâton en secondaire).
    setClass('Rouge2', ['myrmidon', 'mercenary', 'swordsmaster', 'dancer']);
    run('INSERT INTO weapons_owned (user_id, weapon, uses) VALUES (?, ?, ?)', uid('Rouge2'), 'mend', 3);
    m = (await C.Rouge2('/me')).d;
    check('Danseur : Mend 10 / 2 = 5', m.player.hp.heal === 5, JSON.stringify(m.player.hp));
    set('Rouge2', "UPDATE player_state SET territory = 'hresvelg', status = 'alive', actions = 8, actions_at = ? WHERE user_id = ?", Date.now());
    set('Rouge1', "UPDATE player_state SET territory = 'hresvelg', status = 'alive', hp_pts = 10 WHERE user_id = ?");
    r = await C.Rouge2('/act', { action: 'heal', target: 'Rouge1' });
    check('Danseur : +5 PV entiers sur un allié', r.s === 200 && hpPts('Rouge1') === 15, JSON.stringify([r.d.error, hpPts('Rouge1')]));
    set('Rouge2', 'UPDATE player_state SET hp_pts = 15 WHERE user_id = ?');
    check('les PV stockés sont toujours entiers', withDb((d) => d.prepare('SELECT COUNT(*) AS n FROM player_state WHERE hp_pts IS NOT NULL AND hp_pts != CAST(hp_pts AS INTEGER)').get().n) === 0);
    // Changer de classe garde les points (plafonnés au nouveau maximum).
    setClass('Rouge2', ['monk']);
    m = (await C.Rouge2('/me')).d;
    check('changer de classe garde les points', m.player.hp.hp === 15 && m.player.hp.max === maxOf('monk'), JSON.stringify(m.player.hp));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
