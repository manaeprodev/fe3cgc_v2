'use strict';

const app = document.getElementById('app');
const state = {
  config: null,       // config/game.json
  lang: 'fr',         // langue de l'interface
  me: null,           // { user, character, unread, claimable }
  avatars: [],        // fichiers présents dans assets/avatars
  authTab: 'login',
  step: 1,            // étape de création : 1 = personnage, 2 = faction
  draft: { pseudo: '', birthday: '', class: '', avatar: '', faction: '' },
  secretShown: false,
  tab: 'map',         // map | menu | notifs | missions | rules
  back: 'map',
  territories: [],
  selected: null,
  viewedTerritory: false,
  zoom: 1,
  players: [],
};

// ------------------------------------------------------------ Traductions
// Textes de l'interface : i18n/<langue>.json. Contenu du jeu (factions, classes, missions…) :
// config/game.json, où chaque texte peut être une chaîne ou un objet { "fr": "…", "en": "…" }.
const dicts = {};
let dict = {};
let fallbackDict = {};

async function loadDict(code) {
  if (!dicts[code]) dicts[code] = await fetch(`i18n/${encodeURIComponent(code)}.json`).then((r) => (r.ok ? r.json() : {}));
  return dicts[code];
}
const hasText = (key) => key in dict || key in fallbackDict;
function t(key, params) {
  const s = dict[key] ?? fallbackDict[key] ?? key;
  return params ? s.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? '') : s;
}
// Texte localisé venant de la config.
function loc(v) {
  if (v && typeof v === 'object') return v[state.lang] ?? v[state.config.defaultLang] ?? Object.values(v)[0] ?? '';
  return v ?? '';
}
const locale = () => state.config.languages.find((l) => l.code === state.lang)?.locale || state.lang;
const isLang = (code) => state.config.languages.some((l) => l.code === code);

function storedLang() {
  try { return localStorage.getItem('lang'); } catch { return null; }
}

async function setLang(code, { save = true } = {}) {
  if (!isLang(code)) return;
  try { dict = await loadDict(code); } catch { return; }
  state.lang = code;
  document.documentElement.lang = code;
  document.title = loc(state.config.title);
  if (save) {
    try { localStorage.setItem('lang', code); } catch { /* stockage indisponible */ }
    if (state.me) api('/lang', { lang: code }).catch(() => {});
  }
}

// Effets sonores : synthétisés en code (Web Audio API), aucun fichier à télécharger.
// Le contexte audio n'est créé ou repris qu'après un geste du joueur (politique d'autoplay des navigateurs).
// Réglage mémorisé sur l'appareil : 'sfx' = '0' pour couper le son (activé par défaut).
const Sfx = (() => {
  let ctx = null;
  let master = null;
  let noiseBuf = null;
  let on = true;
  try { on = localStorage.getItem('sfx') !== '0'; } catch { /* stockage indisponible : son activé */ }
  const AC = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
  function unlock() {
    if (!on || !AC) return;
    try {
      if (!ctx) {
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = 0.22;
        master.connect(ctx.destination);
        noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
        const d = noiseBuf.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    } catch { ctx = null; }
  }
  if (typeof document !== 'undefined') for (const ev of ['pointerdown', 'keydown', 'touchend']) document.addEventListener(ev, unlock, { capture: true, passive: true });
  // Une note : fréquence (glissant éventuellement vers `to`), attaque courte puis décroissance.
  function tone(freq, { at = 0, dur = 0.15, type = 'sine', vol = 0.5, to = null, attack = 0.005, filter = null } = {}) {
    const t0 = ctx.currentTime + at;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t0);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    let out = o;
    if (filter) { const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = filter; o.connect(f); out = f; }
    out.connect(g).connect(master);
    o.start(t0);
    o.stop(t0 + dur + 0.02);
  }
  // Un souffle filtré (impact, glissement) ; `sweep` fait glisser la fréquence du filtre.
  function noise({ at = 0, dur = 0.15, vol = 0.4, freq = 1200, type = 'bandpass', q = 1, sweep = null, attack = 0.004 } = {}) {
    const t0 = ctx.currentTime + at;
    const s = ctx.createBufferSource();
    s.buffer = noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(freq, t0);
    if (sweep) f.frequency.exponentialRampToValueAtTime(sweep, t0 + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    s.connect(f).connect(g).connect(master);
    s.start(t0);
    s.stop(t0 + dur + 0.02);
  }
  const notes = (list, { step = 0.08, at = 0, ...o } = {}) => list.forEach((f, i) => tone(f, { at: at + i * step, ...o }));
  const SOUNDS = {
    attack: () => { noise({ dur: 0.12, vol: 0.5, freq: 2200, sweep: 700, q: 2 }); tone(220, { dur: 0.16, type: 'sawtooth', vol: 0.18, to: 90, filter: 1400 }); },
    defend: () => { tone(660, { dur: 0.22, type: 'triangle', vol: 0.3 }); tone(990, { dur: 0.18, type: 'square', vol: 0.06, filter: 2500 }); noise({ dur: 0.05, vol: 0.2, freq: 3000 }); },
    gather: () => notes([523, 784], { step: 0.07, dur: 0.16, type: 'triangle', vol: 0.3 }),
    move: () => noise({ dur: 0.22, vol: 0.25, freq: 400, sweep: 1600, q: 0.8, attack: 0.06 }),
    victory: () => { notes([523, 659, 784], { step: 0.1, dur: 0.18, type: 'triangle', vol: 0.32 }); tone(1047, { at: 0.3, dur: 0.5, type: 'triangle', vol: 0.34 }); tone(523, { at: 0.3, dur: 0.5, vol: 0.18 }); },
    defeat: () => { notes([392, 311, 262], { step: 0.16, dur: 0.3, type: 'sawtooth', vol: 0.16, filter: 900 }); tone(131, { at: 0.48, dur: 0.6, vol: 0.3 }); },
    strikeGiven: () => { noise({ dur: 0.14, vol: 0.55, freq: 5000, sweep: 1500, type: 'highpass', q: 0.7 }); tone(160, { at: 0.06, dur: 0.18, vol: 0.5, to: 60 }); },
    strikeTaken: () => { tone(110, { dur: 0.3, vol: 0.6, to: 40 }); noise({ dur: 0.18, vol: 0.35, freq: 600, sweep: 200, type: 'lowpass' }); tone(233, { at: 0.04, dur: 0.2, type: 'square', vol: 0.06, to: 180, filter: 1200 }); },
    crit: () => { notes([1319, 1760, 2637], { step: 0.05, dur: 0.2, type: 'triangle', vol: 0.22 }); noise({ dur: 0.08, vol: 0.25, freq: 6000, type: 'highpass' }); },
    ko: () => { tone(440, { dur: 0.6, type: 'triangle', vol: 0.35, to: 55 }); tone(220, { at: 0.08, dur: 0.6, vol: 0.25, to: 40 }); },
    levelUp: () => notes([523, 659, 784, 1047, 1319], { step: 0.07, dur: 0.22, type: 'square', vol: 0.09, filter: 3000 }),
    chest: () => { noise({ dur: 0.08, vol: 0.25, freq: 500, type: 'lowpass' }); notes([1047, 1319, 1568, 2093], { at: 0.06, step: 0.06, dur: 0.3, vol: 0.22 }); },
    buy: () => { tone(988, { dur: 0.08, type: 'square', vol: 0.08, filter: 4000 }); tone(1319, { at: 0.07, dur: 0.28, type: 'square', vol: 0.08, filter: 4000 }); },
    item: () => { tone(300, { dur: 0.18, vol: 0.35, to: 900 }); tone(600, { at: 0.08, dur: 0.16, type: 'triangle', vol: 0.15, to: 1400 }); },
    notify: () => notes([880, 1175], { step: 0.11, dur: 0.22, vol: 0.25 }),
    // Démon cendré : grondement grave, intervalles qui grincent, cloche funèbre.
    ashen: () => {
      tone(55, { dur: 1.8, type: 'sawtooth', vol: 0.35, attack: 0.12, filter: 400 });
      tone(58, { dur: 1.8, type: 'sawtooth', vol: 0.3, attack: 0.12, filter: 380 });
      noise({ dur: 1.4, vol: 0.35, freq: 120, sweep: 900, type: 'lowpass', attack: 0.3 });
      tone(311, { at: 0.35, dur: 1.2, type: 'triangle', vol: 0.2, to: 293 });
      tone(440, { at: 0.35, dur: 1.2, type: 'triangle', vol: 0.16, to: 415 });
      tone(880, { at: 0.9, dur: 0.9, vol: 0.12 });
      tone(1245, { at: 0.9, dur: 0.7, vol: 0.06 });
    },
  };
  function play(name) {
    if (!on || !ctx || ctx.state !== 'running' || !SOUNDS[name]) return false;
    try { SOUNDS[name](); return true; } catch { return false; }
  }
  function setOn(v) {
    on = !!v;
    try { localStorage.setItem('sfx', on ? '1' : '0'); } catch { /* mémoire de la session */ }
    if (on) unlock(); else if (ctx && ctx.state === 'running') ctx.suspend().catch(() => {});
  }
  return { play, unlock, setOn, isOn: () => on, names: Object.keys(SOUNDS) };
})();
const sfx = (name, delay = 0) => (delay ? setTimeout(() => Sfx.play(name), delay) : Sfx.play(name));
// Réglage du menu : interrupteur Son activé / coupé.
const sfxRow = () => `<div class="lang-row sfx-row"><span>${Sfx.isOn() ? '\u{1F50A}' : '\u{1F507}'} ${esc(t('sfx.label'))}</span>
  <button type="button" class="sfx-toggle ${Sfx.isOn() ? 'on' : ''}" role="switch" aria-checked="${Sfx.isOn()}" aria-label="${esc(t('sfx.label'))}" data-sfx>${esc(t(Sfx.isOn() ? 'sfx.on' : 'sfx.off'))}</button></div>`;
function bindSfx(root) {
  root.querySelector('[data-sfx]')?.addEventListener('click', (e) => {
    Sfx.setOn(!Sfx.isOn());
    e.currentTarget.closest('.sfx-row').outerHTML = sfxRow();
    bindSfx(root);
    if (Sfx.isOn()) sfx('notify', 60); // aperçu, le temps que le contexte audio reprenne
  });
}

function langPicker() {
  return `<select class="lang" data-lang aria-label="${esc(t('lang.label'))}" title="${esc(t('lang.label'))}">
    ${state.config.languages.map((l) => `<option value="${esc(l.code)}" ${l.code === state.lang ? 'selected' : ''}>${esc(l.code.toUpperCase())}</option>`).join('')}
  </select>`;
}
function bindLang(root) {
  const sel = root.querySelector('[data-lang]');
  if (sel) sel.addEventListener('change', async () => { await setLang(sel.value); render(); });
}

// ------------------------------------------------------------ Utilitaires
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const avatarUrl = (file) => (String(file || '').startsWith('assets/') ? file : 'assets/avatars/' + encodeURIComponent(file)); // portrait de joueur, ou chemin complet (général)
const faction = (id) => state.config.factions.find((f) => f.id === id);
// Camp pour lequel le joueur combat : la faction rejointe en exil, sinon la sienne.
const effFaction = () => state.me?.player?.faction || state.me?.character?.faction;
// Accord du verbe : une faction est au pluriel (« Les Aigles de jais ») ou au singulier (« L'Église de Seiros »), selon la langue
// (champ « plural » de la faction dans game.json, pluriel par défaut). Les textes dont la faction est sujet existent en deux
// variantes : la clé, et la même clé suivie de « .pl » pour le pluriel.
const isPlural = (id) => faction(id)?.plural?.[state.lang] !== false;
const numKey = (key, id) => (isPlural(id) && hasText(`${key}.pl`) ? `${key}.pl` : key);
const klass = (id) => state.config.classes.find((c) => c.id === id) || (state.config.npcClasses || []).find((c) => c.id === id);
// Généraux : personnages non joueurs (config « generals »), avec leur portrait.
const generalName = (id) => (state.config.generals?.roster || []).find((g) => g.id === id)?.name || id;
// Distinctions à paliers (config « feats ») et distinctions classiques : libellés, pastilles cliquables et mini-fenêtre.
const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V'];
const featDef = (id) => (state.config.feats || []).find((f) => f.id === id);
const distDef = (id) => (state.config.distinctions || []).find((d) => d.id === id);
const featLabel = (id, tier) => { const f = featDef(id); return f ? loc(f.name) + (f.tiers.length > 1 && tier ? ' ' + ROMAN[tier] : '') : id; };
const featText = (f, i) => loc(f.description).replace('{n}', fmtNum(f.tiers[i]));
function featPill(x) {
  const f = featDef(x.id);
  return f ? `<button type="button" class="pill feat-pill t${f.tiers.length > 1 ? x.tier : 3}" data-feat="${esc(x.id)}">${f.icon || ''} ${esc(featLabel(x.id, x.tier))}</button>` : '';
}
const titleOf = (id) => { const d = distDef(id); return d?.title ? loc(d.title) : ''; }; // titre d'une distinction (patch 4.7)
const distPill = (x) => { const d = distDef(x.id); return d ? `<button type="button" class="pill feat-pill dist" data-dist="${esc(x.id)}">${esc(loc(d.name))}${x.count > 1 ? ` \u00D7${x.count}` : ''}</button>` : ''; };
// owner : paliers connus du joueur affiché ; progress : valeur actuelle (seulement pour soi).
function showFeat({ feat, dist, tier = 0, progress = null }) {
  document.getElementById('feat-overlay')?.remove();
  let body;
  if (dist) {
    const d = distDef(dist);
    if (!d) return;
    body = `<div class="feat-head"><span class="feat-icon">\u{1F396}\uFE0F</span><h3>${esc(loc(d.name))}</h3></div><p>${esc(loc(d.description))}</p>`;
  } else {
    const f = featDef(feat);
    if (!f) return;
    const multi = f.tiers.length > 1;
    const steps = multi ? `<ul class="feat-tiers">${f.tiers.map((n, i) => `<li class="${tier > i ? 'done' : ''}"><b>${ROMAN[i + 1]}</b><span>${esc(featText(f, i))}</span>${tier > i ? '<i>\u2713</i>' : ''}</li>`).join('')}</ul>` : `<p>${esc(featText(f, 0))}</p>`;
    const next = f.tiers[tier];
    const prog = progress === null ? '' : next === undefined ? `<p class="feat-prog done">${esc(t('feats.maxed'))}</p>`
      : `<div class="feat-prog"><span class="odds-bar"><i style="width:${Math.min(100, Math.round((progress / next) * 100))}%"></i></span><small>${esc(t('feats.progress', { v: fmtNum(Math.min(progress, next)), n: fmtNum(next) }))}</small></div>`;
    body = `<div class="feat-head"><span class="feat-icon">${f.icon || ''}</span><h3>${esc(loc(f.name))}</h3>${tier ? `<span class="pill feat-pill t${multi ? tier : 3}">${esc(multi ? t('feats.tier', { n: ROMAN[tier] }) : t('feats.got'))}</span>` : `<span class="pill">${esc(t('feats.locked'))}</span>`}</div>${steps}${prog}`;
  }
  const overlay = document.createElement('div');
  overlay.id = 'feat-overlay';
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="modal feat-modal" role="dialog" aria-modal="true">${body}<button type="button" class="btn" data-close>${esc(t('common.close'))}</button></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('[data-close]').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}
// Clic sur une pastille de distinction, où qu'elle soit (profil, menu) : paliers lus sur la pastille ou dans mon suivi.
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-feat], [data-dist]');
  if (!el) return;
  e.stopPropagation();
  if (el.dataset.dist) return showFeat({ dist: el.dataset.dist });
  const id = el.dataset.feat;
  const mine = el.closest('[data-feats-mine]');
  const tier = Number(el.dataset.tier ?? (mine ? (state.me?.feats || []).find((x) => x.id === id)?.tier : null) ?? (el.className.match(/\bt(\d)\b/)?.[1] || 0)) || 0;
  showFeat({ feat: id, tier, progress: mine && state.featProgress ? state.featProgress[id] ?? 0 : null });
}, true);
// Cœur des PV (violet avec une tête de mort quand on est empoisonné).
const heartImg = (poisoned, size = '') => `<img class="heart ${size}" src="assets/ui/${poisoned ? 'heart-poison' : 'heart'}.svg" alt="" aria-hidden="true">`;
const occImg = (o) => (o.general ? esc(o.avatar) : avatarUrl(o.avatar));
const className = (id) => loc(klass(id)?.name) || id;
// Carte de faction : drapeau de la maison, drapeau de sa nation en fondu à l'arrière-plan, et le seigneur en pied à droite.
const factionHero = (f, extra = '') => `<span class="faction-hero" style="--c:${esc(f.color)}">
  ${f.nation ? `<img class="fh-nation" src="${esc(f.nation)}" alt="" loading="lazy">` : ''}
  <img class="fh-flag" src="${esc(f.logo)}" alt="${esc(loc(f.name))}">
  <span class="fh-text">${extra}</span>
  ${f.lord ? `<img class="fh-lord" src="${esc(f.lord)}" alt="" loading="lazy">` : ''}</span>`;
// Petit drapeau de faction pour les listes et pastilles.
const flag = (id) => { const f = faction(id); return f?.logo ? `<img class="flag" src="${esc(f.logo)}" alt="">` : ''; };
const classIcon = (c) => `<img class="class-icon" src="${esc(c?.icon || 'assets/classes/' + (c?.id || '') + '.webp')}" alt="">`;
// Rangs de classes qui contiennent au moins une classe (un rang vide, ex. légendaire, reste caché).
const classTiers = () => (state.config.classTiers || []).filter((tr) => state.config.classes.some((c) => c.tier === tr.id));
const tierOf = (c) => (state.config.classTiers || []).find((tr) => tr.id === c.tier);
const baseTierId = () => state.config.classTiers?.[0]?.id;
const requiresText = (c) => (c.requires || []).map(className).join(t('classes.or'));
// Effet d'une classe, dans la langue du joueur ({c:id} devient le nom de la classe correspondante).
// Les classes qui manient les bâtons peuvent soigner (avec un bâton de leur inventaire).
const weaponType = (id) => [...(state.config.weaponTypes || []), ...(state.config.gearTypes || [])].find((w) => w.id === id); // armes et objets
const classWeaponTypes = (c, path = []) => {
  const pick = (v) => (v && typeof v === 'object' ? (path.includes(v.ifLineage) ? v.then : v.else) : v);
  const w = c?.weapons;
  return w ? { primary: pick(w.primary), secondary: (w.secondary || []).map(pick), conditional: typeof w.primary === 'object' } : { primary: null, secondary: [] };
};
const healText = (c) => {
  const w = classWeaponTypes(c);
  return w.primary === 'staff' || w.secondary.includes('staff') ? t('weap.canHeal') : '';
};
// Icônes des types d'armes d'une classe : le primaire, puis les secondaires (estompés).
function weaponIcons(c, path = []) {
  const w = classWeaponTypes(c, path);
  if (!w.primary) return '';
  const icon = (id, sec) => { const wt = weaponType(id); return wt ? `<img class="wt-icon ${sec ? 'sec' : ''}" src="${esc(wt.icon)}" alt="${esc(loc(wt.name))}" title="${esc(loc(wt.name))}${sec ? ` (${esc(t('weap.secondary'))})` : ''}">` : ''; };
  return `<span class="wt-icons">${icon(w.primary, false)}${w.secondary.length ? `<span class="wt-sep">/</span>${w.secondary.map((x) => icon(x, true)).join('')}` : ''}${w.conditional ? `<small class="muted"> ${esc(t('weap.conditional'))}</small>` : ''}</span>`;
}
// Classes robustes / fragiles (config campaign.hp.sturdy / frail) : PV max en plus ou en moins.
const hpMaxText = (c) => {
  const hp = state.config.campaign?.hp;
  const n = ['sturdy', 'frail'].reduce((s, k) => s + ((hp?.[k]?.classes || []).includes(c?.id) ? Number(hp[k].bonus) || 0 : 0), 0);
  return n ? t(n > 0 ? 'hp.sturdyEffect' : 'hp.frailEffect', { n: Math.abs(n) }) : '';
};
const effectText = (c) => [c?.effectText ? loc(c.effectText).replace(/\{c:([a-z-]+)\}/g, (_, id) => className(id)) : '', healText(c), hpMaxText(c)].filter(Boolean).join(' ');
// Effets cumulés du joueur : ceux de toutes les classes de sa lignée.
const myEffects = () => (state.me?.character?.path || []).flatMap((id) => klass(id)?.effects || []);
// Condition supplémentaire d'une classe (exploit compté par le serveur), avec la progression du joueur.
const unlockText = (c) => {
  if (!c.unlock) return '';
  const done = Math.min(state.me?.stats?.[c.unlock.event] || 0, c.unlock.count);
  return t('classes.extra', { text: t(`unlock.${c.unlock.event}`, { n: c.unlock.count, done }) });
};

// Le joueur peut-il prendre cette classe ? Renvoie { ok } ou { ok: false, why } (mêmes règles que le serveur).
function classAccess(c) {
  const ch = state.me.character;
  const tier = tierOf(c);
  if (c.id === ch.class) return { ok: false, current: true };
  if (!tier || !Number.isInteger(tier.cost) || !Number.isInteger(tier.renown)) return { ok: false, why: t('classes.locked') };
  if (c.tier !== baseTierId() && !(c.requires || []).includes(ch.class)) return { ok: false, why: t('classes.needPath', { list: requiresText(c) }) };
  if (ch.renown.level < tier.renown) return { ok: false, why: t('classes.needRenown', { renown: tier.renown }) };
  if (c.unlock && (state.me.stats?.[c.unlock.event] || 0) < c.unlock.count) return { ok: false, why: unlockText(c) };
  if (ch.gold < tier.cost) return { ok: false, why: t('classes.needGold', { gold: fmtNum(tier.cost - ch.gold) }) };
  return { ok: true };
}
const fmtDate = (iso) => new Date(iso + 'T00:00:00').toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' });
const fmtNum = (n) => Number(n).toLocaleString(locale());

async function api(path, body) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new Error(t('error.network'));
  }
  let data = {};
  try { data = await res.json(); } catch { /* réponse vide */ }
  if (!res.ok) {
    // Le serveur renvoie un code d'erreur, traduit ici.
    const key = 'error.' + data.error;
    const err = new Error(hasText(key) ? t(key) : t('error.generic'));
    err.status = res.status;
    err.code = data.error;
    throw err;
  }
  return data;
}

function showError(msg) {
  const el = app.querySelector('.error');
  if (el) el.textContent = msg || '';
}

// ------------------------------------------------------------ Aiguillage
function render() {
  const ch = state.me && state.me.character;
  document.body.style.setProperty('--faction', ch ? faction(effFaction()).color : 'var(--accent)');
  if (!state.me) return renderAuth();
  if (state.me.user && state.me.user.verified === false) return renderVerify();
  if (!ch) return state.step === 1 ? renderCharacter() : renderFaction();
  return renderGame();
}

// Après connexion : reprend la langue du compte si cet appareil n'en a pas encore choisi une.
async function signedIn(me) {
  state.me = me;
  if (!storedLang() && me.user.lang && me.user.lang !== state.lang) await setLang(me.user.lang);
  else if (me.user.lang !== state.lang) api('/lang', { lang: state.lang }).catch(() => {});
  showResult();
  maybeGameOver();
  showMajorPatch();
  showTeaser();
  showBirthdays();
}

// Titre du jeu sur l'écran d'accueil : trois couronnes, puis le titre sur trois niveaux
// (config "brand" : top, main, sub ; à défaut, le titre complet sur une ligne).
function brandBlock() {
  const b = state.config.brand;
  const crown = (x, s) => `<path transform="translate(${x} ${s === 1 ? 0 : 6}) scale(${s})" d="M2 22L0 6l8 7 6-13 6 13 8-7-2 16z"/>`;
  return `
    <div class="brand">
      <svg class="crowns" viewBox="0 0 96 26" aria-hidden="true">${crown(4, 0.72)}${crown(34, 1)}${crown(71.800, 0.72)}</svg>
      <h1 aria-label="${esc(loc(state.config.title))}">${b
    ? `<span class="brand-top">${esc(loc(b.top))}</span><span class="brand-main">${esc(loc(b.main))}</span>
         <span class="brand-sub"><i></i>${esc(loc(b.sub))}<i></i></span>`
    : `<span class="brand-main">${esc(loc(state.config.title))}</span>`}</h1>
      <p class="tagline">${esc(t('app.tagline'))}</p>
    </div>`;
}

// ------------------------------------------------------------ Connexion / inscription
function renderAuth() {
  const login = state.authTab === 'login';
  app.innerHTML = `
    <div class="page">
      <div class="page-top">${langPicker()}</div>
      ${brandBlock()}
      <div class="tabs">
        <button type="button" data-tab="login" class="${login ? 'active' : ''}">${esc(t('auth.login'))}</button>
        <button type="button" data-tab="register" class="${login ? '' : 'active'}">${esc(t('auth.register'))}</button>
      </div>
      <form novalidate>
        <label class="field"><span>${esc(t('auth.email'))}</span>
          <input type="email" name="email" autocomplete="email" inputmode="email" required></label>
        <label class="field"><span>${esc(t('auth.password'))}</span>
          <input type="password" name="password" autocomplete="${login ? 'current-password' : 'new-password'}" required></label>
        ${login ? '' : `
        <label class="field"><span>${esc(t('auth.passwordConfirm'))}</span>
          <input type="password" name="passwordConfirm" autocomplete="new-password" required></label>
        <p class="muted small">${esc(t('auth.passwordHint'))}</p>`}
        <p class="error" role="alert"></p>
        <button class="btn" type="submit">${esc(t(login ? 'auth.submitLogin' : 'auth.submitRegister'))}</button>
      </form>
    </div>`;

  bindLang(app);
  app.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    state.authTab = b.dataset.tab;
    renderAuth();
  }));

  app.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = { email: String(f.get('email')).trim(), password: String(f.get('password')) };
    if (!body.email || !body.password) return showError(t('auth.fillAll'));
    if (!login) {
      body.passwordConfirm = String(f.get('passwordConfirm'));
      if (body.password.length < 8) return showError(t('error.password_short'));
      if (body.password !== body.passwordConfirm) return showError(t('error.password_mismatch'));
    }
    const btn = e.target.querySelector('.btn');
    btn.disabled = true;
    try {
      await signedIn(await api(login ? '/login' : '/register', body));
      state.step = 1;
      state.tab = 'map';
      render();
    } catch (err) {
      showError(err.message);
      btn.disabled = false;
    }
  });
}

// ------------------------------------------------------------ Création du personnage (étape 1)
// Confirmation de l'adresse email : le code à 6 chiffres reçu par email, avant de créer son personnage.
function renderVerify() {
  app.innerHTML = `
    <div class="page">
      <div class="page-top"><div><p class="steps">${esc(t('verify.step'))}</p><h1 class="page-title">${esc(t('verify.title'))}</h1></div>${langPicker()}</div>
      <p class="notice">${esc(t('verify.intro', { email: state.me.user.email }))}</p>
      <form novalidate>
        <label class="field"><span>${esc(t('verify.code'))}</span>
          <input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" class="code-input" required></label>
        <p class="error" role="alert" hidden></p>
        <button class="btn" type="submit">${esc(t('verify.submit'))}</button>
      </form>
      <p class="muted small">${esc(t('verify.spam'))}</p>
      <div class="row"><button type="button" class="btn ghost compact" data-resend>${esc(t('verify.resend'))}</button>
        <button type="button" class="btn ghost compact" data-logout>${esc(t('common.logout'))}</button></div>
    </div>`;
  const form = app.querySelector('form');
  const err = app.querySelector('.error');
  const show = (m) => { err.textContent = m; err.hidden = !m; };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    show('');
    try {
      const me = await api('/verify', { code: form.code.value });
      state.me = { ...state.me, ...me };
      render();
    } catch (ex) { show(ex.message); }
  });
  app.querySelector('[data-resend]').addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await api('/verify/resend', {}); flash(t('verify.sent')); } catch (ex) { show(ex.message); }
    setTimeout(() => { e.target.disabled = false; }, 60_000);
  });
  app.querySelector('[data-logout]').addEventListener('click', logout);
  form.code.focus();
}

function renderCharacter() {
  const d = state.draft;
  const today = new Date().toISOString().slice(0, 10);
  // À la création, seuls les avatars libres sont proposés.
  const freeAvatars = state.avatars.filter((a) => a.unlock === 'free').map((a) => a.file);
  app.innerHTML = `
    <div class="page">
      <div class="page-top"><div><p class="steps">${esc(t('char.step'))}</p><h1 class="page-title">${esc(t('char.title'))}</h1></div>${langPicker()}</div>
      <p class="notice">${esc(t('char.notice'))}</p>
      <form novalidate>
        <label class="field"><span>${esc(t('char.pseudo'))}</span>
          <input type="text" name="pseudo" maxlength="20" autocomplete="nickname" value="${esc(d.pseudo)}" required></label>
        <label class="field"><span>${esc(t('char.birthday'))}</span>
          <input type="date" name="birthday" min="1900-01-01" max="${today}" value="${esc(d.birthday)}" required></label>
        <div class="field"><span>${esc(t('char.class'))}</span>
          <div class="choices">
            ${state.config.classes.filter((c) => c.tier === baseTierId()).map((c) => `
              <button type="button" class="choice with-icon ${d.class === c.id ? 'selected' : ''}" data-class="${esc(c.id)}" aria-pressed="${d.class === c.id}">
                ${classIcon(c)}<span><strong>${esc(loc(c.name))}</strong><small>${esc(loc(c.description))}</small></span>
              </button>`).join('')}
          </div>
        </div>
        <div class="field"><span>${esc(t('char.avatar'))}</span>
          ${freeAvatars.length ? `<div class="avatars">
            ${freeAvatars.map((a, i) => `
              <button type="button" class="avatar-btn ${d.avatar === a ? 'selected' : ''}" data-avatar="${esc(a)}" aria-pressed="${d.avatar === a}" aria-label="${esc(t('char.avatarLabel', { n: i + 1 }))}">
                <img class="avatar" src="${avatarUrl(a)}" alt="">
              </button>`).join('')}
          </div>` : `<p class="muted small">${esc(t('char.noAvatar'))}</p>`}
        </div>
        <p class="error" role="alert"></p>
        <button class="btn" type="submit">${esc(t('char.continue'))}</button>
        <button class="btn ghost" type="button" data-logout>${esc(t('common.logout'))}</button>
      </form>
    </div>`;

  const form = app.querySelector('form');
  // Le brouillon suit la saisie, pour ne rien perdre en changeant de langue ou d'étape.
  form.pseudo.addEventListener('input', () => { d.pseudo = form.pseudo.value.trim(); });
  form.birthday.addEventListener('input', () => { d.birthday = form.birthday.value; });
  const pick = (attr, key) => app.querySelectorAll(`[data-${attr}]`).forEach((b) => b.addEventListener('click', () => {
    d[key] = b.dataset[attr];
    app.querySelectorAll(`[data-${attr}]`).forEach((o) => {
      const on = o === b;
      o.classList.toggle('selected', on);
      o.setAttribute('aria-pressed', on);
    });
  }));
  pick('class', 'class');
  pick('avatar', 'avatar');
  bindLang(app);
  app.querySelector('[data-logout]').addEventListener('click', logout);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    d.pseudo = form.pseudo.value.trim();
    d.birthday = form.birthday.value;
    if (!/^[\p{L}\p{N}_-]{3,20}$/u.test(d.pseudo)) return showError(t('error.invalid_pseudo'));
    if (!d.birthday || d.birthday > today) return showError(t('char.needBirthday'));
    if (!d.class) return showError(t('char.pickClass'));
    if (!d.avatar) return showError(t('char.pickAvatar'));
    state.step = 2;
    render();
  });
}

// ------------------------------------------------------------ Choix de la faction (étape 2)
function renderFaction() {
  const d = state.draft;
  // Les factions non jouables ne sont pas proposées ; la faction secrète n'apparaît qu'après le bouton caché.
  const visible = state.config.factions.filter((f) => !f.npc && (!f.secret || state.secretShown));
  app.innerHTML = `
    <div class="page">
      <div class="page-top"><div><p class="steps">${esc(t('faction.step'))}</p><h1 class="page-title">${esc(t('faction.title'))}</h1></div>${langPicker()}</div>
      <div class="factions">
        ${visible.map((f) => `
          <button type="button" class="faction-card ${d.faction === f.id ? 'selected' : ''}" style="--c:${esc(f.color)}" data-faction="${esc(f.id)}" aria-pressed="${d.faction === f.id}">
            ${factionHero(f, `<strong class="faction-name">${esc(loc(f.name))}</strong><span class="faction-desc">${esc(loc(f.description))}</span>`)}
          </button>`).join('')}
      </div>
      <p class="error" role="alert"></p>
      <div class="row">
        <button class="btn ghost" type="button" data-back>${esc(t('common.back'))}</button>
        <button class="btn" type="button" data-confirm ${d.faction ? '' : 'disabled'}>${esc(t('faction.join'))}</button>
      </div>
      <p class="muted small">${esc(t('faction.final'))}</p>
      <div class="spacer"></div>
      ${state.secretShown ? '' : '<button type="button" class="secret-btn" data-secret aria-label="?" tabindex="-1">·</button>'}
    </div>`;

  bindLang(app);
  app.querySelectorAll('[data-faction]').forEach((b) => b.addEventListener('click', () => {
    d.faction = b.dataset.faction;
    renderFaction();
  }));
  app.querySelector('[data-back]').addEventListener('click', () => { state.step = 1; render(); });
  const secret = app.querySelector('[data-secret]');
  if (secret) secret.addEventListener('click', () => { state.secretShown = true; renderFaction(); });

  app.querySelector('[data-confirm]').addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      state.me = await api('/character', d);
      render();
    } catch (err) {
      showError(err.message);
      e.target.disabled = false;
    }
  });
}

