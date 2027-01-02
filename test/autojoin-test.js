// Unit test for the pure auto-join decision logic (app/desktop/autojoin.js).
//   node test/autojoin-test.js
const assert = require('assert');
const { candidates, isIdle, connectedChannelId, isAlone, busiestFirst, classifyLeave, guildOf, flagFor, withLobby, guildKey,
  isManaged, withoutStops, goBackTo, onChannelPage } = require('../app/desktop/autojoin.js');

let failed = false;
const ok = (name, cond) => { if (cond) console.log('  ok  ' + name); else { console.log('  FAIL ' + name); failed = true; } };

// One server, four voice channels.
const directory = [{ id: 'g1', name: 'Stone Harbor', channels: [
  { id: 'cHot',  name: 'General' },     // flagged, busy, room -> the obvious pick
  { id: 'cFav',  name: 'Lounge' },      // flagged + favourite, busy -> must win over General
  { id: 'cFull', name: 'Standup' },     // flagged but full
  { id: 'cEmpty',name: 'AFK' },         // flagged but empty
  { id: 'cPlain',name: 'Music' },       // busy but NOT flagged
] }];
const flags = {
  cHot:  { auto: true },
  cFav:  { auto: true, fav: true },
  cFull: { auto: true },
  cEmpty:{ auto: true },
  cPlain:{ fav: true },                 // starred but not auto -> never auto-joined
};
const occ = {
  cHot:  { count: 3, limit: 0 },
  cFav:  { count: 1, limit: 10 },
  cFull: { count: 5, limit: 5 },
  cEmpty:{ count: 0, limit: 0 },
  cPlain:{ count: 4, limit: 0 },
};

// 1. Picks flagged, occupied, non-full channels; favourite first; skips full/empty/unflagged.
const list = candidates({ directory, flags, occ, now: 1000 });
ok('favourite sorts first', list[0] && list[0].channelId === 'cFav');
ok('then the other busy flagged channel', list[1] && list[1].channelId === 'cHot');
ok('exactly two candidates', list.length === 2);
ok('full channel excluded', !list.some((c) => c.channelId === 'cFull'));
ok('empty channel excluded', !list.some((c) => c.channelId === 'cEmpty'));
ok('unflagged channel excluded', !list.some((c) => c.channelId === 'cPlain'));

// 2. A channel another of your accounts already holds is skipped (no piling in).
const own = candidates({ directory, flags, occ, now: 1000, ownChannels: new Set(['cFav']) });
ok('own-held channel skipped', own[0] && own[0].channelId === 'cHot' && !own.some((c) => c.channelId === 'cFav'));

// 3. The channel we are already in is not re-offered.
const here = candidates({ directory, flags, occ, now: 1000, currentChannelId: 'cFav' });
ok('current channel not re-offered', !here.some((c) => c.channelId === 'cFav') && here[0].channelId === 'cHot');

// 4. Cool-down hides a channel until its time passes.
ok('cooldown hides channel', !candidates({ directory, flags, occ, now: 1000, cooldowns: { cFav: 5000 } }).some((c) => c.channelId === 'cFav'));
ok('cooldown expires', candidates({ directory, flags, occ, now: 6000, cooldowns: { cFav: 5000 } }).some((c) => c.channelId === 'cFav'));

// 5. Just-under-limit still has room for us; exactly-at-limit is full.
ok('room for us (4/5)', candidates({ directory: [{ id: 'g', name: 'g', channels: [{ id: 'x', name: 'x' }] }], flags: { x: { auto: true } }, occ: { x: { count: 4, limit: 5 } }, now: 0 }).length === 1);
ok('full (5/5)', candidates({ directory: [{ id: 'g', name: 'g', channels: [{ id: 'x', name: 'x' }] }], flags: { x: { auto: true } }, occ: { x: { count: 5, limit: 5 } }, now: 0 }).length === 0);

