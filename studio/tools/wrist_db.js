const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const path=require('node:path');

module.exports=function openIndex(root){
  const db=new DatabaseSync(path.join(root,'wrist.sqlite'));
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=1500;
    CREATE TABLE IF NOT EXISTS sets(
      id TEXT PRIMARY KEY, exercise TEXT, set_no INTEGER, wrist TEXT, started TEXT,
      target_reps INTEGER, actual_reps INTEGER, status TEXT, frames INTEGER,
      missing INTEGER, rejected INTEGER, gaps INTEGER, irregular INTEGER,
      note TEXT, folder TEXT, transport TEXT, firmware TEXT
    );
    CREATE INDEX IF NOT EXISTS by_motion ON sets(exercise,started);
    CREATE TABLE IF NOT EXISTS samples(
      set_id TEXT REFERENCES sets(id), frame_no INTEGER, t_us INTEGER, seq INTEGER, hz INTEGER,
      ax INTEGER, ay INTEGER, az INTEGER, gx INTEGER, gy INTEGER, gz INTEGER,
      mx INTEGER, my INTEGER, mz INTEGER, PRIMARY KEY(set_id,frame_no)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS reps(
      set_id TEXT REFERENCES sets(id), rep_no INTEGER, start_frame INTEGER, end_frame INTEGER,
      PRIMARY KEY(set_id,rep_no),
      CHECK(start_frame IS NULL OR end_frame IS NULL OR start_frame<=end_frame),
      FOREIGN KEY(set_id,start_frame) REFERENCES samples(set_id,frame_no),
      FOREIGN KEY(set_id,end_frame) REFERENCES samples(set_id,frame_no)
    ) WITHOUT ROWID;
  `);
  const insert=db.prepare('INSERT INTO samples VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  function sync({dir,meta:m}){
    db.exec('BEGIN IMMEDIATE');
    try{
      const old=db.prepare('SELECT frames FROM sets WHERE id=?').get(m.id)?.frames??0;
      db.prepare(`INSERT INTO sets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET actual_reps=excluded.actual_reps,status=excluded.status,
        frames=excluded.frames,missing=excluded.missing,rejected=excluded.rejected,
        gaps=excluded.gaps,irregular=excluded.irregular`).run(
        m.id,m.exercise,m.set,m.wrist,m.started,m.targetReps??null,m.actualReps??null,
        m.end||'unfinished',m.frames,m.missing,m.rejected??0,m.gaps,m.irregular,m.note,dir,m.transport,m.version);
      if(old<m.frames){
        const rows=fs.readFileSync(path.join(root,dir,'raw.csv'),'utf8').trimEnd().split('\n');
        for(let i=old+1;i<=m.frames;i++){
          const row=rows[i].split(',').map(Number);
          if(row.length!==12||!row.every(Number.isSafeInteger))throw Error('原始数据不完整');
          insert.run(m.id,i,...row);
        }
      }
      const n=m.actualReps??(m.end==='saved'?m.targetReps:0)??0;
      if(db.prepare('SELECT 1 FROM reps WHERE set_id=? AND rep_no>? AND (start_frame IS NOT NULL OR end_frame IS NOT NULL)').get(m.id,n))
        throw Error('已有动作边界，请先核对标注');
      db.prepare('DELETE FROM reps WHERE set_id=? AND rep_no>?').run(m.id,n);
      const rep=db.prepare('INSERT OR IGNORE INTO reps(set_id,rep_no) VALUES (?,?)');
      for(let i=1;i<=n;i++)rep.run(m.id,i);
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
  }
  return {sync,close:()=>db.close()};
};
