'use strict';

const ENTRY = 10;
const MAX_ACTIVE = 2;
const TURN_SECONDS = 15;
const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);

async function initLudo(pool) {
  await pool.query("CREATE TABLE IF NOT EXISTS ludo_queue (id BIGSERIAL PRIMARY KEY, player_id INTEGER NOT NULL UNIQUE REFERENCES players(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','matched','cancelled')), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_ludo_queue_waiting ON ludo_queue(status,created_at,id)");
  await pool.query("CREATE TABLE IF NOT EXISTS ludo_matches (id BIGSERIAL PRIMARY KEY, player1_id INTEGER NOT NULL REFERENCES players(id), player2_id INTEGER NOT NULL REFERENCES players(id), status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','abandoned')), state JSONB NOT NULL DEFAULT '{}'::jsonb, turn_player_id INTEGER, turn_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), reconnect_deadline TIMESTAMPTZ, winner_id INTEGER REFERENCES players(id), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ, CHECK(player1_id<>player2_id))");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_ludo_matches_active ON ludo_matches(status,created_at)");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_ludo_active_p1 ON ludo_matches(player1_id) WHERE status='active'");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_ludo_active_p2 ON ludo_matches(player2_id) WHERE status='active'");
  await pool.query("CREATE TABLE IF NOT EXISTS ludo_coin_ledger (id BIGSERIAL PRIMARY KEY, match_id BIGINT NOT NULL REFERENCES ludo_matches(id), entry_total INTEGER NOT NULL, winner_reward INTEGER NOT NULL, burned INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS ludo_presence (match_id BIGINT NOT NULL REFERENCES ludo_matches(id) ON DELETE CASCADE, player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE, last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(match_id,player_id))");
}

function initialState(p1, p2) {
  return { phase:'playing', turn_seconds:TURN_SECONDS, entry_coins:10, winner_reward:15, burned_coins:5,
    players:[p1,p2], tokens:{[p1]:[-1,-1,-1,-1],[p2]:[-1,-1,-1,-1]},
    dice:null, legal_moves:[], consecutive_sixes:0, last_event:'Match started. Roll the dice.' };
}
function legalMoves(state, player, dice) {
  return state.tokens[player].map((pos,index) => {
    if (pos === 58) return null;
    if (pos === -1) return dice === 6 ? index : null;
    return pos + dice <= 58 ? index : null;
  }).filter(x => x !== null);
}
function nextPlayer(m, player) { return Number(player) === Number(m.player1_id) ? m.player2_id : m.player1_id; }

async function settle(c, match, winner) {
  await c.query("UPDATE ludo_matches SET status='completed',winner_id=$2,finished_at=NOW() WHERE id=$1 AND status='active'",[match.id,winner]);
  await c.query("UPDATE players SET coins=coins+15 WHERE id=$1",[winner]);
  await c.query("INSERT INTO coin_history(player_id,amount,reason) VALUES($1,15,'Ludo match winner reward')",[winner]);
  await c.query("INSERT INTO ludo_coin_ledger(match_id,entry_total,winner_reward,burned) VALUES($1,20,15,5)",[match.id]);
}

async function loadLocked(c, id, playerId) {
  const q=await c.query("SELECT * FROM ludo_matches WHERE id=$1 AND (player1_id=$2 OR player2_id=$2) FOR UPDATE",[id,playerId]);
  return q.rows[0] || null;
}

async function tickTimeout(pool, id, playerId) {
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    const m=await loadLocked(c,id,playerId);
    if (!m || m.status!=='active') { await c.query('COMMIT'); return m; }
    const elapsed=(Date.now()-new Date(m.turn_started_at).getTime())/1000;
    if (elapsed >= TURN_SECONDS) {
      const next=nextPlayer(m,m.turn_player_id);
      const state={...m.state,dice:null,legal_moves:[],consecutive_sixes:0,last_event:'Turn timed out. Turn passed.'};
      await c.query("UPDATE ludo_matches SET turn_player_id=$2,turn_started_at=NOW(),state=$3::jsonb WHERE id=$1",[id,next,JSON.stringify(state)]);
      m.turn_player_id=next; m.turn_started_at=new Date(); m.state=state;
    }
    await c.query('COMMIT');
    return m;
  } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