// 6. isIdle: needs a running context, the full window elapsed, and real silence.
const T = 180;
ok('idle after silent window', isIdle({ status: { ctx: 'running', heardAgo: 181 }, joinedAt: 0, now: 200000, idleSec: T }));
ok('not idle while someone talks', !isIdle({ status: { ctx: 'running', heardAgo: 5 }, joinedAt: 0, now: 200000, idleSec: T }));
ok('not idle before the window', !isIdle({ status: { ctx: 'running', heardAgo: 999 }, joinedAt: 190000, now: 200000, idleSec: T }));
ok('not idle when context is suspended', !isIdle({ status: { ctx: 'suspended', heardAgo: 999 }, joinedAt: 0, now: 200000, idleSec: T }));
ok('not idle with no status', !isIdle({ status: null, now: 200000, idleSec: T }));

// 7. connectedChannelId reads self first, then the selected channel, else null.
ok('connected via self', connectedChannelId({ me: { self: { channelId: 'c9' } }, channel: { id: 'c1' } }) === 'c9');
ok('connected via selected channel', connectedChannelId({ channel: { id: 'c1' } }) === 'c1');
ok('not connected', connectedChannelId({ me: { self: { channelId: null } } }) === null);

// 8. isAlone: nobody but your own accounts left; unknown occupancy is not alone.
ok('alone when nobody else is there', isAlone({ occ: { c1: { count: 0, limit: 0 } }, channelId: 'c1' }));
ok('alone with only another of your accounts', isAlone({ occ: { c1: { count: 1, limit: 0 } }, channelId: 'c1', ownHere: 1 }));
ok('not alone with one real person', !isAlone({ occ: { c1: { count: 1, limit: 0 } }, channelId: 'c1' }));
ok('not alone with a person and your account', !isAlone({ occ: { c1: { count: 2, limit: 0 } }, channelId: 'c1', ownHere: 1 }));
ok('unknown occupancy is not alone', !isAlone({ occ: {}, channelId: 'c1' }));
ok('not connected is not alone', !isAlone({ occ: { c1: { count: 0 } }, channelId: null }));

// 9. busiestFirst: favourites first, then the most people.
const busy = busiestFirst(candidates({ directory, flags, occ, now: 1000, cooldowns: { cFav: 5000 } }));
ok('busiest open channel first', busy[0] && busy[0].channelId === 'cHot');
const busy2 = busiestFirst([{ channelId: 'a', name: 'A', fav: false, count: 2 }, { channelId: 'b', name: 'B', fav: false, count: 6 }, { channelId: 'f', name: 'F', fav: true, count: 1 }]);
ok('favourite, then most people', busy2.map((c) => c.channelId).join() === 'f,b,a');

// 9b. Two people minimum (what main.js asks for): one person on their own isn't a call.
const two = candidates({ directory, flags, occ, now: 1000, minPeople: 2 });
ok('min 2: one-person channel skipped', !two.some((c) => c.channelId === 'cFav') && two[0]?.channelId === 'cHot');
ok('min 2: one real person left counts as alone', isAlone({ occ: { c1: { count: 1 } }, channelId: 'c1', minPeople: 2 }));
ok('min 2: two real people is a call', !isAlone({ occ: { c1: { count: 2 } }, channelId: 'c1', minPeople: 2 }));
ok('min 2: one person plus your other account is still alone', isAlone({ occ: { c1: { count: 2 } }, channelId: 'c1', ownHere: 1, minPeople: 2 }));

// 10. classifyLeave: a reload since we last saw it there is ours; anything else is a removal.
ok('page reloaded: goes back', classifyLeave({ lastIn: { channelId: 'c1', at: 1000 }, navAt: 2000 }) === 'reloaded');
ok('already out before the reload: removed', classifyLeave({ lastIn: { channelId: 'c1', at: 1000, outAt: 1500 }, navAt: 2000 }) === 'removed');
ok('out while a reload was still waiting for its page: removed too', classifyLeave({ lastIn: { channelId: 'c1', at: 1000, outAt: 2500 }, navAt: 2000 }) === 'removed');
ok('no reload: removed (kick, disconnect, Leave)', classifyLeave({ lastIn: { channelId: 'c1', at: 2000 }, navAt: 1000 }) === 'removed');
ok('never in a channel: nothing to do', classifyLeave({ lastIn: null, navAt: 5 }) === null);
ok('guildOf finds the server', guildOf(directory, 'cHot')?.guildId === 'g1' && guildOf(directory, 'nope') === null);

