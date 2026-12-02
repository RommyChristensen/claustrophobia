const crypto = require('crypto');
const C = require('./config');
const { generateMaze, DIRS } = require('./maze');

const MINERS = ['miner1', 'miner2'];
const ORDER = ['miner1', 'miner2', 'assassin'];
const SLOT_IDS = ['miner1.miner', 'miner1.navigator', 'miner2.miner', 'miner2.navigator', 'assassin'];
const TEAM_NAMES = { miner1: 'Miner Team 1', miner2: 'Miner Team 2', assassin: 'Assassin' };
const AB = C.ABILITIES;
const BADGES = C.BADGES;
const BADGE_KEYS = Object.keys(BADGES);
const HISTORY_MAX = 10; // miner positions remembered for the Cursed Seal push-back

class Game {
  constructor(onChange) {
    this.onChange = onChange;
    this.players = {};      // token -> { name, isAdmin }
    this.online = {};       // token -> number of open sockets
    this.slots = Object.fromEntries(SLOT_IDS.map((s) => [s, null])); // slot -> token
    this.livesSetting = { miner1: C.DEFAULT_LIVES, miner2: C.DEFAULT_LIVES }; // per-team lives
    this.seq = 0;
    this.resetToLobby(true);
  }

  // ---------- helpers ----------
  changed() { this.onChange(); }
  slotOf(token) { return SLOT_IDS.find((s) => this.slots[s] === token) || null; }
  teamOfSlot(slot) { return slot ? slot.split('.')[0] : null; }
  currentTurn() { return this.phase === 'lobby' ? null : ORDER[this.turnIndex]; }
  event(text, kind = 'info', team = null, extra = {}) {
    this.events.push({ seq: ++this.seq, text, kind, team, at: Date.now(), ...extra });
    if (this.events.length > 60) this.events.shift();
  }
  fail(msg) { const e = new Error(msg); e.userFacing = true; throw e; }

  // ---------- players / lobby ----------
  login(token, name, password) {
    name = String(name || '').trim().slice(0, 24);
    if (!name) this.fail('Please enter a username');
    const isAdmin = name.toUpperCase() === C.ADMIN_USER;
    if (isAdmin) {
      if (password === undefined || password === null || password === '') return { needPassword: true };
      if (String(password) !== C.ADMIN_PASS) this.fail('Wrong admin password');
    }
    this.players[token] = { name: isAdmin ? C.ADMIN_USER : name, isAdmin };
    this.changed();
    return { ok: true };
  }

  logout(token) {
    const slot = this.slotOf(token);
    if (slot && this.phase === 'lobby') this.slots[slot] = null;
    delete this.players[token];
    this.changed();
  }

  join(token, slot) {
    const p = this.players[token];
    if (!p) this.fail('Not logged in');
    if (p.isAdmin) this.fail('Admin cannot take a player slot');
    if (this.phase !== 'lobby') this.fail('Game already started');
    if (!SLOT_IDS.includes(slot)) this.fail('Unknown slot');
    if (this.slots[slot] && this.slots[slot] !== token) this.fail('Slot already taken');
    const prev = this.slotOf(token);
    if (prev) this.slots[prev] = null;
    this.slots[slot] = token;
    this.changed();
  }

  leave(token) {
    if (this.phase !== 'lobby') this.fail('Game already started');
    const slot = this.slotOf(token);
    if (slot) this.slots[slot] = null;
    this.changed();
  }

  // ---------- game lifecycle ----------
  resetToLobby(silent) {
    clearTimeout(this.memoTimer);
    this.clearDecoderTimers();
    this.knockback = null;
    this.phase = 'lobby';
    this.maze = null;
    this.teams = null;
    this.turnIndex = 0;
    this.battle = null;
    this.winner = null;
    this.memorizeEndsAt = null;
    this.events = [];
    if (!silent) this.changed();
  }

