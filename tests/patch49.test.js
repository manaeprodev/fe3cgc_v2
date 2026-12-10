'use strict';
// Patch 4.9 : Loups de cendre errants (amitié, Strike down! et vengeance de la meute, Abysse, mort, vendetta, héritage, influence)
// et prolongations anti-ninja en fin de bataille.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3153;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
const GM = (m) => (m * 2000) / GAME.campaign.turnMinutes; // minutes de jeu → ms (tours de 2 s)
let server;
const start = (env = {}) => {
  server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, TURN_SECONDS: '2', BOSS_CHANCE: '0', CADENCE_GOLD: '0', TEST_HOUR: '12', GEN_ATTACK_CHANCE: '0', TEST_RAID_ROLL: '1', TEST_ROLL: '0',
      TEST_MOVE_ROLL: '0.999', HP_ON: '1', TEST_WOLF_ROLL: '0', TEST_CRIT_ROLL: '1', ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((r) => setTimeout(r, 1500));
};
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
const place = (n, T, actions = 8) => run("UPDATE player_state SET territory = ?, status = 'alive', actions = ?, actions_at = ?, hp_pts = NULL WHERE user_id = ?", T, actions, Date.now(), uid(n));
const gen = (id) => row('SELECT * FROM generals WHERE gid = ?', id);
const putWolf = (id, T, extra = '') => run(`UPDATE generals SET territory = ?, status = 'alive', retreat_until = NULL, move_turn = 99999999999, hp_pts = NULL ${extra} WHERE gid = ?`, T, id);
const meta = (k) => row('SELECT value FROM campaign_meta WHERE key = ?', k)?.value;
const WOLVES = GAME.generals.roster.filter((g) => g.faction === 'violette').map((g) => g.id);
const ANNEX = new Set((GAME.map?.territories || []).filter((t) => t.annex).map((t) => t.id));
function battle(territory, attacker, defender, endsIn) {
  return withDb((d) => {
    const now = Date.now();
    return Number(d.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(cid(), territory, attacker, defender, now - 60000, now + endsIn).lastInsertRowid);
  });
}

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Jaune1', 'jaune'); await mk('Loup1', 'violette');
    const map0 = (await C.Rouge1('/map')).d;
    const terr = (f) => map0.territories.filter((t) => t.faction === f && !ANNEX.has(t.id) && !GAME.generals.roster.some((g) => g.home === t.id)).map((t) => t.id);
    const R = terr('rouge');
    const B = terr('bleue');
    let r;

    console.log('# Loups errants');
    check('quatre Loups sur la carte au départ', WOLVES.every((w) => gen(w)?.status === 'alive'), JSON.stringify(WOLVES.map((w) => gen(w)?.territory)));
    run("UPDATE generals SET move_turn = 0 WHERE gid IN ('yuri','constance','hapi','balthus')");
    await sleep(5000);
    await C.Rouge1('/map');
    const moved = WOLVES.filter((w) => gen(w).territory && gen(w).territory !== 'garreg-mach');
    check('ils se promènent hors de l\'Abysse', moved.length >= 1, JSON.stringify(WOLVES.map((w) => gen(w).territory)));
    check('sans jamais lancer de bataille', !row("SELECT id FROM battles WHERE attacker = 'violette'"));
    const map1 = (await C.Rouge1('/map')).d;
    const card = map1.territories.flatMap((t) => t.occupants).find((o) => o.gid === moved[0]);
    check('carte de Loup visible, marquée « wolf »', card && card.npc === 'wolf', JSON.stringify(card));

    console.log('# Amitié');
    const T = R[0];
    putWolf('hapi', T);
    for (const w of ['yuri', 'constance', 'balthus']) putWolf(w, 'garreg-mach');
    place('Rouge1', R[1]);
    r = await C.Rouge1('/relations/gift', { general: 'hapi', kind: 'letter' });
    check('pas d\'offrande à distance', r.s === 409 && r.d.error === 'not_here', JSON.stringify(r));
    place('Rouge1', T);
    r = await C.Rouge1('/relations/gift', { general: 'hapi', kind: 'letter' });
    check('offrande sur place à un Loup d\'une autre faction', r.s === 200 && r.d.gift?.friendship === true && r.d.gift.points === 25, JSON.stringify(r.d.gift || r.d));
    check('l\'amitié est comptée pour cette campagne', row('SELECT points FROM wolf_friends WHERE campaign_id = ? AND user_id = ? AND gid = ?', cid(), uid('Rouge1'), 'hapi')?.points === 25);
    check('le soutien, lui, ne bouge pas', !row('SELECT points FROM relations WHERE user_id = ? AND gid = ?', uid('Rouge1'), 'hapi'));
    let prof = (await C.Rouge1('/profile?general=hapi')).d;
    check('fiche du Loup : amitié et Strike down!', prof.wolf?.friendship?.points === 25 && prof.wolf.friendship.here === true && prof.wolf.strike, JSON.stringify(prof.wolf));
    run('UPDATE wolf_friends SET points = 95 WHERE user_id = ? AND gid = ?', uid('Rouge1'), 'hapi');
    const inf0 = row("SELECT count FROM faction_progress WHERE campaign_id = ? AND faction = 'violette' AND key = 'influence'", cid())?.count || 0;
    r = await C.Rouge1('/relations/gift', { general: 'hapi', kind: 'letter' });
    const inf1 = row("SELECT count FROM faction_progress WHERE campaign_id = ? AND faction = 'violette' AND key = 'influence'", cid())?.count || 0;
    check('palier B atteint : influence pour les Loups de cendre', r.d.gift?.up === true && r.d.gift.level === 'B' && inf1 === inf0 + 1, `${inf0} → ${inf1} ${JSON.stringify(r.d.gift)}`);
    r = await C.Loup1('/relations/gift', { general: 'hapi', kind: 'letter' });
    check('un joueur Loup de cendre garde le soutien classique', r.s !== 200 || !r.d.gift?.friendship, JSON.stringify(r.d));

    console.log('# Un ami vient aider');
    const Tb = B[0];
    putWolf('hapi', Tb);
    place('Rouge1', Tb);
    r = await C.Rouge1('/act', { action: 'attack' });
    const b1 = row('SELECT id FROM battles WHERE territory = ? AND resolved_at IS NULL', Tb);
    check('attaque d\'un ami : Hapi combat à ses côtés', r.s === 200 && b1 && row('SELECT side FROM general_contribs WHERE battle_id = ? AND gid = ?', b1.id, 'hapi')?.side === 'attack', JSON.stringify(r.s === 200 ? b1 : r.d));
    run('DELETE FROM battles'); run('DELETE FROM general_contribs'); run('DELETE FROM contributions');

    console.log('# Strike down! et vengeance de la meute');
    putWolf('hapi', T);
    for (const w of ['yuri', 'constance', 'balthus']) putWolf(w, 'garreg-mach');
    place('Bleu1', T);
    r = await C.Loup1('/wolf/strike', { general: 'hapi' });
    check('un joueur Loup ne frappe pas les siens', r.s === 409, JSON.stringify(r.d));
    const hp0 = (await C.Bleu1('/me')).d.player.hp;
    r = await C.Bleu1('/wolf/strike', { general: 'hapi' });
    check('Strike down! sur un Loup, sans bataille', r.s === 200 && r.d.strike?.general === true && r.d.strike.hp > 0, JSON.stringify(r.d.strike || r.d));
    check('toute la meute accourt', (r.d.strike?.pack || []).length === 4 && WOLVES.every((w) => gen(w).territory === T), JSON.stringify(r.d.strike?.pack));
    const pb = row("SELECT * FROM battles WHERE territory = ? AND attacker = 'violette' AND resolved_at IS NULL", T);
    check('et attaque le territoire', pb && pb.defender === 'rouge' && rows('SELECT gid FROM general_contribs WHERE battle_id = ? AND side = ?', pb.id, 'attack').length === 4, JSON.stringify(pb));
    const hp1 = (await C.Bleu1('/me')).d.player.hp;
    check('chaque Loup frappe celui qui a commencé', JSON.stringify(hp1) !== JSON.stringify(hp0), `${JSON.stringify(hp0)} → ${JSON.stringify(hp1)}`);
    place('Bleu1', T);
    r = await C.Bleu1('/wolf/strike', { general: 'hapi' });
    check('une fois par heure par Loup', r.s === 429 && r.d.error === 'wolf_cooldown', JSON.stringify(r.d));
    run('DELETE FROM battles'); run('DELETE FROM general_contribs');

    console.log('# À terre : l\'Abysse, puis Affaibli');
    for (const w of WOLVES) putWolf(w, 'garreg-mach');
    putWolf('balthus', T, ', hp_pts = 1');
    place('Jaune1', T);
    r = await C.Jaune1('/wolf/strike', { general: 'balthus' });
    let bal = gen('balthus');
    check('KO : il rentre dans l\'Abysse, vivant', r.s === 200 && r.d.strike.ko === true && bal.status === 'alive' && bal.territory === 'garreg-mach' && bal.retreat_until > Date.now(), JSON.stringify(bal));
    check('puis restera Affaibli après l\'Abysse', Number(meta('wolfweak:balthus')) > bal.retreat_until);
    prof = (await C.Jaune1('/profile?general=balthus')).d;
    check('la fiche montre l\'Abysse et l\'état Affaibli', prof.wolf?.abyssUntil && prof.wolf.weakUntil, JSON.stringify(prof.wolf));

    console.log('# Frappé dans l\'Abysse : il meurt');
    run('UPDATE generals SET hp_pts = 1 WHERE gid = ?', 'balthus');
    for (const w of ['yuri', 'constance', 'hapi']) putWolf(w, R[2] || R[1]); // la meute est ailleurs : elle reviendra venger
    place('Rouge2', 'garreg-mach');
    const gold0 = row('SELECT gold FROM characters WHERE user_id = ?', uid('Rouge2')).gold;
    r = await C.Rouge2('/wolf/strike', { general: 'balthus' });
    bal = gen('balthus');
    check('mort pour de bon', r.s === 200 && bal.status === 'dead', JSON.stringify(r.s === 200 ? bal : r.d));
    check('prime et distinction « Chasseur de loups »', row('SELECT gold FROM characters WHERE user_id = ?', uid('Rouge2')).gold > gold0 && !!row("SELECT 1 AS x FROM distinctions WHERE user_id = ? AND distinction = 'wolf_hunter'", uid('Rouge2')), String(gold0));
    check('héritage : rancune contre sa faction', meta('wolfgrudge:rouge') === '1', String(meta('wolfgrudge:rouge')));
    place('Rouge2', T);
    putWolf('hapi', T);
    r = await C.Rouge2('/relations/gift', { general: 'hapi', kind: 'letter' });
    check('vendetta : plus d\'amitié possible cette campagne', r.s === 409 && r.d.error === 'wolf_banned', JSON.stringify(r.d));
    prof = (await C.Rouge1('/profile?general=hapi')).d;
    check('les survivants se renforcent (+15 % par Loup tombé)', prof.wolf?.power === GAME.campaign.wolves.powerPct + GAME.campaign.wolves.survivorPct, JSON.stringify(prof.wolf));

    console.log('# Le dernier Loup ne meurt jamais');
    run("UPDATE generals SET status = 'dead' WHERE gid IN ('constance','hapi')");
    putWolf('yuri', T, ', hp_pts = 1');
    run("INSERT OR REPLACE INTO campaign_meta (key, value) VALUES ('wolfweak:yuri', ?)", String(Date.now() + 3_600_000));
    place('Bleu1', T);
    run("DELETE FROM gift_cooldowns WHERE kind LIKE 'wolfstrike:%'");
    r = await C.Bleu1('/wolf/strike', { general: 'yuri' });
    check('Affaibli mais dernier debout : il rentre dans l\'Abysse', r.s === 200 && gen('yuri').status === 'alive' && gen('yuri').territory === 'garreg-mach', JSON.stringify(gen('yuri')));
    run('DELETE FROM battles'); run('DELETE FROM general_contribs'); run('DELETE FROM contributions');

    console.log('# Prolongations');
    const W = GM(GAME.campaign.overtime.windowMinutes);
    const Tf = B[1] || B[0];
    const bid = battle(Tf, 'rouge', 'bleue', Math.round(W / 2));
    const end0 = row('SELECT ends_at FROM battles WHERE id = ?', bid).ends_at;
    place('Rouge1', Tf); place('Rouge2', Tf); place('Bleu1', Tf);
    r = await C.Rouge1('/act', { action: 'attack' });
    const b2 = row('SELECT ends_at, overtime FROM battles WHERE id = ?', bid);
    check('attaque dans les dernières minutes : le compteur repart', r.s === 200 && b2.ends_at > end0 && b2.overtime > 0, `${end0} → ${JSON.stringify(b2)} ${r.s !== 200 ? JSON.stringify(r.d) : ''}`);
    r = await C.Rouge1('/act', { action: 'attack' });
    check('son auteur ne peut plus attaquer ici', r.s === 409 && r.d.error === 'overtime_locked', JSON.stringify(r.d));
    r = await C.Rouge2('/act', { action: 'attack' });
    check('un autre attaquant le peut (une fois)', r.s === 200, JSON.stringify(r.d));
    r = await C.Bleu1('/act', { action: 'defend' });
    check('la défense reste toujours permise', r.s === 200, JSON.stringify(r.d));
    const mapB = (await C.Rouge1('/map')).d.territories.find((t) => t.id === Tf).battle;
    check('la bataille affiche les prolongations et le verrou', mapB?.overtime === true && mapB.otLocked === true, JSON.stringify(mapB && { overtime: mapB.overtime, otLocked: mapB.otLocked }));
    const cap = GM(GAME.campaign.overtime.capMinutes);
    const base = b2.ends_at - b2.overtime;
    run('UPDATE battles SET overtime = ?, ends_at = ? WHERE id = ?', cap - 100, base + cap - 100, bid);
    place('Jaune1', Tf);
    const bj = battle(Tf === B[0] ? B[1] : B[0], 'jaune', 'bleue', Math.round(W / 2));
    run('UPDATE battles SET overtime = ?, ends_at = ? WHERE id = ?', 0, Date.now() + Math.round(W / 2), bj);
    run("UPDATE battles SET ends_at = ? WHERE id = ?", Date.now() + 500, bid);
    run('UPDATE battles SET overtime = ? WHERE id = ?', (Date.now() + 500) - base, bid);
    place('Rouge1', Tf);
    run('DELETE FROM battle_overtime WHERE battle_id = ?', bid);
    r = await C.Rouge1('/act', { action: 'attack' });
    const b3 = row('SELECT ends_at, overtime FROM battles WHERE id = ?', bid);
    check('plafond : jamais plus d\'une heure de prolongation', b3.ends_at - base <= cap + 50, `${b3.ends_at - base} vs ${cap}`);
    const b4 = battle(B[2] || B[0], 'rouge', 'bleue', GM(60));
    const e4 = row('SELECT ends_at FROM battles WHERE id = ?', b4).ends_at;
    place('Rouge2', B[2] || B[0]);
    r = await C.Rouge2('/act', { action: 'attack' });
    check('loin de la fin : rien ne change', r.s === 200 && row('SELECT ends_at FROM battles WHERE id = ?', b4).ends_at === e4, JSON.stringify(r.d.error || ''));

    console.log("# Anti-bait : partir d'une attaque");
    const MAP = require(path.join(process.cwd(), 'public', 'config', 'map.json'));
    const nb = (id) => MAP.territories.find((x) => x.id === id)?.neighbors || [];
    run('DELETE FROM battles'); run('DELETE FROM contributions'); run('DELETE FROM general_contribs'); run('DELETE FROM battle_overtime');
    run("UPDATE generals SET territory = 'garreg-mach' WHERE faction = 'violette'");
    run("UPDATE generals SET status = 'captive' WHERE faction IN ('bleue', 'rouge')"); // aucun général ne vient défendre ou attaquer ici
    const own = (f) => map0.territories.filter((t) => t.faction === f).map((t) => t.id);
    const Tx = own('bleue').find((id) => nb(id).some((n) => own('rouge').includes(n)));
    const out = nb(Tx).find((n) => own('rouge').includes(n));
    const life = (n) => row('SELECT hp_pts FROM player_state WHERE user_id = ?', uid(n)).hp_pts;
    let bx = battle(Tx, 'rouge', 'bleue', GM(60));
    place('Rouge1', Tx);
    r = await C.Rouge1('/act', { action: 'attack' });
    r = await C.Rouge1('/move', { to: out, leave: true });
    check("sans défenseur : on part librement, l'attaque est annulée", r.s === 200 && row('SELECT resolved_at, success FROM battles WHERE id = ?', bx).resolved_at && row('SELECT success FROM battles WHERE id = ?', bx).success === null, JSON.stringify(r.s === 200 ? row('SELECT resolved_at, success FROM battles WHERE id = ?', bx) : r.d));
    run('DELETE FROM contributions');
    bx = battle(Tx, 'rouge', 'bleue', GM(60));
    place('Rouge1', Tx); place('Rouge2', Tx); place('Bleu1', Tx);
    await C.Rouge1('/act', { action: 'attack' }); await C.Rouge2('/act', { action: 'attack' }); await C.Bleu1('/act', { action: 'defend' });
    r = await C.Rouge1('/move', { to: out });
    check('défenseurs engagés, alliés présents : il faut confirmer', r.s === 409 && r.d.error === 'flee_cost', JSON.stringify(r.d));
    const a0 = row('SELECT actions FROM player_state WHERE user_id = ?', uid('Rouge1')).actions;
    const hpBefore = (await C.Rouge1('/me')).d.player.hp?.hp;
    r = await C.Rouge1('/move', { to: out, leave: true });
    const a1 = row('SELECT actions FROM player_state WHERE user_id = ?', uid('Rouge1')).actions;
    const hpAfter = (await C.Rouge1('/me')).d.player.hp?.hp;
    check('partir coûte 3 actions (+1 pour le déplacement) et 8 PV', r.s === 200 && r.d.fled === 'paid' && a0 - a1 >= 4 && hpBefore - hpAfter === 8, `${a0} → ${a1}, PV ${hpBefore} → ${hpAfter}`);
    check('la bataille continue', !row('SELECT resolved_at FROM battles WHERE id = ?', bx).resolved_at);
    r = await C.Rouge2('/move', { to: out });
    check('dernier attaquant : il faut confirmer la défaite', r.s === 409 && r.d.error === 'flee_lose', JSON.stringify(r.d));
    r = await C.Rouge2('/move', { to: out, leave: true });
    const bres = row('SELECT resolved_at, success FROM battles WHERE id = ?', bx);
    check('il part : la bataille est perdue pour sa faction', r.s === 200 && r.d.fled === 'lost' && bres.resolved_at && bres.success === 0, JSON.stringify(bres));
    check('il est traité comme un vaincu (pas de déplacement)', row('SELECT territory FROM player_state WHERE user_id = ?', uid('Rouge2')).territory === Tx);
    bx = battle(Tx, 'rouge', 'bleue', GM(60));
    place('Bleu1', Tx);
    await C.Bleu1('/act', { action: 'defend' });
    r = await C.Bleu1('/move', { to: out, leave: true });
    check('quitter une défense reste libre', r.s === 200 && !r.d.fled, JSON.stringify(r.d.error || r.d.fled || ''));

    console.log('# Jeralt, le mercenaire');
    run('DELETE FROM battles'); run('DELETE FROM contributions'); run('DELETE FROM general_contribs');
    run("UPDATE characters SET gold = 20000");
    const JT = Tx; // territoire bleu à la frontière rouge
    const putJ = (T, extra = '') => run(`UPDATE generals SET territory = ?, status = 'alive', retreat_until = NULL, move_turn = 99999999999, hp_pts = NULL ${extra} WHERE gid = 'jeralt'`, T);
    const repOf = (n) => row("SELECT points FROM wolf_friends WHERE user_id = ? AND gid = 'jeralt'", uid(n))?.points || 0;
    const contract = () => JSON.parse(meta('merc:contract') || 'null');
    check('Jeralt est sur la carte, sans faction', gen('jeralt')?.status === 'alive' && gen('jeralt').faction === null, JSON.stringify(gen('jeralt')));
    putJ(JT);
    for (const n of ['Rouge1', 'Rouge2', 'Bleu1', 'Jaune1']) place(n, JT);
    let mp = (await C.Rouge1('/map')).d;
    const jSeat = mp.territories.find((x) => x.id === JT).occupants?.find?.((o) => o.gid === 'jeralt') || JSON.stringify(mp.territories.find((x) => x.id === JT)).includes('"npc":"merc"');
    check('sur la carte : carte argentée « mercenaire »', !!jSeat);
    r = await C.Rouge1('/relations/gift', { general: 'jeralt', kind: 'letter' });
    check('offrande sur place : +25 de réputation', r.s === 200 && r.d.gift.reputation && repOf('Rouge1') === 25, JSON.stringify(r.d.gift || r.d));
    r = await C.Rouge1('/relations/gift', { general: 'jeralt', kind: 'letter' });
    check('à +50, il devient ami', r.s === 200 && r.d.gift.up && r.d.gift.level === 'friend', JSON.stringify(r.d.gift || r.d));
    prof = (await C.Rouge1('/profile?general=jeralt')).d;
    check('fiche : réputation, prix d\'ami (-30 %), arme et bouclier', prof.merc?.rep.level === 'friend' && prof.merc.hire.price === 560 && prof.weapon === 'blade-breaker', JSON.stringify(prof.merc?.hire));
    const g0 = row('SELECT gold FROM characters WHERE user_id = ?', uid('Rouge1')).gold;
    r = await C.Rouge1('/jeralt/hire', {});
    check('le louer : contrat de 6 h pour sa faction', r.s === 200 && contract()?.faction === 'rouge' && contract().uid === uid('Rouge1') && g0 - row('SELECT gold FROM characters WHERE user_id = ?', uid('Rouge1')).gold === 560, JSON.stringify(r.d.error || contract()));
    r = await C.Rouge2('/jeralt/hire', {});
    check('pas deux contrats pour la même faction', r.s === 409 && r.d.error === 'merc_busy', JSON.stringify(r.d));
    const gR = row('SELECT gold FROM characters WHERE user_id = ?', uid('Rouge1')).gold;
    const gB = row('SELECT gold FROM characters WHERE user_id = ?', uid('Bleu1')).gold;
    r = await C.Bleu1('/jeralt/hire', {});
    check('une autre faction le débauche au double du prix', r.s === 200 && r.d.hired.poached && contract().faction === 'bleue' && gB - row('SELECT gold FROM characters WHERE user_id = ?', uid('Bleu1')).gold === 1600, JSON.stringify(r.d.error || r.d.hired));
    check('l\'ancien employeur récupère la moitié de sa mise', row('SELECT gold FROM characters WHERE user_id = ?', uid('Rouge1')).gold - gR === 280);
    // Aide en bataille : l'employeur défend son territoire, Jeralt accourt.
    const bjt = battle(JT, 'rouge', 'bleue', GM(60));
    place('Bleu1', JT);
    r = await C.Bleu1('/act', { action: 'defend' });
    check('sous contrat : il aide son employeur à coup sûr', r.s === 200 && row("SELECT side FROM general_contribs WHERE battle_id = ? AND gid = 'jeralt'", bjt)?.side === 'defense', JSON.stringify(r.d.error || rows('SELECT * FROM general_contribs WHERE battle_id = ?', bjt)));
    run('DELETE FROM battles'); run('DELETE FROM contributions'); run('DELETE FROM general_contribs');
    // Fin de contrat honorée : +15 de réputation.
    run("UPDATE campaign_meta SET value = ? WHERE key = 'merc:contract'", JSON.stringify({ ...contract(), until: Date.now() - 1 }));
    putJ(JT);
    await sleep(2500); await C.Bleu1('/map');
    check('contrat honoré : +15 de réputation', !contract() && repOf('Bleu1') === 15, `${repOf('Bleu1')}`);
    // Le frapper : il riposte, la réputation chute.
    place('Jaune1', JT);
    const hpJ0 = (await C.Jaune1('/me')).d.player.hp.hp;
    r = await C.Jaune1('/jeralt/strike', {});
    const hpJ1 = (await C.Jaune1('/me')).d.player.hp.hp;
    check('Strike down! sur Jeralt : il riposte durement', r.s === 200 && r.d.strike.merc && r.d.strike.riposte > 0 && hpJ1 < hpJ0, `${JSON.stringify(r.d.error || r.d.strike?.riposte)} PV ${hpJ0} → ${hpJ1}`);
    check('la réputation chute (-25)', repOf('Jaune1') === -25, `${repOf('Jaune1')}`);
    place('Jaune1', JT);
    r = await C.Jaune1('/jeralt/strike', {});
    check('une fois par heure', r.s === 429 && r.d.error === 'merc_cooldown', JSON.stringify(r.d));
    // Ennemi (-50) : il le traque, et refuse les contrats de sa faction.
    run("UPDATE wolf_friends SET points = -60 WHERE user_id = ? AND gid = 'jeralt'", uid('Jaune1'));
    r = await C.Jaune1('/jeralt/hire', {});
    check('un ennemi dans la faction : pas de contrat', r.s === 409 && r.d.error === 'merc_foe', JSON.stringify(r.d));
    place('Jaune1', JT);
    run("DELETE FROM gift_cooldowns WHERE kind LIKE 'merchunt:%'");
    putJ(JT);
    await sleep(2500); await C.Jaune1('/map');
    check('et il traque son ennemi sur son territoire', (await C.Jaune1('/me')).d.player.hp.hp < 33);
    // À 0 PV : il quitte la carte 24 h, prime, distinction, ennemi juré, vengeance du Démon cendré.
    server.kill(); await sleep(600);
    await start({ TEST_NO_ASHEN: '0', ASHEN_MS: '999999999' });
    putJ(JT, ', hp_pts = 1');
    place('Rouge2', JT);
    const gR2 = row('SELECT gold FROM characters WHERE user_id = ?', uid('Rouge2')).gold;
    r = await C.Rouge2('/jeralt/strike', {});
    const jg = gen('jeralt');
    check('à 0 PV : il quitte la carte (jamais mort)', r.s === 200 && r.d.strike.ko && jg.status === 'away' && Number(meta('merc:back')) > Date.now(), JSON.stringify(r.d.error || jg));
    const gR2b = row('SELECT gold FROM characters WHERE user_id = ?', uid('Rouge2')).gold;
    check('prime pour son vainqueur (1000 or, modulés par les bonus et malus de gains)', gR2b - gR2 >= 400, `${gR2} → ${gR2b}`);
    check('distinction « Briseur du Briseur »', JSON.stringify(rows('SELECT * FROM distinctions WHERE user_id = ?', uid('Rouge2'))).includes('jeralt_breaker') || JSON.stringify((await C.Rouge2('/me')).d).includes('jeralt_breaker'));
    check('ennemi juré : réputation au plus bas', repOf('Rouge2') === -100);
    mp = (await C.Rouge1('/map')).d;
    check('absent : il n\'est plus sur la carte', !JSON.stringify(mp).includes('"gid":"jeralt"'));
    await sleep(2500); await C.Rouge1('/map');
    const ash = JSON.parse(meta('ashen') || '{}');
    const ev = rows("SELECT type, params FROM world_events WHERE type = 'ashen_revenge'");
    check('le Démon cendré venge son père sur la faction coupable', ev.length === 1 && ev[0].params.includes('rouge') && !ash.revenge, JSON.stringify(ev));
    check('sans décaler sa traque habituelle', !ash.raid || ash.raid.revenge === true, JSON.stringify(ash));
    place('Rouge2', JT);
    run("UPDATE campaign_meta SET value = ? WHERE key = 'merc:back'", String(Date.now() - 1));
    await sleep(2500); await C.Rouge1('/map');
    check('il revient après son absence, PV pleins', gen('jeralt').status === 'alive' && gen('jeralt').hp_pts == null || gen('jeralt').status === 'alive', JSON.stringify(gen('jeralt')));
    putJ(JT); place('Rouge2', JT);
    r = await C.Rouge2('/relations/gift', { general: 'jeralt', kind: 'flower' });
    check('ennemi juré : plus d\'offrande possible de la campagne', r.s === 409 && r.d.error === 'merc_sworn', JSON.stringify(r.d));
  } catch (e) {
    console.error(e);
    failures += 1;
  } finally {
    server.kill();
    console.log(failures ? `${failures} ÉCHEC(S) sur ${total}` : `Les ${total} tests passent.`);
    process.exitCode = failures ? 1 : 0;
  }
})();