// Patch 4.7 : choix de faction en début de campagne, sur le modèle de l'écran d'inscription. Les factions non jouables
// ne sont pas proposées ; la faction secrète n'apparaît qu'après le bouton caché (ou si c'est déjà la sienne).
function showFactionPick(after = () => {}) {
  document.getElementById('pick-overlay')?.remove();
  const fp = state.me?.player?.factionPick;
  if (!fp?.open) return;
  let sel = fp.current;
  let secret = state.secretShown || fp.options.some((o) => o.secret && o.faction === fp.current);
  const tierName = (x) => (x ? t(`pick.tier.${x}`) : t('pick.tier.none'));
  const el = document.createElement('div');
  el.id = 'pick-overlay';
  el.className = 'overlay pick-overlay';
  const draw = () => {
    const opts = fp.options.filter((o) => !o.secret || secret);
    el.innerHTML = `<div class="modal pick-modal" role="dialog" aria-modal="true" aria-label="${esc(t('pick.title'))}">
      <p class="steps">${esc(t('pick.step'))}</p><h1 class="page-title">${esc(t('pick.title'))}</h1>
      <p class="small">${withTimer('pick.intro', {}, fp.until)}</p>${fp.canSwitch ? '' : `<p class="small muted">${esc(t('pick.locked'))}</p>`}
      <div class="factions">${opts.map((o) => { const f = faction(o.faction); const mine = o.faction === fp.current; const off = !mine && !fp.canSwitch;
    return `<button type="button" class="faction-card ${sel === o.faction ? 'selected' : ''} ${off ? 'off' : ''}" style="--c:${esc(f.color)}" data-pick-f="${esc(o.faction)}" aria-pressed="${sel === o.faction}" ${off ? 'disabled' : ''}>
          ${factionHero(f, `<strong class="faction-name">${esc(loc(f.name))}${mine ? ` <small class="pill">${esc(t('pick.yours'))}</small>` : ''}</strong><span class="faction-desc">${esc(loc(f.description))}</span>
          <span class="faction-bonus tier-${o.tier || 'none'}">${esc(t('pick.rank', { n: o.rank }))} · ${esc(tierName(o.tier))}${o.tier ? ` · +${fmtNum(o.gold)} or, +${fmtNum(o.xp)} ${esc(t('pick.renown'))}` : ''}</span>`)}
        </button>`; }).join('')}</div>
      <div class="row">
        <button class="btn ghost" type="button" data-pick-later>${esc(t('pick.later'))}</button>
        <button class="btn" type="button" data-pick-confirm>${esc(t(sel === fp.current ? 'pick.stay' : 'pick.join'))}</button>
      </div>
      <p class="muted small">${esc(t('pick.final'))}</p>
      ${secret ? '' : '<button type="button" class="secret-btn" data-pick-secret aria-label="?" tabindex="-1">·</button>'}
    </div>`;
    el.querySelectorAll('[data-pick-f]').forEach((b) => b.addEventListener('click', () => { sel = b.dataset.pickF; draw(); }));
    el.querySelector('[data-pick-secret]')?.addEventListener('click', () => { secret = true; state.secretShown = true; draw(); });
    el.querySelector('[data-pick-later]').addEventListener('click', () => el.remove());
    el.querySelector('[data-pick-confirm]').addEventListener('click', async (ev) => {
      const opt = fp.options.find((o) => o.faction === sel);
      if (sel !== fp.current && !(await confirmBox({ title: t('pick.confirmTitle'), body: t('pick.confirmBody', { faction: loc(faction(sel)?.name), tier: tierName(opt?.tier) }), ok: t('pick.join'), cancel: t('common.cancel') }))) return;
      ev.target.disabled = true;
      try {
        const res = await api('/faction/pick', { faction: sel });
        sfx('buy');
        el.remove();
        setMe(res);
        if (res.map) setMap(res.map);
        const rw = res.picked.reward;
        const rn = rw?.weapon ? loc(weaponDef(rw.weapon)?.name) : rw?.buff ? loc(state.config.campaign?.factionChange?.buffs?.[rw.buff]?.name) : '';
        flash(rw ? t('pick.got', { gold: fmtNum(rw.gold || 0), xp: fmtNum(rw.xp || 0), reward: rn || '—' }) : t('pick.noBonus'));
        after();
      } catch (err) {
        if (err.status === 401) return sessionLost();
        ev.target.disabled = false;
        flash(err.message, 'error');
      }
    });
  };
  draw();
  document.body.appendChild(el);
}

// ------------------------------------------------------------ Jeu
// Une mise à jour est-elle sortie sans que le joueur l'ait lue ?
const patchUnread = () => { const p = state.me?.patch; return !!(p && p.latest && p.latest !== p.seen); };

// Onglets principaux : map, menu. Écrans secondaires : notifs, missions, rules.
const VIEWS = { map: renderMap, menu: renderMenu, notifs: renderNotifs, missions: renderMissions, rules: renderRules, classes: renderClasses, avatars: renderAvatars, journal: renderJournal, chat: renderChat, patches: renderPatches, inventory: renderInventory, install: renderInstall, impact: renderImpact, pantheon: renderPantheon, pushsettings: renderPush, bug: renderBug, exile: renderExile };

function go(tab) {
  if (['map', 'menu', 'journal', 'chat'].includes(state.tab)) state.back = state.tab;
  state.tab = tab;
  renderGame();
}

function renderGame() {
  const menuSide = ['menu', 'rules', 'classes', 'avatars', 'patches', 'inventory', 'install', 'impact', 'pantheon', 'pushsettings', 'bug'].includes(state.tab);
  app.innerHTML = `
    <header class="topbar" id="topbar"></header>
    <main class="view" id="view"></main>
    <nav class="tabbar">
      <button type="button" data-tab="map" class="${state.tab === 'map' ? 'active' : ''}">${esc(t('tab.map'))}</button>
      <button type="button" data-tab="journal" class="${state.tab === 'journal' ? 'active' : ''}">${esc(t('tab.journal'))}${journalUnread() ? '<span class="new-dot journal-dot"></span>' : ''}</button>
      <button type="button" data-tab="chat" class="${state.tab === 'chat' ? 'active' : ''}">${esc(t('tab.chat'))}${chatUnread() ? '<span class="new-dot chat-dot"></span>' : ''}</button>
      <button type="button" data-tab="menu" class="${menuSide ? 'active' : ''}">${esc(t('tab.menu'))}${patchUnread() ? '<span class="new-dot"></span>' : ''}</button>
    </nav>`;
  app.querySelectorAll('.tabbar [data-tab]').forEach((b) => b.addEventListener('click', () => go(b.dataset.tab)));
  drawTopbar();
  (VIEWS[state.tab] || renderMap)();
}

// ------------------------------------------------------------ Temps de jeu
// Les échéances (prochaine action, fin de bataille, délai de repli) sont données à l'heure du serveur.
let clockOffset = 0;
const serverNow = () => Date.now() + clockOffset;
function syncClock(src) { if (src && src.now) clockOffset = src.now - Date.now(); }
function fmtLeft(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}
// Phrase traduite contenant un compte à rebours vivant à la place de {time}.
// Coffre de butin d'un général : titre (mythique, butin, ordinaire) et arme qu'il contient.
function chestTitle(c) {
  if (c.rarity === 'mythic') return t('treasure.mythic');
  if (c.weapon) return t('treasure.loot');
  return t(c.rarity === 'rare' ? 'treasure.rare' : 'treasure.common');
}
function chestLoot(c) {
  const g = c.general ? (state.config.generals?.roster || []).find((x) => x.id === c.general) : null;
  return t('treasure.lootOf', { weapon: loc(weaponDef(c.weapon)?.name) || c.weapon, general: g ? loc(g.name) : '?' });
}
function withTimer(key, params, until) {
  return esc(t(key, { ...params, time: '\u0001' })).replace('\u0001', `<span data-until="${until}">${fmtLeft(until - serverNow())}</span>`);
}
// Animation de Strike down! : portraits face à face, frappe, PV perdus. Les frappes subies passent l'une après l'autre,
// puis sont marquées vues côté serveur.
const strikeQueue = [];
const strikeShown = new Set();
let strikePlaying = false;
function queueStrikeAnims(list) {
  for (const a of list) if (!strikeShown.has(a.id)) { strikeShown.add(a.id); strikeQueue.push({ anim: a, victim: true }); }
  runStrikeQueue();
}
function playStrikeAnim(anim, victim) { strikeQueue.push({ anim, victim }); runStrikeQueue(); }
function runStrikeQueue() {
  if (strikePlaying || !strikeQueue.length) return;
  strikePlaying = true;
  const { anim: a, victim } = strikeQueue.shift();
  if (a.attacker?.ashen) a.attacker.pseudo = t('ashen.name'); // Démon cendré
  // Portrait : l'avatar reçu ; à défaut (anciennes frappes enregistrées sans avatar), le mien si c'est moi, sinon une initiale.
  const face = (who) => { const av = who.avatar || (who.pseudo === state.me?.character?.pseudo ? state.me.character.avatar : null); return av ? `<img src="${avatarUrl(av)}" alt="">` : `<i class="sa-initial">${esc((who.pseudo || '?').slice(0, 1).toUpperCase())}</i>`; };
  const side = (who, cls) => `<div class="sa-p ${cls}" style="--c:${esc(faction(who.faction)?.color || '#888')}"><span class="sa-face">${face(who)}</span><b>${esc(who.pseudo)}</b></div>`;
  const el = document.createElement('div');
  el.className = `strike-anim ${a.crit ? 'crit' : ''} ${a.ko ? 'ko' : ''}`;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('anim.title'));
  el.innerHTML = `<div class="sa-box"><p class="sa-title">${esc(t('anim.title'))}</p>
    <div class="sa-stage">${side(a.attacker, 'sa-atk')}<div class="sa-slash" aria-hidden="true"></div>${side(a.victim, 'sa-vic')}<span class="sa-dmg">-${a.hp}</span></div>
    ${a.crit ? `<p class="sa-crit">${esc(t('anim.crit'))}</p>` : ''}
    <p class="sa-caption">${esc(t(victim ? (a.ko ? 'anim.youKo' : 'anim.youStruck') : (a.ko ? 'anim.theyKo' : 'anim.theyStruck'), { pseudo: victim ? a.attacker.pseudo : a.victim.pseudo, hp: a.hp, territory: loc(state.config.map.territories.find((x) => x.id === a.territory)?.name) || a.territory }))}</p></div>`;
  document.body.appendChild(el);
  // Son : le Démon cendré a le sien ; sinon frappe donnée ou subie, puis coup critique et mise hors de combat.
  if (a.attacker?.ashen) sfx('ashen'); else sfx(victim ? 'strikeTaken' : 'strikeGiven');
  if (a.crit) sfx('crit', 220);
  if (a.ko) sfx('ko', a.crit ? 520 : 380);
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    el.classList.add('out');
    setTimeout(() => { el.remove(); strikePlaying = false; if (victim && a.id && !strikeQueue.some((x) => x.victim)) api('/strike/seen', { upTo: Math.max(a.id, ...[...strikeShown]) }).catch(() => {}); runStrikeQueue(); }, 250);
  };
  el.addEventListener('click', close);
  setTimeout(close, 2800);
}
// État de la carte reçu du serveur (territoires, batailles, joueur, campagne, points).
// Territoires où se trouve le Démon cendré (chasse, ou bataille où il combat).
const ashenSpots = (map) => new Set((map?.territories || []).filter((x) => x.ashen || x.battle?.ashen).map((x) => x.id));
function setMap(map) {
  // Le Démon cendré surgit sur un nouveau territoire : son marquant (pas au premier chargement de la carte).
  if (state.map) { const before = ashenSpots(state.map); if ([...ashenSpots(map)].some((id) => !before.has(id))) sfx('ashen'); }
  state.map = map;
  // Seiros battue 3 fois devient l'Immaculée : nom et portrait du général basculent partout.
  const im = (state.config.generals?.roster || []).find((g) => g.id === 'immaculate');
  if (im) {
    im._base ||= { name: im.name, avatar: im.avatar };
    const form = !!map.church?.immaculateForm;
    im.name = form ? t('immaculate.name') : im._base.name;
    im.avatar = form ? 'assets/characters/church_of_seiros/immaculate_one.webp' : im._base.avatar;
  }
  if (map.strikeAnims?.length) queueStrikeAnims(map.strikeAnims);
  state.territories = map.territories;
  syncClock(map);
  if (state.me && map.player) state.me.player = map.player;
  if (map.player?.regenGold) flash(t('relfx.regenGold', { gold: map.player.regenGold })); // Hilda
  if (map.player?.stipend) flash(t('relfx.stipend', { gold: map.player.stipend })); // Lorenz
  maybeGameOver();
  updateJournalDot();
  updateChatDot();
}
// Pastille du Journal : un événement plus récent que le dernier lu sur cet appareil.
const journalKey = () => `journalSeen:${state.me?.user?.id}`;
function journalSeen() {
  try { return Number(localStorage.getItem(journalKey()) || 0) || state.journalSeenMem || 0; } catch { return state.journalSeenMem || 0; }
}
function markJournalSeen(id) {
  state.journalSeenMem = Math.max(state.journalSeenMem || 0, id || 0);
  try { localStorage.setItem(journalKey(), String(state.journalSeenMem)); } catch { /* mémoire de la session */ }
  updateJournalDot();
}
const journalUnread = () => state.tab !== 'journal' && (state.map?.journalLatest || 0) > journalSeen();
function updateJournalDot() {
  const btn = document.querySelector('.tabbar [data-tab="journal"]');
  if (!btn) return;
  const dot = btn.querySelector('.journal-dot');
  if (journalUnread() && !dot) btn.insertAdjacentHTML('beforeend', '<span class="new-dot journal-dot"></span>');
  if (!journalUnread() && dot) dot.remove();
}
let mapView = null; // fonctions de l'écran Carte ouvert, pour le rafraîchir sans tout redessiner
// Chaque seconde : met à jour les comptes à rebours ; à l'échéance, redemande l'état au serveur.
let refreshDue = 0;
function tickTimers() {
  let expired = false;
  // Une réaction du journal disparaît dès que l'action n'est plus en cours.
  document.querySelectorAll('[data-expire]').forEach((el) => { if (Number(el.dataset.expire) <= serverNow()) el.remove(); });
  document.querySelectorAll('[data-until]').forEach((el) => {
    const left = Number(el.dataset.until) - serverNow();
    el.textContent = fmtLeft(left);
    if (left <= 0) expired = true;
  });
  if (expired && Date.now() > refreshDue && state.me && state.me.character) {
    refreshDue = Date.now() + 3000;
    if (state.tab === 'map' && mapView) mapView.reload(); else refreshMe();
  }
}

// Bandeau du haut : joueur, langue, cloche, parchemin, puis ressources (or, actions et renommée).
function drawTopbar() {
  const bar = document.getElementById('topbar');
  if (!bar) return;
  const ch = state.me.character;
  const f = faction(effFaction());
  // La couleur d'accent suit le camp pour lequel on combat (change quand on s'exile).
  document.body.style.setProperty('--faction', f.color);
  const r = ch.renown;
  const badge = (n) => (n > 0 ? `<span class="badge">${n > 99 ? '99+' : n}</span>` : '');
  const { unread, claimable } = state.me;
  const pl = state.me.player;
  bar.innerHTML = `
    ${f.nation ? `<img class="top-nation" src="${esc(f.nation)}" alt="">` : ''}
    <div class="topbar-row">
      <span class="top-av"><img class="avatar" src="${avatarUrl(ch.avatar)}" alt="" data-profile="${esc(ch.pseudo)}" role="button" tabindex="0" aria-label="${esc(t('top.profile'))}"><span class="lvl-badge" title="${esc(t('res.renown'))}">${r.level}</span></span>
      <div class="who" data-profile="${esc(ch.pseudo)}" role="button" tabindex="0"><strong>${esc(ch.pseudo)}${pl?.exile ? ` <span class="tag">${esc(t('exile.tag'))}</span>` : ''}</strong>
        <span class="muted small">${classIcon(klass(ch.class))}${esc(className(ch.class))} · <img class="top-flag" src="${esc(f.logo)}" alt="${esc(loc(f.name))}" title="${esc(loc(f.name))}"></span>
        <span class="xpbar top-xp" role="progressbar" aria-valuemin="0" aria-valuemax="${r.needed}" aria-valuenow="${r.xp}" aria-label="${esc(t('res.xpProgress'))}" title="${esc(t('res.renown'))} ${r.level}"><i style="width:${Math.min(100, (r.xp / r.needed) * 100)}%"></i><em class="xp-label">${fmtNum(r.xp)} / ${fmtNum(r.needed)}</em></span></div>
      <button type="button" class="icon-btn ${state.tab === 'inventory' ? 'active' : ''}" data-go="inventory" aria-label="${esc(t('inv.menu'))}" title="${esc(t('inv.menu'))}">
        <img src="assets/ui/bag.svg" alt=""></button>
      <button type="button" class="icon-btn ${state.tab === 'notifs' ? 'active' : ''}" data-go="notifs"
        aria-label="${esc(unread ? t('top.notifsUnread', { n: unread }) : t('top.notifs'))}">
        <img src="assets/ui/bell.svg" alt="">${badge(unread)}</button>
      <button type="button" class="icon-btn ${state.tab === 'missions' ? 'active' : ''}" data-go="missions"
        aria-label="${esc(claimable ? t('top.missionsClaimable', { n: claimable }) : t('top.missions'))}">
        <img src="assets/ui/missions.svg" alt="">${badge(claimable)}</button>
    </div>
    <div class="resources">
      <span class="res" title="${esc(t('res.gold'))}"><img src="assets/ui/gold.svg" alt="${esc(t('res.gold'))}"><strong>${fmtNum(ch.gold)}</strong></span>
      ${pl ? `<span class="res" title="${esc(pl.nextActionAt ? t('res.actionsNext', { time: fmtLeft(pl.nextActionAt - serverNow()) }) : t('res.actionsFull'))}">
        <img src="assets/ui/action.svg" alt="${esc(t('res.actions'))}"><strong>${pl.actions}</strong><small class="muted">/ ${pl.maxActions}</small>
        ${pl.nextActionAt ? `<small class="muted timer" data-until="${pl.nextActionAt}">${fmtLeft(pl.nextActionAt - serverNow())}</small>` : ''}</span>` : ''}
      ${pl?.hp && pl.status !== 'dead' ? `<span class="res hp ${pl.hp.pct < 25 ? 'crit' : pl.hp.pct < 50 ? 'low' : ''} ${pl.hp.poisoned ? 'poisoned' : ''}" title="${esc(t('hp.title', { hp: pl.hp.hp, max: pl.hp.max }) + (pl.hp.poisoned ? ' · ' + t('hp.poisonedHint') : ''))}">
        ${heartImg(pl.hp.poisoned)}<strong>${pl.hp.hp}</strong><small class="muted">/ ${pl.hp.max}</small></span>` : ''}
      ${fatigueChip(pl)}
    </div>`;
  bar.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go(state.tab === b.dataset.go ? state.back || 'map' : b.dataset.go)));
  bar.querySelector('[data-fatigue]')?.addEventListener('click', (e) => flash(e.currentTarget.title));
}
// Fatigue (niveau) ou exténuation (minuteur) dans le bandeau, avec l'explication au toucher.
function fatigueChip(pl) {
  const fat = pl?.hp && pl.status !== 'dead' ? pl.hp.fatigue : null;
  if (!fat) return '';
  const lvl = fat.level || 0; // toujours visible, même à 0 (grisé)
  const pct = fat.pct ?? fat.powerPct ?? 0;
  // Niveau maximal : même icône que l'ancien état exténué, avec le niveau (le repos ou le temps le font redescendre).
  if (fat.maxed) {
    const tip = t('top.fatigueMaxTip', { level: lvl, pct, hp: fat.hpCost ?? 0 });
    return `<button type="button" class="res res-btn exhausted" data-fatigue title="${esc(tip)}" aria-label="${esc(tip)}"><img src="assets/ui/exhausted.svg" alt=""><strong>${lvl}</strong></button>`;
  }
  const warn = fat.maxLevel && lvl >= fat.maxLevel - 2;
  const tip = t('top.fatigueTip', { level: lvl, pct, hp: fat.hpCost ?? 0, max: fat.maxLevel || 9 });
  return `<button type="button" class="res res-btn fatigue ${warn ? 'warn' : lvl ? '' : 'idle'}" data-fatigue title="${esc(tip)}" aria-label="${esc(tip)}"><img src="assets/ui/fatigue.svg" alt=""><strong>${lvl}</strong></button>`;
}

// Met à jour le joueur (ressources, pastilles) à partir d'une réponse de l'API.
// Sons des nouvelles notifications : bataille gagnée ou perdue, Démon cendré, sinon un simple signal.
// Les frappes subies ont déjà le son de leur animation. Rien n'est joué au chargement de l'app.
const NOTIF_SFX = { territory_conquered: 'victory', territory_defended: 'victory', attack_failed: 'defeat', territory_lost: 'defeat', faction_out: 'defeat', ashen_struck: 'ashen', ashen_hunt: 'ashen', ashen_marked: 'ashen' };
const NOTIF_QUIET = new Set(['struck_down', 'mirror_saved', 'renown', 'renown_gold']);
const SFX_RANK = ['notify', 'victory', 'defeat', 'ashen'];
let notifSeenId = null;
async function notifSounds(prev, me) {
  const uid = me.user?.id;
  if (!uid || !me.character) return;
  if (prev?.user?.id !== uid) { notifSeenId = null; }
  const first = notifSeenId === null;
  if (!first && !(me.unread > (prev.unread || 0))) return;
  let list;
  try { list = (await api('/notifications')).notifications || []; } catch { return; }
  const since = notifSeenId ?? Infinity;
  notifSeenId = Math.max(notifSeenId ?? 0, ...list.map((n) => n.id));
  if (first) return;
  let best = null;
  for (const n of list) {
    if (n.read || n.id <= since || NOTIF_QUIET.has(n.type)) continue;
    const s = NOTIF_SFX[n.type] || 'notify';
    if (SFX_RANK.indexOf(s) > SFX_RANK.indexOf(best)) best = s;
  }
  if (best) sfx(best);
}
function setMe(me) {
  const prev = state.me;
  // Montée de niveau (renommée) : comparée à l'état précédent du même joueur.
  if (prev?.user?.id === me.user?.id && me.character?.renown?.level > (prev.character?.renown?.level ?? Infinity)) sfx('levelUp');
  notifSounds(prev, me);
  state.me = { user: me.user, character: me.character, unread: me.unread, claimable: me.claimable, player: me.player, distinctions: me.distinctions || [], feats: me.feats || [], stats: me.stats || {}, patch: me.patch || null, result: me.result || null, tutorial: me.tutorial || null };
  syncClock(me.player);
  showResult();
  maybeGameOver();
  showMajorPatch();
  showTeaser();
  showBirthdays();
  updateChatDot();
  // On ne redessine pas le bandeau pendant que le joueur manipule le sélecteur de langue.
  if (!document.activeElement || !document.activeElement.matches('#topbar [data-lang]')) drawTopbar();
}

async function refreshMe() {
  if (!state.me || !state.me.character) return;
  try { setMe(await api('/me')); } catch (err) { if (err.status === 401) sessionLost(); }
}

// Signale au serveur une action utile aux missions.
async function track(event) {
  try { setMe(await api('/events', { event })); } catch (err) { if (err.status === 401) sessionLost(); }
}

function panelHead(title, extra = '') {
  return `<div class="panel-head"><h1 class="page-title">${esc(title)}</h1>
    <div class="panel-actions">${extra}<button type="button" class="btn ghost compact" data-close>${esc(t('common.close'))}</button></div></div>`;
}
function bindClose(view) {
  view.querySelector('[data-close]').addEventListener('click', () => {
    if (state.tab === 'classes' && state.classesFrom === 'rules') return go('rules');
    go(['rules', 'classes', 'avatars', 'patches', 'inventory', 'install', 'impact', 'pantheon', 'pushsettings', 'bug'].includes(state.tab) ? 'menu' : state.back || 'map');
  });
}

// Premier pas : liste d'étapes à cocher (d'après les actions réelles), puis récompense à récupérer.
function tutorialHtml() {
  const tu = state.me?.tutorial;
  if (!tu) return '';
  const done = tu.steps.filter((x) => x.done).length;
  const next = tu.steps.find((x) => !x.done);
  return `<details class="tutorial" ${state.tutorialOpen ? 'open' : ''}><summary><strong>${esc(t('tutorial.title'))}</strong> <span class="pill">${esc(t('tutorial.progress', { done, total: tu.steps.length }))}</span>${next ? ` <small class="muted">${esc(loc(next.title))}</small>` : ''}</summary>
    <ul>${tu.steps.map((x) => `<li class="${x.done ? 'done' : x === next ? 'next' : ''}"><span aria-hidden="true">${x.done ? '\u2713' : x === next ? '\u25B6' : '\u25CB'}</span> ${esc(loc(x.title))}${x === next ? `<p class="small muted">${esc(loc(x.description))}</p>` : ''}</li>`).join('')}</ul>
    <div class="row">${tu.complete ? `<button type="button" class="btn compact" data-tut="claim">${esc(t('tutorial.claim', { gold: fmtNum(tu.rewards.gold), xp: fmtNum(tu.rewards.xp) }))}</button>` : ''}
      <button type="button" class="btn compact ghost" data-tut="dismiss">${esc(t('tutorial.dismiss'))}</button></div></details>`;
}
function bindTutorial(view) {
  view.querySelector('.tutorial')?.addEventListener('toggle', (e) => { state.tutorialOpen = e.target.open; });
  view.querySelectorAll('[data-tut]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const res = await api(`/tutorial/${b.dataset.tut}`, {});
      setMe(res);
      if (b.dataset.tut === 'claim') flash(t('flash.reward'));
      view.querySelector('.tutorial')?.remove();
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
      b.disabled = false;
    }
  }));
}