  start() {
    if (this.phase !== 'lobby' && this.phase !== 'finished') this.fail('Game already running');
    if (SLOT_IDS.some((s) => !this.slots[s])) this.fail('All 5 slots must be filled');
    clearTimeout(this.memoTimer);
    this.clearDecoderTimers();
    this.knockback = null;
    this.maze = generateMaze();
    const sp = this.maze.spawns;
    this.teams = {
      miner1: this.newMinerTeam(sp.miner1, this.livesSetting.miner1),
      miner2: this.newMinerTeam(sp.miner2, this.livesSetting.miner2),
      assassin: { pos: { ...sp.assassin }, spawn: sp.assassin, cooldown: 0 },
    };
    this.abilities = { lockUsed: false, teleport: 0, freeze: 0 }; // teleport/freeze = turns left on cooldown
    this.maze.vaultLocked = false;
    this.turnIndex = 0;
    this.battle = null;
    this.winner = null;
    this.events = [];
    this.phase = 'memorize';
    this.memorizeEndsAt = Date.now() + C.MEMORIZE_SECONDS * 1000;
    this.memoTimer = setTimeout(() => this.endMemorize(), C.MEMORIZE_SECONDS * 1000);
    this.event(`Game started. Navigators: memorize the maze! (${C.MEMORIZE_SECONDS}s)`, 'info');
    this.changed();
  }

  newMinerTeam(spawn, lives) {
    return {
      pos: { ...spawn }, spawn, lives, points: 0, chests: { bronze: 0, silver: 0, gold: 0 }, eliminated: false, frozen: false, history: [],
      // badges of the CURRENT miner (cleared when a life is lost: a new person steps in)
      badges: [], cyberUsed: false, newMiner: false,
      // team-wide badge state
      decoderUsed: false, decoderUntil: 0, dashCd: 0, dash: false,
    };
  }

  clearDecoderTimers() {
    for (const t of this.decoderTimers || []) clearTimeout(t);
    this.decoderTimers = [];
  }

  endMemorize() {
    if (this.phase !== 'memorize') return;
    clearTimeout(this.memoTimer);
    this.phase = 'playing';
    this.memorizeEndsAt = null;
    this.event('The lights go out. Hunt begins!', 'info');
    this.event(`${TEAM_NAMES[this.currentTurn()]}'s turn`, 'turn');
    this.changed();
  }

  setLives(team, n) {
    if (this.phase !== 'lobby') this.fail('Lives can only be set in the lobby');
    if (!MINERS.includes(team)) this.fail('Bad team');
    n = Math.max(1, Math.min(20, parseInt(n, 10) || C.DEFAULT_LIVES));
    this.livesSetting[team] = n;
    this.changed();
  }

  kick(slot) {
    if (!SLOT_IDS.includes(slot)) this.fail('Unknown slot');
    if (this.phase !== 'lobby') this.fail('Kick players from the lobby only');
    this.slots[slot] = null;
    this.changed();
  }

  // Moves to the next playable turn. Skips eliminated miner teams, and burns the
  // assassin's turn while it is on respawn cooldown (respawning when it hits 0).
  advanceTurn() {
    for (let k = 0; k < ORDER.length * 3; k++) {
      this.turnIndex = (this.turnIndex + 1) % ORDER.length;
      if (this.turnPlayable()) return;
    }
  }

  turnPlayable() {
    const t = ORDER[this.turnIndex];
    if (t !== 'assassin') {
      const m = this.teams[t];
      if (m.eliminated) return false;
      if (m.frozen) {
        m.frozen = false;
        this.tickTeam(t); // a lost turn still counts down the Dash cooldown
        this.event(`${TEAM_NAMES[t]} is suffocating and loses this turn`, 'freeze', t);
        return false;
      }
      return true;
    }
    const a = this.teams.assassin;
    if (a.cooldown <= 0) return true;
    a.cooldown--;
    this.tickAbilities(); // a skipped assassin turn still counts down ability cooldowns
    if (a.cooldown === 0) {
      a.pos = { ...a.spawn };
      this.event('Assassin skipped its turn and has RESPAWNED', 'respawn', 'assassin');
    } else {
      this.event(`Assassin is recovering (${a.cooldown} turn(s) left)`, 'info', 'assassin');
    }
    return false;
  }

  ensureValidTurn() {
    if (!this.turnPlayable()) this.advanceTurn();
  }

  // after any turn change outside a normal move: a respawned assassin may land on a miner
  afterTurnChange() {
    this.settle([]);
  }

