const test=require('node:test');
const assert=require('node:assert/strict');
process.env.JWT_SECRET||='address-route-tests-secret';process.env.DB_HOST||='localhost';process.env.DB_USER||='test';process.env.DB_NAME||='test';
const db=require('../config/db');
const calls=[];db.query=async(sql,params)=>{calls.push({sql,params});return [{display_value:'Raipur'}];};
const express=require('express');
test('suggestion HTTP route validates field, scopes search, escapes wildcards and returns only labels',async()=>{
 const app=express();app.use('/suggestions',require('../routes/v1/addressSuggestionRoutes'));app.use((e,req,res,next)=>res.status(e.statusCode||500).json({success:false}));
 const server=require('node:http').createServer(app);
 // Exchange real HTTP messages through a socket pair, without opening a TCP listener.
 async function request(path) {
  const [client, socket]=require('node:stream').duplexPair();
  Object.defineProperty(socket,'remoteAddress',{value:'127.0.0.1'});
  server.emit('connection',socket);
  client.write(`GET /suggestions${path} HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
  const chunks=[];
  for await (const chunk of client) chunks.push(chunk);
  const [headers,body]=Buffer.concat(chunks).toString().split('\r\n\r\n');
  return {status:Number(headers.split(' ')[1]),json:()=>JSON.parse(body)};
 }
  const empty=await request('?field=city&q=');assert.deepEqual((await empty.json()).data,[]);assert.equal(calls.length,0);
  const invalid=await request('?field=mobile_no&q=9');assert.equal(invalid.status,400);assert.equal(calls.length,0);
  const match=await request('?field=area_name&state=CG&city=Raipur&q=mo%25_');assert.deepEqual(await match.json(),{success:true,data:['Raipur']});
  assert.deepEqual(calls[0].params,['mo!%!_%','india','cg','raipur']);
  assert.match(calls[0].sql,/GROUP BY m.normalized_name/);assert.match(calls[0].sql,/LIMIT 8/);
  const canada=await request('?field=state_name&country=Canada&q=on');
  assert.equal(canada.status,200);
  assert.deepEqual(calls.at(-1).params,['on%','canada']);
});
