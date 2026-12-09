'use strict';
// Soutien S d'un général pour lui-même : chaque général profite de son propre bonus de soutien au niveau maximal.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3150;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '600', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0.999', TEST_REL_ROLL: '0.999', HP_ON: '1', ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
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
const cid = () => row('SELECT id FROM campaigns WHERE ended_at IS NULL').id;
const resetBattles = () => run('DELETE FROM battles; DELETE FROM contributions; DELETE FROM general_contribs');
const battleOn = (T, attacker, defender, gens) => withDb((d) => {
  const now = Date.now();
  const id = Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid(), T, attacker, defender, now, now + 3_600_000).lastInsertRowid);
  for (const [gid, side, power] of gens) {
    d.prepare('INSERT INTO general_contribs (battle_id, gid, side, power) VALUES (?, ?, ?, ?)').run(id, gid, side, power);
    d.prepare("UPDATE generals SET territory = ?, status = 'alive' WHERE gid = ?").run(T, gid);
  }
  return id;
});
const chanceOn = async (T) => (await C.Rouge1('/map')).d.territories.find((x) => x.id === T)?.battle?.chance;
const gen = (gid) => row('SELECT * FROM generals WHERE gid = ?', gid);

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge');
    await C.Rouge1('/map');

    console.log('# Profil : son propre soutien S parmi les bonus actifs');
    const withBonus = Object.keys(GAME.relations.bonuses).filter((gid) => GAME.generals.roster.some((g) => g.id === gid));
    const missing = [];
    for (const gid of withBonus) {
      const pr = await C.Rouge1(`/profile?general=${gid}`);
      const m = (pr.d.mods || []).find((x) => x.type === 'self');
      const def = GAME.relations.bonuses[gid];
      const want = def.self ? def.self.kind : def.kind;
      const value = def.self ? def.self.value : def.values.at(-1);
      if (!m || m.kind !== want || m.value !== value) missing.push(`${gid}:${m ? m.kind + '=' + m.value : 'absent'}`);
    }
    check(`les ${withBonus.length} généraux à soutien affichent leur bonus S`, !missing.length, missing.join(' '));
    const jer = (await C.Rouge1('/profile?general=jeritza')).d.mods.find((x) => x.type === 'self');
    check('Jeritza : variante adaptée (puissance en attaque, PV au KO)', jer.kind === 'attackPower' && jer.value === 30 && jer.koHeal === 6, JSON.stringify(jer));

    console.log('# Mercedes : PV max, et Annette partenaire');
    const mercMax = async () => (await C.Rouge1('/profile?general=mercedes')).d.hp?.max;
    const annette = GAME.relations.bonuses.mercedes;
    run("UPDATE generals SET status = 'alive' WHERE gid IN ('mercedes', 'annette')");
    const both = await mercMax();
    run("UPDATE generals SET status = 'dead' WHERE gid = 'annette'");
    const alone = await mercMax();
    check('Annette en vie : +partenaire en plus', both - alone === annette.partnerValues.at(-1), `${both} / ${alone}`);
    run("UPDATE generals SET status = 'alive' WHERE gid = 'annette'");

    console.log('# Annette : +puissance quand Mercedes est en vie dans son camp');
    const atkT = MAP.territories.find((t) => t.faction === 'rouge' && !t.annex && !GAME.campaign.capitals || (t.faction === 'rouge' && !t.annex && t.id !== GAME.campaign.capitals.rouge)).id;
    resetBattles();
    battleOn(atkT, 'bleue', 'rouge', [['annette', 'attack', 20]]);
    const withMerc = await chanceOn(atkT);
    run("UPDATE generals SET status = 'dead' WHERE gid = 'mercedes'");
    const noMerc = await chanceOn(atkT);
    check('chances plus hautes avec Mercedes en vie', withMerc > noMerc, `${withMerc} / ${noMerc}`);
    run("UPDATE generals SET status = 'alive' WHERE gid = 'mercedes'");

    console.log('# Hubert : +10 points de chances en attaque, même sans puissance');
    const bleuT = MAP.territories.find((t) => t.faction === 'bleue' && !t.annex && t.id !== GAME.campaign.capitals.bleue).id;
    resetBattles();
    battleOn(bleuT, 'rouge', 'bleue', [['ferdinand', 'attack', 15]]);
    const noHub = await chanceOn(bleuT);
    resetBattles();
    battleOn(bleuT, 'rouge', 'bleue', [['ferdinand', 'attack', 15], ['hubert', 'attack', 0]]);
    const hub = await chanceOn(bleuT);
    check('Hubert présent : +10 points (Ferdinand gagne aussi +30 % avec un autre général)', hub - noHub >= 10, `${noHub} -> ${hub}`);

    console.log('# Seteth : +20 % en défendant Garreg-Mach');
    resetBattles();
    run("UPDATE territories SET faction = 'eglise' WHERE id = 'garreg-mach'");
    battleOn('garreg-mach', 'rouge', 'eglise', [['seteth', 'defense', 30], ['edelgard', 'attack', 1]]);
    const seat = await chanceOn('garreg-mach');
    resetBattles();
    battleOn('garreg-mach', 'rouge', 'eglise', [['shamir', 'defense', 30], ['edelgard', 'attack', 1]]);
    const other = await chanceOn('garreg-mach');
    check('Seteth tient mieux Garreg-Mach que Shamir à puissance égale', seat < other || seat === GAME.campaign.minChance * 100, `${seat} / ${other}`);
    resetBattles();


    console.log('# Un général soigneur ne se soigne pas lui-même');
    resetBattles();
    run("UPDATE generals SET territory = 'hevring', status = 'alive', hp_pts = 10, actions = 4, actions_at = ?, move_turn = -1, retreat_until = 0 WHERE gid = 'linhardt'", Date.now());
    run("UPDATE generals SET territory = 'hresvelg' WHERE gid != 'linhardt' AND territory = 'hevring'");
    for (let k = 0; k < 3; k += 1) await C.Rouge1('/map');
    check('Linhardt blessé et seul : pas de soin sur lui-même', gen('linhardt').hp_pts === 10, String(gen('linhardt').hp_pts));
    run("UPDATE generals SET territory = 'hevring', status = 'alive', hp_pts = 10, retreat_until = 0 WHERE gid = 'caspar'");
    for (let k = 0; k < 3; k += 1) await C.Rouge1('/map');
    check('il soigne toujours un allié blessé', gen('caspar').hp_pts > 10 && gen('linhardt').hp_pts === 10, String(gen('caspar').hp_pts));

    console.log('# Régénération des généraux : une fois par jour');
    run("UPDATE generals SET territory = 'hevring' WHERE faction = 'rouge' AND gid != 'ferdinand'"); // aucun soigneur à côté de lui
    run("UPDATE generals SET hp_pts = 10, territory = 'aegir', status = 'alive' WHERE gid = 'ferdinand'");
    const regenAt = (h) => run("INSERT INTO campaign_meta (key, value) VALUES ('gen_regen_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(Date.now() - h * 3_600_000));
    const hpTickAgo = () => run("INSERT INTO campaign_meta (key, value) VALUES ('hp_tick', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(Date.now() - 3_700_000));
    regenAt(3); hpTickAgo();
    await C.Rouge1('/map');
    check('moins de 24 h depuis la dernière : rien', gen('ferdinand').hp_pts === 10, String(gen('ferdinand').hp_pts));
    regenAt(25); hpTickAgo();
    await C.Rouge1('/map');
    const per = GAME.campaign.hp.regen.alliedPerHour;
    check('après 24 h : une heure de régénération (territoire allié)', gen('ferdinand').hp_pts === 10 + per, String(gen('ferdinand').hp_pts));
  } catch (e) {
    console.log('ERREUR', e && e.stack || e);
    failures += 1;
  } finally {
    server.kill();
    console.log(failures ? `${failures} ÉCHEC(S) sur ${total}` : `Les ${total} tests passent.`);
    process.exit(failures ? 1 : 0);
  }
})();