  // After anything moves: start a battle if pawns share a cell, then check miners standing on the
  // vault (rolling the dice if it is sealed), then announce whose turn it is.
  settle(miners) {
    const fight = this.collisions();
    if (fight) return this.startBattle(fight);
    for (const m of miners) {
      if (this.teams[m].eliminated || !this.onVault(m)) continue;
      if (this.arriveVault(m)) return; // game over
      return this.settle([]); // pushed back: the new cell may hold another pawn
    }
    this.event(`${TEAM_NAMES[this.currentTurn()]}'s turn`, 'turn');
    this.changed();
  }

  // returns true if the miner won
  arriveVault(team) {
    if (!this.maze.vaultLocked) { this.finish(team); return true; }
    const roll = crypto.randomInt(1, 7);
    if (roll >= AB.lock.winRoll) {
      this.event(`${TEAM_NAMES[team]} rolled a ${roll}! The seal breaks`, 'dice', team, { roll, ok: true });
      this.finish(team);
      return true;
    }
    const t = this.teams[team];
    const n = Math.min(AB.lock.pushBack, t.history.length);
    t.pos = n ? { ...t.history[t.history.length - n] } : { ...t.spawn };
    t.history.length -= n;
    this.event(`${TEAM_NAMES[team]} rolled a ${roll}. The seal holds: pushed back ${AB.lock.pushBack} move${AB.lock.pushBack === 1 ? "" : "s"}`, 'dice', team, { roll, ok: false });
    return false;
  }

  tickAbilities() {
    if (this.abilities.teleport > 0) this.abilities.teleport--;
    if (this.abilities.freeze > 0) this.abilities.freeze--;
  }

  respawnMiner(team) {
    const t = this.teams[team];
    t.pos = { ...t.spawn };
    t.history = [];
  }

  // a life was lost: the next person plays with no badges until the admin sets theirs
  newPerson(team) {
    const t = this.teams[team];
    t.badges = [];
    t.cyberUsed = false;
    t.newMiner = !t.eliminated;
  }

  has(team, badge) { return this.teams[team].badges.includes(badge); }

  // ---------- badges ----------
  setBadges(team, list) {
    if (!MINERS.includes(team)) this.fail('Bad team');
    if (!this.teams || this.phase === 'finished') this.fail('No game running');
    if (!Array.isArray(list) || list.some((b) => !BADGE_KEYS.includes(b))) this.fail('Unknown badge');
    const t = this.teams[team];
    t.badges = BADGE_KEYS.filter((b) => list.includes(b));
    t.newMiner = false;
    this.event(`${TEAM_NAMES[team]}'s miner badges: ${t.badges.map((b) => BADGES[b].name).join(', ') || 'none'}`, 'badge', team);
    this.changed();
  }

  // Picklock Master: gold +1x. Mathholic: every chest +0.2x. They add up (gold with both = 2.2x).
  chestPoints(team, chest) {
    let mult = 1;
    if (chest.tier === 'gold' && this.has(team, 'picklock')) mult += BADGES.picklock.goldBonus;
    if (this.has(team, 'mathholic')) mult += BADGES.mathholic.allBonus;
    mult = Math.round(mult * 100) / 100;
    return { points: Math.round(chest.points * mult), mult };
  }

  tickTeam(team) {
    const t = this.teams[team];
    if (t && t.dashCd > 0) t.dashCd--;
  }

  // ends a miner team's turn (the Dash cooldown starts if it dashed this turn)
  endMinerTurn(team, dashed) {
    const t = this.teams[team];
    t.dash = false;
    this.tickTeam(team);
    if (dashed) t.dashCd = BADGES.efficiency.cooldown;
    this.advanceTurn();
    this.settle([team]);
  }

  navigatorTeam(token) {
    const slot = this.slotOf(token);
    return slot === 'miner1.navigator' ? 'miner1' : slot === 'miner2.navigator' ? 'miner2' : null;
  }