async function renderMap() {
  const view = document.getElementById('view');
  const m = state.config.map;
  view.className = 'view';
  view.innerHTML = `
    <div class="map-wrap">
      <div class="map-scroll">
        <div class="map-inner" style="aspect-ratio:${m.width}/${m.height}">
          <svg class="map" viewBox="0 0 ${m.width} ${m.height}" role="group" aria-label="${esc(t('map.alt'))}">
            <image href="${esc(m.image)}" width="${m.width}" height="${m.height}" preserveAspectRatio="none"/>
            ${m.territories.map((tr) => `<path class="terr" data-id="${esc(tr.id)}" d="${esc(tr.path)}" tabindex="0" role="button" aria-label="${esc(loc(tr.name))}"/>`).join('')}
          </svg>
        </div>
      </div>
      <div class="zoom">
        <button type="button" data-zoom="1" aria-label="${esc(t('map.zoomIn'))}">+</button>
        <button type="button" data-zoom="-1" aria-label="${esc(t('map.zoomOut'))}">−</button>
      </div>
    </div>
    ${tutorialHtml()}
    <section class="info map-info" aria-live="polite"></section>`;

  bindTutorial(view);
  const inner = view.querySelector('.map-inner');
  const scroller = view.querySelector('.map-scroll');
  const svg = view.querySelector('svg.map');
  const applyZoom = () => { inner.style.width = state.zoom * 100 + '%'; };
  applyZoom();
  // Le zoom garde au centre de l'écran le point qui s'y trouvait.
  view.querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => {
    const cx = (scroller.scrollLeft + scroller.clientWidth / 2) / scroller.scrollWidth;
    const cy = (scroller.scrollTop + scroller.clientHeight / 2) / scroller.scrollHeight;
    state.zoom = Math.min(6, Math.max(1, state.zoom + Number(b.dataset.zoom) * 0.5));
    applyZoom();
    scroller.scrollLeft = cx * scroller.scrollWidth - scroller.clientWidth / 2;
    scroller.scrollTop = cy * scroller.scrollHeight - scroller.clientHeight / 2;
  }));

  const shape = (id) => m.territories.find((x) => x.id === id);
  const live = (id) => state.territories.find((x) => x.id === id) || {};
  const ownerOf = (id) => live(id).faction || null;
  // Voisins : ceux que le territoire cite dans map.json, et ceux qui le citent.
  const neighborsOf = (id) => m.territories
    .filter((x) => x.id !== id && ((shape(id)?.neighbors || []).includes(x.id) || (x.neighbors || []).includes(id)))
    .map((x) => x.id);
  const me = () => state.me.player || {};
  const myFaction = () => effFaction();
  // Mêmes règles que le serveur : un territoire « allié » est à ma faction ou est sa base ;
  // on n'entre ailleurs que si la cible touche un territoire allié.
  const isHome = (id) => ownerOf(id) === myFaction() || (state.map?.homeBases || {})[myFaction()] === id;
  const canEnter = (id) => isHome(id) || neighborsOf(id).some(isHome);
  let actionError = '';
  let actionNote = '';
  let buildOpen = null; // territoire dont le dépliant « Construction » est ouvert (gardé entre deux rafraîchissements)

  // Repères dessinés par-dessus la carte : ma position et les batailles en cours.
  const markers = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  markers.setAttribute('class', 'markers');
  svg.appendChild(markers);
  // Boucliers (insaisissable : doré qui brille ; contre-offensive possible : brisé) et pastilles des joueurs présents.
  const SHIELD = 'M12 2.5 4 5.5v5.8c0 4.6 3.2 8.4 8 10.2 4.8-1.8 8-5.6 8-10.2V5.5z';
  const SHIELD_L = 'M12 2.5 4 5.5v5.8c0 4.6 3.2 8.4 8 10.2L10.5 16 13 12 10.5 8z';
  const SHIELD_R = 'M12 2.5 20 5.5v5.8c0 4.6-3.2 8.4-8 10.2L10.5 16 13 12 10.5 8z';
  const shieldAt = (x, y, k, inner) => `<g transform="translate(${x} ${y}) scale(${k}) translate(-12 -12)">${inner}</g>`;
  let lastPos = new Map(); // dernière position de chaque pastille, pour animer les déplacements
  const fxQueue = []; // effets à jouer au prochain dessin (attaque, défense, appel à l'aide…)
  const drawMarkers = () => {
    const u = m.width / (inner.getBoundingClientRect().width || m.width); // unités de carte par pixel d'écran
    const parts = [];
    const pos = new Map();
    const now = serverNow();
    // Brouillard : épais et par-dessus tout chez l'ennemi (rien ne se voit), léger sous les repères pour ma faction.
    const fogTop = [];
    parts.push(`<defs><filter id="fog-blur" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="${5 * u}"/></filter></defs>`);
    for (const st of state.territories) {
      const sf = shape(st.id);
      if (!st.fog || !sf?.path) continue;
      const cx = sf.cx ?? sf.x, cy = sf.cy ?? sf.y;
      if (st.fog.hidden) fogTop.push(`<g class="fog-mark hidden"><path d="${esc(sf.path)}" fill="#6f7b90" fill-opacity=".92" filter="url(#fog-blur)"/><path d="${esc(sf.path)}" fill="#c3ccda" fill-opacity=".5" filter="url(#fog-blur)"/><text x="${cx}" y="${cy + 6 * u}" font-size="${18 * u}" text-anchor="middle">\u{1F32B}\uFE0F</text></g>`);
      else parts.push(`<g class="fog-mark ally"><path d="${esc(sf.path)}" fill="#eef3fa" fill-opacity=".38" filter="url(#fog-blur)"/></g>`);
    }
    for (const st of state.territories) {
      const s0 = shape(st.id);
      if (!s0) continue;
      const s = { ...s0, x: s0.cx ?? s0.x, y: s0.cy ?? s0.y }; // cx, cy : centre visuel du territoire (map.json)
      if (st.battle && st.battle.general?.avatar) {
        // Raid mené par un général (Serpents, Immaculée) : son portrait à la place de la croix.
        const r = 12 * u, id = `bg-${st.id}`, col = esc(faction(st.battle.attacker)?.color || '#e5484d');
        parts.push(`<g class="battle-mark general" transform="translate(${s.x + 22 * u} ${s.y - 16 * u})">
        <clipPath id="${esc(id)}"><circle r="${r}"/></clipPath>
        <circle r="${r + 2 * u}" fill="${col}" stroke="#fff" stroke-width="${1.5 * u}"/>
        <image href="${esc(st.battle.general.avatar)}" x="${-r}" y="${-r}" width="${2 * r}" height="${2 * r}" clip-path="url(#${esc(id)})" preserveAspectRatio="xMidYMin slice"/>
        <g transform="translate(${r * 0.8} ${r * 0.8})"><circle r="${4.5 * u}" fill="${col}" stroke="#fff" stroke-width="${u}"/>
        <path d="M${-2 * u} ${-2 * u}L${2 * u} ${2 * u}M${2 * u} ${-2 * u}L${-2 * u} ${2 * u}" stroke="#fff" stroke-width="${1.2 * u}" stroke-linecap="round"/></g></g>`);
      } else if (st.battle) {
        const k = 4 * u;
        parts.push(`<g class="battle-mark" transform="translate(${s.x} ${s.y - 20 * u})">
        <circle r="${9 * u}" fill="${esc(faction(st.battle.attacker)?.color || '#e5484d')}" stroke="#fff" stroke-width="${1.5 * u}"/>
        <path d="M${-k} ${-k}L${k} ${k}M${k} ${-k}L${-k} ${k}" stroke="#fff" stroke-width="${2 * u}" stroke-linecap="round"/></g>`);
      }
      // Capitale d'une faction : couronne dans sa couleur.
      const capOf = Object.entries(state.map?.capitals || {}).find(([, id]) => id === st.id)?.[0];
      if (capOf) {
        parts.push(`<g class="capital-mark" transform="translate(${s.x} ${s.y - 34 * u}) scale(${u * 0.9})"><path d="M-9 4L-11 -6L-5 -1L0 -9L5 -1L11 -6L9 4Z" fill="${esc(faction(capOf)?.color || '#f6c945')}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></g>`);
      }
      // Bâtiment : petite pastille à gauche du centre, avec un point par niveau dessous.
      if (st.build && BUILD_ICON[st.build.spec]) {
        const bx = s.x - 24 * u, by = s.y + 2 * u;
        const lv = st.build.level || 1;
        const dots = Array.from({ length: lv }, (_, i) => `<circle cx="${bx + (i - (lv - 1) / 2) * 4.2 * u}" cy="${by + 10.5 * u}" r="${1.5 * u}" fill="#f6c945" stroke="#12141c" stroke-width="${0.6 * u}"/>`).join('');
        parts.push(`<g class="build-mark"><circle cx="${bx}" cy="${by}" r="${7.5 * u}" fill="#12141cd9" stroke="#c9a25a" stroke-width="${1.1 * u}"/>
          <text x="${bx}" y="${by + 3.3 * u}" font-size="${9 * u}" text-anchor="middle">${BUILD_ICON[st.build.spec]}</text>${dots}</g>`);
      }
      // Trésor : un coffre (classique ou rare) à côté du centre.
      if (st.treasure) {
        const k = 15 * u;
        parts.push(`<image class="treasure-mark ${st.treasure.rarity}" href="assets/items/${st.treasure.rarity !== 'common' ? 'chest_rare' : 'chest'}.svg" x="${s.x + 12 * u}" y="${s.y - 4 * u}" width="${k}" height="${k}"/>`);
      }
      // Signalements de ma faction.
      const pingsHere =(state.map?.pings || []).filter((x) => x.territory === st.id);
      pingsHere.slice(0, 2).forEach((x, i) => parts.push(`<text class="ping-mark" x="${s.x + (24 + i * 17) * u}" y="${s.y + 4 * u}" font-size="${15 * u}" text-anchor="middle">${PING_ICON[x.kind] || '📍'}</text>`));
      const shielded = st.untouchableUntil && st.untouchableUntil > now;
      if (shielded) {
        parts.push(`<g class="shield-shine">${shieldAt(s.x - 24 * u, s.y - 18 * u, 1.0 * u, `<path d="${SHIELD}" fill="#f6c945" stroke="#fff" stroke-width="1.8"/>
          <path d="M12 6.5v12M7.5 11h9" stroke="#fff6cf" stroke-width="1.6" stroke-linecap="round" opacity=".8"/>
          <path d="M19 1.5l.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9z" fill="#fff"/>`)}</g>`);
      } else if (st.counter) {
        parts.push(`<g class="shield-broken">${shieldAt(s.x + 24 * u, s.y - 18 * u, 1.0 * u, `
          <path d="${SHIELD_L}" fill="#e5484d" stroke="#fff" stroke-width="1.8" transform="translate(-1.6 0) rotate(-5 12 12)"/>
          <path d="${SHIELD_R}" fill="#e5484d" stroke="#fff" stroke-width="1.8" transform="translate(1.6 .6) rotate(5 12 12)"/>`)}</g>`);
      }
      // Autres joueurs présents : jusqu'à 3 pastilles superposées, puis une pastille « + » s'il y en a plus de 3.
      // Les factions alternent dans la pile, pour que plusieurs camps restent visibles d'un coup d'œil.
      const groups = new Map();
      // Démon cendré : grand portrait cerclé de vert pastel (ses cheveux, Sothis), qui pulse au-dessus du territoire.
      if ((st.occupants || []).some((x) => x.demon)) {
        const dm = st.occupants.find((x) => x.demon);
        const r = 12 * u, cy = s.y - 30 * u, id = `demon-${st.id}`;
        parts.push(`<g class="demon-pin"><title>${esc(t('ashen.name'))}</title>
          <circle class="demon-aura" cx="${s.x}" cy="${cy}" r="${r + 7 * u}" fill="#a8f0d0" opacity=".35"/>
          <circle cx="${s.x}" cy="${cy}" r="${r + 2 * u}" fill="#0f1a16" stroke="#a8f0d0" stroke-width="${2.4 * u}"/>
          <clipPath id="${esc(id)}"><circle cx="${s.x}" cy="${cy}" r="${r}"/></clipPath>
          <image href="${esc(dm.avatar)}" x="${s.x - r}" y="${cy - r}" width="${2 * r}" height="${2 * r}" clip-path="url(#${esc(id)})" preserveAspectRatio="xMidYMin slice"/></g>`);
      }
      for (const o of (st.occupants || []).filter((x) => !x.me && !x.demon)) { if (!groups.has(o.faction)) groups.set(o.faction, []); groups.get(o.faction).push(o); }
      const others = [];
      for (let i = 0; others.length < (st.occupants || []).filter((x) => !x.demon).length; i += 1) {
        let added = false;
        for (const g of groups.values()) if (g[i]) { others.push(g[i]); added = true; }
        if (!added) break;
      }
      // Jauge de PV par faction sous les pastilles : PV cumulés de tous ses membres présents (joueurs et généraux).
      const pools = new Map();
      for (const o of st.occupants || []) {
        if (!o.hpMax) continue;
        const k = o.faction || '_';
        const p = pools.get(k) || { cur: 0, max: 0 };
        p.cur += o.hpCur; p.max += o.hpMax;
        pools.set(k, p);
      }
      if (pools.size) {
        const w = 34 * u, h = 4.2 * u, gap = 2 * u;
        let gy = s.y + (others.length ? 33 : 14) * u;
        for (const [f, p] of pools) {
          const pct = Math.max(0, Math.min(1, p.cur / p.max));
          const col = pct < 0.25 ? '#e5484d' : pct < 0.5 ? '#f5a524' : '#4caf7a';
          parts.push(`<g class="hp-pool"><title>${esc(t('hp.pool', { faction: loc(faction(f)?.name) || '', hp: p.cur, max: p.max }))}</title>
            <rect x="${s.x - w / 2 - 0.8 * u}" y="${gy - 0.8 * u}" width="${w + 1.6 * u}" height="${h + 1.6 * u}" rx="${1.6 * u}" fill="#12141cd9" stroke="${esc(faction(f)?.color || '#888')}" stroke-width="${0.9 * u}"/>
            <rect x="${s.x - w / 2}" y="${gy}" width="${w * pct}" height="${h}" rx="${1 * u}" fill="${col}"/></g>`);
          gy += h + gap + 1.6 * u;
        }
      }
      if (others.length) {
        const shown = others.slice(0, 3);
        const extra = others.length > 3;
        const slots = shown.length + (extra ? 1 : 0);
        const r = 8 * u, step = 11 * u;
        const y = s.y + 21 * u;
        const x0 = s.x - ((slots - 1) * step) / 2;
        shown.forEach((o, i) => {
          const cx = x0 + i * step;
          const id = `pin-${st.id}-${i}`;
          const key = o.gid ? `g:${o.gid}` : `p:${o.pseudo}`;
          pos.set(key, { x: cx, y });
          parts.push(`<g class="pin" data-k="${esc(key)}" ${o.gid ? `data-gprofile="${esc(o.gid)}"` : `data-profile="${esc(o.pseudo)}"`}><clipPath id="${esc(id)}"><circle cx="${cx}" cy="${y}" r="${r}"/></clipPath>
            <circle cx="${cx}" cy="${y}" r="${r + 1.2 * u}" fill="#fff"/>
            <image href="${occImg(o)}" x="${cx - r}" y="${y - r}" width="${2 * r}" height="${2 * r}" clip-path="url(#${esc(id)})" preserveAspectRatio="xMidYMin slice"/>
            <circle cx="${cx}" cy="${y}" r="${r - 0.6 * u}" fill="none" stroke="${esc(faction(o.faction)?.color || '#888')}" stroke-width="${2.6 * u}"/></g>`);
        });
        if (extra) {
          const cx = x0 + shown.length * step;
          const k = 3.6 * u;
          parts.push(`<g class="pin pin-more"><circle cx="${cx}" cy="${y}" r="${r + 1.2 * u}" fill="#fff"/><circle cx="${cx}" cy="${y}" r="${r}" fill="#1b2030"/>
            <path d="M${cx - k} ${y}H${cx + k}M${cx} ${y - k}V${y + k}" stroke="#fff" stroke-width="${1.8 * u}" stroke-linecap="round"/></g>`);
        }
      }
    }
    const p = me();
    const s0 = p.territory && shape(p.territory);
    const s = s0 && { ...s0, x: s0.cx ?? s0.x, y: s0.cy ?? s0.y };
    if (s && p.status !== 'dead') {
      pos.set('me', { x: s.x, y: s.y });
      parts.push(`<g data-k="me"><g transform="translate(${s.x} ${s.y})"><circle r="${8 * u}" fill="${esc(faction(myFaction()).color)}" stroke="#fff" stroke-width="${3 * u}"/>
        <circle r="${2.5 * u}" fill="#fff"/></g></g>`);
    }
    // Effets d'action : une icône qui grossit et s'efface au-dessus du territoire.
    const FX = { attack: '\u2694\uFE0F', defend: '\u{1F6E1}\uFE0F', rally: '\u{1F4EF}', build: '\u{1F528}', ping: '\u{1F4E3}' };
    while (fxQueue.length) {
      const f = fxQueue.shift();
      const c = f.territory && shape(f.territory);
      if (!c) continue;
      parts.push(`<g class="fx fx-${esc(f.kind)}" transform="translate(${c.cx ?? c.x} ${c.cy ?? c.y})"><circle class="fx-ring" r="${14 * u}" fill="none" stroke="#fff" stroke-width="${2 * u}"/>
        <text class="fx-icon" font-size="${26 * u}" text-anchor="middle" dominant-baseline="central">${FX[f.kind] || '\u2728'}</text></g>`);
    }
    parts.push(...fogTop);
    markers.innerHTML = parts.join('');
    // Déplacements : chaque pastille glisse en ligne droite depuis son ancienne position.
    markers.querySelectorAll('[data-k]').forEach((el) => {
      const now = pos.get(el.dataset.k);
      const was = lastPos.get(el.dataset.k);
      if (!now || !was || (Math.abs(now.x - was.x) < 1 && Math.abs(now.y - was.y) < 1)) return;
      el.style.transition = 'none';
      el.style.transform = `translate(${was.x - now.x}px, ${was.y - now.y}px)`;
      requestAnimationFrame(() => requestAnimationFrame(() => { el.style.transition = 'transform .9s linear'; el.style.transform = 'translate(0px, 0px)'; }));
    });
    lastPos = pos;
    markers.querySelectorAll('.fx').forEach((el) => setTimeout(() => el.remove(), 1400));
  };

  // Les actions secondaires (renforts payés, appel à l'aide, retours alternatifs) ont un bouton discret.
  const QUIET = new Set(['hire', 'rally', 'teleport', 'revive-renown', 'revive-ask']);
  const btn = (act, label, disabled) => `<button type="button" class="btn compact ${QUIET.has(act) || act.startsWith('heal') ? 'ghost' : ''}" data-act="${act}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;
  const bindActs = (box) => {
    box.querySelectorAll('[data-act]').forEach((el) => el.addEventListener('click', () => {
      box.querySelectorAll('[data-act]').forEach((x) => { x.disabled = true; });
      doAct(el.dataset.act);
    }));
    box.querySelectorAll('[data-goto-tab]').forEach((el) => el.addEventListener('click', () => go(el.dataset.gotoTab)));
  };
  const drawInfo = () => {
    const box = view.querySelector('.info');
    const tr = shape(state.selected);
    const p = me();
    const costs = state.map?.costs || {};
    const mine = state.me.character;
    // Tombé : trois façons de revenir (or, niveau de renommée, aide d'un allié), sauf si la faction est hors jeu.
    const banner = p.status === 'dead'
      ? (state.map?.exile
        ? `<p class="banner">${esc(t('camp.outExile'))}</p>
          <div class="row act-row"><button type="button" class="btn compact" data-goto-tab="exile">${esc(t('camp.chooseBanner'))}</button></div>`
        : p.factionOut ? `<p class="banner">${esc(t('camp.out'))}</p>` : `<p class="banner">${esc(t('camp.dead'))}</p>
          <div class="row act-row">${btn('revive-gold', costs.revive ? t('camp.reviveGold', { gold: fmtNum(costs.revive) }) : t('camp.reviveFree'), mine.gold < costs.revive)}
            ${btn('revive-renown', t('camp.reviveRenown'), mine.renown.level < 1)}
            ${btn('revive-ask', t(p.reviveAsked ? 'camp.reviveAsked' : 'camp.reviveAsk'), p.reviveAsked)}</div>`)
      : p.status === 'retreating' ? `<p class="banner">${withTimer('camp.retreating', {}, p.retreatUntil)}</p>` : '';
    if (!tr) { box.innerHTML = banner + `<p class="muted">${esc(t('map.hint'))}</p>`; bindActs(box); return; }
    const st = live(tr.id);
    const owner = st.faction ? faction(st.faction) : null;
    const near = neighborsOf(tr.id);
    const b = st.battle;
    const here = p.territory === tr.id;
    const phase = state.map?.campaign?.phase || 'open';
    const noAct = !(p.actions > 0) || phase === 'break';
    // Gardiens : défendre comme chez soi le territoire d'une autre faction attaqué (Loups de cendre pour l'Église de Seiros).
    const guarding = !!b && state.map?.guardians?.[myFaction()] === st.faction && b.defender === st.faction;
    const shielded = !!st.untouchableUntil && st.untouchableUntil > serverNow();
    const counterBonus = state.config.campaign?.counter?.attackBonus || 0;
    const capFaction = Object.entries(state.map?.capitals || {}).find(([, id]) => id === tr.id)?.[0];
    const bsp0 = state.config.campaign?.build?.specs || {};
    const tags = [capFaction ? `\u{1F451} ${loc(state.config.campaign?.capitalNames?.[capFaction]) || t('camp.capital', { faction: loc(faction(capFaction)?.name) })}` : '', st.importance > 1 ? t('camp.importance', { n: st.importance }) : '', st.annex ? t('camp.annex') : ''].filter(Boolean);
    const present = Object.entries(st.players || {}).map(([f, n]) => `<span class="who-here" title="${esc(loc(faction(f)?.name))}">
      ${flag(f) || `<span class="dot" style="--c:${esc(faction(f)?.color || '#888')}"></span>`}${n}</span>`).join('');

    // Ce que je peux faire ici : agir sur mon territoire, m'y déplacer s'il est voisin, ou m'y replier.
    let actions = '';
    if (p.status === 'retreating') {
      if (isHome(tr.id)) actions = btn('retreat', t('camp.retreat'), false);
    } else if (p.status === 'alive') {
      const fat = p.hp?.fatigue;
      const restless = !p.hp || (p.hp.pct >= 100 && !fat?.counted && !fat?.forcedUntil);
      if (here && st.faction === myFaction()) actions = btn('defend', t('camp.defend'), noAct) + btn('gather', t('camp.gather'), noAct || !!b) + (p.hp ? btn('rest', t('camp.rest'), noAct || !!b || restless) : '');
      else if (here && guarding) actions = btn('defend', t('camp.defend'), noAct);
      else if (here) actions = btn('attack', t('camp.attack'), noAct || (b && b.attacker !== myFaction()) || shielded || phase === 'closing')
        + (fat?.maxed ? `<p class="muted small">${esc(t('camp.exhausted', { n: fat.pct ?? fat.powerPct ?? 90 }))}</p>` : '');
      else if (near.includes(p.territory)) {
        actions = canEnter(tr.id) ? btn('move', t('camp.move'), noAct) : `<p class="muted small">${esc(t('camp.cantEnter'))}</p>`;
      }
      if (here) {
        // Sans dépenser d'action : payer un renfort (fortification chez soi, bataillon dans une attaque de sa faction)…
        const home = st.faction === myFaction() || guarding;
        if (home || (b && b.attacker === myFaction())) {
          const hired = b ? b.hired : st.garrisonHired;
          const price = home ? costs.fortify : costs.hire; // le Prêtre fortifie à moitié prix
          actions += btn('hire', t(home ? 'camp.hireDefense' : 'camp.hireAttack', { gold: fmtNum(price) }), hired >= (home ? costs.fortifyMax ?? costs.hireMax : costs.hireMax) || mine.gold < price);
        }
        // … et appeler sa faction à l'aide, une fois par bataille.
        if (b && (b.attacker === myFaction() || b.defender === myFaction())) actions += btn('rally', t(b.rallied ? 'camp.rallied' : 'camp.rally'), b.rallied);
        // Points de vie : se soigner soi-même (classes de soin).
        const hp = p.hp;
        if (hp && hp.pct < 100) {
          if (hp.selfHeal) actions += btn('heal-self', t('hp.healSelf', { hp: hp.selfHeal }), noAct);
        }
      }
      // Évêque noir : se téléporter vers un territoire de sa faction ou voisin de sa faction, sans dépenser d'action.
      if (!here && costs.teleport != null && myEffects().some((e) => e.kind === 'teleport') && canEnter(tr.id)) {
        actions += costs.teleportHp != null
          ? btn('teleport', t('camp.teleportHp', { hp: costs.teleportHp }), (p.hp?.hp ?? 0) <= costs.teleportHp)
          : btn('teleport', t(costs.teleport ? 'camp.teleport' : 'camp.teleportFree', { gold: fmtNum(costs.teleport) }), mine.gold < costs.teleport);
      }
    }
    // Généraux vaincus par ma faction : les épargner (ils rejoignent ma faction) ou les faire mourir.
    // Phase de la campagne, capacité du seigneur, objectif de la semaine, signalements de la faction.
    const lordInfo = state.map?.lord;
    const obj = state.map?.objective;
    const lordFac = lordInfo && faction(lordInfo.faction);
    const lordPortrait = lordInfo && (state.config.generals?.roster || []).find((x) => x.id === lordInfo.id)?.avatar;
    const lordHtml = lordInfo ? `<div class="strip lord ${lordInfo.activeUntil ? 'on' : ''}" style="--c:${esc(lordFac?.color || '#c9a25a')}" title="${esc(loc(lordInfo.ability.description))}">
        <img class="portrait" src="${esc(lordPortrait || '')}" alt="">
        <div><strong>${esc(loc(lordInfo.ability.title))}</strong>
        ${lordInfo.activeUntil ? `<small class="live">${esc(t('lord.activeShort'))} · <span data-until="${lordInfo.activeUntil}">${fmtLeft(lordInfo.activeUntil - serverNow())}</span></small>`
    : `<span class="xpbar"><i style="width:${Math.min(100, (lordInfo.gauge / lordInfo.max) * 100)}%"></i></span><small>${esc(t('lord.gauge', { n: lordInfo.gauge, max: lordInfo.max }))}</small>`}</div>
        ${lordFac?.logo ? `<img class="banner" src="${esc(lordFac.logo)}" alt="">` : ''}</div>` : '';
    const objHtml = obj ? `<div class="strip objective ${obj.done ? 'done' : ''}" style="--c:${esc(faction(myFaction())?.color || '#c9a25a')}"><span aria-hidden="true">\u{1F3AF}</span><div><strong>${esc(loc(obj.title))}</strong> <small>${obj.done ? esc(t('objective.done')) : `${obj.current} / ${obj.target}`}</small>
        <p class="small muted">${esc(loc(obj.description))}</p></div></div>` : '';
    // Église de Seiros : croisade en cours, ou l'Immaculée qui assiège Garreg-Mach.
    const ch = state.map?.church || {};
    const gAvatar = (id) => (state.config.generals?.roster || []).find((x) => x.id === id)?.avatar || '';
    const churchFac = faction('eglise');
    const churchHtml = ch.awakening ? `<div class="strip church awake" style="--c:${esc(churchFac?.color || '#fff')}"><img class="portrait" src="${esc(gAvatar('immaculate'))}" alt="">
        <div><strong>${esc(t(ch.immaculateForm ? 'church.awakeningForm' : 'church.awakening'))}</strong> <small>${esc(t('church.waves', { n: ch.awakening.waves, total: ch.awakening.total }))}</small>
        ${ch.awakening.next > serverNow() ? `<small class="live">${withTimer('church.next', {}, ch.awakening.next)}</small>` : ''}</div>
        ${churchFac?.logo ? `<img class="banner" src="${esc(churchFac.logo)}" alt="">` : ''}</div>`
      : ch.crusade ? `<div class="strip church" style="--c:${esc(faction(ch.crusade)?.color || '#fff')}"><img class="portrait" src="${esc(gAvatar('rhea'))}" alt="">
        <div><strong>\u271D\uFE0F ${esc(t('church.crusade'))}</strong>
        <p class="small muted">${flag(ch.crusade)}${esc(t('church.crusadeTarget', { faction: loc(faction(ch.crusade)?.name) }))}</p></div>
        ${churchFac?.logo ? `<img class="banner" src="${esc(churchFac.logo)}" alt="">` : ''}</div>` : '';
    const od = state.map?.overdrive;
    const odHtml = od ? `<div class="strip overdrive ${od.level === 'plus' ? 'plus' : ''}"><span class="od-bolt" aria-hidden="true">\u26A1</span>
        <div><strong>${esc(t(od.level === 'plus' ? 'overdrive.stripPlus' : 'overdrive.strip'))}</strong>
        <small>${esc(modText({ type: 'overdrive', ...od }).replace(/^Overdrive\+?\s?!\s?/, ''))}</small>
        ${od.until ? `<small class="live">${withTimer('overdrive.left', {}, od.until)}</small>` : od.crush ? `<small>${esc(t('overdrive.crush', { faction: loc(faction(od.crush)?.name) || od.crush, pct: od.crushEnd }))}</small>` : ''}</div></div>` : '';
    const phaseHtml = phase === 'closing' ? `<p class="banner">${esc(t('camp.closing'))}</p>`
      : phase === 'break' ? `<p class="banner">${withTimer('camp.break', {}, state.map.campaign.resetAt)}</p>` : '';
    const pingHtml = (state.map?.pings || []).length ? `<div class="chips pings">${state.map.pings.map((x) => `<button type="button" class="chip ping-chip" data-goto="${esc(x.territory)}">${PING_ICON[x.kind] || ''} ${esc(x.pseudo)} · ${esc(loc(shape(x.territory)?.name))}</button>`).join('')}</div>` : '';
    const pingBox = p.status !== 'dead' && (state.config.campaign?.pings?.kinds || []).length ? `<details class="ping-box"><summary>${esc(t('ping.title'))}</summary>
        <div class="row">${state.config.campaign.pings.kinds.map((k) => `<button type="button" class="btn compact ghost" data-act="ping:${esc(k)}">${PING_ICON[k]} ${esc(t(`ping.${k}`))}</button>`).join('')}</div></details>` : '';
    // Bataille : minuteur, chances de MON camp (jauge et libellé), force des deux côtés, victoire ou défaite certaine.
    const battleHtml = (bt, stt) => {
      const defMine = stt.faction === myFaction() || (state.map?.guardians?.[myFaction()] === stt.faction && bt.defender === stt.faction);
      const pct = defMine ? 100 - bt.chance : bt.chance;
      const sure = bt.decisive ? ((bt.decisive === 'win') === !defMine ? 'win' : 'lose') : null;
      const label = sure === 'win' ? t('camp.decisiveWin') : sure === 'lose' ? t('camp.decisiveLose') : pct >= 60 ? t('camp.odds.good') : pct >= 40 ? t('camp.odds.even') : t('camp.odds.bad');
      const tone = sure ? sure : pct >= 60 ? 'good' : pct >= 40 ? 'even' : 'bad';
      const gFace = '';
      return `<div class="small battle-line">${gFace}<p>${bt.general
        ? withTimer('camp.battleGeneral', { general: bt.general.name, attacker: loc(faction(bt.attacker)?.name), chance: bt.chance }, bt.endsAt)
        : withTimer(numKey('camp.battle', bt.attacker), { attacker: loc(faction(bt.attacker)?.name), chance: bt.chance }, bt.endsAt)}
        · ${esc(t('camp.forces', { attackers: bt.attackers, defenders: bt.defenders }))}</p>
        <div class="odds ${tone}"><span class="odds-bar"><i style="width:${pct}%"></i></span><b>${esc(label)} · ${pct} %</b></div>
        <p class="muted">${esc(t('camp.oddsLine', { attack: bt.power.attack, defense: bt.power.defense }))}</p>${triHtml(bt.triangle)}
        ${bt.overtime ? `<p class="overtime-line">\u23F1\uFE0F ${esc(t('camp.overtime'))}${bt.otLocked ? ` <b>${esc(t('camp.overtimeLocked'))}</b>` : ''}</p>` : ''}</div>`;
    };
    // Construction : un dépliant compact. Fermé, il montre le bâtiment, son niveau et son bonus ; ouvert, le bonus de chaque
    // niveau et l'amélioration. Sur son territoire sans bâtiment, il propose les spécialités (hors bataille, jusqu'au niveau 3).
    const canBuild = here && p.status === 'alive' && st.faction === myFaction() && !b && !!costs.build;
    const buildHtml = (() => {
      const specs = Object.fromEntries(Object.entries(bsp0).filter(([, sp]) => !sp.hpRegen || p.hp || st.build?.spec)); // Infirmerie : seulement avec les PV
      const max = costs.buildMax || state.config.campaign?.build?.maxLevel || 3;
      if (st.build) {
        const sp = specs[st.build.spec] || bsp0[st.build.spec];
        if (!sp) return '';
        const lvl = st.build.level || 1;
        const levels = Array.from({ length: max }, (_, i) => `<li class="${i + 1 === lvl ? 'on' : i + 1 < lvl ? 'done' : ''}"><small>${esc(t('build.lvl', { level: i + 1 }))}</small>${esc(buildBonus(sp, i + 1))}</li>`).join('');
        const up = canBuild && lvl < max ? btn(`build:${st.build.spec}`, t('build.upgrade', { name: loc(sp.name), level: lvl + 1, gold: fmtNum(costs.build[lvl]) }), noAct || mine.gold < costs.build[lvl]) : '';
        return `<details class="build-box" ${buildOpen === tr.id ? 'open' : ''}><summary><span class="b-ico" aria-hidden="true">${BUILD_ICON[st.build.spec] || ''}</span>
          <span class="b-main"><b>${esc(loc(sp.name))}</b> <small>${esc(t('build.levelOf', { level: lvl, max }))}</small></span><span class="b-fx">${esc(buildBonus(sp, lvl))}</span></summary>
          <div class="b-body"><p class="small muted">${esc(loc(sp.description))}</p><ol class="b-levels">${levels}</ol>
          ${up ? `<div class="row act-row">${up}</div>` : lvl >= max ? `<p class="small muted">${esc(t('build.maxed'))}</p>` : ''}</div></details>`;
      }
      // Sans bâtiment : un seul bouton « Construire », qui ouvre le menu des spécialités (showBuildMenu).
      if (!canBuild) return '';
      return `<div class="row act-row"><button type="button" class="btn compact ghost build-open" data-build-menu>\u{1F3D7}️ ${esc(t('build.open', { gold: fmtNum(costs.build[0]) }))}</button></div>`;
    })();
    // Menu de construction : une ligne par spécialité (icône, nom, bonus au niveau 1, prix), un « ? » qui déplie le bonus
    // de chaque niveau, et un bouton Retour pour annuler.
    const showBuildMenu = () => {
      document.getElementById('build-overlay')?.remove();
      const specs = Object.entries(bsp0).filter(([, sp]) => !sp.hpRegen || p.hp);
      const max = costs.buildMax || 3;
      const price = costs.build[0];
      const off = noAct || mine.gold < price;
      const overlay = document.createElement('div');
      overlay.id = 'build-overlay';
      overlay.className = 'overlay';
      overlay.innerHTML = `<div class="modal build-menu" role="dialog" aria-modal="true" aria-label="${esc(t('build.title'))}">
        <div class="bm-head"><h2>\u{1F3D7}️ ${esc(t('build.title'))}</h2><small class="muted">${esc(loc(tr.name))} · ${esc(t('build.hint', { gold: fmtNum(price) }))}</small></div>
        <ul class="bm-list">${specs.map(([id, sp]) => `<li class="bm-item">
          <div class="bm-row"><span class="b-ico" aria-hidden="true">${BUILD_ICON[id] || ''}</span>
            <span class="b-main"><b>${esc(loc(sp.name))}</b><small>${esc(buildBonus(sp, 1))}</small></span>
            <button type="button" class="bm-help" data-help="${esc(id)}" aria-expanded="false" aria-label="${esc(t('build.help', { name: loc(sp.name) }))}">?</button>
            <button type="button" class="btn compact" data-build="${esc(id)}" ${off ? 'disabled' : ''}>${esc(t('build.do'))}</button></div>
          <div class="bm-more" hidden><p class="small muted">${esc(loc(sp.description))}</p>
            <ol class="b-levels">${Array.from({ length: max }, (_, i) => `<li class="${i === 0 ? 'on' : ''}"><small>${esc(t('build.lvl', { level: i + 1 }))} · ${esc(fmtNum(costs.build[i]))} ${esc(t('build.gold'))}</small>${esc(buildBonus(sp, i + 1))}</li>`).join('')}</ol></div></li>`).join('')}</ul>
        ${off ? `<p class="small note">${esc(t(noAct ? 'build.noAction' : 'build.noGold'))}</p>` : ''}
        <button type="button" class="btn ghost" data-back>← ${esc(t('build.back'))}</button></div>`;
      document.body.appendChild(overlay);
      const close = () => overlay.remove();
      overlay.querySelector('[data-back]').addEventListener('click', close);
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
      overlay.querySelectorAll('[data-help]').forEach((h) => h.addEventListener('click', () => {
        const more = h.closest('.bm-item').querySelector('.bm-more');
        more.hidden = !more.hidden;
        h.setAttribute('aria-expanded', String(!more.hidden));
      }));
      overlay.querySelectorAll('[data-build]').forEach((x) => x.addEventListener('click', () => { close(); doAct(`build:${x.dataset.build}`); }));
    };
    // Soigneur sur son territoire : un bouton par allié blessé présent (les plus blessés d'abord).
    const healHtml = here && p.status === 'alive' && p.hp?.heal ? (() => {
      const hurt = (st.occupants || []).filter((o) => !o.me && o.hp != null && o.hp < 100 && o.faction === myFaction()).sort((x, y) => x.hp - y.hp).slice(0, 6);
      return hurt.length ? `<div class="row act-row heal-row">${hurt.map((o) => btn(`heal:${o.general ? `g:${o.gid}` : o.pseudo}`, t('hp.heal', { name: o.pseudo, hp: p.hp.heal, pct: o.hp }), noAct)).join('')}</div>` : '';
    })() : '';
    // Allié en repli sur mon territoire : l'aider à se mettre à l'abri (1 action).
    const escortHtml = here && p.status === 'alive' ? (() => {
      const mates = (st.occupants || []).filter((o) => !o.me && !o.general && o.retreating && o.faction === myFaction()).slice(0, 6);
      return mates.length ? `<div class="row act-row heal-row">${mates.map((o) => btn(`escort:${o.pseudo}`, t('camp.escort', { name: o.pseudo }), noAct)).join('')}</div>` : '';
    })() : '';
    const verdicts = (state.map?.verdicts || []).map((vd) => `<div class="verdict">
        <img src="${esc(vd.avatar)}" alt="">
        <div><strong>${esc(vd.name)}</strong> <small>${flag(vd.faction)}${esc(className(vd.class))} · ${esc(t('menu.playerRenown', { level: vd.level }))}</small>
          <p class="small">${withTimer('camp.verdictHint', {}, vd.until)}</p>
          <div class="row"><button type="button" class="btn compact" data-verdict="${esc(vd.id)}" data-spare="1">${esc(t('camp.spare'))}</button>
            <button type="button" class="btn compact ghost" data-verdict="${esc(vd.id)}" data-spare="0">${esc(t('camp.execute'))}</button></div></div></div>`).join('');
    // Strike down! : vaincus en repli sur mon territoire, même présentation que les généraux à épargner.
    const strikes = (state.map?.strikes || []).map((sd) => `<div class="verdict strike">
        <img src="${avatarUrl(sd.avatar)}" alt="">
        <div><strong>${esc(sd.pseudo)}</strong> <small>${flag(sd.faction)}${esc(className(sd.class))} · ${esc(t('menu.playerRenown', { level: sd.level }))}</small>
          <p class="small">${withTimer('camp.strikeHint', { hp: sd.hp }, sd.until)}</p>
          <div class="row"><button type="button" class="btn compact danger" data-strike="${esc(sd.target || sd.pseudo)}">${esc(t('camp.strike', { n: sd.damage }))}</button></div></div></div>`).join('');
    // Patch 4.7 : choix de faction (24 premières heures de la campagne), puis rappel du bonus obtenu.
    const fp = state.me.player?.factionPick;
    const tierName = (x) => (x ? t(`pick.tier.${x}`) : t('pick.tier.none'));
    const rewardName = (rw) => (rw?.weapon ? loc(weaponDef(rw.weapon)?.name) : rw?.buff ? loc(state.config.campaign?.factionChange?.buffs?.[rw.buff]?.name) : '');
    const pickHtml = fp?.open ? `<div class="strip pick-open"><span aria-hidden="true">\u{1F504}</span><div><strong>${esc(t('pick.title'))}</strong> <small>${withTimer('pick.stripLeft', {}, fp.until)}</small></div><button type="button" class="btn compact" data-pick-open>${esc(t('pick.open'))}</button></div>`
      : fp?.done && fp.until && fp.reward ? `<div class="strip pick-done"><span aria-hidden="true">\u{1F381}</span><div><strong>${esc(t('pick.doneTitle', { tier: tierName(fp.tier) }))}</strong> <small>${esc(rewardName(fp.reward))}${fp.reward.weapon ? ' · ' + esc(t('pick.keepHint')) : ''}</small></div></div>` : '';
    box.innerHTML = `${banner}${phaseHtml}${pickHtml}<div class="strips">${odHtml}${churchHtml}${lordHtml}${objHtml}</div>${pingHtml}${strikes ? `<section class="verdicts strikes"><h3>${esc(t('camp.strikeTitle'))}</h3>${strikes}</section>` : ''}${verdicts ? `<section class="verdicts"><h3>${esc(t('camp.verdictTitle'))}</h3>${verdicts}</section>` : ''}
      <div class="terr-head"><h3>${esc(loc(tr.name))}</h3>${here ? `<span class="pill">${esc(t('camp.you'))}</span>` : ''}</div>
      <p class="muted small">${owner
    ? `${esc(t('map.owned'))} ${flag(owner.id)}<span style="color:${esc(owner.color)}">${esc(loc(owner.name))}</span>`
    : esc(t('map.neutral'))}${tags.length ? ' · ' + esc(tags.join(' · ')) : ''}${present ? ` · ${present}` : ''}</p>
      ${(st.occupants || []).length ? `<div class="present-list" aria-label="${esc(t('camp.present'))}">${st.occupants.map(occCard).join('')}</div>` : ''}
      ${st.ashen ? `<p class="small note ashen-note">\u{1F525} ${withTimer('ashen.raid', { faction: loc(faction(st.ashen.faction)?.name) || '' }, st.ashen.until)}</p>` : ''}
      ${b?.ashen ? `<p class="small note ashen-note">\u{1F525} ${esc(t('ashen.battle', { faction: loc(faction(b.ashen)?.name) || '' }))}</p>` : ''}
      ${b ? battleHtml(b, st) : ''}
      ${shielded ? `<p class="small note">${withTimer('camp.untouchable', {}, st.untouchableUntil)}</p>` : ''}
      ${st.fog?.hidden ? `<p class="small note fog-note">\u{1F32B}\uFE0F ${esc(t('fog.hidden'))}</p>` : st.fog ? `<p class="small note fog-note">\u{1F32B}\uFE0F ${st.fog.until ? withTimer('fog.allyTimer', {}, st.fog.until) : esc(t('fog.allyBattle'))}</p>` : ''}
      ${st.treasure ? (here && st.faction === myFaction() && p.status === 'alive'
        ? `<div class="treasure-box ${st.treasure.rarity}"><img src="assets/items/${st.treasure.rarity !== 'common' ? 'chest_rare' : 'chest'}.svg" alt=""><div><strong>${esc(chestTitle(st.treasure))}</strong><small>${st.treasure.weapon ? esc(chestLoot(st.treasure)) : withTimer('treasure.until', {}, st.treasure.until)}</small></div><button type="button" class="btn compact" data-treasure>${esc(t('treasure.open'))}</button></div>`
        : `<p class="small note">${esc(st.treasure.weapon ? t('treasure.seenLoot', { chest: chestTitle(st.treasure), loot: chestLoot(st.treasure), faction: loc(faction(st.faction)?.name) || '?' }) : t(st.treasure.rarity === 'rare' ? 'treasure.seenRare' : 'treasure.seen', { faction: loc(faction(st.treasure.faction)?.name) }))}</p>`) : ''}
      ${st.supplyCut ? `<p class="small note">${esc(t('camp.supplyCut', { pct: state.config.campaign?.comeback?.supply?.defensePct ?? 15 }))}</p>` : ''}
      ${st.counter && !shielded ? `<p class="small note">${esc(t('camp.counter', { pct: st.counterPct || counterBonus }))}</p>` : ''}
      ${p.rewardDebuff > 0 ? `<p class="small note">${esc(t('camp.rewardDebuff', { n: p.rewardDebuff }))}</p>` : ''}
      ${actions ? `<div class="row act-row">${actions}</div>` : ''}
      ${healHtml}${escortHtml}
      ${buildHtml}
      ${pingBox}
      ${near.length ? `<div class="chips">${near.map((id) => {
    const o = ownerOf(id) ? faction(ownerOf(id)) : null;
    return `<button type="button" class="chip" data-goto="${esc(id)}">${o ? flag(ownerOf(id)) : `<span class="dot" style="--c:#6b7287"></span>`}${esc(loc(shape(id).name))}</button>`;
  }).join('')}</div>` : `<p class="muted small">${esc(t('map.noNeighbors'))}</p>`}`;
    box.querySelectorAll('[data-goto]').forEach((el) => el.addEventListener('click', () => select(el.dataset.goto, true)));
    box.querySelector('.build-box')?.addEventListener('toggle', (e) => { buildOpen = e.currentTarget.open ? tr.id : null; });
    box.querySelector('[data-build-menu]')?.addEventListener('click', showBuildMenu);
    box.querySelector('[data-pick-open]')?.addEventListener('click', () => showFactionPick(() => { if (state.tab === 'map' && inner.isConnected) refresh(); }));
    // Ouverture automatique une fois par campagne.
    if (fp?.open && localStorage.getItem('pickSeen') !== String(state.me.player.campaignId)) {
      localStorage.setItem('pickSeen', String(state.me.player.campaignId));
      showFactionPick(() => { if (state.tab === 'map' && inner.isConnected) refresh(); });
    }
    box.querySelector('[data-treasure]')?.addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      try {
        const res = await api('/treasure/open', {});
        sfx('chest');
        setMe(res);
        setMap(res.map);
        flash(t(res.treasure.rarity === 'mythic' ? 'treasure.openedMythic' : res.treasure.rarity === 'rare' ? 'treasure.openedRare' : 'treasure.opened', { items: [...res.treasure.loot.map(itemName), ...(res.treasure.weapons || []).map((w) => `\u{2694}\u{FE0F} ${loc(weaponDef(w)?.name) || w}`)].join(', ') }));
      } catch (err) {
        if (err.status === 401) return sessionLost();
        flash(err.message, 'error');
      }
      if (state.tab === 'map' && inner.isConnected) refresh();
    });
    box.querySelectorAll('[data-strike]').forEach((el) => el.addEventListener('click', async () => {
      box.querySelectorAll('[data-strike]').forEach((x) => { x.disabled = true; });
      try {
        const res = await api('/strike', { target: el.dataset.strike });
        setMe(res);
        setMap(res.map);
        if (res.strike.anim) playStrikeAnim(res.strike.anim, false);
        if (res.strike.mirrored) { flash(t('flash.strikeMirrored', { name: res.strike.target, hp: res.strike.mirrored })); } else
        flash([t(res.strike.ko ? 'flash.strikeKo' : res.strike.crit ? 'flash.strikeCrit' : 'flash.strike', { name: res.strike.target, hp: res.strike.hp }), res.strike.hits > 1 ? t('flash.strikeTwice') : '', res.strike.poisoned ? t('flash.strikePoison', { name: res.strike.target }) : '', res.strike.riposte ? t('flash.strikeRiposte', { name: res.strike.target, hp: res.strike.riposte }) : '', res.strike.stolen ? t('flash.strikeStolen', { gold: res.strike.stolen }) : '', res.strike.reaped ? t('flash.strikeReaped', res.strike.reaped) : '', res.strike.boosted ? t('flash.strikeBoosted') : ''].filter(Boolean).join(' '));
      } catch (err) {
        if (err.status === 401) return sessionLost();
        flash(err.message, 'error');
      }
      if (state.tab === 'map' && inner.isConnected) refresh();
    }));
    box.querySelectorAll('[data-verdict]').forEach((el) => el.addEventListener('click', async () => {
      box.querySelectorAll('[data-verdict]').forEach((x) => { x.disabled = true; });
      actionError = '';
      try {
        const spare = el.dataset.spare === '1';
        const res = await api('/general/verdict', { general: el.dataset.verdict, spare });
        setMe(res);
        setMap(res.map);
        flash(t(spare ? 'flash.verdictSpare' : 'flash.verdictKill'));
      } catch (err) {
        if (err.status === 401) return sessionLost();
        flash(err.message, 'error');
      }
      if (state.tab === 'map' && inner.isConnected) refresh();
    }));
    bindActs(box);
  };
  // Colore chaque territoire selon sa faction, et met en évidence le territoire choisi et ses voisins.
  const paint = () => {
    const near = new Set(state.selected ? neighborsOf(state.selected) : []);
    svg.querySelectorAll('.terr').forEach((p) => {
      const o = ownerOf(p.dataset.id);
      p.style.fill = o ? faction(o).color : '';
      p.classList.toggle('owned', !!o);
      p.classList.toggle('selected', p.dataset.id === state.selected);
      p.classList.toggle('neighbor', near.has(p.dataset.id));
    });
    // Le territoire choisi passe au-dessus des autres pour que son contour reste entier ; les repères restent tout en haut.
    const sel = svg.querySelector('.terr.selected');
    if (sel) svg.appendChild(sel);
    svg.appendChild(markers);
  };
  const refresh = () => { paint(); drawMarkers(); drawInfo(); };
  const select = (id, reveal) => {
    state.selected = id;
    actionError = '';
    actionNote = '';
    paint();
    drawInfo();
    if (reveal) svg.querySelector('.terr.selected')?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
    if (!state.viewedTerritory) { state.viewedTerritory = true; track('territory_viewed'); }
  };
  // Envoie une action de campagne ; le serveur renvoie le joueur et la carte à jour.
  const doAct = async (act) => {
    const [path, body] = act === 'move' ? ['/move', { to: state.selected }]
      : act === 'retreat' ? ['/retreat', { to: state.selected }]
        : act === 'teleport' ? ['/teleport', { to: state.selected }]
        : act === 'rally' ? ['/rally', {}]
          : act.startsWith('revive-') ? ['/revive', { mode: act.slice(7) }]
            : act.startsWith('build:') ? ['/act', { action: 'build', spec: act.slice(6) }]
              : act === 'heal-self' ? ['/act', { action: 'heal' }]
              : act.startsWith('heal:') ? ['/act', { action: 'heal', target: act.slice(5) }]
              : act.startsWith('escort:') ? ['/act', { action: 'escort', target: act.slice(7) }]
              : act.startsWith('ping:') ? ['/ping', { territory: state.selected, kind: act.slice(5) }] : ['/act', { action: act }];
    actionError = '';
    actionNote = '';
    try {
      let res;
      try { res = await api(path, body); } catch (err) {
        // Quitter un territoire où l'on combat : confirmation, puis les actions de combat y sont annulées.
        // Anti-bait : partir d'une attaque où l'on a des défenseurs en face coûte cher, ou fait perdre la bataille si l'on est le dernier.
        const lk = { engaged: 'engage', flee_cost: 'flee.cost', flee_lose: 'flee.lose' }[err.code];
        if (!lk || !(await confirmBox({ title: t(`${lk}.title`), body: t(`${lk}.body`, { territory: loc(shape(me().territory)?.name), actions: state.config.campaign?.flee?.actions ?? 3, hp: state.config.campaign?.flee?.hp ?? 8 }), ok: t(lk === 'engage' ? 'engage.leave' : `${lk}.ok`), cancel: t('engage.stay') }))) throw err;
        res = await api(path, { ...body, leave: true });
      }
      const from = me().territory;
      setMe(res);
      setMap(res.map);
      if (res.cancelled) flash(t('engage.cancelled'));
      if (res.fled === 'lost') flash(t('flee.lost'), 'error');
      if (res.fled === 'paid') flash(t('flee.paid', { actions: res.fleeCost.actions, hp: res.fleeCost.hp }));
      sfx({ attack: 'attack', defend: 'defend', gather: 'gather', move: 'move', retreat: 'move', teleport: 'move' }[act]);
      if (['attack', 'defend', 'rally'].includes(act) || act.startsWith('build:')) fxQueue.push({ kind: act.split(':')[0], territory: from });
      if (res.bonus) flash(t('camp.bonus', { gold: res.bonus }));
      if ((res.relFx || []).length) flash(res.relFx.map((x) => t(`relfx.${x.kind}`, { ...x, ...(x.to ? { to: terrName(x.to) } : {}) })).join(' · ')); // bonus de soutien déclenchés
      if (res.free) flash(t('camp.freeMove')); // déplacement gratuit (Chevalier pégase, Chevalier faucon)
      if ((res.helpers || []).length) flash(t('rally.helpers', { names: res.helpers.join(', ') })); // généraux accourus
      if (act.startsWith('ping:')) { flash(t('ping.sent')); fxQueue.push({ kind: 'ping', territory: state.selected }); }
      // De retour en jeu : la carte se place sur le territoire où l'on réapparaît.
      if (act.startsWith('revive-') && res.player.status === 'alive') state.selected = res.player.territory;
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
    }
    if (state.tab === 'map' && inner.isConnected) refresh();
  };
  const reload = async () => {
    try {
      setMap(await api('/map'));
    } catch (err) {
      if (err.status === 401) sessionLost();
      return;
    }
    if (state.tab !== 'map' || !inner.isConnected) return;
    drawTopbar();
    // À l'ouverture, le territoire où je me trouve est sélectionné.
    if (!shape(state.selected) && me().territory) state.selected = me().territory;
    refresh();
  };
  mapView = { reload };

  svg.addEventListener('click', (e) => {
    const p = e.target.closest('.terr');
    if (p) select(p.dataset.id);
  });
  svg.addEventListener('keydown', (e) => {
    const p = e.target.closest('.terr');
    if (p && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); select(p.dataset.id); }
  });
  view.querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', drawMarkers));
  refresh();
  await reload();
  // À l'arrivée sur la carte : déjà un peu zoomée, et centrée sur ma position (ou sur la carte si je n'en ai pas).
  if (inner.isConnected) {
    state.zoom = Math.max(state.zoom, 2.5);
    applyZoom();
    const here = me().territory && shape(me().territory);
    const fx = here ? (here.cx ?? here.x) / m.width : 0.5;
    const fy = here ? (here.cy ?? here.y) / m.height : 0.5;
    scroller.scrollLeft = fx * scroller.scrollWidth - scroller.clientWidth / 2;
    scroller.scrollTop = fy * scroller.scrollHeight - scroller.clientHeight / 2;
    drawMarkers();
  }
}

async function renderMenu() {
  const view = document.getElementById('view');
  view.className = 'view scroll';

  const draw = () => {
    const ch = state.me.character;
    const f = faction(ch.faction);
    const counts = Object.fromEntries(state.config.factions.map((x) => [x.id, 0]));
    for (const tr of state.territories) if (tr.faction) counts[tr.faction] += 1;
    const points = state.map?.points || {};
    const rk = state.map?.ranking;
    const pk = state.map?.perks;
    // Titres gagnés (distinctions), avec leur nombre quand on les a obtenus plusieurs fois.
    const dist = (state.me.distinctions || []).map(distPill).filter(Boolean);
    const myFeats = [...(state.me.feats || [])].sort((a, b) => b.tier - a.tier);
    const featsTotal = (state.config.feats || []).length;
    const playable = state.config.factions.filter((x) => !x.npc && (!x.secret || x.id === ch.faction || points[x.id] > 0));
    // Factions non jouables ou secrète : affichées seulement si elles tiennent un territoire ou ont des joueurs.
    const shownFactions = state.config.factions.filter((x) => (!x.secret && !x.npc) || x.id === ch.faction || counts[x.id] > 0
      || state.players.some((p) => p.faction === x.id));
    view.innerHTML = `
      <details class="menu-fold" data-fold="help" ${state.menuFold?.help ? 'open' : ''}><summary><span>\u2139\uFE0F ${esc(t('menu.helpFold'))}</span></summary>
        <div class="fold-body">
          <label class="lang-row"><span>🌐 ${esc(t('lang.label'))}</span><select class="lang" data-lang aria-label="${esc(t('lang.label'))}">${state.config.languages.map((l) => `<option value="${esc(l.code)}" ${l.code === state.lang ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>
          ${sfxRow()}
          <button class="btn ghost" type="button" data-rules>\u{1F4DC} ${esc(t('menu.rules'))}</button>
          <button class="btn ghost" type="button" data-pushsettings>\u{1F514} ${esc(t('menu.notifications'))}</button>
          <button class="btn ghost" type="button" data-install>\u{1F4F2} ${esc(t('menu.install'))}</button>
          <button class="btn ghost" type="button" data-bug>\u{1F41E} ${esc(t('menu.bug'))}</button>
        </div></details>
      <details class="menu-fold" data-fold="conquests" ${state.menuFold?.conquests ? 'open' : ''}><summary><span>\u{1F3C6} ${esc(t('menu.conquestFold'))}</span></summary>
        <div class="fold-body">
          <button class="btn ghost" type="button" data-impact>\u{1F4CA} ${esc(t('menu.impact'))}</button>
          <button class="btn ghost" type="button" data-pantheon>\u{1F3DB}\uFE0F ${esc(t('menu.pantheon'))}</button>
        </div></details>
      <button class="btn ghost" type="button" data-inventory>\u{1F392} ${esc(t('inv.menu'))}</button>
      <button class="btn ghost" type="button" data-patches>\u{1F4F0} ${esc(t('menu.patches'))}${patchUnread() ? `<span class="new-dot" title="${esc(t('patch.new'))}"></span>` : ''}</button>

      <section class="card">
        <h2>${esc(t('menu.character'))}</h2>
        <div class="profile">
          <img class="avatar" src="${avatarUrl(ch.avatar)}" alt="">
          <div><h3>${esc(ch.pseudo)}</h3><span class="pill">${flag(f.id)}${esc(loc(f.name))}</span>
            ${state.me.player?.exile ? `<span class="pill">${esc(t('exile.tag'))} · ${esc(loc(faction(effFaction()).name))}</span>` : ''}</div>
        </div>
        <dl class="kv">
          <dt>${esc(t('menu.class'))}</dt><dd>${esc(className(ch.class))}</dd>
          <dt>${esc(t('menu.birthday'))}</dt><dd>${esc(fmtDate(ch.birthday))}</dd>
          <dt>${esc(t('menu.gold'))}</dt><dd>${fmtNum(ch.gold)}</dd>
          <dt>${esc(t('menu.renown'))}</dt><dd>${esc(t('menu.renownValue', ch.renown))}</dd>

          <dt>${esc(t('menu.email'))}</dt><dd>${esc(state.me.user.email)}</dd>
        </dl>
        <div class="row">
          <button class="btn ghost" type="button" data-avatars>${esc(t('avatars.change'))}</button>
          <button class="btn ghost" type="button" data-classes>${esc(t('classes.change'))}</button>
          <button class="btn ghost" type="button" data-menu-rename>${esc(t('rename.open', { gold: fmtNum(state.config.player?.renameGold ?? 750) }))}</button>
        </div>
      </section>
      <details class="menu-fold" data-fold="feats" data-feats-mine ${state.menuFold?.feats ? 'open' : ''}><summary><span>\u{1F3C6} ${esc(t('feats.title', { got: myFeats.length, total: featsTotal }))}</span></summary>
        <div class="fold-body">
          ${dist.length ? `<div class="pf-dists">${dist.join('')}</div>` : ''}
          ${(() => { const opts = (state.me.distinctions || []).filter((x) => distDef(x.id)?.title); const cur = state.me.player?.title || '';
    return opts.length ? `<label class="title-pick small">${esc(t('title.label'))} <select data-title-pick><option value="">${esc(t('title.none'))}</option>${opts.map((x) => `<option value="${esc(x.id)}" ${x.id === cur ? 'selected' : ''}>${esc(titleOf(x.id))} (${esc(loc(distDef(x.id).name))})</option>`).join('')}</select></label>` : ''; })()}
          <div class="feat-grid" data-feat-grid><p class="muted small">${esc(t('common.loading'))}</p></div>
        </div></details>

      <section class="card">
        <h2>${esc(t('menu.effects'))}</h2>
        <p class="muted small">${esc(t('menu.effectsHint'))}</p>
        ${(ch.path || []).map((id) => klass(id)).filter((c) => c && effectText(c)).map((c) => `
          <div class="fx-line">${classIcon(c)}<div><strong>${esc(loc(c.name))}</strong><span class="small">${esc(effectText(c))}</span></div></div>`).join('') || `<p class="muted small">${esc(t('menu.noEffects'))}</p>`}
      </section>

      <section class="card relations">
        <h2>\u{1F490} ${esc(t('rel.title'))}</h2>
        <p class="muted small">${esc(t('rel.hint'))}</p>
        ${state.relations ? (state.relations.generals.length ? `<div class="rel-grid">${state.relations.generals.map(relTile).join('')}</div>` : `<p class="muted small">${esc(t('rel.none'))}</p>`) : `<p class="muted small">${esc(t('common.loading'))}</p>`}
        ${state.relations ? `<h3 class="rel-sub">${esc(t('prel.title'))}</h3>
        ${(state.relations.players || []).length ? `<div class="rel-grid">${state.relations.players.map(playerTile).join('')}</div>` : `<p class="muted small">${esc(t('prel.none'))}</p>`}` : ''}
      </section>

      <section class="card">
        <h2>${esc(t('menu.faction'))}</h2>
        <div class="faction-line">${factionHero(f, `<strong class="faction-name">${esc(loc(f.name))}</strong><span class="faction-desc">${esc(loc(f.description))}</span>`)}</div>
        ${state.map?.objective ? `<div class="strip objective ${state.map.objective.done ? 'done' : ''}"><span aria-hidden="true">\u{1F3AF}</span><div><strong>${esc(t('objective.title'))} : ${esc(loc(state.map.objective.title))}</strong>
            <p class="small">${esc(loc(state.map.objective.description))}</p>
            <div class="progress"><span class="xpbar"><i style="width:${(state.map.objective.current / state.map.objective.target) * 100}%"></i></span><small class="muted">${state.map.objective.done ? esc(t('objective.done')) : `${state.map.objective.current} / ${state.map.objective.target}`}</small></div>
            <small class="muted">${esc(t('objective.reward', { points: state.map.objective.points, gold: state.map.objective.gold }))}</small></div></div>` : ''}
        ${pk ? `<ul class="perks">
          ${pk.outnumberedMax ? `<li>${esc(t('perk.outnumbered', { n: fmtNum(pk.powerBonus), max: pk.outnumberedMax }))}</li>` : ''}
          ${pk.neverOut ? `<li>${esc(t('perk.neverOut'))}</li>` : ''}
          ${pk.autoRetreat ? `<li>${esc(t('perk.autoRetreat'))}</li>` : ''}
          ${pk.freeRevive ? `<li>${esc(t('perk.freeRevive'))}</li>` : ''}
          ${pk.rewardMultiplier > 1 ? `<li>${esc(t('perk.rewards', { n: pk.rewardMultiplier }))}</li>` : ''}
          ${pk.efficiency ? `<li>${esc(t('perk.efficiency'))}</li>` : ''}
          ${pk.hiddenAtBase ? `<li>${esc(t('perk.hidden', { place: loc(state.config.map.territories.find((x) => x.id === state.map.homeBases[ch.faction])?.name) }))}</li>` : ''}
          ${pk.pointsMultiplier > 1 ? `<li>${esc(t('perk.points', { n: pk.pointsMultiplier }))}</li>` : ''}
        </ul>` : ''}
      </section>

      <section class="card">
        <h2>${esc(t('camp.title'))}</h2>
        ${state.map ? `<p><strong>${esc(t('camp.number', { n: state.map.campaign.id }))}</strong></p>` : ''}
        ${state.map?.campaign.closesAt ? `<p class="muted small">${esc(t('camp.closesAt', { date: new Date(state.map.campaign.closesAt).toLocaleString(locale(), { weekday: 'long', hour: '2-digit', minute: '2-digit' }) }))}</p>` : ''}
        <p class="muted small">${esc(t('camp.points'))} — ${esc(t('camp.pointsHint'))}</p>
        ${[...playable].sort((a, b) => (points[b.id] || 0) - (points[a.id] || 0)).map((x) => `
          <div class="score" style="--c:${esc(x.color)}">${flag(x.id) || '<span class="dot"></span>'}${esc(loc(x.name))}<span class="n">${esc(t('camp.pts', { n: fmtNum(points[x.id] || 0) }))}</span></div>`).join('')}
      </section>

      ${rk ? `<section class="card">
        <h2>${esc(t('camp.ranking'))}</h2>
        <p class="muted small">${esc(t('camp.rankingHint', { rewards: rk.rewards.map(fmtNum).join(' / ') }))}</p>
        ${rk.top.map((r) => `<div class="player rank ${r.me ? 'me' : ''}" data-profile="${esc(r.pseudo)}" role="button" tabindex="0">
            <img class="avatar" src="${avatarUrl(r.avatar)}" alt="">
            <div><strong>${r.rank}. ${esc(r.pseudo)}</strong><small style="color:${esc(faction(r.faction)?.color || '#888')}">${flag(r.faction)}${esc(loc(faction(r.faction)?.name))}</small></div>
            <span class="n">${esc(t('camp.pts', { n: fmtNum(r.score) }))}</span></div>`).join('') || `<p class="muted small">${esc(t('camp.rankingEmpty'))}</p>`}
        <p class="small">${esc(rk.me.rank ? t('camp.myRank', { rank: rk.me.rank, score: fmtNum(rk.me.score) }) : t('camp.myRankNone'))}</p>
      </section>` : ''}

      <section class="card">
        <h2>${esc(t('menu.territories'))}</h2>
        ${shownFactions.map((x) => `
          <div class="score" style="--c:${esc(x.color)}"><span class="dot"></span>${esc(loc(x.name))}<span class="n">${counts[x.id]} / ${state.territories.length}</span></div>`).join('')}
      </section>

      <section class="card">
        <h2>${esc(t('menu.players', { n: state.players.length }))}</h2>
        ${state.players.map((p) => {
    const pf = faction(p.faction);
    return `<div class="player" data-profile="${esc(p.pseudo)}" role="button" tabindex="0">
            <img class="avatar" src="${avatarUrl(p.avatar)}" alt="">
            <div><strong>${esc(p.pseudo)}</strong><small>${esc(className(p.class))} · ${esc(t('menu.playerRenown', { level: Number(p.renown) || 0 }))} · ${esc(fmtDate(p.birthday))}</small></div>
            <span class="pill" style="--c:${esc(pf ? pf.color : '#888')}">${flag(p.faction)}${esc(pf ? loc(pf.name) : p.faction)}</span>
          </div>`;
  }).join('') || `<p class="muted small">${esc(t('common.loading'))}</p>`}
      </section>

      <button class="btn danger" type="button" data-logout>${esc(t('common.logout'))}</button>`;
    view.querySelector('[data-logout]').addEventListener('click', logout);
    view.querySelectorAll('.menu-fold').forEach((d) => d.addEventListener('toggle', () => { state.menuFold = { ...state.menuFold, [d.dataset.fold]: d.open }; }));
    // Distinctions : toutes, avec mon palier et ma progression vers le suivant (chargées à l'ouverture du dépliant).
    view.querySelector('[data-title-pick]')?.addEventListener('change', async (e) => {
      try { setMe(await api('/title', { title: e.currentTarget.value })); flash(t('title.saved')); } catch (err) { if (err.status === 401) return sessionLost(); flash(err.message, 'error'); }
    });
    const featFold = view.querySelector('[data-fold="feats"]');
    const fillFeats = async () => {
      const grid = featFold.querySelector('[data-feat-grid]');
      try {
        const r = await api('/feats');
        state.featProgress = r.progress;
        state.me.feats = r.feats;
      } catch { grid.innerHTML = ''; return; }
      const have = new Map((state.me.feats || []).map((x) => [x.id, x.tier]));
      const list = [...(state.config.feats || [])].sort((a, b) => (have.get(b.id) || 0) - (have.get(a.id) || 0));
      grid.innerHTML = list.map((f) => {
        const tier = have.get(f.id) || 0;
        const next = f.tiers[tier];
        const v = state.featProgress[f.id] || 0;
        const pct = next === undefined ? 100 : Math.min(100, Math.round((v / next) * 100));
        return `<button type="button" class="feat-tile ${tier ? `got t${f.tiers.length > 1 ? tier : 3}` : 'locked'}" data-feat="${esc(f.id)}" data-tier="${tier}">
          <span class="feat-icon">${f.icon || ''}</span><span class="feat-name">${esc(featLabel(f.id, tier) || loc(f.name))}</span>
          <span class="odds-bar"><i style="width:${pct}%"></i></span><small>${next === undefined ? esc(t('feats.maxed')) : `${fmtNum(Math.min(v, next))} / ${fmtNum(next)}`}</small></button>`;
      }).join('');
      featFold.querySelector('summary span').textContent = `\u{1F3C6} ${t('feats.title', { got: have.size, total: list.length })}`;
    };
    if (featFold.open) fillFeats();
    featFold.addEventListener('toggle', () => { if (featFold.open) fillFeats(); });
    view.querySelector('[data-rules]').addEventListener('click', () => go('rules'));
    view.querySelector('[data-patches]').addEventListener('click', () => go('patches'));
    view.querySelector('[data-inventory]').addEventListener('click', () => go('inventory'));
    bindLang(view); // langue : dans Informations & aide
    bindSfx(view); // effets sonores : juste en dessous
    view.querySelector('[data-install]').addEventListener('click', () => go('install'));
    view.querySelector('[data-impact]').addEventListener('click', () => go('impact'));
    view.querySelector('[data-pantheon]').addEventListener('click', () => go('pantheon'));
    view.querySelector('[data-bug]').addEventListener('click', () => go('bug'));
    view.querySelector('[data-pushsettings]').addEventListener('click', () => go('pushsettings'));
    view.querySelector('[data-avatars]').addEventListener('click', () => go('avatars'));
    view.querySelector('[data-menu-rename]').addEventListener('click', () => showProfile({ pseudo: ch.pseudo, rename: true }));
    view.querySelectorAll('[data-rel]').forEach((b) => b.addEventListener('click', () => showRelation(b.dataset.rel, draw)));
    view.querySelectorAll('[data-prel]').forEach((b) => b.addEventListener('click', () => showPlayerRelation(b.dataset.prel, draw)));
    view.querySelector('[data-classes]').addEventListener('click', () => {
      state.classesFrom = 'menu';
      state.classSel = state.me.character.class;
      go('classes');
    });
  };

  draw();
  try {
    const [players, map, rel] = await Promise.all([api('/players'), api('/map'), api('/relations').catch(() => null)]);
    state.players = players.players;
    state.relations = rel;
    setMap(map);
    if (state.tab === 'menu' && view.isConnected) draw();
  } catch (err) {
    if (err.status === 401) sessionLost();
  }
}

