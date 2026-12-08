'use strict';
// Messagerie : salons (global, faction, paires de factions), pages, non-lus, réactions, suppression, limites.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [serverFile, dataDir] = process.argv.slice(2);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
const PORT = 3142;
const GAME = require(path.join(process.cwd(), 'public', 'config', 'game.json'));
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

(async () => {
  try {
    await start();
    await mk('Rouge1', 'rouge'); await mk('Rouge2', 'rouge'); await mk('Bleu1', 'bleue'); await mk('Jaune1', 'jaune');
    let r = await C.Rouge1('/chat');
    const ids = r.d.channels?.map((c) => c.id) || [];
    check('salons : global, ma faction, puis une paire avec chaque autre faction', r.s === 200 && ids[0] === 'global' && ids[1] === 'rouge' && ids.includes('bleue+rouge') && ids.includes('jaune+rouge') && ids.includes('rouge+violette') && ids.length === 5, JSON.stringify(ids));
    r = await C.Rouge1('/chat/send', { channel: 'rouge', body: '  On attaque Garreg Mach ce soir  ' });
    check('message envoyé dans ma faction (espaces retirés)', r.s === 200 && r.d.message.body === 'On attaque Garreg Mach ce soir' && r.d.message.mine === true && r.d.message.faction === 'rouge', JSON.stringify(r.d));
    const m1 = r.d.message.id;
    r = await C.Bleu1('/chat/messages?channel=rouge');
    check('un Lion ne lit pas le salon des Aigles', r.s === 403 && r.d.error === 'chat_channel');
    r = await C.Bleu1('/chat/send', { channel: 'jaune+rouge', body: 'coucou' });
    check('… ni n\'écrit dans une paire sans sa faction', r.s === 403);
    check('pastille : 1 non lu pour Rouge2', (await C.Rouge2('/me')).d.player.chatUnread === 1);
    check('… rien pour l\'auteur', (await C.Rouge1('/me')).d.player.chatUnread === 0);
    r = await C.Rouge2('/chat/messages?channel=rouge');
    check('Rouge2 lit le salon : le message et plus de non-lu', r.s === 200 && r.d.messages.length === 1 && r.d.messages[0].pseudo === 'Rouge1' && r.d.unread === 0 && r.d.more === false, JSON.stringify(r.d));
    r = await C.Rouge1('/chat/send', { channel: 'rouge', body: 'encore' });
    check('trop vite : refusé', r.s === 429 && r.d.error === 'chat_cooldown');
    r = await C.Bleu1('/chat/send', { channel: 'bleue+rouge', body: 'Alliance contre les Cerfs ?' });
    check('paire Aigles + Lions : le Lion écrit', r.s === 200);
    r = await C.Rouge2('/chat/messages?channel=bleue%2Brouge');
    check('… et l\'Aigle lit', r.s === 200 && r.d.messages.some((m) => m.pseudo === 'Bleu1'));
    check('… pas le Cerf', (await C.Jaune1('/chat/messages?channel=bleue%2Brouge')).s === 403);
    r = await C.Rouge2('/chat/react', { id: m1, emoji: '\u{1F44D}' });
    check('réaction ajoutée', r.s === 200 && r.d.message.reactions.length === 1 && r.d.message.reactions[0].n === 1 && r.d.message.reactions[0].mine === true, JSON.stringify(r.d.message?.reactions));
    r = await C.Rouge2('/chat/react', { id: m1, emoji: '\u{1F44D}' });
    check('… retirée au second appui', r.s === 200 && r.d.message.reactions.length === 0);
    check('émoji inconnu refusé', (await C.Rouge2('/chat/react', { id: m1, emoji: 'X' })).s === 400);
    check('réagir à un salon fermé : refusé', (await C.Bleu1('/chat/react', { id: m1, emoji: '\u{1F44D}' })).s === 403);
    check('message trop long refusé', (await C.Jaune1('/chat/send', { channel: 'global', body: 'a'.repeat(401) })).d.error === 'chat_too_long');
    check('message vide refusé', (await C.Jaune1('/chat/send', { channel: 'global', body: '   ' })).d.error === 'chat_empty');
    check('supprimer le message d\'un autre : refusé', (await C.Rouge2('/chat/delete', { id: m1 })).s === 403);
    check('supprimer le sien', (await C.Rouge1('/chat/delete', { id: m1 })).s === 200 && (await C.Rouge2('/chat/messages?channel=rouge')).d.messages.length === 0);
    // Pages : 30 derniers, puis « précédents ».
    withDb((d) => { const ins = d.prepare("INSERT INTO chat_messages (campaign_id, channel, user_id, body, created_at) VALUES (1, 'global', ?, ?, ?)"); const u = d.prepare("SELECT user_id FROM characters WHERE pseudo = 'Jaune1'").get().user_id; for (let i = 1; i <= 45; i += 1) ins.run(u, 'm' + i, Date.now()); });
    r = await C.Rouge1('/chat/messages?channel=global');
    check('dernière page : 30 messages, du plus ancien au plus récent, et il en reste', r.d.messages.length === 30 && r.d.messages[29].body === 'm45' && r.d.messages[0].body === 'm16' && r.d.more === true, JSON.stringify([r.d.messages.length, r.d.messages[0]?.body, r.d.more]));
    r = await C.Rouge1(`/chat/messages?channel=global&before=${r.d.messages[0].id}`);
    check('messages précédents : les 15 restants', r.d.messages.length === 15 && r.d.messages[0].body === 'm1' && r.d.messages[14].body === 'm15' && r.d.more === false, JSON.stringify([r.d.messages.length, r.d.more]));
    check('pastille : 45 non lus pour Rouge2 (global)', (await C.Rouge2('/me')).d.player.chatUnread === 45, String((await C.Rouge2('/me')).d.player.chatUnread));
  } catch (e) {
    failures += 1;
    console.error('ERREUR', e);
  } finally {
    console.log(failures ? `\n${failures} ÉCHEC(S) sur ${total}` : `\nLes ${total} tests passent.`);
    if (server && server.exitCode === null) server.kill();
  }
})();
