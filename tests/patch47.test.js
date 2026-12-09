'use strict';
// Patch 4.7 : choix de faction en début de campagne et bonus, Plume de hibou, tomes légendaires (Fimbulvetr), récompenses de place,
// titres, territoire conquis intouchable, généraux « Fired up! ».
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3151;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0',
      TEST_MOVE_ROLL: '0.999', ITEM_GIFT_MS: '0', TREASURE_MS: '0', TEST_NO_WEAPONS: '0', CONQUEST_SHIELD_MS: '600000', TEST_PERK: 'weapon:fimbulvetr', ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
const restart = async (env) => { server.kill(); await new Promise((r) => setTimeout(r, 500)); await start(env); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withDb = (fn) => { const d = new DatabaseSync(path.join(dataDir, 'conquete.db')); d.exec('PRAGMA busy_timeout = 5000'); try { return fn(d); } finally { d.close(); } };
const run = (sql, ...a) => withDb((d) => d.prepare(sql).run(...a));
const row = (sql, ...a) => withDb((d) => d.prepare(sql).get(...a));
const rows = (sql, ...a) => withDb((d) => d.prepare(sql).all(...a));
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
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const setPoints = (pts) => withDb((d) => { d.exec('DELETE FROM faction_points'); for (const [f, n] of Object.entries(pts)) d.prepare('INSERT INTO faction_points (faction, points) VALUES (?, ?)').run(f, n); });
const place = (n, T, actions = 8) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = ?, actions_at = ? WHERE user_id = ?", T, actions, Date.now(), uid(n));
const me = async (n) => (await C[n]('/me')).d;
const CAP = { ...GAME.campaign.homeBases, ...GAME.campaign.capitals };
const ANNEX = new Set((GAME.map?.territories || []).filter((t) => t.annex).map((t) => t.id));
function battle(territory, attacker, defender, contribs, endsIn = 1500) {
  return withDb((d) => {
    const now = Date.now();
    const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid(), territory, attacker, defender, now, now + endsIn).lastInsertRowid);
    for (const [n, side, faction, power] of contribs) d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'action', 0)").run(id, territory, uid(n), faction, side, power ?? 1, now);
    return id;
  });
}

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Jaune1', 'jaune');
    const map0 = (await C.Rouge1('/map')).d;
    const owned = (f) => map0.territories.filter((t) => t.faction === f && !ANNEX.has(t.id) && t.id !== CAP[f] && !GAME.generals.roster.some((g) => g.home === t.id)).map((t) => t.id);
    let r;

    console.log('# Choix de faction : places aux points cumulés');
    setPoints({ rouge: 900, bleue: 700, jaune: 500, violette: 100 });
    let fp = (await me('Rouge1')).player.factionPick;
    const tier = (f) => { const o = fp?.options?.find((x) => x.faction === f); return o ? o.tier : 'x'; };
    check('fenêtre ouverte en début de campagne', fp?.open === true && fp.canSwitch === true && fp.until > Date.now(), JSON.stringify(fp));
    check('1re : rien, 2e : Faible, 3e : Fort, 4e : Légendaire', tier('rouge') === null && tier('bleue') === 'weak' && tier('jaune') === 'strong' && tier('violette') === 'legendary', JSON.stringify(fp?.options));
    const vio = fp.options.find((o) => o.faction === 'violette');
    check('or et renommée selon le palier', vio.gold === GAME.campaign.factionChange.gold.legendary && vio.xp === GAME.campaign.factionChange.xp.legendary, JSON.stringify(vio));

    console.log('# Rejoindre une autre faction');
    const g0 = (await me('Rouge1')).character.gold;
    r = await C.Rouge1('/faction/pick', { faction: 'violette' });
    const ch1 = row('SELECT faction FROM characters WHERE user_id = ?', uid('Rouge1'));
    const st1 = row('SELECT territory FROM player_state WHERE user_id = ?', uid('Rouge1'));
    check('Rouge1 rejoint les violets, à leur capitale', r.s === 200 && r.d.picked.switched && ch1.faction === 'violette' && st1.territory === CAP.violette, JSON.stringify([r.d.error, ch1, st1]));
    check('bonus Légendaire : or, renommée et Fimbulvetr', r.d.picked?.reward?.tier === 'legendary' && r.d.picked.reward.weapon === 'fimbulvetr' && (await me('Rouge1')).character.gold >= g0 + 1000, JSON.stringify(r.d.picked));
    const perkRow = row('SELECT id, campaign_id, perk FROM weapons_owned WHERE user_id = ? AND weapon = ?', uid('Rouge1'), 'fimbulvetr');
    check('Fimbulvetr est un objet de campagne (temporaire)', perkRow && perkRow.perk === 1 && perkRow.campaign_id === cid(), JSON.stringify(perkRow));
    const arm = (await C.Rouge1('/inventory')).d.armory;
    check('tome légendaire maniable par un Soldat', arm.weapons.some((w) => w.weapon === 'fimbulvetr' && w.usable && w.perk), JSON.stringify(arm.weapons.filter((w) => w.weapon === 'fimbulvetr')));
    r = await C.Rouge1('/faction/pick', { faction: 'jaune' });
    check('un seul choix par campagne', r.s === 409 && r.d.error === 'pick_done', JSON.stringify(r.d));
    fp = (await me('Rouge1')).player.factionPick;
    check('le bonus reste affiché', fp?.done === true && fp.reward?.weapon === 'fimbulvetr', JSON.stringify(fp));
    const jr = rows("SELECT type FROM world_events WHERE type = 'faction_switch'");
    check('le journal annonce le changement de camp', jr.length === 1, JSON.stringify(jr));

    console.log('# Après avoir marqué des points : seulement rester');
    run('INSERT INTO campaign_scores (campaign_id, user_id, score) VALUES (?, ?, 10) ON CONFLICT DO UPDATE SET score = 10', cid(), uid('Bleu1'));
    fp = (await me('Bleu1')).player.factionPick;
    check('canSwitch faux', fp.canSwitch === false, JSON.stringify(fp));
    r = await C.Bleu1('/faction/pick', { faction: 'jaune' });
    check('changer : refusé', r.s === 409 && r.d.error === 'pick_scored', JSON.stringify(r.d));
    r = await C.Bleu1('/faction/pick', { faction: 'bleue' });
    check('rester chez les bleus : bonus Faible', r.s === 200 && !r.d.picked.switched && r.d.picked.reward?.tier === 'weak', JSON.stringify(r.d));

    console.log('# Buff de campagne');
    await restart({ TEST_PERK: 'buff:vigor' });
    const max0 = (await me('Jaune1')).player.maxActions;
    r = await C.Jaune1('/faction/pick', { faction: 'jaune' });
    const p1 = await me('Jaune1');
    check('rester chez les jaunes : buff Fort (Vigueur, +1 action)', r.s === 200 && r.d.picked.reward?.buff === 'vigor' && p1.player.maxActions === max0 + 1, JSON.stringify([r.d.error, r.d.picked, max0, p1.player.maxActions]));
    const ms = (await C.Jaune1('/profile?pseudo=Jaune1')).d.mods || [];
    check('le buff apparaît dans les effets', ms.some((m) => m.type === 'perkBuff' && m.buff === 'vigor'), JSON.stringify(ms.map((m) => m.type)));

    console.log('# Fenêtre fermée');
    run("UPDATE campaigns SET started_at = ? WHERE ended_at IS NULL", new Date(Date.now() - 25 * 3_600_000).toISOString());
    r = await C.Rouge2('/faction/pick', { faction: 'jaune' });
    check('après 24 h : refusé', r.s === 409 && r.d.error === 'pick_closed', JSON.stringify(r.d));
    check('plus de choix proposé', !(await me('Rouge2')).player.factionPick, '');
    run("UPDATE campaigns SET started_at = ? WHERE ended_at IS NULL", new Date().toISOString());

    console.log('# Plume de hibou');
    r = await C.Rouge1('/item/use', { item: 'owl-feather', target: String(perkRow.id) });
    check('sans plume : refusé', r.s === 409 && r.d.error === 'no_item', JSON.stringify(r.d));
    run("INSERT INTO inventory (user_id, item, qty) VALUES (?, 'owl-feather', 1)", uid('Rouge1'));
    const inv = (await C.Rouge1('/inventory')).d;
    check('la plume propose Fimbulvetr', (inv.targets['owl-feather'] || []).some((x) => x.weapon === 'fimbulvetr'), JSON.stringify(inv.targets['owl-feather']));
    r = await C.Rouge1('/item/use', { item: 'owl-feather', target: '999999' });
    check('cible invalide : refusé', r.s === 409 && r.d.error === 'feather_target', JSON.stringify(r.d));
    r = await C.Rouge1('/item/use', { item: 'owl-feather', target: String(perkRow.id) });
    const kept = row('SELECT campaign_id, perk FROM weapons_owned WHERE id = ?', perkRow.id);
    check('Fimbulvetr devient permanent', r.s === 200 && r.d.used?.kept === 'fimbulvetr' && kept.campaign_id === null && kept.perk === null, JSON.stringify([r.d.error, kept]));
    check('la plume est consommée', !row("SELECT qty FROM inventory WHERE user_id = ? AND item = 'owl-feather' AND qty > 0", uid('Rouge1')));

    console.log('# Fimbulvetr : réserve divisée par 2 jusqu\'à la capitale');
    r = await C.Rouge1('/equip', { id: perkRow.id });
    check('Fimbulvetr équipé', r.s === 200, JSON.stringify(r.d.error));
    const vT = owned('jaune')[0];
    place('Rouge1', vT); place('Bleu1', vT);
    const maxB = (await me('Bleu1')).player.maxActions;
    battle(vT, 'bleue', 'jaune', [['Bleu1', 'attack', 'bleue', 1], ['Rouge1', 'defense', 'jaune', 1]]);
    await sleep(2300);
    await C.Rouge1('/map');
    const pB = (await me('Bleu1')).player;
    check('Bleu1 gelé : réserve divisée par 2', pB.frozen === true && pB.maxActions === Math.ceil(maxB / 2) && pB.actions <= pB.maxActions, JSON.stringify([maxB, pB.maxActions, pB.actions, pB.frozen]));
    place('Bleu1', CAP.bleue, 0);
    const pB2 = (await me('Bleu1')).player;
    check('de retour à la capitale : dégelé', pB2.frozen === false && pB2.maxActions === maxB, JSON.stringify([pB2.maxActions, pB2.frozen]));

    console.log('# Territoire conquis : intouchable 2 h');
    const bT = owned('bleue')[0];
    place('Rouge2', bT);
    battle(bT, 'rouge', 'bleue', [['Rouge2', 'attack', 'rouge', 500]]);
    await sleep(2300);
    const m2 = (await C.Rouge2('/map')).d;
    const tr = m2.territories.find((t) => t.id === bT);
    check('conquis par les rouges, intouchable', tr.faction === 'rouge' && tr.untouchableUntil > Date.now() + 500_000, JSON.stringify([tr.faction, tr.untouchableUntil]));

    console.log('# Fired up!');
    run('UPDATE characters SET xp = 400000 WHERE user_id = ?', uid('Rouge2'));
    const main = map0.territories.filter((t) => !ANNEX.has(t.id)).map((t) => t.id);
    withDb((d) => { for (const T of main) if (![CAP.bleue, CAP.jaune, CAP.violette].includes(T)) d.prepare("UPDATE territories SET faction = 'rouge' WHERE id = ?").run(T); });
    await restart({ TEST_PERK: 'weapon:fimbulvetr' });
    const gens = rows("SELECT gid, faction FROM generals WHERE status = 'alive'");
    const fired = {};
    for (const g of gens) { const p = (await C.Rouge1('/profile?general=' + g.gid)).d; fired[g.gid] = { f: g.faction, up: !!p.firedUp, lvl: p.level }; }
    const bleuUp = Object.values(fired).some((x) => x.f === 'bleue' && x.up);
    const rougeUp = Object.values(fired).some((x) => x.f === 'rouge' && x.up);
    check('un général bleu (faction en difficulté) est Fired up!', bleuUp, JSON.stringify(Object.entries(fired).filter(([, x]) => x.f === 'bleue')));
    check('aucun général rouge (faction dominante) ne l\'est', !rougeUp, JSON.stringify(Object.entries(fired).filter(([, x]) => x.f === 'rouge' && x.up)));

    console.log('# Fin de campagne : récompenses de place');
    for (const n of ['Rouge2', 'Bleu1', 'Jaune1', 'Rouge1']) run('INSERT INTO campaign_scores (campaign_id, user_id, score) VALUES (?, ?, 20) ON CONFLICT DO UPDATE SET score = 20', cid(), uid(n));
    const gold = (n) => row('SELECT gold FROM characters WHERE user_id = ?', uid(n)).gold;
    const goldR = gold('Rouge2');
    const bleuPerk = row('SELECT id FROM weapons_owned WHERE user_id = ? AND perk = 1', uid('Bleu1'));
    run("UPDATE territories SET faction = 'rouge'");
    await C.Rouge2('/map');
    await sleep(300);
    const dist = (n) => rows('SELECT distinction FROM distinctions WHERE user_id = ?', uid(n)).map((x) => x.distinction);
    const feathers = (n) => row("SELECT qty FROM inventory WHERE user_id = ? AND item = 'owl-feather'", uid(n))?.qty || 0;
    check('1re (rouges) : Couronne de campagne, +1 500 or, pas de plume', dist('Rouge2').includes('campaign_first') && gold('Rouge2') >= goldR + 1500 && feathers('Rouge2') === 0, JSON.stringify([dist('Rouge2'), gold('Rouge2') - goldR, feathers('Rouge2')]));
    const losers = ['Bleu1', 'Jaune1', 'Rouge1'];
    const d2 = losers.filter((n) => dist(n).includes('campaign_second')).length;
    const d3 = losers.filter((n) => dist(n).includes('campaign_third')).length;
    check('2e et 3e : une distinction chacune ; les trois autres ont une plume', d2 === 1 && d3 === 1 && losers.every((n) => feathers(n) === 1), JSON.stringify(losers.map((n) => [n, dist(n), feathers(n)])));
    check('titre : la distinction la plus récente', row('SELECT title FROM characters WHERE user_id = ?', uid('Rouge2')).title === 'campaign_first');
    check('nouvelle campagne : objet de bonus non gardé repris, objet gardé conservé', !row('SELECT id FROM weapons_owned WHERE id = ?', bleuPerk?.id ?? -1) && !!row('SELECT id FROM weapons_owned WHERE id = ?', perkRow.id), JSON.stringify([bleuPerk]));
    fp = (await me('Rouge1')).player.factionPick;
    check('nouvelle campagne : nouveau choix de faction', fp?.open === true, JSON.stringify(fp));

    console.log('# Titres');
    r = await C.Rouge2('/title', { title: 'veteran' });
    check('titre non gagné : refusé', r.s === 400 && r.d.error === 'invalid_title', JSON.stringify(r.d));
    r = await C.Rouge2('/title', { title: '' });
    check('aucun titre', r.s === 200 && row('SELECT title FROM characters WHERE user_id = ?', uid('Rouge2')).title === null);
    r = await C.Rouge2('/title', { title: 'campaign_first' });
    const prof = (await C.Bleu1('/profile?pseudo=Rouge2')).d;
    check('titre choisi, visible sur le profil', r.s === 200 && prof.title === 'campaign_first', JSON.stringify([r.d.error, prof.title]));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
    process.exit(failures ? 1 : 0);
  }
})();