  useDecoder(token) {
    const team = this.navigatorTeam(token);
    if (!team) this.fail('Only navigators can use The Decoder');
    if (!['playing', 'battle', 'knockback'].includes(this.phase)) this.fail('Not during this phase');
    const t = this.teams[team];
    if (t.eliminated) this.fail('Your team is out');
    if (!this.has(team, 'decoder')) this.fail(`Your miner does not have ${BADGES.decoder.name}`);
    if (t.decoderUsed) this.fail(`${BADGES.decoder.name} was already used this game`);
    t.decoderUsed = true;
    t.decoderUntil = Date.now() + BADGES.decoder.seconds * 1000;
    this.decoderTimers.push(setTimeout(() => this.changed(), BADGES.decoder.seconds * 1000 + 50));
    this.event(`${TEAM_NAMES[team]} used ${BADGES.decoder.name}: the navigator sees the maze for ${BADGES.decoder.seconds}s`, 'decoder', team);
    this.changed();
  }

  dashStop(token) {
    const team = this.navigatorTeam(token);
    if (!team || this.phase !== 'playing' || this.currentTurn() !== team || !this.teams[team].dash) this.fail('No dash in progress');
    this.event(`${TEAM_NAMES[team]} stopped the dash after 1 tile`, 'dash', team);
    this.endMinerTurn(team, true);
  }

  // ---------- knock-back (Scrum Master / Cybersecurity): the admin moves the assassin ----------
  knockbackTiles(from) {
    const n = this.maze.size, dist = new Map([[from.y * n + from.x, 0]]), q = [from];
    while (q.length) {
      const c = q.shift(), d = dist.get(c.y * n + c.x);
      if (d >= C.KNOCKBACK_STEPS) continue;
      for (const [dx, dy] of Object.values(DIRS)) {
        const x = c.x + dx, y = c.y + dy, k = y * n + x;
        if (x < 0 || y < 0 || x >= n || y >= n || this.maze.walls[y][x] === 1 || dist.has(k)) continue;
        dist.set(k, d + 1); q.push({ x, y });
      }
    }
    const minerOn = (x, y) => MINERS.some((m) => !this.teams[m].eliminated && this.teams[m].pos.x === x && this.teams[m].pos.y === y);
    // exactly KNOCKBACK_STEPS away if possible, otherwise the nearest valid tiles
    for (let want = C.KNOCKBACK_STEPS; want >= 1; want--) {
      const tiles = [...dist].filter(([, d]) => d === want).map(([k]) => ({ x: k % n, y: Math.floor(k / n) })).filter((p) => !minerOn(p.x, p.y));
      if (tiles.length) return tiles;
    }
    return [];
  }

  startKnockback(from, reason, team) {
    this.battle = null;
    const tiles = this.knockbackTiles(from);
    if (!tiles.length) {
      const a = this.teams.assassin;
      a.pos = { ...a.spawn };
      this.event('No room to push the assassin back: it returns to its spawn', 'knockback');
      this.phase = 'playing';
      this.ensureValidTurn();
      return this.settle(MINERS);
    }
    this.phase = 'knockback';
    this.knockback = { from, tiles, reason, team };
    this.event('The admin is pushing the assassin back…', 'knockback');
    this.changed();
  }

  pickKnockback(x, y) {
    if (this.phase !== 'knockback' || !this.knockback) this.fail('Nothing to push back');
    if (!this.knockback.tiles.some((p) => p.x === x && p.y === y)) this.fail('Pick one of the highlighted tiles');
    this.teams.assassin.pos = { x, y };
    this.knockback = null;
    this.event(`The assassin was pushed back to (${x},${y})`, 'knockback');
    this.phase = 'playing';
    this.ensureValidTurn();
    this.settle(MINERS);
  }

  // Cybersecurity Project: the admin cancels a miner-vs-assassin battle for a miner holding the badge
  useCyber() {
    if (this.phase !== 'battle' || !this.battle || this.battle.result) this.fail('Only at the start of a battle');
    const [m, other] = this.battle.sides;
    if (other !== 'assassin') this.fail('Only against the assassin');
    const t = this.teams[m];
    if (!this.has(m, 'cyber')) this.fail(`${TEAM_NAMES[m]}'s miner does not have ${BADGES.cyber.name}`);
    if (t.cyberUsed) this.fail(`${BADGES.cyber.name} was already used by this miner`);
    t.cyberUsed = true;
    this.event(`${TEAM_NAMES[m]} used ${BADGES.cyber.name}: the attack is ignored!`, 'cyber', m);
    this.startKnockback({ ...t.pos }, 'cyber', m);
  }

