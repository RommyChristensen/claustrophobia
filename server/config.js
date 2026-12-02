// All tunable game settings live here.
module.exports = {
  GRID_SIZE: 10,
  WALL_RATIO: 0.30,          // fraction of cells that are walls
  MEMORIZE_SECONDS: 60,     // how long navigators see the map at game start
  VAULT_MIN_STEPS: 15,       // vault must be at least this many path steps from BOTH miner spawns
  VAULT_MULTIPLIER: 3,       // chest points multiplier when reaching the vault
  ASSASSIN_RESPAWN_COOLDOWN: 1, // assassin turns skipped after losing a battle before it respawns
  DEFAULT_LIVES: 3,         // default lives per miner team (admin can change in lobby)
  CHESTS: {
    bronze: { count: 5, points: 500 },
    silver: { count: 3, points: 1000 },
    gold:   { count: 2, points: 2000 },
  },
  // Assassin abilities. Cooldowns count the assassin's own turns.
  ABILITIES: {
    lock:     { name: 'Cursed Seal', winRoll: 6, pushBack: 1 }, // one use: miners must roll winRoll on a d6 at the vault, else undo pushBack moves
    teleport: { name: 'Shadow Step', cooldown: 10 },
    freeze:   { name: 'Suffocate',   cooldown: 5 },
  },
  // Miner badges (badges.md). The admin sets them for each team's current miner; any number per miner.
  BADGES: {
    picklock:   { name: 'Picklock Master',        kind: 'passive', goldBonus: 1 },   // gold chests: +1x (2x total)
    mathholic:  { name: 'Mathholic',              kind: 'passive', allBonus: 0.2 },  // all chests: +0.2x (adds to Picklock: 2.2x)
    scrum:      { name: 'Scrum Master',           kind: 'passive' },                 // next miner spawns on the tile where this one fell
    cyber:      { name: 'Cybersecurity Project',  kind: 'active' },                  // admin cancels one assassin battle (once per miner)
    decoder:    { name: 'The Decoder',            kind: 'active', seconds: 10 },     // navigator sees the map again (once per game)
    efficiency: { name: 'Efficiency Race Winner', kind: 'active', cooldown: 3 },     // navigator moves 2 tiles in one turn
  },
  KNOCKBACK_STEPS: 2, // Scrum Master / Cybersecurity: the admin moves the assassin to a tile this many steps away
  ADMIN_USER: 'ADMIN-GAME',
  ADMIN_PASS: process.env.ADMIN_PASS || '1357',
  MAX_MAZE_ATTEMPTS: 5000,
};
