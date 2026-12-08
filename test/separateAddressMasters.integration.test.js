const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
require('dotenv').config();
const {rememberAddress,findAddressSuggestions}=require('../services/addressSuggestionService');
test('three address masters preserve scope, deduplication, inactive flags, migration recovery and rollback',{skip:process.env.RUN_ADDRESS_SUGGESTIONS_DB_TEST!=='1'},async()=>{
 const mysql=require('mysql2/promise');
 const c=await mysql.createConnection({host:process.env.DB_HOST,port:process.env.DB_PORT,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME,multipleStatements:true});
 const suffix=`qa_addr_${process.pid}_${Date.now()}`;
 const names=['master_patient_address_options','master_cities','master_areas','master_vidhan_sabhas','master_users','master_countries','master_states'];
 const mapping=Object.fromEntries(names.map((name,i)=>[name,`${suffix}_${i}`]));
 const translate=sql=>names.reduce((s,n)=>s.replaceAll(n,mapping[n]),sql);
 const execute=async(sql,params)=>c.execute(translate(sql),params);
 const query=async(sql,params)=>(await c.query(translate(sql),params))[0];
 try{
  await c.query(`CREATE TABLE ${mapping[names[0]]} (field_type VARCHAR(20),display_value VARCHAR(150),normalized_value VARCHAR(150),state_key VARCHAR(100),city_key VARCHAR(100),is_active TINYINT)`);
  await c.query(`INSERT INTO ${mapping[names[0]]} VALUES ('city','Raipur','raipur','cg','',1),('city','Raipur','raipur','other','',0),('area_name','Mowa','mowa','cg','raipur',1),('vidhan_sabha','North','north','cg','',1),('vidhan_sabha','Old','old','cg','',0)`);
  const sql=translate(fs.readFileSync(require.resolve('../sql/2026-12-03_separate_address_masters_manual.sql'),'utf8'));
  // Exercise a partially applied copy, followed by recovery and full rerun.
  await c.query(sql.slice(0,sql.indexOf('SET @address_mismatch=0;')));
  await c.query(sql);await c.query(sql);
  const [[old]]=await c.query('SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',[mapping[names[0]]]);assert.equal(old.n,0);
  await query('CREATE TABLE master_users(id INT PRIMARY KEY,pincode VARCHAR(10))');
  await query("INSERT INTO master_users VALUES (1,'492001')");
  const countrySql = fs.readFileSync(require.resolve('../sql/2026-12-08_patient_address_country_manual.sql'),'utf8');
  await query(countrySql); await query(countrySql);
  const [legacy] = await query('SELECT country_name,pincode FROM master_users WHERE id=1');
  assert.equal(legacy.country_name,null); assert.equal(legacy.pincode,'492001');
  let results=await findAddressSuggestions(query,{field:'city',search:'rai',state:'cg',city:''});assert.equal(results[0].display_value,'Raipur');
  results=await findAddressSuggestions(query,{field:'city',search:'rai',state:'other',city:''});assert.equal(results.length,0);
  await c.beginTransaction();
  await rememberAddress({execute},{state_name:'CG',city:' Raipur ',area_name:' mowa ',vidhan_sabha:'North'});
  await rememberAddress({execute},{state_name:'CG',city:'Durg',area_name:'Mowa',vidhan_sabha:'North'});
  const [[cities]]=await c.query(`SELECT COUNT(*) n FROM ${mapping.master_cities}`);assert.equal(cities.n,3);
  const [[areas]]=await c.query(`SELECT COUNT(*) n FROM ${mapping.master_areas}`);assert.equal(areas.n,2);
  results=await findAddressSuggestions(query,{field:'area_name',search:'mo',state:'cg',city:'durg'});assert.equal(results.length,1);
  await rememberAddress({execute},{state_name:'other',city:'Raipur'});
  const [[inactive]]=await c.query(`SELECT is_active FROM ${mapping.master_cities} WHERE state_name='other'`);assert.equal(inactive.is_active,0);
  const foreign = {country_name:'Canada',state_name:'Ontario',city:'London',area_name:'Central'};
  await rememberAddress({execute},foreign);
  await rememberAddress({execute},{...foreign,country_name:' canada ',state_name:'ONTARIO'});
  await rememberAddress({execute},{...foreign,country_name:'Other',city:'Distinct'});
  assert.equal((await findAddressSuggestions(query,{field:'city',country:'canada',state:'ontario',search:'dis'})).length,0);
  assert.equal((await findAddressSuggestions(query,{field:'state_name',country:'canada',search:'ont'})).length,1);
  await c.rollback();
  assert.equal((await findAddressSuggestions(query,{field:'state_name',country:'canada',search:'ont'})).length,0);
  const [[after]]=await c.query(`SELECT COUNT(*) n FROM ${mapping.master_cities}`);assert.equal(after.n,2);
  // Failed verification must keep legacy data even in a client continuing errors.
  await c.query(`CREATE TABLE ${mapping[names[0]]} (field_type VARCHAR(20),display_value VARCHAR(150),normalized_value VARCHAR(150),state_key VARCHAR(100),city_key VARCHAR(100),is_active TINYINT)`);
  await c.query(`INSERT INTO ${mapping[names[0]]} VALUES ('unknown','Keep me','keep me','cg','',1)`);
  await assert.rejects(c.query(sql));
  const [[kept]]=await c.query(`SELECT COUNT(*) n FROM ${mapping[names[0]]}`);assert.equal(kept.n,1);
 }finally{
  for(const name of names.reverse())await c.query(`DROP TABLE IF EXISTS ${mapping[name]}`);
  await c.end();
 }
});
