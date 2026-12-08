'use strict';
// Généraux : repli au lieu de mourir, Strike down! subi (x1,5) et donné, renforts sur appel à l'aide.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3144;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999', TEST_MOVE_ROLL: '0.999', HP_ON: '1', ITEM_GIFT_MS: '0', TEST_ROLL: '0', ...env },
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

const place = (n, at, hp = null) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = 8, actions_at = ?, retreat_until = NULL, hp_pts = ? WHERE user_id = ?", at, Date.now(), hp, uid(n));
const gen = (gid) => row('SELECT * FROM generals WHERE gid = ?', gid);
const battle = (territory, attacker, defender, players, gens, endsIn = 1200) => withDb((d) => {
  const cid = d.prepare('SELECT id FROM campaigns WHERE ended_at IS NULL').get().id;
  const now = Date.now();
  const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid, territory, attacker, defender, now, now + endsIn).lastInsertRowid);
  for (const [n, side, faction, power] of players) d.prepare("INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'action', 0)").run(id, territory, d.prepare('SELECT user_id FROM characters WHERE pseudo = ?').get(n).user_id, faction, side, power, now);
  for (const [gid, side, power] of gens) d.prepare('INSERT INTO general_contribs (battle_id, gid, side, power) VALUES (?, ?, ?, ?)').run(id, gid, side, power);
  return id;
});

(async () => {
  try {
    await start({ GEN_ATTACK_CHANCE: '0' });
    await mk('Rouge1', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Bleu2', 'bleue');
    const SD = GAME.campaign.hp.strikeDown;

    console.log('# Un général vaincu se replie au lieu de mourir');
    place('Bleu1', 'varley');
    battle('varley', 'bleue', 'rouge', [['Bleu1', 'attack', 'bleue', 1000]], [['bernadetta', 'defense', 1]]);
    await sleep(1700);
    await C.Bleu1('/map');
    let b = gen('bernadetta');
    check('Bernadetta est vivante', b.status === 'alive', JSON.stringify(b));
    check('… repliée hors de Varley, en repli', b.territory !== 'varley' && b.retreat_until > Date.now(), JSON.stringify([b.territory, b.retreat_until]));
    check('… et blessée', b.hp_pts !== null, String(b.hp_pts));
    check('… au journal', (await C.Bleu1('/journal')).d.events.some((e) => e.type === 'general_retreat' && e.params.general === 'bernadetta'));

    console.log('# Strike down! sur un général (x1,5)');
    let map = (await C.Bleu1('/map')).d;
    const tg = (map.strikes || []).find((x) => x.target === 'g:bernadetta');
    check('le général en repli est une cible, dégâts x1,5', tg && tg.general === true && tg.damage === Math.round(SD * 1.5), JSON.stringify([tg, SD]));
    const hp0 = b.hp_pts;
    let r = await C.Bleu1('/strike', { target: 'g:bernadetta' });
    check('frappe : PV perdus', r.s === 200 && gen('bernadetta').hp_pts === hp0 - r.d.strike.hp && r.d.strike.general === true, JSON.stringify([r.s, r.d.error, r.d.strike, hp0, gen('bernadetta').hp_pts]));
    r = await C.Bleu1('/strike', { target: 'g:bernadetta' });
    check('une seule frappe par bataille', r.s === 409);
    check("pas de frappe pour qui n'a pas combattu", !((await C.Bleu2('/map')).d.strikes || []).some((x) => x.target === 'g:bernadetta'));

    console.log('# Vaincu à nouveau en plein repli : il tombe');
    run("UPDATE territories SET faction = 'rouge' WHERE id = 'varley'");
    run("UPDATE generals SET territory = 'varley', hp_pts = 1 WHERE gid = 'bernadetta'");
    place('Bleu2', 'varley');
    battle('varley', 'bleue', 'rouge', [['Bleu2', 'attack', 'bleue', 1000]], [['bernadetta', 'defense', 1]]);
    await sleep(1700);
    await C.Bleu2('/map');
    b = gen('bernadetta');
    check('rattrapée en repli, elle est vaincue (mort ou verdict)', b.status !== 'alive', JSON.stringify(b));

    console.log('# Les généraux vainqueurs frappent aussi');
    run("UPDATE territories SET faction = 'rouge' WHERE id = 'bergliez'");
    run("UPDATE generals SET status = 'alive', territory = 'bergliez', hp_pts = NULL, retreat_until = NULL WHERE gid = 'caspar'");
    await restart({ GEN_ATTACK_CHANCE: '0', TEST_ROLL: '0.999' });
    place('Bleu1', 'bergliez');
    battle('bergliez', 'bleue', 'rouge', [['Bleu1', 'attack', 'bleue', 1]], [['caspar', 'defense', 1000]]);
    await sleep(1700);
    map = (await C.Bleu1('/map')).d;
    map = (await C.Bleu1('/map')).d;
    const anim = (map.strikeAnims || []).find((a) => a.attacker && a.attacker.general && a.attacker.pseudo === 'Caspar');
    check('Caspar frappe le vaincu en repli (animation)', !!anim, JSON.stringify(map.strikeAnims));
    check("… l'animation porte le portrait du général", anim && String(anim.attacker.avatar).startsWith('assets/'), JSON.stringify(anim && anim.attacker));

    console.log("# Appel à l'aide : un général peut accourir");
    await restart({ GEN_ATTACK_CHANCE: '0', TEST_HELP_ROLL: '0' });
    run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');
    run("UPDATE generals SET status = 'alive', retreat_until = NULL, hp_pts = NULL, reinforcing = NULL WHERE faction = 'rouge'");
    run("UPDATE territories SET faction = 'rouge' WHERE id = 'gillingr'");
    place('Rouge1', 'gillingr');
    const bid = battle('gillingr', 'bleue', 'rouge', [['Bleu1', 'attack', 'bleue', 50]], [], 600_000);
    r = await C.Rouge1('/rally', {});
    check('des généraux accourent (2 au plus)', r.s === 200 && r.d.helpers.length >= 1 && r.d.helpers.length <= 2, JSON.stringify([r.s, r.d.error, r.d.helpers]));
    const came = withDb((d) => d.prepare('SELECT gid FROM general_contribs WHERE battle_id = ?').all(bid).map((x) => x.gid));
    check('… ils combattent dans la bataille', came.length === r.d.helpers.length, JSON.stringify(came));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
