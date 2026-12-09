'use strict';
// Le Démon cendré (traque de la faction qui domine la carte), Strike down des joueurs en repli, aide au repli.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3149;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999',
      ITEM_GIFT_MS: '0', TREASURE_MS: '0', HP_ON: '1', GEN_TICK_MS: '999999999', ...env },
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
const place = (n, T) => run("UPDATE player_state SET territory = ?, status = 'alive', retreat_until = NULL, actions = 8, actions_at = ? WHERE user_id = ?", T, Date.now(), uid(n));
const hp = (n) => row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid(n)).hp_pts;
const notes = (n, type) => withDb((d) => d.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND type = ?').get(uid(n), type).c);
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const caps = GAME.campaign.capitals;
const roster = new Set(GAME.generals.roster.map((g) => g.home));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
const neigh = (id) => { const me = MAP.territories.find((t) => t.id === id); return MAP.territories.filter((t) => t.id !== id && ((me?.neighbors || []).includes(t.id) || (t.neighbors || []).includes(id))).map((t) => t.id); };

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Bleu2', 'bleue'); await mk('Jaune1', 'jaune');
    const map0 = (await C.Rouge1('/map')).d;
    const owned = (f) => map0.territories.filter((t) => t.faction === f && !t.annex).map((t) => t.id);

    console.log('# Strike down : tout ennemi présent peut frapper un joueur en repli');
    const T = owned('bleue').find((t) => t !== caps.bleue && !roster.has(t));
    withDb((d) => {
      const now = Date.now();
      const bid = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at, resolved_at, success) VALUES (?, ?, ?, ?, 0, ?, ?, ?, 1)').run(cid(), T, 'rouge', 'bleue', now - 3_600_000, now - 1000, now - 1000).lastInsertRowid);
      d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, kind) VALUES (?, ?, ?, 'rouge', 'attack', 1, ?, 'action')").run(bid, T, uid('Rouge1'), now - 5000);
      d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, kind) VALUES (?, ?, ?, 'bleue', 'defense', 1, ?, 'action')").run(bid, T, uid('Bleu1'), now - 5000);
      d.prepare("UPDATE territories SET faction = 'rouge' WHERE id = ?").run(T);
      d.prepare("UPDATE player_state SET territory = ?, status = 'retreating', retreat_until = ?, hp_pts = 30 WHERE user_id = ?").run(T, now + 6 * 3_600_000, uid('Bleu1'));
    });
    place('Jaune1', T); place('Rouge2', T); place('Bleu2', T);
    let r = await C.Jaune1('/strike', { target: 'Bleu1' });
    check('un Cerf arrivé ensuite frappe le Lion en repli', r.s === 200 && r.d.strike.hp > 0, JSON.stringify([r.s, r.d.error]));
    r = await C.Jaune1('/strike', { target: 'Bleu1' });
    check('… une seule fois', r.s === 409 && r.d.error === 'strike_target', JSON.stringify(r.d));
    r = await C.Rouge2('/strike', { target: 'Bleu1' });
    check('un Aigle qui n\'a pas combattu peut aussi frapper', r.s === 200, JSON.stringify([r.s, r.d.error]));

    console.log('# Aider un allié à se replier');
    r = await C.Rouge2('/act', { action: 'escort', target: 'Bleu1' });
    check('un ennemi ne peut pas l\'aider', r.s === 409 && r.d.error === 'escort_target', JSON.stringify(r.d));
    r = await C.Bleu2('/act', { action: 'escort', target: 'Bleu1' });
    const b1 = row('SELECT territory, status FROM player_state WHERE user_id = ?', uid('Bleu1'));
    check('un allié présent le met à l\'abri (1 action)', r.s === 200 && b1.status === 'alive' && b1.territory !== T && r.d.player.actions === 7, JSON.stringify([r.d.error, b1, r.d.player?.actions]));
    check('le territoire d\'arrivée est à sa faction et voisin', row('SELECT faction FROM territories WHERE id = ?', b1.territory).faction === 'bleue', b1.territory);
    check('il est prévenu', notes('Bleu1', 'escorted') === 1);

    console.log('# Le Démon cendré : raid');
    // Les Lions dominent la carte.
    withDb((d) => { const up = d.prepare("UPDATE territories SET faction = 'bleue' WHERE id = ?"); for (const f of ['rouge', 'jaune']) for (const id of owned(f)) if (id !== caps[f]) up.run(id); });
    const X = owned('bleue').find((t) => t !== caps.bleue && !roster.has(t) && t !== T);
    await restart({ TEST_NO_ASHEN: '0', ASHEN_MS: '1500' });
    place('Bleu1', X); place('Bleu2', X); place('Rouge1', caps.rouge);
    run('UPDATE player_state SET hp_pts = 30 WHERE user_id IN (?, ?)', uid('Bleu1'), uid('Bleu2'));
    run("INSERT INTO player_events (user_id, event, count) VALUES (?, 'item_smoke_until', ?) ON CONFLICT DO UPDATE SET count = excluded.count", uid('Bleu1'), Date.now() + 3_600_000);
    await C.Rouge1('/map');
    await sleep(1700);
    let m = (await C.Rouge1('/map')).d;
    const tx = m.territories.find((t) => t.id === X);
    check('le Démon fond sur les Lions : raid en cours', tx.ashen && tx.ashen.faction === 'bleue' && tx.ashen.until > Date.now(), JSON.stringify(tx.ashen));
    check('il est sur la carte, sans faction', (tx.occupants || []).some((o) => o.demon && o.faction === null));
    check('Strike down de 18 PV, même sous Fumigène', hp('Bleu1') === 12 && hp('Bleu2') === 12, `${hp('Bleu1')} ${hp('Bleu2')}`);
    check('journal du raid', !!row("SELECT 1 FROM world_events WHERE type = 'ashen_raid'"));
    check('les Aigles ne sont pas frappés', notes('Rouge1', 'ashen_struck') === 0);
    // Bleu2 s'enfuit, Bleu1 reste.
    place('Bleu2', caps.bleue);
    const raidEnd = tx.ashen.until;
    await sleep(Math.max(0, raidEnd - Date.now()) + 300);
    await C.Rouge1('/map');
    const b = row('SELECT status, actions FROM player_state WHERE user_id = ?', uid('Bleu1'));
    check('resté sur place : frappé de nouveau (mis hors de combat)', b.status !== 'retreating' && notes('Bleu1', 'ashen_marked') === 1, JSON.stringify(b));
    const mark = row("SELECT count FROM player_events WHERE user_id = ? AND event = 'ashen_mark_until'", uid('Bleu1'))?.count || 0;
    check('Temps figé pendant 6 h', mark > Date.now() + 5.9 * 3_600_000, String(mark - Date.now()));
    check('celui qui est parti n\'est pas figé', notes('Bleu2', 'ashen_marked') === 0);
    const mods = (await C.Bleu1('/profile?pseudo=Bleu1')).d.mods || [];
    check('le débuff est affiché', mods.some((x) => x.perk === 'ashenMark'), JSON.stringify(mods.map((x) => x.perk || x.type)));
    run('UPDATE player_state SET hp_pts = 5 WHERE user_id = ?', uid('Bleu1'));
    run('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET qty = qty + 1', uid('Bleu1'), 'vulnerary');
    const used = await C.Bleu1('/item/use', { item: 'vulnerary' });
    check('Hémorragie : un Vulnéraire ne rend que 5 PV', used.s === 200 && hp('Bleu1') === 10, JSON.stringify([used.d.error, hp('Bleu1')]));
    const lim = (await C.Bleu1('/me')).d.player;
    check('la recharge des actions n\'est pas ralentie', lim.nextActionAt - Date.now() <= 2100, String(lim.nextActionAt - Date.now()));
    m = (await C.Rouge1('/map')).d;
    check('le raid est fini', !m.territories.find((t) => t.id === X).ashen);

    console.log('# Le Démon cendré : il entre dans une bataille');
    const Y = caps.jaune;
    run("UPDATE player_state SET hp_pts = 30 WHERE user_id = ?", uid('Bleu2'));
    place('Bleu2', Y);
    const W = neigh(Y).find((n) => n !== caps.bleue);
    place('Bleu1', W); run('UPDATE player_state SET hp_pts = 25 WHERE user_id = ?', uid('Bleu1'));
    const bid = Number(run('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)', cid(), Y, 'bleue', 'jaune', Date.now(), Date.now() + 3_600_000).lastInsertRowid);
    await sleep(1700);
    m = (await C.Rouge1('/map')).d;
    const bt = m.territories.find((t) => t.id === Y).battle;
    check('il combat contre les Lions', row('SELECT ashen FROM battles WHERE id = ?', bid).ashen === 'bleue' && bt.ashen === 'bleue', JSON.stringify(bt?.ashen));
    check('l\'attaque des Lions n\'a plus aucune chance', bt.chance === 0, String(bt.chance));
    check('il frappe le Lion présent', hp('Bleu2') === 12, String(hp('Bleu2')));
    check('journal de son entrée', !!row("SELECT 1 FROM world_events WHERE type = 'ashen_join'"));
    check('Épée du Créateur : la lame-fouet frappe le Lion du territoire voisin', hp('Bleu1') === 7 && !!row("SELECT 1 FROM world_events WHERE type = 'ashen_whip'"), String(hp('Bleu1')));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
