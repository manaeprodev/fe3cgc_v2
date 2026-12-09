'use strict';
// Inventaire, boutique, objets (Vulnéraire, Concoction, Adrenaline Rush, Fog in a bottle) et ravitaillement des factions en perdition.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3134;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const ANNEX = new Set(GAME.campaign.annex);
const IT = GAME.items;
const item = (id) => IT.list.find((x) => x.id === id);
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999', TEST_MOVE_ROLL: '0.999', HP_ON: '1', ITEM_GIFT_MS: '0', ...env },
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
const gold = (n) => row('SELECT gold FROM characters WHERE user_id = ?', uid(n)).gold;
const qty = (n, it) => row('SELECT qty FROM inventory WHERE user_id = ? AND item = ?', uid(n), it)?.qty || 0;
const give = (n, it, q) => run('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, ?) ON CONFLICT (user_id, item) DO UPDATE SET qty = excluded.qty', uid(n), it, q);
const place = (n, at) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL WHERE user_id = ?", at, Date.now(), uid(n));
const terrOf = (map, id) => map.territories.find((t) => t.id === id);
const notes = async (n) => (await C[n]('/notifications')).d.notifications;

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge');
    await mk('Bleu1', 'bleue'); await mk('Bleu2', 'bleue');
    await mk('Jaune1', 'jaune');

    console.log('# Boutique');
    let r = await C.Rouge1('/inventory');
    check('inventaire vide, boutique : Vulnéraire 500, Concoction 850, Antidote 975, Pansement 150', r.s === 200 && r.d.items.length === 0 && r.d.shop.map((x) => `${x.id}:${x.price}`).join(',') === 'vulnerary:500,concoction:850,antidote:975,bandage:150', JSON.stringify(r.d));
    run('UPDATE characters SET gold = 1400 WHERE user_id = ?', uid('Rouge1'));
    r = await C.Rouge1('/shop/buy', { item: 'concoction' });
    check('achat d\'une Concoction : -850 or, dans l\'inventaire', r.s === 200 && gold('Rouge1') === 550 && qty('Rouge1', 'concoction') === 1 && r.d.items.some((x) => x.id === 'concoction' && x.qty === 1), JSON.stringify([r.s, r.d.error, gold('Rouge1')]));
    r = await C.Rouge1('/shop/buy', { item: 'concoction' });
    check('pas assez d\'or : refusé', r.s === 409 && r.d.error === 'not_enough_gold' && gold('Rouge1') === 550);
    r = await C.Rouge1('/shop/buy', { item: 'fog' });
    check('le brouillard ne se vend pas', r.s === 400 && r.d.error === 'invalid_item');
    // Engagé dans une bataille (action en cours sur place) : boutique fermée.
    run('UPDATE characters SET gold = 5000 WHERE user_id = ?', uid('Rouge2'));
    const cbT = MAP.territories.find((t) => t.faction === 'bleue' && !ANNEX.has(t.id) && !GAME.generals.roster.some((g) => g.home === t.id)).id;
    place('Rouge2', cbT);
    const cbB = withDb((d) => {
      const cid = d.prepare('SELECT id FROM campaigns WHERE ended_at IS NULL').get().id;
      const now = Date.now();
      const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid, cbT, 'rouge', 'bleue', now, now + 3_600_000).lastInsertRowid);
      d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, 'rouge', 'attack', 1, ?, NULL, 'action', 0)").run(id, cbT, uid('Rouge2'), now);
      return id;
    });
    r = await C.Rouge2('/inventory');
    check('en pleine bataille : la boutique est marquée fermée', r.s === 200 && r.d.shop.length > 0 && r.d.shop.every((x) => x.locked === 'in_combat'), JSON.stringify(r.d.shop?.[0]));
    r = await C.Rouge2('/shop/buy', { item: 'vulnerary' });
    check('… et l\'achat est refusé', r.s === 409 && r.d.error === 'in_combat' && gold('Rouge2') === 5000, JSON.stringify([r.s, r.d.error]));
    const cbW = Number(run("INSERT INTO weapons_owned (user_id, weapon, uses) VALUES (?, 'steel-sword', 3)", uid('Rouge2')).lastInsertRowid);
    r = await C.Rouge2('/inventory');
    check("en pleine bataille : l'armurerie le signale", r.s === 200 && r.d.armory?.inCombat === true, JSON.stringify([r.s, r.d.armory?.inCombat]));
    r = await C.Rouge2('/equip', { id: cbW });
    check("… changer d'arme est refusé", r.s === 409 && r.d.error === 'in_combat_equip', JSON.stringify([r.s, r.d.error]));
    r = await C.Rouge2('/weapon/repair', { id: cbW });
    check('… réparer est refusé', r.s === 409 && r.d.error === 'in_combat_repair' && gold('Rouge2') === 5000, JSON.stringify([r.s, r.d.error]));
    const cbCls = withDb((d) => d.prepare('SELECT class FROM characters WHERE user_id = ?').get(uid('Rouge2')).class) === 'fighter' ? 'myrmidon' : 'fighter';
    r = await C.Rouge2('/class', { class: cbCls });
    check('… changer de classe est refusé', r.s === 409 && r.d.error === 'in_combat_class', JSON.stringify([r.s, r.d.error]));
    run('DELETE FROM contributions WHERE battle_id = ?', cbB);
    run('DELETE FROM battles WHERE id = ?', cbB);
    r = await C.Rouge2('/shop/buy', { item: 'vulnerary' });
    check('hors bataille : l\'achat repasse', r.s === 200 && gold('Rouge2') === 4500, JSON.stringify([r.s, r.d.error]));
    r = await C.Rouge2('/equip', { id: cbW });
    check("hors bataille : plus de blocage combat à l'équipement", r.d.error !== 'in_combat_equip', JSON.stringify([r.s, r.d.error]));

    console.log('# Soins');
    place('Rouge1', 'gerth'); // pas de général soigneur ici (ils soignent les alliés blessés)
    r = await C.Rouge1('/item/use', { item: 'concoction' });
    check('pleine santé : refusé, l\'objet reste', r.s === 409 && r.d.error === 'hp_full' && qty('Rouge1', 'concoction') === 1);
    await C.Rouge1('/map'); // rattrapage de la régénération horaire (tick) avant de mesurer
    run('UPDATE player_state SET hp_pts = 5 WHERE user_id = ?', uid('Rouge1'));
    r = await C.Rouge1('/item/use', { item: 'concoction' });
    check(`Concoction : +${item('concoction').hp} PV, consommée, sans action`, r.s === 200 && r.d.used.hp === 20 && row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid('Rouge1')).hp_pts === 25 && qty('Rouge1', 'concoction') === 0 && r.d.player.actions === 8, JSON.stringify([r.d.error, r.d.used, r.d.player?.actions]));
    give('Rouge1', 'vulnerary', 1);
    run('UPDATE player_state SET hp_pts = 5 WHERE user_id = ?', uid('Rouge1'));
    r = await C.Rouge1('/item/use', { item: 'vulnerary' });
    check(`Vulnéraire : +${item('vulnerary').hp} PV`, r.s === 200 && r.d.used.hp === 10, JSON.stringify(r.d.used));
    r = await C.Rouge1('/item/use', { item: 'vulnerary' });
    check('plus d\'objet : refusé', r.s === 409 && r.d.error === 'no_item');

    console.log('# Adrenaline Rush');
    give('Rouge1', 'adrenaline', 2);
    r = await C.Rouge1('/item/use', { item: 'adrenaline' });
    check('sans bataille sur place : refusé', r.s === 409 && r.d.error === 'item_no_battle' && qty('Rouge1', 'adrenaline') === 2);
    const land = MAP.territories.find((t) => t.faction === 'bleue' && !ANNEX.has(t.id) && !GAME.generals.roster.some((g) => g.home === t.id)).id;
    place('Rouge1', land);
    let bid = withDb((d) => {
      const cid = d.prepare('SELECT id FROM campaigns WHERE ended_at IS NULL').get().id;
      const now = Date.now();
      return Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid, land, 'rouge', 'bleue', now, now + 3_600_000).lastInsertRowid);
    });
    const t0 = Date.now();
    r = await C.Rouge1('/item/use', { item: 'adrenaline' });
    const ends = row('SELECT ends_at FROM battles WHERE id = ?', bid).ends_at;
    check('la bataille se termine dans 1 minute de jeu (TURN 2 s : 0,2 s)', r.s === 200 && ends - t0 < 1500 && ends >= t0, JSON.stringify([r.d.error, ends - t0]));
    check('journal de l\'Adrenaline Rush', !!row("SELECT 1 FROM world_events WHERE type = 'adrenaline'"));
    r = await C.Rouge1('/item/use', { item: 'adrenaline' });
    check('déjà à moins d\'une minute : refusé', r.s === 409 && (r.d.error === 'item_too_late' || r.d.error === 'item_no_battle'), JSON.stringify(r.d.error));
    await sleep(1500);
    await C.Rouge1('/map');
    check('la bataille est résolue', !!row('SELECT resolved_at FROM battles WHERE id = ?', bid)?.resolved_at);
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM world_events');

    console.log('# Fog in a bottle');
    place('Rouge1', land); place('Rouge2', 'hresvelg'); place('Bleu1', 'blaiddyd'); place('Bleu2', land);
    give('Rouge1', 'fog', 1); give('Bleu2', 'fog', 1);
    r = await C.Rouge1('/item/use', { item: 'fog' });
    check('brouillard posé (une heure, pas de bataille)', r.s === 200 && r.d.used.fog === land && r.d.used.until > Date.now(), JSON.stringify([r.d.error, r.d.used]));
    r = await C.Bleu2('/item/use', { item: 'fog' });
    check('une autre faction ne peut pas le remplacer', r.s === 409 && r.d.error === 'item_fog_taken' && qty('Bleu2', 'fog') === 1);
    let map = (await C.Bleu1('/map')).d;
    let tr = terrOf(map, land);
    check('ennemi au loin : territoire voilé, sans détails', tr.fog?.hidden === true && tr.occupants.length === 0 && tr.battle === null && Object.keys(tr.players).length === 0, JSON.stringify(tr));
    map = (await C.Bleu2('/map')).d;
    tr = terrOf(map, land);
    check('ennemi sur place : il voit tout (brouillard léger)', tr.fog && !tr.fog.hidden && tr.occupants.some((o) => o.pseudo === 'Rouge1'));
    map = (await C.Rouge2('/map')).d;
    tr = terrOf(map, land);
    check('allié au loin : brouillard léger, détails visibles, minuteur', tr.fog && tr.fog.hidden === false && tr.fog.until > Date.now() && tr.occupants.some((o) => o.pseudo === 'Rouge1'));
    // Attaque sous le brouillard : les ennemis au loin ne sont pas prévenus, ceux sur place oui.
    r = await C.Rouge1('/act', { action: 'attack' });
    check('attaque lancée sous le brouillard', r.s === 200, JSON.stringify(r.d.error));
    check('Bleu1 (au loin) n\'est pas prévenu', !(await notes('Bleu1')).some((n) => n.type === 'territory_attacked' && n.params.territory === land));
    check('Bleu2 (sur place) est prévenu', (await notes('Bleu2')).some((n) => n.type === 'territory_attacked' && n.params.territory === land));
    check('journal : la bataille est cachée à Bleu1, visible pour Rouge2', !(await C.Bleu1('/journal')).d.events.some((e) => e.params.territory === land) && (await C.Rouge2('/journal')).d.events.some((e) => e.type === 'battle_started' && e.params.territory === land));
    // Fin du brouillard (heure écoulée) : tout redevient visible.
    run('UPDATE fogs SET until = ? WHERE territory = ?', Date.now() - 1, land);
    map = (await C.Bleu1('/map')).d;
    check('brouillard dissipé : de nouveau visible', !terrOf(map, land).fog && !!terrOf(map, land).battle);
    // Brouillard posé pendant une bataille : il dure jusqu'à sa fin.
    give('Rouge1', 'fog', 1);
    r = await C.Rouge1('/item/use', { item: 'fog' });
    check('pendant une bataille : jusqu\'à la fin de la bataille', r.s === 200 && r.d.used.battle === true && r.d.used.until === null, JSON.stringify(r.d.used));
    run('UPDATE battles SET resolved_at = ? WHERE territory = ?', Date.now(), land);
    map = (await C.Bleu1('/map')).d;
    check('bataille terminée : brouillard levé', !terrOf(map, land).fog);
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM fogs');

    console.log('# Ravitaillement des factions en perdition');
    withDb((d) => { const up = d.prepare("UPDATE territories SET faction = 'bleue' WHERE id = ?"); let k = 0; for (const t of MAP.territories) if (t.faction === 'jaune' && !ANNEX.has(t.id)) { if (k >= 3) up.run(t.id); k += 1; } });
    await restart({ ITEM_GIFT_MS: '1500', TEST_ITEM_ROLL: '0' });
    await C.Jaune1('/map');
    await sleep(1700);
    await C.Jaune1('/map');
    const inv = (await C.Jaune1('/inventory')).d.items;
    check('les Cerfs (en perdition) reçoivent un objet', inv.some((x) => x.id === 'vulnerary' && x.qty >= 1), JSON.stringify(inv));
    check('… avec une notification', (await notes('Jaune1')).some((n) => n.type === 'item_gift' && n.params.item === 'vulnerary'));
    check('les Lions (en tête) ne reçoivent rien', (await C.Bleu1('/inventory')).d.items.length === 0);

    console.log('# Overdrive : moitié prix pour les factions en Overdrive+');
    await restart({ ITEM_GIFT_MS: '0', TEST_END_AT: String(Date.now() + 10 * 3_600_000), OVERDRIVE_HOURS: '24' });
    const shopJ = (await C.Jaune1('/inventory')).d.shop;
    const shopB = (await C.Bleu1('/inventory')).d.shop;
    check('Cerfs (Overdrive+) : Vulnéraire 250, Concoction 425, Antidote 488, Pansement 75', shopJ.filter((x) => !x.secret && !x.overdrive).map((x) => x.price).join(',') === '250,425,488,75' && shopJ.filter((x) => !x.secret).every((x) => x.discountPct === 50), JSON.stringify(shopJ));
    check('Lions : plein tarif', shopB.filter((x) => !x.overdrive).map((x) => x.price).join(',') === '500,850,975,150', JSON.stringify(shopB));
    const odB = Object.fromEntries(shopB.filter((x) => x.overdrive).map((x) => [x.id, x.price]));
    check("Boutique de l'Overdrive pour tous : Torche 200, Faux ordres 6500, Fiole de poison 1475, sans Élixir ni Energy drink", odB.torch === 200 && odB.orders === 6500 && odB.poison === 1475 && !('elixir' in odB) && !('energy' in odB) && odB.lowblow === 2400 && odB.strength === 700 && odB.eject === 1100 && Object.keys(odB).length === 23, JSON.stringify(odB));
    const odJ = Object.fromEntries(shopJ.filter((x) => x.overdrive).map((x) => [x.id, x.price]));
    check("… avec la remise de l'Overdrive+ : Torche 100, Faux ordres 3250", odJ.torch === 100 && odJ.orders === 3250, JSON.stringify(odJ));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
