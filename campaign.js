'use strict';
// Moteur de campagne : actions, déplacements, batailles, repli, retour en jeu, mini-boss,
// journal du monde, classement, fin de campagne et points.
// Tous les réglages viennent de config/game.json, clé "campaign".
//
// Le temps est découpé en tours (10 minutes par défaut). Rien ne tourne « en continu » : l'état du monde
// est remis à jour par tick(), appelé régulièrement par le serveur et avant chaque action d'un joueur.

module.exports = function createCampaign(ctx) {
  const { db, config, grant, renown, HttpError, currentUser, readJson, send, startFaction, NEIGHBORS } = ctx;
  // Les nouvelles d'un territoire sous le brouillard d'une autre faction n'arrivent pas à ses ennemis restés loin.
  const FOG_NEWS = new Set(['territory_attacked', 'territory_lost']);
  const notify = (userId, type, params = {}) => {
    if (FOG_NEWS.has(type) && params && params.territory && fogFor(params.territory, userId) === 'hidden') return;
    ctx.notify(userId, type, params);
  };
  const onEvent = ctx.onEvent || (() => {});
  const metric = ctx.metric || (() => {}); // compteurs quotidiens pour régler l'économie (voir server.js)

  const C = {
    turnMinutes: 10, maxActions: 8, startActions: 8, battleTurns: 6, retreatTurns: 6,
    capitals: {}, homeBases: {}, annex: [],
    gather: { gold: 40, xp: 10 }, attackRewards: { gold: 150, xp: 60 }, defenseRewards: { gold: 60, xp: 25 },
    baseDefense: 2, npcDefense: {}, tierPower: {}, renownPower: 0.05, minChance: 0.05, maxChance: 0.95,
    // Contre-attaque : un territoire qui repousse une attaque devient insaisissable `minutes` minutes, et sa faction gagne
    // `attackBonus` % de puissance d'attaque sur les territoires ennemis voisins pendant ce temps (hors Serpents et Église).
    counter: { minutes: 240, attackBonus: 25, factionBonus: {} },
    // Factions qui défendent comme chez elles les territoires d'une autre (Loups de cendre : Église de Seiros).
    guardians: {},
    boss: { faction: 'serpents', chancePerTurn: 0.07, max: 1, power: 3, unrepelledMalus: 0.03, quietHours: { from: 0, to: 6, timezone: 'Europe/Paris' } },
    points: { win: 100 },
    // Fin de campagne automatique (jour de la semaine : 0 = dimanche … 6 = samedi) et points de fin de campagne par faction.
    // Clôture le mardi à minuit, soit la nuit du lundi au mardi (plus d'attaque, les combats se terminent), puis pause jusqu'à `reopenHour`,
    // `reopenDayOffset` jour(s) après le jour de clôture.
    schedule: { weekday: 2, hour: 0, minute: 0, reopenHour: 4, reopenDayOffset: 0, timezone: 'Europe/Paris' },
    // Repli manqué : le joueur est renvoyé à sa capitale, paie `revive.gold` (x2 après une attaque), perd son stock d'actions et gagne moins pendant `actions` actions.
    wound: { actions: 10 },
    // Victoire écrasante : au-delà de ce rapport de force (attaque / (attaque + défense)) l'issue est certaine, sans tirage.
    decisive: 0.8,
    finale: {
      territory: 10, mapBonus: [], survivor: 3, activityRatio: 0.05,
      efficiency: { attackWon: 5, defenseWon: 5, lowDeaths: { max: 80, deathsPerPlayer: 3 } }, exile: { gold: 150 },
    },
    cadenceGold: 10,
    hire: { gold: 300, power: 1.5, perBattle: 2 },
    revive: { gold: 100, attackerMultiplier: 2 },
    ranking: { combat: 10, victory: 30, gather: 2, rewards: [1000, 600, 300] },
    underdogs: {},
    // Missions de campagne : { id, title, description, condition: { event, count }, rewards: { gold, xp } }.
    missions: [], keyTerritory: 'garreg-mach', reactions: { cheerXp: 10, supportGold: 10, helpPct: 1, dailyCap: 10, cheerMinutes: 60 },
    // Capitale perdue : -lossPct % de puissance pour la faction tant qu'elle ne l'a pas reprise.
    // Capitale d'origine : -lossPct % si elle est perdue ; tenue, sa défense gagne perTerritory × nombre de territoires de la faction.
    capital: { lossPct: 10, perTerritory: 0.04 },
    // Avertissement de fin de campagne (notification à tous) quelques heures avant la clôture.
    endWarningHours: 3,
    // Saison : nombre de campagnes (une par semaine) avant le sacre des champions.
    season: { campaigns: 4 },
    // Constructions : une spécialité par territoire (fortress, market, academy), jusqu'à maxLevel niveaux payés en or (costs) ; perdues à la conquête.
    build: { maxLevel: 3, costs: [], specs: {} },
    // Capacités des seigneurs : la jauge d'une faction monte avec ses combats ; pleine, l'effet du seigneur dure `minutes`.
    gauge: { perAction: 1, perWin: 5, max: 100 }, lords: {},
    // Objectifs hebdomadaires de faction, tirés au sort à chaque campagne (voir objectiveStatus).
    objectives: [],
    // Signalements de faction (pings) : durée en minutes, délai entre deux signalements d'un joueur, maximum affiché.
    pings: { kinds: [], minutes: 30, cooldownSeconds: 60, max: 15 },
    exile: { trailingOnly: true, rewardMultiplier: 0.75, alwaysOpen: [], npcHosts: [] },
    defeat: { consolationGold: 200 },
    classEffects: { auraCap: 25 },
    ...(config.campaign || {}),
  };
  const P = { renownBaseXp: 100, renownGrowth: 1.1, ...(config.player || {}) };
  // Généraux : personnages non joueurs (IA). `roster` liste chacun avec sa faction, son territoire d'origine, sa lignée de classes,
  // son coefficient de puissance et les factions qui peuvent l'épargner.
  const G = {
    actions: 4, level: { min: 1, base: 0.5, perCoef: 0.25 }, reward: { gold: 120, xp: 50 }, attackChance: 0.03, maxSorties: 2, verdictTurns: 6,
    serpents: { chance: 0.3, finalBoss: null, pointsBonus: 0.15 }, roster: [], ...(config.generals || {}),
  };
  const GEN = new Map(G.roster.map((g) => [g.id, g]));
  // Seigneurs : ils ne quittent pas leur capitale tant qu'ils la tiennent, la défendent toujours, et ne meurent pas tant qu'il reste
  // un autre général sous leur bannière (Yuri retourne alors à Garreg-Mach, les autres rejoignent un allié et ordonnent la reprise).
  const LORDS = G.lords || {};
  // Seigneur : par son identifiant, ou (ligne de la table) seulement tant qu'il sert la faction qu'il dirige (Yuri passé à une autre faction n'en est plus le seigneur).
  const isLord = (x) => (typeof x === 'string' ? Object.values(LORDS).includes(x) : !!x && LORDS[x.faction] === x.gid);
  // Église de Seiros : ses chevaliers gardent Garreg-Mach autour de Rhea (son seigneur), partent en croisade contre une faction
  // qui domine la carte, et si Garreg-Mach tombe, Rhea s'éveille en l'Immaculée et lance ses assauts pour le reprendre.
  const CH = {
    faction: 'eglise', seat: 'garreg-mach', lord: 'rhea', immaculate: 'immaculate',
    crusade: { start: 0.45, end: 0.38, sorties: 3, garrison: 2 },
    awakening: { waves: 3, waveGapHours: 4, power: 3, raidChance: 0.15, maxRaids: 1, pointsBonus: 0.1 },
    immaculateForm: { after: 3, name: "L'Immaculée", avatar: 'assets/characters/church_of_seiros/immaculate_one.webp' },
    ...(G.church || {}),
  };
  // Overdrive : les dernières heures de la campagne (avant la clôture), les joueurs encore en jeu (pas les exilés) frappent plus fort ;
  // ceux des factions minoritaires reçoivent Overdrive+.
  const OD = {
    hours: 24,
    base: { attackPct: 10, maxActions: 2, garregPct: 20, factionPointsPct: 50 },
    plus: { attackPct: 15, maxActions: 3, garregPct: 25, factionPointsPct: 50, gold: 20, xp: 2 },
    ...(C.overdrive || {}),
  };
  const OD_FLAT_SOURCES = new Set(['gather', 'conquest', 'defense', 'general']);
  if (process.env.OVERDRIVE_HOURS !== undefined) OD.hours = Number(process.env.OVERDRIVE_HOURS); // tests
  const odCfg = (level) => (level ? OD[level] : null);
  // Siège d'un seigneur : la capitale de sa faction, ou Garreg-Mach pour l'Église.
  const seatOf = (f) => C.capitals[f] || (f === CH.faction ? CH.seat : null);
  const raidRoll = () => (process.env.TEST_RAID_ROLL !== undefined ? Number(process.env.TEST_RAID_ROLL) : Math.random());
  // Pour les tests : TURN_SECONDS raccourcit les tours, TEST_ROLL fixe le tirage des batailles (0 = réussite),
  // BOSS_CHANCE remplace la probabilité d'apparition d'un mini-boss.
  const TURN_MS = (Number(process.env.TURN_SECONDS) || C.turnMinutes * 60) * 1000;
  const roll = () => (process.env.TEST_ROLL !== undefined ? Number(process.env.TEST_ROLL) : Math.random());
  const BOSS_CHANCE = process.env.BOSS_CHANCE !== undefined ? Number(process.env.BOSS_CHANCE) : C.boss.chancePerTurn;
  if (process.env.CADENCE_GOLD !== undefined) C.cadenceGold = Number(process.env.CADENCE_GOLD);
  if (process.env.DECISIVE !== undefined) C.decisive = Number(process.env.DECISIVE); // tests
  if (process.env.RETREAT_TURNS !== undefined) C.retreatTurns = Number(process.env.RETREAT_TURNS); // tests

  const TERR = config.map.territories;
  const terr = (id) => TERR.find((t) => t.id === id);
  const ANNEX = new Set(C.annex);
  const PLAYABLE = new Set(config.factions.filter((f) => !f.npc).map((f) => f.id));
  const importance = (id) => Number(terr(id)?.importance) || 1;
  // Avantages d'une faction en infériorité (clé "underdogs") : refuge, retour gratuit, force du petit nombre, gains accrus.
  const perks = (faction) => C.underdogs[faction] || {};
  const neighbors = (id) => [...(NEIGHBORS.get(id) || [])];

  db.exec(`
    CREATE TABLE IF NOT EXISTS campaigns (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      ended_at   TEXT,
      winner     TEXT,
      summary    TEXT
    );
    CREATE TABLE IF NOT EXISTS faction_points (
      faction TEXT PRIMARY KEY,
      points  INTEGER NOT NULL DEFAULT 0
    );
    -- État d'un joueur dans la campagne en cours. status : alive, retreating (doit se replier) ou dead.
    CREATE TABLE IF NOT EXISTS player_state (
      user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      territory     TEXT NOT NULL,
      actions       INTEGER NOT NULL,
      actions_at    INTEGER NOT NULL,
      status        TEXT NOT NULL DEFAULT 'alive',
      retreat_until INTEGER
    );
    CREATE TABLE IF NOT EXISTS battles (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      territory   TEXT NOT NULL,
      attacker    TEXT NOT NULL,
      defender    TEXT,
      boss_power  REAL NOT NULL DEFAULT 0,
      started_at  INTEGER NOT NULL,
      ends_at     INTEGER NOT NULL,
      resolved_at INTEGER,
      success     INTEGER,
      chance      REAL
    );
    CREATE INDEX IF NOT EXISTS battles_open ON battles (resolved_at, territory);
    -- Déplacements gratuits du Paladin noir : un par bataille.
    CREATE TABLE IF NOT EXISTS battle_free_moves (
      battle_id INTEGER NOT NULL,
      user_id   INTEGER NOT NULL,
      PRIMARY KEY (battle_id, user_id)
    );
    -- Une ligne par action Attaquer ou Défendre, ou par renfort payé (kind = 'hire').
    -- battle_id vide = garnison posée hors bataille (expire).
    CREATE TABLE IF NOT EXISTS contributions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      battle_id  INTEGER,
      territory  TEXT NOT NULL,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      faction    TEXT NOT NULL,
      side       TEXT NOT NULL,
      power      REAL NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS campaign_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- Journal du monde : ce qui se passe sur la carte, visible par tous.
    CREATE TABLE IF NOT EXISTS world_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      type        TEXT NOT NULL,
      params      TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    -- Un appel à l'aide par joueur et par bataille.
    CREATE TABLE IF NOT EXISTS battle_rallies (
      battle_id INTEGER NOT NULL,
      user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (battle_id, user_id)
    );
    -- Score de chaque joueur dans une campagne (classement).
    CREATE TABLE IF NOT EXISTS campaign_scores (
      campaign_id INTEGER NOT NULL,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      score       INTEGER NOT NULL DEFAULT 0,
      deaths      INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (campaign_id, user_id)
    );
    -- Distinctions gagnées par un joueur (une par campagne et par type).
    -- Généraux de la campagne en cours. status : alive, captive (vaincu, en attente du verdict des vainqueurs) ou dead.
    -- faction vide = indépendant ; les généraux des Serpents attendent hors carte (territory vide) qu'un raid les fasse apparaître.
    -- Relations (niveau de soutien) d'un joueur avec chaque général : permanentes, elles survivent aux campagnes.
    CREATE TABLE IF NOT EXISTS relations (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      gid        TEXT NOT NULL,
      points     INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER,
      PRIMARY KEY (user_id, gid)
    );
    -- Délais entre deux offrandes d'un même type (cadeau sur place : une fois par heure).
    CREATE TABLE IF NOT EXISTS gift_cooldowns (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind    TEXT NOT NULL,
      at      INTEGER NOT NULL,
      PRIMARY KEY (user_id, kind)
    );
    CREATE TABLE IF NOT EXISTS generals (
      gid        TEXT PRIMARY KEY,
      faction    TEXT,
      territory  TEXT NOT NULL DEFAULT '',
      status     TEXT NOT NULL DEFAULT 'alive',
      actions    INTEGER NOT NULL,
      actions_at INTEGER NOT NULL,
      spared     INTEGER NOT NULL DEFAULT 0,
      move_turn  INTEGER NOT NULL DEFAULT -1
    );
    -- Actions d'un général dans une bataille (une attaque ou une défense par bataille).
    CREATE TABLE IF NOT EXISTS general_contribs (
      battle_id INTEGER NOT NULL,
      gid       TEXT NOT NULL,
      side      TEXT NOT NULL,
      power     REAL NOT NULL,
      PRIMARY KEY (battle_id, gid)
    );
    -- Général vaincu qui peut être épargné : les vainqueurs ont jusqu'à expires_at pour décider, sinon il meurt.
    CREATE TABLE IF NOT EXISTS general_verdicts (
      gid        TEXT PRIMARY KEY,
      winner     TEXT NOT NULL,
      battle_id  INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    -- Résultat de fin de campagne de chaque participant, montré une fois dans une fenêtre.
    CREATE TABLE IF NOT EXISTS campaign_results (
      campaign_id INTEGER NOT NULL,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      data        TEXT NOT NULL,
      seen        INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (campaign_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS seasons (season INTEGER PRIMARY KEY, data TEXT NOT NULL);
    -- Constructions (une spécialité et un niveau par territoire), objectifs de faction et leur progression, signalements de faction.
    CREATE TABLE IF NOT EXISTS territory_builds (territory TEXT PRIMARY KEY, spec TEXT NOT NULL, level INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS faction_objectives (
      campaign_id INTEGER NOT NULL, faction TEXT NOT NULL, objective TEXT NOT NULL, PRIMARY KEY (campaign_id, faction)
    );
    CREATE TABLE IF NOT EXISTS faction_progress (
      campaign_id INTEGER NOT NULL, faction TEXT NOT NULL, key TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (campaign_id, faction, key)
    );
    CREATE TABLE IF NOT EXISTS pings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, faction TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, territory TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    -- Missions de campagne : progression et récompenses récupérées, remises à zéro à chaque campagne.
    CREATE TABLE IF NOT EXISTS campaign_mission_progress (
      campaign_id INTEGER NOT NULL,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event       TEXT NOT NULL,
      count       INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (campaign_id, user_id, event)
    );
    CREATE TABLE IF NOT EXISTS campaign_mission_claims (
      campaign_id INTEGER NOT NULL,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mission_id  TEXT NOT NULL,
      PRIMARY KEY (campaign_id, user_id, mission_id)
    );
    -- Réactions du journal du monde (féliciter, soutenir, envoyer de l'aide) : une de chaque type par joueur et par événement.
    CREATE TABLE IF NOT EXISTS journal_reactions (
      event_id INTEGER NOT NULL,
      user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind     TEXT NOT NULL,
      PRIMARY KEY (event_id, user_id, kind)
    );
    CREATE TABLE IF NOT EXISTS distinctions (
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      distinction TEXT NOT NULL,
      campaign_id INTEGER NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (user_id, distinction, campaign_id)
    );
    -- Strike down! : un vainqueur frappe un vaincu en repli (une fois par bataille et par cible).
    CREATE TABLE IF NOT EXISTS battle_strikes (
      battle_id INTEGER NOT NULL,
      striker   INTEGER NOT NULL,
      target    INTEGER NOT NULL,
      at        INTEGER NOT NULL,
      PRIMARY KEY (battle_id, striker, target)
    );
    -- Inventaire : objets de chaque joueur (config « items »).
    CREATE TABLE IF NOT EXISTS inventory (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item    TEXT NOT NULL,
      qty     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, item)
    );
    -- Brouillard (Fog in a bottle) : territoire voilé pour les ennemis d'une faction, jusqu'à la fin d'une bataille ou une heure.
    CREATE TABLE IF NOT EXISTS fogs (
      territory TEXT PRIMARY KEY,
      faction   TEXT NOT NULL,
      battle_id INTEGER,
      until     INTEGER,
      user_id   INTEGER
    );
    -- Bannière de ralliement : bonus de puissance d'une faction pour une bataille.
    CREATE TABLE IF NOT EXISTS battle_buffs (
      battle_id INTEGER NOT NULL,
      faction   TEXT NOT NULL,
      kind      TEXT NOT NULL,
      pct       REAL NOT NULL,
      PRIMARY KEY (battle_id, faction, kind)
    );
    -- Trésors : coffres posés sur les territoires d'une faction en perdition (classique ou rare), à ouvrir sur place.
    CREATE TABLE IF NOT EXISTS treasures (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      territory  TEXT NOT NULL,
      faction    TEXT NOT NULL,
      rarity     TEXT NOT NULL,
      spawned_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    -- Armes possédées (une ligne par exemplaire ; uses = utilisations restantes d'un bâton, vide = illimité).
    CREATE TABLE IF NOT EXISTS weapons_owned (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      weapon  TEXT NOT NULL,
      uses    INTEGER
    );
    -- Bâton Ward : +pct % de défense pour une faction sur un territoire jusqu'à until.
    CREATE TABLE IF NOT EXISTS wards (
      territory TEXT NOT NULL,
      faction   TEXT NOT NULL,
      pct       REAL NOT NULL,
      until     INTEGER NOT NULL,
      PRIMARY KEY (territory, faction)
    );
    -- Effets posés sur un territoire pour une faction (Engrais : récolte triplée).
    CREATE TABLE IF NOT EXISTS territory_effects (
      territory TEXT NOT NULL,
      faction   TEXT NOT NULL,
      kind      TEXT NOT NULL,
      until     INTEGER NOT NULL,
      PRIMARY KEY (territory, faction, kind)
    );
    -- Marteau : joueurs qui ne peuvent plus attaquer ni défendre sur un territoire jusqu'à until.
    CREATE TABLE IF NOT EXISTS territory_bans (
      user_id   INTEGER NOT NULL,
      territory TEXT NOT NULL,
      until     INTEGER NOT NULL,
      PRIMARY KEY (user_id, territory)
    );
    -- Sceau de trêve : territoire insaisissable jusqu'à until.
    CREATE TABLE IF NOT EXISTS truces (
      territory TEXT PRIMARY KEY,
      until     INTEGER NOT NULL
    );
    -- Choix de faction en début de campagne (patch 4.7) : un par joueur et par campagne, avec le bonus obtenu.
    CREATE TABLE IF NOT EXISTS faction_picks (
      user_id      INTEGER NOT NULL,
      campaign_id  INTEGER NOT NULL,
      from_faction TEXT,
      to_faction   TEXT NOT NULL,
      rank         INTEGER,
      tier         TEXT,
      reward       TEXT,
      at           INTEGER NOT NULL,
      PRIMARY KEY (user_id, campaign_id)
    );
    -- Distinctions à paliers (config « feats ») : le plus haut palier atteint par joueur.
    CREATE TABLE IF NOT EXISTS feat_tiers (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      feat       TEXT NOT NULL,
      tier       INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, feat)
    );
  `);
  {
    const cols = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols('player_state').includes('bonus_turn')) db.exec('ALTER TABLE player_state ADD COLUMN bonus_turn INTEGER');
    if (!cols('player_state').includes('fatigue_since')) db.exec('ALTER TABLE player_state ADD COLUMN fatigue_since INTEGER');
    if (!cols('player_state').includes('exhausted_until')) db.exec('ALTER TABLE player_state ADD COLUMN exhausted_until INTEGER');
    if (!cols('player_state').includes('frozen')) db.exec('ALTER TABLE player_state ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0'); // Fimbulvetr
    if (!cols('weapons_owned').includes('perk')) db.exec('ALTER TABLE weapons_owned ADD COLUMN perk INTEGER'); // objet de bonus de faction
    if (!cols('characters').includes('title')) db.exec('ALTER TABLE characters ADD COLUMN title TEXT'); // titre affiché (distinction)
    if (!cols('player_state').includes('revive_asked')) db.exec('ALTER TABLE player_state ADD COLUMN revive_asked INTEGER NOT NULL DEFAULT 0');
    // Équipement : arme (ligne de weapons_owned) et objet (bouclier, anneau… à venir).
    if (!cols('player_state').includes('weapon_id')) db.exec('ALTER TABLE player_state ADD COLUMN weapon_id INTEGER');
    // Patch 3.0 : trophées légendaires (campaign_id : rendus à la fin de la campagne), points de compétence, types débloqués par classe.
    if (!cols('weapons_owned').includes('campaign_id')) db.exec('ALTER TABLE weapons_owned ADD COLUMN campaign_id INTEGER');
    if (!cols('treasures').includes('weapon')) db.exec('ALTER TABLE treasures ADD COLUMN weapon TEXT');
    if (!cols('treasures').includes('general')) db.exec('ALTER TABLE treasures ADD COLUMN general TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS skill_points (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, class TEXT NOT NULL, pts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS weapon_unlocks (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, class TEXT NOT NULL, type TEXT NOT NULL, PRIMARY KEY (user_id, class, type));
      CREATE TABLE IF NOT EXISTS weapon_flags (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, flag TEXT NOT NULL, PRIMARY KEY (user_id, flag));`);
    if (!cols('player_state').includes('gear_id')) db.exec('ALTER TABLE player_state ADD COLUMN gear_id INTEGER');
    if (!cols('contributions').includes('kind')) db.exec("ALTER TABLE contributions ADD COLUMN kind TEXT NOT NULL DEFAULT 'action'");
    // Exil : faction rejointe par un joueur dont la faction est hors jeu (vide = il combat pour la sienne).
    if (!cols('player_state').includes('exile_faction')) db.exec('ALTER TABLE player_state ADD COLUMN exile_faction TEXT');
    // Effets de classe : série d'actions du Combattant, malus de récompense après une téléportation, amende des replis ratés.
    if (!cols('player_state').includes('streak_territory')) db.exec('ALTER TABLE player_state ADD COLUMN streak_territory TEXT');
    if (!cols('player_state').includes('streak_count')) db.exec('ALTER TABLE player_state ADD COLUMN streak_count INTEGER NOT NULL DEFAULT 0');
    if (!cols('player_state').includes('reward_debuff')) db.exec('ALTER TABLE player_state ADD COLUMN reward_debuff INTEGER NOT NULL DEFAULT 0');
    if (!cols('player_state').includes('retreat_penalty')) db.exec('ALTER TABLE player_state ADD COLUMN retreat_penalty INTEGER NOT NULL DEFAULT 0');
    // Faction créditée d'une défense réussie quand ce n'est pas le propriétaire (Loups de cendre pour l'Église de Seiros).
    if (!cols('battles').includes('credit')) db.exec('ALTER TABLE battles ADD COLUMN credit TEXT');
    if (!cols('campaign_scores').includes('deaths')) db.exec('ALTER TABLE campaign_scores ADD COLUMN deaths INTEGER NOT NULL DEFAULT 0');
    // Un joueur qui tombe après une attaque ratée paie son retour plus cher (fall_mult), et ceux d'un exilé ne comptent pas pour sa faction.
    if (!cols('player_state').includes('fall_mult')) db.exec('ALTER TABLE player_state ADD COLUMN fall_mult REAL NOT NULL DEFAULT 1');
    if (!cols('campaign_scores').includes('faction_score')) db.exec('ALTER TABLE campaign_scores ADD COLUMN faction_score INTEGER NOT NULL DEFAULT 0');
    if (!cols('campaign_scores').includes('exile_combats')) db.exec('ALTER TABLE campaign_scores ADD COLUMN exile_combats INTEGER NOT NULL DEFAULT 0');
    if (!cols('journal_reactions').includes('at')) db.exec('ALTER TABLE journal_reactions ADD COLUMN at INTEGER NOT NULL DEFAULT 0');
    // Aide envoyée par des alliés : points de pourcentage ajoutés (ou retirés, côté défense) aux chances de l'attaque.
    if (!cols('battles').includes('help')) db.exec('ALTER TABLE battles ADD COLUMN help INTEGER NOT NULL DEFAULT 0');
    // Raid des Serpents mené par un général.
    if (!cols('battles').includes('general')) db.exec('ALTER TABLE battles ADD COLUMN general TEXT');
    if (!cols('battles').includes('ashen')) db.exec('ALTER TABLE battles ADD COLUMN ashen TEXT'); // faction combattue par le Démon cendré
    // Patch 4.9 : prolongations (temps ajouté en fin de bataille) et attaquants verrouillés pendant les dernières minutes.
    if (!cols('battles').includes('overtime')) db.exec('ALTER TABLE battles ADD COLUMN overtime INTEGER NOT NULL DEFAULT 0');
    db.exec(`CREATE TABLE IF NOT EXISTS battle_overtime (battle_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (battle_id, user_id));
      -- Amitié avec les Loups de cendre : par joueur, par Loup, remise à zéro à chaque campagne.
      CREATE TABLE IF NOT EXISTS wolf_friends (campaign_id INTEGER NOT NULL, user_id INTEGER NOT NULL, gid TEXT NOT NULL, points INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (campaign_id, user_id, gid));`);
    if (!cols('contributions').includes('streak')) db.exec('ALTER TABLE contributions ADD COLUMN streak INTEGER NOT NULL DEFAULT 0');
    // Points de vie : ancienne fraction des PV max, remplacée par hp_pts (points entiers) ci-dessous.
    if (!cols('player_state').includes('hp')) db.exec('ALTER TABLE player_state ADD COLUMN hp REAL NOT NULL DEFAULT 1');
    if (!cols('player_state').includes('vial_day')) db.exec('ALTER TABLE player_state ADD COLUMN vial_day TEXT');
    if (!cols('player_state').includes('vial_n')) db.exec('ALTER TABLE player_state ADD COLUMN vial_n INTEGER NOT NULL DEFAULT 0');
    if (!cols('generals').includes('hp')) db.exec('ALTER TABLE generals ADD COLUMN hp REAL NOT NULL DEFAULT 1');
    // PV en points entiers (patch 2.0) : vide = pleine santé ; remplace la fraction « hp » (laissée de côté, plus lue).
    if (!cols('player_state').includes('hp_pts')) db.exec('ALTER TABLE player_state ADD COLUMN hp_pts INTEGER');
    if (!cols('player_state').includes('poisoned')) db.exec('ALTER TABLE player_state ADD COLUMN poisoned TEXT');
    if (!cols('generals').includes('poisoned')) db.exec('ALTER TABLE generals ADD COLUMN poisoned TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS strike_anims (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, params TEXT NOT NULL, created_at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0)`);
    if (!cols('player_state').includes('hp_hurt_at')) db.exec('ALTER TABLE player_state ADD COLUMN hp_hurt_at INTEGER');
    if (!cols('player_state').includes('hp_regen_at')) db.exec('ALTER TABLE player_state ADD COLUMN hp_regen_at INTEGER');
    if (!cols('player_state').includes('heal_lock')) db.exec('ALTER TABLE player_state ADD COLUMN heal_lock INTEGER NOT NULL DEFAULT 0');
    if (!cols('generals').includes('hp_pts')) db.exec('ALTER TABLE generals ADD COLUMN hp_pts INTEGER');
    if (!cols('generals').includes('retreat_until')) db.exec('ALTER TABLE generals ADD COLUMN retreat_until INTEGER');
    if (!cols('generals').includes('retreat_battle')) db.exec('ALTER TABLE generals ADD COLUMN retreat_battle INTEGER');
    if (!cols('generals').includes('reinforcing')) db.exec('ALTER TABLE generals ADD COLUMN reinforcing INTEGER');
  }
  db.exec(`
    -- Relations entre joueurs : une jauge partagée par paire (a < b), permanente comme celles des généraux.
    CREATE TABLE IF NOT EXISTS player_relations (
      a INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      b INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      points INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER,
      PRIMARY KEY (a, b)
    );
    -- Offrandes entre joueurs : pour « Dire merci » (une fois, dans les 24 h) et le délai du cadeau sur place.
    CREATE TABLE IF NOT EXISTS player_gifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      points INTEGER NOT NULL,
      at INTEGER NOT NULL,
      thanked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS player_gifts_pair ON player_gifts (from_id, to_id, kind, at);
    -- Ordre donné à un général par un joueur (un seul à la fois) : attaquer, défendre ou se déplacer vers un territoire.
    CREATE TABLE IF NOT EXISTS general_orders (
      gid TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  {
  }

  const iso = () => new Date().toISOString();
  const q = {
    campaign: db.prepare('SELECT * FROM campaigns WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1'),
    newCampaign: db.prepare('INSERT INTO campaigns (started_at) VALUES (?)'),
    endCampaign: db.prepare('UPDATE campaigns SET ended_at = ?, winner = ?, summary = ? WHERE id = ?'),
    owners: db.prepare('SELECT id, faction FROM territories'),
    setOwner: db.prepare('UPDATE territories SET faction = ?, updated_at = ? WHERE id = ?'),
    char: db.prepare('SELECT user_id, pseudo, faction, class, class_path, xp, gold FROM characters WHERE user_id = ?'),
    gold: db.prepare('SELECT gold FROM characters WHERE user_id = ?'),
    takeGold: db.prepare('UPDATE characters SET gold = gold - ? WHERE user_id = ?'),
    addGoldRaw: db.prepare('UPDATE characters SET gold = gold + ? WHERE user_id = ?'),
    // Joueurs en vie (ou en train de se replier) avec leur camp, leur classe et leur renommée : présence sur la carte.
    alivePlayers: db.prepare(`SELECT p.user_id, p.territory, COALESCE(p.exile_faction, c.faction) AS faction, c.class, c.class_path, c.xp
                              FROM player_state p JOIN characters c ON c.user_id = p.user_id WHERE p.status != 'dead'`),
    battleRows: db.prepare('SELECT user_id, faction, side, power, kind, streak, created_at FROM contributions WHERE battle_id = ?'),
    setStreak: db.prepare('UPDATE player_state SET streak_territory = ?, streak_count = ? WHERE user_id = ?'),
    setRewardDebuff: db.prepare('UPDATE player_state SET reward_debuff = ? WHERE user_id = ?'),
    tickDebuff: db.prepare('UPDATE player_state SET reward_debuff = MAX(reward_debuff - 1, 0) WHERE user_id = ?'),
    chars: db.prepare('SELECT user_id, faction FROM characters'),
    payGold: db.prepare('UPDATE characters SET gold = gold - ? WHERE user_id = ? AND gold >= ?'),
    loseXp: db.prepare('UPDATE characters SET xp = xp - ? WHERE user_id = ? AND xp >= ?'),
    state: db.prepare('SELECT * FROM player_state WHERE user_id = ?'),
    insertState: db.prepare('INSERT OR REPLACE INTO player_state (user_id, territory, actions, actions_at, status, retreat_until) VALUES (?, ?, ?, ?, ?, NULL)'),
    setActions: db.prepare('UPDATE player_state SET actions = ?, actions_at = ? WHERE user_id = ?'),
    setHpPts: db.prepare('UPDATE player_state SET hp_pts = ? WHERE user_id = ?'),
    setPoison: db.prepare('UPDATE player_state SET poisoned = ? WHERE user_id = ?'),
    setGenPoison: db.prepare('UPDATE generals SET poisoned = ? WHERE gid = ?'),
    playersAt: db.prepare("SELECT user_id FROM player_state WHERE territory = ? AND status IN ('alive', 'retreating')"),
    addStrikeAnim: db.prepare('INSERT INTO strike_anims (user_id, params, created_at) VALUES (?, ?, ?)'),
    strikeAnims: db.prepare('SELECT id, params, created_at FROM strike_anims WHERE user_id = ? AND seen = 0 ORDER BY id LIMIT 10'),
    seeStrikeAnims: db.prepare('UPDATE strike_anims SET seen = 1 WHERE user_id = ? AND id <= ?'),
    setHurtAt: db.prepare('UPDATE player_state SET hp_hurt_at = ? WHERE user_id = ?'),
    setRegenAt: db.prepare('UPDATE player_state SET hp_regen_at = ? WHERE user_id = ?'),
    setGenHpPts: db.prepare('UPDATE generals SET hp_pts = ? WHERE gid = ?'),
    orders: db.prepare('SELECT * FROM general_orders'),
    orderOf: db.prepare('SELECT * FROM general_orders WHERE gid = ?'),
    addOrder: db.prepare('INSERT INTO general_orders (gid, user_id, kind, target, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'),
    dropOrder: db.prepare('DELETE FROM general_orders WHERE gid = ?'),
    setGenRetreat: db.prepare('UPDATE generals SET retreat_until = ?, retreat_battle = ? WHERE gid = ?'),
    genRetreatingFrom: db.prepare("SELECT * FROM generals WHERE retreat_battle = ? AND status = 'alive' AND retreat_until > ?"),
    pairGet: db.prepare('SELECT points FROM player_relations WHERE a = ? AND b = ?'),
    pairSet: db.prepare(`INSERT INTO player_relations (a, b, points, updated_at) VALUES (?, ?, ?, ?)
                         ON CONFLICT (a, b) DO UPDATE SET points = excluded.points, updated_at = excluded.updated_at`),
    pairsOf: db.prepare(`SELECT CASE WHEN r.a = ? THEN r.b ELSE r.a END AS other, r.points FROM player_relations r WHERE (r.a = ? OR r.b = ?) AND r.points > 0`),
    addPlayerGift: db.prepare('INSERT INTO player_gifts (from_id, to_id, kind, points, at) VALUES (?, ?, ?, ?, ?)'),
    lastPlayerGift: db.prepare('SELECT at FROM player_gifts WHERE from_id = ? AND to_id = ? AND kind = ? ORDER BY at DESC LIMIT 1'),
    birthdaysOn: db.prepare('SELECT user_id, pseudo, faction, class, avatar FROM characters WHERE substr(birthday, 6) IN (?, ?) ORDER BY pseudo'),
    playerGift: db.prepare('SELECT * FROM player_gifts WHERE id = ?'),
    thankGift: db.prepare('UPDATE player_gifts SET thanked = 1 WHERE id = ? AND thanked = 0'),
    giftsTo: db.prepare('SELECT id, thanked, at FROM player_gifts WHERE to_id = ? AND at >= ?'),
    genFans: db.prepare(`SELECT r.user_id, r.points, c.pseudo, c.avatar FROM relations r JOIN characters c ON c.user_id = r.user_id
                         WHERE r.gid = ? AND r.points > 0 ORDER BY r.points DESC LIMIT ?`),
    hpPlayers: db.prepare(`SELECT p.user_id, p.territory, COALESCE(p.exile_faction, c.faction) AS faction, c.class, p.hp_hurt_at, p.hp_regen_at
                           FROM player_state p JOIN characters c ON c.user_id = p.user_id WHERE p.status != 'dead' AND p.hp_pts IS NOT NULL`),
    healers: db.prepare(`SELECT c.*, p.territory, COALESCE(p.exile_faction, c.faction) AS faction FROM player_state p
                         JOIN characters c ON c.user_id = p.user_id WHERE p.status = 'alive' AND p.territory IS NOT NULL`),
    hpHere: db.prepare(`SELECT p.user_id, p.hp, c.class, c.pseudo FROM player_state p JOIN characters c ON c.user_id = p.user_id
                        WHERE p.status != 'dead' AND p.territory = ? AND COALESCE(p.exile_faction, c.faction) = ?`),
    setBonusTurn: db.prepare('UPDATE player_state SET bonus_turn = ? WHERE user_id = ?'),
    setTerritory: db.prepare("UPDATE player_state SET territory = ?, status = 'alive', retreat_until = NULL, retreat_penalty = 0, revive_asked = 0, fall_mult = 1 WHERE user_id = ?"),
    setRetreating: db.prepare("UPDATE player_state SET status = 'retreating', retreat_until = ?, retreat_penalty = ?, fall_mult = ? WHERE user_id = ?"),
    setDead: db.prepare("UPDATE player_state SET status = 'dead', retreat_until = NULL WHERE user_id = ?"),
    askRevive: db.prepare('UPDATE player_state SET revive_asked = 1 WHERE user_id = ?'),
    setExile: db.prepare('UPDATE player_state SET exile_faction = ? WHERE user_id = ?'),
    clearExile: db.prepare('UPDATE player_state SET exile_faction = NULL WHERE user_id = ?'),
    exilesOf: db.prepare('SELECT user_id FROM player_state WHERE exile_faction = ?'),
    deadPlayers: db.prepare("SELECT p.user_id, c.faction FROM player_state p JOIN characters c ON c.user_id = p.user_id WHERE p.status = 'dead'"),
    // Membres d'une faction qui ont pris part à la campagne (au moins un point au classement).
    participants: db.prepare('SELECT s.user_id FROM campaign_scores s JOIN characters c ON c.user_id = s.user_id WHERE s.campaign_id = ? AND s.score > 0 AND c.faction = ?'),
    lastResolvedAt: db.prepare('SELECT * FROM battles WHERE territory = ? AND resolved_at IS NOT NULL ORDER BY resolved_at DESC, id DESC LIMIT 1'),
    retreatingHere: db.prepare(`SELECT p.user_id, p.retreat_until, p.retreat_penalty, p.fall_mult, c.pseudo, c.avatar, c.class, c.xp, c.faction FROM player_state p
                                 JOIN characters c ON c.user_id = p.user_id WHERE p.territory = ? AND p.status = 'retreating' AND p.retreat_until > ?`),
    playersHereAny: db.prepare(`SELECT p.user_id, p.retreat_until, p.retreat_penalty, p.fall_mult, c.pseudo, c.avatar, c.class, c.xp, c.faction FROM player_state p
                                 JOIN characters c ON c.user_id = p.user_id WHERE p.territory = ? AND p.status IN ('alive', 'retreating')`),
    struck: db.prepare('SELECT 1 FROM battle_strikes WHERE battle_id = ? AND striker = ? AND target = ?'),
    addStrike: db.prepare('INSERT OR IGNORE INTO battle_strikes (battle_id, striker, target, at) VALUES (?, ?, ?, ?)'),
    onSide: db.prepare('SELECT 1 FROM contributions WHERE battle_id = ? AND user_id = ? AND side = ? LIMIT 1'),
    setReinforcing: db.prepare('UPDATE generals SET reinforcing = ? WHERE gid = ?'),
    clearReinforcing: db.prepare('UPDATE generals SET reinforcing = NULL WHERE reinforcing = ?'),
    recentAttacks: db.prepare(`SELECT count(DISTINCT c.battle_id) AS n FROM contributions c JOIN battles b ON b.id = c.battle_id
                               WHERE c.user_id = ? AND c.side = 'attack' AND c.kind = 'action' AND b.resolved_at IS NOT NULL AND b.resolved_at >= ?`),
    attackTimes: db.prepare(`SELECT MAX(b.resolved_at) AS at FROM contributions c JOIN battles b ON b.id = c.battle_id
                              WHERE c.user_id = ? AND c.side = 'attack' AND c.kind = 'action' AND b.resolved_at IS NOT NULL AND b.resolved_at >= ?
                              GROUP BY b.id ORDER BY at`),
    setFatigueSince: db.prepare('UPDATE player_state SET fatigue_since = ? WHERE user_id = ?'),
    setExhausted: db.prepare('UPDATE player_state SET exhausted_until = ?, fatigue_since = ? WHERE user_id = ?'),
    setExhaustedOnly: db.prepare('UPDATE player_state SET exhausted_until = ? WHERE user_id = ?'),
    weaponsOf: db.prepare('SELECT id, weapon, uses, campaign_id, perk FROM weapons_owned WHERE user_id = ? ORDER BY id'),
    pickGet: db.prepare('SELECT * FROM faction_picks WHERE user_id = ? AND campaign_id = ?'),
    pickAdd: db.prepare('INSERT INTO faction_picks (user_id, campaign_id, from_faction, to_faction, rank, tier, reward, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    addPerkWeapon: db.prepare('INSERT INTO weapons_owned (user_id, weapon, uses, campaign_id, perk) VALUES (?, ?, ?, ?, 1)'),
    perkRows: db.prepare('SELECT id, weapon FROM weapons_owned WHERE user_id = ? AND perk = 1 AND campaign_id IS NOT NULL ORDER BY id'),
    keepPerk: db.prepare('UPDATE weapons_owned SET campaign_id = NULL, perk = NULL WHERE id = ? AND user_id = ? AND perk = 1 AND campaign_id IS NOT NULL'),
    setFrozen: db.prepare('UPDATE player_state SET frozen = ? WHERE user_id = ?'),
    capActions: db.prepare('UPDATE player_state SET actions = ? WHERE user_id = ? AND actions > ?'),
    setCharFaction: db.prepare('UPDATE characters SET faction = ? WHERE user_id = ?'),
    setTitle: db.prepare('UPDATE characters SET title = ? WHERE user_id = ?'),
    titleOf: db.prepare('SELECT title FROM characters WHERE user_id = ?'),
    addTrophy: db.prepare('INSERT INTO weapons_owned (user_id, weapon, uses, campaign_id) VALUES (?, ?, ?, ?)'),
    trophyTaken: db.prepare('SELECT user_id FROM weapons_owned WHERE weapon = ? AND campaign_id = ?'),
    dropTrophies: db.prepare('DELETE FROM weapons_owned WHERE campaign_id IS NOT NULL'),
    trophiesHeld: db.prepare('SELECT id, user_id, weapon FROM weapons_owned WHERE campaign_id IS NOT NULL ORDER BY user_id, id'),
    unequipTrophies: db.prepare('UPDATE player_state SET weapon_id = CASE WHEN weapon_id IN (SELECT id FROM weapons_owned WHERE campaign_id IS NOT NULL) THEN NULL ELSE weapon_id END, gear_id = CASE WHEN gear_id IN (SELECT id FROM weapons_owned WHERE campaign_id IS NOT NULL) THEN NULL ELSE gear_id END'),
    repairWeapon: db.prepare('UPDATE weapons_owned SET uses = ? WHERE id = ?'),
    skillGet: db.prepare('SELECT class, pts FROM skill_points WHERE user_id = ?'),
    skillSet: db.prepare('INSERT INTO skill_points (user_id, class, pts) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET class = excluded.class, pts = excluded.pts'),
    unlocksOf: db.prepare('SELECT type FROM weapon_unlocks WHERE user_id = ? AND class = ?'),
    addUnlock: db.prepare('INSERT OR IGNORE INTO weapon_unlocks (user_id, class, type) VALUES (?, ?, ?)'),
    flagGet: db.prepare('SELECT 1 AS x FROM weapon_flags WHERE user_id = ? AND flag = ?'),
    flagSet: db.prepare('INSERT OR IGNORE INTO weapon_flags (user_id, flag) VALUES (?, ?)'),
    topSide: db.prepare("SELECT user_id, SUM(power) AS p FROM contributions WHERE battle_id = ? AND side = ? AND kind = 'action' GROUP BY user_id ORDER BY p DESC, MIN(created_at)"),
    weaponRow: db.prepare('SELECT * FROM weapons_owned WHERE id = ?'),
    addWeapon: db.prepare('INSERT INTO weapons_owned (user_id, weapon, uses) VALUES (?, ?, ?)'),
    useWeapon: db.prepare('UPDATE weapons_owned SET uses = uses - 1 WHERE id = ? AND uses > 0'),
    dropWeapon: db.prepare('DELETE FROM weapons_owned WHERE id = ?'),
    setWeapon: db.prepare('UPDATE player_state SET weapon_id = ? WHERE user_id = ?'),
    setGear: db.prepare('UPDATE player_state SET gear_id = ? WHERE user_id = ?'),
    wardsAt: db.prepare('SELECT faction, pct FROM wards WHERE territory = ? AND until > ?'),
    setWard: db.prepare('INSERT OR REPLACE INTO wards (territory, faction, pct, until) VALUES (?, ?, ?, ?)'),
    treasuresAll: db.prepare('SELECT * FROM treasures WHERE expires_at > ?'),
    treasureAt: db.prepare("SELECT * FROM treasures WHERE territory = ? AND expires_at > ? ORDER BY (rarity = 'mythic') DESC, (weapon IS NOT NULL) DESC, id LIMIT 1"),
    addLootChest: db.prepare('INSERT INTO treasures (territory, faction, rarity, spawned_at, expires_at, weapon, general) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    lootChestOf: db.prepare('SELECT id FROM treasures WHERE weapon = ? AND expires_at > ?'),
    dropLootChests: db.prepare('DELETE FROM treasures WHERE weapon IS NOT NULL'),
    addTreasure: db.prepare('INSERT INTO treasures (territory, faction, rarity, spawned_at, expires_at) VALUES (?, ?, ?, ?, ?)'),
    takeTreasure: db.prepare('DELETE FROM treasures WHERE id = ?'),
    purgeTreasures: db.prepare('DELETE FROM treasures WHERE expires_at <= ?'),
    effectAt: db.prepare('SELECT until FROM territory_effects WHERE territory = ? AND faction = ? AND kind = ? AND until > ?'),
    setEffect: db.prepare('INSERT OR REPLACE INTO territory_effects (territory, faction, kind, until) VALUES (?, ?, ?, ?)'),
    banAt: db.prepare('SELECT until FROM territory_bans WHERE user_id = ? AND territory = ? AND until > ?'),
    setBan: db.prepare('INSERT OR REPLACE INTO territory_bans (user_id, territory, until) VALUES (?, ?, ?)'),
    enemyActions: db.prepare("SELECT DISTINCT user_id FROM contributions WHERE battle_id = ? AND side = ? AND kind = 'action'"),
    dropActions: db.prepare("DELETE FROM contributions WHERE battle_id = ? AND side = ? AND kind = 'action'"),
    buffsOf: db.prepare('SELECT faction, kind, pct FROM battle_buffs WHERE battle_id = ?'),
    addBuff: db.prepare('INSERT OR IGNORE INTO battle_buffs (battle_id, faction, kind, pct) VALUES (?, ?, ?, ?)'),
    truceGet: db.prepare('SELECT until FROM truces WHERE territory = ?'),
    truceSet: db.prepare('INSERT OR REPLACE INTO truces (territory, until) VALUES (?, ?)'),
    dropRally: db.prepare('DELETE FROM battle_rallies WHERE battle_id = ? AND user_id = ?'),
    deadAllies: db.prepare(`SELECT p.user_id, c.pseudo FROM player_state p JOIN characters c ON c.user_id = p.user_id
                            WHERE COALESCE(p.exile_faction, c.faction) = ? AND p.status = 'dead' AND c.user_id != ? ORDER BY c.pseudo`),
    invAll: db.prepare('SELECT item, qty FROM inventory WHERE user_id = ? AND qty > 0'),
    invAdd: db.prepare('INSERT INTO inventory (user_id, item, qty) VALUES (?, ?, ?) ON CONFLICT (user_id, item) DO UPDATE SET qty = qty + excluded.qty'),
    invTake: db.prepare('UPDATE inventory SET qty = qty - 1 WHERE user_id = ? AND item = ? AND qty > 0'),
    fogGet: db.prepare('SELECT * FROM fogs WHERE territory = ?'),
    fogAll: db.prepare('SELECT * FROM fogs'),
    fogSet: db.prepare('INSERT OR REPLACE INTO fogs (territory, faction, battle_id, until, user_id) VALUES (?, ?, ?, ?, ?)'),
    fogDrop: db.prepare('DELETE FROM fogs WHERE territory = ?'),
    battleById: db.prepare('SELECT * FROM battles WHERE id = ?'),
    setBattleEnds: db.prepare('UPDATE battles SET ends_at = ? WHERE id = ?'),
    giftPlayers: db.prepare(`SELECT c.user_id, c.faction FROM characters c JOIN users u ON u.id = c.user_id JOIN player_state p ON p.user_id = c.user_id
                             WHERE p.exile_faction IS NULL AND u.last_login_at >= ?`),
    featTiers: db.prepare('SELECT feat, tier FROM feat_tiers WHERE user_id = ?'),
    setFeatTier: db.prepare('INSERT INTO feat_tiers (user_id, feat, tier, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, feat) DO UPDATE SET tier = excluded.tier, created_at = excluded.created_at WHERE excluded.tier > feat_tiers.tier'),
    fvCm: db.prepare('SELECT coalesce(sum(count), 0) AS n FROM campaign_mission_progress WHERE user_id = ? AND event = ?'),
    fvDeaths: db.prepare('SELECT coalesce(sum(deaths), 0) AS n FROM campaign_scores WHERE user_id = ?'),
    fvExile: db.prepare('SELECT coalesce(sum(exile_combats), 0) AS n FROM campaign_scores WHERE user_id = ?'),
    fvGenRel: db.prepare('SELECT count(*) AS n FROM relations WHERE user_id = ? AND points >= ?'),
    fvFriends: db.prepare('SELECT count(*) AS n FROM player_relations WHERE (a = ? OR b = ?) AND points >= ?'),
    fvLoyal: db.prepare("SELECT count(*) AS n FROM distinctions WHERE user_id = ? AND distinction IN ('veteran', 'last_stand')"),
    fvWolves: db.prepare("SELECT count(*) AS n FROM campaign_results WHERE user_id = ? AND json_extract(data, '$.won') = 1 AND json_extract(data, '$.faction') = ?"),
    fvPlayed: db.prepare('SELECT count(*) AS n FROM campaign_results WHERE user_id = ?'),
    fvRallies: db.prepare('SELECT user_id FROM battle_rallies WHERE battle_id = ?'),
    addDistinction: db.prepare('INSERT OR IGNORE INTO distinctions (user_id, distinction, campaign_id, created_at) VALUES (?, ?, ?, ?)'),
    distinctions: db.prepare('SELECT distinction, count(*) AS n FROM distinctions WHERE user_id = ? GROUP BY distinction'),
    clearStates: db.prepare('DELETE FROM player_state'),
    retreatDue: db.prepare("SELECT user_id, retreat_penalty, fall_mult FROM player_state WHERE status = 'retreating' AND retreat_until <= ?"),
    // Joueurs d'une faction encore en jeu (pour les prévenir).
    factionPlayers: db.prepare(`SELECT p.user_id, p.territory FROM player_state p JOIN characters c ON c.user_id = p.user_id
                                WHERE COALESCE(p.exile_faction, c.faction) = ? AND p.status != 'dead'`),
    factionAll: db.prepare('SELECT user_id FROM characters WHERE faction = ?'),
    fallen: db.prepare(`SELECT c.user_id, c.pseudo, p.fall_mult FROM player_state p JOIN characters c ON c.user_id = p.user_id
                        WHERE COALESCE(p.exile_faction, c.faction) = ? AND p.status = 'dead' AND p.revive_asked = 1 AND c.user_id != ?`),
    // Un exilé compte dans la faction qu'il a rejointe.
    presence: db.prepare(`SELECT p.territory, COALESCE(p.exile_faction, c.faction) AS faction, count(*) AS n FROM player_state p JOIN characters c ON c.user_id = p.user_id
                          WHERE p.status != 'dead' GROUP BY p.territory, COALESCE(p.exile_faction, c.faction)`),
    // Joueurs en vie avec leur position, et ceux qui attaquent ou défendent là où ils se trouvent (bataille en cours ou garnison).
    occupants: db.prepare(`SELECT p.user_id, p.territory, p.status, p.hp, p.poisoned, COALESCE(p.exile_faction, c.faction) AS faction, p.exile_faction, c.pseudo, c.avatar, c.class, c.xp
                           FROM player_state p JOIN characters c ON c.user_id = p.user_id WHERE p.status != 'dead' AND p.territory != ''`),
    engaged: db.prepare(`SELECT DISTINCT k.user_id, k.territory FROM contributions k LEFT JOIN battles b ON b.id = k.battle_id
                         WHERE k.kind = 'action' AND ((b.id IS NOT NULL AND b.resolved_at IS NULL) OR (k.battle_id IS NULL AND k.expires_at > ?))`),
    aliveByFaction: db.prepare(`SELECT COALESCE(p.exile_faction, c.faction) AS faction, count(*) AS n, sum(p.status != 'dead') AS alive
                                FROM player_state p JOIN characters c ON c.user_id = p.user_id GROUP BY COALESCE(p.exile_faction, c.faction)`),
    openBattle: db.prepare('SELECT * FROM battles WHERE territory = ? AND resolved_at IS NULL'),
    // Territoires pris et défenses réussies par une faction dans la campagne en cours (Paladin noir).
    factionWins: db.prepare(`SELECT count(*) AS n FROM battles WHERE campaign_id = ? AND resolved_at IS NOT NULL
                             AND ((attacker = ? AND success = 1) OR (defender = ? AND success = 0))`),
    // Défenses réussies récentes (insaisissable et contre-attaque).
    recentDefenses: db.prepare('SELECT territory, attacker, defender, credit, resolved_at FROM battles WHERE campaign_id = ? AND success = 0 AND resolved_at >= ?'),
    freeMoveUsed: db.prepare('SELECT 1 AS used FROM battle_free_moves WHERE battle_id = ? AND user_id = ?'),
    addFreeMove: db.prepare('INSERT OR IGNORE INTO battle_free_moves (battle_id, user_id) VALUES (?, ?)'),
    openBattles: db.prepare('SELECT * FROM battles WHERE resolved_at IS NULL'),
    setBattleAshen: db.prepare('UPDATE battles SET ashen = ? WHERE id = ?'),
    dueBattles: db.prepare('SELECT * FROM battles WHERE resolved_at IS NULL AND ends_at <= ? ORDER BY ends_at'),
    insertBattle: db.prepare('INSERT INTO battles (campaign_id, territory, attacker, defender, boss_power, started_at, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    setCredit: db.prepare('UPDATE battles SET credit = ? WHERE id = ?'),
    defenderFactions: db.prepare("SELECT DISTINCT faction FROM contributions WHERE battle_id = ? AND side = 'defense' AND kind = 'action'"),
    closeBattle: db.prepare('UPDATE battles SET resolved_at = ?, success = ?, chance = ? WHERE id = ?'),
    closeAllBattles: db.prepare('UPDATE battles SET resolved_at = ? WHERE resolved_at IS NULL'),
    addContribution: db.prepare('INSERT INTO contributions (battle_id, territory, user_id, faction, side, power, created_at, expires_at, kind, streak) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    attachGarrison: db.prepare(`UPDATE contributions SET battle_id = ?, expires_at = NULL
                                WHERE battle_id IS NULL AND territory = ? AND side = 'defense' AND faction = ? AND expires_at > ?`),
    dropGarrison: db.prepare('DELETE FROM contributions WHERE battle_id IS NULL AND (territory = ? OR expires_at <= ?)'),
    clearContributions: db.prepare('DELETE FROM contributions'),
    sidePower: db.prepare('SELECT side, sum(power) AS power, count(DISTINCT user_id) AS players FROM contributions WHERE battle_id = ? GROUP BY side'),
    sideUsers: db.prepare('SELECT DISTINCT user_id FROM contributions WHERE battle_id = ? AND side = ?'),
    myContribution: db.prepare('SELECT side FROM contributions WHERE battle_id = ? AND user_id = ? LIMIT 1'),
    // Renforts déjà payés par un joueur : dans cette bataille, ou en garnison sur ce territoire.
    hiredInBattle: db.prepare("SELECT count(*) AS n FROM contributions WHERE kind = 'hire' AND user_id = ? AND battle_id = ?"),
    hiredGarrison: db.prepare("SELECT count(*) AS n FROM contributions WHERE kind = 'hire' AND user_id = ? AND battle_id IS NULL AND territory = ? AND expires_at > ?"),
    rallied: db.prepare('SELECT 1 FROM battle_rallies WHERE battle_id = ? AND user_id = ?'),
    addRally: db.prepare('INSERT OR IGNORE INTO battle_rallies (battle_id, user_id) VALUES (?, ?)'),
    points: db.prepare('SELECT faction, points FROM faction_points'),
    addPoints: db.prepare(`INSERT INTO faction_points (faction, points) VALUES (?, ?)
                           ON CONFLICT (faction) DO UPDATE SET points = points + excluded.points`),
    meta: db.prepare('SELECT value FROM campaign_meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO campaign_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
    clearFactionMeta: db.prepare("DELETE FROM campaign_meta WHERE key LIKE 'held:%' OR key LIKE 'out:%' OR key LIKE 'epi:%' OR key LIKE 'finished:%' OR key LIKE 'gauge:%' OR key LIKE 'buff:%' OR key LIKE 'retake:%' OR key LIKE 'warned:%' OR key LIKE 'immac:%' OR key LIKE 'overdrive:%' OR key IN ('conquest', 'serpents_gone', 'reset_at', 'summary', 'crusade', 'immaculate')"),
    addEvent: db.prepare('INSERT INTO world_events (campaign_id, type, params, created_at) VALUES (?, ?, ?, ?)'),
    events: db.prepare('SELECT id, type, params, created_at FROM world_events ORDER BY id DESC LIMIT 40'),
    purgeEvents: db.prepare('DELETE FROM world_events WHERE id <= (SELECT max(id) FROM world_events) - 300'),
    // Un exilé gagne un score personnel (classement) mais rien pour une faction (faction_score).
    addScore: db.prepare(`INSERT INTO campaign_scores (campaign_id, user_id, score, faction_score) VALUES (?, ?, ?, ?)
                          ON CONFLICT (campaign_id, user_id) DO UPDATE SET score = score + excluded.score, faction_score = faction_score + excluded.faction_score`),
    addExileCombat: db.prepare(`INSERT INTO campaign_scores (campaign_id, user_id, exile_combats) VALUES (?, ?, 1)
                                ON CONFLICT (campaign_id, user_id) DO UPDATE SET exile_combats = exile_combats + 1`),
    ranking: db.prepare(`SELECT s.user_id, s.score, c.pseudo, c.faction, c.avatar FROM campaign_scores s
                         JOIN characters c ON c.user_id = s.user_id WHERE s.campaign_id = ? AND s.score > 0
                         ORDER BY s.score DESC, s.user_id LIMIT ?`),
    addDeath: db.prepare(`INSERT INTO campaign_scores (campaign_id, user_id, score, deaths) VALUES (?, ?, 0, 1)
                          ON CONFLICT (campaign_id, user_id) DO UPDATE SET deaths = deaths + 1`),
    flawless: db.prepare('SELECT user_id FROM campaign_scores WHERE campaign_id = ? AND score > 0 AND deaths = 0'),
    mvp: db.prepare(`SELECT s.user_id FROM campaign_scores s JOIN characters c ON c.user_id = s.user_id
                     WHERE s.campaign_id = ? AND s.score > 0 AND c.faction = ? ORDER BY s.score DESC, s.user_id LIMIT 1`),
    sideActors: db.prepare("SELECT DISTINCT user_id FROM contributions WHERE battle_id = ? AND side = ? AND kind = 'action'"),
    myScore: db.prepare('SELECT score FROM campaign_scores WHERE campaign_id = ? AND user_id = ?'),
    betterScores: db.prepare('SELECT count(*) AS n FROM campaign_scores WHERE campaign_id = ? AND score > ?'),
    // Fin de campagne : participants et leurs chiffres, efficacité d'une faction, survivants hors exilés.
    scoresOf: db.prepare(`SELECT s.user_id, s.score, s.faction_score, s.deaths, s.exile_combats, c.faction, p.exile_faction FROM campaign_scores s
                          JOIN characters c ON c.user_id = s.user_id LEFT JOIN player_state p ON p.user_id = s.user_id
                          WHERE s.campaign_id = ? AND (s.score > 0 OR s.exile_combats > 0)`),
    survivors: db.prepare(`SELECT c.faction, count(*) AS n FROM player_state p JOIN characters c ON c.user_id = p.user_id
                           WHERE p.status != 'dead' AND p.exile_faction IS NULL GROUP BY c.faction`),
    attacksWon: db.prepare('SELECT count(*) AS n FROM battles WHERE campaign_id = ? AND attacker = ? AND success = 1 AND resolved_at IS NOT NULL'),
    raidsLost: db.prepare('SELECT count(*) AS n FROM battles WHERE campaign_id = ? AND attacker = ? AND defender = ? AND success = 1 AND resolved_at IS NOT NULL'),
    defensesWon: db.prepare(`SELECT count(*) AS n FROM battles WHERE campaign_id = ? AND success = 0 AND resolved_at IS NOT NULL
                             AND (credit = ? OR (credit IS NULL AND defender = ?))`),
    addResult: db.prepare('INSERT OR REPLACE INTO campaign_results (campaign_id, user_id, data, seen) VALUES (?, ?, ?, 0)'),
    resultFor: db.prepare('SELECT campaign_id, data FROM campaign_results WHERE user_id = ? AND seen = 0 ORDER BY campaign_id DESC LIMIT 1'),
    markResultSeen: db.prepare('UPDATE campaign_results SET seen = 1 WHERE user_id = ?'),
    // Engagement : actions de combat d'un joueur sur un territoire (bataille en cours ou garnison active), annulées s'il en part.
    myEngagements: db.prepare(`SELECT count(*) AS n FROM contributions k LEFT JOIN battles b ON b.id = k.battle_id
                               WHERE k.user_id = ? AND k.territory = ? AND k.kind = 'action' AND ((b.id IS NOT NULL AND b.resolved_at IS NULL) OR (k.battle_id IS NULL AND k.expires_at > ?))`),
    dropEngagements: db.prepare(`DELETE FROM contributions WHERE user_id = ? AND territory = ? AND kind = 'action'
                                 AND (battle_id IS NULL OR battle_id IN (SELECT id FROM battles WHERE resolved_at IS NULL))`),
    dropGenEngagements: db.prepare('DELETE FROM general_contribs WHERE gid = ? AND battle_id IN (SELECT id FROM battles WHERE resolved_at IS NULL AND territory = ?)'),
    exilesAll: db.prepare('SELECT user_id FROM player_state WHERE exile_faction IS NOT NULL'),
    latestEvent: db.prepare('SELECT max(id) AS id FROM world_events'),
    profileOf: db.prepare('SELECT user_id, pseudo, former_pseudo, faction, class, class_path, xp, avatar, birthday, title FROM characters WHERE pseudo = ?'),
    buildGet: db.prepare('SELECT spec, level FROM territory_builds WHERE territory = ?'),
    buildSet: db.prepare(`INSERT INTO territory_builds (territory, spec, level) VALUES (?, ?, ?)
                          ON CONFLICT (territory) DO UPDATE SET spec = excluded.spec, level = excluded.level`),
    buildClear: db.prepare('DELETE FROM territory_builds WHERE territory = ?'),
    buildAll: db.prepare('SELECT territory, spec, level FROM territory_builds'),
    objGet: db.prepare('SELECT objective FROM faction_objectives WHERE campaign_id = ? AND faction = ?'),
    objSet: db.prepare('INSERT OR IGNORE INTO faction_objectives (campaign_id, faction, objective) VALUES (?, ?, ?)'),
    fpBump: db.prepare(`INSERT INTO faction_progress (campaign_id, faction, key, count) VALUES (?, ?, ?, ?)
                        ON CONFLICT (campaign_id, faction, key) DO UPDATE SET count = count + excluded.count`),
    fpGet: db.prepare('SELECT count FROM faction_progress WHERE campaign_id = ? AND faction = ? AND key = ?'),
    pingAdd: db.prepare('INSERT INTO pings (campaign_id, faction, user_id, territory, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    pingDropUser: db.prepare('DELETE FROM pings WHERE user_id = ?'),
    pingLast: db.prepare('SELECT created_at FROM pings WHERE user_id = ? ORDER BY id DESC LIMIT 1'),
    pingsOf: db.prepare(`SELECT p.id, p.territory, p.kind, p.created_at, p.user_id, c.pseudo FROM pings p JOIN characters c ON c.user_id = p.user_id
                         WHERE p.campaign_id = ? AND p.faction = ? AND p.created_at >= ? ORDER BY p.id DESC LIMIT ?`),
    cmBump: db.prepare(`INSERT INTO campaign_mission_progress (campaign_id, user_id, event, count) VALUES (?, ?, ?, ?)
                        ON CONFLICT (campaign_id, user_id, event) DO UPDATE SET count = count + excluded.count`),
    cmProgress: db.prepare('SELECT event, count FROM campaign_mission_progress WHERE campaign_id = ? AND user_id = ?'),
    cmClaims: db.prepare('SELECT mission_id FROM campaign_mission_claims WHERE campaign_id = ? AND user_id = ?'),
    cmClaim: db.prepare('INSERT OR IGNORE INTO campaign_mission_claims (campaign_id, user_id, mission_id) VALUES (?, ?, ?)'),
    myDeaths: db.prepare('SELECT deaths FROM campaign_scores WHERE campaign_id = ? AND user_id = ?'),
    reactionsOf: db.prepare('SELECT event_id, kind FROM journal_reactions WHERE user_id = ?'),
    addReaction: db.prepare('INSERT OR IGNORE INTO journal_reactions (event_id, user_id, kind, at) VALUES (?, ?, ?, ?)'),
    reactionsSince: db.prepare('SELECT count(*) AS n FROM journal_reactions WHERE user_id = ? AND kind = ? AND at >= ?'),
    eventById: db.prepare('SELECT id, type, params, created_at FROM world_events WHERE id = ?'),
    battleById: db.prepare('SELECT * FROM battles WHERE id = ?'),
    addHelp: db.prepare('UPDATE battles SET help = help + ? WHERE id = ? AND resolved_at IS NULL'),
    userChar: db.prepare('SELECT pseudo FROM characters WHERE user_id = ?'),
    // Généraux.
    generals: db.prepare('SELECT * FROM generals'),
    general: db.prepare('SELECT * FROM generals WHERE gid = ?'),
    giftCooldown: db.prepare('SELECT at FROM gift_cooldowns WHERE user_id = ? AND kind = ?'),
    setGiftCooldown: db.prepare('INSERT INTO gift_cooldowns (user_id, kind, at) VALUES (?, ?, ?) ON CONFLICT (user_id, kind) DO UPDATE SET at = excluded.at'),
    insertGeneral: db.prepare("INSERT OR IGNORE INTO generals (gid, faction, territory, status, actions, actions_at) VALUES (?, ?, ?, 'alive', ?, ?)"),
    clearGenerals: db.prepare('DELETE FROM generals'),
    setGeneralActions: db.prepare('UPDATE generals SET actions = ?, actions_at = ? WHERE gid = ?'),
    setGeneralAt: db.prepare('UPDATE generals SET territory = ? WHERE gid = ?'),
    setGeneralMoveTurn: db.prepare('UPDATE generals SET move_turn = ? WHERE gid = ?'),
    setGeneralStatus: db.prepare('UPDATE generals SET status = ? WHERE gid = ?'),
    joinGeneral: db.prepare("UPDATE generals SET faction = ?, status = 'alive', spared = spared + 1 WHERE gid = ?"),
    addGeneralContrib: db.prepare('INSERT OR IGNORE INTO general_contribs (battle_id, gid, side, power) VALUES (?, ?, ?, ?)'),
    generalContribs: db.prepare('SELECT gid, side, power FROM general_contribs WHERE battle_id = ?'),
    generalContribed: db.prepare('SELECT 1 AS yes FROM general_contribs WHERE battle_id = ? AND gid = ?'),
    // Généraux engagés dans une bataille ouverte (jamais cachés) et nombre de sorties offensives en cours.
    generalsEngaged: db.prepare(`SELECT k.gid, b.territory FROM general_contribs k JOIN battles b ON b.id = k.battle_id WHERE b.resolved_at IS NULL`),
    addVerdict: db.prepare('INSERT OR REPLACE INTO general_verdicts (gid, winner, battle_id, expires_at) VALUES (?, ?, ?, ?)'),
    verdicts: db.prepare('SELECT * FROM general_verdicts'),
    verdict: db.prepare('SELECT * FROM general_verdicts WHERE gid = ?'),
    dropVerdict: db.prepare('DELETE FROM general_verdicts WHERE gid = ?'),
    verdictVoter: db.prepare("SELECT 1 AS yes FROM contributions WHERE battle_id = ? AND user_id = ? AND faction = ? AND kind = 'action' LIMIT 1"),
    setBattleGeneral: db.prepare('UPDATE battles SET general = ? WHERE id = ?'),
    charLevels: db.prepare('SELECT c.faction, c.xp, u.last_login_at FROM characters c JOIN users u ON u.id = c.user_id'),
  };

  const ownersMap = () => new Map(q.owners.all().map((r) => [r.id, r.faction]));
  const currentCampaign = () => {
    let c = q.campaign.get();
    if (!c) { q.newCampaign.run(iso()); c = q.campaign.get(); }
    return c;
  };
  const journal = (type, params = {}, t = Date.now()) => q.addEvent.run(currentCampaign().id, type, JSON.stringify(params), t);
  // Un joueur tombe. Seule une fenêtre de repli écoulée est une vraie mort, comptée pour la campagne en cours
  // (mission spéciale « finir sans mourir ») ; la chute de sa faction ne compte pas, il peut s'exiler.
  const markDead = (uid, died = false) => {
    if (died && q.state.get(uid)?.status !== 'dead') q.addDeath.run(currentCampaign().id, uid);
    q.setDead.run(uid);
  };
  // Replis manqués : le joueur n'est pas privé de jeu, mais puni. Il est renvoyé à sa capitale (ou sur un territoire de sa faction),
  // paie le prix d'un retour (x2 après une attaque ratée, plus l'amende de l'Archer d'élite), perd son stock d'actions et gagne moins
  // pendant `wound.actions` actions. Sa faction tombée, il reste hors jeu (exil possible) comme avant.
  function woundPlayer(uid, mult, snipe, t, byHp = false) {
    q.addDeath.run(currentCampaign().id, uid);
    featsDirty.add(uid);
    if (ctx.statOf && ctx.setStat && ctx.statOf(uid, 'wound_flag')) ctx.setStat(uid, 'wound_flag', 0); // tombé : la blessure ne compte pas
    q.setPoison.run(null, uid); // le poison s'arrête à la mort
    metric('wounded', 1);
    const side = effFaction(uid);
    const spot = side && spawnTerritory(side, ownersMap());
    if (!spot) { q.setDead.run(uid); notify(uid, 'fallen', { wounded: false }); return; }
    const fine = Math.min(q.gold.get(uid)?.gold || 0, Math.round((isExile(uid) ? C.revive.gold : reviveCost(side)) * mult * reviveFactor(uid)) + snipe);
    if (fine > 0) q.takeGold.run(fine, uid);
    q.setTerritory.run(spot, uid);
    q.setActions.run(0, t, uid);
    const woundActions = Math.max(0, C.wound.actions - relSum(relBonuses(uid), 'woundRelief')); // Linhardt
    q.setRewardDebuff.run(woundActions, uid);
    let healed = 0;
    if (hpOn()) {
      const hh = playerHp(uid);
      if (hh) storePlayerHp(uid, Math.max(hh.cur, hpUp((hh.max * HP.koReturnPct) / 100)), hh.max);
      if (byHp) setHealLock(uid);
      const mar = relSum(relBonuses(uid), 'woundHeal'); // Marianne : soin immédiat après une blessure
      if (mar > 0) healed = healPlayer(uid, mar);
    }
    notify(uid, byHp ? 'fallen_hp' : 'fallen', { wounded: true, gold: fine, actions: woundActions, territory: spot, ...(healed ? { healed } : {}) });
  }
  // Fait reculer des joueurs après une bataille perdue ou un territoire perdu : ils ont quelques tours pour se replier, sinon ils tombent.
  // mult : coût de retour en jeu s'ils tombent (x2 pour un attaquant dont l'attaque a échoué). foes : effets des vainqueurs (Archer).
  function forceRetreat(players, faction, mult, foes, t) {
    const enemyAdj = Math.min(0, ...foes.filter((e) => e.kind === 'retreat').map((e) => e.enemy || 0));
    const penalty = Math.max(0, ...foes.filter((e) => e.kind === 'sniper').map((e) => e.gold || 0));
    for (const uid of players) {
      const refuge = !isExile(uid) && perks(faction).autoRetreat && C.homeBases[faction];
      if (refuge) {
        // Une faction dotée d'un refuge s'y replie d'elle-même.
        const from = q.state.get(uid)?.territory;
        q.setTerritory.run(refuge, uid);
        notify(uid, 'auto_retreat', { territory: from, home: refuge });
      } else if (!ejectNow(uid, t)) {
        const own = fx.sumOf(effectsOfUser(uid), 'retreat', 'own');
        const turns = Math.max(1, C.retreatTurns + own + enemyAdj + relSum(relBonuses(uid), 'retreatDelay')); // Flayn
        q.setRetreating.run(t + turns * TURN_MS, penalty, mult, uid);
        notify(uid, 'must_retreat', { territory: q.state.get(uid)?.territory });
      }
    }
  }
  // Paiement en or d'un joueur (refusé s'il n'a pas assez) ; le total dépensé alimente une mission spéciale.
  const pay = (userId, cost, sink = 'other') => {
    if (q.payGold.run(cost, userId, cost).changes !== 1) return false;
    metric(`gold_out:${sink}`, cost);
    if (ctx.countStat) ctx.countStat(userId, 'gold_spent', cost);
    return true;
  };
  // Série de victoires ou de défaites d'un joueur (attaques ou défenses) et sa meilleure série (missions spéciales).
  function streak(uid, key, won) {
    if (!ctx.setStat || !ctx.statOf) return;
    if (!won) { ctx.setStat(uid, key, 0); return; }
    const v = ctx.statOf(uid, key) + 1;
    ctx.setStat(uid, key, v);
    if (v > ctx.statOf(uid, `best_${key}`)) ctx.setStat(uid, `best_${key}`, v);
  }
  // Score de classement ; un exilé ne rapporte rien à une faction (faction_score).
  const score = (userId, n) => {
    if (!n) return;
    const exiled = !!q.state.get(userId)?.exile_faction;
    n = Math.round(n * (1 + relSum(relBonuses(userId), 'scoreBonus') / 100)); // Rhea
    const od = odCfg(overdriveOf(userId)); // Overdrive : points de faction gagnés en plus
    q.addScore.run(currentCampaign().id, userId, n, exiled ? 0 : Math.round(n * (1 + (od?.factionPointsPct || 0) / 100)));
  };

  // ------------------------------------------------------------ Factions et joueurs
  // Une faction est hors jeu (« game over ») quand elle a perdu son dernier territoire.
  // Une faction qui n'en a jamais eu (les Loups de cendre au départ) reste en jeu.
  const isOut = (faction) => q.meta.get(`out:${faction}`)?.value === '1';
  function updateFactions(owners, t) {
    // Les factions non jouables qui accueillent des exilés (l'Église) tombent aussi : leurs exilés doivent choisir une autre bannière.
    for (const f of [...PLAYABLE, ...(C.exile.npcHosts || [])]) {
      const owns = TERR.some((x) => owners.get(x.id) === f);
      if (owns) { q.setMeta.run(`held:${f}`, '1'); continue; }
      if (perks(f).neverOut) continue; // son refuge la garde toujours en jeu
      if (q.meta.get(`held:${f}`)?.value !== '1' || isOut(f)) continue;
      q.setMeta.run(`out:${f}`, '1');
      journal('faction_out', { faction: f }, t);
      for (const { user_id: uid } of q.factionAll.all(f)) {
        if (q.state.get(uid)) markDead(uid);
        notify(uid, 'faction_out', { faction: f });
      }
      // Les exilés qui combattaient sous sa bannière tombent aussi, mais peuvent en choisir une autre.
      for (const { user_id: uid } of q.exilesOf.all(f)) {
        q.clearExile.run(uid);
        markDead(uid);
        notify(uid, 'exile_lost', { faction: f });
      }
      honorDefeated(f);
    }
  }

  // ------------------------------------------------------------ Capitales, constructions, objectifs, seigneurs, signalements
  const CAPITALS = new Set(Object.values(C.capitals));
  // Une faction qui a perdu sa capitale (et n'est pas hors jeu) perd de la puissance tant qu'elle ne l'a pas reprise.
  const capitalLost = (f, owners) => !!C.capitals[f] && owners.get(C.capitals[f]) !== f && !isOut(f);
  const capitalGuard = (territory, owners) => {
    const f = Object.keys(C.capitals).find((x) => C.capitals[x] === territory);
    if (!f || owners.get(territory) !== f) return 1;
    return 1 + (C.capital.perTerritory || 0) * TERR.filter((x) => owners.get(x.id) === f).length;
  };
  const capMult = (f, owners) => (f && capitalLost(f, owners) ? 1 - (C.capital.lossPct || 0) / 100 : 1);
  // Constructions.
  const buildOf = (territory) => q.buildGet.get(territory) || null;
  const buildEffect = (territory, key) => { const b = buildOf(territory); return b ? (C.build.specs[b.spec]?.[key] || 0) * b.level : 0; };
  // Progression d'une faction (objectif hebdomadaire) : conquests, defenses, generals, annex, capital.
  const wq = {
    otHas: db.prepare('SELECT 1 AS x FROM battle_overtime WHERE battle_id = ? AND user_id = ?'),
    otAdd: db.prepare('INSERT OR IGNORE INTO battle_overtime (battle_id, user_id) VALUES (?, ?)'),
    setOvertime: db.prepare('UPDATE battles SET overtime = ? WHERE id = ?'),
    friendGet: db.prepare('SELECT points FROM wolf_friends WHERE campaign_id = ? AND user_id = ? AND gid = ?'),
    friendSet: db.prepare(`INSERT INTO wolf_friends (campaign_id, user_id, gid, points) VALUES (?, ?, ?, ?)
      ON CONFLICT (campaign_id, user_id, gid) DO UPDATE SET points = excluded.points`),
    friendsOf: db.prepare('SELECT gid, points FROM wolf_friends WHERE campaign_id = ? AND user_id = ?'),
    battleSide: db.prepare('SELECT attacker, territory FROM battles WHERE id = ?'),
    myAttack: db.prepare("SELECT 1 AS x FROM contributions WHERE battle_id = ? AND user_id = ? AND side = 'attack' AND kind = 'action' LIMIT 1"),
    defCount: db.prepare("SELECT count(*) AS n FROM contributions WHERE battle_id = ? AND side = 'defense' AND kind = 'action'"),
    otherAttackers: db.prepare("SELECT count(DISTINCT user_id) AS n FROM contributions WHERE battle_id = ? AND side = 'attack' AND kind = 'action' AND user_id <> ?"),
  };
  // Anti-bait (patch 4.9) : partir d'une attaque. Sans défenseur, c'est libre (et la bataille s'annule s'il n'y a plus d'attaquant).
  // Avec des défenseurs : 3 actions et 8 PV s'il reste un attaquant (joueur ou général) ; sinon, la bataille est perdue.
  const FLEE = () => ({ actions: 3, hp: 8, ...(C.flee || {}) });
  function fleeCheck(uid, ps, confirm, t) {
    const b = q.openBattle.get(ps.territory);
    if (!b || !wq.myAttack.get(b.id, uid)) return null;
    const gens = q.generalContribs.all(b.id);
    const defenders = wq.defCount.get(b.id).n + gens.filter((c) => c.side === 'defense').length;
    const others = wq.otherAttackers.get(b.id, uid).n + gens.filter((c) => c.side === 'attack' && q.general.get(c.gid)?.status === 'alive').length;
    if (!defenders) return { cancel: !others, b };
    if (others) {
      const cost = { actions: FLEE().actions + (hpOn() ? 0 : 1), hp: hpOn() ? FLEE().hp : 0 };
      if (!confirm) throw new HttpError(409, 'flee_cost');
      if (settle(ps, t).actions < cost.actions + 1) throw new HttpError(409, 'flee_no_actions');
      for (let i = 0; i < cost.actions; i += 1) spend(q.state.get(uid), t);
      Object.assign(ps, q.state.get(uid)); // la suite du déplacement repart des actions restantes
      if (cost.hp) { const h = playerHp(uid); storePlayerHp(uid, Math.max(1, h.cur - cost.hp), h.max); }
      return { paid: cost, b };
    }
    if (!confirm) throw new HttpError(409, 'flee_lose');
    return { lose: true, b };
  }
  // Loups de cendre (patch 4.9) : une meute errante, amie ou vengeresse.
  const W = () => {
    const w = C.wolves || {};
    return {
      faction: 'violette', abyss: 'garreg-mach', moveMinutes: 120, abyssHours: 12, weakHours: 24, weakHpPct: 50, powerPct: 60, survivorPct: 15,
      packPowerMult: 2, packStrikeMult: 1.5, strikeCooldownMinutes: 60, strikeActions: 1, vendettaHours: 24, vendettaEveryMinutes: 60,
      kill: { gold: 600, xp: 120, ...(w.kill || {}) }, heritage: { gauge: 25, grudgePct: 10, ...(w.heritage || {}) }, influence: { perTier: 1, assist: 1, points: 15, ...(w.influence || {}) },
      ...w,
      friendship: { levels: [{ id: 'C', points: 40 }, { id: 'B', points: 100 }, { id: 'A', points: 200 }], helpLevel: 'B', helpChance: 0.3, helpRange: 2, spareBonus: 30, ...(w.friendship || {}) },
    };
  };
  const WF = 'violette';
  // Jeralt, le mercenaire (patch 4.9) : un indépendant qui erre, se loue, se venge, mais ne meurt jamais.
  const J = () => {
    const j = C.jeralt || {};
    return {
      gid: 'jeralt', powerPct: 80, moveMinutes: 120, followMinutes: 30, awayHours: 24, strikeCooldownMinutes: 60, strikeActions: 1, riposteMult: 1.5,
      huntEveryMinutes: 60, friendHelpChance: 0.25, ...j,
      rep: { min: -100, max: 100, friend: 50, enemy: -50, strike: -25, breach: -30, hitEmployer: -15, honored: 15, ...(j.rep || {}) },
      contract: { hours: 6, gold: 800, friendDiscountPct: 30, poachMult: 2, refundPct: 50, range: 2, ...(j.contract || {}) },
      kill: { gold: 1000, xp: 200, ...(j.kill || {}) },
    };
  };
  const OT = () => ({ windowMinutes: 10, capMinutes: 60, ...(C.overtime || {}) });
  const fp = (faction, key, n = 1) => { if (faction && PLAYABLE.has(faction)) q.fpBump.run(currentCampaign().id, faction, key, n); };
  const fpCount = (faction, key) => q.fpGet.get(currentCampaign().id, faction, key)?.count || 0;
  // Objectif de la faction pour cette campagne : tiré parmi ceux qui lui conviennent, une fois (stable ensuite).
  function objectiveOf(faction) {
    const cid = currentCampaign().id;
    const list = (C.objectives || []).filter((o) => !o.factions || o.factions.includes(faction));
    if (!list.length) return null;
    let row = q.objGet.get(cid, faction);
    if (!row) {
      const idx = (cid * 7 + [...PLAYABLE].indexOf(faction) * 3) % list.length;
      q.objSet.run(cid, faction, list[idx].id);
      row = q.objGet.get(cid, faction);
    }
    return C.objectives.find((o) => o.id === row.objective) || null;
  }
  function objectiveStatus(faction, owners) {
    const o = objectiveOf(faction);
    if (!o) return null;
    const main = TERR.filter((x) => !ANNEX.has(x.id));
    let current;
    let target = o.target || 1;
    if (o.type === 'pct') current = Math.round((main.filter((x) => owners.get(x.id) === faction).length / main.length) * 100);
    else if (o.type === 'hold') { current = owners.get(o.territory) === faction ? 1 : 0; target = 1; }
    else current = fpCount(faction, o.type);
    return { id: o.id, title: o.title, description: o.description, type: o.type, current: Math.min(current, target), target, done: current >= target, points: o.points || 0, gold: o.gold || 0 };
  }
  // Seigneurs : la jauge de la faction monte avec ses combats ; pleine, la capacité du seigneur s'active.
  const lordMs = (lord) => Math.round((lord.ability.minutes * TURN_MS) / C.turnMinutes);
  const buffUntil = (f) => Number(q.meta.get(`buff:${f}`)?.value || 0);
  function activeBuff(f) {
    const lord = f && C.lords[f];
    return lord && buffUntil(f) > Date.now() ? lord.ability.effect : null;
  }
  function addGauge(f, n) {
    const lord = f && C.lords[f];
    if (!lord || !n || buffUntil(f) > Date.now()) return; // pendant l'effet, la jauge ne monte pas
    const g = Number(q.meta.get(`gauge:${f}`)?.value || 0) + n;
    if (g < C.gauge.max) { q.setMeta.run(`gauge:${f}`, String(g)); return; }
    q.setMeta.run(`gauge:${f}`, '0');
    q.setMeta.run(`buff:${f}`, String(Date.now() + lordMs(lord)));
    journal('lord_ability', { faction: f, lord: lord.id });
    for (const c of q.chars.all()) notify(c.user_id, 'lord_ability', { faction: f, lord: lord.id }); // tout le monde est prévenu, dans l'app
    // Claude : prime d'or pour ceux de la faction qui ont un soutien avec lui.
    for (const p of q.factionPlayers.all(f)) {
      const cb = relBonuses(p.user_id).find((x) => x.kind === 'gaugeBoost' && x.goldValue);
      if (!cb) continue;
      grant(p.user_id, cb.goldValue, 0, 'relation');
      notify(p.user_id, 'support_gold', { general: cb.gid, gold: cb.goldValue });
    }
  }
  const lordMult = (f, side) => { const b = activeBuff(f); return b && b.kind === 'power' && (b.side === 'both' || b.side === side) ? 1 + b.pct / 100 : 1; };
  const hireFactor = (f) => { const b = activeBuff(f); return b && b.kind === 'hireCost' ? 1 - b.pct / 100 : 1; };
  function lordPayload(f) {
    const lord = f && C.lords[f];
    if (!lord) return null;
    const until = buffUntil(f);
    return { faction: f, id: lord.id, ability: { title: lord.ability.title, description: lord.ability.description }, gauge: Number(q.meta.get(`gauge:${f}`)?.value || 0), max: C.gauge.max, activeUntil: until > Date.now() ? until : null };
  }

  // ------------------------------------------------------------ Missions de campagne
  // Événements comptés par le serveur : conquest, defense, garreg_conquest, retake, annex_conquest, spare, general.
  const cm = (userId, event, n = 1) => { q.cmBump.run(currentCampaign().id, userId, event, n); featsDirty.add(userId); };
  const st = (userId, key, n = 1) => { if (ctx.countStat && n > 0) ctx.countStat(userId, key, n); featsDirty.add(userId); };
  function missionState(userId) {
    const cid = currentCampaign().id;
    const progress = new Map(q.cmProgress.all(cid, userId).map((r) => [r.event, r.count]));
    const claimed = new Set(q.cmClaims.all(cid, userId).map((r) => r.mission_id));
    return (C.missions || []).map((m) => {
      const target = m.condition?.count || 1;
      const current = Math.min(progress.get(m.condition?.event) || 0, target);
      return {
        id: m.id, title: m.title, description: m.description || '', current, target,
        rewards: { gold: m.rewards?.gold || 0, xp: m.rewards?.xp || 0, actions: m.rewards?.actions || 0 },
        status: claimed.has(m.id) ? 'claimed' : current >= target ? 'done' : 'active',
      };
    });
  }
  const missionsClaimable = (userId) => missionState(userId).filter((m) => m.status === 'done').length;
  function claimMission(userId, id) {
    const m = missionState(userId).find((x) => x.id === id);
    if (!m) throw new HttpError(404, 'mission_unknown');
    if (m.status !== 'done' || q.cmClaim.run(currentCampaign().id, userId, id).changes !== 1) throw new HttpError(409, 'reward_unavailable');
    grant(userId, m.rewards.gold, m.rewards.xp, 'mission');
    if (m.rewards.actions) rewardActions(userId, m.rewards.actions);
    return missionState(userId);
  }

  // ------------------------------------------------------------ Exil et distinctions
  const DISTINCTIONS = new Map((config.distinctions || []).map((d) => [d.id, d]));
  // Camp pour lequel un joueur combat : la faction qu'il a rejointe en exil, sinon la sienne.
  function effFaction(userId) {
    const ch = q.char.get(userId);
    return ch ? (q.state.get(userId)?.exile_faction || ch.faction) : null;
  }
  // Un joueur dont la faction est hors jeu peut s'exiler sous la bannière :
  //  - d'une faction jouable qui ne domine pas la carte (sauf s'il n'y a pas d'autre choix) ;
  //  - d'une faction de `alwaysOpen` (les Loups de cendre), même si elle domine ;
  //  - d'une faction non jouable de `npcHosts` (l'Église de Seiros), tant qu'elle tient un territoire.
  function exileOptions(home) {
    if (!isOut(home)) return [];
    const owners = ownersMap();
    const held = (f) => TERR.filter((x) => !ANNEX.has(x.id) && owners.get(x.id) === f).length;
    const open = [...PLAYABLE].filter((f) => f !== home && !isOut(f) && spawnTerritory(f, owners));
    const top = open.length ? Math.max(...open.map(held)) : 0;
    const trailing = open.filter((f) => held(f) < top);
    const list = C.exile.trailingOnly && trailing.length ? [...trailing] : [...open];
    for (const f of C.exile.alwaysOpen || []) if (open.includes(f) && !list.includes(f)) list.push(f);
    for (const f of C.exile.npcHosts || []) if (!isOut(f) && spawnTerritory(f, owners) && !list.includes(f)) list.push(f);
    return list;
  }
  // Ce que peut faire un joueur tombé dont la faction est hors jeu (null si rien).
  function exileInfo(userId) {
    const ch = q.char.get(userId);
    const ps = q.state.get(userId);
    if (!ch || !ps || ps.status !== 'dead' || ps.exile_faction || !isOut(ch.faction)) return null;
    return { options: exileOptions(ch.faction), malus: Math.round((1 - (C.exile.rewardMultiplier ?? 1)) * 100) };
  }
  // Un exilé est moins bien payé : ses gains d'or et d'expérience sont réduits (rewardMultiplier).
  const isExile = (userId) => !!q.state.get(userId)?.exile_faction;
  const exileMult = (userId) => (q.state.get(userId)?.exile_faction ? C.exile.rewardMultiplier ?? 1 : 1);
  // Joueur tombé dont la faction est hors jeu : sa série de missions du jour est gelée.
  function fallenState(userId) {
    const ch = q.char.get(userId);
    if (!ch) return { fallen: false, frozen: false };
    const fallen = isOut(ch.faction);
    return { fallen, frozen: fallen && q.state.get(userId)?.status === 'dead' };
  }
  // ------------------------------------------------------------ Distinctions à paliers (config « feats »)
  // Chaque distinction suit une valeur (compteur de campagne cumulé, statistique durable ou valeur calculée) et des seuils ;
  // le palier atteint est gardé (rétroactif : la plupart des valeurs viennent de l'historique).
  const FEATS = config.feats || [];
  const featsDirty = new Set();
  const featChecked = new Map(); // dernière vérification complète par joueur (/me)
  let featsBooted = false;
  function featValue(userId, key, cache) {
    if (cache.has(key)) return cache.get(key);
    let v = 0;
    const [kind, arg] = key.split(':');
    const lvl = (id) => R.levels.find((l) => l.id === id)?.points ?? Infinity;
    if (kind === 'cm') v = q.fvCm.get(userId, arg).n;
    else if (kind === 'stat') v = ctx.statOf ? ctx.statOf(userId, arg) : 0;
    else if (kind === 'deaths') v = q.fvDeaths.get(userId).n;
    else if (kind === 'exileCombats') v = q.fvExile.get(userId).n;
    else if (kind === 'genS') v = q.fvGenRel.get(userId, lvl('S')).n;
    else if (kind === 'genA') v = q.fvGenRel.get(userId, lvl('A')).n;
    else if (kind === 'friends') v = q.fvFriends.get(userId, userId, lvl('C')).n;
    else if (kind === 'loyal') v = q.fvLoyal.get(userId).n;
    else if (kind === 'wolvesWins') v = q.fvWolves.get(userId, 'violette').n;
    else if (kind === 'played') v = q.fvPlayed.get(userId).n;
    else if (kind === 'renown') v = renown(q.char.get(userId)?.xp || 0).level;
    else if (kind === 'classes') {
      const ch = q.char.get(userId);
      const seen = new Set(ch ? fx.pathOf(ch) : []);
      for (const r of db.prepare('SELECT from_class AS a, to_class AS b FROM class_changes WHERE user_id = ?').all(userId)) { seen.add(r.a); seen.add(r.b); }
      v = seen.size;
    } else if (kind === 'avatars') {
      const free = config.avatars?.free?.length || 0;
      v = free + db.prepare('SELECT count(*) AS n FROM unlocked_avatars WHERE user_id = ?').get(userId).n;
    }
    cache.set(key, Number(v) || 0);
    return cache.get(key);
  }
  const featsOf = (userId) => q.featTiers.all(userId).map((r) => ({ id: r.feat, tier: r.tier }));
  // Valeur actuelle de chaque distinction (pour son propre suivi).
  function featProgress(userId) {
    const cache = new Map();
    return Object.fromEntries(FEATS.map((f) => [f.id, featValue(userId, f.value, cache)]));
  }
  // Vérifie et attribue les paliers atteints. Plus de 2 d'un coup (rattrapage) : une seule notification.
  function checkFeats(userId) {
    if (!FEATS.length || !q.char.get(userId)) return [];
    const have = new Map(featsOf(userId).map((x) => [x.id, x.tier]));
    const cache = new Map();
    const gained = [];
    for (const f of FEATS) {
      const v = featValue(userId, f.value, cache);
      const tier = f.tiers.filter((n) => v >= n).length;
      if (tier > (have.get(f.id) || 0) && q.setFeatTier.run(userId, f.id, tier, iso()).changes === 1) gained.push({ feat: f.id, tier });
    }
    if (gained.length > 2) notify(userId, 'feats_many', { n: gained.length });
    else for (const g of gained) notify(userId, 'feat', g);
    return gained;
  }
  function flushFeats() {
    if (!featsBooted) { featsBooted = true; for (const c of q.chars.all()) featsDirty.add(c.user_id); } // rattrapage au démarrage
    if (!featsDirty.size) return;
    const ids = [...featsDirty];
    featsDirty.clear();
    for (const uid of ids) checkFeats(uid);
  }
  // Vérification complète de temps en temps (renommée, avatars, soutiens…), à l'ouverture de /me.
  function touchFeats(userId) {
    const t = Date.now();
    if (t - (featChecked.get(userId) || 0) < 60_000) return;
    featChecked.set(userId, t);
    checkFeats(userId);
  }
  const markFeats = (userId) => featsDirty.add(userId);
  // Exploits de bataille : siège brisé, victoire improbable, Overdrive, appel à l'aide suivi d'une victoire.
  function battleFeats(b, success, winner, chance, t) {
    const atk = q.sideActors.all(b.id, 'attack').map((r) => r.user_id);
    const def = q.sideActors.all(b.id, 'defense').map((r) => r.user_id);
    const winners = success ? atk : def;
    if (!success && atk.length > def.length) for (const uid of def) st(uid, 'siege_breaks');
    if (success && chance < 0.25) for (const uid of atk) st(uid, 'underdog_wins');
    for (const uid of winners) if (overdriveOf(uid, t)) st(uid, 'overdrive_wins');
    for (const { user_id: uid } of q.fvRallies.all(b.id)) if (effFaction(uid) === winner) st(uid, 'rally_wins');
  }

  // ------------------------------------------------------------ Bâtons : soins (usages limités)
  // Peut-il manier un bâton ? Sans Moine dans son arbre de classes, les soins sont divisés par deux.
  const canStaff = (ch) => usableTypes(ch.class, fx.pathOf(ch), ch.user_id ?? null).has('staff');
  const staffFactor = (ch) => (fx.pathOf(ch).includes('monk') ? 1 : EQ.staffNoMonkFactor ?? 0.5);
  const stavesOf = (userId) => q.weaponsOf.all(userId).filter((r) => WEAP.get(r.weapon)?.type === 'staff' && (r.uses == null || r.uses > 0));
  function bestStaffHeal(userId) {
    const ch = q.char.get(userId);
    if (!ch || !canStaff(ch)) return 0;
    const heals = stavesOf(userId).map((r) => WEAP.get(r.weapon).heal || 0).filter(Boolean);
    return heals.length ? hpUp(Math.max(...heals) * staffFactor(ch)) : 0;
  }
  // Consomme une utilisation ; le bâton disparaît quand il n'en a plus.
  function spendStaff(row) {
    q.useWeapon.run(row.id);
    const left = q.weaponRow.get(row.id);
    if (left && left.uses != null && left.uses <= 0) q.dropWeapon.run(row.id);
    return left ? Math.max(0, left.uses ?? 0) : 0;
  }
  // Choix automatique d'un bâton de soin pour un manque de PV : le plus petit qui couvre le manque, sinon le plus fort.
  function pickHealStaff(userId, missing, ch) {
    const list = stavesOf(userId).filter((r) => WEAP.get(r.weapon).heal).sort((a, b) => WEAP.get(a.weapon).heal - WEAP.get(b.weapon).heal);
    const f = staffFactor(ch);
    return list.find((r) => hpUp(WEAP.get(r.weapon).heal * f) >= missing) || list[list.length - 1] || null;
  }

  // ------------------------------------------------------------ Objets : inventaire, boutique, brouillard, dons
  const IT = { giftHours: 4, giftActiveDays: 2, giftPool: {}, shopOverdriveDiscountPct: 50, list: [], ...(config.items || {}) };
  const ITEM = new Map(IT.list.map((x) => [x.id, x]));
  // Objet à recharge (Adrenaline Rush) : de nouveau utilisable à partir de readyAt.
  const itemReadyAt = (userId, id) => { const h = Number(ITEM.get(id)?.cooldownHours) || 0; const at = h && ctx.statOf ? Number(ctx.statOf(userId, `item_${id}_at`) || 0) : 0; return at ? at + h * 3_600_000 : 0; };
  const inventoryOf = (userId, t = Date.now()) => q.invAll.all(userId).filter((r) => ITEM.has(r.item)).map((r) => { const ready = itemReadyAt(userId, r.item); return { id: r.item, qty: r.qty, sell: itemSellPrice(r.item), ...(ready > t ? { readyAt: ready } : {}) }; });
  const gameMs = (minutes) => Math.round((minutes * TURN_MS) / C.turnMinutes);
  // Lettre de Sothis sur un général mort de sa faction : il revient à la capitale, sur son territoire d'origine ou sur le territoire
  // du joueur, s'ils sont tenus par la faction (jamais l'Immaculée).
  function letterGenTargets(ps, side) {
    if (!side || isOut(side)) return [];
    const owners = ownersMap();
    const out = [];
    for (const g of q.generals.all()) {
      if (g.status !== 'dead' || g.faction !== side || !GEN.has(g.gid) || g.gid === CH.immaculate) continue;
      const seen = new Set();
      for (const [place, T] of [['capital', C.capitals[side]], ['home', GEN.get(g.gid).home], ['here', ps.territory]]) {
        if (!T || seen.has(T) || owners.get(T) !== side) continue;
        seen.add(T);
        out.push({ value: `g:${g.gid}:${place}`, gid: g.gid, place, territory: T, general: true });
      }
    }
    return out;
  }
  function itemTargets(userId, t = Date.now()) {
    const ps = q.state.get(userId);
    const side = effFaction(userId);
    const out = {};
    if (!ps || !side) return out;
    out.letter = [...q.deadAllies.all(side, userId).map((r) => r.pseudo), ...letterGenTargets(ps, side)];
    out.torch = ps.territory ? [ps.territory, ...neighbors(ps.territory)].filter((T) => { const f = fogAt(T, t); return f && f.faction !== side; }) : [];
    out.lowblow = lowBlowTargets(userId, ps, side);
    out['owl-feather'] = q.perkRows.all(userId).map((r) => ({ value: String(r.id), weapon: r.weapon })); // objets de bonus à garder
    return out;
  }
  // Coup bas : joueurs et généraux ennemis présents sur mon territoire, frappables tout de suite.
  function lowBlowTargets(userId, ps, side) {
    if (!hpOn() || !ps || ps.status !== 'alive' || !ps.territory) return [];
    const players = q.playersHereAny.all(ps.territory).filter((r) => r.user_id !== userId && effFaction(r.user_id) && effFaction(r.user_id) !== side && !smoked(r.user_id)).map((r) => ({ value: r.pseudo, label: r.pseudo }));
    const gens = q.generals.all().filter((g) => g.status === 'alive' && g.territory === ps.territory && GEN.has(g.gid) && g.faction && g.faction !== side).map((g) => ({ value: `g:${g.gid}`, label: GEN.get(g.gid).name, general: true }));
    return [...players, ...gens];
  }
  const giveItem = (userId, item, n = 1) => { if (ITEM.has(item) && n > 0) q.invAdd.run(userId, item, n); };
  // Prix en boutique : moitié prix pendant l'Overdrive pour les factions en Overdrive+ (minoritaires, coalition).
  // Engagé dans une bataille : action d'attaque ou de défense en cours sur le territoire où l'on se trouve.
  const inCombat = (userId, t = Date.now()) => { const ps = q.state.get(userId); return !!ps && ps.status === 'alive' && !!ps.territory && q.myEngagements.get(userId, ps.territory, t).n > 0; };
  // Patch 4.5 : achats limités par campagne (objet.campaignLimit), compteur propre à la campagne en cours.
  const shopKey = (id) => `shop_${id}_c${currentCampaign().id}`;
  const shopBought = (userId, id) => (ctx.statOf ? ctx.statOf(userId, shopKey(id)) : 0);
  function shopOf(userId, t = Date.now()) {
    const cut = overdriveOf(userId, t) === 'plus' ? IT.shopOverdriveDiscountPct || 0 : 0;
    const regular = IT.list.filter((x) => x.price > 0).map((x) => ({ id: x.id, base: x.price, price: Math.round(x.price * (1 - cut / 100)), discountPct: cut }));
    const secret = cut ? IT.list.filter((x) => x.secretPrice > 0).map((x) => ({ id: x.id, base: x.secretPrice, price: x.secretPrice, discountPct: 0, secret: true })) : [];
    // Boutique de l'Overdrive : objets à `overdrivePrice`, pour tous pendant l'Overdrive, avec la remise de l'Overdrive+.
    // Un objet aussi en boutique secrète n'apparaît qu'une fois, au prix le plus bas.
    const od = overdriveOf(userId, t) ? IT.list.filter((x) => x.overdrivePrice > 0).map((x) => ({ id: x.id, base: x.overdrivePrice, price: Math.round(x.overdrivePrice * (1 - cut / 100)), discountPct: cut, overdrive: true })) : [];
    const odIds = new Map(od.map((x) => [x.id, x]));
    const keepSecret = secret.filter((x) => !odIds.has(x.id) || x.price <= odIds.get(x.id).price);
    const keptIds = new Set(keepSecret.map((x) => x.id));
    // Armes (patch 3.0) : armes en fer, tomes et bâtons en boutique ; acier, argent et armes spéciales pendant l'Overdrive.
    const weapons = process.env.TEST_NO_WEAPONS === '1' ? [] : [
      ...(config.weapons || []).filter((w) => w.price > 0).map((w) => ({ id: w.id, weapon: true, base: w.price, price: Math.round(w.price * (1 - cut / 100)), discountPct: cut })),
      ...(overdriveOf(userId, t) ? (config.weapons || []).filter((w) => w.overdrivePrice > 0).map((w) => ({ id: w.id, weapon: true, base: w.overdrivePrice, price: Math.round(w.overdrivePrice * (1 - cut / 100)), discountPct: cut, overdrive: true })) : []),
    ];
    const list = [...regular, ...keepSecret, ...od.filter((x) => !keptIds.has(x.id)), ...weapons].map((x) => {
      const cap = !x.weapon && ITEM.get(x.id)?.campaignLimit;
      if (!cap) return x;
      const left = Math.max(0, cap - shopBought(userId, x.id));
      return { ...x, limit: cap, left, ...(left ? {} : { locked: 'shop_limit' }) };
    });
    return inCombat(userId, t) ? list.map((x) => ({ ...x, locked: 'in_combat' })) : list; // engagé dans une bataille : boutique fermée
  }
  // Brouillard actif sur un territoire (et nettoyé s'il a expiré).
  function fogAt(T, t = Date.now()) {
    const f = q.fogGet.get(T);
    if (!f) return null;
    const alive = f.battle_id ? !q.battleById.get(f.battle_id)?.resolved_at : f.until > t;
    if (!alive) { q.fogDrop.run(T); return null; }
    return f;
  }
  // Ce qu'un joueur voit d'un territoire voilé : 'ally' (sa faction, ou il est sur place), 'hidden' (ennemi au loin), null (pas de brouillard).
  function fogFor(T, userId, t = Date.now()) {
    const f = fogAt(T, t);
    if (!f) return null;
    if (typeof userId !== 'number') return 'hidden';
    if (effFaction(userId) === f.faction) return 'ally';
    const ps = q.state.get(userId);
    if (ps && ps.status !== 'dead' && ps.territory === T) return 'ally';
    // Longue-vue active : territoires voisins révélés.
    if (ps && ps.status !== 'dead' && ctx.statOf && ctx.statOf(userId, 'item_spyglass_until') > t && neighbors(ps.territory).includes(T)) return 'ally';
    return 'hidden';
  }
  // Points cumulés de toutes les campagnes (table faction_points) : une faction à capitale en dessous de behindPct % de la meilleure
  // est « en retard aux points ».
  const BEHIND_PCT = IT.pointsBehindPct ?? 70;
  function pointsBehind() {
    const pts = new Map(q.points.all().map((r) => [r.faction, r.points]));
    const capF = Object.keys(C.capitals || {}).filter((f) => PLAYABLE.has(f));
    const best = Math.max(0, ...capF.map((f) => pts.get(f) || 0));
    return new Set(best > 0 ? capF.filter((f) => (pts.get(f) || 0) < best * BEHIND_PCT / 100) : []);
  }
  // Factions désavantagées : objets offerts, coffres, Marteau utilisable.
  const disadvantaged = () => new Set([...warState().desperate.keys(), ...pointsBehind()]);
  const hours = (h, env) => Math.round(h * (process.env[env] !== undefined ? Number(process.env[env]) : 3_600_000));

  // Tirage pondéré dans une table { objet: poids } (TEST_ITEM_ROLL fixe le tirage pour les tests).
  function rollFrom(pool, has = (id) => ITEM.has(id)) {
    const list = Object.entries(pool || {}).filter(([id, w]) => has(id) && w > 0);
    const total = list.reduce((a, [, w]) => a + w, 0);
    if (!total) return null;
    let r = (process.env.TEST_ITEM_ROLL !== undefined ? Number(process.env.TEST_ITEM_ROLL) : Math.random()) * total;
    for (const [id, w] of list) { r -= w; if (r < 0) return id; }
    return list[list.length - 1][0];
  }
  // Trésors : toutes les `everyHours` heures, chaque faction en perdition reçoit un coffre sur un de ses territoires sans coffre
  // (au plus `maxPerFaction`), rare avec `rareChance`. Il disparaît au bout de `hours` heures s'il n'est pas ouvert.
  const TR = { everyHours: 3, hours: 24, maxPerFaction: 3, rareChance: 0.2, common: { items: [1, 2], pool: {} }, rare: { items: [2, 3], guaranteed: {}, pool: {} }, ...(IT.treasures || {}) };
  function treasureTick(t) {
    q.purgeTreasures.run(t);
    const every = (process.env.TREASURE_MS !== undefined ? Number(process.env.TREASURE_MS) : TR.everyHours * 3_600_000) || 0;
    if (!every || phase(t) !== 'open') return;
    const last = Number(q.meta.get('treasure_at')?.value || 0);
    if (!last) { q.setMeta.run('treasure_at', String(t)); return; }
    if (t - last < every) return;
    q.setMeta.run('treasure_at', String(t));
    const ws = warState();
    const live = q.treasuresAll.all(t);
    const rnd = () => (process.env.TEST_TREASURE_ROLL !== undefined ? Number(process.env.TEST_TREASURE_ROLL) : Math.random());
    const H = history();
    for (const f of disadvantaged()) {
      if (f === H.leader) continue; // patch 4.5 : aucun coffre pour la faction en tête des points cumulés
      const rareChance = Math.min(TR.rareMax ?? 0.75, TR.rareChance + (TR.rarePerGap ?? 0) * (H.points.get(f) || 0) / (REV().pointsMax || 1));
      for (let k = 0; k < (TR.perSpawn || 1); k += 1) {
        if (live.filter((x) => x.faction === f && !x.weapon).length >= TR.maxPerFaction) break;
        const spots = TERR.filter((x) => !ANNEX.has(x.id) && ws.owners.get(x.id) === f && !live.some((c) => c.territory === x.id));
        if (!spots.length) break;
        const spot = spots[Math.floor(rnd() * spots.length) % spots.length].id;
        const rarity = rnd() < rareChance ? 'rare' : 'common';
        const until = t + (process.env.TREASURE_LIFE_MS !== undefined ? Number(process.env.TREASURE_LIFE_MS) : TR.hours * 3_600_000);
        q.addTreasure.run(spot, f, rarity, t, until);
        live.push({ territory: spot, faction: f });
        for (const p of q.factionPlayers.all(f)) notify(p.user_id, 'treasure_spawned', { territory: spot, rarity });
      }
    }
  }
  // Contenu d'un coffre : un nombre d'objets entre items[0] et items[1], tirés dans pool ; le coffre rare garantit un objet de `guaranteed`.
  function treasureLoot(rarity) {
    const cfg = TR[rarity] || TR.common;
    const [lo, hi] = cfg.items || [1, 1];
    const n = lo + Math.floor((process.env.TEST_TREASURE_ROLL !== undefined ? Number(process.env.TEST_TREASURE_ROLL) : Math.random()) * (hi - lo + 1));
    const loot = [];
    if (cfg.guaranteed && Object.keys(cfg.guaranteed).length) loot.push(rollFrom(cfg.guaranteed));
    while (loot.length < n) loot.push(rollFrom(cfg.pool));
    return loot.filter(Boolean);
  }
  // Arme trouvée dans un coffre (items.treasures.weapons[rarity] : chance et poids ; TEST_WEAPON_ROLL fixe le tirage).
  function treasureWeapons(rarity) {
    const cfg = TR.weapons?.[rarity];
    if (!cfg || process.env.TEST_NO_WEAPONS === '1') return [];
    const r = process.env.TEST_WEAPON_ROLL !== undefined ? Number(process.env.TEST_WEAPON_ROLL) : Math.random();
    const free = (id) => WEAP.has(id) && !(WEAP.get(id).trophy && q.trophyTaken.get(id, currentCampaign().id));
    return r < (cfg.chance || 0) && Object.keys(cfg.pool).some(free) ? [rollFrom(cfg.pool, free)].filter(Boolean) : [];
  }

  // Dons périodiques : les joueurs actifs d'une faction en perdition reçoivent un objet tiré au sort (giftPool : poids).
  function giftTick(t) {
    const every = (process.env.ITEM_GIFT_MS !== undefined ? Number(process.env.ITEM_GIFT_MS) : IT.giftHours * 3_600_000) || 0;
    if (!every || phase(t) !== 'open') return;
    const last = Number(q.meta.get('item_gift_at')?.value || 0);
    if (!last) { q.setMeta.run('item_gift_at', String(t)); return; }
    if (t - last < every) return;
    q.setMeta.run('item_gift_at', String(t));
    const dis = disadvantaged();
    if (!dis.size) return;
    const roll = () => rollFrom(IT.giftPool);
    if (!roll()) return;
    const since = new Date(t - (IT.giftActiveDays || 2) * 86_400_000).toISOString();
    for (const r of q.giftPlayers.all(since)) {
      if (!dis.has(r.faction)) continue;
      const item = roll();
      giveItem(r.user_id, item);
      notify(r.user_id, 'item_gift', { item });
    }
  }

  // ------------------------------------------------------------ Strike down!
  // Après une bataille, un vainqueur (attaque ou défense, qui a agi) peut frapper un vaincu resté en repli sur le territoire :
  // -hp.strikeDown PV (plus l'effet strikeDown, Cavalier archer), une fois par cible. À 0 PV, la cible est mise hors de combat.
  // Généraux en repli après une bataille gagnée par mon camp : cibles de Strike down! (dégâts x genFactor).
  function strikeGenTargets(userId, b, t) {
    const mine = effFaction(userId);
    return q.genRetreatingFrom.all(b.id, t).filter((g) => g.faction !== mine && GEN.has(g.gid) && !q.struck.get(b.id, userId, `g:${g.gid}`));
  }
  const GSTRIKE = () => ({ vsGeneral: 1.5, byGeneral: 1, ...(HP.generals?.strike || {}) });
  function strikeOnGeneral(userId, g, crit, gear) {
    const cls = genClass(g.gid);
    const bow = gear.eq?.weapon?.type === 'bow' && fx.isFlying(cls) ? HP.strikeBowFlying ?? 1.5 : 1;
    let mult = gear.damageMult * productOf(gear.effects, 'strikeFactor', 'factor');
    const base = (strikeDamage(userId) + fx.sumOf(gear.effects, 'strikePts', 'pts')) * bow * mult * (crit ? gear.critFactor || (HP.strikeCrit?.factor ?? 2) : 1) + (crit ? fx.sumOf(gear.effects, 'critPts', 'pts') : 0);
    const hunt = relSum(relBonuses(userId), 'woundedStrike');
    const h = genHpOf(g);
    const huntM = hunt && h.cur < h.max ? 1 + hunt / 100 : 1;
    return Math.max(1, Math.round((base * huntM - (isSturdy(cls) ? HP.sturdy?.strikeLess ?? 2 : 0) - (firedUp(g) ? FIRE().strikeLess : 0)) * GSTRIKE().vsGeneral));
  }
  // Après une bataille : chaque général vainqueur (encore debout) frappe le joueur ennemi en repli le plus blessé de cette bataille.
  function generalStrikes(b, success, t) {
    if (!hpOn()) return;
    const won = success ? 'attack' : 'defense';
    const lost = success ? 'defense' : 'attack';
    const loser = success ? b.defender : b.attacker;
    const hit = new Set();
    for (const c of q.generalContribs.all(b.id)) {
      if (c.side !== won) continue;
      const g = q.general.get(c.gid);
      if (!g || g.status !== 'alive' || g.retreat_until > t || !GEN.has(g.gid)) continue;
      const preys = q.retreatingHere.all(b.territory, t).filter((r) => !hit.has(r.user_id) && !smoked(r.user_id, t) && effFaction(r.user_id) !== g.faction
        && (q.onSide.get(b.id, r.user_id, lost) || effFaction(r.user_id) === loser));
      if (!preys.length) break;
      preys.sort((x, y) => playerHp(x.user_id).frac - playerHp(y.user_id).frac);
      const tg = preys[0];
      hit.add(tg.user_id);
      q.addStrike.run(b.id, `g:${g.gid}`, tg.user_id, t);
      const tch = q.char.get(tg.user_id);
      const sk = selfStrike(g.gid, tg.user_id); // Petra, Shamir, Felix
      const dmg = lessDamage(tg.user_id, Math.max(1, Math.round((((HP.strikeDown || 6) - (isSturdy(tch.class) ? HP.sturdy?.strikeLess ?? 2 : 0)) * GSTRIKE().byGeneral) * sk.mult + sk.add)));
      const name = GEN.get(g.gid).name;
      if (mirrorUp(tg.user_id)) { const gh = genHpOf(g); storeGenHp(g, Math.max(1, gh.cur - dmg), gh.max); notify(tg.user_id, 'mirror_saved', { pseudo: name, hp: dmg, territory: b.territory }); continue; } // Miroir
      const h = playerHp(tg.user_id);
      let ko = h.cur - dmg <= 0;
      if (ko && saveFromKo(tg.user_id, h.max, t)) ko = false;
      else if (!ko) storePlayerHp(tg.user_id, h.cur - dmg, h.max);
      notify(tg.user_id, 'struck_down', { pseudo: name, hp: Math.min(dmg, h.cur), territory: b.territory, ko, crit: sk.crit });
      const ripG = relSum(relBonuses(tg.user_id), 'strikeRiposte'); // Bernadetta : riposte aussi contre un général (jamais mortelle)
      if (ripG) { const gh = genHpOf(g); storeGenHp(g, Math.max(1, gh.cur - Math.max(1, hpUp((Math.min(dmg, h.cur) * ripG) / 100))), gh.max); }
      if (ko) {
        storePlayerHp(tg.user_id, 0, h.max); woundPlayer(tg.user_id, tg.fall_mult || 1, tg.retreat_penalty || 0, t, true); journal('struck_down', { pseudo: name, target: tg.pseudo, territory: b.territory, faction: g.faction }, t);
        const kh = selfKind(g.gid, 'attackPower')?.koHeal; // Jeritza : un KO lui rend des PV
        if (kh) { const gh = genHpOf(g); storeGenHp(g, Math.min(gh.max, gh.cur + kh), gh.max); }
      }
      const anim = { attacker: { pseudo: name, avatar: GEN.get(g.gid).avatar, faction: g.faction, general: true }, victim: { pseudo: tg.pseudo, avatar: tg.avatar, faction: effFaction(tg.user_id) }, hp: Math.min(dmg, h.cur), crit: sk.crit, ko, territory: b.territory, hits: 1, poisoned: false, weapon: genWeapon(g.gid)?.id || null };
      q.addStrikeAnim.run(tg.user_id, JSON.stringify(anim), t);
    }
  }
  function strikeTargets(userId, t) {
    if (!hpOn()) return { battle: null, list: [] };
    const ps = q.state.get(userId);
    if (!ps || ps.status !== 'alive' || !ps.territory) return { battle: null, list: [] };
    const b = q.lastResolvedAt.get(ps.territory);
    if (!b) return { battle: null, list: [] };
    const won = b.success ? 'attack' : 'defense';
    const lost = b.success ? 'defense' : 'attack';
    const loser = b.success ? b.defender : b.attacker;
    const mine = effFaction(userId);
    // Vainqueur de la bataille, ou ennemi arrivé ensuite sur le territoire : chacun peut frapper une fois chaque joueur en repli.
    const winner = !!q.onSide.get(b.id, userId, won);
    if (!winner && mine === loser) return { battle: b, list: [] };
    const list = q.retreatingHere.all(ps.territory, t).filter((r) => r.user_id !== userId && effFaction(r.user_id) !== mine
      && (q.onSide.get(b.id, r.user_id, lost) || effFaction(r.user_id) === loser) && !q.struck.get(b.id, userId, r.user_id) && !smoked(r.user_id, t));
    return { battle: b, list, gens: winner ? strikeGenTargets(userId, b, t) : [] };
  }
  const strikeDamage = (userId) => (Number(HP.strikeDown) || 0) + fx.sumOf(effectsOfUser(userId), 'strikeDown', 'hp');
  // Classes robustes (hp.sturdy.classes, classe actuelle) : pas de coup critique et hp.sturdy.strikeLess PV de moins par frappe.
  const isSturdy = (cls) => (HP.sturdy?.classes || []).includes(cls);
  // Arme équipée au Strike down! : effets (tueuse, brave, efficace, poison) et règles du type (equipment.strike : dague, hache).
  function strikeGear(userId) {
    const eq = equippedWeapon(userId);
    const effects = [...(eq ? weaponEffects(eq.weapon, q.char.get(userId)?.class) : []), ...userGearEffects(userId)];
    const ty = (eq && EQ.strike?.[eq.weapon.type]) || {};
    // Felix (Lame de Fraldarius) : chances de critique en plus ; au soutien S, critique x`sFactor` au lieu de x2.
    const felix = relBonuses(userId).find((b) => b.kind === 'critBoost');
    const felixS = felix && felix.base === felix.values[felix.values.length - 1];
    return { eq, effects, hits: effects.some((e) => e.kind === 'strikeTwice') ? 2 : 1, poison: effects.some((e) => e.kind === 'strikePoison'), critMult: ty.critMult ?? 1, damageMult: ty.damageMult ?? 1, critAdd: felix ? felix.value : 0, critFactor: felixS ? felix.sFactor || 2.5 : null };
  }
  const strikeOn = (userId, targetId, crit = false, gear = strikeGear(userId)) => {
    const tch = q.char.get(targetId);
    const cls = tch?.class;
    const target = tch ? { classId: cls, path: fx.pathOf(tch) } : null;
    // Patch 3.0 : un arc équipé inflige x`strikeBowFlying` contre une classe volante (bonus du Cavalier archer compris).
    const bow = gear.eq?.weapon?.type === 'bow' && fx.isFlying(cls) ? HP.strikeBowFlying ?? 1.5 : 1;
    // Hache : plus de dégâts ; Dague empoisonnée : moins ; arme efficace : x1,5 contre sa cible.
    let mult = gear.damageMult * productOf(gear.effects, 'strikeFactor', 'factor');
    for (const e of gear.effects) if (e.kind === 'strikeVs' && target && matchesFilter(e.filter, target)) mult *= e.factor || 1;
    // Petra (Instinct de chasseuse) : plus de dégâts contre une cible qui n'est plus à pleine santé (il lui manque au moins 1 PV).
    const hunt = relSum(relBonuses(userId), 'woundedStrike');
    if (hunt && tch) { const th = playerHp(targetId); if (th && th.cur < th.max) mult *= 1 + hunt / 100; }
    const base = (strikeDamage(userId) + fx.sumOf(gear.effects, 'strikePts', 'pts')) * bow * mult * (crit ? gear.critFactor || (HP.strikeCrit?.factor ?? 2) : 1) + (crit ? fx.sumOf(gear.effects, 'critPts', 'pts') : 0);
    const ach = q.char.get(userId);
    const me = ach ? { classId: ach.class, path: fx.pathOf(ach) } : null;
    const kit = tch ? userKitEffects(targetId, tch) : [];
    const taken = kit.filter((e) => e.kind === 'strikeTaken' && (!e.from || (me && matchesFilter(e.from, me)))).reduce((a, e) => a + (Number(e.pts) || 0), 0);
    const factor = Math.min(1, ...kit.filter((e) => e.kind === 'strikeTakenFactor').map((e) => Number(e.factor) || 1)); // dégâts subis divisés (le meilleur)
    return lessDamage(targetId, Math.max(1, Math.round((base - (isSturdy(cls) ? HP.sturdy?.strikeLess ?? 2 : 0) + taken) * factor))); // Constance le jour
  };
  const critRoll = () => (process.env.TEST_CRIT_ROLL !== undefined ? Number(process.env.TEST_CRIT_ROLL) : Math.random());
  // Chances de critique : hp.strikeCrit.pct, + armes tueuses, x2 à la dague, /2 à la hache.
  const critPct = (gear, targetId = null) => ((HP.strikeCrit?.pct ?? 10) + fx.sumOf(gear?.effects || [], 'strikeCrit')) * (gear?.critMult ?? 1) + (gear?.critAdd || 0)
    - (typeof targetId === 'number' ? fx.sumOf(userKitEffects(targetId), 'critTaken') : 0); // anneau de chance de la cible
  const strikeCrit = (gear = null, targetId = null) => !dayGuardOf(targetId)?.top && critRoll() * 100 < critPct(gear, targetId); // Constance S, le jour

  // Distinction (titre et avatar exclusif), une par campagne et par type.
  function award(userId, id) {
    const d = DISTINCTIONS.get(id);
    if (!d || q.addDistinction.run(userId, id, currentCampaign().id, iso()).changes !== 1) return;
    notify(userId, 'distinction', { distinction: id });
    if (d.title) q.setTitle.run(id, userId); // patch 4.7 : la dernière distinction à titre devient le titre affiché
    if (d.avatar && ctx.unlockAvatar) ctx.unlockAvatar(userId, d.avatar, `distinction:${id}`);
  }
  // Honneurs aux vaincus : prime d'or et distinction pour ceux qui ont combattu avant la chute de leur faction.
  function honorDefeated(faction) {
    for (const { user_id: uid } of q.participants.all(currentCampaign().id, faction)) {
      award(uid, 'veteran');
      const gold = C.defeat.consolationGold || 0;
      if (gold) { grant(uid, gold, 0); notify(uid, 'defeat_honors', { faction, gold }); }
    }
  }
  const distinctionsOf = (userId) => q.distinctions.all(userId).map((r) => ({ id: r.distinction, count: r.n }));

  // Un territoire « allié » pour se déplacer, se replier ou apparaître : territoire de la faction,
  // ou sa base (Garreg-Mach pour les Loups de cendre, qui s'en servent sans le contrôler).
  const isHome = (faction, id, owners) => owners.get(id) === faction || C.homeBases[faction] === id;
  const canEnter = (faction, id, owners) => isHome(faction, id, owners) || neighbors(id).some((n) => isHome(faction, n, owners));

  // Où un joueur (ré)apparaît : la capitale si sa faction la tient, sinon sa base, sinon un de ses territoires au hasard.
  function spawnTerritory(faction, owners) {
    if (isOut(faction)) return null;
    const cap = C.capitals[faction];
    if (cap && owners.get(cap) === faction) return cap;
    if (C.homeBases[faction]) return C.homeBases[faction];
    const owned = TERR.filter((t) => owners.get(t.id) === faction);
    return owned.length ? owned[Math.floor(Math.random() * owned.length)].id : null;
  }

  // ------------------------------------------------------------ Effets de classe
  // Chaque classe apporte des effets (config « effects »), que le joueur garde en changeant de classe : voir effects.js.
  const fx = ctx.fx;
  const statOf = ctx.statOf || (() => 0);
  const AURA_CAP = C.classEffects.auraCap ?? 25;
  // ------------------------------------------------------------ Armes (config « weapons », « weaponTypes », « equipment »)
  const WEAP = new Map((config.weapons || []).map((w) => [w.id, w]));
  // Arme devenue durable (Gantelets résistants, patch 3.2) : les exemplaires déjà possédés reçoivent leur solidité complète.
  for (const w of WEAP.values()) if (w.durable && w.uses) db.prepare('UPDATE weapons_owned SET uses = ? WHERE weapon = ? AND uses IS NULL').run(w.uses, w.id);
  const EQ = { defaultWeapons: [], secondaryUnlocked: true, staffNoMonkFactor: 0.5, ...(config.equipment || {}) };
  const CLASS_BY_ID = new Map(config.classes.map((c) => [c.id, c]));
  // Type d'arme d'une classe : une valeur, ou { ifLineage, then, else } selon l'arbre de classes.
  const pickType = (v, path) => (v && typeof v === 'object' ? (path.includes(v.ifLineage) ? v.then : v.else) : v);
  function weaponTypesOf(classId, path) {
    const w = CLASS_BY_ID.get(classId)?.weapons;
    if (!w) return { primary: null, secondary: [] };
    return { primary: pickType(w.primary, path), secondary: (w.secondary || []).map((x) => pickType(x, path)).filter(Boolean) };
  }
  // Types utilisables : le primaire, le bâton s'il figure parmi les secondaires (toujours), et les autres secondaires débloqués
  // pour cette classe avec les points de compétence (equipment.skill.thresholds : 70 pts le premier, 150 le second).
  const SK = { thresholds: [70, 150], heal: 1, battle: 1, win: 2, ...(EQ.skill || {}) };
  const lockableOf = (classId, path) => weaponTypesOf(classId, path).secondary.filter((x) => x !== 'staff');
  function usableTypes(classId, path, userId = null) {
    const w = weaponTypesOf(classId, path);
    const open = userId == null || EQ.secondaryUnlocked ? null : new Set(q.unlocksOf.all(userId, classId).map((r) => r.type));
    return new Set([w.primary, ...w.secondary.filter((x) => x === 'staff' || !open || open.has(x)), 'legendTome'].filter(Boolean)); // tomes légendaires : toutes classes
  }
  // Points de la classe actuelle (une autre classe enregistrée : compteur remis à zéro).
  function skillOf(userId, ch = q.char.get(userId)) {
    const r = q.skillGet.get(userId);
    return r && ch && r.class === ch.class ? r.pts : 0;
  }
  function skillInfo(userId, ch = q.char.get(userId)) {
    const open = new Set(q.unlocksOf.all(userId, ch.class).map((r) => r.type));
    const last = SK.thresholds[SK.thresholds.length - 1] ?? 0;
    return { pts: skillOf(userId, ch), steps: lockableOf(ch.class, fx.pathOf(ch)).map((type, i) => ({ type, need: SK.thresholds[i] ?? last, unlocked: open.has(type) })) };
  }
  // Gagne des points (soin au bâton, bataille, victoire) et débloque les types secondaires dont le seuil est atteint.
  function addSkill(userId, n) {
    const ch = q.char.get(userId);
    if (!ch || !n) return;
    const pts = skillOf(userId, ch) + n;
    q.skillSet.run(userId, ch.class, pts);
    for (const s of skillInfo(userId, ch).steps) {
      if (s.unlocked || pts < s.need) continue;
      q.addUnlock.run(userId, ch.class, s.type);
      notify(userId, 'weapon_unlocked', { type: s.type, class: ch.class });
    }
  }
  const isBroken = (w, row) => !!w?.durable && row?.uses != null && row.uses <= 0;
  // Effets d'une arme pour une classe donnée (Miasme : doublé pour les Mages noirs et Évêques noirs).
  const weaponEffects = (w, classId) => (w?.effects || []).map((e, i) => ({ ...e, id: `w:${w.id}:${i}`, weapon: w.id, pct: e.doubleFor?.includes(classId) ? e.pct * 2 : e.pct }));
  // Arme équipée d'un joueur, si son type est utilisable par sa classe (les bâtons ne s'équipent pas).
  function equippedWeapon(userId, ch = q.char.get(userId), ps = q.state.get(userId)) {
    if (!ch || !ps?.weapon_id) return null;
    const row = q.weaponRow.get(ps.weapon_id);
    const w = row && row.user_id === userId ? WEAP.get(row.weapon) : null;
    if (!w || w.type === 'staff' || w.gear || isBroken(w, row) || !usableTypes(ch.class, fx.pathOf(ch), userId).has(w.type)) return null;
    return { row, weapon: w };
  }
  const userWeaponEffects = (userId, ch = q.char.get(userId)) => { const e = equippedWeapon(userId, ch); return e ? weaponEffects(e.weapon, ch.class) : []; };
  // Objet équipé (emplacement « objet », config `weapons` avec `gear`) : bouclier, anneau ou relique, pour toutes les classes.
  // Un effet avec `ifTypes` ne compte que si la classe manie l'un de ces types d'armes (Thyrse : magie blanche ou noire).
  function equippedGear(userId, ch = q.char.get(userId), ps = q.state.get(userId)) {
    if (!ch || !ps?.gear_id) return null;
    const row = q.weaponRow.get(ps.gear_id);
    const w = row && row.user_id === userId ? WEAP.get(row.weapon) : null;
    return w?.gear ? { row, weapon: w } : null;
  }
  const gearEffects = (w, classId, types, held = null) => weaponEffects(w, classId).filter((e) => (!e.ifTypes || e.ifTypes.some((x) => types.has(x))) && (!e.ifEquipped || e.ifEquipped.includes(held)));
  const userGearEffects = (userId, ch = q.char.get(userId)) => { const e = ch && equippedGear(userId, ch); return e ? gearEffects(e.weapon, ch.class, usableTypes(ch.class, fx.pathOf(ch), userId), equippedWeapon(userId, ch)?.weapon.type || null) : []; };
  const userKitEffects = (userId, ch = q.char.get(userId)) => [...userWeaponEffects(userId, ch), ...userGearEffects(userId, ch), ...perkEffects(userId)]; // arme + objet + buff de faction
  // Bonus de faction (patch 4.7) : buff choisi en début de campagne, actif toute la campagne (effets comme ceux des classes et des armes).
  const FP = () => ({ windowHours: 24, tiers: [null, 'weak', 'strong', 'legendary'], gold: {}, xp: {}, pools: {}, buffs: {}, ...(C.factionChange || {}) });
  const perkMemo = new Map();
  function perkEffects(userId) {
    if (typeof userId !== 'number') return [];
    const cid = currentCampaign().id;
    const k = `${userId}:${cid}`;
    if (perkMemo.has(k)) return perkMemo.get(k);
    let out = [];
    try {
      const rw = JSON.parse(q.pickGet.get(userId, cid)?.reward || 'null');
      const b = rw?.buff && FP().buffs[rw.buff];
      if (b) out = (b.effects || []).map((e, i) => ({ ...e, perk: rw.buff, id: `perk:${rw.buff}:${i}` }));
    } catch { out = []; }
    if (perkMemo.size > 5000) perkMemo.clear();
    perkMemo.set(k, out);
    return out;
  }
  const genGear = (gid) => WEAP.get(GEN.get(gid)?.gear) || null;
  function genGearEffects(gid) {
    const w = genGear(gid);
    if (!w || process.env.TEST_NO_WEAPONS === '1') return [];
    const ty = weaponTypesOf(genClass(gid), genPath(gid));
    return gearEffects(w, genClass(gid), new Set([ty.primary, ...ty.secondary].filter(Boolean)), genWeaponType(gid));
  }
  const genWeapon = (gid) => WEAP.get(GEN.get(gid)?.weapon) || null;
  function genWeaponEffects(gid) {
    const w = genWeapon(gid);
    if (!w || process.env.TEST_NO_WEAPONS === '1') return [];
    if (!(isLord(gid) || gid === CH.lord || gid === CH.immaculate || w.nodrop)) return [];
    return weaponEffects({ ...w, effects: w.lordEffects || w.effects }, genClass(gid)).filter((e) => e.kind !== 'hpCost');
  }
  const genEffects = (gid) => [...fx.effectsOfPath(genPath(gid)), ...genWeaponEffects(gid), ...genGearEffects(gid)];
  // Bonus de soin (Parchemin de Talos équipé, Caducée porté) : s'ajoute aux soins donnés et reçus.
  function healBoostOf(userId) {
    if (typeof userId !== 'number' || process.env.TEST_NO_WEAPONS === '1') return 0;
    const staff = Math.max(0, ...q.weaponsOf.all(userId).map((r) => ({ r, w: WEAP.get(r.weapon) })).filter(({ r, w }) => w?.type === 'staff' && (r.uses == null || r.uses > 0)).map(({ w }) => fx.sumOf(w.effects || [], 'healBoost', 'pts')));
    return fx.sumOf(userKitEffects(userId), 'healBoost', 'pts') + staff;
  }
  // Arme mythique : chaque attaque ou défense coûte un pourcentage des PV max, sans jamais descendre sous 1 PV.
  function mythicCost(userId, pct = fx.sumOf(userWeaponEffects(userId), 'hpCost')) {
    if (!pct || !hpOn()) return 0;
    const h = playerHp(userId);
    if (!h || h.cur <= 1) return 0;
    const pts = Math.min(h.cur - 1, hpUp(h.max * pct / 100));
    if (pts > 0) storePlayerHp(userId, h.cur - pts, h.max);
    return pts;
  }
  // Type d'arme d'un général pour le triangle : son arme, sinon le type principal de sa classe.
  const genWeaponType = (gid) => (process.env.TEST_NO_WEAPONS === '1' ? null : genWeapon(gid)?.type || weaponTypesOf(genClass(gid), genPath(gid)).primary || null);
  // Armes par défaut (bronze, Feu, Miasme) à la première visite, et arme équipée remise d'aplomb (classe changée…).
  function ensureWeapons(userId) {
    const ch = q.char.get(userId);
    const ps = q.state.get(userId);
    if (!ch || !ps) return;
    let owned = q.weaponsOf.all(userId);
    if (!owned.length && EQ.defaultWeapons.length && process.env.TEST_NO_WEAPONS !== '1') { // TEST_NO_WEAPONS : suites qui isolent les autres règles
      for (const id of EQ.defaultWeapons) if (WEAP.has(id)) q.addWeapon.run(userId, id, WEAP.get(id).uses ?? null);
      owned = q.weaponsOf.all(userId);
    }
    // Bâton de soin offert une fois aux classes qui manient le bâton (joueurs existants compris).
    const starter = EQ.starterStaff && WEAP.get(EQ.starterStaff);
    if (starter && process.env.TEST_NO_WEAPONS !== '1' && usableTypes(ch.class, fx.pathOf(ch), userId).has('staff') && !q.flagGet.get(userId, 'starter_staff')) {
      q.flagSet.run(userId, 'starter_staff');
      q.addWeapon.run(userId, starter.id, starter.uses ?? null);
      owned = q.weaponsOf.all(userId);
    }
    if (equippedWeapon(userId, ch, ps)) return;
    const types = weaponTypesOf(ch.class, fx.pathOf(ch));
    const usable = usableTypes(ch.class, fx.pathOf(ch), userId);
    const ok = (r) => { const w = WEAP.get(r.weapon); return w && w.type !== 'staff' && !w.gear && !isBroken(w, r); };
    const pick = owned.find((r) => ok(r) && WEAP.get(r.weapon).type === types.primary)
      || owned.find((r) => ok(r) && usable.has(WEAP.get(r.weapon).type));
    q.setWeapon.run(pick ? pick.id : null, userId);
  }
  // Inventaire d'armes pour l'écran Équipement.
  function armoryOf(userId) {
    ensureWeapons(userId);
    const ch = q.char.get(userId);
    const usable = usableTypes(ch.class, fx.pathOf(ch), userId);
    const eq = equippedWeapon(userId, ch);
    return {
      weapons: q.weaponsOf.all(userId).filter((r) => WEAP.has(r.weapon)).map((r) => {
        const w = WEAP.get(r.weapon);
        return { id: r.id, weapon: r.weapon, uses: r.uses, usable: !!w.gear || usable.has(w.type), sell: weaponSellPrice(r, w), ...(w.gear ? { gear: true } : {}), ...(w.durable ? { maxUses: w.uses, broken: isBroken(w, r), repair: repairCost(w, r.uses) } : {}), ...(r.campaign_id ? { trophy: true } : {}), ...(r.perk && r.campaign_id ? { perk: true } : {}) };
      }),
      equipped: { weapon: eq ? eq.row.id : null, gear: equippedGear(userId, ch)?.row.id || null },
      inCombat: inCombat(userId),
      types: weaponTypesOf(ch.class, fx.pathOf(ch)),
      usableTypes: [...usable],
      skill: skillInfo(userId, ch),
      monk: fx.pathOf(ch).includes('monk'),
    };
  }
  // Revente : equipment.sell.pct % de la valeur (prix en boutique, sinon prix de l'Overdrive, prix secret, valeur fixée ou forfait
  // selon la rareté), au prorata de la solidité ou des utilisations restantes. Ni les armes de base, ni le butin mythique temporaire.
  const SELL = { pct: 50, fallback: {}, ...(EQ.sell || {}) };
  const DEFAULT_W = new Set(EQ.defaultWeapons || []);
  function weaponSellPrice(row, w = WEAP.get(row?.weapon)) {
    if (!w || row.campaign_id || DEFAULT_W.has(w.id) || w.nodrop) return null;
    const base = w.price || w.overdrivePrice || w.value || w.repairBase || SELL.fallback[w.rarity] || 600;
    const frac = w.uses && row.uses != null ? Math.max(0, Math.min(1, row.uses / w.uses)) : 1;
    return Math.floor((base * SELL.pct / 100) * frac);
  }
  function itemSellPrice(id) {
    const it = ITEM.get(id);
    if (!it) return null;
    const base = it.price || it.secretPrice || it.overdrivePrice || it.value || (it.rare ? SELL.fallback.itemRare : SELL.fallback.item) || 600;
    return Math.floor(base * SELL.pct / 100);
  }
  // Réparation : equipment.repairPct % du prix de l'arme, au prorata des utilisations perdues.
  function repairCost(w, uses) {
    if (!w?.durable || uses == null || uses >= w.uses) return 0;
    const base = w.repairBase || w.overdrivePrice || w.price || 1000;
    return Math.max(1, Math.round((base * (EQ.repairPct ?? 40) / 100) * (w.uses - uses) / w.uses));
  }
  // Usure : une utilisation par attaque, défense ou Strike down! avec une arme durable ; cassée, elle est remplacée si possible.
  function wearWeapon(userId) {
    const eq = equippedWeapon(userId);
    if (!eq || !eq.weapon.durable || eq.row.uses == null) return null;
    q.useWeapon.run(eq.row.id);
    const left = q.weaponRow.get(eq.row.id)?.uses ?? 0;
    if (left > 0) return { left };
    notify(userId, 'weapon_broken', { weapon: eq.weapon.id });
    ensureWeapons(userId);
    return { broken: eq.weapon.id };
  }
  // Butin : à sa mort, un général lâche son arme dans un coffre posé là où il tombe (coffre mythique pour un seigneur ou une arme
  // mythique). Le premier joueur qui l'ouvre l'emporte ; une arme mythique est rendue à la fin de la campagne (une par campagne).
  // Les armes des Serpents et de l'Immaculée (nodrop) ne tombent jamais. Le coffre reste jusqu'à la fin de la campagne.
  function dropLoot(row, territory, by, t) {
    if (!row || !territory || process.env.TEST_NO_WEAPONS === '1') return null;
    const out = [];
    for (const w of [genWeapon(row.gid), genGear(row.gid)]) {
      if (!w || w.nodrop) continue;
      if (w.trophy && (q.trophyTaken.get(w.id, currentCampaign().id) || q.lootChestOf.get(w.id, t))) continue;
      const rarity = w.rarity === 'mythic' || isLord(row) ? 'mythic' : 'rare';
      const owner = ownersMap().get(territory) ?? by ?? '';
      q.addLootChest.run(territory, owner || '', rarity, t, t + 365 * 86_400_000, w.id, row.gid);
      journal('loot_chest', { general: row.gid, weapon: w.id, territory, rarity }, t);
      const who = rarity === 'mythic' ? q.chars.all() : [...new Set([owner, by].filter(Boolean))].flatMap((f) => q.factionPlayers.all(f));
      for (const c of who) notify(c.user_id, 'loot_chest', { general: row.gid, weapon: w.id, territory, rarity });
      out.push(w.id);
    }
    return out[0] || null;
  }
  // Arme d'un général (fiche) : ce qu'il lâche à sa mort, et qui détient son arme mythique pendant cette campagne.
  function trophyInfo(gid, w = genWeapon(gid)) {
    if (!w || process.env.TEST_NO_WEAPONS === '1') return null;
    const r = w.trophy ? q.trophyTaken.get(w.id, currentCampaign().id) : null;
    return { weapon: w.id, holder: r ? q.char.get(r.user_id)?.pseudo || null : null, drop: !w.nodrop && !GEN.get(gid)?.mercenary, mythic: w.rarity === 'mythic', chest: !!q.lootChestOf.get(w.id, Date.now()) };
  }
  // Triangle des armes (épée > hache > lance > épée) : +pct % si l'arme bat plus d'ennemis présents qu'elle n'en craint, -pct % sinon.
  const TRI = { pct: 10, beats: {}, ...(EQ.triangle || {}) };
  function triangleOf(me, enemies) {
    if (!me?.weaponType || !TRI.beats[me.weaponType] && !Object.values(TRI.beats).includes(me.weaponType)) return null;
    let adv = 0;
    let dis = 0;
    for (const e of enemies) {
      if (!e.weaponType) continue;
      if (TRI.beats[me.weaponType] === e.weaponType) adv += 1;
      else if (TRI.beats[e.weaponType] === me.weaponType) dis += 1;
    }
    return { type: me.weaponType, adv, dis, pct: adv > dis ? TRI.pct : adv < dis ? -TRI.pct : 0 };
  }
  const effectsOfRow = (row) => [...fx.effectsOfPath(fx.pathOf(row)), ...(row && typeof row.user_id === 'number' ? userKitEffects(row.user_id, row) : [])];
  const effectsOfUser = (userId) => { const ch = q.char.get(userId); return ch ? effectsOfRow(ch) : []; };
  const productOf = (effects, kind, field) => effects.filter((e) => e.kind === kind).reduce((a, e) => a * (Number(e[field]) || 1), 1);
  // Réserve d'actions et vitesse de recharge d'un joueur (Chevalier wyverne et Lord wyverne en ont plus).
  const limitsOf = (userId) => {
    const l = fx.actionLimits(effectsOfUser(userId), C.maxActions, TURN_MS, C.turnMinutes);
    let max = l.max + relSum(relBonuses(userId), 'maxActions') + (odCfg(overdriveOf(userId))?.maxActions || 0); // Manuela, Overdrive
    // Gelé par Fimbulvetr : réserve divisée par 2 jusqu'au retour à la capitale de sa faction.
    const ps = q.state.get(userId);
    if (ps?.frozen) {
      const f = effFaction(userId);
      if (ps.territory && ps.territory === (C.capitals[f] || C.homeBases[f])) q.setFrozen.run(0, userId);
      else max = Math.max(1, Math.ceil(max / 2));
    }
    return { ...l, max };
  };
  function freezePlayer(uid, t) {
    if (typeof uid !== 'number') return false;
    const ps = q.state.get(uid);
    const f = effFaction(uid);
    if (!ps || ps.status === 'dead' || ps.frozen || (ps.territory && ps.territory === (C.capitals[f] || C.homeBases[f]))) return false;
    q.setFrozen.run(1, uid);
    const max = limitsOf(uid).max;
    q.capActions.run(max, uid, max);
    notify(uid, 'frozen', {});
    return true;
  }
  // Tirage des déplacements gratuits (TEST_MOVE_ROLL le fixe pour les tests).
  const moveRoll = () => (process.env.TEST_MOVE_ROLL !== undefined ? Number(process.env.TEST_MOVE_ROLL) : Math.random());
  const freeMoveChance = (userId) => { const ch = q.char.get(userId); return ch ? fx.freeMoveChance(fx.pathOf(ch), effectsOfRow(ch)) : 0; };
  // Multiplicateurs d'or et d'expérience appliqués à toutes les sources de gains (voir `grant` dans server.js).
  function rewardMods(userId, source = 'other') {
    const effects = effectsOfUser(userId);
    let gold = 1 + fx.sumOf(effects, 'goldBonus') / 100;
    let xp = 1 + fx.sumOf(effects, 'xpBonus') / 100;
    // Soutien : Leonie (toute la renommée), Hanneman (renommée des récoltes), Seteth (missions du jour).
    const rb = relBonuses(userId);
    xp += (relSum(rb, 'xpAll') + (source === 'gather' ? relSum(rb, 'gatherXp') : 0)) / 100;
    if (source === 'daily') { const d = relSum(rb, 'dailyBonus') / 100; gold += d; xp += d; }
    // Hégémonie (patch 4.5) : la faction en tête des points cumulés gagne moins de renommée.
    { const H = history(); if (H.hegemon && H.hegemon === effFaction(userId) && !isExile(userId)) xp *= 1 - Math.min(1, H.malus * (REV().xpMalusFactor ?? 1)); }
    // Exil : toutes les ressources gagnées sont réduites (missions comprises), sauf la prime d'exil de fin de campagne.
    if (source !== 'exile' && q.state.get(userId)?.exile_faction) { const m = C.exile.rewardMultiplier ?? 1; gold *= m; xp *= m; }
    // Overdrive+ : or et renommée en plus à chaque gain tiré d'une action.
    const od = odCfg(overdriveOf(userId));
    const flat = od && OD_FLAT_SOURCES.has(source) ? { plusGold: od.gold || 0, plusXp: od.xp || 0 } : {};
    // Après une téléportation, les récompenses des actions suivantes sont réduites.
    if ((q.state.get(userId)?.reward_debuff || 0) > 0) {
      const f = effects.find((e) => e.kind === 'teleport')?.rewardFactor ?? 0.5;
      gold *= f;
      xp *= f;
    }
    return { gold, xp, ...flat };
  }
  // Un exilé ne profite d'aucun avantage de la faction qu'il sert (capacité du seigneur, avantages des Loups de cendre…).
  const fortifyCost = (userId) => Math.round(C.hire.gold * productOf(effectsOfUser(userId), 'fortifyCost', 'factor') * productOf(effectsOfUser(userId), 'buildCost', 'factor') * (isExile(userId) ? 1 : hireFactor(effFaction(userId))));
  const fortifySturdy = (cls) => Number(C.hire.sturdy?.power?.[cls]) || 0;
  const fortifyPower = (userId) => C.hire.power * productOf(effectsOfUser(userId), 'fortifyPower', 'factor') * (1 + relSum(relBonuses(userId), 'fortifyBoost') / 100); // Gilbert

  // Crée l'état du joueur s'il n'existe pas encore (nouveau personnage ou nouvelle campagne).
  function ensurePlayer(userId) {
    const ps = q.state.get(userId);
    if (ps) return ps;
    const ch = q.char.get(userId);
    if (!ch) return null;
    const spot = spawnTerritory(ch.faction, ownersMap());
    // Une faction hors jeu ne peut plus accueillir de joueur avant la prochaine campagne.
    q.insertState.run(userId, spot || '', Math.max(C.startActions, limitsOf(userId).max), Date.now(), spot ? 'alive' : 'dead');
    return q.state.get(userId);
  }

  // Actions disponibles maintenant : +1 par intervalle de recharge écoulé, plafonné ; le compteur ne tourne pas quand la réserve est pleine.
  function settle(ps, t, lim = limitsOf(ps.user_id)) {
    let { actions, actions_at: at } = ps;
    if (actions < lim.max) {
      const gained = Math.floor((t - at) / lim.ms);
      if (gained > 0) { actions = Math.min(lim.max, actions + gained); at += gained * lim.ms; }
    }
    // Au-delà du maximum (récompenses de missions), la réserve est gardée mais ne se recharge plus.
    return actions >= lim.max ? { actions, at: t, next: null, max: lim.max } : { actions, at, next: at + lim.ms, max: lim.max };
  }
  // Actions offertes (missions) : elles peuvent dépasser le maximum.
  // Hilda : de l'or à chaque action rendue par le compteur. On enregistre alors la recharge (même résultat que settle) pour ne
  // payer chaque action qu'une fois. Une réserve pleine ne se recharge pas, donc ne rapporte rien.
  function collectRegen(userId, t = Date.now()) {
    const gold = relSum(relBonuses(userId), 'regenGold');
    if (!gold) return 0;
    const ps = q.state.get(userId);
    if (!ps) return 0;
    const s = settle(ps, t);
    const gained = s.actions - ps.actions;
    if (gained <= 0) return 0;
    q.setActions.run(s.actions, s.at, userId);
    grant(userId, gold * gained, 0, 'relation');
    return gold * gained;
  }
  function rewardActions(userId, n) {
    if (!n) return;
    const m = q.state.get(userId)?.exile_faction ? C.exile.rewardMultiplier ?? 1 : 1;
    const x = n * m;
    giveActions(userId, Math.floor(x) + (Math.random() < x - Math.floor(x) ? 1 : 0));
  }
  function giveActions(userId, n) {
    collectRegen(userId);
    const ps = ensurePlayer(userId);
    if (!ps || !n) return;
    const t = Date.now();
    const s = settle(ps, t);
    q.setActions.run(s.actions + n, s.actions >= s.max ? t : s.at, userId);
  }
  // Montée de niveau (appelée par grant) : actions remplies si `refill`, et autant de PV actuels que de PV max gagnés
  // (un joueur à pleine santé le reste). Renvoie le nombre d'actions rendues.
  function onLevelUp(userId, levels, refill) {
    const ps = q.state.get(userId);
    if (ps && ps.hp_pts != null && hpPerLevel()) q.setHpPts.run(ps.hp_pts + levels * hpPerLevel(), userId);
    if (!refill) return 0;
    // Patch 4.5 : la réserve n'est remplie qu'une fois toutes les levelUpRefillHours heures (fini l'enchaînement des niveaux bas).
    const every = (Number(config.player?.levelUpRefillHours) || 0) * HOUR;
    const t = Date.now();
    if (every && ctx.statOf && t - ctx.statOf(userId, 'levelup_refill_at') < every) return 0;
    const n = refillActions(userId);
    if (n && every && ctx.setStat) ctx.setStat(userId, 'levelup_refill_at', t);
    return n;
  }
  // Remplit la réserve d'actions jusqu'au maximum (une réserve déjà au-delà, par les missions, est gardée).
  function refillActions(userId) {
    collectRegen(userId);
    const ps = q.state.get(userId);
    if (!ps || ps.status === 'dead') return 0;
    const t = Date.now();
    const s = settle(ps, t);
    if (s.actions >= s.max) return 0;
    q.setActions.run(s.max, t, userId);
    return s.max - s.actions;
  }
  // Dépense 1 action. La première action de chaque tour rapporte un petit bonus de régularité.
  // combat : action Attaquer ou Défendre, la seule qui coûte des PV avec une arme mythique.
  function spend(ps, t, combat = false) {
    const s = settle(ps, t);
    if (s.actions < 1) throw new HttpError(409, 'no_actions');
    metric('actions_spent', 1);
    if (quietHour(t)) st(ps.user_id, 'night_actions');
    if (ctx.statOf && ctx.setStat) {
      const day = Math.floor((t + zoneOffset(t, C.boss.quietHours?.timezone || 'Europe/Paris')) / 86_400_000);
      if (ctx.statOf(ps.user_id, 'last_day') !== day) { ctx.setStat(ps.user_id, 'last_day', day); st(ps.user_id, 'days_played'); }
    }
    const kit = effectsOfUser(ps.user_id);
    const actionRoll = () => (process.env.TEST_ACTION_ROLL !== undefined ? Number(process.env.TEST_ACTION_ROLL) : Math.random());
    const saved = fx.sumOf(kit, 'actionSave') > 0 && actionRoll() * 100 < fx.sumOf(kit, 'actionSave');
    if (!saved) q.setActions.run(s.actions - 1, s.actions >= s.max ? t : s.at, ps.user_id);
    poisonTick(ps.user_id);
    if (combat) mythicCost(ps.user_id);
    if (hpOn()) for (const e of kit.filter((x) => x.kind === 'actionHeal')) if (actionRoll() * 100 < (Number(e.pct) || 0)) healPlayer(ps.user_id, Number(e.pts) || 1);
    const turn = Math.floor(t / TURN_MS);
    if (C.cadenceGold > 0 && ps.bonus_turn !== turn) {
      q.setBonusTurn.run(turn, ps.user_id);
      grant(ps.user_id, C.cadenceGold, 0, 'cadence');
      return C.cadenceGold;
    }
    return 0;
  }

  // ------------------------------------------------------------ Points de vie
  // Chaque joueur et chaque général a des PV max selon sa classe (palier, classes lourdes ou fragiles). Les PV se perdent en points
  // à la fin de chaque bataille où l'on a agi (plus en attaque qu'en défense, beaucoup plus en cas de défaite), se régénèrent avec le
  // temps (plus vite sur un territoire allié sans bataille, Infirmerie, Overdrive) et se soignent (action Soigner, fioles).
  // Sous certains seuils, la puissance baisse. À 0 PV, un joueur est mis hors de combat ; un général meurt (seigneurs exceptés).
  // Activation : `start` = 'season' attend la première campagne d'une nouvelle saison (meta hp_from), 'now' tout de suite.
  const HP = {
    enabled: false, start: 'season', max: { base: 30 }, sturdy: { classes: [], bonus: 0 }, frail: { classes: [], bonus: 0 },
    loss: {}, malus: [], regen: { perHour: 2, alliedPerHour: 4, overdriveFactor: 1 }, koReturnPct: 50, heal: {}, selfFactor: 0.5, healXp: 0,
    strikeDown: 3, generals: { sortieMinPct: 50, healBelowPct: 70 },
    ...(C.hp || {}),
  };
  function hpOn() {
    if (process.env.HP_ON !== undefined) return process.env.HP_ON === '1'; // tests
    if (!HP.enabled) return false;
    return (process.env.HP_START || HP.start) === 'now' || !!q.meta.get('hp_from'); // HP_START : tests
  }
  function hpMaxOf(classId) {
    let m = HP.max[tierOfClass(classId)] ?? HP.max.base ?? 30;
    if ((HP.sturdy.classes || []).includes(classId)) m += HP.sturdy.bonus || 0;
    if ((HP.frail.classes || []).includes(classId)) m += HP.frail.bonus || 0;
    return Math.max(1, m);
  }
  // PV max d'un joueur : ceux de sa classe, +perLevel par niveau de renommée, plus le bonus de soutien de Mercedes (kind hpMax).
  const hpPerLevel = () => Number(process.env.HP_PER_LEVEL ?? HP.perLevel) || 0; // HP_PER_LEVEL : tests
  const weaponHpMax = (uid) => fx.sumOf(userKitEffects(uid), 'hpMax', 'pts');
  const hpMaxPlayer = (uid, classId, rb = relBonuses(uid)) => {
    const lvl = hpPerLevel() ? renown(q.char.get(uid)?.xp || 0).level : 0;
    return hpMaxOf(classId) + lvl * hpPerLevel() + relSum(rb, 'hpMax') + weaponHpMax(uid); // arme équipée
  };
  // PV en points entiers : colonne hp_pts (vide = pleine santé), toujours lue plafonnée au maximum du moment (classe, niveau,
  // soutiens). Tous les gains et toutes les pertes sont des entiers, arrondis au-dessus.
  const hpUp = (n) => Math.max(0, Math.ceil((Number(n) || 0) - 1e-9));
  const ptsOf = (stored, max) => (stored == null ? max : Math.max(0, Math.min(max, Math.round(stored))));
  // Tombé à 0 PV : plus d'attaque tant que les PV ne sont pas remontés à `healLock` (plafonné aux PV max).
  function setHealLock(uid) { db.prepare('UPDATE player_state SET heal_lock = 1 WHERE user_id = ?').run(uid); }
  function healLockNeed(uid) {
    if (!hpOn()) return 0;
    const ps = q.state.get(uid);
    if (!ps || !ps.heal_lock) return 0;
    const h = playerHp(uid, ps);
    const need = Math.min(HP.healLock ?? 15, h ? h.max : 0);
    if (!h || h.cur >= need) { db.prepare('UPDATE player_state SET heal_lock = 0 WHERE user_id = ?').run(uid); return 0; }
    return need;
  }
  function playerHp(uid, ps = q.state.get(uid), ch = q.char.get(uid)) {
    if (!ps || !ch) return null;
    const max = hpMaxPlayer(uid, ch.class);
    const cur = ptsOf(ps.hp_pts, max);
    return { cur, max, frac: cur / max };
  }
  function genHpOf(row) {
    if (!row || !GEN.has(row.gid)) return { cur: 1, max: 1, frac: 1 };
    const max = hpMaxOf(genClass(row.gid)) + fx.sumOf([...genWeaponEffects(row.gid), ...genGearEffects(row.gid)], 'hpMax', 'pts') + selfHpMax(row); // arme du seigneur, objet, Mercedes
    const cur = ptsOf(row.hp_pts, max);
    return { cur, max, frac: cur / max };
  }
  const GRAVE_PCT = Math.min(...(HP.malus || []).map((m) => m.below), 25);
  const storePlayerHp = (uid, cur, max) => {
    const before = q.state.get(uid);
    const prevPts = before ? ptsOf(before.hp_pts, max) : cur;
    if (before && cur < prevPts) { q.setHurtAt.run(Date.now(), uid); st(uid, 'hp_lost', Math.round(prevPts - cur)); } // dégâts subis : la régénération passive attend
    q.setHpPts.run(cur >= max ? null : Math.max(0, Math.round(cur)), uid);
    if (!ctx.statOf || !ctx.setStat) return;
    if (cur > 0 && (cur / max) * 100 < GRAVE_PCT) { if (!ctx.statOf(uid, 'wound_flag')) { ctx.setStat(uid, 'wound_flag', 1); st(uid, 'hp_critical'); } }
    else if (cur >= max && ctx.statOf(uid, 'wound_flag')) { ctx.setStat(uid, 'wound_flag', 0); st(uid, 'wounds_survived'); }
  };
  const storeGenHp = (row, cur, max) => {
    const lh = cur > 0 ? selfKind(row.gid, 'lowHpHeal') : null; // Marianne : sous le seuil, elle récupère aussitôt des PV
    if (lh) { const before = ptsOf(row.hp_pts, max); const lim = (max * (lh.below || 25)) / 100; if (before >= lim && cur < lim) cur = Math.min(max, cur + lh.value); }
    const v = cur >= max ? null : Math.max(0, Math.round(cur));
    q.setGenHpPts.run(v, row.gid);
    row.hp_pts = v;
  };
  const hpPct = (h) => Math.ceil(h.frac * 100);
  // Malus de puissance selon les PV restants (le seuil le plus bas atteint l'emporte).
  function hpMalusRaw(frac) {
    if (!hpOn()) return 0;
    if (HP.powerFloor != null) return Math.max(0, Math.min(1, 1 - frac)) * (1 - HP.powerFloor) * 100; // puissance x (plancher + (1 - plancher) x PV%)
    const pct = frac * 100;
    return [...HP.malus].sort((a, b) => a.below - b.below).find((m) => pct < m.below)?.pct || 0;
  }
  const hpMalus = (frac) => Math.round(hpMalusRaw(frac));
  const hpMult = (frac) => 1 - hpMalusRaw(frac) / 100;
  const healOf = (classId) => Number(HP.heal[classId]) || 0;
  function hpLoss(side, success, decisive) {
    const L = HP.loss;
    const won = (side === 'attack') === success;
    if (!won) return (side === 'attack' ? L.attackLoss : L.defenseLoss) || 0;
    if (decisive) return (side === 'attack' ? L.attackDecisive : L.defenseDecisive) || 0;
    return (side === 'attack' ? L.attackWin : L.defenseWin) || 0;
  }
  function hpOfPlayer(userId) {
    const ps = q.state.get(userId);
    const ch = q.char.get(userId);
    const h = playerHp(userId, ps, ch);
    if (!h) return null;
    return { frac: h.frac, max: h.max, hp: h.cur, pct: hpPct(h), malus: hpMalus(h.frac) };
  }
  // Retire des PV à un joueur ; à 0, il est mis hors de combat. Renvoie true s'il tombe.
  // Bouclier sacré : consommé pour éviter une mise hors de combat, le joueur reste à 1 PV.
  function shieldSave(uid, max) {
    if (!ctx.statOf || !ctx.setStat || !ctx.statOf(uid, 'item_shield')) return false;
    ctx.setStat(uid, 'item_shield', 0);
    storePlayerHp(uid, 1, max);
    notify(uid, 'shield_saved', {});
    return true;
  }
  // Rodrigue (Dévouement) : une fois toutes les `value` heures, un coup fatal laisse le joueur à 1 PV.
  const lastStandReady = (uid, t = Date.now()) => { const d = typeof uid === 'number' ? relBonuses(uid).find((b) => b.kind === 'lastStand') : null; return d && ctx.statOf && t >= (ctx.statOf(uid, 'last_stand_at') || 0) + d.value * 3_600_000 ? d : null; };
  function lastStand(uid, max, t = Date.now()) {
    if (!ctx.setStat || !lastStandReady(uid, t)) return false;
    ctx.setStat(uid, 'last_stand_at', t);
    storePlayerHp(uid, 1, max);
    notify(uid, 'last_stand', {});
    return true;
  }
  const saveFromKo = (uid, max, t) => shieldSave(uid, max) || lastStand(uid, max, t);
  const koSaved = (uid) => !!(ctx.statOf && ctx.statOf(uid, 'item_shield')) || !!lastStandReady(uid);
  // Soutiens qui jouent sur l'usure : Holst (défenseurs alliés, PV perdus en moins), Catherine (ennemis vaincus, PV perdus en plus).
  function relWearFx(uid, side) {
    const rb = relBonuses(uid);
    const out = [];
    const guard = relSum(rb, 'allyGuard');
    if (guard && side === 'defense') out.push({ kind: 'relGuard', pts: guard });
    const tb = relSum(rb, 'thunderbrand');
    if (tb) out.push({ kind: 'relWound', pts: tb });
    return out;
  }
  // Poison : PSN.perAction PV par action dépensée. Une mise hors de combat attend la fin de la requête (flushPoison, dans reply),
  // pour ne pas renvoyer le joueur à sa capitale au milieu de son action.
  const PSN = () => ({ perAction: 2, generalCurePct: 25, ...(HP.poison || {}) });
  const poisonPending = new Set();
  function poisonTick(uid) {
    if (!hpOn()) return;
    const ps = q.state.get(uid);
    if (!ps || !ps.poisoned || ps.status === 'dead') return;
    const h = playerHp(uid, ps);
    if (!h) return;
    const dmg = lessDamage(uid, PSN().perAction);
    if (h.cur - dmg > 0) { storePlayerHp(uid, h.cur - dmg, h.max); return; }
    storePlayerHp(uid, 1, h.max);
    poisonPending.add(uid);
  }
  function flushPoison(t) {
    for (const uid of poisonPending) {
      poisonPending.delete(uid);
      const ps = q.state.get(uid);
      if (!ps || !ps.poisoned || ps.status === 'dead') continue;
      if (hurtPlayer(uid, 1, t)) notify(uid, 'poison_ko', {});
    }
  }
  // Poison des généraux : à chacune de leurs actions, PSN.generalCurePct % de chances d'en guérir, sinon PSN.perAction PV perdus.
  const poisonRoll = () => (process.env.TEST_POISON_ROLL !== undefined ? Number(process.env.TEST_POISON_ROLL) : Math.random());
  function genPoisonTick(row, t) {
    if (!row.poisoned || !hpOn()) return true;
    if (poisonRoll() * 100 < PSN().generalCurePct) { q.setGenPoison.run(null, row.gid); row.poisoned = null; journal('general_cured', { general: row.gid, faction: row.faction || null, territory: row.territory }, t); return true; }
    const h = genHpOf(row);
    const left = h.cur - PSN().perAction;
    if (left > 0) { storeGenHp(row, left, h.max); return true; }
    if (isLord(row) || row.gid === CH.lord || row.gid === CH.immaculate || selfLastStand(row, t)) { storeGenHp(row, 1, h.max); return true; }
    storeGenHp(row, 0, h.max);
    killGeneral(row, row.poisoned, row.territory, t, true);
    return false;
  }
  // ------------------------------------------------------------ Le Démon cendré
  // Quand une faction domine trop la carte (aboveAvgPct % de territoires de plus que la moyenne des factions à capitale, ou plus de
  // la moitié de la carte), le Démon cendré la traque toutes les `everyHours` heures :
  // - s'il trouve une bataille en cours où elle combat, il s'y engage contre elle : son camp gagne à coup sûr, et il frappe aussitôt
  //   chaque joueur de cette faction présent (Strike down! qui ne rate jamais : ni Fumigène, ni Miroir, ni robustesse) ;
  // - sinon il fond sur le territoire où ses joueurs sont les plus nombreux : il les frappe, puis ceux encore là au bout de
  //   `raidMinutes` minutes sont frappés de nouveau et marqués du Temps figé (Pulsation divine) : réserve d'actions vidée,
  //   `markPowerPct` % de puissance en moins et Hémorragie (soins reçus réduits de `markHealPct` %) pendant `markHours` heures. On ne peut pas le battre.
  const AD = () => ({ everyHours: 3, aboveAvgPct: 50, raidMinutes: 30, strikeHp: 18, markHours: 6, markPowerPct: 50, markHealPct: 50, whip: true, class: 'mercenary',
    avatar: 'assets/characters/those_who_slither_in_the_dark/ashen_demon.webp', ...(C.ashenDemon || {}) });
  const ashenOff = () => process.env.TEST_NO_ASHEN === '1' || AD().enabled === false;
  function ashenState() { try { return JSON.parse(q.meta.get('ashen')?.value || 'null') || {}; } catch { return {}; } }
  const setAshen = (s) => q.setMeta.run('ashen', JSON.stringify(s));
  function ashenPrey(ws = warState()) {
    if (ws.dominant) return ws.dominant;
    const s = [...ws.held].sort((a, b) => b[1] - a[1]);
    if (!s.length || !ws.avg) return null;
    return s[0][1] >= ws.avg * (1 + AD().aboveAvgPct / 100) && (s.length < 2 || s[0][1] > s[1][1]) ? s[0][0] : null;
  }
  const ashenMarkUntil = (uid, t = Date.now()) => { if (typeof uid !== 'number' || !ctx.statOf) return 0; const u = ctx.statOf(uid, 'ashen_mark_until'); return u > t ? u : 0; };
  const ashenPowerMult = (uid) => (ashenMarkUntil(uid) ? 1 - AD().markPowerPct / 100 : 1);
  const ashenAnimFace = () => ({ pseudo: 'Ashen Demon', avatar: AD().avatar, faction: null, general: true, ashen: true }); // il combat seul, sans bannière
  // Frappe du Démon : ne rate jamais.
  function ashenStrike(uid, territory, t, mark = false) {
    const ps = q.state.get(uid);
    const ch = q.char.get(uid);
    if (!ps || !ch || ps.status === 'dead') return null;
    let hp = 0;
    let ko = false;
    if (hpOn()) {
      // Emblème de Flammes : ni Bouclier sacré ni Dernier rempart ne retiennent sa frappe.
      const h = playerHp(uid, ps, ch);
      const dmg = hpUp(AD().strikeHp);
      hp = Math.min(h.cur, dmg);
      ko = h.cur - dmg <= 0;
      if (!ko) storePlayerHp(uid, h.cur - dmg, h.max);
      else { storePlayerHp(uid, 0, h.max); woundPlayer(uid, 1, 0, t, true); }
    }
    if (mark && ctx.setStat) {
      ctx.setStat(uid, 'ashen_mark_until', t + AD().markHours * HOUR);
      if (q.state.get(uid)?.status !== 'dead') q.setActions.run(0, t, uid);
    }
    notify(uid, mark ? 'ashen_marked' : 'ashen_struck', { hp, territory, ko, hours: AD().markHours });
    q.addStrikeAnim.run(uid, JSON.stringify({ attacker: ashenAnimFace(), victim: { pseudo: ch.pseudo, avatar: ch.avatar, faction: effFaction(uid) }, hp, crit: false, ko, territory, hits: 1, poisoned: false, weapon: null }), t);
    return { hp, ko };
  }
  const preyHere = (territory, prey) => q.playersHereAny.all(territory).filter((r) => effFaction(r.user_id) === prey && !isExile(r.user_id));
  function ashenWhip(origin, prey, t) {
    if (!AD().whip) return null;
    const cands = [];
    for (const n of neighbors(origin)) for (const r of preyHere(n, prey)) cands.push({ r, n, frac: hpOn() ? playerHp(r.user_id)?.frac ?? 1 : 1 });
    if (!cands.length) return null;
    cands.sort((a, b) => a.frac - b.frac);
    const { r, n } = cands[0];
    ashenStrike(r.user_id, n, t);
    journal('ashen_whip', { pseudo: r.pseudo, territory: n, faction: prey }, t);
    return r.user_id;
  }
  function ashenTick(t) {
    if (ashenOff() || phase(t) !== 'open') return;
    const s = ashenState();
    const every = process.env.ASHEN_MS !== undefined ? Number(process.env.ASHEN_MS) : AD().everyHours * HOUR;
    if (s.raid && s.raid.until <= t) {
      const hit = preyHere(s.raid.territory, s.raid.faction);
      for (const r of hit) ashenStrike(r.user_id, s.raid.territory, t, true);
      journal('ashen_mark', { territory: s.raid.territory, faction: s.raid.faction, n: hit.length }, t);
      const wasRevenge = !!s.raid.revenge;
      delete s.raid;
      if (!wasRevenge) s.nextAt = t + every; // la traque suivante attend un cycle complet (un raid de vengeance ne la décale pas)
      setAshen(s);
      return;
    }
    if (s.raid) return;
    if (s.revenge) { // Jeralt abattu : son enfant vient venger son père, en plus de ses traques habituelles
      const prey = s.revenge;
      delete s.revenge;
      journal('ashen_revenge', { faction: prey }, t);
      ashenHunt(s, prey, t, true);
      setAshen(s);
      return;
    }
    if (!every) return;
    if (!s.nextAt) { s.nextAt = t + every; setAshen(s); return; }
    if (t < s.nextAt) return;
    s.nextAt = t + every;
    const prey = ashenPrey();
    if (!prey) { setAshen(s); return; }
    ashenHunt(s, prey, t);
    setAshen(s);
  }
  // Traque du Démon cendré contre une faction : dans sa bataille la plus fournie, sinon là où ses joueurs sont les plus nombreux.
  function ashenHunt(s, prey, t, revenge = false) {
    // 1) Une bataille en cours contre la faction traquée, là où le plus de ses joueurs se battent.
    let best = null;
    for (const b of q.openBattles.all()) {
      if (b.ashen || b.ends_at <= t || (b.attacker !== prey && b.defender !== prey)) continue;
      const n = preyHere(b.territory, prey).length;
      if (n && (!best || n > best.n)) best = { b, n };
    }
    if (best) {
      q.setBattleAshen.run(prey, best.b.id);
      const hit = preyHere(best.b.territory, prey);
      for (const r of hit) ashenStrike(r.user_id, best.b.territory, t);
      journal('ashen_join', { territory: best.b.territory, faction: prey, n: hit.length }, t);
      ashenWhip(best.b.territory, prey, t);
      levelCache = null;
      setAshen(s);
      return;
    }
    // 2) Sinon, le territoire où ses joueurs sont les plus nombreux (hors bataille).
    const counts = new Map();
    for (const r of q.alivePlayers.all()) if (r.faction === prey && r.territory && !q.openBattle.get(r.territory)) counts.set(r.territory, (counts.get(r.territory) || 0) + 1);
    const spot = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!spot) { setAshen(s); return; }
    const hit = preyHere(spot, prey);
    if (!hit.length) { setAshen(s); return; }
    s.raid = { territory: spot, faction: prey, since: t, until: t + gameMs(AD().raidMinutes), ...(revenge ? { revenge: true } : {}) };
    for (const r of hit) ashenStrike(r.user_id, spot, t);
    journal('ashen_raid', { territory: spot, faction: prey, n: hit.length }, t);
    ashenWhip(spot, prey, t);
    for (const r of hit) notify(r.user_id, 'ashen_hunt', { territory: spot, minutes: AD().raidMinutes });
    setAshen(s);
  }
  function hurtPlayer(uid, pts, t) {
    const ps = q.state.get(uid);
    const ch = q.char.get(uid);
    pts = hpUp(pts);
    if (!ps || !ch || ps.status === 'dead' || !(pts > 0)) return false;
    const h = playerHp(uid, ps, ch);
    if (h.cur - pts > 0) { storePlayerHp(uid, h.cur - pts, h.max); return false; }
    if (saveFromKo(uid, h.max, t)) return false;
    storePlayerHp(uid, 0, h.max);
    woundPlayer(uid, 1, 0, t, true);
    return true;
  }
  function healPlayer(uid, pts) {
    const ps = q.state.get(uid);
    const ch = q.char.get(uid);
    if (!ps || !ch) return 0;
    const h = playerHp(uid, ps, ch);
    if (pts > 0) pts += healBoostOf(uid); // Parchemin de Talos, Caducée
    if (pts > 0 && ashenMarkUntil(uid)) pts *= 1 - AD().markHealPct / 100; // Hémorragie (Démon cendré)
    const after = Math.min(h.max, h.cur + hpUp(pts));
    storePlayerHp(uid, after, h.max);
    return after - h.cur;
  }
  // Patch 4.5 : un général (hors seigneurs) ne peut être soigné que generals.maxHeals fois par campagne, toutes sources confondues.
  const genHealKey = (gid) => `genheal_${currentCampaign().id}_${gid}`;
  const genHealCapped = (row) => !(isLord(row) || row.gid === CH.lord || row.gid === CH.immaculate);
  function genHealsLeft(row) {
    const max = Number(HP.generals.maxHeals) || 0;
    if (!max || !genHealCapped(row)) return Infinity;
    return Math.max(0, max - Number(q.meta.get(genHealKey(row.gid))?.value || 0));
  }
  function healGeneral(row, pts) {
    if (genHealsLeft(row) <= 0) return 0;
    const h = genHpOf(row);
    pts *= 1 + (selfKind(row.gid, 'healReceived')?.value || 0) / 100; // Raphael
    const after = Math.min(h.max, h.cur + hpUp(pts));
    storeGenHp(row, after, h.max);
    if (after > h.cur && Number(HP.generals.maxHeals) && genHealCapped(row)) q.setMeta.run(genHealKey(row.gid), String(Number(q.meta.get(genHealKey(row.gid))?.value || 0) + 1));
    return after - h.cur;
  }
  // Effets de classe sur les PV (combattants qui ont agi dans la bataille, joueurs et généraux) :
  // hpDodge (chance de ne rien perdre), hpGuard (les alliés du même côté perdent moins, le plus fort compte),
  // hpWound (les ennemis vaincus perdent plus, le plus fort compte), hpOnWin et hpDrain (PV regagnés après une victoire).
  const hpRoll = () => (process.env.TEST_HP_ROLL !== undefined ? Number(process.env.TEST_HP_ROLL) : Math.random());
  function wearParts(b) {
    const parts = [];
    const ws = warState();
    for (const side of ['attack', 'defense']) for (const { user_id: uid } of q.sideActors.all(b.id, side)) parts.push({ id: uid, side, eff: [...effectsOfUser(uid), ...relWearFx(uid, side)], desp: isExile(uid) ? 0 : despPct(effFaction(uid), ws) });
    for (const c of q.generalContribs.all(b.id)) if (GEN.has(c.gid)) parts.push({ id: `g:${c.gid}`, side: c.side, eff: [...genEffects(c.gid), ...selfWearFx(c.gid, c.side)], desp: despPct(q.general.get(c.gid)?.faction, ws) });
    return parts;
  }
  // PV perdus par le vainqueur selon ses chances de victoire (hp.winOdds : points [chances, multiplicateur], interpolés) :
  // gagner avec peu de chances coûte cher, une victoire nette presque rien.
  function oddsFactor(p) {
    const pts = (HP.winOdds?.points || [[0.1, 2.5], [0.3, 1.75], [0.5, 1], [0.7, 0.75], [0.9, 0.5]]).slice().sort((a, b) => a[0] - b[0]);
    if (p <= pts[0][0]) return pts[0][1];
    if (p >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
    for (let i = 1; i < pts.length; i += 1) {
      const [x0, y0] = pts[i - 1]; const [x1, y1] = pts[i];
      if (p <= x1) return y0 + (y1 - y0) * ((p - x0) / (x1 - x0));
    }
    return 1;
  }
  function wearOf(part, parts, success, decisive, chance = null) {
    const won = (part.side === 'attack') === success;
    const best = (list, kind, field) => Math.max(0, ...list.flatMap((x) => x.eff.filter((e) => e.kind === kind).map((e) => Number(e[field]) || 0)));
    const mates = parts.filter((x) => x.side === part.side);
    const foes = parts.filter((x) => x.side !== part.side);
    let base = hpLoss(part.side, success, decisive);
    if (won && chance != null && process.env.TEST_NO_ODDS !== '1') base = hpUp(base * oddsFactor(part.side === 'attack' ? chance : 1 - chance)); // chances du vainqueur
    let loss = base - best(mates, 'hpGuard', 'pts') - best(mates, 'relGuard', 'pts') + (won ? 0 : best(foes, 'hpWound', 'pts') + best(foes, 'relWound', 'pts'));
    if (!won && part.desp) loss -= CBD.hpLessLoss; // Force du désespoir
    loss += best(foes, 'hpCut', 'pts'); // dague : les ennemis perdent des PV en plus, quelle que soit l'issue
    if (part.side === 'attack' && typeof part.id === 'number') loss += fatigueOf(part.id, Date.now(), 1); // fatigue (la bataille en cours compte)
    const dodge = best([part], 'hpDodge', 'pct');
    if (dodge && hpRoll() * 100 < dodge) loss = 0;
    let gain = 0;
    if (won) {
      gain += part.eff.filter((e) => e.kind === 'hpOnWin').reduce((n, e) => n + (Number(e.pts) || 0), 0);
      for (const e of part.eff.filter((x) => x.kind === 'hpDrain')) gain += Math.min(Number(e.max) || Infinity, (Number(e.perEnemy) || 0) * foes.length);
    }
    gain += fx.sumOf(part.eff, 'hpAfterBattle', 'pts') + best(mates, 'allyHealAfter', 'pts');
    const dg = typeof part.id === 'number' ? dayGuard(part.id) : isGenId(part.id) ? selfDayGuard(String(part.id).slice(2)) : 0; // Constance le jour
    if (dg && loss > 0) loss *= 1 - dg / 100;
    return { loss: Math.max(0, loss), gain };
  }
  // Usure de tous les combattants d'une bataille (joueurs et généraux), tirée une seule fois (l'esquive est aléatoire).
  function computeWear(b, success, decisive, chance) {
    const parts = wearParts(b);
    const W = new Map(parts.map((p) => [p.id, { ...wearOf(p, parts, success, decisive, chance), side: p.side }]));
    // Nosferatu : rend une part des PV perdus par le camp adverse, au prorata de sa puissance dans son camp.
    for (const p of parts) {
      const pct = fx.sumOf(p.eff, 'lifesteal');
      if (!pct || typeof p.id !== 'number') continue;
      const mine = q.topSide.all(b.id, p.side);
      const total = mine.reduce((a, r) => a + (r.p || 0), 0);
      const share = total ? (mine.find((r) => r.user_id === p.id)?.p || 0) / total : 0;
      const dealt = [...W.values()].filter((w) => w.side !== p.side).reduce((a, w) => a + hpUp(w.loss), 0) * share;
      W.get(p.id).gain += hpUp(dealt * pct / 100);
    }
    return W;
  }
  // Tomberait-il à 0 PV avec cette usure ? (Bouclier sacré : non.)
  function wouldFall(id, w) {
    if (typeof id === 'number') {
      const h = playerHp(id);
      if (!h) return false;
      if (h.cur - hpUp(w.loss) > 0) return false;
      return !koSaved(id);
    }
    const g = q.general.get(String(id).slice(2));
    if (!g || g.status !== 'alive') return true;
    if (isLord(g) || g.gid === CH.lord || g.gid === CH.immaculate || selfLastStandReady(g)) return false; // ils restent à 1 PV (Rodrigue aussi)
    return genHpOf(g).cur - hpUp(w.loss) <= 0;
  }
  // Usure d'une bataille pour les joueurs qui y ont agi. Renvoie ceux qui sont tombés à 0 PV (déjà mis hors de combat).
  // Un attaquant vainqueur qui tombe n'est pas mis hors de combat : il reste à 1 PV et doit se replier.
  function battleWear(b, success, decisive, t, wear = null) {
    const ko = new Set();
    if (!hpOn()) return ko;
    const W = wear || computeWear(b, success, decisive, null);
    for (const [id, w] of W) {
      if (typeof id !== 'number') continue;
      if (success && w.side === 'attack') {
        const h = playerHp(id);
        if (h && h.cur - hpUp(w.loss) <= 0 && !koSaved(id)) {
          storePlayerHp(id, 1, h.max);
          setHealLock(id);
          forceRetreat([id], b.attacker, C.revive.attackerMultiplier ?? 1, [], t);
          notify(id, 'fell_after_win', { territory: b.territory });
          continue;
        }
      }
      if (hurtPlayer(id, w.loss, t)) ko.add(id);
      else if (w.gain) healPlayer(id, w.gain);
    }
    return ko;
  }
  // Usure des généraux encore debout après la bataille. À 0 PV, un général meurt d'épuisement, sauf les seigneurs (et l'Immaculée),
  // qui restent à 1 PV.
  function generalsWear(b, success, decisive, t, wear = null) {
    if (!hpOn()) return;
    const parts = wearParts(b);
    const W = wear || computeWear(b, success, decisive, null);
    for (const c of q.generalContribs.all(b.id)) {
      const row = q.general.get(c.gid);
      if (!row || row.status !== 'alive' || !GEN.has(row.gid)) continue;
      const h = genHpOf(row);
      if (fellBack.has(row.gid)) continue; // replié et soigné après un renfort perdu
      const w = W.get(`g:${c.gid}`) || wearOf(parts.find((x) => x.id === `g:${c.gid}`) || { id: `g:${c.gid}`, side: c.side, eff: [] }, parts, success, decisive);
      const left = h.cur - hpUp(w.loss);
      const pend = pendingRetreat.get(row.gid);
      if (pend) {
        pendingRetreat.delete(row.gid);
        if (left > 0) { storeGenHp(row, left, h.max); retreatGeneral(row, b, pend.foes, pend.winner, t); }
        else { storeGenHp(row, 1, h.max); defeatGeneral(row, pend.foes, pend.winner, b, t); }
        continue;
      }
      if (left > 0) { storeGenHp(row, Math.min(h.max, left + hpUp(w.gain)), h.max); continue; }
      if (isLord(row) || row.gid === CH.lord || row.gid === CH.immaculate || selfLastStand(row, t)) { storeGenHp(row, 1, h.max); continue; } // Rodrigue
      storeGenHp(row, 0, h.max);
      killGeneral(row, c.side === 'attack' ? b.defender : b.attacker, row.territory, t, true);
    }
    // Vaincus présents sans avoir combattu (territoire conquis) : repli sans usure.
    for (const [gid, pend] of pendingRetreat) { const row = q.general.get(gid); if (row && row.status === 'alive') retreatGeneral(row, b, pend.foes, pend.winner, t); }
    pendingRetreat.clear();
    // Les généraux vainqueurs frappent un ennemi en repli (Strike down!).
    generalStrikes(b, success, t);
  }
  // Régénération, à chaque heure pleine et en points entiers : plus rapide sur un territoire allié sans bataille, plus encore
  // avec une Infirmerie, le soin passif d'un Évêque ou le soutien de Flayn, doublée pendant l'Overdrive.
  // Soin passif (effet « healAura » de l'Évêque, hérité par ses classes suivantes) : PV par heure pour les alliés
  // de son territoire et des territoires voisins, jusqu'à deux cases avec l'effet « reach » (Gremory).
  // Plusieurs soigneurs ne se cumulent pas : le meilleur soin compte. Clé « faction|territoire » → PV par heure.
  function passiveHeals() {
    const out = new Map();
    const spread = (faction, from, eff) => {
      const pts = Math.max(0, ...eff.filter((e) => e.kind === 'healAura').map((e) => Number(e.pts) || 0));
      if (!pts || !from || !faction) return;
      const base = Math.max(0, ...eff.filter((e) => e.kind === 'healAura').map((e) => (e.range === 'territory' ? 0 : 1)));
      const reach = Math.max(base, ...eff.filter((e) => e.kind === 'reach').map((e) => Number(e.distance) || 0));
      let ring = [from];
      const seen = new Set(ring);
      for (let d = 0; d < reach; d += 1) {
        const next = [];
        for (const id of ring) for (const n of neighbors(id)) if (!seen.has(n)) { seen.add(n); next.push(n); }
        ring = next;
      }
      for (const id of seen) out.set(`${faction}|${id}`, Math.max(out.get(`${faction}|${id}`) || 0, pts));
    };
    for (const p of q.healers.all()) spread(p.faction, p.territory, effectsOfRow(p));
    for (const g of q.generals.all()) if (g.status === 'alive' && g.territory && GEN.has(g.gid)) spread(g.faction, g.territory, fx.effectsOfPath(genPath(g.gid)));
    return out;
  }
  function hpTick(t) {
    if (!hpOn()) return;
    const HOUR = 3_600_000;
    const last = Number(q.meta.get('hp_tick')?.value || 0);
    if (!last) { q.setMeta.run('hp_tick', String(t)); return; }
    const hours = Math.floor((t - last) / HOUR);
    if (hours < 1) return;
    q.setMeta.run('hp_tick', String(hours > 12 ? t : last + hours * HOUR)); // au plus 12 heures rattrapées d'un coup
    const h = Math.min(12, hours);
    const owners = ownersMap();
    const fighting = new Set(q.openBattles.all().map((b) => b.territory));
    const od = overdriveOn(t) ? HP.regen.overdriveFactor || 1 : 1;
    const passive = passiveHeals();
    const rate = (f, at) => {
      const o = owners.get(at) ?? null;
      const allied = !!at && !!f && !fighting.has(at) && (o === f || guardians[f] === o);
      return ((allied ? (HP.regen.alliedPerHour || 0) + buildEffect(at, 'hpRegen') : HP.regen.perHour || 0) + (passive.get(`${f}|${at}`) || 0)) * od;
    };
    // Joueurs : la régénération passive de base est lente (regen.player : amount PV toutes les everyHours heures, sans dégâts subis
    // depuis quietHours heures) ; l'Infirmerie, le soin passif des Évêques et Flayn restent horaires.
    const RP = { amount: 1, everyHours: 24, quietHours: 24, ...(HP.regen.player || {}) };
    const bonusRate = (f, at) => {
      const o = owners.get(at) ?? null;
      const allied = !!at && !!f && !fighting.has(at) && (o === f || guardians[f] === o);
      return ((allied ? buildEffect(at, 'hpRegen') : 0) + (passive.get(`${f}|${at}`) || 0)) * od;
    };
    for (const p of q.hpPlayers.all()) {
      const flayn = (relSum(relBonuses(p.user_id), 'hpRegenHour') + fx.sumOf(userKitEffects(p.user_id), 'hpRegenHour', 'pts')) * od; // Flayn, arme, objet
      const hh = playerHp(p.user_id);
      if (!hh) continue;
      let gain = (bonusRate(p.faction, p.territory) + flayn) * h;
      const anchor = Math.max(p.hp_hurt_at || 0, p.hp_regen_at || 0);
      if (!anchor) q.setRegenAt.run(t, p.user_id);
      else if (t - (p.hp_hurt_at || 0) >= RP.quietHours * HOUR && t - (p.hp_regen_at || 0) >= RP.everyHours * HOUR) { gain += RP.amount * od; q.setRegenAt.run(t, p.user_id); }
      if (gain > 0 && ashenMarkUntil(p.user_id)) gain *= 1 - AD().markHealPct / 100; // Hémorragie
      if (gain > 0) storePlayerHp(p.user_id, Math.min(hh.max, hh.cur + hpUp(gain)), hh.max);
    }
    // Généraux : la régénération passive n'a lieu qu'une fois toutes les `generals.regenEveryHours` heures, pour `generals.regenHours`
    // heures de récupération (par défaut : une heure de régénération par jour). Ce sont les joueurs qui soignent les généraux.
    const GR = { regenEveryHours: 24, regenHours: 1, ...(HP.generals || {}) };
    const lastG = Number(q.meta.get('gen_regen_at')?.value || 0);
    if (!lastG) q.setMeta.run('gen_regen_at', String(t));
    else if (t - lastG >= GR.regenEveryHours * HOUR) {
      q.setMeta.run('gen_regen_at', String(t));
      for (const g of q.generals.all()) {
        if (g.status !== 'alive' || !g.territory || !GEN.has(g.gid) || g.hp_pts == null) continue;
        const gh = genHpOf(g);
        const wr = fx.sumOf(genWeaponEffects(g.gid), 'hpRegenHour', 'pts') * od; // Épée de Seiros
        storeGenHp(g, Math.min(gh.max, gh.cur + hpUp((rate(g.faction, g.territory) + wr + selfRegen(g, gh.max) * od) * GR.regenHours)), gh.max); // Flayn, Linhardt
      }
    }
  }
  function hpPayload(userId, ps, ch, t) {
    if (!hpOn()) return null;
    const h = hpOfPlayer(userId);
    if (!h) return null;
    return { ...h, heal: bestStaffHeal(userId), selfHeal: 0, poisoned: !!ps?.poisoned, fatigue: fatiguePayload(userId, t) };
  }

  // Poids de la renommée : renownPower par niveau jusqu'au niveau renownSoftCap, puis renownPowerAfter (rendements décroissants).
  const renownMult = (level) => 1 + Math.min(level, C.renownSoftCap ?? Infinity) * C.renownPower + Math.max(0, level - (C.renownSoftCap ?? Infinity)) * (C.renownPowerAfter ?? C.renownPower);
  // Force d'une action de combat : dépend du rang de la classe et de la renommée du joueur.
  function power(ch) {
    const tier = config.classes.find((c) => c.id === ch.class)?.tier;
    return (C.tierPower[tier] ?? 1) * renownMult(renown(ch.xp).level) * (ch.home && ch.home !== ch.faction ? 1 : powerBonus(ch.faction));
  }
  // Force du petit nombre : une faction moins nombreuse que la moyenne des autres frappe plus fort, dans la même proportion (plafonnée).
  // Résistance (toutes les factions jouables) : moins de joueurs actifs que la faction la plus peuplée = actions de combat plus fortes,
  // pour compenser le nombre d'actions en moins : 1 + share × (le plus gros effectif ÷ le mien - 1), au plus max.
  // Joueurs actifs : connectés depuis `activeDays` jours. Recalculé toutes les 10 s.
  let udCache = null;
  function underdogMult(faction) {
    const U = { share: 0.75, max: 3, activeDays: 3, ...(C.underdog || {}) };
    if (!U.share || !PLAYABLE.has(faction) || process.env.TEST_NO_UNDERDOG === '1') return 1; // TEST_NO_UNDERDOG : tests isolés
    if (!udCache || Date.now() - udCache.at > 10_000) {
      const since = Date.now() - U.activeDays * 86_400_000;
      const n = new Map();
      for (const r of q.charLevels.all()) if (Date.parse(r.last_login_at || 0) >= since) n.set(r.faction, (n.get(r.faction) || 0) + 1);
      udCache = { at: Date.now(), n };
    }
    const mine = udCache.n.get(faction) || 0;
    const top = Math.max(0, ...[...PLAYABLE].map((f) => udCache.n.get(f) || 0));
    if (!mine || mine >= top) return 1;
    return Math.min(U.max, 1 + U.share * (top / mine - 1));
  }
  const baseBonus = (faction) => Math.max(underdogMult(faction), outnumberedPerk(faction));
  // Puissance d'une faction : Résistance (ou Force du petit nombre) × Revanche × Hégémonie, plafonnée à revanche.totalMax.
  function powerBonus(faction) {
    const H = history();
    return Math.min(REV().totalMax, baseBonus(faction) * (H.power.get(faction) || 1) * (1 - (H.hegemon === faction ? H.malus : 0)));
  }
  // Revanche et Hégémonie : selon les points cumulés de toutes les campagnes (faction_points).
  // gap = points du meilleur ÷ mes points − 1 (mes points comptés au moins floorPct % du meilleur).
  // Revanche (factions derrière) : puissance ×(1 + powerShare × gap) jusqu'à powerMax, et points de fin de campagne +pointsShare × gap jusqu'à pointsMax.
  // Hégémonie (la faction en tête, avec au moins leadPct % d'avance sur la deuxième) : -hegemonyShare × son avance de puissance, jusqu'à hegemonyMax.
  const REV = () => ({ powerShare: 0.5, powerMax: 2, pointsShare: 0.5, pointsMax: 0.5, floorPct: 10, leadPct: 5, hegemonyShare: 1, hegemonyMax: 0.25, totalMax: 4, ...(C.revanche || {}) });
  let histCache = null;
  function history() {
    if (histCache && Date.now() - histCache.at < 10_000) return histCache;
    const K = REV();
    const pts = new Map(q.points.all().map((r) => [r.faction, r.points]));
    const fs = [...PLAYABLE];
    const best = Math.max(0, ...fs.map((f) => pts.get(f) || 0));
    const power = new Map();
    const points = new Map();
    if (best > 0 && process.env.TEST_NO_REVANCHE !== '1') {
      for (const f of fs) {
        const gap = best / Math.max(pts.get(f) || 0, (best * K.floorPct) / 100) - 1;
        if (gap <= 0) continue;
        power.set(f, Math.min(K.powerMax, 1 + K.powerShare * gap));
        points.set(f, Math.min(K.pointsMax, K.pointsShare * gap));
      }
    }
    const ranked = fs.map((f) => [f, pts.get(f) || 0]).sort((a, b) => b[1] - a[1]);
    const lead = ranked.length > 1 && ranked[1][1] > 0 ? ranked[0][1] / ranked[1][1] - 1 : 0;
    const hegemon = best > 0 && lead * 100 >= K.leadPct && process.env.TEST_NO_REVANCHE !== '1' ? ranked[0][0] : null;
    const leader = best > 0 && process.env.TEST_NO_REVANCHE !== '1' ? ranked[0][0] : null;
    histCache = { at: Date.now(), pts, power, points, hegemon, leader, malus: hegemon ? Math.min(K.hegemonyMax, K.hegemonyShare * lead) : 0 };
    return histCache;
  }
  function outnumberedPerk(faction) {
    const max = perks(faction).outnumberedMax;
    if (!max) return 1;
    const counts = new Map(q.aliveByFaction.all().map((r) => [r.faction, r.n]));
    const mine = counts.get(faction) || 1;
    const others = [...counts].filter(([f]) => f !== faction && PLAYABLE.has(f)).map(([, n]) => n);
    if (!others.length) return 1;
    const avg = others.reduce((a, b) => a + b, 0) / others.length;
    return Math.min(max, Math.max(1, avg / mine));
  }
  // Expérience qu'il a fallu pour atteindre le niveau de renommée n.
  function xpForLevel(n) {
    let need = P.renownBaseXp;
    for (let i = 1; i < n; i += 1) need = Math.round(need * P.renownGrowth);
    return need;
  }

  // ------------------------------------------------------------ Généraux
  // Chaque général a une seule vie par campagne. Il se tient sur son territoire d'origine, le défend coûte que coûte quand on l'attaque,
  // et, une fois un premier territoire conquis sur la carte, peut partir en sortie contre un territoire ennemi voisin.
  // Un général battu meurt ou, si les vainqueurs le décident et que sa fiche l'autorise, est épargné une seule fois et rejoint leur faction.
  const tierOfClass = (id) => config.classes.find((c) => c.id === id)?.tier;
  // TEST_NO_GENERALS : désactive les généraux (tests qui isolent les autres règles).
  const GENERALS_ON = process.env.TEST_NO_GENERALS === undefined;
  const genRand = () => (process.env.TEST_GEN_ROLL !== undefined ? Number(process.env.TEST_GEN_ROLL) : Math.random());
  const GEN_ATTACK_CHANCE = process.env.GEN_ATTACK_CHANCE !== undefined ? Number(process.env.GEN_ATTACK_CHANCE) : G.attackChance;
  // Renommée médiane des joueurs actifs de chaque faction (connectés depuis `activeDays` jours ; à défaut, tous ses membres),
  // pour qu'une poignée de comptes inactifs ne tire pas le niveau des généraux vers le bas. Mise en cache quelques secondes.
  let levelCache = null;
  let smooth = null; // niveau lissé de chaque faction (persisté dans la meta glvl)
  let smoothAt = 0;
  const SMOOTH_MS = process.env.GLVL_SMOOTH_MS !== undefined ? Number(process.env.GLVL_SMOOTH_MS) : 60_000;
  const median = (a) => { if (!a.length) return 0; const v = [...a].sort((x, y) => x - y); const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
  // Niveau de référence de chaque faction pour ses généraux, qui suit le cours de la guerre :
  //  - base : la médiane de tous les joueurs actifs, mêlée pour une part (`level.own`) à la médiane de la faction ; une faction
  //    pleine de joueurs avancés n'a donc plus des généraux plus forts que les autres ;
  //  - guerre (`level.war`) : une faction à capitale qui tient moins de territoires que la moyenne voit ses généraux relevés,
  //    celle qui en tient plus les voit baisser (facteur 1 + weight × (1 - part / moyenne), borné entre min et max) ;
  //  - nombre (`level.numbers`) : moins de joueurs actifs que la moyenne des factions relève aussi ses généraux (racine du rapport, bornée) ;
  //  - rattrapage (`level.compensate`) : chaque faction compte la somme des niveaux de ses joueurs actifs ; l'écart avec la faction la
  //    mieux dotée est comblé à `share` près par ses généraux vivants (écart × share ÷ nombre de généraux, au plus `maxPerGeneral` chacun).
  //    Joueurs + généraux convergent ainsi vers le total de la faction la plus forte.
  // Le tout est lissé dans le temps (`level.smoothing` à chaque minute) pour éviter les sauts. Un général qui change de camp prend
  // aussitôt le niveau de sa nouvelle faction.
  function avgLevels() {
    if (levelCache && Date.now() - levelCache.at < 5000) return levelCache;
    const now = Date.now();
    const since = now - (G.level.activeDays ?? 7) * 86_400_000;
    const by = new Map();
    const act = new Map();
    const all = [];
    const allAct = [];
    for (const r of q.charLevels.all()) {
      const l = renown(r.xp).level;
      const active = Date.parse(r.last_login_at || 0) >= since;
      all.push(l);
      if (active) allAct.push(l);
      if (!by.has(r.faction)) { by.set(r.faction, []); act.set(r.faction, []); }
      by.get(r.faction).push(l);
      if (active) act.get(r.faction).push(l);
    }
    const avgOf = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const statOf = G.level.ref === 'median' ? median : avgOf;
    const pick = (a, b) => (a.length ? statOf(a) : statOf(b));
    const global = pick(allAct, all);
    const own = G.level.own ?? 0.3;
    const W = { weight: 0.6, min: 0.6, max: 1.6, ...(G.level.war || {}) };
    const N = { min: 0.8, max: 1.4, ...(G.level.numbers || {}) };
    // Territoires tenus par les factions à capitale (les Loups de cendre, sans capitale, ne sont pas jugés sur la carte).
    const owners = ownersMap();
    const capF = Object.keys(C.capitals || {}).filter((f) => PLAYABLE.has(f));
    const held = new Map(capF.map((f) => [f, 0]));
    for (const x of TERR) if (!ANNEX.has(x.id) && held.has(owners.get(x.id))) held.set(owners.get(x.id), held.get(owners.get(x.id)) + 1);
    const avgHeld = capF.length ? [...held.values()].reduce((x, y) => x + y, 0) / capF.length : 0;
    const counts = new Map([...PLAYABLE].map((f) => [f, (act.get(f) || []).length]));
    const withPlayers = [...counts.values()].filter((n) => n > 0);
    const avgCount = withPlayers.length ? withPlayers.reduce((x, y) => x + y, 0) / withPlayers.length : 0;
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    // Rattrapage : somme des niveaux des joueurs actifs (à défaut, de tous) et généraux vivants de chaque faction.
    const K = { share: 0, maxPerGeneral: Infinity, ...(G.level.compensate || {}) };
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    const totals = new Map([...PLAYABLE].map((f) => [f, by.has(f) ? sum((act.get(f) || []).length ? act.get(f) : by.get(f)) : 0]));
    const topTotal = Math.max(0, ...totals.values());
    const gens = new Map();
    if (K.share > 0) for (const g of q.generals.all()) if (g.status === 'alive' && PLAYABLE.has(g.faction)) gens.set(g.faction, (gens.get(g.faction) || 0) + 1);
    const target = new Map();
    const mineOf = new Map();
    const factors = {};
    for (const f of PLAYABLE) {
      const mine = by.has(f) ? pick(act.get(f), by.get(f)) : global;
      if (by.has(f)) mineOf.set(f, mine);
      const base = global * (1 - own) + mine * own;
      const war = held.has(f) && avgHeld > 0 ? clamp(1 + W.weight * (1 - held.get(f) / avgHeld), W.min, W.max) : 1;
      const num = avgCount > 0 ? clamp(Math.sqrt(avgCount / Math.max(counts.get(f) || 0, 0.5)), N.min, N.max) : 1;
      const comp = gens.get(f) ? Math.min(K.maxPerGeneral, (K.share * (topTotal - totals.get(f))) / gens.get(f)) : 0;
      target.set(f, base * war * num + comp);
      factors[f] = { war: Math.round(war * 100) / 100, numbers: Math.round(num * 100) / 100, catchUp: Math.round(comp * 10) / 10, total: totals.get(f) };
    }
    // Plancher : une faction dont les joueurs ont un niveau moyen plus bas que la faction la plus forte n'a jamais de généraux
    // moins bien classés qu'elle.
    const strongest = [...mineOf].sort((a, b) => b[1] - a[1])[0];
    if (strongest) for (const [f, m] of mineOf) if (m < strongest[1] && target.get(f) < target.get(strongest[0])) target.set(f, target.get(strongest[0]));
    smooth = Object.fromEntries(target); // recalcul direct (pas de lissage) : la carte décide
    // Meilleur joueur actif (à défaut, de tous) : référence des généraux de l'Église de Seiros.
    const top = (allAct.length ? Math.max(...allAct) : all.length ? Math.max(...all) : 0);
    levelCache = { at: now, all: global, top, factors, by: new Map([...target.keys()].map((f) => [f, smooth[f]])) };
    return levelCache;
  }
  // Niveau de renommée d'un général : moyenne de sa faction (ou de tous les joueurs s'il est indépendant), selon son coefficient.
  function genLevel(row) {
    const lv = avgLevels();
    // Église de Seiros : toujours au-dessus du meilleur joueur actif, quoi qu'il arrive (level.church).
    if (row.faction === CH.faction || (GEN.get(row.gid)?.faction === CH.faction && !PLAYABLE.has(row.faction))) {
      const ch = { topMult: 1.2, plus: 2, minAboveTop: 1, ...(G.level.church || {}) };
      const coef = G.level.base + G.level.perCoef * GEN.get(row.gid).coef;
      return Math.max(G.level.min, lv.top + ch.minAboveTop, Math.round((lv.top * ch.topMult + ch.plus) * coef));
    }
    const avg = (row.faction && PLAYABLE.has(row.faction) ? lv.by.get(row.faction) : null) ?? lv.all;
    return Math.max(G.level.min, Math.round(avg * (G.level.base + G.level.perCoef * GEN.get(row.gid).coef)));
  }
  // « Fired up! » (patch 4.7) : général d'une faction en difficulté dont le niveau dépasse nettement celui des joueurs.
  function firedUp(row) {
    if (!row || !row.faction || !PLAYABLE.has(row.faction) || row.status !== 'alive' || !GEN.has(row.gid)) return false;
    const F = { ratio: 1.25, minGap: 3, ...(G.level.firedUp || {}) };
    const lv = avgLevels();
    const fc = lv.factors[row.faction];
    if (!fc || !(fc.war > 1 || fc.numbers > 1 || fc.catchUp > 0)) return false;
    const l = genLevel(row);
    return l >= lv.all * F.ratio && l - lv.all >= F.minGap;
  }
  const isWolf = (row) => !!row && GEN.has(row.gid) && GEN.get(row.gid).faction === WF && row.faction === WF;
  const isMerc = (row) => !!row && GEN.has(row.gid) && !!GEN.get(row.gid).mercenary;
  const mercFx = (row) => (isMerc(row) ? [{ kind: 'power', side: 'both', pct: J().powerPct }] : []);
  const mercSworn = (uid) => !!(ctx.statOf && ctx.statOf(uid, 'merc_sworn') === currentCampaign().id);
  const repOf = (uid) => wq.friendGet.get(currentCampaign().id, uid, J().gid)?.points || 0;
  function addRep(uid, n) {
    if (typeof uid !== 'number' || !n) return repOf(uid);
    const R2 = J().rep;
    const next = Math.max(R2.min, Math.min(mercSworn(uid) ? R2.enemy : R2.max, repOf(uid) + n));
    wq.friendSet.run(currentCampaign().id, uid, J().gid, next);
    return next;
  }
  const repLevel = (n) => (n >= J().rep.friend ? 'friend' : n <= J().rep.enemy ? 'enemy' : 'neutral');
  function mercContract(t = Date.now()) {
    let c = null;
    try { c = JSON.parse(q.meta.get('merc:contract')?.value || 'null'); } catch { c = null; }
    return c && c.until > t ? c : null;
  }
  const setContract = (c) => q.setMeta.run('merc:contract', c ? JSON.stringify(c) : 'null');
  const factionFoe = (f) => q.factionPlayers.all(f).some((p) => repOf(p.user_id) <= J().rep.enemy); // un ennemi juré dans la faction : pas de contrat
  function mercPrice(uid, t) {
    const K = J().contract;
    let price = K.gold;
    if (repOf(uid) >= J().rep.friend) price = Math.round(price * (1 - K.friendDiscountPct / 100));
    const cur = mercContract(t);
    if (cur && cur.faction !== effFaction(uid)) price = Math.round(price * K.poachMult);
    return price;
  }
  function mercGift(userId, ps, g, kind, gift, t) {
    if (g.status !== 'alive') throw new HttpError(409, 'not_allied');
    if (mercSworn(userId)) throw new HttpError(409, 'merc_sworn');
    if (ps.status !== 'alive' || ps.territory !== g.territory) throw new HttpError(409, 'not_here');
    if (repOf(userId) >= J().rep.max) throw new HttpError(409, 'support_max');
    if (gift.cooldownMinutes && t < (q.giftCooldown.get(userId, kind)?.at || 0) + gift.cooldownMinutes * 60_000) throw new HttpError(429, 'gift_cooldown');
    if (settle(ps, t).actions < (gift.actions || 0)) throw new HttpError(409, 'no_actions');
    if (!pay(userId, gift.gold || 0, 'gift')) throw new HttpError(409, 'not_enough_gold');
    for (let i = 0; i < (gift.actions || 0); i += 1) spend(q.state.get(userId), t);
    if (gift.cooldownMinutes) q.setGiftCooldown.run(userId, kind, t);
    const before = repOf(userId);
    const after = addRep(userId, gift.points);
    metric(`mercgift:${kind}`, 1);
    return { general: g.gid, kind, gained: after - before, points: after, level: repLevel(after), up: repLevel(before) !== repLevel(after) && repLevel(after) === 'friend', reputation: true };
  }
  // Jeralt frappe un joueur (riposte, traque d'un ennemi) : comme un Loup.
  const mercStrikePlayer = (g, uid, territory, t, mult = 1) => wolfStrikePlayer(g, uid, territory, t, mult);
  // Jeralt à terre : il quitte la carte (24 h), sans jamais mourir. Abattu par des joueurs : prime, distinction, ennemi juré,
  // et le Démon cendré lance un raid de vengeance sur la faction du coupable (en plus de ses raids habituels).
  function mercAway(row, killers, winner, t) {
    const A = J();
    q.dropOrder.run(row.gid);
    q.setGeneralStatus.run('away', row.gid);
    q.setMeta.run('merc:back', String(t + gameMs(A.awayHours * 60)));
    const c = mercContract(t);
    if (c) { setContract(null); notify(c.uid, 'merc_contract_end', { general: row.gid, reason: 'gone' }); }
    const by = (killers || []).filter((u) => typeof u === 'number');
    journal('merc_gone', { general: row.gid, territory: row.territory, faction: by.length ? winner || null : null }, t);
    if (!by.length) return;
    const cid = currentCampaign().id;
    for (const uid of by) {
      grant(uid, A.kill.gold, A.kill.xp, 'merc');
      award(uid, 'jeralt_breaker');
      wq.friendSet.run(cid, uid, A.gid, A.rep.min);
      if (ctx.setStat) ctx.setStat(uid, 'merc_sworn', cid);
      notify(uid, 'merc_slain', { general: row.gid, gold: A.kill.gold, xp: A.kill.xp });
    }
    if (winner && PLAYABLE.has(winner) && !ashenOff()) { const s = ashenState(); s.revenge = winner; setAshen(s); }
  }
  function mercBack(t) {
    for (const row of q.generals.all()) {
      if (!isMerc(row) || row.status !== 'away' || Number(q.meta.get('merc:back')?.value || 0) > t) continue;
      q.setGeneralStatus.run('alive', row.gid);
      row.status = 'alive';
      const opts = TERR.map((x) => x.id).filter((id) => !ANNEX.has(id));
      moveGeneral(row, opts[Math.floor(genRand() * opts.length)] || GEN.get(row.gid).home);
      if (hpOn()) { const h = genHpOf(row); storeGenHp(row, h.max, h.max); }
      q.setGenRetreat.run(null, null, row.gid);
      journal('merc_back', { general: row.gid, territory: row.territory }, t);
    }
  }
  // Un pas vers un territoire (en ignorant les frontières : un mercenaire passe partout).
  function stepToward(from, to) {
    if (from === to) return null;
    const prev = new Map([[from, null]]);
    const todo = [from];
    while (todo.length) {
      const x = todo.shift();
      if (x === to) break;
      for (const n of neighbors(x)) if (!prev.has(n)) { prev.set(n, x); todo.push(n); }
    }
    if (!prev.has(to)) return null;
    let s = to;
    while (prev.get(s) !== from) s = prev.get(s);
    return s;
  }
  const hops = (from, to) => { let n = 0; let x = from; while (x && x !== to && n < 50) { x = stepToward(x, to); n += 1; } return x === to ? n : Infinity; };
  // Aide de Jeralt : à coup sûr pour son employeur (à portée), parfois pour un ami ; jamais contre son employeur.
  function mercHelp(uid, b, side, t) {
    if (!b || !GENERALS_ON) return;
    const g = q.generals.all().find((r) => isMerc(r));
    if (!g || g.status !== 'alive' || g.retreat_until > t || q.generalContribed.get(b.id, g.gid)) return;
    const mine = effFaction(uid);
    const c = mercContract(t);
    const foe = side === 'attack' ? b.defender : b.attacker;
    if (c && foe === c.faction) return;
    const hired = !!c && c.faction === mine;
    if (!hired && (c || repOf(uid) < J().rep.friend || wolfRoll() >= J().friendHelpChance)) return;
    if (hops(g.territory, b.territory) > J().contract.range) return;
    if (g.territory !== b.territory) moveGeneral(g, b.territory);
    q.addGeneralContrib.run(b.id, g.gid, side, genPower(g));
    q.setReinforcing.run(b.id, g.gid);
    journal('merc_helps', { general: g.gid, pseudo: q.char.get(uid)?.pseudo || '', faction: mine, territory: b.territory }, t);
    notify(uid, 'merc_helps', { general: g.gid, territory: b.territory });
  }
  // Tour de Jeralt : fin de contrat (honoré), traque de ses ennemis jurés présents, puis il suit son employeur ou erre.
  function mercTick(row, t, turn) {
    const A = J();
    const raw = (() => { try { return JSON.parse(q.meta.get('merc:contract')?.value || 'null'); } catch { return null; } })();
    if (raw && raw.until <= t) { setContract(null); addRep(raw.uid, A.rep.honored); notify(raw.uid, 'merc_contract_end', { general: row.gid, reason: 'done' }); }
    if (ctx.statOf) {
      for (const r of q.occupants.all()) {
        if (r.status !== 'alive' || r.territory !== row.territory || repOf(r.user_id) > A.rep.enemy) continue;
        const k = `merchunt:${row.gid}`;
        if (t < (q.giftCooldown.get(r.user_id, k)?.at || 0) + gameMs(A.huntEveryMinutes)) continue;
        q.setGiftCooldown.run(r.user_id, k, t);
        mercStrikePlayer(row, r.user_id, row.territory, t);
      }
    }
    const c = mercContract(t);
    const boss = c ? q.state.get(c.uid) : null;
    if (boss && boss.status === 'alive' && boss.territory && boss.territory !== row.territory) {
      if (turn - (row.move_turn || 0) < Math.max(1, Math.round(gameMs(A.followMinutes) / TURN_MS))) return;
      const s = stepToward(row.territory, boss.territory);
      if (s) { moveGeneral(row, s); q.setGeneralMoveTurn.run(turn, row.gid); }
      return;
    }
    if (c) return; // il reste auprès de son employeur
    if (turn - (row.move_turn || 0) < Math.max(1, Math.round(gameMs(A.moveMinutes) / TURN_MS))) return;
    const opts = neighbors(row.territory).filter((n) => !ANNEX.has(n));
    if (!opts.length) return;
    moveGeneral(row, opts[Math.floor(genRand() * opts.length)]);
    q.setGeneralMoveTurn.run(turn, row.gid);
  }
  function mercPayload(uid, g, t) {
    const A = J();
    const ps = q.state.get(uid);
    const here = !!ps && ps.status === 'alive' && g.status === 'alive' && ps.territory === g.territory;
    const rep = repOf(uid);
    const c = mercContract(t);
    const mine = effFaction(uid);
    return {
      power: A.powerPct,
      backAt: g.status === 'away' ? Number(q.meta.get('merc:back')?.value || 0) : null,
      rep: { points: rep, level: repLevel(rep), min: A.rep.min, max: A.rep.max, friend: A.rep.friend, enemy: A.rep.enemy, sworn: mercSworn(uid), here, gifts: R.gifts },
      contract: c ? { faction: c.faction, until: c.until, mine: c.uid === uid, pseudo: q.char.get(c.uid)?.pseudo || '' } : null,
      hire: g.status === 'alive' ? { here, price: mercPrice(uid, t), hours: A.contract.hours, blocked: factionFoe(mine) ? 'merc_foe' : c && c.faction === mine ? 'merc_busy' : null, poach: !!c && c.faction !== mine } : null,
      strike: !hpOn() || g.status !== 'alive' ? null : { here, actions: A.strikeActions, readyAt: (q.giftCooldown.get(uid, `mercstrike:${g.gid}`)?.at || 0) + gameMs(A.strikeCooldownMinutes) },
    };
  }
  const wolfWeakUntil = (gid) => Number(q.meta.get(`wolfweak:${gid}`)?.value || 0);
  const wolvesFallen = () => q.generals.all().filter((g) => GEN.has(g.gid) && GEN.get(g.gid).faction === WF && g.status === 'dead').length;
  const wolfFx = (row) => (isWolf(row) ? [{ kind: 'power', side: 'both', pct: W().powerPct + W().survivorPct * wolvesFallen() }] : []);
  const grudgePct = (f) => (f ? Number(q.meta.get(`wolfgrudge:${f}`)?.value || 0) * W().heritage.grudgePct : 0);
  const wolfRoll = () => (process.env.TEST_WOLF_ROLL !== undefined ? Number(process.env.TEST_WOLF_ROLL) : Math.random());
  const friendLevelOf = (points) => [...W().friendship.levels].reverse().find((l) => points >= l.points)?.id || null;
  const friendLevelPts = (id) => W().friendship.levels.find((l) => l.id === id)?.points ?? Infinity;
  const wolfBanned = (uid) => !!(ctx.statOf && ctx.statOf(uid, 'wolf_ban') === currentCampaign().id);
  const friendPoints = (uid, gid) => wq.friendGet.get(currentCampaign().id, uid, gid)?.points || 0;
  function addFriend(uid, gid, n, t) {
    const levels = W().friendship.levels;
    const cap = levels[levels.length - 1].points;
    const cur = friendPoints(uid, gid);
    const next = Math.min(cap, cur + Math.max(0, n));
    wq.friendSet.run(currentCampaign().id, uid, gid, next);
    const tiers = levels.filter((l) => cur < l.points && next >= l.points).length;
    if (tiers) fp(WF, 'influence', tiers * W().influence.perTier); // chaque palier d'amitié noué rapporte de l'influence aux Loups
    return { before: cur, after: next, gained: next - cur, level: friendLevelOf(next), up: tiers > 0 };
  }
  // Offrande d'un joueur d'une autre faction à un Loup : sur place uniquement, elle ne fait monter que l'amitié (pas le soutien).
  function wolfGift(userId, ps, g, kind, gift, t) {
    if (g.status !== 'alive') throw new HttpError(409, 'not_allied');
    if (wolfBanned(userId)) throw new HttpError(409, 'wolf_banned');
    if (ps.status !== 'alive' || ps.territory !== g.territory) throw new HttpError(409, 'not_here');
    const levels = W().friendship.levels;
    if (friendPoints(userId, g.gid) >= levels[levels.length - 1].points) throw new HttpError(409, 'support_max');
    if (gift.cooldownMinutes && t < (q.giftCooldown.get(userId, kind)?.at || 0) + gift.cooldownMinutes * 60_000) throw new HttpError(429, 'gift_cooldown');
    if (settle(ps, t).actions < (gift.actions || 0)) throw new HttpError(409, 'no_actions');
    if (!pay(userId, gift.gold || 0, 'gift')) throw new HttpError(409, 'not_enough_gold');
    for (let i = 0; i < (gift.actions || 0); i += 1) spend(q.state.get(userId), t);
    if (gift.cooldownMinutes) q.setGiftCooldown.run(userId, kind, t);
    const f = addFriend(userId, g.gid, gift.points, t);
    metric(`wolfgift:${kind}`, 1);
    return { general: g.gid, kind, gained: f.gained, points: f.after, level: f.level, up: f.up, friendship: true };
  }
  // Un Loup frappe un joueur (vengeance de la meute, vendetta) : comme la frappe d'un général après une bataille.
  function wolfStrikePlayer(g, uid, territory, t, mult = 1) {
    if (!hpOn() || smoked(uid, t)) return null;
    const ps = q.state.get(uid);
    const tch = q.char.get(uid);
    if (!ps || ps.status !== 'alive' || !tch) return null;
    const dmg = lessDamage(uid, Math.max(1, Math.round(((HP.strikeDown || 6) - (isSturdy(tch.class) ? HP.sturdy?.strikeLess ?? 2 : 0)) * GSTRIKE().byGeneral * mult)));
    const name = GEN.get(g.gid).name;
    if (mirrorUp(uid)) { const gh = genHpOf(g); storeGenHp(g, Math.max(1, gh.cur - dmg), gh.max); notify(uid, 'mirror_saved', { pseudo: name, hp: dmg, territory }); return { mirror: true }; }
    const h = playerHp(uid);
    let ko = h.cur - dmg <= 0;
    if (ko && saveFromKo(uid, h.max, t)) ko = false;
    else if (!ko) storePlayerHp(uid, h.cur - dmg, h.max);
    notify(uid, 'struck_down', { pseudo: name, hp: Math.min(dmg, h.cur), territory, ko, crit: false });
    if (ko) {
      storePlayerHp(uid, 0, h.max);
      woundPlayer(uid, ps.fall_mult || 1, ps.retreat_penalty || 0, t, true);
      journal('struck_down', { pseudo: name, target: tch.pseudo, territory, faction: g.faction }, t);
    }
    const anim = { attacker: { pseudo: name, avatar: GEN.get(g.gid).avatar, faction: g.faction, general: true }, victim: { pseudo: tch.pseudo, avatar: tch.avatar, faction: effFaction(uid) }, hp: Math.min(dmg, h.cur), crit: false, ko, territory, hits: 1, poisoned: false, weapon: genWeapon(g.gid)?.id || null };
    q.addStrikeAnim.run(uid, JSON.stringify(anim), t);
    return { hp: Math.min(dmg, h.cur), ko };
  }
  // La meute se venge : tous les Loups debout accourent, attaquent le territoire et frappent celui qui a commencé.
  function wolfPack(struck, uid, territory, t) {
    const sf = effFaction(uid);
    const pack = q.generals.all().filter((g) => isWolf(g) && g.status === 'alive' && !(g.retreat_until > t));
    if (!pack.length) return [];
    const owners = ownersMap();
    const owner = owners.get(territory) ?? null;
    let b = q.openBattle.get(territory);
    let side = null;
    if (b) side = b.attacker === WF ? 'attack' : b.attacker === sf ? 'defense' : b.defender === sf ? 'attack' : null;
    else if (owner !== WF && phase(t) === 'open') { b = startBattle(territory, WF, owner, t, 0, null, null); side = 'attack'; }
    const came = [];
    for (const g of pack) {
      if (g.territory !== territory) moveGeneral(g, territory);
      if (b && side && !q.generalContribed.get(b.id, g.gid)) q.addGeneralContrib.run(b.id, g.gid, side, genPower(g) * W().packPowerMult);
      wolfStrikePlayer(g, uid, territory, t, W().packStrikeMult);
      came.push(g.gid);
    }
    const pseudo = q.char.get(uid)?.pseudo || '';
    journal('wolf_pack', { general: struck.gid, pseudo, faction: sf, territory, n: came.length }, t);
    notify(uid, 'wolf_pack', { general: struck.gid, territory, n: came.length });
    return came;
  }
  // Un Loup à terre : il rentre dans l'Abysse (12 h), puis reste Affaibli (24 h). Abattu de nouveau pendant ce temps, il meurt
  // (ou attend le verdict de ses vainqueurs) ; jamais le dernier Loup debout.
  function wolfAbyss(row, t, b = null, weak = true) {
    const A = W();
    moveGeneral(row, A.abyss);
    q.dropOrder.run(row.gid);
    const until = t + gameMs(A.abyssHours * 60);
    q.setGenRetreat.run(until, b?.id ?? null, row.gid);
    row.retreat_until = until;
    const h = genHpOf(row);
    storeGenHp(row, Math.max(1, Math.ceil((h.max * A.weakHpPct) / 100)), h.max);
    q.setMeta.run(`wolfweak:${row.gid}`, String(weak ? until + gameMs(A.weakHours * 60) : 0));
    journal('wolf_abyss', { general: row.gid, territory: b?.territory || null }, t);
    for (const pl of q.factionPlayers.all(WF)) notify(pl.user_id, 'wolf_abyss', { general: row.gid });
  }
  function wolfDown(row, foes, winner, b, t) {
    const weak = wolfWeakUntil(row.gid) > t;
    const inAbyss = row.retreat_until > t && row.territory === W().abyss;
    const others = q.generals.all().filter((g) => g.gid !== row.gid && isWolf(g) && (g.status === 'alive' || g.status === 'captive')).length;
    if (!(weak || inAbyss) || !others) { wolfAbyss(row, t, b); return null; }
    const voters = b && b.id && winner && PLAYABLE.has(winner) && winner !== WF ? q.sideActors.all(b.id, winner === b.attacker ? 'attack' : 'defense').map((r) => r.user_id) : [];
    if (voters.length) {
      q.setGeneralStatus.run('captive', row.gid);
      q.addVerdict.run(row.gid, winner, b.id, t + G.verdictTurns * TURN_MS);
      journal('general_captured', { general: row.gid, faction: winner, territory: b.territory }, t);
      for (const uid of voters) notify(uid, 'general_verdict', { general: row.gid });
      return null;
    }
    killGeneral(row, winner, b?.territory || row.territory, t);
    wolfDeath(row, foes, winner, t);
    return null;
  }
  // Mort d'un Loup : récompense et vendetta pour ses tueurs, héritage pour les joueurs Loups de cendre.
  function wolfDeath(row, foes, winner, t) {
    const A = W();
    const cid = currentCampaign().id;
    for (const uid of foes || []) {
      if (typeof uid !== 'number') continue;
      grant(uid, A.kill.gold, A.kill.xp, 'wolf');
      award(uid, 'wolf_hunter');
      if (ctx.setStat) { ctx.setStat(uid, 'wolf_vendetta_until', t + gameMs(A.vendettaHours * 60)); ctx.setStat(uid, 'wolf_ban', cid); }
      notify(uid, 'wolf_slain', { general: row.gid, gold: A.kill.gold, xp: A.kill.xp });
    }
    if (winner && PLAYABLE.has(winner) && winner !== WF) q.setMeta.run(`wolfgrudge:${winner}`, String(Number(q.meta.get(`wolfgrudge:${winner}`)?.value || 0) + 1));
    addGauge(WF, A.heritage.gauge);
    for (const pl of q.factionPlayers.all(WF)) notify(pl.user_id, 'wolf_fell', { general: row.gid, faction: winner || null });
  }
  // Un ami (amitié au palier requis) attaque ou défend : chaque Loup ami proche peut accourir, une fois par bataille.
  function wolfHelp(uid, b, side, t) {
    if (!b || !GENERALS_ON) return;
    const mine = effFaction(uid);
    if (mine === WF || (side === 'attack' ? b.defender : b.attacker) === WF) return; // jamais contre les siens
    const F = W().friendship;
    const need = friendLevelPts(F.helpLevel);
    const near = new Set([b.territory]);
    for (let i = 0; i < (F.helpRange || 0); i += 1) for (const x of [...near]) for (const n of neighbors(x)) near.add(n);
    for (const f of wq.friendsOf.all(currentCampaign().id, uid)) {
      if (f.points < need) continue;
      const g = q.general.get(f.gid);
      if (!isWolf(g) || g.status !== 'alive' || g.retreat_until > t || q.orderOf.get(g.gid) || !near.has(g.territory) || q.generalContribed.get(b.id, g.gid)) continue;
      if (wolfRoll() >= F.helpChance) continue;
      if (g.territory !== b.territory) moveGeneral(g, b.territory);
      q.addGeneralContrib.run(b.id, g.gid, side, genPower(g));
      q.setReinforcing.run(b.id, g.gid);
      journal('wolf_helps', { general: g.gid, pseudo: q.char.get(uid)?.pseudo || '', faction: mine, territory: b.territory }, t);
      notify(uid, 'wolf_helps', { general: g.gid, territory: b.territory });
    }
  }
  // Tour d'un Loup sans ordre : PV plafonnés s'il est Affaibli, vendetta contre ceux qui ont tué un des siens, puis promenade.
  let wolfOccCache = null;
  function wolfTick(row, t, turn) {
    const A = W();
    if (wolfWeakUntil(row.gid) > t && hpOn()) { const h = genHpOf(row); const cap = Math.max(1, Math.ceil((h.max * A.weakHpPct) / 100)); if (h.cur > cap) storeGenHp(row, cap, h.max); }
    if (!wolfOccCache || wolfOccCache.t !== t) {
      const m = new Map();
      for (const r of q.occupants.all()) if (r.status === 'alive') { if (!m.has(r.territory)) m.set(r.territory, []); m.get(r.territory).push(r); }
      wolfOccCache = { t, m };
    }
    const occ = wolfOccCache.m;
    if (ctx.statOf) {
      for (const r of occ.get(row.territory) || []) {
        if (!(ctx.statOf(r.user_id, 'wolf_vendetta_until') > t)) continue;
        const k = `wolfvend:${row.gid}`;
        if (t < (q.giftCooldown.get(r.user_id, k)?.at || 0) + gameMs(A.vendettaEveryMinutes)) continue;
        q.setGiftCooldown.run(r.user_id, k, t);
        wolfStrikePlayer(row, r.user_id, row.territory, t);
      }
    }
    const every = Math.max(1, Math.round(gameMs(A.moveMinutes) / TURN_MS));
    if (turn - (row.move_turn || 0) < every) return;
    const opts = neighbors(row.territory).filter((n) => !ANNEX.has(n));
    if (!opts.length) return;
    const weights = opts.map((n) => 1 + 2 * (occ.get(n)?.length || 0)); // de préférence là où il y a du monde
    let r = genRand() * weights.reduce((a, x) => a + x, 0);
    let to = opts[opts.length - 1];
    for (let i = 0; i < opts.length; i += 1) { r -= weights[i]; if (r < 0) { to = opts[i]; break; } }
    moveGeneral(row, to);
    q.setGeneralMoveTurn.run(turn, row.gid);
  }
  function wolfPayload(uid, g, t) {
    const A = W();
    const mine = effFaction(uid) === WF;
    const ps = q.state.get(uid);
    const here = !!ps && ps.status === 'alive' && ps.territory === g.territory;
    const pts = mine ? 0 : friendPoints(uid, g.gid);
    return {
      abyssUntil: g.retreat_until > t && g.territory === A.abyss ? g.retreat_until : null,
      weakUntil: wolfWeakUntil(g.gid) > t ? wolfWeakUntil(g.gid) : null,
      power: A.powerPct + A.survivorPct * wolvesFallen(), fallen: wolvesFallen(),
      friendship: mine ? null : { points: pts, level: friendLevelOf(pts), levels: A.friendship.levels, help: A.friendship.helpLevel, banned: wolfBanned(uid), here, gifts: R.gifts, cooldown: q.giftCooldown.get(uid, 'present')?.at || 0 },
      strike: mine || !hpOn() ? null : { here, actions: A.strikeActions, readyAt: (q.giftCooldown.get(uid, `wolfstrike:${g.gid}`)?.at || 0) + gameMs(A.strikeCooldownMinutes) },
    };
  }
  // Prolongations : une attaque dans les dernières minutes repousse la fin (plafonnée) ; son auteur ne pourra plus attaquer
  // dans cette bataille. La défense reste toujours permise.
  function overtimeCheck(b, uid, t) {
    if (!b || uid == null) return;
    const win = gameMs(OT().windowMinutes);
    if (b.ends_at > t && b.ends_at - t <= win && wq.otHas.get(b.id, uid)) throw new HttpError(409, 'overtime_locked');
  }
  function overtimeApply(b, uid, t) {
    if (!b) return false;
    const win = gameMs(OT().windowMinutes);
    if (b.ends_at <= t || b.ends_at - t > win) return false;
    if (uid != null) wq.otAdd.run(b.id, uid);
    const base = b.ends_at - (b.overtime || 0);
    const next = Math.min(base + gameMs(OT().capMinutes), t + win);
    if (next <= b.ends_at) return true;
    q.setBattleEnds.run(next, b.id);
    wq.setOvertime.run(next - base, b.id);
    if (!b.overtime) {
      journal('battle_overtime', { territory: b.territory, attacker: b.attacker, defender: b.defender }, t);
      for (const r of q.sideActors.all(b.id, 'defense')) if (typeof r.user_id === 'number') notify(r.user_id, 'battle_overtime', { territory: b.territory, faction: b.attacker });
    }
    b.ends_at = next;
    b.overtime = next - base;
    return true;
  }
  const FIRE = () => ({ ratio: 1.25, minGap: 3, powerPct: 25, strikeLess: 2, ...(G.level.firedUp || {}) });
  const fireFx = (row) => (firedUp(row) ? [{ kind: 'power', side: 'attack', pct: FIRE().powerPct }, { kind: 'power', side: 'defense', pct: FIRE().powerPct }] : []);
  const genPath = (gid) => GEN.get(gid).path;
  const genClass = (gid) => genPath(gid)[genPath(gid).length - 1];
  const genPower = (row) => (C.tierPower[tierOfClass(genClass(row.gid))] ?? 1) * renownMult(genLevel(row) + (selfKind(row.gid, 'levelUp')?.value || 0)); // Leonie
  const genPerson = (row, territory = row.territory) => {
    const path = genPath(row.gid);
    return { id: `g:${row.gid}`, faction: row.faction || null, territory: territory || null, classId: genClass(row.gid), path, effects: [...genEffects(row.gid), ...fireFx(row), ...wolfFx(row), ...mercFx(row)], level: genLevel(row), general: true, weaponType: genWeaponType(row.gid) };
  };
  const genReward = (gid) => ({ gold: Math.round(G.reward.gold * GEN.get(gid).coef), xp: Math.round(G.reward.xp * GEN.get(gid).coef) });

  function resetGenerals(t) {
    db.exec('DELETE FROM generals; DELETE FROM general_contribs; DELETE FROM general_verdicts; DELETE FROM general_orders');
    if (!GENERALS_ON) return;
    for (const g of G.roster) q.insertGeneral.run(g.id, g.faction || null, g.home || '', G.actions, t);
    q.setMeta.run('immac_losses', '0');
    if (GEN.has(CH.immaculate)) q.setGeneralStatus.run('dormant', CH.immaculate); // l'Immaculée attend la chute de Garreg-Mach
  }
  const ensureGenerals = (t) => {
    if (!GENERALS_ON) return;
    const fresh = G.roster.filter((g) => q.insertGeneral.run(g.id, g.faction || null, g.home || '', G.actions, t).changes);
    if (fresh.some((g) => g.id === CH.immaculate) && !awakening()) q.setGeneralStatus.run('dormant', CH.immaculate);
    // Église ajoutée en pleine campagne alors que Garreg-Mach est déjà tombé : ses chevaliers n'entrent pas en jeu.
    if (ownersMap().get(CH.seat) !== CH.faction) for (const g of fresh) if (g.faction === CH.faction && g.id !== CH.immaculate) q.setGeneralStatus.run('dead', g.id);
  };

  // Actions d'un général : +1 par tour, 4 au maximum.
  // Manuela : réserve plus grande. Hilda : recharge plus rapide.
  const genMax = (row) => G.actions + (selfKind(row.gid, 'maxActions')?.value || 0);
  function genActions(row, t) {
    let { actions, actions_at: at } = row;
    const max = genMax(row);
    const every = TURN_MS / (selfKind(row.gid, 'fastRegen')?.value || 1);
    if (actions < max) {
      const gained = Math.floor((t - at) / every);
      if (gained > 0) { actions = Math.min(max, actions + gained); at += gained * every; }
    }
    return actions >= max ? { actions: max, at: t } : { actions, at };
  }
  function spendGen(row, cur, t, n = 1) {
    if (cur.actions >= genMax(row)) cur.at = t;
    // Cyril : chance de ne pas consommer l'action. Dorothea : idem avec un allié sur place, et elle récupère des PV.
    const sv = selfOf(row.gid);
    let used = n;
    if (sv && (sv.kind === 'saveActionChance' || (sv.kind === 'saveAction' && selfAllyHere(row)))) {
      for (let i = 0; i < n; i += 1) if (relRoll() * 100 < sv.value) {
        used -= 1;
        if (sv.hpValue && hpOn()) { const gh = genHpOf(row); storeGenHp(row, Math.min(gh.max, gh.cur + sv.hpValue), gh.max); }
      }
    }
    cur.actions -= used;
    q.setGeneralActions.run(cur.actions, cur.at, row.gid);
    let alive = true;
    for (let i = 0; i < n && alive; i += 1) alive = genPoisonTick(row, t);
    return alive; // false : mort du poison
  }
  // Plus court chemin (cases à traverser, départ exclu) où le général a le droit d'entrer.
  function pathTo(from, to, faction, owners) {
    if (from === to) return [];
    const prev = new Map([[from, null]]);
    const queue = [from];
    while (queue.length) {
      const cur = queue.shift();
      for (const n of neighbors(cur)) {
        if (prev.has(n) || !canEnter(faction, n, owners)) continue;
        prev.set(n, cur);
        if (n === to) { const out = []; for (let x = n; x !== from; x = prev.get(x)) out.unshift(x); return out; }
        queue.push(n);
      }
    }
    return null;
  }
  function genFight(row, cur, battle, side, t, free = false) {
    if ((!free && cur.actions < 1) || q.generalContribed.get(battle.id, row.gid)) return false;
    if (!free && spendGen(row, cur, t) === false) return false;
    q.addGeneralContrib.run(battle.id, row.gid, side, genPower(row));
    if (side === 'attack') overtimeApply(battle, null, t); // un général prolonge aussi, sans être verrouillé
    const gb = selfKind(row.gid, 'gaugeBoost'); // Claude : ses combats remplissent la jauge du seigneur
    if (gb && row.faction && PLAYABLE.has(row.faction)) addGauge(row.faction, gb.value);
    return true;
  }
  // Appel à l'aide d'un joueur : des généraux alliés proches (à `range` territoires au plus), libres, pas en repli et assez en forme,
  // peuvent accourir (chance `chance` chacun, `max` au plus). Ils y combattent puis rentrent chez eux après la bataille.
  const helpRoll = () => (process.env.TEST_HELP_ROLL !== undefined ? Number(process.env.TEST_HELP_ROLL) : Math.random());
  function rallyGenerals(battle, faction, territory, t) {
    const H = { chance: 0.3, max: 2, range: 2, minHpPct: 50, ...(G.rallyHelp || {}) };
    if (!GENERALS_ON || !H.chance) return [];
    const side = battle.attacker === faction ? 'attack' : 'defense';
    const near = new Set([territory, ...neighbors(territory)]);
    if (H.range >= 2) for (const n of [...near]) for (const m of neighbors(n)) near.add(m);
    const came = [];
    const cands = q.generals.all().filter((g) => g.status === 'alive' && g.faction === faction && GEN.has(g.gid) && !isLord(g) && g.territory && near.has(g.territory)
      && !(g.retreat_until > t) && !q.generalContribed.get(battle.id, g.gid) && !q.orderOf.get(g.gid)
      && !(q.openBattle.get(g.territory) && g.territory !== territory) && (!hpOn() || genHpOf(g).frac * 100 >= H.minHpPct));
    for (const g of cands) {
      if (came.length >= H.max) break;
      if (helpRoll() >= H.chance) continue;
      if (g.territory !== territory) moveGeneral(g, territory);
      q.addGeneralContrib.run(battle.id, g.gid, side, genPower(g));
      if (GEN.get(g.gid).home !== territory) q.setReinforcing.run(battle.id, g.gid);
      journal('general_helps', { general: g.gid, faction, territory }, t);
      came.push(g.gid);
    }
    return came;
  }
  function genAttack(row, cur, territory, owners, t) {
    let b = q.openBattle.get(territory);
    if (b && b.attacker !== row.faction) return false;
    if (!b) {
      if (shieldUntil(territory, owners, t) || (owners.get(territory) ?? null) === row.faction) return false;
      b = startBattle(territory, row.faction, owners.get(territory) ?? null, t);
    }
    return genFight(row, cur, b, 'attack', t);
  }

  // Déplacement payé d'une action, sauf chance de déplacement gratuit (Judith partout, Ingrid vers une bataille de sa faction).
  function genMove(row, cur, t, to) {
    const s = selfOf(row.gid);
    const ob = s && s.kind === 'rallyMove' ? q.openBattle.get(to) : null;
    const free = !!s && ((s.kind === 'freeMove') || (!!ob && (ob.attacker === row.faction || ob.defender === row.faction))) && relRoll() * 100 < s.value;
    if (!free) spendGen(row, cur, t);
    moveGeneral(row, to);
  }
  // Un général qui quitte un territoire y perd ses actions de combat en cours (comme un joueur).
  function moveGeneral(row, to) {
    if (row.territory && row.territory !== to) q.dropGenEngagements.run(row.gid, row.territory);
    q.setGeneralAt.run(to, row.gid);
    row.territory = to;
  }
  // Soins d'un général soigneur : l'allié le plus blessé sous le seuil (healBelowPct), sur son territoire, une fois par tour.
  // Jamais lui-même : ce sont les joueurs qui soignent les généraux blessés.
  function genHeal(row, cur, t, turn) {
    const amount = healOf(genClass(row.gid));
    if (!amount || cur.actions < 1 || row.move_turn >= turn || !row.faction) return false;
    const limit = (HP.generals.healBelowPct || 0) / 100;
    const cands = [];
    for (const g of q.generals.all()) {
      if (g.gid !== row.gid && g.status === 'alive' && g.territory === row.territory && g.faction === row.faction && GEN.has(g.gid) && genHpOf(g).frac < limit && genHealsLeft(g) > 0) cands.push({ frac: genHpOf(g).frac, g });
    }
    for (const p of q.hpHere.all(row.territory, row.faction)) { const f = playerHp(p.user_id)?.frac ?? 1; if (f < limit) cands.push({ frac: f, p }); }
    if (!cands.length) return false;
    cands.sort((a, b) => a.frac - b.frac);
    const c = cands[0];
    spendGen(row, cur, t);
    q.setGeneralMoveTurn.run(turn, row.gid);
    if (c.g) healGeneral(c.g, amount);
    else healPlayer(c.p.user_id, amount); // sans notification : un soigneur peut agir à chaque tour
    return true;
  }
  // ------------------------------------------------------------ Commandes des généraux
  // Dès le niveau de soutien `orders.minLevel` avec un général de son camp, un joueur peut lui ordonner d'attaquer, de défendre ou de
  // se déplacer vers un territoire. Le général y va avec ses actions, fait ce qu'on lui demande, puis reprend sa vie. Un seul ordre à
  // la fois : les autres joueurs attendent qu'il ait fini. Les seigneurs (et l'Église, qui suit sa propre stratégie) ne se commandent pas.
  const GO = { minLevel: 'C', maxHours: 6, stepMinutes: 5, ...(G.orders || {}) };
  const orderMs = () => GO.maxHours * 3_600_000 * (TURN_MS / (C.turnMinutes * 60_000));
  // Sous ordre, un général n'a plus de limite d'actions : il agit (déplacement, attaque) toutes les `stepMinutes` minutes.
  const orderStepMs = () => GO.stepMinutes * 60_000 * (TURN_MS / (C.turnMinutes * 60_000));
  const orderStepAt = new Map();
  const orderStepReady = (gid, t) => t - (orderStepAt.get(gid) ?? -Infinity) >= orderStepMs();
  function finishOrder(ord, outcome, t) {
    q.dropOrder.run(ord.gid);
    notify(ord.user_id, 'general_order', { general: ord.gid, kind: ord.kind, territory: ord.target, outcome });
  }
  function orderValid(row, ord, owners) {
    const o = owners.get(ord.target) ?? null;
    if (ord.kind === 'attack') { const b = q.openBattle.get(ord.target); return o !== row.faction && (!b || b.attacker === row.faction); }
    if (ord.kind === 'defend') return o === row.faction;
    return canEnter(row.faction, ord.target, owners);
  }
  function runOrder(row, cur, ord, owners, t, turn) {
    if (t >= ord.expires_at) return finishOrder(ord, ord.kind === 'defend' ? 'held' : 'expired', t);
    if (row.faction !== effFaction(ord.user_id)) return finishOrder(ord, 'failed', t);
    const hereB = q.openBattle.get(row.territory);
    const engagedHere = !!hereB && !!q.generalContribed.get(hereB.id, row.gid);
    if (row.territory !== ord.target) {
      if (!orderValid(row, ord, owners)) return finishOrder(ord, 'failed', t);
      if (engagedHere) return; // il finit d'abord le combat en cours
      const path = pathTo(row.territory, ord.target, row.faction, owners);
      if (!path) return finishOrder(ord, 'failed', t);
      if (orderStepReady(row.gid, t) && path.length) { orderStepAt.set(row.gid, t); genMove(row, cur, t, path[0]); q.setGeneralMoveTurn.run(turn, row.gid); }
      return;
    }
    if (ord.kind === 'move') return finishOrder(ord, 'done', t);
    if (ord.kind === 'attack') {
      if (engagedHere && hereB.attacker === row.faction) return finishOrder(ord, 'done', t);
      if (!orderValid(row, ord, owners)) return finishOrder(ord, 'failed', t);
      if (shieldUntil(ord.target, owners, t)) return finishOrder(ord, 'failed', t);
      if (phase(t) !== 'open') return finishOrder(ord, 'failed', t);
      if (orderStepReady(row.gid, t) && genAttack(row, cur, ord.target, owners, t)) { orderStepAt.set(row.gid, t); finishOrder(ord, 'done', t); }
      return;
    }
    // Défendre : il tient le territoire jusqu'à la fin de l'ordre, et le défend s'il est attaqué.
    if (!orderValid(row, ord, owners)) return finishOrder(ord, 'failed', t);
    if (hereB && hereB.attacker !== row.faction) {
      if (engagedHere) return finishOrder(ord, 'done', t);
      if (genFight(row, cur, hereB, 'defense', t)) finishOrder(ord, 'done', t);
    }
  }
  // Territoires où un général peut aller, et ce qu'on peut lui ordonner sur chacun.
  function orderTargets(row, owners) {
    const seen = new Set([row.territory]);
    const queue = [row.territory];
    while (queue.length) {
      const cur = queue.shift();
      for (const n of neighbors(cur)) if (!seen.has(n) && canEnter(row.faction, n, owners)) { seen.add(n); queue.push(n); }
    }
    const out = { attack: [], defend: [], move: [] };
    for (const id of seen) {
      const o = owners.get(id) ?? null;
      const b = q.openBattle.get(id);
      if (o !== row.faction && (!b || b.attacker === row.faction)) out.attack.push(id);
      if (o === row.faction) out.defend.push(id);
      if (id !== row.territory) out.move.push(id);
    }
    return out;
  }
  // Peut-on commander ce général ? Renvoie null si oui, sinon la raison.
  function commandBlock(userId, row) {
    if (!row || row.status !== 'alive' || !row.territory || !GEN.has(row.gid)) return 'unavailable';
    if (row.gid === CH.lord || row.faction === CH.faction || row.faction === C.boss.faction || !row.faction) return 'unavailable'; // un seigneur se commande
    const side = effFaction(userId);
    if (!side || row.faction !== side) return 'camp';
    const need = R.levels.find((l) => l.id === GO.minLevel)?.points || 0;
    if ((relPoints(userId).get(row.gid) || 0) < need) return 'level';
    return null;
  }
  function orderPayload(userId, row) {
    const ord = row ? q.orderOf.get(row.gid) : null;
    const by = ord ? q.char.get(ord.user_id) : null;
    const block = commandBlock(userId, row);
    return {
      order: ord ? { kind: ord.kind, target: ord.target, by: by?.pseudo || null, mine: ord.user_id === userId, until: ord.expires_at } : null,
      command: block === 'unavailable' ? null : { can: !block && !ord, reason: block || (ord ? 'busy' : null), minLevel: GO.minLevel, targets: !block && !ord ? orderTargets(row, ownersMap()) : null },
    };
  }

  // L'IA des généraux, à chaque tick.
  function generalsTick(t) {
    const owners = ownersMap();
    // Ordres d'un général qui n'est plus en état de les suivre (mort, captif) : annulés.
    for (const o of q.orders.all()) { const g = q.general.get(o.gid); if (!g || g.status !== 'alive') finishOrder(o, 'failed', t); }
    const turn = Math.floor(t / TURN_MS);
    const conquered = q.meta.get('conquest')?.value === '1';
    mercBack(t); // Jeralt revient après son absence
    // Généraux déjà sortis de chez eux (en route ou en pleine attaque) : ils comptent dans la limite de sorties.
    let sorties = q.generals.all().filter((g) => g.status === 'alive' && GEN.has(g.gid) && g.faction && PLAYABLE.has(g.faction) && !isWolf(g) && g.territory !== GEN.get(g.gid).home).length; // les Loups errants ne comptent pas
    for (const row of q.generals.all()) {
      if (row.status !== 'alive' || row.faction === C.boss.faction || !row.territory || !GEN.has(row.gid)) continue;
      // La faction d'un général est tombée : il disparaît de la carte.
      if (row.faction && PLAYABLE.has(row.faction) && isOut(row.faction)) { q.setGeneralStatus.run('dead', row.gid); continue; }
      if (row.retreat_until > t) continue; // en repli : il souffle
      if (isMerc(row)) { mercTick(row, t, turn); continue; } // Jeralt : il erre, suit son employeur, traque ses ennemis
      const cfg = GEN.get(row.gid);
      const cur = genActions(row, t);
      const home = cfg.home;
      const homeOwner = owners.get(home) ?? null;
      const hb = q.openBattle.get(home);
      // Son territoire d'origine est attaqué : il y va (s'il lui reste assez d'actions) et le défend.
      if (hb && !isWolf(row) && hb.attacker !== row.faction && (homeOwner === row.faction || guarding(row.faction, homeOwner, hb) || row.faction === null)) {
        if (row.territory !== home) {
          const path = pathTo(row.territory, home, row.faction, owners);
          if (!path || cur.actions < path.length + 1) continue;
          spendGen(row, cur, t, path.length);
          moveGeneral(row, home);
        }
        genFight(row, cur, hb, 'defense', t, isLord(row) && home === seatOf(row.faction)); // un seigneur défend toujours sa capitale
        continue;
      }
      // Ordre d'un joueur : le général le suit jusqu'au bout (ou jusqu'à ce qu'il devienne impossible).
      const ord = q.orderOf.get(row.gid);
      if (ord) { cur.actions = genMax(row); cur.at = t; runOrder(row, cur, ord, owners, t, turn); continue; } // pas de limite d'actions sous ordre
      // Soigneur : une fois par tour, soigne l'allié le plus blessé sur son territoire (général ou joueur), lui compris.
      if (hpOn() && genHeal(row, cur, t, turn)) continue;
      // Loups de cendre : ils errent sans jamais attaquer (sauf vengeance de la meute).
      if (isWolf(row)) { wolfTick(row, t, turn); continue; }
      // Seigneur dans sa capitale : il n'en bouge pas.
      if (isLord(row) && seatOf(row.faction) && row.territory === seatOf(row.faction) && owners.get(row.territory) === row.faction) continue;
      // Engagé dans un combat là où il se trouve : il reste jusqu'à la fin (partir annulerait ses actions).
      const hereB = q.openBattle.get(row.territory);
      if (hereB && q.generalContribed.get(hereB.id, row.gid)) continue;
      // Renfort : un général d'une faction en perdition défend un territoire de sa faction attaqué, là où il est ou à côté.
      if (row.faction && PLAYABLE.has(row.faction) && !isLord(row) && phase(t) === 'open' && warState(owners).desperate.has(row.faction)) {
        const spot = [row.territory, ...neighbors(row.territory)].find((id) => {
          const ob = q.openBattle.get(id);
          return ob && ob.defender === row.faction && ob.attacker !== row.faction && owners.get(id) === row.faction && !q.generalContribed.get(ob.id, row.gid);
        });
        if (spot && cur.actions >= (spot === row.territory ? 1 : 2)) {
          const ob = q.openBattle.get(spot);
          if (spot !== row.territory) { genMove(row, cur, t, spot); }
          if (genFight(row, cur, ob, 'defense', t)) { if (spot !== cfg.home) q.setReinforcing.run(ob.id, row.gid); continue; }
        }
      }
      // Chevaliers de l'Église : garnison, croisade ou reprise de Garreg-Mach.
      if (row.faction === CH.faction) { churchKnight(row, cur, owners, t, turn); continue; }
      // Ralliement : le seigneur a perdu sa capitale et a ordonné sa reprise ; tous les généraux de la faction marchent sur elle.
      const cap = C.capitals[row.faction];
      if (cap && q.meta.get(`retake:${row.faction}`)?.value === '1') {
        if (owners.get(cap) === row.faction) q.setMeta.run(`retake:${row.faction}`, '0');
        else if (phase(t) === 'open') {
          if (row.territory === cap) { if (row.move_turn < turn) genAttack(row, cur, cap, owners, t); continue; }
          const path = pathTo(row.territory, cap, row.faction, owners);
          if (path && path.length && row.move_turn < turn && cur.actions >= 1) { genMove(row, cur, t, path[0]); q.setGeneralMoveTurn.run(turn, row.gid); continue; }
          if (path) continue;
        }
      }
      const fired = firedUp(row); // Fired up! : il part à l'offensive seul, sans attendre la première conquête ni compter dans les sorties
      if ((!conquered && !fired) || phase(t) !== 'open' || !row.faction || !PLAYABLE.has(row.faction)) continue; // pas d'offensive avant la première conquête, pendant la clôture, ni pour un indépendant
      const here = row.territory;
      const hereOwner = owners.get(here) ?? null;
      const hereBattle = q.openBattle.get(here);
      const rested = row.move_turn < turn;
      if (hereOwner !== row.faction && !isHome(row.faction, here, owners)) {
        // Chez l'ennemi : il attaque une fois (ou rejoint l'attaque de sa faction), sinon il rentre.
        if (!rested) continue;
        if (cur.actions >= 1 && (!hereBattle || hereBattle.attacker === row.faction) && genAttack(row, cur, here, owners, t)) continue;
        if (cur.actions >= 1) {
          const step = (pathTo(here, home, row.faction, owners) || [])[0] || neighbors(here).find((n) => isHome(row.faction, n, owners));
          if (step) { genMove(row, cur, t, step); q.setGeneralMoveTurn.run(turn, row.gid); }
        }
        continue;
      }
      if (!rested || cur.actions < 2) continue;
      if (here !== home && homeOwner === row.faction) {
        const step = (pathTo(here, home, row.faction, owners) || [])[0];
        if (step) { genMove(row, cur, t, step); q.setGeneralMoveTurn.run(turn, row.gid); }
        continue;
      }
      // Sortie : un territoire ennemi voisin, de préférence là où sa faction attaque déjà (jamais trop blessé).
      const despG = warState(owners).desperate.has(row.faction); // faction en perdition : plus de sorties
      if (!fired && sorties >= G.maxSorties + (despG ? CBR.extraSorties : 0)) continue;
      if (hpOn() && genHpOf(row).frac * 100 < (HP.generals.sortieMinPct || 0)) continue;
      const targets = neighbors(here).filter((n) => {
        const o = owners.get(n) ?? null;
        const b = q.openBattle.get(n);
        return o !== row.faction && PLAYABLE.has(o) && !ANNEX.has(n) && canEnter(row.faction, n, owners) && (!b || b.attacker === row.faction) && !shieldUntil(n, owners, t);
      });
      if (!targets.length) continue;
      const joining = targets.filter((n) => q.openBattle.get(n));
      if (!joining.length && genRand() >= GEN_ATTACK_CHANCE * (despG ? CBR.sortieFactor : 1)) continue;
      const pool = joining.length ? joining : targets;
      const target = pool[Math.floor(genRand() * pool.length) % pool.length];
      genMove(row, cur, t, target);
      q.setGeneralMoveTurn.run(turn, row.gid);
      if (!fired) sorties += 1;
    }
  }

  // ------------------------------------------------------------ Église de Seiros
  // Chemin le plus court vers le premier territoire qui remplit `goal` : les chevaliers de l'Église traversent toutes les terres.
  function freePath(from, goal) {
    if (goal(from)) return [];
    const prev = new Map([[from, null]]);
    const queue = [from];
    while (queue.length) {
      const cur = queue.shift();
      for (const n of neighbors(cur)) {
        if (prev.has(n)) continue;
        prev.set(n, cur);
        if (goal(n)) { const out = []; for (let x = n; x !== from; x = prev.get(x)) out.unshift(x); return out; }
        queue.push(n);
      }
    }
    return null;
  }
  const crusadeOf = () => q.meta.get('crusade')?.value || null;
  // Éveil de l'Immaculée en cours : { holder, waves (assauts repoussés), next (prochain assaut sur Garreg-Mach), turn }.
  function awakening() { try { return JSON.parse(q.meta.get('immaculate')?.value || 'null'); } catch { return null; } }
  const knights = () => q.generals.all().filter((g) => g.faction === CH.faction && g.status === 'alive' && GEN.has(g.gid) && g.gid !== CH.lord && g.gid !== CH.immaculate);
  function churchKnight(row, cur, owners, t, turn) {
    if (row.gid === CH.lord || row.gid === CH.immaculate || row.move_turn >= turn || phase(t) !== 'open') return;
    const here = row.territory;
    const step = (to) => { genMove(row, cur, t, to); q.setGeneralMoveTurn.run(turn, row.gid); };
    const march = (goal) => {
      const path = freePath(here, goal);
      if (path && path.length && cur.actions >= 1) step(path[0]);
    };
    // Garreg-Mach aux mains d'une autre faction (l'Immaculée l'assiège, ou Rhea n'est plus) : les chevaliers marchent dessus.
    if ((owners.get(CH.seat) ?? null) !== CH.faction) {
      if (here === CH.seat) { if (cur.actions >= 1) genAttack(row, cur, here, owners, t); return; }
      return march((id) => id === CH.seat);
    }
    // Croisade : quelques chevaliers sortent (une garnison reste) et attaquent les terres de la faction visée, en commençant par les plus proches.
    const target = crusadeOf();
    if (target) {
      const all = knights();
      const out = all.filter((g) => g.territory !== CH.seat).length;
      const home = all.length - out;
      if (here !== CH.seat || (out < CH.crusade.sorties && home > CH.crusade.garrison)) {
        if (owners.get(here) === target) { if (cur.actions >= 1) genAttack(row, cur, here, owners, t); return; }
        return march((id) => {
          const b = q.openBattle.get(id);
          return owners.get(id) === target && !ANNEX.has(id) && !shieldUntil(id, owners, t) && (!b || b.attacker === CH.faction);
        });
      }
      return;
    }
    // Sinon : retour à Garreg-Mach.
    if (here !== CH.seat) march((id) => id === CH.seat);
  }
  // Croisade (déclarée par Rhea quand une faction tient trop de la carte, levée quand elle redescend) et assauts de l'Immaculée.
  function churchTick(t) {
    if (!GENERALS_ON || !GEN.has(CH.lord)) return;
    const owners = ownersMap();
    const aw = awakening();
    if (aw) { awakeningTick(aw, owners, t); return; }
    const rhea = q.general.get(CH.lord);
    const able = !!rhea && rhea.status === 'alive' && owners.get(CH.seat) === CH.faction && phase(t) === 'open';
    const main = TERR.filter((x) => !ANNEX.has(x.id));
    const share = (f) => main.filter((x) => owners.get(x.id) === f).length / main.length;
    const cur = crusadeOf();
    if (cur) {
      if (!able || share(cur) < CH.crusade.end) { q.setMeta.run('crusade', ''); journal('crusade_ended', { faction: cur }, t); }
      return;
    }
    if (!able) return;
    const [lead, pct] = [...PLAYABLE].map((f) => [f, share(f)]).sort((a, b) => b[1] - a[1])[0] || [];
    if (!lead || pct < CH.crusade.start) return;
    q.setMeta.run('crusade', lead);
    journal('crusade_declared', { faction: lead, general: CH.lord }, t);
    for (const c of q.chars.all()) notify(c.user_id, 'crusade_declared', { faction: lead });
  }
  // Garreg-Mach est tombé : Rhea s'éveille en l'Immaculée (elle quitte la carte, ses assauts commencent).
  function awaken(holder, t) {
    if (!GEN.has(CH.immaculate)) return killGeneral(q.general.get(CH.lord), holder, CH.seat, t);
    q.setGeneralStatus.run('dormant', CH.lord);
    q.setGeneralStatus.run('alive', CH.immaculate);
    q.setMeta.run('immaculate', JSON.stringify({ holder, waves: 0, next: t, turn: -1 }));
    q.setMeta.run('crusade', '');
    journal('immaculate_awoke', { faction: holder || null, general: CH.immaculate }, t);
    for (const c of q.chars.all()) notify(c.user_id, 'immaculate_awoke', { faction: holder || null, waves: CH.awakening.waves });
    return null;
  }
  // Seiros devient l'Immaculée après `immaculateForm.after` défaites (assauts et raids repoussés) : nom et portrait changent partout.
  const immacLosses = () => Number(q.meta.get('immac_losses')?.value || 0);
  const immacForm = () => GEN.has(CH.immaculate) && immacLosses() >= (CH.immaculateForm.after ?? 3);
  if (GEN.has(CH.immaculate)) {
    const e = GEN.get(CH.immaculate);
    const base = { name: e.name, avatar: e.avatar };
    for (const k of ['name', 'avatar']) Object.defineProperty(e, k, { get: () => (immacForm() ? CH.immaculateForm[k] : base[k]), enumerable: true, configurable: true });
  }
  function immacLost(by, t) {
    const n = immacLosses() + 1;
    q.setMeta.run('immac_losses', String(n));
    if (n === (CH.immaculateForm.after ?? 3)) journal('immaculate_form', { faction: by || null, general: CH.immaculate }, t);
  }
  const immaculatePower = (id) => (CH.awakening.power || 3) * importance(id) * (GEN.get(CH.immaculate)?.coef || 1);
  // Un assaut sur Garreg-Mach dès que le précédent est passé (pas pendant les heures calmes), et des raids sur ses voisins.
  function awakeningTick(aw, owners, t) {
    const A = CH.awakening;
    const holder = owners.get(CH.seat) ?? null;
    if (!holder || holder === CH.faction || phase(t) !== 'open') return;
    const open = q.openBattles.all();
    const raids = open.filter((b) => b.general === CH.immaculate);
    const busy = new Set(open.map((b) => b.territory));
    if (t >= aw.next && !busy.has(CH.seat) && !quietHour(t)) {
      startBattle(CH.seat, CH.faction, holder, t, immaculatePower(CH.seat), CH.immaculate);
      busy.add(CH.seat);
    }
    const turn = Math.floor(t / TURN_MS);
    if (aw.turn === turn) return;
    aw.turn = turn;
    q.setMeta.run('immaculate', JSON.stringify(aw));
    if (quietHour(t) || raids.filter((b) => b.territory !== CH.seat).length >= (A.maxRaids ?? 1) || raidRoll() >= A.raidChance) return;
    const targets = neighbors(CH.seat).filter((n) => PLAYABLE.has(owners.get(n)) && !busy.has(n) && !ANNEX.has(n) && !shieldUntil(n, owners, t));
    if (!targets.length) return;
    const id = targets[Math.floor(Math.random() * targets.length) % targets.length];
    startBattle(id, CH.faction, owners.get(id), t, immaculatePower(id), CH.immaculate);
  }
  // Souffle des Nabatéens : quand l'Immaculée remporte une bataille, elle s'empare aussi de territoires voisins du camp vaincu
  // (ni capitale, ni annexe, ni bataille en cours, ni général du vaincu sur place). Les joueurs présents doivent se replier.
  function nabateanBreath(b, t) {
    const n = fx.sumOf(genWeaponEffects(CH.immaculate), 'breath', 'territories');
    if (!n || !b.defender || !PLAYABLE.has(b.defender)) return [];
    const owners = ownersMap();
    const busy = new Set(q.openBattles.all().map((x) => x.territory));
    const guarded = new Set(q.generals.all().filter((g) => g.status === 'alive' && g.faction === b.defender && g.territory).map((g) => g.territory));
    const spots = neighbors(b.territory).filter((id) => owners.get(id) === b.defender && !CAPITALS.has(id) && !ANNEX.has(id) && !busy.has(id) && !guarded.has(id)).slice(0, n);
    for (const id of spots) {
      q.setOwner.run(CH.faction, iso(), id);
      q.buildClear.run(id);
      q.dropGarrison.run(id, t);
      journal('nabatean_breath', { territory: id, from: b.defender, general: CH.immaculate }, t);
      const present = [];
      for (const p of q.factionPlayers.all(b.defender)) {
        notify(p.user_id, 'territory_lost', { territory: id, faction: CH.faction });
        if (p.territory === id) present.push(p.user_id);
      }
      forceRetreat(present, b.defender, 1, [], t);
    }
    if (spots.length) levelCache = null;
    return spots;
  }
  // Assaut de l'Immaculée sur Garreg-Mach repoussé : au dernier, elle tombe.
  function waveRepelled(b, by, t) {
    const aw = awakening();
    if (!aw) return;
    aw.waves += 1;
    aw.next = t + (CH.awakening.waveGapHours || 0) * 3_600_000;
    // Elle ne tombe que sous sa forme d'Immaculée : si l'assaut final arrive avant sa 3e défaite, il en faut un de plus.
    if (aw.waves < CH.awakening.waves || !immacForm()) {
      q.setMeta.run('immaculate', JSON.stringify(aw));
      journal('immaculate_wave', { faction: by || null, n: Math.min(aw.waves, CH.awakening.waves), total: CH.awakening.waves, general: CH.immaculate }, t);
      return;
    }
    awakeningOver(false, b, t, by);
  }
  // Fin de l'éveil : l'Immaculée a repris Garreg-Mach (Rhea revient), ou elle est tombée (bonus de points pour la faction qui l'a vaincue).
  function awakeningOver(returned, b, t, by = null) {
    q.setMeta.run('immaculate', '');
    if (returned) {
      const rhea = q.general.get(CH.lord);
      if (rhea && rhea.status !== 'dead') { q.setGeneralStatus.run('alive', CH.lord); moveGeneral(rhea, CH.seat); }
      q.setGeneralStatus.run('dormant', CH.immaculate);
      q.setMeta.run('immac_losses', '0'); // Rhea revient : au prochain éveil, c'est de nouveau Seiros
      journal('immaculate_returned', { faction: b.defender || null }, t);
      for (const c of q.chars.all()) notify(c.user_id, 'immaculate_returned', { faction: b.defender || null });
      return;
    }
    q.setGeneralStatus.run('dead', CH.immaculate);
    q.setGeneralStatus.run('dead', CH.lord);
    if (by && PLAYABLE.has(by)) { q.setMeta.run(`immac:${by}`, '1'); fp(by, 'generals'); }
    const gain = genReward(CH.immaculate);
    for (const { user_id: uid } of q.sideActors.all(b.id, 'defense')) {
      const m = exileMult(uid);
      const paid = { gold: Math.round(gain.gold * m), xp: Math.round(gain.xp * m) };
      grant(uid, gain.gold, gain.xp, 'general');
      cm(uid, 'general');
      notify(uid, 'general_defeated', { general: CH.immaculate, ...paid });
      st(uid, 'immaculate_slain');
    }
    { const rhea = q.general.get(CH.lord); if (rhea) dropLoot(rhea, CH.seat, by, t); } // Épée de Seiros
    journal('immaculate_fell', { faction: by || null }, t);
    for (const c of q.chars.all()) notify(c.user_id, 'immaculate_fell', { faction: by || null });
  }

  // Un général meurt (effacé de la carte). Epimenides : les Serpents ne reviennent plus et la faction qui l'a abattu gagne un bonus de points.
  function killGeneral(row, by, territory, t, exhausted = false) {
    q.setGeneralStatus.run('dead', row.gid);
    q.setGenPoison.run(null, row.gid);
    q.dropVerdict.run(row.gid);
    journal(exhausted ? 'general_exhausted' : 'general_fell', { general: row.gid, faction: by || null, territory }, t);
    dropLoot(row, territory || row.territory, by, t);
    if (row.gid === G.serpents.finalBoss) {
      q.setMeta.run('serpents_gone', '1');
      if (by && PLAYABLE.has(by)) q.setMeta.run(`epi:${by}`, '1');
      journal('serpents_gone', { faction: by || null }, t);
      for (const c of q.chars.all()) notify(c.user_id, 'serpents_gone', { faction: by || null });
    }
  }
  // Le général est vaincu : récompense pour ceux qui l'ont battu, puis il meurt ou attend le verdict de ses vainqueurs.
  // Le seigneur a encore des généraux sous sa bannière : il ne meurt pas. Yuri retourne à Garreg-Mach ; les autres rejoignent un allié
  // et, si leur capitale est tombée, ordonnent sa reprise (ralliement de toute la faction).
  const alliesOf = (row) => q.generals.all().filter((g) => g.gid !== row.gid && g.gid !== CH.immaculate && g.faction === row.faction && (g.status === 'alive' || g.status === 'captive') && GEN.has(g.gid));
  function protectLord(row, t, lost = null) {
    const owners = ownersMap();
    const cap = C.capitals[row.faction];
    // Un allié sur un territoire encore tenu par la faction (jamais celui qui vient de tomber).
    const allies = alliesOf(row).filter((g) => g.status === 'alive' && g.territory && g.territory !== lost && owners.get(g.territory) === row.faction);
    const refuge = !cap ? C.homeBases[row.faction] : (allies.find((g) => g.territory === cap)?.territory || allies[0]?.territory || spawnTerritory(row.faction, owners) || C.homeBases[row.faction]);
    if (refuge) moveGeneral(row, refuge);
    journal('lord_escaped', { general: row.gid, faction: row.faction, territory: refuge || null }, t);
    if (cap && ownersMap().get(cap) !== row.faction) {
      q.setMeta.run(`retake:${row.faction}`, '1');
      journal('lord_rally', { general: row.gid, faction: row.faction, territory: cap }, t);
      for (const pl of q.factionPlayers.all(row.faction)) notify(pl.user_id, 'lord_rally', { general: row.gid, territory: cap });
    }
  }
  function defeatGeneral(row, foes, winner, b, t) {
    if (isWolf(row)) return wolfDown(row, foes, winner, b, t);
    if (isMerc(row)) return mercAway(row, [], winner, t);
    const gain = genReward(row.gid);
    fp(winner, 'generals');
    for (const uid of foes) {
      const m = exileMult(uid);
      const paid = { gold: Math.round(gain.gold * m), xp: Math.round(gain.xp * m) };
      grant(uid, gain.gold, gain.xp, 'general');
      cm(uid, 'general');
      notify(uid, 'general_defeated', { general: row.gid, ...paid });
    }
    for (const uid of foes) {
      if (isLord(row)) st(uid, 'lords_slain');
      if (row.faction === CH.faction && row.gid !== CH.lord && row.gid !== CH.immaculate) st(uid, 'knights_slain');
      if (row.gid === G.serpents.finalBoss) st(uid, 'epimenides_slain');
    }
    if (row.gid === CH.immaculate) return null; // l'Immaculée ne tombe qu'à son dernier assaut repoussé
    if (row.gid === CH.lord && b.territory === CH.seat && ownersMap().get(CH.seat) !== CH.faction) return awaken(winner, t);
    const seat = isLord(row) ? seatOf(row.faction) : null;
    if (seat && b.territory !== seat && ownersMap().get(seat) === row.faction) { // vaincu en campagne : il rentre à sa capitale, vivant
      moveGeneral(row, seat);
      q.dropOrder.run(row.gid);
      journal('lord_fallback', { general: row.gid, faction: row.faction, territory: seat }, t);
      return null;
    }
    if (isLord(row) && alliesOf(row).length) return protectLord(row, t, b.territory);
    const cfg = GEN.get(row.gid);
    // Épargnable une fois par les factions de sa fiche ; une seconde fois seulement par sa faction d'origine (qui le récupère).
    const spareable = winner && PLAYABLE.has(winner) && winner !== row.faction && !(isKnight(row) && b.attacker === CH.faction) // repousser une croisade ne recrute pas ses chevaliers
      && ((!row.spared && (cfg.spare || []).includes(winner)) || (row.spared === 1 && winner === cfg.faction)
        || (cfg.alwaysSpare || []).includes(winner)); // Petra : toujours épargnable par les Aigles de jais
    const voters = spareable ? q.sideActors.all(b.id, winner === b.attacker ? 'attack' : 'defense').map((r) => r.user_id) : [];
    if (!voters.length) return killGeneral(row, winner, b.territory, t);
    q.setGeneralStatus.run('captive', row.gid);
    q.addVerdict.run(row.gid, winner, b.id, t + G.verdictTurns * TURN_MS);
    journal('general_captured', { general: row.gid, faction: winner, territory: b.territory }, t);
    for (const uid of voters) notify(uid, 'general_verdict', { general: row.gid });
    return null;
  }
  // Bilan d'une bataille pour les généraux : ceux du camp battu sont vaincus, les autres généraux présents sur un territoire perdu reculent.
  // Chevaliers de Seiros vaincus hors de Garreg-Mach (croisade) : un seul tombe (ou attend le verdict s'il est épargnable),
  // les autres battent en retraite vers Garreg-Mach, vivants.
  const isKnight = (row) => row.faction === CH.faction && row.gid !== CH.lord && row.gid !== CH.immaculate;
  const fellBack = new Set(); // généraux repliés pendant la bataille en cours de règlement
  // Repli des généraux vaincus (PV activés) : ils perdent leurs PV comme les joueurs puis se replient au lieu de mourir.
  // Ils ne tombent (récompense, verdict) qu'à 0 PV, sans refuge, ou s'ils sont rattrapés en plein repli.
  const pendingRetreat = new Map(); // gid → { foes, winner }
  const canRetreat = (row, t) => hpOn() && row.faction && row.gid !== CH.immaculate && !isLord(row) && row.gid !== CH.lord && !(row.retreat_until > t);
  // Refuge : un voisin allié sans bataille, sinon sa maison, sa capitale, ou n'importe quel territoire de sa faction.
  function genRefuge(row, from, owners) {
    if (row.faction === CH.faction) return owners.get(CH.seat) === CH.faction ? CH.seat : null;
    const mine = (id) => id && id !== from && owners.get(id) === row.faction;
    const calm = neighbors(from).filter((n) => mine(n) && !q.openBattle.get(n));
    if (calm.length) return calm[0];
    const home = GEN.get(row.gid)?.home;
    if (mine(home)) return home;
    if (mine(seatOf(row.faction))) return seatOf(row.faction);
    const near = neighbors(from).find(mine);
    if (near) return near;
    const any = spawnTerritory(row.faction, owners);
    return mine(any) ? any : null;
  }
  function retreatGeneral(row, b, foes, winner, t) {
    if (isWolf(row)) return wolfDown(row, foes, winner, b, t);
    if (isMerc(row)) return mercAway(row, [], winner, t);
    const to = genRefuge(row, b.territory, ownersMap());
    if (!to) return defeatGeneral(row, foes, winner, b, t); // pris au piège : il tombe
    moveGeneral(row, to);
    q.dropOrder.run(row.gid);
    q.setGenRetreat.run(t + C.retreatTurns * TURN_MS, b.id, row.gid);
    row.retreat_until = t + C.retreatTurns * TURN_MS;
    journal('general_retreat', { general: row.gid, faction: row.faction, territory: b.territory, to }, t);
    return null;
  }
  function settleGenerals(b, success, defWinner, t) {
    for (const c of q.generalContribs.all(b.id)) { // une victoire d'une autre faction grâce à un Loup : influence pour les Loups
      if ((c.side === 'attack') !== success || !isWolf(q.general.get(c.gid))) continue;
      if ((c.side === 'attack' ? b.attacker : b.defender) !== WF) fp(WF, 'influence', W().influence.assist);
    }
    const handled = new Set();
    fellBack.clear();
    pendingRetreat.clear();
    const knightsBeaten = []; // { row, foes, winner, power }
    const power = new Map();
    for (const c of q.generalContribs.all(b.id)) power.set(c.gid, (power.get(c.gid) || 0) + (c.power || 0));
    const beaten = (row, foes, winner) => {
      handled.add(row.gid);
      // Général venu en renfort hors de chez lui : il se replie aussitôt sur son territoire d'origine, PV restaurés.
      const home = GEN.get(row.gid)?.home;
      if (row.reinforcing === b.id && home && b.territory !== home) {
        moveGeneral(row, home);
        storeGenHp(row, 1, 1);
        fellBack.add(row.gid);
        journal('general_fallback', { general: row.gid, territory: b.territory, home }, t);
        return;
      }
      if (canRetreat(row, t)) { pendingRetreat.set(row.gid, { foes, winner }); return; } // il se repliera après l'usure (generalsWear)
      if (isKnight(row) && b.territory !== CH.seat) knightsBeaten.push({ row, foes, winner, power: power.get(row.gid) || 0 });
      else defeatGeneral(row, foes, winner, b, t);
    };
    for (const c of q.generalContribs.all(b.id)) {
      const row = q.general.get(c.gid);
      if (!row || row.status !== 'alive' || handled.has(row.gid) || (c.side === 'attack') === success) continue;
      if (c.side === 'defense') beaten(row, q.sideActors.all(b.id, 'attack').map((r) => r.user_id), b.attacker);
      else beaten(row, q.sideActors.all(b.id, 'defense').map((r) => r.user_id), defWinner);
    }
    if (success) {
      // Territoire conquis : tout général du camp vaincu qui s'y trouve, ou dont c'est la maison, est vaincu avec lui
      // (il meurt, ou attend le verdict s'il est épargnable). Jamais de fantôme ni de général sans maison.
      const camps = defenseCamps(b.defender, b.attacker);
      const mine = (row) => !isMerc(row) && (camps.includes(row.faction) || row.faction === null); // un indépendant tombe avec son territoire (pas Jeralt)
      const attackers = q.sideActors.all(b.id, 'attack').map((r) => r.user_id);
      for (const row of q.generals.all()) {
        if (row.status !== 'alive' || !GEN.has(row.gid) || !mine(row) || handled.has(row.gid)) continue;
        if (row.territory === b.territory || GEN.get(row.gid).home === b.territory) beaten(row, attackers, b.attacker);
      }
    }
    if (knightsBeaten.length) {
      // Celui qui tombe : un chevalier que les vainqueurs peuvent épargner d'abord, sinon celui qui a pesé le plus dans la bataille.
      const canSpare = (k) => !k.row.spared && k.winner && PLAYABLE.has(k.winner) && (GEN.get(k.row.gid).spare || []).includes(k.winner);
      knightsBeaten.sort((x, y) => (canSpare(y) - canSpare(x)) || (y.power - x.power) || x.row.gid.localeCompare(y.row.gid));
      const [fallen, ...rest] = knightsBeaten;
      defeatGeneral(fallen.row, fallen.foes, fallen.winner, b, t);
      for (const k of rest) {
        moveGeneral(k.row, CH.seat);
        journal('knight_retreated', { general: k.row.gid, territory: b.territory }, t);
      }
    }
    q.clearReinforcing.run(b.id);
  }
  // Verdict des vainqueurs : épargner (le général rejoint leur faction) ou le faire mourir.
  function decideVerdict(gid, spare, t, userId = null) {
    const v = q.verdict.get(gid);
    const row = q.general.get(gid);
    if (!v || !row) return;
    if (isWolf(row)) { // un Loup épargné n'est jamais recruté : il rentre dans l'Abysse, sans rester Affaibli
      q.dropVerdict.run(gid);
      if (spare) {
        q.setGeneralStatus.run('alive', gid);
        wolfAbyss(row, t, null, false);
        journal('general_spared', { general: gid, faction: v.winner }, t);
        if (userId) { cm(userId, 'spare'); addFriend(userId, gid, W().friendship.spareBonus, t); }
      } else {
        const bt = v.battle_id ? wq.battleSide.get(v.battle_id) : null;
        const killers = bt ? q.sideActors.all(v.battle_id, v.winner === bt.attacker ? 'attack' : 'defense').map((r) => r.user_id) : [];
        killGeneral(row, v.winner, row.territory, t);
        wolfDeath(row, killers, v.winner, t);
      }
      return;
    }
    if (spare) {
      q.joinGeneral.run(v.winner, gid);
      q.dropVerdict.run(gid);
      journal('general_spared', { general: gid, faction: v.winner }, t);
      if (userId) {
        cm(userId, 'spare');
        addSupport(userId, gid, R.spareSupport ?? 15, t); // +15 de soutien avec le général épargné
        const xp = relSum(relBonuses(userId), 'spareXp'); // Ashe
        if (xp) grant(userId, 0, xp, 'relation');
      }
    } else killGeneral(row, v.winner, row.territory, t);
  }

  // ------------------------------------------------------------ Batailles
  // Une personne présente ou engagée dans une bataille, avec sa lignée de classes et ses effets cumulés.
  function person(row) {
    const path = fx.pathOf(row);
    const eq = typeof row.user_id === 'number' ? equippedWeapon(row.user_id) : null;
    return { id: row.user_id, faction: row.faction, territory: row.territory || null, classId: row.class, path, effects: [...fx.effectsOfPath(path), ...(eq ? weaponEffects(eq.weapon, row.class) : []), ...(typeof row.user_id === 'number' ? [...userGearEffects(row.user_id), ...perkEffects(row.user_id)] : [])], level: renown(row.xp).level, weaponType: eq?.weapon.type || null };
  }
  // Un joueur correspond-il à un filtre d'effet ? { flying: true } : classe volante ; { lineage: [...] } : une de ces classes dans son arbre.
  const matchesFilter = (f, p) => !f || ((!f.flying || fx.isFlying(p.classId)) && (!f.lineage || p.path.some((c) => f.lineage.includes(c)))
    && (!f.sturdy || (HP.sturdy?.classes || []).includes(p.classId)));

  // ------------------------------------------------------------ Contre-attaque
  // Une défense réussie contre une autre faction jouable rend le territoire insaisissable et donne à sa faction un bonus
  // d'attaque sur les territoires ennemis voisins, pendant `counter.minutes` minutes de jeu.
  const COUNTER_MS = Math.round(C.counter.minutes * TURN_MS / C.turnMinutes);
  const defensesAt = (at) => q.recentDefenses.all(currentCampaign().id, at - COUNTER_MS)
    .map((r) => ({ ...r, winner: r.credit || r.defender }))
    .filter((r) => r.resolved_at <= at && PLAYABLE.has(r.attacker) && PLAYABLE.has(r.winner));
  const counterBonus = (faction) => C.counter.factionBonus?.[faction] ?? C.counter.attackBonus;
  const guardians = C.guardians || {};
  // Camps qui défendent un territoire : son propriétaire et ceux qui le défendent comme le leur.
  // Camps qui défendent un territoire : son maître, ses gardiens (Loups de cendre pour l'Église) et, contre la faction dominante,
  // toute la coalition.
  const defenseCamps = (owner, attacker = null) => {
    const base = [owner, ...Object.entries(guardians).filter(([, target]) => target === owner).map(([f]) => f)].filter(Boolean);
    if (!attacker || !owner) return base;
    const ws = warState();
    return ws.dominant === attacker && ws.coalition.has(owner) ? [...new Set([...base, ...ws.coalition])] : base;
  };
  // Cette faction défend-elle ce territoire pour un autre (bataille en cours contre le propriétaire) ?
  const guarding = (faction, owner, battle) => !!battle && ((guardians[faction] === owner && battle.defender === owner) || coalitionGuard(faction, owner, battle));
  // Fin de l'insaisissable d'un territoire (0 s'il ne l'est pas).
  function shieldUntil(territory, owners, t) {
    let end = q.truceGet.get(territory)?.until || 0; // Sceau de trêve
    for (const r of defensesAt(t)) if (r.territory === territory && owners.get(territory) === r.defender) end = Math.max(end, r.resolved_at + COUNTER_MS);
    return end > t ? end : 0;
  }
  // La faction attaque-t-elle ce territoire ennemi en contre-attaque (voisin d'un de ses territoires qui vient de repousser une attaque) ?
  const counterOn = (faction, target, owners, at) => PLAYABLE.has(faction) && owners.get(target) !== faction
    && defensesAt(at).some((r) => r.winner === faction && owners.get(r.territory) === r.defender && neighbors(r.territory).includes(target));

  // Force des deux camps dans une bataille, effets de classe compris.
  // Elle dépend de qui est présent sur le territoire et autour à cet instant : on la calcule donc à la demande, pas à l'action.
  // Chances de réussite de l'attaque : force des attaquants / (attaquants + défense). La défense part d'une base proportionnelle
  // à l'importance du territoire, plus un bonus pour les factions non jouables.
  function battleDetail(b) {
    const gens = new Map(q.generals.all().map((g) => [g.gid, g]));
    const rows = [...q.battleRows.all(b.id), ...q.generalContribs.all(b.id).map((c) => ({
      user_id: `g:${c.gid}`, faction: gens.get(c.gid)?.faction || null, side: c.side, power: c.power, kind: 'action', streak: 0,
    }))];
    const T = b.territory;
    const around = new Set([T, ...neighbors(T)]);
    const people = new Map();
    for (const r of q.alivePlayers.all()) people.set(r.user_id, person(r));
    for (const g of gens.values()) if (g.status === 'alive' && g.territory && GEN.has(g.gid)) people.set(`g:${g.gid}`, genPerson(g));
    // Un joueur engagé qui a quitté les lieux garde ses effets propres, mais ne compte plus parmi les présents.
    for (const r of rows) {
      if (people.has(r.user_id)) continue;
      const ch = q.char.get(r.user_id);
      if (ch) people.set(r.user_id, person({ ...ch, territory: null, faction: r.faction }));
    }
    const camp = { attack: [b.attacker].filter(Boolean), defense: defenseCamps(b.defender, b.attacker) };
    const presentOf = (fs, wide, zone = around) => [...people.values()].filter((p) => fs.includes(p.faction) && p.territory && (wide ? zone.has(p.territory) : p.territory === T));
    const here = { attack: presentOf(camp.attack, false), defense: presentOf(camp.defense, false) };
    const near = { attack: presentOf(camp.attack, true), defense: presentOf(camp.defense, true) };
    const boss = C.boss.faction;
    const enemyLevels = (side) => {
      const other = side === 'attack' ? 'defense' : 'attack';
      return [...here[other].map((p) => p.level), ...rows.filter((r) => r.side === other && people.get(r.user_id)).map((r) => people.get(r.user_id).level)];
    };

    // Territoires pris et défenses réussies de chaque faction (calculé une fois, seulement si un Paladin noir est là).
    const winsCache = new Map();
    const winsOf = (f) => { if (!winsCache.has(f)) winsCache.set(f, q.factionWins.get(currentCampaign().id, f, f).n); return winsCache.get(f); };
    // Territoires à portée de deux cases (auras de la Gremory).
    const around2 = new Set(around);
    for (const n of around) for (const m of neighbors(n)) around2.add(m);
    const dist = (id) => (id === T ? 0 : around.has(id) ? 1 : around2.has(id) ? 2 : 9);
    const within2 = { attack: presentOf(camp.attack, true, around2), defense: presentOf(camp.defense, true, around2) };
    const owners0 = ownersMap();
    const ws0 = warState(owners0);
    const banners = new Map(q.buffsOf.all(b.id).filter((x) => x.kind === 'banner').map((x) => [x.faction, x.pct])); // Bannière de ralliement
    const wards = new Map(q.wardsAt.all(T, Date.now()).map((x) => [x.faction, x.pct])); // bâton Ward
    const exiles = new Set(q.exilesAll.all().map((r) => r.user_id));
    const relCache = new Map();
    const relMemo = (uid) => { if (!relCache.has(uid)) relCache.set(uid, relBonuses(uid)); return relCache.get(uid); };
    const odCache = new Map();
    const odMemo = (uid) => { if (!odCache.has(uid)) odCache.set(uid, overdriveOf(uid)); return odCache.get(uid); };
    const pairMemo = new Map();
    const partnerCache = new Map();
    const partnersOf = (side, f) => {
      const k = `${side}:${f}`;
      if (!partnerCache.has(k)) partnerCache.set(k, [...new Set(rows.filter((x) => x.side === side && x.kind === 'action' && x.faction === f && typeof x.user_id === 'number').map((x) => x.user_id))]);
      return partnerCache.get(k);
    };
    // PV : un combattant blessé frappe moins fort (malus selon ses PV au moment du calcul).
    const hpOnNow = hpOn();
    const hpRowMult = (id) => {
      if (!hpOnNow) return 1;
      if (typeof id === 'string' && id.startsWith('g:')) return hpMult(genHpOf(gens.get(id.slice(2))).frac);
      return hpMult(playerHp(id)?.frac ?? 1);
    };
    const fatCache = new Map();
    const fatMemo = (uid) => { if (!fatCache.has(uid)) fatCache.set(uid, hpOnNow ? 1 - fatiguePowerPct(uid) / 100 : 1); return fatCache.get(uid); };
    // Contre-attaque : évaluée à l'ouverture de la bataille.
    const counter = b.boss_power === 0 && counterOn(b.attacker, T, owners0, b.started_at);
    const sums = { attack: 0, defense: 0 };
    const who = { attack: new Set(), defense: new Set() };
    const perUser = new Map();
    const tri = new Map(); // triangle des armes de chaque combattant (et des présents qui n'ont pas encore agi)
    for (const r of rows) {
      who[r.side].add(r.user_id);
      let power = r.power;
      const me = r.kind === 'action' ? people.get(r.user_id) : null; // les renforts payés n'ont pas d'effets de classe
      if (me) {
        const side = r.side;
        const other = side === 'attack' ? 'defense' : 'attack';
        const allies = here[side];
        const enemies = here[other];
        let add = 0;
        for (const e of me.effects) {
          if (e.kind === 'power' && (e.side === 'both' || e.side === side)) add += e.pct;
          else if (e.kind === 'streak') add += Math.min(e.max ?? 100, e.pct * (r.streak || 0));
          else if (e.kind === 'outnumbered' && enemies.length > allies.length) add += e.pct;
          else if (e.kind === 'perAlly' && (!e.side || e.side === side)) add += Math.min(e.max ?? 100, e.pct * near[side].filter((p) => p.id !== me.id).length);
          else if (e.kind === 'perEnemy') add += Math.min(e.max ?? 100, e.pct * enemies.filter((p) => matchesFilter(e.filter, p)).length);
          else if (e.kind === 'presence' && (!e.side || e.side === side) && enemies.some((p) => matchesFilter(e.filter, p))) add += e.pct;
          else if (e.kind === 'warMaster') {
            const levels = enemyLevels(side);
            if (enemies.length && levels.length && me.level >= Math.max(...levels)) add += e.pct;
          } else if (e.kind === 'holyKnight' && b.defender !== boss) {
            add += Math.min(e.repelledMax ?? 100, (e.repelledPct || 0) * statOf(me.id, `${boss}_repelled`));
          } else if (e.kind === 'conquests') add += Math.min(e.max ?? Infinity, e.pct * winsOf(me.faction));
        }
        const tr = triangleOf(me, enemies);
        if (tr) { add += tr.pct; tri.set(me.id, { ...tr, side }); }
        // Auras des alliés présents : chaque porteur compte une fois par effet, dans la limite de auraCap.
        // Gremory : ses auras portent jusqu'à deux cases (effet « reach »), et sur son territoire elles gagnent
        // un pourcentage de l'aura de l'allié le plus fort présent (elle comprise).
        let aura = 0;
        for (const s of within2[side]) {
          const reach = Math.max(0, ...s.effects.filter((e) => e.kind === 'reach').map((e) => e.distance || 0));
          const d = dist(s.territory);
          for (const a of s.effects) {
            if (a.kind !== 'aura') continue;
            if (d > Math.max(a.range === 'territory' ? 0 : 1, reach)) continue;
            if (a.targets && !me.path.some((c) => a.targets.includes(c))) continue;
            if (a.except && me.path.includes(a.except)) continue;
            aura += a.pct;
          }
          if (d === 0) {
            const boost = s.effects.find((e) => e.kind === 'auraBoost');
            if (boost) {
              const strongest = Math.max(0, ...allies.map((p) => fx.sumOf(p.effects, 'aura')));
              aura += (boost.pct / 100) * strongest;
            }
          }
        }
        add += Math.min(AURA_CAP, aura);
        // Bonus de soutien des généraux alliés (Edelgard, Ferdinand, Dimitri, Felix, Annette, Mercedes, Petra).
        if (typeof me.id === 'number') add += relPower(relMemo(me.id), { b, side, T, owners: owners0, rows, here, aura, row: r });
        else if (isGenId(me.id)) add += selfPower(String(me.id).slice(2), { b, side, T, owners: owners0, rows, here, row: r }); // son propre soutien S
        // Soutiens entre joueurs : partenaires du même camp qui combattent du même côté de cette bataille.
        if (typeof me.id === 'number') add += pairPower(me.id, partnersOf(side, r.faction), pairMemo);
        let mult = 1 + add / 100;
        // Malus des ennemis présents : un même effet ne compte qu'une fois, quel que soit le nombre de porteurs.
        const seen = new Set();
        let cut = 0;
        for (const s of enemies) {
          for (const d of s.effects) {
            if (d.kind !== 'debuff' || seen.has(d.id) || (d.target !== 'both' && d.target !== side) || !matchesFilter(d.filter, me)) continue;
            seen.add(d.id);
            cut += d.pct;
          }
        }
        mult = Math.max(0.1, mult - cut / 100);
        // Mage noir : doublé sans autre allié « Moine » sur place, triplé si aucun ennemi n'en a non plus.
        if (me.effects.some((e) => e.kind === 'darkMage') && !allies.some((p) => p.id !== me.id && p.path.includes('monk'))) {
          const dm = me.effects.find((e) => e.kind === 'darkMage');
          mult *= enemies.length && enemies.every((p) => !p.path.includes('monk')) ? (dm.freeFactor || 3) : (dm.factor || 2);
        }
        // Chevalier sacré : sa puissance est multipliée sur un territoire conquis par les Serpents.
        const hk = me.effects.find((e) => e.kind === 'holyKnight');
        if (hk && b.defender === boss) mult *= hk.conqueredFactor || 1;
        power *= mult;
      }
      if (r.kind === 'action') power *= hpRowMult(r.user_id);
      if (r.kind === 'action' && r.side === 'attack' && typeof r.user_id === 'number') power *= fatMemo(r.user_id); // fatigue
      const exiled = exiles.has(r.user_id);
      power *= capMult(r.faction, owners0) * (exiled ? 1 : lordMult(r.faction, r.side));
      if (!exiled) power *= 1 + despPct(r.faction, ws0) / 100; // Force du désespoir
      if (banners.has(r.faction)) power *= 1 + banners.get(r.faction) / 100;
      if (r.side === 'defense' && wards.has(r.faction)) power *= 1 + wards.get(r.faction) / 100;
      // Overdrive : puissance d'attaque totale, et plus encore contre Garreg-Mach.
      const od = r.side === 'attack' && typeof r.user_id === 'number' ? odCfg(odMemo(r.user_id)) : null;
      if (od) power *= (1 + (od.attackPct || 0) / 100) * (T === CH.seat ? 1 + (od.garregPct || 0) / 100 : 1);
      if (counter && r.side === 'attack') power *= 1 + (exiled ? C.counter.attackBonus : counterBonus(b.attacker)) / 100;
      if (r.faction === WF && typeof r.user_id === 'number') power *= 1 + grudgePct(r.side === 'attack' ? b.defender : b.attacker) / 100; // héritage des Loups tombés
      if (r.kind === 'action' && typeof r.user_id === 'number') power *= ashenPowerMult(r.user_id); // Temps figé : en tout dernier
      sums[r.side] += power;
      perUser.set(r.user_id, (perUser.get(r.user_id) || 0) + power);
    }
    for (const s of ['attack', 'defense']) for (const p of here[s]) if (!tri.has(p.id)) { const x = triangleOf(p, here[s === 'attack' ? 'defense' : 'attack']); if (x) tri.set(p.id, { ...x, side: s }); }
    // Chevalier sacré en défense : la puissance d'attaque des Serpents est divisée.
    let bossPower = b.boss_power;
    const holy = here.defense.flatMap((p) => p.effects).find((e) => e.kind === 'holyKnight');
    if (holy && bossPower > 0 && b.attacker === boss) bossPower /= holy.bossDivisor || 1;
    if (bossPower > 0 && b.attacker === boss) bossPower *= 1 - Math.min(90, Math.max(0, ...[...who.defense].filter((id) => typeof id === 'number').map((id) => relSum(relMemo(id), 'bossShield')))) / 100; // Hapi
    // Drapeau : +X % au total du camp de la faction qui l'a planté.
    const flags = new Map(q.buffsOf.all(b.id).filter((x) => x.kind === 'flag').map((x) => [x.faction, x.pct]));
    const flagOf = (fs) => 1 + Math.max(0, ...fs.map((f) => flags.get(f) || 0)) / 100;
    const attack = (bossPower + sums.attack) * flagOf([b.attacker]);
    // Capitale d'origine tenue par sa faction : plus elle a de territoires, plus sa capitale est dure à prendre.
    const defense = (C.baseDefense * importance(T) + (C.npcDefense[b.defender] || 0) + sums.defense) * (1 + buildEffect(T, 'defensePct') / 100) * capitalGuard(T, owners0)
      * (supplyCut(T, ws0) ? 1 - CBS.defensePct / 100 : 1) // lignes de ravitaillement de la faction en tête
      * flagOf(camp.defense);
    // Bonus bruts de soutien (Hubert en attaque, Dedue en défense) : le meilleur de chaque camp s'ajoute aux chances.
    const rawOf = (side, kind) => Math.max(0, ...[...who[side]].map((id) => (typeof id === 'number' ? relSum(relMemo(id), kind) : isGenId(id) ? selfRaw(String(id).slice(2), kind) : 0)));
    const raw = attack / (attack + defense) + (b.help || 0) / 100 + (rawOf('attack', 'rawAttack') - rawOf('defense', 'rawDefense')) / 100;
    let chance = Math.min(C.maxChance, Math.max(C.minChance, raw));
    let decisive = null;
    if (C.decisive && raw >= C.decisive) { chance = 1; decisive = 'win'; } else if (C.decisive && raw <= 1 - C.decisive) { chance = 0; decisive = 'lose'; }
    if (b.ashen) { const vsAttack = b.ashen === b.attacker; chance = vsAttack ? 0 : 1; decisive = vsAttack ? 'lose' : 'win'; } // Démon cendré : on ne le bat pas
    return { chance, decisive, counter, attack, defense, attackers: who.attack.size, defenders: who.defense.size, perUser, tri };
  }
  const battleInfo = (b) => battleDetail(b);

  function startBattle(territory, attacker, defender, t, bossPower = 0, generalId = null, actorId = null) {
    const info = q.insertBattle.run(currentCampaign().id, territory, attacker, defender, bossPower, t, t + C.battleTurns * TURN_MS);
    const id = Number(info.lastInsertRowid);
    if (generalId) q.setBattleGeneral.run(generalId, id);
    // Les garnisons posées avant l'attaque comptent dans la bataille.
    if (defender) q.attachGarrison.run(id, territory, defender, t);
    for (const f of defenseCamps(defender, attacker)) for (const p of q.factionPlayers.all(f)) notify(p.user_id, 'territory_attacked', { territory, faction: attacker });
    journal('battle_started', { territory, attacker, defender, battle: id, ...(generalId ? { general: generalId } : {}), ...(actorId ? { actor: actorId } : {}) }, t);
    return q.openBattle.get(territory);
  }

  // Voleur : à chaque conquête, chaque voleur prend de l'or à chaque défenseur du territoire
  // (ceux qui ont défendu et ceux qui s'y trouvaient). L'or volé n'est pas augmenté par les bonus d'or.
  function stealGold(b, attackers) {
    if (!b.defender) return;
    const thieves = attackers.map((uid) => ({ uid, gold: fx.sumOf(effectsOfUser(uid), 'steal', 'gold') })).filter((x) => x.gold > 0);
    if (!thieves.length) return;
    const victims = new Set(q.sideUsers.all(b.id, 'defense').map((r) => r.user_id));
    for (const p of q.factionPlayers.all(b.defender)) if (p.territory === b.territory) victims.add(p.user_id);
    for (const th of thieves) {
      let loot = 0;
      for (const v of victims) {
        const take = Math.min(th.gold, q.gold.get(v)?.gold || 0);
        if (take <= 0) continue;
        q.takeGold.run(take, v);
        loot += take;
        notify(v, 'robbed', { gold: take });
      }
      if (loot) { q.addGoldRaw.run(loot, th.uid); notify(th.uid, 'loot', { gold: loot }); }
    }
  }
  // Ashe (Voleur repenti) : après une attaque réussie, `gold` or pris à chaque défenseur vaincu de la bataille.
  function robDefenders(uid, b, gold) {
    let loot = 0;
    for (const { user_id: v } of q.sideUsers.all(b.id, 'defense')) {
      const take = Math.min(gold, q.gold.get(v)?.gold || 0);
      if (take <= 0) continue;
      q.takeGold.run(take, v);
      loot += take;
      notify(v, 'robbed', { gold: take });
    }
    if (loot) { q.addGoldRaw.run(loot, uid); notify(uid, 'loot', { gold: loot }); }
  }
  // Alois (Blague de papa) : une défense réussie soigne tous les alliés présents sur le territoire (joueurs et généraux).
  function healAlliesHere(territory, faction, pts) {
    for (const p of q.factionPlayers.all(faction)) if (p.territory === territory && q.state.get(p.user_id)?.status === 'alive') healPlayer(p.user_id, pts);
    for (const g of q.generals.all()) if (g.status === 'alive' && g.faction === faction && g.territory === territory && GEN.has(g.gid)) healGeneral(g, pts);
  }

  function resolveBattle(b, t, forced = null) {
    const { chance, decisive } = battleDetail(b);
    let success = forced === 'fail' ? false : roll() < chance; // dernier attaquant parti face à des défenseurs : défaite
    let wear = hpOn() ? computeWear(b, success, decisive, chance) : null;
    // Victoire à la Pyrrhus : tous les attaquants (joueurs et généraux) tomberaient : le territoire n'est pas conquis.
    if (success && wear) {
      const atk = [...wear].filter(([, w]) => w.side === 'attack');
      if (atk.length && atk.every(([id, w]) => wouldFall(id, w))) {
        success = false;
        wear = computeWear(b, false, decisive, chance);
        journal('pyrrhic', { territory: b.territory, attacker: b.attacker, faction: b.defender }, t);
        for (const [id] of atk) if (typeof id === 'number') notify(id, 'pyrrhic', { territory: b.territory });
      }
    }
    q.closeBattle.run(t, success ? 1 : 0, chance, b.id);
    // Fimbulvetr (patch 4.7) : les ennemis engagés contre un porteur ont leur réserve d'actions divisée par 2 jusqu'à leur capitale.
    for (const [mine, other] of [['attack', 'defense'], ['defense', 'attack']]) {
      const frost = q.sideActors.all(b.id, mine).some(({ user_id: uid }) => typeof uid === 'number' && userKitEffects(uid).some((e) => e.kind === 'frostbite'));
      if (frost) for (const { user_id: uid } of q.sideActors.all(b.id, other)) freezePlayer(uid, t);
    }
    // Points de compétence : 1 par bataille menée dans sa classe actuelle, 2 si elle est gagnée.
    for (const s of ['attack', 'defense']) for (const { user_id: uid } of q.sideActors.all(b.id, s)) addSkill(uid, s === (success ? 'attack' : 'defense') ? SK.win : SK.battle);
    battleSupport(b, success ? 'attack' : 'defense', t); // +20 de soutien avec les généraux alliés vainqueurs
    {
      const winSide = success ? [b.attacker] : defenseCamps(b.defender, b.attacker);
      const fl = q.buffsOf.all(b.id).find((x) => x.kind === 'flag' && winSide.includes(x.faction));
      const def = fl && IT.list.find((x) => x.flagPct);
      if (fl) q.truceSet.run(b.territory, t + hours(def?.flagShieldHours ?? 24, 'ITEM_FLAG_MS'));
    }
    metric(success ? 'battles_attack_won' : 'battles_defense_won', 1);
    const scale = importance(b.territory);
    const wsB = warState(); // avant le changement de maître
    const bountyMult = 1 + (CBB.rewardPct || 0) / 100;
    const vsBoss = b.attacker === C.boss.faction || b.defender === C.boss.faction; // bataille contre les Serpents
    // Gains d'un joueur : base de la bataille, puis effets de classe (Brigand, Guerrier, Chevalier sacré) et malus d'exil.
    const payout = (uid, base, conquest) => {
      const eff = effectsOfUser(uid);
      let gold = base.gold;
      let xp = base.xp + fx.sumOf(eff, 'renownPerWin', 'xp');
      if (conquest) gold *= 1 + fx.sumOf(eff, 'conquestGold') / 100;
      const hk = eff.find((e) => e.kind === 'holyKnight');
      if (hk && vsBoss) { gold += hk.gold || 0; xp += hk.xp || 0; }
      return { gold: Math.round(gold), xp: Math.round(xp) }; // le malus d'exil est appliqué par grant
    };
    const shown = (uid, pd) => ({ gold: Math.round(pd.gold * exileMult(uid)), xp: Math.round(pd.xp * exileMult(uid)) });
    if (success) {
      q.setOwner.run(b.attacker, iso(), b.territory);
      // Territoire tout juste conquis : intouchable pendant conquestShieldHours (2 h de jeu).
      {
        const ms = process.env.CONQUEST_SHIELD_MS !== undefined ? Number(process.env.CONQUEST_SHIELD_MS) : Math.round((Number(C.conquestShieldHours ?? 2) * 60 * TURN_MS) / C.turnMinutes);
        if (ms > 0) q.truceSet.run(b.territory, Math.max(q.truceGet.get(b.territory)?.until || 0, t + ms));
      }
      levelCache = null; // niveaux des généraux recalculés après chaque conquête
      battleWear(b, true, decisive, t, wear); // PV : après le changement de camp, un défenseur à 0 PV ne réapparaît pas sur le territoire perdu
      q.setMeta.run('conquest', '1'); // les généraux ne partent en campagne qu'après une première conquête
      q.buildClear.run(b.territory); // les constructions ne survivent pas à la conquête
      fp(b.attacker, 'conquests');
      if (ANNEX.has(b.territory)) fp(b.attacker, 'annex');
      if (CAPITALS.has(b.territory) && C.capitals[b.defender] === b.territory) fp(b.attacker, 'capital');
      addGauge(b.attacker, C.gauge.perWin);
      q.dropGarrison.run(b.territory, t);
      journal('territory_taken', { territory: b.territory, faction: b.attacker, from: b.defender, battle: b.id }, t);
      const perkMult = perks(b.attacker).rewardMultiplier || 1; // gains accrus des Loups de cendre, pas pour leurs exilés
      const reward = { gold: C.attackRewards.gold * scale, xp: C.attackRewards.xp * scale };
      // Prime sur le leader : un territoire pris à la faction en tête rapporte plus, et des points de faction.
      const bountyAtk = !!b.defender && b.defender === wsB.leader && b.attacker !== wsB.leader;
      if (bountyAtk) fp(b.attacker, 'bounty');
      const attackers = q.sideUsers.all(b.id, 'attack').map((r) => r.user_id);
      for (const uid of attackers) {
        const m = isExile(uid) ? 1 : perkMult * (bountyAtk ? bountyMult : 1); // pas de prime pour un exilé
        const rbw = relBonuses(uid);
        const paid = payout(uid, { gold: reward.gold * m * (1 + relSum(rbw, 'winGold') / 100), xp: reward.xp * m * (1 + relSum(rbw, 'attackXp') / 100) }, true);
        grant(uid, paid.gold, paid.xp, 'conquest');
        const asheGold = relSum(rbw, 'stealGold'); // Ashe
        if (asheGold) robDefenders(uid, b, asheGold);
        score(uid, C.ranking.victory);
        onEvent(uid, 'battle_won');
        notify(uid, 'territory_conquered', { territory: b.territory, ...shown(uid, paid) });
      }
      stealGold(b, attackers);
      // Séries et exploits en solo (missions spéciales) : seules les actions d'attaque ou de défense comptent, pas les renforts payés.
      const atk = q.sideActors.all(b.id, 'attack').map((r) => r.user_id);
      const retake = !!b.defender && b.defender !== b.attacker && startFaction(terr(b.territory)) === b.attacker;
      for (const uid of atk) {
        cm(uid, 'conquest');
        if (b.territory === C.keyTerritory) cm(uid, 'garreg_conquest');
        if (retake) cm(uid, 'retake');
        if (ANNEX.has(b.territory)) cm(uid, 'annex_conquest');
      }
      for (const uid of atk) streak(uid, 'atk_streak', true);
      if (atk.length === 1 && ctx.countStat) ctx.countStat(atk[0], 'solo_attacks');
      battleFeats(b, true, b.attacker, chance, t);
      for (const { user_id: uid } of q.sideActors.all(b.id, 'defense')) streak(uid, 'def_streak', false);
      // Dernier territoire d'une faction : ceux qui l'ont défendu reçoivent la distinction « Dernier rempart ».
      if (b.defender && PLAYABLE.has(b.defender) && !perks(b.defender).neverOut) {
        const left = ownersMap();
        if (!TERR.some((x) => left.get(x.id) === b.defender)) {
          for (const { user_id: uid } of q.sideUsers.all(b.id, 'defense')) award(uid, 'last_stand');
        }
      }
      if (b.defender) {
        // Les défenseurs présents sur place doivent se replier, sinon ils tombent. Effets des vainqueurs sur ce repli :
        // l'Archer raccourcit le délai, l'Archer d'élite taxe ceux qui échouent.
        const present = [];
        for (const p of q.factionPlayers.all(b.defender)) {
          notify(p.user_id, 'territory_lost', { territory: b.territory, faction: b.attacker });
          if (p.territory === b.territory) present.push(p.user_id);
        }
        forceRetreat(present, b.defender, 1, attackers.flatMap((uid) => effectsOfUser(uid)), t);
      }
      settleGenerals(b, true, null, t);
      generalsWear(b, true, decisive, t, wear);
      if (hpOn()) for (const c of q.generalContribs.all(b.id)) { // Ashe : chaque défenseur vaincu lui rend des PV
        const s = c.side === 'attack' && selfKind(c.gid, 'winHeal');
        const g = s && q.general.get(c.gid);
        if (!g || g.status !== 'alive') continue;
        const n = q.sideActors.all(b.id, 'defense').length + q.generalContribs.all(b.id).filter((x) => x.side === 'defense').length;
        if (n) { const gh = genHpOf(g); storeGenHp(g, Math.min(gh.max, gh.cur + s.value * n), gh.max); }
      }
      if (b.general === CH.immaculate) nabateanBreath(b, t); // Souffle des Nabatéens
      if (b.general === CH.immaculate && b.territory === CH.seat && awakening()) awakeningOver(true, b, t);
    } else {
      // Défense assurée en partie par les gardiens du territoire (Loups de cendre pour l'Église) : c'est eux qui en profitent.
      const guard = Object.keys(guardians).find((f) => guardians[f] === b.defender && q.defenderFactions.all(b.id).some((r) => r.faction === f));
      if (guard) q.setCredit.run(guard, b.id);
      battleWear(b, false, decisive, t, wear); // PV : un attaquant à 0 PV est déjà mis hors de combat, il n'a pas à se replier
      // Une attaque ratée a un prix : les attaquants restés sur place doivent se replier à temps, sinon ils tombent (retour plus cher).
      const stuck = q.sideActors.all(b.id, 'attack').map((r) => r.user_id).filter((uid) => {
        const st = q.state.get(uid);
        return st && st.status === 'alive' && st.territory === b.territory;
      });
      forceRetreat(stuck, b.attacker, C.revive.attackerMultiplier ?? 1, q.sideActors.all(b.id, 'defense').flatMap((r) => effectsOfUser(r.user_id)), t);
      settleGenerals(b, false, guard || b.defender, t);
      generalsWear(b, false, decisive, t, wear);
      // Raid des Serpents mené par un général : repoussé, il meurt.
      if (b.general === CH.immaculate) {
        immacLost(guard || b.defender, t);
        if (b.territory === CH.seat) waveRepelled(b, guard || b.defender, t); // assaut de l'Immaculée repoussé
      } else if (b.general) {
        const gr = q.general.get(b.general);
        if (gr && gr.status === 'alive' && !(gr.retreat_until > t)) defeatGeneral(gr, q.sideActors.all(b.id, 'defense').map((r) => r.user_id), guard || b.defender, b, t);
      }
      journal('attack_repelled', { territory: b.territory, attacker: b.attacker, faction: guard || b.defender, battle: b.id }, t);
      fp(guard || b.defender, 'defenses');
      addGauge(guard || b.defender, C.gauge.perWin);
      for (const { user_id: uid } of q.sideUsers.all(b.id, 'attack')) notify(uid, 'attack_failed', { territory: b.territory });
      for (const { user_id: uid } of q.sideActors.all(b.id, 'attack')) streak(uid, 'atk_streak', false);
      const def = q.sideActors.all(b.id, 'defense').map((r) => r.user_id);
      for (const uid of def) { streak(uid, 'def_streak', true); cm(uid, 'defense'); }
      if (def.length === 1 && ctx.countStat) ctx.countStat(def[0], 'solo_defenses');
      battleFeats(b, false, guard || b.defender, chance, t);
      const reward = { gold: C.defenseRewards.gold * scale, xp: C.defenseRewards.xp * scale };
      const bountyDef = !!b.attacker && b.attacker === wsB.leader; // attaque de la faction en tête repoussée
      let aloisHeal = 0;
      for (const { user_id: uid } of q.sideUsers.all(b.id, 'defense')) {
        const rbd = relBonuses(uid);
        aloisHeal = Math.max(aloisHeal, relSum(rbd, 'defenseHeal'));
        const bm = bountyDef && !isExile(uid) ? bountyMult : 1;
        const paid = payout(uid, { gold: reward.gold * bm * (1 + relSum(rbd, 'winGold') / 100), xp: reward.xp * bm }, false); // Sylvain
        grant(uid, paid.gold, paid.xp, 'defense');
        score(uid, C.ranking.victory);
        onEvent(uid, 'battle_won');
        notify(uid, 'territory_defended', { territory: b.territory, ...shown(uid, paid) });
        // Attaque d'une faction non jouable (Serpents des Ténèbres) repoussée : compté pour le joueur, sans limite de campagne.
        if (!PLAYABLE.has(b.attacker) && ctx.countStat) ctx.countStat(uid, `${b.attacker}_repelled`);
      }
      for (const c of q.generalContribs.all(b.id)) if (c.side === 'defense') aloisHeal = Math.max(aloisHeal, selfKind(c.gid, 'defenseHeal')?.value || 0); // Alois lui-même
      if (aloisHeal && hpOn()) healAlliesHere(b.territory, guard || b.defender, aloisHeal); // Alois
    }
  }

  // Heures calmes : aucun mini-boss n'apparaît entre `from` (inclus) et `to` (exclu), à l'heure du fuseau `timezone`.
  // Les batailles déjà commencées continuent. TEST_HOUR force l'heure pour les tests.
  function quietHour(ms) {
    const qh = C.boss.quietHours;
    if (!qh) return false;
    let hour = Number(process.env.TEST_HOUR);
    if (process.env.TEST_HOUR === undefined || Number.isNaN(hour)) {
      hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: qh.timezone || 'UTC' }).format(ms));
    }
    return qh.from <= qh.to ? hour >= qh.from && hour < qh.to : hour >= qh.from || hour < qh.to;
  }

  // Mini-boss : à chaque nouveau tour, la faction ennemie a une chance d'attaquer un territoire au hasard (pas la nuit).
  // Général des Serpents qui mène le raid : 45 % de chances (les autres raids restent des attaques normales). Epimenides, le dernier,
  // ne vient qu'une fois tous les autres tombés, et alors à coup sûr.
  const SERPENT_GENERAL_CHANCE = process.env.GENERAL_CHANCE !== undefined ? Number(process.env.GENERAL_CHANCE) : G.serpents.chance;
  function pickSerpentGeneral() {
    const pool = q.generals.all().filter((g) => g.faction === C.boss.faction && g.status === 'alive' && GEN.has(g.gid));
    const last = G.serpents.finalBoss;
    const others = pool.filter((g) => g.gid !== last);
    if (!others.length) return pool.find((g) => g.gid === last) || null;
    if (genRand() >= SERPENT_GENERAL_CHANCE) return null;
    return others[Math.floor(genRand() * others.length) % others.length];
  }
  // Faction(s) la(les) plus faible(s) : le moins de territoires parmi celles qui en tiennent encore. Les Serpents ne s'en prennent
  // jamais à elle(s) ; à égalité générale (début de campagne), personne n'est épargné.
  function weakestFactions(owners) {
    const held = new Map();
    for (const x of TERR) if (!ANNEX.has(x.id) && PLAYABLE.has(owners.get(x.id))) held.set(owners.get(x.id), (held.get(owners.get(x.id)) || 0) + 1);
    const counts = [...held.values()];
    if (counts.length < 2) return new Set();
    const min = Math.min(...counts);
    if (counts.every((n) => n === min)) return new Set();
    return new Set([...held].filter(([, n]) => n === min).map(([f]) => f));
  }
  function spawnBosses(t) {
    if (q.meta.get('serpents_gone')?.value === '1' || phase(t) !== 'open') return; // Epimenides est tombé, ou la campagne se clôt
    const turn = Math.floor(t / TURN_MS);
    const last = Number(q.meta.get('boss_turn')?.value ?? turn);
    q.setMeta.run('boss_turn', String(turn));
    for (let i = Math.max(last + 1, turn - 5); i <= turn; i += 1) {
      if (quietHour(i * TURN_MS)) continue; // on regarde l'heure du tour manqué, pas celle de maintenant
      if (Math.random() >= BOSS_CHANCE) continue;
      const open = q.openBattles.all();
      if (open.filter((b) => b.boss_power > 0).length >= C.boss.max) return;
      const owners = ownersMap();
      const busy = new Set(open.map((b) => b.territory));
      const weak = weakestFactions(owners);
      const targets = TERR.filter((x) => !ANNEX.has(x.id) && !busy.has(x.id) && PLAYABLE.has(owners.get(x.id)) && !weak.has(owners.get(x.id)) && !shieldUntil(x.id, owners, t));
      if (!targets.length) return;
      const target = targets[Math.floor(Math.random() * targets.length)];
      const general = pickSerpentGeneral();
      startBattle(target.id, C.boss.faction, owners.get(target.id), t, C.boss.power * importance(target.id) * (general ? GEN.get(general.gid).coef : 1), general ? general.gid : null);
    }
  }

  // ------------------------------------------------------------ Fin de campagne
  // Fin programmée : le dernier jour de fin passé (par défaut le mardi à minuit, heure de Paris). TEST_END_AT la fixe pour les tests.
  function zoneParts(ms, tz) {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
    const o = Object.fromEntries(f.formatToParts(ms).map((p) => [p.type, p.value]));
    return { y: Number(o.year), m: Number(o.month), d: Number(o.day), h: Number(o.hour), min: Number(o.minute), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday) };
  }
  const zoneOffset = (ms, tz) => { const p = zoneParts(ms, tz); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - Math.floor(ms / 60000) * 60000; };
  function lastScheduledEnd(t) {
    if (process.env.TEST_END_AT !== undefined) return Number(process.env.TEST_END_AT);
    const S = C.schedule;
    if (!S) return 0;
    const tz = S.timezone || 'UTC';
    const p = zoneParts(t, tz);
    let back = (p.wd - S.weekday + 7) % 7;
    if (back === 0 && (p.h < S.hour || (p.h === S.hour && p.min < (S.minute || 0)))) back = 7;
    const guess = Date.UTC(p.y, p.m - 1, p.d - back, S.hour, S.minute || 0);
    return guess - zoneOffset(guess - zoneOffset(guess, tz), tz);
  }
  // La campagne en cours a franchi une heure de fin programmée. Une campagne déjà en cours quand la fonction a été activée
  // ne compte qu'à partir de cet instant (meta schedule_from), pour ne pas se terminer d'un coup.
  function scheduledEnd(t) {
    const from = Number(q.meta.get('schedule_from')?.value || 0);
    const started = Math.max(Date.parse(currentCampaign().started_at) || 0, from);
    const boundary = lastScheduledEnd(t);
    return boundary > started && boundary <= t;
  }

  // Phase de la campagne : open, closing (clôture : plus d'attaque, les combats en cours se terminent) ou break (résultats donnés,
  // pause jusqu'à la réouverture : plus aucune action).
  // Prochaine clôture programmée (le premier jour de clôture après t).
  const nextClose = (t) => { const n = lastScheduledEnd(t + 7 * 86_400_000); return n > t ? n : null; };
  const isFinished = () => q.meta.get(`finished:${currentCampaign().id}`)?.value === '1';
  const phase = (t) => (isFinished() ? 'break' : scheduledEnd(t) ? 'closing' : 'open');
  // Réouverture : le lendemain de la clôture à `reopenHour` (heure du fuseau). TEST_RESET_AT la fixe pour les tests.
  function reopenTime(boundary) {
    if (process.env.TEST_RESET_AT !== undefined) return Number(process.env.TEST_RESET_AT);
    const S = C.schedule;
    const tz = S.timezone || 'UTC';
    const p = zoneParts(boundary, tz);
    const guess = Date.UTC(p.y, p.m - 1, p.d + (S.reopenDayOffset ?? 1), S.reopenHour ?? 6, 0);
    return guess - zoneOffset(guess - zoneOffset(guess, tz), tz);
  }
  function checkEnd(t) {
    if (isFinished()) {
      if (t >= Number(q.meta.get('reset_at')?.value || 0)) startNextCampaign(t);
      return null;
    }
    const owners = ownersMap();
    const main = TERR.filter((x) => !ANNEX.has(x.id));
    const first = owners.get(main[0].id);
    if (PLAYABLE.has(first) && main.every((x) => owners.get(x.id) === first)) return endCampaign(first, 'conquest', owners, t);
    // Parmi les factions qui ont des joueurs, une seule n'est pas hors jeu.
    const withPlayers = q.aliveByFaction.all().map((r) => r.faction).filter((f) => PLAYABLE.has(f));
    const inPlay = withPlayers.filter((f) => !isOut(f));
    if (withPlayers.length >= 2 && inPlay.length <= 1) return endCampaign(inPlay[0] || null, 'elimination', owners, t);
    // Clôture : dès que le dernier combat est terminé, on calcule la fin de campagne ; la réouverture suit (pause entre les deux).
    if (scheduledEnd(t) && !q.openBattles.all().length) {
      finishCampaign(null, 'schedule', owners, t);
      q.setMeta.run('reset_at', String(reopenTime(lastScheduledEnd(t))));
    }
    return null;
  }

  // Points de fin de campagne de chaque faction : territoires, part de la carte, survivants, efficacité des joueurs
  // (score gagné hors exil) et, pour les factions en infériorité, victoires et peu de morts. Les exilés ne comptent pour aucune faction.
  function tally(owners) {
    const cid = currentCampaign().id;
    const main = TERR.filter((x) => !ANNEX.has(x.id));
    const survivors = new Map(q.survivors.all().map((r) => [r.faction, r.n]));
    const scores = q.scoresOf.all(cid);
    const F = C.finale;
    const out = {};
    for (const f of PLAYABLE) {
      const held = main.filter((x) => owners.get(x.id) === f).length;
      const pct = Math.round((held / main.length) * 100);
      const members = scores.filter((r) => r.faction === f);
      const regulars = members.filter((r) => !r.exile_faction);
      const parts = [];
      const add = (key, points) => { if (Math.round(points) > 0) parts.push({ key, points: Math.round(points) }); };
      add('territories', held * (perks(f).pointsMultiplier || 1) * F.territory);
      add('map', ([...(F.mapBonus || [])].filter((b) => pct >= b.pct).pop() || {}).points || 0);
      add('survivors', (survivors.get(f) || 0) * F.survivor);
      add('activity', members.reduce((a, r) => a + r.faction_score, 0) * F.activityRatio);
      // Capitales : la sienne tenue, et celles des autres factions prises.
      const myCap = C.capitals[f];
      const enemyCaps = Object.entries(C.capitals).filter(([g, c]) => g !== f && owners.get(c) === f).length;
      add('capital', (myCap && owners.get(myCap) === f ? F.capitalOwn || 0 : 0) + enemyCaps * (F.capitalEnemy || 0));
      add('bounty', fpCount(f, 'bounty') * (CBB.points || 0)); // territoires pris à la faction en tête
      if (f === WF) add('influence', fpCount(f, 'influence') * (W().influence.points || 0)); // Loups de cendre : amitiés nouées et aides
      const obj = objectiveStatus(f, owners);
      if (obj && obj.done) add('objective', obj.points);
      if (perks(f).efficiency && F.efficiency) {
        const e = F.efficiency;
        add('attacks', q.attacksWon.get(cid, f).n * e.attackWon);
        add('defenses', q.defensesWon.get(cid, f, f).n * e.defenseWon);
        const deaths = regulars.reduce((a, r) => a + r.deaths, 0);
        add('lowDeaths', regulars.length ? e.lowDeaths.max * Math.max(0, 1 - deaths / regulars.length / e.lowDeaths.deathsPerPlayer) : 0);
      }
      const pre = parts.reduce((a, p) => a + p.points, 0);
      add('revanche', pre * (history().points.get(f) || 0)); // Revanche : points en plus pour les factions derrière au cumul
      const base = parts.reduce((a, p) => a + p.points, 0);
      // Epimenides ou l'Immaculée abattus par cette faction.
      const mult = Math.round((1 + (q.meta.get(`epi:${f}`) ? G.serpents.pointsBonus || 0 : 0) + (q.meta.get(`immac:${f}`) ? CH.awakening.pointsBonus || 0 : 0)) * 100) / 100;
      // Attaques des Serpents non repoussées : -3 % des points de faction chacune (sans descendre sous 0).
      const raids = q.raidsLost.get(cid, C.boss.faction, f).n;
      const malus = Math.min(100, Math.round(raids * (C.boss.unrepelledMalus ?? 0.03) * 100));
      out[f] = { held, pct, parts, base, mult, raids, malus, total: Math.round(base * mult * (1 - malus / 100)) };
    }
    return out;
  }

  // Fin de saison (toutes les `season.campaigns` campagnes) : faction qui a le plus de points sur la saison, meilleurs joueurs, titres.
  const seasonOf = (campaignId) => Math.ceil(campaignId / C.season.campaigns);
  function seasonTable(first, last, currentGained = null) {
    const totals = {};
    for (const row of db.prepare('SELECT id, summary FROM campaigns WHERE id BETWEEN ? AND ? AND summary IS NOT NULL').all(first, last)) {
      try { for (const [f, n] of Object.entries(JSON.parse(row.summary).points || {})) totals[f] = (totals[f] || 0) + n; } catch { /* campagne sans bilan */ }
    }
    if (currentGained) for (const [f, n] of Object.entries(currentGained)) totals[f] = (totals[f] || 0) + n;
    const players = db.prepare(`SELECT s.user_id, sum(s.score) AS score, c.pseudo, c.faction, c.avatar FROM campaign_scores s JOIN characters c ON c.user_id = s.user_id
                                WHERE s.campaign_id BETWEEN ? AND ? GROUP BY s.user_id HAVING sum(s.score) > 0 ORDER BY score DESC, s.user_id LIMIT 10`).all(first, last);
    return { totals, players };
  }
  function endSeason(lastId, gained) {
    const first = lastId - C.season.campaigns + 1;
    const { totals, players } = seasonTable(first, lastId - 1, gained);
    const ranked = Object.entries(totals).sort((a, b) => b[1] - a[1]);
    const winner = ranked.length && ranked[0][1] > 0 && (!ranked[1] || ranked[0][1] > ranked[1][1]) ? ranked[0][0] : null;
    const withLast = seasonTable(first, lastId).players; // les points de la dernière campagne comptent aussi pour les joueurs
    withLast.slice(0, 3).forEach((r) => award(r.user_id, 'season_champion'));
    if (winner) {
      for (const r of db.prepare(`SELECT s.user_id FROM campaign_scores s JOIN characters c ON c.user_id = s.user_id WHERE s.campaign_id BETWEEN ? AND ? AND c.faction = ?
                                  GROUP BY s.user_id HAVING sum(s.score) > 0`).all(first, lastId, winner)) award(r.user_id, 'season_victor');
    }
    db.prepare('INSERT OR REPLACE INTO seasons (season, data) VALUES (?, ?)').run(seasonOf(lastId), JSON.stringify({ first, last: lastId, winner, totals, players: withLast.map((r) => ({ pseudo: r.pseudo, faction: r.faction, avatar: r.avatar, score: r.score })) }));
    journal('season_ended', { faction: winner, season: seasonOf(lastId) });
  }

  // Clôture : points, récompenses et résultats de chaque participant. La carte ne bouge qu'à la réouverture (startNextCampaign).
  function finishCampaign(winner, reason, owners, t) {
    const detail = tally(owners);
    // Fin programmée : la faction qui a le plus de points l'emporte (égalité : pas de vainqueur).
    if (reason === 'schedule') {
      const ranked = Object.entries(detail).sort((a, b) => b[1].total - a[1].total);
      winner = ranked.length && ranked[0][1].total > 0 && (!ranked[1] || ranked[0][1].total > ranked[1][1].total) ? ranked[0][0] : null;
    }
    const gained = {};
    for (const f of PLAYABLE) {
      gained[f] = detail[f].total + (f === winner ? C.points.win : 0);
      if (gained[f]) q.addPoints.run(f, gained[f]);
    }
    const campaign = currentCampaign();
    // Les meilleurs joueurs de la campagne sont récompensés.
    const podium = q.ranking.all(campaign.id, C.ranking.rewards.length);
    podium.forEach((r, i) => {
      grant(r.user_id, C.ranking.rewards[i], 0, 'ranking');
      notify(r.user_id, 'campaign_rank', { rank: i + 1, gold: C.ranking.rewards[i] });
    });
    // Résultat de chaque participant (fenêtre à la prochaine connexion) et prime d'exil.
    const order = q.ranking.all(campaign.id, 100000).map((r) => r.user_id);
    const standings = Object.entries(detail).map(([f, d]) => ({ faction: f, points: gained[f], pct: d.pct, held: d.held })).sort((a, b) => b.points - a.points);
    for (const r of q.scoresOf.all(campaign.id)) {
      let exileGold = 0;
      if (r.exile_combats > 0 && C.finale.exile?.gold) { exileGold = C.finale.exile.gold; grant(r.user_id, exileGold, 0, 'exile'); }
      const rank = order.indexOf(r.user_id) + 1 || null;
      q.addResult.run(campaign.id, r.user_id, JSON.stringify({
        campaign: campaign.id, reason, winner, faction: r.faction, won: winner === r.faction, exile: r.exile_faction || null,
        factionPoints: gained[r.faction] || 0, parts: detail[r.faction]?.parts || [], mult: detail[r.faction]?.mult || 1,
        raids: detail[r.faction]?.raids || 0, malus: detail[r.faction]?.malus || 0,
        win: r.faction === winner ? C.points.win : 0, standings, score: r.score, rank,
        rankGold: rank && rank <= podium.length ? C.ranking.rewards[rank - 1] : 0, exileGold, at: t,
      }));
    }
    // Objets offerts aux participants des factions qui n'ont pas gagné (la dernière en reçoit un rare en plus).
    {
      const CI = { items: 2, lastRare: 1, ...(IT.campaignEnd || {}) };
      const losers = Object.keys(gained).filter((f) => PLAYABLE.has(f) && f !== winner);
      const last = losers.sort((x, y) => gained[x] - gained[y])[0];
      for (const f of losers) {
        for (const { user_id: uid } of q.participants.all(campaign.id, f)) {
          const got = [];
          for (let k = 0; k < CI.items; k += 1) { const it = rollFrom(IT.giftPool); if (it) got.push(it); }
          if (f === last) for (let k = 0; k < CI.lastRare; k += 1) { const it = rollFrom(TR.rare?.guaranteed); if (it) got.push(it); }
          for (const it of got) giveItem(uid, it);
          if (got.length) notify(uid, 'campaign_items', { items: got.join(',') });
        }
      }
    }
    // Patch 4.7 : récompenses selon la place de la faction (distinction et titre, or, plumes de hibou), pour tous ses participants.
    {
      const PR = C.finale.placeRewards || [];
      const order = Object.keys(gained).filter((f) => PLAYABLE.has(f)).sort((a, b) => gained[b] - gained[a]);
      order.forEach((f, i) => {
        const r = PR[i];
        if (!r) return;
        for (const { user_id: uid } of q.participants.all(campaign.id, f)) {
          if (r.gold) grant(uid, r.gold, 0, 'place');
          if (r.feathers) giveItem(uid, 'owl-feather', r.feathers);
          if (r.distinction) award(uid, r.distinction);
          notify(uid, 'campaign_place', { place: i + 1, gold: r.gold || 0, feathers: r.feathers || 0 });
        }
      });
    }
    // Objectif de faction atteint : prime d'or pour ses participants.
    for (const f of PLAYABLE) {
      const obj = objectiveStatus(f, owners);
      if (!obj || !obj.done || !obj.gold) continue;
      for (const { user_id: uid } of q.participants.all(campaign.id, f)) { grant(uid, obj.gold, 0, 'objective'); notify(uid, 'objective_done', { gold: obj.gold }); }
    }
    // Exploits de fin de campagne (missions spéciales).
    if (ctx.countStat) {
      if (winner) {
        for (const { user_id: uid } of q.participants.all(campaign.id, winner)) {
          ctx.countStat(uid, 'campaigns_won');
          if (reason === 'conquest') ctx.countStat(uid, 'campaigns_conquest');
        }
        const best = q.mvp.get(campaign.id, winner);
        if (best) ctx.countStat(best.user_id, 'campaigns_mvp');
      }
      for (const r of q.ranking.all(campaign.id, 3)) ctx.countStat(r.user_id, 'campaigns_top3');
      for (const r of q.flawless.all(campaign.id)) ctx.countStat(r.user_id, 'campaigns_flawless');
    }
    const top = podium.map((r) => ({ pseudo: r.pseudo, faction: r.faction, avatar: r.avatar, score: r.score }));
    q.setMeta.run('summary', JSON.stringify({ reason, winner, points: gained, detail, top }));
    if (podium[0]) award(podium[0].user_id, 'campaign_mvp');
    if (campaign.id % C.season.campaigns === 0) endSeason(campaign.id, gained);
    for (const c of q.chars.all()) {
      notify(c.user_id, winner ? 'campaign_end' : 'campaign_end_draw', { faction: winner, points: gained[c.faction] || 0 });
    }
    q.setMeta.run(`finished:${campaign.id}`, '1');
    return winner;
  }
  // Réouverture : la carte revient à son état de départ, les généraux reprennent leur poste, une nouvelle campagne commence.
  function startNextCampaign(t) {
    const campaign = currentCampaign();
    let summary = {};
    try { summary = JSON.parse(q.meta.get('summary')?.value || '{}'); } catch { summary = {}; }
    const winner = summary.winner || null;
    q.endCampaign.run(iso(), winner, JSON.stringify(summary), campaign.id);
    // Remise à zéro : carte de départ, plus aucune bataille, tous les joueurs reviennent dans leur capitale, généraux à leur poste.
    for (const x of TERR) q.setOwner.run(startFaction(x), iso(), x.id);
    q.closeAllBattles.run(t);
    q.clearContributions.run();
    q.clearStates.run();
    db.exec("DELETE FROM territory_builds; DELETE FROM pings; DELETE FROM truces; DELETE FROM battle_overtime; DELETE FROM campaign_meta WHERE key LIKE 'wolf%' OR key LIKE 'merc:%'");
    perkMemo.clear();
    db.exec('DELETE FROM chat_reactions; DELETE FROM chat_reads; DELETE FROM chat_messages'); // la messagerie repart de zéro à chaque campagne
    q.clearFactionMeta.run();
    // Armes et objets mythiques lâchés par les généraux : temporaires, repris à la fin de la campagne (les autres restent).
    const returned = new Map();
    for (const r of q.trophiesHeld.all()) returned.set(r.user_id, [...(returned.get(r.user_id) || []), r.weapon]);
    q.unequipTrophies.run();
    q.dropTrophies.run();
    for (const [uid, list] of returned) { notify(uid, 'trophies_returned', { items: list.join(',') }); ensureWeapons(uid); }
    q.dropLootChests.run(); // et les coffres de butin non ouverts disparaissent
    q.newCampaign.run(iso());
    // PV : activés à la première campagne d'une nouvelle saison (start = 'season').
    const nid = currentCampaign().id;
    if (HP.enabled && (process.env.HP_START || HP.start) === 'season' && !q.meta.get('hp_from') && (nid - 1) % C.season.campaigns === 0) q.setMeta.run('hp_from', String(nid));
    resetGenerals(t);
    journal('campaign_ended', { faction: winner }, t);
    updateFactions(ownersMap(), t);
    for (const c of q.chars.all()) ensurePlayer(c.user_id);

    return { winner };
  }
  function endCampaign(winner, reason, owners, t) {
    const w = finishCampaign(winner, reason, owners, t);
    startNextCampaign(t);
    return { winner: w, reason };
  }

  // Met le monde à jour : batailles arrivées à terme, replis expirés, factions hors jeu, mini-boss, fin de campagne.
  let ticking = false;
  let lastFreeze = 0;
  let lastGenTick = 0;
  const GEN_TICK_MS = process.env.GEN_TICK_MS !== undefined ? Number(process.env.GEN_TICK_MS) : 1000; // 0 en test : réaction immédiate
  function tick(t = Date.now()) {
    if (ticking) return;
    ticking = true;
    try {
      currentCampaign();
      for (const b of q.dueBattles.all(t)) resolveBattle(b, t);
      flushFeats();
      if (phase(t) === 'break') { checkEnd(t); return; } // pause entre deux campagnes : plus rien ne bouge
      for (const { user_id: uid, retreat_penalty: snipe, fall_mult: mult } of q.retreatDue.all(t)) woundPlayer(uid, mult || 1, snipe || 0, t);
      q.dropGarrison.run('', t);
      updateFactions(ownersMap(), t);
      // Généraux vaincus dont les vainqueurs n'ont pas tranché à temps : ils meurent.
      for (const v of q.verdicts.all()) if (v.expires_at <= t) decideVerdict(v.gid, false, t);
      // L'IA des généraux ne tourne qu'une fois par seconde au plus : tick() est appelé à chaque requête.
      if (t - lastGenTick >= GEN_TICK_MS) { lastGenTick = t; generalsTick(t); }
      // Les joueurs tombés dont la faction est hors jeu gardent leur série de missions du jour.
      if (ctx.freezeStreaks && t - lastFreeze > 60_000) {
        lastFreeze = t;
        const ids = q.deadPlayers.all().filter((r) => isOut(r.faction)).map((r) => r.user_id);
        if (ids.length) ctx.freezeStreaks(ids);
      }
      spawnBosses(t);
      ashenTick(t);
      hpTick(t);
      churchTick(t);
      overdriveTick(t);
      crushTick(t);
      giftTick(t);
      treasureTick(t);
      // Quelques heures avant la clôture : tout le monde est prévenu que tout se joue maintenant (notification et push).
      const nc = phase(t) === 'open' ? nextClose(t) : null;
      const cidW = currentCampaign().id;
      if (nc && nc - t <= (C.endWarningHours || 0) * 3_600_000 && !q.meta.get(`warned:${cidW}`)) {
        q.setMeta.run(`warned:${cidW}`, '1');
        for (const c of q.chars.all()) notify(c.user_id, 'campaign_ending', { hours: C.endWarningHours });
      }
      checkEnd(t);
    } finally { ticking = false; }
  }

  // ------------------------------------------------------------ Ce que voit le joueur
  // Patch 4.7 : à chaque nouvelle campagne, pendant windowHours, chaque joueur choisit sa faction (une fois). Choisir une faction
  // qui n'est pas première aux points cumulés donne de l'or, de la renommée et un objet ou un buff (Faible, Fort, Légendaire).
  function pickWindow(t = Date.now()) {
    if (phase(t) !== 'open') return null;
    const until = (Date.parse(currentCampaign().started_at) || 0) + FP().windowHours * 3_600_000;
    return t < until ? until : null;
  }
  // Place de chaque faction jouable aux points cumulés (ex aequo : même place ; tout le monde à 0 : tous premiers).
  function pickOptions() {
    const pts = new Map(q.points.all().map((r) => [r.faction, r.points]));
    const fs = [...PLAYABLE];
    const P = FP();
    return fs.filter((f) => !isOut(f)).map((f) => {
      const rank = 1 + fs.filter((x) => (pts.get(x) || 0) > (pts.get(f) || 0)).length;
      const tier = P.tiers[rank - 1] || null;
      return { faction: f, rank, tier, gold: tier ? P.gold[tier] || 0 : 0, xp: tier ? P.xp[tier] || 0 : 0, ...(config.factions.find((x) => x.id === f)?.secret ? { secret: true } : {}) };
    });
  }
  const perkRoll = () => (process.env.TEST_PERK_ROLL !== undefined ? Number(process.env.TEST_PERK_ROLL) : Math.random());
  // Objet ou buff au hasard dans la réserve du palier (objets maniables par sa classe ; TEST_PERK force un « weapon:id » ou « buff:id »).
  function rollPerk(userId, tier) {
    const P = FP();
    const pool = P.pools[tier] || {};
    if (process.env.TEST_PERK) { const [k, id] = process.env.TEST_PERK.split(':'); return { [k]: id }; }
    const ch = q.char.get(userId);
    const usable = usableTypes(ch.class, fx.pathOf(ch), userId);
    const items = (pool.items || []).filter((id) => WEAP.has(id) && (WEAP.get(id).gear || usable.has(WEAP.get(id).type)));
    const buffs = (pool.buffs || []).filter((id) => P.buffs[id]);
    const r = perkRoll();
    if (items.length && (!buffs.length || r < 0.5)) return { weapon: items[Math.floor(perkRoll() * items.length) % items.length] };
    return buffs.length ? { buff: buffs[Math.floor(perkRoll() * buffs.length) % buffs.length] } : null;
  }
  function factionPickPayload(userId, t = Date.now()) {
    const ch = q.char.get(userId);
    if (!ch) return null;
    const cid = currentCampaign().id;
    const done = q.pickGet.get(userId, cid);
    const until = pickWindow(t);
    if (done) {
      let reward = null;
      try { reward = JSON.parse(done.reward || 'null'); } catch { reward = null; }
      return { done: true, until, faction: done.to_faction, switched: done.from_faction !== done.to_faction, tier: done.tier, reward };
    }
    if (!until) return null;
    const ps = q.state.get(userId);
    const scored = (q.myScore.get(cid, userId)?.score || 0) > 0;
    return { open: true, until, current: ch.faction, canSwitch: !scored && !ps?.exile_faction, options: pickOptions() };
  }
  function playerPayload(userId, t = Date.now()) {
    const regenGold = ensurePlayer(userId) ? collectRegen(userId, t) : 0;
    const ps = ensurePlayer(userId);
    if (!ps) return null;
    ensureWeapons(userId); // armes par défaut, arme équipée valide
    const stipend = dailyStipend(userId, t); // Lorenz
    const s = settle(ps, t);
    const ch = q.char.get(userId);
    const side = ps.exile_faction || ch.faction; // camp pour lequel il combat
    return {
      now: t, // heure du serveur, pour que l'app affiche des comptes à rebours justes
      territory: ps.territory || null, status: ps.status, retreatUntil: ps.retreat_until,
      actions: s.actions, maxActions: s.max, nextActionAt: s.next, inCombat: inCombat(userId, t), chatUnread: chatUnreadTotal(userId),
      regenGold, stipend, // or gagné à l'instant grâce à Hilda (actions rendues par le compteur)
      hp: hpPayload(userId, ps, ch, t), // points de vie (null tant qu'ils ne sont pas activés)
      rewardDebuff: ps.reward_debuff || 0, // actions restantes pendant lesquelles les récompenses sont réduites (téléportation)
      faction: side, exile: !!ps.exile_faction,
      factionOut: isOut(side), reviveAsked: !!ps.revive_asked,
      // Pour la fenêtre de game over : campagne, nombre de chutes dans cette campagne, coût de retour majoré (attaque ratée).
      campaignId: currentCampaign().id, deaths: q.myDeaths.get(currentCampaign().id, userId)?.deaths || 0, fallMult: ps.fall_mult || 1,
      factionPick: factionPickPayload(userId, t), title: q.titleOf.get(userId)?.title || null, frozen: !!q.state.get(userId)?.frozen,
    };
  }

  function rankingPayload(userId) {
    const cid = currentCampaign().id;
    const mine = q.myScore.get(cid, userId)?.score || 0;
    return {
      top: q.ranking.all(cid, 10).map((r, i) => ({ rank: i + 1, pseudo: r.pseudo, faction: r.faction, avatar: r.avatar, score: r.score, me: r.user_id === userId })),
      me: { score: mine, rank: mine > 0 ? q.betterScores.get(cid, mine).n + 1 : null },
      rewards: C.ranking.rewards,
    };
  }

  function mapPayload(userId, t = Date.now()) {
    const owners = ownersMap();
    const battles = new Map(q.openBattles.all().map((b) => [b.territory, b]));
    // Joueurs présents sur chaque territoire. Les factions à « hiddenAtBase » (Loups de cendre) sont invisibles sur leur base
    // tant que leurs membres n'y attaquent ni n'y défendent, sauf pour le joueur lui-même.
    const hidden = new Set(Object.entries(C.underdogs).filter(([, u]) => u.hiddenAtBase).map(([f]) => `${f}:${C.homeBases[f]}`));
    const engaged = new Set(q.engaged.all(t).map((r) => `${r.user_id}:${r.territory}`));
    const hpOnMap = hpOn();
    const ordered = new Set(q.orders.all().map((o) => o.gid));
    const occupants = new Map();
    const presence = new Map();
    const seat = (territory, o) => {
      if (!occupants.has(territory)) { occupants.set(territory, []); presence.set(territory, {}); }
      occupants.get(territory).push(o);
      if (o.faction) presence.get(territory)[o.faction] = (presence.get(territory)[o.faction] || 0) + 1;
    };
    for (const r of q.occupants.all()) {
      if (r.user_id !== userId && !r.exile_faction && hidden.has(`${r.faction}:${r.territory}`) && !engaged.has(`${r.user_id}:${r.territory}`)) continue;
      seat(r.territory, { pseudo: r.pseudo, avatar: r.avatar, faction: r.faction, class: r.class, level: renown(r.xp).level, me: r.user_id === userId, weapon: equippedWeapon(r.user_id)?.weapon.id || null, retreating: r.status === 'retreating', ...(hpOnMap ? (() => { const h = playerHp(r.user_id) || { cur: 0, max: 0, frac: 1 }; return { hp: hpPct(h), hpCur: h.cur, hpMax: h.max }; })() : { hp: null }), ...(r.poisoned ? { poisoned: true } : {}) });
    }
    // Les généraux se voient comme les joueurs ; ceux des factions cachées sur leur base ne se montrent que s'ils y combattent.
    const genEngaged = new Set(q.generalsEngaged.all().map((r) => `${r.gid}:${r.territory}`));
    const seatedGens = new Set();
    const genSeat = (g, territory, fac = null) => {
      seatedGens.add(g.gid);
      const f = g.faction || fac || null;
      seat(territory, { pseudo: GEN.get(g.gid).name, gid: g.gid, avatar: GEN.get(g.gid).avatar, faction: f, class: genClass(g.gid), level: genLevel(g), firedUp: firedUp(g), me: false, weapon: genWeapon(g.gid)?.id || null, wtype: genWeaponType(g.gid), retreating: false, general: true, lord: isLord(g),
        ...(isMerc(g) ? { npc: 'merc', ...(mercContract() ? { hired: mercContract().faction } : {}) } : isWolf(g) ? { npc: 'wolf', ...(wolfWeakUntil(g.gid) > Date.now() ? { weak: true } : {}), ...(g.retreat_until > Date.now() && territory === W().abyss ? { abyss: true } : {}) } : g.gid === CH.immaculate ? { npc: 'immaculate' } : f === CH.faction ? { npc: 'church' } : f === C.boss.faction ? { npc: 'serpent' } : {}),
        ...(hpOnMap ? (() => { const h = genHpOf(g); return { hp: hpPct(h), hpCur: h.cur, hpMax: h.max }; })() : { hp: null }), ordered: ordered.has(g.gid), ...(g.poisoned ? { poisoned: true } : {}) });
    };
    for (const g of q.generals.all()) {
      if (g.status !== 'alive' || !g.territory || !GEN.has(g.gid) || g.faction === C.boss.faction) continue;
      if (!isWolf(g) && hidden.has(`${g.faction}:${g.territory}`) && !genEngaged.has(`${g.gid}:${g.territory}`)) continue;
      genSeat(g, g.territory);
    }
    // Général des Serpents (ou l'Immaculée) qui mène un raid : il se montre sur le territoire attaqué, comme les autres.
    for (const b of q.openBattles.all()) {
      if (!b.general || !GEN.has(b.general) || seatedGens.has(b.general)) continue;
      const g = q.general.get(b.general);
      if (g && g.status === 'alive') genSeat(g, b.territory, b.attacker);
    }
    const AS = ashenOff() ? {} : ashenState();
    const ashenAt = AS.raid?.territory || q.openBattles.all().find((b) => b.ashen)?.territory || null;
    if (ashenAt) seat(ashenAt, { pseudo: 'Ashen Demon', gid: 'ashen', avatar: AD().avatar, faction: null, class: AD().class, level: 99, me: false, weapon: null, retreating: false, general: true, demon: true, hp: null });
    for (const list of occupants.values()) list.sort((a, b) => (!!b.demon - !!a.demon) || (b.me - a.me) || (b.level - a.level) || a.pseudo.localeCompare(b.pseudo)); // le Démon cendré en tête
    const campaign = currentCampaign();
    const wsMap = warState(owners);
    const ch = q.char.get(userId);
    const here = q.state.get(userId)?.territory;
    const side = effFaction(userId);
    return {
      now: t,
      turnMs: TURN_MS,
      campaign: { id: campaign.id, startedAt: campaign.started_at, phase: phase(t), closesAt: nextClose(t), resetAt: isFinished() ? Number(q.meta.get('reset_at')?.value || 0) : null },
      player: playerPayload(userId, t),
      homeBases: C.homeBases,
      capitals: C.capitals,
      // Église : croisade en cours (faction visée) et éveil de l'Immaculée (assauts repoussés, prochain assaut).
      // Overdrive en cours pour ce joueur (base ou plus) et sa fin (la clôture).
      overdrive: (() => { const lvl = overdriveOf(userId, t); if (!lvl) return null; const on = overdriveOn(t); return { level: lvl, until: on ? nextClose(t) : null, crush: on ? null : crushOf(), crushEnd: ODC().endPct, ...odCfg(lvl) }; })(),
      church: (() => { const aw = awakening(); return { crusade: crusadeOf(), immaculateForm: immacForm(), awakening: aw ? { holder: aw.holder, waves: aw.waves, total: CH.awakening.waves, next: aw.next } : null }; })(),
      journalLatest: q.latestEvent.get()?.id || 0,
      lord: lordPayload(side),
      objective: side ? objectiveStatus(side, owners) : null,
      // Signalements de ma faction (les plus récents d'abord).
      pings: side ? q.pingsOf.all(campaign.id, side, t - C.pings.minutes * 60000, C.pings.max).map((x) => ({ id: x.id, territory: x.territory, kind: x.kind, pseudo: x.pseudo, at: x.created_at, mine: x.user_id === userId })) : [],
      guardians,
      // hire : bataillon en attaque ; fortify : fortification en défense ; build : bâtiments (moitié prix pour un Prêtre) ; teleport : Évêque noir.
      costs: {
        hire: Math.round(C.hire.gold * (isExile(userId) ? 1 : hireFactor(side)) * hireDiscount(userId, here)), fortify: ch ? Math.round(fortifyCost(userId) * hireDiscount(userId, here)) : C.hire.gold, hireMax: C.hire.perBattle,
        fortifyMax: ch && fortifySturdy(ch.class) ? C.hire.sturdy?.perBattle ?? C.hire.perBattle : C.hire.perBattle,
        build: ch ? C.build.costs.map((c) => Math.round(c * buildFactor(userId, here))) : C.build.costs, buildMax: C.build.maxLevel,
        revive: side ? Math.round(reviveCost(side) * (q.state.get(userId)?.fall_mult || 1) * reviveFactor(userId)) : C.revive.gold,
        teleport: ch ? (() => { const tp = effectsOfUser(userId).find((e) => e.kind === 'teleport'); return tp ? tp.gold || 0 : null; })() : null,
        teleportHp: ch ? (() => { const tp = effectsOfUser(userId).find((e) => e.kind === 'teleport'); const h = tp?.hpPct && hpOn() ? playerHp(userId) : null; return h ? hpUp((h.max * tp.hpPct) / 100) : null; })() : null,
      },
      // Avantages de ma faction, s'il y en a (affichés dans le menu).
      perks: side && C.underdogs[side] ? { ...C.underdogs[side], powerBonus: Math.round(powerBonus(side) * 10) / 10 } : null,
      points: Object.fromEntries(q.points.all().map((r) => [r.faction, r.points])),
      ranking: rankingPayload(userId),
      // Exil possible pour un joueur dont la faction est hors jeu (factions qui peuvent l'accueillir).
      exile: exileInfo(userId),
      // Alliés tombés qui demandent qu'on paie leur retour.
      fallen: side ? q.fallen.all(side, userId).map((r) => ({ id: r.user_id, pseudo: r.pseudo, cost: Math.round(reviveCost(side) * r.fall_mult) })) : [],
      // Vaincus en repli que je peux frapper (Strike down!).
      strikes: (() => {
        const { list, gens } = strikeTargets(userId, t);
        const gearS = strikeGear(userId);
        const gl = (gens || []).map((g) => ({ target: `g:${g.gid}`, pseudo: GEN.get(g.gid).name, avatar: GEN.get(g.gid).avatar, general: true, faction: g.faction, class: genClass(g.gid), level: genLevel(g), firedUp: firedUp(g), hp: hpPct(genHpOf(g)), until: g.retreat_until, damage: strikeOnGeneral(userId, g, false, gearS) * gearS.hits, sturdy: isSturdy(genClass(g.gid)) }));
        return [...list.map((r) => ({ pseudo: r.pseudo, avatar: r.avatar, faction: effFaction(r.user_id), class: r.class, level: renown(r.xp).level, hp: hpPct(playerHp(r.user_id) || { frac: 1 }), until: r.retreat_until, damage: strikeOn(userId, r.user_id, false, gearS) * gearS.hits, sturdy: isSturdy(r.class) })), ...gl];
      })(),
      // Strike down! subis et pas encore vus (animation).
      strikeAnims: q.strikeAnims.all(userId).map((a) => ({ id: a.id, at: a.created_at, ...JSON.parse(a.params) })),
      // Généraux vaincus que ma faction peut épargner ou faire mourir.
      verdicts: q.verdicts.all().filter((v) => q.verdictVoter.get(v.battle_id, userId, v.winner)).map((v) => {
        const g = q.general.get(v.gid);
        return { id: v.gid, name: GEN.get(v.gid)?.name, avatar: GEN.get(v.gid)?.avatar, faction: g?.faction || null, class: genClass(v.gid), level: genLevel(g), until: v.expires_at };
      }),
      territories: TERR.map((x) => {
        const fog = fogFor(x.id, userId, t);
        if (fog === 'hidden') {
          return { id: x.id, name: x.name, neighbors: neighbors(x.id), faction: owners.get(x.id) || null, untouchableUntil: null, counter: false, counterPct: 0,
            capitalBonus: 0, supplyCut: false, build: null, importance: importance(x.id), annex: ANNEX.has(x.id), players: {}, occupants: [], battle: null, garrisonHired: 0,
            fog: { hidden: true } };
        }
        const b = battles.get(x.id);
        const info = b ? battleInfo(b) : null;
        return {
          fog: fog ? { hidden: false, until: (() => { const f = fogAt(x.id, t); return f.battle_id ? null : f.until; })() } : null,
          treasure: (() => { const c = q.treasureAt.get(x.id, t); return c ? { rarity: c.rarity, faction: c.faction, until: c.weapon ? null : c.expires_at, weapon: c.weapon || null, general: c.general || null } : null; })(),
          id: x.id, name: x.name, neighbors: neighbors(x.id), faction: owners.get(x.id) || null,
          untouchableUntil: shieldUntil(x.id, owners, t) || null,
          counter: !!side && counterOn(side, x.id, owners, t),
          counterPct: side ? counterBonus(side) : 0,
          ashen: AS.raid && AS.raid.territory === x.id ? { until: AS.raid.until, faction: AS.raid.faction } : null,
          capitalBonus: Math.round((capitalGuard(x.id, owners) - 1) * 100), supplyCut: supplyCut(x.id, wsMap), build: buildOf(x.id), importance: importance(x.id), annex: ANNEX.has(x.id), players: presence.get(x.id) || {}, occupants: occupants.get(x.id) || [],
          battle: b ? {
            attacker: b.attacker, defender: b.defender, boss: b.boss_power > 0, endsAt: b.ends_at, ashen: b.ashen || null, overtime: (b.overtime || 0) > 0, otLocked: !!wq.otHas.get(b.id, userId),
            general: b.general ? { id: b.general, name: GEN.get(b.general)?.name, avatar: GEN.get(b.general)?.avatar } : null,
            counter: info.counter, chance: Math.round(info.chance * 100), decisive: info.decisive, attackers: info.attackers, defenders: info.defenders,
            power: { attack: Math.round(info.attack * 100) / 100, defense: Math.round(info.defense * 100) / 100 },
            mine: q.myContribution.get(b.id, userId)?.side || null,
            rallied: !!q.rallied.get(b.id, userId),
            hired: q.hiredInBattle.get(userId, b.id).n,
            triangle: info.tri?.get(userId) || null,
          } : null,
          // Fortifications que j'ai déjà payées ici hors bataille (seulement pour le territoire où je me trouve).
          garrisonHired: !b && x.id === here ? q.hiredGarrison.get(userId, x.id, t).n : 0,
        };
      }),
    };
  }

  // ------------------------------------------------------------ Actions du joueur
  function actor(req) {
    const user = currentUser(req);
    if (!user) throw new HttpError(401, 'unauthorized');
    const t = Date.now();
    tick(t);
    if (phase(t) === 'break') throw new HttpError(409, 'campaign_break');
    collectRegen(user.id, t); // payer les actions rendues avant de les dépenser
    const ps = ensurePlayer(user.id);
    if (!ps) throw new HttpError(409, 'no_character');
    const own = q.char.get(user.id);
    // Pour toutes les actions, le joueur est dans son camp d'exil s'il en a un ; `home` reste sa faction d'origine.
    return { user, ps, ch: { ...own, home: own.faction, faction: ps.exile_faction || own.faction }, t, owners: ownersMap() };
  }
  const mustBeAlive = (ps) => {
    if (ps.status === 'dead') throw new HttpError(409, 'player_dead');
    if (ps.status === 'retreating') throw new HttpError(409, 'must_retreat');
  };
  const reply = (res, user, extra = {}) => {
    flushPoison(Date.now());
    tick();
    send(res, 200, { ...ctx.mePayload(user), map: mapPayload(user.id), ...extra });
  };
  // Réactions possibles du joueur à un événement du journal (voir POST /api/journal/react), chacune avec sa limite de validité :
  // soutenir et envoyer de l'aide tant que la bataille est en cours, féliciter pendant `cheerMinutes` après le résultat.
  function reactionKinds(userId, e) {
    let p;
    try { p = JSON.parse(e.params) || {}; } catch { return []; }
    const side = effFaction(userId);
    if (!side || !p.battle) return [];
    const b = q.battleById.get(p.battle);
    const open = !!b && !b.resolved_at;
    const mine = !!q.myContribution.get(p.battle, userId);
    const cheerUntil = e.created_at + (C.reactions.cheerMinutes || 60) * 60000;
    if ((e.type === 'territory_taken' || e.type === 'attack_repelled') && p.faction === side && !mine && Date.now() < cheerUntil) return [{ k: 'cheer', until: cheerUntil }];
    if (e.type === 'battle_started' && p.attacker === side && p.actor && p.actor !== userId && open) return [{ k: 'support', until: b.ends_at }];
    if (e.type === 'rally' && p.faction === side && p.actor !== userId && open) return [{ k: 'help', until: b.ends_at }];
    return [];
  }
  const reviveFactor = (userId) => Math.max(0, 1 - relSum(relBonuses(userId), 'reviveDiscount') / 100);
  const reviveCost = (faction) => (perks(faction).freeRevive ? 0 : C.revive.gold);
  // Quitter un territoire où l'on combat annule ses actions d'attaque ou de défense en cours (sans remboursement) :
  // on ne peut pas peser sur plusieurs batailles à la fois. Sans `leave`, le serveur demande confirmation (409 engaged).
  function leaveEngagements(userId, territory, leave, t) {
    if (!q.myEngagements.get(userId, territory, t).n) return 0;
    if (!leave) throw new HttpError(409, 'engaged');
    return q.dropEngagements.run(userId, territory).changes;
  }
  // Remet en jeu un joueur tombé, à l'endroit où sa faction réapparaît.
  function revive(userId, faction) {
    const spot = spawnTerritory(faction, ownersMap());
    if (!spot) throw new HttpError(409, 'faction_out');
    q.setTerritory.run(spot, userId);
    return spot;
  }

  // ------------------------------------------------------------ Overdrive
  function overdriveOn(t = Date.now()) {
    if (phase(t) !== 'open') return false;
    const nc = nextClose(t);
    return !!nc && nc - t <= OD.hours * 3_600_000;
  }
  // ------------------------------------------------------------ Retour en force des factions perdantes (clé campaign.comeback)
  const CB = C.comeback || {};
  const CBD = { belowPct: 60, perTerritory: 2, max: 25, hpLessLoss: 3, ...(CB.desperation || {}) };
  const CBS = { distance: 3, defensePct: 15, ...(CB.supply || {}) };
  const CBB = { rewardPct: 50, points: 20, ...(CB.bounty || {}) };
  const CBC = { mapPct: 50, ...(CB.coalition || {}) };
  const LEAD_PCT = CB.leadPct ?? 20; // avance minimale sur la moyenne pour être « en tête »
  const CBR = { sortieFactor: 2, extraSorties: 2, ...(CB.reinforce || {}) };
  // État de la guerre entre les factions à capitale encore en jeu : territoires tenus, moyenne, faction en tête (plus que toutes
  // les autres et au-dessus de la moyenne), factions en perdition (moins de belowPct % de la moyenne, avec leur bonus de désespoir)
  // et faction dominante (plus de mapPct % de la carte, toutes factions comprises) contre qui les autres forment une coalition.
  function warState(owners = ownersMap()) {
    const main = TERR.filter((x) => !ANNEX.has(x.id));
    const capF = Object.keys(C.capitals || {}).filter((f) => PLAYABLE.has(f) && !isOut(f));
    const held = new Map(capF.map((f) => [f, 0]));
    const totals = new Map();
    for (const x of main) {
      const o = owners.get(x.id);
      if (held.has(o)) held.set(o, held.get(o) + 1);
      if (PLAYABLE.has(o)) totals.set(o, (totals.get(o) || 0) + 1);
    }
    const avg = capF.length ? [...held.values()].reduce((a, n) => a + n, 0) / capF.length : 0;
    const sorted = [...held].sort((a, b) => b[1] - a[1]);
    const leader = sorted.length > 1 && sorted[0][1] > sorted[1][1] && sorted[0][1] >= avg * (1 + LEAD_PCT / 100) ? sorted[0][0] : null;
    const desperate = new Map();
    for (const [f, n] of held) if (avg > 0 && n < (CBD.belowPct / 100) * avg) desperate.set(f, Math.min(CBD.max, Math.round(CBD.perTerritory * (avg - n))));
    const dominant = [...totals].find(([, n]) => n > (CBC.mapPct / 100) * main.length)?.[0] || null;
    const coalition = dominant ? new Set([...PLAYABLE].filter((f) => f !== dominant && !isOut(f))) : new Set();
    return { held, avg, leader, desperate, dominant, coalition, owners };
  }
  const despPct = (f, ws) => (f && ws.desperate.get(f)) || 0;
  // Coalition : contre la faction dominante, chaque membre peut défendre les territoires des autres membres.
  const coalitionGuard = (faction, owner, battle, ws = warState()) => !!battle && !!ws.dominant && battle.attacker === ws.dominant
    && faction !== owner && battle.defender === owner && ws.coalition.has(faction) && ws.coalition.has(owner);
  // Entrer sur un territoire d'un allié de coalition (ou voisin d'un tel territoire), comme sur le sien.
  function coalitionEnter(faction, id, owners, ws = warState(owners)) {
    if (!ws.coalition.has(faction)) return false;
    const ally = (x) => isHome(faction, x, owners) || ws.coalition.has(owners.get(x));
    return ally(id) || neighbors(id).some(ally);
  }
  // Lignes de ravitaillement : un territoire de la faction en tête à plus de `distance` cases de tout territoire où elle a un joueur.
  function supplyCut(T, ws) {
    if (!ws.leader || ws.owners.get(T) !== ws.leader) return false;
    if (!ws.reach) {
      let frontier = [...new Set(q.alivePlayers.all().filter((r) => r.faction === ws.leader && r.territory).map((r) => r.territory))];
      const seen = new Set(frontier);
      for (let d = 0; d < CBS.distance; d += 1) {
        const next = [];
        for (const id of frontier) for (const n of neighbors(id)) if (!seen.has(n)) { seen.add(n); next.push(n); }
        frontier = next;
      }
      ws.reach = seen;
    }
    return !ws.reach.has(T);
  }
  // Fatigue (patch 4.7) : niveau = attaques menées (batailles réglées) dans la fenêtre, depuis le dernier repos, au-delà de `free`.
  // Chaque niveau coûte `perBattle` PV de plus par attaque (plafonné à `max`) et retire `powerPct` % de puissance en attaque
  // et au Strike down! (plafonné à `powerMax`, -90 % au niveau maximal). Plus d'état exténué : se reposer fait redescendre la fatigue.
  // exhausted_until : fatigue forcée au maximum jusqu'à cette date (contrecoup de l'Adrénaline), le repos l'efface.
  const FAT = () => ({ windowHours: 6, free: 1, perBattle: 4, max: 20, powerPct: 10, powerMax: 90, restLevels: 3, maxedHours: 3, ...(HP.fatigue || {}),
    ...(process.env.TEST_NO_FATIGUE === '1' ? { max: 0, powerPct: 0 } : {}) }); // TEST_NO_FATIGUE : tests
  const HOUR = 3_600_000;
  const fatigueMaxLevel = () => { const F = FAT(); return F.powerPct > 0 ? Math.ceil(F.powerMax / F.powerPct) : 0; };
  const fatigueTimes = (uid, from) => q.attackTimes.all(uid, Math.max(from, Number(q.state.get(uid)?.fatigue_since || 0) + 1)).map((r) => r.at);
  // Fatigue forcée au maximum (Adrénaline) : jusqu'à quand (0 sinon).
  function exhaustedUntil(uid, t = Date.now()) {
    if (typeof uid !== 'number' || !hpOn()) return 0;
    const until = Number(q.state.get(uid)?.exhausted_until || 0);
    return until > t ? until : 0;
  }
  function fatigueLevel(uid, t = Date.now(), extra = 0) {
    if (typeof uid !== 'number') return 0;
    const F = FAT();
    const lvl = Math.max(0, fatigueTimes(uid, t - F.windowHours * HOUR).filter((x) => x <= t).length + extra - F.free);
    return exhaustedUntil(uid, t) ? Math.max(lvl, fatigueMaxLevel()) : lvl;
  }
  const fatigueOf = (uid, t = Date.now(), extra = 0) => Math.min(FAT().max, fatigueLevel(uid, t, extra) * FAT().perBattle);
  const fatiguePowerPct = (uid, t = Date.now()) => Math.min(FAT().powerMax, fatigueLevel(uid, t) * FAT().powerPct);
  // Fatigue : multiplicateur du Strike down! (1 sans fatigue).
  const exhaustedMult = (uid, t = Date.now()) => (hpOn() && typeof uid === 'number' ? 1 - Math.min(100, fatiguePowerPct(uid, t)) / 100 : 1);
  // Fatigue d'un joueur pour l'interface. maxed : niveau maximal (icône d'épuisement).
  function fatiguePayload(uid, t = Date.now()) {
    const F = FAT();
    const level = fatigueLevel(uid, t);
    const maxLevel = fatigueMaxLevel();
    const times = fatigueTimes(uid, t - F.windowHours * HOUR).filter((x) => x <= t);
    // Prochaine baisse naturelle : quand l'attaque la plus ancienne sort de la fenêtre.
    const forced = exhaustedUntil(uid, t);
    const nextDrop = forced || (level > 0 && times.length ? times[0] + F.windowHours * HOUR : null);
    return { level, maxLevel, maxed: maxLevel > 0 && level >= maxLevel, hpCost: fatigueOf(uid, t, 1), powerPct: fatiguePowerPct(uid, t), nextDrop: nextDrop || null,
      forcedUntil: forced || null, counted: times.length };
  }

  // Faction minoritaire : moins de territoires que la moyenne des factions jouables encore en jeu.
  function minorityFaction(f, owners = ownersMap()) {
    const alive = [...PLAYABLE].filter((x) => !isOut(x));
    if (!alive.includes(f)) return false;
    const held = (x) => TERR.filter((tr) => !ANNEX.has(tr.id) && owners.get(tr.id) === x).length;
    const avg = alive.reduce((a, x) => a + held(x), 0) / alive.length;
    return held(f) < avg;
  }
  // Écrasement : dès qu'une faction tient plus de crush.startPct % de la carte, toutes les autres passent en Overdrive+,
  // à tout moment de la campagne, jusqu'à ce qu'elle redescende à crush.endPct % (ou moins).
  const ODC = () => ({ startPct: 75, endPct: 45, ...(OD.crush || {}) });
  const crushOf = () => q.meta.get('crush')?.value || null;
  function crushTick(t) {
    const main = TERR.filter((x) => !ANNEX.has(x.id));
    if (!main.length) return;
    const owners = ownersMap();
    const share = (f) => (main.filter((x) => owners.get(x.id) === f).length / main.length) * 100;
    const cur = crushOf();
    if (cur) {
      if (share(cur) > ODC().endPct && !isOut(cur)) return;
      q.setMeta.run('crush', '');
      journal('crush_end', { faction: cur }, t);
      for (const c of q.chars.all()) if (c.faction !== cur) notify(c.user_id, 'crush_end', { faction: cur });
      return;
    }
    const top = [...PLAYABLE].find((f) => !isOut(f) && share(f) > ODC().startPct);
    if (!top) return;
    q.setMeta.run('crush', top);
    journal('crush_start', { faction: top, pct: ODC().startPct }, t);
    for (const c of q.chars.all()) if (c.faction !== top) notify(c.user_id, 'crush_start', { faction: top, pct: ODC().startPct, end: ODC().endPct, ...odCfg('plus') });
  }
  function overdriveOf(userId, t = Date.now()) {
    if (typeof userId !== 'number') return null;
    const crush = crushOf();
    const on = overdriveOn(t);
    if (!on && !crush) return null;
    const ps = q.state.get(userId);
    const ch = q.char.get(userId);
    if (!ps || !ch || ps.exile_faction || isOut(ch.faction)) return null;
    if (crush && ch.faction !== crush) return 'plus'; // écrasement : les factions qui perdent
    if (!on) return null;
    return minorityFaction(ch.faction) || warState().coalition.has(ch.faction) ? 'plus' : 'base';
  }
  // Début de l'Overdrive : notification à chaque joueur concerné (et push, reportée à la fin des heures calmes).
  function overdriveTick(t) {
    const cid = currentCampaign().id;
    if (!overdriveOn(t) || q.meta.get(`overdrive:${cid}`)) return;
    q.setMeta.run(`overdrive:${cid}`, '1');
    journal('overdrive', { hours: OD.hours }, t);
    for (const c of q.chars.all()) {
      const lvl = overdriveOf(c.user_id, t);
      if (lvl) notify(c.user_id, lvl === 'plus' ? 'overdrive_plus' : 'overdrive', { hours: OD.hours, ...odCfg(lvl) });
    }
  }

  // ------------------------------------------------------------ Relations avec les généraux
  // Niveaux de soutien (C à S) gagnés en offrant des fleurs ou en envoyant des lettres aux généraux alliés à son camp.
  // Le niveau S n'est possible qu'avec un seul général : les autres plafonnent juste en dessous.
  const R = {
    levels: [{ id: 'C', points: 250 }, { id: 'C+', points: 400 }, { id: 'B', points: 600 }, { id: 'B+', points: 850 }, { id: 'A', points: 1050 }, { id: 'A+', points: 1400 }, { id: 'S', points: 2000 }],
    gifts: { compliment: { actions: 1, gold: 0, points: 1 }, flower: { actions: 1, gold: 50, points: 5 }, letter: { actions: 1, gold: 200, points: 25 }, present: { actions: 0, gold: 0, points: 10, sameTerritory: true, cooldownMinutes: 60 } },
    exclude: ['immaculate'],
    ...(config.relations || {}),
  };
  const S_POINTS = R.levels[R.levels.length - 1].points;
  const relLevel = (points) => [...R.levels].reverse().find((l) => points >= l.points)?.id || null;
  const relPoints = (userId) => new Map(db.prepare('SELECT gid, points FROM relations WHERE user_id = ?').all(userId).map((r) => [r.gid, r.points]));
  // Généraux qu'on peut fréquenter : ni Serpents, ni exclus (l'Immaculée).
  const befriendable = (gid) => GEN.has(gid) && GEN.get(gid).faction !== C.boss.faction && !R.exclude.includes(gid);
  // Liste de son camp : les généraux vivants alliés d'abord, puis ceux de la faction qui sont morts, captifs ou passés ailleurs (grisés).
  function relationsPayload(userId) {
    const side = effFaction(userId);
    const pts = relPoints(userId);
    const sWith = [...pts].find(([, n]) => n >= S_POINTS)?.[0] || null;
    const rows = q.generals.all().filter((g) => befriendable(g.gid));
    const item = (g, state) => {
      const cfg = GEN.get(g.gid);
      const n = pts.get(g.gid) || 0;
      return { id: g.gid, name: cfg.name, avatar: cfg.avatar, faction: g.faction || null, origin: cfg.faction || null, state, lord: isLord(g), class: genClass(g.gid), territory: g.territory || null, points: n, level: relLevel(n) };
    };
    const allied = rows.filter((g) => side && g.status === 'alive' && g.faction === side).map((g) => item(g, 'allied'));
    const gone = rows.filter((g) => side && GEN.get(g.gid).faction === side && !(g.status === 'alive' && g.faction === side))
      .map((g) => item(g, g.status === 'dead' ? 'dead' : g.status === 'captive' ? 'captive' : g.status === 'dormant' ? 'dormant' : 'joined'));
    const byName = (a, b) => (b.lord - a.lord) || (b.points - a.points) || a.name.localeCompare(b.name);
    const ps = q.state.get(userId);
    const readyAt = Object.fromEntries(Object.entries(R.gifts).filter(([, gf]) => gf.cooldownMinutes).map(([k, gf]) => [k, (q.giftCooldown.get(userId, k)?.at || 0) + gf.cooldownMinutes * 60_000]));
    return { side, levels: R.levels, gifts: R.gifts, sWith, here: ps && ps.status === 'alive' ? ps.territory : null, readyAt, generals: [...allied.sort(byName), ...gone.sort(byName)], players: playerRelList(userId) };
  }
  // Bonus de soutien : un joueur profite du bonus de chaque général vivant allié à son camp, selon son niveau de soutien avec lui
  // (relations.bonuses : kind, values pour C … S, et des précisions selon le bonus : territory, partner, partnerLevel, allies).
  const RB = R.bonuses || {};
  const levelIdx = (points) => R.levels.reduce((i, l, k) => (points >= l.points ? k : i), -1);
  function relBonuses(userId) {
    const side = effFaction(userId);
    if (!side || typeof userId !== 'number') return [];
    const pts = relPoints(userId);
    const out = [];
    for (const g of q.generals.all()) {
      const def = RB[g.gid];
      if (!def || g.status !== 'alive' || g.faction !== side) continue;
      const i = levelIdx(pts.get(g.gid) || 0);
      if (i < 0) continue;
      // Lien croisé (Annette et Mercedes) : avec ce niveau de soutien avec le partenaire, partnerValues s'ajoute au bonus
      // (sans partnerValues, le bonus entier dépend du partenaire).
      const partnerOk = !def.partner || levelIdx(pts.get(def.partner) || 0) >= R.levels.findIndex((l) => l.id === (def.partnerLevel || 'C'));
      if (!partnerOk && !def.partnerValues) continue;
      const extra = def.partnerValues && partnerOk ? def.partnerValues[i] || 0 : 0;
      out.push({ ...def, gid: g.gid, value: def.values[i] + extra, base: def.values[i], extra, partnerOk, ...(def.hp ? { hpValue: def.hp[i] || 0 } : {}), ...(def.power ? { powerValue: def.power[i] || 0 } : {}), ...(def.gold ? { goldValue: def.gold[i] || 0 } : {}), ...(def.xp ? { xpValue: def.xp[i] || 0 } : {}), ...(def.guard ? { guardValue: def.guard[i] || 0, top: i === def.values.length - 1 } : {}) });
    }
    return out;
  }
  const relSum = (list, kind, filter = () => true) => list.filter((b) => b.kind === kind && filter(b)).reduce((a, b) => a + b.value, 0);
  const relRoll = () => (process.env.TEST_REL_ROLL !== undefined ? Number(process.env.TEST_REL_ROLL) : Math.random());

  // ------------------------------------------------------------ Soutien S d'un général pour lui-même
  // Chaque général profite de son propre bonus de soutien, au niveau maximal. Les bonus qui n'ont pas de sens pour lui
  // (or, renommée, récolte, offrandes...) sont remplacés par la variante « self » de sa fiche.
  function selfOf(gid) {
    const def = RB[gid];
    if (!def) return null;
    if (def.self) return { ...def.self, gid };
    const i = def.values.length - 1;
    return {
      kind: def.kind, gid, value: def.values[i],
      ...(def.hp ? { hpValue: def.hp[i] } : {}), ...(def.power ? { powerValue: def.power[i] } : {}), ...(def.guard ? { guardValue: def.guard[i] } : {}),
      ...(def.partner ? { partner: def.partner, partnerValue: def.partnerValues?.[i] || 0 } : {}),
      ...(def.territory ? { territory: def.territory } : {}), ...(def.factions ? { factions: def.factions } : {}),
    };
  }
  const selfKind = (gid, kind) => { const s = selfOf(gid); return s && s.kind === kind ? s : null; };
  const isGenId = (id) => String(id).startsWith('g:');
  // Lien croisé (Annette et Mercedes) : le partenaire est un général vivant du même camp.
  const selfPartnerOk = (s, faction) => { const p = s.partner && q.general.get(s.partner); return !!p && p.status === 'alive' && !!faction && p.faction === faction; };
  // Puissance en bataille (pourcentage ajouté), comme relPower pour un joueur.
  function selfPower(gid, x) {
    const s = selfOf(gid);
    if (!s) return 0;
    const { b, side, T, owners, rows, here, row } = x;
    const me = `g:${gid}`;
    const mine = row.faction;
    const atk = side === 'attack';
    const other = atk ? 'defense' : 'attack';
    switch (s.kind) {
      case 'vsChurch': return (s.factions || [CH.faction]).includes(atk ? b.defender : b.attacker) ? s.value : 0;
      case 'allPower': return s.value + (selfPartnerOk(s, mine) ? s.partnerValue : 0);
      case 'kingFury': { const h = hpOn() ? genHpOf(q.general.get(gid)) : null; return h && h.cur < h.max ? (h.cur < h.max / 2 ? s.value * 2 : s.value) : 0; }
      case 'magePower': return isMageClass(genClass(gid)) ? s.value : s.value / 2;
      case 'nightPower': return isNight(row.created_at || Date.now()) ? s.value : 0;
      case 'firstStrike': return s.value; // un général n'agit qu'une fois par bataille : c'est toujours sa première action
      case 'vsGeneral': return rows.some((w) => w.side === other && isGenId(w.user_id)) || here[other].some((p) => isGenId(p.id)) ? s.value : 0;
      case 'outnumbered': return here[side].length < here[other].length ? s.value : 0;
      case 'capitalAttack': return atk && CAPITALS.has(T) ? s.value : 0;
      case 'flankAttack': return atk && neighbors(T).filter((n) => owners.get(n) === mine).length >= 2 ? s.value : 0;
      case 'abyssLord': return s.territory === T ? s.value : 0;
      case 'gaugeBoost': return s.powerValue && mine && activeBuff(mine) ? s.powerValue : 0;
      case 'withAllyGeneral': return rows.some((w) => w.side === side && isGenId(w.user_id) && w.user_id !== me) ? s.value : 0;
      case 'attackPower': return atk ? s.value : 0;
      case 'fortDefense': return !atk && buildEffect(T, 'defensePct') > 0 ? s.value : 0;
      case 'withMage': return rows.some((w) => w.side === side && w.user_id !== me && isMageClass(isGenId(w.user_id) ? genClass(String(w.user_id).slice(2)) : q.char.get(w.user_id)?.class)) ? s.value : 0;
      case 'withAlly': return here[side].some((p) => p.id !== me) || rows.some((w) => w.side === side && w.user_id !== me) ? s.value : 0;
      case 'homePower': return GEN.get(gid).home === T ? s.value : 0;
      case 'seatDefense': return !atk && T === s.territory ? s.value : 0;
      default: return 0;
    }
  }
  // Chances brutes (Hubert en attaque, Dedue en défense, Ignatz des deux côtés).
  const selfRaw = (gid, kind) => { const s = selfOf(gid); return s && (s.kind === kind || s.kind === 'rawHelp') ? s.value : 0; };
  // Usure : Holst (alliés en défense), Catherine (ennemis vaincus).
  function selfWearFx(gid, side) {
    const s = selfOf(gid);
    if (!s) return [];
    if (s.kind === 'allyGuard' && side === 'defense') return [{ kind: 'relGuard', pts: s.value }];
    if (s.kind === 'thunderbrand') return [{ kind: 'relWound', pts: s.value }];
    return [];
  }
  // Constance le jour : dégâts subis réduits, et aucun coup critique.
  const selfDayGuard = (gid, t = Date.now()) => { const s = selfKind(gid, 'nightPower'); return s && s.guardValue && !isNight(t) ? s.guardValue : 0; };
  // Mercedes : PV max (et Annette, partenaire, en vie dans son camp).
  const selfHpMax = (row) => { const s = selfKind(row.gid, 'hpMax'); return s ? s.value + (selfPartnerOk(s, row.faction) ? s.partnerValue : 0) : 0; };
  // Régénération par heure : Flayn (PV fixes), Linhardt (pourcentage des PV max, hors combat).
  function selfRegen(row, max) {
    const s = selfOf(row.gid);
    if (!s) return 0;
    if (s.kind === 'hpRegenHour') return s.value;
    if (s.kind === 'idleRegenPct') { const b = row.territory && q.openBattle.get(row.territory); return b && q.generalContribed.get(b.id, row.gid) ? 0 : (max * s.value) / 100; }
    return 0;
  }
  // Rodrigue : un coup fatal le laisse à 1 PV, une fois toutes les `value` heures.
  const selfLastStandReady = (row, t = Date.now()) => { const s = selfKind(row.gid, 'lastStand'); return !!s && t >= Number(q.meta.get(`laststand_${row.gid}`)?.value || 0) + s.value * 3_600_000; };
  function selfLastStand(row, t = Date.now()) {
    if (!selfLastStandReady(row, t)) return false;
    q.setMeta.run(`laststand_${row.gid}`, String(t));
    journal('general_last_stand', { general: row.gid, faction: row.faction || null, territory: row.territory || null }, t);
    return true;
  }
  // Strike down! d'un général : Petra (cible blessée), Shamir (dégâts en plus), Felix (critiques).
  function selfStrike(gid, targetUid) {
    const s = selfOf(gid);
    const out = { mult: 1, add: 0, crit: false };
    if (!s) return out;
    if (s.kind === 'woundedStrike') { const h = playerHp(targetUid); if (h && h.cur < h.max) out.mult *= 1 + s.value / 100; }
    if (s.kind === 'strikeDamage') out.add += s.value;
    if (s.kind === 'genCrit' && relRoll() * 100 < s.value) { out.crit = true; out.mult *= s.factor || 2; }
    return out;
  }
  // Allié présent sur son territoire (joueur ou autre général) : Dorothea.
  const selfAllyHere = (row) => !!row.faction && (q.factionPlayers.all(row.faction).some((p) => p.territory === row.territory)
    || q.generals.all().some((g) => g.gid !== row.gid && g.status === 'alive' && g.faction === row.faction && g.territory === row.territory));
  // Réduction du prix des bataillons et fortifications (Caspar partout, Petra sur son territoire).
  const hireDiscount = (userId, here) => {
    const rb = relBonuses(userId);
    return Math.max(0, 1 - relSum(rb, 'hireDiscount') / 100) * Math.max(0, 1 - relSum(rb, 'territoryBoost', (b) => b.territory === here) / 100);
  };
  // Prix des bâtiments : Prêtre (et ses classes suivantes) moitié prix, Petra sur son territoire, Lorenz partout.
  const buildFactor = (userId, here) => {
    const rb = relBonuses(userId);
    return productOf(effectsOfUser(userId), 'buildCost', 'factor') * Math.max(0, 1 - relSum(rb, 'territoryBoost', (x) => x.territory === here) / 100) * Math.max(0, 1 - relSum(rb, 'buildDiscount') / 100);
  };
  // Dorothea : avec au moins `allies` alliés sur place (joueurs ou généraux), une chance de ne pas consommer l'action et de rendre des PV.
  function saveAction(userId, here, side) {
    const rb = relBonuses(userId);
    const def = rb.find((b) => b.kind === 'saveAction');
    if (!def) return false;
    const players = db.prepare(`SELECT COUNT(*) AS n FROM player_state ps JOIN characters c ON c.user_id = ps.user_id
      WHERE ps.territory = ? AND ps.status = 'alive' AND ps.user_id <> ? AND COALESCE(ps.exile_faction, c.faction) = ?`).get(here, userId, side).n;
    const gens = q.generals.all().filter((g) => g.status === 'alive' && g.territory === here && g.faction === side).length;
    if (players + gens < (def.allies || 2) || relRoll() * 100 >= relSum(rb, 'saveAction')) return false;
    giveActions(userId, 1);
    if (hpOn() && def.hpValue) healPlayer(userId, def.hpValue); // et quelques PV rendus
    return true;
  }
  // Classe de mage : son arme principale est un tome (blanc ou noir, quelle que soit la lignée).
  const isMageClass = (cls) => { const p = config.classes.find((c) => c.id === cls)?.weapons?.primary; return typeof p === 'string' ? /Tome$/.test(p) : !!p && /Tome$/.test(p.then) && /Tome$/.test(p.else); };
  // Heure de Paris ; la nuit va de 20 h à 8 h (Constance). TEST_HOUR force l'heure.
  const parisHour = (t) => (process.env.TEST_HOUR !== undefined ? Number(process.env.TEST_HOUR) : new Date(t + zoneOffset(t, C.schedule?.timezone || 'Europe/Paris')).getUTCHours());
  const isNight = (t) => { const h = parisHour(t); return h >= 20 || h < 8; };
  // Constance (Double personnalité) le jour : -guardValue % de tous les dégâts subis ; au soutien S, aucun critique ne la touche.
  const dayGuardOf = (uid, t = Date.now()) => (typeof uid === 'number' && !isNight(t) ? relBonuses(uid).find((b) => b.kind === 'nightPower' && b.guardValue) || null : null);
  const dayGuard = (uid, t) => dayGuardOf(uid, t)?.guardValue || 0;
  const lessDamage = (uid, dmg) => { const g = dayGuard(uid); return g ? Math.max(1, Math.round(dmg * (1 - g / 100))) : dmg; };
  // Sylvain (Charmeur) : les offrandes rapportent plus de points de soutien.
  const giftPts = (uid, p) => Math.round(p * (1 + relSum(relBonuses(uid), 'giftBoost') / 100));
  // Lorenz (Noblesse oblige) : rente d'or à la première connexion du jour.
  function dailyStipend(userId, t) {
    const gold = relSum(relBonuses(userId), 'dailyGold');
    if (!gold || !ctx.statOf || !ctx.setStat) return 0;
    const day = Math.floor((t + zoneOffset(t, C.schedule?.timezone || 'Europe/Paris')) / 86_400_000);
    if (ctx.statOf(userId, 'stipend_day') >= day) return 0;
    ctx.setStat(userId, 'stipend_day', day);
    grant(userId, gold, 0, 'relation');
    return gold;
  }
  // Jeritza (Faucheur de la mort) : un Strike down! qui met hors de combat rapporte de l'or et de la renommée.
  function reaperReward(userId) {
    const d = relBonuses(userId).find((b) => b.kind === 'attackXp' && (b.goldValue || b.xpValue));
    if (!d) return null;
    grant(userId, d.goldValue || 0, d.xpValue || 0, 'relation');
    return { gold: d.goldValue || 0, xp: d.xpValue || 0 };
  }
  // Bonus de puissance d'une action de combat (en %), selon la bataille : x = { b, side, T, owners, rows, here, aura, row }.
  function relPower(rb, x) {
    if (!rb.length) return 0;
    const { b, side, T, owners, rows, here, aura, row } = x;
    const mine = row.faction;
    const other = side === 'attack' ? 'defense' : 'attack';
    const atk = side === 'attack';
    let add = 0;
    for (const r of rb) {
      const k = r.kind;
      // Claude : tant que l'aptitude du seigneur de ma faction est active, +powerValue % de puissance.
      if (k === 'gaugeBoost') { if (r.powerValue && activeBuff(mine)) add += r.powerValue; continue; }
      // Lysithea (Prodige) : tout le bonus pour un mage, la moitié pour les autres classes.
      // Constance (Double personnalité) : la nuit, +value % de puissance.
      if (k === 'nightPower') { if (isNight(row.created_at)) add += r.value; continue; }
      // Dimitri (Fureur du roi) : dès qu'il manque 1 PV, +value % ; doublé sous la moitié des PV.
      if (k === 'kingFury') { const h = hpOn() && typeof row.user_id === 'number' ? playerHp(row.user_id) : null; if (h && h.cur < h.max) add += h.cur < h.max / 2 ? r.value * 2 : r.value; continue; }
      if (k === 'magePower') { add += isMageClass(q.char.get(row.user_id)?.class) ? r.value : r.value / 2; continue; }
      // Edelgard : contre les factions de sa fiche (factions ; par défaut l'Église), que l'on attaque ou défende.
      const vsList = config.relations?.bonuses?.[r.gid]?.factions || [CH.faction];
      const ok = (k === 'vsChurch' && vsList.includes(atk ? b.defender : b.attacker))
        || (k === 'withGeneral' && (rows.some((w) => w.user_id === `g:${r.gid}` && w.side === side) || here[side].some((p) => p.id === `g:${r.gid}`)))
        || (k === 'nearChurch' && [T, ...neighbors(T)].some((n) => owners.get(n) === CH.faction))
        || (k === 'annexAttack' && atk && ANNEX.has(T))
        || (k === 'partnerAttack' && atk)
        || (k === 'partnerDefense' && !atk)
        || k === 'allPower'
        || ((k === 'territoryBoost' || k === 'territoryPower' || k === 'abyssLord') && r.territory === T)
        // Hapi (Soupir) : un général ennemi combat dans cette bataille.
        || (k === 'vsGeneral' && (rows.some((w) => w.side === other && String(w.user_id).startsWith('g:')) || here[other].some((p) => String(p.id).startsWith('g:'))))
        || (k === 'zoneDefense' && !atk && (T === r.territory || neighbors(r.territory).includes(T)))
        || (k === 'homeDefense' && !atk && startFaction(terr(T)) === mine)
        || (k === 'outnumbered' && here[side].length < here[other].length)
        || (k === 'auraBoost' && aura > 0)
        || (k === 'crowdPower' && new Set(rows.filter((w) => w.side === side && typeof w.user_id === 'number' && w.user_id !== row.user_id).map((w) => w.user_id)).size >= 3)
        || (k === 'lateStrike' && row.created_at >= b.ends_at - 2 * TURN_MS)
        // Monica (Attaque surprise) : ma toute première action de combat dans cette bataille.
        || (k === 'firstStrike' && !rows.some((w) => w !== row && w.user_id === row.user_id && (w.kind || 'action') === 'action' && (w.created_at < row.created_at || (w.created_at === row.created_at && (w.id || 0) < (row.id || 0)))))
        || (k === 'capitalAttack' && atk && CAPITALS.has(T))
        || (k === 'flankAttack' && atk && neighbors(T).filter((n) => owners.get(n) === mine).length >= 2)
        || (k === 'crusadeAttack' && atk && b.defender && crusadeOf() === b.defender)
        || (k === 'emptyAttack' && atk && !here.defense.length);
      if (ok) add += r.value;
    }
    return add;
  }

  // Liste de tous les bonus et malus actifs d'un joueur : classes, soutiens, faction, seigneur, capitale, exil, blessure, Overdrive.
  function modsOf(userId) {
    const ch = q.char.get(userId);
    const ps = q.state.get(userId);
    if (!ch) return [];
    const out = [];
    const side = effFaction(userId);
    const exiled = !!ps?.exile_faction;
    for (const id of fx.pathOf(ch)) if (config.classes.find((c) => c.id === id)?.effectText) out.push({ type: 'class', class: id, tone: 'buff' });
    const pts = relPoints(userId);
    for (const b of relBonuses(userId)) out.push({ type: 'support', general: b.gid, kind: b.kind, value: b.value, base: b.base, extra: b.extra || 0, hp: b.hpValue || 0, power: b.powerValue || 0, gold: b.goldValue || 0, xp: b.xpValue || 0, guard: b.guardValue || 0, territory: b.territory || null, partner: b.partner || null, partnerLevel: b.partnerLevel || null, level: relLevel(pts.get(b.gid) || 0), tone: 'buff' });
    const links = side ? playerRelList(userId).filter((x) => x.level && x.faction === side) : [];
    if (links.length) out.push({ type: 'playerSupport', n: links.length, names: links.slice(0, 3).map((x) => x.pseudo).join(', '), cap: RP.bonus.capPct, tone: 'buff' });
    const od = overdriveOf(userId);
    if (od) out.push({ type: 'overdrive', level: od, ...odCfg(od), tone: 'buff' });
    if (side && !exiled) {
      const pk = perks(side);
      if (pk.outnumberedMax) out.push({ type: 'perk', perk: 'outnumbered', n: Math.round(baseBonus(side) * 10) / 10, max: pk.outnumberedMax, tone: 'buff' });
      else if (underdogMult(side) > 1) out.push({ type: 'perk', perk: 'underdog', n: Math.round(underdogMult(side) * 100) / 100, tone: 'buff' });
      const H = history();
      if (H.power.get(side)) out.push({ type: 'perk', perk: 'revanche', n: Math.round(H.power.get(side) * 100) / 100, hp: Math.round(H.points.get(side) * 100), tone: 'buff' });
      if (H.hegemon === side) out.push({ type: 'perk', perk: 'hegemony', n: Math.round(H.malus * 100), hp: Math.round(Math.min(1, H.malus * (REV().xpMalusFactor ?? 1)) * 100), tone: 'debuff' });
      for (const k of ['neverOut', 'autoRetreat', 'freeRevive', 'efficiency']) if (pk[k]) out.push({ type: 'perk', perk: k, tone: 'buff' });
      if (pk.rewardMultiplier > 1) out.push({ type: 'perk', perk: 'rewards', n: pk.rewardMultiplier, tone: 'buff' });
      if (pk.pointsMultiplier > 1) out.push({ type: 'perk', perk: 'points', n: pk.pointsMultiplier, tone: 'buff' });
      if (pk.hiddenAtBase) out.push({ type: 'perk', perk: 'hidden', place: C.homeBases[side], tone: 'buff' });
      if (activeBuff(side)) out.push({ type: 'lord', faction: side, until: buffUntil(side), tone: 'buff' });
      const ws = warState();
      if (despPct(side, ws)) out.push({ type: 'perk', perk: 'desperation', n: despPct(side, ws), hp: CBD.hpLessLoss, tone: 'buff' });
      if (ws.coalition.has(side)) out.push({ type: 'perk', perk: 'coalition', faction: ws.dominant, tone: 'buff' });
      if (ws.leader && ws.leader !== side) out.push({ type: 'perk', perk: 'bounty', faction: ws.leader, n: CBB.rewardPct, tone: 'buff' });
    }
    if (hpOn() && ps && ps.status !== 'dead') {
      const fp = fatiguePayload(userId);
      if (ashenMarkUntil(userId)) out.push({ type: 'perk', perk: 'ashenMark', n: AD().markPowerPct, hp: AD().markHealPct, tone: 'debuff' });
      else if (fp.level || fp.hpCost) out.push({ type: 'fatigue', level: fp.level, hp: fp.hpCost, pct: fp.powerPct, maxed: fp.maxed, nextDrop: fp.nextDrop, tone: 'debuff' });
    }
    if (side && capitalLost(side, ownersMap())) out.push({ type: 'capitalLost', pct: C.capital.lossPct || 0, tone: 'debuff' });
    { const pk = perkEffects(userId)[0]; if (pk) out.push({ type: 'perkBuff', buff: pk.perk, tone: 'buff' }); }
    if (ps?.frozen && (limitsOf(userId), q.state.get(userId)?.frozen)) out.push({ type: 'frozen', tone: 'debuff' });
    if (exiled) out.push({ type: 'exile', pct: Math.round((1 - (C.exile.rewardMultiplier ?? 1)) * 100), tone: 'debuff' });
    if ((ps?.reward_debuff || 0) > 0) out.push({ type: 'rewardDebuff', n: ps.reward_debuff, tone: 'debuff' });
    if (ps?.status === 'retreating') out.push({ type: 'retreating', until: ps.retreat_until, tone: 'debuff' });
    if (ps?.status === 'dead') out.push({ type: 'wounded', tone: 'debuff' });
    if (ps && ps.status !== 'dead' && hpOn()) { const h = playerHp(userId, ps, ch); const m = h ? hpMalus(h.frac) : 0; if (m) out.push({ type: 'hpLow', pct: m, hp: hpPct(h), tone: 'debuff' }); }
    return out;
  }
  // Autres sources : ce que les autres apportent à une unité là où elle se trouve (auras des alliés proches, malus des ennemis
  // présents, constructions, capitale, appel à l'aide, insaisissable, contre-attaque). Même calcul que dans les batailles.
  function otherSources(me, faction, T, t = Date.now()) {
    if (!T || !faction) return null;
    const owners = ownersMap();
    const people = [];
    for (const r of q.alivePlayers.all()) if (r.territory) people.push({ ...person(r), name: q.char.get(r.user_id)?.pseudo || '' });
    for (const g of q.generals.all()) if (g.status === 'alive' && g.territory && GEN.has(g.gid)) people.push({ ...genPerson(g), name: GEN.get(g.gid).name });
    const others = people.filter((x) => x.id !== me.id);
    const around = new Set([T, ...neighbors(T)]);
    const around2 = new Set(around);
    for (const n of around) for (const m of neighbors(n)) around2.add(m);
    const dist = (id) => (id === T ? 0 : around.has(id) ? 1 : around2.has(id) ? 2 : 9);
    const allies = others.filter((x) => x.faction === faction && around2.has(x.territory));
    const alliesHere = people.filter((x) => x.faction === faction && x.territory === T);
    const enemiesHere = others.filter((x) => x.faction && x.faction !== faction && x.territory === T);
    const items = [];
    // Auras des alliés (portée, classes visées, Gremory), plafonnées comme en bataille.
    let aura = 0;
    const auraFrom = new Set();
    for (const a of allies) {
      const reach = Math.max(0, ...a.effects.filter((e) => e.kind === 'reach').map((e) => e.distance || 0));
      const d = dist(a.territory);
      for (const e of a.effects) {
        if (e.kind !== 'aura' || d > Math.max(e.range === 'territory' ? 0 : 1, reach)) continue;
        if (e.targets && !me.path.some((c) => e.targets.includes(c))) continue;
        if (e.except && me.path.includes(e.except)) continue;
        aura += e.pct;
        auraFrom.add(a.name);
      }
      if (d === 0) {
        const boost = a.effects.find((e) => e.kind === 'auraBoost');
        if (boost) { aura += (boost.pct / 100) * Math.max(0, ...alliesHere.map((x) => fx.sumOf(x.effects, 'aura'))); auraFrom.add(a.name); }
      }
    }
    aura = Math.round(Math.min(AURA_CAP, aura) * 10) / 10;
    if (aura > 0) items.push({ type: 'auras', pct: aura, from: [...auraFrom], tone: 'buff' });
    // Malus des ennemis présents : un même effet ne compte qu'une fois.
    const cut = { attack: 0, defense: 0 };
    const cutFrom = { attack: new Set(), defense: new Set() };
    for (const side of ['attack', 'defense']) {
      const seen = new Set();
      for (const en of enemiesHere) {
        for (const d of en.effects) {
          const key = d.id || `${d.kind}:${d.target}:${d.pct}:${JSON.stringify(d.filter || {})}`;
          if (d.kind !== 'debuff' || seen.has(key) || (d.target !== 'both' && d.target !== side) || !matchesFilter(d.filter, me)) continue;
          seen.add(key);
          cut[side] += d.pct;
          cutFrom[side].add(en.name);
        }
      }
    }
    for (const side of ['attack', 'defense']) if (cut[side]) items.push({ type: 'enemyDebuff', side, pct: cut[side], from: [...cutFrom[side]], tone: 'debuff' });
    // Territoire : constructions, capitale, bataille en cours, insaisissable.
    const mineHere = owners.get(T) === faction;
    const bld = buildOf(T);
    if (bld && mineHere) {
      const spec = C.build.specs[bld.spec] || {};
      items.push({ type: 'building', spec: bld.spec, level: bld.level, pct: (spec.defensePct || spec.goldPct || spec.xpPct || spec.hpRegen || 0) * bld.level, tone: 'buff' });
    }
    const guard = Math.round((capitalGuard(T, owners) - 1) * 100);
    if (guard > 0 && mineHere) items.push({ type: 'capitalGuard', pct: guard, tone: 'buff' });
    const b = q.openBattle.get(T);
    if (b && b.help) {
      const mySide = b.attacker === faction ? 1 : -1;
      items.push({ type: 'rallyHelp', pct: b.help * mySide, tone: b.help * mySide > 0 ? 'buff' : 'debuff' });
    }
    const shield = shieldUntil(T, owners, t);
    if (shield && mineHere) items.push({ type: 'shield', until: shield, tone: 'buff' });
    if (PLAYABLE.has(faction)) {
      const targets = TERR.filter((x) => counterOn(faction, x.id, owners, t)).length;
      if (targets) items.push({ type: 'counter', pct: counterBonus(faction), n: targets, tone: 'buff' });
    }
    return { attackPct: Math.round((aura - cut.attack) * 10) / 10, defensePct: Math.round((aura - cut.defense) * 10) / 10, items };
  }
  function playerOthers(userId) {
    const ps = q.state.get(userId);
    const ch = q.char.get(userId);
    if (!ps || !ch || ps.status === 'dead' || !ps.territory) return null;
    return otherSources(person({ ...ch, user_id: userId, territory: ps.territory, faction: effFaction(userId) }), effFaction(userId), ps.territory);
  }
  function genModsOf(row) {
    const out = [];
    for (const id of genPath(row.gid)) if (config.classes.find((c) => c.id === id)?.effectText) out.push({ type: 'class', class: id, tone: 'buff' });
    if (isLord(row)) out.push({ type: 'lordGen', tone: 'buff' });
    if (firedUp(row)) out.push({ type: 'firedUp', tone: 'buff' });
    const self = selfOf(row.gid);
    if (self) out.push({ type: 'self', general: row.gid, ...self, partnerOk: self.partner ? selfPartnerOk(self, row.faction) : undefined, tone: 'buff' });
    if (row.faction && PLAYABLE.has(row.faction) && activeBuff(row.faction)) out.push({ type: 'lord', faction: row.faction, until: buffUntil(row.faction), tone: 'buff' });
    if (row.faction && PLAYABLE.has(row.faction) && capitalLost(row.faction, ownersMap())) out.push({ type: 'capitalLost', pct: C.capital.lossPct || 0, tone: 'debuff' });
    if (row.status === 'alive' && hpOn()) { const h = genHpOf(row); const m = hpMalus(h.frac); if (m) out.push({ type: 'hpLow', pct: m, hp: hpPct(h), tone: 'debuff' }); }
    return out;
  }

  // Points de soutien gagnés autrement qu'en offrande (bataille gagnée côte à côte), avec le même plafond (un seul S).
  function addSupport(userId, gid, n, t) {
    if (!n || !befriendable(gid)) return 0;
    const pts = relPoints(userId);
    const cur = pts.get(gid) || 0;
    const sElsewhere = [...pts].some(([id, v]) => id !== gid && v >= S_POINTS);
    const next = Math.min(sElsewhere ? S_POINTS - 1 : S_POINTS, cur + n);
    if (next <= cur) return 0;
    db.prepare(`INSERT INTO relations (user_id, gid, points, updated_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (user_id, gid) DO UPDATE SET points = excluded.points, updated_at = excluded.updated_at`).run(userId, gid, next, t);
    return next - cur;
  }
  // Bataille gagnée : chaque joueur du camp vainqueur gagne des points de soutien avec les généraux alliés qui y ont combattu.
  function battleSupport(b, winSide, t) {
    const n = R.battleWin ?? 20;
    if (!n) return;
    const gens = q.generalContribs.all(b.id).filter((c) => c.side === winSide).map((c) => q.general.get(c.gid)).filter((g) => g && g.status === 'alive');
    if (!gens.length) return;
    for (const { user_id: uid } of q.sideActors.all(b.id, winSide)) {
      const side = effFaction(uid);
      for (const g of gens) if (g.faction === side) addSupport(uid, g.gid, n, t);
    }
  }

  // Offrir une fleur ou envoyer une lettre : 1 action et de l'or, à un général vivant allié à son camp.
  function giveGift(userId, ps, gid, kind, t) {
    const gift = R.gifts[kind];
    if (!gift || !befriendable(gid)) throw new HttpError(400, 'invalid_action');
    const g = q.general.get(gid);
    if (isWolf(g) && effFaction(userId) !== WF) return wolfGift(userId, ps, g, kind, gift, t);
    if (isMerc(g)) return mercGift(userId, ps, g, kind, gift, t);
    if (!g || g.status !== 'alive' || g.faction !== effFaction(userId)) throw new HttpError(409, 'not_allied');
    const pts = relPoints(userId);
    const cur = pts.get(gid) || 0;
    const sElsewhere = [...pts].some(([id, n]) => id !== gid && n >= S_POINTS);
    const cap = sElsewhere ? S_POINTS - 1 : S_POINTS;
    if (cur >= cap) throw new HttpError(409, sElsewhere && cur < S_POINTS ? 'support_s_taken' : 'support_max');
    // Cadeau sur place : il faut être vivant sur le territoire du général, et une fois par heure.
    if (gift.sameTerritory && (ps.status !== 'alive' || ps.territory !== g.territory)) throw new HttpError(409, 'not_here');
    if (gift.cooldownMinutes && t < (q.giftCooldown.get(userId, kind)?.at || 0) + gift.cooldownMinutes * 60_000) throw new HttpError(429, 'gift_cooldown');
    if (settle(ps, t).actions < (gift.actions || 0)) throw new HttpError(409, 'no_actions');
    if (!pay(userId, gift.gold || 0, 'gift')) throw new HttpError(409, 'not_enough_gold');
    for (let i = 0; i < (gift.actions || 0); i += 1) spend(q.state.get(userId), t);
    const next = Math.min(cap, cur + giftPts(userId, gift.points)); // Sylvain
    db.prepare(`INSERT INTO relations (user_id, gid, points, updated_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (user_id, gid) DO UPDATE SET points = excluded.points, updated_at = excluded.updated_at`).run(userId, gid, next, t);
    if (gift.cooldownMinutes) q.setGiftCooldown.run(userId, kind, t);
    metric(`gift:${kind}`, 1);
    return { general: gid, kind, gained: next - cur, points: next, level: relLevel(next), up: relLevel(next) !== relLevel(cur) };
  }

  // ------------------------------------------------------------ Relations entre joueurs
  // Une jauge partagée par paire de joueurs (ce que l'un offre fait monter le niveau des deux), plafonnée à `players.maxLevel` (A+).
  // Même offrandes qu'avec les généraux, sans autre limite que leur prix (le cadeau sur place : une fois par paire toutes les 30 min).
  // Celui qui reçoit peut « Dire merci » une fois (24 h) : +pct % des points de l'offrande. Bonus : quand deux joueurs du même camp
  // combattent dans la même bataille, du même côté, chacun gagne bonus.values[niveau] % de puissance (capPct au total).
  const RP = {
    maxLevel: 'A+', gifts: R.gifts, thanks: { pct: 20, min: 1, hours: 24 }, bonus: { values: [], capPct: 10, heal: [] }, closest: 4,
    ...(R.players || {}),
  };
  const RP_CAP = R.levels.find((l) => l.id === RP.maxLevel)?.points || S_POINTS;
  const pair = (u, v) => (u < v ? [u, v] : [v, u]);
  const pairPoints = (u, v) => (u === v ? 0 : q.pairGet.get(...pair(u, v))?.points || 0);
  function addPairPoints(u, v, n, t) {
    const cur = pairPoints(u, v);
    const next = Math.min(RP_CAP, cur + n);
    q.pairSet.run(...pair(u, v), next, t);
    return { before: cur, after: next, gained: next - cur };
  }
  function playerRelList(userId) {
    return q.pairsOf.all(userId, userId, userId).map((r) => {
      const ch = q.char.get(r.other);
      const prof = ch ? q.profileOf.get(ch.pseudo) : null;
      return ch ? { pseudo: ch.pseudo, avatar: prof?.avatar || null, faction: effFaction(r.other) || ch.faction, class: ch.class, points: r.points, level: relLevel(r.points) } : null;
    }).filter(Boolean).sort((a, b) => b.points - a.points || a.pseudo.localeCompare(b.pseudo));
  }
  const findPlayer = (pseudo) => (pseudo ? q.profileOf.get(String(pseudo)) : null);
  function playerRelationPayload(userId, other, t = Date.now()) {
    const n = pairPoints(userId, other.user_id);
    const me = q.state.get(userId);
    const them = q.state.get(other.user_id);
    const presentGift = RP.gifts.present;
    const last = presentGift?.cooldownMinutes ? q.lastPlayerGift.get(userId, other.user_id, 'present')?.at || 0 : 0;
    return {
      pseudo: other.pseudo, avatar: other.avatar, faction: effFaction(other.user_id) || other.faction, class: other.class, points: n, level: relLevel(n),
      levels: R.levels.filter((l) => l.points <= RP_CAP), cap: RP_CAP, gifts: RP.gifts, bonus: RP.bonus,
      sameCamp: !!effFaction(userId) && effFaction(userId) === effFaction(other.user_id),
      together: !!me && !!them && me.status === 'alive' && them.status === 'alive' && me.territory === them.territory,
      presentReadyAt: presentGift?.cooldownMinutes ? last + presentGift.cooldownMinutes * 60_000 : 0,
    };
  }
  function givePlayerGift(userId, ps, other, kind, t) {
    const gift = RP.gifts[kind];
    if (!gift) throw new HttpError(400, 'invalid_action');
    if (!other || other.user_id === userId) throw new HttpError(409, 'invalid_action');
    const cur = pairPoints(userId, other.user_id);
    if (cur >= RP_CAP) throw new HttpError(409, 'support_max');
    if (gift.sameTerritory) {
      const them = q.state.get(other.user_id);
      if (!ps || ps.status !== 'alive' || !them || them.status !== 'alive' || them.territory !== ps.territory) throw new HttpError(409, 'not_together');
    }
    if (gift.cooldownMinutes && t < (q.lastPlayerGift.get(userId, other.user_id, kind)?.at || 0) + gift.cooldownMinutes * 60_000) throw new HttpError(429, 'gift_cooldown');
    if ((gift.actions || 0) > 0 && (!ps || settle(ps, t).actions < gift.actions)) throw new HttpError(409, 'no_actions');
    if (!pay(userId, gift.gold || 0, 'gift')) throw new HttpError(409, 'not_enough_gold');
    for (let i = 0; i < (gift.actions || 0); i += 1) spend(q.state.get(userId), t);
    const r = addPairPoints(userId, other.user_id, giftPts(userId, gift.points), t); // Sylvain
    const id = Number(q.addPlayerGift.run(userId, other.user_id, kind, r.gained, t).lastInsertRowid);
    const me = q.char.get(userId);
    notify(other.user_id, 'player_gift', { pseudo: me.pseudo, kind, points: r.gained, gift: id, level: relLevel(r.after) });
    metric(`pgift:${kind}`, 1);
    return { pseudo: other.pseudo, kind, gained: r.gained, points: r.after, level: relLevel(r.after), up: relLevel(r.after) !== relLevel(r.before) };
  }
  function thankGift(userId, giftId, t) {
    const g = q.playerGift.get(Number(giftId) || 0);
    if (!g || g.to_id !== userId) throw new HttpError(404, 'not_found');
    if (g.thanked) throw new HttpError(409, 'already_thanked');
    if (t > g.at + RP.thanks.hours * 3_600_000) throw new HttpError(409, 'thanks_expired');
    if (q.thankGift.run(g.id).changes !== 1) throw new HttpError(409, 'already_thanked');
    const n = Math.max(RP.thanks.min || 0, Math.round(((g.points || 0) * (RP.thanks.pct || 0)) / 100));
    const r = addPairPoints(userId, g.from_id, n, t);
    const me = q.char.get(userId);
    const giver = q.char.get(g.from_id);
    notify(g.from_id, 'player_thanks', { pseudo: me.pseudo, points: r.gained });
    return { pseudo: giver?.pseudo || '', gained: r.gained, points: r.after, level: relLevel(r.after) };
  }
  // Anniversaires : les joueurs nés ce jour (heure de Paris ; un 29 février se fête le 28 les années non bissextiles). On peut
  // souhaiter l'anniversaire une fois par jour et par personne, avec un cadeau qui rapporte `birthday.points` points de soutien.
  const BDAY = { points: 50, ...(RP.birthday || {}) };
  const bdayTz = () => C.schedule?.timezone || 'Europe/Paris';
  function birthdayKeys(t) {
    const p = zoneParts(t, bdayTz());
    const key = `${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
    const leap = (p.y % 4 === 0 && p.y % 100 !== 0) || p.y % 400 === 0;
    return [key, key === '02-28' && !leap ? '02-29' : key];
  }
  const sameDay = (a, b) => { const x = zoneParts(a, bdayTz()); const y = zoneParts(b, bdayTz()); return x.y === y.y && x.m === y.m && x.d === y.d; };
  function birthdaysPayload(userId, t = Date.now()) {
    const all = q.birthdaysOn.all(...birthdayKeys(t));
    const people = all.filter((r) => r.user_id !== userId).map((r) => {
      const last = q.lastPlayerGift.get(userId, r.user_id, 'birthday')?.at || 0;
      return { pseudo: r.pseudo, avatar: r.avatar, faction: effFaction(r.user_id) || r.faction, class: r.class, wished: !!last && sameDay(last, t) };
    });
    return { mine: all.some((r) => r.user_id === userId), people, points: BDAY.points };
  }
  function wishBirthday(userId, other, t) {
    if (!other || other.user_id === userId) throw new HttpError(409, 'invalid_action');
    if (!q.birthdaysOn.all(...birthdayKeys(t)).some((r) => r.user_id === other.user_id)) throw new HttpError(409, 'not_birthday');
    const last = q.lastPlayerGift.get(userId, other.user_id, 'birthday')?.at || 0;
    if (last && sameDay(last, t)) throw new HttpError(409, 'already_wished');
    const r = addPairPoints(userId, other.user_id, BDAY.points, t);
    const id = Number(q.addPlayerGift.run(userId, other.user_id, 'birthday', r.gained, t).lastInsertRowid);
    notify(other.user_id, 'player_gift', { pseudo: q.char.get(userId).pseudo, kind: 'birthday', points: r.gained, gift: id, level: relLevel(r.after) });
    metric('pgift:birthday', 1);
    return { pseudo: other.pseudo, gained: r.gained, points: r.after, level: relLevel(r.after), up: relLevel(r.after) !== relLevel(r.before) };
  }
  // État « Dire merci » des offrandes reçues récemment (pour les boutons des notifications).
  function giftStates(userId, t = Date.now()) {
    const out = {};
    for (const g of q.giftsTo.all(userId, t - RP.thanks.hours * 3_600_000)) out[g.id] = g.thanked ? 'thanked' : 'open';
    return out;
  }
  // Bonus de combat entre joueurs : partenaires du même camp, du même côté, dans la même bataille (actions de combat).
  function pairPower(uid, partners, memo) {
    let add = 0;
    for (const v of partners) {
      if (v === uid) continue;
      const key = uid < v ? `${uid}:${v}` : `${v}:${uid}`;
      if (!memo.has(key)) memo.set(key, pairPoints(uid, v));
      const i = levelIdx(memo.get(key));
      if (i >= 0) add += RP.bonus.values[Math.min(i, RP.bonus.values.length - 1)] || 0;
    }
    return Math.min(RP.bonus.capPct || 0, add);
  }
  const pairHeal = (u, v) => { const i = levelIdx(pairPoints(u, v)); return i >= 0 ? RP.bonus.heal?.[Math.min(i, (RP.bonus.heal || []).length - 1)] || 0 : 0; };
  // Les proches d'un joueur (généraux et joueurs confondus) ou d'un général (joueurs).
  function closestOfPlayer(userId) {
    const gens = [...relPoints(userId)].filter(([gid, n]) => n > 0 && GEN.has(gid))
      .map(([gid, n]) => ({ type: 'general', id: gid, name: GEN.get(gid).name, avatar: GEN.get(gid).avatar, points: n, level: relLevel(n) }));
    const pls = playerRelList(userId).map((x) => ({ type: 'player', id: x.pseudo, name: x.pseudo, avatar: x.avatar, points: x.points, level: x.level }));
    return [...gens, ...pls].sort((a, b) => b.points - a.points || a.name.localeCompare(b.name)).slice(0, RP.closest);
  }
  const closestOfGeneral = (gid) => q.genFans.all(gid, RP.closest).map((r) => ({ type: 'player', id: r.pseudo, name: r.pseudo, avatar: r.avatar, points: r.points, level: relLevel(r.points) }));

  // ------------------------------------------------------------ Messagerie
  // Salons écrits : global, ma faction seule, et un salon par paire de factions (pour s'allier si on veut). On parle pour le camp
  // où l'on combat (exil compris). Tout est effacé à la fin de la campagne. Le téléphone ne charge que les derniers messages.
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, channel TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_messages_channel ON chat_messages (channel, id);
    CREATE TABLE IF NOT EXISTS chat_reactions (
      message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL, PRIMARY KEY (message_id, user_id, emoji));
    CREATE TABLE IF NOT EXISTS chat_reads (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, channel TEXT NOT NULL, last_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, channel));
  `);
  const CHAT = { page: 30, maxLength: 400, cooldownMs: 1500, emojis: ['\u{1F44D}', '\u{1F602}', '\u{2764}\u{FE0F}', '\u{1F62E}', '\u{1F622}', '\u{1F525}', '\u{2694}\u{FE0F}', '\u{1F91D}'], ...(config.chat || {}) };
  const cq = {
    page: db.prepare(`SELECT m.id, m.user_id, m.body, m.created_at, c.pseudo, c.avatar, c.faction FROM chat_messages m JOIN characters c ON c.user_id = m.user_id
      WHERE m.channel = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`),
    after: db.prepare(`SELECT m.id, m.user_id, m.body, m.created_at, c.pseudo, c.avatar, c.faction FROM chat_messages m JOIN characters c ON c.user_id = m.user_id
      WHERE m.channel = ? AND m.id > ? ORDER BY m.id LIMIT 200`),
    reactions: db.prepare('SELECT message_id, user_id, emoji FROM chat_reactions WHERE message_id IN (SELECT value FROM json_each(?))'),
    add: db.prepare('INSERT INTO chat_messages (campaign_id, channel, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)'),
    last: db.prepare('SELECT created_at FROM chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT 1'),
    msg: db.prepare('SELECT * FROM chat_messages WHERE id = ?'),
    del: db.prepare('DELETE FROM chat_messages WHERE id = ?'),
    hasReact: db.prepare('SELECT 1 FROM chat_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'),
    react: db.prepare('INSERT OR IGNORE INTO chat_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)'),
    unreact: db.prepare('DELETE FROM chat_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'),
    readOf: db.prepare('SELECT last_id FROM chat_reads WHERE user_id = ? AND channel = ?'),
    markRead: db.prepare('INSERT INTO chat_reads (user_id, channel, last_id) VALUES (?, ?, ?) ON CONFLICT(user_id, channel) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)'),
    unread: db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE channel = ? AND id > ? AND user_id != ?'),
    latest: db.prepare(`SELECT m.id, m.body, m.created_at, c.pseudo FROM chat_messages m JOIN characters c ON c.user_id = m.user_id WHERE m.channel = ? ORDER BY m.id DESC LIMIT 1`),
  };
  const CHAT_FACTIONS = [...PLAYABLE];
  const pairId = (a, b) => [a, b].sort().join('+');
  // Salons ouverts à un joueur : global, sa faction, puis sa faction avec chacune des autres.
  function chatChannels(userId) {
    const f = effFaction(userId);
    if (!f) return [];
    return ['global', f, ...CHAT_FACTIONS.filter((x) => x !== f).map((x) => pairId(f, x))];
  }
  function chatChannelOf(userId, channel) {
    if (!chatChannels(userId).includes(String(channel || ''))) throw new HttpError(403, 'chat_channel');
    return String(channel);
  }
  const chatUnreadOf = (userId, channel) => cq.unread.get(channel, cq.readOf.get(userId, channel)?.last_id || 0, userId).n;
  const chatUnreadTotal = (userId) => chatChannels(userId).reduce((n, c) => n + chatUnreadOf(userId, c), 0);
  function chatShape(rows, userId) {
    const reacts = rows.length ? cq.reactions.all(JSON.stringify(rows.map((r) => r.id))) : [];
    return rows.map((r) => {
      const mine = reacts.filter((x) => x.message_id === r.id);
      const reactions = CHAT.emojis.map((e) => ({ e, n: mine.filter((x) => x.emoji === e).length, mine: mine.some((x) => x.emoji === e && x.user_id === userId) })).filter((x) => x.n);
      return { id: r.id, pseudo: r.pseudo, avatar: r.avatar, faction: r.faction, body: r.body, at: r.created_at, mine: r.user_id === userId, reactions };
    });
  }
  function chatUser(req) {
    const user = currentUser(req);
    if (!user) throw new HttpError(401, 'unauthorized');
    if (!q.char.get(user.id)) throw new HttpError(409, 'no_character');
    return user;
  }

  // Strike down! sur un général en repli : dégâts x1,5 ; à 0 PV il est vaincu (récompense, verdict des vainqueurs).
  // Strike down! sur un joueur (après une bataille, ou tout de suite avec un Coup bas) : tous les bonus et malus comptent.
  function strikePlayerNow({ user, ps, ch, t, tg, exMult }) {
    { const c = mercContract(t); if (c && c.uid === tg.user_id && c.faction !== effFaction(user.id)) addRep(user.id, J().rep.hitEmployer); } // frapper l'employeur de Jeralt
    // Coup critique : dégâts doublés (jamais contre une classe robuste). Arme brave : deux coups, chacun son critique.
    const gear = strikeGear(user.id);
    let dmg = 0;
    let crit = false;
    const loaded = loadedDie(user.id, isSturdy(tg.class)); // Dé pipé : premier coup critique
    for (let i = 0; i < gear.hits; i += 1) {
      const c = !isSturdy(tg.class) && ((loaded && i === 0) || strikeCrit(gear, tg.user_id));
      crit = crit || c;
      dmg += strikeOn(user.id, tg.user_id, c, gear);
    }
    if (exMult < 1) dmg = Math.max(1, hpUp(dmg * exMult)); // exténué : frappe affaiblie
    const boosted = strengthDrop(user.id); // Goutte de force : dégâts doublés
    if (boosted) dmg *= 2;
    if (crit) st(user.id, 'strike_crits');
    if (mirrorUp(tg.user_id)) { // Miroir : la cible ne perd rien, le frappeur encaisse tout
      hurtPlayer(user.id, dmg, t);
      wearWeapon(user.id);
      notify(tg.user_id, 'mirror_saved', { pseudo: ch.pseudo, hp: dmg, territory: ps.territory });
      return { target: tg.pseudo, hp: 0, ko: false, crit, hits: gear.hits, poisoned: false, anim: null, mirrored: dmg, boosted, loaded };
    }
    const h = playerHp(tg.user_id);
    let ko = h.cur - dmg <= 0;
    if (ko && saveFromKo(tg.user_id, h.max, t)) ko = false;
    else if (!ko) storePlayerHp(tg.user_id, h.cur - dmg, h.max);
    notify(tg.user_id, 'struck_down', { pseudo: ch.pseudo, hp: Math.min(dmg, h.cur), territory: ps.territory, ko, crit });
    // Bernadetta (Ne m'approchez pas !) : la cible riposte, une part des dégâts reçus revient au frappeur.
    const ripPct = relSum(relBonuses(tg.user_id), 'strikeRiposte');
    const riposte = ripPct && hpOn() ? Math.max(1, hpUp((Math.min(dmg, h.cur) * ripPct) / 100)) : 0;
    if (riposte) hurtPlayer(user.id, riposte, t);
    // Dague empoisonnée : la cible encore debout est empoisonnée.
    const poisoned = gear.poison && !ko && !q.state.get(tg.user_id)?.poisoned;
    if (poisoned) { q.setPoison.run(effFaction(user.id), tg.user_id); notify(tg.user_id, 'poisoned', { pseudo: ch.pseudo, territory: ps.territory }); st(user.id, 'poisoned'); }
    const steal = fx.sumOf(gear.effects, 'lifesteal');
    if (steal && hpOn()) healPlayer(user.id, hpUp(Math.min(dmg, h.cur) * steal / 100));
    wearWeapon(user.id);
    // Yuri (Main leste) : chaque Strike down! vole de l'or à la cible.
    const yuri = relBonuses(user.id).find((x) => x.kind === 'abyssLord');
    const stolen = yuri?.goldValue ? Math.min(yuri.goldValue, q.gold.get(tg.user_id)?.gold || 0) : 0;
    if (stolen > 0) { q.takeGold.run(stolen, tg.user_id); q.addGoldRaw.run(stolen, user.id); notify(tg.user_id, 'robbed', { gold: stolen }); }
    let reaped = null;
    if (ko) {
      storePlayerHp(tg.user_id, 0, h.max);
      // Mis hors de combat comme un repli manqué : retour payant (x2 après une attaque ratée), actions vidées, gains réduits.
      woundPlayer(tg.user_id, tg.fall_mult || 1, tg.retreat_penalty || 0, t, true);
      journal('struck_down', { pseudo: ch.pseudo, target: tg.pseudo, territory: ps.territory, faction: effFaction(user.id) }, t);
      reaped = reaperReward(user.id); // Jeritza
    }
    metric('strikes', 1);
    st(user.id, 'strikes'); // distinction Coupe-gorge
    const anim = { attacker: { pseudo: ch.pseudo, avatar: q.profileOf.get(ch.pseudo)?.avatar || null, faction: effFaction(user.id) }, victim: { pseudo: tg.pseudo, avatar: tg.avatar, faction: effFaction(tg.user_id) }, hp: Math.min(dmg, h.cur), crit, ko, territory: ps.territory, hits: gear.hits, poisoned, weapon: gear.eq?.weapon.id || null };
    q.addStrikeAnim.run(tg.user_id, JSON.stringify(anim), t); // la victime la verra en direct ou à sa prochaine connexion
    return { target: tg.pseudo, hp: Math.min(dmg, h.cur), ko, crit, hits: gear.hits, poisoned, anim, riposte, stolen, reaped, boosted, loaded };
  }
  // Dé pipé : le prochain Strike down! (hors classe robuste) est un coup critique ; consommé seulement s'il sert.
  function loadedDie(uid, sturdy) {
    if (sturdy || !ctx.statOf || !ctx.setStat || !ctx.statOf(uid, 'item_die')) return false;
    ctx.setStat(uid, 'item_die', 0);
    return true;
  }
  // Miroir : le prochain Strike down! subi est renvoyé entier à celui qui frappe.
  function mirrorUp(uid) {
    if (typeof uid !== 'number' || !ctx.statOf || !ctx.setStat || !ctx.statOf(uid, 'item_mirror')) return false;
    ctx.setStat(uid, 'item_mirror', 0);
    return true;
  }
  // Fumigène : personne ne peut frapper ce joueur (Strike down!, Coup bas, frappe de général) jusqu'à la fin de l'effet.
  const smoked = (uid, t = Date.now()) => !!(ctx.statOf && ctx.statOf(uid, 'item_smoke_until') > t);
  // Goutte de force : consommée au prochain Strike down!, qui fait double dégâts.
  function strengthDrop(uid) {
    if (!ctx.statOf || !ctx.setStat || !ctx.statOf(uid, 'item_strength')) return false;
    ctx.setStat(uid, 'item_strength', 0);
    return true;
  }
  // Coup bas sur un général mis à 0 PV : il se replie (ou tombe s'il est pris au piège) ; un seigneur reste à 1 PV.
  function lowBlowGeneralKo(row, uid, t) {
    if (isWolf(row)) { wolfDown(row, [uid], effFaction(uid), { id: null, territory: row.territory }, t); return; }
    if (isMerc(row)) { mercAway(row, [uid], effFaction(uid), t); return; }
    if (!row || !canRetreat(row, t)) return;
    const side = effFaction(uid);
    retreatGeneral(row, { id: null, territory: row.territory, attacker: side, defender: row.faction }, [uid], side, t);
  }
  // Sortie de secours : à la prochaine défaite, repli immédiat vers un territoire allié voisin (sinon la capitale), sans Strike down! possible.
  function ejectNow(uid, t) {
    if (!ctx.statOf || !ctx.setStat || !ctx.statOf(uid, 'item_eject')) return false;
    const side = effFaction(uid);
    const owners = ownersMap();
    const from = q.state.get(uid)?.territory;
    const to = (from && neighbors(from).find((n) => isHome(side, n, owners) && !q.openBattle.get(n))) || spawnTerritory(side, owners);
    if (!to || to === from) return false;
    ctx.setStat(uid, 'item_eject', 0);
    q.setTerritory.run(to, uid);
    notify(uid, 'ejected', { territory: from, to });
    return true;
  }
  function strikeGeneral(res, { user, ps, ch, t, battle, gens, gid, exMult, direct = null }) {
    const g = direct || gens.find((x) => x.gid === gid);
    if (!direct) {
      if (!battle || !g) throw new HttpError(409, 'strike_target');
      if (q.addStrike.run(battle.id, user.id, `g:${gid}`, t).changes !== 1) throw new HttpError(409, 'strike_target');
    }
    const gear = strikeGear(user.id);
    let dmg = 0;
    let crit = false;
    const loaded = loadedDie(user.id, isSturdy(genClass(gid))); // Dé pipé
    for (let i = 0; i < gear.hits; i += 1) {
      const c = !isSturdy(genClass(gid)) && !selfDayGuard(gid) && ((loaded && i === 0) || strikeCrit(gear, `g:${gid}`)); // Constance le jour : pas de critique
      crit = crit || c;
      dmg += strikeOnGeneral(user.id, g, c, gear);
    }
    if (exMult < 1) dmg = Math.max(1, hpUp(dmg * exMult));
    const boosted = strengthDrop(user.id); // Goutte de force
    if (boosted) dmg *= 2;
    const dgG = selfDayGuard(gid);
    if (dgG) dmg = Math.max(1, Math.round(dmg * (1 - dgG / 100))); // Constance le jour
    const h = genHpOf(g);
    let ko = h.cur - dmg <= 0;
    if (ko && selfLastStand(g, t)) { ko = false; dmg = Math.max(0, h.cur - 1); } // Rodrigue : il reste à 1 PV
    const name = GEN.get(gid).name;
    const steal = fx.sumOf(gear.effects, 'lifesteal');
    if (steal && hpOn()) healPlayer(user.id, hpUp(Math.min(dmg, h.cur) * steal / 100));
    wearWeapon(user.id);
    let reaped = null;
    if (ko) {
      reaped = reaperReward(user.id); // Jeritza
      storeGenHp(g, 1, h.max);
      q.setGenRetreat.run(null, null, gid);
      journal('general_struck_down', { pseudo: ch.pseudo, general: gid, faction: effFaction(user.id), territory: ps.territory }, t);
      if (direct) lowBlowGeneralKo(q.general.get(gid), user.id, t);
      else defeatGeneral(q.general.get(gid), q.sideActors.all(battle.id, battle.success ? 'attack' : 'defense').map((r) => r.user_id), effFaction(user.id), battle, t);
    } else storeGenHp(g, h.cur - dmg, h.max);
    const ripS = selfKind(gid, 'strikeRiposte'); // Bernadetta : elle riposte
    if (ripS && hpOn() && dmg > 0) hurtPlayer(user.id, Math.max(1, hpUp((Math.min(dmg, h.cur) * ripS.value) / 100)), t);
    metric('strikes', 1);
    st(user.id, 'strikes');
    const anim = { attacker: { pseudo: ch.pseudo, avatar: q.profileOf.get(ch.pseudo)?.avatar || null, faction: effFaction(user.id) }, victim: { pseudo: name, avatar: GEN.get(gid).avatar, faction: g.faction, general: true }, hp: Math.min(dmg, h.cur), crit, ko, territory: ps.territory, hits: gear.hits, poisoned: false, weapon: gear.eq?.weapon.id || null };
    const strike = { target: name, hp: Math.min(dmg, h.cur), ko, crit, hits: gear.hits, poisoned: false, anim, general: true, reaped, boosted, loaded };
    if (direct) return strike;
    reply(res, user, { strike });
    return strike;
  }

  const routes = {
    // Messagerie : salons, messages (les derniers, ou plus anciens avec before, ou nouveaux avec after), envoi, réactions, suppression.
    'GET /api/chat': async (req, res) => {
      const user = chatUser(req);
      const channels = chatChannels(user.id).map((id) => {
        const l = cq.latest.get(id);
        return { id, unread: chatUnreadOf(user.id, id), last: l ? { pseudo: l.pseudo, body: l.body.slice(0, 80), at: l.created_at } : null };
      });
      send(res, 200, { channels, emojis: CHAT.emojis, maxLength: CHAT.maxLength });
    },
    'GET /api/chat/messages': async (req, res) => {
      const user = chatUser(req);
      const u = new URL(req.url, 'http://x');
      const channel = chatChannelOf(user.id, u.searchParams.get('channel'));
      const before = Number(u.searchParams.get('before')) || 0;
      const after = Number(u.searchParams.get('after')) || 0;
      let rows;
      let more = false;
      if (after) rows = cq.after.all(channel, after);
      else {
        rows = cq.page.all(channel, before || Number.MAX_SAFE_INTEGER, CHAT.page + 1);
        more = rows.length > CHAT.page;
        rows = rows.slice(0, CHAT.page).reverse();
      }
      // Lire la fin du salon le marque comme lu.
      if (!before && rows.length) cq.markRead.run(user.id, channel, rows[rows.length - 1].id);
      send(res, 200, { channel, messages: chatShape(rows, user.id), more, unread: chatUnreadTotal(user.id) });
    },
    'POST /api/chat/send': async (req, res) => {
      const { channel: ch0, body } = await readJson(req);
      const user = chatUser(req);
      const channel = chatChannelOf(user.id, ch0);
      const text = String(body || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      if (!text) throw new HttpError(400, 'chat_empty');
      if (text.length > CHAT.maxLength) throw new HttpError(400, 'chat_too_long');
      const t = Date.now();
      const last = cq.last.get(user.id);
      if (last && t - last.created_at < CHAT.cooldownMs) throw new HttpError(429, 'chat_cooldown');
      const id = Number(cq.add.run(currentCampaign().id, channel, user.id, text, t).lastInsertRowid);
      cq.markRead.run(user.id, channel, id);
      send(res, 200, { message: chatShape([{ ...cq.msg.get(id), ...q.char.get(user.id), id, created_at: t }], user.id)[0] });
    },
    'POST /api/chat/react': async (req, res) => {
      const { id, emoji } = await readJson(req);
      const user = chatUser(req);
      const m = cq.msg.get(Number(id));
      if (!m) throw new HttpError(404, 'chat_gone');
      chatChannelOf(user.id, m.channel);
      if (!CHAT.emojis.includes(emoji)) throw new HttpError(400, 'chat_emoji');
      if (cq.hasReact.get(m.id, user.id, emoji)) cq.unreact.run(m.id, user.id, emoji); else cq.react.run(m.id, user.id, emoji);
      const row = { ...m, ...q.char.get(m.user_id), id: m.id, user_id: m.user_id };
      send(res, 200, { message: chatShape([row], user.id)[0] });
    },
    'POST /api/chat/delete': async (req, res) => {
      const { id } = await readJson(req);
      const user = chatUser(req);
      const m = cq.msg.get(Number(id));
      if (!m) throw new HttpError(404, 'chat_gone');
      if (m.user_id !== user.id) throw new HttpError(403, 'chat_not_mine');
      db.prepare('DELETE FROM chat_reactions WHERE message_id = ?').run(m.id);
      cq.del.run(m.id);
      send(res, 200, { ok: true });
    },

    'GET /api/relations/player': async (req, res) => {
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      if (!q.char.get(user.id)) throw new HttpError(409, 'no_character');
      const other = findPlayer(new URL(req.url, 'http://x').searchParams.get('pseudo'));
      if (!other || other.user_id === user.id) throw new HttpError(404, 'not_found');
      send(res, 200, playerRelationPayload(user.id, other));
    },
    'POST /api/relations/player/gift': async (req, res) => {
      const { pseudo, kind } = await readJson(req);
      const { user, ps, t } = actor(req);
      const other = findPlayer(pseudo);
      const gift = givePlayerGift(user.id, ps, other, String(kind || ''), t);
      reply(res, user, { gift, relation: playerRelationPayload(user.id, other, t), relations: relationsPayload(user.id) });
    },
    'GET /api/birthdays': async (req, res) => {
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      send(res, 200, birthdaysPayload(user.id));
    },
    'POST /api/birthday': async (req, res) => {
      const { pseudo } = await readJson(req);
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      if (!q.char.get(user.id)) throw new HttpError(409, 'no_character');
      const t = Date.now();
      const wish = wishBirthday(user.id, findPlayer(pseudo), t);
      send(res, 200, { wish, birthdays: birthdaysPayload(user.id, t) });
    },
    'POST /api/relations/thanks': async (req, res) => {
      const { gift } = await readJson(req);
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      send(res, 200, { thanks: thankGift(user.id, gift, Date.now()) });
    },
    // Donner un ordre à un général de son camp (niveau de soutien suffisant, un seul ordre à la fois), ou annuler le sien.
    'POST /api/general/order': async (req, res) => {
      const { general, kind, target, cancel } = await readJson(req);
      const { user, owners, t } = actor(req);
      const row = q.general.get(String(general || ''));
      const ord = row ? q.orderOf.get(row.gid) : null;
      if (cancel) {
        if (!ord || ord.user_id !== user.id) throw new HttpError(409, 'invalid_action');
        q.dropOrder.run(row.gid);
      } else {
        const block = commandBlock(user.id, row);
        if (block) throw new HttpError(409, block === 'level' ? 'order_level' : block === 'camp' ? 'not_allied' : 'invalid_action');
        if (ord) throw new HttpError(409, 'general_busy');
        if (!['attack', 'defend', 'move'].includes(kind) || !terr(target)) throw new HttpError(400, 'invalid_action');
        if (!orderTargets(row, owners)[kind].includes(target)) throw new HttpError(409, 'order_target');
        q.addOrder.run(row.gid, user.id, kind, target, t, t + orderMs());
        journal('general_order', { general: row.gid, kind, territory: target, pseudo: q.char.get(user.id).pseudo, faction: row.faction }, t);
        metric(`order:${kind}`, 1);
      }
      reply(res, user, { general: { id: row.gid, ...orderPayload(user.id, q.general.get(row.gid)) } });
    },
    'GET /api/relations': async (req, res) => {
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      if (!q.char.get(user.id)) throw new HttpError(409, 'no_character');
      send(res, 200, relationsPayload(user.id));
    },
    'POST /api/relations/gift': async (req, res) => {
      const { general, kind } = await readJson(req);
      const { user, ps, t } = actor(req);
      const gift = giveGift(user.id, ps, String(general || ''), String(kind || ''), t);
      reply(res, user, { gift, relations: relationsPayload(user.id) });
    },
    // Se déplacer vers un territoire voisin (1 action, sauf déplacement gratuit : Chevalier pégase et Chevalier faucon).
    'POST /api/move': async (req, res) => {
      const { to, leave } = await readJson(req);
      const { user, ps, ch, t, owners } = actor(req);
      mustBeAlive(ps);
      if (!terr(to)) throw new HttpError(400, 'invalid_territory');
      if (!NEIGHBORS.get(ps.territory)?.has(to)) throw new HttpError(409, 'not_neighbor');
      if (!canEnter(ch.faction, to, owners) && !coalitionEnter(effFaction(user.id), to, owners)) throw new HttpError(409, 'cannot_enter');
      // Paladin noir : rejoindre sans action une bataille menée par sa faction sur un territoire ennemi voisin, une fois par bataille.
      const dest = q.openBattle.get(to);
      const raid = dest && owners.get(to) !== ch.faction && (dest.attacker === ch.faction || dest.defender === ch.faction)
        && effectsOfUser(user.id).some((e) => e.kind === 'enemyMove') && !q.freeMoveUsed.get(dest.id, user.id);
      // Il faut au moins une action pour tenter un déplacement ; il peut alors ne rien coûter.
      if (!raid && settle(ps, t).actions < 1) throw new HttpError(409, 'no_actions');
      const fl = fleeCheck(user.id, ps, leave === true, t);
      if (fl?.lose) { // le dernier attaquant s'en va face à des défenseurs : bataille perdue, il est traité comme un vaincu (repli)
        journal('attack_fled', { territory: fl.b.territory, attacker: fl.b.attacker, defender: fl.b.defender, pseudo: ch.pseudo }, t);
        resolveBattle(fl.b, t, 'fail');
        reply(res, user, { fled: 'lost' });
        return;
      }
      const cancelled = leaveEngagements(user.id, ps.territory, leave === true, t);
      if (fl?.cancel) { // plus personne n'attaque, et personne n'avait défendu : l'attaque est annulée, sans vainqueur
        q.closeBattle.run(t, null, 0, fl.b.id);
        journal('attack_called_off', { territory: fl.b.territory, attacker: fl.b.attacker }, t);
      }
      if (raid) q.addFreeMove.run(dest.id, user.id);
      // Ingrid (Chevalière loyale) : chance de déplacement gratuit vers un territoire où sa faction se bat.
      const mySide = effFaction(user.id);
      const loyal = dest && (dest.attacker === mySide || dest.defender === mySide || defenseCamps(dest.defender, dest.attacker).includes(mySide)) ? relSum(relBonuses(user.id), 'rallyMove') : 0;
      const free = raid || moveRoll() * 100 < freeMoveChance(user.id) + relSum(relBonuses(user.id), 'freeMove') + loyal; // Judith, Ingrid
      const bonus = free ? 0 : spend(ps, t);
      q.setTerritory.run(to, user.id);
      q.tickDebuff.run(user.id);
      onEvent(user.id, 'move');
      // Territoire ennemi : tenu par une autre faction, et ni refuge de la faction ni territoire qu'elle garde.
      const ruler = owners.get(to);
      if (ruler && ruler !== ch.faction && C.homeBases[ch.faction] !== to && guardians[ch.faction] !== ruler) onEvent(user.id, 'enemy_move');
      reply(res, user, { bonus, free, cancelled, ...(fl?.paid ? { fled: 'paid', fleeCost: fl.paid } : {}) });
    },

    // Agir sur le territoire où l'on se trouve.
    // attack, defend, gather : 1 action. hire : renfort payé en or (bataillon en attaque, fortification en défense), sans action.
    'POST /api/act': async (req, res) => {
      const { action, spec, target } = await readJson(req);
      const { user, ps, ch, t, owners } = actor(req);
      mustBeAlive(ps);
      const here = ps.territory;
      const owner = owners.get(here) || null;
      const battle = q.openBattle.get(here);
      // Série d'actions de combat sur un même territoire (Combattant) : nombre d'actions précédentes d'affilée.
      const streak = ps.streak_territory === here ? ps.streak_count : 0;
      let bonus = 0;
      const relFx = []; // effets de soutien déclenchés, affichés au joueur
      const rb = relBonuses(user.id);
      const relGold = (kind, gold) => { if (gold > 0) { grant(user.id, gold, 0, 'relation'); relFx.push({ kind, gold }); } };
      // Ingrid : rejoindre une bataille où un allié a déjà agi, la première fois.
      const joinAlly = (b, side) => {
        if (!b || q.myContribution.get(b.id, user.id)) return;
        if (db.prepare("SELECT COUNT(*) AS n FROM contributions WHERE battle_id = ? AND side = ? AND user_id <> ? AND kind = 'action'").get(b.id, side, user.id).n) relGold('joinGold', relSum(rb, 'joinGold'));
      };
      const homeXp = () => { const xp = relSum(rb, 'homeXp', (x) => x.territory === here); if (xp) { grant(user.id, 0, xp, 'relation'); relFx.push({ kind: 'homeXp', xp }); } };
      if ((action === 'attack' || action === 'defend') && q.banAt.get(user.id, here, t)) throw new HttpError(409, 'hammered');
      if (action === 'attack') {
        if (owner === ch.faction || guardians[ch.faction] === owner) throw new HttpError(409, 'invalid_action');
        const lockNeed = healLockNeed(user.id);
        if (lockNeed) throw new HttpError(409, 'needs_heal');
        if (battle && battle.attacker !== ch.faction) throw new HttpError(409, 'battle_busy');
        overtimeCheck(battle, user.id, t); // prolongations : déjà attaqué dans les dernières minutes
        if (shieldUntil(here, owners, t)) throw new HttpError(409, 'untouchable');
        if (phase(t) === 'closing') throw new HttpError(409, 'campaign_closing');
        bonus = spend(ps, t, true);
        const b = battle || startBattle(here, ch.faction, owner, t, 0, null, user.id);
        joinAlly(battle, 'attack');
        relGold('actionGold', relSum(rb, 'actionGold')); // Shamir
        q.setStreak.run(here, streak + 1, user.id);
        onEvent(user.id, 'attack_action');
        wearWeapon(user.id);
        cm(user.id, 'combat');
        q.addContribution.run(b.id, here, user.id, ch.faction, 'attack', power(ch), t, null, 'action', streak);
        overtimeApply(battle, user.id, t);
        wolfHelp(user.id, b, 'attack', t); // Loups amis
        mercHelp(user.id, b, 'attack', t); // Jeralt (contrat ou ami)
        score(user.id, C.ranking.combat);
        addGauge(ch.faction, C.gauge.perAction);
        addGauge(ch.faction, relSum(rb, 'gaugeBoost')); // Claude : points de jauge en plus, garantis
        onEvent(user.id, 'combat');
        if (ps.exile_faction) { onEvent(user.id, 'exile_combat'); q.addExileCombat.run(currentCampaign().id, user.id); }
        q.tickDebuff.run(user.id);
      } else if (action === 'defend') {
        if (owner !== ch.faction && !guarding(ch.faction, owner, battle)) throw new HttpError(409, 'invalid_action');
        bonus = spend(ps, t, true);
        joinAlly(battle, 'defense');
        relGold('actionGold', relSum(rb, 'actionGold')); // Shamir
        homeXp(); // Monica
        // Pendant une bataille, l'action renforce la défense ; sinon elle pose une garnison qui tient le temps d'une bataille.
        q.setStreak.run(here, streak + 1, user.id);
        onEvent(user.id, 'defend_action');
        wearWeapon(user.id);
        cm(user.id, 'combat');
        q.addContribution.run(battle ? battle.id : null, here, user.id, ch.faction, 'defense', power(ch), t,
          battle ? null : t + C.battleTurns * TURN_MS, 'action', streak);
        if (battle) { wolfHelp(user.id, battle, 'defense', t); mercHelp(user.id, battle, 'defense', t); } // Loups amis, Jeralt
        score(user.id, C.ranking.combat);
        addGauge(ch.faction, C.gauge.perAction);
        addGauge(ch.faction, relSum(rb, 'gaugeBoost')); // Claude : points de jauge en plus, garantis
        onEvent(user.id, 'combat');
        if (ps.exile_faction) { onEvent(user.id, 'exile_combat'); q.addExileCombat.run(currentCampaign().id, user.id); }
        q.tickDebuff.run(user.id);
      } else if (action === 'gather') {
        if (owner !== ch.faction) throw new HttpError(409, 'invalid_action');
        if (battle) throw new HttpError(409, 'battle_here');
        bonus = spend(ps, t);
        const m = 1 + relSum(rb, 'territoryBoost', (x) => x.territory === here) / 100; // Petra (le malus d'exil passe par grant)
        const fert = q.effectAt.get(here, ch.faction, 'fertilizer', t) ? (IT.list.find((x) => x.gatherFactor)?.gatherFactor || 3) : 1; // Engrais
        grant(user.id, Math.round(C.gather.gold * m * fert * (1 + buildEffect(here, 'goldPct') / 100)), Math.round(C.gather.xp * m * fert * (1 + buildEffect(here, 'xpPct') / 100)), 'gather');
        if (fert > 1) relFx.push({ kind: 'fertilizer', factor: fert });
        homeXp(); // Monica
        score(user.id, C.ranking.gather);
        onEvent(user.id, 'gather');
        q.tickDebuff.run(user.id);
      } else if (action === 'build') {
        // Construire ou améliorer sur son territoire, hors bataille : une spécialité par territoire, 1 action et de l'or.
        if (owner !== ch.faction) throw new HttpError(409, 'invalid_action');
        if (battle) throw new HttpError(409, 'battle_here');
        const cur = buildOf(here);
        const use = cur ? cur.spec : spec;
        if (!C.build.specs[use] || (cur && spec && spec !== cur.spec)) throw new HttpError(cur ? 409 : 400, cur ? 'build_spec' : 'invalid_action');
        if (C.build.specs[use].hpRegen && !hpOn()) throw new HttpError(409, 'invalid_action'); // Infirmerie : seulement avec les PV
        const level = cur ? cur.level : 0;
        if (level >= C.build.maxLevel) throw new HttpError(409, 'build_max');
        if (settle(ps, t).actions < 1) throw new HttpError(409, 'no_actions');
        const price = Math.round(C.build.costs[level] * buildFactor(user.id, here)); // Prêtre, Petra, Lorenz
        if (!pay(user.id, price, 'build')) throw new HttpError(409, 'not_enough_gold');
        bonus = spend(ps, t);
        q.buildSet.run(here, use, level + 1);
        if (level + 1 >= C.build.maxLevel) st(user.id, 'max_builds');
        homeXp(); // Monica
        score(user.id, C.ranking.gather);
        onEvent(user.id, 'build');
        cm(user.id, 'build');
        q.tickDebuff.run(user.id);
      } else if (action === 'hire') {
        // Sur son territoire : fortification (moitié prix pour le Prêtre, plus efficace pour l'Évêque).
        // Ailleurs : bataillon, seulement dans une bataille lancée par sa faction.
        const side = owner === ch.faction || guarding(ch.faction, owner, battle) ? 'defense' : 'attack';
        if (side === 'attack' && (!battle || battle.attacker !== ch.faction)) throw new HttpError(409, 'invalid_action');
        if (side === 'attack') overtimeCheck(battle, user.id, t);
        const already = battle ? q.hiredInBattle.get(user.id, battle.id).n : q.hiredGarrison.get(user.id, here, t).n;
        const sturdyFort = side === 'defense' ? fortifySturdy(ch.class) : 0; // chevaliers blindés : Fortifier plus efficace, plus souvent
        if (already >= (sturdyFort ? C.hire.sturdy?.perBattle ?? C.hire.perBattle : C.hire.perBattle)) throw new HttpError(409, 'hire_limit');
        const cost = Math.round((side === 'defense' ? fortifyCost(user.id) : C.hire.gold * (ch.home !== ch.faction ? 1 : hireFactor(ch.faction))) * hireDiscount(user.id, here)); // Caspar, Petra
        const strength = side === 'defense' ? fortifyPower(user.id) * (sturdyFort || 1) : C.hire.power;
        if (!pay(user.id, cost, 'hire')) throw new HttpError(409, 'not_enough_gold');
        q.addContribution.run(battle ? battle.id : null, here, user.id, ch.faction, side, strength, t,
          battle ? null : t + C.battleTurns * TURN_MS, 'hire', 0);
        if (side === 'attack') overtimeApply(battle, user.id, t);
        score(user.id, C.ranking.combat);
        if (side === 'attack') onEvent(user.id, 'battalion');
        st(user.id, 'hires');
      } else if (action === 'escort') {
        // Aider un allié en repli sur mon territoire : 1 action, il est aussitôt mis à l'abri sur le territoire de sa faction le plus proche.
        const side = effFaction(user.id);
        const mate = q.retreatingHere.all(here, t).find((r) => r.pseudo === target && r.user_id !== user.id && effFaction(r.user_id) === side);
        if (!mate) throw new HttpError(409, 'escort_target');
        const home = q.char.get(mate.user_id).faction;
        let dest = null;
        const seen = new Set([here]);
        let ring = [here];
        while (ring.length && !dest) {
          const next = [];
          for (const id of ring) for (const n of neighbors(id)) if (!seen.has(n)) { seen.add(n); next.push(n); }
          dest = next.find((n) => isHome(home, n, owners)) || null;
          ring = next;
        }
        if (!dest) throw new HttpError(409, 'escort_target');
        bonus = spend(ps, t);
        q.setTerritory.run(dest, mate.user_id);
        notify(mate.user_id, 'escorted', { pseudo: ch.pseudo, territory: here, to: dest });
        relFx.push({ kind: 'escort', name: mate.pseudo, to: dest });
      } else if (action === 'rest') {
        if (!hpOn()) throw new HttpError(409, 'invalid_action');
        if (owner !== effFaction(user.id)) throw new HttpError(409, 'invalid_action');
        if (battle) throw new HttpError(409, 'battle_here');
        const h = playerHp(user.id, ps, ch);
        const counted = fatigueTimes(user.id, t - FAT().windowHours * HOUR);
        const exUntil = exhaustedUntil(user.id, t);
        if (h.cur >= h.max && !counted.length && !exUntil) throw new HttpError(409, 'rest_useless');
        // Le repos fait redescendre la fatigue de restLevels niveaux (et efface la fatigue forcée), une fois toutes les restEveryHours heures.
        const restEvery = (Number(FAT().restEveryHours) || 0) * HOUR;
        const rested = restEvery && ctx.statOf && t - ctx.statOf(user.id, 'rest_fatigue_at') < restEvery;
        if (rested && h.cur >= h.max) throw new HttpError(409, 'rest_cooldown');
        bonus = spend(ps, t);
        const before = fatigueLevel(user.id, t);
        if ((counted.length || exUntil) && !rested && restEvery && ctx.setStat) ctx.setStat(user.id, 'rest_fatigue_at', t);
        if (counted.length && !rested) q.setFatigueSince.run(counted[Math.min(counted.length, Math.max(1, Number(FAT().restLevels) || 1)) - 1], user.id); // les plus anciennes ne comptent plus
        if (exUntil && !rested) q.setExhaustedOnly.run(0, user.id);
        // Linhardt (Sieste) : le repos rend en plus un pourcentage des PV max.
        const restPts = (Number(HP.restHp) || 1) + hpUp(h.max * relSum(relBonuses(user.id), 'restHealPct') / 100);
        const healed = h.cur < h.max ? healPlayer(user.id, restPts) : null;
        relFx.push({ kind: 'rest', hp: healed || 0, from: before, to: fatigueLevel(user.id, t) });
      } else if (action === 'heal') {
        // Soigner avec un bâton (Heal, Mend) : 1 action, un allié présent sur le même territoire (joueur ou général), jamais soi-même.
        // Sans Moine dans son arbre de classes, le soin est divisé par deux. Le bâton perd une utilisation.
        if (!hpOn()) throw new HttpError(409, 'invalid_action');
        if (!canStaff(ch)) throw new HttpError(409, 'no_staff_class');
        if (!target || target === ch.pseudo) throw new HttpError(409, 'heal_self');
        const side = effFaction(user.id);
        const chosen = (staffId) => {
          const r = staffId ? q.weaponRow.get(Number(staffId)) : null;
          return r && r.user_id === user.id && WEAP.get(r.weapon)?.heal && (r.uses == null || r.uses > 0) ? r : null;
        };
        let heal = null;
        let staffRow = null;
        const amountFor = (missing) => {
          staffRow = chosen(spec) || pickHealStaff(user.id, missing, ch);
          if (!staffRow) throw new HttpError(409, 'no_staff');
          return WEAP.get(staffRow.weapon).heal * staffFactor(ch) + healBoostOf(user.id) + fx.sumOf(userGearEffects(user.id), 'healGiven', 'pts');
        };
        if (String(target).startsWith('g:')) {
          const g = q.general.get(String(target).slice(2));
          if (!g || g.status !== 'alive' || g.territory !== here || g.faction !== side || !GEN.has(g.gid)) throw new HttpError(409, 'heal_target');
          const gh = genHpOf(g);
          if (gh.cur >= gh.max) throw new HttpError(409, 'hp_full');
          if (genHealsLeft(g) <= 0) throw new HttpError(409, 'gen_heal_limit');
          const amount = amountFor(gh.max - gh.cur);
          bonus = spend(ps, t);
          heal = { name: GEN.get(g.gid).name, hp: healGeneral(g, amount), low: gh.cur / gh.max <= 0.25 };
        } else {
          const other = q.hpHere.all(here, side).find((r) => r.pseudo === target && r.user_id !== user.id);
          if (!other) throw new HttpError(409, 'heal_target');
          const oh = playerHp(other.user_id);
          if (!oh || oh.cur >= oh.max) throw new HttpError(409, 'hp_full');
          const amount = amountFor(oh.max - oh.cur);
          bonus = spend(ps, t);
          heal = { name: other.pseudo, hp: healPlayer(other.user_id, amount + pairHeal(user.id, other.user_id)), low: oh.cur / oh.max <= 0.25 };
          notify(other.user_id, 'healed_by', { pseudo: ch.pseudo, hp: heal.hp });
        }
        heal.staff = staffRow.weapon;
        heal.usesLeft = spendStaff(staffRow);
        addSkill(user.id, SK.heal);
        if (!heal.self && HP.healXp) grant(user.id, 0, HP.healXp, 'heal');
        score(user.id, C.ranking.gather);
        onEvent(user.id, 'heal');
        metric('heals', 1);
        q.tickDebuff.run(user.id);
        relFx.push({ kind: 'healed', name: heal.name, hp: heal.hp, staff: heal.staff, left: heal.usesLeft });
        if (!heal.self) { st(user.id, 'hp_healed', heal.hp); if (heal.low) st(user.id, 'rescues'); }
      } else throw new HttpError(400, 'invalid_action');
      // Dorothea : l'action peut ne pas être consommée.
      if (['attack', 'defend', 'gather', 'build'].includes(action) && saveAction(user.id, here, ch.faction)) relFx.push({ kind: 'saveAction' });
      else if (action === 'gather' && relRoll() * 100 < relSum(rb, 'gatherSave')) { giveActions(user.id, 1); relFx.push({ kind: 'saveAction' }); } // Cyril
      reply(res, user, { bonus, relFx });
    },

    // Téléportation (Évêque noir) : vers un territoire de sa faction ou voisin d'un territoire de sa faction, contre de l'or,
    // sans dépenser d'action. Les récompenses des actions suivantes sont ensuite réduites ; se téléporter à nouveau renouvelle l'effet.
    'POST /api/teleport': async (req, res) => {
      const { to, leave } = await readJson(req);
      const { user, ps, ch, owners, t } = actor(req);
      mustBeAlive(ps);
      const tp = effectsOfUser(user.id).find((e) => e.kind === 'teleport');
      if (!tp) throw new HttpError(409, 'invalid_action');
      if (!terr(to)) throw new HttpError(400, 'invalid_territory');
      if (to === ps.territory) throw new HttpError(409, 'invalid_action');
      if (!canEnter(ch.faction, to, owners)) throw new HttpError(409, 'cannot_enter');
      if (q.myEngagements.get(user.id, ps.territory, t).n && leave !== true) throw new HttpError(409, 'engaged');
      // Coût en PV (Évêque noir) : tp.hpPct % des PV max, impossible sans assez de PV pour rester debout.
      const tph = tp.hpPct && hpOn() ? playerHp(user.id, ps, ch) : null;
      const hpCost = tph ? hpUp((tph.max * tp.hpPct) / 100) : 0;
      if (tph && tph.cur <= hpCost) throw new HttpError(409, 'teleport_hp');
      if (tp.gold > 0 && !pay(user.id, tp.gold, 'teleport')) throw new HttpError(409, 'not_enough_gold');
      if (tph) storePlayerHp(user.id, tph.cur - hpCost, tph.max);
      leaveEngagements(user.id, ps.territory, true, t);
      q.setTerritory.run(to, user.id);
      if (tp.actions) q.setRewardDebuff.run(tp.actions, user.id);
      reply(res, user);
    },

    // Appeler sa faction à l'aide dans une bataille où l'on se trouve (gratuit, une fois par bataille).
    'POST /api/rally': async (req, res) => {
      await readJson(req);
      const { user, ps, ch, t } = actor(req);
      mustBeAlive(ps);
      const battle = q.openBattle.get(ps.territory);
      if (!battle || (battle.attacker !== ch.faction && battle.defender !== ch.faction && !guarding(ch.faction, battle.defender, battle))) throw new HttpError(409, 'invalid_action');
      if (q.addRally.run(battle.id, user.id).changes !== 1) throw new HttpError(409, 'rally_done');
      const boost = relSum(relBonuses(user.id), 'rallyHelp'); // Ignatz
      if (boost) q.addHelp.run(battle.attacker === ch.faction ? boost : -boost, battle.id);
      for (const p of q.factionPlayers.all(ch.faction)) {
        if (p.user_id !== user.id) notify(p.user_id, 'rally', { pseudo: ch.pseudo, territory: ps.territory });
      }
      journal('rally', { pseudo: ch.pseudo, faction: ch.faction, territory: ps.territory, battle: battle.id, actor: user.id }, t);
      const helpers = rallyGenerals(battle, ch.faction, ps.territory, t); // des généraux peuvent accourir
      reply(res, user, { helpers: helpers.map((gid) => GEN.get(gid).name) });
    },

    // Après la chute de son territoire : se replier sur un territoire allié (gratuit).
    'POST /api/retreat': async (req, res) => {
      const { to } = await readJson(req);
      const { user, ps, ch, owners } = actor(req);
      if (ps.status !== 'retreating') throw new HttpError(409, 'not_retreating');
      if (!terr(to)) throw new HttpError(400, 'invalid_territory');
      if (!isHome(ch.faction, to, owners)) throw new HttpError(409, 'invalid_action');
      q.setTerritory.run(to, user.id);
      reply(res, user);
    },

    // Revenir en jeu après être tombé : en payant de l'or (gold), en sacrifiant un niveau de renommée (renown),
    // ou en demandant à un allié de payer (ask).
    'POST /api/revive': async (req, res) => {
      const { mode } = await readJson(req);
      const { user, ps, ch } = actor(req);
      if (ps.status !== 'dead') throw new HttpError(409, 'not_dead');
      if (isOut(ch.faction)) throw new HttpError(409, 'faction_out');
      const mult = ps.fall_mult || 1; // x2 après une attaque ratée
      if (mode === 'gold') {
        const cost = Math.round(reviveCost(ch.faction) * mult * reviveFactor(user.id)); // Marianne
        if (!pay(user.id, cost, 'revive')) throw new HttpError(409, 'not_enough_gold');
        revive(user.id, ch.faction);
      } else if (mode === 'renown') {
        const level = renown(ch.xp).level;
        if (level < 1) throw new HttpError(409, 'no_renown');
        const cost = Math.round(xpForLevel(level) * mult);
        if (q.loseXp.run(cost, user.id, cost).changes !== 1) throw new HttpError(409, 'no_renown');
        revive(user.id, ch.faction);
      } else if (mode === 'ask') {
        if (!ps.revive_asked) {
          q.askRevive.run(user.id);
          for (const p of q.factionPlayers.all(ch.faction)) notify(p.user_id, 'revive_request', { pseudo: ch.pseudo });
        }
      } else throw new HttpError(400, 'invalid_action');
      reply(res, user);
    },

    // Payer le retour d'un allié tombé qui l'a demandé.
    'POST /api/revive/pay': async (req, res) => {
      const { id } = await readJson(req);
      const { user, ps, ch } = actor(req);
      mustBeAlive(ps);
      const target = q.fallen.all(ch.faction, user.id).find((r) => r.user_id === id);
      if (!target) throw new HttpError(409, 'invalid_action');
      if (isOut(ch.faction)) throw new HttpError(409, 'faction_out');
      const cost = Math.round(reviveCost(ch.faction) * (target.fall_mult || 1));
      if (!pay(user.id, cost, 'revive')) throw new HttpError(409, 'not_enough_gold');
      revive(target.user_id, ch.faction);
      notify(target.user_id, 'revived_by', { pseudo: ch.pseudo });
      reply(res, user);
    },

    // Exil : un joueur dont la faction est hors jeu prend les armes sous la bannière d'une autre faction
    // (jusqu'à la fin de la campagne, ou jusqu'à la chute de cette faction).
    'POST /api/exile': async (req, res) => {
      const { faction: to } = await readJson(req);
      const { user, ch, owners, t } = actor(req);
      const info = exileInfo(user.id);
      if (!info || typeof to !== 'string' || !info.options.includes(to)) throw new HttpError(409, 'exile_unavailable');
      const spot = spawnTerritory(to, owners);
      if (!spot) throw new HttpError(409, 'exile_unavailable');
      q.setExile.run(to, user.id);
      q.setTerritory.run(spot, user.id);
      journal('exile_joined', { pseudo: ch.pseudo, faction: to }, t);
      onEvent(user.id, 'exile_join');
      reply(res, user);
    },

    // Verdict sur un général vaincu : épargné (il rejoint ma faction) ou mort. Réservé à ceux qui ont combattu pour les vainqueurs.
    // Inventaire et boutique.
    'GET /api/inventory': async (req, res) => {
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      if (!q.char.get(user.id)) throw new HttpError(409, 'no_character');
      tick();
      send(res, 200, { items: inventoryOf(user.id), shop: shopOf(user.id), targets: itemTargets(user.id), armory: armoryOf(user.id) });
    },
    // Équiper une arme possédée (type utilisable par sa classe, pas un bâton).
    'POST /api/equip': async (req, res) => {
      const { id } = await readJson(req);
      const { user, ch } = actor(req);
      ensureWeapons(user.id);
      const row = q.weaponRow.get(Number(id));
      const w = row && row.user_id === user.id ? WEAP.get(row.weapon) : null;
      if (!w) throw new HttpError(400, 'invalid_weapon');
      if (inCombat(user.id)) throw new HttpError(409, 'in_combat_equip'); // pas de changement d'arme ni d'objet en pleine bataille
      if (w.gear) { // objet : emplacement « objet », toutes les classes
        q.setGear.run(row.id, user.id);
        return reply(res, user, { items: inventoryOf(user.id), shop: shopOf(user.id), targets: itemTargets(user.id), armory: armoryOf(user.id) });
      }
      if (w.type === 'staff') throw new HttpError(409, 'staff_not_equippable');
      if (isBroken(w, row)) throw new HttpError(409, 'weapon_broken');
      if (!usableTypes(ch.class, fx.pathOf(q.char.get(user.id)), user.id).has(w.type)) throw new HttpError(409, 'weapon_type_locked');
      q.setWeapon.run(row.id, user.id);
      onEvent(user.id, 'weapon_equipped'); // tutoriel
      reply(res, user, { items: inventoryOf(user.id), shop: shopOf(user.id), targets: itemTargets(user.id), armory: armoryOf(user.id) });
    },
    // Bâtons de zone (Fortify : PV à tous les alliés présents ; Ward : +défense une heure), 1 action, sans soi-même pour les soins.
    'POST /api/staff': async (req, res) => {
      const { id } = await readJson(req);
      const { user, ps, ch, t } = actor(req);
      mustBeAlive(ps);
      if (!hpOn()) throw new HttpError(409, 'invalid_action');
      if (!canStaff(ch)) throw new HttpError(409, 'no_staff_class');
      const row = q.weaponRow.get(Number(id));
      const w = row && row.user_id === user.id ? WEAP.get(row.weapon) : null;
      if (!w || w.type !== 'staff' || (row.uses != null && row.uses <= 0)) throw new HttpError(409, 'no_staff');
      if (!w.fortify && !w.ward) throw new HttpError(409, 'staff_needs_target');
      const side = effFaction(user.id);
      const here = ps.territory;
      const zone = fx.pathOf(ch).includes('gremory') ? [here, ...neighbors(here)] : [here]; // la Gremory porte plus loin
      let effect = {};
      if (w.fortify) {
        const amount = w.fortify * staffFactor(ch) + healBoostOf(user.id) + fx.sumOf(userGearEffects(user.id), 'healGiven', 'pts');
        let healed = 0;
        let n = 0;
        for (const T of zone) {
          for (const r of q.hpHere.all(T, side)) {
            if (r.user_id === user.id) continue;
            const h = playerHp(r.user_id);
            if (!h || h.cur >= h.max) continue;
            const got = healPlayer(r.user_id, amount);
            if (got > 0) { healed += got; n += 1; notify(r.user_id, 'healed_by', { pseudo: ch.pseudo, hp: got }); }
          }
          for (const g of q.generals.all()) {
            if (g.status !== 'alive' || g.territory !== T || g.faction !== side || !GEN.has(g.gid)) continue;
            const gh = genHpOf(g);
            if (gh.cur >= gh.max) continue;
            const got = healGeneral(g, amount);
            if (got > 0) { healed += got; n += 1; }
          }
        }
        if (!n) throw new HttpError(409, 'nobody_hurt');
        if (healed) st(user.id, 'hp_healed', healed);
        effect = { healed, allies: n };
      } else {
        for (const T of zone) q.setWard.run(T, side, w.ward, t + Math.round((w.wardHours || 1) * (process.env.ITEM_FOG_MS !== undefined ? Number(process.env.ITEM_FOG_MS) : 3_600_000)));
        effect = { ward: w.ward, territories: zone };
      }
      spend(ps, t);
      const left = spendStaff(row);
      if (w.fortify) addSkill(user.id, SK.heal);
      if (HP.healXp && w.fortify) grant(user.id, 0, HP.healXp, 'heal');
      onEvent(user.id, 'heal');
      reply(res, user, { staff: { weapon: w.id, left, ...effect }, items: inventoryOf(user.id), shop: shopOf(user.id), targets: itemTargets(user.id), armory: armoryOf(user.id) });
    },

    'POST /api/shop/buy': async (req, res) => {
      const { item, weapon } = await readJson(req);
      const { user, t } = actor(req);
      const offer = shopOf(user.id, t).find((x) => x.id === item && !!x.weapon === !!weapon);
      if (!offer) throw new HttpError(400, 'invalid_item');
      if (offer.locked) throw new HttpError(409, offer.locked);
      if (!pay(user.id, offer.price, 'shop')) throw new HttpError(409, 'not_enough_gold');
      if (offer.limit && ctx.setStat) ctx.setStat(user.id, shopKey(item), shopBought(user.id, item) + 1);
      if (offer.weapon) { q.addWeapon.run(user.id, item, WEAP.get(item).uses ?? null); ensureWeapons(user.id); } else giveItem(user.id, item);
      reply(res, user, { items: inventoryOf(user.id), shop: shopOf(user.id, t), targets: itemTargets(user.id, t), armory: armoryOf(user.id) });
    },
    // Revendre une arme, un objet équipable (id d'exemplaire) ou un objet de l'inventaire (item), un exemplaire à la fois.
    // Patch 4.7 : choisir sa faction en début de campagne (ou y rester), une fois ; bonus selon sa place aux points cumulés.
    'POST /api/faction/pick': async (req, res) => {
      const { faction } = await readJson(req);
      const { user, ps, ch, t } = actor(req);
      const cid = currentCampaign().id;
      if (!pickWindow(t)) throw new HttpError(409, 'pick_closed');
      if (q.pickGet.get(user.id, cid)) throw new HttpError(409, 'pick_done');
      const opt = pickOptions().find((o) => o.faction === faction);
      if (!opt) throw new HttpError(400, 'invalid_faction');
      const switched = faction !== ch.faction;
      if (switched && ps.exile_faction) throw new HttpError(409, 'pick_exile');
      if (switched && (q.myScore.get(cid, user.id)?.score || 0) > 0) throw new HttpError(409, 'pick_scored');
      const reward = opt.tier ? { tier: opt.tier, gold: opt.gold, xp: opt.xp, ...(rollPerk(user.id, opt.tier) || {}) } : null;
      db.exec('BEGIN');
      try {
        if (switched) {
          q.setCharFaction.run(faction, user.id);
          const spawn = spawnTerritory(faction, ownersMap());
          if (spawn) q.setTerritory.run(spawn, user.id);
        }
        q.pickAdd.run(user.id, cid, ch.faction, faction, opt.rank, opt.tier, reward ? JSON.stringify(reward) : null, t);
        if (reward) {
          if (reward.gold || reward.xp) grant(user.id, reward.gold || 0, reward.xp || 0, 'faction_pick');
          if (reward.weapon && WEAP.has(reward.weapon)) q.addPerkWeapon.run(user.id, reward.weapon, WEAP.get(reward.weapon).uses ?? null, cid);
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      perkMemo.clear();
      if (switched) journal('faction_switch', { pseudo: ch.pseudo, from: ch.faction, faction }, t);
      reply(res, user, { picked: { faction, switched, reward } });
    },
    // Titre affiché : une de ses distinctions qui donne un titre (ou aucun).
    'POST /api/title': async (req, res) => {
      const { title } = await readJson(req);
      const { user } = actor(req);
      if (title == null || title === '') q.setTitle.run(null, user.id);
      else {
        if (!DISTINCTIONS.get(title)?.title || !q.distinctions.all(user.id).some((r) => r.distinction === title)) throw new HttpError(400, 'invalid_title');
        q.setTitle.run(title, user.id);
      }
      reply(res, user, {});
    },
    'POST /api/sell': async (req, res) => {
      const { id, item } = await readJson(req);
      const { user, t } = actor(req);
      let gold = 0;
      let sold = null;
      if (item != null) {
        const price = itemSellPrice(item);
        if (price == null) throw new HttpError(400, 'invalid_item');
        if (q.invTake.run(user.id, item).changes !== 1) throw new HttpError(409, 'no_item');
        gold = price;
        sold = item;
      } else {
        const row = q.weaponRow.get(Number(id));
        if (!row || row.user_id !== user.id || !WEAP.has(row.weapon)) throw new HttpError(400, 'invalid_weapon');
        const price = weaponSellPrice(row);
        if (price == null) throw new HttpError(409, 'not_sellable');
        const ps = q.state.get(user.id);
        if (ps?.gear_id === row.id) q.setGear.run(null, user.id);
        if (ps?.weapon_id === row.id) q.setWeapon.run(null, user.id);
        q.dropWeapon.run(row.id);
        ensureWeapons(user.id); // une autre arme reprend l'emplacement
        gold = price;
        sold = row.weapon;
      }
      if (gold > 0) q.addGoldRaw.run(gold, user.id); // prix fixe, sans bonus de gains
      reply(res, user, { sold: { id: sold, gold }, items: inventoryOf(user.id), shop: shopOf(user.id, t), targets: itemTargets(user.id, t), armory: armoryOf(user.id) });
    },
    // Réparer une arme durable (or, au prorata des utilisations perdues).
    'POST /api/weapon/repair': async (req, res) => {
      const { id } = await readJson(req);
      const { user, t } = actor(req);
      const row = q.weaponRow.get(Number(id));
      const w = row && row.user_id === user.id ? WEAP.get(row.weapon) : null;
      if (!w || !w.durable || row.uses == null) throw new HttpError(400, 'invalid_weapon');
      if (inCombat(user.id, t)) throw new HttpError(409, 'in_combat_repair');
      const cost = repairCost(w, row.uses);
      if (!cost) throw new HttpError(409, 'weapon_intact');
      if (!pay(user.id, cost, 'repair')) throw new HttpError(409, 'not_enough_gold');
      q.repairWeapon.run(w.uses, row.id);
      ensureWeapons(user.id);
      reply(res, user, { repaired: { weapon: w.id, cost }, items: inventoryOf(user.id), shop: shopOf(user.id, t), targets: itemTargets(user.id, t), armory: armoryOf(user.id) });
    },
    // Utiliser un objet (aucune action) : soin, Adrenaline Rush (bataille du territoire), Fog in a bottle (territoire).
    'POST /api/treasure/open': async (req, res) => {
      await readJson(req);
      const { user, ps, ch, t, owners } = actor(req);
      mustBeAlive(ps);
      const c = q.treasureAt.get(ps.territory, t);
      if (!c) throw new HttpError(409, 'no_treasure');
      const side = effFaction(user.id);
      if ((owners.get(ps.territory) ?? null) !== side) throw new HttpError(409, 'treasure_not_yours');
      if (q.takeTreasure.run(c.id).changes !== 1) throw new HttpError(409, 'no_treasure');
      const loot = treasureLoot(c.rarity);
      for (const it of loot) giveItem(user.id, it);
      const weapons = c.weapon ? [c.weapon, ...(c.rarity === 'mythic' ? treasureWeapons('mythic') : [])].filter((id) => WEAP.has(id)) : treasureWeapons(c.rarity);
      const cid = currentCampaign().id;
      for (const id of weapons) {
        const w = WEAP.get(id);
        if (w.trophy) { if (!q.trophyTaken.get(id, cid)) q.addTrophy.run(user.id, id, w.uses ?? null, cid); } else q.addWeapon.run(user.id, id, w.uses ?? null);
      }
      if (c.weapon) { journal('loot_opened', { pseudo: ch.pseudo, territory: ps.territory, faction: side, weapon: c.weapon, general: c.general || null, rarity: c.rarity }, t); st(user.id, 'trophies'); if (c.rarity === 'mythic') for (const o of q.chars.all()) if (o.user_id !== user.id) notify(o.user_id, 'loot_taken', { pseudo: ch.pseudo, weapon: c.weapon }); }
      journal('treasure_opened', { pseudo: ch.pseudo, territory: ps.territory, faction: side, rarity: c.rarity }, t);
      reply(res, user, { treasure: { rarity: c.rarity, loot, weapons, general: c.general || null }, armory: armoryOf(user.id) });
    },

    'POST /api/item/use': async (req, res) => {
      const { item, target } = await readJson(req);
      const { user, ps, ch, t, owners } = actor(req);
      // Plume de hibou (patch 4.7) : un objet de bonus de faction devient permanent (pas les buffs). Utilisable à tout moment.
      if (ITEM.get(item)?.keepItem) {
        if (!inventoryOf(user.id).some((x) => x.id === item)) throw new HttpError(409, 'no_item');
        const row = q.perkRows.all(user.id).find((r) => String(r.id) === String(target));
        if (!row) throw new HttpError(409, 'feather_target');
        q.invTake.run(user.id, item);
        q.keepPerk.run(row.id, user.id);
        return reply(res, user, { used: { item, kept: row.weapon }, items: inventoryOf(user.id), shop: shopOf(user.id, t), targets: itemTargets(user.id, t), armory: armoryOf(user.id) });
      }
      if (!(ps.status === 'retreating' && ITEM.get(item)?.teleport)) mustBeAlive(ps); // la Plume d'ange sert aussi à fuir un repli
      const it = ITEM.get(item);
      if (!it) throw new HttpError(400, 'invalid_item');
      if (!inventoryOf(user.id).some((x) => x.id === item)) throw new HttpError(409, 'no_item');
      const here = ps.territory;
      const side = effFaction(user.id);
      let effect = {};
      const battleHere = () => {
        const b = q.openBattle.get(here);
        if (!b || (b.attacker !== side && !defenseCamps(b.defender, b.attacker).includes(side))) throw new HttpError(409, 'item_no_battle');
        return b;
      };
      if (it.hp) {
        if (!hpOn()) throw new HttpError(409, 'invalid_action');
        const h = playerHp(user.id, ps, ch);
        if (h.cur >= h.max) throw new HttpError(409, 'hp_full');
        q.invTake.run(user.id, item);
        effect = { hp: healPlayer(user.id, it.hp === 'full' ? h.max : Math.round(it.hp * (1 + relSum(relBonuses(user.id), 'healBoost') / 100))) }; // Raphael
      } else if (it.cureFatigue) {
        if (!fatigueTimes(user.id, t - FAT().windowHours * HOUR).length) throw new HttpError(409, 'no_fatigue');
        q.invTake.run(user.id, item);
        q.setFatigueSince.run(t, user.id);
        effect = { fatigue: 0 };
      } else if (it.battlePowerPct) {
        // Bannière de ralliement : +X % de puissance pour ma faction dans cette bataille (une bannière par faction et par bataille).
        const b = battleHere();
        if (q.addBuff.run(b.id, side, 'banner', it.battlePowerPct).changes !== 1) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        journal('banner', { pseudo: ch.pseudo, territory: here, faction: side }, t);
        effect = { pct: it.battlePowerPct };
      } else if (it.rally) {
        // Corne de guerre : un nouvel appel à l'aide, même si le mien a déjà été lancé.
        const b = battleHere();
        q.invTake.run(user.id, item);
        q.dropRally.run(b.id, user.id);
        q.addRally.run(b.id, user.id);
        const boost = relSum(relBonuses(user.id), 'rallyHelp'); // Ignatz
        if (boost) q.addHelp.run(b.attacker === side ? boost : -boost, b.id);
        for (const p of q.factionPlayers.all(side)) if (p.user_id !== user.id) notify(p.user_id, 'rally', { pseudo: ch.pseudo, territory: here });
        journal('rally', { pseudo: ch.pseudo, faction: side, territory: here, battle: b.id, actor: user.id }, t);
        effect = { rally: true };
      } else if (it.buildDamage) {
        // Poudre noire : un niveau de bâtiment en moins sur un territoire ennemi où je me trouve.
        const owner = owners.get(here) ?? null;
        const bd = buildOf(here);
        if (!owner || owner === side || !bd) throw new HttpError(409, 'item_no_building');
        q.invTake.run(user.id, item);
        if (bd.level - it.buildDamage > 0) q.buildSet.run(here, bd.spec, bd.level - it.buildDamage); else q.buildClear.run(here);
        journal('powder', { pseudo: ch.pseudo, territory: here, faction: side, spec: bd.spec }, t);
        effect = { building: bd.spec, level: Math.max(0, bd.level - it.buildDamage) };
      } else if (it.dispelFog) {
        // Torche : dissipe un brouillard ennemi ici ou sur un territoire voisin.
        const T = typeof target === 'string' ? target : here;
        if (!itemTargets(user.id, t).torch.includes(T)) throw new HttpError(409, 'item_no_fog');
        q.invTake.run(user.id, item);
        q.fogDrop.run(T);
        effect = { territory: T };
      } else if (it.teleport) {
        // Plume d'ange : retour immédiat à la capitale (ou au refuge de sa faction), sans action ; un repli est ainsi réussi.
        const spot = spawnTerritory(side, owners);
        if (!spot || spot === here) throw new HttpError(409, 'item_no_teleport');
        q.invTake.run(user.id, item);
        const cancelled = leaveEngagements(user.id, here, true, t);
        q.setTerritory.run(spot, user.id);
        effect = { territory: spot, cancelled };
      } else if (it.poison) {
        // Fiole de poison : les ennemis présents sur le territoire en bataille (joueurs et généraux) sont empoisonnés jusqu'à leur mort ou un antidote.
        if (!hpOn()) throw new HttpError(409, 'invalid_action');
        battleHere();
        const foes = q.playersAt.all(here).map((r) => r.user_id).filter((u) => u !== user.id && effFaction(u) && effFaction(u) !== side && !q.state.get(u)?.poisoned);
        const gens = q.generals.all().filter((g) => g.status === 'alive' && g.territory === here && GEN.has(g.gid) && g.faction && g.faction !== side && !g.poisoned);
        if (!foes.length && !gens.length) throw new HttpError(409, 'item_no_enemy');
        q.invTake.run(user.id, item);
        for (const u of foes) { q.setPoison.run(side, u); notify(u, 'poisoned', { pseudo: ch.pseudo, territory: here }); }
        for (const g of gens) q.setGenPoison.run(side, g.gid);
        st(user.id, 'poisoned', foes.length + gens.length);
        journal('poison', { pseudo: ch.pseudo, territory: here, faction: side, n: foes.length + gens.length }, t);
        effect = { poisoned: foes.length + gens.length };
      } else if (it.lowBlow) {
        // Coup bas : Strike down! immédiat sur un joueur ou un général ennemi présent ici, avec tous les bonus et malus.
        if (!hpOn()) throw new HttpError(409, 'invalid_action');
        const choice = lowBlowTargets(user.id, ps, side).find((x) => x.value === target);
        if (!choice) throw new HttpError(409, 'lowblow_target');
        const exMult = exhaustedMult(user.id, t);
        q.invTake.run(user.id, item);
        const strike = choice.general
          ? strikeGeneral(res, { user, ps, ch, t, gid: target.slice(2), exMult, direct: q.general.get(target.slice(2)) })
          : strikePlayerNow({ user, ps, ch, t, tg: q.playersHereAny.all(here).find((r) => r.pseudo === target), exMult });
        journal('low_blow', { pseudo: ch.pseudo, target: strike.target, territory: here, faction: side }, t);
        effect = { strike };
      } else if (it.mirror) {
        // Miroir : le prochain Strike down! subi est renvoyé entier.
        if (!hpOn()) throw new HttpError(409, 'invalid_action');
        if (ctx.statOf && ctx.statOf(user.id, 'item_mirror')) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        if (ctx.setStat) ctx.setStat(user.id, 'item_mirror', 1);
        effect = { mirror: true };
      } else if (it.smokeHours) {
        // Fumigène : intouchable au Strike down! pendant un temps.
        if (!hpOn()) throw new HttpError(409, 'invalid_action');
        if (smoked(user.id, t)) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        const until = t + hours(it.smokeHours, 'ITEM_SMOKE_MS');
        if (ctx.setStat) ctx.setStat(user.id, 'item_smoke_until', until);
        effect = { smokeUntil: until };
      } else if (it.loadedDie) {
        // Dé pipé : le prochain Strike down! est un coup critique.
        if (ctx.statOf && ctx.statOf(user.id, 'item_die')) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        if (ctx.setStat) ctx.setStat(user.id, 'item_die', 1);
        effect = { die: true };
      } else if (it.strengthDrop) {
        // Goutte de force : le prochain Strike down! fait double dégâts.
        if (ctx.statOf && ctx.statOf(user.id, 'item_strength')) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        if (ctx.setStat) ctx.setStat(user.id, 'item_strength', 1);
        effect = { strength: true };
      } else if (it.eject) {
        // Sortie de secours : à la prochaine défaite, repli immédiat.
        if (ctx.statOf && ctx.statOf(user.id, 'item_eject')) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        if (ctx.setStat) ctx.setStat(user.id, 'item_eject', 1);
        effect = { eject: true };
      } else if (it.antidote) {
        // Antidote : le poison s'arrête.
        if (!ps.poisoned) throw new HttpError(409, 'not_poisoned');
        q.invTake.run(user.id, item);
        q.setPoison.run(null, user.id);
        effect = { cured: true };
      } else if (it.hammer) {
        // Marteau : seulement pour une faction désavantagée ; les actions ennemies de la bataille d'ici sont annulées,
        // et ces joueurs ne peuvent plus attaquer ni défendre ici pendant un temps.
        if (!disadvantaged().has(side)) throw new HttpError(409, 'item_not_disadvantaged');
        const b = battleHere();
        const foeSide = b.attacker === side ? 'defense' : 'attack';
        const foes = q.enemyActions.all(b.id, foeSide).map((r) => r.user_id).filter((u) => effFaction(u) !== side);
        if (!foes.length) throw new HttpError(409, 'item_no_enemy_action');
        q.invTake.run(user.id, item);
        q.dropActions.run(b.id, foeSide);
        const until = t + hours(it.banHours || 1, 'ITEM_BAN_MS');
        for (const u of foes) { q.setBan.run(u, here, until); notify(u, 'hammered', { territory: here, pseudo: ch.pseudo }); }
        journal('hammer', { pseudo: ch.pseudo, territory: here, faction: side, n: foes.length }, t);
        effect = { cancelled: foes.length, until };
      } else if (it.flagPct) {
        // Drapeau : +X % au total de mon camp dans la bataille d'ici ; si ma faction gagne, territoire insaisissable.
        const b = battleHere();
        if (q.addBuff.run(b.id, side, 'flag', it.flagPct).changes !== 1) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        journal('flag', { pseudo: ch.pseudo, territory: here, faction: side }, t);
        effect = { pct: it.flagPct, flag: true };
      } else if (it.gatherFactor) {
        // Engrais : récolte multipliée sur ce territoire de ma faction pendant un temps.
        if ((owners.get(here) ?? null) !== side) throw new HttpError(409, 'item_not_mine');
        if (q.effectAt.get(here, side, 'fertilizer', t)) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        const until = t + hours(it.effectHours || 1, 'ITEM_FERT_MS');
        q.setEffect.run(here, side, 'fertilizer', until);
        effect = { factor: it.gatherFactor, until };
      } else if (it.refillActions) {
        // Energy drink : la réserve d'actions est remplie au maximum.
        const n = refillActions(user.id);
        if (!n) throw new HttpError(409, 'actions_full');
        q.invTake.run(user.id, item);
        effect = { actions: n };
      } else if (it.actions) {
        // Rations : des actions en plus (au-delà du maximum), une fois par jour.
        const day = Math.floor((t + zoneOffset(t, C.schedule?.timezone || 'Europe/Paris')) / 86_400_000); // jour (numérique)
        if (ctx.statOf && ctx.statOf(user.id, 'item_rations_day') === day) throw new HttpError(409, 'item_daily');
        q.invTake.run(user.id, item);
        if (ctx.setStat) ctx.setStat(user.id, 'item_rations_day', day);
        giveActions(user.id, it.actions);
        effect = { actions: it.actions };
      } else if (it.shield) {
        // Bouclier sacré : la prochaine mise hors de combat par les PV est évitée.
        if (!hpOn()) throw new HttpError(409, 'invalid_action');
        if (ctx.statOf && ctx.statOf(user.id, 'item_shield')) throw new HttpError(409, 'item_already');
        q.invTake.run(user.id, item);
        if (ctx.setStat) ctx.setStat(user.id, 'item_shield', 1);
        effect = { shield: true };
      } else if (it.revive) {
        // Lettre de Sothis : un allié tombé revient gratuitement.
        if (isOut(side)) throw new HttpError(409, 'faction_out');
        if (String(target || '').startsWith('g:')) {
          // Un général mort de sa faction revient, à pleine santé, là où le joueur l'a choisi.
          const pick = letterGenTargets(ps, side).find((x) => x.value === target);
          if (!pick) throw new HttpError(409, 'item_no_target');
          q.invTake.run(user.id, item);
          const row = q.general.get(pick.gid);
          q.setGeneralStatus.run('alive', row.gid);
          row.status = 'alive';
          q.setGenRetreat.run(null, null, row.gid);
          moveGeneral(row, pick.territory);
          const gh = genHpOf(row);
          storeGenHp(row, gh.max, gh.max);
          q.setGeneralActions.run(genMax(row), t, row.gid);
          journal('general_revived', { general: row.gid, faction: side, territory: pick.territory, pseudo: ch.pseudo }, t);
          for (const p of q.factionPlayers.all(side)) if (p.user_id !== user.id) notify(p.user_id, 'general_revived', { general: row.gid, territory: pick.territory, pseudo: ch.pseudo });
          effect = { revivedGeneral: row.gid, territory: pick.territory };
        } else {
        const dead = q.deadAllies.all(side, user.id).find((r) => r.pseudo === target);
        if (!dead) throw new HttpError(409, 'item_no_target');
        q.invTake.run(user.id, item);
        revive(dead.user_id, side);
        notify(dead.user_id, 'revived_by', { pseudo: ch.pseudo });
        effect = { revived: dead.pseudo };
        }
      } else if (it.spyMinutes) {
        // Longue-vue : les territoires voisins sont révélés, même sous le brouillard.
        q.invTake.run(user.id, item);
        const until = t + gameMs(it.spyMinutes);
        if (ctx.setStat) ctx.setStat(user.id, 'item_spyglass_until', until);
        effect = { until };
      } else if (it.freezeGeneralsHours) {
        // Faux ordres : les généraux ennemis présents ici ne sortent plus pendant un temps.
        const foes = q.generals.all().filter((g) => g.status === 'alive' && g.territory === here && GEN.has(g.gid) && g.faction !== side);
        if (!foes.length) throw new HttpError(409, 'item_no_generals');
        q.invTake.run(user.id, item);
        const until = Math.floor((t + it.freezeGeneralsHours * (process.env.ITEM_FREEZE_MS !== undefined ? Number(process.env.ITEM_FREEZE_MS) : 3_600_000)) / TURN_MS);
        for (const g of foes) q.setGeneralMoveTurn.run(Math.max(until, g.move_turn || 0), g.gid);
        effect = { generals: foes.map((g) => g.gid) };
      } else if (it.truceMinutes) {
        // Sceau de trêve : mon territoire, sans bataille, devient insaisissable un moment.
        if ((owners.get(here) ?? null) !== side) throw new HttpError(409, 'item_not_mine');
        if (q.openBattle.get(here)) throw new HttpError(409, 'battle_here');
        q.invTake.run(user.id, item);
        const until = t + gameMs(it.truceMinutes);
        q.truceSet.run(here, until);
        effect = { until };
      } else if (it.battleMinutes) {
        const b = q.openBattle.get(here);
        if (!b || (b.attacker !== side && !defenseCamps(b.defender, b.attacker).includes(side))) throw new HttpError(409, 'item_no_battle');
        const target = t + Math.round(it.battleMinutes * TURN_MS / C.turnMinutes);
        if (b.ends_at <= target) throw new HttpError(409, 'item_too_late');
        if (itemReadyAt(user.id, item) > t) throw new HttpError(409, 'item_cooldown');
        q.invTake.run(user.id, item);
        q.setBattleEnds.run(target, b.id);
        journal('adrenaline', { pseudo: ch.pseudo, territory: here, faction: side }, t);
        effect = { endsAt: target };
        if (it.cooldownHours && ctx.setStat) ctx.setStat(user.id, `item_${item}_at`, t);
        // Contrecoup : fatigue au maximum (-90 % de puissance en attaque) pendant maxedHours, ou jusqu'au prochain repos.
        const leader = history().leader;
        if (it.exhausts && hpOn() && (!leader || leader === side)) {
          const until = Math.max(Number(q.state.get(user.id)?.exhausted_until || 0), t + FAT().maxedHours * HOUR);
          q.setExhaustedOnly.run(until, user.id);
          effect.exhaustedUntil = until;
        }
      } else if (it.fogHours) {
        const other = fogAt(here, t);
        if (other && other.faction !== side) throw new HttpError(409, 'item_fog_taken');
        const b = q.openBattle.get(here);
        q.invTake.run(user.id, item);
        const until = b ? null : t + Math.round(it.fogHours * (process.env.ITEM_FOG_MS !== undefined ? Number(process.env.ITEM_FOG_MS) : 3_600_000));
        q.fogSet.run(here, side, b ? b.id : null, until, user.id);
        effect = { fog: here, until, battle: !!b };
      } else throw new HttpError(409, 'invalid_item');
      metric(`item:${item}`, 1);
      reply(res, user, { used: { item, ...effect }, items: inventoryOf(user.id), shop: shopOf(user.id, t) });
    },

    'POST /api/strike': async (req, res) => {
      const { target } = await readJson(req);
      const { user, ps, ch, t } = actor(req);
      mustBeAlive(ps);
      const exMult = exhaustedMult(user.id, t);
      const { battle, list } = strikeTargets(user.id, t);
      if (typeof target === 'string' && target.startsWith('g:')) return strikeGeneral(res, { user, ps, ch, t, battle, gens: strikeTargets(user.id, t).gens || [], gid: target.slice(2), exMult });
      const tg = list.find((r) => r.pseudo === target);
      if (!battle || !tg) throw new HttpError(409, 'strike_target');
      if (q.addStrike.run(battle.id, user.id, tg.user_id, t).changes !== 1) throw new HttpError(409, 'strike_target');
      reply(res, user, { strike: strikePlayerNow({ user, ps, ch, t, tg, exMult }) });
    },

    // Strike down! sur un Loup de cendre, sans bataille, sur son territoire : la meute se venge aussitôt.
    'POST /api/wolf/strike': async (req, res) => {
      const { general } = await readJson(req);
      const { user, ps, ch, t } = actor(req);
      mustBeAlive(ps);
      if (!hpOn()) throw new HttpError(409, 'invalid_action');
      const g = q.general.get(String(general || ''));
      if (!isWolf(g) || g.status !== 'alive') throw new HttpError(409, 'strike_target');
      if (effFaction(user.id) === WF) throw new HttpError(409, 'wolf_own');
      if (g.territory !== ps.territory) throw new HttpError(409, 'not_here');
      const key = `wolfstrike:${g.gid}`;
      if (t < (q.giftCooldown.get(user.id, key)?.at || 0) + gameMs(W().strikeCooldownMinutes)) throw new HttpError(429, 'wolf_cooldown');
      if (settle(ps, t).actions < W().strikeActions) throw new HttpError(409, 'no_actions');
      for (let i = 0; i < W().strikeActions; i += 1) spend(q.state.get(user.id), t);
      q.setGiftCooldown.run(user.id, key, t);
      const strike = strikeGeneral(res, { user, ps, ch, t, gid: g.gid, exMult: exhaustedMult(user.id, t), direct: g });
      const pack = wolfPack(g, user.id, ps.territory, t);
      reply(res, user, { strike: { ...strike, pack } });
    },
    // Jeralt : le louer (sur place), rompre son contrat, ou le frapper (il riposte).
    'POST /api/jeralt/hire': async (req, res) => {
      const { user, ps, ch, t } = actor(req);
      mustBeAlive(ps);
      const g = q.generals.all().find((r) => isMerc(r));
      if (!g || g.status !== 'alive') throw new HttpError(409, 'merc_absent');
      if (g.territory !== ps.territory) throw new HttpError(409, 'not_here');
      const mine = effFaction(user.id);
      if (!PLAYABLE.has(mine)) throw new HttpError(409, 'invalid_action');
      if (factionFoe(mine)) throw new HttpError(409, 'merc_foe');
      const cur = mercContract(t);
      if (cur && cur.faction === mine) throw new HttpError(409, 'merc_busy');
      const price = mercPrice(user.id, t);
      if (!pay(user.id, price, 'merc')) throw new HttpError(409, 'not_enough_gold');
      if (cur) { // débauché : l'ancien employeur récupère une part de sa mise, sans perdre de réputation
        const back = Math.round((cur.paid * J().contract.refundPct) / 100);
        if (back) grant(cur.uid, back, 0, 'merc');
        notify(cur.uid, 'merc_poached', { general: g.gid, faction: mine, gold: back });
      }
      setContract({ uid: user.id, faction: mine, since: t, until: t + gameMs(J().contract.hours * 60), paid: price });
      journal('merc_hired', { general: g.gid, pseudo: ch.pseudo, faction: mine, territory: g.territory }, t);
      reply(res, user, { hired: { price, poached: !!cur } });
    },
    'POST /api/jeralt/cancel': async (req, res) => {
      const { user, t } = actor(req);
      const c = mercContract(t);
      if (!c || c.uid !== user.id) throw new HttpError(409, 'invalid_action');
      setContract(null);
      addRep(user.id, J().rep.breach);
      reply(res, user, { cancelled: true });
    },
    'POST /api/jeralt/strike': async (req, res) => {
      const { user, ps, ch, t } = actor(req);
      mustBeAlive(ps);
      if (!hpOn()) throw new HttpError(409, 'invalid_action');
      const g = q.generals.all().find((r) => isMerc(r));
      if (!g || g.status !== 'alive') throw new HttpError(409, 'strike_target');
      if (g.territory !== ps.territory) throw new HttpError(409, 'not_here');
      const key = `mercstrike:${g.gid}`;
      if (t < (q.giftCooldown.get(user.id, key)?.at || 0) + gameMs(J().strikeCooldownMinutes)) throw new HttpError(429, 'merc_cooldown');
      if (settle(ps, t).actions < J().strikeActions) throw new HttpError(409, 'no_actions');
      for (let i = 0; i < J().strikeActions; i += 1) spend(q.state.get(user.id), t);
      q.setGiftCooldown.run(user.id, key, t);
      const c = mercContract(t);
      if (c && c.faction === effFaction(user.id)) { setContract(null); notify(c.uid, 'merc_contract_end', { general: g.gid, reason: 'betrayed' }); addRep(user.id, J().rep.breach); }
      addRep(user.id, J().rep.strike);
      const strike = strikeGeneral(res, { user, ps, ch, t, gid: g.gid, exMult: exhaustedMult(user.id, t), direct: g });
      const riposte = !strike.ko ? mercStrikePlayer(q.general.get(g.gid), user.id, ps.territory, t, J().riposteMult) : null;
      reply(res, user, { strike: { ...strike, merc: true, riposte: riposte ? riposte.hp || 0 : 0 } });
    },
    // La victime a vu ses animations de Strike down! (jusqu'à l'id donné).
    'POST /api/strike/seen': async (req, res) => {
      const { upTo } = await readJson(req);
      const { user } = actor(req);
      if (Number.isFinite(Number(upTo))) q.seeStrikeAnims.run(user.id, Number(upTo));
      send(res, 200, { ok: true });
    },

    'POST /api/general/verdict': async (req, res) => {
      const { general, spare } = await readJson(req);
      const { user, t } = actor(req);
      const v = typeof general === 'string' ? q.verdict.get(general) : null;
      if (!v || !q.verdictVoter.get(v.battle_id, user.id, v.winner)) throw new HttpError(409, 'invalid_action');
      decideVerdict(general, spare === true, t, user.id);
      reply(res, user);
    },

    // Le joueur a lu le résultat de la dernière campagne.
    'POST /api/campaign/seen': async (req, res) => {
      await readJson(req);
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      q.markResultSeen.run(user.id);
      send(res, 200, { ...ctx.mePayload(user) });
    },

    // Profil public d'un joueur (?pseudo=) ou d'un général (?general=).
    'GET /api/profile': async (req, res) => {
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      const u = new URL(req.url, 'http://x');
      const gid = u.searchParams.get('general');
      if (gid === 'ashen') {
        const A = AD();
        send(res, 200, { type: 'general', demon: true, id: 'ashen', name: 'Ashen Demon', avatar: A.avatar, faction: null, origin: null, class: A.class, level: 99, path: [A.class], status: 'alive', mods: [], hp: null,
          raid: ashenOff() ? null : (() => { const s = ashenState(); return s.raid ? { territory: s.raid.territory, faction: s.raid.faction || null, until: s.raid.until || null } : null; })() });
        return;
      }
      if (gid) {
        const g = q.general.get(gid);
        const cfg = GEN.get(gid);
        if (!g || !cfg) throw new HttpError(404, 'not_found');
        send(res, 200, {
          type: 'general', id: gid, name: cfg.name, avatar: cfg.avatar, faction: g.faction || null, origin: cfg.faction || null, home: cfg.home || null,
          territory: g.territory || null, path: cfg.path, class: genClass(gid), level: genLevel(g), firedUp: firedUp(g), status: g.status, spared: !!g.spared, spareAgain: g.spared === 1 && cfg.faction && PLAYABLE.has(cfg.faction) && g.faction !== cfg.faction ? cfg.faction : null,
          spare: cfg.spare || [], alwaysSpare: cfg.alwaysSpare || [], weapon: cfg.weapon || null, trophy: trophyInfo(gid), gearInfo: trophyInfo(gid, genGear(gid)), coef: cfg.coef, lord: isLord(g), mods: genModsOf(g),
          closest: closestOfGeneral(gid), ...orderPayload(user.id, g),
          hp: hpOn() && g.status === 'alive' ? (() => { const h = genHpOf(g); return { hp: h.cur, max: h.max, pct: hpPct(h) }; })() : null,
          others: g.status === 'alive' && g.territory ? otherSources(genPerson(g), g.faction, g.territory) : null,
          wolf: isWolf(g) && g.status === 'alive' ? wolfPayload(user.id, g, Date.now()) : null,
          merc: isMerc(g) ? mercPayload(user.id, g, Date.now()) : null,
        });
        return;
      }
      const ch = q.profileOf.get(String(u.searchParams.get('pseudo') || ''));
      if (!ch) throw new HttpError(404, 'not_found');
      const ps = q.state.get(ch.user_id);
      const cid = currentCampaign().id;
      const sc = q.myScore.get(cid, ch.user_id)?.score || 0;
      send(res, 200, {
        type: 'player', weapon: (ensureWeapons(ch.user_id), equippedWeapon(ch.user_id)?.weapon.id || null), gear: equippedGear(ch.user_id)?.weapon.id || null, pseudo: ch.pseudo, formerPseudo: ch.former_pseudo || null, avatar: ch.avatar, faction: ch.faction, exile: ps?.exile_faction || null, territory: ps?.territory || null, class: ch.class, path: fx.pathOf(ch),
        level: renown(ch.xp).level, birthday: ch.birthday, score: sc, rank: sc > 0 ? q.betterScores.get(cid, sc).n + 1 : null,
        distinctions: distinctionsOf(ch.user_id), title: ch.title || null, feats: featsOf(ch.user_id), status: ps?.status || null, me: ch.user_id === user.id, mods: modsOf(ch.user_id), others: playerOthers(ch.user_id),
        hp: hpOn() && ps && ps.status !== 'dead' ? (({ hp, max, pct }) => ({ hp, max, pct }))(hpOfPlayer(ch.user_id)) : null,
        closest: closestOfPlayer(ch.user_id),
        relation: ch.user_id !== user.id && q.char.get(user.id) ? (() => { const n = pairPoints(user.id, ch.user_id); return { points: n, level: relLevel(n) }; })() : null,
      });
    },

    // Bilan personnel de la campagne en cours, et totaux à vie.
    'GET /api/impact': async (req, res) => {
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      tick();
      const cid = currentCampaign().id;
      const ev = Object.fromEntries(q.cmProgress.all(cid, user.id).map((r) => [r.event, r.count]));
      const row = db.prepare('SELECT score, faction_score, deaths, exile_combats FROM campaign_scores WHERE campaign_id = ? AND user_id = ?').get(cid, user.id) || { score: 0, faction_score: 0, deaths: 0, exile_combats: 0 };
      const ch = q.char.get(user.id);
      const team = db.prepare(`SELECT coalesce(sum(s.faction_score), 0) AS n FROM campaign_scores s JOIN characters c ON c.user_id = s.user_id WHERE s.campaign_id = ? AND c.faction = ?`).get(cid, ch.faction).n;
      const life = {};
      for (const k of ['campaigns_won', 'campaigns_mvp', 'campaigns_top3', 'campaigns_flawless', 'campaigns_conquest', 'serpents_repelled', 'gold_spent', 'best_atk_streak', 'best_def_streak']) life[k] = statOf(user.id, k);
      send(res, 200, {
        campaign: cid, combat: ev.combat || 0, conquests: ev.conquest || 0, defenses: ev.defense || 0, generals: ev.general || 0, spared: ev.spare || 0,
        retakes: ev.retake || 0, annexes: ev.annex_conquest || 0, garreg: ev.garreg_conquest || 0, builds: ev.build || 0,
        deaths: row.deaths, score: row.score, rank: row.score > 0 ? q.betterScores.get(cid, row.score).n + 1 : null,
        share: team > 0 ? Math.round((row.faction_score / team) * 100) : 0, exileCombats: row.exile_combats, life,
      });
    },

    // Panthéon : campagnes passées (vainqueur, meilleurs joueurs), saison en cours et saisons terminées.
    'GET /api/pantheon': async (req, res) => {
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      tick();
      const cid = currentCampaign().id;
      const N = C.season.campaigns;
      const first = (seasonOf(cid) - 1) * N + 1;
      const parse = (x) => { try { return JSON.parse(x) || {}; } catch { return {}; } };
      const campaigns = db.prepare('SELECT id, ended_at, winner, summary FROM campaigns WHERE ended_at IS NOT NULL ORDER BY id DESC LIMIT 20').all().map((c) => {
        const sm = parse(c.summary);
        return { id: c.id, endedAt: c.ended_at, winner: c.winner, reason: sm.reason || null, points: sm.points || {}, top: sm.top || [] };
      });
      const cur = seasonTable(first, cid);
      send(res, 200, {
        campaign: cid, season: { number: seasonOf(cid), length: N, first, done: cid - first, factions: cur.totals, players: cur.players.map((r) => ({ pseudo: r.pseudo, faction: r.faction, avatar: r.avatar, score: r.score })) },
        campaigns, seasons: db.prepare('SELECT season, data FROM seasons ORDER BY season DESC LIMIT 10').all().map((r) => ({ season: r.season, ...parse(r.data) })),
      });
    },

    // Signaler une cible ou une intention à sa faction (pings) : un seul signalement actif par joueur, avec un délai entre deux.
    'POST /api/ping': async (req, res) => {
      const { territory, kind } = await readJson(req);
      const { user, ch, t } = actor(req);
      if (!C.pings.kinds.includes(kind) || !terr(territory)) throw new HttpError(400, 'invalid_action');
      const last = q.pingLast.get(user.id);
      if (last && t - last.created_at < C.pings.cooldownSeconds * 1000) throw new HttpError(429, 'ping_cooldown');
      q.pingDropUser.run(user.id);
      q.pingAdd.run(currentCampaign().id, ch.faction, user.id, territory, kind, t);
      reply(res, user);
    },

    // Réagir à un événement du journal. Seulement quand l'action est celle d'un allié, jamais la sienne :
    //  - cheer (territoire pris ou défendu par ma faction) : +10 xp pour moi ;
    //  - support (attaque d'un allié en cours) : +10 or pour l'allié qui l'a lancée ;
    //  - help (appel à l'aide d'un allié, bataille en cours) : +1 point de chance pour son camp.
    'POST /api/journal/react': async (req, res) => {
      const { event, kind } = await readJson(req);
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      tick();
      if (phase(Date.now()) === 'break') throw new HttpError(409, 'campaign_break');
      const e = Number.isInteger(event) ? q.eventById.get(event) : null;
      if (!e || !['cheer', 'support', 'help'].includes(kind) || !reactionKinds(user.id, e).some((x) => x.k === kind)) throw new HttpError(409, 'invalid_action');
      if (q.reactionsSince.get(user.id, kind, Date.now() - 86_400_000).n >= C.reactions.dailyCap) throw new HttpError(429, 'reaction_cap');
      if (q.addReaction.run(e.id, user.id, kind, Date.now()).changes !== 1) throw new HttpError(409, 'already_done');
      const p = JSON.parse(e.params);
      const R = C.reactions;
      let flash;
      if (kind === 'cheer') { grant(user.id, 0, R.cheerXp, 'reaction'); flash = { xp: R.cheerXp }; }
      if (kind === 'support') {
        grant(p.actor, R.supportGold, 0, 'reaction');
        notify(p.actor, 'supported', { pseudo: q.userChar.get(user.id)?.pseudo || '', gold: R.supportGold, territory: p.territory });
        flash = { gold: R.supportGold, pseudo: q.userChar.get(p.actor)?.pseudo || '' };
      }
      if (kind === 'help') {
        const b = q.battleById.get(p.battle);
        q.addHelp.run(b.attacker === p.faction ? R.helpPct : -R.helpPct, p.battle);
        flash = { pct: R.helpPct };
      }
      send(res, 200, { ...ctx.mePayload(user), flash: { kind, ...flash } });
    },

    // Journal du monde : les derniers événements de la carte.
    'GET /api/journal': async (req, res) => {
      const user = currentUser(req);
      if (!user) throw new HttpError(401, 'unauthorized');
      tick();
      onEvent(user.id, 'journal_read');
      const parse = (s) => { try { return JSON.parse(s) || {}; } catch { return {}; } };
      const done = new Set(q.reactionsOf.all(user.id).map((r) => `${r.event_id}:${r.kind}`));
      send(res, 200, {
        now: Date.now(),
        events: q.events.all().map((e) => {
          const { actor: _a, battle: _b, ...params } = parse(e.params); // les identifiants de joueurs restent côté serveur
          if (params.territory && fogFor(params.territory, user.id) === 'hidden') return null; // sous le brouillard ennemi
          return { id: e.id, type: e.type, params, at: e.created_at, react: reactionKinds(user.id, e).filter((x) => !done.has(`${e.id}:${x.k}`)) };
        }).filter(Boolean),
        fallen: mapPayload(user.id).fallen,
        exile: exileInfo(user.id),
        reviveCost: reviveCost(effFaction(user.id)),
      });
    },
  };

  // Au démarrage : une campagne en cours, et un état pour chaque personnage existant.
  currentCampaign();
  if (!q.meta.get('schedule_from')) q.setMeta.run('schedule_from', String(Date.now()));
  ensureGenerals(Date.now());
  updateFactions(ownersMap(), Date.now());
  for (const c of q.chars.all()) ensurePlayer(c.user_id);
  setInterval(() => q.purgeEvents.run(), 3_600_000).unref();

  // Résultat de la dernière campagne terminée que le joueur n'a pas encore vu (null s'il n'y en a pas).
  function resultFor(userId) {
    const r = q.resultFor.get(userId);
    if (!r) return null;
    try { return JSON.parse(r.data); } catch { return null; }
  }

  return { campaignId: () => currentCampaign().id, featsOf, featProgress, checkFeats, markFeats, touchFeats, routes, tick, giveActions, onLevelUp, rewardActions, phaseNow: () => phase(Date.now()), missionState, missionsClaimable, claimMission, playerPayload, mapPayload, ensurePlayer, inCombat, TURN_MS, fallenState, distinctionsOf, rewardMods, exileMult, resultFor, giftStates };
};