// Texte d'une notification : le serveur stocke un type et des paramètres, traduits ici.
function notifText(n) {
  if (!n.type || !hasText(`notif.${n.type}.title`)) return { title: n.title, body: n.body };
  const p = { ...n.params };
  if (p.mission) p.mission = loc((state.config.missions || []).find((m) => m.id === p.mission)?.title) || p.mission;
  if (p.faction) p.faction = loc(faction(p.faction)?.name) || p.faction;
  if (p.general) p.general = generalName(p.general);
  if (n.type === 'lord_ability' && n.params.faction) {
    const ab = state.config.campaign?.lords?.[n.params.faction]?.ability;
    p.ability = loc(ab?.title) || '';
    p.effect = loc(ab?.description) || '';
  }
  if (p.class) p.class = className(p.class);
  if (n.type === 'player_gift' && p.kind) p.kind = t(`prel.kind.${p.kind}`);
  if (n.type === 'general_order') p.order = t(`order.kind.${n.params.kind}`);
  if (p.distinction) p.distinction = loc((state.config.distinctions || []).find((x) => x.id === p.distinction)?.name) || p.distinction;
  if (p.item) p.item = itemName(n.params.item);
  if (p.weapon) p.weapon = loc(weaponDef(n.params.weapon)?.name) || p.weapon;
  if (p.type) p.type = loc(weaponType(n.params.type)?.name) || p.type;
  if (n.type === 'campaign_items' && p.items) p.items = String(n.params.items).split(',').map(itemName).join(', ');
  if (n.type === 'trophies_returned' && p.items) p.items = String(n.params.items).split(',').map((id) => loc(weaponDef(id)?.name) || id).join(', ');
  if (n.type === 'feat' && p.feat) p.feat = `${featDef(n.params.feat)?.icon || ''} ${featLabel(n.params.feat, n.params.tier)}`.trim();
  for (const k of ['territory', 'home', 'to']) if (p[k]) p[k] = loc(state.config.map.territories.find((x) => x.id === p[k])?.name) || p[k];
  for (const k of ['gold', 'xp', 'points', 'rank']) if (typeof p[k] === 'number') p[k] = fmtNum(p[k]);
  if (n.type === 'general_order') return { title: t('notif.general_order.title', p), body: t(`notif.general_order.${n.params.outcome}`, p) };
  const body = t(numKey(`notif.${n.type}.body`, n.params.faction), p);
  // Marianne : PV rendus aussitôt après une blessure.
  // Montée de niveau : réserve d'actions remplie.
  const extra = [n.params.healed ? t('notif.woundHealed', { hp: n.params.healed }) : '', n.params.refill ? t('notif.refilled', { n: n.params.refill }) : ''].filter(Boolean).join(' ');
  return { title: t(`notif.${n.type}.title`, p), body: extra ? `${body} ${extra}` : body };
}

async function renderNotifs() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  view.innerHTML = panelHead(t('notifs.title')) + `<p class="muted">${esc(t('common.loading'))}</p>`;
  bindClose(view);
  let list;
  try { list = (await api('/notifications')).notifications; } catch (err) {
    if (err.status === 401) return sessionLost();
    list = null;
  }
  if (state.tab !== 'notifs' || !view.isConnected) return;
  const when = (iso) => new Date(iso).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const clearBtn = list && list.length ? `<button type="button" class="btn ghost compact" data-clear>${esc(t('notifs.clear'))}</button>` : '';
  view.innerHTML = panelHead(t('notifs.title'), clearBtn) + (list === null
    ? `<p class="error">${esc(t('notifs.error'))}</p>`
    : list.length
      ? list.map((n) => {
        const txt = notifText(n);
        return `
        <article class="card notif ${n.read ? '' : 'unread'}">
          <div class="notif-head"><strong>${esc(txt.title)}</strong>${n.read ? '' : `<span class="new">${esc(t('notifs.new'))}</span>`}</div>
          <p>${esc(txt.body)}</p>
          ${n.type === 'player_gift' && n.params.thanks === 'open' ? `<button type="button" class="btn compact" data-thank="${esc(n.params.gift)}">\u{1F64F} ${esc(t('prel.thank'))}</button>` : ''}
          ${n.type === 'player_gift' && n.params.thanks === 'thanked' ? `<small class="muted">\u{1F64F} ${esc(t('prel.thanked'))}</small><br>` : ''}
          <small class="muted">${esc(when(n.created_at))}</small>
        </article>`;
      }).join('')
      : `<p class="muted">${esc(t('notifs.empty'))}</p>`);
  bindClose(view);
  view.querySelectorAll('[data-thank]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const res = await api('/relations/thanks', { gift: Number(b.dataset.thank) });
      flash(t('prel.thankDone', { name: res.thanks.pseudo, points: res.thanks.gained }));
      b.outerHTML = `<small class="muted">\u{1F64F} ${esc(t('prel.thanked'))}</small><br>`;
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
    }
  }));
  view.querySelector('[data-clear]')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { setMe(await api('/notifications/clear', {})); } catch (err) {
      if (err.status === 401) return sessionLost();
      e.target.disabled = false;
      return;
    }
    if (state.tab === 'notifs') renderNotifs();
  });
  // Les notifications affichées passent en « lues ».
  if (list && list.some((n) => !n.read)) {
    try { setMe(await api('/notifications/read', {})); } catch { /* sera réessayé à la prochaine ouverture */ }
  }
}

async function renderMissions() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  const rewardText = (rw) => [
    rw.gold ? `<span class="res"><img src="assets/ui/gold.svg" alt="${esc(t('res.gold'))}">+${fmtNum(rw.gold)}</span>` : '',
    rw.xp ? `<span class="res"><img src="assets/ui/renown.svg" alt="${esc(t('missions.xpAlt'))}">+${fmtNum(rw.xp)} xp</span>` : '',
    rw.avatar ? `<span class="res"><img class="reward-avatar" src="${avatarUrl(rw.avatar)}" alt="">${esc(t('missions.avatarReward'))}</span>` : '',
    rw.actions ? `<span class="res"><img src="assets/ui/action.svg" alt="${esc(t('res.actions'))}">+${fmtNum(rw.actions)}</span>` : '',
  ].join('');

  const order = { done: 0, active: 1, claimed: 2 };
  const card = (m, attr) => `
    <article class="card mission ${m.status}">
      <div class="notif-head"><strong>${esc(loc(m.title))}</strong>
        ${m.status === 'claimed' ? `<span class="muted small">${esc(t('missions.claimed'))}</span>` : ''}</div>
      <p class="muted small">${esc(loc(m.description))}</p>
      ${m.status === 'active' ? `<div class="progress"><span class="xpbar"><i style="width:${(m.current / m.target) * 100}%"></i></span>
        <small class="muted">${m.current} / ${m.target}</small></div>` : ''}
      <div class="rewards">${rewardText(m.rewards)}
        ${m.status === 'done' ? `<button type="button" class="btn compact" ${attr}="${esc(m.id)}">${esc(t('missions.claim'))}</button>` : ''}</div>
    </article>`;
  const sorted = (list) => [...list].sort((a, b) => order[a.status] - order[b.status]);
  // Missions en cours et à récupérer en tête ; les missions terminées repliées dans un dépliant.
  const listOf = (list, attr) => {
    const open = sorted(list.filter((m) => m.status !== 'claimed'));
    const done = list.filter((m) => m.status === 'claimed');
    return open.map((m) => card(m, attr)).join('') + (done.length ? `<details class="done-fold"><summary>${esc(t('missions.doneFold', { n: done.length }))}</summary>${done.map((m) => card(m, attr)).join('')}</details>` : '');
  };  // data : { missions, daily } tel que renvoyé par le serveur.
  const draw = (data, error) => {
    const { missions = [], daily, specials = [], campaignMissions = [] } = data;
    view.innerHTML = panelHead(t('missions.title'))
      + (error ? `<p class="error" role="alert">${esc(error)}</p>` : '')
      + (daily && daily.missions.length ? `
        <div class="section-head"><h2>${esc(t('daily.title'))}</h2>
          <span class="pill">${esc(t('daily.streak', { n: daily.streak }))}</span></div>
        <p class="muted small">${esc(t('daily.hint'))} ${esc(t('daily.bonus', { n: daily.bonus }))}</p>
        ${daily.frozen ? `<p class="note small">${esc(t('daily.frozen'))}</p>` : ''}
        ${listOf(daily.missions, 'data-claim-daily')}
        ${daily.exile && daily.exile.length ? `<div class="section-head"><h2>${esc(t('daily.exile'))}</h2></div>
          <p class="muted small">${esc(t('daily.exileHint'))}</p>
          ${listOf(daily.exile, 'data-claim-daily')}` : ''}
        <div class="section-head"><h2>${esc(t('missions.main'))}</h2></div>` : '')
      + (campaignMissions.length ? `<div class="section-head"><h2>${esc(t('campaignMissions.title'))}</h2></div>
        <p class="muted small">${esc(t('campaignMissions.hint'))}</p>
        ${listOf(campaignMissions, 'data-claim-campaign')}` : '')
      + (missions.length ? listOf(missions, 'data-claim') : (error ? '' : `<p class="muted">${esc(t('missions.empty'))}</p>`))
      + (specials.length ? `<details class="card specials" ${state.specialsOpen ? 'open' : ''}>
          <summary><strong>${esc(t('missions.specials'))}</strong>
            <span class="pill">${specials.filter((x) => x.done).length} / ${specials.length}</span></summary>
          <p class="muted small">${esc(t('missions.specialsHint'))}</p>
          ${specials.map((x) => `<div class="special ${x.done ? 'done' : ''}">
            <img class="avatar" src="${avatarUrl(x.avatar)}" alt="">
            <div><strong>${esc(loc(x.title))}</strong><p class="muted small">${esc(loc(x.description))}</p>
              ${x.done ? `<small class="muted">${esc(t('missions.obtained'))}</small>`
    : `<div class="progress"><span class="xpbar"><i style="width:${(x.current / x.target) * 100}%"></i></span><small class="muted">${fmtNum(x.current)} / ${fmtNum(x.target)}</small></div>`}</div>
          </div>`).join('')}
        </details>` : '');
    view.querySelector('.specials')?.addEventListener('toggle', (e) => { state.specialsOpen = e.target.open; });
    bindClose(view);
    const claim = (attr, path) => view.querySelectorAll(`[${attr}]`).forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const res = await api(path, { id: b.getAttribute(attr) });
        setMe(res);
        flash(t('flash.reward'));
        if (state.tab === 'missions' && view.isConnected) draw(res);
      } catch (err) {
        if (err.status === 401) return sessionLost();
        draw(data, err.message);
      }
    }));
    claim('data-claim', '/missions/claim');
    claim('data-claim-daily', '/missions/daily/claim');
    claim('data-claim-campaign', '/missions/campaign/claim');
  };
  view.innerHTML = panelHead(t('missions.title')) + `<p class="muted">${esc(t('common.loading'))}</p>`;
  bindClose(view);
  try {
    const data = await api('/missions');
    if (state.tab === 'missions' && view.isConnected) draw(data);
    refreshMe();
  } catch (err) {
    if (err.status === 401) return sessionLost();
    draw({}, t('missions.error'));
  }
}

