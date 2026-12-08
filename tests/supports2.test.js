'use strict';
// Soutiens retravaillés (patch 4.1) : Lorenz, Sylvain, Shamir, Raphael, Rodrigue, Hapi, Constance.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3145;
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '600', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999', TEST_MOVE_ROLL: '0.999', TEST_REL_ROLL: '0.999', HP_ON: '1', ITEM_GIFT_MS: '0', ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
const stop = () => new Promise((r) => { server.once('exit', r); server.kill(); });
const restart = async (env) => { await stop(); await start(env); };
const withDb = (fn) => { const d = new DatabaseSync(path.join(dataDir, 'conquete.db')); d.exec('PRAGMA busy_timeout = 5000'); try { return fn(d); } finally { d.close(); } };
let failures = 0, total = 0;
const check = (label, ok, detail = '') => { total += 1; if (!ok) failures += 1; console.log(`${ok ? 'ok  ' : 'ÉCHEC'} ${label}${detail !== '' ? ' — ' + detail : ''}`); };
let cookie = '';
const a = async (p, body) => {
  const r = await fetch(`http://localhost:${PORT}/api${p}`, { method: body ? 'POST' : 'GET', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  return { s: r.status, d: await r.json() };
};
const uid = () => withDb((d) => d.prepare("SELECT user_id FROM characters WHERE pseudo = 'Ami'").get().user_id);
const run = (sql, ...x) => withDb((d) => d.prepare(sql).run(...x));
const get = (sql, ...x) => withDb((d) => d.prepare(sql).get(...x));
const setPoints = (gid, n) => run('INSERT INTO relations (user_id, gid, points) VALUES (?, ?, ?) ON CONFLICT (user_id, gid) DO UPDATE SET points = excluded.points', uid(), gid, n);
const gold = () => get('SELECT gold FROM characters WHERE user_id = ?', uid()).gold;
const setActions = (n) => run('UPDATE player_state SET actions = ?, actions_at = ? WHERE user_id = ?', n, Date.now(), uid());
const at = (where) => run("UPDATE player_state SET territory = ?, status = 'alive', retreat_until = NULL, streak_territory = NULL, streak_count = 0 WHERE user_id = ?", where, uid());
const SUPPORTERS = ['lorenz', 'sylvain', 'shamir', 'raphael', 'rodrigue', 'hapi', 'constance', 'dimitri', 'ingrid'];

(async () => {
  try {
    await start();
    await a('/register', { email: 'ami@example.test', password: 'mot-de-passe-1', passwordConfirm: 'mot-de-passe-1' });
    await a('/character', { pseudo: 'Ami', birthday: '1995-04-12', class: 'soldier', avatar: 'avatar_1.webp', faction: 'rouge' });
    withDb((d) => d.exec(`UPDATE generals SET status = 'alive', faction = 'rouge', territory = 'hresvelg' WHERE gid IN (${SUPPORTERS.map((g) => `'${g}'`).join(',')})`));

    console.log('# Lorenz : rente quotidienne');
    setPoints('lorenz', 250);
    const g0 = gold();
    let r = await a('/me');
    check('première connexion du jour : +50 or (C)', r.d.player.stipend === 50 && gold() === g0 + 50, JSON.stringify([r.d.player.stipend, g0, gold()]));
    r = await a('/me');
    check('… une seule fois par jour', r.d.player.stipend === 0 && gold() === g0 + 50, JSON.stringify([r.d.player.stipend, gold()]));
    setPoints('lorenz', 0);

    console.log('# Sylvain : offrandes');
    r = await a('/relations/gift', { general: 'edelgard', kind: 'letter' });
    const plain = r.d.gift?.gained;
    setPoints('sylvain', 2000);
    r = await a('/relations/gift', { general: 'ferdinand', kind: 'letter' });
    check('au soutien S, une offrande rapporte +75 % de points', r.s === 200 && r.d.gift.gained === Math.round(plain * 1.75), JSON.stringify([plain, r.d.gift?.gained, r.d.error]));
    setPoints('sylvain', 0);

    console.log('# Shamir : or par action de combat');
    setPoints('shamir', 250);
    at('hresvelg'); setActions(8);
    r = await a('/act', { action: 'defend' });
    check('défendre : +5 or (C)', r.s === 200 && r.d.relFx.some((x) => x.kind === 'actionGold' && x.gold === 5), JSON.stringify([r.d.error, r.d.relFx]));
    setPoints('shamir', 0);

    console.log('# Raphael : objets de soin');
    const maxHp = (await a('/me')).d.player.hp.max;
    const heal = async () => {
      run('UPDATE player_state SET hp_pts = 1, hp_hurt_at = ? WHERE user_id = ?', Date.now(), uid());
      run("INSERT INTO inventory (user_id, item, qty) VALUES (?, 'vulnerary', 1) ON CONFLICT (user_id, item) DO UPDATE SET qty = qty + 1", uid());
      const x = await a('/item/use', { item: 'vulnerary' });
      return x.d.used?.hp;
    };
    await heal(); // le premier soin rattrape la régénération passive en attente
    const h0 = await heal();
    setPoints('raphael', 2000);
    const h1 = await heal();
    check('au soutien S, un Vulnéraire soigne 2,5 fois plus', h0 > 0 && h1 === Math.min(maxHp - 1, Math.round(h0 * 2.5)), `${h0} → ${h1}`);
    setPoints('raphael', 0);

    console.log('# Rodrigue : Dévouement');
    setPoints('rodrigue', 250);
    at('hresvelg'); setActions(8);
    run("UPDATE player_state SET hp_pts = 1, poisoned = 'bleue' WHERE user_id = ?", uid());
    r = await a('/act', { action: 'defend' });
    let st = get('SELECT status, hp_pts FROM player_state WHERE user_id = ?', uid());
    check('le poison fatal laisse à 1 PV (Rodrigue)', r.s === 200 && st.status === 'alive' && st.hp_pts === 1, JSON.stringify([r.d.error, st]));
    const notes = (await a('/notifications')).d.notifications || [];
    check('… et le joueur est prévenu', notes.some((x) => x.type === 'last_stand'));
    run("UPDATE player_state SET hp_pts = 1, poisoned = 'bleue' WHERE user_id = ?", uid());
    r = await a('/act', { action: 'defend' });
    const notes2 = (await a('/notifications')).d.notifications || [];
    check('… mais une seule fois par période (48 h au soutien C) : la seconde fois, hors de combat', notes2.some((x) => x.type === 'poison_ko') && notes2.filter((x) => x.type === 'last_stand').length === 1, JSON.stringify(notes2.map((x) => x.type)));
    setPoints('rodrigue', 0);
    run("UPDATE player_state SET hp_pts = NULL, poisoned = NULL, status = 'alive', retreat_until = NULL WHERE user_id = ?", uid());

    console.log('# Hapi et Constance : puissance');
    const battle = (withGeneral) => withDb((d) => {
      d.exec('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');
      d.exec("UPDATE territories SET faction = 'bleue' WHERE id = 'rowe'");
      d.exec("UPDATE generals SET territory = 'fhirdiad' WHERE territory = 'rowe'");
      const cid = d.prepare('SELECT id FROM campaigns WHERE ended_at IS NULL').get().id;
      const now = Date.now();
      const id = Number(d.prepare("INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, 'rowe', 'rouge', 'bleue', 0, ?, ?)").run(cid, now, now + 600000).lastInsertRowid);
      d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, 'rowe', ?, 'rouge', 'attack', 1, ?, NULL, 'action', 0)").run(id, uid(), now);
      if (withGeneral) d.prepare("INSERT INTO general_contribs (battle_id, gid, side, power) VALUES (?, 'dedue', 'defense', 1)").run(id);
    });
    at('rowe');
    const pwr = async () => (await a('/map')).d.territories.find((x) => x.id === 'rowe').battle.power.attack;
    battle(false);
    const p0 = await pwr();
    setPoints('hapi', 250);
    const p1 = await pwr();
    check('Hapi : sans général ennemi, pas de bonus', Math.abs(p1 - p0) < 1e-6, `${p0} → ${p1}`);
    battle(true);
    setPoints('hapi', 0);
    const p2 = await pwr();
    setPoints('hapi', 250);
    const p3 = await pwr();
    check('Hapi (C) : un général ennemi combat, +5 %', Math.abs(p3 / p2 - 1.05) < 0.003, `${p2} → ${p3}`);
    setPoints('hapi', 0);
    battle(false);
    setPoints('constance', 250);
    const d0 = await pwr();
    check('Constance de jour (12 h) : pas de bonus', Math.abs(d0 - p0) < 1e-6, `${p0} → ${d0}`);
    setPoints('constance', 0);

    console.log('# Dimitri : Fureur du roi');
    battle(false);
    const hpAt = (n) => run('UPDATE player_state SET hp_pts = ?, hp_hurt_at = ? WHERE user_id = ?', n, Date.now(), uid());
    const fury = async (hp) => { hpAt(hp); setPoints('dimitri', 0); const x = await pwr(); setPoints('dimitri', 250); const y = await pwr(); return y / x; };
    check('à pleine santé : pas de bonus', Math.abs((await fury(null)) - 1) < 1e-6);
    let fr = await fury(20);
    check('il manque des PV : +3 % (C)', Math.abs(fr - 1.03) < 0.01, String(fr));
    fr = await fury(10);
    check('sous la moitié des PV : doublé, +6 %', Math.abs(fr - 1.06) < 0.003, String(fr));
    setPoints('dimitri', 0); hpAt(null);

    console.log('# Ingrid : Chevalière loyale');
    const hop = async () => { at('arundel'); setActions(8); return (await a('/move', { to: 'rowe' })).d; };
    let mv = await hop();
    check('sans Ingrid : le déplacement coûte une action', mv.free === false, JSON.stringify(mv.error || mv.free));
    setPoints('ingrid', 2000);
    mv = await hop();
    check('Ingrid S : déplacement gratuit vers une bataille de sa faction', mv.free === true, JSON.stringify(mv.error || mv.free));
    run('DELETE FROM battles');
    mv = await hop();
    check('… mais pas sans bataille de sa faction', mv.free === false, JSON.stringify(mv.error || mv.free));
    setPoints('ingrid', 0);

    console.log('# Constance le jour');
    at('hresvelg'); setActions(8);
    run("UPDATE player_state SET hp_pts = 10, hp_hurt_at = ?, poisoned = 'bleue' WHERE user_id = ?", Date.now(), uid());
    await a('/act', { action: 'defend' });
    const lost0 = 10 - get('SELECT hp_pts FROM player_state WHERE user_id = ?', uid()).hp_pts;
    setPoints('constance', 2000); setActions(8);
    run("UPDATE player_state SET hp_pts = 10, hp_hurt_at = ?, poisoned = 'bleue' WHERE user_id = ?", Date.now(), uid());
    await a('/act', { action: 'defend' });
    const lost1 = 10 - get('SELECT hp_pts FROM player_state WHERE user_id = ?', uid()).hp_pts;
    check('le jour, au soutien S : dégâts du poison divisés par deux', lost0 === 2 && lost1 === 1, JSON.stringify([lost0, lost1]));
    run('UPDATE player_state SET hp_pts = NULL, poisoned = NULL WHERE user_id = ?', uid());
    setPoints('constance', 250);
    battle(false); at('rowe');
    await restart({ TEST_HOUR: '22' });
    const n0 = await pwr();
    check('Constance la nuit (22 h) : +6 % (C)', Math.abs(n0 / p0 - 1.06) < 0.003, `${p0} → ${n0}`);
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