async function promoteWaiting(pool) {
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock($1)',[72190411]);
    while(true) {
      const active=await c.query("SELECT COUNT(*)::int AS n FROM ludo_matches WHERE status='active'");
      if(active.rows[0].n>=MAX_ACTIVE) break;
      const pair=await c.query("SELECT q.id,q.player_id,p.coins FROM ludo_queue q JOIN players p ON p.id=q.player_id WHERE q.status='waiting' ORDER BY q.created_at,q.id LIMIT 2 FOR UPDATE OF q SKIP LOCKED");
      if(pair.rowCount<2) break;
      const ids=pair.rows.map(x=>Number(x.player_id));
      if(pair.rows.some(x=>Number(x.coins)<ENTRY)) {
        const poor=pair.rows.filter(x=>Number(x.coins)<ENTRY).map(x=>x.id);
        await c.query("UPDATE ludo_queue SET status='cancelled' WHERE id=ANY($1::bigint[])",[poor]);
        continue;
      }
      const locked=await c.query('SELECT id,coins FROM players WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE',[ids]);
      if(locked.rowCount!==2||locked.rows.some(x=>Number(x.coins)<ENTRY)) {
        await c.query("UPDATE ludo_queue SET status='cancelled' WHERE player_id=ANY($1::int[])",[ids]);
        continue;
      }
      for(const id of ids) {
        await c.query('UPDATE players SET coins=coins-10 WHERE id=$1',[id]);
        await c.query("INSERT INTO coin_history(player_id,amount,reason) VALUES($1,-10,'Ludo virtual match entry')",[id]);
      }
      const state=initialState(ids[0],ids[1]);
      const created=await c.query("INSERT INTO ludo_matches(player1_id,player2_id,turn_player_id,state) VALUES($1,$2,$1,$3::jsonb) RETURNING id",[ids[0],ids[1],JSON.stringify(state)]);
      await c.query("INSERT INTO ludo_presence(match_id,player_id) SELECT $1,UNNEST($2::int[])",[created.rows[0].id,ids]);
      await c.query("UPDATE ludo_queue SET status='matched' WHERE player_id=ANY($1::int[])",[ids]);
    }
    await c.query('COMMIT');
  } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