// Journal du monde : derniers événements de la carte, et alliés tombés qui demandent de l'aide.
let journalView = null;
// Bâtiments : icône sur la carte et dans le panneau, et bonus total au niveau donné (config campaign.build.specs).
const BUILD_ICON = { fortress: '\u{1F3F0}', market: '\u{1F4B0}', academy: '\u{1F4DA}', infirmary: '\u{1FA79}' };
const BUILD_FX = ['defensePct', 'goldPct', 'xpPct', 'hpRegen'];
const buildBonus = (sp, level) => BUILD_FX.filter((k) => sp?.[k]).map((k) => t(`build.fx.${k}`, { n: fmtNum(sp[k] * level) })).join(' · ');
const PING_ICON = { attack: '\u2694\uFE0F', defend: '\u{1F6E1}\uFE0F', danger: '\u26A0\uFE0F', onmyway: '\u{1F6B6}', regroup: '\u{1F6A9}' };
const REACT_ICON = { cheer: '\u{1F44F}', support: '\u{1F4AA}', help: '\u{1F91D}' }; // applaudir, soutenir, serrer la main
// Salons : global, ma faction, et ma faction avec chacune des autres. Seuls les derniers messages sont chargés ; « messages
// précédents » remonte le fil. Pendant que l'écran est ouvert, le salon est relu toutes les quelques secondes.
const chatUnread = () => state.tab !== 'chat' && (state.me?.player?.chatUnread || 0) > 0;
function updateChatDot() {
  const btn = document.querySelector('.tabbar [data-tab="chat"]');
  if (!btn) return;
  const dot = btn.querySelector('.chat-dot');
  if (chatUnread() && !dot) btn.insertAdjacentHTML('beforeend', '<span class="new-dot chat-dot"></span>');
  if (!chatUnread() && dot) dot.remove();
}
const chatFactionName = (id) => loc(faction(id)?.name) || id;
function chatChanLabel(id) {
  if (id === 'global') return `<span class="chan-ico">\u{1F30D}</span><span>${esc(t('chat.global'))}</span>`;
  if (id.includes('+')) { const [a, b] = id.split('+'); return `${flag(a)}<span class="chan-plus">+</span>${flag(b)}`; }
  return `${flag(id)}<span>${esc(t('chat.faction'))}</span>`;
}
function chatChanSub(id) {
  if (id === 'global') return t('chat.sub.global');
  if (id.includes('+')) { const [a, b] = id.split('+'); return t('chat.sub.pair', { a: chatFactionName(a), b: chatFactionName(b) }); }
  return t('chat.sub.faction', { name: chatFactionName(id) });
}
let chatTimer = null;
async function renderChat() {
  const view = document.getElementById('view');
  view.className = 'view chat-view';
  const C = (state.chat ||= { channel: 'global', msgs: {}, more: {}, channels: [], emojis: [], pick: null });
  clearInterval(chatTimer);
  view.innerHTML = `<div class="chat-chans" role="tablist"></div><p class="chat-sub small muted"></p>
    <div class="chat-list" id="chat-list"></div>
    <form class="chat-compose" autocomplete="off"><textarea rows="1" maxlength="400" placeholder="${esc(t('chat.placeholder'))}" aria-label="${esc(t('chat.placeholder'))}"></textarea>
      <button type="submit" class="btn chat-send" aria-label="${esc(t('chat.send'))}">\u27A4</button></form>`;
  const chans = view.querySelector('.chat-chans');
  const list = view.querySelector('#chat-list');
  const form = view.querySelector('.chat-compose');
  const input = form.querySelector('textarea');
  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const toBottom = () => { list.scrollTop = list.scrollHeight; };
  const fmtAt = (at) => {
    const d = new Date(at);
    const hm = d.toLocaleTimeString(state.lang === 'en' ? 'en-GB' : 'fr-FR', { hour: '2-digit', minute: '2-digit' });
    return new Date().toDateString() === d.toDateString() ? hm : `${d.toLocaleDateString(state.lang === 'en' ? 'en-GB' : 'fr-FR', { day: 'numeric', month: 'short' })} ${hm}`;
  };
  const drawChans = () => {
    chans.innerHTML = C.channels.map((c) => `<button type="button" role="tab" class="chat-chan ${c.id === C.channel ? 'active' : ''}" data-chan="${esc(c.id)}" aria-selected="${c.id === C.channel}" title="${esc(chatChanSub(c.id))}">
      ${chatChanLabel(c.id)}${c.unread && c.id !== C.channel ? `<b class="chan-badge">${c.unread > 99 ? '99+' : c.unread}</b>` : ''}</button>`).join('');
    view.querySelector('.chat-sub').textContent = `${chatChanSub(C.channel)} · ${t('chat.wiped')}`;
  };
  const msgHtml = (m, prev) => {
    const grouped = prev && prev.pseudo === m.pseudo && m.at - prev.at < 5 * 60000;
    const color = faction(m.faction)?.color || 'inherit';
    const reacts = m.reactions.map((r) => `<button type="button" class="creact ${r.mine ? 'mine' : ''}" data-react="${esc(r.e)}">${r.e}<small>${r.n}</small></button>`).join('');
    const pick = C.pick === m.id ? `<div class="cpick">${C.emojis.map((e) => `<button type="button" data-react="${esc(e)}">${e}</button>`).join('')}${m.mine ? `<button type="button" class="cdel" data-cdel aria-label="${esc(t('chat.delete'))}">\u{1F5D1}\uFE0F</button>` : ''}</div>` : '';
    return `<div class="cmsg ${m.mine ? 'mine' : ''} ${grouped ? 'grouped' : ''}" data-id="${m.id}" style="--fc:${esc(color)}">
      ${grouped ? '<span class="cmsg-av"></span>' : `<button type="button" class="cmsg-av" data-profile="${esc(m.pseudo)}" aria-label="${esc(m.pseudo)}"><img src="${avatarUrl(m.avatar)}" alt=""></button>`}
      <div class="cmsg-main">
        ${grouped ? '' : `<div class="cmsg-head">${flag(m.faction)}<button type="button" class="cmsg-name linkish" data-profile="${esc(m.pseudo)}">${esc(m.pseudo)}</button><time>${esc(fmtAt(m.at))}</time></div>`}
        <div class="cmsg-bubble" data-pick>${esc(m.body).replace(/\n/g, '<br>')}</div>
        ${reacts ? `<div class="cmsg-reacts">${reacts}</div>` : ''}${pick}
      </div></div>`;
  };
  const drawList = (keep) => {
    const msgs = C.msgs[C.channel] || [];
    const stick = keep === 'bottom' || nearBottom();
    const h0 = list.scrollHeight;
    const top0 = list.scrollTop;
    list.innerHTML = (C.more[C.channel] ? `<button type="button" class="btn ghost compact chat-older" data-older>${esc(t('chat.older'))}</button>` : '')
      + (msgs.length ? msgs.map((m, i) => msgHtml(m, msgs[i - 1])).join('') : `<p class="chat-empty muted">${esc(t('chat.empty'))}</p>`);
    if (keep === 'top') list.scrollTop = top0 + (list.scrollHeight - h0); // garder sa place après avoir chargé plus haut
    else if (stick) toBottom();
    else list.scrollTop = top0;
  };
  const merge = (fresh) => {
    const cur = C.msgs[C.channel] || [];
    const byId = new Map(cur.map((m) => [m.id, m]));
    for (const m of fresh) byId.set(m.id, m);
    // Messages supprimés : ceux de la dernière page qui n'y sont plus.
    const minFresh = fresh.length ? fresh[0].id : Infinity;
    const freshIds = new Set(fresh.map((m) => m.id));
    C.msgs[C.channel] = [...byId.values()].filter((m) => m.id < minFresh || freshIds.has(m.id)).sort((a, b) => a.id - b.id);
  };
  const loadChannels = async () => {
    const r = await api('/chat');
    C.channels = r.channels;
    C.emojis = r.emojis;
    if (!C.channels.some((c) => c.id === C.channel)) C.channel = C.channels[0]?.id || 'global';
  };
  const loadLatest = async (first) => {
    const ch = C.channel;
    const r = await api(`/chat/messages?channel=${encodeURIComponent(ch)}`);
    if (ch !== C.channel || !view.isConnected) return;
    if (first || !C.msgs[ch]) { C.msgs[ch] = r.messages; C.more[ch] = r.more; } else merge(r.messages);
    const c = C.channels.find((x) => x.id === ch);
    if (c) c.unread = 0;
    if (state.me?.player) state.me.player.chatUnread = r.unread;
  };
  const poll = async () => {
    if (state.tab !== 'chat' || !view.isConnected) return clearInterval(chatTimer);
    if (document.hidden || C.pick) return;
    try {
      await loadChannels();
      await loadLatest(false);
      drawChans();
      drawList();
    } catch (err) { if (err.status === 401) sessionLost(); }
  };
  try {
    await loadChannels();
    await loadLatest(true);
  } catch (err) {
    if (err.status === 401) return sessionLost();
    list.innerHTML = `<p class="chat-empty muted">${esc(err.message)}</p>`;
    return;
  }
  drawChans();
  drawList('bottom');
  chatTimer = setInterval(poll, 4000);

  chans.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-chan]');
    if (!b || b.dataset.chan === C.channel) return;
    C.channel = b.dataset.chan;
    C.pick = null;
    drawChans();
    list.innerHTML = '<p class="chat-empty muted">\u2026</p>';
    try { await loadLatest(true); } catch (err) { flash(err.message, 'error'); }
    drawChans();
    drawList('bottom');
  });
  list.addEventListener('click', async (e) => {
    if (e.target.closest('[data-profile]')) return; // fiche du joueur (gérée partout)
    if (e.target.closest('[data-older]')) {
      const msgs = C.msgs[C.channel] || [];
      try {
        const r = await api(`/chat/messages?channel=${encodeURIComponent(C.channel)}&before=${msgs[0]?.id || 0}`);
        C.msgs[C.channel] = [...r.messages, ...msgs];
        C.more[C.channel] = r.more;
        drawList('top');
      } catch (err) { flash(err.message, 'error'); }
      return;
    }
    const row = e.target.closest('.cmsg');
    if (!row) return;
    const id = Number(row.dataset.id);
    const react = e.target.closest('[data-react]');
    if (react) {
      try {
        const r = await api('/chat/react', { id, emoji: react.dataset.react });
        const list0 = C.msgs[C.channel];
        const i = list0.findIndex((m) => m.id === id);
        if (i >= 0) list0[i] = r.message;
        C.pick = null;
        drawList();
      } catch (err) { flash(err.message, 'error'); }
      return;
    }
    if (e.target.closest('[data-cdel]')) {
      try {
        await api('/chat/delete', { id });
        C.msgs[C.channel] = C.msgs[C.channel].filter((m) => m.id !== id);
        C.pick = null;
        drawList();
      } catch (err) { flash(err.message, 'error'); }
      return;
    }
    if (e.target.closest('[data-pick]')) { C.pick = C.pick === id ? null : id; drawList(); }
  });
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px'; };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = input.value.trim();
    if (!body) return;
    const btn = form.querySelector('.chat-send');
    btn.disabled = true;
    try {
      const r = await api('/chat/send', { channel: C.channel, body });
      (C.msgs[C.channel] ||= []).push(r.message);
      input.value = '';
      grow();
      drawList('bottom');
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
    } finally { btn.disabled = false; input.focus(); }
  });
}


async function renderJournal() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  const head = `<div class="panel-head"><h1 class="page-title">${esc(t('journal.title'))}</h1></div>`;
  const terrName = (id) => loc(state.config.map.territories.find((x) => x.id === id)?.name) || id;
  const ago = (at, now) => {
    const min = Math.floor((now - at) / 60000);
    if (min < 1) return t('time.now');
    if (min < 60) return t('time.min', { n: min });
    if (min < 1440) return t('time.hour', { n: Math.floor(min / 60) });
    return t('time.day', { n: Math.floor(min / 1440) });
  };
  // Phrase d'un événement, et faction dont la couleur le marque.
  const describe = (e) => {
    const p = { ...e.params };
    const main = p.attacker || p.faction;
    // Les noms de faction sont repérés (\u0001 id \u0002 nom \u0003) pour être colorés une fois la phrase composée.
    for (const k of ['faction', 'attacker', 'defender', 'from']) if (p[k]) p[k] = `\u0001${p[k]}\u0002${loc(faction(p[k])?.name) || p[k]}\u0003`;
    if (p.territory) p.territory = terrName(p.territory);
    if (p.to) p.to = terrName(p.to);
    if (p.general) p.general = generalName(p.general);
    if (p.weapon) p.weapon = loc(weaponDef(p.weapon)?.name) || p.weapon;
    let key = 'journal.' + e.type;
    if (e.type === 'battle_started' && p.general) key = e.params.attacker === 'eglise' ? 'journal.battle_started_immaculate' : 'journal.battle_started_general';
    if (['general_fell', 'general_exhausted', 'serpents_gone', 'immaculate_fell'].includes(e.type) && !p.faction) key += '_none';
    if (e.type === 'general_order') key += `_${e.params.kind}`;
    if (e.type === 'battle_started' && p.defender) key += '_def';
    if (e.type === 'campaign_ended' && !p.faction) key += '_draw';
    if (['battle_started', 'territory_taken', 'faction_out', 'general_spared', 'general_captured', 'serpents_gone', 'immaculate_awoke', 'immaculate_wave', 'immaculate_fell'].includes(e.type)) key = numKey(key, main);
    const html = (txt) => esc(txt).replace(/\u0001([a-z]+)\u0002([^\u0003]*)\u0003/g, (_, id, name) => `<span class="fname" style="color:${esc(faction(id)?.color || 'inherit')}">${name}</span>`);
    return hasText(key) ? { html: html(t(key, p)), color: faction(main)?.color } : null;
  };
  let error = '';
  const draw = (data) => {
    markJournalSeen(Math.max(0, ...data.events.map((e) => e.id)));
    const events = data.events.map((e) => ({ e, d: describe(e) })).filter((x) => x.d);
    view.innerHTML = head
      + (error ? `<p class="error" role="alert">${esc(error)}</p>` : '')
      // Faction hors jeu : choix d'une bannière à rejoindre en exil.
      + (data.exile ? `<section class="card exile-call"><h2>${esc(t('exile.title'))}</h2><p class="small">${esc(t('exile.callout'))}</p>
          <button type="button" class="btn" data-goto-exile>${esc(t('camp.chooseBanner'))}</button></section>` : '')
      + (data.fallen.length ? `<section class="card"><h2>${esc(t('journal.fallen'))}</h2>
          ${data.fallen.map((f) => `<div class="fallen"><strong>${esc(f.pseudo)}</strong>
            <button type="button" class="btn compact" data-pay="${f.id}" ${state.me.character.gold < (f.cost ?? data.reviveCost) ? 'disabled' : ''}>${esc(t('journal.pay', { gold: fmtNum(f.cost ?? data.reviveCost) }))}</button></div>`).join('')}
        </section>` : '')
      + (events.length ? events.map(({ e, d }) => `<article class="card event" style="--c:${esc(d.color || '#6b7287')}">
          <p>${d.html}</p>
          <div class="event-foot"><small class="muted">${esc(ago(e.at, data.now))}</small>
            ${(e.react || []).filter((x) => x.until > serverNow()).map((x) => `<button type="button" class="react" data-react="${x.k}" data-event="${e.id}" data-expire="${x.until}" title="${esc(t(`react.${x.k}`))}" aria-label="${esc(t(`react.${x.k}`))}"><span aria-hidden="true">${REACT_ICON[x.k]}</span></button>`).join('')}</div></article>`).join('')
        : `<p class="muted">${esc(t('journal.empty'))}</p>`);
    view.querySelectorAll('[data-exile]').forEach((b) => b.addEventListener('click', async () => {
      view.querySelectorAll('[data-exile]').forEach((x) => { x.disabled = true; });
      error = '';
      try {
        const res = await api('/exile', { faction: b.dataset.exile });
        setMe(res);
        setMap(res.map);
        state.selected = res.player.territory; // la carte s'ouvre sur le territoire où l'exilé apparaît
        go('map');
        return;
      } catch (err) {
        if (err.status === 401) return sessionLost();
        error = err.message;
      }
      reload();
    }));
    view.querySelector('[data-goto-exile]')?.addEventListener('click', () => go('exile'));
    view.querySelectorAll('[data-react]').forEach((b) => b.addEventListener('click', async () => {
      view.querySelectorAll('[data-react]').forEach((x) => { x.disabled = true; });
      try {
        const res = await api('/journal/react', { event: Number(b.dataset.event), kind: b.dataset.react });
        setMe(res);
        const f = res.flash || {};
        flash(f.kind === 'cheer' ? t('flash.cheer', { xp: f.xp }) : f.kind === 'support' ? t(f.pseudo ? 'flash.support' : 'flash.supportAnon', { pseudo: f.pseudo, gold: f.gold }) : t('flash.help', { pct: f.pct }));
      } catch (err) {
        if (err.status === 401) return sessionLost();
        flash(err.message, 'error');
      }
      reload();
    }));
    view.querySelectorAll('[data-pay]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      error = '';
      try {
        const res = await api('/revive/pay', { id: Number(b.dataset.pay) });
        setMe(res);
        setMap(res.map);
      } catch (err) {
        if (err.status === 401) return sessionLost();
        error = err.message;
      }
      reload();
    }));
  };
  const reload = async () => {
    let data;
    try { data = await api('/journal'); } catch (err) {
      if (err.status === 401) return sessionLost();
      if (state.tab === 'journal' && view.isConnected) view.innerHTML = head + `<p class="error">${esc(t('journal.error'))}</p>`;
      return;
    }
    if (state.tab === 'journal' && view.isConnected) draw(data);
  };
  journalView = { reload };
  view.innerHTML = head + `<p class="muted">${esc(t('common.loading'))}</p>`;
  await reload();
}

function renderRules() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  const rules = state.config.rules || [];
  view.innerHTML = panelHead(t('rules.title')) + (rules.length
    ? rules.map((r) => `<section class="card"><h2>${esc(loc(r.title))}</h2><p class="rule-text">${esc(loc(r.text))}</p></section>`).join('')
    : `<p class="muted">${esc(t('rules.empty'))}</p>`) + classesFold();
  bindClose(view);
  view.querySelector('[data-tree]').addEventListener('click', () => {
    state.classesFrom = 'rules';
    state.classSel = state.me.character.class;
    go('classes');
  });
  track('rules_read');
}

// Message temporaire en haut de l'écran (sous la bannière), qui disparaît tout seul.
let flashTimer = null;
function flash(msg, kind = 'note') {
  let el = document.getElementById('flash');
  if (!el) {
    el = document.createElement('div');
    el.id = 'flash';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  const bar = document.getElementById('topbar');
  el.style.top = `${(bar ? bar.getBoundingClientRect().bottom : 0) + 8}px`;
  el.className = `flash ${kind}`;
  el.textContent = msg;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.className = 'flash hidden'; }, kind === 'error' ? 5000 : 3500);
}

// Fenêtre de game over : quand le joueur tombe, ou quand sa faction tombe. Montrée une fois par chute (mémorisée sur l'appareil).
function maybeGameOver() {
  const p = state.me?.player;
  if (!p || !state.me.character || document.getElementById('gameover-overlay') || document.getElementById('result-overlay')) return;
  // Faction tombée (hors jeu), ou joueur mis hors de combat après un repli manqué (encore pénalisé), ou tombé.
  const kind = p.status === 'dead' && p.factionOut ? 'faction' : p.status === 'dead' ? 'death' : p.deaths > 0 && p.rewardDebuff > 0 ? 'wounded' : null;
  if (!kind) return;
  const key = `gameover:${state.me.user.id}:${p.campaignId}:${kind}:${kind === 'faction' ? 0 : p.deaths}`;
  state.goSeen = state.goSeen || new Set();
  if (state.goSeen.has(key)) return;
  state.goSeen.add(key); // mémoire de secours quand le stockage de l'appareil est indisponible
  try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1'); } catch { /* seule la mémoire de la session reste */ }
  const cost = state.map?.costs?.revive;
  const overlay = document.createElement('div');
  overlay.id = 'gameover-overlay';
  overlay.className = 'overlay';
  const title = kind === 'faction' ? 'gameover.factionTitle' : kind === 'wounded' ? 'gameover.woundedTitle' : 'gameover.deadTitle';
  const body = kind === 'faction' ? 'gameover.factionBody' : kind === 'wounded' ? 'gameover.woundedBody' : p.fallMult > 1 ? 'gameover.deadBodyAttack' : 'gameover.deadBody';
  overlay.innerHTML = `<div class="modal gameover ${kind}" role="dialog" aria-modal="true">
    <h2>${esc(t(title))}</h2>
    <p>${esc(t(body))}</p>
    ${kind === 'death' && cost ? `<p class="small muted">${esc(t('gameover.deadCost', { gold: fmtNum(cost) }))}</p>` : ''}
    <div class="row">${kind === 'faction' ? `<button type="button" class="btn" data-exile>${esc(t('gameover.exile'))}</button>` : ''}
      <button type="button" class="btn ${kind === 'faction' ? 'ghost' : ''}" data-close>${esc(t('gameover.close'))}</button></div></div>`;
  document.body.appendChild(overlay);
  // Faction tombée : défaite ; joueur mis hors de combat : son de KO (sauf si l'animation de la frappe vient de le jouer).
  sfx(kind === 'faction' ? 'defeat' : strikePlaying ? null : 'ko');
  overlay.querySelector('[data-close]').addEventListener('click', () => overlay.remove());
  overlay.querySelector('[data-exile]')?.addEventListener('click', () => { overlay.remove(); go('exile'); });
}

// Relations : vignette d'un général (niveau de soutien en bas à droite ; grisé s'il est mort, captif ou passé ailleurs,
// avec une tête de mort ou la bannière de sa nouvelle faction en haut à gauche).
function relTile(g) {
  const mark = g.state === 'dead' ? '<span class="rel-mark skull" aria-hidden="true">\u{1F480}</span>'
    : g.state === 'joined' ? `<span class="rel-mark">${flag(g.faction)}</span>` : '';
  return `<button type="button" class="rel ${g.state === 'allied' ? '' : 'gone'}" data-rel="${esc(g.id)}" title="${esc(t(`rel.state.${g.state}`))}">
    <span class="rel-face"><img src="${esc(g.avatar)}" alt="" loading="lazy">${mark}${g.level ? `<b class="rel-lvl">${esc(g.level)}</b>` : ''}</span>
    <small>${esc(g.name)}${g.lord ? ' \u{1F451}' : ''}</small></button>`;
}
function playerTile(x) {
  return `<button type="button" class="rel" data-prel="${esc(x.pseudo)}">
    <span class="rel-face"><img src="${avatarUrl(x.avatar)}" alt="" loading="lazy"><span class="rel-mark">${flag(x.faction)}</span>${x.level ? `<b class="rel-lvl">${esc(x.level)}</b>` : ''}</span>
    <small>${esc(x.pseudo)}</small></button>`;
}
// Relation avec un autre joueur : jauge partagée (jusqu'à A+), offrandes, bonus quand on combat ensemble.
async function showPlayerRelation(pseudo, redraw) {
  let d;
  try { d = await api(`/relations/player?pseudo=${encodeURIComponent(pseudo)}`); } catch (err) {
    if (err.status === 401) return sessionLost();
    flash(err.message, 'error');
    return;
  }
  document.getElementById('rel-overlay')?.remove();
  const lv = d.levels;
  const idx = lv.findIndex((l) => l.id === d.level);
  const next = lv[idx + 1] || null;
  const from = idx >= 0 ? lv[idx].points : 0;
  const pct = next ? Math.min(100, ((d.points - from) / (next.points - from)) * 100) : 100;
  const pl = state.me.player || {};
  const gold = state.me.character.gold;
  const capped = d.points >= d.cap;
  const fac = faction(d.faction);
  const giftBtn = (kind, icon) => {
    const c = d.gifts[kind];
    const off = capped || (pl.actions || 0) < c.actions || gold < c.gold;
    if (kind === 'compliment') return `<button type="button" class="btn ghost" data-gift="${kind}" ${off ? 'disabled' : ''}>${icon} ${esc(t('rel.compliment', { points: c.points }))}</button>`;
    return `<button type="button" class="btn ${kind === 'letter' ? '' : 'ghost'}" data-gift="${kind}" ${off ? 'disabled' : ''}>${icon} ${esc(t(`rel.${kind}`, { gold: fmtNum(c.gold), points: c.points }))}</button>`;
  };
  const presentBtn = () => {
    const c = d.gifts.present;
    if (!c) return '';
    const wait = d.presentReadyAt > serverNow();
    return `<button type="button" class="btn ghost" data-gift="present" ${capped || !d.together || wait ? 'disabled' : ''}>\u{1F381} ${esc(t('rel.present', { points: c.points }))}</button>
      <p class="muted small">${wait ? withTimer('rel.presentWait', {}, d.presentReadyAt) : esc(t('prel.presentHint', { minutes: c.cooldownMinutes }))}</p>`;
  };
  const bonusVals = d.bonus.values || [];
  const overlay = document.createElement('div');
  overlay.id = 'rel-overlay';
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="modal rel-card" role="dialog" aria-modal="true" style="--c:${esc(fac?.color || '#c9a25a')}">
    <div class="rel-head"><span class="rel-face big"><img src="${avatarUrl(d.avatar)}" alt=""></span>
      <div><h2>${esc(d.pseudo)}</h2>
        <p class="small">${flag(d.faction)}<span style="color:${esc(fac?.color || 'inherit')}">${esc(fac ? loc(fac.name) : '')}</span> · ${esc(className(d.class))}</p>
        ${d.sameCamp ? '' : `<span class="pill">${esc(t('prel.otherCamp'))}</span>`}</div>
      <b class="rel-big">${esc(d.level || '\u2014')}</b></div>
    <div class="rel-levels">${lv.map((l, i) => `<span class="${i <= idx ? 'on' : ''}">${esc(l.id)}</span>`).join('')}</div>
    <div class="progress"><span class="xpbar"><i style="width:${pct}%"></i></span>
      <small class="muted">${next ? esc(t('rel.progress', { points: fmtNum(d.points), next: fmtNum(next.points), level: next.id })) : esc(t('prel.maxed', { points: fmtNum(d.points) }))}</small></div>
    <p class="muted small">${esc(t('prel.shared'))}</p>
    <div class="rel-gifts">${giftBtn('compliment', '\u{1F4AC}')}${giftBtn('flower', '\u{1F33C}')}${giftBtn('letter', '\u{2709}\uFE0F')}${presentBtn()}</div>
    <p class="muted small">${esc(t('rel.costs', { actions: pl.actions || 0, gold: fmtNum(gold) }))}</p>
    <div class="rel-bonus ${d.sameCamp && idx >= 0 ? 'on' : ''}"><strong>\u2728 ${esc(t('rel.bonus'))}</strong>
      <p class="small">${esc(t('prel.bonus', { v: bonusVals[Math.max(0, idx)] || 0, cap: d.bonus.capPct }))}</p>
      <div class="rel-values">${bonusVals.map((v, i) => `<span class="${i === idx ? 'on' : ''}"><small>${esc(lv[i]?.id || '')}</small>${esc(String(v))}</span>`).join('')}</div>
      ${state.me.player?.hp ? `<p class="small">${esc(t('prel.heal'))}</p>` : ''}
      <p class="muted small">${esc(t(!d.sameCamp ? 'prel.bonusCamp' : idx < 0 ? 'rel.bonusLocked' : 'prel.bonusActive'))}</p></div>
    <p class="error" role="alert" hidden></p>
    <button type="button" class="btn ghost" data-close>${esc(t('common.close'))}</button></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelector('[data-close]').addEventListener('click', close);
  overlay.querySelectorAll('[data-gift]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const res = await api('/relations/player/gift', { pseudo: d.pseudo, kind: b.dataset.gift });
      setMe(res);
      if (res.map) setMap(res.map);
      state.relations = res.relations;
      flash(res.gift.up ? t('rel.levelUp', { name: d.pseudo, level: res.gift.level }) : t('rel.gained', { name: d.pseudo, points: res.gift.gained }));
      if (redraw && document.querySelector('.relations')) redraw();
      showPlayerRelation(d.pseudo, redraw);
    } catch (err) {
      if (err.status === 401) return sessionLost();
      const el = overlay.querySelector('.error');
      el.textContent = err.message;
      el.hidden = false;
      b.disabled = false;
    }
  }));
}
// Commandes d'un général (profil) : ordre en cours, ou choix de l'ordre et du territoire.
function ordersHtml(d) {
  if (!d.command && !d.order) return '';
  const terrName = (id) => loc(state.config.map.territories.find((x) => x.id === id)?.name) || id;
  if (d.order) {
    return `<div class="pf-orders"><h3>\u{1F4EF} ${esc(t('order.title'))}</h3>
      <p class="small">${esc(t('order.current', { order: t(`order.kind.${d.order.kind}`), territory: terrName(d.order.target), pseudo: d.order.by || '' }))}</p>
      ${d.order.mine ? `<button type="button" class="btn compact ghost" data-ocancel>${esc(t('order.cancel'))}</button>` : `<p class="muted small">${esc(t('order.busy'))}</p>`}</div>`;
  }
  const c = d.command;
  if (!c.can) return `<div class="pf-orders"><h3>\u{1F4EF} ${esc(t('order.title'))}</h3><p class="muted small">${esc(t(`order.locked.${c.reason}`, { level: c.minLevel }))}</p></div>`;
  return `<div class="pf-orders"><h3>\u{1F4EF} ${esc(t('order.title'))}</h3>
    <p class="muted small">${esc(t('order.hint'))}</p>
    <div class="row order-kinds">${['attack', 'defend', 'move'].map((k, i) => `<button type="button" class="btn compact ${i ? 'ghost' : ''}" data-okind="${k}" ${c.targets[k].length ? '' : 'disabled'}>${esc(t(`order.kind.${k}`))}</button>`).join('')}</div>
    <select class="order-target" data-otarget aria-label="${esc(t('order.target'))}"></select>
    <button type="button" class="btn" data-ogo>${esc(t('order.give'))}</button></div>`;
}
function bindOrders(overlay, d, reopen) {
  const box = overlay.querySelector('.pf-orders');
  if (!box) return;
  const terrName = (id) => loc(state.config.map.territories.find((x) => x.id === id)?.name) || id;
  let kind = 'attack';
  const sel = box.querySelector('[data-otarget]');
  const fill = () => {
    if (!sel) return;
    const list = [...(d.command?.targets?.[kind] || [])].sort((a, b) => terrName(a).localeCompare(terrName(b)));
    sel.innerHTML = list.map((id) => `<option value="${esc(id)}">${esc(terrName(id))}</option>`).join('');
    box.querySelectorAll('[data-okind]').forEach((b) => b.classList.toggle('ghost', b.dataset.okind !== kind));
    box.querySelector('[data-ogo]').disabled = !list.length;
  };
  if (d.command?.targets && !d.command.targets.attack.length) kind = d.command.targets.defend.length ? 'defend' : 'move';
  fill();
  box.querySelectorAll('[data-okind]').forEach((b) => b.addEventListener('click', () => { kind = b.dataset.okind; fill(); }));
  const send = async (body) => {
    try {
      const res = await api('/general/order', { general: d.id, ...body });
      setMe(res);
      if (res.map) setMap(res.map);
      flash(body.cancel ? t('order.cancelled') : t('order.given', { name: d.name }));
      overlay.remove();
      reopen();
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
    }
  };
  box.querySelector('[data-ogo]')?.addEventListener('click', () => send({ kind, target: sel.value }));
  box.querySelector('[data-ocancel]')?.addEventListener('click', () => send({ cancel: true }));
}
function closestHtml(d) {
  if (!(d.closest || []).length) return '';
  return `<h3>${esc(t('profile.closest'))}</h3><div class="pf-closest">${d.closest.map((c) => `<button type="button" class="close-one" ${c.type === 'general' ? `data-gprofile="${esc(c.id)}"` : `data-profile="${esc(c.id)}"`}>
    <img src="${c.type === 'general' ? esc(c.avatar) : avatarUrl(c.avatar)}" alt=""><b>${esc(c.level || '\u2014')}</b><small>${esc(c.name)}</small></button>`).join('')}</div>`;
}
// Bonus de soutien d'un général : texte au niveau atteint (ou au niveau C), valeurs de C à S, et s'il est actif.
function relBonusHtml(g, idx) {
  const bd = state.config.relations?.bonuses?.[g.id];
  if (!bd) return `<p class="muted small">${esc(t('rel.bonusSoon'))}</p>`;
  const lv = state.relations.levels;
  const terrName = (id) => loc(state.config.map.territories.find((x) => x.id === id)?.name) || id;
  const i = Math.max(0, idx);
  const text = t(`relb.${bd.kind}`, { v: fmtNum(bd.values[i]), w: fmtNum(bd.partnerValues?.[i] ?? 0), hp: fmtNum(bd.hp?.[i] ?? 0), p: fmtNum(bd.power?.[i] ?? 0), g: fmtNum(bd.gold?.[i] ?? 0), x: fmtNum(bd.xp?.[i] ?? 0), d: fmtNum(bd.guard?.[i] ?? 0), name: g.name, partner: bd.partner ? generalName(bd.partner) : '', level: bd.partnerLevel || '', territory: bd.territory ? terrName(bd.territory) : '' });
  const status = g.state !== 'allied' ? t('rel.bonusInactive') : idx < 0 ? t('rel.bonusLocked') : t('rel.bonusActive');
  return `<div class="rel-bonus ${g.state === 'allied' && idx >= 0 ? 'on' : ''}"><strong>\u2728 ${esc(t('rel.bonus'))}</strong>
    <p class="small">${esc(text)}</p>
    <div class="rel-values">${bd.values.map((v, i) => `<span class="${i === idx ? 'on' : ''}"><small>${esc(lv[i]?.id || '')}</small>${esc(fmtNum(v))}${bd.partnerValues ? `<small>+${esc(fmtNum(bd.partnerValues[i]))}</small>` : ''}</span>`).join('')}</div>
    <p class="muted small">${esc(status)}</p></div>`;
}
// Fenêtre de soutien avec un général : niveau, progression vers le suivant, et les offrandes (fleur, lettre).
function showRelation(gid, redraw) {
  const R = state.relations;
  if (!R) { api('/relations').then((rel) => { state.relations = rel; showRelation(gid, redraw); }).catch(() => {}); return; }
  const g = R && R.generals.find((x) => x.id === gid);
  if (!g) return;
  document.getElementById('rel-overlay')?.remove();
  const lv = R.levels;
  const idx = lv.findIndex((l) => l.id === g.level);
  const next = lv[idx + 1] || null;
  const from = idx >= 0 ? lv[idx].points : 0;
  const pct = next ? Math.min(100, ((g.points - from) / (next.points - from)) * 100) : 100;
  const pl = state.me.player || {};
  const gold = state.me.character.gold;
  const sTaken = R.sWith && R.sWith !== g.id;
  const capped = g.points >= lv[lv.length - 1].points || (sTaken && g.points >= lv[lv.length - 1].points - 1);
  const fac = faction(g.faction);
  const giftBtn = (kind, icon) => {
    const c = R.gifts[kind];
    const off = g.state !== 'allied' || capped || (pl.actions || 0) < c.actions || gold < c.gold;
    if (kind === 'compliment') return `<button type="button" class="btn ghost" data-gift="${kind}" ${off ? 'disabled' : ''}>${icon} ${esc(t('rel.compliment', { points: c.points }))}</button>`;
    return `<button type="button" class="btn ${kind === 'letter' ? '' : 'ghost'}" data-gift="${kind}" ${off ? 'disabled' : ''}>${icon} ${esc(t(`rel.${kind}`, { gold: fmtNum(c.gold), points: c.points }))}</button>`;
  };
  // Cadeau : gratuit, sur le territoire du général, une fois par heure.
  const presentBtn = () => {
    const c = R.gifts.present;
    if (!c) return '';
    const wait = (R.readyAt?.present || 0) > serverNow();
    const off = g.state !== 'allied' || capped || !R.here || R.here !== g.territory || wait;
    return `<button type="button" class="btn ghost" data-gift="present" ${off ? 'disabled' : ''}>\u{1F381} ${esc(t('rel.present', { points: c.points }))}</button>
      <p class="muted small">${wait ? withTimer('rel.presentWait', {}, R.readyAt.present) : esc(t('rel.presentHint'))}</p>`;
  };
  const overlay = document.createElement('div');
  overlay.id = 'rel-overlay';
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="modal rel-card" role="dialog" aria-modal="true" style="--c:${esc(fac?.color || '#c9a25a')}">
    <div class="rel-head"><span class="rel-face big ${g.state === 'allied' ? '' : 'gone'}"><img src="${esc(g.avatar)}" alt=""></span>
      <div><h2>${esc(g.name)}${g.lord ? ' \u{1F451}' : ''}</h2>
        <p class="small">${flag(g.faction)}<span style="color:${esc(fac?.color || 'inherit')}">${esc(fac ? loc(fac.name) : t('profile.independent'))}</span> · ${esc(className(g.class))}</p>
        ${g.state === 'allied' ? '' : `<span class="pill">${esc(t(`rel.state.${g.state}`))}</span>`}</div>
      <b class="rel-big">${esc(g.level || '\u2014')}</b></div>
    <div class="rel-levels">${lv.map((l, i) => `<span class="${i <= idx ? 'on' : ''}">${esc(l.id)}</span>`).join('')}</div>
    <div class="progress"><span class="xpbar"><i style="width:${pct}%"></i></span>
      <small class="muted">${next ? esc(t('rel.progress', { points: fmtNum(g.points), next: fmtNum(next.points), level: next.id })) : esc(t('rel.maxed', { points: fmtNum(g.points) }))}</small></div>
    ${sTaken ? `<p class="small muted">${esc(t('rel.sTaken', { name: R.generals.find((x) => x.id === R.sWith)?.name || '' }))}</p>` : ''}
    ${g.state === 'allied' ? `<div class="rel-gifts">${giftBtn('compliment', '\u{1F4AC}')}${giftBtn('flower', '\u{1F33C}')}${giftBtn('letter', '\u{2709}\uFE0F')}${presentBtn()}</div>
      <p class="muted small">${esc(t('rel.costs', { actions: pl.actions || 0, gold: fmtNum(gold) }))}</p>` : `<p class="muted small">${esc(t('rel.unavailable'))}</p>`}
    ${relBonusHtml(g, idx)}
    <p class="error" role="alert" hidden></p>
    <button type="button" class="btn ghost" data-close>${esc(t('common.close'))}</button></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelector('[data-close]').addEventListener('click', close);
  overlay.querySelectorAll('[data-gift]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const res = await api('/relations/gift', { general: g.id, kind: b.dataset.gift });
      setMe(res);
      if (res.map) setMap(res.map);
      state.relations = res.relations;
      flash(res.gift.up ? t('rel.levelUp', { name: g.name, level: res.gift.level }) : t('rel.gained', { name: g.name, points: res.gift.gained }));
      if (redraw && document.querySelector('.relations')) redraw();
      showRelation(g.id, redraw);
    } catch (err) {
      if (err.status === 401) return sessionLost();
      const el = overlay.querySelector('.error');
      el.textContent = err.message;
      el.hidden = false;
      b.disabled = false;
    }
  }));
}

