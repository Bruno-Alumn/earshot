// Auto-join decision logic, kept pure (no Electron) so test/autojoin-test.js can
// exercise every branch without launching the app. main.js gathers the live
// state (each account's server directory, who is in each channel, cool-downs)
// and asks these functions what to do.
'use strict';

// A whole server can be flagged too: "guild:<server id>" in the flags. That covers
// every voice channel in it, including ones made after you flagged it. Some servers
// (a "Join to Create" bot) delete a voice channel when it empties and make a new one
// with a new id, so a flag on the old channel stops matching anything.
const guildKey = (guildId) => 'guild:' + guildId;
// Channels a server-wide flag skips: lobby channels that make a new channel for
// whoever joins (joining one would create a channel, not join a call) and AFK rooms.
const NOT_A_CALL = /join.{0,3}to.{0,3}create|create.{0,8}(channel|vc|voice|room)|\bafk\b/i;
// The flag that applies to a channel: its own, else its server's (fav only ever comes from the channel).
function flagFor(flags = {}, guildId, channel = {}) {
  const f = flags[channel.id];
  if (f && f.auto) return f;
  const gf = flags[guildKey(guildId)];
  if (gf && gf.auto && !NOT_A_CALL.test(channel.name || '')) return { auto: true, fav: !!(f && f.fav), viaServer: true };
  return f || null;
}

// The voice channels an account could auto-join right now.
// A channel qualifies when ALL of these hold:
//   - it is flagged for auto-join (the blue icon), itself or through its server,
//   - it is one of the account's own servers' voice channels,
//   - at least minPeople real people are in it (main.js asks for 2) — people, not your own accounts,
//   - it is not full (its user limit still has a free slot for us),
//   - no other of your accounts is already connected to it (don't pile in),
//   - it is not on cool-down (a join that just failed or a channel we just left),
//   - it is not the channel this account is already sitting in.
// Sorted favourites first, then by name (a stable list). The controller picks from
// it with busiestFirst: favourites first, then the channel with the most people.
function candidates({ directory = [], flags = {}, occ = {}, ownChannels = new Set(),
                      cooldowns = {}, currentChannelId = null, now = 0, minPeople = 1 } = {}) {
  const out = [];
  const seen = new Set();
  for (const g of directory) {
    for (const c of (g.channels || [])) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      const f = flagFor(flags, g.id, c);
      if (!f || !f.auto) continue;                        // not marked for auto-join
      if (currentChannelId && c.id === currentChannelId) continue;  // already here
      if (ownChannels.has(c.id)) continue;                // another of your accounts holds it
      if ((cooldowns[c.id] || 0) > now) continue;         // recently failed or just left
      const o = occ[c.id];
      if (!o || !(o.count >= minPeople)) continue;        // too few (real) people in it
      if (o.limit > 0 && o.count >= o.limit) continue;    // full: no slot left for us
      out.push({ guildId: g.id, channelId: c.id, name: c.name || '', guildName: g.name || '',
                 fav: !!f.fav, count: o.count, limit: o.limit || 0 });
    }
  }
  out.sort((a, b) => (Number(b.fav) - Number(a.fav))
    || a.name.localeCompare(b.name) || a.channelId.localeCompare(b.channelId));
  return out;
}

// Has an auto-joined account gone quiet long enough to move on?
// Only when capture is actually running (a suspended audio context would read as
// silence and make the account hop for ever) and we have been here at least the
// idle window, so a freshly joined channel is given its full chance to speak.
function isIdle({ status, joinedAt = 0, now = 0, idleSec = 180 } = {}) {
  if (!status) return false;
  // audio not flowing (suspended/closed): not real silence; 'none' with 0 tracks means nobody sent audio yet (all muted)
  if (status.ctx !== 'running' && !(status.ctx === 'none' && !status.tracks)) return false;
  if (now - joinedAt < idleSec * 1000) return false;      // give the channel its full window first
  const ago = status.heardAgo;                            // seconds since the last speech (or since we joined)
  return typeof ago === 'number' && ago >= idleSec;
}

// The voice channel an account is connected to right now, or null. This is NOT
// the same as "in a call": the app counts a call only once someone else's audio
// track arrives, so an account alone in a channel, or in a silent one, still has
// a connected channel here even though it is not "in a call".
function connectedChannelId(status) {
  return (status && status.me && status.me.self && status.me.self.channelId)
      || (status && status.channel && status.channel.id) || null;
}

// Is an account left alone in its channel? True when fewer than minPeople real
// people are there (main.js asks for 2: one person on their own isn't a call). occ counts everyone except this account itself, so ownHere (how many
// of your OTHER accounts sit in the same channel) is taken off. Unknown occupancy
// (the page hasn't reported this channel yet) is never read as alone.
function isAlone({ occ = {}, channelId = null, ownHere = 0, minPeople = 1 } = {}) {
  if (!channelId) return false;
  const o = occ[channelId];
  if (!o || typeof o.count !== 'number') return false;
  return o.count - ownHere < minPeople;
}

// Where an account that was left alone should go: the most active open channel.
// Favourites still come first; then the one with the most people in it.
function busiestFirst(cands = []) {
  return [...cands].sort((a, b) => (Number(b.fav) - Number(a.fav))
    || (b.count - a.count) || a.name.localeCompare(b.name) || a.channelId.localeCompare(b.channelId));
}