function registerLudo(app, pool, auth) {
  app.get('/api/ludo/status', auth, async (req,res) => {
    const m=await pool.query("SELECT id,status,player1_id,player2_id,turn_player_id,turn_started_at,state,winner_id FROM ludo_matches WHERE status='active' AND (player1_id=$1 OR player2_id=$1) ORDER BY id DESC LIMIT 1",[req.player.id]);
    if (m.rowCount) return res.json({state:'matched',match:m.rows[0]});
    const q=await pool.query("SELECT id,created_at FROM ludo_queue WHERE player_id=$1 AND status='waiting'",[req.player.id]);
    let position=null;
    if(q.rowCount){const p=await pool.query("SELECT COUNT(*)::int AS n FROM ludo_queue WHERE status='waiting' AND (created_at,id)<($1,$2)",[q.rows[0].created_at,q.rows[0].id]);position=p.rows[0].n+1;}
    const c=await pool.query("SELECT COUNT(*)::int AS n FROM ludo_matches WHERE status='active'");
    if(q.rowCount) return res.json({state:'waiting',queue_position:position,active_matches:c.rows[0].n,max_active_matches:MAX_ACTIVE});
    const finished=await pool.query("SELECT id,status,player1_id,player2_id,turn_player_id,turn_started_at,state,winner_id FROM ludo_matches WHERE status='completed' AND (player1_id=$1 OR player2_id=$1) ORDER BY id DESC LIMIT 1",[req.player.id]);
    if(finished.rowCount) return res.json({state:'finished',match:finished.rows[0]});
    res.json({state:q.rowCount?'waiting':'idle',queue_position:position,active_matches:c.rows[0].n,max_active_matches:MAX_ACTIVE});
  });

  app.post('/api/ludo/queue', auth, async (req,res) => {
    const c=await pool.connect();
    try {
      await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock($1)',[72190411]);
      const active=await c.query("SELECT id FROM ludo_matches WHERE status='active' AND (player1_id=$1 OR player2_id=$1) LIMIT 1",[req.player.id]);
      if(active.rowCount){await c.query('COMMIT');return res.json({state:'matched',match_id:active.rows[0].id});}
      const me=await c.query('SELECT id,coins FROM players WHERE id=$1 FOR UPDATE',[req.player.id]);
      if(!me.rowCount) throw new Error('Player account not found.');
      if(me.rows[0].coins<ENTRY) throw new Error('You need at least 10 SOUL COINS.');
      const already=await c.query("SELECT id FROM ludo_queue WHERE player_id=$1 AND status='waiting'",[req.player.id]);
      if(already.rowCount){await c.query('COMMIT');return res.json({state:'waiting'});}
      await c.query("INSERT INTO ludo_queue(player_id,status) VALUES($1,'waiting') ON CONFLICT(player_id) DO UPDATE SET status='waiting',created_at=NOW()",[req.player.id]);
      const count=await c.query("SELECT COUNT(*)::int AS n FROM ludo_matches WHERE status='active'");
      if(count.rows[0].n>=MAX_ACTIVE){await c.query('COMMIT');return res.json({state:'waiting'});}
      const opp=await c.query("SELECT q.id,q.player_id,p.coins,p.name FROM ludo_queue q JOIN players p ON p.id=q.player_id WHERE q.status='waiting' AND q.player_id<>$1 ORDER BY q.created_at,q.id LIMIT 1 FOR UPDATE OF q SKIP LOCKED",[req.player.id]);
      if(!opp.rowCount){await c.query('COMMIT');return res.json({state:'waiting'});}
      if(opp.rows[0].coins<ENTRY){await c.query("UPDATE ludo_queue SET status='cancelled' WHERE id=$1",[opp.rows[0].id]);await c.query('COMMIT');return res.json({state:'waiting'});}
      const ids=[req.player.id,opp.rows[0].player_id].sort((a,b)=>a-b);
      const locked=await c.query('SELECT id,coins FROM players WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE',[ids]);
      if(locked.rowCount!==2 || locked.rows.some(x=>x.coins<ENTRY)) throw new Error('A player no longer has enough coins. Please search again.');
      for(const id of ids){await c.query('UPDATE players SET coins=coins-10 WHERE id=$1',[id]);await c.query("INSERT INTO coin_history(player_id,amount,reason) VALUES($1,-10,'Ludo virtual match entry')",[id]);}
      const state=initialState(ids[0],ids[1]);
      const m=await c.query("INSERT INTO ludo_matches(player1_id,player2_id,turn_player_id,state) VALUES($1,$2,$1,$3::jsonb) RETURNING id",[ids[0],ids[1],JSON.stringify(state)]);
      await c.query("UPDATE ludo_queue SET status='matched' WHERE player_id=ANY($1::int[])",[ids]);
      await c.query("INSERT INTO ludo_presence(match_id,player_id) SELECT $1,UNNEST($2::int[])",[m.rows[0].id,ids]);
      await c.query('COMMIT');
      res.json({state:'matched',match_id:m.rows[0].id,opponent:opp.rows[0].name});
    } catch(e){await c.query('ROLLBACK');res.status(400).json({error:e.message});} finally{c.release();}
  });

  app.post('/api/ludo/cancel', auth, async (req,res) => {
    await pool.query("UPDATE ludo_queue SET status='cancelled' WHERE player_id=$1 AND status='waiting'",[req.player.id]);
    res.json({message:'Search cancelled. No coins charged while waiting.'});
  });

  app.get('/api/ludo/matches/:id', auth, async (req,res) => {
    const id=Number(req.params.id);
    const found=await pool.query("SELECT player1_id,player2_id,status FROM ludo_matches WHERE id=$1 AND (player1_id=$2 OR player2_id=$2)",[id,req.player.id]);
    if(!found.rowCount) return res.status(404).json({error:'Match not found.'});
    if(found.rows[0].status==='active') {
      await pool.query("INSERT INTO ludo_presence(match_id,player_id,last_seen) VALUES($1,$2,NOW()) ON CONFLICT(match_id,player_id) DO UPDATE SET last_seen=NOW()",[id,req.player.id]);
      const opponent=Number(found.rows[0].player1_id)===Number(req.player.id)?found.rows[0].player2_id:found.rows[0].player1_id;
      const stale=await pool.query("SELECT 1 FROM ludo_presence WHERE match_id=$1 AND player_id=$2 AND last_seen < NOW()-INTERVAL '30 seconds'",[id,opponent]);
      if(stale.rowCount) {
        const c=await pool.connect();
        try {
          await c.query('BEGIN');
          const locked=await c.query("SELECT * FROM ludo_matches WHERE id=$1 FOR UPDATE",[id]);
          if(locked.rowCount && locked.rows[0].status==='active') {
            const state={...locked.rows[0].state,phase:'completed',last_event:'Opponent disconnected for over 30 seconds. You win by forfeit.'};
            await settle(c,locked.rows[0],req.player.id);
            await c.query("UPDATE ludo_matches SET state=$2::jsonb WHERE id=$1",[id,JSON.stringify(state)]);
          }
          await c.query('COMMIT');
        } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
      }
    }
    let m=await tickTimeout(pool,id,req.player.id);
    if(!m) return res.status(404).json({error:'Match not found.'});
    const fresh=await pool.query("SELECT id,status,player1_id,player2_id,turn_player_id,turn_started_at,reconnect_deadline,winner_id,state FROM ludo_matches WHERE id=$1",[id]);
    res.json(fresh.rows[0]);
  });

  app.post('/api/ludo/matches/:id/roll', auth, async (req,res) => {
    const c=await pool.connect();
    try {
      await c.query('BEGIN');
      const m=await loadLocked(c,Number(req.params.id),req.player.id);
      if(!m || m.status!=='active') throw new Error('Active match not found.');
      if(Number(m.turn_player_id)!==Number(req.player.id)) throw new Error('Not your turn.');
      if((Date.now()-new Date(m.turn_started_at).getTime())/1000>=TURN_SECONDS) throw new Error('Turn expired. Refresh the board.');
      if(m.state.dice!==null) throw new Error('Move your token before rolling again.');
      const dice=1+Math.floor(Math.random()*6);
      const moves=legalMoves(m.state,req.player.id,dice);
      const sixes=dice===6?(Number(m.state.consecutive_sixes||0)+1):0;
      if(sixes>=3){
        const state={...m.state,dice:null,legal_moves:[],consecutive_sixes:0,last_event:'Three sixes in a row. Turn passed.'};
        await c.query("UPDATE ludo_matches SET turn_player_id=$2,turn_started_at=NOW(),state=$3::jsonb WHERE id=$1",[m.id,nextPlayer(m,req.player.id),JSON.stringify(state)]);
        await c.query('COMMIT'); return res.json({dice,legal_moves:[],state});
      }
      let state={...m.state,dice,legal_moves:moves,consecutive_sixes:sixes,last_event:'You rolled '+dice+'.'};
      if(!moves.length){const next=dice===6?req.player.id:nextPlayer(m,req.player.id);state={...state,dice:null,legal_moves:[],consecutive_sixes:dice===6?sixes:0,last_event:'No legal move. Turn passed.'};await c.query("UPDATE ludo_matches SET turn_player_id=$2,turn_started_at=NOW(),state=$3::jsonb WHERE id=$1",[m.id,next,JSON.stringify(state)]);}
      else await c.query("UPDATE ludo_matches SET state=$2::jsonb WHERE id=$1",[m.id,JSON.stringify(state)]);
      await c.query('COMMIT'); res.json({dice,legal_moves:moves,state});
    } catch(e){await c.query('ROLLBACK');res.status(400).json({error:e.message});} finally{c.release();}
  });

  app.post('/api/ludo/matches/:id/move', auth, async (req,res) => {
    const c=await pool.connect();
    try {
      await c.query('BEGIN');
      const m=await loadLocked(c,Number(req.params.id),req.player.id);
      if(!m || m.status!=='active') throw new Error('Active match not found.');
      if(Number(m.turn_player_id)!==Number(req.player.id)) throw new Error('Not your turn.');
      if((Date.now()-new Date(m.turn_started_at).getTime())/1000>=TURN_SECONDS) throw new Error('Turn expired. Refresh the board.');
      const token=Number(req.body.token), dice=Number(m.state.dice);
      if(!Number.isInteger(token)||token<0||token>3||!dice||!m.state.legal_moves.includes(token)) throw new Error('Invalid token move.');
      const tokens={...m.state.tokens,[req.player.id]:[...m.state.tokens[req.player.id]]};
      let pos=tokens[req.player.id][token];
      pos=pos===-1?0:pos+dice;
      tokens[req.player.id][token]=pos;
      let captured=0;
      if(pos<=51){
        const offset=Number(req.player.id)===Number(m.player1_id)?0:26;
        const global=(offset+pos)%52;
        if(!SAFE.has(global)){
          const opponent=nextPlayer(m,req.player.id);
          tokens[opponent]=[...tokens[opponent]];
          tokens[opponent]=tokens[opponent].map(p=>{if(p>=0&&p<=51&&( ( (Number(opponent)===Number(m.player1_id)?0:26)+p)%52)===global){captured++;return -1;}return p;});
        }
      }
      const won=tokens[req.player.id].every(p=>p===58);
      let state={...m.state,tokens,dice:null,legal_moves:[],consecutive_sixes:dice===6?Number(m.state.consecutive_sixes||0):0,last_event:captured?'Token captured!': 'Token moved.'};
      if(won){await settle(c,m,req.player.id);state={...state,phase:'completed',last_event:'You won! 15 SOUL COINS credited.'};await c.query("UPDATE ludo_matches SET state=$2::jsonb WHERE id=$1",[m.id,JSON.stringify(state)]);}
      else{
        const extra=dice===6;
        const next=extra?req.player.id:nextPlayer(m,req.player.id);
        if(!extra) state={...state,consecutive_sixes:0};
        await c.query("UPDATE ludo_matches SET turn_player_id=$2,turn_started_at=NOW(),state=$3::jsonb WHERE id=$1",[m.id,next,JSON.stringify(state)]);
      }
      await c.query('COMMIT');res.json({state,winner:won?req.player.id:null});
    }catch(e){await c.query('ROLLBACK');res.status(400).json({error:e.message});}finally{c.release();}
  });

  const queueWorker=setInterval(()=>promoteWaiting(pool).catch(e=>console.error('Ludo queue worker:',e.message)),5000);
  if(queueWorker.unref) queueWorker.unref();
}
module.exports={initLudo,registerLudo,initialState,legalMoves};