// Fenêtre de confirmation (deux boutons) : renvoie une promesse vraie si le joueur confirme.
function confirmBox({ title, body, ok, cancel }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.innerHTML = `<div class="modal confirm" role="alertdialog" aria-modal="true"><h2>${esc(title)}</h2><p>${esc(body)}</p>
      <div class="row"><button type="button" class="btn" data-no>${esc(cancel)}</button><button type="button" class="btn danger" data-yes>${esc(ok)}</button></div></div>`;
    document.body.appendChild(overlay);
    const done = (v) => { overlay.remove(); resolve(v); };
    overlay.querySelector('[data-yes]').addEventListener('click', () => done(true));
    overlay.querySelector('[data-no]').addEventListener('click', () => done(false));
  });
}

// Bonus et malus actifs : icône et phrase de chaque entrée renvoyée par le serveur.
function modIcon(m) {
  if (m.type === 'class') return classIcon(klass(m.class));
  if (m.type === 'self') return `<img class="mod-face" src="${esc((state.config.generals?.roster || []).find((x) => x.id === m.general)?.avatar || '')}" alt="">`;
  if (m.type === 'support') return `<img class="mod-face" src="${esc((state.config.generals?.roster || []).find((x) => x.id === m.general)?.avatar || '')}" alt="">`;
  const icons = { overdrive: '\u26A1', perk: '\u{1F43A}', lord: '\u{1F451}', lordGen: '\u{1F451}', capitalLost: '\u{1F3DA}\uFE0F', exile: '\u{1F3F3}\uFE0F', rewardDebuff: '\u{1FA79}', retreating: '\u{1F3C3}', wounded: '\u{1F915}', hpLow: '\u{1F494}', fatigue: '\u{1F4A6}', exhausted: '\u{1F635}', perkBuff: '\u{1F381}', frozen: '\u{2744}\u{FE0F}', firedUp: '\u{1F525}', playerSupport: '\u{1F91D}' };
  return `<span class="mod-ico" aria-hidden="true">${icons[m.type] || '\u2728'}</span>`;
}
function modText(m) {
  const terrName = (id) => loc(state.config.map.territories.find((x) => x.id === id)?.name) || id;
  switch (m.type) {
    case 'class': return `${className(m.class)} : ${effectText(klass(m.class))}`;
    case 'support': return `${generalName(m.general)} (${m.level}) : ${t(`relb.${m.kind}`, { v: fmtNum(m.base ?? m.value), w: fmtNum(m.extra || 0), hp: fmtNum(m.hp || 0), p: fmtNum(m.power || 0), g: fmtNum(m.gold || 0), x: fmtNum(m.xp || 0), d: fmtNum(m.guard || 0), name: generalName(m.general), partner: m.partner ? generalName(m.partner) : '', level: m.partnerLevel || '', territory: m.territory ? terrName(m.territory) : '' })}`;
    case 'self': {
      const key = m.kind === 'attackPower' && m.koHeal ? 'attackPowerKo' : m.kind;
      return `${t('mods.selfS')} : ${t(`self.${key}`, { v: fmtNum(m.value), hp: fmtNum(m.hpValue || 0), p: fmtNum(m.powerValue || 0), d: fmtNum(m.guardValue || 0), w: fmtNum(m.partnerValue || 0), k: fmtNum(m.koHeal || 0), f: fmtNum(m.factor || 2), b: fmtNum(m.below || 25), partner: m.partner ? generalName(m.partner) : '', territory: m.territory ? terrName(m.territory) : '', factions: (m.factions || ['eglise']).map((id) => loc(faction(id)?.name) || id).join(' / ') })}`;
    }
    case 'perk': return t(`perk.${m.perk}`, { n: m.n, max: m.max, hp: m.hp, faction: m.faction ? loc(faction(m.faction)?.name) : '', place: m.place ? terrName(m.place) : '' });
    case 'lord': { const ab = state.config.campaign?.lords?.[m.faction]?.ability; return t('mods.lordActive', { title: loc(ab?.title), effect: loc(ab?.description) }); }
    case 'overdrive': return t(m.level === 'plus' ? 'mods.overdrivePlus' : 'mods.overdrive', m);
    case 'exhausted': return t('mods.exhausted', { time: fmtLeft(m.until - serverNow()) });
    case 'fatigue': return t(m.maxed ? 'mods.fatigueMax' : m.level ? 'mods.fatigue' : 'mods.fatigueNext', m);
    case 'perkBuff': { const b = state.config.campaign?.factionChange?.buffs?.[m.buff]; return `${t('mods.perkBuff')} ${loc(b?.name)} : ${loc(b?.description)}`; }
    default: return t(`mods.${m.type}`, m);
  }
}
// Autres sources : résumé des puissances d'attaque et de défense apportées par les autres, puis chaque effet.
// Loup de cendre (patch 4.9) : Abysse, Affaibli, amitié (offrandes sur place) et Strike down! sans bataille.
function wolfHtml(d) {
  const w = d.wolf;
  if (!w) return '';
  const out = [`<p class="small">${esc(t('wolf.about', { pct: w.power }))}</p>`];
  if (w.abyssUntil) out.push(`<p class="small">\u{1F311} ${withTimer('wolf.inAbyss', {}, w.abyssUntil)}</p>`);
  if (w.weakUntil) out.push(`<p class="small">\u{1FA78} ${withTimer('wolf.weak', {}, w.weakUntil)}</p>`);
  const f = w.friendship;
  if (f) {
    const max = f.levels[f.levels.length - 1].points;
    const next = f.levels.find((l) => f.points < l.points);
    out.push(`<div class="wolf-friend"><div class="row-between"><b>${esc(t('wolf.friendship'))} ${f.level ? `<span class="pill">${esc(f.level)}</span>` : ''}</b><small>${f.points} / ${max}</small></div>
      <i class="hpbar inline wolf-bar"><b style="width:${Math.round((f.points / max) * 100)}%"></b></i>
      <p class="small muted">${esc(next ? t('wolf.next', { level: next.id, n: next.points - f.points }) : t('wolf.maxed'))} · ${esc(t('wolf.helpAt', { level: f.help }))}</p>`);
    if (f.banned) out.push(`<p class="small bad">${esc(t('wolf.banned'))}</p>`);
    else if (!f.here) out.push(`<p class="small muted">${esc(t('wolf.goThere'))}</p>`);
    else {
      const icons = { compliment: '\u{1F4AC}', flower: '\u{1F338}', letter: '\u2709\uFE0F', present: '\u{1F381}' };
      out.push(`<div class="wolf-gifts">${Object.entries(f.gifts || {}).map(([k, c]) => `<button type="button" class="btn compact ghost" data-wolf-gift="${esc(k)}">${icons[k] || ''} ${esc(t(`rel.${k}`, { gold: fmtNum(c.gold || 0), points: c.points }))}</button>`).join('')}</div>`);
    }
    out.push('</div>');
  }
  if (w.strike) {
    const wait = w.strike.readyAt > serverNow();
    out.push(`<button type="button" class="btn danger wolf-strike" data-wolf-strike ${!w.strike.here || wait ? 'disabled' : ''}>\u2694\uFE0F ${esc(t('wolf.strike', { n: w.strike.actions }))}</button>
      <p class="small muted">${wait ? withTimer('wolf.strikeWait', {}, w.strike.readyAt) : esc(t(w.strike.here ? 'wolf.strikeWarn' : 'wolf.goThere'))}</p>`);
  }
  return `<h3>\u{1F43A} ${esc(t('wolf.title'))}</h3><div class="wolf-box">${out.join('')}</div>`;
}
// Jeralt : réputation, contrat, offrandes et Strike down!.
function mercHtml(d) {
  const m = d.merc;
  if (!m) return '';
  const out = [`<p class="small">${esc(t('merc.about', { pct: m.power }))}</p>`];
  if (m.backAt) out.push(`<p class="small">\u{1FA79} ${withTimer('merc.away', {}, m.backAt)}</p>`);
  const r = m.rep;
  const span = r.max - r.min;
  out.push(`<div class="wolf-friend merc-rep"><div class="row-between"><b>${esc(t('merc.rep'))} <span class="pill rep-${r.level}">${esc(t(`merc.rep.${r.level}`))}</span></b><small>${r.points > 0 ? '+' : ''}${r.points}</small></div>
    <i class="hpbar inline merc-bar"><b style="width:${Math.round(((r.points - r.min) / span) * 100)}%"></b></i>
    <p class="small muted">${esc(t('merc.repHint', { friend: r.friend, enemy: r.enemy }))}</p>`);
  if (r.sworn) out.push(`<p class="small bad">${esc(t('merc.sworn'))}</p>`);
  else if (!r.here) out.push(`<p class="small muted">${esc(t('merc.goThere'))}</p>`);
  else {
    const icons = { compliment: '\u{1F4AC}', flower: '\u{1F338}', letter: '\u2709\uFE0F', present: '\u{1F381}' };
    out.push(`<div class="wolf-gifts">${Object.entries(r.gifts || {}).map(([k, c]) => `<button type="button" class="btn compact ghost" data-merc-gift="${esc(k)}">${icons[k] || ''} ${esc(t(`rel.${k}`, { gold: fmtNum(c.gold || 0), points: c.points }))}</button>`).join('')}</div>`);
  }
  out.push('</div>');
  const c = m.contract;
  out.push(`<p class="small">\u{1F4DC} ${c ? (c.mine ? withTimer('merc.contractMine', {}, c.until) : withTimer('merc.contract', { faction: loc(faction(c.faction)?.name) || c.faction, pseudo: c.pseudo }, c.until)) : esc(t('merc.free'))}</p>`);
  if (c && c.mine) out.push(`<button type="button" class="btn ghost" data-merc-cancel>${esc(t('merc.cancel'))}</button>`);
  if (m.hire && !(c && c.mine)) {
    if (m.hire.blocked) out.push(`<p class="small muted">${esc(t(`merc.blocked.${m.hire.blocked}`))}</p>`);
    else out.push(`<button type="button" class="btn" data-merc-hire ${m.hire.here ? '' : 'disabled'}>\u{1F4B0} ${esc(t(m.hire.poach ? 'merc.poach' : 'merc.hire', { hours: m.hire.hours, gold: fmtNum(m.hire.price) }))}</button>`);
  }
  if (m.strike) {
    const wait = m.strike.readyAt > serverNow();
    out.push(`<button type="button" class="btn danger wolf-strike" data-merc-strike ${!m.strike.here || wait ? 'disabled' : ''}>\u2694\uFE0F ${esc(t('merc.strike', { n: m.strike.actions }))}</button>
      <p class="small muted">${wait ? withTimer('merc.strikeWait', {}, m.strike.readyAt) : esc(t(m.strike.here ? 'merc.strikeWarn' : 'merc.goThere'))}</p>`);
  }
  return `<h3>\u{1F5E1}\uFE0F ${esc(t('merc.title'))}</h3><div class="wolf-box">${out.join('')}</div>`;
}
function othersHtml(d) {
  const o = d.others;
  if (!o) return '';
  const terrName = (id) => loc(state.config.map.territories.find((x) => x.id === id)?.name) || id;
  const signed = (n) => (n > 0 ? `+${fmtNum(n)}` : fmtNum(n));
  const icons = { auras: '\u{1F31F}', enemyDebuff: '\u{1F480}', building: '\u{1F3F0}', capitalGuard: '\u{1F451}', rallyHelp: '\u{1F91D}', shield: '\u{1F6E1}\uFE0F', counter: '\u2694\uFE0F' };
  const line = (x) => {
    const p = { ...x, from: (x.from || []).join(', '), pct: x.type === 'rallyHelp' ? signed(x.pct) : fmtNum(x.pct) };
    const key = x.type === 'enemyDebuff' ? `others.enemyDebuff.${x.side}` : x.type === 'building' ? `others.building.${x.spec}` : `others.${x.type}`;
    const txt = x.type === 'shield' ? withTimer('others.shield', {}, x.until) : esc(t(key, p));
    return `<li class="${x.tone === 'debuff' ? 'debuff' : 'buff'}"><span class="mod-ico" aria-hidden="true">${icons[x.type] || '\u2728'}</span> <span>${txt}</span></li>`;
  };
  return `<div class="others"><h4>${esc(t('others.title', { territory: terrName(d.territory) }))}</h4>
    <p class="others-total"><b class="${o.attackPct < 0 ? 'neg' : ''}">${esc(t('others.total', { atk: signed(o.attackPct), def: signed(o.defensePct) }))}</b></p>
    ${o.items.length ? `<ul class="mods">${o.items.map(line).join('')}</ul>` : `<p class="muted small">${esc(t('others.none'))}</p>`}</div>`;
}
// Profil d'un joueur ou d'un général : fenêtre aux couleurs de sa faction d'origine (drapeau, nation, seigneur, icônes de classe).
async function showProfile(target) {
  let d;
  try { d = await api(`/profile?${target.general ? `general=${encodeURIComponent(target.general)}` : `pseudo=${encodeURIComponent(target.pseudo)}`}`); } catch (err) {
    if (err.status === 401) return sessionLost();
    flash(err.message, 'error');
    return;
  }
  document.getElementById('profile-overlay')?.remove();
  const home = d.demon ? { color: '#a8f0d0', name: { fr: 'Démon cendré', en: 'Ashen Demon' } } : faction(d.type === 'general' ? (d.origin || d.faction) : d.faction);
  const now = d.type === 'general' ? faction(d.faction) : d.exile ? faction(d.exile) : home;
  const pathHtml = (d.path || []).map((c) => `<span class="path-step">${classIcon(klass(c))}<small>${esc(className(c))}</small></span>`).join('<span class="path-arrow">\u203A</span>');
  const img = d.type === 'general' ? esc(d.avatar) : avatarUrl(d.avatar);
  const row = (k, v) => (v === null || v === undefined || v === '' ? '' : `<div class="pf-row"><span>${esc(k)}</span><b>${v}</b></div>`);
  // Arme ou objet : nom et petit i (fiche détaillée), puis rareté et, pour un général, où en est son butin.
  const lootState = (x) => (!x ? '' : x.holder ? `\u{1F3C6} ${esc(x.holder)}` : esc(t(!x.drop ? 'weap.noDrop' : x.chest ? 'weap.inChest' : 'weap.dropsOnDeath')));
  const equipRow = (slot, id, info) => {
    const w = id && weaponDef(id);
    if (!w) return '';
    const r = w.rarity || 'common';
    return `<div class="pf-row pf-eqrow"><span>${esc(slot)}</span><b><button type="button" class="pf-weapon linkish" data-weapinfo="${esc(id)}" aria-label="${esc(loc(w.name))} : ${esc(t('weapSrc.title'))}">${weaponImg(w)} <span class="pf-wname">${esc(loc(w.name))}</span> <i class="pf-i" aria-hidden="true">i</i></button>
      <small class="pf-sub">${r !== 'common' || info ? `<span class="pill rar-${esc(r)}">${esc(t(`weap.rarity.${r}`))}</span>` : ''}${info ? ` ${lootState(info)}` : ''}</small></b></div>`;
  };
  const equipHtml = d.demon ? `<div class="pf-demon"><p>${esc(t('ashen.about'))}</p>${d.raid ? `<p class="small">\u{1F525} ${esc(t('ashen.hunting', { faction: loc(faction(d.raid.faction)?.name) || '', territory: loc(shape(d.raid.territory)?.name) || '' }))}</p>` : ''}<p><img src="assets/weapons/sword-of-the-creator.svg" alt=""> <b>${esc(t('ashen.sword'))}</b> : ${esc(t('ashen.swordFx'))}</p><p><img src="assets/items/crest-of-flames.svg" alt=""> <b>${esc(t('ashen.crest'))}</b> : ${esc(t('ashen.crestFx'))}</p></div>`
    : equipRow(t('weap.equipped'), d.trophy?.weapon || d.weapon, d.trophy) + equipRow(t('weap.slotGear'), d.gearInfo?.weapon || d.gear, d.gearInfo);
  const statusTxt = d.type === 'general' ? t(`profile.status.${d.status}`) : '';
  const dists = [...(d.distinctions || []).map(distPill), ...[...(d.feats || [])].sort((a, b) => b.tier - a.tier).map((x) => featPill(x).replace('data-feat=', `data-tier="${x.tier}" data-feat=`))].join('');
  const overlay = document.createElement('div');
  overlay.id = 'profile-overlay';
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="modal profile-card" role="dialog" aria-modal="true" style="--c:${esc(home?.color || '#c9a25a')}">
    <div class="pf-head">
      ${home?.nation ? `<img class="pf-nation" src="${esc(home.nation)}" alt="">` : ''}
      ${home?.lord ? `<img class="pf-lord" src="${esc(home.lord)}" alt="">` : ''}
      <span class="pf-ava-wrap ${d.firedUp ? 'fired-up' : ''}"><img class="pf-avatar" src="${img}" alt=""></span>
      <div class="pf-id"><h2>${esc(d.demon ? t('ashen.name') : d.type === 'general' ? d.name : d.pseudo)}${d.lord ? ' \u{1F451}' : ''}</h2>
        ${d.title && titleOf(d.title) ? `<p class="pf-title">${esc(titleOf(d.title))}</p>` : ''}
        ${d.firedUp ? `<span class="pill fire-pill">\u{1F525} ${esc(t('fired.tag'))}</span>` : ''}
        ${d.formerPseudo ? `<p class="pf-aka">${esc(t('profile.aka', { name: d.formerPseudo }))}</p>` : ''}
        <p>${home?.logo ? `<img class="pf-flag" src="${esc(home.logo)}" alt="">` : ''}<span style="color:${esc(home?.color || 'inherit')}">${esc(home ? loc(home.name) : t('profile.independent'))}</span></p>
        ${d.demon ? `<span class="pill demon-pill">\u{1F6E1}\uFE0F ${esc(t('ashen.tag'))}</span>` : d.type === 'general' ? `<span class="pill">${esc(t(d.lord ? 'profile.lord' : 'camp.general'))}</span>` : ''}
        ${d.exile ? `<span class="pill exile">${esc(t('exile.tag'))} ${flag(d.exile)} ${esc(loc(now?.name))}</span>` : ''}
        ${d.type === 'general' && d.faction && d.faction !== d.origin ? `<span class="pill">${esc(t('profile.joined'))} ${flag(d.faction)} ${esc(loc(now?.name))}</span>` : ''}</div>
    </div>
    <div class="pf-body">
      <div class="pf-class">${classIcon(klass(d.class))}<div><b>${esc(className(d.class))}</b><small>${esc(t('menu.playerRenown', { level: d.level }))}</small></div></div>
      <div class="pf-list">
        ${row(t('profile.birthday'), d.birthday ? esc(fmtDate(d.birthday)) : null)}
        ${d.type === 'player' ? row(t('profile.score'), `${fmtNum(d.score)}${d.rank ? ` <small class="muted">· #${d.rank}</small>` : ''}`) : ''}
        ${d.hp ? row(t('hp.label'), `${d.hp.hp} / ${d.hp.max} <i class="hpbar inline ${d.hp.pct < 25 ? 'crit' : d.hp.pct < 50 ? 'low' : ''}"><b style="width:${d.hp.pct}%"></b></i>`) : ''}
        ${d.type === 'general' ? row(t('profile.statusLabel'), esc(statusTxt)) : ''}
        ${d.type === 'general' && d.home ? row(t('profile.home'), esc(loc(state.config.map.territories.find((x) => x.id === d.home)?.name))) : ''}
        ${d.type === 'general' && (d.spare || []).length && !d.spared ? row(t('profile.spare'), d.spare.map((f) => flag(f)).join(' ')) : ''}
        ${d.type === 'general' && d.spareAgain ? row(t('profile.spare'), flag(d.spareAgain) + ' ' + esc(t('profile.spareAgain'))) : ''}
        ${d.type === 'general' && d.spared && (d.alwaysSpare || []).length ? row(t('profile.spare'), d.alwaysSpare.map((f) => flag(f)).join(' ') + ' ' + esc(t('profile.spareAlways'))) : ''}
        ${d.type === 'player' && d.relation ? row(t('prel.withYou'), esc(d.relation.level || t('prel.noLevel'))) : ''}
        ${equipHtml}
      </div>
      ${wolfHtml(d)}
      ${mercHtml(d)}
      ${ordersHtml(d)}
      ${closestHtml(d)}
      <h3>${esc(t('profile.path'))}</h3><div class="pf-path">${pathHtml}</div>
      ${dists ? `<h3>${esc(t('menu.distinctions'))}</h3><div class="pf-dists">${dists}</div>` : ''}
      <details class="pf-mods" ${d.demon ? 'hidden' : ''}><summary>${esc(t('mods.button', { n: (d.mods || []).length }))}</summary>
        ${(d.mods || []).length ? `<ul class="mods">${d.mods.map((m) => `<li class="${m.tone === 'debuff' ? 'debuff' : 'buff'}">${modIcon(m)} <span>${esc(modText(m))}</span></li>`).join('')}</ul>` : `<p class="muted small">${esc(t('mods.none'))}</p>`}
        ${othersHtml(d)}
      </details>
    </div>
    ${d.type === 'player' && d.me ? `<button type="button" class="btn ghost" data-rename>${esc(t('rename.open', { gold: fmtNum(state.config.player?.renameGold ?? 750) }))}</button>
      <form class="rename-form" hidden><label class="small muted" for="rename-input">${esc(t('rename.label'))}</label>
        <input id="rename-input" type="text" maxlength="20" autocomplete="off" spellcheck="false" value="${esc(d.pseudo)}">
        <p class="small muted">${esc(t('rename.hint', { gold: fmtNum(state.config.player?.renameGold ?? 750) }))}</p>
        <p class="small rename-error" hidden></p>
        <div class="row"><button type="button" class="btn ghost" data-rename-cancel>${esc(t('build.back'))}</button><button type="submit" class="btn">${esc(t('rename.do'))}</button></div></form>` : ''}
    <div class="pf-foot">
      ${d.type === 'general' ? `<button type="button" class="btn ghost" data-relopen hidden>${esc(t('rel.open'))}</button>` : ''}
      ${d.type === 'player' && !d.me ? `<button type="button" class="btn ghost" data-prelopen>${esc(t('rel.open'))}</button>` : ''}
      <button type="button" class="btn" data-close>${esc(t('common.close'))}</button></div></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('[data-close]').addEventListener('click', () => overlay.remove());
  overlay.querySelector('[data-prelopen]')?.addEventListener('click', () => { overlay.remove(); showPlayerRelation(d.pseudo); });
  overlay.querySelectorAll('[data-wolf-gift]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const res = await api('/relations/gift', { general: d.id, kind: b.dataset.wolfGift });
      setMe(res);
      if (res.map) setMap(res.map);
      flash(res.gift.up ? t('wolf.levelUp', { name: d.name, level: res.gift.level }) : t('wolf.gained', { name: d.name, points: res.gift.gained }));
      showProfile(target);
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
      b.disabled = false;
    }
  }));
  overlay.querySelector('[data-wolf-strike]')?.addEventListener('click', async (ev) => {
    if (!(await confirmBox({ title: t('wolf.strikeConfirmTitle'), body: t('wolf.strikeConfirm', { name: d.name }), ok: t('wolf.strikeOk'), cancel: t('common.cancel') }))) return;
    ev.target.disabled = true;
    try {
      const res = await api('/wolf/strike', { general: d.id });
      setMe(res);
      if (res.map) setMap(res.map);
      overlay.remove();
      if (res.strike.anim) playStrikeAnim(res.strike.anim, false);
      flash([t(res.strike.ko ? 'flash.strikeKo' : res.strike.crit ? 'flash.strikeCrit' : 'flash.strike', { name: res.strike.target, hp: res.strike.hp }), (res.strike.pack || []).length ? t('wolf.packCame', { n: res.strike.pack.length }) : ''].filter(Boolean).join(' '));
      if (state.tab === 'map') renderGame();
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
      ev.target.disabled = false;
    }
  });
  // Jeralt : offrandes, contrat, rupture, Strike down!.
  const mercCall = async (btn, path, body, done) => {
    btn.disabled = true;
    try {
      const res = await api(path, body);
      setMe(res);
      if (res.map) setMap(res.map);
      done(res);
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
      btn.disabled = false;
    }
  };
  overlay.querySelectorAll('[data-merc-gift]').forEach((b) => b.addEventListener('click', () => mercCall(b, '/relations/gift', { general: d.id, kind: b.dataset.mercGift }, (res) => {
    flash(res.gift.up ? t('merc.friendNow', { name: d.name }) : t('merc.gained', { name: d.name, points: res.gift.gained }));
    showProfile(target);
  })));
  overlay.querySelector('[data-merc-hire]')?.addEventListener('click', (ev) => mercCall(ev.target, '/jeralt/hire', {}, () => { flash(t('merc.hired', { hours: d.merc.hire.hours })); showProfile(target); }));
  overlay.querySelector('[data-merc-cancel]')?.addEventListener('click', async (ev) => {
    if (!(await confirmBox({ title: t('merc.title'), body: t('merc.cancelConfirm'), ok: t('merc.cancel'), cancel: t('common.cancel') }))) return;
    mercCall(ev.target, '/jeralt/cancel', {}, () => { flash(t('merc.cancelled')); showProfile(target); });
  });
  overlay.querySelector('[data-merc-strike]')?.addEventListener('click', async (ev) => {
    if (!(await confirmBox({ title: t('merc.strikeConfirmTitle'), body: t('merc.strikeConfirm', { name: d.name }), ok: t('merc.strikeOk'), cancel: t('common.cancel') }))) return;
    mercCall(ev.target, '/jeralt/strike', {}, (res) => {
      overlay.remove();
      if (res.strike.anim) playStrikeAnim(res.strike.anim, false);
      flash([t(res.strike.ko ? 'flash.strikeKo' : res.strike.crit ? 'flash.strikeCrit' : 'flash.strike', { name: res.strike.target, hp: res.strike.hp }), res.strike.riposte ? t('merc.riposte', { hp: res.strike.riposte }) : ''].filter(Boolean).join(' '));
      if (state.tab === 'map') renderGame();
    });
  });
  // Changer de pseudo (contre de l'or) : petit formulaire dans mon propre profil.
  const renameBtn = overlay.querySelector('[data-rename]');
  if (renameBtn) {
    const form = overlay.querySelector('.rename-form');
    const input = form.querySelector('input');
    const errEl = form.querySelector('.rename-error');
    renameBtn.addEventListener('click', () => { renameBtn.hidden = true; form.hidden = false; input.focus(); input.select(); });
    if (target.rename) { renameBtn.click(); form.scrollIntoView({ block: 'nearest' }); } // ouvert depuis le menu
    form.querySelector('[data-rename-cancel]').addEventListener('click', () => { form.hidden = true; renameBtn.hidden = false; errEl.hidden = true; });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const pseudo = input.value.trim();
      const submit = form.querySelector('[type=submit]');
      submit.disabled = true;
      try {
        state.me = await api('/pseudo', { pseudo });
        overlay.remove();
        flash(t('rename.done', { name: pseudo }));
        render();
        showProfile({ pseudo });
      } catch (err) {
        if (err.status === 401) return sessionLost();
        errEl.textContent = err.message;
        errEl.hidden = false;
        submit.disabled = false;
      }
    });
  }
  overlay.querySelectorAll('[data-weapinfo]').forEach((b) => b.addEventListener('click', () => showWeaponInfo(b.dataset.weapinfo)));
  bindOrders(overlay, d, () => showProfile(target));
  // Soutien : seulement pour un général de mon camp (vivant allié, ou de ma faction et grisé).
  const relBtn = overlay.querySelector('[data-relopen]');
  if (relBtn) {
    (async () => {
      try { state.relations = await api('/relations'); } catch { return; }
      if (!state.relations.generals.some((x) => x.id === d.id) || !relBtn.isConnected) return;
      relBtn.hidden = false;
      relBtn.addEventListener('click', () => { overlay.remove(); showRelation(d.id); });
    })();
  }
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}
document.addEventListener('click', (e) => {
  const badge = e.target.closest('[data-badge]');
  if (badge) { e.stopPropagation(); e.preventDefault(); showBadgeTip(badge); return; }
  const el = e.target.closest('[data-profile], [data-gprofile]');
  if (!el || !state.me?.character) return;
  e.stopPropagation();
  showProfile(el.dataset.gprofile ? { general: el.dataset.gprofile } : { pseudo: el.dataset.profile });
}, true);