  // ---------- moves ----------
  move(token, dir, { dash = false } = {}) {
    if (this.phase !== 'playing') this.fail('You cannot move right now');
    const slot = this.slotOf(token);
    let team = null;
    if (slot === 'miner1.navigator') team = 'miner1';
    else if (slot === 'miner2.navigator') team = 'miner2';
    else if (slot === 'assassin') team = 'assassin';
    if (!team) this.fail('Only navigators and the assassin can move');
    if (this.currentTurn() !== team) this.fail('Not your turn');
    const d = DIRS[dir];
    if (!d) this.fail('Bad direction');

    const t = this.teams[team];
    const n = this.maze.size;
    const nx = t.pos.x + d[0], ny = t.pos.y + d[1];
    const blocked = nx < 0 || ny < 0 || nx >= n || ny >= n || this.maze.walls[ny][nx] === 1;

    // Efficiency Race Winner: step 2 of a dash, or starting one
    const step2 = team !== 'assassin' && t.dash;
    const dashing = team !== 'assassin' && !step2 && !!dash;
    if (dashing) {
      if (!this.has(team, 'efficiency')) this.fail(`Your miner does not have ${BADGES.efficiency.name}`);
      if (t.dashCd > 0) this.fail(`Dash is on cooldown (${t.dashCd} turn${t.dashCd > 1 ? 's' : ''})`);
    }

    if (team === 'assassin') this.tickAbilities();

    if (blocked) {
      if (team === 'assassin') {
        this.event(`${TEAM_NAMES[team]} hit a wall. Turn lost!`, 'blocked', team);
        this.advanceTurn();
        this.event(`${TEAM_NAMES[this.currentTurn()]}'s turn`, 'turn');
        return this.changed();
      }
      this.event(step2 ? `${TEAM_NAMES[team]} hit a wall on the 2nd dash step and stops` : `${TEAM_NAMES[team]} hit a wall. Turn lost!`, 'blocked', team);
      return this.endMinerTurn(team, dashing || step2);
    }

    if (team !== 'assassin') {
      t.history.push({ ...t.pos });
      if (t.history.length > HISTORY_MAX) t.history.shift();
    }
    t.pos = { x: nx, y: ny };
    this.event(`${TEAM_NAMES[team]} moved ${dir}`, 'move', team);

    if (team === 'assassin') {
      this.advanceTurn();
      return this.settle([]);
    }

    const chest = this.maze.chests.find((c) => !c.collected && c.x === nx && c.y === ny);
    if (chest) {
      chest.collected = true;
      const { points, mult } = this.chestPoints(team, chest);
      t.points += points;
      t.chests[chest.tier]++;
      this.event(`${TEAM_NAMES[team]} found a ${chest.tier} chest! +${points}${mult !== 1 ? ` (${mult}x badge bonus)` : ''}`, 'chest', team, { tier: chest.tier });
    }

    // dash step 1: keep the turn for a 2nd step unless a chest, a battle or the vault stops it
    if (dashing) {
      if (chest || this.collisions() || this.onVault(team)) {
        this.event(`${TEAM_NAMES[team]}'s dash stops on the 1st tile`, 'dash', team);
      } else {
        t.dash = true;
        this.event(`${TEAM_NAMES[team]} dashes: 1 more step`, 'dash', team);
        return this.changed();
      }
    }
    this.endMinerTurn(team, dashing || step2);
  }