// 11. A whole server flagged: every voice channel in it, new ones too, but not lobby/AFK rooms.
const wd = [{ id: 'gW', name: 'War Dogs', channels: [{ id: 'jtc', name: '▫️│ Join to Create' }, { id: 'v1', name: 'Voice 1' }, { id: 'afk', name: 'AFK' }] }];
const gflags = { [guildKey('gW')]: { auto: true } };
ok('server flag covers a channel', flagFor(gflags, 'gW', { id: 'v1', name: 'Voice 1' })?.auto === true);
ok('server flag skips Join to Create', !flagFor(gflags, 'gW', { id: 'jtc', name: '▫️│ Join to Create' })?.auto);
ok('server flag skips AFK', !flagFor(gflags, 'gW', { id: 'afk', name: 'AFK' })?.auto);
ok('server flag does not reach other servers', !flagFor(gflags, 'gX', { id: 'v9', name: 'Voice 9' })?.auto);
ok('own channel flag still wins (fav kept)', flagFor({ ...gflags, v1: { auto: true, fav: true } }, 'gW', { id: 'v1', name: 'Voice 1' })?.fav === true);
// A channel made after the directory was read shows up through the lobby, with its people counted (not us).
const lobby = { guilds: [
  { id: 'gW', name: 'War Dogs', channels: [
    { id: 'v18', name: 'Voice 18', limit: 0, people: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'me' }] },
    { id: 'v1', name: 'Voice 1', limit: 0, people: [{ id: 'd' }, { id: 'e' }] },
    { id: 'jtc', name: '▫️│ Join to Create', limit: 0, people: [{ id: 'f' }, { id: 'g' }] }] },
  { id: 'gStranger', name: 'Not mine', channels: [{ id: 's1', name: 'x', limit: 0, people: [{ id: 'h' }, { id: 'i' }] }] }] };
const L = withLobby({ directory: wd, lobby, flags: gflags, occ: {}, selfId: 'me' });
ok('lobby adds a new channel to a flagged server', L.directory[0].channels.some((c) => c.id === 'v18'));
ok('lobby count leaves out this account', L.occ.v18?.count === 3);
ok('lobby never adds servers the account is not in', !L.directory.some((g) => g.id === 'gStranger'));
ok('page occupancy wins over lobby', withLobby({ directory: wd, lobby, flags: gflags, occ: { v1: { count: 7, limit: 0 } }, selfId: 'me' }).occ.v1.count === 7);
ok('no server flag: no channels added', !withLobby({ directory: wd, lobby, flags: {}, occ: {}, selfId: 'me' }).directory[0].channels.some((c) => c.id === 'v18'));
const wc = candidates({ directory: L.directory, flags: gflags, occ: L.occ, now: 0, minPeople: 2 });
ok('server flag: Join to Create never a candidate', !wc.some((c) => c.channelId === 'jtc'));
ok('busiest channel picked first', busiestFirst(wc)[0]?.channelId === 'v18');
ok('no lobby: directory unchanged', withLobby({ directory: wd, lobby: null, flags: gflags, occ: {}, selfId: 'me' }).directory === wd);