// Inventaire (objets à utiliser, sans action) et boutique (achat contre de l'or).
const itemDef = (id) => (state.config.items?.list || []).find((x) => x.id === id);
const itemName = (id) => loc(itemDef(id)?.name) || id;
const weaponDef = (id) => (state.config.weapons || []).find((w) => w.id === id);
// Comment obtenir une arme ou un objet équipable, déduit de la configuration (boutiques, coffres, butin des généraux).
function weaponSources(id) {
  const c = state.config;
  const w = weaponDef(id);
  if (!w) return [];
  const out = [];
  if ((c.equipment?.defaultWeapons || []).includes(id)) out.push(t('weapSrc.default'));
  if (c.equipment?.starterStaff === id) out.push(t('weapSrc.starter'));
  if (w.price) out.push(t('weapSrc.shop', { gold: fmtNum(w.price) }));
  if (w.overdrivePrice) out.push(t('weapSrc.overdrive', { gold: fmtNum(w.overdrivePrice) }));
  const pools = c.items?.treasures?.weapons || {};
  if (pools.common?.pool?.[id]) out.push(t('weapSrc.chest'));
  if (pools.rare?.pool?.[id]) out.push(t('weapSrc.chestRare'));
  const holders = (c.generals?.roster || []).filter((g) => g.weapon === id || g.gear === id).map((g) => g.name);
  if (holders.length) out.push(t(w.trophy || w.rarity === 'mythic' ? 'weapSrc.generalMythic' : 'weapSrc.general', { names: holders.join(', ') }));
  if (w.nodrop) out.push(t('weapSrc.nodrop'));
  return out.length ? out : [t('weapSrc.none')];
}
function showWeaponInfo(id) {
  const w = weaponDef(id);
  if (!w) return;
  document.getElementById('weapinfo-overlay')?.remove();
  const type = weaponType(w.type);
  const ov = document.createElement('div');
  ov.id = 'weapinfo-overlay';
  ov.className = 'overlay inv-overlay';
  ov.innerHTML = `<div class="modal inv-modal" role="dialog" aria-modal="true">
    <div class="inv-detail-head">${weaponImg(w, 'inv-detail-img')}<div><strong>${esc(loc(w.name))}</strong>
      <div>${w.rarity ? `<span class="pill rar-${esc(w.rarity)}">${esc(t(`weap.rarity.${w.rarity}`))}</span> ` : ''}${type ? `<span class="pill">${esc(loc(type.name))}</span> ` : ''}${w.uses ? `<span class="pill">${esc(t('weap.uses', { n: w.uses }))}</span>` : ''}</div></div></div>
    <p class="small">${esc(loc(w.description))}</p>
    <h3>${esc(t('weapSrc.title'))}</h3><ul class="small weap-src">${weaponSources(id).map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
    ${w.trophy ? `<p class="muted small">${esc(t('weapSrc.temporary'))}</p>` : ''}
    <button type="button" class="btn" data-close>${esc(t('common.close'))}</button></div>`;
  document.body.appendChild(ov);
  ov.querySelector('[data-close]').addEventListener('click', () => ov.remove());
  ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
}
const weaponIconUrl = (w) => w?.icon || weaponType(w?.type)?.icon || '';
const weaponImg = (w, cls = 'inv-img') => `<img class="${cls}" src="${esc(weaponIconUrl(w))}" alt="">`;
// Arme d'un présent (joueur : arme équipée ; général : son arme, sinon le type de sa classe).
// Pastilles d'une carte de présent : de petites icônes, un clic (ou un appui) en donne le sens.
const NPC_COLOR = { church: '#e2c97e', serpent: '#2fc4a6', immaculate: '#f4e7c1', wolf: '#9d5cff', merc: '#c0c6cf' };
const occBadges = (o) => {
  const b = [];
  if (o.me) b.push(['me', '\u{1F4CD}']);
  if (o.demon) b.push(['invincible', '\u{1F6E1}\uFE0F']);
  if (o.npc) b.push([o.npc, { church: '\u271D\uFE0F', serpent: '\u{1F40D}', immaculate: '\u{1F409}', wolf: '\u{1F43A}', merc: '\u{1F5E1}\uFE0F' }[o.npc]]);
  if (o.hired) b.push(['hired', '\u{1F4DC}']);
  if (o.abyss) b.push(['abyss', '\u{1F311}']);
  if (o.weak) b.push(['weak', '\u{1FA78}']);
  if (o.lord) b.push(['lord', '\u{1F451}']); else if (o.general && !o.demon) b.push(['general', '\u{1F396}\uFE0F']);
  if (o.firedUp) b.push(['fire', '\u{1F525}']);
  if (o.ordered) b.push(['ordered', '\u{1F4EF}']);
  if (o.retreating) b.push(['retreat', '\u{1F3F3}\uFE0F']);
  if (o.poisoned) b.push(['poison', '\u2620\uFE0F']);
  return b.length ? `<span class="occ-badges">${b.map(([k, i]) => `<button type="button" class="occ-badge b-${k}" data-badge="${k}" aria-label="${esc(t(`badge.${k}.name`))}">${i}</button>`).join('')}</span>` : '';
};
function occCard(o) {
  const of = faction(o.faction);
  const demon = !!o.demon;
  const color = demon ? '#a8f0d0' : NPC_COLOR[o.npc] || of?.color || '#8a8fa3';
  const name = demon ? t('ashen.name') : o.pseudo;
  const gear = demon ? `<img class="class-icon tiny" src="assets/weapons/sword-of-the-creator.svg" alt=""><img class="class-icon tiny" src="assets/items/crest-of-flames.svg" alt="">` : occWeapon(o);
  const cls = ['occ', o.me && 'me', o.general && 'general', demon && 'demon', o.npc && `npc-${o.npc}`, o.firedUp && 'fired-up', o.retreating && 'retreating'].filter(Boolean).join(' ');
  const link = o.general ? `data-gprofile="${esc(o.gid)}"` : `data-profile="${esc(o.pseudo)}"`;
  return `<span class="${cls}" style="--c:${esc(color)}" ${link} role="button" tabindex="0" aria-label="${esc(name)}">
        <span class="occ-ava"><img src="${occImg(o)}" alt=""><b class="occ-lvl">${esc(o.level)}</b>${of?.logo && !demon ? `<img class="occ-flag" src="${esc(of.logo)}" alt="">` : ''}</span>
        <span class="occ-body">
          <span class="occ-top"><b class="occ-name">${esc(name)}</b>${occBadges(o)}</span>
          <span class="occ-meta"><img class="class-icon tiny" src="${esc(klass(o.class)?.icon || '')}" alt="">${gear}<span>${esc(className(o.class))}</span></span>
          ${o.hp != null ? `<span class="occ-hp"><i class="hpbar ${o.hp < 25 ? 'crit' : o.hp < 50 ? 'low' : ''}" title="${esc(t('hp.pct', { pct: o.hp }))}"><b style="width:${o.hp}%"></b></i>${o.hpMax ? `<small>${heartImg(o.poisoned, 'tiny')} ${o.hpCur}/${o.hpMax}</small>` : ''}</span>` : ''}
        </span></span>`;
}
// Bulle d'explication d'une pastille.
function showBadgeTip(btn) {
  document.querySelector('.badge-tip')?.remove();
  const k = btn.dataset.badge;
  const fire = state.config.generals?.level?.firedUp || {};
  const tip = document.createElement('div');
  tip.className = 'badge-tip';
  tip.setAttribute('role', 'tooltip');
  tip.innerHTML = `<b>${btn.textContent} ${esc(t(`badge.${k}.name`))}</b><span>${esc(t(`badge.${k}.desc`, { pct: fire.powerPct ?? 25, less: fire.strikeLess ?? 2 }))}</span>`;
  document.body.appendChild(tip);
  const r = btn.getBoundingClientRect();
  const w = tip.offsetWidth;
  tip.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
  const above = r.top - tip.offsetHeight - 8;
  tip.style.top = `${above > 8 ? above : r.bottom + 8}px`;
  const close = (e) => { if (e && e.target.closest?.('[data-badge]') === btn) return; tip.remove(); document.removeEventListener('pointerdown', close, true); window.removeEventListener('scroll', close, true); };
  setTimeout(() => { document.addEventListener('pointerdown', close, true); window.addEventListener('scroll', close, true); }, 0);
}
const occWeapon = (o) => {
  const w = o.weapon ? weaponDef(o.weapon) : null;
  const ty = weaponType(w?.type || o.wtype);
  return ty ? `<img class="weapon-icon tiny ${w?.rarity === 'legendary' || w?.rarity === 'mythic' ? 'legend' : ''}" src="${esc(w?.icon || ty.icon)}" alt="" title="${esc(w ? loc(w.name) : loc(ty.name))}">` : '';
};
// Triangle des armes dans une bataille : avantage, désavantage ou neutre.
const triHtml = (tr) => {
  if (!tr) return '';
  const ty = loc(weaponType(tr.type)?.name) || '';
  const key = tr.pct > 0 ? 'tri.adv' : tr.pct < 0 ? 'tri.dis' : 'tri.even';
  return `<p class="tri-line ${tr.pct > 0 ? 'good' : tr.pct < 0 ? 'bad' : ''}"><img class="weapon-icon tiny" src="${esc(weaponType(tr.type)?.icon || '')}" alt=""> ${esc(t(key, { type: ty, pct: Math.abs(tr.pct), adv: tr.adv, dis: tr.dis }))}</p>`;
};
async function renderInventory() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  view.innerHTML = panelHead(`\u{1F392} ${t('inv.title')}`) + `<p class="muted">${esc(t('common.loading'))}</p>`;
  bindClose(view);
  let data;
  try { data = await api('/inventory'); } catch (err) {
    if (err.status === 401) return sessionLost();
    view.querySelector('p.muted').textContent = err.message;
    return;
  }
  let selected = null; // { kind: 'weapon' | 'item', id }
  const draw = (note = '') => {
    if (!view.isConnected) return;
    const arm = data.armory || { weapons: [], equipped: {} };
    const card = (id, body) => { const d = itemDef(id); return `<div class="item-card ${d?.rare ? 'rare' : ''}"><img class="item-icon" src="${esc(d?.icon || '')}" alt=""><div class="item-text"><strong>${esc(itemName(id))}${d?.rare ? ` <span class="pill rare-pill">${esc(t('inv.rare'))}</span>` : ''}</strong><small>${esc(loc(d?.description))}</small></div>${body}</div>`; };
    const terrName = (id) => loc(state.config.map.territories.find((x) => x.id === id)?.name) || id;
    const pick = (x) => {
      const d = itemDef(x.id);
      const opts = d?.revive ? (data.targets?.letter || []).map((p) => (typeof p === 'string' ? [p, p] : [p.value, `\u{1F6E1}\uFE0F ${generalName(p.gid)} \u2192 ${terrName(p.territory)}`])) : d?.dispelFog ? (data.targets?.torch || []).map((id) => [id, terrName(id)]) : d?.lowBlow ? (data.targets?.lowblow || []).map((o) => [o.value, o.general ? `\u{1F6E1}\uFE0F ${o.label}` : o.label]) : d?.keepItem ? (data.targets?.['owl-feather'] || []).map((o) => [o.value, loc(weaponDef(o.weapon)?.name) || o.weapon]) : null;
      if (!opts) return '';
      if (d?.keepItem && !opts.length) return `<small class="muted">${esc(t('inv.noPerkItem'))}</small>`;
      return opts.length ? `<select class="item-target" data-target-for="${esc(x.id)}">${opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select>` : `<small class="muted">${esc(t(d.revive ? 'inv.noFallen' : d.lowBlow ? 'inv.noLowBlow' : 'inv.noFog'))}</small>`;
    };
    const inv = data.items.length ? data.items.map((x) => card(x.id, `<div class="item-side"><b class="item-qty">×${x.qty}</b>${pick(x)}<button type="button" class="btn compact" data-use="${esc(x.id)}"${x.readyAt ? ' disabled' : ''}>${esc(t('inv.use'))}</button></div>`)).join('')
      : `<p class="muted small">${esc(t('inv.empty'))}</p>`;
    const buyBtn = (x) => `<div class="item-side"><b class="item-price">${x.discountPct ? `<s>${fmtNum(x.base)}</s> ` : ''}${fmtNum(x.price)} or</b><button type="button" class="btn compact ghost" data-buy="${esc(x.id)}" ${x.weapon ? 'data-weapon="1"' : ''} ${(state.me.character.gold || 0) < x.price || x.locked ? 'disabled' : ''}>${esc(t('inv.buy'))}</button>${x.limit ? `<small class="muted">${esc(t('inv.left', { n: x.left, max: x.limit }))}</small>` : ''}</div>`;
    // Armes en boutique : icône du type, rareté, et si ta classe la manie.
    const usableNow = new Set(arm.usableTypes || []);
    const weaponCard = (x) => { const w = weaponDef(x.id); if (!w) return ''; return `<div class="item-card weapon-card ${w.rarity !== 'common' ? 'rare' : ''}">${weaponImg(w, 'item-icon')}<div class="item-text"><strong>${esc(loc(w.name))} <span class="pill rar-${w.rarity}">${esc(t(`weap.rarity.${w.rarity}`))}</span>${w.gear || usableNow.has(w.type) ? '' : ` <span class="pill muted">${esc(t('weap.notYours'))}</span>`}</strong><small>${esc(loc(weaponType(w.type)?.name))} · ${esc(loc(w.description))}</small></div>${buyBtn(x)}</div>`; };
    const shopRow = (x) => (x.weapon ? weaponCard(x) : card(x.id, buyBtn(x)));
    const shop = data.shop.filter((x) => !x.secret && !x.overdrive && !x.weapon).map(shopRow).join('');
    const weaponShop = data.shop.filter((x) => x.weapon && !x.overdrive).map(shopRow).join('');
    const odShop = data.shop.filter((x) => x.overdrive);
    // Emplacements équipés (arme, objet), grilles d'icônes, et détail de la sélection.
    const eqW = arm.weapons.find((x) => x.id === arm.equipped.weapon);
    const eqG = arm.weapons.find((x) => x.id === arm.equipped.gear);
    const isEq = (x) => x.id === arm.equipped.weapon || x.id === arm.equipped.gear;
    const slot = (label, inner) => `<div class="eq-slot ${inner ? 'full' : ''}"><span class="eq-label">${esc(label)}</span>${inner || '<span class="eq-empty">—</span>'}</div>`;
    const wTile = (x) => { const w = weaponDef(x.weapon); return `<button type="button" class="inv-tile ${x.usable ? '' : 'locked'} ${x.broken ? 'broken' : ''} ${isEq(x) ? 'equipped' : ''} ${w.rarity === 'legendary' || w.rarity === 'mythic' ? 'legendary' : w.rarity === 'rare' || w.rarity === 'uncommon' ? 'rare' : ''} ${selected?.kind === 'weapon' && selected.id === x.id ? 'sel' : ''}" data-pick-weapon="${x.id}" title="${esc(loc(w.name))}">${weaponImg(w)}${x.uses != null ? `<b class="inv-qty">${x.uses}</b>` : ''}${isEq(x) ? '<i class="inv-eq">E</i>' : ''}${x.perk ? '<i class="inv-trophy">\u{1F381}</i>' : x.trophy ? '<i class="inv-trophy">\u{1F3C6}</i>' : ''}</button>`; };
    const iTile = (x) => { const d = itemDef(x.id); return `<button type="button" class="inv-tile ${d?.rare ? 'rare' : ''} ${selected?.kind === 'item' && selected.id === x.id ? 'sel' : ''}" data-pick-item="${esc(x.id)}" title="${esc(itemName(x.id))}"><img class="inv-img" src="${esc(d?.icon || '')}" alt="">${x.qty > 1 ? `<b class="inv-qty">${x.qty}</b>` : ''}</button>`; };
    let detail = '';
    let hasDetail = false;
    if (selected?.kind === 'weapon') {
      const x = arm.weapons.find((y) => y.id === selected.id);
      const w = x && weaponDef(x.weapon);
      if (w) {
        const wt = weaponType(w.type);
        const staff = w.type === 'staff';
        const tags = `<span class="pill">${esc(loc(wt?.name))}</span> <span class="pill rar-${w.rarity}">${esc(t(`weap.rarity.${w.rarity}`))}</span>${x.maxUses ? ` <span class="pill ${x.broken ? 'danger' : ''}">${esc(x.broken ? t('weap.broken') : t('weap.durability', { n: x.uses, max: x.maxUses }))}</span>` : x.uses != null ? ` <span class="pill">${esc(t('weap.uses', { n: x.uses }))}</span>` : ''}${x.trophy ? ` <span class="pill rar-mythic">\u{1F3C6} ${esc(t('weap.trophy'))}</span>` : ''}`;
        const step = (arm.skill?.steps || []).find((s) => s.type === w.type && !s.unlocked);
        const repair = x.repair ? `<button type="button" class="btn compact ghost" data-repair="${x.id}" ${(state.me.character.gold || 0) < x.repair || arm.inCombat ? 'disabled' : ''}>${esc(t('weap.repair', { gold: fmtNum(x.repair) }))}</button>` : '';
        let actionsW = '';
        if (!x.usable) actionsW = `<p class="small note">${esc(step ? t('weap.lockedSkill', { need: step.need, pts: arm.skill.pts }) : t('weap.locked'))}</p>`;
        else if (x.broken) actionsW = `<p class="small note">${esc(t('weap.brokenHint'))}</p>`;
        else if (staff && (w.fortify || w.ward)) actionsW = `<button type="button" class="btn compact" data-staff="${x.id}">${esc(t('weap.useStaff'))}</button>`;
        else if (staff) actionsW = `<p class="small muted">${esc(t('weap.staffOnMap'))}</p>`;
        else if (isEq(x)) actionsW = `<p class="small muted">${esc(t('weap.isEquipped'))}</p>`;
        else if (arm.inCombat) actionsW = `<p class="small note">\u{2694}\uFE0F ${esc(t('weap.inCombat'))}</p>`;
        else actionsW = `<button type="button" class="btn compact" data-equip="${x.id}">${esc(t('weap.equip'))}</button>`;
        const sellW = x.sell != null ? `<button type="button" class="btn compact ghost" data-sell-weapon="${x.id}">${esc(t('inv.sell', { gold: fmtNum(x.sell) }))}</button>` : `<p class="small muted">${esc(t('inv.noSell'))}</p>`;
        detail = `<div class="inv-detail-head">${weaponImg(w, 'inv-detail-img')}<div><strong>${esc(loc(w.name))}</strong><div>${tags}</div></div></div><p class="small">${esc(loc(w.description))}</p>${x.trophy ? `<p class="small muted">${esc(t('weap.trophyHint'))}</p>` : ''}${staff && !arm.monk && x.usable ? `<p class="small muted">${esc(t('weap.noMonk'))}</p>` : ''}<div class="row">${actionsW}${repair}${sellW}</div>`;
        hasDetail = true;
      }
    } else if (selected?.kind === 'item') {
      const x = data.items.find((y) => y.id === selected.id);
      const d = x && itemDef(x.id);
      if (d) detail = `<div class="inv-detail-head"><img class="inv-detail-img" src="${esc(d.icon)}" alt=""><div><strong>${esc(itemName(x.id))}</strong><div>${d.rare ? `<span class="pill rare-pill">${esc(t('inv.rare'))}</span> ` : ''}<span class="pill">×${x.qty}</span></div></div></div><p class="small">${esc(loc(d.description))}</p>${x.readyAt ? `<p class="muted small">${withTimer('inv.readyIn', {}, x.readyAt)}</p>` : ''}<div class="row">${pick(x)}<button type="button" class="btn compact" data-use="${esc(x.id)}"${x.readyAt ? ' disabled' : ''}>${esc(t('inv.use'))}</button>${x.sell != null ? `<button type="button" class="btn compact ghost" data-sell-item="${esc(x.id)}">${esc(t('inv.sell', { gold: fmtNum(x.sell) }))}</button>` : ''}</div>`;
      if (d) hasDetail = true;
    }
    view.innerHTML = panelHead(`\u{1F392} ${t('inv.title')}`) + `${note ? `<p class="note">${esc(note)}</p>` : ''}${data.shop.some((x) => x.locked === 'in_combat') ? `<p class="note">\u{2694}\uFE0F ${esc(t('inv.shopLocked'))}</p>` : ''}
      ${data.shop.some((x) => x.secret) ? `<section class="card secret-shop"><h2>\u{1F319} ${esc(t('inv.secretShop'))}</h2><p class="small muted">${esc(t('inv.secretHint'))}</p><div class="item-list">${data.shop.filter((x) => x.secret).map(shopRow).join('')}</div></section>` : ''}
      ${odShop.length ? `<details class="card od-shop"><summary><h2>\u{26A1} ${esc(t('inv.odShop'))} <small class="muted">(${odShop.length})</small></h2></summary><p class="small muted">${esc(t('inv.odHint'))}</p>${odShop.some((x) => x.discountPct) ? `<p class="small note">${esc(t('inv.discount', { n: odShop[0].discountPct }))}</p>` : ''}<div class="item-list">${odShop.map(shopRow).join('')}</div></details>` : ''}
      <section class="card eq-card"><h2>${esc(t('weap.equipment'))}</h2>
        <div class="eq-slots">${slot(t('weap.slotWeapon'), eqW ? `${weaponImg(weaponDef(eqW.weapon), 'eq-img')}<b>${esc(loc(weaponDef(eqW.weapon).name))}</b>` : '')}${slot(t('weap.slotGear'), eqG ? `${weaponImg(weaponDef(eqG.weapon), 'eq-img')}<b>${esc(loc(weaponDef(eqG.weapon).name))}</b>` : '')}</div>
        <p class="muted small">${esc(t('weap.typesYou'))} ${weaponIcons(klass(state.me.character.class), state.me.character.path || [])}</p>
        ${arm.skill?.steps?.length ? `<div class="skill-box"><p class="small"><b>${esc(t('weap.skillPts', { n: arm.skill.pts }))}</b> <small class="muted">${esc(t('weap.skillHint'))}</small></p>${arm.skill.steps.map((s) => `<div class="skill-step ${s.unlocked ? 'on' : ''}"><img class="weapon-icon" src="${esc(weaponType(s.type)?.icon || '')}" alt=""><span>${esc(loc(weaponType(s.type)?.name))}</span><i class="skill-bar"><b style="width:${Math.min(100, Math.round((Math.min(arm.skill.pts, s.need) / s.need) * 100))}%"></b></i><small>${s.unlocked ? '\u2714' : `${Math.min(arm.skill.pts, s.need)}/${s.need}`}</small></div>`).join('')}</div>` : ''}</section>
      <section class="card"><p class="muted small">${esc(t('inv.pickHint'))}</p>
        <h3 class="inv-h">${esc(t('weap.weapons'))}</h3><div class="inv-grid">${arm.weapons.filter((x) => !x.gear).map(wTile).join('') || `<p class="muted small">${esc(t('weap.none'))}</p>`}</div>
        <h3 class="inv-h">${esc(t('weap.gearList'))}</h3><div class="inv-grid">${arm.weapons.filter((x) => x.gear).map(wTile).join('') || `<p class="muted small">${esc(t('weap.noGear'))}</p>`}</div>
        <h3 class="inv-h">${esc(t('inv.mine'))}</h3><div class="inv-grid">${data.items.map(iTile).join('') || `<p class="muted small">${esc(t('inv.empty'))}</p>`}</div>
        <p class="muted small">${esc(t('inv.hint'))}</p></section>
      <section class="card"><h2>\u{1F6D2} ${esc(t('inv.shop'))}</h2>${data.shop.some((x) => x.discountPct) ? `<p class="small note">${esc(t('inv.discount', { n: data.shop[0].discountPct }))}</p>` : ''}<div class="item-list">${shop}</div>
        ${weaponShop ? `<h3 class="inv-h">\u{2694}\u{FE0F} ${esc(t('inv.weaponShop'))}</h3><div class="item-list">${weaponShop}</div>` : ''}
        <p class="muted small">${esc(t('inv.gold', { gold: fmtNum(state.me.character.gold || 0) }))}</p></section>
      ${hasDetail ? `<div class="overlay inv-overlay" data-inv-close><div class="modal inv-modal" role="dialog" aria-modal="true"><div class="inv-detail">${detail}</div><div class="inv-modal-foot"><button type="button" class="btn ghost" data-inv-close>${esc(t('common.close'))}</button></div></div></div>` : ''}`;
    bindClose(view);
    view.querySelectorAll('[data-inv-close]').forEach((el) => el.addEventListener('click', (e) => { if (e.target === el) { selected = null; draw(); } }));
    const act = async (path, body, ok) => {
      view.querySelectorAll('[data-use], [data-buy], [data-repair]').forEach((b) => { b.disabled = true; });
      try {
        const res = await api(path, body);
        // Son de l'achat ou de l'objet (une frappe Coup bas joue en plus celui de l'animation).
        sfx(path === '/shop/buy' ? 'buy' : path === '/item/use' ? 'item' : null);
        setMe(res);
        if (res.map) setMap(res.map);
        data = { items: res.items, shop: res.shop, targets: res.targets, armory: res.armory || data.armory };
        selected = null;
        draw(ok(res));
      } catch (err) {
        if (err.status === 401) return sessionLost();
        draw();
        flash(err.message, 'error');
      }
    };
    view.querySelectorAll('[data-use]').forEach((b) => b.addEventListener('click', () => act('/item/use', { item: b.dataset.use, target: view.querySelector(`[data-target-for="${b.dataset.use}"]`)?.value }, (res) => {
      const u = res.used;
      const n = itemName(u.item);
      if (u.strike?.mirrored) return t('flash.strikeMirrored', { name: u.strike.target, hp: u.strike.mirrored });
      if (u.strike) { if (u.strike.anim) playStrikeAnim(u.strike.anim, false); return [t(u.strike.ko ? 'inv.usedLowBlowKo' : 'inv.usedLowBlow', { name: n, target: u.strike.target, hp: u.strike.hp }), u.strike.crit ? t('flash.strikeCrit', { name: u.strike.target, hp: u.strike.hp }) : '', u.strike.boosted ? t('flash.strikeBoosted') : '', u.strike.riposte ? t('flash.strikeRiposte', { name: u.strike.target, hp: u.strike.riposte }) : ''].filter(Boolean).join(' '); }
      if (u.kept) return t('inv.usedFeather', { name: n, item: loc(weaponDef(u.kept)?.name) || u.kept });
      if (u.strength) return t('inv.usedStrength', { name: n });
      if (u.mirror) return t('inv.usedMirror', { name: n });
      if (u.smokeUntil) return t('inv.usedSmoke', { name: n });
      if (u.die) return t('inv.usedDie', { name: n });
      if (u.eject) return t('inv.usedEject', { name: n });
      if (u.poisoned != null) return t('inv.usedPoison', { name: n, n: u.poisoned });
      if (u.cured) return t('inv.usedAntidote', { name: n });
      if (u.fatigue === 0) return t('inv.usedWater', { name: n });
      if (u.hp) return t('inv.usedHp', { name: n, hp: u.hp });
      if (u.endsAt) return t(u.exhaustedUntil ? 'inv.usedRushExhausted' : 'inv.usedRush', { name: n });
      if (u.fog) return t(u.battle ? 'inv.usedFogBattle' : 'inv.usedFog', { name: n });
      if (u.flag) return t('inv.usedFlag', { name: n, n: u.pct });
      if (u.cancelled != null) return t('inv.usedHammer', { name: n, n: u.cancelled });
      if (u.factor) return t('inv.usedFertilizer', { name: n, n: u.factor });
      if (u.pct) return t('inv.usedBanner', { name: n, n: u.pct });
      if (u.revived) return t('inv.usedLetter', { name: n, pseudo: u.revived });
      if (u.revivedGeneral) return t('inv.usedLetterGen', { name: n, general: generalName(u.revivedGeneral), territory: terrName(u.territory) });
      if (u.actions && itemDef(u.item)?.refillActions) return t('inv.usedEnergy', { name: n, n: u.actions });
      if (u.actions) return t('inv.usedRations', { name: n, n: u.actions });
      if (u.building) return t('inv.usedPowder', { name: n });
      if (u.generals) return t('inv.usedOrders', { name: n, n: u.generals.length });
      if (u.territory && itemDef(u.item)?.teleport) return t('inv.usedWing', { name: n, territory: terrName(u.territory) });
      if (u.territory) return t('inv.usedTorch', { name: n, territory: terrName(u.territory) });
      return t('inv.used', { name: n });
    })));
    view.querySelectorAll('[data-buy]').forEach((b) => b.addEventListener('click', () => act('/shop/buy', { item: b.dataset.buy, weapon: !!b.dataset.weapon }, () => t('inv.bought', { name: b.dataset.weapon ? loc(weaponDef(b.dataset.buy)?.name) : itemName(b.dataset.buy) }))));
    view.querySelector('[data-repair]')?.addEventListener('click', (e) => act('/weapon/repair', { id: Number(e.currentTarget.dataset.repair) }, (res) => t('weap.repaired', { name: loc(weaponDef(res.repaired.weapon)?.name), gold: fmtNum(res.repaired.cost) })));
    view.querySelectorAll('[data-pick-weapon]').forEach((b) => b.addEventListener('click', () => { selected = { kind: 'weapon', id: Number(b.dataset.pickWeapon) }; draw(); }));
    view.querySelectorAll('[data-pick-item]').forEach((b) => b.addEventListener('click', () => { selected = { kind: 'item', id: b.dataset.pickItem }; draw(); }));
    view.querySelector('[data-equip]')?.addEventListener('click', (e) => act('/equip', { id: Number(e.currentTarget.dataset.equip) }, () => t('weap.equippedNow', { name: loc(weaponDef(arm.weapons.find((y) => y.id === selected.id)?.weapon)?.name) })));
    // Revente : confirmation, puis or crédité.
    const sellAsk = async (name, gold) => confirmBox({ title: t('inv.sellTitle', { name }), body: t('inv.sellBody', { name, gold: fmtNum(gold) }), ok: t('inv.sellOk'), cancel: t('common.cancel') });
    view.querySelector('[data-sell-weapon]')?.addEventListener('click', async (e) => { const x = arm.weapons.find((y) => y.id === Number(e.currentTarget.dataset.sellWeapon)); const name = loc(weaponDef(x?.weapon)?.name); if (x && await sellAsk(name, x.sell)) act('/sell', { id: x.id }, (res) => t('inv.sold', { name, gold: fmtNum(res.sold.gold) })); });
    view.querySelector('[data-sell-item]')?.addEventListener('click', async (e) => { const id = e.currentTarget.dataset.sellItem; const x = data.items.find((y) => y.id === id); if (x && await sellAsk(itemName(id), x.sell)) act('/sell', { item: id }, (res) => t('inv.sold', { name: itemName(id), gold: fmtNum(res.sold.gold) })); });
    view.querySelector('[data-staff]')?.addEventListener('click', (e) => act('/staff', { id: Number(e.currentTarget.dataset.staff) }, (res) => (res.staff.ward ? t('weap.wardDone', { n: res.staff.ward }) : t('weap.fortifyDone', { hp: res.staff.healed, n: res.staff.allies }))));
  };
  draw();
}

// Signaler un bug : un court message (500 caractères au plus) envoyé à l'équipe.
function renderBug() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  view.innerHTML = panelHead(`\u{1F41E} ${t('bug.title')}`) + `<p class="muted">${esc(t('bug.intro'))}</p>
    <section class="card"><textarea class="bug-text" maxlength="500" rows="7" placeholder="${esc(t('bug.placeholder'))}"></textarea>
      <div class="row"><small class="muted bug-count">0 / 500</small><button type="button" class="btn" data-send disabled>${esc(t('bug.send'))}</button></div></section>`;
  bindClose(view);
  const ta = view.querySelector('.bug-text');
  const btn = view.querySelector('[data-send]');
  ta.addEventListener('input', () => { view.querySelector('.bug-count').textContent = `${ta.value.length} / 500`; btn.disabled = !ta.value.trim(); });
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await api('/bug', { message: ta.value.trim() }); flash(t('bug.thanks')); go('menu'); } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
      btn.disabled = false;
    }
  });
}

// Exil : la faction est tombée. Écran solennel, chaque bannière possible avec son drapeau, sa nation et son seigneur.
async function renderExile() {
  const view = document.getElementById('view');
  view.className = 'view scroll exile-view';
  view.innerHTML = panelHead(t('exile.title')) + `<p class="muted">${esc(t('common.loading'))}</p>`;
  bindClose(view);
  let data;
  try { data = await api('/journal'); } catch (err) { if (err.status === 401) return sessionLost(); return; }
  if (state.tab !== 'exile' || !view.isConnected) return;
  const lost = faction(state.me.character.faction);
  const info = data.exile;
  view.innerHTML = panelHead(t('exile.title')) + `
    <section class="exile-fall" style="--c:${esc(lost?.color || '#888')}">
      ${lost?.logo ? `<img class="fallen-flag" src="${esc(lost.logo)}" alt="">` : ''}
      <div><h2>${esc(t('exile.fallTitle', { faction: loc(lost?.name) }))}</h2><p>${esc(t('exile.fallBody'))}</p></div>
    </section>
    ${info ? `<p class="note">${esc(t('exile.rules', { malus: info.malus }))}</p>
      ${info.options.length ? info.options.map((f) => `<div class="exile-option">${factionHero(faction(f), `<strong class="faction-name">${esc(loc(faction(f)?.name))}</strong><span class="faction-desc">${esc(loc(faction(f)?.description))}</span>`)}
        <button type="button" class="btn" data-exile="${esc(f)}">${esc(t('exile.join', { faction: loc(faction(f)?.name) }))}</button></div>`).join('')
    : `<p class="muted">${esc(t('exile.none'))}</p>`}` : `<p class="muted">${esc(t('exile.unavailable'))}</p>`}`;
  bindClose(view);
  view.querySelectorAll('[data-exile]').forEach((b) => b.addEventListener('click', async () => {
    view.querySelectorAll('[data-exile]').forEach((x) => { x.disabled = true; });
    try {
      const res = await api('/exile', { faction: b.dataset.exile });
      setMe(res);
      setMap(res.map);
      state.selected = res.player.territory;
      go('map');
    } catch (err) {
      if (err.status === 401) return sessionLost();
      flash(err.message, 'error');
      view.querySelectorAll('[data-exile]').forEach((x) => { x.disabled = false; });
    }
  }));
}