  // ---------- assassin abilities (each one replaces the assassin's move) ----------
  useAbility(token, kind, { x, y, target } = {}) {
    if (this.phase !== 'playing') this.fail('You cannot use abilities right now');
    if (this.slotOf(token) !== 'assassin') this.fail('Only the assassin has abilities');
    if (this.currentTurn() !== 'assassin') this.fail('Not your turn');
    const a = this.teams.assassin;
    if (!a.pos) this.fail('You are down');
    const ab = this.abilities;

    if (kind === 'lock') {
      if (ab.lockUsed) this.fail(`${AB.lock.name} was already used`);
      this.tickAbilities();
      ab.lockUsed = true;
      this.maze.vaultLocked = true;
      this.event(`The Assassin cast ${AB.lock.name}: the vault is sealed! Miners must roll a ${AB.lock.winRoll} to open it`, 'lock');
    } else if (kind === 'teleport') {
      if (ab.teleport > 0) this.fail(`${AB.teleport.name} is on cooldown`);
      const n = this.maze.size;
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= n || y >= n) this.fail('Pick a tile on the board');
      if (this.maze.walls[y][x] === 1) this.fail('You cannot step into a wall');
      if (a.pos.x === x && a.pos.y === y) this.fail('You are already there');
      this.tickAbilities();
      ab.teleport = AB.teleport.cooldown;
      a.pos = { x, y };
      this.event(`The Assassin used ${AB.teleport.name} to (${x},${y})`, 'teleport', 'assassin');
    } else if (kind === 'freeze') {
      if (ab.freeze > 0) this.fail(`${AB.freeze.name} is on cooldown`);
      if (!MINERS.includes(target) || this.teams[target].eliminated) this.fail('Pick a miner team that is still in the game');
      if (this.teams[target].frozen) this.fail('That team is already suffocating');
      this.tickAbilities();
      ab.freeze = AB.freeze.cooldown;
      this.teams[target].frozen = true;
      this.event(`The Assassin used ${AB.freeze.name} on ${TEAM_NAMES[target]}. They will lose their next turn`, 'freeze', target);
    } else this.fail('Unknown ability');