// Guardrails: auto-join never ends a call it doesn't manage, never goes back into an
// unflagged channel, and a stop after a kick holds.
ok('managed: a flagged channel', isManaged({ directory, flags, channelId: 'cHot' }));
ok('managed: the channel auto-join itself joined', isManaged({ directory, flags: {}, channelId: 'cHot', autoJoined: 'cHot' }));
ok('not managed: an unflagged channel you joined yourself', !isManaged({ directory, flags, channelId: 'cPlain' }));
ok('not managed: a private call (in no server)', !isManaged({ directory, flags, channelId: 'dm123' }));
ok('not managed: no channel', !isManaged({ directory, flags, channelId: null }));
ok('managed: a channel in a server flagged as a whole', isManaged({ directory: wd, flags: gflags, channelId: 'v1' }));
ok('not managed: Join to Create in a flagged server', !isManaged({ directory: [{ id: 'gW', channels: [{ id: 'jtc', name: 'Join to Create' }] }], flags: gflags, channelId: 'jtc' }));

const stopped = withoutStops(directory, { g1: { guildId: 'g1' } });
ok('a stopped server is left out', stopped.length === 0);
const chStop = withoutStops(directory, { 'ch:cHot': { channelId: 'cHot' } });
ok('a stopped channel is left out, the rest of its server stays', !chStop[0].channels.some((c) => c.id === 'cHot') && chStop[0].channels.some((c) => c.id === 'cFav'));
ok('no candidates in a stopped channel', !candidates({ directory: chStop, flags, occ, now: 1000 }).some((c) => c.channelId === 'cHot'));
ok('no stops: same directory', withoutStops(directory, {}) === directory);

const back = { channelId: 'cHot', guildId: 'g1', at: 1 };
ok('goes back to a flagged channel after a reload', goBackTo({ back, directory, flags, occ, now: 1000, minPeople: 2 })?.channelId === 'cHot');
ok('never back into an unflagged channel', goBackTo({ back: { channelId: 'cPlain', guildId: 'g1' }, directory, flags, occ, now: 1000, minPeople: 2 }) === null);
ok('never back into a private call', goBackTo({ back: { channelId: 'dm1', guildId: null }, directory, flags, occ, now: 1000 }) === null);
ok('not back where auto-join stopped (server)', goBackTo({ back, directory, flags, occ, stops: { g1: {} }, now: 1000, minPeople: 2 }) === null);
ok('not back where auto-join stopped (channel)', goBackTo({ back, directory, flags, occ, stops: { 'ch:cHot': {} }, now: 1000, minPeople: 2 }) === null);
ok('not back into a channel another account holds', goBackTo({ back, directory, flags, occ, held: true, now: 1000, minPeople: 2 }) === null);
ok('not back into a full channel', goBackTo({ back: { channelId: 'cFull', guildId: 'g1' }, directory, flags, occ, now: 1000, minPeople: 2 }) === null);
ok('not back into one cooling down', goBackTo({ back, directory, flags, occ, cooldowns: { cHot: 5000 }, now: 1000, minPeople: 2 }) === null);
ok('back even before occupancy is known again', goBackTo({ back, directory, flags, occ: {}, now: 1000, minPeople: 2 })?.channelId === 'cHot');

ok('on the target page', onChannelPage('https://discord.com/channels/111/222', '222'));
ok('not on a private call page', !onChannelPage('https://discord.com/channels/@me/333', '222'));
ok('not on another channel', !onChannelPage('https://discord.com/channels/111/2222', '222'));
ok('test harness: channel in the query', onChannelPage('http://localhost:8899/?me=2&ch=222', '222'));
ok('no URL', !onChannelPage('', '222'));
ok('idle in a trackless muted channel (ctx none, 0 tracks)', isIdle({ status: { ctx: 'none', tracks: 0, heardAgo: 200 }, joinedAt: 0, now: 300000, idleSec: 180 }));
ok('not idle if ctx is none with active tracks', !isIdle({ status: { ctx: 'none', tracks: 1, heardAgo: 200 }, joinedAt: 0, now: 300000, idleSec: 180 }));
ok('not idle if ctx is suspended', !isIdle({ status: { ctx: 'suspended', tracks: 2, heardAgo: 200 }, joinedAt: 0, now: 300000, idleSec: 180 }));

console.log(failed ? '\nFAILED' : '\nPASS');
process.exit(failed ? 1 : 0);
