'use strict';

const ENTRY = 10;
const MAX_ACTIVE = 2;

async function initLudo(pool) {
  await pool.query("CREATE TABLE IF NOT EXISTS ludo_queue (id BIGSERIAL PRIMARY KEY, player_id INTEGER NOT NULL UNIQUE REFERENCES players(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','matched','cancelled')), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_ludo_queue_waiting ON ludo_queue(status,created_at,id)");
  await pool.query("CREATE TABLE IF NOT EXISTS ludo_matches (id BIGSERIAL PRIMARY KEY, player1_id INTEGER NOT NULL REFERENCES players(id), player2_id INTEGER NOT NULL REFERENCES players(id), status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','abandoned')), state JSONB NOT NULL DEFAULT '{}'::jsonb, turn_player_id INTEGER, turn_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), reconnect_deadline TIMESTAMPTZ, winner_id INTEGER REFERENCES players(id), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ, CHECK(player1_id<>player2_id))");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_ludo_matches_active ON ludo_matches(status,created_at)");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_ludo_active_p1 ON ludo_matches(player1_id) WHERE status='active'");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_ludo_active_p2 ON ludo_matches(player2_id) WHERE status='active'");
}

function registerLudo(app, pool, auth) {
  app.get('/api/ludo/status', auth, async (req,res) => {
    const m = await pool.query("SELECT id,status,player1_id,player2_id,turn_player_id,turn_started_at,state,winner_id FROM ludo_matches WHERE status='active' AND (player1_id=$1 OR player2_id=$1) ORDER BY id DESC LIMIT 1",[req.player.id]);
    if (m.rowCount) return res.json({state:'matched',match:m.rows[0]});
    const q = await pool.query("SELECT id,created_at FROM ludo_queue WHERE player_id=$1 AND status='waiting'",[req.player.id]);
    let position = null;
    if (q.rowCount) { const p=await pool.query("SELECT COUNT(*)::int AS n FROM ludo_queue WHERE status='waiting' AND (created_at,id)<($1,$2)",[q.rows[0].created_at,q.rows[0].id]); position=p.rows[0].n+1; }
    const c=await pool.query("SELECT COUNT(*)::int AS n FROM ludo_matches WHERE status='active'");
    res.json({state:q.rowCount?'waiting':'idle',queue_position:position,active_matches:c.rows[0].n,max_active_matches:MAX_ACTIVE});
  });

  app.post('/api/ludo/queue', auth, async (req,res) => {
    const c=await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock($1)',[72190411]);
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
      const opp=await c.query("SELECT q.id,q.player_id,p.coins,p.name FROM ludo_queue q JOIN players p ON p.id=q.player_id WHERE q.status='waiting' AND q.player_id<>$1 ORDER BY q.created_at,q.id FOR UPDATE OF q SKIP LOCKED LIMIT 1",[req.player.id]);
      if(!opp.rowCount){await c.query('COMMIT');return res.json({state:'waiting'});}
      if(opp.rows[0].coins<ENTRY){await c.query("UPDATE ludo_queue SET status='cancelled' WHERE id=$1",[opp.rows[0].id]);await c.query('COMMIT');return res.json({state:'waiting'});}
      const ids=[req.player.id,opp.rows[0].player_id].sort((a,b)=>a-b);
      const locked=await c.query('SELECT id,coins FROM players WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE',[ids]);
      if(locked.rowCount!==2 || locked.rows.some(x=>x.coins<ENTRY)) throw new Error('A player no longer has enough coins. Please search again.');
      for(const id of ids){await c.query('UPDATE players SET coins=coins-10 WHERE id=$1',[id]);await c.query("INSERT INTO coin_history(player_id,amount,reason) VALUES($1,-10,'Ludo virtual match entry')",[id]);}
      const m=await c.query("INSERT INTO ludo_matches(player1_id,player2_id,turn_player_id,state) VALUES($1,$2,$1,$3::jsonb) RETURNING id",[ids[0],ids[1],JSON.stringify({phase:'setup',turn_seconds:15,reconnect_seconds:30,entry_coins:10,winner_reward:15,burned_coins:5})]);
      await c.query("UPDATE ludo_queue SET status='matched' WHERE player_id=ANY($1::int[])",[ids]);
      await c.query('COMMIT');
      res.json({state:'matched',match_id:m.rows[0].id,opponent:opp.rows[0].name});
    } catch(e) { await c.query('ROLLBACK');res.status(400).json({error:e.message}); } finally { c.release(); }
  });

  app.post('/api/ludo/cancel', auth, async (req,res) => {
    await pool.query("UPDATE ludo_queue SET status='cancelled' WHERE player_id=$1 AND status='waiting'",[req.player.id]);
    res.json({message:'Search cancelled. No coins charged while waiting.'});
  });

  app.get('/api/ludo/matches/:id', auth, async (req,res) => {
    const m=await pool.query("SELECT id,status,player1_id,player2_id,turn_player_id,turn_started_at,reconnect_deadline,winner_id,state FROM ludo_matches WHERE id=$1 AND (player1_id=$2 OR player2_id=$2)",[Number(req.params.id),req.player.id]);
    if(!m.rowCount) return res.status(404).json({error:'Match not found.'});
    res.json(m.rows[0]);
  });
}

module.exports = { initLudo, registerLudo };