    this.advanceTurn();
    this.settle([]);
  }

  onVault(team) {
    const p = this.teams[team].pos, v = this.maze.vault;
    return p.x === v.x && p.y === v.y;
  }

  // returns the next pair of pawns that must fight, or null. Assassin fights come first.
  collisions() {
    const alive = MINERS.filter((m) => !this.teams[m].eliminated);
    const same = (p, q) => p && q && p.x === q.x && p.y === q.y;
    const a = this.teams.assassin.pos; // null while the assassin is down
    for (const m of alive) if (same(this.teams[m].pos, a)) return [m, 'assassin'];
    if (alive.length === 2 && same(this.teams.miner1.pos, this.teams.miner2.pos)) return ['miner1', 'miner2'];
    return null;
  }

  // ---------- battles ----------
  startBattle(sides) {
    this.phase = 'battle';
    this.battle = { sides, result: null };
    this.event(`BATTLE BEGIN: ${TEAM_NAMES[sides[0]]} vs ${TEAM_NAMES[sides[1]]}`, 'battle', sides[0], { also: sides[1] });
    this.changed();
  }

  resolveBattle(winner) {
    if (this.phase !== 'battle' || !this.battle) this.fail('No battle in progress');
    if (this.battle.result) this.fail('Battle already resolved. Press Continue');
    const { sides } = this.battle;
    if (!sides.includes(winner)) this.fail('Bad winner');
    const loser = sides.find((s) => s !== winner);
    if (loser === 'assassin') {
      const cd = C.ASSASSIN_RESPAWN_COOLDOWN;
      this.teams.assassin.pos = cd > 0 ? null : { ...this.teams.assassin.spawn };
      this.teams.assassin.cooldown = cd;
      this.event(`${TEAM_NAMES[winner]} won the battle! Assassin is down${cd > 0 ? ` for ${cd} turn(s)` : ' and respawns'}`, 'battle', winner);
    } else {
      const mt = this.teams[loser];
      mt.lives = Math.max(0, mt.lives - 1);
      // Scrum Master: the next miner starts on this tile (the admin then pushes the assassin back)
      const scrum = winner === 'assassin' && mt.lives > 0 && this.has(loser, 'scrum');
      if (scrum) { mt.history = []; this.battle.scrum = { team: loser, tile: { ...mt.pos } }; }
      else this.respawnMiner(loser);
      if (mt.lives === 0) mt.eliminated = true;
      this.newPerson(loser);
      if (scrum) {
        this.event(`Assassin won. ${BADGES.scrum.name}: ${TEAM_NAMES[loser]}'s next miner starts right here (${mt.lives} left)`, 'scrum', loser);
      } else if (mt.lives === 0) {
        this.event(`${TEAM_NAMES[loser]} has been ELIMINATED by ${TEAM_NAMES[winner]}`, 'eliminated', loser, { also: winner });
      } else {
        this.event(`${TEAM_NAMES[winner]} won. ${TEAM_NAMES[loser]} loses a life and respawns (${mt.lives} left)`, 'battle', loser, { also: winner });
      }
    }
    this.battle.result = winner;
    this.changed();
  }

  continueGame() {
    if (this.phase !== 'battle' || !this.battle?.result) this.fail('Resolve the battle first');
    const { sides, scrum } = this.battle;
    this.battle = null;
    if (this.checkAssassinWin()) return;
    if (scrum) return this.startKnockback(scrum.tile, 'scrum', scrum.team);
    this.phase = 'playing';
    this.ensureValidTurn();
    this.settle(sides.filter((s) => s !== 'assassin'));
  }

  checkAssassinWin() {
    if (MINERS.every((m) => this.teams[m].eliminated)) {
      this.finish('assassin');
      return true;
    }
    return false;
  }

  finish(team) {
    clearTimeout(this.memoTimer);
    this.phase = 'finished';
    this.battle = null;
    const scores = Object.fromEntries(MINERS.map((m) => [m, this.teams[m].points]));
    if (team !== 'assassin') scores[team] = this.teams[team].points * C.VAULT_MULTIPLIER;
    this.winner = { team, name: TEAM_NAMES[team], scores, chestPoints: team !== 'assassin' ? this.teams[team].points : null };
    this.event(team === 'assassin' ? 'The Assassin has slain every miner!' : `${TEAM_NAMES[team]} reached the vault!`, 'win', team);
    this.changed();
  }

  // ---------- admin manual adjustments ----------
  adjustLives(team, delta) {
    if (!MINERS.includes(team)) this.fail('Bad team');
    if (!['playing', 'memorize'].includes(this.phase)) this.fail('Only during play');
    const t = this.teams[team];
    if (t.eliminated && delta < 0) return;
    t.lives = Math.max(0, t.lives + delta);
    if (delta < 0) { t.dash = false; if (t.lives === 0) t.eliminated = true; this.newPerson(team); }
    if (t.lives === 0) {
      t.eliminated = true;
      this.event(`Admin eliminated a life: ${TEAM_NAMES[team]} is ELIMINATED`, 'eliminated', team);
    } else if (t.eliminated && t.lives > 0) {
      t.eliminated = false;
      t.frozen = false;
      this.newPerson(team);
      this.respawnMiner(team);
      this.event(`${TEAM_NAMES[team]} is back in the game (${t.lives} lives)`, 'info', team);
    } else {
      this.event(`Admin set ${TEAM_NAMES[team]} lives to ${t.lives}`, 'info', team);
    }
    if (this.checkAssassinWin()) return;
    this.ensureValidTurn();
    const fight = this.phase === 'playing' ? this.collisions() : null;
    if (fight) return this.startBattle(fight); // e.g. revived onto another pawn
    this.changed();
  }

  eliminate(team) {
    if (!MINERS.includes(team)) this.fail('Bad team');
    if (!['playing', 'memorize'].includes(this.phase)) this.fail('Only during play');
    const t = this.teams[team];
    t.lives = 0;
    t.eliminated = true;
    t.dash = false;
    this.event(`Admin ELIMINATED ${TEAM_NAMES[team]}`, 'eliminated', team);
    if (this.checkAssassinWin()) return;
    this.ensureValidTurn();
    const fight = this.phase === 'playing' ? this.collisions() : null;
    if (fight) return this.startBattle(fight);
    this.changed();
  }

  skipTurn() {
    if (this.phase !== 'playing') this.fail('Only during play');
    this.event(`Admin skipped ${TEAM_NAMES[this.currentTurn()]}'s turn`, 'info');
    const cur = this.currentTurn();
    if (cur === 'assassin') this.tickAbilities();
    else {
      const m = this.teams[cur], dashed = m.dash;
      m.dash = false;
      this.tickTeam(cur);
      if (dashed) m.dashCd = BADGES.efficiency.cooldown;
    }
    this.advanceTurn();
    this.afterTurnChange();
  }

  // ---------- views (only send what each role may see) ----------
  fullBoard() {
    return {
      size: this.maze.size,
      id: this.maze.id,
      walls: this.maze.walls,
      chests: this.maze.chests.filter((c) => !c.collected).map(({ id, tier, x, y }) => ({ id, tier, x, y })),
      vault: this.maze.vault,
      vaultLocked: this.maze.vaultLocked,
      pawns: Object.fromEntries(
        Object.entries(this.teams)
          .filter(([k, t]) => !t.eliminated && t.pos)
          .map(([k, t]) => [k, t.pos])
      ),
    };
  }

  teamSummary(team) {
    const t = this.teams[team];
    return {
      lives: t.lives, points: t.points, chests: t.chests, eliminated: t.eliminated, frozen: t.frozen,
      badges: t.badges, cyberUsed: t.cyberUsed, newMiner: t.newMiner,
      decoderUsed: t.decoderUsed, dashCd: t.dashCd, dash: t.dash,
    };
  }

  viewFor(token) {
    const p = this.players[token] || null;
    const slot = this.slotOf(token);
    const role = p?.isAdmin ? 'admin' : slot ? slot.split('.').pop() === 'assassin' ? 'assassin' : slot.split('.').pop() : 'spectator';
    const team = p?.isAdmin ? null : this.teamOfSlot(slot);

    const view = {
      serverNow: Date.now(),
      phase: this.phase,
      me: p ? { name: p.name, isAdmin: p.isAdmin, slot, role, team } : null,
      lobby: Object.fromEntries(SLOT_IDS.map((s) => {
        const tk = this.slots[s];
        return [s, tk ? { name: this.players[tk]?.name || '?', online: !!this.online[tk], you: tk === token } : null];
      })),
      livesSetting: { ...this.livesSetting },
      config: { gridSize: C.GRID_SIZE, memorizeSeconds: C.MEMORIZE_SECONDS, multiplier: C.VAULT_MULTIPLIER, decoderSeconds: BADGES.decoder.seconds, dashCooldown: BADGES.efficiency.cooldown },
      teamNames: TEAM_NAMES,
      badgeInfo: BADGE_KEYS.map((key) => ({ key, name: BADGES[key].name, kind: BADGES[key].kind })),
    };
    if (!p || this.phase === 'lobby') return view;

    view.turn = this.currentTurn();
    view.memorizeEndsAt = this.memorizeEndsAt;
    view.winner = this.winner;
    view.battle = this.battle ? { sides: this.battle.sides, result: this.battle.result, scrum: !!this.battle.scrum } : null;
    view.vaultLocked = this.maze.vaultLocked;
    view.knockback = this.knockback ? { reason: this.knockback.reason, team: this.knockback.team, tiles: role === 'admin' ? this.knockback.tiles : undefined } : null;

    if (role === 'admin' || role === 'assassin') {
      view.board = this.fullBoard();
      view.teams = { miner1: this.teamSummary('miner1'), miner2: this.teamSummary('miner2') };
      view.events = this.events.slice(-40);
      view.vaultSteps = role === 'admin' ? this.maze.vaultSteps : undefined;
      view.assassinCooldown = this.teams.assassin.cooldown;
      view.abilities = {
        lock: { name: AB.lock.name, used: this.abilities.lockUsed, winRoll: AB.lock.winRoll, pushBack: AB.lock.pushBack },
        teleport: { name: AB.teleport.name, cd: this.abilities.teleport, max: AB.teleport.cooldown },
        freeze: { name: AB.freeze.name, cd: this.abilities.freeze, max: AB.freeze.cooldown },
      };
    } else if (team && MINERS.includes(team)) {
      view.teams = { [team]: this.teamSummary(team) };
      view.events = this.events.filter((e) => e.team === team || e.also === team || ['turn', 'win', 'lock', 'dice', 'knockback'].includes(e.kind)).slice(-20);
      if (role === 'navigator') {
        const a = this.teams.assassin.pos;
        view.assassinPos = a ? { x: a.x, y: a.y } : null; // null = off the board (respawn cooldown)
        const decoder = this.teams[team].decoderUntil > Date.now();
        if (decoder) view.decoderEndsAt = this.teams[team].decoderUntil;
        if (this.phase === 'memorize' || decoder) {
          const b = this.fullBoard();
          b.pawns = { [team]: b.pawns[team], assassin: b.pawns.assassin };
          view.board = b;
        }
      }
    } else {
      view.teams = { miner1: this.teamSummary('miner1'), miner2: this.teamSummary('miner2') };
    }
    return view;
  }
}

module.exports = { Game, SLOT_IDS, TEAM_NAMES };