// Fenêtre de fin de campagne : résultat de la faction, détail des points et classement, montrée une fois à chaque participant.
function showResult() {
  const r = state.me?.result;
  if (!r || !state.me.character || document.getElementById('result-overlay')) return;
  const mine = faction(r.faction);
  const winner = r.winner ? faction(r.winner) : null;
  const verdict = !winner ? t('result.draw') : r.won ? t('result.won') : t(numKey('result.lost', r.winner), { faction: loc(winner.name) });
  const part = (k, v) => `<li><span>${esc(k)}</span><b>+${fmtNum(v)}</b></li>`;
  const lines = [
    ...r.parts.map((x) => part(t(`result.part.${x.key}`), x.points)),
    ...(r.mult > 1 ? [`<li><span>${esc(t('result.mult', { n: Math.round((r.mult - 1) * 100) }))}</span><b>×${r.mult}</b></li>`] : []),
    ...(r.malus > 0 ? [`<li class="malus"><span>${esc(t(r.raids === 1 ? 'result.malus.1' : 'result.malus', { n: r.raids, pct: r.malus }))}</span><b>−${r.malus} %</b></li>`] : []),
    ...(r.win ? [part(t('result.part.win'), r.win)] : []),
  ].join('');
  // Sothis remonte le temps : sa citation dépend de l'issue (victoire, défaite, égalité, exil).
  const mood = r.exile ? 'exile' : !winner ? 'draw' : r.won ? 'won' : 'lost';
  // Cadran de l'horloge (12 graduations) derrière Sothis, qui tourne à rebours.
  const ticks = Array.from({ length: 12 }, (_, i) => `<line x1="50" y1="${i % 3 ? 6 : 3}" x2="50" y2="11" transform="rotate(${i * 30} 50 50)"/>`).join('');
  const overlay = document.createElement('div');
  overlay.id = 'result-overlay';
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="modal result-modal" role="dialog" aria-modal="true" aria-label="${esc(t('result.title'))}">
    <figure class="sothis">
      <svg class="sothis-dial" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="46"/><circle cx="50" cy="50" r="38" class="inner"/>${ticks}</svg>
      <img src="${avatarUrl('avatar_40.webp')}" alt="">
    </figure>
    <div class="result-body">
    <blockquote class="sothis-quote"><p>${esc(t(`result.sothis.${mood}`))}</p><cite>${esc(t('result.sothis.name'))}</cite></blockquote>
    <p class="steps">${esc(t('result.title'))} · ${esc(t(`result.reason.${r.reason}`))}</p>
    <h2 class="${r.won ? 'won' : ''}">${esc(verdict)}</h2>
    <p class="result-faction">${mine ? flag(mine.id) + esc(loc(mine.name)) : ''} <b>${esc(t('result.points', { n: fmtNum(r.factionPoints) }))}</b></p>
    ${r.exile ? `<p class="muted small">${esc(t('result.exileNote'))}</p>` : `<ul class="result-parts">${lines}</ul>`}
    <h3>${esc(t('result.standings'))}</h3>
    <ol class="result-standings">${r.standings.map((x) => `<li>${flag(x.faction)}<span>${esc(loc(faction(x.faction)?.name))}</span><small class="muted">${esc(t('result.map', { pct: x.pct }))}</small><b>${fmtNum(x.points)}</b></li>`).join('')}</ol>
    <p class="small">${r.rank ? esc(t('result.rank', { rank: r.rank, score: fmtNum(r.score) })) : ''}${r.rankGold ? ' · ' + esc(t('result.rankGold', { gold: fmtNum(r.rankGold) })) : ''}${r.exileGold ? ' · ' + esc(t('result.exileGold', { gold: fmtNum(r.exileGold) })) : ''}</p>
    <button type="button" class="btn rewind-btn" data-close>⏳ ${esc(t('result.close'))}</button></div></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('[data-close]').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    // Le temps se rembobine : le cadran s'emballe et la fenêtre s'efface (sans animation si l'appareil les réduit).
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!still) { overlay.classList.add('rewinding'); await new Promise((ok) => setTimeout(ok, 900)); }
    overlay.remove();
    try { setMe(await api('/campaign/seen', {})); } catch (err) { if (err.status === 401) sessionLost(); }
  });
}

// Teaser de la prochaine mise à jour (« teaser » dans game.json) : il s'ouvre une seule fois par appareil, après la mise à jour
// majeure et les écrans de fin de campagne. On le retrouve ensuite en tête des mises à jour.
const teaserHtml = (tz) => `<p class="steps">\u{1F52E} ${esc(t('teaser.label'))}</p>
      <h2>${esc(loc(tz.title))}</h2>
      ${tz.intro ? `<p>${esc(loc(tz.intro))}</p>` : ''}
      <ul class="patch-list teaser-list">${(tz.items || []).map((i) => `<li>${esc(loc(i))}</li>`).join('')}</ul>
      ${tz.outro ? `<p class="teaser-outro">${esc(loc(tz.outro))}</p>` : ''}`;
function showTeaser() {
  const tz = state.config.teaser;
  if (!tz || !state.me?.character) return;
  const key = `teaser_seen_${tz.id}`;
  try { if (localStorage.getItem(key)) return; } catch { return; }
  if (document.querySelector('#result-overlay, #gameover-overlay, #patch-overlay, #teaser-overlay, .overlay')) return;
  const overlay = document.createElement('div');
  overlay.id = 'teaser-overlay';
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="modal patch-modal teaser-modal" role="dialog" aria-modal="true" aria-label="${esc(loc(tz.title))}">
    ${tz.image ? `<figure class="patch-hero"><img src="${esc(loc(tz.image))}" alt=""></figure>` : ''}
    <div class="patch-modal-body">${teaserHtml(tz)}</div>
    <div class="patch-modal-foot"><button type="button" class="btn" data-close>${esc(t('teaser.gotIt'))}</button></div></div>`;
  document.body.appendChild(overlay);
  try { localStorage.setItem(key, '1'); } catch { /* navigation privée : il pourra revenir */ }
  overlay.querySelector('[data-close]').addEventListener('click', () => overlay.remove());
}

// Anniversaires du jour : une fenêtre à la connexion (une fois par jour), pour souhaiter l'anniversaire avec un cadeau
// (+points de soutien). Elle attend que les autres fenêtres soient fermées.
let birthdayChecked = '';
async function showBirthdays(force = false) {
  if (!state.me?.character) return;
  const day = new Date().toISOString().slice(0, 10);
  const key = `birthday_seen_${day}`;
  if (!force) {
    if (birthdayChecked === day) return;
    try { if (localStorage.getItem(key)) { birthdayChecked = day; return; } } catch { /* navigation privée */ }
    if (document.querySelector('.overlay')) return; // on réessaiera au prochain rafraîchissement
  }
  birthdayChecked = day;
  let d;
  try { d = await api('/birthdays'); } catch { return; }
  const open = d.people.filter((p) => !p.wished);
  if (!force && !open.length && !d.mine) return;
  if (!force && document.querySelector('.overlay')) { birthdayChecked = ''; return; }
  try { localStorage.setItem(key, '1'); } catch { /* navigation privée */ }
  document.getElementById('birthday-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'birthday-overlay';
  overlay.className = 'overlay';
  const draw = () => {
    overlay.innerHTML = `<div class="modal birthday-modal" role="dialog" aria-modal="true" aria-label="${esc(t('bday.title'))}">
      <div class="bday-hero">\u{1F382}</div>
      ${d.mine ? `<h2>${esc(t('bday.mine'))}</h2><p class="muted small">${esc(t('bday.mineHint'))}</p>` : ''}
      ${d.people.length ? `<h2>${esc(t('bday.title'))}</h2><p class="muted small">${esc(t('bday.hint', { n: d.points }))}</p>
      <ul class="bday-list">${d.people.map((p) => `<li><img class="avatar tiny" src="${avatarUrl(p.avatar)}" alt="" data-profile="${esc(p.pseudo)}"><span data-profile="${esc(p.pseudo)}" role="button" tabindex="0">${esc(p.pseudo)} ${flag(p.faction)}</span>
        ${p.wished ? `<small class="muted">\u{1F381} ${esc(t('bday.wished'))}</small>` : `<button type="button" class="btn compact" data-wish="${esc(p.pseudo)}">\u{1F381} ${esc(t('bday.wish'))}</button>`}</li>`).join('')}</ul>` : ''}
      <button type="button" class="btn ghost" data-close>${esc(t('common.close'))}</button></div>`;
    overlay.querySelector('[data-close]').addEventListener('click', () => overlay.remove());
    overlay.querySelectorAll('[data-wish]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const r = await api('/birthday', { pseudo: b.dataset.wish });
        d = r.birthdays;
        flash(t('bday.sent', { pseudo: r.wish.pseudo, n: r.wish.gained }));
        draw();
      } catch (err) {
        if (err.status === 401) return sessionLost();
        flash(err.message, 'error');
        b.disabled = false;
      }
    }));
  };
  draw();
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}

// Mise à jour majeure (« major » dans game.json) pas encore lue : elle s'ouvre d'elle-même à la connexion, une seule fois.
// Elle attend que le bilan de campagne et l'écran de chute soient fermés.
function showMajorPatch() {
  const pt = (state.config.patches || [])[0];
  if (!pt || !pt.major || !state.me?.character || !patchUnread()) return;
  if (document.querySelector('#result-overlay, #gameover-overlay, #patch-overlay, .overlay')) return;
  const markSeen = () => {
    state.me.patch = { ...state.me.patch, seen: state.me.patch.latest };
    document.querySelector('.tabbar .new-dot')?.remove();
    api('/patch/seen', {}).catch(() => {});
  };
  const overlay = document.createElement('div');
  overlay.id = 'patch-overlay';
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="modal patch-modal" role="dialog" aria-modal="true" aria-label="${esc(loc(pt.title))}">
    ${pt.image ? `<figure class="patch-hero ${pt.imageFull ? 'full' : ''}"><img src="${esc(loc(pt.image))}" alt=""></figure>` : ''}
    <div class="patch-modal-body">
      <p class="steps">\u{1F4F0} ${esc(t('patch.major'))}</p>
      <h2>${esc(loc(pt.title))}</h2>
      ${pt.intro ? `<p>${esc(loc(pt.intro))}</p>` : ''}
      ${(pt.sections || []).map((sec) => `<h3>${esc(loc(sec.title))}</h3>
        <ul class="patch-list">${(sec.items || []).map((i) => `<li>${esc(loc(i))}</li>`).join('')}</ul>`).join('')}
      ${pt.recap ? `<div class="patch-recap"><h3>${esc(loc(pt.recap.title))}</h3>
        <ul class="patch-list">${(pt.recap.items || []).map((i) => `<li>${esc(loc(i))}</li>`).join('')}</ul></div>` : ''}
    </div>
    <div class="patch-modal-foot"><button type="button" class="btn" data-close>${esc(t('patch.gotIt'))}</button></div></div>`;
  document.body.appendChild(overlay);
  markSeen();
  overlay.querySelector('[data-close]').addEventListener('click', () => overlay.remove());
}

// Mon impact : ce que j'ai accompli dans la campagne en cours, et à vie.
async function renderImpact() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  view.innerHTML = panelHead(t('impact.title')) + `<p class="muted">${esc(t('common.loading'))}</p>`;
  bindClose(view);
  let d;
  try { d = await api('/impact'); } catch (err) { if (err.status === 401) return sessionLost(); view.innerHTML = panelHead(t('impact.title')) + `<p class="error">${esc(err.message)}</p>`; bindClose(view); return; }
  if (state.tab !== 'impact' || !view.isConnected) return;
  const row = (k, v) => `<div class="stat"><span>${esc(t(k))}</span><b>${v}</b></div>`;
  view.innerHTML = panelHead(t('impact.title')) + `
    <section class="card"><h2>${esc(t('impact.campaign'))}</h2><div class="stats">
      ${['conquests', 'defenses', 'combat', 'generals', 'spared', 'retakes', 'annexes', 'garreg', 'builds', 'deaths'].map((k) => row(`impact.${k}`, fmtNum(d[k] || 0))).join('')}
      ${row('impact.score', fmtNum(d.score))}${row('impact.rank', d.rank ? `#${d.rank}` : '–')}${row('impact.share', `${d.share} %`)}</div></section>
    <section class="card"><h2>${esc(t('impact.life'))}</h2><div class="stats">
      ${Object.entries(d.life).map(([k, v]) => row(`impact.life.${k}`, fmtNum(v))).join('')}</div></section>`;
  bindClose(view);
}

// Panthéon : saison en cours, campagnes passées avec leur podium, saisons terminées.
async function renderPantheon() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  view.innerHTML = panelHead(t('pantheon.title')) + `<p class="muted">${esc(t('common.loading'))}</p>`;
  bindClose(view);
  let d;
  try { d = await api('/pantheon'); } catch (err) { if (err.status === 401) return sessionLost(); view.innerHTML = panelHead(t('pantheon.title')) + `<p class="error">${esc(err.message)}</p>`; bindClose(view); return; }
  if (state.tab !== 'pantheon' || !view.isConnected) return;
  const fname = (id) => (id ? `${flag(id)}<span style="color:${esc(faction(id)?.color || 'inherit')}">${esc(loc(faction(id)?.name))}</span>` : '');
  const players = (list) => `<ol class="result-standings">${list.map((x, i) => `<li data-profile="${esc(x.pseudo)}" role="button" tabindex="0"><span class="rk">${i + 1}</span><img class="avatar tiny" src="${avatarUrl(x.avatar)}" alt=""><span>${esc(x.pseudo)} ${flag(x.faction)}</span><b>${fmtNum(x.score)}</b></li>`).join('')}</ol>`;
  const factions = (totals) => `<ol class="result-standings">${Object.entries(totals).sort((a, b) => b[1] - a[1]).map(([f, n]) => `<li>${flag(f)}<span>${esc(loc(faction(f)?.name))}</span><b>${fmtNum(n)}</b></li>`).join('')}</ol>`;
  view.innerHTML = panelHead(t('pantheon.title')) + `
    <section class="card"><h2>${esc(t('pantheon.season', { n: d.season.number, done: d.season.done, length: d.season.length }))}</h2>
      ${Object.keys(d.season.factions).length ? `<h3>${esc(t('pantheon.seasonFactions'))}</h3>${factions(d.season.factions)}` : ''}
      ${d.season.players.length ? `<h3>${esc(t('pantheon.seasonPlayers'))}</h3>${players(d.season.players)}` : `<p class="muted">${esc(t('pantheon.empty'))}</p>`}</section>
    ${d.seasons.length ? `<h2 class="section-title">${esc(t('pantheon.seasons'))}</h2>${d.seasons.map((x) => `<section class="card"><h3>${esc(t('pantheon.seasonNo', { n: x.season }))} · ${x.winner ? esc(t('pantheon.winner', { faction: '' })) + fname(x.winner) : esc(t('pantheon.draw'))}</h3>${players(x.players.slice(0, 3))}</section>`).join('')}` : ''}
    ${d.campaigns.length ? `<h2 class="section-title">${esc(t('pantheon.campaigns'))}</h2>${d.campaigns.map((c) => `<section class="card"><h3>${esc(t('pantheon.campaign', { n: c.id }))} · ${c.winner ? esc(t('pantheon.winner', { faction: '' })) + fname(c.winner) : esc(t('pantheon.draw'))}</h3>${c.top.length ? players(c.top) : ''}</section>`).join('')}` : ''}`;
  bindClose(view);
}

// Notifications push : activer sur cet appareil, choisir ce qu'on veut recevoir.
async function renderPush() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  view.innerHTML = panelHead(t('push.title')) + `<p class="muted">${esc(t('common.loading'))}</p>`;
  bindClose(view);
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let st;
  try { st = await api('/push/status'); } catch (err) { if (err.status === 401) return sessionLost(); return; }
  if (state.tab !== 'pushsettings' || !view.isConnected) return;
  const reg = supported ? await navigator.serviceWorker.ready.catch(() => null) : null;
  const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
  const on = !!sub && st.subscribed;
  const denied = supported && Notification.permission === 'denied';
  const prefs = ['stamina', 'attacked', 'rally', 'results', 'verdict'];
  view.innerHTML = panelHead(t('push.title')) + `
    <p class="muted">${esc(t('push.hint'))}</p>
    <section class="card">
      ${!supported ? `<p class="note">${esc(t('push.unsupported'))}</p>` : denied ? `<p class="note">${esc(t('push.denied'))}</p>`
    : on ? `<p>${esc(t('push.enabled'))}</p><button type="button" class="btn ghost compact" data-push="off">${esc(t('push.disable'))}</button>`
      : `<button type="button" class="btn" data-push="on">${esc(t('push.enable'))}</button>`}
    </section>
    ${on ? `<section class="card">${prefs.map((k) => `<label class="check"><input type="checkbox" data-pref="${k}" ${st.prefs[k] ? 'checked' : ''}> ${esc(t(`push.${k}`))}</label>`).join('')}</section>` : ''}`;
  bindClose(view);
  const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  view.querySelector('[data-push=on]')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      if ((await Notification.requestPermission()) !== 'granted') return renderPush();
      const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(st.key) });
      await api('/push/subscribe', { subscription: s.toJSON() });
    } catch (err) { flash(err.message || String(err), 'error'); }
    renderPush();
  });
  view.querySelector('[data-push=off]')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      const endpoint = sub.endpoint;
      await sub.unsubscribe();
      await api('/push/unsubscribe', { endpoint });
    } catch (err) { flash(err.message || String(err), 'error'); }
    renderPush();
  });
  view.querySelectorAll('[data-pref]').forEach((c) => c.addEventListener('change', async () => {
    try { await api('/push/prefs', { [c.dataset.pref]: c.checked }); } catch (err) { flash(err.message || String(err), 'error'); }
  }));
}

// Aide : ajouter le jeu à l'écran d'accueil (Android et iOS). La plateforme détectée s'affiche en premier.
function renderInstall() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const block = (title, p) => `<section class="card"><h2>${esc(t(title))}</h2><ol class="install-steps">${[1, 2, 3, 4].map((n) => `<li>${esc(t(`install.${p}${n}`))}</li>`).join('')}</ol></section>`;
  const blocks = [block('install.android', 'a'), block('install.ios', 'i')];
  view.innerHTML = panelHead(t('install.title')) + `<p class="muted">${esc(t('install.intro'))}</p>` + (ios ? blocks.reverse() : blocks).join('')
    + `<p class="muted small">${esc(t('install.note'))}</p>`;
  bindClose(view);
}

// Notes de mise à jour : les plus récentes d'abord. Les ouvrir les marque comme lues (la pastille disparaît).
function renderPatches() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  const patches = state.config.patches || [];
  const fmt = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' });
  // La dernière mise à jour est affichée ; les précédentes sont archivées chacune dans un dépliant fermé.
  const body = (pt) => `${pt.intro ? `<p class="muted">${esc(loc(pt.intro))}</p>` : ''}
      ${(pt.sections || []).map((sec) => `<h3>${esc(loc(sec.title))}</h3>
        <ul class="patch-list">${(sec.items || []).map((i) => `<li>${esc(loc(i))}</li>`).join('')}</ul>`).join('')}`;
  const head = (pt) => `${esc(loc(pt.title))}${pt.date ? ` <span class="muted small">· ${esc(fmt(pt.date))}</span>` : ''}`;
  // Grosse mise à jour : une illustration (dans la langue du joueur) en tête, fondue dans la carte.
  const hero = (pt) => (pt.image ? `<figure class="patch-hero ${pt.imageFull ? 'full' : ''}"><img src="${esc(loc(pt.image))}" alt="${esc(loc(pt.title))}" loading="lazy"></figure>` : '');
  const tz = state.config.teaser;
  view.innerHTML = panelHead(`\u{1F4F0} ${t('patch.title')}`) + (tz ? `<section class="card patch teaser-card ${tz.image ? 'has-hero' : ''}">${hero(tz)}${teaserHtml(tz)}</section>` : '') + (patches.length ? patches.map((pt, i) => (i === 0
    ? `<section class="card patch ${pt.image ? 'has-hero' : ''}">${hero(pt)}<h2>${head(pt)}</h2>${body(pt)}</section>`
    : `<details class="card patch archived"><summary><strong>${head(pt)}</strong></summary>${hero(pt)}${body(pt)}</details>`)).join('') : `<p class="muted">${esc(t('patch.empty'))}</p>`);
  bindClose(view);
  if (patchUnread()) {
    state.me.patch = { ...state.me.patch, seen: state.me.patch.latest };
    document.querySelector('.tabbar .new-dot')?.remove();
    api('/patch/seen', {}).catch(() => {});
  }
}

// Choix de l'avatar : avatars disponibles, avatars à acheter, avatars à gagner en mission.
async function renderAvatars() {
  const view = document.getElementById('view');
  view.className = 'view scroll';
  const lock = '<svg class="lock" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7a5 5 0 0 1 10 0v3h1a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zm2 0h6V7a3 3 0 0 0-6 0z" fill="currentColor"/></svg>';

  const draw = (error) => {
    const ch = state.me.character;
    const tile = (a) => {
      const current = a.file === ch.avatar;
      const label = current ? t('avatars.currentLabel')
        : a.owned ? t('avatars.useLabel')
          : a.unlock === 'gold' ? t('avatars.buyLabel', { gold: fmtNum(a.price) }) : t('avatars.lockedLabel');
      return `
        <button type="button" class="avatar-btn ${current ? 'selected' : ''} ${a.owned ? '' : 'locked'} ${state.avatarBuy === a.file ? 'asking' : ''}"
          data-avatar="${esc(a.file)}" aria-label="${esc(label)}" aria-pressed="${current}" ${!a.owned && a.unlock !== 'gold' ? 'disabled' : ''}>
          <img class="avatar" src="${avatarUrl(a.file)}" alt="">
          ${a.owned ? '' : lock}
          ${!a.owned && a.unlock === 'gold' ? `<span class="price"><img src="assets/ui/gold.svg" alt="">${fmtNum(a.price)}</span>` : ''}
        </button>`;
    };
    const section = (title, list, hint) => (list.length ? `
      <section class="card"><h2>${esc(title)}</h2>
        ${hint ? `<p class="muted small">${esc(hint)}</p>` : ''}
        <div class="avatars">${list.map(tile).join('')}</div>
      </section>` : '');
    const asking = state.avatars.find((a) => a.file === state.avatarBuy);
    view.innerHTML = panelHead(t('avatars.title'))
      + (error ? `<p class="error" role="alert">${esc(error)}</p>` : '')
      + section(t('avatars.mine'), state.avatars.filter((a) => a.owned))
      + section(t('avatars.shop'), state.avatars.filter((a) => !a.owned && a.unlock === 'gold'))
      + (asking ? `<div class="card confirm-buy"><p>${esc(t('avatars.buy', { gold: fmtNum(asking.price) }))}</p>
          <div class="row"><button type="button" class="btn ghost" data-cancel>${esc(t('common.cancel'))}</button>
          <button type="button" class="btn" data-buy>${esc(t('common.confirm'))}</button></div></div>` : '')
      + section(t('avatars.missions'), state.avatars.filter((a) => !a.owned && a.unlock === 'mission'), t('avatars.missionHint'));
    bindClose(view);

    const send = async (path, avatar) => {
      state.avatarBuy = null;
      let err;
      try {
        const res = await api(path, { avatar });
        if (path === '/avatar/buy') sfx('buy');
        state.avatars = res.avatars;
        setMe(res);
      } catch (e) {
        if (e.status === 401) return sessionLost();
        err = e.message;
      }
      if (state.tab === 'avatars' && view.isConnected) draw(err);
    };
    view.querySelectorAll('[data-avatar]').forEach((b) => b.addEventListener('click', () => {
      const a = state.avatars.find((x) => x.file === b.dataset.avatar);
      if (!a || a.file === ch.avatar) return;
      if (a.owned) return send('/avatar', a.file);
      // Avatar payant : on demande une confirmation avant de dépenser l'or.
      state.avatarBuy = a.file;
      draw();
      view.querySelector('.confirm-buy')?.scrollIntoView({ block: 'nearest' });
    }));
    view.querySelector('[data-cancel]')?.addEventListener('click', () => { state.avatarBuy = null; draw(); });
    view.querySelector('[data-buy]')?.addEventListener('click', (e) => { e.target.disabled = true; send('/avatar/buy', asking.file); });
  };

  state.avatarBuy = null;
  view.innerHTML = panelHead(t('avatars.title')) + `<p class="muted">${esc(t('common.loading'))}</p>`;
  bindClose(view);
  try {
    state.avatars = (await api('/avatars')).avatars;
    if (state.tab === 'avatars' && view.isConnected) draw();
  } catch (err) {
    if (err.status === 401) return sessionLost();
    if (state.tab === 'avatars' && view.isConnected) {
      view.innerHTML = panelHead(t('avatars.title')) + `<p class="error">${esc(t('avatars.error'))}</p>`;
      bindClose(view);
    }
  }
}

// Conditions d'accès à un rang de classes.
function tierCondition(tier) {
  if (!Number.isInteger(tier.cost) || !Number.isInteger(tier.renown)) return t('classes.locked');
  const p = { renown: tier.renown, gold: fmtNum(tier.cost) };
  return tier.id === baseTierId() ? t('classes.baseCond', p) : t('classes.cond', p);
}

// Dépliant des règles : liste des classes par rang, avec description et prérequis.
function classesFold() {
  return `
    <details class="card fold">
      <summary>${esc(t('classes.title'))}</summary>
      <p class="muted small">${esc(t('classes.intro'))}</p>
      <button type="button" class="btn ghost compact" data-tree>${esc(t('classes.tree'))}</button>
      ${classTiers().map((tier) => `
        <h3 class="tier-title">${esc(loc(tier.name))}</h3>
        <p class="muted small">${esc(tierCondition(tier))}</p>
        <ul class="class-list">
          ${state.config.classes.filter((c) => c.tier === tier.id).map((c) => `
            <li>${classIcon(c)}<div><strong>${esc(loc(c.name))}</strong> ${weaponIcons(c)}
              ${effectText(c) ? `<span class="small">${esc(effectText(c))}</span>` : ''}
              ${loc(c.description) ? `<span class="muted small">${esc(loc(c.description))}</span>` : ''}
              ${(c.requires || []).length ? `<span class="muted small">${esc(t('classes.requires', { list: requiresText(c) }))}</span>` : ''}
              ${c.unlock ? `<span class="muted small">${esc(unlockText(c))}</span>` : ''}</div></li>`).join('')}
        </ul>`).join('')}
    </details>`;
}

// Arbre des classes : un rang par colonne, un trait par prérequis.
// Toucher une classe met en évidence tous les chemins qui y mènent et affiche ses conditions.
function renderClasses() {
  const view = document.getElementById('view');
  view.className = 'view';
  const classes = state.config.classes;
  const tiers = classTiers();
  const COL = 90, ROW = 66, NW = 80, NH = 58;
  const rows = Math.max(...tiers.map((tier) => classes.filter((c) => c.tier === tier.id).length));
  const H = rows * ROW;
  const pos = {};
  tiers.forEach((tier, col) => {
    const list = classes.filter((c) => c.tier === tier.id);
    list.forEach((c, i) => { pos[c.id] = { x: col * COL + (COL - NW) / 2, y: (i + 0.5) * (H / list.length) - NH / 2 }; });
  });
  const edges = [];
  for (const c of classes) for (const req of c.requires || []) if (pos[c.id] && pos[req]) edges.push({ from: req, to: c.id });

  // Classes situées sur un chemin menant à la classe choisie.
  const pathTo = (id) => {
    const seen = new Set();
    const walk = (x) => { if (seen.has(x)) return; seen.add(x); for (const req of klass(x)?.requires || []) walk(req); };
    walk(id);
    return seen;
  };

  const draw = (error) => {
    const ch = state.me.character;
    if (!pos[state.classSel]) state.classSel = ch.class;
    const sel = klass(state.classSel);
    const lit = pathTo(sel.id);
    const access = classAccess(sel);
    const tier = tierOf(sel);
    view.innerHTML = `
      <div class="panel-head pad">${`<h1 class="page-title">${esc(t('classes.tree'))}</h1>
        <button type="button" class="btn ghost compact" data-close>${esc(t('common.close'))}</button>`}</div>
      <div class="tree-scroll">
        <div class="tree-heads" style="width:${tiers.length * COL}px">
          ${tiers.map((tr) => `<span style="width:${COL}px">${esc(loc(tr.name))}</span>`).join('')}
        </div>
        <div class="tree" style="width:${tiers.length * COL}px;height:${H}px">
          <svg width="${tiers.length * COL}" height="${H}" aria-hidden="true">
            ${edges.map((e) => {
    const a = pos[e.from], b = pos[e.to];
    const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x, y2 = b.y + NH / 2, mx = (x1 + x2) / 2;
    const on = lit.has(e.to) && lit.has(e.from);
    return `<path class="${on ? 'on' : ''}" d="M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}"/>`;
  }).join('')}
          </svg>
          ${classes.filter((c) => pos[c.id]).map((c) => `
            <button type="button" data-node="${esc(c.id)}" aria-pressed="${c.id === sel.id}"
              class="node ${lit.has(c.id) ? 'on' : ''} ${c.id === sel.id ? 'selected' : ''} ${c.id === ch.class ? 'current' : ''}"
              style="left:${pos[c.id].x}px;top:${pos[c.id].y}px;width:${NW}px;height:${NH}px">
              ${classIcon(c)}<span>${esc(loc(c.name))}</span>
            </button>`).join('')}
        </div>
      </div>
      <section class="info class-info" aria-live="polite">
        <div class="class-head">${classIcon(sel)}
          <div><h3>${esc(loc(sel.name))}</h3><span class="muted small">${esc(loc(tier?.name))}${loc(sel.description) ? ' · ' + esc(loc(sel.description)) : ''}</span></div></div>
        ${(sel.requires || []).length ? `<p class="muted small">${esc(t('classes.requires', { list: requiresText(sel) }))}</p>` : ''}
        ${weaponIcons(sel) ? `<p class="small">${esc(t('weap.types'))} ${weaponIcons(sel)}</p>` : ''}
        ${effectText(sel) ? `<p class="small effect">${esc(effectText(sel))}</p>` : ''}
        ${sel.unlock && access.why !== unlockText(sel) ? `<p class="muted small">${esc(unlockText(sel))}</p>` : ''}
        <p class="muted small">${esc(tier ? tierCondition(tier) : '')}</p>
        ${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
        ${access.current ? `<p class="current-note">${esc(t('classes.current'))}</p>`
    : !access.ok ? `<p class="why">${esc(access.why)}</p>`
      : state.classConfirm === sel.id
        ? `<p class="small">${esc(t('classes.confirm', { name: loc(sel.name), gold: fmtNum(tier.cost) }))}</p>
           <div class="row"><button type="button" class="btn ghost" data-cancel>${esc(t('common.cancel'))}</button>
           <button type="button" class="btn" data-become>${esc(t('common.confirm'))}</button></div>`
        : state.me.player?.inCombat ? `<p class="why">\u{2694}\uFE0F ${esc(t('error.in_combat_class'))}</p>`
        : `<button type="button" class="btn" data-ask>${esc(t('classes.become', { name: loc(sel.name), gold: fmtNum(tier.cost) }))}</button>`}
      </section>`;
    bindClose(view);
    const scroller = view.querySelector('.tree-scroll');
    view.querySelectorAll('[data-node]').forEach((b) => b.addEventListener('click', () => {
      const keep = { x: scroller.scrollLeft, y: scroller.scrollTop };
      state.classSel = b.dataset.node;
      state.classConfirm = null;
      redraw(keep);
    }));
    // Le changement coûte de l'or : on demande une confirmation avant de l'envoyer.
    view.querySelectorAll('[data-ask], [data-cancel]').forEach((b) => b.addEventListener('click', () => {
      state.classConfirm = b.hasAttribute('data-ask') ? sel.id : null;
      redraw({ x: scroller.scrollLeft, y: scroller.scrollTop });
    }));
    const become = view.querySelector('[data-become]');
    if (become) become.addEventListener('click', async () => {
      become.disabled = true;
      state.classConfirm = null;
      const keep = { x: scroller.scrollLeft, y: scroller.scrollTop };
      let err;
      try { setMe(await api('/class', { class: sel.id })); } catch (e) {
        if (e.status === 401) return sessionLost();
        err = e.message;
      }
      if (state.tab !== 'classes' || !view.isConnected) return;
      redraw(keep, err);
    });
  };
  // Redessine en gardant la position de défilement de l'arbre.
  const redraw = (keep, error) => {
    draw(error);
    const s = view.querySelector('.tree-scroll');
    s.scrollLeft = keep.x;
    s.scrollTop = keep.y;
  };

  state.classConfirm = null;
  draw();
  // Amène la classe choisie dans la zone visible.
  const node = view.querySelector('.node.selected');
  if (node) node.scrollIntoView({ block: 'center', inline: 'center' });
}

// ------------------------------------------------------------ Session
function resetSession() {
  state.me = null;
  state.step = 1;
  state.draft = { pseudo: '', birthday: '', class: '', avatar: '', faction: '' };
  state.secretShown = false;
  state.selected = null;
  state.players = [];
  state.viewedTerritory = false;
  state.back = 'map';
  state.tab = 'map';
  state.authTab = 'login';
}

async function logout() {
  try { await api('/logout', {}); } catch { /* on déconnecte quand même côté client */ }
  resetSession();
  render();
}

function sessionLost() {
  resetSession();
  render();
}

// ------------------------------------------------------------ Démarrage
async function start() {
  try {
    const [config, map, avatars] = await Promise.all([
      fetch('config/game.json').then((r) => r.json()),
      fetch('config/map.json').then((r) => r.json()),
      fetch('/api/avatars').then((r) => r.json()).catch(() => ({ avatars: [] })),
    ]);
    config.map = map;
    // Classes réservées aux généraux : jamais proposées au joueur, mais connues pour afficher leur nom.
    config.npcClasses = config.classes.filter((c) => c.npc);
    config.classes = config.classes.filter((c) => !c.npc);
    state.config = config;
    state.avatars = avatars.avatars || [];
    fallbackDict = await loadDict(config.defaultLang);
    // Langue : choix déjà fait sur cet appareil, sinon langue du navigateur, sinon langue par défaut.
    const wanted = [storedLang(), (navigator.language || '').slice(0, 2).toLowerCase(), config.defaultLang].find(isLang);
    await setLang(wanted, { save: false });
  } catch {
    app.innerHTML = '<p class="loading">Impossible de charger le jeu. / Unable to load the game.</p>';
    return;
  }
  try { await signedIn(await api('/me')); } catch { state.me = null; }
  render();
  // Vérifie régulièrement les nouvelles notifications et récompenses.
  setInterval(() => { if (!document.hidden) refreshMe(); }, 30000);
  // Comptes à rebours, et état de la carte (batailles, positions) toutes les 10 secondes quand elle est ouverte.
  setInterval(tickTimers, 1000);
  setInterval(() => {
    if (document.hidden || !state.me?.character) return;
    if (state.tab === 'map' && mapView) mapView.reload();
    if (state.tab === 'journal' && journalView) journalView.reload();
  }, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshMe(); });
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
start();
