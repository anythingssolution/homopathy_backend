const test=require('node:test');
const assert=require('node:assert/strict');
process.env.JWT_SECRET||='address-route-tests-secret';process.env.DB_HOST||='localhost';process.env.DB_USER||='test';process.env.DB_NAME||='test';
const db=require('../config/db');
const calls=[];db.query=async(sql,params)=>{calls.push({sql,params});return [{display_value:'Raipur'}];};
const express=require('express');
test('suggestion HTTP route validates field, scopes search, escapes wildcards and returns only labels',async()=>{
 const app=express();app.use('/suggestions',require('../routes/v1/addressSuggestionRoutes'));app.use((e,req,res,next)=>res.status(e.statusCode||500).json({success:false}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.on('listening',resolve));
 const base=`http://127.0.0.1:${server.address().port}/suggestions`;
 try{
  const empty=await fetch(base+'?field=city&q=');assert.deepEqual((await empty.json()).data,[]);assert.equal(calls.length,0);
  const invalid=await fetch(base+'?field=mobile_no&q=9');assert.equal(invalid.status,400);assert.equal(calls.length,0);
  const match=await fetch(base+'?field=area_name&state=CG&city=Raipur&q=mo%25_');assert.deepEqual(await match.json(),{success:true,data:['Raipur']});
  assert.deepEqual(calls[0].params,['mo!%!_%','cg','raipur']);
  assert.match(calls[0].sql,/GROUP BY m.normalized_name/);assert.match(calls[0].sql,/LIMIT 8/);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
