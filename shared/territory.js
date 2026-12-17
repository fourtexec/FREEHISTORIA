const regionKey = value => String(value ?? '').trim().toLocaleLowerCase('ru');

// Who controls which map territory. Solo campaigns keep members and
// annexedRegions on the game itself; rooms keep them per player, so an annexed
// nation changes hands for every participant instead of only for the annexer.
export function territoryControl(game, records = []) {
  const players = [];
  if (Array.isArray(game?.players) && game.players.length) {
    game.players.forEach((player, seat) => {
      if (!player) return;
      players.push({
        seat,
        nation: typeof player.nation === 'string' ? player.nation : '',
        left: Boolean(player.left),
        pending: Boolean(player.pendingNation),
        members: Array.isArray(player.members) ? player.members.filter(Boolean) : [],
        regions: Array.isArray(player.annexedRegions) ? player.annexedRegions : []
      });
    });
  } else if (typeof game?.nation === 'string' && game.nation) {
    players.push({
      seat: 0,
      nation: game.nation,
      left: false,
      pending: false,
      members: Array.isArray(game.members) ? game.members.filter(Boolean) : [],
      regions: Array.isArray(game.annexedRegions) ? game.annexedRegions : []
    });
  }

  const owners = new Map();
  const absorbed = new Set();
  for (const player of players) {
    for (const nation of player.members) {
      if (nation === player.nation) continue;
      owners.set(nation, player.seat);
      absorbed.add(nation);
    }
  }
  for (const player of players) {
    if (player.left || player.pending || !player.nation) continue;
    if (!owners.has(player.nation)) owners.set(player.nation, player.seat);
  }

  // Region lists are the only subdivision the maps ship, so they also tell us
  // how much of a nation a partial annexation covers.
  const totals = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record?.nation) continue;
    let set = totals.get(record.nation);
    if (!set) totals.set(record.nation, set = new Set());
    for (const name of record.regions || []) if (name) set.add(regionKey(name));
  }

  const annexed = new Map();
  for (const player of players) {
    for (const entry of player.regions) {
      if (!entry || typeof entry !== 'object') continue;
      const from = typeof entry.from === 'string' ? entry.from : '';
      const region = typeof entry.region === 'string' ? regionKey(entry.region) : '';
      if (!from || !region) continue;
      if (owners.get(from) === player.seat) continue;
      let map = annexed.get(from);
      if (!map) annexed.set(from, map = new Map());
      map.set(player.seat, (map.get(player.seat) || 0) + 1);
    }
  }

  const partials = new Map();
  for (const [nation, map] of annexed) {
    // A nation that changed hands completely is painted as a whole; its old
    // region entries must not keep adding stripes.
    if (absorbed.has(nation)) continue;
    const total = Math.max(totals.get(nation)?.size || 0, ...[...map.values()]);
    const list = [...map.entries()]
      .map(([seat, count]) => ({seat, count, share: total ? Math.min(1, count / total) : 0.5}))
      .sort((a, b) => b.count - a.count);
    partials.set(nation, list);
  }

  return {players, owners, partials, totals};
}
