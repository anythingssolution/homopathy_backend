require('dotenv').config();
const {pool}=require('../config/db');
const {rememberAddress}=require('../services/addressSuggestionService');
(async()=>{
 const connection=await pool.getConnection();
 try{
  await connection.beginTransaction();
  const [[before]]=await connection.query('SELECT (SELECT COUNT(*) FROM master_cities)+(SELECT COUNT(*) FROM master_areas)+(SELECT COUNT(*) FROM master_vidhan_sabhas) n');
  const [patients]=await connection.query("SELECT area_name,city,vidhan_sabha,state_name,country_name FROM master_users WHERE role='PAT' AND is_active=1 AND state_name IS NOT NULL");
  for(const patient of patients)await rememberAddress(connection,patient);
  const [[after]]=await connection.query('SELECT (SELECT COUNT(*) FROM master_cities)+(SELECT COUNT(*) FROM master_areas)+(SELECT COUNT(*) FROM master_vidhan_sabhas) n');
  await connection.commit();console.log(JSON.stringify({patientsRead:patients.length,added:Number(after.n)-Number(before.n),total:after.n}));
 }catch(error){await connection.rollback();throw error;}finally{connection.release();await pool.end();}
})().catch(error=>{console.error(error);process.exitCode=1;});