// An account that was in a channel is not any more, and the app didn't move it.
// If its page reloaded or crashed since it was last seen there, the drop was on
// our side: 'reloaded', and it may go back. Otherwise someone or something took
// it out of voice (a moderator's kick or disconnect, or you clicking Leave):
// 'removed', and auto-join stops for that account in that server.
function classifyLeave({ lastIn = null, navAt = 0 } = {}) {
  if (!lastIn) return null;
  if (lastIn.outAt) return 'removed';      // the page that was in it said it was out: no reload did that
  return navAt > (lastIn.at || 0) ? 'reloaded' : 'removed';
}

// The server a channel belongs to, from an account's directory.
function guildOf(directory = [], channelId) {
  for (const g of directory) for (const c of (g.channels || [])) if (c.id === channelId) return { guildId: g.id, guildName: g.name || '', name: c.name || '' };
  return null;
}

// Fill in what an account's directory and watch list miss, from its page's voice lobby
// (every voice channel with people in it, refreshed every 15 seconds):
//   - channels of a server-wide flagged server that the directory doesn't list yet (a
//     channel made since the directory was last read, which happens every 10 minutes),
//   - occupancy for channels the page wasn't asked about yet.
// Counts leave out this account itself (selfId), like the page's own occupancy does.
// Only servers already in the directory are used: those are the account's own servers.
function withLobby({ directory = [], lobby = null, flags = {}, occ = {}, selfId = null } = {}) {
  const lg = new Map(((lobby && lobby.guilds) || []).filter((g) => g && g.id).map((g) => [String(g.id), g]));
  if (!lg.size) return { directory, occ };
  const outOcc = { ...occ };
  const outDir = directory.map((g) => {
    const live = lg.get(g.id);
    if (!live) return g;
    const known = new Set((g.channels || []).map((c) => c.id));
    const add = [];
    for (const c of live.channels || []) {
      if (!c || !c.id) continue;
      const id = String(c.id);
      if (!outOcc[id]) {
        const count = (c.people || []).filter((p) => p && p.id && p.id !== selfId).length;
        outOcc[id] = { count, limit: c.limit | 0 };
      }
      if (!known.has(id) && flags[guildKey(g.id)]?.auto) add.push({ id, name: String(c.name || '') });
    }
    return add.length ? { ...g, channels: [...(g.channels || []), ...add] } : g;
  });
  return { directory: outDir, occ: outOcc };
}

// Out of voice so recently that it may be a blip (Discord reconnecting its voice)? Until this has
// passed the account joins nothing at all, so waiting can never turn a kick into a rejoin.
const justLeft = (lastIn, now, graceMs) => !!(lastIn && lastIn.outAt) && now - lastIn.outAt < graceMs;

// May auto-join take an account out of the channel it sits in (to move it on)?
// Only out of a channel it joined itself, or one flagged for auto-join in one of the
// account's servers. A call you joined by hand in an unflagged channel, or a private
// call (not in any server), is yours: auto-join never ends it.
function isManaged({ directory = [], flags = {}, channelId = null, autoJoined = null } = {}) {
  if (!channelId) return false;
  if (autoJoined && autoJoined === channelId) return true;
  for (const g of directory) for (const c of (g.channels || [])) {
    if (c.id === channelId) { const f = flagFor(flags, g.id, c); return !!(f && f.auto); }
  }
  return false;
}

// Servers (and, when the server wasn't known, single channels as "ch:<id>") where
// auto-join stopped after an account was taken out of voice. Leaves them out of the
// directory the candidates are picked from.
function withoutStops(directory = [], stops = {}) {
  if (!stops || !Object.keys(stops).length) return directory;
  return directory.filter((g) => !stops[g.id])
    .map((g) => ({ ...g, channels: (g.channels || []).filter((c) => !stops['ch:' + c.id]) }));
}

// An account dropped out of voice because its own page reloaded or crashed: should it
// go back to the channel it was in? Only to a flagged channel in one of its servers,
// where auto-join hasn't stopped, that none of your other accounts holds, that still
// has room, and that isn't cooling down. Returns the channel to join, or null.
function goBackTo({ back = null, directory = [], flags = {}, stops = {}, held = false, occ = {},
                    cooldowns = {}, now = 0, minPeople = 1 } = {}) {
  if (!back || !back.channelId) return null;
  const g = guildOf(directory, back.channelId);
  if (!g) return null;                                   // not one of its servers' channels (a private call, say)
  const gid = g.guildId;
  if (back.guildId && back.guildId !== gid) return null;
  if ((stops || {})[gid] || (stops || {})['ch:' + back.channelId]) return null;
  if (!isManaged({ directory, flags, channelId: back.channelId })) return null;
  if (held) return null;
  if ((cooldowns[back.channelId] || 0) > now) return null;
  const o = occ[back.channelId];                          // unknown right after a reload: it was just in there
  if (o && (!(o.count >= minPeople) || (o.limit > 0 && o.count >= o.limit))) return null;
  return { guildId: gid, channelId: back.channelId, name: g.name || '' };
}

// Is this page the channel auto-join set out to open? (A slower load can be replaced
// by another navigation, or Discord can send the page elsewhere, such as /channels/@me
// when the channel can't be opened; Join must then not be clicked there.)
function onChannelPage(url, channelId) {
  if (!url || !channelId) return false;
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop();
    return last === channelId || u.searchParams.get('ch') === channelId;   // (the test harness puts it in ?ch=)
  } catch { return false; }
}

module.exports = { guildKey, flagFor, withLobby, candidates, isIdle, connectedChannelId, isAlone, busiestFirst, classifyLeave, guildOf,
  isManaged, justLeft, withoutStops, goBackTo, onChannelPage };
